import type { Dependencies } from "../dependencies";
import { BoardError } from "../errors";
import type { ConfiguredRepository, DiscoveredRepository, SourceConfiguration } from "../shared";
import type { Boards } from "../store/boards";
import { type StoreDatabase, settingsChanged } from "../store/database";
import { SECOND } from "../time";

const SELECTION_TIMEOUT = 45 * SECOND;
const DESCRIBE_AT_ONCE = 4;
export const MAX_REPOSITORIES = 100;

export interface SourceChanges {
  paths?: string[];
  importNative?: boolean;
  add?: string[];
  remove?: string[];
  fetch?: boolean;
  expectedRevision?: number;
}

type Selection = { kind: "paths"; paths: string[] } | { kind: "native" };

export class SourceSettings {
  constructor(
    private readonly database: StoreDatabase,
    private readonly boards: Boards,
    private readonly deps: Pick<
      Dependencies,
      "describeRepository" | "importNativeSources" | "discoverRepositories"
    >,
  ) {}

  async discover(
    roots: string[],
  ): Promise<{ roots: string[]; repositories: DiscoveredRepository[] }> {
    const signal = AbortSignal.timeout(SELECTION_TIMEOUT);
    const configured = new Set(this.database.sources().repositories.map(repo => repo.id));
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
      if (signal.aborted)
        throw new BoardError(
          "invalid_sources",
          "Clone discovery timed out. Search narrower folders.",
        );
      if (error instanceof BoardError) throw error;
      throw new BoardError("invalid_sources", "The folders could not be searched.");
    }
  }

  async configure(changes: SourceChanges): Promise<SourceConfiguration> {
    const current = this.database.sourcesOrEmpty();
    if (changes.expectedRevision !== undefined && changes.expectedRevision !== current.revision)
      throw settingsChanged();
    const fetch = changes.fetch ?? current.fetch !== false;
    const selecting =
      changes.importNative === true ||
      changes.paths !== undefined ||
      changes.add !== undefined ||
      changes.remove !== undefined;
    if (changes.fetch !== undefined && !selecting) return this.setFetch(current, fetch);
    const repositories = await this.describe(this.selection(current, changes));
    const unique = new Map<string, ConfiguredRepository>();
    for (const repo of repositories) if (!unique.has(repo.id)) unique.set(repo.id, repo);
    if (unique.size > MAX_REPOSITORIES)
      throw new BoardError(
        "too_many_sources",
        `Select at most ${MAX_REPOSITORIES} repositories per workspace.`,
      );
    const next: SourceConfiguration = {
      revision: current.revision + 1,
      repositories: [...unique.values()].sort((a, b) => a.id.localeCompare(b.id)),
      ...(fetch ? {} : { fetch: false }),
    };
    this.database.transaction("IMMEDIATE", () => {
      this.database.replaceConfiguration(current, next, null);
      this.boards.showAllWhereRemoved(new Set(next.repositories.map(repo => repo.id)));
    });
    return next;
  }

  private selection(
    current: SourceConfiguration,
    { paths, importNative = false, ...changes }: SourceChanges,
  ): Selection {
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
      return {
        kind: "paths",
        paths: [
          ...current.repositories.filter(repo => !removed.has(repo.id)).map(repo => repo.path),
          ...(changes.add ?? []),
        ],
      };
    }
    if (importNative === (paths !== undefined))
      throw new BoardError(
        "invalid_sources",
        "Provide paths, import_native, or add_paths and remove, choosing one way to select repositories.",
      );
    return paths === undefined ? { kind: "native" } : { kind: "paths", paths };
  }

  private async describe(selection: Selection): Promise<ConfiguredRepository[]> {
    const signal = AbortSignal.timeout(SELECTION_TIMEOUT);
    try {
      if (selection.kind === "native") return await this.deps.importNativeSources(signal);
      const repositories: ConfiguredRepository[] = [];
      for (let offset = 0; offset < selection.paths.length; offset += DESCRIBE_AT_ONCE) {
        signal.throwIfAborted();
        repositories.push(
          ...(await Promise.all(
            selection.paths
              .slice(offset, offset + DESCRIBE_AT_ONCE)
              .map(path => this.deps.describeRepository(path, signal)),
          )),
        );
      }
      return repositories;
    } catch (error) {
      if (signal.aborted)
        throw new BoardError(
          "invalid_sources",
          "Repository selection import timed out. Configure explicit clone paths or narrow the native selection.",
        );
      if (error instanceof BoardError) throw error;
      throw new BoardError("invalid_sources", "The repository selection could not be imported.");
    }
  }

  private setFetch(current: SourceConfiguration, fetch: boolean): SourceConfiguration {
    if (fetch === (current.fetch !== false)) return current;
    const next: SourceConfiguration = {
      revision: current.revision + 1,
      repositories: current.repositories,
      ...(fetch ? {} : { fetch: false }),
    };
    this.database.transaction("IMMEDIATE", () => {
      const { collection } = this.database.workspace();
      const kept =
        collection && collection.configRevision === current.revision
          ? { ...collection, configRevision: next.revision }
          : null;
      this.database.replaceConfiguration(current, next, kept);
    });
    return next;
  }
}
