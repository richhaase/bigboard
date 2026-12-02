import { BoardError } from "../errors";
import type {
  ActivityRecord,
  AreasResult,
  AreaTotal,
  BoardHighlight,
  BoardMetric,
  BoardQuery,
  BoardSnapshot,
  BoardUnchanged,
  BoardViewMode,
  EvidenceResult,
  PanelTool,
  PanelToolArgs,
  PeopleResult,
  PersonSummary,
  SelectionContext,
} from "../shared";
import { OPEN_WAIT_SECONDS } from "../shared";
import { SECOND } from "../time";

const OPENING_GRACE_SECONDS = 15;
export const OPENING_WAIT_MILLISECONDS = (OPEN_WAIT_SECONDS + OPENING_GRACE_SECONDS) * SECOND;

export interface ToolResult {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: unknown;
}

export interface BoardBridge {
  connect(onResult: (result: ToolResult) => void, onTeardown?: () => void): Promise<void>;
  callTool<K extends PanelTool>(name: K, args: PanelToolArgs[K]): Promise<ToolResult>;
  updateContext(context: SelectionContext): Promise<void>;
  sendMessage(text: string): Promise<void>;
  close(): Promise<void>;
  onLocalMode?: () => void;
}

export interface BoardViewState {
  snapshot: BoardSnapshot | null;
  view: BoardViewMode;
  metric: BoardMetric;
  areas: AreaTotal[];
  areasSampled: boolean;
  selectedBucket: string | null;
  selectedPersonId: string | null;
  people: PersonSummary[];
  totalPeople: number;
  peopleNextCursor: string | null;
  peopleLoading: boolean;
  records: ActivityRecord[];
  totalRecords: number;
  evidenceNextCursor: string | null;
  phase: "connecting" | "waiting" | "overdue" | "ready";
  busy: boolean;
  sourceRefreshing: boolean;
  sourceRefreshPreviousId: string | null;
  evidenceLoading: boolean;
  contextReady: boolean;
  contextFailed: boolean;
  local: boolean;
  error: string | null;
  notice: string | null;
}

const SELECTION_RESET = {
  contextReady: false,
  contextFailed: false,
  error: null,
  notice: null,
} satisfies Partial<BoardViewState>;

function mergeById<T extends { id: string }>(existing: T[], incoming: T[], append: boolean): T[] {
  const rows = append ? [...existing, ...incoming] : incoming;
  return [...new Map(rows.map(row => [row.id, row])).values()];
}

export function selectionContext(
  snapshot: BoardSnapshot,
  bucketStart: string | null,
  view: BoardViewMode = "activity",
): SelectionContext {
  const bucket =
    view === "activity" ? snapshot.buckets.find(item => item.start === bucketStart) : undefined;
  return {
    boardId: snapshot.boardId,
    revision: snapshot.revision,
    snapshotId: snapshot.snapshotId,
    query: snapshot.query,
    scope: snapshot.scope,
    view,
    bucketStart: bucket?.start ?? null,
    recordIds: bucket?.recordIds.slice(0, 100) ?? [],
    recordIdsTruncated:
      bucket?.recordIdsTruncated === true || (bucket?.recordIds.length ?? 0) > 100,
  };
}

function throwIfToolError(result: ToolResult): void {
  if (!result.isError) return;
  const message =
    result.content?.find(item => item.type === "text")?.text ??
    "BigBoard could not complete the request.";
  const error = isObject(result.structuredContent) ? result.structuredContent.error : undefined;
  const code = isObject(error) ? error.code : undefined;
  throw typeof code === "string" ? new BoardError(code, message) : new Error(message);
}

function isBoard(value: unknown): value is BoardSnapshot {
  const board = value as BoardSnapshot | null | undefined;
  return Boolean(
    board &&
      typeof board === "object" &&
      typeof board.boardId === "string" &&
      typeof board.revision === "number" &&
      typeof board.snapshotId === "string" &&
      Array.isArray(board.buckets) &&
      board.query &&
      board.scope &&
      board.coverage &&
      board.totals &&
      board.configuration,
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isPage(value: Record<string, unknown>, rows: string, total: string): boolean {
  return (
    typeof value.snapshotId === "string" &&
    Array.isArray(value[rows]) &&
    typeof value[total] === "number" &&
    (value.nextCursor === null || typeof value.nextCursor === "string")
  );
}

function isUnchanged(value: unknown): value is BoardUnchanged {
  return isObject(value) && value.unchanged === true && typeof value.snapshotId === "string";
}

function isAreas(value: unknown): value is AreasResult {
  return isObject(value) && typeof value.snapshotId === "string" && Array.isArray(value.areas);
}

function isPeople(value: unknown): value is PeopleResult {
  return isObject(value) && isPage(value, "people", "totalPeople");
}

function isEvidence(value: unknown): value is EvidenceResult {
  return isObject(value) && isPage(value, "records", "totalRecords");
}

export function boardInResult(result: ToolResult): BoardSnapshot | undefined {
  if (result.isError) return undefined;
  if (isBoard(result.structuredContent)) return result.structuredContent;
  for (const item of result.content ?? []) {
    if (
      item.type !== "text" ||
      typeof item.text !== "string" ||
      !item.text.trimStart().startsWith("{")
    )
      continue;
    try {
      const parsed: unknown = JSON.parse(item.text);
      if (isBoard(parsed)) return parsed;
    } catch {}
  }
  return undefined;
}

export function snapshotFromResult(result: ToolResult): BoardSnapshot {
  throwIfToolError(result);
  const value = boardInResult(result);
  if (!value)
    throw new Error("BigBoard returned an unreadable board. Reopen it from the conversation.");
  return value;
}

export class BoardController {
  private state: BoardViewState = {
    snapshot: null,
    view: "activity",
    metric: "commits",
    areas: [],
    areasSampled: false,
    selectedBucket: null,
    selectedPersonId: null,
    people: [],
    totalPeople: 0,
    peopleNextCursor: null,
    peopleLoading: false,
    records: [],
    totalRecords: 0,
    evidenceNextCursor: null,
    phase: "connecting",
    busy: false,
    sourceRefreshing: false,
    sourceRefreshPreviousId: null,
    evidenceLoading: false,
    contextReady: false,
    contextFailed: false,
    local: false,
    error: null,
    notice: null,
  };
  private listeners = new Set<() => void>();
  private connected = false;
  private viewReady = false;
  private viewChosen = false;
  private destroyed = false;
  private syncing = false;
  private boardReadSequence = 0;
  private evidenceSequence = 0;
  private peopleSequence = 0;
  private areasSequence = 0;
  private contextSequence = 0;
  private contextQueue: Promise<void> = Promise.resolve();
  private poll: ReturnType<typeof setInterval> | null = null;
  private openingTimer: ReturnType<typeof setTimeout> | null = null;
  private reloadError: string | null = null;

  constructor(
    private bridge: BoardBridge,
    private pollMilliseconds = 2000,
    private openingWaitMilliseconds = OPENING_WAIT_MILLISECONDS,
  ) {
    bridge.onLocalMode = () => this.setState({ local: true, error: null });
  }

  getState = (): BoardViewState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private setState(patch: Partial<BoardViewState>): void {
    if (this.destroyed) return;
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  private clearEvidence(patch: Partial<BoardViewState> = {}): void {
    this.evidenceSequence += 1;
    this.setState({
      records: [],
      totalRecords: 0,
      evidenceNextCursor: null,
      evidenceLoading: false,
      ...patch,
    });
  }

  private clearPeople(): void {
    this.peopleSequence += 1;
    this.setState({
      people: [],
      totalPeople: 0,
      peopleNextCursor: null,
      peopleLoading: false,
      selectedPersonId: null,
    });
  }

  private context(): SelectionContext | null {
    const snapshot = this.state.snapshot;
    if (!snapshot) return null;
    return {
      ...selectionContext(snapshot, this.state.selectedBucket, this.state.view),
      ...(snapshot.unsaved ? { unsaved: true } : {}),
      ...(this.state.metric === "lines" ? { metric: "lines" as const } : {}),
      summary: {
        commits: snapshot.totals.commits,
        previousCommits: snapshot.totals.previousCommits,
        repositories: snapshot.repositories.slice(0, 5),
        people: this.state.people.slice(0, 5).map(person => ({
          name: person.name,
          commits: person.commits,
          previousCommits: person.previousCommits,
        })),
        highlights: snapshot.highlights,
      },
      ...(this.state.view === "people" ? { personId: this.state.selectedPersonId } : {}),
    };
  }

  async start(): Promise<void> {
    try {
      await this.bridge.connect(
        result => {
          try {
            this.acceptSnapshot(snapshotFromResult(result));
          } catch (error) {
            this.setState({ error: this.errorMessage(error) });
          }
        },
        () => {
          void this.destroy(false);
        },
      );
      if (this.destroyed) return;
      this.connected = true;
      if (this.state.snapshot) {
        await this.reloadBoard();
        if (this.destroyed) return;
        this.viewReady = true;
        void this.activateView();
      } else {
        this.viewReady = true;
        this.setState({ phase: "waiting" });
        this.openingTimer = setTimeout(() => {
          if (!this.state.snapshot) this.setState({ phase: "overdue" });
        }, this.openingWaitMilliseconds);
      }
      if (this.pollMilliseconds > 0) {
        this.poll = setInterval(() => {
          if (typeof document === "undefined" || document.visibilityState !== "hidden")
            void this.reloadBoard(this.state.snapshot?.snapshotId);
        }, this.pollMilliseconds);
      }
    } catch {
      this.setState({
        error: "BigBoard could not connect to this conversation. Reopen the board to try again.",
      });
    }
  }

  acceptSnapshot(snapshot: BoardSnapshot): void {
    if (this.destroyed) return;
    const previous = this.state.snapshot;
    if (
      previous &&
      (previous.boardId !== snapshot.boardId || snapshot.revision < previous.revision)
    )
      return;
    if (previous?.refresh && snapshot.refresh) {
      const prior = previous.refresh;
      const incoming = snapshot.refresh;
      if (
        incoming.startedAt < prior.startedAt ||
        (incoming.id === prior.id &&
          (incoming.updatedAt < prior.updatedAt ||
            (prior.status !== "running" && incoming.status === "running") ||
            incoming.git.completedRepositories < prior.git.completedRepositories))
      )
        return;
    }
    const openingView =
      snapshot.initialView === "activity" || snapshot.initialView === "people"
        ? snapshot.initialView
        : undefined;
    const view = !previous && this.viewChosen ? this.state.view : (openingView ?? this.state.view);
    if (previous?.snapshotId === snapshot.snapshotId) {
      if (snapshot.refresh && JSON.stringify(previous.refresh) !== JSON.stringify(snapshot.refresh))
        this.setState({ snapshot });
      if (view !== this.state.view) void this.setView(view);
      return;
    }
    const selectedBucket = snapshot.buckets.some(
      bucket => bucket.start === this.state.selectedBucket,
    )
      ? this.state.selectedBucket
      : null;
    this.clearPeople();
    this.areasSequence += 1;
    this.clearEvidence({
      snapshot,
      view,
      selectedBucket,
      areas: [],
      areasSampled: false,
      phase: "ready",
      contextReady: false,
      contextFailed: false,
      ...(previous ? {} : { error: null, notice: null }),
    });
    void this.activateView();
  }

  private async activateView(): Promise<void> {
    if (!this.connected || !this.viewReady || this.destroyed) return;
    await Promise.all([this.loadView(), this.shareSelection()]);
  }

  async reloadBoard(knownSnapshotId?: string): Promise<void> {
    const snapshot = this.state.snapshot;
    if (!this.connected || !snapshot || this.syncing || this.destroyed) return;
    this.syncing = true;
    try {
      await this.readLatestBoard(snapshot.boardId, knownSnapshotId);
      if (this.reloadError !== null && this.state.error === this.reloadError)
        this.setState({ error: null });
      this.reloadError = null;
    } catch (error) {
      this.reloadError =
        error instanceof BoardError && error.code === "stale_panel"
          ? error.message
          : "The board could not refresh. Your last view is still here. Try again.";
      this.setState({ error: this.reloadError });
    } finally {
      this.syncing = false;
    }
  }

  private async readLatestBoard(boardId: string, knownSnapshotId?: string): Promise<void> {
    const sequence = ++this.boardReadSequence;
    try {
      const result = await this.bridge.callTool("read_board", {
        board_id: boardId,
        ...(knownSnapshotId ? { known_snapshot_id: knownSnapshotId } : {}),
      });
      if (sequence !== this.boardReadSequence || this.destroyed) return;
      const current = this.state.snapshot;
      if (knownSnapshotId && knownSnapshotId !== current?.snapshotId) return;
      const update = result.structuredContent;
      if (!result.isError && isUnchanged(update)) {
        if (!current || update.snapshotId !== knownSnapshotId)
          throw new Error("BigBoard returned an unexpected snapshot.");
        this.acceptSnapshot({ ...current, initialView: undefined, refresh: update.refresh });
      } else {
        this.acceptSnapshot(snapshotFromResult(result));
      }
    } catch (error) {
      if (sequence === this.boardReadSequence && !this.destroyed) throw error;
    }
  }

  async refreshSources(): Promise<void> {
    if (
      !this.connected ||
      this.state.busy ||
      this.destroyed ||
      this.state.snapshot?.refresh?.status === "running"
    )
      return;
    this.boardReadSequence += 1;
    this.setState({
      busy: true,
      sourceRefreshing: true,
      sourceRefreshPreviousId: this.state.snapshot?.refresh?.id ?? null,
      error: null,
      notice: null,
    });
    try {
      throwIfToolError(await this.bridge.callTool("refresh_sources", {}));
      const snapshot = this.state.snapshot;
      if (snapshot) await this.readLatestBoard(snapshot.boardId);
      this.setState({ notice: this.state.snapshot?.refresh ? null : "Sources refreshed." });
    } catch (error) {
      this.setState({ error: this.errorMessage(error) });
      const snapshot = this.state.snapshot;
      if (snapshot) {
        try {
          await this.readLatestBoard(snapshot.boardId);
        } catch {}
      }
    } finally {
      this.setState({ busy: false, sourceRefreshing: false });
    }
  }

  private async whileBusy(
    action: () => Promise<void>,
    onError?: () => Promise<void>,
  ): Promise<void> {
    this.setState({ busy: true, error: null, notice: null });
    try {
      await action();
    } catch (error) {
      this.setState({ error: this.errorMessage(error) });
      await onError?.();
    } finally {
      this.setState({ busy: false });
    }
  }

  async askConversationToRefresh(): Promise<void> {
    if (!this.connected || this.state.busy) return;
    await this.whileBusy(async () => {
      await this.bridge.sendMessage("Refresh BigBoard's sources, then reopen this board.");
      this.setState({ notice: "Refresh requested in the conversation." });
    });
  }

  async requestReopen(): Promise<void> {
    if (!this.connected || this.state.busy || this.state.snapshot) return;
    this.setState({ busy: true, error: null, notice: null });
    try {
      await this.bridge.sendMessage(
        "The BigBoard panel did not receive its board. Reopen the board you last opened.",
      );
      if (!this.state.snapshot) this.setState({ notice: "Reopen requested in the conversation." });
    } catch {
      if (!this.state.snapshot)
        this.setState({
          error: "The panel could not send a message. Ask your agent to reopen BigBoard.",
        });
    } finally {
      this.setState({ busy: false });
    }
  }

  async showHighlight(highlight: BoardHighlight): Promise<void> {
    if (highlight.bucketStart) await this.selectBucket(highlight.bucketStart);
    else if (highlight.repository) await this.changeQuery({ repository: highlight.repository });
  }

  async retry(): Promise<void> {
    this.setState({ error: null, notice: null });
    if (!this.connected) {
      await this.start();
      return;
    }
    if (!this.state.snapshot) {
      await this.requestReopen();
      return;
    }
    await this.reloadBoard();
    if (this.state.view === "people" && this.state.people.length) await this.loadEvidence();
    else await this.loadView();
    await this.shareSelection();
  }

  async changeQuery(patch: Partial<BoardQuery>): Promise<void> {
    const snapshot = this.state.snapshot;
    if (!snapshot || this.state.busy || !this.connected) return;
    await this.whileBusy(
      async () => {
        this.acceptSnapshot(
          snapshotFromResult(
            await this.bridge.callTool("update_board", {
              board_id: snapshot.boardId,
              expected_revision: snapshot.revision,
              ...patch,
            }),
          ),
        );
      },
      () => this.reloadBoard(),
    );
  }

  async setMetric(metric: BoardMetric): Promise<void> {
    if (this.destroyed || metric === this.state.metric) return;
    if (this.state.view === "people") {
      this.clearPeople();
      this.clearEvidence({ metric, ...SELECTION_RESET });
      await this.activateView();
      return;
    }
    this.setState({ metric, contextReady: false, contextFailed: false });
    await this.shareSelection();
  }

  async setView(view: BoardViewMode): Promise<void> {
    if (this.destroyed) return;
    this.viewChosen = true;
    if (view === this.state.view) return;
    this.clearPeople();
    this.clearEvidence({ view, ...SELECTION_RESET });
    await this.activateView();
  }

  async selectBucket(start: string | null): Promise<void> {
    const snapshot = this.state.snapshot;
    if (
      !snapshot ||
      this.state.view !== "activity" ||
      (start && !snapshot.buckets.some(bucket => bucket.start === start))
    )
      return;
    this.clearEvidence({ selectedBucket: start, ...SELECTION_RESET });
    await Promise.all([this.loadEvidence(), this.shareSelection()]);
  }

  async selectPerson(id: string | null): Promise<void> {
    if (this.state.view !== "people" || (id && !this.state.people.some(person => person.id === id)))
      return;
    this.clearEvidence({ selectedPersonId: id, ...SELECTION_RESET });
    await Promise.all([this.loadEvidence(), this.shareSelection()]);
  }

  async loadMoreEvidence(): Promise<void> {
    if (!this.state.evidenceNextCursor || this.state.evidenceLoading) return;
    await this.loadEvidence(true);
  }

  async loadMorePeople(): Promise<void> {
    if (!this.state.peopleNextCursor || this.state.peopleLoading) return;
    await this.loadPeople(true);
  }

  private async loadView(): Promise<void> {
    await Promise.all([this.loadPeople(), this.loadEvidence(), this.loadAreas()]);
  }

  private async loadAreas(): Promise<void> {
    const snapshot = this.state.snapshot;
    if (
      this.state.view !== "activity" ||
      this.state.local ||
      this.state.areas.length ||
      !snapshot ||
      !this.connected ||
      this.destroyed ||
      !snapshot.collectedAt ||
      !snapshot.totals.commits
    )
      return;
    const sequence = ++this.areasSequence;
    try {
      const result = await this.bridge.callTool("query_areas", {
        board_id: snapshot.boardId,
        snapshot_id: snapshot.snapshotId,
      });
      if (sequence !== this.areasSequence || this.destroyed || result.isError) return;
      const areas = result.structuredContent;
      if (isAreas(areas) && areas.snapshotId === snapshot.snapshotId)
        this.setState({ areas: areas.areas, areasSampled: areas.sampled === true });
    } catch {}
  }

  private async loadPeople(append = false): Promise<void> {
    const snapshot = this.state.snapshot;
    if (
      this.state.view !== "people" ||
      !snapshot ||
      !this.connected ||
      this.destroyed ||
      !snapshot.collectedAt ||
      !snapshot.configuration.repositories.length
    )
      return;
    const cursor = append ? this.state.peopleNextCursor : null;
    const metric = this.state.metric;
    const sequence = ++this.peopleSequence;
    this.setState({ peopleLoading: true });
    try {
      const result = await this.bridge.callTool("query_people", {
        board_id: snapshot.boardId,
        snapshot_id: snapshot.snapshotId,
        ...(cursor ? { cursor } : {}),
        ...(metric === "lines" ? { sort: "lines" } : {}),
      });
      if (sequence !== this.peopleSequence || this.destroyed) return;
      throwIfToolError(result);
      const people = result.structuredContent;
      if (!isPeople(people) || people.snapshotId !== snapshot.snapshotId)
        throw new Error("The people view changed. Refresh the board and try again.");
      const first = this.state.people.length === 0;
      this.setState({
        people: mergeById(this.state.people, people.people, append),
        totalPeople: people.totalPeople,
        peopleNextCursor: people.nextCursor,
        peopleLoading: false,
      });
      if (first && people.people.length) void this.shareSelection();
    } catch (error) {
      if (sequence === this.peopleSequence)
        this.setState({ error: this.errorMessage(error), peopleLoading: false });
    }
  }

  private async loadEvidence(append = false): Promise<void> {
    const snapshot = this.state.snapshot;
    const view = this.state.view;
    const bucketStart = view === "activity" ? this.state.selectedBucket : null;
    const personId = view === "people" ? this.state.selectedPersonId : null;
    if (
      !snapshot ||
      !this.connected ||
      this.destroyed ||
      !snapshot.collectedAt ||
      !snapshot.configuration.repositories.length ||
      (!bucketStart && !personId)
    )
      return;
    const cursor = append ? this.state.evidenceNextCursor : null;
    const sequence = ++this.evidenceSequence;
    this.setState({ evidenceLoading: true });
    try {
      const result = await this.bridge.callTool("query_evidence", {
        board_id: snapshot.boardId,
        snapshot_id: snapshot.snapshotId,
        ...(bucketStart ? { bucket_start: bucketStart } : {}),
        ...(personId ? { person_id: personId } : {}),
        ...(cursor ? { cursor } : {}),
      });
      if (sequence !== this.evidenceSequence || this.destroyed) return;
      throwIfToolError(result);
      const evidence = result.structuredContent;
      if (
        !isEvidence(evidence) ||
        evidence.snapshotId !== snapshot.snapshotId ||
        (personId &&
          evidence.selectedPersonId !== undefined &&
          evidence.selectedPersonId !== personId)
      )
        throw new Error("The selected evidence changed. Refresh the board and select it again.");
      this.setState({
        records: mergeById(this.state.records, evidence.records, append),
        totalRecords: evidence.totalRecords,
        evidenceNextCursor: evidence.nextCursor,
        evidenceLoading: false,
      });
    } catch (error) {
      if (sequence === this.evidenceSequence)
        this.setState({ error: this.errorMessage(error), evidenceLoading: false });
    }
  }

  private shareSelection(): Promise<void> {
    const context = this.context();
    if (!context || !this.connected) return Promise.resolve();
    const sequence = ++this.contextSequence;
    this.contextQueue = this.contextQueue
      .catch(() => {})
      .then(async () => {
        if (this.destroyed || sequence !== this.contextSequence) return;
        try {
          await this.bridge.updateContext(context);
          if (sequence === this.contextSequence)
            this.setState({ contextReady: true, contextFailed: false });
        } catch {
          if (sequence === this.contextSequence)
            this.setState({
              contextReady: false,
              contextFailed: true,
              error: "The selection could not be shared with the conversation. Try again.",
            });
        }
      });
    return this.contextQueue;
  }

  private async sendSelection(context: SelectionContext, message: string): Promise<void> {
    await this.whileBusy(async () => {
      await this.shareSelection();
      if (JSON.stringify(this.context()) !== JSON.stringify(context))
        throw new Error("The view changed. Select the evidence you want to discuss and try again.");
      if (!this.state.contextReady || this.state.contextFailed)
        throw new Error("The selection could not be shared with the conversation. Try again.");
      await this.bridge.sendMessage(message);
      this.setState({ notice: "Selection sent to the conversation.", error: null });
    });
  }

  async explainSelection(): Promise<void> {
    const context = this.context();
    const selected =
      this.state.view === "activity" ? this.state.selectedBucket : this.state.selectedPersonId;
    if (!context || !selected || !this.connected || this.state.busy) return;
    const request =
      context.view === "activity"
        ? "Explain the selected Activity interval in BigBoard using its supporting evidence."
        : "Explain the person selected in BigBoard using their supporting evidence.";
    await this.sendSelection(context, request);
  }

  async destroy(closeBridge = true): Promise<void> {
    this.destroyed = true;
    this.connected = false;
    this.viewReady = false;
    this.boardReadSequence += 1;
    this.evidenceSequence += 1;
    this.peopleSequence += 1;
    this.areasSequence += 1;
    this.contextSequence += 1;
    if (this.poll) clearInterval(this.poll);
    if (this.openingTimer) clearTimeout(this.openingTimer);
    this.listeners.clear();
    if (closeBridge) await this.bridge.close();
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error
      ? error.message
      : "BigBoard could not complete that request. Try again.";
  }
}
