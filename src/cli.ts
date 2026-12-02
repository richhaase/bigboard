import { parseArgs } from "node:util";
import { BoardStore } from "./board-store";
import { describeError } from "./errors";
import { doctor, install } from "./install";
import { progressSentence } from "./refresh/progress";
import {
  renderDoctor,
  renderError,
  renderInstall,
  renderPeople,
  renderProgress,
  renderRefresh,
  renderSources,
  renderSummary,
} from "./terminal/render";
import { type Screen, screenFor } from "./terminal/style";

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
        ...(command === "summary" ? { commits: { type: "boolean" } } : {}),
      },
    }).values as {
      json?: boolean;
      days?: string;
      repo?: string;
      lines?: boolean;
      commits?: boolean;
    };
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : "The options could not be read.");
  }
}

function days(value: string | undefined): number {
  return value === undefined ? 7 : /^\d+$/.test(value) ? Number(value) : Number.NaN;
}

function reportProgress(json: boolean) {
  const screen = screenFor(process.stderr);
  const live = process.stderr.isTTY === true && !json;
  let checked = -1;
  let message = "";
  return {
    update(completed: number, total: number, text: string) {
      if (json || (completed <= checked && text === message)) return;
      const advanced = completed > checked;
      checked = Math.max(checked, completed);
      message = text;
      if (live) process.stderr.write(`\r${renderProgress(checked, total, text, screen)}\u001b[K`);
      else if (advanced) process.stderr.write(`${progressSentence(text, checked, total)}\n`);
    },
    done() {
      if (live && checked >= 0) process.stderr.write("\r\u001b[K");
    },
  };
}

async function execute(
  command: Command,
  args: string[],
  store: BoardStore,
  screen: Screen,
): Promise<{ value: object; text: string }> {
  const flags = options(command, args);
  if (command === "summary") {
    const digest = store.digest({ days: days(flags.days), repository: flags.repo });
    return { value: digest, text: renderSummary(digest, screen, flags.commits === true) };
  }
  if (command === "people") {
    const sort = flags.lines ? "lines" : "commits";
    const unsaved = store.unsavedBoard({
      days: days(flags.days),
      repository: flags.repo ?? "all",
      compare: true,
    });
    const people = unsaved.people({ sort });
    return { value: people, text: renderPeople(people, sort, screen, unsaved.board.collectedAt) };
  }
  if (command === "sources") {
    const sources = store.sources();
    const { board } = store.unsavedBoard({ days: 7, repository: "all", compare: false });
    return { value: sources, text: renderSources(sources, board, screen) };
  }
  if (command === "install") {
    const report = await install();
    if (!report.ok) process.exitCode = 1;
    return { value: report, text: renderInstall(report, screen) };
  }
  if (command === "doctor") {
    const report = await doctor();
    return { value: report, text: renderDoctor(report, screen) };
  }
  const stop = new AbortController();
  const interrupt = () => stop.abort();
  process.once("SIGINT", interrupt);
  const progress = reportProgress(flags.json === true);
  try {
    const refreshed = await store.refresh(stop.signal, update =>
      progress.update(
        update.git.completedRepositories,
        update.git.totalRepositories,
        update.message,
      ),
    );
    return { value: refreshed, text: renderRefresh(refreshed, screen) };
  } finally {
    progress.done();
    process.off("SIGINT", interrupt);
  }
}

export async function runCommand(command: Command, args: string[]): Promise<void> {
  const json = args.includes("--json");
  const store = new BoardStore();
  try {
    const { value, text } = await execute(command, args, store, screenFor(process.stdout));
    process.stdout.write(`${json ? JSON.stringify(value, null, 2) : text}\n`);
  } catch (error) {
    const screen = screenFor(process.stderr);
    if (error instanceof UsageError) {
      process.stderr.write(
        `${renderError(command, error.message, screen)}\nRun "bigboard --help" for usage.\n`,
      );
      process.exitCode = 2;
      return;
    }
    const { code, message } = describeError(error);
    if (json) process.stdout.write(`${JSON.stringify({ error: { code, message } }, null, 2)}\n`);
    else process.stderr.write(`${renderError(command, message, screen)}\n`);
    process.exitCode = 1;
  } finally {
    store.close();
  }
}
