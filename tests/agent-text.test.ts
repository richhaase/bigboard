import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  ActivityDigest,
  BoardSnapshot,
  PersonSummary,
  RepositoryCoverage,
} from "../src/core/shared";
import { boardText, digestText } from "../src/mcp/agent-text";

const scope = {
  since: "2026-11-11T07:00:00.000Z",
  until: "2026-11-17T12:00:00.000Z",
  timezone: "America/Denver",
};
const period =
  "Nov 11, 2026, 12:00 AM to Nov 17, 2026, 5:00 AM MST (calendar days in America/Denver)";

function covered(repository: string, extra: Partial<RepositoryCoverage> = {}): RepositoryCoverage {
  return {
    repository,
    head: "a".repeat(40),
    ref: "refs/remotes/origin/main",
    shallow: false,
    partial: false,
    historyComplete: true,
    linesComplete: true,
    errors: [],
    fetchedAt: null,
    ...extra,
  };
}

function person(name: string, commits: number, extra: Partial<PersonSummary> = {}): PersonSummary {
  return {
    id: `git:${name}`,
    name,
    identity: `${name.toLowerCase()}@example.invalid`,
    commits,
    previousCommits: null,
    additions: 10,
    deletions: 2,
    unknownLineCommits: 0,
    repositories: ["example/widget"],
    series: [],
    lineSeries: [],
    previousAdditions: null,
    previousDeletions: null,
    lastCommitAt: scope.until,
    newInPeriod: null,
    ...extra,
  };
}

function board(extra: Partial<BoardSnapshot> = {}): BoardSnapshot {
  return {
    refresh: null,
    boardId: "11111111-1111-4111-8111-111111111111",
    revision: 3,
    snapshotId: "git:11111111-1111-4111-8111-111111111111:3:7",
    updatedAt: scope.until,
    query: { days: 7, repository: "all", compare: false },
    scope,
    coverage: {
      source: "git",
      complete: true,
      note: "Coverage is complete.",
      repositories: [covered("example/widget")],
    },
    configuration: { revision: 2, repositories: ["example/widget"], needsRefresh: false },
    collectedAt: scope.until,
    buckets: [],
    repositories: [],
    highlights: [],
    contributors: { total: 1, new: null },
    interval: "day",
    historyStart: null,
    totals: {
      commits: 1,
      additions: 10,
      deletions: 2,
      unknownLineCommits: 1,
      previousCommits: null,
      previousAdditions: null,
      previousDeletions: null,
    },
    ...extra,
  };
}

function digest(extra: Partial<ActivityDigest> = {}): ActivityDigest {
  return {
    query: { days: 1, repository: "all", compare: true },
    scope,
    coverage: board().coverage,
    collectedAt: scope.until,
    interval: "day",
    historyStart: null,
    totals: board().totals,
    contributors: { total: 1, new: 1 },
    repositories: [],
    otherRepositories: 0,
    people: [],
    otherPeople: 0,
    areas: [],
    highlights: [],
    activity: [],
    ...extra,
  };
}

test("the board text uses singular forms, the local period, refresh progress and failed fetches", () => {
  assert.equal(
    boardText(board({ initialView: "people" })),
    `BigBoard 11111111-1111-4111-8111-111111111111, revision 3, snapshot git:11111111-1111-4111-8111-111111111111:3:7. all, ${period}. 1 recorded non-merge commit. 1 commit has unknown line counts. Opening people. Coverage is complete.`,
  );
  const busy = board({
    totals: { ...board().totals, commits: 12, unknownLineCommits: 0 },
    refresh: {
      id: "r",
      status: "running",
      startedAt: scope.until,
      updatedAt: scope.until,
      finishedAt: null,
      git: { completedRepositories: 1, totalRepositories: 2 },
      message: "Collecting Git history.",
    },
    coverage: {
      source: "git",
      complete: true,
      note: "Coverage is complete.",
      repositories: [covered("example/widget", { fetchFailed: true })],
    },
  });
  assert.match(
    boardText(busy),
    /12 recorded non-merge commits\. 0 commits have unknown line counts\. Coverage is complete\. Collecting Git history\. Git repositories checked 1\/2\. Could not be fetched at the last refresh, so these show their last fetched history: example\/widget\.$/,
  );
});

test("the digest reads correctly with one of everything and names what is missing", () => {
  assert.equal(
    digestText(digest()),
    [
      `BigBoard digest: all configured repositories, last 24 hours, ${period}.`,
      "Collected 2026-11-17T12:00:00.000Z. Coverage is complete.",
      "Totals: 1 non-merge commit, +10/-2 lines (1 commit has unknown line counts), 1 contributor, 1 new in this period, 0 active repositories.",
      "The previous period is not fully collected, so no comparison is given.",
    ].join("\n"),
  );
  const full = digest({
    query: { days: 7, repository: "example/widget", compare: true },
    totals: { ...board().totals, commits: 5, unknownLineCommits: 0, previousCommits: 3 },
    contributors: { total: 2, new: null },
    coverage: {
      source: "git",
      complete: false,
      note: "Coverage is incomplete.",
      repositories: [
        covered("example/widget", { fetchedAt: "2026-11-16T09:00:00.000Z" }),
        covered("example/other", {
          fetchedAt: "2026-11-10T09:00:00.000Z",
          fetchFailed: true,
          fetchError: "Git did not finish in time.",
        }),
      ],
    },
    highlights: [
      {
        kind: "peak",
        commits: 1,
        previousCommits: null,
        bucketStart: "2026-11-16T07:00:00.000Z",
        repository: null,
      },
      {
        kind: "interval-change",
        commits: 4,
        previousCommits: 1,
        bucketStart: "2026-11-15T07:00:00.000Z",
        repository: null,
      },
      {
        kind: "repository-change",
        commits: 5,
        previousCommits: 3,
        bucketStart: null,
        repository: "example/widget",
      },
    ],
    repositories: [
      {
        repository: "example/widget",
        commits: 1,
        previousCommits: 3,
        additions: 10,
        deletions: 2,
        people: 1,
        recent: [
          {
            sha: "0123456789",
            subject: "Change 1",
            contributor: "Ada",
            timestamp: "2026-11-17T02:30:00.000Z",
          },
        ],
      },
    ],
    otherRepositories: 1,
    people: [{ ...person("Ada", 1, { newInPeriod: true }), recent: ["Change 1"] }],
    otherPeople: 2,
    areas: [
      { repository: "example/widget", area: "src/ui", commits: 1, additions: 10, deletions: 2 },
    ],
  });
  assert.equal(
    digestText(full),
    [
      `BigBoard digest: example/widget, last 7 days, ${period}.`,
      "Collected 2026-11-17T12:00:00.000Z. Coverage is incomplete.",
      "Totals: 5 non-merge commits (+2 vs 3 in the previous period), +10/-2 lines, 2 contributors, 2 active repositories.",
      "Oldest recorded fetch: example/other at 2026-11-10T09:00:00.000Z.",
      "Could not be fetched at the last refresh, so these show their last fetched history: example/other (Git did not finish in time).",
      "",
      "Highlights:",
      "- Busiest day starting Nov 16, 2026, 12:00 AM: 1 commit",
      "- Largest change in day starting Nov 15, 2026, 12:00 AM: 4 commits (+3 vs 1 in the previous period)",
      "- example/widget moved most: 5 commits (+2 vs 3 in the previous period)",
      "",
      "Repositories:",
      "- example/widget: 1 commit (-2 vs 3 in the previous period), +10/-2, 1 contributor",
      "  - Nov 16, 2026, 7:30 PM 0123456789 Ada: Change 1",
      "- and 1 more repository",
      "",
      "People:",
      "- Ada <ada@example.invalid> (new): 1 commit, +10/-2, in example/widget",
      "  - Change 1",
      "- and 2 more contributors",
      "",
      "Most-changed areas (from up to 25 paths per commit):",
      "- example/widget src/ui: 1 commit, +10/-2",
    ].join("\n"),
  );
});
