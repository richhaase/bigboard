const BOARD_ERROR_CODES = [
  "board_not_found",
  "board_unreadable",
  "cancelled",
  "clone_not_found",
  "collection_unreadable",
  "configuration_conflict",
  "configuration_unreadable",
  "discovery_limit",
  "invalid_board_id",
  "invalid_clone_path",
  "invalid_cursor",
  "invalid_query",
  "invalid_revision",
  "invalid_roots",
  "invalid_selection",
  "invalid_sources",
  "native_clone_missing",
  "native_import_limit",
  "native_settings_missing",
  "native_settings_unreadable",
  "no_github_remote",
  "not_a_clone",
  "panel_error",
  "refresh_cancelled",
  "refresh_failed",
  "refresh_superseded",
  "repository_not_configured",
  "revision_conflict",
  "selection_not_found",
  "skills_missing",
  "source_error",
  "sources_required",
  "stale_panel",
  "stale_snapshot",
  "store_busy",
  "store_unreadable",
  "store_version",
  "too_many_sources",
  "unavailable",
] as const;

export type BoardErrorCode = (typeof BOARD_ERROR_CODES)[number];

export function isBoardErrorCode(value: unknown): value is BoardErrorCode {
  return BOARD_ERROR_CODES.some(code => code === value);
}

export class BoardError extends Error {
  constructor(
    public readonly code: BoardErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "BoardError";
  }
}

export interface DescribedError {
  code: BoardErrorCode;
  message: string;
}

export function describeError(error: unknown): DescribedError {
  if (error instanceof BoardError) return { code: error.code, message: error.message };
  const errcode = (error as { errcode?: unknown } | null)?.errcode;
  if (errcode === 5 || errcode === 6)
    return {
      code: "store_busy",
      message: "Another BigBoard process is writing to the store. Wait a moment and retry.",
    };
  return {
    code: "source_error",
    message:
      "BigBoard could not complete the operation. Check the configured clone paths and Git availability, then retry.",
  };
}

export function errorResult(
  error: unknown,
  unexpected?: DescribedError,
): {
  isError: true;
  content: { type: "text"; text: string }[];
  structuredContent: { error: DescribedError };
} {
  const described =
    unexpected && !(error instanceof BoardError) ? unexpected : describeError(error);
  return {
    isError: true,
    content: [{ type: "text", text: described.message }],
    structuredContent: { error: described },
  };
}
