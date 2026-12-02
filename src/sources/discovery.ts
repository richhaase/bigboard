import type { Dirent } from "node:fs";
import { readdir, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { BoardError } from "../core/errors";
import { type ConfiguredRepository, MAX_DISCOVERY_ROOTS } from "../core/sources";
import { absoluteEnvironmentPath, xdgDirectory } from "../paths";
import { MEGABYTE } from "./git-command";
import { mapLimited } from "./pool";
import { describeRepository, expandHome } from "./repository";

const DISCOVERY_DEPTH = 4;
const MAX_DISCOVERY_VISITS = 20_000;
const MAX_DISCOVERY_CLONES = 2000;
export const DESCRIBE_AT_ONCE = 4;
const MAX_NATIVE_SETTINGS = MEGABYTE;
const MAX_NATIVE_SELECTION = 2000;
const MAX_NATIVE_ROOTS = 100;

const SKIPPED = new Set([
  "node_modules",
  ".build",
  "build",
  "dist",
  "target",
  "vendor",
  "Pods",
  "DerivedData",
  "Library",
]);

const NATIVE_CONFIG = z.object({
  sourceRoots: z.array(z.string()),
  repositories: z.array(z.string()),
  exclude: z.array(z.string()).optional(),
});

function excluded(id: string, patterns: string[]): boolean {
  return patterns.some(pattern => {
    const expression = new RegExp(
      "^" +
        pattern
          .replace(/[.+^${}()|[\]\\]/g, "\\$&")
          .replaceAll("*", ".*")
          .replaceAll("?", ".") +
        "$",
      "i",
    );
    return expression.test(id) || expression.test(id.split("/")[1]);
  });
}

function searchableChildren(entries: Dirent[]): string[] {
  return entries
    .filter(
      entry =>
        entry.isDirectory() &&
        !entry.isSymbolicLink() &&
        !entry.name.startsWith(".") &&
        !SKIPPED.has(entry.name),
    )
    .map(entry => entry.name)
    .sort((a, b) => a.localeCompare(b, "en"));
}

async function findClones(
  roots: string[],
  advice: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const queue: Array<{ path: string; depth: number }> = [];
  for (const root of roots) {
    const path = await realpath(expandHome(root)).catch(() => null);
    if (path) queue.push({ path, depth: 0 });
  }
  const visited = new Set<string>();
  const candidates: string[] = [];
  while (queue.length > 0) {
    signal?.throwIfAborted();
    if (visited.size >= MAX_DISCOVERY_VISITS || candidates.length >= MAX_DISCOVERY_CLONES)
      throw new BoardError("discovery_limit", `Repository discovery reached its limit. ${advice}`);
    const next = queue.shift();
    if (!next) break;
    if (visited.has(next.path)) continue;
    visited.add(next.path);
    const entries = await readdir(next.path, { withFileTypes: true }).catch(() => []);
    if (entries.some(entry => entry.name === ".git" && (entry.isDirectory() || entry.isFile()))) {
      candidates.push(next.path);
      continue;
    }
    if (next.depth >= DISCOVERY_DEPTH) continue;
    for (const name of searchableChildren(entries))
      queue.push({ path: join(next.path, name), depth: next.depth + 1 });
  }
  return candidates;
}

export function uniqueById(repositories: ConfiguredRepository[]): ConfiguredRepository[] {
  const unique = new Map<string, ConfiguredRepository>();
  for (const repo of repositories) if (!unique.has(repo.id)) unique.set(repo.id, repo);
  return [...unique.values()].sort((a, b) => a.id.localeCompare(b.id, "en"));
}

async function describeClones(
  candidates: string[],
  signal?: AbortSignal,
): Promise<ConfiguredRepository[]> {
  const ordered = [...candidates].sort((a, b) => a.localeCompare(b, "en"));
  const described = await mapLimited(ordered, DESCRIBE_AT_ONCE, path => {
    signal?.throwIfAborted();
    return describeRepository(path, signal).catch(() => null);
  });
  return described.filter(repo => repo !== null);
}

export async function discoverRepositories(
  roots: string[],
  signal?: AbortSignal,
): Promise<ConfiguredRepository[]> {
  if (
    !roots.length ||
    roots.length > MAX_DISCOVERY_ROOTS ||
    !roots.every(root => isAbsolute(expandHome(root)))
  )
    throw new BoardError(
      "invalid_roots",
      `Choose 1 to ${MAX_DISCOVERY_ROOTS} absolute folders to search for clones.`,
    );
  const clones = await describeClones(
    await findClones(roots, "Search narrower folders.", signal),
    signal,
  );
  return uniqueById(clones.filter(repo => repo.defaultBranch));
}

export function nativeConfigRoot(): string {
  return (
    absoluteEnvironmentPath("BIGBOARD_CONFIG_ROOT") ??
    join(xdgDirectory("XDG_CONFIG_HOME", ".config"), "bigboard")
  );
}

async function readNativeConfig(configRoot: string): Promise<z.infer<typeof NATIVE_CONFIG>> {
  const content = await readFile(join(configRoot, "config.json"), "utf8").catch(() => {
    throw new BoardError(
      "native_settings_missing",
      "Native BigBoard settings were not found. Configure explicit local clone paths instead.",
    );
  });
  if (content.length > MAX_NATIVE_SETTINGS)
    throw new BoardError(
      "native_settings_unreadable",
      "Native BigBoard settings are too large to import.",
    );
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    throw new BoardError(
      "native_settings_unreadable",
      "Native BigBoard settings could not be read.",
    );
  }
  const parsed = NATIVE_CONFIG.safeParse(value);
  if (!parsed.success)
    throw new BoardError(
      "native_settings_unreadable",
      "Native BigBoard settings do not contain a valid repository selection.",
    );
  return parsed.data;
}

export async function importNativeSources(
  signal?: AbortSignal,
  configRoot = nativeConfigRoot(),
): Promise<ConfiguredRepository[]> {
  const config = await readNativeConfig(configRoot);
  const patterns = config.exclude ?? [];
  const selected = new Set(
    config.repositories.map(id => id.toLowerCase()).filter(id => !excluded(id, patterns)),
  );
  if (selected.size > MAX_NATIVE_SELECTION || config.sourceRoots.length > MAX_NATIVE_ROOTS)
    throw new BoardError(
      "native_import_limit",
      "Native BigBoard selection exceeds the import limit.",
    );
  if (selected.size === 0) return [];
  const clones = await describeClones(
    await findClones(
      config.sourceRoots,
      "Narrow the native source folders or configure explicit clone paths.",
      signal,
    ),
    signal,
  );
  const found = uniqueById(clones.filter(repo => selected.has(repo.id)));
  const missing = [...selected].filter(id => !found.some(repo => repo.id === id));
  if (missing.length)
    throw new BoardError(
      "native_clone_missing",
      `Selected native repositories have no discoverable local clone: ${missing.join(", ")}. Configure their clone paths or adjust the native selection.`,
    );
  return found;
}
