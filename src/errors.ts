export class BoardError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "BoardError";
  }
}

export function describeError(error: unknown): { code: string; message: string } {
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
