import assert from "node:assert/strict";
import { test } from "node:test";
import { BoardStore } from "../src/board-store";
import type { RefreshProgress } from "../src/core/refresh";
import {
  code,
  commit,
  deferred,
  FETCH_REFUSED,
  installation,
  repos,
} from "./helpers/board-fixtures";
import { NOW } from "./helpers/store";
import { waitFor } from "./helpers/wait";

test("a configuration change rejects an in-flight old refresh", async t => {
  const { store, data } = await installation(t);
  const configuration = await store.configure({ paths: [repos[0].path], expectedRevision: 0 });
  let release!: () => void;
  let started!: () => void;
  const waiting = new Promise<void>(resolve => {
    release = resolve;
  });
  const entered = new Promise<void>(resolve => {
    started = resolve;
  });
  data.delayGit(async () => {
    started();
    await waiting;
  });
  const refresh = store.refresh();
  await entered;
  const joined = store.refresh();
  await store.configure({ paths: [repos[1].path], expectedRevision: configuration.revision });
  release();
  await assert.rejects(refresh, code("refresh_superseded"));
  await assert.rejects(joined, code("refresh_superseded"));
  const board = await store.open();
  assert.equal(board.collectedAt, null);
  assert.deepEqual(board.configuration.repositories, [repos[1].id]);
});

test("cancelled refresh retains Git evidence and its snapshot", async t => {
  const { store, data } = await installation(t);
  await store.configure({ paths: [repos[0].path], expectedRevision: 0 });
  await store.refresh();
  const initial = await store.open();
  let release!: () => void;
  let started!: () => void;
  const waiting = new Promise<void>(resolve => {
    release = resolve;
  });
  const entered = new Promise<void>(resolve => {
    started = resolve;
  });
  data.delayGit(async () => {
    started();
    await waiting;
  });
  const controller = new AbortController();
  const pending = store.refresh(controller.signal);
  await entered;
  controller.abort();
  release();
  await assert.rejects(pending, code("refresh_cancelled"));
  const retained = await store.read(initial.boardId);
  assert.equal(retained.snapshotId, initial.snapshotId);
  assert.equal(retained.collectedAt, initial.collectedAt);
  assert.deepEqual(retained.query, initial.query);
  assert.equal(retained.totals.commits, initial.totals.commits);
  assert.equal(retained.totals.additions, initial.totals.additions);
  assert.equal(retained.totals.deletions, initial.totals.deletions);
});

test("refresh progress is shared across stores without changing an in-flight evidence snapshot", async t => {
  const { store, data, open } = await installation(t);
  await store.configure({ importNative: true, expectedRevision: 0 });
  const gates = repos.map(() => deferred());
  const collectGit = data.dependencies.collectGitHistory;
  data.dependencies.collectGitHistory = async (repository, options) => {
    await gates[repos.findIndex(repo => repo.id === repository.id)].promise;
    return collectGit(repository, options);
  };
  const active = open(),
    reader = open();
  const board = await active.open();
  const notifications: RefreshProgress[] = [];
  const pending = active.refresh(undefined, progress => {
    notifications.push(structuredClone(progress));
    progress.git.completedRepositories = 999;
    throw new Error("Synthetic observer failure");
  });

  t.after(() => {
    for (const gate of gates) gate.resolve();
  });
  const initial = await reader.read(board.boardId);
  assert.equal(initial.refresh?.status, "running");
  assert.equal(initial.refresh?.git.completedRepositories, 0);
  assert.equal(initial.collectedAt, null);
  gates[0].resolve();
  await new Promise(resolve => setImmediate(resolve));
  const advancing = await reader.read(board.boardId);
  assert.equal(advancing.snapshotId, initial.snapshotId);
  assert.equal(advancing.refresh?.git.completedRepositories, 1);
  assert.deepEqual(await reader.read(board.boardId, initial.snapshotId), {
    unchanged: true,
    snapshotId: initial.snapshotId,
    refresh: advancing.refresh,
  });
  gates[1].resolve();
  await pending;
  const finished = await active.read(board.boardId);
  assert.notEqual(finished.snapshotId, initial.snapshotId);
  assert.deepEqual(await reader.read(board.boardId, initial.snapshotId), finished);
  assert.equal(finished.refresh?.status, "complete");
  assert.deepEqual(finished.refresh?.git, { completedRepositories: 2, totalRepositories: 2 });
  assert.equal(finished.refresh?.finishedAt, NOW.toISOString());
  assert.equal((await reader.read(board.boardId)).refresh?.id, finished.refresh?.id);
  assert.equal(notifications[0].status, "running");
  assert.equal(notifications.at(-1)?.status, "complete");
  for (let index = 1; index < notifications.length; index += 1) {
    assert.ok(
      notifications[index].git.completedRepositories >=
        notifications[index - 1].git.completedRepositories,
    );
  }
});

test("superseded refresh callbacks cannot replace newer progress or source settings", async t => {
  const { store, data } = await installation(t);
  const configuration = await store.configure({ paths: [repos[0].path], expectedRevision: 0 });
  const board = await store.open();
  const entered = deferred(),
    gate = deferred();
  data.delayGit(async () => {
    entered.resolve();
    await gate.promise;
  });
  const rejected = assert.rejects(store.refresh(), code("refresh_superseded"));
  t.after(() => gate.resolve());
  await entered.promise;
  const firstId = (await store.read(board.boardId)).refresh!.id;
  data.delayGit(async () => {});
  const another = new BoardStore(store.directory, {
    ...data.dependencies,
    now: () => new Date(NOW.getTime() + 180_000),
  });
  t.after(() => another.close());
  await another.refresh();
  const current = await another.read(board.boardId);
  assert.notEqual(current.refresh?.id, firstId);
  assert.equal(current.refresh?.status, "complete");
  gate.resolve();
  await rejected;
  assert.deepEqual((await another.read(board.boardId)).refresh, current.refresh);
  await another.configure({ paths: [repos[1].path], expectedRevision: configuration.revision });
  assert.equal((await another.read(board.boardId)).refresh, null);
});

test("cancelled and abandoned refreshes expose terminal progress without replacing collected evidence", async t => {
  const { store, data, open } = await installation(t);
  await store.configure({ paths: [repos[0].path], expectedRevision: 0 });
  await store.refresh();
  const board = await store.open();
  const entered = deferred(),
    gate = deferred();
  data.delayGit(async () => {
    entered.resolve();
    await gate.promise;
  });
  const abort = new AbortController();
  const rejected = assert.rejects(store.refresh(abort.signal), code("refresh_cancelled"));
  t.after(() => gate.resolve());
  await entered.promise;
  const reader = open();
  const running = await reader.read(board.boardId);
  assert.equal(running.refresh?.status, "running");
  const advancedClock = new BoardStore(store.directory, {
    ...data.dependencies,
    now: () => new Date(NOW.getTime() + 180_000),
  });
  t.after(() => advancedClock.close());
  const abandoned = await advancedClock.read(board.boardId);
  assert.equal(abandoned.refresh?.status, "failed");
  assert.match(abandoned.refresh!.message, /interrupted|time limit/);
  assert.equal(abandoned.snapshotId, running.snapshotId);
  assert.equal((await reader.read(board.boardId)).refresh?.status, "running");
  abort.abort();
  gate.resolve();
  await rejected;
  const cancelled = await reader.read(board.boardId);
  assert.equal(cancelled.refresh?.status, "cancelled");
  assert.equal(cancelled.refresh?.finishedAt, NOW.toISOString());
  assert.equal(cancelled.collectedAt, board.collectedAt);
  assert.equal(cancelled.totals.commits, board.totals.commits);
});

test("a second refresh joins the one already collecting the same sources and hears its progress", async t => {
  const { store, data } = await installation(t);
  await store.configure({ importNative: true, expectedRevision: 0 });
  const gate = deferred();
  const entered = deferred();
  data.delayGit(async () => {
    entered.resolve();
    await gate.promise;
  });
  const first = store.refresh();
  await entered.promise;
  const heard: number[] = [];
  const second = store.refresh(undefined, progress => {
    heard.push(progress.git.completedRepositories);
  });
  assert.equal(store.refreshIfStale(), false);
  gate.resolve();
  const [original, joined] = await Promise.all([first, second]);
  assert.equal(original.joined, undefined);
  assert.equal(joined.joined, true);
  assert.equal(joined.collectionId, original.collectionId);
  assert.equal(data.calls.git, 2);
  assert.deepEqual(
    heard.filter((value, index) => heard.indexOf(value) === index),
    [1, 2],
  );
  data.delayGit(async () => {});
  const later = await store.refresh();
  assert.equal(later.joined, undefined);
  assert.notEqual(later.collectionId, original.collectionId);
  assert.equal(data.calls.git, 4);
});

test("a refresh after a source change starts fresh instead of joining a doomed one", async t => {
  const { store, data } = await installation(t);
  const configuration = await store.configure({ paths: [repos[0].path], expectedRevision: 0 });
  const gate = deferred();
  const entered = deferred();
  data.delayGit(async () => {
    entered.resolve();
    await gate.promise;
  });
  const doomed = store.refresh();
  await entered.promise;
  await store.configure({ paths: [repos[1].path], expectedRevision: configuration.revision });
  data.delayGit(async () => {});
  const fresh = await store.refresh();
  assert.equal(fresh.joined, undefined);
  assert.equal(fresh.repositoryCount, 1);
  gate.resolve();
  await assert.rejects(doomed, code("refresh_superseded"));
  const board = await store.open();
  assert.deepEqual(board.configuration.repositories, [repos[1].id]);
  assert.equal(board.refresh?.status, "complete");
  assert.notEqual(board.collectedAt, null);
});

test("a refresh in a second process joins the one already collecting instead of superseding it", async t => {
  const { store, data, open } = await installation(t);
  await store.configure({ importNative: true, expectedRevision: 0 });
  const entered = deferred(),
    gate = deferred();
  data.delayGit(async () => {
    entered.resolve();
    await gate.promise;
  });
  const first = store.refresh();
  await entered.promise;
  const other = open();
  const heard: string[] = [];
  const second = other.refresh(undefined, progress => {
    heard.push(progress.status);
  });
  const third = other.refresh();
  await waitFor(() => heard.length > 0, "the second process should follow the running refresh");
  assert.equal(other.refreshIfStale(), false);
  gate.resolve();
  const [original, joined, alsoJoined] = await Promise.all([first, second, third]);
  assert.equal(original.joined, undefined);
  assert.deepEqual([joined.joined, alsoJoined.joined], [true, true]);
  assert.deepEqual({ ...joined, joined: undefined }, { ...original, joined: undefined });
  assert.equal(data.calls.git, 2);
  assert.deepEqual([heard[0], heard.at(-1)], ["running", "complete"]);
  const board = await other.open();
  assert.equal(board.refresh?.status, "complete");
  assert.equal(board.collectedAt, original.collectedAt);
});

test("a caller that joins a running refresh can stop waiting without stopping it", async t => {
  const { store, data } = await installation(t);
  await store.configure({ importNative: true, expectedRevision: 0 });
  const entered = deferred(),
    gate = deferred();
  data.delayGit(async () => {
    entered.resolve();
    await gate.promise;
  });
  const first = store.refresh();
  await entered.promise;
  const impatient = new AbortController();
  const joined = store.refresh(impatient.signal);
  impatient.abort();
  await assert.rejects(joined, code("refresh_cancelled"));
  gate.resolve();
  assert.equal((await first).joined, undefined, "the original refresh still completes");
});

test("joining a refresh that another process cancels fails with a clear message and keeps earlier evidence", async t => {
  const { store, data, open } = await installation(t);
  await store.configure({ paths: [repos[0].path], expectedRevision: 0 });
  const earlier = await store.refresh();
  const entered = deferred(),
    gate = deferred();
  data.delayGit(async () => {
    entered.resolve();
    await gate.promise;
  });
  const abort = new AbortController();
  const cancelled = assert.rejects(store.refresh(abort.signal), code("refresh_cancelled"));
  await entered.promise;
  const other = open();
  const joined = assert.rejects(
    other.refresh(),
    (error: unknown) =>
      code("refresh_failed")(error) &&
      /another BigBoard process did not finish\. Source refresh was cancelled/.test(
        (error as Error).message,
      ),
  );
  const waiting = new AbortController();
  const impatient = assert.rejects(
    open().refresh(waiting.signal),
    (error: unknown) =>
      code("refresh_cancelled")(error) && /Stopped waiting/.test((error as Error).message),
  );
  waiting.abort();
  await impatient;
  abort.abort();
  gate.resolve();
  await Promise.all([cancelled, joined]);
  assert.equal(data.calls.git, 2);
  assert.equal((await other.open()).collectedAt, earlier.collectedAt);
});

test("refresh fetches every clone first and names the ones it could not fetch, and fetching can be turned off", async t => {
  const { store, data } = await installation(t);
  const configured = await store.configure({ importNative: true, expectedRevision: 0 });
  assert.equal(data.calls.fetch, 0);
  data.onFetch(id => {
    assert.equal(data.calls.git, 0);
    if (id === "example/widget") data.setTip(id, "b".repeat(40), "2026-11-17T11:59:00.000Z");
    return id === "example/widget";
  });
  const messages: string[] = [];
  const refreshed = await store.refresh(undefined, progress => {
    messages.push(progress.message);
  });
  assert.equal(data.calls.fetch, 2);
  assert.deepEqual(
    [...new Set(messages)],
    ["Collecting Git history.", "Fetching default branches.", "Sources refreshed."],
  );
  assert.equal(refreshed.complete, true);
  assert.deepEqual(refreshed.notFetched, ["example/other"]);
  assert.match(refreshed.note, /1 of 2 default branches could not be fetched/);
  const board = await store.open();
  assert.deepEqual(
    board.coverage.repositories.map(repo => [
      repo.repository,
      repo.head,
      repo.fetchFailed ?? false,
      repo.fetchError ?? null,
    ]),
    [
      ["example/other", "a".repeat(40), true, FETCH_REFUSED],
      ["example/widget", "b".repeat(40), false, null],
    ],
  );
  assert.equal(board.coverage.complete, true);

  await assert.rejects(
    store.configure({ expectedRevision: configured.revision + 1, fetch: false }),
    code("configuration_conflict"),
  );
  const off = await store.configure({ expectedRevision: configured.revision, fetch: false });
  assert.deepEqual(
    [off.revision, off.fetch, off.repositories.length],
    [configured.revision + 1, false, 2],
  );
  assert.deepEqual(await store.configure({ fetch: false }), off);
  const kept = await store.read(board.boardId);
  assert.deepEqual(
    [kept.collectedAt, kept.configuration.needsRefresh, kept.totals.commits],
    [board.collectedAt, false, board.totals.commits],
  );
  assert.notEqual(kept.snapshotId, board.snapshotId);
  assert.deepEqual((await store.refresh()).notFetched, []);
  assert.equal(await store.bringUpToDate(), false);
  assert.equal(data.calls.fetch, 2);
  const narrowed = await store.configure({ paths: [repos[0].path] });
  assert.equal(narrowed.fetch, false);
  const on = await store.configure({ fetch: true });
  assert.equal("fetch" in on, false);
  data.switches.fetch = false;
  await store.refresh();
  data.switches.fetch = true;
  assert.equal(data.calls.fetch, 2);
  data.onFetch(() => true);
  assert.deepEqual((await store.refresh()).notFetched, []);
  assert.equal(data.calls.fetch, 3);
});

test("a refresh that fails for an unexpected reason says so and leaves earlier history in place", async t => {
  const { store, data } = await installation(t);
  await store.configure({ paths: [repos[0].path] });
  await store.refresh();
  const board = await store.open();
  const before = await store.read(board.boardId);
  data.setRecords([
    { ...commit(repos[0].id, 1, NOW.toISOString()), additions: 1n as unknown as number },
  ]);
  await assert.rejects(store.refresh(), code("refresh_failed"));
  const after = await store.read(board.boardId);
  assert.equal(after.refresh?.status, "failed");
  assert.equal(
    after.refresh?.message,
    "Source refresh could not finish. Check source coverage and retry.",
  );
  assert.deepEqual(
    [after.collectedAt, after.totals.commits],
    [before.collectedAt, before.totals.commits],
  );
  assert.equal(store.sources().revision, 1);
});
