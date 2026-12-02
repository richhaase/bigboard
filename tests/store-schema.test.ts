import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { BoardStore, SCHEMA_VERSION } from "../src/board-store";
import { describeError } from "../src/core/errors";
import { code, installation, repos } from "./helpers/board-fixtures";

test("empty or relative XDG values use the standard state location", () => {
  const base = process.env.XDG_STATE_HOME,
    override = process.env.BIGBOARD_STATE_DIR;
  try {
    process.env.BIGBOARD_STATE_DIR = "";
    for (const value of ["", "relative"]) {
      process.env.XDG_STATE_HOME = value;
      assert.equal(
        new BoardStore().directory,
        join(homedir(), ".local", "state", "bigboard-mcp-app"),
      );
    }
  } finally {
    if (base === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = base;
    if (override === undefined) delete process.env.BIGBOARD_STATE_DIR;
    else process.env.BIGBOARD_STATE_DIR = override;
  }
});

test("old demo boards migrate to real source scope without recreating fixture evidence", async t => {
  const { store, directory, open } = await installation(t);
  const original = await store.open();
  store.close();
  const database = new DatabaseSync(join(directory, "boards.sqlite"));
  try {
    const saved = {
      version: 1,
      boardId: original.boardId,
      revision: original.revision,
      updatedAt: original.updatedAt,
      query: { days: 7, repository: "sample/api", compare: false },
    };
    database
      .prepare("UPDATE boards SET state=? WHERE id=?")
      .run(JSON.stringify(saved), original.boardId);
    database.exec("PRAGMA user_version = 2");
  } finally {
    database.close();
  }
  const migrated = await open().read(original.boardId);
  assert.equal(migrated.revision, original.revision + 1);
  assert.equal(migrated.query.repository, "all");
  assert.equal(migrated.coverage.source, "git");
  assert.equal(migrated.totals.commits, 0);
  assert.equal(migrated.collectedAt, null);
});

test("the store records its schema version and a copy that is too old stops without changing it", async t => {
  const { directory, store, open } = await installation(t);
  await store.configure({ paths: [repos[0].path], expectedRevision: 0 });
  assert.equal(store.schemaVersion(), SCHEMA_VERSION);
  store.close();
  const database = new DatabaseSync(join(directory, "boards.sqlite"));
  t.after(() => database.close());
  database.exec("PRAGMA user_version = 0");
  assert.equal(open().sources().revision, 1);
  assert.equal(Number(database.prepare("PRAGMA user_version").get()!.user_version), SCHEMA_VERSION);
  database.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
  const before = database.prepare("SELECT revision,generation,configuration FROM workspace").get();
  const older = open();
  for (const attempt of [
    () => older.sources(),
    () => older.refresh(),
    () => older.open(),
    () => older.digest(),
  ]) {
    await assert.rejects(
      async () => attempt(),
      (error: unknown) =>
        code("store_version")(error) &&
        /newer BigBoard.*Update this copy/.test((error as Error).message),
    );
  }
  assert.deepEqual(
    database.prepare("SELECT revision,generation,configuration FROM workspace").get(),
    before,
  );
  assert.equal(
    Number(database.prepare("PRAGMA user_version").get()!.user_version),
    SCHEMA_VERSION + 1,
  );
});

test("a store another process is writing is reported as busy instead of as a source problem", async t => {
  const { directory, store, open } = await installation(t);
  await store.configure({ paths: [repos[0].path], expectedRevision: 0 });
  const writer = new DatabaseSync(join(directory, "boards.sqlite"));
  t.after(() => writer.close());
  writer.exec("BEGIN EXCLUSIVE");
  for (const attempt of [() => store.sources(), () => open().sources(), () => store.refresh()]) {
    let failure: unknown;
    try {
      await attempt();
    } catch (error) {
      failure = error;
    }
    assert.equal(describeError(failure).code, "store_busy");
    assert.match(describeError(failure).message, /Another BigBoard process is writing/);
  }
  writer.exec("ROLLBACK");
  assert.equal(store.sources().revision, 1);
  assert.equal((await store.refresh()).complete, true);
});

test("a store written by an earlier schema keeps its data and is stamped with the current one", async t => {
  const { store, data, open, directory } = await installation(t);
  await store.configure({ importNative: true, expectedRevision: 0 });
  data.setTip("example/widget", "a".repeat(40), "2026-11-17T11:59:00.000Z");
  data.setTip("example/other", "a".repeat(40), "2026-11-17T11:59:00.000Z");
  await store.refresh();
  const board = await store.open();
  store.close();
  const database = new DatabaseSync(join(directory, "boards.sqlite"));
  const row = database.prepare("SELECT configuration,collection FROM workspace WHERE id=1").get()!;
  const configuration = JSON.parse(String(row.configuration));
  const collection = JSON.parse(String(row.collection));
  delete configuration.fetch;
  const { configurationRevision, collectedAt, ...rest } = collection;
  const earlier = {
    ...rest,
    configRevision: configurationRevision,
    generatedAt: collectedAt,
    git: collection.git.map(({ head, fetchFailed: _, ...git }: Record<string, unknown>) => ({
      ...git,
      revision: head,
    })),
  };
  database
    .prepare("UPDATE workspace SET configuration=?,collection=? WHERE id=1")
    .run(JSON.stringify(configuration), JSON.stringify(earlier));
  database
    .prepare(
      "INSERT OR REPLACE INTO refresh_progress (slot,run_id,configuration_revision,verification,state) VALUES (1,'old',1,0,?)",
    )
    .run(JSON.stringify({ github: { completedRepositories: 0 } }));
  database.exec("PRAGMA user_version = 1");
  database.close();

  const upgraded = open();
  assert.equal(upgraded.schemaVersion(), SCHEMA_VERSION);
  const migrated = new DatabaseSync(join(directory, "boards.sqlite"), { readOnly: true });
  t.after(() => migrated.close());
  assert.equal(
    migrated.prepare("SELECT count(*) AS rows FROM refresh_progress").get()?.rows,
    0,
    "progress rows from an earlier schema are cleared",
  );
  assert.equal("fetch" in upgraded.sources(), false);
  const read = await upgraded.read(board.boardId);
  assert.deepEqual(
    [read.snapshotId, read.totals.commits, read.collectedAt],
    [board.snapshotId, board.totals.commits, board.collectedAt],
  );
  assert.deepEqual(
    read.coverage.repositories.map(repo => repo.fetchFailed ?? false),
    [false, false],
  );
  assert.equal(await upgraded.bringUpToDate(), false);
  data.onFetch(id => id === "example/widget");
  const refreshed = await upgraded.refresh();
  assert.deepEqual(refreshed.notFetched, ["example/other"]);
  const off = await upgraded.configure({ fetch: false });
  assert.equal(off.fetch, false);
});

test("unreadable saved settings are named as such and replaced by configuring again", async t => {
  const { store, open, directory } = await installation(t);
  await store.configure({ importNative: true, expectedRevision: 0 });
  await store.refresh();
  const board = await store.open();
  store.close();
  const database = new DatabaseSync(join(directory, "boards.sqlite"));
  database.prepare("UPDATE workspace SET configuration=? WHERE id=1").run('{"revision":"one"}');
  database.close();

  const damaged = open();
  assert.throws(() => damaged.sources(), code("configuration_unreadable"));
  assert.throws(() => damaged.read(board.boardId), code("configuration_unreadable"));
  await assert.rejects(damaged.refresh(), code("configuration_unreadable"));
  const replaced = await damaged.configure({ paths: [repos[0].path] });
  assert.deepEqual(
    [replaced.revision, replaced.repositories.map(repo => repo.id)],
    [2, ["example/widget"]],
  );
  assert.equal((await damaged.read(board.boardId)).collectedAt, null);
  assert.equal((await damaged.refresh()).complete, true);
});

test("unreadable collected history is named as such and rebuilt by a refresh", async t => {
  const { store, open, directory } = await installation(t);
  await store.configure({ importNative: true, expectedRevision: 0 });
  await store.refresh();
  const board = await store.open();
  store.close();
  const database = new DatabaseSync(join(directory, "boards.sqlite"));
  for (const damage of [
    '{"id":1}',
    "not json",
    '{"id":"c","configurationRevision":1,"collectedAt":"x","since":"x","until":"x","git":[{"records":[{}]}]}',
  ]) {
    database.prepare("UPDATE workspace SET collection=? WHERE id=1").run(damage);
    const damaged = open();
    assert.throws(() => damaged.read(board.boardId), code("collection_unreadable"), damage);
    assert.equal(damaged.sources().repositories.length, 2);
    damaged.close();
  }
  database.close();
  const rebuilt = open();
  assert.equal((await rebuilt.refresh()).complete, true);
  assert.notEqual((await rebuilt.read(board.boardId)).collectedAt, null);
});
