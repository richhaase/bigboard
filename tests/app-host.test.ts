import assert from "node:assert/strict";
import { test } from "node:test";
import { button, choose, dailyButtons, humanMessage, panel, Workspace } from "./helpers/panel-host";
import { waitFor } from "./helpers/wait";

test("Activity stays quiet until a bucket is selected, then shares only its supporting commits", async t => {
  const workspace = new Workspace();
  const initial = workspace.open();
  const first = await panel(workspace, initial);
  t.after(first.close);
  await waitFor(() => dailyButtons(first.document).length === 7, "Activity chart");
  assert.deepEqual(
    [...first.document.querySelectorAll('nav[aria-label="Board views"] button')].map(
      item => item.textContent,
    ),
    ["Activity", "People"],
  );
  assert.equal(first.calls.filter(call => call.name === "query_evidence").length, 0);
  assert.equal(first.document.querySelector('[aria-label="Commit records"]'), null);
  assert.equal(first.document.querySelector('[aria-label="Pull request records"]'), null);
  assert.equal(first.document.querySelector('[aria-label="Activity evidence"]'), null);
  assert.equal(first.document.querySelector('[aria-label="Selected evidence"]'), null);
  assert.equal(first.document.querySelector('[aria-label="Pull request evidence"]'), null);
  assert.equal(first.selectedContext().view, "activity");
  const bucket = initial.buckets.find(item => item.commits > 3)!;
  const index = initial.buckets.indexOf(bucket);
  dailyButtons(first.document)[index].click();
  await waitFor(
    () => first.document.querySelectorAll('[aria-label="Commit records"] article').length === 3,
    "selected Activity evidence",
  );
  const query = first.calls.find(call => call.name === "query_evidence")!;
  assert.deepEqual(query.arguments, {
    board_id: initial.boardId,
    snapshot_id: initial.snapshotId,
    bucket_start: bucket.start,
  });
  assert.equal(query.arguments?.bucket_start, bucket.start);
  assert.equal(first.document.querySelector('[aria-label="Pull request records"]'), null);
  assert.equal(first.selectedContext().bucketStart, bucket.start);
  assert.deepEqual(first.selectedContext().recordIds, bucket.recordIds);
  assert.equal(first.selectedContext().snapshotId, initial.snapshotId);
  assert.equal(first.messages.length, 0);
  assert.ok(first.contexts.every(context => context.content === undefined));
  button(first.document, "Explain selection").click();
  await waitFor(() => first.messages.length === 1, "Activity follow-up");
  assert.match(humanMessage(first.messages[0], first.selectedContext()), /activity/i);
  assert.equal(first.selectedContext().bucketStart, bucket.start);
  button(first.document, "Load more evidence").click();
  await waitFor(
    () => first.document.querySelectorAll('[aria-label="Commit records"] article').length === 6,
    "selected Activity next page",
  );
  button(first.document, "Load more evidence").click();
  await waitFor(
    () =>
      first.document.querySelectorAll('[aria-label="Commit records"] article').length ===
      bucket.commits,
    "all selected commit records",
  );
  assert.ok(
    first.document.querySelector('[aria-label="Commit records"]')?.textContent?.includes("unknown"),
  );
  const evidenceCalls = first.calls.filter(call => call.name === "query_evidence").length;
  button(first.document, "Close activity evidence").click();
  await waitFor(
    () =>
      first.document.querySelector('[aria-label="Activity evidence"]') === null &&
      first.selectedContext()?.bucketStart === null,
    "dismissed Activity detail",
  );
  assert.equal(first.calls.filter(call => call.name === "query_evidence").length, evidenceCalls);
  assert.deepEqual(first.errors, []);
});

test("a restored Pull requests view opens Activity without starting collection", async t => {
  const workspace = new Workspace();
  const first = await panel(workspace, { ...workspace.open(), initialView: "pullRequests" });
  t.after(first.close);
  assert.equal(first.document.querySelector("h1")?.textContent, "Activity");
  assert.equal(first.selectedContext().view, "activity");
  assert.ok(first.calls.every(call => call.name === "read_board" || call.name === "query_areas"));
  assert.deepEqual(first.errors, []);
});

test("late Activity evidence cannot replace a newer People selection or reuse its cursor", async t => {
  const workspace = new Workspace();
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  workspace.delayEvidence = args => (args.bucket_start ? gate : Promise.resolve());
  const initial = workspace.open();
  const first = await panel(workspace, initial);
  t.after(first.close);
  await waitFor(() => dailyButtons(first.document).length === 7, "initial Activity chart");
  dailyButtons(first.document)[0].click();
  await waitFor(
    () => first.calls.some(call => call.name === "query_evidence" && call.arguments?.bucket_start),
    "delayed Activity query",
  );
  button(first.document, "People").click();
  const person = workspace.people(initial)[0];
  await waitFor(
    () => first.document.querySelector(`[data-person-id="${person.id}"]`) !== null,
    "Git contributors",
  );
  button(first.document, `Select person ${person.name}: ${person.identity}`).click();
  await waitFor(
    () => first.document.querySelector('[aria-label="Commit records"]') !== null,
    "person commit evidence",
  );
  release();
  await waitFor(
    () => workspace.completedEvidence.some(args => args.bucket_start),
    "late Activity completion",
  );
  assert.equal(first.document.querySelector('[aria-label="Activity evidence"]'), null);
  assert.equal(first.selectedContext().personId, person.id);
  assert.ok(
    first.document
      .querySelector('[aria-label="Commit records"]')
      ?.textContent?.includes(person.name),
  );
  const queries = first.calls.filter(
    call => call.name === "query_evidence" && call.arguments?.person_id === person.id,
  );
  assert.ok(queries.length > 0);
  assert.ok(queries.every(call => call.arguments?.cursor === undefined));
  assert.deepEqual(first.errors, []);
});

test("compact source status preserves diagnostics and explicit refresh while agent updates keep the same board", async t => {
  const workspace = new Workspace();
  const initial = workspace.open();
  const first = await panel(workspace, initial);
  t.after(first.close);
  await waitFor(() => dailyButtons(first.document).length === 7, "initial Activity chart");
  assert.equal(
    first.calls.some(call => call.name === "refresh_sources"),
    false,
  );
  const details = [...first.document.querySelectorAll("details")].find(detail =>
    detail.textContent?.includes("Line evidence is incomplete"),
  );
  assert.ok(details, "Coverage remains accessible");
  assert.equal(details.open, false);
  details.querySelector("summary")?.click();
  assert.equal(details.open, true);
  assert.ok(details.textContent?.includes("refs/remotes/origin/main"));
  const before = first.selectedContext().snapshotId;
  button(first.document, "Refresh sources").click();
  await waitFor(() => first.selectedContext()?.snapshotId !== before, "explicit source refresh");
  assert.equal(first.calls.filter(call => call.name === "refresh_sources").length, 1);
  const root = first.document.getElementById("root");
  await workspace.tool({
    name: "update_board",
    arguments: {
      board_id: initial.boardId,
      expected_revision: initial.revision,
      repository: "sample/api",
      compare: true,
    },
  });
  await waitFor(
    () => first.document.querySelector("select")?.value === "sample/api",
    "agent filter update",
  );
  assert.equal(first.document.getElementById("root"), root);
  assert.equal(first.selectedContext().boardId, initial.boardId);
  assert.equal(first.selectedContext().query.compare, true);
  assert.equal(first.document.querySelector('[aria-label="Activity evidence"]'), null);
  assert.deepEqual(first.errors, []);
});

test("setup stays passive and independent boards recover their saved query without opening evidence", async t => {
  const workspace = new Workspace();
  workspace.configured = false;
  workspace.collected = false;
  const empty = await panel(workspace, workspace.open());
  t.after(empty.close);
  await waitFor(
    () => empty.document.body.textContent?.includes("Choose the repositories to collect") ?? false,
    "source setup prompt",
  );
  assert.equal(
    empty.calls.some(call =>
      ["refresh_sources", "configure_sources", "query_evidence"].includes(call.name),
    ),
    false,
  );
  assert.equal(button(empty.document, "Refresh sources").disabled, true);
  workspace.configured = true;
  workspace.collected = true;
  const initial = workspace.open();
  const other = workspace.open();
  const first = await panel(workspace, initial);
  const second = await panel(workspace, other);
  t.after(first.close);
  t.after(second.close);
  await workspace.tool({
    name: "update_board",
    arguments: {
      board_id: initial.boardId,
      expected_revision: initial.revision,
      repository: "sample/web",
      days: 14,
    },
  });
  await waitFor(
    () => first.selectedContext()?.query.repository === "sample/web",
    "first board changed scope",
  );
  assert.equal(second.selectedContext().boardId, other.boardId);
  assert.deepEqual(second.selectedContext().query, other.query);
  const updated = first.selectedContext();
  await first.close();
  const reopened = await panel(workspace, initial);
  t.after(reopened.close);
  await waitFor(
    () =>
      reopened.selectedContext()?.revision === updated.revision &&
      dailyButtons(reopened.document).length === 14,
    "reopened latest query",
  );
  assert.equal(reopened.selectedContext().boardId, initial.boardId);
  assert.deepEqual(reopened.selectedContext().query, updated.query);
  assert.equal(reopened.document.querySelector('[aria-label="Activity evidence"]'), null);
  assert.equal(
    reopened.calls.some(call => call.name === "query_evidence"),
    false,
  );
  assert.deepEqual([...empty.errors, ...first.errors, ...second.errors, ...reopened.errors], []);
});

test("People can open directly, explain a Git contributor, and link to their commits", async t => {
  const workspace = new Workspace();
  const initial = { ...workspace.open(), initialView: "people" as const };
  const first = await panel(workspace, initial);
  t.after(first.close);
  await waitFor(
    () =>
      first.document.querySelectorAll('[aria-label="People records"] [data-person-id]').length ===
      2,
    "Git contributors",
  );
  assert.equal(first.selectedContext().view, "people");
  assert.equal(first.document.querySelector('[aria-label="Daily commits"]'), null);
  assert.equal(
    first.calls.some(call => call.name === "query_evidence"),
    false,
  );
  const gitPerson = workspace.people(initial)[0];
  button(first.document, `Select person ${gitPerson.name}: ${gitPerson.identity}`).click();
  await waitFor(
    () =>
      first.document.querySelector('[aria-label="People evidence"]') !== null &&
      first.document.querySelectorAll('[aria-label="Commit records"] article').length > 0 &&
      first.selectedContext()?.personId === gitPerson.id,
    "selected Git identity",
  );
  const gitEvidence = first.calls.find(call => call.name === "query_evidence")!.arguments!;
  assert.equal(gitEvidence.person_id, gitPerson.id);
  assert.equal(gitEvidence.bucket_start, undefined);
  assert.equal(first.selectedContext().bucketStart, null);
  assert.ok(
    first.document
      .querySelector('[aria-label="Commit records"]')
      ?.textContent?.includes(gitPerson.name),
  );
  assert.ok(
    !first.document
      .querySelector('[aria-label="Commit records"]')
      ?.textContent?.includes(
        gitPerson.name === "Contributor A" ? "Contributor B" : "Contributor A",
      ),
  );
  button(first.document, "Explain selection").click();
  await waitFor(() => first.messages.length === 1, "People explanation");
  assert.match(
    humanMessage(first.messages[0], first.selectedContext()),
    /person|people|contributor/i,
  );
  assert.equal(first.selectedContext().personId, gitPerson.id);
  const links = [
    ...first.document.querySelectorAll<HTMLAnchorElement>('[aria-label="Commit records"] a'),
  ];
  assert.ok(links.length > 0);
  assert.ok(
    links.every(link =>
      workspace.records.some(
        record => record.url === link.href && record.email === gitPerson.identity,
      ),
    ),
  );
  button(first.document, "Close people evidence").click();
  await waitFor(
    () =>
      first.selectedContext()?.personId === null &&
      first.document.querySelector('[aria-label="People evidence"]') === null,
    "dismissed person selection",
  );
  assert.deepEqual(first.errors, []);
});

test("a late People response cannot replace contributors in a newer repository scope", async t => {
  const workspace = new Workspace();
  const initial = workspace.open();
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  workspace.delayPeople = args =>
    args.snapshot_id === initial.snapshotId ? gate : Promise.resolve();
  const first = await panel(workspace, { ...initial, initialView: "people" });
  t.after(async () => {
    release();
    await first.close();
  });
  await waitFor(
    () => first.calls.some(call => call.name === "query_people"),
    "delayed People query",
  );
  choose(first.document, "Repository", "sample/api");
  await waitFor(
    () => first.document.querySelectorAll("[data-person-id]").length === 1,
    "filtered People query",
  );
  release();
  await waitFor(
    () => workspace.completedPeople.some(args => args.snapshot_id === initial.snapshotId),
    "older People query completion",
  );
  assert.equal(first.document.querySelectorAll("[data-person-id]").length, 1);
  assert.equal(first.selectedContext().query.repository, "sample/api");
  assert.equal(first.selectedContext().personId, null);
  assert.equal(
    first.calls.some(call => call.name === "query_evidence"),
    false,
  );
  assert.deepEqual(first.errors, []);
});

test("failed context updates block explanations and rejected messages remain retryable", async t => {
  const workspace = new Workspace();
  const initial = workspace.open();
  const first = await panel(workspace, initial);
  t.after(first.close);
  first.rejectContext(true);
  dailyButtons(first.document)[0].click();
  await waitFor(
    () =>
      first.document
        .querySelector('[role="alert"]')
        ?.textContent?.includes("could not be shared") ?? false,
    "context update failure",
  );
  assert.equal(button(first.document, "Explain selection").disabled, true);
  assert.equal(first.messages.length, 0);
  first.rejectContext(false);
  button(first.document, "Try again").click();
  await waitFor(
    () =>
      first.selectedContext()?.bucketStart === initial.buckets[0].start &&
      !button(first.document, "Explain selection").disabled,
    "context sharing recovered",
  );
  first.rejectMessage(true);
  button(first.document, "Explain selection").click();
  await waitFor(
    () =>
      first.document.querySelector('[role="alert"]')?.textContent?.includes("did not accept") ??
      false,
    "message rejected",
  );
  assert.equal(first.messages.length, 0);
  assert.equal(first.selectedContext().bucketStart, initial.buckets[0].start);
  first.rejectMessage(false);
  button(first.document, "Explain selection").click();
  await waitFor(() => first.messages.length === 1, "explanation retry accepted");
  assert.deepEqual(first.errors, []);
});

test("retry keeps a later-page People selection visible and consistent with shared context", async t => {
  const workspace = new Workspace();
  for (const name of ["C", "D", "E"]) {
    const source = workspace.records[0];
    workspace.records.push({
      ...source,
      id: `sample/api:person-${name}`,
      subject: `Improve ${name} evidence`,
      timestamp: "2026-11-16T09:00:00Z",
      contributor: `Contributor ${name}`,
      email: `contributor-${name.toLowerCase()}@example.test`,
    });
  }
  const initial = { ...workspace.open(), initialView: "people" as const };
  const first = await panel(workspace, initial);
  t.after(first.close);
  await waitFor(
    () =>
      first.document.querySelectorAll('[aria-label="People records"] [data-person-id]').length ===
      3,
    "first people page",
  );
  button(first.document, "Load more people").click();
  await waitFor(
    () =>
      first.document.querySelectorAll('[aria-label="People records"] [data-person-id]').length ===
      5,
    "later people page",
  );
  const person = workspace.people(initial).at(-1)!;
  button(first.document, `Select person ${person.name}: ${person.identity}`).click();
  await waitFor(
    () =>
      first.document
        .querySelector('[aria-label="People evidence"]')
        ?.textContent?.includes(person.identity) === true &&
      first.selectedContext()?.personId === person.id,
    "later-page person selected",
  );
  first.rejectMessage(true);
  button(first.document, "Explain selection").click();
  await waitFor(
    () => first.document.querySelector('[role="alert"]') !== null,
    "explanation rejection",
  );
  first.rejectMessage(false);
  const contextUpdates = first.contexts.length;
  button(first.document, "Try again").click();
  await waitFor(
    () =>
      first.contexts.length > contextUpdates &&
      first.document.querySelector('[role="alert"]') === null &&
      first.selectedContext()?.personId === person.id,
    "People retry",
  );
  assert.ok(
    first.document
      .querySelector('[aria-label="People evidence"]')
      ?.textContent?.includes(person.identity),
  );
  assert.equal(
    button(first.document, `Select person ${person.name}: ${person.identity}`).getAttribute(
      "aria-pressed",
    ),
    "true",
  );
  button(first.document, "Explain selection").click();
  await waitFor(() => first.messages.length === 1, "retried exact person explanation");
  humanMessage(first.messages[0], first.selectedContext());
  assert.equal(first.selectedContext().personId, person.id);
  assert.deepEqual(first.errors, []);
});

test("ordinary navigation updates structured background context without creating chat messages", async t => {
  const workspace = new Workspace();
  const initial = workspace.open();
  const first = await panel(workspace, initial);
  t.after(first.close);
  await waitFor(() => dailyButtons(first.document).length === 7, "initial Activity navigation");
  const bucket = initial.buckets.find(item => item.commits > 0)!;
  dailyButtons(first.document)[initial.buckets.indexOf(bucket)].click();
  await waitFor(
    () => first.selectedContext()?.bucketStart === bucket.start,
    "background Activity selection",
  );
  button(first.document, "People").click();
  const person = workspace.people(initial)[0];
  await waitFor(
    () => first.document.querySelector(`[data-person-id="${person.id}"]`) !== null,
    "People navigation",
  );
  button(first.document, `Select person ${person.name}: ${person.identity}`).click();
  await waitFor(
    () => first.selectedContext()?.personId === person.id,
    "background person selection",
  );
  choose(first.document, "Repository", "sample/api");
  await waitFor(
    () => first.selectedContext()?.query.repository === "sample/api",
    "background scope change",
  );
  assert.equal(first.messages.length, 0);
  assert.ok(first.contexts.length >= 5);
  assert.ok(
    first.contexts.every(
      context => context.content === undefined && context.structuredContent !== undefined,
    ),
  );
  assert.equal(first.selectedContext().boardId, initial.boardId);
  assert.deepEqual(first.errors, []);
});

test("text-only context hosts receive assistant-only background data and human action messages", async t => {
  const workspace = new Workspace();
  const initial = workspace.open();
  const first = await panel(workspace, initial, "text");
  t.after(first.close);
  dailyButtons(first.document)[0].click();
  await waitFor(
    () => first.selectedContext()?.bucketStart === initial.buckets[0].start,
    "assistant-only selection fallback",
  );
  assert.equal(first.messages.length, 0);
  for (const context of first.contexts) {
    assert.equal(context.structuredContent, undefined);
    assert.ok(context.content?.length);
    for (const content of context.content ?? []) {
      assert.equal(content.type, "text");
      assert.deepEqual(content.annotations?.audience, ["assistant"]);
    }
  }
  assert.equal(first.selectedContext().snapshotId, initial.snapshotId);
  assert.deepEqual(first.selectedContext().recordIds, initial.buckets[0].recordIds);
  button(first.document, "Explain selection").click();
  await waitFor(() => first.messages.length === 1, "text-only host explanation");
  assert.match(humanMessage(first.messages[0], first.selectedContext()), /activity/i);
  assert.deepEqual(first.errors, []);
});

test("unsupported background context never falls back to posting selection data in chat", async t => {
  const workspace = new Workspace();
  const first = await panel(workspace, workspace.open(), "none");
  t.after(first.close);
  dailyButtons(first.document)[0].click();
  await waitFor(
    () =>
      first.document.querySelector('[aria-label="Activity evidence"]') !== null &&
      first.document
        .querySelector('[role="alert"]')
        ?.textContent?.includes("could not be shared") === true,
    "unavailable context reported",
  );
  assert.equal(button(first.document, "Explain selection").disabled, true);
  button(first.document, "Explain selection").click();
  assert.equal(first.contexts.length, 0);
  assert.equal(first.messages.length, 0);
  assert.deepEqual(first.errors, []);
});

test("choosing People before a restored snapshot arrives preserves the user's view", async t => {
  const workspace = new Workspace();
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  const first = await panel(
    workspace,
    { ...workspace.open(), initialView: "activity" },
    "structured",
    { waitForInitialContext: false, initialResult: gate },
  );
  t.after(async () => {
    release();
    await first.close();
  });
  button(first.document, "People").click();
  release();
  await waitFor(
    () =>
      first.selectedContext()?.view === "people" &&
      first.document.querySelector('[aria-label="People records"]') !== null,
    "chosen People view",
  );
  assert.equal(
    first.calls.some(call => call.name === "refresh_sources"),
    false,
  );
  assert.deepEqual(first.errors, []);
});
