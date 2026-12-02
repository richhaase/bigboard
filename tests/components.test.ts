import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { BoardSnapshot } from "../src/core/board";
import type { RefreshProgress } from "../src/core/refresh";
import type { BoardBridge } from "../src/ui/bridge-contract";
import { ActivityChart } from "../src/ui/components/ActivityChart";
import { AreaBreakdown, Highlights, RepositoryBreakdown } from "../src/ui/components/ActivityView";
import { BoardHeader, Toolbar, ViewTabs } from "../src/ui/components/Chrome";
import { DetailPane } from "../src/ui/components/DetailPane";
import { CommitRow, Delta, SelectionAction, Sparkline } from "../src/ui/components/Parts";
import { PeopleView } from "../src/ui/components/PeopleView";
import { Freshness, RefreshStatus, SourceStatus } from "../src/ui/components/SourceStatus";
import { BoardController, type BoardViewState } from "../src/ui/controller";
import { describeView } from "../src/ui/view-model";
import { collectedStore, NOW, REPOSITORIES, sampleRecords } from "./helpers/store";

const idle: BoardBridge = {
  async connect() {},
  async callTool() {
    return {};
  },
  async updateContext() {},
  async sendMessage() {},
  async close() {},
};
const html = (element: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(element);

function props(board: BoardSnapshot, patch: Partial<BoardViewState> = {}) {
  const controller = new BoardController(idle, 0);
  const state = { ...controller.getState(), snapshot: board, phase: "ready" as const, ...patch };
  return { controller, state, view: describeView(state), board };
}

const progress = (status: RefreshProgress["status"]): RefreshProgress => ({
  id: "run",
  status,
  startedAt: NOW.toISOString(),
  updatedAt: NOW.toISOString(),
  finishedAt: status === "running" ? null : NOW.toISOString(),
  git: { completedRepositories: 1, totalRepositories: 2 },
  message: "Collecting Git history.",
});

test("small parts show signed changes, sparklines and commit links", () => {
  assert.match(html(createElement(Delta, { commits: 12, previous: 8 })), /\+4/);
  assert.match(html(createElement(Delta, { commits: 3, previous: 8 })), /class="delta [^"]*"/);
  assert.equal(
    (html(createElement(Sparkline, { series: [0, 2, 4] })).match(/<i/g) ?? []).length,
    3,
    "one sparkline mark per value",
  );
  const [record] = sampleRecords(REPOSITORIES[0].id, 0, 1);
  const row = html(createElement(CommitRow, { record, timezone: "UTC" }));
  assert.ok(row.includes(record.url), "a commit row links to its commit");
  assert.ok(row.includes(record.subject));
  const pending = html(
    createElement(SelectionAction, {
      controller: new BoardController(idle, 0),
      busy: false,
      ready: false,
      failed: true,
    }),
  );
  assert.match(pending, /disabled/);
  assert.match(pending, /Selection could not be shared/);
});

test("refresh status names each refresh state and stays hidden when idle", () => {
  assert.equal(html(createElement(RefreshStatus, { progress: null, starting: false })), "");
  assert.match(
    html(createElement(RefreshStatus, { progress: null, starting: true })),
    /Starting source refresh/,
  );
  assert.match(
    html(createElement(RefreshStatus, { progress: progress("running"), starting: false })),
    /Refreshing sources/,
  );
  assert.match(
    html(createElement(RefreshStatus, { progress: progress("complete"), starting: false })),
    /Refresh finished/,
  );
});

test("Activity, People, chrome and detail regions render from a collected board", async t => {
  const board = (await collectedStore(t)).open();
  const shell = props(board);
  assert.match(html(createElement(SourceStatus, { board, timezone: "UTC" })), /Collected/);
  const [first, ...others] = board.coverage.repositories;
  const unfetched = {
    ...board,
    coverage: {
      ...board.coverage,
      repositories: [
        { ...first, fetchFailed: true, fetchError: "Git reported: ERROR: Repository not found." },
        ...others,
      ],
    },
  };
  assert.match(
    html(createElement(SourceStatus, { board: unfetched, timezone: "UTC" })),
    /The last fetch failed\. Git reported: ERROR: Repository not found\./,
  );
  assert.match(html(createElement(Freshness, { board })), /Collected/);
  assert.match(html(createElement(BoardHeader, shell)), /BigBoard/);
  assert.match(html(createElement(ViewTabs, shell)), /aria-pressed="true"/);
  assert.match(html(createElement(Toolbar, shell)), /Date range/);
  const chosen: string[] = [];
  const repositories = html(
    createElement(RepositoryBreakdown, {
      totals: board.repositories,
      selected: "all",
      heatMax: 1,
      busy: false,
      onChoose: repository => chosen.push(repository),
    }),
  );
  for (const repo of REPOSITORIES) assert.ok(repositories.includes(repo.id.split("/")[1]));
  assert.match(
    html(
      createElement(Highlights, {
        highlights: board.highlights,
        busy: false,
        label: value => value,
        onShow: () => {},
      }),
    ),
    /Highlights/,
  );
  const area = {
    repository: REPOSITORIES[0].id,
    area: "src/area-1",
    commits: 3,
    additions: 9,
    deletions: 2,
  };
  const areaProps = { sampled: false, allRepositories: true, areaMax: 3 };
  assert.equal(html(createElement(AreaBreakdown, { ...areaProps, areas: [] })), "");
  const areas = html(createElement(AreaBreakdown, { ...areaProps, areas: [area] }));
  assert.match(areas, /Most-changed areas/);
  assert.match(areas, /3 commits/);
  const chart = html(
    createElement(ActivityChart, {
      board,
      metric: "commits",
      selected: null,
      onSelect: () => {},
    }),
  );
  assert.equal(
    (chart.match(/data-bucket-start=/g) ?? []).length,
    board.buckets.length,
    "one chart column per interval",
  );
  assert.equal((chart.match(/tabindex="0"/g) ?? []).length, 1, "the chart is a single tab stop");
  const busy = board.buckets.find(bucket => bucket.commits > 0);
  assert.ok(busy);
  const detail = html(
    createElement(
      DetailPane,
      props(board, {
        selectedBucket: busy.start,
        records: sampleRecords(REPOSITORIES[0].id, 0, 2),
        totalRecords: 2,
      }),
    ),
  );
  assert.match(detail, /Activity evidence/);
  assert.equal((detail.match(/evidence-row/g) ?? []).length, 2);
  const people = html(
    createElement(
      PeopleView,
      props(board, { view: "people", people: [], totalPeople: 0, peopleLoading: false }),
    ),
  );
  assert.match(people, /role="status"/);
});
