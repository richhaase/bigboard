import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
  registerAppTool,
} from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type {
  CallToolResult,
  ServerNotification,
  ServerRequest,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { BoardStore } from "../board-store";
import { BIGBOARD_ICON_DATA_URL } from "../core/branding";
import { COLLECTION_DAYS } from "../core/collection";
import { errorResult } from "../core/errors";
import { embedPanelData } from "../core/panel-data";
import {
  BOARD_RESOURCE_URI,
  toEvidenceSelection,
  toPeoplePage,
  toQueryPatch,
} from "../core/panel-protocol";
import { PERIOD_DAYS } from "../core/query";
import {
  AUTO_REFRESH_HOURS,
  FETCH_INTERVAL_MINUTES,
  OPEN_WAIT_SECONDS,
  progressSentence,
  RETRY_AFTER_FAILURE_MINUTES,
  type RefreshProgress,
} from "../core/refresh";
import { MAX_DISCOVERY_ROOTS } from "../core/sources";
import { APP_VERSION } from "../core/version";
import { boardText, digestText, evidenceText, peopleText } from "./agent-text";

const boardId = z.string().uuid();
const ICONS = [{ src: BIGBOARD_ICON_DATA_URL, mimeType: "image/png", sizes: ["256x256"] }];
const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
async function toolResult<T extends object>(
  operation: () => T | Promise<T>,
  format: (value: T) => string = JSON.stringify,
): Promise<CallToolResult> {
  try {
    const value = await operation();
    return {
      content: [{ type: "text", text: format(value) }],
      structuredContent: value as Record<string, unknown>,
    };
  } catch (error) {
    return errorResult(error);
  }
}
function panelHtml(html: string, store: BoardStore): string {
  try {
    return embedPanelData(html, store.panelWorkspace());
  } catch {
    return html;
  }
}
type ToolExtra = RequestHandlerExtra<ServerRequest, ServerNotification>;

function progressNotifier(extra: ToolExtra): (progress: RefreshProgress) => void {
  const progressToken = extra._meta?.progressToken;
  let lastProgress = -1;
  return progress => {
    const completed = progress.git.completedRepositories;
    if (progressToken === undefined || completed <= lastProgress) return;
    lastProgress = completed;
    extra
      .sendNotification({
        method: "notifications/progress",
        params: {
          progressToken,
          progress: completed,
          total: progress.git.totalRepositories,
          message: progressSentence(progress.message, completed, progress.git.totalRepositories),
        },
      })
      .catch(() => {});
  };
}

function registerBoardResource(server: McpServer, html: string, store: BoardStore): void {
  const resourceMeta = {
    ui: { csp: { connectDomains: [], resourceDomains: [] }, prefersBorder: true },
  };
  registerAppResource(
    server,
    "BigBoard",
    BOARD_RESOURCE_URI,
    {
      description: "Activity and People views for configured repositories",
      icons: ICONS,
      _meta: resourceMeta,
    },
    async () => ({
      contents: [
        {
          uri: BOARD_RESOURCE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: panelHtml(html, store),
          _meta: resourceMeta,
        },
      ],
    }),
  );
}

function registerBoardTools(server: McpServer, store: BoardStore): void {
  registerAppTool(
    server,
    "open_board",
    {
      title: "Open BigBoard",
      description: `Open Activity or People for configured repositories. Omit board_id for an independent board or provide its exact ID to reopen it. Opening first fetches each clone's default branch from its remote, unless it was fetched in the last ${FETCH_INTERVAL_MINUTES} minutes or fetching is off, then collects the clones that changed, so the board opens current. This usually takes a few seconds and is limited to about ${OPEN_WAIT_SECONDS} seconds. It is skipped when the server runs with BIGBOARD_AUTO_REFRESH=0 and within ${RETRY_AFTER_FAILURE_MINUTES} minutes of a refresh that failed or was cancelled. Clones that cannot be fetched keep their last fetched history and are marked in the board's coverage. When nothing has been collected or the collection is over ${AUTO_REFRESH_HOURS} hours old, opening starts a background fetch and collection; read_board shows its progress.`,
      inputSchema: z.strictObject({
        board_id: boardId.optional(),
        view: z.enum(["activity", "people"]).optional(),
      }),
      annotations: { ...annotations, readOnlyHint: false, openWorldHint: true },
      _meta: { ui: { resourceUri: BOARD_RESOURCE_URI, visibility: ["model", "app"] } },
    },
    ({ board_id, view }) =>
      toolResult(async () => {
        await store.bringUpToDate();
        return { ...(await store.open(board_id)), initialView: view ?? "activity" };
      }, boardText),
  );
  server.registerTool(
    "read_board",
    {
      title: "Read BigBoard",
      description:
        "Read the board snapshot and Git collection progress. Pass known_snapshot_id while polling to receive only the current progress when the snapshot matches.",
      inputSchema: z.strictObject({ board_id: boardId, known_snapshot_id: z.string().optional() }),
      annotations,
      _meta: { ui: { visibility: ["model", "app"] } },
    },
    ({ board_id, known_snapshot_id }) =>
      toolResult(
        () => store.read(board_id, known_snapshot_id),
        board =>
          "unchanged" in board
            ? `Snapshot ${board.snapshotId} is current. ${board.refresh?.message ?? ""}`.trimEnd()
            : boardText(board),
      ),
  );
  server.registerTool(
    "update_board",
    {
      title: "Update BigBoard view",
      description:
        "Change this board's viewing filters and comparison using its latest expected_revision. Repository must be all or an ID in list_sources. Viewing changes never change collected repositories or perform network requests.",
      inputSchema: z.strictObject({
        board_id: boardId,
        expected_revision: z.number().int().positive(),
        days: z
          .union(PERIOD_DAYS.map(days => z.literal(days)))
          .optional()
          .describe(
            "Period length in days: 1, 7, 14, 30, 90 or 180. A period ends at the last collection time and is that many calendar days in this machine's time zone: the day of that collection so far plus the days before it. 1 is the clock hour of that collection so far plus the 23 hours before it. Intervals are hourly for 1, daily through 30, and weekly from Sunday beyond.",
          ),
        repository: z.string().min(1).optional(),
        compare: z.boolean().optional(),
      }),
      annotations: { ...annotations, readOnlyHint: false },
      _meta: { ui: { visibility: ["model", "app"] } },
    },
    ({ board_id, expected_revision, days, repository, compare }) =>
      toolResult(
        () =>
          store.update(
            board_id,
            expected_revision,
            toQueryPatch({ board_id, expected_revision, days, repository, compare }),
          ),
        boardText,
      ),
  );
  server.registerTool(
    "query_evidence",
    {
      title: "Inspect BigBoard evidence",
      description:
        "Page commits by author date for the selected board snapshot. Optionally filter by a selected chart interval or a contributor ID from query_people. Reuse nextCursor with the same snapshot and selection.",
      inputSchema: z.strictObject({
        board_id: boardId,
        snapshot_id: z.string(),
        bucket_start: z.string().optional(),
        person_id: z.string().optional(),
        cursor: z.string().optional(),
      }),
      annotations,
      _meta: { ui: { visibility: ["model", "app"] } },
    },
    ({ board_id, snapshot_id, bucket_start, cursor, person_id }) =>
      toolResult(
        () =>
          store.evidence(
            board_id,
            snapshot_id,
            toEvidenceSelection({ board_id, snapshot_id, bucket_start, cursor, person_id }),
          ),
        evidenceText,
      ),
  );
  server.registerTool(
    "query_people",
    {
      title: "Inspect BigBoard people",
      description:
        "Page contributors for an exact snapshot. Groups commits and known line counts within the board period by mailmapped author email, ranked by commits or, with sort:lines, by lines added plus removed. Pass a contributor's id as person_id to query_evidence. Reuse nextCursor with the same snapshot and sort to read more contributors.",
      inputSchema: z.strictObject({
        board_id: boardId,
        snapshot_id: z.string(),
        cursor: z.string().optional(),
        sort: z.enum(["commits", "lines"]).optional(),
      }),
      annotations,
      _meta: { ui: { visibility: ["model", "app"] } },
    },
    ({ board_id, snapshot_id, cursor, sort }) =>
      toolResult(
        () =>
          store.people(
            board_id,
            snapshot_id,
            toPeoplePage({ board_id, snapshot_id, cursor, sort }),
          ),
        peopleText,
      ),
  );
  server.registerTool(
    "query_areas",
    {
      title: "Inspect BigBoard areas",
      description:
        "List up to 12 most-changed areas (repository plus up to two leading directories) for an exact board snapshot, counted from up to 25 paths per commit.",
      inputSchema: z.strictObject({ board_id: boardId, snapshot_id: z.string() }),
      annotations,
      _meta: { ui: { visibility: ["model", "app"] } },
    },
    ({ board_id, snapshot_id }) => toolResult(() => store.areas(board_id, snapshot_id)),
  );
  server.registerTool(
    "summarize_activity",
    {
      title: "Summarize BigBoard activity",
      description: `Answer "what happened" in one call without opening a board: totals, change from the previous period, commits per interval, repositories with recent commit subjects, contributors, new contributors, most-changed areas, and highlights for the last 1 to ${COLLECTION_DAYS} days of the existing collection. Reads collected data only; call refresh_sources first to fetch and collect newer commits.`,
      inputSchema: z.strictObject({
        days: z
          .number()
          .int()
          .min(1)
          .max(COLLECTION_DAYS)
          .optional()
          .describe("Period length in days. Defaults to 7."),
        repository: z
          .string()
          .min(1)
          .optional()
          .describe("all, or an ID from list_sources. Defaults to all."),
        compare: z
          .boolean()
          .optional()
          .describe("Compare with the preceding equal period. Defaults to true."),
      }),
      annotations,
      _meta: { ui: { visibility: ["model"] } },
    },
    ({ days, repository, compare }) =>
      toolResult(() => store.digest({ days, repository, compare }), digestText),
  );
}

function registerSourceTools(server: McpServer, store: BoardStore): void {
  server.registerTool(
    "discover_sources",
    {
      title: "Discover BigBoard sources",
      description:
        "Search folders, up to four levels deep, for existing local clones with a github.com remote and a known remote default branch. Read-only: returns each clone's repository ID and path and whether it is already configured. Pass chosen paths to configure_sources.",
      inputSchema: z.strictObject({
        roots: z
          .array(z.string().min(1))
          .min(1)
          .max(MAX_DISCOVERY_ROOTS)
          .describe("Absolute folders to search, such as a source directory."),
      }),
      annotations,
      _meta: { ui: { visibility: ["model"] } },
    },
    ({ roots }) => toolResult(() => store.discover(roots)),
  );
  server.registerTool(
    "list_sources",
    {
      title: "List BigBoard sources",
      description:
        "Read the saved repository selection, its revision, and whether fetching is off (fetch: false). Paths refer to existing local clones, separate from each board's saved viewing filters.",
      inputSchema: z.strictObject({}),
      annotations,
      _meta: { ui: { visibility: ["model"] } },
    },
    () => toolResult(() => store.sources()),
  );
  server.registerTool(
    "configure_sources",
    {
      title: "Configure BigBoard sources",
      description:
        "Change the saved repository selection. Use add_paths and remove (repository IDs) to adjust it, paths to replace it entirely, or import_native:true to copy native BigBoard selected repositories read-only. Pass fetch:false to stop BigBoard fetching clones, or fetch:true to resume; on its own it keeps collected data. Pass expected_revision from list_sources to avoid overwriting changed settings. Any call that sets the selection clears collected data, even when the selection ends up the same, and returns boards filtered to a removed repository to all repositories. Configuring never fetches or modifies clones.",
      inputSchema: z.strictObject({
        paths: z.array(z.string().min(1)).max(100).optional(),
        add_paths: z.array(z.string().min(1)).max(100).optional(),
        remove: z.array(z.string().min(1)).max(100).optional(),
        import_native: z.boolean().optional(),
        fetch: z.boolean().optional(),
        expected_revision: z.number().int().nonnegative().optional(),
      }),
      annotations: { ...annotations, readOnlyHint: false },
      _meta: { ui: { visibility: ["model"] } },
    },
    ({ paths, add_paths, remove, import_native, fetch, expected_revision }) =>
      toolResult(() =>
        store.configure({
          paths,
          importNative: import_native,
          add: add_paths,
          remove,
          fetch,
          expectedRevision: expected_revision,
        }),
      ),
  );
  server.registerTool(
    "refresh_sources",
    {
      title: "Refresh BigBoard sources",
      description: `Fetch each configured clone's default branch from its remote into its remote-tracking ref, unless fetching is off, then collect ${COLLECTION_DAYS} days of Git history by author date from those refs. Fetching never prompts and changes no local branch, working tree, index or Git config. Saves the collection time and coverage, and lists clones that could not be fetched in notFetched. May take up to 150 seconds. If this server or another BigBoard process is already collecting the current sources, waits for that collection and returns its result with joined:true instead of starting another. Use read_board or request MCP progress notifications to track the refresh.`,
      inputSchema: z.strictObject({}),
      annotations: { ...annotations, readOnlyHint: false, openWorldHint: true },
      _meta: { ui: { visibility: ["model", "app"] } },
    },
    (_, extra) => toolResult(() => store.refresh(extra.signal, progressNotifier(extra))),
  );
}

export function createBigboardServer(html: string, store: BoardStore): McpServer {
  const server = new McpServer({
    name: "bigboard",
    title: "BigBoard",
    version: APP_VERSION,
    icons: ICONS,
  });
  registerBoardResource(server, html, store);
  registerBoardTools(server, store);
  registerSourceTools(server, store);
  return server;
}
