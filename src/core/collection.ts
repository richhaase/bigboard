import type { RefreshProgress } from "./refresh";
import type { ConfiguredRepository } from "./sources";

export const MAX_EVIDENCE_FILES = 25;
export const COLLECTION_DAYS = 180;

export interface FileChange {
  path: string;
  additions: number | null;
  deletions: number | null;
}

export interface ActivityRecord {
  id: string;
  repository: string;
  sha: string;
  timestamp: string;
  subject: string;
  contributor: string;
  email: string;
  additions: number | null;
  deletions: number | null;
  files: FileChange[];
  filesTruncated?: boolean;
  url: string;
}

export interface GitCollectionResult {
  repository: ConfiguredRepository;
  head: string | null;
  ref: string;
  shallow: boolean;
  partial: boolean;
  complete: boolean;
  linesComplete: boolean;
  records: ActivityRecord[];
  error: string | null;
  fetchedAt?: string | null;
  fetchFailed?: boolean;
  fetchError?: string;
}

export function commitUrl(repository: string, sha: string): string {
  return `https://github.com/${repository}/commit/${sha}`;
}

export interface CollectedWorkspace {
  id: string;
  configurationRevision: number;
  collectedAt: string;
  since: string;
  until: string;
  git: GitCollectionResult[];
}

export interface PanelWorkspace {
  trimmed?: true;
  timezone?: string;
  generation: number;
  configuration: { revision: number; repositories: Omit<ConfiguredRepository, "path">[] };
  collection:
    | (Omit<CollectedWorkspace, "git"> & {
        git: (Omit<GitCollectionResult, "repository"> & {
          repository: Omit<ConfiguredRepository, "path">;
        })[];
      })
    | null;
}

export interface ProjectedWorkspace extends PanelWorkspace {
  refresh: RefreshProgress | null;
}
