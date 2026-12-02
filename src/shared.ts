import { version } from "../package.json";
import { BoardError } from "./errors";

export const APP_VERSION = version;
export const MAX_EVIDENCE_FILES = 25;
export const PERIOD_DAYS = [1, 7, 14, 30, 90, 180] as const;
export const COLLECTION_DAYS = 180;
export const AUTO_REFRESH_HOURS = 6;
export const STALE_FETCH_DAYS = 7;
export const FETCH_INTERVAL_MINUTES = 5;
export const OPEN_WAIT_SECONDS = 45;
export type PeriodDays = (typeof PERIOD_DAYS)[number];
export type BucketInterval = "hour" | "day" | "week";
export type RepositoryFilter = string;
export type BoardViewMode = "activity" | "people";
export type BoardMetric = "commits" | "lines";

export interface ScopeQuery {
  days: number;
  repository: RepositoryFilter;
  compare: boolean;
}

export interface BoardQuery extends ScopeQuery {
  days: PeriodDays;
}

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
  revision: string | null;
  ref: string;
  shallow: boolean;
  partial: boolean;
  complete: boolean;
  linesComplete: boolean;
  records: ActivityRecord[];
  error: string | null;
  fetchedAt?: string | null;
  fetchFailed?: boolean;
}

export function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function trackingRef(
  repository: Pick<ConfiguredRepository, "remote" | "defaultBranch">,
): string {
  return `refs/remotes/${repository.remote}/${repository.defaultBranch}`;
}

export function commitUrl(repository: string, sha: string): string {
  return `https://github.com/${repository}/commit/${sha}`;
}

export function emptyCollection(
  repository: ConfiguredRepository,
  error: string | null,
): GitCollectionResult {
  return {
    repository,
    revision: null,
    ref: trackingRef(repository),
    shallow: false,
    partial: false,
    complete: false,
    linesComplete: false,
    records: [],
    error,
  };
}

export interface CollectedWorkspace {
  id: string;
  configRevision: number;
  generatedAt: string;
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
  revision: string | null;
  ref: string;
  shallow: boolean;
  partial: boolean;
  historyComplete: boolean;
  linesComplete: boolean;
  errors: string[];
  fetchedAt?: string | null;
  fetchFailed?: boolean;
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

export interface RefreshProgress {
  id: string;
  status: "running" | "complete" | "failed" | "cancelled";
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
  git: { completedRepositories: number; totalRepositories: number };
  message: string;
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

export interface DiscoveredRepository {
  id: string;
  path: string;
  defaultBranch: string;
  configured: boolean;
}

export const BOARD_RESOURCE_URI = "ui://bigboard/activity.html";

type SnapshotArgs = { board_id: string; snapshot_id: string };

export type PanelToolArgs = {
  read_board: { board_id: string; known_snapshot_id?: string };
  update_board: { board_id: string; expected_revision: number } & Partial<BoardQuery>;
  query_people: SnapshotArgs & { cursor?: string; sort?: BoardMetric };
  query_evidence: SnapshotArgs & { bucket_start?: string; person_id?: string; cursor?: string };
  query_areas: SnapshotArgs;
  refresh_sources: Record<string, never>;
};

export type PanelTool = keyof PanelToolArgs;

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

export interface ProjectedWorkspace extends PanelWorkspace {
  refresh: RefreshProgress | null;
}

export function validateQuery(value: unknown): BoardQuery {
  const query = value as Partial<BoardQuery> | null;
  const days = PERIOD_DAYS.find(option => option === query?.days);
  if (
    !query ||
    days === undefined ||
    typeof query.repository !== "string" ||
    !query.repository ||
    typeof query.compare !== "boolean"
  ) {
    throw new BoardError(
      "invalid_query",
      `Use days ${PERIOD_DAYS.join(", ")}, a configured repository or all, and a boolean comparison setting.`,
    );
  }
  return { days, repository: query.repository, compare: query.compare };
}
