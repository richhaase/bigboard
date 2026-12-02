import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { BoardStore, SCHEMA_VERSION } from "../src/board-store";
import { BoardError, describeError } from "../src/core/errors";
import type {
  ActivityRecord,
  ConfiguredRepository,
  GitCollectionResult,
  RefreshProgress,
} from "../src/core/shared";
import { DAY } from "../src/core/time";
import { digestText } from "../src/mcp/agent-text";
import { NOW } from "./helpers/store";
import { waitFor } from "./helpers/wait";

const FETCH_REFUSED = "Git reported: fatal: Could not read from remote repository.";

const repos: ConfiguredRepository[] = [
  { id: "example/widget", path: "/example/widget", remote: "origin", defaultBranch: "main" },
  { id: "example/other", path: "/example/other", remote: "origin", defaultBranch: "main" },
];
const code = (expected: string) => (error: unknown) =>
  error instanceof BoardError && error.code === expected;
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => {
    resolve = done;
  });
  return { promise, resolve };
}

function commit(repository: string, index: number, timestamp: string): ActivityRecord {
  const sha = (index + 1).toString(16).padStart(40, "0");
  return {
    id: `${repository}@${sha}`,
    repository,
    sha,
    timestamp,
    subject: `Change ${index}`,
    contributor: "Contributor A",
    email: "a@example.invalid",
    additions: 10,
    deletions: 2,
    files: [{ path: "source.txt", additions: 10, deletions: 2 }],
    url: `https://github.com/${repository}/commit/${sha}`,
  };
}
function fixtures() {
  let records = repos.flatMap((repo, repoIndex) =>
    Array.from({ length: 28 }, (_, day) =>
      commit(
        repo.id,
        repoIndex * 100 + day,
        new Date(NOW.getTime() - (day + 0.5) * DAY).toISOString(),
      ),
    ),
  );
  const calls = { describe: 0, native: 0, git: 0, probe: 0, fetch: 0 };
  let onFetch: (id: string) => boolean = () => true;
  const broken = new Set<string>();
  const tips = new Map<string, { head: string | null; fetchedAt: string | null }>();
  const tip = (id: string) => tips.get(id) ?? { head: "a".repeat(40), fetchedAt: null };
  let beforeGit: (() => Promise<void>) | undefined;
  const switches = { autoRefresh: true, fetch: true };
  const dependencies = {
    now: () => NOW,
    autoRefresh: () => switches.autoRefresh,
    fetchEnabled: () => switches.fetch,
    describeRepository: async (path: string) => {
      calls.describe += 1;
      return repos.find(repo => repo.path === path)!;
    },
    importNativeSources: async () => {
      calls.native += 1;
      return [...repos, repos[0]];
    },
    collectGitHistory: async (
      repository: ConfiguredRepository,
      options: { since: string; until: string },
    ): Promise<GitCollectionResult> => {
      calls.git += 1;
      assert.equal(Date.parse(options.until) - Date.parse(options.since), 180 * DAY);
      await beforeGit?.();
      if (broken.has(repository.id))
        return {
          repository,
          head: null,
          fetchedAt: null,
          ref: `refs/remotes/origin/${repository.defaultBranch}`,
          shallow: false,
          partial: false,
          complete: false,
          linesComplete: false,
          records: [],
          error:
            "The clone's GitHub identity changed. Reconfigure the source before collecting it.",
        };
      const selected = records.filter(record => record.repository === repository.id);
      return {
        repository,
        head: tip(repository.id).head,
        fetchedAt: tip(repository.id).fetchedAt,
        ref: `refs/remotes/origin/${repository.defaultBranch}`,
        shallow: false,
        partial: false,
        complete: true,
        linesComplete: selected.every(
          record => record.additions !== null && record.deletions !== null,
        ),
        records: selected,
        error: null,
      };
    },
    probeRepository: async (repository: ConfiguredRepository) => {
      calls.probe += 1;
      return tip(repository.id);
    },
    fetchRepository: async (repository: ConfiguredRepository) => {
      calls.fetch += 1;
      return onFetch(repository.id) ? null : FETCH_REFUSED;
    },
  };
  return {
    dependencies,
    calls,
    switches,
    setTip: (id: string, revision: string | null, fetchedAt: string | null = null) => {
      tips.set(id, { head: revision, fetchedAt });
    },
    onFetch: (value: (id: string) => boolean) => {
      onFetch = value;
    },
    failCollection: (id: string) => {
      broken.add(id);
    },
    setRecords: (value: ActivityRecord[]) => {
      records = value;
    },
    delayGit: (value: () => Promise<void>) => {
      beforeGit = value;
    },
  };
}
async function installation(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "bigboard-core-"));
  const data = fixtures();
  const stores: BoardStore[] = [];
  const open = () => {
    const store = new BoardStore(directory, data.dependencies);
    stores.push(store);
    return store;
  };
  t.after(async () => {
    for (const store of stores) store.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { directory, data, open, store: open() };
}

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

test("source settings use independent revisions and reads or viewing filters never collect", async t => {
  const { store, data, open } = await installation(t);
  const board = await store.open();
  assert.equal(board.collectedAt, null);
  assert.equal(board.configuration.needsRefresh, true);
  assert.equal(board.coverage.complete, false);
  await assert.rejects(store.refresh(), code("sources_required"));
  const configured = await store.configure({ importNative: true, expectedRevision: 0 });
  assert.equal(configured.repositories.length, 2);
  assert.equal(data.calls.native, 1);
  await assert.rejects(
    open().configure({ paths: [repos[0].path], expectedRevision: 0 }),
    code("configuration_conflict"),
  );
  const changed = await store.update(board.boardId, board.revision, {
    repository: repos[0].id,
    compare: true,
  });
  await store.read(changed.boardId);
  assert.equal(data.calls.git, 0);
  assert.equal(store.sources().repositories.length, 2);
  assert.throws(
    () => store.update(changed.boardId, changed.revision, { repository: "example/missing" }),
    code("repository_not_configured"),
  );
  await assert.rejects(
    store.configure({ paths: [], importNative: true, expectedRevision: configured.revision }),
    code("invalid_sources"),
  );
});

test("refresh supplies real records, exact half-open dates, comparison, and independent repository filters", async t => {
  const { store, data } = await installation(t);
  const boundary = "2026-11-11T00:00:00.000Z";
  data.setRecords([
    commit(repos[0].id, 1, boundary),
    commit(repos[0].id, 2, "2026-11-10T11:59:59.999Z"),
    commit(repos[0].id, 3, NOW.toISOString()),
    commit(repos[0].id, 4, "2026-11-10T12:00:00.000Z"),
  ]);
  await store.configure({ paths: [repos[0].path], expectedRevision: 0 });
  const opened = await store.open();
  await store.refresh();
  const board = await store.update(opened.boardId, opened.revision, { compare: true });
  assert.equal(board.scope.since, boundary);
  assert.equal(board.scope.until, NOW.toISOString());
  assert.equal(board.coverage.source, "git");
  assert.equal(board.coverage.complete, true);
  assert.equal(board.totals.commits, 1);
  assert.equal(board.totals.previousCommits, 1);
  const evidence = await store.evidence(board.boardId, board.snapshotId, {
    bucketStart: board.buckets[0].start,
  });
  assert.equal(evidence.records.length, 1);
  assert.equal(evidence.records[0].timestamp, boundary);
});

test("refresh invalidates old selection snapshots while filters remain independent", async t => {
  const { store, data } = await installation(t);
  await store.configure({ importNative: true, expectedRevision: 0 });
  await store.refresh();
  const first = await store.open(),
    second = await store.open();
  const changed = await store.update(first.boardId, first.revision, {
    repository: repos[0].id,
    days: 14,
    compare: true,
  });
  assert.deepEqual((await store.read(second.boardId)).query, second.query);
  const calls = { ...data.calls };
  await store.read(first.boardId);
  await store.evidence(first.boardId, changed.snapshotId);
  assert.deepEqual(data.calls, calls);
  assert.equal(changed.totals.commits, 14);
  assert.equal(changed.totals.previousCommits, 14);
  await store.refresh();
  const latest = await store.read(first.boardId);
  assert.equal(latest.revision, changed.revision);
  assert.notEqual(latest.snapshotId, changed.snapshotId);
  assert.throws(() => store.evidence(first.boardId, changed.snapshotId), code("stale_snapshot"));
});

test("restarted stores preserve Git evidence, snapshots and board queries", async t => {
  const { store, open } = await installation(t);
  await store.configure({ importNative: true, expectedRevision: 0 });
  await store.refresh();
  const initial = await store.open();
  const changed = await store.update(initial.boardId, initial.revision, {
    repository: repos[0].id,
    days: 14,
  });
  store.close();
  const restarted = open();
  const recovered = await restarted.open(initial.boardId);
  assert.deepEqual(recovered.query, changed.query);
  assert.equal(recovered.revision, changed.revision);
  assert.equal(recovered.totals.commits, changed.totals.commits);
  assert.equal(recovered.snapshotId, changed.snapshotId);
  assert.equal(recovered.configuration.needsRefresh, false);
  assert.deepEqual(recovered.coverage, changed.coverage);
});

test("unknown line evidence remains a lower bound with explicit coverage gaps", async t => {
  const { store, data } = await installation(t);
  data.setRecords([
    {
      ...commit(repos[0].id, 1, "2026-11-16T12:00:00.000Z"),
      additions: null,
      deletions: null,
      files: [],
    },
  ]);
  await store.configure({ paths: [repos[0].path], expectedRevision: 0 });
  await store.refresh();
  const board = await store.open();
  assert.equal(board.totals.commits, 1);
  assert.equal(board.totals.unknownLineCommits, 1);
  assert.equal(board.totals.additions, 0);
  assert.equal(board.coverage.complete, false);
  assert.equal(board.coverage.repositories[0].linesComplete, false);
});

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

test("paged evidence is complete, stable, and scoped to its snapshot", async t => {
  const { store, data } = await installation(t);
  data.setRecords(
    Array.from({ length: 123 }, (_, index) =>
      commit(repos[0].id, index, new Date(NOW.getTime() - 3_600_000 - index * 1000).toISOString()),
    ),
  );
  await store.configure({ paths: [repos[0].path], expectedRevision: 0 });
  await store.refresh();
  const board = await store.open();
  const records: string[] = [];
  const preview = await store.evidence(board.boardId, board.snapshotId);
  assert.ok(preview.nextCursor);
  const selected = board.buckets.at(-1)!;
  assert.throws(
    () =>
      store.evidence(board.boardId, board.snapshotId, {
        bucketStart: selected.start,
        cursor: preview.nextCursor!,
      }),
    code("invalid_cursor"),
  );
  const contributors = await store.people(board.boardId, board.snapshotId);
  assert.throws(
    () =>
      store.evidence(board.boardId, board.snapshotId, {
        cursor: preview.nextCursor!,
        personId: contributors.people[0].id,
      }),
    code("invalid_cursor"),
  );
  let cursor: string | undefined;
  do {
    const page = await store.evidence(board.boardId, board.snapshotId, { cursor: cursor });
    assert.ok(page.records.length <= 25);
    records.push(...page.records.map(record => record.id));
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  assert.equal(records.length, 123);
  assert.equal(new Set(records).size, 123);
  assert.throws(
    () => store.evidence(board.boardId, board.snapshotId, { cursor: "wrong" }),
    code("invalid_cursor"),
  );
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

test("independent SQLite stores enforce board CAS and reset removed repository filters", async t => {
  const { store, open } = await installation(t);
  await store.configure({ importNative: true, expectedRevision: 0 });
  const initial = await store.open();
  const another = open();
  const succeeded = (update: () => unknown) => {
    try {
      update();
      return true;
    } catch {
      return false;
    }
  };
  const outcomes = [
    succeeded(() => store.update(initial.boardId, initial.revision, { repository: repos[0].id })),
    succeeded(() => another.update(initial.boardId, initial.revision, { repository: repos[1].id })),
  ];
  assert.deepEqual(outcomes, [true, false], "only the first writer's revision should win");
  const current = await store.read(initial.boardId);
  await store.configure({ paths: [], expectedRevision: store.sources().revision });
  const removed = await store.read(initial.boardId);
  assert.equal(removed.query.repository, "all");
  assert.equal(removed.revision, current.revision + 1);
});

test("People groups commits by mailmapped email within the date and repository scope", async t => {
  const { store, data } = await installation(t);
  const since = "2026-11-11T00:00:00.000Z";
  data.setRecords([
    { ...commit(repos[0].id, 1, since), contributor: "Same Name", email: "first@example.invalid" },
    {
      ...commit(repos[1].id, 2, "2026-11-16T10:00:00.000Z"),
      contributor: "New Name",
      email: "first@example.invalid",
      additions: null,
      deletions: null,
    },
    {
      ...commit(repos[0].id, 3, "2026-11-16T09:00:00.000Z"),
      contributor: "Same Name",
      email: "other@example.invalid",
    },
    {
      ...commit(repos[0].id, 4, new Date(Date.parse(since) - 1).toISOString()),
      email: "prior@example.invalid",
    },
    { ...commit(repos[0].id, 5, NOW.toISOString()), email: "future@example.invalid" },
    { ...commit(repos[0].id, 6, "2026-11-15T09:00:00.000Z"), contributor: "Same Name", email: "" },
    { ...commit(repos[0].id, 7, "2026-11-14T09:00:00.000Z"), contributor: "Same Name", email: "" },
  ]);
  await store.configure({ importNative: true, expectedRevision: 0 });
  await store.refresh();
  const board = await store.open();
  const git = await store.people(board.boardId, board.snapshotId);
  assert.equal(git.totalPeople, 4);
  const first = git.people.find(person => person.identity === "first@example.invalid")!;
  assert.equal(first.name, "New Name");
  assert.equal(first.commits, 2);
  assert.equal(first.additions, 10);
  assert.equal(first.deletions, 2);
  assert.equal(first.unknownLineCommits, 1);
  assert.deepEqual(first.repositories, [repos[1].id, repos[0].id]);
  assert.equal(git.people.filter(person => person.identity === "Email unavailable").length, 2);
  const commits = await store.evidence(board.boardId, board.snapshotId, { personId: first.id });
  assert.equal(commits.selectedPersonId, first.id);
  assert.equal(commits.records.length, 2);
  assert.ok(commits.records.every(record => record.email === first.identity));
  assert.throws(
    () => store.evidence(board.boardId, board.snapshotId, { personId: "git:unavailable" }),
    code("selection_not_found"),
  );
  const narrowed = await store.update(board.boardId, board.revision, { repository: repos[0].id });
  const narrowedGit = await store.people(narrowed.boardId, narrowed.snapshotId);
  assert.equal(narrowedGit.people.find(person => person.id === first.id)?.commits, 1);
});

test("People pages after aggregation and binds cursors to the endpoint and snapshot", async t => {
  const { store, data, open } = await installation(t);
  data.setRecords(
    Array.from({ length: 31 }, (_, index) => ({
      ...commit(repos[0].id, index, "2026-11-16T10:00:00.000Z"),
      email: `contributor-${String(index).padStart(2, "0")}@example.invalid`,
    })),
  );
  await store.configure({ paths: [repos[0].path], expectedRevision: 0 });
  await store.refresh();
  const board = await store.open();
  const first = await store.people(board.boardId, board.snapshotId);
  assert.equal(first.totalPeople, 31);
  assert.equal(first.people.length, 25);
  assert.ok(first.nextCursor);
  const second = await store.people(board.boardId, board.snapshotId, { cursor: first.nextCursor });
  assert.equal(second.people.length, 6);
  assert.equal(second.nextCursor, null);
  assert.equal(new Set([...first.people, ...second.people].map(person => person.id)).size, 31);

  const restarted = open();
  const cached = await restarted.read(board.boardId);
  assert.equal((await restarted.people(cached.boardId, cached.snapshotId)).totalPeople, 31);
  assert.throws(
    () => restarted.evidence(cached.boardId, cached.snapshotId, { cursor: first.nextCursor! }),
    code("invalid_cursor"),
  );
  await store.refresh();
  assert.throws(
    () => store.people(board.boardId, board.snapshotId, { cursor: first.nextCursor! }),
    code("stale_snapshot"),
  );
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

test("unchanged polls skip the saved collection and detect cross-store filter and source edits", async t => {
  const { store, open, directory } = await installation(t);
  const reader = open();
  const initial = await store.open();
  await store.configure({ importNative: true, expectedRevision: 0 });
  const configured = await store.read(initial.boardId);
  assert.deepEqual(await reader.read(initial.boardId, initial.snapshotId), configured);
  const edited = await store.update(initial.boardId, initial.revision, { days: 14 });
  assert.deepEqual(await reader.read(initial.boardId, configured.snapshotId), edited);
  const db = new DatabaseSync(join(directory, "boards.sqlite"));
  try {
    db.prepare("UPDATE workspace SET collection=? WHERE id=1").run("invalid fixture");
    assert.deepEqual(await reader.read(initial.boardId, edited.snapshotId), {
      unchanged: true,
      snapshotId: edited.snapshotId,
      refresh: null,
    });
    assert.throws(() => reader.read(initial.boardId), code("collection_unreadable"));
  } finally {
    db.close();
  }
});

test("existing mixed collections expose their Git evidence with bounded file lists", async t => {
  const { store, data, directory, open } = await installation(t);
  const files = Array.from({ length: 30 }, (_, i) => ({
    path: `path-${i}`,
    additions: 1,
    deletions: 0,
  }));
  data.setRecords([
    { ...commit(repos[0].id, 1, "2026-11-16T10:00:00.000Z"), files },
    {
      ...commit(repos[0].id, 2, "2026-11-16T09:00:00.000Z"),
      files: files.slice(0, 25),
      filesTruncated: true,
    },
  ]);
  await store.configure({ importNative: true, expectedRevision: 0 });
  await store.refresh();
  const board = await store.open();
  const db = new DatabaseSync(join(directory, "boards.sqlite"));
  try {
    db.exec(
      "UPDATE workspace SET collection=json_set(collection, '$.github', json_object('pullRequests',json_array(),'account',json_object('login','fixture-user')))",
    );
    db.exec(
      "UPDATE refresh_progress SET state=json_set(state, '$.github', json_object('requests',1))",
    );
    db.exec("PRAGMA user_version = 2");
  } finally {
    db.close();
  }
  const reader = open();
  const recovered = await reader.read(board.boardId);
  assert.equal(recovered.refresh, null);
  assert.equal(recovered.configuration.needsRefresh, false);
  const result = await reader.evidence(board.boardId, recovered.snapshotId);
  assert.deepEqual(
    result.records.map(record => [record.files.length, record.filesTruncated]),
    [
      [25, true],
      [25, true],
    ],
  );
  assert.equal("pullRequests" in result, false);
  assert.equal("account" in recovered, false);
});

test("periods use hourly, daily and weekly intervals that cover the window without gaps", async t => {
  const { store } = await installation(t);
  await store.configure({ paths: repos.map(repo => repo.path) });
  await store.refresh();
  let board = await store.open();
  for (const [days, interval, count] of [
    [1, "hour", 24],
    [7, "day", 7],
    [14, "day", 14],
    [30, "day", 30],
    [90, "week", 14],
  ] as const) {
    board = await store.update(board.boardId, board.revision, { days, compare: true });
    assert.equal(board.interval, interval);
    assert.equal(board.buckets.length, count);
    assert.equal(board.buckets[0].start, board.scope.since);
    assert.equal(board.buckets.at(-1)!.end, board.scope.until);
    for (let index = 1; index < count; index += 1)
      assert.equal(board.buckets[index].start, board.buckets[index - 1].end);
    assert.equal(
      board.buckets.reduce((sum, bucket) => sum + bucket.commits, 0),
      board.totals.commits,
    );
    assert.equal(
      board.buckets.reduce((sum, bucket) => sum + bucket.previousCommits!, 0),
      board.totals.previousCommits,
    );
    assert.equal(board.historyStart, null);
    assert.equal(board.configuration.needsRefresh, false);
    assert.ok(board.buckets.reduce((sum, bucket) => sum + bucket.recordIds.length, 0) <= 420);
  }
  assert.throws(
    () => store.update(board.boardId, board.revision, { days: 2 as never }),
    code("invalid_query"),
  );
});

test("history collected for a shorter window is reported instead of shown as zero activity", async t => {
  const { store, directory } = await installation(t);
  await store.configure({ paths: repos.map(repo => repo.path) });
  await store.refresh();
  const since = new Date(NOW.getTime() - 28 * DAY).toISOString();
  const database = new DatabaseSync(join(directory, "boards.sqlite"));
  const collection = JSON.parse(
    String(database.prepare("SELECT collection FROM workspace").get()!.collection),
  );
  database
    .prepare("UPDATE workspace SET collection=?")
    .run(JSON.stringify({ ...collection, since }));
  database.close();
  let board = await store.open();
  assert.equal(board.historyStart, null);
  board = await store.update(board.boardId, board.revision, { days: 30, compare: true });
  assert.equal(board.historyStart, since);
  assert.equal(board.coverage.complete, false);
  assert.equal(board.configuration.needsRefresh, true);
  assert.equal(board.totals.previousCommits, null);
  assert.match(board.coverage.note, /Refresh sources for the full period/);
});

test("series, new contributors and most-changed areas describe the same period as the totals", async t => {
  const { store, data } = await installation(t);
  const at = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();
  data.setRecords([
    {
      ...commit(repos[0].id, 1, at(0.5)),
      email: "veteran@example.invalid",
      files: [
        { path: "src/api/routes.ts", additions: 6, deletions: 1 },
        { path: "README.md", additions: 4, deletions: 1 },
      ],
    },
    {
      ...commit(repos[0].id, 2, at(2.5)),
      email: "veteran@example.invalid",
      files: [{ path: "src/api/deep/handler.ts", additions: 10, deletions: 2 }],
    },
    {
      ...commit(repos[1].id, 3, at(2.4)),
      email: "newcomer@example.invalid",
      contributor: "Newcomer",
      files: [{ path: "docs/guide.md", additions: 10, deletions: 2 }],
      filesTruncated: true,
    },
    { ...commit(repos[0].id, 4, at(20)), email: "veteran@example.invalid" },
  ]);
  await store.configure({ importNative: true, expectedRevision: 0 });
  await store.refresh();
  const board = await store.open();
  assert.equal(board.buckets.length, 7);
  assert.deepEqual(board.contributors, { total: 2, new: 1 });
  const widget = board.repositories!.find(total => total.repository === repos[0].id)!;
  assert.deepEqual(
    widget.series,
    board.buckets.map(bucket => bucket.recordIds.filter(id => id.startsWith(repos[0].id)).length),
  );
  assert.equal(
    widget.series!.reduce((sum, value) => sum + value, 0),
    widget.commits,
  );
  assert.deepEqual([widget.additions, widget.deletions, widget.people], [20, 4, 1]);
  const people = await store.people(board.boardId, board.snapshotId);
  assert.deepEqual(
    people.people.map(person => [person.identity, person.newInPeriod, person.lastCommitAt]),
    [
      ["veteran@example.invalid", false, at(0.5)],
      ["newcomer@example.invalid", true, at(2.4)],
    ],
  );
  for (const person of people.people)
    assert.equal(
      person.series!.reduce((sum, value) => sum + value, 0),
      person.commits,
    );
  const areas = await store.areas(board.boardId, board.snapshotId);
  assert.equal(areas.sampled, true);
  assert.deepEqual(
    areas.areas.map(area => [area.repository, area.area, area.commits, area.additions]),
    [
      [repos[0].id, "src/api", 2, 16],
      [repos[1].id, "docs", 1, 10],
      [repos[0].id, "(root)", 1, 4],
    ],
  );
  assert.throws(() => store.areas(board.boardId, "git:stale"), code("stale_snapshot"));
  const compared = await store.update(board.boardId, board.revision, { compare: true });
  assert.deepEqual(
    [
      compared.totals.previousCommits,
      compared.totals.previousAdditions,
      compared.totals.previousDeletions,
    ],
    [0, 0, 0],
  );
  const longer = await store.update(board.boardId, compared.revision, { days: 180 });
  assert.equal(longer.interval, "week");
  assert.equal(longer.totals.previousCommits, null);
  assert.equal(longer.contributors!.new, null);
});

test("a digest answers what happened without a board and rejects scopes it cannot cover", async t => {
  const { store } = await installation(t);
  await store.configure({ importNative: true, expectedRevision: 0 });
  assert.equal((await store.digest({ days: 7, repository: "all" })).collectedAt, null);
  await store.refresh();
  const digest = await store.digest({ days: 10, repository: repos[0].id });
  assert.equal(digest.totals.commits, 10);
  assert.equal(digest.totals.previousCommits, 10);
  assert.deepEqual(
    digest.repositories.map(repo => [
      repo.repository,
      repo.commits,
      repo.recent.length,
      "series" in repo,
    ]),
    [[repos[0].id, 10, 6, false]],
  );
  assert.equal(digest.people[0].commits, 10);
  assert.equal(digest.people[0].recent.length, 4);
  assert.deepEqual(
    digest.areas.map(area => [area.area, area.commits]),
    [["(root)", 10]],
  );
  assert.equal(digest.contributors.total, 1);
  assert.equal((await store.digest({ days: 180, repository: "all" })).totals.previousCommits, null);
  assert.throws(() => store.digest({ days: 181, repository: "all" }), code("invalid_query"));
  assert.throws(
    () => store.digest({ days: 7, repository: "example/unknown" }),
    code("repository_not_configured"),
  );
});

test("sources can be adjusted by adding paths and removing repositories without restating the rest", async t => {
  const { store, data } = await installation(t);
  const first = await store.configure({ expectedRevision: 0, add: [repos[0].path] });
  assert.deepEqual(
    first.repositories.map(repo => repo.id),
    [repos[0].id],
  );
  const second = await store.configure({ expectedRevision: first.revision, add: [repos[1].path] });
  assert.deepEqual(
    second.repositories.map(repo => repo.id),
    [repos[1].id, repos[0].id],
  );
  const third = await store.configure({ expectedRevision: second.revision, remove: [repos[0].id] });
  assert.deepEqual(
    third.repositories.map(repo => repo.id),
    [repos[1].id],
  );
  await assert.rejects(
    store.configure({ expectedRevision: third.revision, remove: ["example/unknown"] }),
    code("invalid_sources"),
  );
  await assert.rejects(
    store.configure({
      paths: [repos[0].path],
      expectedRevision: third.revision,
      add: [repos[1].path],
    }),
    code("invalid_sources"),
  );
  assert.equal(store.sources().revision, third.revision);
  assert.equal(data.calls.git, 0);
});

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

test("People can rank by lines changed with their own cursor and previous-period lines", async t => {
  const { store, data } = await installation(t);
  const at = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();
  data.setRecords([
    ...Array.from({ length: 3 }, (_, index) => ({
      ...commit(repos[0].id, index, at(1 + index)),
      email: "frequent@example.invalid",
      additions: 1,
      deletions: 0,
    })),
    {
      ...commit(repos[0].id, 10, at(2)),
      email: "heavy@example.invalid",
      additions: 500,
      deletions: 100,
    },
    {
      ...commit(repos[0].id, 11, at(9)),
      email: "heavy@example.invalid",
      additions: 40,
      deletions: 2,
    },
    ...Array.from({ length: 30 }, (_, index) => ({
      ...commit(repos[1].id, 100 + index, at(3)),
      email: `other-${String(index).padStart(2, "0")}@example.invalid`,
      additions: 5,
      deletions: 0,
    })),
  ]);
  await store.configure({ importNative: true, expectedRevision: 0 });
  await store.refresh();
  const opened = await store.open();
  const board = await store.update(opened.boardId, opened.revision, { compare: true });
  const byCommits = await store.people(board.boardId, board.snapshotId);
  assert.equal(byCommits.people[0].identity, "frequent@example.invalid");
  const byLines = await store.people(board.boardId, board.snapshotId, { sort: "lines" });
  assert.deepEqual(
    byLines.people.slice(0, 2).map(person => person.identity),
    ["heavy@example.invalid", "other-00@example.invalid"],
  );
  const heavy = byLines.people[0];
  assert.deepEqual(
    [heavy.previousCommits, heavy.previousAdditions, heavy.previousDeletions],
    [1, 40, 2],
  );
  assert.equal(
    heavy.lineSeries!.reduce((sum, value) => sum + value, 0),
    600,
  );
  assert.ok(byLines.nextCursor);
  const next = await store.people(board.boardId, board.snapshotId, {
    cursor: byLines.nextCursor!,
    sort: "lines",
  });
  assert.equal(next.people.at(-1)!.identity, "frequent@example.invalid");
  assert.equal(new Set([...byLines.people, ...next.people].map(person => person.id)).size, 32);
  assert.throws(
    () => store.people(board.boardId, board.snapshotId, { cursor: byLines.nextCursor! }),
    code("invalid_cursor"),
  );
  assert.throws(
    () =>
      store.people(board.boardId, board.snapshotId, {
        cursor: byCommits.nextCursor!,
        sort: "lines",
      }),
    code("invalid_cursor"),
  );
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

test("an unsaved view gives the same people, areas and evidence as a saved board without saving one", async t => {
  const { directory, store } = await installation(t);
  await store.configure({ paths: repos.map(repo => repo.path), expectedRevision: 0 });
  await store.refresh();
  const opened = await store.open();
  const saved = await store.update(opened.boardId, opened.revision, {
    days: 14,
    repository: "example/widget",
    compare: true,
  });
  const database = new DatabaseSync(join(directory, "boards.sqlite"), { readOnly: true });
  t.after(() => database.close());
  const boards = () =>
    Number(database.prepare("SELECT count(*) AS total FROM boards").get()!.total);
  const before = boards();
  const view = store.unsavedBoard({ days: 14, repository: "example/widget", compare: true });
  const same = <T extends { boardId: string; revision: number; snapshotId: string }>(
    actual: T,
    expected: T,
  ) =>
    assert.deepEqual(
      { ...actual, boardId: "", revision: 0, snapshotId: "" },
      { ...expected, boardId: "", revision: 0, snapshotId: "" },
    );
  assert.deepEqual(view.board.totals, saved.totals);
  assert.deepEqual(view.board.scope, saved.scope);
  same(
    view.people({ sort: "lines" }),
    await store.people(saved.boardId, saved.snapshotId, { sort: "lines" }),
  );
  assert.equal(boards(), before);
  assert.throws(() => store.read(view.board.boardId), code("board_not_found"));
  assert.throws(
    () => store.unsavedBoard({ days: 7, repository: "example/missing", compare: false }),
    code("repository_not_configured"),
  );
  assert.throws(
    () => store.unsavedBoard({ days: 3 as 7, repository: "all", compare: false }),
    code("invalid_query"),
  );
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

test("periods are calendar days in the machine's time zone and the last interval is today so far", async t => {
  const { data, directory } = await installation(t);
  const denver = new BoardStore(directory, {
    ...data.dependencies,
    timezone: () => "America/Denver",
  });
  t.after(() => denver.close());
  data.setRecords([
    commit(repos[0].id, 1, "2026-11-17T07:00:00.000Z"),
    commit(repos[0].id, 2, "2026-11-17T06:59:59.999Z"),
    commit(repos[0].id, 3, "2026-11-11T07:00:00.000Z"),
    commit(repos[0].id, 4, "2026-11-11T06:59:59.999Z"),
    commit(repos[0].id, 5, "2026-11-10T11:59:59.999Z"),
    commit(repos[0].id, 6, "2026-11-10T12:00:00.000Z"),
  ]);
  await denver.configure({ paths: [repos[0].path] });
  await denver.refresh();
  const opened = await denver.open();
  const week = await denver.update(opened.boardId, opened.revision, { compare: true });
  assert.deepEqual(week.scope, {
    since: "2026-11-11T07:00:00.000Z",
    until: NOW.toISOString(),
    timezone: "America/Denver",
  });
  assert.equal(week.buckets.length, 7);
  assert.deepEqual(
    [week.buckets.at(-1)!.start, week.buckets.at(-1)!.end, week.buckets.at(-1)!.commits],
    ["2026-11-17T07:00:00.000Z", NOW.toISOString(), 1],
  );
  assert.deepEqual(
    [week.buckets.at(-2)!.end, week.buckets.at(-2)!.commits],
    ["2026-11-17T07:00:00.000Z", 1],
  );
  assert.deepEqual(
    [week.buckets[0].start, week.buckets[0].commits, week.buckets[0].previousStart],
    ["2026-11-11T07:00:00.000Z", 1, "2026-11-04T07:00:00.000Z"],
  );
  assert.deepEqual([week.totals.commits, week.totals.previousCommits], [3, 1]);
  assert.deepEqual(
    [week.buckets.at(-1)!.previousCommits, week.buckets.at(-2)!.previousCommits],
    [1, 0],
  );

  const day = await denver.update(week.boardId, week.revision, { days: 1 });
  assert.deepEqual(
    [day.interval, day.buckets.length, day.scope.since, day.buckets.at(-1)!.start],
    ["hour", 24, "2026-11-16T12:00:00.000Z", "2026-11-17T11:00:00.000Z"],
  );

  const quarter = await denver.update(day.boardId, day.revision, { days: 90 });
  assert.equal(quarter.scope.since, "2026-08-20T06:00:00.000Z");
  assert.deepEqual(
    quarter.buckets.slice(0, 2).map(bucket => bucket.start),
    ["2026-08-20T06:00:00.000Z", "2026-08-23T06:00:00.000Z"],
  );
  assert.deepEqual(
    quarter.buckets.slice(-1).map(bucket => [bucket.start, bucket.end]),
    [["2026-11-15T07:00:00.000Z", NOW.toISOString()]],
  );
  const change = quarter.buckets.find(bucket => bucket.start === "2026-11-01T06:00:00.000Z")!;
  assert.equal(change.end, "2026-11-08T07:00:00.000Z");
  for (let index = 1; index < quarter.buckets.length; index += 1)
    assert.equal(quarter.buckets[index].start, quarter.buckets[index - 1].end);

  const digest = denver.digest();
  assert.equal(digest.scope.timezone, "America/Denver");
  assert.match(
    digestText(digest),
    /Nov 11, 2026, 12:00 AM to Nov 17, 2026, 5:00 AM MST \(calendar days in America\/Denver\)/,
  );
  assert.equal(
    JSON.stringify(denver.panelWorkspace()).includes('"timezone":"America/Denver"'),
    true,
  );
  const kolkata = new BoardStore(directory, {
    ...data.dependencies,
    timezone: () => "Asia/Kolkata",
  });
  t.after(() => kolkata.close());
  assert.equal((await kolkata.read(week.boardId)).scope.since, "2026-08-19T18:30:00.000Z");
  const invalid = new BoardStore(directory, { ...data.dependencies, timezone: () => "Not/AZone" });
  t.after(() => invalid.close());
  assert.equal((await invalid.read(week.boardId)).scope.timezone, "UTC");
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
