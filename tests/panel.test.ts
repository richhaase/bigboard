import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { BoardStore } from "../src/board-store";
import type { PanelTool, PanelToolArgs } from "../src/core/panel-protocol";
import type { BoardSnapshot } from "../src/core/shared";
import { BoardView } from "../src/ui/BoardView";
import type { BoardBridge, ToolResult } from "../src/ui/bridge-contract";
import { BoardController } from "../src/ui/controller";
import { closeActivityEvidence } from "../src/ui/focus";
import { describeView } from "../src/ui/view-model";
import { collectedStore } from "./helpers/store";
import { waitFor } from "./helpers/wait";

function storeBridge(store: BoardStore, opened: BoardSnapshot): BoardBridge {
  const run = (name: PanelTool, args: Record<string, unknown>): object => {
    const boardId = String(args.board_id);
    const snapshotId = String(args.snapshot_id);
    const text = (value: unknown) => (typeof value === "string" ? value : undefined);
    if (name === "read_board") return store.read(boardId, text(args.known_snapshot_id));
    if (name === "query_people")
      return store.people(boardId, snapshotId, {
        cursor: text(args.cursor),
        sort: args.sort === "lines" ? "lines" : "commits",
      });
    if (name === "query_evidence")
      return store.evidence(boardId, snapshotId, {
        bucketStart: text(args.bucket_start),
        cursor: text(args.cursor),
        personId: text(args.person_id),
      });
    if (name === "query_areas") return store.areas(boardId, snapshotId);
    throw new Error(`The panel test bridge does not run ${name}.`);
  };
  return {
    async connect({ onResult }) {
      queueMicrotask(() => onResult({ structuredContent: opened }));
    },
    async callTool<K extends PanelTool>(name: K, args: PanelToolArgs[K]): Promise<ToolResult> {
      return { structuredContent: run(name, args) };
    },
    async updateContext() {},
    async sendMessage() {},
    async close() {},
  };
}

function installDom(): { container: HTMLElement; restore: () => void } {
  const dom = new JSDOM('<!doctype html><html><body><main id="root"></main></body></html>', {
    pretendToBeVisual: true,
  });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = Object.fromEntries(
    Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  const restore = () => {
    for (const [key, descriptor] of Object.entries(previous)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
    dom.window.close();
  };
  const container = dom.window.document.getElementById("root");
  assert.ok(container, "the test page should have a root element");
  return { container, restore };
}

function settle(condition: () => boolean, message: string): Promise<void> {
  return waitFor(condition, message, {
    pause: () => act(() => new Promise(resolve => setTimeout(resolve, 5))),
  });
}

async function renderedPanel(t: TestContext) {
  const store = await collectedStore(t);
  const opened = store.open();
  const { container, restore } = installDom();
  const controller = new BoardController(storeBridge(store, opened), 0);
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    await controller.destroy();
    restore();
  });
  await act(async () => {
    root.render(createElement(BoardView, { controller }));
    await controller.start();
  });
  await settle(() => controller.getState().phase === "ready", "the board should open");
  return { container, controller, opened };
}

const label = (container: HTMLElement, name: string) =>
  container.querySelector(`[aria-label="${name}"]`);

test("the view model falls back to neutral values before a board arrives", () => {
  const controller = new BoardController(
    {
      async connect() {},
      async callTool() {
        return {};
      },
      async updateContext() {},
      async sendMessage() {},
      async close() {},
    },
    0,
  );
  const view = describeView(controller.getState());
  assert.equal(view.timezone, "UTC");
  assert.equal(view.interval, "day");
  assert.equal(view.totalValue, 0);
  assert.equal(view.hasSources, false);
  assert.equal(view.hasDetails, false);
  assert.equal(view.peopleMax, 1);
});

test("the view model measures by lines when the lines metric is chosen", async t => {
  const store = await collectedStore(t);
  const board = store.open();
  const state = {
    ...new BoardController(storeBridge(store, board), 0).getState(),
    snapshot: board,
    metric: "lines" as const,
  };
  const view = describeView(state);
  assert.equal(view.totalValue, board.totals.additions + board.totals.deletions);
  assert.equal(view.byLines, true);
  assert.equal(view.hasCollection, true);
  assert.equal(view.historyComplete, true);
});

test("Activity renders totals and a chart, and a selected interval shows its commits", async t => {
  const { container, controller, opened } = await renderedPanel(t);
  assert.ok(label(container, "Activity totals"), "the totals should render");
  assert.ok(label(container, "Repository totals"), "the repository breakdown should render");
  const busy = opened.buckets.find(bucket => bucket.commits > 0);
  assert.ok(busy, "the fixture should have a busy interval");
  await act(() => controller.selectBucket(busy.start));
  await settle(
    () => container.querySelectorAll(".evidence-row").length > 0,
    "the selected interval should list its commits",
  );
  assert.ok(label(container, "Activity evidence"), "the detail pane should open");
  await act(async () => closeActivityEvidence(controller, busy.start));
  await settle(() => controller.getState().selectedBucket === null, "closing clears the selection");
  assert.equal(
    container.ownerDocument.activeElement?.getAttribute("data-bucket-start"),
    busy.start,
    "focus should return to the interval that was open",
  );
});

test("People lists contributors and opens a person's evidence", async t => {
  const { container, controller } = await renderedPanel(t);
  await act(() => controller.setView("people"));
  await settle(
    () => container.querySelectorAll("[data-person-id]").length > 0,
    "People should list contributors",
  );
  const first = controller.getState().people[0];
  await act(() => controller.selectPerson(first.id));
  await settle(
    () => label(container, "People evidence") !== null,
    "selecting a person should open their evidence",
  );
  assert.ok(container.querySelectorAll(".evidence-row").length > 0, "the person has commits");
});

test("Activity still renders a host board that omits optional sections", async t => {
  const store = await collectedStore(t);
  const full = store.open();
  const { highlights: _h, contributors: _c, ...partial } = full;
  const sparse = {
    ...partial,
    repositories: full.repositories.map(({ series: _s, ...total }) => total),
  };
  const { container, restore } = installDom();
  const bridge = storeBridge(store, full);
  const controller = new BoardController(
    {
      ...bridge,
      async connect({ onResult }) {
        queueMicrotask(() => onResult({ structuredContent: sparse }));
      },
    },
    0,
  );
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    await controller.destroy();
    restore();
  });
  await act(async () => {
    root.render(createElement(BoardView, { controller }));
    await controller.start();
  });
  await settle(() => controller.getState().phase === "ready", "the sparse board should open");
  assert.equal(controller.getState().error, null);
  assert.ok(label(container, "Activity totals"), "the totals still render");
  assert.ok(label(container, "Repository totals"), "repositories render without series");
  assert.equal(label(container, "Highlights"), null, "no highlights section without highlights");
});
