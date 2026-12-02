import { randomUUID } from "node:crypto";
import type { RefreshProgress } from "../core/shared";
import type { Clock } from "../core/time";
import type { StoreDatabase } from "../store/database";

export type ProgressListener = (progress: RefreshProgress) => void;

export function progressSentence(message: string, completed: number, total: number): string {
  return `${message} Git repositories checked ${completed}/${total}.`;
}

export function notify(listeners: Iterable<ProgressListener>, progress: RefreshProgress): void {
  for (const listener of listeners) {
    try {
      listener({ ...progress, git: { ...progress.git } });
    } catch {}
  }
}

export class ProgressReporter {
  readonly progress: RefreshProgress;

  constructor(
    private readonly database: StoreDatabase,
    private readonly deps: Clock,
    private readonly listeners: Set<ProgressListener>,
    startedAt: string,
    totalRepositories: number,
  ) {
    this.progress = {
      id: randomUUID(),
      status: "running",
      startedAt,
      updatedAt: startedAt,
      finishedAt: null,
      git: { completedRepositories: 0, totalRepositories },
      message: "Collecting Git history.",
    };
  }

  announce(): void {
    notify(this.listeners, this.progress);
  }

  publish(): void {
    this.progress.updatedAt = this.deps.now().toISOString();
    this.database.writeProgress(this.progress);
    this.announce();
  }

  say(message: string): void {
    this.progress.message = message;
    this.publish();
  }

  reused(count: number): void {
    if (!count) return;
    this.progress.git.completedRepositories += count;
    this.publish();
  }

  repositoryDone(): void {
    if (this.progress.status !== "running") return;
    this.progress.git.completedRepositories += 1;
    this.publish();
  }

  finish(status: RefreshProgress["status"], message: string): void {
    this.progress.status = status;
    this.progress.message = message;
    this.progress.finishedAt = this.deps.now().toISOString();
    this.publish();
  }
}
