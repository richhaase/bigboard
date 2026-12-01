import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { BoardError, BoardStore } from "./core";
import { embedPanelData } from "./panel-data";
import { APP_VERSION, AUTO_REFRESH_HOURS, BOARD_RESOURCE_URI, COLLECTION_DAYS, PERIOD_DAYS, type ActivityDigest, type BoardSnapshot, type EvidenceResult, type PeopleResult } from "./shared";
import { BIGBOARD_ICON_DATA_URL } from "./branding";

const boardId = z.string().uuid();
const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
function boardText(board: BoardSnapshot): string {
  return `BigBoard ${board.boardId}, revision ${board.revision}, snapshot ${board.snapshotId}. ${board.query.repository}, ` +
    `[${board.scope.since}, ${board.scope.until}) UTC. ${board.totals.commits} recorded non-merge commits. ` +
    `${board.totals.unknownLineCommits} commits have unknown line counts. ${board.initialView ? `Opening ${board.initialView}. ` : ""}${board.coverage.note}` +
    (board.refresh ? ` ${board.refresh.message} Git repositories checked ${board.refresh.git.completedRepositories}/${board.refresh.git.totalRepositories}.` : "");
}
function evidenceText(evidence: EvidenceResult): string {
  return `Commit evidence for board ${evidence.boardId}, snapshot ${evidence.snapshotId}. ` +
    (evidence.selectedPersonId ? `Selected contributor ${evidence.selectedPersonId}. ` : "") +
    (evidence.bucketStart ? `Selected interval starting ${evidence.bucketStart}. ` : "Whole board period. ") +
    `${evidence.records.length}/${evidence.totalRecords} commit records on this page. ` +
    `${evidence.coverage.note}\n${JSON.stringify({ records: evidence.records, nextCursor: evidence.nextCursor })}`;
}
function peopleText(people: PeopleResult): string {
  return `Contributors for board ${people.boardId}, snapshot ${people.snapshotId}. Contributors are grouped by mailmapped author email. ` +
    `${people.people.length}/${people.totalPeople} people on this page. ${people.coverage.note}\n${JSON.stringify({ people: people.people, nextCursor: people.nextCursor })}`;
}
function change(current: number, previous: number | null | undefined): string {
  if (previous === null || previous === undefined) return "";
  const difference = current - previous;
  return ` (${difference > 0 ? "+" : ""}${difference} vs ${previous} in the previous period)`;
}
export function digestText(digest: ActivityDigest): string {
  const { totals } = digest;
  const lines = [
    `BigBoard digest: ${digest.query.repository === "all" ? "all configured repositories" : digest.query.repository}, last ${digest.query.days} day${digest.query.days === 1 ? "" : "s"}, [${digest.scope.since}, ${digest.scope.until}) UTC.`,
    digest.collectedAt ? `Collected ${digest.collectedAt}. ${digest.coverage.note}` : digest.coverage.note,
    `Totals: ${totals.commits} non-merge commits${change(totals.commits, totals.previousCommits)}, +${totals.additions}/-${totals.deletions} lines${totals.unknownLineCommits ? ` (${totals.unknownLineCommits} commits have unknown line counts)` : ""}, ${digest.contributors.total} contributors${digest.contributors.new === null ? "" : `, ${digest.contributors.new} new in this period`}, ${digest.repositories.length + digest.otherRepositories} active repositories.`,
  ];
  if (digest.query.compare && totals.previousCommits === null && digest.collectedAt) lines.push("The previous period is not fully collected, so no comparison is given.");
  const stale = digest.coverage.repositories.filter(repo => repo.fetchedAt).sort((a, b) => a.fetchedAt!.localeCompare(b.fetchedAt!))[0];
  if (stale) lines.push(`Oldest recorded fetch: ${stale.repository} at ${stale.fetchedAt}. BigBoard reads local tracking refs and never fetches.`);
  if (digest.highlights.length) {
    lines.push("", "Highlights:");
    for (const item of digest.highlights) lines.push(`- ${item.kind === "repository-change" ? `${item.repository} moved most` : `${item.kind === "peak" ? "Busiest" : "Largest change in"} ${digest.interval} starting ${item.bucketStart}`}: ${item.commits} commits${change(item.commits, item.previousCommits)}`);
  }
  if (digest.repositories.length) {
    lines.push("", "Repositories:");
    for (const repo of digest.repositories) {
      lines.push(`- ${repo.repository}: ${repo.commits} commits${change(repo.commits, repo.previousCommits)}, +${repo.additions ?? 0}/-${repo.deletions ?? 0}, ${repo.people ?? 0} contributors`);
      for (const commit of repo.recent) lines.push(`  - ${commit.timestamp.slice(0, 10)} ${commit.sha} ${commit.contributor}: ${commit.subject}`);
    }
    if (digest.otherRepositories) lines.push(`- and ${digest.otherRepositories} more repositories`);
  }
  if (digest.people.length) {
    lines.push("", "People:");
    for (const person of digest.people) {
      lines.push(`- ${person.name} <${person.identity}>${person.newInPeriod ? " (new)" : ""}: ${person.commits} commits${change(person.commits, person.previousCommits)}, +${person.additions}/-${person.deletions}, in ${person.repositories.join(", ")}`);
      for (const subject of person.recent) lines.push(`  - ${subject}`);
    }
    if (digest.otherPeople) lines.push(`- and ${digest.otherPeople} more contributors`);
  }
  if (digest.areas.length) {
    lines.push("", "Most-changed areas (from up to 25 paths per commit):");
    for (const area of digest.areas) lines.push(`- ${area.repository} ${area.area}: ${area.commits} commits, +${area.additions}/-${area.deletions}`);
  }
  return lines.join("\n");
}
async function result<T extends object>(operation: () => Promise<T>, format: (value: T) => string = JSON.stringify): Promise<CallToolResult> {
  try {
    const value = await operation();
    return { content: [{ type: "text", text: format(value) }], structuredContent: value as Record<string, unknown> };
  } catch (error) {
    const code = error instanceof BoardError ? error.code : "source_error";
    const message = error instanceof BoardError ? error.message : "BigBoard could not complete the operation. Check the configured clone paths and Git availability, then retry.";
    return { isError: true, content: [{ type: "text", text: message }], structuredContent: { error: { code, message } } };
  }
}
function panelHtml(html: string, store: BoardStore): string {
  try { return embedPanelData(html, store.panelWorkspace()); }
  catch { return html; }
}
export function createBigboardServer(html: string, store: BoardStore): McpServer {
  const icons = [{ src: BIGBOARD_ICON_DATA_URL, mimeType: "image/png", sizes: ["1254x1254"] }];
  const server = new McpServer({ name: "bigboard", title: "BigBoard", version: APP_VERSION, icons });
  const resourceMeta = { ui: { csp: { connectDomains: [], resourceDomains: [] }, prefersBorder: true } };
  registerAppResource(server, "BigBoard", BOARD_RESOURCE_URI,
    { description: "Activity and People views for configured repositories", icons, _meta: resourceMeta },
    async () => ({ contents: [{ uri: BOARD_RESOURCE_URI, mimeType: RESOURCE_MIME_TYPE, text: panelHtml(html, store), _meta: resourceMeta }] }));
  registerAppTool(server, "open_board", {
    title: "Open BigBoard", description: `Open Activity or People for configured repositories. Omit board_id for an independent board or provide its exact ID to reopen it. When nothing has been collected or the collection is over ${AUTO_REFRESH_HOURS} hours old, opening starts a background collection from local clones; read_board shows its progress.`,
    inputSchema: { board_id: boardId.optional(), view: z.enum(["activity", "people"]).optional() }, annotations: { ...annotations, readOnlyHint: false }, _meta: { ui: { resourceUri: BOARD_RESOURCE_URI, visibility: ["model", "app"] } },
  }, ({ board_id,view }) => result(async () => { store.refreshIfStale(); return { ...await store.open(board_id), initialView: view ?? "activity" }; }, boardText));
  server.registerTool("read_board", {
    title: "Read BigBoard", description: "Read the board snapshot and Git collection progress. Pass known_snapshot_id while polling to receive only the current progress when the snapshot matches.",
    inputSchema: { board_id: boardId, known_snapshot_id: z.string().optional() }, annotations, _meta: { ui: { visibility: ["model", "app"] } },
  }, ({ board_id, known_snapshot_id }) => result(() => store.read(board_id, known_snapshot_id), board =>
    "unchanged" in board ? `Snapshot ${board.snapshotId} is current. ${board.refresh?.message ?? ""}`.trimEnd() : boardText(board)));
  server.registerTool("update_board", {
    title: "Update BigBoard view", description: "Change this board's viewing filters and comparison using its latest expected_revision. Repository must be all or an ID in list_sources. Viewing changes never change collected repositories or perform network requests.",
    inputSchema: { board_id: boardId, expected_revision: z.number().int().positive(), days: z.union(PERIOD_DAYS.map(days => z.literal(days))).optional().describe("Period length in days: 1, 7, 14, 30, 90 or 180. Intervals are hourly for 1, daily through 30, and weekly beyond."), repository: z.string().min(1).optional(), compare: z.boolean().optional() },
    annotations: { ...annotations, readOnlyHint: false }, _meta: { ui: { visibility: ["model", "app"] } },
  }, ({ board_id,expected_revision,days,repository,compare }) => result(() => store.update(board_id,expected_revision,{ ...(days === undefined ? {} : { days }), ...(repository === undefined ? {} : { repository }), ...(compare === undefined ? {} : { compare }) }), boardText));
  server.registerTool("query_evidence", {
    title: "Inspect BigBoard evidence", description: "Page commits by author date for the selected board snapshot. Optionally filter by a selected chart interval or a contributor ID from query_people. Reuse nextCursor with the same snapshot and selection.",
    inputSchema: z.strictObject({ board_id: boardId, snapshot_id: z.string(), bucket_start: z.string().optional(), person_id: z.string().min(1).max(8192).optional(), cursor: z.string().optional() }), annotations, _meta: { ui: { visibility: ["model", "app"] } },
  }, ({ board_id, snapshot_id, bucket_start, cursor, person_id }) => result(() => store.evidence(board_id, snapshot_id, bucket_start, cursor, person_id), evidenceText));
  server.registerTool("query_people", {
    title: "Inspect BigBoard people", description: "Page contributors for an exact snapshot. Groups commits and known line counts within the board period by mailmapped author email, ranked by commits or, with sort:lines, by lines added plus removed. Pass a contributor's id as person_id to query_evidence. Reuse nextCursor with the same snapshot and sort to read more contributors.",
    inputSchema: z.strictObject({ board_id: boardId, snapshot_id: z.string(), cursor: z.string().optional(), sort: z.enum(["commits", "lines"]).optional() }), annotations, _meta: { ui: { visibility: ["model", "app"] } },
  }, ({ board_id, snapshot_id, cursor, sort }) => result(() => store.people(board_id, snapshot_id, cursor, sort), peopleText));
  server.registerTool("query_areas", {
    title: "Inspect BigBoard areas", description: "List the most-changed top-level areas (repository plus leading directories) for an exact board snapshot, counted from up to 25 paths per commit.",
    inputSchema: z.strictObject({ board_id: boardId, snapshot_id: z.string() }), annotations, _meta: { ui: { visibility: ["model", "app"] } },
  }, ({ board_id, snapshot_id }) => result(() => store.areas(board_id, snapshot_id)));
  server.registerTool("summarize_activity", {
    title: "Summarize BigBoard activity", description: `Answer "what happened" in one call without opening a board: totals, change from the previous period, repositories with recent commit subjects, contributors, new contributors, most-changed areas, and highlights for the last 1 to ${COLLECTION_DAYS} days of the existing collection. Reads collected data only; call refresh_sources first when the collection time is too old.`,
    inputSchema: z.strictObject({ days: z.number().int().min(1).max(COLLECTION_DAYS).optional().describe("Period length in days. Defaults to 7."), repository: z.string().min(1).optional().describe("all, or an ID from list_sources. Defaults to all."), compare: z.boolean().optional().describe("Compare with the preceding equal period. Defaults to true.") }), annotations,
  }, ({ days, repository, compare }) => result(() => store.digest(days ?? 7, repository ?? "all", compare ?? true), digestText));
  server.registerTool("discover_sources", {
    title: "Discover BigBoard sources", description: "Search folders, up to four levels deep, for existing local clones with a github.com remote and a known remote default branch. Read-only: returns each clone's repository ID and path and whether it is already configured. Pass chosen paths to configure_sources.",
    inputSchema: z.strictObject({ roots: z.array(z.string().min(1)).min(1).max(20).describe("Absolute folders to search, such as a source directory.") }), annotations,
  }, ({ roots }) => result(() => store.discover(roots)));
  server.registerTool("list_sources", {
    title: "List BigBoard sources", description: "Read saved collection selection and its revision. Paths refer to existing local clones, distinct from temporary viewing filters.", inputSchema: {}, annotations,
  }, () => result(async () => store.sources()));
  server.registerTool("configure_sources", {
    title: "Configure BigBoard sources", description: "Change the saved repository selection. Use add_paths and remove (repository IDs) to adjust it, paths to replace it entirely, or import_native:true to copy native BigBoard selected repositories read-only. Pass expected_revision from list_sources to avoid overwriting changed settings. Clears old collected data; does not fetch or modify clones.",
    inputSchema: { paths: z.array(z.string().min(1)).max(100).optional(), add_paths: z.array(z.string().min(1)).max(100).optional(), remove: z.array(z.string().min(1)).max(100).optional(), import_native: z.boolean().optional(), expected_revision: z.number().int().nonnegative().optional() }, annotations: { ...annotations, readOnlyHint: false },
  }, ({ paths,add_paths,remove,import_native,expected_revision }) => result(() => store.configure(paths,import_native === true,expected_revision,{ ...(add_paths === undefined ? {} : { add: add_paths }), ...(remove === undefined ? {} : { remove }) })));
  server.registerTool("refresh_sources", {
    title: "Refresh BigBoard sources", description: `Collect ${COLLECTION_DAYS} days of Git history by author date from the configured clones' local remote-tracking default branches. Saves the collection time and coverage. May take up to 150 seconds. If this server is already collecting the current sources, waits for that collection and returns its result with joined:true instead of starting another. Use read_board or request MCP progress notifications to track the refresh.`,
    inputSchema: {}, annotations: { ...annotations, readOnlyHint: false }, _meta: { ui: { visibility: ["model", "app"] } },
  }, (_,extra) => {
    let lastProgress = -1;
    return result(() => store.refresh(extra.signal, progress => {
      const progressToken = extra._meta?.progressToken;
      const completed = progress.git.completedRepositories;
      if (progressToken === undefined || completed <= lastProgress) return;
      lastProgress = completed;
      void extra.sendNotification({ method: "notifications/progress", params: { progressToken, progress: completed, total: progress.git.totalRepositories, message: `${progress.message} Git repositories checked ${completed}/${progress.git.totalRepositories}.` } }).catch(() => {});
    }));
  });
  return server;
}
