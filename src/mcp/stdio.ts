import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { BoardStore } from "../board-store";
import { createBigboardServer } from "./server";

async function stop(server: McpServer, store: BoardStore): Promise<void> {
  await server.close();
  store.close();
}

export function runMcp(): void {
  const store = new BoardStore();
  const server = createBigboardServer(readFileSync(join(__dirname, "board.html"), "utf8"), store);
  const shutdown = () => {
    void stop(server, store);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  server.connect(new StdioServerTransport()).catch(() => {
    process.stderr.write("BigBoard could not start its MCP connection.\n");
    store.close();
    process.exitCode = 1;
  });
}
