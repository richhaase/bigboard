export const MAX_DISCOVERY_ROOTS = 20;

export interface ConfiguredRepository {
  id: string;
  path: string;
  remote: string;
  defaultBranch: string;
}

export interface SourceConfiguration {
  revision: number;
  repositories: ConfiguredRepository[];
  fetch?: false;
}

export interface DiscoveredRepository {
  id: string;
  path: string;
  defaultBranch: string;
  configured: boolean;
}

export function trackingRef(
  repository: Pick<ConfiguredRepository, "remote" | "defaultBranch">,
): string {
  return `refs/remotes/${repository.remote}/${repository.defaultBranch}`;
}
