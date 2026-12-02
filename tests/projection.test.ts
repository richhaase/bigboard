import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { PanelWorkspace } from "../src/core/collection";
import { BoardError } from "../src/core/errors";
import {
  generationOfSnapshot,
  projectCoverage,
  projectPeople,
  projectSnapshot,
  requireConfigured,
  snapshotIdFor,
} from "../src/core/projection";
import { withDefaults } from "../src/sources/dependencies";
import { SourceSettings } from "../src/sources/settings";
import { Boards } from "../src/store/boards";
import { StoreDatabase } from "../src/store/database";
import { stateDirectory } from "../src/store/paths";
import { collectedStore, NOW, REPOSITORIES, sampleRecords } from "./helpers/store";

const code = (expected: string) => (error: unknown) =>
  error instanceof BoardError && error.code === expected;
const board = { boardId: "b", revision: 1, updatedAt: NOW.toISOString() };
const query = { days: 7 as const, repository: "all", compare: true };
const configuration = {
  revision: 1,
  repositories: REPOSITORIES.map(({ id, remote, defaultBranch }) => ({
    id,
    remote,
    defaultBranch,
  })),
};

test("snapshot IDs encode and decode the generation in one place", () => {
  assert.equal(generationOfSnapshot(snapshotIdFor("board", 3, 17)), 17);
});

test("repository filters must name a configured repository", () => {
  requireConfigured(REPOSITORIES, "all");
  requireConfigured(REPOSITORIES, REPOSITORIES[0].id);
  assert.throws(
    () => requireConfigured(REPOSITORIES, "example/missing", "Pick one in this board."),
    (error: unknown) =>
      code("repository_not_configured")(error) && /this board/.test(String(error)),
  );
});

test("the coverage note says what to do before anything is configured or collected", () => {
  const empty: PanelWorkspace & { refresh: null } = {
    generation: 0,
    configuration: { revision: 0, repositories: [] },
    collection: null,
    refresh: null,
  };
  assert.match(projectSnapshot({ ...board, query }, empty).coverage.note, /^Configure local clone/);
  const uncollected = { ...empty, configuration };
  const snapshot = projectSnapshot({ ...board, query }, uncollected);
  assert.equal(snapshot.coverage.note, "Refresh sources to collect Git history.");
  assert.deepEqual(
    projectCoverage(configuration.repositories, null).map(item => [item.repository, item.ref]),
    REPOSITORIES.map(repo => [repo.id, `refs/remotes/${repo.remote}/${repo.defaultBranch}`]),
  );
});

test("people pages refuse a stale snapshot, a forged cursor, or an unknown sort", async t => {
  const store = await collectedStore(t);
  const workspace = { ...store.panelWorkspace(), refresh: null };
  const snapshot = projectSnapshot({ ...board, query }, workspace);
  assert.ok(projectPeople(snapshot, workspace, snapshot.snapshotId).people.length > 0);
  assert.throws(() => projectPeople(snapshot, workspace, "git:old"), code("stale_snapshot"));
  assert.throws(
    () => projectPeople(snapshot, workspace, snapshot.snapshotId, { cursor: "!!" }),
    code("invalid_cursor"),
  );
  assert.throws(
    () =>
      projectPeople(snapshot, workspace, snapshot.snapshotId, {
        sort: "files" as unknown as "lines",
      }),
    code("invalid_query"),
  );
});

test("source settings reject mixed selection modes and unknown removals", async t => {
  const directory = await mkdtemp(join(tmpdir(), "bigboard-settings-"));
  const database = new StoreDatabase(directory, { now: () => NOW, timezone: () => "UTC" });
  t.after(async () => {
    database.close();
    await rm(directory, { recursive: true, force: true });
  });
  const settings = new SourceSettings(database, new Boards(database, { now: () => NOW }), {
    describeRepository: async path =>
      REPOSITORIES.find(repo => repo.path === path) ?? REPOSITORIES[0],
    importNativeSources: async () => REPOSITORIES,
    discoverRepositories: async () => REPOSITORIES,
  });
  const configured = await settings.configure({ paths: [REPOSITORIES[0].path] });
  assert.deepEqual(
    configured.repositories.map(repo => repo.id),
    [REPOSITORIES[0].id],
  );
  await assert.rejects(
    settings.configure({ paths: [], add: [REPOSITORIES[1].path] }),
    code("invalid_sources"),
  );
  await assert.rejects(
    settings.configure({ remove: ["example/missing"] }),
    code("invalid_sources"),
  );
  await assert.rejects(
    settings.configure({ expectedRevision: 0, fetch: false }),
    code("configuration_conflict"),
  );
  database.connection().prepare("UPDATE workspace SET collection=? WHERE id=1").run("{");
  const off = await settings.configure({ fetch: false });
  assert.equal(off.fetch, false);
  assert.equal(off.repositories.length, 1, "turning fetching off keeps the selection");
  assert.equal(database.collectionOrNull(), null, "an unreadable collection is dropped, not fatal");
  const found = await settings.discover(["/private/clones"]);
  assert.deepEqual(
    found.repositories.map(repo => [repo.id, repo.configured]),
    [
      [REPOSITORIES[0].id, true],
      [REPOSITORIES[1].id, false],
    ],
  );
});

test("the state directory and default switches follow the environment", () => {
  const saved = { ...process.env };
  try {
    process.env.BIGBOARD_STATE_DIR = "/tmp/bigboard-explicit";
    assert.equal(stateDirectory(), "/tmp/bigboard-explicit");
    process.env.BIGBOARD_STATE_DIR = "relative/state";
    process.env.XDG_STATE_HOME = "/tmp/xdg-state";
    assert.equal(
      stateDirectory(),
      "/tmp/xdg-state/bigboard-mcp-app",
      "a relative override is ignored",
    );
    delete process.env.BIGBOARD_STATE_DIR;
    process.env.XDG_STATE_HOME = "/tmp/xdg-state";
    assert.equal(stateDirectory(), "/tmp/xdg-state/bigboard-mcp-app");
    process.env.XDG_STATE_HOME = "relative";
    assert.equal(stateDirectory(), join(homedir(), ".local", "state", "bigboard-mcp-app"));
    const deps = withDefaults({});
    process.env.BIGBOARD_FETCH = "0";
    process.env.BIGBOARD_AUTO_REFRESH = "0";
    assert.deepEqual([deps.fetchEnabled(), deps.autoRefresh()], [false, false]);
    delete process.env.BIGBOARD_FETCH;
    delete process.env.BIGBOARD_AUTO_REFRESH;
    assert.deepEqual([deps.fetchEnabled(), deps.autoRefresh()], [true, true]);
  } finally {
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
  }
});

test("every contributor People lists can be selected for evidence, however long the email", async t => {
  const email = `${"a".repeat(7000)}@example.invalid`;
  const store = await collectedStore(t, {
    collectGitHistory: async repository => ({
      repository,
      head: "a".repeat(40),
      ref: "refs/remotes/origin/main",
      shallow: false,
      partial: false,
      complete: true,
      linesComplete: true,
      records: sampleRecords(repository.id, repository.id === REPOSITORIES[0].id ? 0 : 500, 2).map(
        (record, index) => (index === 0 ? { ...record, email } : record),
      ),
      error: null,
    }),
  });
  const board = store.open();
  const long = store.people(board.boardId, board.snapshotId).people.find(p => p.identity === email);
  assert.ok(long && long.id.length > 8192, "the fixture should produce a very long contributor id");
  const evidence = store.evidence(board.boardId, board.snapshotId, { personId: long.id });
  assert.ok(evidence.records.length > 0, "the listed contributor's evidence is returned");
});
