import type { Dependencies } from "../dependencies";
import {
  AUTO_REFRESH_HOURS,
  type CollectedWorkspace,
  type ConfiguredRepository,
  FETCH_INTERVAL_MINUTES,
  OPEN_WAIT_SECONDS,
  type RefreshProgress,
  type SourceConfiguration,
} from "../shared";
import type { StoreDatabase } from "../store/database";
import { HOUR, MINUTE, SECOND } from "../time";
import type { Fetcher } from "./fetch";
import type { Probes, Refresher } from "./refresher";

const RETRY_AFTER_FAILURE = 10 * MINUTE;
const PROBE_TIMEOUT = 15 * SECOND;
const OPEN_FETCH_TIMEOUT = 20 * SECOND;

function automatic(): boolean {
  return process.env.BIGBOARD_AUTO_REFRESH !== "0";
}

export class Freshness {
  constructor(
    private readonly database: StoreDatabase,
    private readonly fetcher: Fetcher,
    private readonly refresher: Refresher,
    private readonly deps: Pick<Dependencies, "now" | "probeRepository">,
  ) {}

  async bringUpToDate(waitMilliseconds = OPEN_WAIT_SECONDS * SECOND): Promise<boolean> {
    if (!automatic()) return false;
    const { configuration, collection, refresh } = this.database.workspace();
    if (!configuration.repositories.length) return false;
    if (!collection || collection.configRevision !== configuration.revision) {
      this.refreshIfStale();
      return false;
    }
    if (this.failedRecently(refresh)) return false;
    const started = Date.now();
    const remaining = () => Math.max(1, waitMilliseconds - (Date.now() - started));
    let probes: Probes | undefined;
    if (!this.refresher.running && refresh?.status !== "running") {
      probes = await this.fetchDue(configuration, remaining);
      if (!this.changed(configuration, collection, probes)) {
        this.refreshIfStale();
        return false;
      }
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<boolean>(resolve => {
      timer = setTimeout(
        () => resolve(false),
        Math.max(0, waitMilliseconds - (Date.now() - started)),
      );
    });
    try {
      return await Promise.race([
        (probes ? this.refresher.collectChanged(probes) : this.refresher.refresh()).then(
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
    if (this.refresher.running || !automatic()) return false;
    const { configuration, collection, refresh } = this.database.workspace();
    if (!configuration.repositories.length || refresh?.status === "running") return false;
    if (this.failedRecently(refresh)) return false;
    if (
      collection &&
      collection.configRevision === configuration.revision &&
      this.deps.now().getTime() - Date.parse(collection.generatedAt) < AUTO_REFRESH_HOURS * HOUR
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
  ): Promise<Probes> {
    const probes = await this.probe(configuration, remaining);
    if (!this.fetcher.enabled(configuration)) return probes;
    const now = this.deps.now().getTime();
    const last = (repo: ConfiguredRepository) =>
      Math.max(
        Date.parse(probes.get(repo.id)?.fetchedAt ?? "") || 0,
        this.fetcher.lastAttempt(repo.id),
      );
    const due = configuration.repositories
      .filter(repo => now - last(repo) >= FETCH_INTERVAL_MINUTES * MINUTE)
      .sort((a, b) => last(a) - last(b));
    if (!due.length) return probes;
    const { failed, skipped } = await this.fetcher.fetchAll(
      due,
      AbortSignal.timeout(Math.min(OPEN_FETCH_TIMEOUT, remaining())),
    );
    const fetched = await this.probe(configuration, remaining);
    for (const repo of due) {
      const probe = fetched.get(repo.id);
      if (probe && !skipped.has(repo.id)) probe.fetchFailed = failed.has(repo.id);
    }
    return fetched;
  }

  private changed(
    configuration: SourceConfiguration,
    collection: CollectedWorkspace,
    probes: Probes,
  ): boolean {
    return configuration.repositories.some(repo => {
      const collected = collection.git.find(value => value.repository.id === repo.id);
      const found = probes.get(repo.id);
      return (
        !collected ||
        !found ||
        (collected.revision !== null && collected.revision !== found.revision) ||
        (collected.fetchedAt ?? null) !== found.fetchedAt ||
        (found.fetchFailed !== undefined && found.fetchFailed !== Boolean(collected.fetchFailed))
      );
    });
  }
}
