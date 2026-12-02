import { join } from "node:path";
import { absoluteEnvironmentPath, xdgDirectory } from "../paths";

export const STORE_FILE = "boards.sqlite";

export function stateDirectory(): string {
  return (
    absoluteEnvironmentPath("BIGBOARD_STATE_DIR") ??
    join(xdgDirectory("XDG_STATE_HOME", ".local", "state"), "bigboard-mcp-app")
  );
}
