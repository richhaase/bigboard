import { spawn } from "node:child_process";
import { SECOND } from "../core/time";

export const MEGABYTE = 1024 * 1024;
const MAX_OUTPUT = 16 * MEGABYTE;
export const GIT_TIMEOUT = 15 * SECOND;
const MAX_STDERR = 4096;
export const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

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

export function runGit(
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

export async function gitDirectory(path: string, signal?: AbortSignal): Promise<string> {
  return (
    await runGit(["-C", path, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
      signal,
    })
  ).trim();
}
