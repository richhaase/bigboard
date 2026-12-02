import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { BoardStore } from "../src/board-store";
import { DAY } from "../src/core/time";
import { digestText } from "../src/mcp/agent-text";
import { code, commit, installation, repos } from "./helpers/board-fixtures";
import { NOW } from "./helpers/store";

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
