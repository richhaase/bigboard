import { spawn } from "node:child_process";
import type { Dirent } from "node:fs";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { BoardError } from "../core/errors";
import type {
  ActivityRecord,
  ConfiguredRepository,
  FileChange,
  GitCollectionResult,
} from "../core/shared";
import { commitUrl, MAX_EVIDENCE_FILES, trackingRef } from "../core/shared";
import { SECOND } from "../core/time";
import { absoluteEnvironmentPath, xdgDirectory } from "../store/paths";
import { mapLimited } from "./pool";

const MEGABYTE = 1024 * 1024;
const MAX_COMMITS = 20_000;
const MAX_OUTPUT = 16 * MEGABYTE;
const GIT_TIMEOUT = 15 * SECOND;
const FETCH_TIMEOUT = 30 * SECOND;
const COLLECTION_BUDGET = 30 * SECOND;
const DISCOVERY_DEPTH = 4;
const MAX_DISCOVERY_VISITS = 20_000;
const MAX_DISCOVERY_CLONES = 2000;
export const MAX_DISCOVERY_ROOTS = 20;
export const DESCRIBE_AT_ONCE = 4;
const MAX_NATIVE_SETTINGS = MEGABYTE;
const MAX_NATIVE_SELECTION = 2000;
const MAX_NATIVE_ROOTS = 100;
const NUMSTAT_BATCH = 100;
const MAX_STDERR = 4096;
const MAX_REASON = 300;
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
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

export function emptyCollection(
  repository: ConfiguredRepository,
  error: string | null,
): GitCollectionResult {
  return {
    repository,
    head: null,
    ref: trackingRef(repository),
    shallow: false,
    partial: false,
    complete: false,
    linesComplete: false,
    records: [],
    error,
  };
}

function expandHome(path: string): string {
  return path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

const REPOSITORY_ENVIRONMENT = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
  "GIT_CEILING_DIRECTORIES",
];
const UNSAFE_LOCAL_CONFIG =
  /^(?:core\.(?:sshcommand|askpass|gitproxy|alternaterefscommand)|credential\..*|url\..*|protocol\..*|http\..*|ssh\..*|remote\..*\.(?:uploadpack|proxy|vcs)|fetch\.bundleuri)$/;

function gitEnvironment(extra: Record<string, string>): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env };
  for (const name of REPOSITORY_ENVIRONMENT) delete environment[name];
  return {
    ...environment,
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_PAGER: "cat",
    ...extra,
  };
}

interface GitOptions {
  signal?: AbortSignal;
  input?: string;
  timeout?: number;
  environment?: Record<string, string>;
  detached?: boolean;
}

export class GitCommandError extends Error {
  constructor(
    message: string,
    readonly detail: string,
    readonly timedOut: boolean,
    readonly exitCode: number | null,
  ) {
    super(message);
  }
}

function runGit(
  args: string[],
  { signal, input, timeout = GIT_TIMEOUT, environment = {}, detached = false }: GitOptions = {},
): Promise<string> {
  return new Promise((resolveOutput, reject) => {
    const limit = AbortSignal.timeout(timeout);
    let stderr = "";
    const failure = (exitCode: number | null = null) =>
      reject(
        new GitCommandError(
          signal?.aborted
            ? "Git collection was cancelled."
            : "The local Git command could not complete.",
          stderr,
          limit.aborted && !signal?.aborted,
          exitCode,
        ),
      );
    const child = spawn(
      "git",
      [
        "-c",
        "core.pager=cat",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "maintenance.auto=false",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      {
        signal: signal ? AbortSignal.any([signal, limit]) : limit,
        detached,
        stdio: ["pipe", "pipe", "pipe"],
        env: gitEnvironment(environment),
      },
    );
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT) child.kill();
      else chunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-MAX_STDERR);
    });
    child.on("error", () => failure());
    child.on("close", code =>
      code === 0 && size <= MAX_OUTPUT
        ? resolveOutput(Buffer.concat(chunks).toString("utf8"))
        : failure(code),
    );
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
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

async function gitDirectory(path: string, signal?: AbortSignal): Promise<string> {
  return (
    await runGit(["-C", path, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
      signal,
    })
  ).trim();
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

function parseHeaders(
  output: string,
  repository: ConfiguredRepository,
): { records: ActivityRecord[]; count: number; invalid: boolean } {
  const tokens = output.split("\0");
  if (tokens.at(-1) === "") tokens.pop();
  const records: ActivityRecord[] = [];
  let invalid = tokens.length % 5 !== 0;
  for (let index = 0; index + 4 < tokens.length; index += 5) {
    const [sha, seconds, contributor, email, subject] = tokens.slice(index, index + 5);
    const milliseconds = Number(seconds) * SECOND;
    if (
      !OID.test(sha) ||
      !/^\d+$/.test(seconds) ||
      !Number.isFinite(milliseconds) ||
      Math.abs(milliseconds) > 8.64e15
    ) {
      invalid = true;
      continue;
    }
    records.push({
      id: `${repository.id}@${sha}`,
      repository: repository.id,
      sha,
      timestamp: new Date(milliseconds).toISOString(),
      subject,
      contributor,
      email: email.trim().toLowerCase(),
      additions: null,
      deletions: null,
      files: [],
      url: commitUrl(repository.id, sha),
    });
  }
  return { records, count: Math.floor(tokens.length / 5), invalid };
}

function parseNumstat(output: string): Map<string, FileChange[]> {
  const tokens = output.split("\0");
  const result = new Map<string, FileChange[]>();
  let current: FileChange[] | undefined;
  for (let index = 0; index < tokens.length; ) {
    if (tokens[index] === "" && OID.test(tokens[index + 1] ?? "") && tokens[index + 2] === "") {
      current = [];
      result.set(tokens[index + 1], current);
      index += 3;
      continue;
    }
    let token = tokens[index++];
    if (!token) continue;
    if (token.startsWith("\n")) token = token.slice(1);
    if (!token) continue;
    const match = token.match(/^(-|\d+)\t(-|\d+)\t([\s\S]*)$/);
    if (!match || !current) throw new Error("Git returned unreadable line evidence.");
    let path = match[3];
    if (path === "") {
      if (!tokens[index] || !tokens[index + 1])
        throw new Error("Git returned an incomplete rename record.");
      index += 1;
      path = tokens[index++];
    }
    const additions = match[1] === "-" ? null : Number(match[1]);
    const deletions = match[2] === "-" ? null : Number(match[2]);
    if (
      (additions !== null && !Number.isSafeInteger(additions)) ||
      (deletions !== null && !Number.isSafeInteger(deletions))
    )
      throw new Error("Git line counts exceeded the supported range.");
    current.push({ path, additions, deletions });
  }
  return result;
}

async function cloneMismatch(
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

async function fetchTime(common: string): Promise<string | null> {
  return stat(join(common, "FETCH_HEAD")).then(
    value => value.mtime.toISOString(),
    () => null,
  );
}

async function trackingRevision(
  git: string[],
  ref: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const revision = (
    await runGit(
      [...git, "rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`],
      {
        signal,
      },
    ).catch(() => "")
  ).trim();
  return OID.test(revision) ? revision : null;
}

export async function probeRepository(
  repository: ConfiguredRepository,
  signal?: AbortSignal,
): Promise<{ head: string | null; fetchedAt: string | null }> {
  try {
    const common = await gitDirectory(repository.path, signal);
    return {
      head: await trackingRevision(
        [`--git-dir=${common}`, "-c", "core.bare=true"],
        trackingRef(repository),
        signal,
      ),
      fetchedAt: await fetchTime(common),
    };
  } catch {
    return { head: null, fetchedAt: null };
  }
}

export function scrubGitMessage(text: string, paths: Array<string | undefined>): string {
  let value = [...text]
    .filter(character => {
      const code = character.codePointAt(0) ?? 0;
      return code === 10 || (code >= 32 && code !== 127);
    })
    .join("");
  const known = paths.filter((path): path is string => Boolean(path));
  for (const path of known.sort((a, b) => b.length - a.length))
    value = value.split(path).join("the clone");
  value = value.replace(/(^|[\s'"(=])\/[^\s'")]+/g, "$1a local path");
  const lines = value
    .split("\n")
    .map(line => line.trim())
    .filter(Boolean);
  const hint = lines.findIndex(line => line.startsWith("Please make sure"));
  const reported = (hint < 0 ? lines : lines.slice(0, hint)).slice(-2).join(" ");
  return reported.length > MAX_REASON ? `${reported.slice(0, MAX_REASON - 1)}…` : reported;
}

function fetchFailure(
  error: unknown,
  signal: AbortSignal | undefined,
  paths: Array<string | undefined>,
): string {
  if (signal?.aborted) return "The fetch was stopped before it finished.";
  if (!(error instanceof GitCommandError)) return "The clone could not be read.";
  if (error.timedOut) return "Git did not finish in time.";
  const detail = scrubGitMessage(error.detail, paths);
  if (detail) return `Git reported: ${detail}`;
  return error.exitCode === null
    ? "Git could not run."
    : `Git exited with status ${error.exitCode}.`;
}

const UNSAFE_FETCH =
  "The clone's own Git configuration sets options BigBoard will not fetch with, such as an SSH or askpass command, credentials, a proxy, or URL rewrites.";
const REMOTE_REFUSED =
  "The clone's remote URL is not the configured GitHub repository over HTTPS or SSH.";

export async function fetchRepository(
  repository: ConfiguredRepository,
  signal?: AbortSignal,
): Promise<string | null> {
  let common: string | undefined;
  try {
    const mismatch = await cloneMismatch(repository, signal);
    if (mismatch) return mismatch;
    common = await gitDirectory(repository.path, signal);
    const git = [`--git-dir=${common}`];
    const scoped = await runGit([...git, "config", "--list", "--show-scope", "--name-only"], {
      signal,
    });
    const unsafe = scoped.split("\n").some(line => {
      const [scope, key] = line.split("\t");
      return (scope === "local" || scope === "worktree") && UNSAFE_LOCAL_CONFIG.test(key ?? "");
    });
    if (unsafe) return UNSAFE_FETCH;
    const url = (await runGit([...git, "remote", "get-url", repository.remote], { signal })).trim();
    if (githubRepository(url) !== repository.id || /^(?:http|git):/i.test(url))
      return REMOTE_REFUSED;
    const ownSsh =
      process.env.GIT_SSH_COMMAND ||
      process.env.GIT_SSH ||
      (
        await runGit([...git, "config", "--get", "core.sshCommand"], { signal }).catch(() => "")
      ).trim();
    await runGit(
      [
        ...git,
        "-c",
        "fetch.writeCommitGraph=false",
        "-c",
        "fetch.recurseSubmodules=false",
        "-c",
        "fetch.bundleURI=",
        "-c",
        "core.askPass=",
        "-c",
        "core.gitProxy=",
        "-c",
        "core.alternateRefsCommand=",
        "-c",
        `remote.${repository.remote}.followRemoteHEAD=never`,
        "-c",
        "protocol.allow=never",
        "-c",
        "protocol.https.allow=always",
        "-c",
        "protocol.ssh.allow=always",
        ...(ownSsh ? [] : ["-c", "core.sshCommand=ssh -o BatchMode=yes"]),
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-prune",
        "--no-recurse-submodules",
        "--no-auto-maintenance",
        "--no-auto-gc",
        "--refmap=",
        repository.remote,
        `+refs/heads/${repository.defaultBranch}:refs/remotes/${repository.remote}/${repository.defaultBranch}`,
      ],
      {
        signal,
        timeout: FETCH_TIMEOUT,
        environment: {
          GCM_INTERACTIVE: "never",
          GIT_ASKPASS: "",
          SSH_ASKPASS: "",
          SSH_ASKPASS_REQUIRE: "never",
        },
        detached: true,
      },
    );
    return null;
  } catch (error) {
    return fetchFailure(error, signal, [repository.path, common]);
  }
}

async function attachLineEvidence(
  git: string[],
  records: ActivityRecord[],
  deadline: number,
  signal?: AbortSignal,
): Promise<boolean> {
  let failed = false;
  for (let start = 0; start < records.length; start += NUMSTAT_BATCH) {
    signal?.throwIfAborted();
    const batch = records.slice(start, start + NUMSTAT_BATCH);
    const remaining = deadline - Date.now();
    if (remaining <= 0) return true;
    try {
      const output = await runGit(
        [
          ...git,
          "log",
          "--no-walk=unsorted",
          "--stdin",
          "--root",
          "-M50%",
          "-l1000",
          "--no-ext-diff",
          "--no-textconv",
          "--no-color",
          "--no-relative",
          "--no-show-signature",
          "--ignore-submodules=none",
          "--format=%x00%H%x00",
          "--numstat",
          "-z",
          "--",
        ],
        {
          signal,
          input: `${batch.map(record => record.sha).join("\n")}\n`,
          timeout: Math.min(GIT_TIMEOUT, remaining),
        },
      );
      const changes = parseNumstat(output);
      for (const record of batch) {
        const files = changes.get(record.sha);
        if (!files) {
          failed = true;
          continue;
        }
        record.additions = files.reduce((sum, file) => sum + (file.additions ?? 0), 0);
        record.deletions = files.reduce((sum, file) => sum + (file.deletions ?? 0), 0);
        record.files = files.slice(0, MAX_EVIDENCE_FILES);
        record.filesTruncated = files.length > MAX_EVIDENCE_FILES;
      }
    } catch {
      if (signal?.aborted) throw new Error("Git collection was cancelled.");
      failed = true;
    }
  }
  return failed;
}

async function cloneShape(
  git: string[],
  signal?: AbortSignal,
): Promise<{ shallow: boolean; partial: boolean }> {
  const shallow =
    (await runGit([...git, "rev-parse", "--is-shallow-repository"], { signal })).trim() === "true";
  const config = await runGit([...git, "config", "--local", "--list"], { signal });
  const partial = config
    .split("\n")
    .some(
      line => /^extensions\.partialclone=/i.test(line) || /^remote\..*\.promisor=true$/i.test(line),
    );
  return { shallow, partial };
}

function collectionNotes(state: {
  limited: boolean;
  invalid: boolean;
  shallow: boolean;
  partial: boolean;
  linesFailed: boolean;
}): string | null {
  const notes = [
    state.limited && "History traversal reached its commit limit; counts may be incomplete.",
    state.invalid && "Unreadable author dates or commit records were skipped.",
    state.shallow && "Shallow clone: earlier history is unavailable locally.",
    state.partial && "Partial clone: line counts and paths are unavailable locally.",
    state.linesFailed && "Some commit line evidence could not be collected within the scan limits.",
  ].filter(note => typeof note === "string");
  return notes.length ? notes.join(" ") : null;
}

export async function collectGitHistory(
  repository: ConfiguredRepository,
  options: { since: string; until: string; signal?: AbortSignal },
): Promise<GitCollectionResult> {
  const { signal } = options;
  const result: GitCollectionResult = { ...emptyCollection(repository, null), fetchedAt: null };
  const deadline = Date.now() + COLLECTION_BUDGET;
  try {
    const since = Date.parse(options.since),
      until = Date.parse(options.until);
    if (!Number.isFinite(since) || !Number.isFinite(until) || since >= until)
      throw new Error("Choose a valid Git collection interval.");
    const mismatch = await cloneMismatch(repository, signal);
    if (mismatch) throw new Error(mismatch);
    const common = await gitDirectory(repository.path, signal);
    result.fetchedAt = await fetchTime(common);
    const git = [
      `--git-dir=${common}`,
      "-c",
      "core.bare=true",
      "-c",
      "mailmap.file=",
      "-c",
      "core.attributesFile=/dev/null",
    ];
    const revision = await trackingRevision(git, result.ref, signal);
    if (!revision)
      throw new Error(
        "The clone's remote-tracking default branch has not been fetched. Fetch the clone, then refresh.",
      );
    result.head = revision;
    Object.assign(result, await cloneShape(git, signal));
    const mailmap = result.partial ? [] : ["-c", `mailmap.blob=${revision}:.mailmap`];
    const header = await runGit(
      [
        ...git,
        ...mailmap,
        "log",
        "--no-merges",
        "--no-show-signature",
        `--max-count=${MAX_COMMITS + 1}`,
        "--format=%H%x00%at%x00%aN%x00%aE%x00%s",
        "-z",
        "--end-of-options",
        revision,
        "--",
      ],
      { signal },
    );
    const parsed = parseHeaders(header, repository);
    const limited = parsed.count > MAX_COMMITS;
    result.complete = !result.shallow && !result.partial && !limited && !parsed.invalid;
    result.records = parsed.records
      .slice(0, MAX_COMMITS)
      .filter(
        record => Date.parse(record.timestamp) >= since && Date.parse(record.timestamp) < until,
      );
    const linesFailed =
      !result.partial && (await attachLineEvidence(git, result.records, deadline, signal));
    result.linesComplete = result.records.every(
      record => record.additions !== null && record.deletions !== null,
    );
    result.error = collectionNotes({
      limited,
      invalid: parsed.invalid,
      shallow: result.shallow,
      partial: result.partial,
      linesFailed,
    });
    return result;
  } catch (error) {
    result.records = [];
    result.complete = false;
    result.linesComplete = false;
    result.error = signal?.aborted
      ? "Git collection was cancelled."
      : error instanceof Error
        ? error.message
        : "Local Git history is unavailable. Check the configured clone and refresh.";
    return result;
  }
}
