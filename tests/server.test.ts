import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { BoardStore } from "../src/board-store";
import { PANEL_DATA_CLOSE, PANEL_DATA_OPEN, panelDataFromHtml } from "../src/core/panel-data";
import { BOARD_RESOURCE_URI } from "../src/core/panel-protocol";
import type { BoardSnapshot } from "../src/core/shared";
import { createBigboardServer } from "../src/mcp/server";
import { collectedStore } from "./helpers/store";

const PANEL_TOOLS = [
  "open_board",
  "read_board",
  "update_board",
  "query_evidence",
  "query_people",
  "query_areas",
  "refresh_sources",
];
const MODEL_ONLY = ["summarize_activity", "discover_sources", "list_sources", "configure_sources"];

async function connected(t: TestContext, store: BoardStore): Promise<Client> {
  const server = createBigboardServer(
    `<html><body>${PANEL_DATA_OPEN}${PANEL_DATA_CLOSE}</body></html>`,
    store,
  );
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "server-test", version: "1.0.0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  return client;
}

function structured<T>(result: Awaited<ReturnType<Client["callTool"]>>): T {
  assert.equal(result.isError, undefined, `tool failed: ${JSON.stringify(result.content)}`);
  return result.structuredContent as T;
}

test("every tool rejects unknown arguments and the panel sees only the tools it calls", async t => {
  const client = await connected(t, await collectedStore(t));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), [...PANEL_TOOLS, ...MODEL_ONLY].sort());
  for (const tool of tools) {
    assert.equal(
      tool.inputSchema.additionalProperties,
      false,
      `${tool.name} should reject unknown arguments`,
    );
    const visibility = (tool._meta?.ui as { visibility?: string[] } | undefined)?.visibility;
    assert.deepEqual(
      visibility,
      MODEL_ONLY.includes(tool.name) ? ["model"] : ["model", "app"],
      `${tool.name} visibility`,
    );
  }
  const rejected = await client.callTool({ name: "list_sources", arguments: { extra: true } });
  assert.equal(rejected.isError, true, "an unknown argument should fail the call");
});

test("tool results carry the structured value, and store errors become a coded envelope", async t => {
  const client = await connected(t, await collectedStore(t));
  const opened = structured<BoardSnapshot>(
    await client.callTool({ name: "open_board", arguments: { view: "people" } }),
  );
  assert.equal(opened.initialView, "people");
  assert.ok(opened.totals.commits > 0, "the collected fixture should produce commits");
  const missing = await client.callTool({
    name: "read_board",
    arguments: { board_id: "11111111-1111-4111-8111-111111111111" },
  });
  assert.equal(missing.isError, true);
  assert.deepEqual(
    (missing.structuredContent as { error: { code: string } }).error.code,
    "board_not_found",
  );
  const people = structured<{ people: unknown[]; nextCursor: string | null }>(
    await client.callTool({
      name: "query_people",
      arguments: { board_id: opened.boardId, snapshot_id: opened.snapshotId, sort: "lines" },
    }),
  );
  assert.ok(people.people.length > 0, "people should be listed for the opened board");
  const digest = await client.callTool({ name: "summarize_activity", arguments: { days: 7 } });
  assert.match(
    (digest.content as Array<{ text: string }>)[0].text,
    /^BigBoard digest: all configured repositories, last 7 days/,
  );
});

test("refresh_sources reports progress to a client that asks for it", async t => {
  const client = await connected(t, await collectedStore(t));
  const progress: number[] = [];
  const result = await client.callTool({ name: "refresh_sources", arguments: {} }, undefined, {
    onprogress: update => progress.push(update.progress),
  });
  assert.equal(result.isError, undefined);
  assert.ok(progress.length > 0, "at least one progress notification should arrive");
  assert.deepEqual(
    progress,
    [...progress].sort((a, b) => a - b),
    "progress should never go backwards",
  );
});

test("the board resource embeds the collected history in the panel page", async t => {
  const client = await connected(t, await collectedStore(t));
  const resource = await client.readResource({ uri: BOARD_RESOURCE_URI });
  const content = resource.contents[0] as { text: string };
  const embedded = panelDataFromHtml(content.text);
  assert.ok(embedded, "the panel page should carry embedded data");
  assert.equal(embedded.configuration.repositories.length, 2);
  assert.ok(
    embedded.collection?.git.every(git => git.records.length > 0),
    "history embedded",
  );
  assert.ok(!content.text.includes("/private/clones"), "clone paths must not reach the panel");
});
