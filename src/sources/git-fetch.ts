import type { ConfiguredRepository } from "../core/sources";
import { SECOND } from "../core/time";
import { GitCommandError, gitDirectory, runGit } from "./git-command";
import { cloneMismatch, githubRepository } from "./repository";

const FETCH_TIMEOUT = 30 * SECOND;
const MAX_REASON = 300;

const UNSAFE_LOCAL_CONFIG =
  /^(?:core\.(?:sshcommand|askpass|gitproxy|alternaterefscommand)|credential\..*|url\..*|protocol\..*|http\..*|ssh\..*|remote\..*\.(?:uploadpack|proxy|vcs)|fetch\.bundleuri)$/;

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
