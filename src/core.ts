import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { machineTimezone } from "./calendar";
import { BoardError, describeError } from "./errors";
import {
  projectAreas,
  projectCoverage,
  projectDigest,
  projectEvidence,
  projectPeople,
  projectSnapshot,
  snapshotIdFor,
  validateQuery,
} from "./projection";
import {
  collectGitHistory,
  describeRepository,
  discoverRepositories,
  fetchRepository,
  importNativeSources,
  probeRepository,
} from "./sources/git";

export { BoardError } from "./errors";

import type {
  ActivityDigest,
  AreasResult,
  BoardMetric,
  BoardQuery,
  BoardSnapshot,
  BoardUnchanged,
  CollectedWorkspace,
  ConfiguredRepository,
  DiscoveredRepository,
  EvidenceResult,
  GitCollectionResult,
  PanelWorkspace,
  PeopleResult,
  RefreshProgress,
  SourceConfiguration,
} from "./shared";
import {
  AUTO_REFRESH_HOURS,
  COLLECTION_DAYS,
  FETCH_INTERVAL_MINUTES,
  OPEN_WAIT_SECONDS,
} from "./shared";

export type { EvidenceResult } from "./shared";

const DAY = 86_400_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DEFAULT_QUERY: BoardQuery = { days: 7, repository: "all", compare: false };
export const SCHEMA_VERSION = 2;
const SUPERSEDED =
  "Source settings or collected data changed while refreshing. Read the board and refresh again if needed.";
const UNSAVED_BOARD_ID = "00000000-0000-0000-0000-000000000000";

interface SavedBoard {
  version: 2;
  boardId: string;
  revision: number;
  updatedAt: string;
  query: BoardQuery;
}
interface Dependencies {
  now?: () => Date;
  describeRepository?: typeof describeRepository;
  importNativeSources?: typeof importNativeSources;
  discoverRepositories?: typeof discoverRepositories;
  collectGitHistory?: typeof collectGitHistory;
  probeRepository?: typeof probeRepository;
  fetchRepository?: typeof fetchRepository;
  timezone?: () => string;
}
type Probes = Map<string, Awaited<ReturnType<typeof probeRepository>> & { fetchFailed?: boolean }>;
type ProgressListener = (progress: RefreshProgress) => void;
interface RefreshRun {
  revision: number;
  listeners: Set<ProgressListener>;
  result: Promise<RefreshResult>;
}
export interface RefreshResult {
  joined?: true;
  collectionId: string;
  collectedAt: string;
  configurationRevision: number;
  repositoryCount: number;
  complete: boolean;
  notFetched: string[];
  note: string;
}

export function stateDirectory(): string {
  const configuredBase = process.env.XDG_STATE_HOME;
  const base =
    configuredBase && isAbsolute(configuredBase)
      ? configuredBase
      : join(homedir(), ".local", "state");
  return process.env.BIGBOARD_STATE_DIR || join(base, "bigboard-mcp-app");
}
export class BoardStore {
  private database?: DatabaseSync;
  private run: RefreshRun | null = null;
  private fetchAttempts = new Map<string, number>();
  private deps: Required<Dependencies>;

  constructor(
    public readonly directory = stateDirectory(),
    dependencies: Dependencies = {},
  ) {
    this.deps = {
      now: () => new Date(),
      describeRepository,
      importNativeSources,
      discoverRepositories,
      collectGitHistory,
      probeRepository,
      fetchRepository,
      timezone: machineTimezone,
      ...dependencies,
    };
  }
  private db(): DatabaseSync {
    if (!this.database) {
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      const database = new DatabaseSync(join(this.directory, "boards.sqlite"));
      try {
        database.exec("PRAGMA busy_timeout = 2000");
        const version = Number(database.prepare("PRAGMA user_version").get()!.user_version);
        if (version > SCHEMA_VERSION)
          throw new BoardError(
            "store_version",
            `This BigBoard store uses schema ${version}, written by a newer BigBoard. This copy reads up to schema ${SCHEMA_VERSION}. Update this copy of BigBoard; the store was left unchanged.`,
          );
        if (version < SCHEMA_VERSION) database.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
        this.prepare(database);
      } catch (error) {
        database.close();
        throw error;
      }
      this.database = database;
    }
    return this.database;
  }
  private prepare(database: DatabaseSync): void {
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
  schemaVersion(): number {
    return Number(this.db().prepare("PRAGMA user_version").get()!.user_version);
  }
  sources(): SourceConfiguration {
    const row = this.db().prepare("SELECT configuration FROM workspace WHERE id = 1").get()!;
    return JSON.parse(String(row.configuration)) as SourceConfiguration;
  }
  async discover(
    roots: string[],
  ): Promise<{ roots: string[]; repositories: DiscoveredRepository[] }> {
    const signal = AbortSignal.timeout(45_000);
    const configured = new Set(this.sources().repositories.map(repo => repo.id));
    try {
      const found = await this.deps.discoverRepositories(roots, signal);
      return {
        roots,
        repositories: found.map(repo => ({
          id: repo.id,
          path: repo.path,
          defaultBranch: repo.defaultBranch,
          configured: configured.has(repo.id),
        })),
      };
    } catch (error) {
      throw new BoardError(
        "invalid_sources",
        signal.aborted
          ? "Clone discovery timed out. Search narrower folders."
          : error instanceof Error
            ? error.message
            : "The folders could not be searched.",
      );
    }
  }
  async configure(
    paths: string[] | undefined,
    importNative: boolean,
    expectedRevision?: number,
    changes: { add?: string[]; remove?: string[]; fetch?: boolean } = {},
  ): Promise<SourceConfiguration> {
    const current = this.sources();
    if (expectedRevision !== undefined && expectedRevision !== current.revision)
      throw new BoardError(
        "configuration_conflict",
        "Source settings changed. Call list_sources before updating them.",
      );
    const fetch = changes.fetch ?? current.fetch !== false;
    if (
      changes.fetch !== undefined &&
      !importNative &&
      paths === undefined &&
      changes.add === undefined &&
      changes.remove === undefined
    )
      return this.setFetch(current, fetch);
    if (changes.add !== undefined || changes.remove !== undefined) {
      if (importNative || paths !== undefined)
        throw new BoardError(
          "invalid_sources",
          "Use add_paths and remove on their own, without paths or import_native.",
        );
      const removed = new Set((changes.remove ?? []).map(id => id.toLowerCase()));
      const unknown = [...removed].filter(id => !current.repositories.some(repo => repo.id === id));
      if (unknown.length)
        throw new BoardError(
          "invalid_sources",
          `These repositories are not configured: ${unknown.join(", ")}. Call list_sources for current IDs.`,
        );
      paths = [
        ...current.repositories.filter(repo => !removed.has(repo.id)).map(repo => repo.path),
        ...(changes.add ?? []),
      ];
    }
    if (importNative === (paths !== undefined))
      throw new BoardError(
        "invalid_sources",
        "Provide paths, import_native, or add_paths and remove, choosing one way to select repositories.",
      );
    let repositories: ConfiguredRepository[];
    const signal = AbortSignal.timeout(45_000);
    try {
      if (importNative) repositories = await this.deps.importNativeSources(signal);
      else {
        repositories = [];
        for (let offset = 0; offset < paths!.length; offset += 4) {
          signal.throwIfAborted();
          repositories.push(
            ...(await Promise.all(
              paths!
                .slice(offset, offset + 4)
                .map(path => this.deps.describeRepository(path, signal)),
            )),
          );
        }
      }
    } catch (error) {
      throw new BoardError(
        "invalid_sources",
        signal.aborted
          ? "Repository selection import timed out. Configure explicit clone paths or narrow the native selection."
          : error instanceof Error
            ? error.message
            : "The repository selection could not be imported.",
      );
    }
    const unique = new Map<string, ConfiguredRepository>();
    for (const repo of repositories) if (!unique.has(repo.id)) unique.set(repo.id, repo);
    if (unique.size > 100)
      throw new BoardError("too_many_sources", "Select at most 100 repositories per workspace.");
    const configuration: SourceConfiguration = {
      revision: current.revision + 1,
      repositories: [...unique.values()].sort((a, b) => a.id.localeCompare(b.id)),
      ...(fetch ? {} : { fetch: false }),
    };
    this.db().exec("BEGIN IMMEDIATE");
    try {
      const result = this.db()
        .prepare(
          "UPDATE workspace SET revision=?,generation=generation+1,configuration=?,collection=NULL WHERE id=1 AND revision=?",
        )
        .run(configuration.revision, JSON.stringify(configuration), current.revision);
      if (Number(result.changes) !== 1)
        throw new BoardError(
          "configuration_conflict",
          "Source settings changed. Call list_sources before updating them.",
        );
      this.db().prepare("DELETE FROM refresh_progress WHERE slot=1").run();
      const retained = new Set(configuration.repositories.map(repo => repo.id));
      for (const row of this.db().prepare("SELECT id,state FROM boards").all()) {
        try {
          const saved = JSON.parse(String(row.state));
          if (saved.query.repository !== "all" && !retained.has(saved.query.repository)) {
            saved.query.repository = "all";
            saved.revision += 1;
            saved.updatedAt = this.deps.now().toISOString();
            this.db()
              .prepare("UPDATE boards SET revision=?,state=? WHERE id=?")
              .run(saved.revision, JSON.stringify(saved), String(row.id));
          }
        } catch {}
      }
      this.db().exec("COMMIT");
    } catch (error) {
      this.db().exec("ROLLBACK");
      throw error;
    }
    return configuration;
  }
  private setFetch(current: SourceConfiguration, fetch: boolean): SourceConfiguration {
    if (fetch === (current.fetch !== false)) return current;
    const configuration: SourceConfiguration = {
      revision: current.revision + 1,
      repositories: current.repositories,
      ...(fetch ? {} : { fetch: false }),
    };
    this.db().exec("BEGIN IMMEDIATE");
    try {
      const { collection } = this.workspace();
      const kept =
        collection && collection.configRevision === current.revision
          ? JSON.stringify({ ...collection, configRevision: configuration.revision })
          : null;
      const result = this.db()
        .prepare(
          "UPDATE workspace SET revision=?,generation=generation+1,configuration=?,collection=? WHERE id=1 AND revision=?",
        )
        .run(configuration.revision, JSON.stringify(configuration), kept, current.revision);
      if (Number(result.changes) !== 1)
        throw new BoardError(
          "configuration_conflict",
          "Source settings changed. Call list_sources before updating them.",
        );
      this.db().prepare("DELETE FROM refresh_progress WHERE slot=1").run();
      this.db().exec("COMMIT");
    } catch (error) {
      this.db().exec("ROLLBACK");
      throw error;
    }
    return configuration;
  }
  private fetches(configuration: SourceConfiguration): boolean {
    return configuration.fetch !== false && process.env.BIGBOARD_FETCH !== "0";
  }
  private async fetchAll(
    repositories: ConfiguredRepository[],
    signal: AbortSignal,
  ): Promise<{ failed: Set<string>; skipped: Set<string> }> {
    const failed = new Set<string>(),
      skipped = new Set<string>();
    const queue = [...repositories];
    await Promise.all(
      Array.from({ length: Math.min(6, queue.length) }, async () => {
        for (let repo = queue.shift(); repo; repo = queue.shift()) {
          if (signal.aborted) {
            skipped.add(repo.id);
            continue;
          }
          this.fetchAttempts.set(repo.id, this.deps.now().getTime());
          if (!(await this.deps.fetchRepository(repo, signal).catch(() => false)))
            failed.add(repo.id);
        }
      }),
    );
    return { failed, skipped };
  }
  async refresh(
    signal?: AbortSignal,
    onProgress?: ProgressListener,
    probes?: Probes,
  ): Promise<RefreshResult> {
    const active = this.run;
    if (active && active.revision === this.sources().revision) {
      if (onProgress) active.listeners.add(onProgress);
      try {
        return { ...(await active.result), joined: true };
      } finally {
        if (onProgress) active.listeners.delete(onProgress);
      }
    }
    const run: RefreshRun = {
      revision: this.sources().revision,
      listeners: new Set(onProgress ? [onProgress] : []),
      result: Promise.resolve(null as never),
    };
    run.result = this.collect(run, signal, probes);
    this.run = run;
    try {
      return await run.result;
    } finally {
      if (this.run === run) this.run = null;
    }
  }
  private async collect(
    run: RefreshRun,
    signal?: AbortSignal,
    probes?: Probes,
  ): Promise<RefreshResult> {
    const configuration = this.sources();
    if (!configuration.repositories.length)
      throw new BoardError(
        "sources_required",
        "Configure repository paths or import the native BigBoard selection before refreshing.",
      );
    const until = this.deps.now().toISOString();
    const progress: RefreshProgress = {
      id: randomUUID(),
      status: "running",
      startedAt: until,
      updatedAt: until,
      finishedAt: null,
      git: { completedRepositories: 0, totalRepositories: configuration.repositories.length },
      message: "Collecting Git history.",
    };
    let refreshEpoch: number;
    let elsewhere: string | null = null;
    this.db().exec("BEGIN IMMEDIATE");
    try {
      const other = this.db()
        .prepare(
          "SELECT refresh_progress.run_id,refresh_progress.state FROM refresh_progress JOIN workspace ON workspace.id=1 AND refresh_progress.configuration_revision=workspace.revision AND refresh_progress.verification=workspace.verification WHERE refresh_progress.slot=1 AND workspace.revision=?",
        )
        .get(configuration.revision);
      if (other && this.progress(other.state)?.status === "running")
        elsewhere = String(other.run_id);
    } catch (error) {
      this.db().exec("ROLLBACK");
      throw error;
    }
    if (elsewhere) {
      this.db().exec("ROLLBACK");
      return this.follow(elsewhere, configuration, run, signal);
    }
    try {
      const started = this.db()
        .prepare(
          "UPDATE workspace SET verification=verification+1 WHERE id=1 AND revision=? RETURNING verification",
        )
        .get(configuration.revision);
      if (!started)
        throw new BoardError(
          "configuration_conflict",
          "Source settings changed. Read the settings and retry refresh.",
        );
      refreshEpoch = Number(started.verification);
      this.db()
        .prepare(
          "INSERT INTO refresh_progress (slot,run_id,configuration_revision,verification,state) VALUES (1,?,?,?,?) ON CONFLICT(slot) DO UPDATE SET run_id=excluded.run_id,configuration_revision=excluded.configuration_revision,verification=excluded.verification,state=excluded.state",
        )
        .run(progress.id, configuration.revision, refreshEpoch, JSON.stringify(progress));
      this.db().exec("COMMIT");
    } catch (error) {
      this.db().exec("ROLLBACK");
      throw error;
    }
    const since = new Date(Date.parse(until) - COLLECTION_DAYS * DAY).toISOString();
    const boundedSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(150_000)])
      : AbortSignal.timeout(150_000);
    const notifyProgress = () => {
      for (const listener of run.listeners) {
        try {
          listener({ ...progress, git: { ...progress.git } });
        } catch {}
      }
    };
    const publishProgress = () => {
      progress.updatedAt = this.deps.now().toISOString();
      this.db()
        .prepare("UPDATE refresh_progress SET state=? WHERE slot=1 AND run_id=?")
        .run(JSON.stringify(progress), progress.id);
      notifyProgress();
    };
    const finishProgress = (status: RefreshProgress["status"], message: string) => {
      progress.status = status;
      progress.message = message;
      progress.finishedAt = this.deps.now().toISOString();
      publishProgress();
    };
    notifyProgress();
    try {
      const git: GitCollectionResult[] = [];
      const queue: ConfiguredRepository[] = [];
      let unfetched: Set<string> | null = null;
      if (!probes && this.fetches(configuration)) {
        progress.message = "Fetching default branches.";
        publishProgress();
        const { failed, skipped } = await this.fetchAll(
          configuration.repositories,
          AbortSignal.any([boundedSignal, AbortSignal.timeout(60_000)]),
        );
        unfetched = new Set([...failed, ...skipped]);
        boundedSignal.throwIfAborted();
        progress.message = "Collecting Git history.";
        publishProgress();
      }
      const prior = probes ? this.workspace().collection : null;
      const before = (id: string) =>
        prior?.configRevision === configuration.revision
          ? prior.git.find(value => value.repository.id === id)
          : undefined;
      const marked = ({ fetchFailed: _, ...result }: GitCollectionResult): GitCollectionResult => {
        const id = result.repository.id;
        const failed = unfetched
          ? unfetched.has(id)
          : (probes?.get(id)?.fetchFailed ?? before(id)?.fetchFailed ?? false);
        return failed ? { ...result, fetchFailed: true } : result;
      };
      for (const repo of configuration.repositories) {
        const collected = before(repo.id);
        const probe = probes?.get(repo.id);
        if (
          collected &&
          probe &&
          probe.revision !== null &&
          probe.revision === collected.revision &&
          (collected.complete || collected.shallow || collected.partial)
        ) {
          git.push(
            marked({
              ...collected,
              fetchedAt: probe.fetchedAt,
              records: collected.records.filter(record => record.timestamp >= since),
            }),
          );
          progress.git.completedRepositories += 1;
        } else queue.push(repo);
      }
      if (progress.git.completedRepositories) publishProgress();
      await Promise.all(
        Array.from({ length: Math.min(4, queue.length) }, async () => {
          for (let repo = queue.shift(); repo; repo = queue.shift()) {
            boundedSignal.throwIfAborted();
            try {
              const result = await this.deps.collectGitHistory(repo, {
                since,
                until,
                signal: boundedSignal,
              });
              git.push(
                marked(
                  result.revision === null && probes?.has(repo.id)
                    ? { ...result, fetchedAt: probes.get(repo.id)!.fetchedAt }
                    : result,
                ),
              );
            } catch {
              git.push(
                marked({
                  repository: repo,
                  revision: null,
                  ref: `refs/remotes/${repo.remote}/${repo.defaultBranch}`,
                  shallow: false,
                  partial: false,
                  complete: false,
                  linesComplete: false,
                  records: [],
                  error:
                    "Git history could not be read. Check the selected clone and default remote branch.",
                }),
              );
            }
            if (progress.status === "running") {
              progress.git.completedRepositories += 1;
              publishProgress();
            }
          }
        }),
      );
      boundedSignal.throwIfAborted();
      const collection: CollectedWorkspace = {
        id: randomUUID(),
        configRevision: configuration.revision,
        generatedAt: this.deps.now().toISOString(),
        since,
        until,
        git: git.sort((a, b) => a.repository.id.localeCompare(b.repository.id)),
      };
      const result = this.db()
        .prepare(
          "UPDATE workspace SET collection=?,generation=generation+1 WHERE id=1 AND revision=? AND verification=?",
        )
        .run(JSON.stringify(collection), configuration.revision, refreshEpoch);
      if (Number(result.changes) !== 1) throw new BoardError("refresh_superseded", SUPERSEDED);
      const outcome = this.outcome(configuration, collection);
      finishProgress(
        "complete",
        outcome.complete
          ? "Sources refreshed."
          : "Sources refreshed with coverage gaps. Check source coverage for details.",
      );
      return outcome;
    } catch (error) {
      finishProgress(
        signal?.aborted ? "cancelled" : "failed",
        error instanceof BoardError && error.code === "refresh_superseded"
          ? "Refresh was superseded by newer source settings or another refresh."
          : signal?.aborted
            ? "Source refresh was cancelled. Previous Git evidence remains available."
            : boundedSignal.aborted
              ? "Source refresh timed out. Previous Git evidence remains available."
              : "Source refresh could not finish. Check source coverage and retry.",
      );
      if (error instanceof BoardError) throw error;
      const described = describeError(error);
      if (described.code === "store_busy") throw new BoardError(described.code, described.message);
      throw new BoardError(
        "refresh_cancelled",
        "Source refresh was cancelled or timed out. Previous Git evidence remains available.",
      );
    }
  }
  private outcome(
    configuration: SourceConfiguration,
    collection: CollectedWorkspace,
  ): RefreshResult {
    const complete = projectCoverage(configuration.repositories, collection).every(
      repo => repo.historyComplete && repo.linesComplete,
    );
    const notFetched = collection.git.filter(git => git.fetchFailed).map(git => git.repository.id);
    const note = complete
      ? "Git history collection completed."
      : "Collection completed with coverage gaps; inspect the board's repository coverage.";
    return {
      collectionId: collection.id,
      collectedAt: collection.generatedAt,
      configurationRevision: configuration.revision,
      repositoryCount: configuration.repositories.length,
      complete,
      notFetched,
      note: notFetched.length
        ? `${note} ${notFetched.length} of ${configuration.repositories.length} default branches could not be fetched, so those clones show their last fetched history.`
        : note,
    };
  }
  private async follow(
    runId: string,
    configuration: SourceConfiguration,
    run: RefreshRun,
    signal?: AbortSignal,
  ): Promise<RefreshResult> {
    let heard = "";
    for (;;) {
      const row = this.db()
        .prepare("SELECT state FROM refresh_progress WHERE slot=1 AND run_id=?")
        .get(runId);
      const progress = row ? this.progress(row.state) : null;
      if (!progress) throw new BoardError("refresh_superseded", SUPERSEDED);
      const state = `${progress.status}:${progress.git.completedRepositories}`;
      if (state !== heard) {
        heard = state;
        for (const listener of run.listeners) {
          try {
            listener({ ...progress, git: { ...progress.git } });
          } catch {}
        }
      }
      if (progress.status === "complete") {
        const workspace = this.workspace();
        if (!workspace.collection || workspace.configuration.revision !== configuration.revision)
          throw new BoardError("refresh_superseded", SUPERSEDED);
        return { ...this.outcome(configuration, workspace.collection), joined: true };
      }
      if (progress.status !== "running")
        throw new BoardError(
          "refresh_failed",
          `A refresh running in another BigBoard process did not finish. ${progress.message}`,
        );
      if (signal?.aborted)
        throw new BoardError(
          "refresh_cancelled",
          "Stopped waiting for a refresh running in another BigBoard process. That refresh continues.",
        );
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  }
  private progress(state: unknown): RefreshProgress | null {
    if (state === null) return null;
    const progress: RefreshProgress = JSON.parse(String(state));
    if ("github" in progress) return null;
    const deadline = Date.parse(progress.startedAt) + 180_000;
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
  private workspace() {
    const row = this.db()
      .prepare(
        "SELECT workspace.configuration,workspace.collection,workspace.generation,refresh_progress.state AS refresh FROM workspace LEFT JOIN refresh_progress ON refresh_progress.slot=1 AND refresh_progress.configuration_revision=workspace.revision AND refresh_progress.verification=workspace.verification WHERE workspace.id=1",
      )
      .get()!;
    try {
      return {
        generation: Number(row.generation),
        timezone: this.deps.timezone(),
        configuration: JSON.parse(String(row.configuration)) as SourceConfiguration,
        collection:
          row.collection === null
            ? null
            : (JSON.parse(String(row.collection)) as CollectedWorkspace),
        refresh: this.progress(row.refresh),
      };
    } catch {
      throw new BoardError(
        "collection_unreadable",
        "The collected evidence could not be read. Reconfigure sources to rebuild it.",
      );
    }
  }
  private load(boardId: string): SavedBoard {
    if (!UUID.test(boardId))
      throw new BoardError("invalid_board_id", "Use the boardId returned by open_board.");
    const row = this.db().prepare("SELECT revision,state FROM boards WHERE id=?").get(boardId);
    if (!row)
      throw new BoardError(
        "board_not_found",
        "This board was not found. Call open_board without an ID to create one.",
      );
    try {
      const saved = JSON.parse(String(row.state));
      if (
        (saved.version !== 1 && saved.version !== 2) ||
        saved.boardId !== boardId ||
        !Number.isSafeInteger(saved.revision) ||
        saved.revision < 1 ||
        saved.revision !== row.revision ||
        !Number.isFinite(Date.parse(saved.updatedAt))
      )
        throw new Error();
      if (saved.version === 1) {
        saved.version = 2;
        saved.query.repository = "all";
        saved.revision += 1;
        saved.updatedAt = this.deps.now().toISOString();
        this.db()
          .prepare("UPDATE boards SET revision=?,state=? WHERE id=? AND revision=?")
          .run(saved.revision, JSON.stringify(saved), boardId, row.revision);
        return this.load(boardId);
      }
      return { ...saved, query: validateQuery(saved.query) };
    } catch {
      throw new BoardError(
        "board_unreadable",
        "The saved board could not be read. Create a new board to continue.",
      );
    }
  }
  private snapshot(saved: SavedBoard, workspace = this.workspace()): BoardSnapshot {
    return projectSnapshot(saved, workspace);
  }
  panelWorkspace(): PanelWorkspace {
    const { generation, timezone, configuration, collection } = this.workspace();
    const withoutPath = ({ id, remote, defaultBranch }: ConfiguredRepository) => ({
      id,
      remote,
      defaultBranch,
    });
    return {
      generation,
      timezone,
      configuration: {
        revision: configuration.revision,
        repositories: configuration.repositories.map(withoutPath),
      },
      collection: collection && {
        ...collection,
        git: collection.git.map(git => ({
          ...git,
          repository: withoutPath(git.repository),
          records: git.records.map(record => ({ ...record, files: [] })),
        })),
      },
    };
  }
  async open(boardId?: string): Promise<BoardSnapshot> {
    if (boardId !== undefined) return this.read(boardId);
    const saved: SavedBoard = {
      version: 2,
      boardId: randomUUID(),
      revision: 1,
      updatedAt: this.deps.now().toISOString(),
      query: { ...DEFAULT_QUERY },
    };
    this.db()
      .prepare("INSERT INTO boards (id,revision,state) VALUES (?,?,?)")
      .run(saved.boardId, saved.revision, JSON.stringify(saved));
    return this.snapshot(saved);
  }
  async read(boardId: string): Promise<BoardSnapshot>;
  async read(boardId: string, knownSnapshotId?: string): Promise<BoardSnapshot | BoardUnchanged>;
  async read(boardId: string, knownSnapshotId?: string): Promise<BoardSnapshot | BoardUnchanged> {
    if (knownSnapshotId !== undefined) {
      const row = this.db()
        .prepare(
          "SELECT boards.revision, workspace.generation, refresh_progress.state AS refresh FROM boards CROSS JOIN workspace LEFT JOIN refresh_progress ON refresh_progress.slot=1 AND refresh_progress.configuration_revision=workspace.revision AND refresh_progress.verification=workspace.verification WHERE boards.id=? AND workspace.id=1",
        )
        .get(boardId);
      if (
        row &&
        knownSnapshotId === snapshotIdFor(boardId, Number(row.revision), Number(row.generation))
      ) {
        return {
          unchanged: true,
          snapshotId: knownSnapshotId,
          refresh: this.progress(row.refresh),
        };
      }
    }
    const { saved, workspace } = this.boardState(boardId);
    return this.snapshot(saved, workspace);
  }
  async update(
    boardId: string,
    expectedRevision: number,
    patch: Partial<BoardQuery>,
  ): Promise<BoardSnapshot> {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1)
      throw new BoardError("invalid_revision", "Use the revision returned by read_board.");
    const saved = this.load(boardId);
    if (saved.revision !== expectedRevision) this.conflict(saved.revision);
    const query = validateQuery({ ...saved.query, ...patch });
    if (
      query.repository !== "all" &&
      !this.sources().repositories.some(repo => repo.id === query.repository)
    )
      throw new BoardError(
        "repository_not_configured",
        "Choose a repository returned by list_sources.",
      );
    if (JSON.stringify(query) === JSON.stringify(saved.query)) return this.snapshot(saved);
    const next: SavedBoard = {
      ...saved,
      query,
      revision: saved.revision + 1,
      updatedAt: this.deps.now().toISOString(),
    };
    const changed = this.db()
      .prepare("UPDATE boards SET revision=?,state=? WHERE id=? AND revision=?")
      .run(next.revision, JSON.stringify(next), boardId, expectedRevision);
    if (Number(changed.changes) !== 1) this.conflict(this.load(boardId).revision);
    return this.snapshot(next);
  }
  private conflict(revision: number): never {
    throw new BoardError(
      "revision_conflict",
      `Board revision ${revision} is current. Call read_board, then retry with that revision.`,
    );
  }
  private boardState(boardId: string) {
    const db = this.db();
    db.exec("BEGIN");
    try {
      const saved = this.load(boardId);
      const workspace = this.workspace();
      db.exec("COMMIT");
      return { saved, workspace };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  view(query: BoardQuery) {
    const workspace = this.workspace();
    const validated = validateQuery(query);
    if (
      validated.repository !== "all" &&
      !workspace.configuration.repositories.some(repo => repo.id === validated.repository)
    )
      throw new BoardError(
        "repository_not_configured",
        "Choose a repository returned by list_sources.",
      );
    const board = projectSnapshot(
      {
        boardId: UNSAVED_BOARD_ID,
        revision: 1,
        updatedAt: this.deps.now().toISOString(),
        query: validated,
      },
      workspace,
    );
    return {
      board,
      people: (sort?: BoardMetric, cursor?: string): PeopleResult =>
        projectPeople(board, workspace, board.snapshotId, cursor, sort),
      areas: (): AreasResult => projectAreas(board, workspace, board.snapshotId),
      evidence: (bucketStart?: string, cursor?: string, personId?: string): EvidenceResult =>
        projectEvidence(board, workspace, board.snapshotId, bucketStart, cursor, personId),
    };
  }
  async bringUpToDate(waitMilliseconds = OPEN_WAIT_SECONDS * 1000): Promise<boolean> {
    if (process.env.BIGBOARD_AUTO_REFRESH === "0") return false;
    const { configuration, collection, refresh } = this.workspace();
    if (!configuration.repositories.length) return false;
    if (!collection || collection.configRevision !== configuration.revision) {
      this.refreshIfStale();
      return false;
    }
    if (
      refresh?.finishedAt &&
      refresh.status !== "complete" &&
      this.deps.now().getTime() - Date.parse(refresh.finishedAt) < 600_000
    )
      return false;
    const started = Date.now();
    let probes: Probes | undefined;
    if (!this.run && refresh?.status !== "running") {
      const remaining = () => Math.max(1, waitMilliseconds - (Date.now() - started));
      const probe = async (): Promise<Probes> => {
        const signal = AbortSignal.timeout(Math.min(15_000, remaining()));
        return new Map(
          await Promise.all(
            configuration.repositories.map(
              async repo => [repo.id, await this.deps.probeRepository(repo, signal)] as const,
            ),
          ),
        );
      };
      probes = await probe();
      if (this.fetches(configuration)) {
        const now = this.deps.now().getTime();
        const last = (repo: ConfiguredRepository) =>
          Math.max(
            Date.parse(probes!.get(repo.id)!.fetchedAt ?? "") || 0,
            this.fetchAttempts.get(repo.id) ?? 0,
          );
        const due = configuration.repositories
          .filter(repo => now - last(repo) >= FETCH_INTERVAL_MINUTES * 60_000)
          .sort((a, b) => last(a) - last(b));
        if (due.length) {
          const { failed, skipped } = await this.fetchAll(
            due,
            AbortSignal.timeout(Math.min(20_000, remaining())),
          );
          probes = await probe();
          for (const repo of due)
            if (!skipped.has(repo.id)) probes.get(repo.id)!.fetchFailed = failed.has(repo.id);
        }
      }
      const moved = configuration.repositories.some(repo => {
        const collected = collection.git.find(value => value.repository.id === repo.id);
        const found = probes!.get(repo.id)!;
        return (
          !collected ||
          (collected.revision !== null && collected.revision !== found.revision) ||
          (collected.fetchedAt ?? null) !== found.fetchedAt ||
          (found.fetchFailed !== undefined && found.fetchFailed !== Boolean(collected.fetchFailed))
        );
      });
      if (!moved) {
        this.refreshIfStale();
        return false;
      }
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<boolean>(resolve => {
      timer = setTimeout(
        () => resolve(false),
        Math.max(0, waitMilliseconds - (Date.now() - started)),
      );
    });
    try {
      return await Promise.race([
        this.refresh(undefined, undefined, probes).then(
          () => true,
          () => false,
        ),
        waited,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  refreshIfStale(): boolean {
    if (this.run || process.env.BIGBOARD_AUTO_REFRESH === "0") return false;
    const { configuration, collection, refresh } = this.workspace();
    const now = this.deps.now().getTime();
    if (!configuration.repositories.length || refresh?.status === "running") return false;
    if (
      refresh?.finishedAt &&
      refresh.status !== "complete" &&
      now - Date.parse(refresh.finishedAt) < 600_000
    )
      return false;
    if (
      collection &&
      collection.configRevision === configuration.revision &&
      now - Date.parse(collection.generatedAt) < AUTO_REFRESH_HOURS * 3_600_000
    )
      return false;
    void this.refresh().catch(() => {});
    return true;
  }
  async areas(boardId: string, snapshotId: string): Promise<AreasResult> {
    const { saved, workspace } = this.boardState(boardId);
    return projectAreas(this.snapshot(saved, workspace), workspace, snapshotId);
  }
  async digest(days: number, repository: string, compare: boolean): Promise<ActivityDigest> {
    return projectDigest(
      { days, repository, compare },
      this.workspace(),
      this.deps.now().toISOString(),
    );
  }
  async people(
    boardId: string,
    snapshotId: string,
    cursor?: string,
    sort?: BoardMetric,
  ): Promise<PeopleResult> {
    const { saved, workspace } = this.boardState(boardId);
    return projectPeople(this.snapshot(saved, workspace), workspace, snapshotId, cursor, sort);
  }
  async evidence(
    boardId: string,
    snapshotId: string,
    bucketStart?: string,
    cursor?: string,
    personId?: string,
  ): Promise<EvidenceResult> {
    const { saved, workspace } = this.boardState(boardId);
    return projectEvidence(
      this.snapshot(saved, workspace),
      workspace,
      snapshotId,
      bucketStart,
      cursor,
      personId,
    );
  }
  close(): void {
    this.database?.close();
    this.database = undefined;
  }
}
