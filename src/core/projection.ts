import type {
  ActivityDigest,
  AreasResult,
  AreaTotal,
  BoardHighlight,
  BoardSnapshot,
  EvidenceResult,
  EvidenceSelection,
  PeoplePage,
  PeopleResult,
  PersonSummary,
  ProjectedBoard,
  RepositoryCoverage,
  RepositoryTotal,
} from "./board";
import {
  bucketSpans,
  intervalFor,
  periodFor,
  previousSpan,
  resolveTimezone,
  type Span,
  spanIndex,
} from "./calendar";
import {
  type ActivityRecord,
  MAX_EVIDENCE_FILES,
  type PanelWorkspace,
  type ProjectedWorkspace,
} from "./collection";
import { BoardError } from "./errors";
import type { ScopeQuery } from "./query";
import { trackingRef } from "./sources";
import { byCodeUnit } from "./text";

const PAGE_SIZE = 25;
const MAX_CURSOR_LENGTH = 16_384;
const MAX_BUCKET_RECORDS = 420;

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

export function snapshotIdFor(boardId: string, revision: number, generation: number): string {
  return `git:${boardId}:${revision}:${generation}`;
}

export function generationOfSnapshot(snapshotId: string): number {
  return Number(snapshotId.split(":").at(-1));
}

function page<T>(items: T[], cursor: string | undefined, selection: (string | null)[]) {
  let offset = 0;
  if (cursor !== undefined) {
    try {
      if (cursor.length > MAX_CURSOR_LENGTH || !/^[a-zA-Z0-9_-]+$/.test(cursor)) throw new Error();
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
    if (!git)
      return {
        fetchedAt: null,
        repository: repo.id,
        head: null,
        ref: trackingRef(repo),
        shallow: false,
        partial: false,
        historyComplete: false,
        linesComplete: false,
        errors: [],
      };
    return {
      fetchedAt: git.fetchedAt ?? null,
      ...(git.fetchFailed ? { fetchFailed: true } : {}),
      ...(git.fetchFailed && git.fetchError ? { fetchError: git.fetchError } : {}),
      repository: repo.id,
      head: git.head,
      ref: git.ref,
      shallow: git.shallow,
      partial: git.partial,
      historyComplete: git.complete,
      linesComplete: git.linesComplete,
      errors: git.error ? [git.error] : [],
    };
  });
}

type PeriodRecords = ReturnType<typeof periodRecords>;

function periodRecords(query: ScopeQuery, workspace: PanelWorkspace, fallbackUntil: string) {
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
  const olderRecords = records.filter(record => record.timestamp < since);
  return {
    since,
    until,
    timezone,
    repositories,
    coverage,
    current,
    previous,
    olderRecords,
    priorCovered,
  };
}

type Spans = Span[];

function repositoryTotals(
  current: ActivityRecord[],
  previous: ActivityRecord[] | null,
  spans: Spans,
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
        series: spans.map(() => 0),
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
    const index = spanIndex(spans, record.timestamp);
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
  { current, previous, olderRecords, priorCovered }: PeriodRecords,
  spans: Spans,
): PersonSummary[] {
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
        series: spans.map(() => 0),
        lineSeries: spans.map(() => 0),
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
    const index = spanIndex(spans, record.timestamp);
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
    const known = new Set(olderRecords.map(gitPersonId));
    for (const person of people.values()) person.newInPeriod = !known.has(person.id);
  }
  for (const person of people.values()) person.repositories.sort(byCodeUnit);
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

type Bucket = BoardSnapshot["buckets"][number];

function bucketHighlight(kind: "peak" | "interval-change", bucket: Bucket): BoardHighlight {
  return {
    kind,
    commits: bucket.commits,
    previousCommits: bucket.previousCommits,
    bucketStart: bucket.start,
    repository: null,
  };
}

function busiestBucket(buckets: Bucket[]): Bucket | null {
  return buckets.reduce<Bucket | null>(
    (best, bucket) => (bucket.commits > (best?.commits ?? 0) ? bucket : best),
    null,
  );
}

function largestShift(buckets: Bucket[]): Bucket | null {
  let best: Bucket | null = null;
  let bestChange = 0;
  for (const bucket of buckets) {
    if (bucket.previousCommits === null) continue;
    const change = Math.abs(bucket.commits - bucket.previousCommits);
    if (change > bestChange) {
      best = bucket;
      bestChange = change;
    }
  }
  return best;
}

function mostMovedRepository(repositories: RepositoryTotal[]): RepositoryTotal | undefined {
  return repositories
    .flatMap(value =>
      value.previousCommits === null || value.previousCommits === value.commits
        ? []
        : [{ value, delta: Math.abs(value.commits - value.previousCommits) }],
    )
    .sort((a, b) => b.delta - a.delta || a.value.repository.localeCompare(b.value.repository))[0]
    ?.value;
}

function highlights(
  buckets: Bucket[],
  repositories: RepositoryTotal[],
  query: ScopeQuery,
): BoardHighlight[] {
  const result: BoardHighlight[] = [];
  const peak = busiestBucket(buckets);
  if (peak) result.push(bucketHighlight("peak", peak));
  const shift = largestShift(buckets);
  if (shift && shift.start !== peak?.start) result.push(bucketHighlight("interval-change", shift));
  const moved = query.repository === "all" ? mostMovedRepository(repositories) : undefined;
  if (moved)
    result.push({
      kind: "repository-change",
      commits: moved.commits,
      previousCommits: moved.previousCommits,
      bucketStart: null,
      repository: moved.repository,
    });
  return result;
}

export function requireConfigured(
  repositories: { id: string }[],
  repository: string,
  message = "Choose a repository returned by list_sources.",
): void {
  if (repository !== "all" && !repositories.some(repo => repo.id === repository))
    throw new BoardError("repository_not_configured", message);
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

function coverageNote(state: {
  configured: boolean;
  collected: boolean;
  complete: boolean;
  historyStart: string | null;
  trimmed: boolean;
}): string {
  if (!state.configured)
    return "Configure local clone paths or import the native BigBoard selection, then refresh sources.";
  if (!state.collected) return "Refresh sources to collect Git history.";
  const sentences = [
    "Git activity uses author dates from local remote-tracking default branches.",
    state.complete
      ? "Coverage is complete."
      : "Coverage is incomplete. Reported counts may be lower bounds.",
  ];
  if (state.historyStart && state.trimmed)
    sentences.push(
      `This panel holds history from ${state.historyStart}. Ask your agent for earlier commits.`,
    );
  else if (state.historyStart)
    sentences.push(
      `Collected history starts ${state.historyStart}. Refresh sources for the full period.`,
    );
  return sentences.join(" ");
}

export function projectSnapshot<Q extends ScopeQuery>(
  board: ProjectedBoard<Q>,
  workspace: ProjectedWorkspace,
): BoardSnapshot<Q> {
  const { configuration, collection } = workspace;
  const period = periodRecords(board.query, workspace, board.updatedAt);
  const { since, until, timezone, repositories, coverage, current, previous, priorCovered } =
    period;
  const historyStart = collection && collection.since > since ? collection.since : null;
  const complete = Boolean(
    collection &&
      !historyStart &&
      repositories.length &&
      coverage.every(repo => repo.historyComplete && repo.linesComplete),
  );
  const interval = intervalFor(board.query.days);
  const spans = bucketSpans(since, until, interval, timezone);
  const recordLimit = Math.min(30, Math.floor(MAX_BUCKET_RECORDS / spans.length));
  const buckets = spans.map(({ start, end }) => {
    const selected = current.filter(record => record.timestamp >= start && record.timestamp < end);
    const comparedSpan = previousSpan({ start, end }, board.query.days, timezone);
    const comparedRecords = previous?.filter(
      record => record.timestamp >= comparedSpan.start && record.timestamp < comparedSpan.end,
    );
    return {
      start,
      end,
      previousStart: previous ? comparedSpan.start : null,
      ...lineTotals(selected, comparedRecords),
      recordIds: selected.slice(0, recordLimit).map(record => record.id),
      recordIdsTruncated: selected.length > recordLimit,
    };
  });
  const note = coverageNote({
    configured: configuration.repositories.length > 0,
    collected: Boolean(collection),
    complete,
    historyStart,
    trimmed: Boolean(workspace.trimmed),
  });
  const totals = repositoryTotals(current, previous, spans);
  const people = summarizePeople(period, spans);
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
        collection.configurationRevision !== configuration.revision ||
        Boolean(historyStart && !workspace.trimmed),
    },
    collectedAt: collection?.collectedAt ?? null,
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
  board: BoardSnapshot<ScopeQuery>,
  workspace: PanelWorkspace,
  snapshotId: string,
  bucketStart?: string,
  { current }: PeriodRecords = periodRecords(board.query, workspace, board.scope.until),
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
  return current
    .filter(record => record.timestamp >= since && record.timestamp < until)
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp) || a.id.localeCompare(b.id));
}

export function projectPeople(
  board: BoardSnapshot,
  workspace: PanelWorkspace,
  snapshotId: string,
  { cursor, sort = "commits" }: PeoplePage = {},
): PeopleResult {
  if (sort !== "commits" && sort !== "lines")
    throw new BoardError("invalid_query", "Sort people by commits or lines.");
  if (board.snapshotId !== snapshotId)
    throw new BoardError(
      "stale_snapshot",
      "The selected evidence changed. Read the board and select the current snapshot.",
    );
  const sorted = summarizePeople(
    periodRecords(board.query, workspace, board.scope.until),
    board.buckets,
  );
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
    { boardId: "digest", revision: 0, updatedAt: now, query },
    workspace,
  );
  const period = periodRecords(board.query, workspace, board.scope.until);
  const records = selection(board, workspace, board.snapshotId, undefined, period);
  const people = summarizePeople(period, board.buckets);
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
  { bucketStart, cursor, personId }: EvidenceSelection = {},
): EvidenceResult {
  if (personId === "")
    throw new BoardError("selection_not_found", "Use a personId returned by query_people.");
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
