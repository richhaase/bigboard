import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { AppBridge } from "@modelcontextprotocol/ext-apps/app-bridge";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { CallToolResult, JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { JSDOM, VirtualConsole } from "jsdom";
import type {
  ActivityRecord,
  BoardQuery,
  BoardSnapshot,
  EvidenceResult,
  PeopleResult,
  PersonSummary,
  RefreshProgress,
  SelectionContext,
} from "../src/core/shared.js";
import { DAY } from "../src/core/time";
import { BoardController } from "../src/ui/controller.js";
import { flushTasks, waitFor } from "./helpers/wait";

type ContextUpdate = Parameters<NonNullable<AppBridge["onupdatemodelcontext"]>>[0];
type ChatMessage = Parameters<NonNullable<AppBridge["onmessage"]>>[0];
type ContextSupport = "structured" | "text" | "none";
const END = Date.parse("2026-11-17T12:00:00.000Z");

function dailyButtons(document: Document): HTMLButtonElement[] {
  return [
    ...document.querySelectorAll<HTMLButtonElement>(
      'section[aria-label="Daily commits"] button[aria-pressed]',
    ),
  ];
}

function button(document: Document, label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    item =>
      item.getAttribute("aria-label") === label ||
      item.textContent?.replace("↗", "").trim() === label,
  );
  assert.ok(found, `Missing ${label} button`);
  return found;
}

function choose(document: Document, label: string, value: string): void {
  const found = [...document.querySelectorAll<HTMLSelectElement>("select")].find(
    item =>
      item.getAttribute("aria-label") === label ||
      item.closest("label")?.textContent?.startsWith(label),
  );
  assert.ok(found, `Missing ${label} select`);
  found.value = value;
  found.dispatchEvent(new document.defaultView!.Event("change", { bubbles: true }));
}

function humanMessage(message: ChatMessage, context: SelectionContext): string {
  assert.equal(message.role, "user");
  assert.equal(message.content.length, 1);
  const content = message.content[0];
  assert.equal(content.type, "text");
  const text = content.type === "text" ? content.text : "";
  assert.ok(text.trim().length > 0);
  assert.doesNotMatch(
    text,
    /[{}]|boardId|snapshotId|recordIds|bucket_start|person_id|query_evidence/,
  );
  assert.ok(!text.includes(context.boardId));
  assert.ok(!text.includes(context.snapshotId));
  return text;
}

function refreshProgress(
  git: number,
  status: RefreshProgress["status"] = "running",
  message = "Collecting repository evidence.",
): RefreshProgress {
  return {
    id: "synthetic-refresh",
    status,
    startedAt: new Date(END).toISOString(),
    updatedAt: new Date(END + git * 1000).toISOString(),
    finishedAt: status === "running" ? null : new Date(END + 10_000).toISOString(),
    git: { completedRepositories: git, totalRepositories: 2 },
    message,
  };
}

function refreshSection(document: Document): HTMLElement | null {
  return document.querySelector<HTMLElement>('[aria-label="Source refresh progress"]');
}

function refreshButton(document: Document): HTMLButtonElement {
  const found = document.querySelector<HTMLButtonElement>("button.refresh-sources");
  assert.ok(found);
  return found;
}

function processed(document: Document): number | null {
  return (
    document.querySelector<HTMLProgressElement>('progress[aria-label="Git repositories processed"]')
      ?.value ?? null
  );
}

class Workspace {
  boards = new Map<string, { revision: number; query: BoardQuery }>();
  generation = 1;
  configured = true;
  collected = true;
  refresh: RefreshProgress | null = null;
  refreshOperation: (() => Promise<void>) | null = null;
  refreshFailure: string | null = null;
  delayEvidence: ((args: Record<string, unknown>) => Promise<void>) | null = null;
  delayPeople: ((args: Record<string, unknown>) => Promise<void>) | null = null;
  completedEvidence: Array<Record<string, unknown>> = [];
  completedPeople: Array<Record<string, unknown>> = [];
  readonly records: ActivityRecord[] = Array.from({ length: 62 }, (_, index) => ({
    id: `sample/${index % 2 ? "web" : "api"}:${index.toString(16).padStart(40, "0")}`,
    repository: `sample/${index % 2 ? "web" : "api"}`,
    sha: index.toString(16).padStart(40, "0"),
    timestamp: new Date(
      END -
        (28 - (index >= 56 ? 24 : Math.floor(index / 2))) * DAY +
        (index >= 56 ? index - 54 : 1) * 3_600_000,
    ).toISOString(),
    subject: `Improve activity record ${index + 1}`,
    contributor: `Contributor ${index % 2 ? "B" : "A"}`,
    email: `contributor-${index % 2}@example.test`,
    additions: index === 48 ? null : 10 + index,
    deletions: index === 48 ? null : 2,
    files: [],
    url: `https://github.com/sample/${index % 2 ? "web" : "api"}/commit/${index.toString(16).padStart(40, "0")}`,
  }));

  open(): BoardSnapshot {
    const boardId = `00000000-0000-4000-8000-${(this.boards.size + 1).toString().padStart(12, "0")}`;
    this.boards.set(boardId, {
      revision: 1,
      query: { days: 7, repository: "all", compare: false },
    });
    return this.snapshot(boardId);
  }

  snapshot(boardId: string): BoardSnapshot {
    const saved = this.boards.get(boardId);
    assert.ok(saved);
    const query = saved.query;
    const since = END - query.days * DAY;
    const included = this.records.filter(
      record => query.repository === "all" || record.repository === query.repository,
    );
    const current = this.collected
      ? included.filter(
          record => Date.parse(record.timestamp) >= since && Date.parse(record.timestamp) < END,
        )
      : [];
    const previous = included.filter(
      record =>
        Date.parse(record.timestamp) >= since - query.days * DAY &&
        Date.parse(record.timestamp) < since,
    );
    const buckets = Array.from({ length: query.days }, (_, index) => {
      const start = since + index * DAY;
      const end = start + DAY;
      const records = current.filter(
        record => Date.parse(record.timestamp) >= start && Date.parse(record.timestamp) < end,
      );
      return {
        start: new Date(start).toISOString(),
        end: new Date(end).toISOString(),
        commits: records.length,
        additions: records.reduce((sum, record) => sum + (record.additions ?? 0), 0),
        deletions: records.reduce((sum, record) => sum + (record.deletions ?? 0), 0),
        unknownLineCommits: records.filter(record => record.additions === null).length,
        previousCommits: query.compare
          ? previous.filter(
              record =>
                Date.parse(record.timestamp) >= start - query.days * DAY &&
                Date.parse(record.timestamp) < end - query.days * DAY,
            ).length
          : null,
        previousStart: query.compare ? new Date(start - query.days * DAY).toISOString() : null,
        previousAdditions: null,
        previousDeletions: null,
        recordIds: records.map(record => record.id),
        recordIdsTruncated: false,
      };
    });
    return {
      boardId,
      revision: saved.revision,
      snapshotId: `${boardId}:${saved.revision}:${this.generation}`,
      updatedAt: new Date(END).toISOString(),
      query: { ...query },
      refresh: this.refresh,
      scope: {
        since: new Date(since).toISOString(),
        until: new Date(END).toISOString(),
        timezone: "UTC",
      },
      coverage: {
        source: "git",
        complete: false,
        note: this.collected
          ? "Some line evidence is unavailable. Git remote-tracking refs were read without fetching."
          : "Refresh sources to collect evidence.",
        repositories: this.configured
          ? ["sample/api", "sample/web"].map(repository => ({
              repository,
              head: "a".repeat(40),
              ref: "refs/remotes/origin/main",
              shallow: false,
              partial: true,
              historyComplete: true,
              linesComplete: false,
              errors: ["Line evidence is incomplete."],
            }))
          : [],
      },
      configuration: {
        revision: 1,
        repositories: this.configured ? ["sample/api", "sample/web"] : [],
        needsRefresh: !this.collected,
      },
      collectedAt: this.collected ? new Date(END + this.generation * 1000).toISOString() : null,
      buckets,
      totals: {
        commits: current.length,
        additions: buckets.reduce((sum, item) => sum + item.additions, 0),
        deletions: buckets.reduce((sum, item) => sum + item.deletions, 0),
        unknownLineCommits: buckets.reduce((sum, item) => sum + item.unknownLineCommits, 0),
        previousCommits: query.compare ? previous.length : null,
        previousAdditions: null,
        previousDeletions: null,
      },
      repositories: [],
      highlights: [],
      contributors: { total: 0, new: null },
      interval: "day",
      historyStart: null,
    };
  }

  people(snapshot: BoardSnapshot): PersonSummary[] {
    const people = new Map<string, PersonSummary>();
    const person = (identity: string, name: string): PersonSummary => {
      const id = `git:${identity}`;
      if (!people.has(id))
        people.set(id, {
          id,
          name,
          identity,
          commits: 0,
          previousCommits: null,
          additions: 0,
          deletions: 0,
          unknownLineCommits: 0,
          repositories: [],
          series: [],
          lineSeries: [],
          previousAdditions: null,
          previousDeletions: null,
          lastCommitAt: new Date(END).toISOString(),
          newInPeriod: null,
        });
      return people.get(id)!;
    };
    if (!this.collected) return [];
    for (const record of this.records.filter(
      record =>
        (snapshot.query.repository === "all" || record.repository === snapshot.query.repository) &&
        record.timestamp >= snapshot.scope.since &&
        record.timestamp < snapshot.scope.until,
    )) {
      const summary = person(record.email, record.contributor);
      summary.commits += 1;
      summary.additions += record.additions ?? 0;
      summary.deletions += record.deletions ?? 0;
      summary.unknownLineCommits += record.additions === null || record.deletions === null ? 1 : 0;
      if (!summary.repositories.includes(record.repository))
        summary.repositories.push(record.repository);
    }
    return [...people.values()].sort(
      (a, b) => b.commits - a.commits || a.identity.localeCompare(b.identity),
    );
  }

  async tool(params: {
    name: string;
    arguments?: Record<string, unknown>;
  }): Promise<CallToolResult> {
    const args = params.arguments ?? {};
    if (params.name === "refresh_sources") {
      await this.refreshOperation?.();
      if (this.refreshFailure)
        return { isError: true, content: [{ type: "text", text: this.refreshFailure }] };
      this.collected = true;
      this.generation += 1;
      return {
        content: [],
        structuredContent: { collectionId: `collection-${this.generation}`, complete: false },
      };
    }
    const boardId = String(args.board_id);
    const snapshot = this.snapshot(boardId);
    if (params.name === "read_board")
      return {
        content: [],
        structuredContent:
          args.known_snapshot_id === snapshot.snapshotId
            ? { unchanged: true, snapshotId: snapshot.snapshotId, refresh: snapshot.refresh }
            : { ...snapshot },
      };
    if (params.name === "update_board") {
      const saved = this.boards.get(boardId)!;
      if (args.expected_revision !== saved.revision)
        return { isError: true, content: [{ type: "text", text: "Read the current revision." }] };
      saved.revision += 1;
      saved.query = {
        ...saved.query,
        ...(args.repository === undefined ? {} : { repository: String(args.repository) }),
        ...(args.days === undefined ? {} : { days: args.days as 7 | 14 }),
        ...(args.compare === undefined ? {} : { compare: Boolean(args.compare) }),
      };
      return { content: [], structuredContent: { ...this.snapshot(boardId) } };
    }
    if (args.snapshot_id !== snapshot.snapshotId)
      return { isError: true, content: [{ type: "text", text: "The selected snapshot changed." }] };
    if (params.name === "query_people") {
      await this.delayPeople?.(args);
      const people = this.people(snapshot);
      const signature = snapshot.snapshotId;
      let offset = 0;
      if (args.cursor) {
        const decoded = JSON.parse(Buffer.from(String(args.cursor), "base64url").toString("utf8"));
        if (decoded[0] !== signature)
          return {
            isError: true,
            content: [{ type: "text", text: "The people cursor changed scope." }],
          };
        offset = decoded[1];
      }
      const nextOffset = offset + 3;
      const result: PeopleResult = {
        boardId,
        revision: snapshot.revision,
        snapshotId: snapshot.snapshotId,
        query: snapshot.query,
        scope: snapshot.scope,
        coverage: snapshot.coverage,
        people: people.slice(offset, nextOffset),
        totalPeople: people.length,
        nextCursor:
          people.length > nextOffset
            ? Buffer.from(JSON.stringify([signature, nextOffset])).toString("base64url")
            : null,
      };
      this.completedPeople.push(args);
      return { content: [], structuredContent: { ...result } };
    }
    assert.equal(params.name, "query_evidence");
    await this.delayEvidence?.(args);
    const personId = args.person_id as string | undefined;
    const selectedPerson = personId
      ? this.people(snapshot).find(person => person.id === personId)
      : undefined;
    if (personId && !selectedPerson)
      return {
        isError: true,
        content: [{ type: "text", text: "The selected person is unavailable." }],
      };
    const bucket = snapshot.buckets.find(item => item.start === args.bucket_start);
    const records = this.collected
      ? this.records
          .filter(
            record =>
              (snapshot.query.repository === "all" ||
                record.repository === snapshot.query.repository) &&
              (!selectedPerson || record.email === selectedPerson.identity) &&
              record.timestamp >= (bucket?.start ?? snapshot.scope.since) &&
              record.timestamp < (bucket?.end ?? snapshot.scope.until),
          )
          .sort((a, b) => b.timestamp.localeCompare(a.timestamp) || a.id.localeCompare(b.id))
      : [];
    const signature = JSON.stringify([
      snapshot.snapshotId,
      args.bucket_start ?? null,
      personId ?? null,
    ]);
    let offset = 0;
    if (args.cursor) {
      const decoded = JSON.parse(Buffer.from(String(args.cursor), "base64url").toString("utf8"));
      if (decoded[0] !== signature)
        return {
          isError: true,
          content: [{ type: "text", text: "The evidence cursor changed scope." }],
        };
      offset = decoded[1];
    }
    const nextOffset = offset + 3;
    const evidence: EvidenceResult = {
      boardId,
      revision: snapshot.revision,
      snapshotId: snapshot.snapshotId,
      query: snapshot.query,
      scope: snapshot.scope,
      coverage: snapshot.coverage,
      bucketStart: bucket?.start ?? null,
      selectedPersonId: personId,
      records: records.slice(offset, nextOffset),
      nextCursor:
        records.length > nextOffset
          ? Buffer.from(JSON.stringify([signature, nextOffset])).toString("base64url")
          : null,
      totalRecords: records.length,
    };
    this.completedEvidence.push(args);
    return { content: [], structuredContent: { ...evidence } };
  }
}

async function panel(
  workspace: Workspace,
  initial: Omit<BoardSnapshot, "initialView"> & {
    initialView?: BoardSnapshot["initialView"] | "pullRequests";
  },
  contextSupport: ContextSupport = "structured",
  options: { waitForInitialContext?: boolean; initialResult?: Promise<void> } = {},
) {
  const html = await readFile(new URL("../bundle/board.html", import.meta.url), "utf8");
  const host = new JSDOM("<!doctype html><html><body></body></html>");
  const contexts: ContextUpdate[] = [];
  const messages: ChatMessage[] = [];
  const calls: Array<{ name: string; arguments?: Record<string, unknown> }> = [];
  const errors: string[] = [];
  let guest: JSDOM | undefined;
  let closed = false;
  let initialized = false;
  let rejectContext = false;
  let rejectMessage = false;
  const transport: Transport = {
    async start() {},
    async close() {
      transport.onclose?.();
    },
    async send(message: JSONRPCMessage) {
      queueMicrotask(() => {
        if (!guest || closed) return;
        guest.window.dispatchEvent(
          new guest.window.MessageEvent("message", {
            data: structuredClone(message),
            source: host.window as unknown as MessageEventSource,
          }),
        );
      });
    },
  };
  host.window.postMessage = ((message: unknown) => {
    queueMicrotask(() => {
      if (!closed) transport.onmessage?.(structuredClone(message) as JSONRPCMessage);
    });
  }) as typeof host.window.postMessage;
  const updateModelContext =
    contextSupport === "structured"
      ? { text: {}, structuredContent: {} }
      : contextSupport === "text"
        ? { text: {} }
        : {};
  const bridge = new AppBridge(
    null,
    { name: "BigBoard test host", version: "1.0.0" },
    { serverTools: {}, updateModelContext, message: { text: {} } },
    { hostContext: { theme: "light", displayMode: "inline", locale: "en-US", timeZone: "UTC" } },
  );
  bridge.oncalltool = async params => {
    calls.push(params);
    return workspace.tool(params);
  };
  bridge.onupdatemodelcontext = async params => {
    if (rejectContext) throw new Error("Context sharing unavailable");
    contexts.push(params);
    return {};
  };
  bridge.onmessage = async params => {
    if (rejectMessage) return { isError: true };
    messages.push(params);
    return {};
  };
  bridge.oninitialized = () => {
    initialized = true;
    void bridge
      .sendToolInput({ arguments: {} })
      .then(() =>
        options.initialResult
          ? options.initialResult.then(() =>
              bridge.sendToolResult({ content: [], structuredContent: { ...initial } }),
            )
          : bridge.sendToolResult({ content: [], structuredContent: { ...initial } }),
      )
      .catch(error => errors.push(String(error)));
  };
  await bridge.connect(transport);
  guest = new JSDOM(html, {
    url: "https://bigboard.test/activity",
    runScripts: "dangerously",
    pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
    beforeParse(window) {
      Object.defineProperty(window, "parent", { value: host.window });
      Object.defineProperty(window, "structuredClone", { value: structuredClone });
      Object.defineProperty(window, "ResizeObserver", {
        value: class {
          observe() {}
          unobserve() {}
          disconnect() {}
        },
      });
      window.addEventListener("error", event => errors.push(String(event.error ?? event.message)));
    },
  });
  await waitFor(
    () =>
      initialized &&
      (options.waitForInitialContext === false
        ? Boolean(guest?.window.document.querySelector('nav[aria-label="Board views"]'))
        : (contexts.length > 0 && Boolean(guest?.window.document.querySelector(".toolbar"))) ||
          (contextSupport === "none" &&
            Boolean(guest?.window.document.querySelector('[role="alert"]')))),
    "MCP Apps handshake and initial context",
  );
  const document = guest.window.document;
  const selectedContext = (): SelectionContext => {
    const context = contexts.at(-1);
    if (context?.structuredContent) return context.structuredContent as unknown as SelectionContext;
    const text = context?.content
      ?.filter(item => item.type === "text")
      .map(item => item.text)
      .join("\n");
    return text
      ? (JSON.parse(text.slice(text.indexOf("{"))) as SelectionContext)
      : (undefined as unknown as SelectionContext);
  };
  const close = async () => {
    if (closed || !guest) return;
    await bridge.teardownResource({}, { timeout: 1000 });
    guest.window.dispatchEvent(new guest.window.Event("pagehide"));
    closed = true;
    await bridge.close();
    guest.window.close();
    host.window.close();
  };
  return {
    document,
    contexts,
    messages,
    calls,
    errors,
    selectedContext,
    close,
    sendSnapshot: (snapshot: BoardSnapshot) =>
      bridge.sendToolResult({ content: [], structuredContent: { ...snapshot } }),
    rejectContext: (value: boolean) => {
      rejectContext = value;
    },
    rejectMessage: (value: boolean) => {
      rejectMessage = value;
    },
  };
}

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

test("the chart explains an interval on hover and focus, follows the keyboard, and closes details with Escape", async t => {
  const workspace = new Workspace();
  const initial = workspace.open();
  const first = await panel(workspace, initial);
  t.after(first.close);
  await waitFor(() => dailyButtons(first.document).length === 7, "Activity chart");
  const view = first.document.defaultView!;
  const columns = () => dailyButtons(first.document);
  const tooltip = () => first.document.querySelector(".chart-tooltip");
  const busiest = initial.buckets.reduce((best, bucket) =>
    bucket.commits > best.commits ? bucket : best,
  );
  const index = initial.buckets.indexOf(busiest);
  assert.equal(tooltip(), null);
  assert.deepEqual(
    columns().map(column => column.tabIndex),
    [-1, -1, -1, -1, -1, -1, 0],
  );
  assert.match(
    columns()[index].getAttribute("aria-label") ?? "",
    new RegExp(`: ${busiest.commits} commits?$`),
  );
  for (const name of ["Date range", "Chart measure"])
    assert.equal(first.document.querySelector(`[aria-label="${name}"]`)?.tagName, "FIELDSET", name);
  for (const name of ["Activity totals"])
    assert.equal(first.document.querySelector(`[aria-label="${name}"]`)?.tagName, "SECTION", name);
  columns()[index].dispatchEvent(new view.MouseEvent("mouseover", { bubbles: true }));
  await waitFor(() => tooltip() !== null, "hover tooltip");
  assert.ok(tooltip()!.textContent!.includes(`${busiest.commits} commits`));
  assert.ok(tooltip()!.textContent!.includes(`+${busiest.additions} added`));
  assert.ok(tooltip()!.textContent!.includes(`−${busiest.deletions} removed`));
  assert.equal(tooltip()!.getAttribute("aria-hidden"), "true");
  columns()[index].dispatchEvent(
    new view.MouseEvent("mouseout", { bubbles: true, relatedTarget: first.document.body }),
  );
  await waitFor(() => tooltip() === null, "tooltip dismissed");
  columns()[0].focus();
  await waitFor(() => tooltip() !== null, "focus tooltip");
  assert.ok(tooltip()!.textContent!.includes(`${initial.buckets[0].commits} commit`));
  const press = (key: string) =>
    first.document.activeElement!.dispatchEvent(
      new view.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
    );
  const tabStops = () => columns().map(column => column.tabIndex);
  assert.deepEqual(tabStops(), [0, -1, -1, -1, -1, -1, -1]);
  press("ArrowLeft");
  assert.equal(first.document.activeElement, columns()[0]);
  press("ArrowRight");
  assert.equal(first.document.activeElement, columns()[1]);
  press("End");
  assert.equal(first.document.activeElement, columns()[6]);
  await waitFor(() => tabStops().indexOf(0) === 6, "the tab stop follows focus");
  assert.equal(tabStops().filter(stop => stop === 0).length, 1);
  press("ArrowRight");
  assert.equal(first.document.activeElement, columns()[6]);
  press("Home");
  assert.equal(first.document.activeElement, columns()[0]);
  await waitFor(
    () => tooltip()?.textContent?.includes(`${initial.buckets[0].commits} commit`) === true,
    "tooltip follows focus",
  );
  assert.equal(first.calls.filter(call => call.name === "query_evidence").length, 0);
  columns()[index].focus();
  columns()[index].click();
  await waitFor(
    () =>
      first.document.querySelector('[aria-label="Activity evidence"]') !== null &&
      first.selectedContext()?.bucketStart === busiest.start,
    "selected interval",
  );
  press("Escape");
  await waitFor(
    () =>
      first.document.querySelector('[aria-label="Activity evidence"]') === null &&
      first.selectedContext()?.bucketStart === null,
    "Escape closes details",
  );
  await waitFor(
    () => first.document.activeElement === columns()[index],
    "focus returns to the interval",
  );
  press("Escape");
  assert.equal(first.selectedContext().bucketStart, null);
  assert.deepEqual(first.errors, []);
});

test("the chart measure switches between commits and lines and tells the conversation", async t => {
  const workspace = new Workspace();
  const initial = workspace.open();
  const first = await panel(workspace, initial);
  t.after(first.close);
  await waitFor(() => dailyButtons(first.document).length === 7, "Activity chart");
  const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
  const heading = () => first.document.querySelector(".chart-heading h2")?.textContent;
  const counts = () =>
    [...first.document.querySelectorAll(".column-count")].map(item => item.textContent);
  assert.equal(heading(), "Commits by author date");
  assert.equal(button(first.document, "Commits").getAttribute("aria-pressed"), "true");
  assert.equal(first.selectedContext().metric, undefined);
  assert.equal(first.document.querySelectorAll(".line-stack").length, 0);
  assert.deepEqual(
    counts(),
    initial.buckets.map(bucket => String(bucket.commits)),
  );
  button(first.document, "Lines").click();
  await waitFor(
    () =>
      heading() === "Lines changed by author date" && first.selectedContext()?.metric === "lines",
    "lines measure",
  );
  assert.equal(button(first.document, "Lines").getAttribute("aria-pressed"), "true");
  assert.deepEqual(
    counts(),
    initial.buckets.map(bucket => compact.format(bucket.additions + bucket.deletions)),
  );
  assert.equal(
    first.document.querySelectorAll(".line-stack").length,
    initial.buckets.filter(bucket => bucket.additions + bucket.deletions > 0).length,
  );
  assert.equal(
    first.document.querySelectorAll(".line-stack .additions-bar").length,
    initial.buckets.filter(bucket => bucket.additions > 0).length,
  );
  assert.ok(first.document.querySelector(".legend")?.textContent?.includes("Added"));
  assert.equal(dailyButtons(first.document).length, 7);
  assert.equal(first.selectedContext().snapshotId, initial.snapshotId);
  assert.equal(
    first.calls.some(call => call.name === "update_board"),
    false,
  );
  const bucket = initial.buckets.find(item => item.commits > 3)!;
  dailyButtons(first.document)[initial.buckets.indexOf(bucket)].click();
  await waitFor(
    () => first.selectedContext()?.bucketStart === bucket.start,
    "selection in lines measure",
  );
  assert.equal(first.selectedContext().metric, "lines");
  button(first.document, "Commits").click();
  await waitFor(
    () => heading() === "Commits by author date" && first.selectedContext()?.metric === undefined,
    "commits measure",
  );
  assert.equal(first.selectedContext().bucketStart, bucket.start);
  assert.equal(first.document.querySelectorAll(".line-stack").length, 0);
  assert.equal(first.messages.length, 0);
  assert.deepEqual(first.errors, []);
});

test("People ranks by lines on request, asks the server for that order, and returns to commits", async t => {
  const workspace = new Workspace();
  const initial = workspace.open();
  const first = await panel(workspace, initial);
  t.after(first.close);
  button(first.document, "People").click();
  await waitFor(() => first.document.querySelectorAll(".person-row").length > 0, "People rows");
  const headline = () => first.document.querySelector(".person-numbers strong")?.textContent ?? "";
  const peopleCalls = () => first.calls.filter(call => call.name === "query_people");
  assert.match(headline(), /commits$/);
  assert.equal(peopleCalls().at(-1)!.arguments?.sort, undefined);
  assert.ok(
    first.document.querySelector(".view-instruction")?.textContent?.includes("ranked by commits"),
  );
  button(first.document, "Lines").click();
  await waitFor(
    () => peopleCalls().at(-1)?.arguments?.sort === "lines" && /lines$/.test(headline()),
    "People ranked by lines",
  );
  assert.deepEqual(peopleCalls().at(-1)!.arguments, {
    board_id: initial.boardId,
    snapshot_id: initial.snapshotId,
    sort: "lines",
  });
  assert.ok(
    first.document
      .querySelector(".view-instruction")
      ?.textContent?.includes("ranked by lines added plus removed"),
  );
  assert.match(first.document.querySelector(".person-numbers")!.textContent!, /% of lines/);
  await waitFor(
    () => first.selectedContext()?.metric === "lines" && first.selectedContext()?.view === "people",
    "lines ranking shared",
  );
  const ranked = peopleCalls().length;
  button(first.document, "Commits").click();
  await waitFor(
    () =>
      peopleCalls().length > ranked &&
      peopleCalls().at(-1)?.arguments?.sort === undefined &&
      /commits$/.test(headline()),
    "People ranked by commits",
  );
  await waitFor(() => first.selectedContext()?.metric === undefined, "commits ranking shared");
  assert.deepEqual(first.errors, []);
});
