import type { Dependencies } from "../dependencies";
import type { ConfiguredRepository, SourceConfiguration } from "../shared";

const FETCHES_AT_ONCE = 6;

export interface FetchOutcome {
  failed: Set<string>;
  skipped: Set<string>;
}

export class Fetcher {
  private readonly attempts = new Map<string, number>();

  constructor(private readonly deps: Pick<Dependencies, "now" | "fetchRepository">) {}

  enabled(configuration: SourceConfiguration): boolean {
    return configuration.fetch !== false && process.env.BIGBOARD_FETCH !== "0";
  }

  lastAttempt(repositoryId: string): number {
    return this.attempts.get(repositoryId) ?? 0;
  }

  async fetchAll(repositories: ConfiguredRepository[], signal: AbortSignal): Promise<FetchOutcome> {
    const failed = new Set<string>();
    const skipped = new Set<string>();
    const queue = [...repositories];
    await Promise.all(
      Array.from({ length: Math.min(FETCHES_AT_ONCE, queue.length) }, async () => {
        for (let repo = queue.shift(); repo; repo = queue.shift()) {
          if (signal.aborted) {
            skipped.add(repo.id);
            continue;
          }
          this.attempts.set(repo.id, this.deps.now().getTime());
          if (!(await this.deps.fetchRepository(repo, signal).catch(() => false)))
            failed.add(repo.id);
        }
      }),
    );
    return { failed, skipped };
  }
}
