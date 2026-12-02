import { stat } from "node:fs/promises";
import { join } from "node:path";
import {
  type ActivityRecord,
  commitUrl,
  type FileChange,
  type GitCollectionResult,
  MAX_EVIDENCE_FILES,
} from "../core/collection";
import { type ConfiguredRepository, trackingRef } from "../core/sources";
import { SECOND } from "../core/time";
import { GIT_TIMEOUT, gitDirectory, OID, runGit } from "./git-command";
import { cloneMismatch } from "./repository";

const MAX_COMMITS = 20_000;
const COLLECTION_BUDGET = 30 * SECOND;
const NUMSTAT_BATCH = 100;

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
