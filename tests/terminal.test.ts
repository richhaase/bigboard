import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { RefreshResult } from "../src/board-store";
import type {
  ActivityDigest,
  BoardSnapshot,
  PeopleResult,
  PersonSummary,
  RepositoryCoverage,
} from "../src/core/board";
import type { SourceConfiguration } from "../src/core/sources";
import { ago } from "../src/core/time";
import type { DoctorReport, InstallReport } from "../src/terminal/install";
import {
  renderDoctor,
  renderError,
  renderInstall,
  renderPeople,
  renderProgress,
  renderRefresh,
  renderSources,
  renderSummary,
} from "../src/terminal/render";
import {
  bar,
  homeRelative,
  pad,
  paint,
  type Screen,
  screenFor,
  short,
  sparkline,
  table,
  truncate,
  visibleLength,
} from "../src/terminal/style";

const NOW = Date.parse("2026-11-17T12:05:00.000Z");
const plain: Screen = { color: false, width: 80, now: NOW };
const coloured: Screen = { color: true, width: 80, now: NOW };
const ESCAPE = String.fromCharCode(27);
const scope = {
  since: "2026-11-11T07:00:00.000Z",
  until: "2026-11-17T12:00:00.000Z",
  timezone: "America/Denver",
};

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
    fetchedAt: "2026-11-17T11:00:00.000Z",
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
    additions: commits * 10,
    deletions: commits,
    unknownLineCommits: 0,
    repositories: ["example/widget"],
    series: [],
    lineSeries: [],
    previousAdditions: null,
    previousDeletions: null,
    lastCommitAt: scope.until,
    newInPeriod: false,
    ...extra,
  };
}

const coverage: BoardSnapshot["coverage"] = {
  source: "git",
  complete: true,
  note: "Coverage is complete.",
  repositories: [covered("example/widget"), covered("example/other")],
};

function digest(extra: Partial<ActivityDigest> = {}): ActivityDigest {
  const days = ["11", "12", "13", "14", "15", "16", "17"];
  const commits = [8, 0, 3, 12, 1, 0, 4];
  return {
    query: { days: 7, repository: "all", compare: true },
    scope,
    coverage,
    collectedAt: "2026-11-17T12:00:00.000Z",
    interval: "day",
    historyStart: null,
    totals: {
      commits: 28,
      additions: 12_400,
      deletions: 310,
      unknownLineCommits: 0,
      previousCommits: 19,
      previousAdditions: 900,
      previousDeletions: 40,
    },
    contributors: { total: 3, new: 1 },
    repositories: [
      {
        repository: "example/widget",
        commits: 20,
        previousCommits: 12,
        additions: 12_000,
        deletions: 300,
        people: 2,
        recent: [
          {
            sha: "0123456789",
            subject: "Draw the chart in the terminal",
            contributor: "Ada",
            timestamp: "2026-11-17T02:30:00.000Z",
          },
        ],
      },
      {
        repository: "example/other",
        commits: 8,
        previousCommits: 8,
        additions: 400,
        deletions: 10,
        people: 1,
        recent: [],
      },
    ],
    otherRepositories: 0,
    people: [
      { ...person("Ada", 20, { previousCommits: 25 }), recent: [] },
      { ...person("Grace", 8, { newInPeriod: true, previousCommits: 0 }), recent: [] },
    ],
    otherPeople: 1,
    areas: [
      { repository: "example/widget", area: "src/ui", commits: 9, additions: 800, deletions: 20 },
    ],
    highlights: [],
    activity: days.map((value, index) => ({
      start: `2026-11-${value}T07:00:00.000Z`,
      end: `2026-11-${String(Number(value) + 1)}T07:00:00.000Z`,
      commits: commits[index],
      additions: 0,
      deletions: 0,
    })),
    ...extra,
  };
}

test("the summary lays out totals, a chart and aligned tables", () => {
  assert.equal(
    renderSummary(digest(), plain),
    [
      "BigBoard  last 7 days · all repositories",
      "Nov 11 – Nov 17 MST · collected 5m ago",
      "",
      "  28 commits ▲ 9  ·  +12.4K −310 lines  ·  3 contributors (1 new)",
      "  2 of 2 repositories active",
      "",
      "Activity  commits per day",
      "  Wed Nov 11  ██████████████████████████▋                8",
      "  Thu Nov 12                                             0",
      "  Fri Nov 13  ██████████                                 3",
      "  Sat Nov 14  ████████████████████████████████████████  12",
      "  Sun Nov 15  ███▍                                       1",
      "  Mon Nov 16                                             0",
      "  Tue Nov 17  █████████████▍                             4",
      "",
      "Repositories in example     commits  vs prev 7d  lines      contributors",
      "  widget  ████████████████       20  ▲ 8         +12K −300  2 people",
      "  other   ██████▍                 8  ±0          +400 −10   1 person",
      "",
      "People                           commits  vs prev 7d  lines",
      "  Ada          ████████████████       20  ▼ 5         +200 −20",
      "  Grace (new)  ██████▍                 8  ▲ 8         +80 −8",
      "  and 1 more contributor",
      "",
      "Most-changed areas                 commits  lines",
      "  widget src/ui  ████████████████        9  +800 −20",
    ].join("\n"),
  );
});

test("recent commits appear only on request, and a long period draws a sparkline", () => {
  const withCommits = renderSummary(digest(), plain, true);
  assert.match(
    withCommits,
    /\n {2}widget\n {4}Nov 16 {2}0123456 {2}Draw the chart in the terminal {2}Ada\n/,
  );
  assert.doesNotMatch(renderSummary(digest(), plain), /0123456/);
  const month = digest({
    query: { days: 30, repository: "example/widget", compare: true },
    activity: Array.from({ length: 30 }, (_, index) => ({
      start: new Date(Date.parse("2026-10-19T06:00:00.000Z") + index * 86_400_000).toISOString(),
      end: new Date(Date.parse("2026-10-20T06:00:00.000Z") + index * 86_400_000).toISOString(),
      commits: index === 12 ? 9 : index % 4,
      additions: 0,
      deletions: 0,
    })),
  });
  const text = renderSummary(month, plain);
  assert.match(text, /^BigBoard {2}last 30 days · example\/widget\n/);
  assert.match(
    text,
    /\nActivity {2}commits per day\n {2}Oct 19 [▁▂▃▄▅▆▇█]{30} Nov 16\n {2}busiest Sat Oct 31 with 9 commits\n/,
  );
  assert.match(
    text,
    /\nMost-changed areas {10}commits {2}lines\n {2}src\/ui {2}█+ {8}9 {2}\+800 −20$/,
  );
});

test("the summary says what is missing instead of showing empty tables", () => {
  const empty = renderSummary(
    digest({
      collectedAt: null,
      coverage: { ...coverage, note: "Refresh sources to collect Git history." },
    }),
    plain,
  );
  assert.equal(
    empty,
    "BigBoard  last 7 days · all repositories\nNov 11 – Nov 17 MST · nothing collected yet\n\nRefresh sources to collect Git history.",
  );
  const gaps = renderSummary(
    digest({
      totals: { ...digest().totals, previousCommits: null },
      coverage: {
        ...coverage,
        repositories: [
          covered("example/widget", { fetchFailed: true }),
          covered("example/other", { historyComplete: false }),
          covered("example/third", { linesComplete: false }),
        ],
      },
    }),
    plain,
  );
  assert.match(gaps, /\n {2}28 commits {2}· /);
  assert.match(gaps, /The previous period is not fully collected, so no comparison is shown\./);
  assert.match(gaps, /\n! 1 clone could not be fetched and may be behind: example\/widget\n/);
  assert.match(gaps, /\n! History is incomplete for example\/other; counts are lower bounds\.\n/);
  assert.match(
    gaps,
    /\n1 repository has commits with unknown line counts, so line totals are lower bounds\.$/,
  );
});

test("the people listing ranks contributors with bars by the chosen measure", () => {
  const people: PeopleResult = {
    boardId: "b",
    revision: 1,
    snapshotId: "s",
    query: { days: 7, repository: "all", compare: true },
    scope,
    coverage,
    people: [
      person("Ada", 20, { previousCommits: 25, repositories: ["example/widget", "example/other"] }),
      person("Grace", 8, { newInPeriod: true, previousCommits: 0, additions: 4000, deletions: 0 }),
    ],
    totalPeople: 5,
    nextCursor: "next",
  };
  assert.equal(
    renderPeople(people, "commits", plain, people.scope.until),
    [
      "BigBoard  last 7 days · all repositories · people by commits",
      "Nov 11 – Nov 17 MST · collected 5m ago",
      "",
      "Contributors                        commits  vs prev 7d  lines      repos",
      "  1  Ada          ████████████████       20  ▼ 5         +200 −20   2 repos",
      "  2  Grace (new)  ██████▍                 8  ▲ 8         +4,000 −0  1 repo",
      "  and 3 more contributors",
    ].join("\n"),
  );
  const byLines = renderPeople(people, "lines", plain, people.scope.until);
  assert.match(byLines, /people by lines changed\n/);
  assert.match(byLines, /\n {2}2 {2}Grace \(new\) {2}████████████████ {2}/);
  assert.match(
    renderPeople({ ...people, people: [], totalPeople: 0 }, "commits", plain, people.scope.until),
    /\n {2}No contributors in this period\.$/,
  );
});

test("the sources listing shows when each clone was fetched and what is wrong with it", () => {
  const sources: SourceConfiguration = {
    revision: 3,
    repositories: [
      {
        id: "example/widget",
        path: join(homedir(), "src", "widget"),
        remote: "origin",
        defaultBranch: "main",
      },
      { id: "example/other", path: "/srv/other", remote: "upstream", defaultBranch: "trunk" },
      { id: "example/third", path: "/srv/third", remote: "origin", defaultBranch: "main" },
      { id: "example/fourth", path: "/srv/fourth", remote: "origin", defaultBranch: "main" },
      { id: "example/fifth", path: "/srv/fifth", remote: "origin", defaultBranch: "main" },
    ],
  };
  const board = {
    collectedAt: "2026-11-17T12:00:00.000Z",
    coverage: {
      ...coverage,
      repositories: [
        covered("example/widget"),
        covered("example/other", {
          fetchFailed: true,
          fetchError: "Git reported: ERROR: Repository not found.",
          fetchedAt: "2026-11-10T11:00:00.000Z",
        }),
        covered("example/third", {
          historyComplete: false,
          errors: ["Shallow clone."],
          fetchedAt: null,
        }),
        covered("example/fourth", { head: null, fetchedAt: null }),
        covered("example/fifth", {
          linesComplete: false,
          errors: ["Some commit line evidence could not be collected within the scan limits."],
        }),
      ],
    },
  } as BoardSnapshot;
  assert.equal(
    renderSources(sources, board, plain),
    [
      "BigBoard  5 sources",
      "collected 5m ago · fetches each default branch on open and refresh",
      "",
      "Repositories in example",
      "  widget  origin/main     fetched 1h ago     ✓                     ~/src/widget",
      "  other   upstream/trunk  fetched 7d ago     ✗ fetch failed        /srv/other",
      "  third   origin/main     no fetch recorded  ! history incomplete  /srv/third",
      "  fourth  origin/main     no fetch recorded  · not collected       /srv/fourth",
      "  fifth   origin/main     fetched 1h ago     ! lines incomplete    /srv/fifth",
      "",
      "✗ other: the last fetch failed. Git reported: ERROR: Repository not found.",
      "! third: Shallow clone.",
      "! fifth: Some commit line evidence could not be collected within the scan limits.",
    ].join("\n"),
  );
  assert.match(
    renderSources({ ...sources, fetch: false }, { ...board, collectedAt: null }, plain),
    /^BigBoard {2}5 sources\nnothing collected yet · fetching is off\n/,
  );
});

test("refresh, doctor and install report with marks a reader can scan", () => {
  const result: RefreshResult = {
    collectionId: "c",
    collectedAt: scope.until,
    configurationRevision: 1,
    repositoryCount: 22,
    complete: true,
    notFetched: [],
    note: "",
  };
  assert.equal(renderRefresh(result, plain), "✓ Collected 22 repositories");
  assert.equal(
    renderRefresh(
      {
        ...result,
        repositoryCount: 1,
        joined: true,
        complete: false,
        notFetched: ["example/other"],
      },
      plain,
    ),
    "! Collected 1 repository (joined a refresh already running)\n  Some history or line counts are incomplete; run `bigboard sources` for details.\n  Not fetched, showing last fetched history: example/other",
  );
  const home = homedir();
  const doctor: DoctorReport = {
    version: "4.1.0",
    command: ["/opt/homebrew/opt/bigboard/bin/bigboard", "mcp"],
    store: {
      path: join(home, ".local/state/bigboard-mcp-app/boards.sqlite"),
      exists: true,
      schemaVersion: 2,
      supportedSchemaVersion: 2,
    },
    skills: {
      directory: join(home, ".local/share/bigboard/skills"),
      installed: ["bigboard-configure", "bigboard-explore"],
      outdated: [],
      links: [
        { path: join(home, ".claude/skills/bigboard-explore"), state: "linked" },
        { path: join(home, ".agents/skills/bigboard-explore"), state: "missing" },
        { path: join(home, ".agents/skills/bigboard-configure"), state: "conflict" },
      ],
    },
    servers: [
      { harness: "claude", state: "registered" },
      { harness: "codex", state: "plugin" },
    ],
  };
  assert.equal(
    renderDoctor(doctor, plain),
    [
      "BigBoard 4.1.0",
      "",
      "  ✓ Store   schema 2  ~/.local/state/bigboard-mcp-app/boards.sqlite",
      "  ✓ Skills  bigboard-configure, bigboard-explore",
      "    ✓ ~/.claude/skills/bigboard-explore",
      "    · ~/.agents/skills/bigboard-explore  not linked",
      "    ✗ ~/.agents/skills/bigboard-configure  something else is already there; left as it is",
      "",
      "MCP server  /opt/homebrew/opt/bigboard/bin/bigboard mcp",
      "  ✓ claude  registered",
      "  ! codex   a plugin provides this server; remove it, then run `bigboard install`",
    ].join("\n"),
  );
  const states: Array<[number | null, RegExp]> = [
    [null, /· Store {3}not created yet {2}~/],
    [0, /✓ Store {3}no schema version yet {2}~/],
    [3, /✗ Store {3}schema 3 is newer than this copy reads \(2\); update BigBoard {2}~/],
  ];
  for (const [schemaVersion, expected] of states)
    assert.match(
      renderDoctor({ ...doctor, store: { ...doctor.store, schemaVersion } }, plain),
      expected,
    );
  assert.match(
    renderDoctor({ ...doctor, skills: { ...doctor.skills, installed: [], links: [] } }, plain),
    /· Skills {2}none installed; run `bigboard install`\n/,
  );
  assert.match(
    renderDoctor(
      { ...doctor, skills: { ...doctor.skills, outdated: ["bigboard-explore"] } },
      plain,
    ),
    /! Skills {2}bigboard-explore differs from this version; run `bigboard install`\n/,
  );
  const install: InstallReport = {
    version: "4.1.0",
    command: doctor.command,
    skills: { directory: doctor.skills.directory, names: doctor.skills.installed, links: [] },
    servers: [
      { harness: "claude", state: "failed", detail: "synthetic failure" },
      { harness: "codex", state: "not_installed" },
    ],
    ok: false,
  };
  assert.equal(
    renderInstall(install, plain),
    [
      "BigBoard 4.1.0  could not finish installing",
      "",
      "  ✓ Skills  bigboard-configure, bigboard-explore  ~/.local/share/bigboard/skills",
      "    no harness skill folders found",
      "",
      "MCP server  /opt/homebrew/opt/bigboard/bin/bigboard mcp",
      "  ✗ claude  could not be registered (synthetic failure)",
      "  · codex   not installed, skipped",
      "",
      "Start a new chat in each harness to pick up the changes.",
    ].join("\n"),
  );
  assert.match(renderInstall({ ...install, ok: true }, plain), /^BigBoard 4\.1\.0 {2}installed\n/);
  assert.equal(
    renderError("summary", "Use a period of 1 to 180 days.", plain),
    "bigboard summary: Use a period of 1 to 180 days.",
  );
  assert.equal(
    renderProgress(11, 22, "Collecting Git history.", plain),
    "██████████           11/22  Collecting Git history.",
  );
});

test("colour is used only when asked for, and never changes the words or the alignment", () => {
  for (const render of [
    (screen: Screen) => renderSummary(digest(), screen, true),
    (screen: Screen) =>
      renderError("people", "Choose a repository returned by list_sources.", screen),
    (screen: Screen) =>
      renderRefresh(
        {
          collectionId: "c",
          collectedAt: scope.until,
          configurationRevision: 1,
          repositoryCount: 2,
          complete: true,
          notFetched: [],
          note: "",
        },
        screen,
      ),
  ]) {
    const bare = render(plain);
    const styled = render(coloured);
    assert.equal(bare.includes(ESCAPE), false);
    assert.equal(styled.includes(ESCAPE), true);
    assert.equal(styled.replace(new RegExp(`${ESCAPE}\\[[0-9;]*m`, "g"), ""), bare);
  }
  assert.equal(paint(coloured, "up", "green", "bold"), `${ESCAPE}[32;1mup${ESCAPE}[0m`);
  assert.equal(paint(plain, "up", "green"), "up");
  assert.equal(paint(coloured, "", "green"), "");
});

test("a real terminal gets colour and its width; pipes, NO_COLOR and dumb terminals do not", () => {
  const terminal = { isTTY: true, columns: 132 };
  assert.deepEqual(screenFor(terminal, { TERM: "xterm-256color" }, NOW), {
    color: true,
    width: 120,
    now: NOW,
  });
  assert.deepEqual(screenFor({ isTTY: true, columns: 40 }, {}, NOW), {
    color: true,
    width: 60,
    now: NOW,
  });
  assert.deepEqual(screenFor({ isTTY: false, columns: 132 }, {}, NOW), {
    color: false,
    width: 80,
    now: NOW,
  });
  assert.equal(screenFor({}, {}, NOW).color, false);
  assert.equal(screenFor(terminal, { NO_COLOR: "1" }, NOW).color, false);
  assert.equal(screenFor(terminal, { NO_COLOR: "1", FORCE_COLOR: "1" }, NOW).color, false);
  assert.equal(screenFor(terminal, { TERM: "dumb" }, NOW).color, false);
  assert.equal(screenFor({ isTTY: false }, { FORCE_COLOR: "1" }, NOW).color, true);
  assert.equal(screenFor({ isTTY: false }, { FORCE_COLOR: "0" }, NOW).color, false);
});

test("tables fit the screen by shortening the one column that may shrink", () => {
  const narrow: Screen = { color: false, width: 40, now: NOW };
  const rows = [
    ["example/a-very-long-repository-name-indeed", "12", "ok"],
    ["example/short", "3", "ok"],
  ];
  const lines = table(rows, [{ shrink: true }, { align: "right" }, {}], narrow);
  assert.deepEqual(lines, [
    "  example/a-very-long-repositor…  12  ok",
    "  example/short                    3  ok",
  ]);
  assert.ok(lines.every(line => visibleLength(line) <= 40));
  assert.deepEqual(table([], [{}], narrow), []);
  assert.deepEqual(table([["a", "b"]], [{}, {}], plain, 4), ["    a  b"]);
});

test("bars, sparklines, numbers and ages are drawn consistently", () => {
  assert.deepEqual(
    [bar(10, 10, 4), bar(5, 10, 4), bar(1, 100, 4), bar(0, 10, 4), bar(3, 0, 4)],
    ["████", "██", "▏", "", ""],
  );
  assert.equal(sparkline([0, 1, 4, 8]), "▁▂▅█");
  assert.equal(sparkline([0, 0]), "▁▁");
  assert.deepEqual([short(9_999), short(10_000), short(1_250_000)], ["9,999", "10K", "1.3M"]);
  assert.deepEqual(
    [
      ago("2026-11-17T12:04:50.000Z", NOW),
      ago("2026-11-17T11:35:00.000Z", NOW),
      ago("2026-11-16T12:05:00.000Z", NOW),
      ago("2026-11-10T12:05:00.000Z", NOW),
    ],
    ["just now", "30m ago", "24h ago", "7d ago"],
  );
  assert.deepEqual(
    [truncate("abcdef", 4), truncate("abc", 4), truncate("abcdef", 1)],
    ["abc…", "abc", "…"],
  );
  assert.deepEqual(
    [pad("ab", 4), pad("ab", 4, "right"), pad("abcdef", 4)],
    ["ab  ", "  ab", "abcdef"],
  );
  assert.equal(visibleLength(paint(coloured, "▲ 9", "green")), 3);
  assert.deepEqual(
    [homeRelative(join(homedir(), "x")), homeRelative(homedir()), homeRelative("/srv/x")],
    ["~/x", "~", "/srv/x"],
  );
});

test("repositories keep their full names when they do not share an owner", () => {
  const mixed = digest({
    coverage: { ...coverage, repositories: [covered("example/widget"), covered("sample/other")] },
    repositories: [
      { ...digest().repositories[0] },
      { ...digest().repositories[1], repository: "sample/other" },
    ],
  });
  const text = renderSummary(mixed, plain);
  assert.match(
    text,
    /\nRepositories {24}commits {2}vs prev 7d {2}lines {6}contributors\n {2}example\/widget {2}/,
  );
  assert.match(text, /\n {2}sample\/other {4}/);
  const single = digest({
    coverage: { ...coverage, repositories: [covered("example/widget")] },
    repositories: [digest().repositories[0]],
  });
  assert.match(renderSummary(single, plain), /\nRepositories +commits.*\n {2}example\/widget {2}/);
});

test("bars narrow before names are cut, and people who share a name show their address", () => {
  const long: PeopleResult = {
    boardId: "b",
    revision: 1,
    snapshotId: "s",
    query: { days: 7, repository: "all", compare: true },
    scope,
    coverage,
    people: [
      person("A Contributor With A Long Name", 44, {
        previousCommits: 59,
        additions: 13_300,
        deletions: 2041,
      }),
      person("Sam", 5, { previousCommits: 13, identity: "sam@example.invalid" }),
      person("Sam", 2, { previousCommits: 0, identity: "sam@other.invalid", newInPeriod: true }),
    ],
    totalPeople: 3,
    nextCursor: null,
  };
  const narrow = { ...plain, width: 84 };
  const text = renderPeople(long, "commits", narrow, long.scope.until);
  const rows = text.split("\n").slice(4);
  assert.deepEqual(rows, [
    "  1  A Contributor With A Long Name  ███       44  ▼ 15        +13.3K −2,041  1 repo",
    "  2  Sam <sam@example.invalid>       ▍          5  ▼ 8         +50 −5         1 repo",
    "  3  Sam <sam@other.invalid> (new)   ▏          2  ▲ 2         +20 −2         1 repo",
  ]);
  assert.ok(rows.every(row => visibleLength(row) <= narrow.width));
  assert.doesNotMatch(text, /…/);
  const wide = renderPeople(long, "commits", { ...plain, width: 120 }, long.scope.until).split(
    "\n",
  )[4];
  assert.match(wide, /Long Name {2}████████████████ {7}44/);
});

test("sources name a shared clone folder once and list only the folders that differ", () => {
  const together: SourceConfiguration = {
    revision: 1,
    repositories: [
      { id: "example/widget", path: "/srv/code/widget", remote: "origin", defaultBranch: "main" },
      { id: "example/other", path: "/srv/code/other", remote: "origin", defaultBranch: "main" },
    ],
  };
  const board = {
    collectedAt: "2026-11-17T12:00:00.000Z",
    coverage: { ...coverage, repositories: [covered("example/widget"), covered("example/other")] },
  } as BoardSnapshot;
  assert.equal(
    renderSources(together, board, plain),
    [
      "BigBoard  2 sources",
      "collected 5m ago · fetches each default branch on open and refresh",
      "",
      "Repositories in example  cloned in /srv/code",
      "  widget  origin/main  fetched 1h ago  ✓",
      "  other   origin/main  fetched 1h ago  ✓",
    ].join("\n"),
  );
  const renamed = {
    ...together,
    repositories: [
      together.repositories[0],
      { ...together.repositories[1], id: "sample/other", path: "/srv/code/other-fork" },
    ],
  };
  assert.match(
    renderSources(
      renamed,
      {
        ...board,
        coverage: {
          ...coverage,
          repositories: [covered("example/widget"), covered("sample/other")],
        },
      },
      plain,
    ),
    /\nRepositories {2}cloned in \/srv\/code\n {2}example\/widget {2}origin\/main {2}fetched 1h ago {2}✓\n {2}sample\/other {4}origin\/main {2}fetched 1h ago {2}✓ {2}other-fork$/,
  );
});
