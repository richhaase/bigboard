import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export const STORE_FILE = "boards.sqlite";

export function stateDirectory(): string {
  const configuredBase = process.env.XDG_STATE_HOME;
  const base =
    configuredBase && isAbsolute(configuredBase)
      ? configuredBase
      : join(homedir(), ".local", "state");
  return process.env.BIGBOARD_STATE_DIR || join(base, "bigboard-mcp-app");
}
