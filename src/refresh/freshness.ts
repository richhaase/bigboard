import type { CollectedWorkspace } from "../core/collection";
import {
  AUTO_REFRESH_HOURS,
  FETCH_INTERVAL_MINUTES,
  OPEN_WAIT_SECONDS,
  RETRY_AFTER_FAILURE_MINUTES,
  type RefreshProgress,
} from "../core/refresh";
import type { ConfiguredRepository, SourceConfiguration } from "../core/sources";
import { HOUR, MINUTE, SECOND } from "../core/time";
import type { Dependencies } from "../sources/dependencies";
import type { StoreDatabase } from "../store/database";
import type { Fetcher } from "./fetch";
import type { OpenTimeCheck, Probes, Refresher } from "./refresher";

const RETRY_AFTER_FAILURE = RETRY_AFTER_FAILURE_MINUTES * MINUTE;
const PROBE_TIMEOUT = 15 * SECOND;
const OPEN_FETCH_TIMEOUT = 20 * SECOND;

export class Freshness {
  constructor(
    private readonly database: StoreDatabase,
    private readonly fetcher: Fetcher,
    private readonly refresher: Refresher,
    private readonly deps: Pick<Dependencies, "now" | "probeRepository" | "autoRefresh">,
  ) {}

  async bringUpToDate(waitMilliseconds = OPEN_WAIT_SECONDS * SECOND): Promise<boolean> {
    if (!this.deps.autoRefresh()) return false;
    const { configuration, collection, refresh } = this.database.workspace();
    if (!configuration.repositories.length) return false;
    if (!collection || collection.configurationRevision !== configuration.revision) {
      this.refreshIfStale();
      return false;
    }
    if (this.failedRecently(refresh)) return false;
    const deadline = Date.now() + waitMilliseconds;
    const remaining = () => Math.max(1, deadline - Date.now());
    let check: OpenTimeCheck | undefined;
    if (!this.refresher.running && refresh?.status !== "running") {
      check = await this.fetchDue(configuration, remaining);
      if (!this.changed(configuration, collection, check)) {
        this.refreshIfStale();
        return false;
      }
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<boolean>(resolve => {
      timer = setTimeout(() => resolve(false), remaining());
    });
    try {
      return await Promise.race([
        (check ? this.refresher.collectChanged(check) : this.refresher.refresh()).then(
          () => true,
          () => false,
        ),
        waited,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  refreshIfStale(): boolean {
    if (this.refresher.running || !this.deps.autoRefresh()) return false;
    const { configuration, collection, refresh } = this.database.workspace();
    if (!configuration.repositories.length || refresh?.status === "running") return false;
    if (this.failedRecently(refresh)) return false;
    if (
      collection &&
      collection.configurationRevision === configuration.revision &&
      this.deps.now().getTime() - Date.parse(collection.collectedAt) < AUTO_REFRESH_HOURS * HOUR
    )
      return false;
    void this.refresher.refresh().catch(() => {});
    return true;
  }

  private failedRecently(refresh: RefreshProgress | null): boolean {
    return Boolean(
      refresh?.finishedAt &&
        refresh.status !== "complete" &&
        this.deps.now().getTime() - Date.parse(refresh.finishedAt) < RETRY_AFTER_FAILURE,
    );
  }

  private async probe(
    configuration: SourceConfiguration,
    remaining: () => number,
  ): Promise<Probes> {
    const signal = AbortSignal.timeout(Math.min(PROBE_TIMEOUT, remaining()));
    return new Map(
      await Promise.all(
        configuration.repositories.map(
          async repo => [repo.id, await this.deps.probeRepository(repo, signal)] as const,
        ),
      ),
    );
  }

  private async fetchDue(
    configuration: SourceConfiguration,
    remaining: () => number,
  ): Promise<OpenTimeCheck> {
    const probes = await this.probe(configuration, remaining);
    const unattempted = {
      probes,
      fetchAttempted: new Set<string>(),
      fetchFailed: new Map<string, string>(),
    };
    if (!this.fetcher.enabled(configuration)) return unattempted;
    const now = this.deps.now().getTime();
    const last = (repo: ConfiguredRepository) =>
      Math.max(
        Date.parse(probes.get(repo.id)?.fetchedAt ?? "") || 0,
        this.fetcher.lastAttempt(repo.id),
      );
    const due = configuration.repositories
      .filter(repo => now - last(repo) >= FETCH_INTERVAL_MINUTES * MINUTE)
      .sort((a, b) => last(a) - last(b));
    if (!due.length) return unattempted;
    const { failed, skipped } = await this.fetcher.fetchAll(
      due,
      AbortSignal.timeout(Math.min(OPEN_FETCH_TIMEOUT, remaining())),
    );
    return {
      probes: await this.probe(configuration, remaining),
      fetchAttempted: new Set(due.map(repo => repo.id).filter(id => !skipped.has(id))),
      fetchFailed: failed,
    };
  }

  private changed(
    configuration: SourceConfiguration,
    collection: CollectedWorkspace,
    { probes, fetchAttempted, fetchFailed }: OpenTimeCheck,
  ): boolean {
    return configuration.repositories.some(repo => {
      const collected = collection.git.find(value => value.repository.id === repo.id);
      const found = probes.get(repo.id);
      return (
        !collected ||
        !found ||
        (collected.head !== null && collected.head !== found.head) ||
        (collected.fetchedAt ?? null) !== found.fetchedAt ||
        (fetchAttempted.has(repo.id) &&
          (fetchFailed.get(repo.id) ?? null) !==
            (collected.fetchFailed ? (collected.fetchError ?? "") : null))
      );
    });
  }
}
