import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { CollectedWorkspace, ProjectedWorkspace } from "../core/collection";
import { BoardError } from "../core/errors";
import type { RefreshProgress } from "../core/refresh";
import type { SourceConfiguration } from "../core/sources";
import { type Clock, SECOND } from "../core/time";
import { migrateToVersion3 } from "./migrate";
import { STORE_FILE, stateDirectory } from "./paths";
import { readCollection, readConfiguration, readProgress } from "./schemas";

export const SCHEMA_VERSION = 4;
export const ABANDONED_RUN_AFTER = 180 * SECOND;
const BUSY_TIMEOUT = 2 * SECOND;
const CURRENT_RUN =
  "refresh_progress.configuration_revision=workspace.revision AND refresh_progress.verification=workspace.verification";
const CURRENT_REFRESH = `refresh_progress.slot=1 AND ${CURRENT_RUN}`;
const SETTINGS_CHANGED = "Source settings changed. Call list_sources before updating them.";

export interface Workspace extends ProjectedWorkspace {
  configuration: SourceConfiguration;
  collection: CollectedWorkspace | null;
}

export function userVersion(database: DatabaseSync): number {
  return Number(database.prepare("PRAGMA user_version").get()?.user_version ?? 0);
}

export function storedSchemaVersion(directory = stateDirectory()): {
  path: string;
  version: number | null;
} {
  const path = join(directory, STORE_FILE);
  if (!existsSync(path)) return { path, version: null };
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    return { path, version: userVersion(database) };
  } finally {
    database.close();
  }
}

export class StoreDatabase {
  private database?: DatabaseSync;

  constructor(
    readonly directory: string,
    private readonly deps: Clock & { timezone: () => string },
  ) {}

  connection(): DatabaseSync {
    if (!this.database) {
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      const database = new DatabaseSync(join(this.directory, STORE_FILE));
      try {
        database.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT}`);
        const version = userVersion(database);
        if (version > SCHEMA_VERSION)
          throw new BoardError(
            "store_version",
            `This BigBoard store uses schema ${version}, written by a newer BigBoard. This copy reads up to schema ${SCHEMA_VERSION}. Update this copy of BigBoard; the store was left unchanged.`,
          );
        this.createTables(database);
        if (version < SCHEMA_VERSION) this.migrate(database);
      } catch (error) {
        database.close();
        throw error;
      }
      this.database = database;
    }
    return this.database;
  }

  private migrate(database: DatabaseSync): void {
    database.exec("BEGIN IMMEDIATE");
    try {
      const version = userVersion(database);
      if (version < 3) migrateToVersion3(database, this.deps.now());
      if (version < SCHEMA_VERSION) database.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      database.exec("COMMIT");
    } catch (error) {
      try {
        database.exec("ROLLBACK");
      } catch {}
      throw error;
    }
  }

  private createTables(database: DatabaseSync): void {
    database.exec(
      "CREATE TABLE IF NOT EXISTS boards (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT NULL); CREATE TABLE IF NOT EXISTS workspace (id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL, generation INTEGER NOT NULL, verification INTEGER NOT NULL DEFAULT 0, configuration TEXT NOT NULL, collection TEXT)",
    );
    database.exec(
      "CREATE TABLE IF NOT EXISTS refresh_progress (slot INTEGER PRIMARY KEY CHECK (slot = 1), run_id TEXT NOT NULL, configuration_revision INTEGER NOT NULL, verification INTEGER NOT NULL, state TEXT NOT NULL)",
    );
    database
      .prepare(
        "INSERT OR IGNORE INTO workspace (id,revision,generation,configuration) VALUES (1,0,0,?)",
      )
      .run(JSON.stringify({ revision: 0, repositories: [] }));
  }

  close(): void {
    this.database?.close();
    this.database = undefined;
  }

  schemaVersion(): number {
    return userVersion(this.connection());
  }

  transaction<T>(mode: "DEFERRED" | "IMMEDIATE", work: () => T): T {
    const database = this.connection();
    database.exec(`BEGIN ${mode}`);
    try {
      const result = work();
      database.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        database.exec("ROLLBACK");
      } catch {}
      throw error;
    }
  }

  private workspaceRow(): Record<string, unknown> {
    const row = this.connection()
      .prepare(
        `SELECT workspace.revision,workspace.configuration,workspace.collection,workspace.generation,refresh_progress.state AS refresh FROM workspace LEFT JOIN refresh_progress ON ${CURRENT_REFRESH} WHERE workspace.id=1`,
      )
      .get();
    if (!row)
      throw new BoardError(
        "store_unreadable",
        "The BigBoard store has no workspace. Remove the store folder to start again.",
      );
    return row;
  }

  configuration(): SourceConfiguration {
    return readConfiguration(this.workspaceRow().configuration);
  }

  configurationOrEmpty(): SourceConfiguration {
    const row = this.workspaceRow();
    try {
      return readConfiguration(row.configuration);
    } catch {
      return { revision: Number(row.revision), repositories: [] };
    }
  }

  collectionOrNull(): CollectedWorkspace | null {
    const { collection } = this.workspaceRow();
    if (collection === null) return null;
    try {
      return readCollection(collection);
    } catch (error) {
      if (error instanceof BoardError) return null;
      throw error;
    }
  }

  workspace(): Workspace {
    const row = this.workspaceRow();
    return {
      generation: Number(row.generation),
      timezone: this.deps.timezone(),
      configuration: readConfiguration(row.configuration),
      collection: row.collection === null ? null : readCollection(row.collection),
      refresh: this.readProgressState(row.refresh),
    };
  }

  readProgressState(state: unknown): RefreshProgress | null {
    if (state === null || state === undefined) return null;
    const progress = readProgress(state);
    if (!progress) return null;
    const deadline = Date.parse(progress.startedAt) + ABANDONED_RUN_AFTER;
    if (progress.status === "running" && this.deps.now().getTime() >= deadline) {
      return {
        ...progress,
        status: "failed",
        finishedAt: new Date(deadline).toISOString(),
        message:
          "Source refresh was interrupted or exceeded its time limit. Refresh again to collect sources.",
      };
    }
    return progress;
  }

  boardFreshness(
    boardId: string,
  ): { revision: number; generation: number; refresh: unknown } | null {
    const row = this.connection()
      .prepare(
        `SELECT boards.revision, workspace.generation, refresh_progress.state AS refresh FROM boards CROSS JOIN workspace LEFT JOIN refresh_progress ON ${CURRENT_REFRESH} WHERE boards.id=? AND workspace.id=1`,
      )
      .get(boardId);
    return row
      ? { revision: Number(row.revision), generation: Number(row.generation), refresh: row.refresh }
      : null;
  }

  replaceConfiguration(
    current: SourceConfiguration,
    next: SourceConfiguration,
    collection: CollectedWorkspace | null,
  ): void {
    const result = this.connection()
      .prepare(
        "UPDATE workspace SET revision=?,generation=generation+1,configuration=?,collection=? WHERE id=1 AND revision=?",
      )
      .run(
        next.revision,
        JSON.stringify(next),
        collection ? JSON.stringify(collection) : null,
        current.revision,
      );
    if (Number(result.changes) !== 1) throw settingsChanged();
    this.connection().prepare("DELETE FROM refresh_progress WHERE slot=1").run();
  }

  runningElsewhere(configurationRevision: number): string | null {
    const other = this.connection()
      .prepare(
        `SELECT refresh_progress.run_id,refresh_progress.state FROM refresh_progress JOIN workspace ON workspace.id=1 AND ${CURRENT_RUN} WHERE refresh_progress.slot=1 AND workspace.revision=?`,
      )
      .get(configurationRevision);
    return other && this.readProgressState(other.state)?.status === "running"
      ? String(other.run_id)
      : null;
  }

  claimRefresh(configurationRevision: number, progress: RefreshProgress): number {
    const started = this.connection()
      .prepare(
        "UPDATE workspace SET verification=verification+1 WHERE id=1 AND revision=? RETURNING verification",
      )
      .get(configurationRevision);
    if (!started)
      throw new BoardError(
        "configuration_conflict",
        "Source settings changed. Read the settings and retry refresh.",
      );
    const verification = Number(started.verification);
    this.connection()
      .prepare(
        "INSERT INTO refresh_progress (slot,run_id,configuration_revision,verification,state) VALUES (1,?,?,?,?) ON CONFLICT(slot) DO UPDATE SET run_id=excluded.run_id,configuration_revision=excluded.configuration_revision,verification=excluded.verification,state=excluded.state",
      )
      .run(progress.id, configurationRevision, verification, JSON.stringify(progress));
    return verification;
  }

  writeProgress(progress: RefreshProgress): void {
    this.connection()
      .prepare("UPDATE refresh_progress SET state=? WHERE slot=1 AND run_id=?")
      .run(JSON.stringify(progress), progress.id);
  }

  progressOf(runId: string): RefreshProgress | null {
    const row = this.connection()
      .prepare("SELECT state FROM refresh_progress WHERE slot=1 AND run_id=?")
      .get(runId);
    return row ? this.readProgressState(row.state) : null;
  }

  storeCollection(
    collection: CollectedWorkspace,
    configurationRevision: number,
    verification: number,
  ): boolean {
    const result = this.connection()
      .prepare(
        "UPDATE workspace SET collection=?,generation=generation+1 WHERE id=1 AND revision=? AND verification=?",
      )
      .run(JSON.stringify(collection), configurationRevision, verification);
    return Number(result.changes) === 1;
  }
}

export function settingsChanged(): BoardError {
  return new BoardError("configuration_conflict", SETTINGS_CHANGED);
}
