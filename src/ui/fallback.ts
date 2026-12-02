import type { BoardSnapshot, ProjectedBoard, SelectionContext } from "../core/board";
import type { PanelWorkspace } from "../core/collection";
import { BoardError, errorResult } from "../core/errors";
import {
  type PanelTool,
  type PanelToolArgs,
  toEvidenceSelection,
  toPeoplePage,
  toQueryPatch,
} from "../core/panel-protocol";
import {
  generationOfSnapshot,
  projectEvidence,
  projectPeople,
  projectSnapshot,
  requireConfigured,
  snapshotIdFor,
} from "../core/projection";
import { type BoardQuery, validateQuery } from "../core/query";
import {
  type BoardBridge,
  type BridgeHandlers,
  boardInResult,
  type ToolResult,
} from "./bridge-contract";

type PanelCall = { [K in PanelTool]: { name: K; args: PanelToolArgs[K] } }[PanelTool];

export interface PanelDataSource {
  embedded(): PanelWorkspace | null;
  reload(): Promise<PanelWorkspace | null>;
}

const STALE_PANEL =
  "This panel's data is older than the board, and this app does not let the panel reload it. Ask your agent to reopen BigBoard.";

function hostRefused(result: ToolResult): boolean {
  return result.isError === true && result.structuredContent === undefined;
}

export class LocalBoard {
  private query: BoardQuery;

  constructor(
    private readonly saved: ProjectedBoard,
    private readonly workspace: PanelWorkspace,
  ) {
    this.query = { ...saved.query };
  }

  private snapshot(): BoardSnapshot {
    const unsaved = JSON.stringify(this.query) !== JSON.stringify(this.saved.query);
    const snapshot = projectSnapshot(
      { ...this.saved, query: this.query },
      { ...this.workspace, refresh: null },
    );
    const base = snapshotIdFor(this.saved.boardId, this.saved.revision, this.workspace.generation);
    return unsaved
      ? {
          ...snapshot,
          unsaved,
          snapshotId: `local:${this.query.days}:${this.query.repository}:${this.query.compare}:${base}`,
        }
      : snapshot;
  }

  private run<K extends PanelTool>(name: K, args: PanelToolArgs[K]): object {
    const call = { name, args } as PanelCall;
    const board = this.snapshot();
    switch (call.name) {
      case "read_board":
        return call.args.known_snapshot_id === board.snapshotId
          ? { unchanged: true, snapshotId: board.snapshotId, refresh: null }
          : board;
      case "query_people":
        return projectPeople(board, this.workspace, call.args.snapshot_id, toPeoplePage(call.args));
      case "query_evidence":
        return projectEvidence(
          board,
          this.workspace,
          call.args.snapshot_id,
          toEvidenceSelection(call.args),
        );
      case "update_board": {
        const query = validateQuery({ ...this.query, ...toQueryPatch(call.args) });
        requireConfigured(
          this.workspace.configuration.repositories,
          query.repository,
          "Choose a repository in this board.",
        );
        this.query = query;
        return this.snapshot();
      }
      default:
        throw new BoardError(
          "unavailable",
          "This app does not let the panel do that. Ask your agent instead.",
        );
    }
  }

  callTool<K extends PanelTool>(name: K, args: PanelToolArgs[K]): ToolResult {
    try {
      return { structuredContent: this.run(name, args) };
    } catch (error) {
      return errorResult(error, {
        code: "panel_error",
        message: "BigBoard could not complete that request.",
      });
    }
  }
}

export class FallbackBridge implements BoardBridge {
  private onLocalMode?: () => void;
  private hostAnswered = false;
  private local: LocalBoard | null = null;
  private opened: BoardSnapshot | null = null;

  constructor(
    private readonly live: BoardBridge,
    private readonly data: PanelDataSource,
  ) {}

  connect({ onResult, onTeardown, onLocalMode }: BridgeHandlers): Promise<void> {
    this.onLocalMode = onLocalMode;
    return this.live.connect({
      onResult: result => {
        const snapshot = boardInResult(result);
        if (snapshot) {
          this.opened = snapshot;
          this.local = null;
        }
        onResult(result);
      },
      onTeardown,
    });
  }

  async callTool<K extends PanelTool>(name: K, args: PanelToolArgs[K]): Promise<ToolResult> {
    if (this.local) return this.local.callTool(name, args);
    if (this.hostAnswered) return this.live.callTool(name, args);
    let failure: unknown;
    try {
      const result = await this.live.callTool(name, args);
      if (!hostRefused(result)) {
        this.hostAnswered = true;
        return result;
      }
      failure = new Error(
        result.content?.find(item => item.type === "text")?.text ??
          "This app did not run the panel's request.",
      );
    } catch (error) {
      failure = error;
    }
    if (this.hostAnswered) throw failure;
    if (!this.local) {
      const local = await this.openLocal();
      if (!local) throw failure;
      if (!this.local) {
        this.local = local;
        this.onLocalMode?.();
      }
    }
    return this.local.callTool(name, args);
  }

  private async openLocal(): Promise<LocalBoard | null> {
    const opened = this.opened;
    if (!opened) return null;
    const current = (workspace: PanelWorkspace | null) =>
      workspace && workspace.generation >= generationOfSnapshot(opened.snapshotId)
        ? workspace
        : null;
    const embedded = this.data.embedded();
    let workspace = current(embedded);
    if (!workspace) {
      try {
        workspace = current(await this.data.reload());
      } catch {
        workspace = null;
      }
    }
    if (!workspace) {
      if (embedded) throw new BoardError("stale_panel", STALE_PANEL);
      return null;
    }
    const repository = opened.query.repository;
    const known =
      repository === "all" ||
      workspace.configuration.repositories.some(repo => repo.id === repository);
    return new LocalBoard(
      {
        boardId: opened.boardId,
        revision: opened.revision,
        updatedAt: opened.updatedAt,
        query: known ? opened.query : { ...opened.query, repository: "all" },
      },
      workspace,
    );
  }

  updateContext(context: SelectionContext): Promise<void> {
    return this.live.updateContext(context);
  }
  sendMessage(text: string): Promise<void> {
    return this.live.sendMessage(text);
  }
  close(): Promise<void> {
    return this.live.close();
  }
}
