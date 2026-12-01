import {
  calendarEdges,
  type Edge,
  edgeIndex,
  intervalFor,
  periodFor,
  previousEdge,
  resolveTimezone,
} from "./calendar";
import { BoardError } from "./errors";
import type {
  ActivityDigest,
  ActivityRecord,
  AreasResult,
  AreaTotal,
  BoardHighlight,
  BoardMetric,
  BoardQuery,
  BoardSnapshot,
  EvidenceResult,
  PanelWorkspace,
  PeopleResult,
  PersonSummary,
  RefreshProgress,
  RepositoryCoverage,
  RepositoryTotal,
} from "./shared";
import { MAX_EVIDENCE_FILES, PERIOD_DAYS } from "./shared";

const PAGE_SIZE = 25;
const MAX_BUCKET_RECORDS = 420;

export interface ProjectedBoard {
  boardId: string;
  revision: number;
  updatedAt: string;
  query: BoardQuery;
}
export interface ProjectedWorkspace extends PanelWorkspace {
  refresh: RefreshProgress | null;
}

function encode(value: unknown): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(JSON.stringify(value)))
    binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decode(value: string): unknown {
  const binary = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
  return JSON.parse(
    new TextDecoder().decode(Uint8Array.from(binary, character => character.charCodeAt(0))),
  );
}

function gitPersonId(record: ActivityRecord): string {
  return `git:${encode(record.email ? ["email", record.email] : ["record", record.id])}`;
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

export function snapshotIdFor(boardId: string, revision: number, generation: number): string {
  return `git:${boardId}:${revision}:${generation}`;
}

function page<T>(items: T[], cursor: string | undefined, selection: (string | null)[]) {
  let offset = 0;
  if (cursor !== undefined) {
    try {
      if (cursor.length > 16384 || !/^[a-zA-Z0-9_-]+$/.test(cursor)) throw new Error();
      const decoded = decode(cursor);
      if (
        !Array.isArray(decoded) ||
        decoded.length !== selection.length + 1 ||
        !selection.every((value, i) => value === decoded[i])
      )
        throw new Error();
      offset = decoded[selection.length];
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > items.length) throw new Error();
    } catch {
      throw new BoardError(
        "invalid_cursor",
        "Use the nextCursor returned for this snapshot and selection.",
      );
    }
  }
  const end = offset + PAGE_SIZE;
  return {
    items: items.slice(offset, end),
    nextCursor: end < items.length ? encode([...selection, end]) : null,
  };
}

export function projectCoverage(
  repositories: PanelWorkspace["configuration"]["repositories"],
  collection: PanelWorkspace["collection"],
): RepositoryCoverage[] {
  return repositories.map(repo => {
    const git = collection?.git.find(value => value.repository.id === repo.id);
    return {
      fetchedAt: git?.fetchedAt ?? null,
      ...(git?.fetchFailed ? { fetchFailed: true } : {}),
      repository: repo.id,
      revision: git?.revision ?? null,
      ref: git?.ref ?? `refs/remotes/${repo.remote}/${repo.defaultBranch}`,
      shallow: git?.shallow ?? false,
      partial: git?.partial ?? false,
      historyComplete: git?.complete ?? false,
      linesComplete: git?.linesComplete ?? false,
      errors: git?.error ? [git.error] : [],
    };
  });
}

function periods(query: BoardQuery, workspace: PanelWorkspace, fallbackUntil: string) {
  const { collection, configuration } = workspace;
  const timezone = resolveTimezone(workspace.timezone);
  const { since, until, previousSince, previousUntil } = periodFor(
    query.days,
    collection?.until ?? fallbackUntil,
    timezone,
  );
  const repositories = configuration.repositories.filter(
    repo => query.repository === "all" || repo.id === query.repository,
  );
  const ids = new Set(repositories.map(repo => repo.id));
  const coverage = projectCoverage(repositories, collection);
  const records = (collection?.git ?? [])
    .filter(value => ids.has(value.repository.id))
    .flatMap(value => value.records);
  const current = records.filter(record => record.timestamp >= since && record.timestamp < until);
  const priorCovered = Boolean(
    collection &&
      collection.since <= previousSince &&
      repositories.length &&
      coverage.every(repo => repo.historyComplete),
  );
  const previous =
    query.compare && priorCovered
      ? records.filter(
          record => record.timestamp >= previousSince && record.timestamp < previousUntil,
        )
      : null;
  const before = records.filter(record => record.timestamp < since);
  return {
    since,
    until,
    timezone,
    repositories,
    coverage,
    current,
    previous,
    before,
    priorCovered,
  };
}

type Edges = Edge[];

function repositoryTotals(
  current: ActivityRecord[],
  previous: ActivityRecord[] | null,
  edges: Edges,
): RepositoryTotal[] {
  const totals = new Map<string, RepositoryTotal>();
  const people = new Map<string, Set<string>>();
  const total = (repository: string) => {
    let value = totals.get(repository);
    if (!value) {
      value = {
        repository,
        commits: 0,
        previousCommits: previous ? 0 : null,
        additions: 0,
        deletions: 0,
        people: 0,
        series: edges.map(() => 0),
      };
      totals.set(repository, value);
      people.set(repository, new Set());
    }
    return value;
  };
  for (const record of current) {
    const value = total(record.repository);
    value.commits += 1;
    value.additions += record.additions ?? 0;
    value.deletions += record.deletions ?? 0;
    people.get(record.repository)?.add(gitPersonId(record));
    const index = edgeIndex(edges, record.timestamp);
    if (index >= 0) value.series[index] += 1;
  }
  for (const record of previous ?? []) {
    const value = total(record.repository);
    value.previousCommits = (value.previousCommits ?? 0) + 1;
  }
  for (const value of totals.values()) value.people = people.get(value.repository)?.size ?? 0;
  return [...totals.values()].sort(
    (a, b) =>
      b.commits - a.commits ||
      (b.previousCommits ?? 0) - (a.previousCommits ?? 0) ||
      a.repository.localeCompare(b.repository),
  );
}

function summarizePeople(
  query: BoardQuery,
  workspace: PanelWorkspace,
  until: string,
  edges: Edges,
): PersonSummary[] {
  const { current, previous, before, priorCovered } = periods(query, workspace, until);
  const people = new Map<string, PersonSummary>();
  for (const record of current) {
    const id = gitPersonId(record);
    let person = people.get(id);
    if (!person) {
      person = {
        id,
        name: record.contributor,
        identity: record.email || "Email unavailable",
        commits: 0,
        previousCommits: null,
        additions: 0,
        deletions: 0,
        unknownLineCommits: 0,
        repositories: [],
        series: edges.map(() => 0),
        lineSeries: edges.map(() => 0),
        previousAdditions: null,
        previousDeletions: null,
        lastCommitAt: record.timestamp,
        newInPeriod: null,
      };
      people.set(id, person);
    }
    if (!person.repositories.includes(record.repository))
      person.repositories.push(record.repository);
    if (record.timestamp > person.lastCommitAt) person.lastCommitAt = record.timestamp;
    person.commits++;
    person.additions += record.additions ?? 0;
    person.deletions += record.deletions ?? 0;
    person.unknownLineCommits += Number(record.additions === null || record.deletions === null);
    const index = edgeIndex(edges, record.timestamp);
    if (index >= 0) {
      person.series[index] += 1;
      person.lineSeries[index] += (record.additions ?? 0) + (record.deletions ?? 0);
    }
  }
  if (previous) {
    const earlier = new Map<string, [commits: number, additions: number, deletions: number]>();
    for (const record of previous) {
      const id = gitPersonId(record);
      const totals = earlier.get(id) ?? [0, 0, 0];
      totals[0] += 1;
      totals[1] += record.additions ?? 0;
      totals[2] += record.deletions ?? 0;
      earlier.set(id, totals);
    }
    for (const person of people.values())
      [person.previousCommits, person.previousAdditions, person.previousDeletions] = earlier.get(
        person.id,
      ) ?? [0, 0, 0];
  }
  if (priorCovered) {
    const known = new Set(before.map(gitPersonId));
    for (const person of people.values()) person.newInPeriod = !known.has(person.id);
  }
  for (const person of people.values()) person.repositories.sort();
  return [...people.values()].sort(
    (a, b) =>
      b.commits - a.commits || a.identity.localeCompare(b.identity) || a.id.localeCompare(b.id),
  );
}

function areaOf(path: string): string {
  const parts = path.split("/");
  return parts.length === 1 ? "(root)" : parts.slice(0, Math.min(2, parts.length - 1)).join("/");
}

function summarizeAreas(records: ActivityRecord[]): { areas: AreaTotal[]; sampled: boolean } {
  const areas = new Map<string, AreaTotal>();
  let sampled = false;
  for (const record of records) {
    sampled ||= record.filesTruncated === true;
    const seen = new Set<string>();
    for (const file of record.files) {
      const area = areaOf(file.path);
      const key = JSON.stringify([record.repository, area]);
      let total = areas.get(key);
      if (!total) {
        total = { repository: record.repository, area, commits: 0, additions: 0, deletions: 0 };
        areas.set(key, total);
      }
      if (!seen.has(key)) {
        seen.add(key);
        total.commits += 1;
      }
      total.additions += file.additions ?? 0;
      total.deletions += file.deletions ?? 0;
    }
  }
  return {
    sampled,
    areas: [...areas.values()].sort(
      (a, b) =>
        b.commits - a.commits ||
        b.additions + b.deletions - (a.additions + a.deletions) ||
        a.repository.localeCompare(b.repository) ||
        a.area.localeCompare(b.area),
    ),
  };
}

function highlights(
  buckets: BoardSnapshot["buckets"],
  repositories: RepositoryTotal[],
  query: BoardQuery,
): BoardHighlight[] {
  const result: BoardHighlight[] = [];
  const peak = buckets.reduce<BoardSnapshot["buckets"][number] | null>(
    (best, bucket) => (bucket.commits > (best?.commits ?? 0) ? bucket : best),
    null,
  );
  if (peak)
    result.push({
      kind: "peak",
      commits: peak.commits,
      previousCommits: peak.previousCommits,
      bucketStart: peak.start,
      repository: null,
    });
  const compared = buckets.filter(bucket => bucket.previousCommits !== null);
  const change = (bucket: BoardSnapshot["buckets"][number]) =>
    bucket.commits - (bucket.previousCommits ?? 0);
  const shift = compared.reduce<BoardSnapshot["buckets"][number] | null>(
    (best, bucket) =>
      change(bucket) !== 0 && Math.abs(change(bucket)) > (best ? Math.abs(change(best)) : 0)
        ? bucket
        : best,
    null,
  );
  if (shift && shift.start !== peak?.start)
    result.push({
      kind: "interval-change",
      commits: shift.commits,
      previousCommits: shift.previousCommits,
      bucketStart: shift.start,
      repository: null,
    });
  if (query.repository === "all") {
    const moved = repositories
      .filter(value => value.previousCommits !== null && value.previousCommits !== value.commits)
      .sort(
        (a, b) =>
          Math.abs(b.commits - (b.previousCommits ?? b.commits)) -
            Math.abs(a.commits - (a.previousCommits ?? a.commits)) ||
          a.repository.localeCompare(b.repository),
      )[0];
    if (moved)
      result.push({
        kind: "repository-change",
        commits: moved.commits,
        previousCommits: moved.previousCommits,
        bucketStart: null,
        repository: moved.repository,
      });
  }
  return result;
}

export function requireConfigured(repositories: { id: string }[], repository: string): void {
  if (repository !== "all" && !repositories.some(repo => repo.id === repository))
    throw new BoardError(
      "repository_not_configured",
      "Choose a repository returned by list_sources.",
    );
}

function lineTotals(
  current: ActivityRecord[],
  previous: ActivityRecord[] | null | undefined,
): BoardSnapshot["totals"] {
  const added = (records: ActivityRecord[]) =>
    records.reduce((sum, record) => sum + (record.additions ?? 0), 0);
  const removed = (records: ActivityRecord[]) =>
    records.reduce((sum, record) => sum + (record.deletions ?? 0), 0);
  return {
    commits: current.length,
    additions: added(current),
    deletions: removed(current),
    unknownLineCommits: current.filter(
      record => record.additions === null || record.deletions === null,
    ).length,
    previousCommits: previous?.length ?? null,
    previousAdditions: previous ? added(previous) : null,
    previousDeletions: previous ? removed(previous) : null,
  };
}

export function projectSnapshot(
  board: ProjectedBoard,
  workspace: ProjectedWorkspace,
): BoardSnapshot {
  const { configuration, collection } = workspace;
  const { since, until, timezone, repositories, coverage, current, previous, priorCovered } =
    periods(board.query, workspace, board.updatedAt);
  const historyStart = collection && collection.since > since ? collection.since : null;
  const complete = Boolean(
    collection &&
      !historyStart &&
      repositories.length &&
      coverage.every(repo => repo.historyComplete && repo.linesComplete),
  );
  const interval = intervalFor(board.query.days);
  const edges = calendarEdges(since, until, interval, timezone);
  const recordLimit = Math.min(30, Math.floor(MAX_BUCKET_RECORDS / edges.length));
  const buckets = edges.map(({ start, end }) => {
    const selected = current.filter(record => record.timestamp >= start && record.timestamp < end);
    const before = previousEdge({ start, end }, board.query.days, timezone);
    const prior = previous?.filter(
      record => record.timestamp >= before.start && record.timestamp < before.end,
    );
    return {
      start,
      end,
      previousStart: previous ? before.start : null,
      ...lineTotals(selected, prior),
      recordIds: selected.slice(0, recordLimit).map(record => record.id),
      recordIdsTruncated: selected.length > recordLimit,
    };
  });
  const note = !configuration.repositories.length
    ? "Configure local clone paths or import the native BigBoard selection, then refresh sources."
    : !collection
      ? "Refresh sources to collect Git history."
      : `Git activity uses author dates from local remote-tracking default branches. ${complete ? "Coverage is complete." : "Coverage is incomplete. Reported counts may be lower bounds."}${!historyStart ? "" : workspace.trimmed ? ` This panel holds history from ${historyStart}. Ask your agent for earlier commits.` : ` Collected history starts ${historyStart}. Refresh sources for the full period.`}`;
  const totals = repositoryTotals(current, previous, edges);
  const people = summarizePeople(board.query, workspace, until, edges);
  return {
    refresh: workspace.refresh,
    boardId: board.boardId,
    revision: board.revision,
    snapshotId: snapshotIdFor(board.boardId, board.revision, workspace.generation),
    updatedAt: board.updatedAt,
    query: board.query,
    scope: { since, until, timezone },
    coverage: { source: "git", complete, note, repositories: coverage },
    configuration: {
      revision: configuration.revision,
      repositories: configuration.repositories.map(repo => repo.id),
      needsRefresh:
        !collection ||
        collection.configRevision !== configuration.revision ||
        Boolean(historyStart && !workspace.trimmed),
    },
    collectedAt: collection?.generatedAt ?? null,
    interval,
    historyStart,
    buckets,
    repositories: totals,
    highlights: highlights(buckets, totals, board.query),
    contributors: {
      total: people.length,
      new: priorCovered ? people.filter(person => person.newInPeriod).length : null,
    },
    totals: lineTotals(current, previous),
  };
}

function selection(
  board: BoardSnapshot,
  workspace: PanelWorkspace,
  snapshotId: string,
  bucketStart?: string,
) {
  if (board.snapshotId !== snapshotId)
    throw new BoardError(
      "stale_snapshot",
      "The selected evidence changed. Read the board and select the current snapshot.",
    );
  const bucket =
    bucketStart === undefined
      ? undefined
      : board.buckets.find(value => value.start === bucketStart);
  if (bucketStart !== undefined && !bucket)
    throw new BoardError("invalid_selection", "The selected bucket is outside this board's scope.");
  const since = bucket?.start ?? board.scope.since;
  const until = bucket?.end ?? board.scope.until;
  const { current } = periods(board.query, workspace, board.scope.until);
  return current
    .filter(record => record.timestamp >= since && record.timestamp < until)
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp) || a.id.localeCompare(b.id));
}

export function projectPeople(
  board: BoardSnapshot,
  workspace: PanelWorkspace,
  snapshotId: string,
  cursor?: string,
  sort: BoardMetric = "commits",
): PeopleResult {
  if (sort !== "commits" && sort !== "lines")
    throw new BoardError("invalid_query", "Sort people by commits or lines.");
  if (board.snapshotId !== snapshotId)
    throw new BoardError(
      "stale_snapshot",
      "The selected evidence changed. Read the board and select the current snapshot.",
    );
  const sorted = summarizePeople(board.query, workspace, board.scope.until, board.buckets);
  if (sort === "lines")
    sorted.sort(
      (a, b) =>
        b.additions + b.deletions - (a.additions + a.deletions) ||
        b.commits - a.commits ||
        a.identity.localeCompare(b.identity) ||
        a.id.localeCompare(b.id),
    );
  const result = page(
    sorted,
    cursor,
    sort === "lines" ? ["people", snapshotId, "lines"] : ["people", snapshotId],
  );
  return {
    boardId: board.boardId,
    revision: board.revision,
    snapshotId,
    query: board.query,
    scope: board.scope,
    coverage: board.coverage,
    people: result.items,
    totalPeople: sorted.length,
    nextCursor: result.nextCursor,
  };
}

export function projectAreas(
  board: BoardSnapshot,
  workspace: PanelWorkspace,
  snapshotId: string,
): AreasResult {
  const { areas, sampled } = summarizeAreas(selection(board, workspace, snapshotId));
  return {
    boardId: board.boardId,
    revision: board.revision,
    snapshotId,
    query: board.query,
    scope: board.scope,
    areas: areas.slice(0, 12),
    totalAreas: areas.length,
    sampled,
  };
}

export function projectDigest(
  query: ActivityDigest["query"],
  workspace: ProjectedWorkspace,
  now: string,
): ActivityDigest {
  if (!Number.isSafeInteger(query.days) || query.days < 1 || query.days > 180)
    throw new BoardError("invalid_query", "Use a period of 1 to 180 days.");
  requireConfigured(workspace.configuration.repositories, query.repository);
  const board = projectSnapshot(
    { boardId: "digest", revision: 0, updatedAt: now, query: query as BoardQuery },
    workspace,
  );
  const records = selection(board, workspace, board.snapshotId);
  const people = summarizePeople(board.query, workspace, board.scope.until, board.buckets);
  const repositories = board.repositories;
  const recent = (record: ActivityRecord) => ({
    sha: record.sha.slice(0, 10),
    subject: record.subject,
    contributor: record.contributor,
    timestamp: record.timestamp,
  });
  return {
    query,
    scope: board.scope,
    coverage: board.coverage,
    collectedAt: board.collectedAt,
    interval: board.interval,
    historyStart: board.historyStart,
    totals: board.totals,
    contributors: board.contributors,
    repositories: repositories.slice(0, 10).map(({ series: _series, ...total }) => ({
      ...total,
      recent: records
        .filter(record => record.repository === total.repository)
        .slice(0, 6)
        .map(recent),
    })),
    otherRepositories: Math.max(0, repositories.length - 10),
    people: people.slice(0, 10).map(({ series: _series, lineSeries: _lineSeries, ...person }) => ({
      ...person,
      recent: records
        .filter(record => gitPersonId(record) === person.id)
        .slice(0, 4)
        .map(record => record.subject),
    })),
    otherPeople: Math.max(0, people.length - 10),
    areas: summarizeAreas(records).areas.slice(0, 10),
    highlights: board.highlights,
    activity: board.buckets.map(({ start, end, commits, additions, deletions }) => ({
      start,
      end,
      commits,
      additions,
      deletions,
    })),
  };
}

export function projectEvidence(
  board: BoardSnapshot,
  workspace: PanelWorkspace,
  snapshotId: string,
  bucketStart?: string,
  cursor?: string,
  personId?: string,
): EvidenceResult {
  const selected = selection(board, workspace, snapshotId, bucketStart);
  const records =
    personId === undefined ? selected : selected.filter(record => gitPersonId(record) === personId);
  if (personId !== undefined && records.length === 0)
    throw new BoardError(
      "selection_not_found",
      "The selected contributor has no evidence in this scope. Refresh the selection before discussing it.",
    );
  const result = page(records, cursor, [
    "evidence",
    snapshotId,
    bucketStart ?? null,
    personId ?? null,
  ]);
  return {
    boardId: board.boardId,
    revision: board.revision,
    snapshotId,
    query: board.query,
    scope: board.scope,
    coverage: board.coverage,
    bucketStart: bucketStart ?? null,
    selectedPersonId: personId,
    totalRecords: records.length,
    nextCursor: result.nextCursor,
    records: result.items.map(record => ({
      ...record,
      files: record.files.slice(0, MAX_EVIDENCE_FILES),
      filesTruncated: record.filesTruncated === true || record.files.length > MAX_EVIDENCE_FILES,
    })),
  };
}
