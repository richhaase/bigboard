import { type Dependencies, withDefaults } from "./dependencies";
import { BoardError } from "./errors";
import {
  projectAreas,
  projectDigest,
  projectEvidence,
  projectPeople,
  projectSnapshot,
  snapshotIdFor,
  validateQuery,
} from "./projection";
import { Fetcher } from "./refresh/fetch";
import { Freshness } from "./refresh/freshness";
import type { ProgressListener } from "./refresh/progress";
import { type Probes, Refresher, type RefreshResult } from "./refresh/refresher";
import type {
  ActivityDigest,
  AreasResult,
  BoardMetric,
  BoardQuery,
  BoardSnapshot,
  BoardUnchanged,
  ConfiguredRepository,
  DiscoveredRepository,
  EvidenceResult,
  PanelWorkspace,
  PeopleResult,
  SourceConfiguration,
} from "./shared";
import { type SourceChanges, SourceSettings } from "./sources/settings";
import { Boards, revisionConflict, type SavedBoard } from "./store/boards";
import { StoreDatabase, type Workspace } from "./store/database";
import { stateDirectory } from "./store/paths";

export { BoardError } from "./errors";
export type { RefreshResult } from "./refresh/refresher";
export { SCHEMA_VERSION } from "./store/database";
export { stateDirectory } from "./store/paths";

const UNSAVED_BOARD_ID = "00000000-0000-0000-0000-000000000000";

function requireConfigured(repositories: ConfiguredRepository[], repository: string): void {
  if (repository !== "all" && !repositories.some(repo => repo.id === repository))
    throw new BoardError(
      "repository_not_configured",
      "Choose a repository returned by list_sources.",
    );
}

export class BoardStore {
  private readonly deps: Dependencies;
  private readonly database: StoreDatabase;
  private readonly boards: Boards;
  private readonly settings: SourceSettings;
  private readonly refresher: Refresher;
  private readonly freshness: Freshness;

  constructor(
    public readonly directory = stateDirectory(),
    dependencies: Partial<Dependencies> = {},
  ) {
    this.deps = withDefaults(dependencies);
    this.database = new StoreDatabase(directory, this.deps);
    this.boards = new Boards(this.database, this.deps);
    this.settings = new SourceSettings(this.database, this.boards, this.deps);
    const fetcher = new Fetcher(this.deps);
    this.refresher = new Refresher(this.database, fetcher, this.deps);
    this.freshness = new Freshness(this.database, fetcher, this.refresher, this.deps);
  }

  close(): void {
    this.database.close();
  }

  schemaVersion(): number {
    return this.database.schemaVersion();
  }

  sources(): SourceConfiguration {
    return this.database.sources();
  }

  discover(roots: string[]): Promise<{ roots: string[]; repositories: DiscoveredRepository[] }> {
    return this.settings.discover(roots);
  }

  configure(
    paths: string[] | undefined,
    importNative: boolean,
    expectedRevision?: number,
    changes: SourceChanges = {},
  ): Promise<SourceConfiguration> {
    return this.settings.configure(paths, importNative, expectedRevision, changes);
  }

  refresh(
    signal?: AbortSignal,
    onProgress?: ProgressListener,
    probes?: Probes,
  ): Promise<RefreshResult> {
    return this.refresher.refresh(signal, onProgress, probes);
  }

  bringUpToDate(waitMilliseconds?: number): Promise<boolean> {
    return this.freshness.bringUpToDate(waitMilliseconds);
  }

  refreshIfStale(): boolean {
    return this.freshness.refreshIfStale();
  }

  panelWorkspace(): PanelWorkspace {
    const { generation, timezone, configuration, collection } = this.database.workspace();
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
    return projectSnapshot(this.boards.create(), this.database.workspace());
  }

  async read(boardId: string): Promise<BoardSnapshot>;
  async read(boardId: string, knownSnapshotId?: string): Promise<BoardSnapshot | BoardUnchanged>;
  async read(boardId: string, knownSnapshotId?: string): Promise<BoardSnapshot | BoardUnchanged> {
    if (knownSnapshotId !== undefined) {
      const current = this.database.boardFreshness(boardId);
      if (
        current &&
        knownSnapshotId === snapshotIdFor(boardId, current.revision, current.generation)
      ) {
        return {
          unchanged: true,
          snapshotId: knownSnapshotId,
          refresh: this.database.progress(current.refresh),
        };
      }
    }
    const { saved, workspace } = this.boardState(boardId);
    return projectSnapshot(saved, workspace);
  }

  async update(
    boardId: string,
    expectedRevision: number,
    patch: Partial<BoardQuery>,
  ): Promise<BoardSnapshot> {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1)
      throw new BoardError("invalid_revision", "Use the revision returned by read_board.");
    const saved = this.boards.load(boardId);
    if (saved.revision !== expectedRevision) throw revisionConflict(saved.revision);
    const query = validateQuery({ ...saved.query, ...patch });
    requireConfigured(this.database.sources().repositories, query.repository);
    const next =
      JSON.stringify(query) === JSON.stringify(saved.query)
        ? saved
        : this.boards.save(saved, query);
    return projectSnapshot(next, this.database.workspace());
  }

  view(query: BoardQuery) {
    const workspace = this.database.workspace();
    const validated = validateQuery(query);
    requireConfigured(workspace.configuration.repositories, validated.repository);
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

  async areas(boardId: string, snapshotId: string): Promise<AreasResult> {
    const { saved, workspace } = this.boardState(boardId);
    return projectAreas(projectSnapshot(saved, workspace), workspace, snapshotId);
  }

  async digest(days: number, repository: string, compare: boolean): Promise<ActivityDigest> {
    return projectDigest(
      { days, repository, compare },
      this.database.workspace(),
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
    return projectPeople(projectSnapshot(saved, workspace), workspace, snapshotId, cursor, sort);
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
      projectSnapshot(saved, workspace),
      workspace,
      snapshotId,
      bucketStart,
      cursor,
      personId,
    );
  }

  private boardState(boardId: string): { saved: SavedBoard; workspace: Workspace } {
    return this.database.transaction("DEFERRED", () => ({
      saved: this.boards.load(boardId),
      workspace: this.database.workspace(),
    }));
  }
}
