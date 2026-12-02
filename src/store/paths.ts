import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export const STORE_FILE = "boards.sqlite";

export function absoluteEnvironmentPath(name: string): string | undefined {
  const value = process.env[name];
  return value && isAbsolute(value) ? value : undefined;
}

export function xdgDirectory(variable: string, ...fallback: string[]): string {
  return absoluteEnvironmentPath(variable) ?? join(homedir(), ...fallback);
}

export function stateDirectory(): string {
  return (
    absoluteEnvironmentPath("BIGBOARD_STATE_DIR") ??
    join(xdgDirectory("XDG_STATE_HOME", ".local", "state"), "bigboard-mcp-app")
  );
}
