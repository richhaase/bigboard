import type { ActivityRecord } from "./collection";
import type { BoardMetric, BoardQuery, BoardViewMode, BucketInterval, ScopeQuery } from "./query";
import type { RefreshProgress } from "./refresh";

export interface RepositoryTotal {
  repository: string;
  commits: number;
  previousCommits: number | null;
  additions: number;
  deletions: number;
  people: number;
  series: number[];
}

export interface AreaTotal {
  repository: string;
  area: string;
  commits: number;
  additions: number;
  deletions: number;
}

export type BoardHighlight = { commits: number; previousCommits: number | null } & (
  | { kind: "peak" | "interval-change"; bucketStart: string; repository: null }
  | { kind: "repository-change"; bucketStart: null; repository: string }
);

export interface RepositoryCoverage {
  repository: string;
  head: string | null;
  ref: string;
  shallow: boolean;
  partial: boolean;
  historyComplete: boolean;
  linesComplete: boolean;
  errors: string[];
  fetchedAt?: string | null;
  fetchFailed?: boolean;
  fetchError?: string;
}

export interface ActivityBucket {
  start: string;
  end: string;
  previousStart: string | null;
  commits: number;
  additions: number;
  deletions: number;
  unknownLineCommits: number;
  previousCommits: number | null;
  previousAdditions: number | null;
  previousDeletions: number | null;
  recordIds: string[];
  recordIdsTruncated: boolean;
}

export interface BoardSnapshot<Q extends ScopeQuery = BoardQuery> {
  initialView?: BoardViewMode;
  refresh?: RefreshProgress | null;
  boardId: string;
  revision: number;
  snapshotId: string;
  updatedAt: string;
  query: Q;
  scope: { since: string; until: string; timezone: string };
  coverage: { source: "git"; complete: boolean; note: string; repositories: RepositoryCoverage[] };
  configuration: { revision: number; repositories: string[]; needsRefresh: boolean };
  collectedAt: string | null;
  buckets: ActivityBucket[];
  repositories: RepositoryTotal[];
  highlights: BoardHighlight[];
  contributors: { total: number; new: number | null };
  unsaved?: boolean;
  interval: BucketInterval;
  historyStart: string | null;
  totals: {
    commits: number;
    additions: number;
    deletions: number;
    unknownLineCommits: number;
    previousCommits: number | null;
    previousAdditions: number | null;
    previousDeletions: number | null;
  };
}

export interface BoardUnchanged {
  unchanged: true;
  snapshotId: string;
  refresh: RefreshProgress | null;
}

export interface PersonSummary {
  id: string;
  name: string;
  identity: string;
  commits: number;
  previousCommits: number | null;
  additions: number;
  deletions: number;
  unknownLineCommits: number;
  repositories: string[];
  series: number[];
  lineSeries: number[];
  previousAdditions: number | null;
  previousDeletions: number | null;
  lastCommitAt: string;
  newInPeriod: boolean | null;
}

export interface PeopleResult {
  boardId: string;
  revision: number;
  snapshotId: string;
  query: BoardQuery;
  scope: BoardSnapshot["scope"];
  coverage: BoardSnapshot["coverage"];
  people: PersonSummary[];
  totalPeople: number;
  nextCursor: string | null;
}

export interface EvidenceResult {
  boardId: string;
  revision: number;
  snapshotId: string;
  query: BoardQuery;
  scope: BoardSnapshot["scope"];
  coverage: BoardSnapshot["coverage"];
  bucketStart: string | null;
  records: ActivityRecord[];
  nextCursor: string | null;
  totalRecords: number;
  selectedPersonId?: string;
}

export interface SelectionContext {
  boardId: string;
  revision: number;
  snapshotId: string;
  query: BoardQuery;
  scope: BoardSnapshot["scope"];
  bucketStart: string | null;
  recordIds: string[];
  recordIdsTruncated?: boolean;
  view?: BoardViewMode;
  metric?: BoardMetric;
  personId?: string | null;
  unsaved?: boolean;
  summary?: {
    commits: number;
    previousCommits: number | null;
    repositories: RepositoryTotal[];
    people: { name: string; commits: number; previousCommits: number | null }[];
    highlights: BoardHighlight[];
  };
}

export interface AreasResult {
  boardId: string;
  revision: number;
  snapshotId: string;
  query: BoardQuery;
  scope: BoardSnapshot["scope"];
  areas: AreaTotal[];
  totalAreas: number;
  sampled: boolean;
}

export interface DigestCommit {
  sha: string;
  subject: string;
  contributor: string;
  timestamp: string;
}

export interface ActivityDigest {
  query: ScopeQuery;
  scope: BoardSnapshot["scope"];
  coverage: BoardSnapshot["coverage"];
  collectedAt: string | null;
  interval: BucketInterval;
  historyStart: string | null;
  totals: BoardSnapshot["totals"];
  contributors: { total: number; new: number | null };
  repositories: (Omit<RepositoryTotal, "series"> & { recent: DigestCommit[] })[];
  otherRepositories: number;
  people: (Omit<PersonSummary, "series" | "lineSeries"> & { recent: string[] })[];
  otherPeople: number;
  areas: AreaTotal[];
  highlights: BoardHighlight[];
  activity: { start: string; end: string; commits: number; additions: number; deletions: number }[];
}

export interface PeoplePage {
  cursor?: string;
  sort?: BoardMetric;
}

export interface EvidenceSelection {
  bucketStart?: string;
  cursor?: string;
  personId?: string;
}

export interface ProjectedBoard<Q extends ScopeQuery = BoardQuery> {
  boardId: string;
  revision: number;
  updatedAt: string;
  query: Q;
}
