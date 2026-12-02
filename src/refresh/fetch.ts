import type { ConfiguredRepository, SourceConfiguration } from "../core/sources";
import type { Dependencies } from "../sources/dependencies";
import { mapLimited } from "../sources/pool";

const FETCHES_AT_ONCE = 6;

export interface FetchOutcome {
  failed: Map<string, string>;
  skipped: Set<string>;
}

export class Fetcher {
  private readonly attempts = new Map<string, number>();

  constructor(
    private readonly deps: Pick<Dependencies, "now" | "fetchRepository" | "fetchEnabled">,
  ) {}

  enabled(configuration: SourceConfiguration): boolean {
    return configuration.fetch !== false && this.deps.fetchEnabled();
  }

  lastAttempt(repositoryId: string): number {
    return this.attempts.get(repositoryId) ?? 0;
  }

  async fetchAll(repositories: ConfiguredRepository[], signal: AbortSignal): Promise<FetchOutcome> {
    const failed = new Map<string, string>();
    const skipped = new Set<string>();
    await mapLimited(repositories, FETCHES_AT_ONCE, async repo => {
      if (signal.aborted) {
        skipped.add(repo.id);
        return;
      }
      this.attempts.set(repo.id, this.deps.now().getTime());
      const reason = await this.deps.fetchRepository(repo, signal);
      if (reason !== null) failed.set(repo.id, reason);
    });
    return { failed, skipped };
  }
}
