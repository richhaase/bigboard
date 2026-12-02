import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { AppBridge } from "@modelcontextprotocol/ext-apps/app-bridge";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { CallToolResult, JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { JSDOM, VirtualConsole } from "jsdom";
import type {
  BoardSnapshot,
  EvidenceResult,
  PeopleResult,
  PersonSummary,
  SelectionContext,
} from "../../src/core/board";
import type { ActivityRecord } from "../../src/core/collection";
import type { BoardQuery } from "../../src/core/query";
import type { RefreshProgress } from "../../src/core/refresh";
import { DAY } from "../../src/core/time";
import { waitFor } from "./wait";

export type ContextUpdate = Parameters<NonNullable<AppBridge["onupdatemodelcontext"]>>[0];
export type ChatMessage = Parameters<NonNullable<AppBridge["onmessage"]>>[0];
export type ContextSupport = "structured" | "text" | "none";
export const END = Date.parse("2026-11-17T12:00:00.000Z");

export function dailyButtons(document: Document): HTMLButtonElement[] {
  return [
    ...document.querySelectorAll<HTMLButtonElement>(
      'section[aria-label="Daily commits"] button[aria-pressed]',
    ),
  ];
}

export function button(document: Document, label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    item =>
      item.getAttribute("aria-label") === label ||
      item.textContent?.replace("↗", "").trim() === label,
  );
  assert.ok(found, `Missing ${label} button`);
  return found;
}

export function choose(document: Document, label: string, value: string): void {
  const found = [...document.querySelectorAll<HTMLSelectElement>("select")].find(
    item =>
      item.getAttribute("aria-label") === label ||
      item.closest("label")?.textContent?.startsWith(label),
  );
  assert.ok(found, `Missing ${label} select`);
  found.value = value;
  found.dispatchEvent(new document.defaultView!.Event("change", { bubbles: true }));
}

export function humanMessage(message: ChatMessage, context: SelectionContext): string {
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

export function refreshProgress(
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

export function refreshSection(document: Document): HTMLElement | null {
  return document.querySelector<HTMLElement>('[aria-label="Source refresh progress"]');
}

export function refreshButton(document: Document): HTMLButtonElement {
  const found = document.querySelector<HTMLButtonElement>("button.refresh-sources");
  assert.ok(found);
  return found;
}

export function processed(document: Document): number | null {
  return (
    document.querySelector<HTMLProgressElement>('progress[aria-label="Git repositories processed"]')
      ?.value ?? null
  );
}

export class Workspace {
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

export async function panel(
  workspace: Workspace,
  initial: Omit<BoardSnapshot, "initialView"> & {
    initialView?: BoardSnapshot["initialView"] | "pullRequests";
  },
  contextSupport: ContextSupport = "structured",
  options: { waitForInitialContext?: boolean; initialResult?: Promise<void> } = {},
) {
  const html = await readFile(new URL("../../bundle/board.html", import.meta.url), "utf8");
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
