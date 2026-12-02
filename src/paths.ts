import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export function absoluteEnvironmentPath(name: string): string | undefined {
  const value = process.env[name];
  return value && isAbsolute(value) ? value : undefined;
}

export function xdgDirectory(variable: string, ...fallback: string[]): string {
  return absoluteEnvironmentPath(variable) ?? join(homedir(), ...fallback);
}
