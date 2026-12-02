import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { BoardError } from "../src/core/errors";
import {
  embedPanelData,
  PANEL_DATA_CLOSE,
  PANEL_DATA_OPEN,
  panelDataFromHtml,
  parsePanelData,
} from "../src/core/panel-data";
import type { RefreshProgress } from "../src/core/refresh";
import type { ConfiguredRepository } from "../src/core/sources";
import { Fetcher } from "../src/refresh/fetch";
import { ProgressReporter } from "../src/refresh/progress";
import { mapLimited } from "../src/sources/pool";
import { Boards } from "../src/store/boards";
import { StoreDatabase } from "../src/store/database";
import { readBoard, readCollection, readConfiguration, readProgress } from "../src/store/schemas";
import { collectedStore, NOW, REPOSITORIES, sampleRecords } from "./helpers/store";

const clock = { now: () => NOW };
const code = (expected: string) => (error: unknown) =>
  error instanceof BoardError && error.code === expected;

async function database(t: TestContext): Promise<StoreDatabase> {
  const directory = await mkdtemp(join(tmpdir(), "bigboard-units-"));
  const store = new StoreDatabase(directory, { ...clock, timezone: () => "UTC" });
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  return store;
}

function collectionText(records: unknown[]): string {
  return JSON.stringify({
    id: "collection",
    configurationRevision: 1,
    collectedAt: NOW.toISOString(),
    since: "2026-06-01T00:00:00.000Z",
    until: NOW.toISOString(),
    git: [
      {
        repository: REPOSITORIES[0],
        head: "a".repeat(40),
        ref: "refs/remotes/origin/main",
        shallow: false,
        partial: false,
        complete: true,
        linesComplete: true,
        records,
        error: null,
      },
    ],
  });
}

test("stored JSON that does not match its schema raises a named, recoverable error", () => {
  assert.throws(() => readConfiguration("{"), code("configuration_unreadable"));
  assert.throws(() => readBoard(JSON.stringify({ version: 3 })), code("board_unreadable"));
  assert.throws(() => readCollection(JSON.stringify({ id: 1 })), code("collection_unreadable"));
  const records = sampleRecords(REPOSITORIES[0].id, 0, 2);
  assert.equal(readCollection(collectionText(records)).git[0].records.length, 2);
  const { sha: _, ...missingSha } = records[0];
  assert.throws(
    () => readCollection(collectionText([missingSha])),
    code("collection_unreadable"),
    "a stored record without a sha must not pass as an ActivityRecord",
  );
});

test("progress rows are transient: unreadable rows read as no progress", () => {
  const progress: RefreshProgress = {
    id: "run",
    status: "running",
    startedAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
    finishedAt: null,
    git: { completedRepositories: 1, totalRepositories: 2 },
    message: "Collecting Git history.",
  };
  assert.deepEqual(readProgress(JSON.stringify(progress)), progress);
  assert.equal(readProgress("not json"), null);
});

test("saved boards detect stale writers and drop filters for removed repositories", async t => {
  const store = await database(t);
  const boards = new Boards(store, clock);
  const created = boards.create();
  const filtered = boards.save(created, { ...created.query, repository: REPOSITORIES[1].id });
  assert.throws(
    () => boards.save(created, created.query),
    code("revision_conflict"),
    "a writer holding an old revision must be refused",
  );
  store
    .connection()
    .prepare("INSERT INTO boards (id,revision,state) VALUES (?,?,?)")
    .run("unreadable", 1, "{");
  store.transaction("IMMEDIATE", () => boards.showAllWhereRemoved(new Set([REPOSITORIES[0].id])));
  const reset = boards.load(filtered.boardId);
  assert.equal(reset.query.repository, "all");
  assert.equal(reset.revision, filtered.revision + 1);
  const untouched = store
    .connection()
    .prepare("SELECT state FROM boards WHERE id=?")
    .get("unreadable");
  assert.equal(untouched?.state, "{", "an unreadable row is skipped, not rewritten");
});

test("the fetcher honours both off switches and records failed and skipped clones", async () => {
  let enabled = true;
  const outcomes = new Map([
    [REPOSITORIES[0].id, null],
    [REPOSITORIES[1].id, "Git did not finish in time."],
  ]);
  const fetcher = new Fetcher({
    ...clock,
    fetchEnabled: () => enabled,
    fetchRepository: async (repository: ConfiguredRepository) =>
      outcomes.get(repository.id) ?? null,
  });
  const configuration = { revision: 1, repositories: REPOSITORIES };
  assert.equal(fetcher.enabled(configuration), true);
  assert.equal(fetcher.enabled({ ...configuration, fetch: false }), false);
  enabled = false;
  assert.equal(fetcher.enabled(configuration), false);
  const outcome = await fetcher.fetchAll(REPOSITORIES, new AbortController().signal);
  assert.deepEqual([...outcome.failed], [[REPOSITORIES[1].id, "Git did not finish in time."]]);
  assert.equal(outcome.skipped.size, 0);
  assert.equal(fetcher.lastAttempt(REPOSITORIES[0].id), NOW.getTime());
  const aborted = new AbortController();
  aborted.abort();
  const skipped = await fetcher.fetchAll(REPOSITORIES, aborted.signal);
  assert.deepEqual([...skipped.skipped].sort(), REPOSITORIES.map(repo => repo.id).sort());
});

test("the progress reporter counts reused clones once and stops counting after it finishes", async t => {
  const store = await database(t);
  const heard: RefreshProgress[] = [];
  const reporter = new ProgressReporter(
    store,
    clock,
    new Set([(progress: RefreshProgress) => heard.push(progress)]),
    NOW.toISOString(),
    3,
  );
  reporter.reused(0);
  assert.equal(heard.length, 0, "reusing nothing publishes nothing");
  reporter.reused(2);
  reporter.repositoryDone();
  assert.equal(reporter.progress.git.completedRepositories, 3);
  reporter.finish("complete", "Done.");
  reporter.repositoryDone();
  assert.equal(reporter.progress.git.completedRepositories, 3);
  assert.deepEqual(
    heard.map(progress => progress.git.completedRepositories),
    [2, 3, 3],
  );
  assert.equal(heard.at(-1)?.status, "complete");
});

test("embedded panel data with a malformed commit record is rejected as a whole", async t => {
  const store = await collectedStore(t);
  const page = embedPanelData(`${PANEL_DATA_OPEN}${PANEL_DATA_CLOSE}`, store.panelWorkspace());
  const data = panelDataFromHtml(page);
  assert.ok(data?.collection?.git[0].records.length, "well-formed data should unpack");
  const raw = JSON.parse(page.slice(PANEL_DATA_OPEN.length, page.indexOf(PANEL_DATA_CLOSE)));
  raw.collection.git[0].records[0][4] = "lots";
  assert.equal(parsePanelData(JSON.stringify(raw)), null, "a non-numeric line count is refused");
  raw.collection.git[0].records[0][4] = -5;
  assert.equal(parsePanelData(JSON.stringify(raw)), null, "a negative line count is refused");
  raw.collection.git[0].records[0][4] = 2.5;
  assert.equal(parsePanelData(JSON.stringify(raw)), null, "a fractional line count is refused");
  raw.collection.git[0].records[0][4] = 1;
  raw.collection.git[0].records[0][3] = 999;
  assert.equal(parsePanelData(JSON.stringify(raw)), null, "an unknown person index is refused");
  raw.collection.git[0].records[0][3] = 0.5;
  assert.equal(parsePanelData(JSON.stringify(raw)), null, "a fractional person index is refused");
  raw.collection.git[0].records[0][3] = 0;
  raw.people[0] = ["Contributor 0", 42];
  assert.equal(parsePanelData(JSON.stringify(raw)), null, "a numeric email is refused");
});

test("the worker pool stops taking items after the first failure", async () => {
  const started: number[] = [];
  const items = [0, 1, 2, 3, 4, 5, 6, 7];
  await assert.rejects(
    mapLimited(items, 4, async item => {
      started.push(item);
      await new Promise(resolve => setImmediate(resolve));
      if (item === 1) throw new Error("inspection failed");
      await new Promise(resolve => setImmediate(resolve));
      return item;
    }),
    /inspection failed/,
  );
  await new Promise(resolve => setImmediate(() => setImmediate(resolve)));
  assert.deepEqual(
    started.sort((a, b) => a - b),
    [0, 1, 2, 3],
    "no queued item may start once one has failed",
  );
  assert.deepEqual(await mapLimited(items, 3, async item => item * 2), [0, 2, 4, 6, 8, 10, 12, 14]);
});
