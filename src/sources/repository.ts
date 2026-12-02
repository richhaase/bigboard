import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { BoardError } from "../core/errors";
import type { ConfiguredRepository } from "../core/sources";
import { gitDirectory, runGit } from "./git-command";

export function expandHome(path: string): string {
  return path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

export function githubRepository(remote: string): string | null {
  const match = remote
    .trim()
    .match(
      /^(?:https?:\/\/github\.com\/|ssh:\/\/(?:git@)?github\.com\/|git@github\.com:|git:\/\/github\.com\/)([^/?#\s]+)\/([^/?#\s]+?)\/?$/i,
    );
  if (!match) return null;
  const owner = match[1];
  const name = match[2].replace(/\.git$/i, "");
  if (
    !/^[a-z0-9](?:[a-z0-9-]{0,38})$/i.test(owner) ||
    !/^[a-z0-9_.-]+$/i.test(name) ||
    name === "." ||
    name === ".."
  )
    return null;
  return `${owner}/${name}`.toLowerCase();
}

function preferredRemote(listing: string): { remote: string; id: string } | undefined {
  const remotes = listing
    .split("\n")
    .flatMap(line => {
      const match = line.match(/^remote\.(.+)\.url\s+(.+)$/);
      const id = match ? githubRepository(match[2]) : null;
      return match && id ? [{ remote: match[1], id }] : [];
    })
    .sort((a, b) => a.remote.localeCompare(b.remote, "en"));
  const selected =
    remotes.find(item => item.remote === "upstream") ??
    remotes.find(item => item.remote === "origin") ??
    remotes[0];
  const safe =
    selected &&
    /^[a-zA-Z0-9_][a-zA-Z0-9_./-]{0,99}$/.test(selected.remote) &&
    !selected.remote.includes("..");
  return safe ? selected : undefined;
}

async function remoteDefaultBranch(
  common: string,
  remote: string,
  signal?: AbortSignal,
): Promise<string> {
  const prefix = `refs/remotes/${remote}/`;
  const head = (
    await runGit([`--git-dir=${common}`, "symbolic-ref", "--quiet", `${prefix}HEAD`], {
      signal,
    }).catch(() => "")
  ).trim();
  if (!head.startsWith(prefix)) return "";
  const branch = head.slice(prefix.length);
  const valid = await runGit(["check-ref-format", `refs/heads/${branch}`], { signal }).then(
    () => true,
    () => false,
  );
  return valid ? branch : "";
}

export async function describeRepository(
  path: string,
  signal?: AbortSignal,
): Promise<ConfiguredRepository> {
  if (typeof path !== "string" || !path || !isAbsolute(expandHome(path)))
    throw new BoardError(
      "invalid_clone_path",
      "Choose an absolute path to an existing local Git clone.",
    );
  const canonical = await realpath(expandHome(path)).catch(() => {
    throw new BoardError("clone_not_found", "The selected clone directory could not be found.");
  });
  if (!(await stat(canonical)).isDirectory())
    throw new BoardError("clone_not_found", "Choose a local Git clone directory.");
  const common = await gitDirectory(canonical, signal).catch(() => {
    if (signal?.aborted) throw new BoardError("cancelled", "Repository inspection was cancelled.");
    throw new BoardError("not_a_clone", "The selected directory is not a readable Git clone.");
  });
  const listing = await runGit(
    [`--git-dir=${common}`, "config", "--local", "--get-regexp", "^remote\\..*\\.url$"],
    { signal },
  ).catch(() => {
    throw new BoardError("no_github_remote", "This clone has no readable GitHub remote.");
  });
  const selected = preferredRemote(listing);
  if (!selected)
    throw new BoardError("no_github_remote", "This clone has no supported github.com remote.");
  const defaultBranch = await remoteDefaultBranch(common, selected.remote, signal);
  return { id: selected.id, path: canonical, remote: selected.remote, defaultBranch };
}

export async function cloneMismatch(
  repository: ConfiguredRepository,
  signal?: AbortSignal,
): Promise<string | null> {
  const inspected = await describeRepository(repository.path, signal);
  if (inspected.id !== repository.id || inspected.remote !== repository.remote)
    return "The clone's GitHub identity changed. Reconfigure the source before collecting it.";
  if (!repository.defaultBranch || inspected.defaultBranch !== repository.defaultBranch)
    return "The clone's remote default branch is unavailable or changed. Update the clone's remote HEAD and reconfigure the source.";
  return null;
}
