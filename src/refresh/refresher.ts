import { randomUUID } from "node:crypto";
import {
  COLLECTION_DAYS,
  type CollectedWorkspace,
  type GitCollectionResult,
} from "../core/collection";
import { BoardError, describeError } from "../core/errors";
import { projectCoverage } from "../core/projection";
import type { RefreshProgress } from "../core/refresh";
import type { ConfiguredRepository, SourceConfiguration } from "../core/sources";
import { DAY, SECOND } from "../core/time";
import type { Dependencies } from "../sources/dependencies";
import { emptyCollection } from "../sources/history";
import { mapLimited } from "../sources/pool";
import type { StoreDatabase } from "../store/database";
import type { Fetcher } from "./fetch";
import { notify, type ProgressListener, ProgressReporter } from "./progress";

const REFRESH_TIMEOUT = 150 * SECOND;
const FETCH_TIMEOUT = 60 * SECOND;
const COLLECTIONS_AT_ONCE = 4;
const FOLLOW_INTERVAL = 200;
const SUPERSEDED =
  "Source settings or collected data changed while refreshing. Read the board and refresh again if needed.";

export type Probe = Awaited<ReturnType<Dependencies["probeRepository"]>>;
export type Probes = Map<string, Probe>;

export interface OpenTimeCheck {
  probes: Probes;
  fetchAttempted: Set<string>;
  fetchFailed: Map<string, string>;
}

export interface RefreshResult {
  joined?: true;
  collectionId: string;
  collectedAt: string;
  configurationRevision: number;
  repositoryCount: number;
  complete: boolean;
  notFetched: string[];
  note: string;
}

interface RefreshRequest {
  signal?: AbortSignal;
  onProgress?: ProgressListener;
  check?: OpenTimeCheck;
}

interface Gathering {
  configuration: SourceConfiguration;
  reporter: ProgressReporter;
  bounded: AbortSignal;
  window: { since: string; until: string };
  check?: OpenTimeCheck;
  unfetched: Map<string, string> | null;
}

interface RefreshRun {
  revision: number;
  listeners: Set<ProgressListener>;
  result: Promise<RefreshResult>;
}

function unreadable(repository: ConfiguredRepository): GitCollectionResult {
  return emptyCollection(
    repository,
    "Git history could not be read. Check the selected clone and default remote branch.",
  );
}

function reusable(collected: GitCollectionResult, probe: Probe): boolean {
  return (
    probe.head !== null &&
    probe.head === collected.head &&
    (collected.complete || collected.shallow || collected.partial)
  );
}

function joinRun(result: Promise<RefreshResult>, signal?: AbortSignal): Promise<RefreshResult> {
  if (!signal) return result;
  const stopped = () =>
    new BoardError(
      "refresh_cancelled",
      "Stopped waiting for the refresh already running in this process. That refresh continues.",
    );
  if (signal.aborted) return Promise.reject(stopped());
  return new Promise((resolve, reject) => {
    const abort = () => reject(stopped());
    signal.addEventListener("abort", abort, { once: true });
    result.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export class Refresher {
  private run: RefreshRun | null = null;

  constructor(
    private readonly database: StoreDatabase,
    private readonly fetcher: Fetcher,
    private readonly deps: Pick<Dependencies, "now" | "collectGitHistory">,
  ) {}

  get running(): boolean {
    return this.run !== null;
  }

  refresh(signal?: AbortSignal, onProgress?: ProgressListener): Promise<RefreshResult> {
    return this.start({ signal, onProgress });
  }

  collectChanged(check: OpenTimeCheck): Promise<RefreshResult> {
    return this.start({ check });
  }

  private async start({ signal, onProgress, check }: RefreshRequest): Promise<RefreshResult> {
    const revision = this.database.configuration().revision;
    const active = this.run;
    if (active && active.revision === revision) {
      if (onProgress) active.listeners.add(onProgress);
      try {
        return { ...(await joinRun(active.result, signal)), joined: true };
      } finally {
        if (onProgress) active.listeners.delete(onProgress);
      }
    }
    const listeners = new Set(onProgress ? [onProgress] : []);
    const run: RefreshRun = {
      revision,
      listeners,
      result: this.collect(listeners, signal, check),
    };
    this.run = run;
    try {
      return await run.result;
    } finally {
      if (this.run === run) this.run = null;
    }
  }

  private async collect(
    listeners: Set<ProgressListener>,
    signal?: AbortSignal,
    check?: OpenTimeCheck,
  ): Promise<RefreshResult> {
    const configuration = this.database.configuration();
    if (!configuration.repositories.length)
      throw new BoardError(
        "sources_required",
        "Configure repository paths or import the native BigBoard selection before refreshing.",
      );
    const until = this.deps.now().toISOString();
    const reporter = new ProgressReporter(
      this.database,
      this.deps,
      listeners,
      until,
      configuration.repositories.length,
    );
    const claim = this.database.transaction(
      "IMMEDIATE",
      (): { elsewhere: string } | { elsewhere: null; verification: number } => {
        const elsewhere = this.database.runningElsewhere(configuration.revision);
        if (elsewhere) return { elsewhere };
        return {
          elsewhere: null,
          verification: this.database.claimRefresh(configuration.revision, reporter.progress),
        };
      },
    );
    if (claim.elsewhere !== null)
      return this.follow(claim.elsewhere, configuration, listeners, signal);

    const since = new Date(Date.parse(until) - COLLECTION_DAYS * DAY).toISOString();
    const limit = AbortSignal.timeout(REFRESH_TIMEOUT);
    const bounded = signal ? AbortSignal.any([signal, limit]) : limit;
    reporter.announce();
    try {
      const unfetched = check ? null : await this.fetchFirst(configuration, reporter, bounded);
      const git = await this.gather({
        configuration,
        reporter,
        bounded,
        window: { since, until },
        check,
        unfetched,
      });
      bounded.throwIfAborted();
      const collection: CollectedWorkspace = {
        id: randomUUID(),
        configurationRevision: configuration.revision,
        collectedAt: this.deps.now().toISOString(),
        since,
        until,
        git: git.sort((a, b) => a.repository.id.localeCompare(b.repository.id)),
      };
      if (!this.database.storeCollection(collection, configuration.revision, claim.verification))
        throw new BoardError("refresh_superseded", SUPERSEDED);
      const outcome = this.outcome(configuration, collection);
      reporter.finish(
        "complete",
        outcome.complete
          ? "Sources refreshed."
          : "Sources refreshed with coverage gaps. Check source coverage for details.",
      );
      return outcome;
    } catch (error) {
      const failure = this.failure(error, signal, bounded);
      reporter.finish(failure.status, failure.message);
      throw failure.error;
    }
  }

  private async fetchFirst(
    configuration: SourceConfiguration,
    reporter: ProgressReporter,
    bounded: AbortSignal,
  ): Promise<Map<string, string> | null> {
    if (!this.fetcher.enabled(configuration)) return null;
    reporter.say("Fetching default branches.");
    const { failed, skipped } = await this.fetcher.fetchAll(
      configuration.repositories,
      AbortSignal.any([bounded, AbortSignal.timeout(FETCH_TIMEOUT)]),
    );
    bounded.throwIfAborted();
    reporter.say("Collecting Git history.");
    return new Map([
      ...failed,
      ...[...skipped].map(
        id => [id, "The refresh ran out of time before this clone was fetched."] as const,
      ),
    ]);
  }

  private async gather({
    configuration,
    reporter,
    bounded,
    window,
    check,
    unfetched,
  }: Gathering): Promise<GitCollectionResult[]> {
    const probes = check?.probes;
    const prior = check ? this.database.workspace().collection : null;
    const priorResult = (id: string) =>
      prior?.configurationRevision === configuration.revision
        ? prior.git.find(value => value.repository.id === id)
        : undefined;
    const failure = (id: string): { failed: boolean; reason?: string } => {
      if (unfetched) return { failed: unfetched.has(id), reason: unfetched.get(id) };
      if (check?.fetchAttempted.has(id))
        return { failed: check.fetchFailed.has(id), reason: check.fetchFailed.get(id) };
      const before = priorResult(id);
      return { failed: Boolean(before?.fetchFailed), reason: before?.fetchError };
    };
    const marked = (collected: GitCollectionResult): GitCollectionResult => {
      const { fetchFailed: _failed, fetchError: _reason, ...result } = collected;
      const { failed, reason } = failure(result.repository.id);
      if (!failed) return result;
      return { ...result, fetchFailed: true, ...(reason ? { fetchError: reason } : {}) };
    };
    const git: GitCollectionResult[] = [];
    const queue: ConfiguredRepository[] = [];
    let reused = 0;
    for (const repo of configuration.repositories) {
      const collected = priorResult(repo.id);
      const probe = probes?.get(repo.id);
      if (collected && probe && reusable(collected, probe)) {
        git.push(
          marked({
            ...collected,
            fetchedAt: probe.fetchedAt,
            records: collected.records.filter(record => record.timestamp >= window.since),
          }),
        );
        reused += 1;
      } else queue.push(repo);
    }
    reporter.reused(reused);
    const collected = await mapLimited(queue, COLLECTIONS_AT_ONCE, async repo => {
      bounded.throwIfAborted();
      const probe = probes?.get(repo.id);
      try {
        const result = await this.deps.collectGitHistory(repo, { ...window, signal: bounded });
        return marked(
          result.head === null && probe ? { ...result, fetchedAt: probe.fetchedAt } : result,
        );
      } catch {
        return marked(unreadable(repo));
      } finally {
        reporter.repositoryDone();
      }
    });
    git.push(...collected);
    return git;
  }

  private failure(
    error: unknown,
    signal: AbortSignal | undefined,
    bounded: AbortSignal,
  ): { status: RefreshProgress["status"]; message: string; error: BoardError } {
    const status = signal?.aborted ? "cancelled" : "failed";
    if (error instanceof BoardError) {
      const message =
        error.code === "refresh_superseded"
          ? "Refresh was superseded by newer source settings or another refresh."
          : this.stopMessage(signal, bounded);
      return { status, message, error };
    }
    const described = describeError(error);
    const message = this.stopMessage(signal, bounded);
    if (described.code === "store_busy")
      return { status, message, error: new BoardError(described.code, described.message) };
    const stopped = signal?.aborted || bounded.aborted;
    return {
      status,
      message,
      error: stopped
        ? new BoardError(
            "refresh_cancelled",
            "Source refresh was cancelled or timed out. Previous Git evidence remains available.",
          )
        : new BoardError(
            "refresh_failed",
            "Source refresh could not finish. Previous Git evidence remains available. Refresh again.",
          ),
    };
  }

  private stopMessage(signal: AbortSignal | undefined, bounded: AbortSignal): string {
    if (signal?.aborted)
      return "Source refresh was cancelled. Previous Git evidence remains available.";
    if (bounded.aborted)
      return "Source refresh timed out. Previous Git evidence remains available.";
    return "Source refresh could not finish. Check source coverage and retry.";
  }

  private outcome(
    configuration: SourceConfiguration,
    collection: CollectedWorkspace,
  ): RefreshResult {
    const complete = projectCoverage(configuration.repositories, collection).every(
      repo => repo.historyComplete && repo.linesComplete,
    );
    const notFetched = collection.git.filter(git => git.fetchFailed).map(git => git.repository.id);
    const note = complete
      ? "Git history collection completed."
      : "Collection completed with coverage gaps; inspect the board's repository coverage.";
    return {
      collectionId: collection.id,
      collectedAt: collection.collectedAt,
      configurationRevision: configuration.revision,
      repositoryCount: configuration.repositories.length,
      complete,
      notFetched,
      note: notFetched.length
        ? `${note} ${notFetched.length} of ${configuration.repositories.length} default branches could not be fetched, so those clones show their last fetched history.`
        : note,
    };
  }

  private async follow(
    runId: string,
    configuration: SourceConfiguration,
    listeners: Set<ProgressListener>,
    signal?: AbortSignal,
  ): Promise<RefreshResult> {
    let heard = "";
    for (;;) {
      const progress = this.database.progressOf(runId);
      if (!progress) throw new BoardError("refresh_superseded", SUPERSEDED);
      const state = `${progress.status}:${progress.git.completedRepositories}`;
      if (state !== heard) {
        heard = state;
        notify(listeners, progress);
      }
      if (progress.status === "complete") {
        const workspace = this.database.workspace();
        if (!workspace.collection || workspace.configuration.revision !== configuration.revision)
          throw new BoardError("refresh_superseded", SUPERSEDED);
        return { ...this.outcome(configuration, workspace.collection), joined: true };
      }
      if (progress.status !== "running")
        throw new BoardError(
          "refresh_failed",
          `A refresh running in another BigBoard process did not finish. ${progress.message}`,
        );
      if (signal?.aborted)
        throw new BoardError(
          "refresh_cancelled",
          "Stopped waiting for a refresh running in another BigBoard process. That refresh continues.",
        );
      await new Promise(resolve => setTimeout(resolve, FOLLOW_INTERVAL));
    }
  }
}
