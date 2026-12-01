import { parseArgs } from "node:util";
import { BoardStore } from "./board-store";
import { describeError } from "./errors";
import { digestText, peopleListText, refreshText, sourcesText } from "./format";
import { doctor, doctorText, install, installText } from "./install";

export const COMMANDS = ["summary", "people", "sources", "refresh", "install", "doctor"] as const;
type Command = (typeof COMMANDS)[number];

class UsageError extends Error {}

function options(command: Command, args: string[]) {
  try {
    const period = command === "summary" || command === "people";
    return parseArgs({
      args,
      allowPositionals: false,
      strict: true,
      options: {
        json: { type: "boolean" },
        ...(period ? { days: { type: "string" }, repo: { type: "string" } } : {}),
        ...(command === "people" ? { lines: { type: "boolean" } } : {}),
      },
    }).values as { json?: boolean; days?: string; repo?: string; lines?: boolean };
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : "The options could not be read.");
  }
}

function days(value: string | undefined): number {
  return value === undefined ? 7 : /^\d+$/.test(value) ? Number(value) : Number.NaN;
}

async function execute(
  command: Command,
  args: string[],
  store: BoardStore,
): Promise<{ value: object; text: string }> {
  const flags = options(command, args);
  if (command === "summary") {
    const digest = await store.digest(days(flags.days), flags.repo ?? "all", true);
    return { value: digest, text: digestText(digest) };
  }
  if (command === "people") {
    const sort = flags.lines ? "lines" : "commits";
    const people = store
      .view({ days: days(flags.days) as 7, repository: flags.repo ?? "all", compare: true })
      .people(sort);
    return { value: people, text: peopleListText(people, sort) };
  }
  if (command === "sources") {
    const sources = store.sources();
    return {
      value: sources,
      text: sourcesText(sources, store.view({ days: 7, repository: "all", compare: false }).board),
    };
  }
  if (command === "install") {
    const report = await install();
    if (!report.ok) process.exitCode = 1;
    return { value: report, text: installText(report) };
  }
  if (command === "doctor") {
    const report = await doctor();
    return { value: report, text: doctorText(report) };
  }
  const stop = new AbortController();
  const interrupt = () => stop.abort();
  process.once("SIGINT", interrupt);
  let checked = -1;
  try {
    const refreshed = await store.refresh(stop.signal, progress => {
      if (flags.json || progress.git.completedRepositories <= checked) return;
      checked = progress.git.completedRepositories;
      process.stderr.write(
        `${progress.message} Git repositories checked ${checked}/${progress.git.totalRepositories}.\n`,
      );
    });
    return { value: refreshed, text: refreshText(refreshed) };
  } finally {
    process.off("SIGINT", interrupt);
  }
}

export async function runCommand(command: Command, args: string[]): Promise<void> {
  const json = args.includes("--json");
  const store = new BoardStore();
  try {
    const { value, text } = await execute(command, args, store);
    process.stdout.write(`${json ? JSON.stringify(value, null, 2) : text}\n`);
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(
        `bigboard ${command}: ${error.message}\nRun "bigboard --help" for usage.\n`,
      );
      process.exitCode = 2;
      return;
    }
    const { code, message } = describeError(error);
    if (json) process.stdout.write(`${JSON.stringify({ error: { code, message } }, null, 2)}\n`);
    else process.stderr.write(`bigboard ${command}: ${message}\n`);
    process.exitCode = 1;
  } finally {
    store.close();
  }
}
