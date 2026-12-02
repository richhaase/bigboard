import assert from "node:assert/strict";
import { test } from "node:test";
import { BoardController } from "../src/ui/controller";
import {
  button,
  dailyButtons,
  panel,
  processed,
  refreshButton,
  refreshProgress,
  refreshSection,
  Workspace,
} from "./helpers/panel-host";
import { flushTasks, waitFor } from "./helpers/wait";

test("source refresh progress is visible while collection is pending and finishes honestly with coverage gaps", async t => {
  const workspace = new Workspace();
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  workspace.refreshOperation = async () => {
    workspace.refresh = refreshProgress(1);
    await gate;
    workspace.refresh = refreshProgress(
      2,
      "complete",
      "Source refresh completed with coverage gaps.",
    );
  };
  const first = await panel(workspace, workspace.open());
  t.after(async () => {
    release();
    await first.close();
  });
  const originalSnapshot = first.selectedContext().snapshotId;
  refreshButton(first.document).click();
  await waitFor(
    () => first.calls.some(call => call.name === "refresh_sources"),
    "started source collection",
  );
  assert.equal(refreshButton(first.document).disabled, true);
  await waitFor(() => processed(first.document) === 1, "in-flight refresh progress");
  assert.equal(refreshSection(first.document)?.getAttribute("role"), "status");
  assert.equal(first.selectedContext().snapshotId, originalSnapshot);
  assert.equal(first.calls.filter(call => call.name === "refresh_sources").length, 1);
  const git = first.document.querySelector<HTMLProgressElement>(
    'progress[aria-label="Git repositories processed"]',
  );
  assert.equal(git?.max, 2);
  workspace.refresh = refreshProgress(2);
  await waitFor(
    () => processed(first.document) === 2,
    "updated refresh progress before completion",
  );
  assert.equal(refreshButton(first.document).disabled, true);
  release();
  await waitFor(
    () =>
      refreshSection(first.document)?.textContent?.includes("completed with coverage gaps") ===
        true && !refreshButton(first.document).disabled,
    "completed refresh with partial coverage",
  );
  assert.equal(refreshSection(first.document)?.querySelector("progress"), null);
  assert.notEqual(first.selectedContext().snapshotId, originalSnapshot);
  assert.equal(first.calls.filter(call => call.name === "refresh_sources").length, 1);
  assert.deepEqual(first.errors, []);
});

test("same-snapshot refresh progress keeps paged Activity evidence while external collection disables refresh", async t => {
  const workspace = new Workspace();
  const initial = workspace.open();
  const first = await panel(workspace, initial);
  t.after(first.close);
  const index = initial.buckets.findIndex(bucket => bucket.commits > 3);
  dailyButtons(first.document)[index].click();
  await waitFor(
    () => first.document.querySelectorAll('[aria-label="Commit records"] article').length === 3,
    "Activity selection",
  );
  button(first.document, "Load more evidence").click();
  await waitFor(
    () => first.document.querySelectorAll('[aria-label="Commit records"] article').length === 6,
    "paged Activity evidence",
  );
  const originalSnapshot = first.selectedContext().snapshotId;
  const evidenceCalls = first.calls.filter(call => call.name === "query_evidence").length;
  const sourceCalls = first.calls.filter(call => call.name === "refresh_sources").length;
  workspace.refresh = refreshProgress(1);
  await waitFor(() => processed(first.document) === 1, "external refresh progress");
  assert.equal(refreshButton(first.document).disabled, true);
  assert.equal(refreshButton(first.document).textContent, "Collecting…");
  workspace.refresh = refreshProgress(2);
  await waitFor(() => processed(first.document) === 2, "external progress update");
  assert.ok(
    first.calls.some(
      call => call.name === "read_board" && call.arguments?.known_snapshot_id === originalSnapshot,
    ),
  );
  assert.equal(first.selectedContext().snapshotId, originalSnapshot);
  assert.equal(first.selectedContext().bucketStart, initial.buckets[index].start);
  assert.equal(first.document.querySelectorAll('[aria-label="Commit records"] article').length, 6);
  assert.equal(first.calls.filter(call => call.name === "query_evidence").length, evidenceCalls);
  workspace.refresh = refreshProgress(
    2,
    "cancelled",
    "Source refresh was cancelled. Previous Git evidence remains available.",
  );
  await waitFor(
    () =>
      refreshSection(first.document)?.textContent?.includes("was cancelled") === true &&
      !refreshButton(first.document).disabled,
    "cancelled refresh progress",
  );
  assert.equal(refreshSection(first.document)?.querySelector("progress"), null);
  assert.equal(first.selectedContext().bucketStart, initial.buckets[index].start);
  assert.equal(first.calls.filter(call => call.name === "refresh_sources").length, sourceCalls);
  assert.equal(first.calls.filter(call => call.name === "query_evidence").length, evidenceCalls);
  assert.deepEqual(first.errors, []);
});

test("a failed refresh keeps its terminal progress and allows another explicit attempt", async t => {
  const workspace = new Workspace();
  workspace.refresh = refreshProgress(
    1,
    "failed",
    "Source refresh stopped before all repositories were processed.",
  );
  const first = await panel(workspace, workspace.open());
  t.after(first.close);
  await waitFor(
    () =>
      refreshSection(first.document)?.textContent?.includes("stopped before all repositories") ===
      true,
    "failed progress on opening",
  );
  assert.equal(refreshSection(first.document)?.querySelector("progress"), null);
  assert.equal(refreshButton(first.document).disabled, false);
  assert.equal(first.calls.filter(call => call.name === "refresh_sources").length, 0);
  const originalSnapshot = first.selectedContext().snapshotId;
  workspace.refreshFailure = "Source refresh failed. Try again.";
  workspace.refreshOperation = async () => {
    workspace.refresh = refreshProgress(
      1,
      "failed",
      "Source refresh failed. Previous Git evidence remains available.",
    );
  };
  refreshButton(first.document).click();
  await waitFor(
    () =>
      first.document
        .querySelector('[role="alert"]')
        ?.textContent?.includes("Source refresh failed") === true &&
      refreshSection(first.document)?.textContent?.includes(
        "Previous Git evidence remains available",
      ) === true &&
      !refreshButton(first.document).disabled,
    "failed refresh completion",
  );
  assert.equal(first.selectedContext().snapshotId, originalSnapshot);
  assert.equal(dailyButtons(first.document).length, 7);
  assert.equal(first.calls.filter(call => call.name === "refresh_sources").length, 1);
  workspace.refreshFailure = null;
  workspace.refreshOperation = async () => {
    workspace.refresh = refreshProgress(2, "complete", "Source refresh completed.");
  };
  refreshButton(first.document).click();
  await waitFor(
    () =>
      first.selectedContext().snapshotId !== originalSnapshot &&
      refreshSection(first.document)?.textContent?.includes("Source refresh completed.") === true,
    "explicit retry after failure",
  );
  assert.equal(first.calls.filter(call => call.name === "refresh_sources").length, 2);
  assert.deepEqual(first.errors, []);
});

test("equal-timestamp progress cannot regress the repository count", async t => {
  const workspace = new Workspace();
  workspace.refresh = refreshProgress(2, "running", "Current refresh progress.");
  const first = await panel(workspace, workspace.open());
  t.after(first.close);
  await waitFor(() => processed(first.document) === 2, "current refresh counters");
  const current = workspace.refresh;
  workspace.refresh = {
    ...current,
    git: { ...current.git, completedRepositories: 1 },
    message: "Delayed refresh progress.",
  };
  await first.sendSnapshot(workspace.snapshot(first.selectedContext().boardId));
  await flushTasks();
  assert.equal(processed(first.document), 2, "the delayed snapshot must not lower the count");
  assert.ok(!refreshSection(first.document)?.textContent?.includes("Delayed refresh progress."));
  workspace.refresh = {
    ...current,
    updatedAt: new Date(Date.parse(current.updatedAt) + 1000).toISOString(),
    message: "Later refresh progress.",
  };
  await first.sendSnapshot(workspace.snapshot(first.selectedContext().boardId));
  await flushTasks();
  assert.ok(
    refreshSection(first.document)?.textContent?.includes("Later refresh progress."),
    "one flush is enough for the panel to process a delivered snapshot",
  );
  assert.equal(processed(first.document), 2);
  assert.ok(!refreshSection(first.document)?.textContent?.includes("Delayed refresh progress."));
  assert.equal(first.calls.filter(call => call.name === "refresh_sources").length, 0);
  assert.deepEqual(first.errors, []);
});

test("an unchanged board poll leaves subscribers and selections undisturbed", async t => {
  const workspace = new Workspace();
  workspace.refresh = refreshProgress(2, "complete");
  const initial = workspace.open();
  const controller = new BoardController(
    {
      async connect({ onResult }) {
        onResult({ structuredContent: initial });
      },
      async callTool(name, args) {
        return workspace.tool({ name, arguments: args });
      },
      async updateContext() {},
      async sendMessage() {},
      async close() {},
    },
    0,
  );
  t.after(() => controller.destroy());
  await controller.start();
  await controller.selectBucket(initial.buckets[0].start);
  const selected = controller.getState();
  let updates = 0;
  controller.subscribe(() => {
    updates += 1;
  });
  await controller.reloadBoard(initial.snapshotId);
  assert.equal(updates, 0);
  assert.equal(controller.getState(), selected);
});

test("a delayed pre-refresh board read cannot replace the completed snapshot or a new Activity selection", async t => {
  const workspace = new Workspace();
  const originalTool = workspace.tool.bind(workspace);
  let holdNextRead = false;
  let capturedOldRead = false;
  let returnedOldRead = false;
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  workspace.tool = async params => {
    const result = await originalTool(params);
    if (params.name === "read_board" && holdNextRead) {
      holdNextRead = false;
      capturedOldRead = true;
      await gate;
      returnedOldRead = true;
    }
    return result;
  };
  const initial = workspace.open();
  const first = await panel(workspace, initial);
  t.after(async () => {
    release();
    await first.close();
  });
  const originalSnapshot = first.selectedContext().snapshotId;
  holdNextRead = true;
  await waitFor(() => capturedOldRead, "held pre-refresh poll response");
  workspace.refreshOperation = async () => {
    workspace.refresh = refreshProgress(2, "complete", "Source refresh completed.");
  };
  refreshButton(first.document).click();
  await waitFor(
    () =>
      first.selectedContext().snapshotId !== originalSnapshot &&
      refreshSection(first.document)?.textContent?.includes("Source refresh completed.") === true,
    "new collection",
  );
  dailyButtons(first.document)[0].click();
  await waitFor(
    () =>
      first.selectedContext()?.bucketStart === initial.buckets[0].start &&
      first.calls.some(call => call.name === "query_evidence"),
    "new Activity selection",
  );
  const completedSnapshot = first.selectedContext().snapshotId;
  const evidenceCalls = first.calls.filter(call => call.name === "query_evidence").length;
  release();
  await waitFor(() => returnedOldRead, "delayed old response delivered");
  await flushTasks();
  assert.equal(first.selectedContext().snapshotId, completedSnapshot);
  assert.ok(refreshSection(first.document)?.textContent?.includes("Source refresh completed."));
  assert.equal(refreshButton(first.document).disabled, false);
  assert.equal(dailyButtons(first.document)[0].getAttribute("aria-pressed"), "true");
  assert.equal(first.selectedContext().bucketStart, initial.buckets[0].start);
  assert.equal(first.calls.filter(call => call.name === "query_evidence").length, evidenceCalls);
  assert.deepEqual(first.errors, []);
});
