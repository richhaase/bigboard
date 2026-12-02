import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BoardStore } from "../src/board-store";
import type { ConfiguredRepository } from "../src/core/sources";
import { DAY } from "../src/core/time";
import { code, commit, deferred, fixtures, installation, repos } from "./helpers/board-fixtures";
import { NOW } from "./helpers/store";
import { waitFor } from "./helpers/wait";

test("opening collects in the background only when the collection is missing or old", async t => {
  const directory = await mkdtemp(join(tmpdir(), "bigboard-auto-"));
  const data = fixtures();
  let now = NOW;
  const store = new BoardStore(directory, { ...data.dependencies, now: () => now });
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  assert.equal(store.refreshIfStale(), false);
  await store.configure({ importNative: true, expectedRevision: 0 });
  const gate = deferred();
  data.delayGit(() => gate.promise);
  assert.equal(store.refreshIfStale(), true);
  assert.equal(store.refreshIfStale(), false);
  const board = await store.open();
  assert.equal(board.refresh?.status, "running");
  gate.resolve();
  for (
    let attempt = 0;
    attempt < 200 && (await store.read(board.boardId)).refresh?.status === "running";
    attempt += 1
  )
    await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal((await store.read(board.boardId)).refresh?.status, "complete");
  data.delayGit(async () => {});
  assert.equal(store.refreshIfStale(), false);
  now = new Date(NOW.getTime() + 7 * 3_600_000);
  data.switches.autoRefresh = false;
  assert.equal(store.refreshIfStale(), false);
  data.switches.autoRefresh = true;
  assert.equal(store.refreshIfStale(), true);
  await waitFor(
    () => data.calls.git === 4,
    "the stale refresh should collect both repositories again",
  );
});

test("opening brings the collection up to date by collecting only clones whose tracking branch moved", async t => {
  const { store, data, open } = await installation(t);
  await store.configure({ importNative: true, expectedRevision: 0 });
  assert.equal(await store.bringUpToDate(), false);
  assert.equal(data.calls.probe, 0);
  const first = await store.refresh();
  const board = await store.open();
  assert.equal(await store.bringUpToDate(), false);
  assert.deepEqual([data.calls.probe, data.calls.git], [2, 2]);
  assert.equal((await store.read(board.boardId)).snapshotId, board.snapshotId);

  const added = commit("example/widget", 900, new Date(NOW.getTime() - DAY / 4).toISOString());
  const kept = Array.from({ length: 28 }, (_, day) =>
    commit("example/other", 100 + day, new Date(NOW.getTime() - (day + 0.5) * DAY).toISOString()),
  );
  data.setRecords([
    ...kept,
    added,
    commit("example/other", 901, new Date(NOW.getTime() - DAY / 4).toISOString()),
  ]);
  data.setTip("example/widget", "b".repeat(40), "2026-11-17T11:00:00.000Z");
  assert.equal(await open().bringUpToDate(), true);
  assert.equal(data.calls.git, 3);
  const current = await store.read(board.boardId);
  assert.notEqual(current.snapshotId, board.snapshotId);
  assert.notEqual(current.collectedAt, null);
  const coverage = new Map(current.coverage.repositories.map(repo => [repo.repository, repo]));
  assert.deepEqual(
    [coverage.get("example/widget")?.head, coverage.get("example/widget")?.fetchedAt],
    ["b".repeat(40), "2026-11-17T11:00:00.000Z"],
  );
  assert.equal(coverage.get("example/other")?.head, "a".repeat(40));
  const totals = new Map((current.repositories ?? []).map(repo => [repo.repository, repo.commits]));
  assert.deepEqual([totals.get("example/widget"), totals.get("example/other")], [1, 7]);
  assert.equal(current.refresh?.status, "complete");
  assert.deepEqual(current.refresh?.git, { completedRepositories: 2, totalRepositories: 2 });
  assert.equal(await store.bringUpToDate(), false);
  assert.equal(data.calls.git, 3);

  data.setTip("example/other", "a".repeat(40), "2026-11-17T11:30:00.000Z");
  assert.equal(await store.bringUpToDate(), true);
  assert.equal(data.calls.git, 3);
  const fetched = await store.read(board.boardId);
  assert.equal(
    fetched.coverage.repositories.find(repo => repo.repository === "example/other")?.fetchedAt,
    "2026-11-17T11:30:00.000Z",
  );
  assert.equal(fetched.totals.commits, current.totals.commits);

  const full = await store.refresh();
  assert.notEqual(full.collectionId, first.collectionId);
  assert.equal(data.calls.git, 5);
  assert.equal((await store.read(board.boardId)).totals.commits, 9);
});

test("opening does not wait when refreshes are manual, a refresh just failed, or the wait runs out", async t => {
  const { store, data } = await installation(t);
  await store.configure({ importNative: true, expectedRevision: 0 });
  await store.refresh();
  data.setTip("example/widget", "b".repeat(40));
  data.switches.autoRefresh = false;
  assert.equal(await store.bringUpToDate(), false);
  data.switches.autoRefresh = true;
  assert.equal(data.calls.probe, 0);
  const entered = deferred(),
    gate = deferred();
  data.delayGit(async () => {
    entered.resolve();
    await gate.promise;
  });
  assert.equal(await store.bringUpToDate(20), false);
  await entered.promise;
  const board = await store.open();
  assert.equal(board.refresh?.status, "running");
  gate.resolve();
  for (
    let attempt = 0;
    attempt < 200 && (await store.read(board.boardId)).refresh?.status === "running";
    attempt += 1
  )
    await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal((await store.read(board.boardId)).refresh?.status, "complete");
  assert.equal(data.calls.git, 3);

  data.setTip("example/other", "c".repeat(40));
  const abort = new AbortController();
  const stopped = deferred();
  data.delayGit(async () => {
    abort.abort();
    stopped.resolve();
  });
  await assert.rejects(store.refresh(abort.signal), code("refresh_cancelled"));
  const probes = data.calls.probe;
  assert.equal(await store.bringUpToDate(), false);
  assert.equal(data.calls.probe, probes);
});

test("opening fetches clones not fetched recently, collects what the fetch brought in, and records a failed fetch", async t => {
  const { store, data, open, directory } = await installation(t);
  await store.configure({ importNative: true, expectedRevision: 0 });
  data.setTip("example/widget", "a".repeat(40), "2026-11-17T11:58:00.000Z");
  data.setTip("example/other", "a".repeat(40), "2026-11-17T09:00:00.000Z");
  await store.refresh();
  const board = await store.open();
  assert.deepEqual([data.calls.fetch, data.calls.git], [2, 2]);
  assert.equal(await store.bringUpToDate(), false);
  assert.equal(data.calls.fetch, 2);

  const fetched: string[] = [];
  data.onFetch(id => {
    fetched.push(id);
    data.setTip(id, "b".repeat(40), "2026-11-17T12:00:00.000Z");
    return true;
  });
  data.setRecords([commit("example/other", 950, new Date(NOW.getTime() - DAY / 8).toISOString())]);
  assert.equal(await open().bringUpToDate(), true);
  assert.deepEqual(fetched, ["example/other"]);
  assert.equal(data.calls.git, 3);
  const current = await store.read(board.boardId);
  assert.deepEqual(
    current.coverage.repositories.map(repo => [repo.repository, repo.head, repo.fetchedAt]),
    [
      ["example/other", "b".repeat(40), "2026-11-17T12:00:00.000Z"],
      ["example/widget", "a".repeat(40), "2026-11-17T11:58:00.000Z"],
    ],
  );
  assert.equal(current.repositories?.find(repo => repo.repository === "example/other")?.commits, 1);

  const later = new BoardStore(directory, {
    ...data.dependencies,
    now: () => new Date(NOW.getTime() + 600_000),
  });
  t.after(() => later.close());
  data.onFetch(() => false);
  assert.equal(await later.bringUpToDate(), true);
  assert.equal(data.calls.fetch, 5);
  assert.equal(data.calls.git, 3);
  const failed = await later.read(board.boardId);
  assert.deepEqual(
    failed.coverage.repositories.map(repo => repo.fetchFailed),
    [true, true],
  );
  assert.equal(failed.totals.commits, current.totals.commits);
  assert.equal(await later.bringUpToDate(), false);
  assert.equal(data.calls.fetch, 5);
});

test("opening does not mark clones it had no time to fetch, and a clone that cannot be collected does not force a refresh every time", async t => {
  const { data, directory } = await installation(t);
  const extra: ConfiguredRepository[] = Array.from({ length: 8 }, (_, index) => ({
    id: `example/extra-${index}`,
    path: `/example/extra-${index}`,
    remote: "origin",
    defaultBranch: "main",
  }));
  const all = [...repos, ...extra];
  const attempted: string[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => {
    release = resolve;
  });
  let hold = false;
  const store = new BoardStore(directory, {
    ...data.dependencies,
    describeRepository: async (path: string) => all.find(repo => repo.path === path)!,
    fetchRepository: async (repository: ConfiguredRepository, signal?: AbortSignal) => {
      attempted.push(repository.id);
      if (!hold) return null;
      await Promise.race([
        held,
        new Promise<void>(resolve => signal?.addEventListener("abort", () => resolve())),
      ]);
      return "The fetch was stopped before it finished.";
    },
  });
  t.after(() => store.close());
  await store.configure({ paths: all.map(repo => repo.path) });
  await store.refresh();
  assert.equal(attempted.length, 10);
  const later = new BoardStore(directory, {
    ...data.dependencies,
    now: () => new Date(NOW.getTime() + 600_000),
    describeRepository: async (path: string) => all.find(repo => repo.path === path)!,
    fetchRepository: async (repository: ConfiguredRepository, signal?: AbortSignal) => {
      attempted.push(repository.id);
      await Promise.race([
        held,
        new Promise<void>(resolve => signal?.addEventListener("abort", () => resolve())),
      ]);
      return "The fetch was stopped before it finished.";
    },
  });
  t.after(() => later.close());
  hold = true;
  attempted.length = 0;
  await later.bringUpToDate(150);
  release();
  assert.equal(attempted.length, 6);
  const board = await later.open();
  const failed = board.coverage.repositories
    .filter(repo => repo.fetchFailed)
    .map(repo => repo.repository)
    .sort();
  assert.deepEqual(failed, [...attempted].sort());
  attempted.length = 0;
  await later.bringUpToDate(150);
  assert.deepEqual(
    [...attempted].sort(),
    all
      .map(repo => repo.id)
      .filter(id => !failed.includes(id))
      .sort(),
  );
});

test("a clone whose collection fails is not judged changed on every open", async t => {
  const { store, data } = await installation(t);
  await store.configure({ importNative: true, expectedRevision: 0 });
  data.setTip("example/widget", "a".repeat(40), "2026-11-17T11:59:00.000Z");
  data.setTip("example/other", "a".repeat(40), "2026-11-17T11:59:00.000Z");
  data.failCollection("example/other");
  await store.refresh();
  const collections = data.calls.git;
  assert.equal(await store.bringUpToDate(), true);
  assert.equal(data.calls.git, collections + 1);
  assert.equal(await store.bringUpToDate(), false);
  assert.equal(await store.bringUpToDate(), false);
  assert.equal(data.calls.git, collections + 1);
});
