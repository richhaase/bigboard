import { BoardError, isBoardErrorCode } from "../core/errors";
import type { PanelTool, PanelToolArgs } from "../core/panel-protocol";
import type {
  AreasResult,
  BoardSnapshot,
  BoardUnchanged,
  EvidenceResult,
  PeopleResult,
  SelectionContext,
} from "../core/shared";

export interface ToolResult {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: unknown;
}

export interface BridgeHandlers {
  onResult: (result: ToolResult) => void;
  onTeardown?: () => void;
  onLocalMode?: () => void;
}

export interface BoardBridge {
  connect(handlers: BridgeHandlers): Promise<void>;
  callTool<K extends PanelTool>(name: K, args: PanelToolArgs[K]): Promise<ToolResult>;
  updateContext(context: SelectionContext): Promise<void>;
  sendMessage(text: string): Promise<void>;
  close(): Promise<void>;
}

export function throwIfToolError(result: ToolResult): void {
  if (!result.isError) return;
  const message =
    result.content?.find(item => item.type === "text")?.text ??
    "BigBoard could not complete the request.";
  const error = isObject(result.structuredContent) ? result.structuredContent.error : undefined;
  const code = isObject(error) ? error.code : undefined;
  throw isBoardErrorCode(code) ? new BoardError(code, message) : new Error(message);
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

export function isUnchanged(value: unknown): value is BoardUnchanged {
  return isObject(value) && value.unchanged === true && typeof value.snapshotId === "string";
}

export function isAreas(value: unknown): value is AreasResult {
  return isObject(value) && typeof value.snapshotId === "string" && Array.isArray(value.areas);
}

export function isPeople(value: unknown): value is PeopleResult {
  return isObject(value) && isPage(value, "people", "totalPeople");
}

export function isEvidence(value: unknown): value is EvidenceResult {
  return isObject(value) && isPage(value, "records", "totalRecords");
}

type HostBoard = Omit<BoardSnapshot, "highlights" | "contributors" | "repositories"> &
  Partial<Pick<BoardSnapshot, "highlights" | "contributors" | "repositories">>;

function isHostBoard(value: unknown): value is HostBoard {
  const board = value as HostBoard | null | undefined;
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

function completeBoard(board: HostBoard): BoardSnapshot {
  const repositories = Array.isArray(board.repositories) ? board.repositories : [];
  return {
    ...board,
    highlights: Array.isArray(board.highlights) ? board.highlights : [],
    contributors: isObject(board.contributors) ? board.contributors : { total: 0, new: null },
    repositories: repositories.map(total => ({
      ...total,
      series: Array.isArray(total.series) ? total.series : [],
    })),
  };
}

export function boardInResult(result: ToolResult): BoardSnapshot | undefined {
  if (result.isError) return undefined;
  if (isHostBoard(result.structuredContent)) return completeBoard(result.structuredContent);
  for (const item of result.content ?? []) {
    if (
      item.type !== "text" ||
      typeof item.text !== "string" ||
      !item.text.trimStart().startsWith("{")
    )
      continue;
    try {
      const parsed: unknown = JSON.parse(item.text);
      if (isHostBoard(parsed)) return completeBoard(parsed);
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
