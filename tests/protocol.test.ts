import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import type {
  ActivityDigest,
  AreasResult,
  BoardSnapshot,
  EvidenceResult,
  PeopleResult,
} from "../src/core/board";
import { panelDataFromHtml } from "../src/core/panel-data";
import { BOARD_RESOURCE_URI } from "../src/core/panel-protocol";
import type { DiscoveredRepository, SourceConfiguration } from "../src/core/sources";
import { APP_VERSION } from "../src/core/version";

const GIT_ISOLATION = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_SSH_COMMAND: "false",
  GIT_ALLOW_PROTOCOL: "file:ssh",
};
const exec = promisify(execFile);
type ToolResult = Awaited<ReturnType<Client["callTool"]>>;
function value<T>(result: ToolResult): T {
  assert.notEqual(result.isError, true, JSON.stringify(result.content));
  assert.ok(result.structuredContent);
  return result.structuredContent as unknown as T;
}
const board = (result: ToolResult) => {
  const resultBoard = value<BoardSnapshot>(result);
  assert.equal(resultBoard.coverage.source, "git");
  return resultBoard;
};

async function installation(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "bigboard-real-protocol-"));
  const installed = join(root, "installed");
  await cp(fileURLToPath(new URL("../bundle/", import.meta.url)), join(installed, "bundle"), {
    recursive: true,
  });
  const mcp = { args: ["bundle/server.cjs", "mcp"], cwd: "." };
  const bin = join(root, "bin");
  await mkdir(bin);
  const fakeGH = join(bin, "gh");
  await writeFile(fakeGH, '#!/bin/sh\necho called > "$0.called"\nexit 1\n');
  await chmod(fakeGH, 0o755);
  const paths: string[] = [];
  for (const name of ["widget", "other"]) {
    const path = join(root, name);
    await mkdir(path);
    const git = async (args: string[], date?: string) =>
      (
        await exec("git", ["-C", path, ...args], {
          encoding: "utf8",
          env: {
            ...process.env,
            ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}),
          },
        })
      ).stdout.trim();
    await git(["init", "--initial-branch=main", "--quiet"]);
    await git(["config", "user.name", "Contributor A"]);
    await git(["config", "user.email", "contributor@example.invalid"]);
    await git(["remote", "add", "origin", `https://github.com/example/${name}.git`]);
    await writeFile(join(path, "source.txt"), "first\n");
    await git(["add", "--all"]);
    await git(
      ["commit", "--quiet", "-m", "Prior week change"],
      new Date(Date.now() - 9 * 86_400_000).toISOString(),
    );
    await writeFile(join(path, "source.txt"), "first\nsecond\n");
    await git(["add", "--all"]);
    await git(
      ["commit", "--quiet", "-m", "Current week change"],
      new Date(Date.now() - 1 * 86_400_000).toISOString(),
    );
    await git(["update-ref", "refs/remotes/origin/main", await git(["rev-parse", "HEAD"])]);
    await git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
    paths.push(path);
  }
  const clients = new Set<Client>();
  const stateRoot = join(root, "state");
  const stateDirectory = join(stateRoot, "bigboard-mcp-app");
  t.after(async () => {
    await Promise.all([...clients].map(client => client.close()));
    await rm(root, { recursive: true, force: true });
  });
  const start = async (autoRefresh = false) => {
    const client = new Client({ name: "real-source-protocol-test", version: "1.0.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: mcp.args,
      cwd: resolve(installed, mcp.cwd),
      env: {
        ...getDefaultEnvironment(),
        ...GIT_ISOLATION,
        PATH: bin + delimiter + (process.env.PATH ?? ""),
        XDG_STATE_HOME: stateRoot,
        BIGBOARD_STATE_DIR: "",
        BIGBOARD_FETCH: "0",
        BIGBOARD_AUTO_REFRESH: autoRefresh ? "1" : "0",
      },
      stderr: "pipe",
    });
    let stderr = "";
    transport.stderr?.on("data", data => {
      stderr += String(data);
    });
    clients.add(client);
    try {
      await client.connect(transport);
    } catch (error) {
      await transport.close();
      throw new Error(`Installed server failed to initialize: ${String(error)}\n${stderr}`);
    }
    return client;
  };
  const stop = async (client: Client) => {
    await client.close();
    clients.delete(client);
  };
  const configure = async (client: Client) =>
    value<SourceConfiguration>(
      await client.callTool({
        name: "configure_sources",
        arguments: { paths, expected_revision: 0 },
      }),
    );
  const cli = async (...args: string[]) => {
    const environment = {
      ...getDefaultEnvironment(),
      ...GIT_ISOLATION,
      PATH: bin + delimiter + (process.env.PATH ?? ""),
      XDG_STATE_HOME: stateRoot,
      BIGBOARD_STATE_DIR: "",
      BIGBOARD_FETCH: "0",
    };
    try {
      return {
        code: 0,
        ...(await exec(process.execPath, [join(installed, "bundle", "server.cjs"), ...args], {
          encoding: "utf8",
          env: environment,
          timeout: 30_000,
        })),
      };
    } catch (error) {
      const failed = error as { code: number; stdout: string; stderr: string };
      return { code: failed.code, stdout: failed.stdout, stderr: failed.stderr };
    }
  };
  return { paths, start, stop, configure, cli, stateDirectory, ghCallMarker: `${fakeGH}.called` };
}

test("clean installed bundle exposes source tools and keeps polling calls headless", async t => {
  const { start, configure, stateDirectory } = await installation(t);
  const client = await start();
  assert.equal(client.getServerVersion()?.name, "bigboard");
  assert.equal(client.getServerVersion()?.version, APP_VERSION);
  const inventory = await client.listTools();
  assert.deepEqual(inventory.tools.map(tool => tool.name).sort(), [
    "configure_sources",
    "discover_sources",
    "list_sources",
    "open_board",
    "query_areas",
    "query_evidence",
    "query_people",
    "read_board",
    "refresh_sources",
    "summarize_activity",
    "update_board",
  ]);
  const inputFields = (name: string) =>
    Object.keys(
      inventory.tools.find(tool => tool.name === name)!.inputSchema.properties ?? {},
    ).sort();
  assert.deepEqual(inputFields("query_evidence"), [
    "board_id",
    "bucket_start",
    "cursor",
    "person_id",
    "snapshot_id",
  ]);
  assert.deepEqual(inputFields("query_people"), ["board_id", "cursor", "snapshot_id", "sort"]);
  const icon = `data:image/png;base64,${(await readFile(new URL("../assets/icon-256.png", import.meta.url))).toString("base64")}`;
  assert.equal(client.getServerVersion()?.icons?.[0].src, icon);
  const resources = await client.listResources();
  assert.equal(
    resources.resources.find(resource => resource.uri === BOARD_RESOURCE_URI)?.icons?.[0].src,
    icon,
  );
  const opener = inventory.tools.find(tool => tool.name === "open_board");
  assert.equal((opener?._meta?.ui as { resourceUri?: string })?.resourceUri, BOARD_RESOURCE_URI);
  for (const tool of inventory.tools.filter(tool => tool.name !== "open_board")) {
    assert.equal((tool._meta?.ui as { resourceUri?: string } | undefined)?.resourceUri, undefined);
    assert.equal(tool._meta?.["openai/outputTemplate"], undefined);
  }
  const resource = await client.readResource({ uri: BOARD_RESOURCE_URI });
  assert.equal(resource.contents.length, 1);
  const content = resource.contents[0];
  assert.equal(content.mimeType, "text/html;profile=mcp-app");
  assert.ok("text" in content);
  assert.match(content.text, /ui\/initialize/);
  assert.ok(content.text.includes(icon));
  const before = board(await client.callTool({ name: "open_board", arguments: {} }));
  assert.equal(before.initialView, "activity");
  const peopleView = board(
    await client.callTool({
      name: "open_board",
      arguments: { board_id: before.boardId, view: "people" },
    }),
  );
  assert.equal(peopleView.boardId, before.boardId);
  assert.equal(peopleView.initialView, "people");
  assert.equal(peopleView.snapshotId, before.snapshotId);
  const retiredView = await client.callTool({
    name: "open_board",
    arguments: { board_id: before.boardId, view: "pull_requests" },
  });
  assert.equal(retiredView.isError, true);
  assert.equal(
    board(await client.callTool({ name: "read_board", arguments: { board_id: before.boardId } }))
      .initialView,
    undefined,
  );
  const poll = value<object>(
    await client.callTool({
      name: "read_board",
      arguments: { board_id: before.boardId, known_snapshot_id: before.snapshotId },
    }),
  );
  assert.deepEqual(poll, { unchanged: true, snapshotId: before.snapshotId, refresh: null });
  assert.equal(before.collectedAt, null);
  assert.equal(before.configuration.repositories.length, 0);
  assert.equal(before.coverage.complete, false);
  const configured = await configure(client);
  await access(join(stateDirectory, "boards.sqlite"));
  assert.equal(configured.revision, 1);
  assert.equal(configured.repositories.length, 2);
  assert.deepEqual(
    value<SourceConfiguration>(await client.callTool({ name: "list_sources", arguments: {} })),
    configured,
  );
  const conflict = await client.callTool({
    name: "configure_sources",
    arguments: { paths: [], expected_revision: 0 },
  });
  assert.equal(conflict.isError, true);
  assert.equal(
    value<SourceConfiguration>(await client.callTool({ name: "list_sources", arguments: {} }))
      .repositories.length,
    2,
  );
});

test("local Git refresh feeds both views and invalidates stale selections", async t => {
  const { start, configure, ghCallMarker } = await installation(t);
  const client = await start();
  await configure(client);
  const first = board(await client.callTool({ name: "open_board", arguments: {} }));
  const second = board(await client.callTool({ name: "open_board", arguments: {} }));
  const notifications: Array<{ progress: number; total?: number; message?: string }> = [];
  const refresh = value<{ repositoryCount: number; complete: boolean }>(
    await client.callTool({ name: "refresh_sources", arguments: {} }, undefined, {
      onprogress: progress => {
        notifications.push(progress);
      },
    }),
  );
  assert.equal(refresh.repositoryCount, 2);
  assert.equal(refresh.complete, true, JSON.stringify(refresh));
  await assert.rejects(access(ghCallMarker), { code: "ENOENT" });
  assert.ok(notifications.length >= 1, `progress notifications: ${JSON.stringify(notifications)}`);
  assert.equal(notifications[0].progress, 0);
  assert.ok(
    notifications.every(
      progress => progress.total === 2 && progress.message?.includes("repositories checked"),
    ),
  );
  for (let index = 1; index < notifications.length; index += 1)
    assert.ok(
      notifications[index].progress > notifications[index - 1].progress,
      `progress notifications: ${JSON.stringify(notifications)}`,
    );
  const collected = board(
    await client.callTool({
      name: "read_board",
      arguments: { board_id: first.boardId, known_snapshot_id: first.snapshotId },
    }),
  );
  assert.equal(collected.refresh?.status, "complete");
  assert.deepEqual(collected.refresh?.git, { completedRepositories: 2, totalRepositories: 2 });
  assert.equal(collected.coverage.complete, true);
  assert.equal(collected.boardId, first.boardId);
  assert.notEqual(collected.snapshotId, first.snapshotId);
  assert.equal(collected.totals.commits, 2);
  assert.ok(
    collected.coverage.repositories.every(repo => repo.historyComplete && repo.linesComplete),
  );
  const embedded = await client.readResource({ uri: BOARD_RESOURCE_URI });
  const page = embedded.contents[0];
  assert.ok("text" in page);
  const data = panelDataFromHtml(page.text);
  assert.equal(data?.collection?.collectedAt, collected.collectedAt);
  assert.equal(data?.generation, Number(collected.snapshotId.split(":").at(-1)));
  const people = value<PeopleResult>(
    await client.callTool({
      name: "query_people",
      arguments: { board_id: collected.boardId, snapshot_id: collected.snapshotId },
    }),
  );
  assert.equal(people.totalPeople, 1);
  assert.equal(people.people[0].commits, 2);
  assert.deepEqual(people.people[0].repositories, ["example/other", "example/widget"]);
  const selection = { board_id: collected.boardId, snapshot_id: collected.snapshotId };
  assert.equal(
    (await client.callTool({ name: "query_people", arguments: { ...selection, source: "github" } }))
      .isError,
    true,
  );
  assert.equal(
    (
      await client.callTool({
        name: "query_evidence",
        arguments: { ...selection, kind: "pull_requests" },
      })
    ).isError,
    true,
  );
  const personEvidence = value<EvidenceResult>(
    await client.callTool({
      name: "query_evidence",
      arguments: {
        board_id: collected.boardId,
        snapshot_id: collected.snapshotId,
        person_id: people.people[0].id,
      },
    }),
  );
  assert.equal(personEvidence.selectedPersonId, people.people[0].id);
  assert.equal(personEvidence.totalRecords, 2);
  const changed = board(
    await client.callTool({
      name: "update_board",
      arguments: {
        board_id: first.boardId,
        expected_revision: first.revision,
        repository: "example/widget",
        compare: true,
      },
    }),
  );
  assert.equal(changed.revision, first.revision + 1);
  assert.equal(changed.totals.commits, 1);
  assert.equal(changed.totals.previousCommits, 1);
  assert.deepEqual(
    board(await client.callTool({ name: "read_board", arguments: { board_id: second.boardId } }))
      .query,
    second.query,
  );
  const bucket = changed.buckets.find(bucket => bucket.commits > 0);
  assert.ok(bucket);
  const selected = value<EvidenceResult>(
    await client.callTool({
      name: "query_evidence",
      arguments: {
        board_id: changed.boardId,
        snapshot_id: changed.snapshotId,
        bucket_start: bucket.start,
      },
    }),
  );
  assert.deepEqual(
    selected.records.map(record => record.id),
    bucket.recordIds,
  );
  assert.equal(selected.records.length, 1);
  assert.equal(selected.records[0].repository, "example/widget");
  assert.match(
    selected.records[0].url,
    /^https:\/\/github\.com\/example\/widget\/commit\/[a-f0-9]{40}$/,
  );
  assert.ok(
    selected.records[0].timestamp >= bucket.start && selected.records[0].timestamp < bucket.end,
  );
  const oldRevision = await client.callTool({
    name: "update_board",
    arguments: { board_id: first.boardId, expected_revision: first.revision, days: 14 },
  });
  assert.equal(oldRevision.isError, true);
  await client.callTool({ name: "refresh_sources", arguments: {} });
  const oldSnapshot = await client.callTool({
    name: "query_evidence",
    arguments: { board_id: changed.boardId, snapshot_id: changed.snapshotId },
  });
  assert.equal(oldSnapshot.isError, true);
  assert.equal(
    (
      await client.callTool({
        name: "query_people",
        arguments: { board_id: changed.boardId, snapshot_id: changed.snapshotId },
      })
    ).isError,
    true,
  );
});

test("server restart reuses the saved Git snapshot, selected sources and board query", async t => {
  const { start, stop, configure, paths } = await installation(t);
  const original = await start();
  await configure(original);
  await original.callTool({ name: "refresh_sources", arguments: {} });
  const initial = board(await original.callTool({ name: "open_board", arguments: {} }));
  const updated = board(
    await original.callTool({
      name: "update_board",
      arguments: {
        board_id: initial.boardId,
        expected_revision: initial.revision,
        repository: "example/other",
        days: 14,
      },
    }),
  );
  await stop(original);
  const restarted = await start();
  assert.equal(restarted.getServerVersion()?.name, "bigboard");
  assert.equal(restarted.getServerVersion()?.version, APP_VERSION);
  const reopened = board(
    await restarted.callTool({ name: "open_board", arguments: { board_id: initial.boardId } }),
  );
  assert.equal(reopened.boardId, updated.boardId);
  assert.equal(reopened.revision, updated.revision);
  assert.deepEqual(reopened.query, updated.query);
  assert.equal(reopened.totals.commits, updated.totals.commits);
  assert.equal(reopened.snapshotId, updated.snapshotId);
  assert.equal(reopened.configuration.needsRefresh, false);
  const settings = value<SourceConfiguration>(
    await restarted.callTool({ name: "list_sources", arguments: {} }),
  );
  assert.equal(settings.revision, 1);
  assert.equal(settings.repositories.length, paths.length);
});

test("separate installed stdio processes cannot overwrite the same board revision", async t => {
  const { start, configure } = await installation(t);
  const first = await start(),
    second = await start();
  await configure(first);
  const initial = board(await first.callTool({ name: "open_board", arguments: {} }));
  const results = await Promise.all([
    first.callTool({
      name: "update_board",
      arguments: {
        board_id: initial.boardId,
        expected_revision: initial.revision,
        repository: "example/widget",
      },
    }),
    second.callTool({
      name: "update_board",
      arguments: {
        board_id: initial.boardId,
        expected_revision: initial.revision,
        repository: "example/other",
      },
    }),
  ]);
  const successes = results.filter(result => result.isError !== true);
  assert.equal(successes.length, 1);
  assert.equal(results.filter(result => result.isError === true).length, 1);
  const saved = board(successes[0]);
  assert.equal(saved.revision, initial.revision + 1);
  assert.deepEqual(
    board(await first.callTool({ name: "read_board", arguments: { board_id: initial.boardId } }))
      .query,
    saved.query,
  );
  assert.deepEqual(
    board(await second.callTool({ name: "read_board", arguments: { board_id: initial.boardId } }))
      .query,
    saved.query,
  );
});

test("opening collects stale sources in the background and one call summarizes the result", async t => {
  const { paths, start, configure } = await installation(t);
  const client = await start(true);
  const found = value<{ repositories: DiscoveredRepository[] }>(
    await client.callTool({
      name: "discover_sources",
      arguments: { roots: [resolve(paths[0], "..")] },
    }),
  );
  assert.deepEqual(
    found.repositories.map(repo => [repo.id, repo.configured]),
    [
      ["example/other", false],
      ["example/widget", false],
    ],
  );
  await configure(client);
  const opened = board(await client.callTool({ name: "open_board", arguments: {} }));
  assert.equal(opened.refresh?.status, "running");
  const refreshed = value<{ complete: boolean; repositoryCount: number }>(
    await client.callTool({ name: "refresh_sources", arguments: {} }),
  );
  assert.deepEqual([refreshed.complete, refreshed.repositoryCount], [true, 2]);
  let current = opened;
  for (let attempt = 0; attempt < 300 && current.collectedAt === null; attempt += 1) {
    await new Promise(done => setTimeout(done, 20));
    current = board(
      await client.callTool({ name: "read_board", arguments: { board_id: opened.boardId } }),
    );
  }
  assert.equal(current.totals.commits, 2);
  assert.ok(current.coverage.repositories.every(repo => repo.fetchedAt === null));
  const reopened = board(
    await client.callTool({ name: "open_board", arguments: { board_id: opened.boardId } }),
  );
  assert.equal(reopened.snapshotId, current.snapshotId);
  const areas = value<AreasResult>(
    await client.callTool({
      name: "query_areas",
      arguments: { board_id: current.boardId, snapshot_id: current.snapshotId },
    }),
  );
  assert.deepEqual(
    areas.areas.map(area => [area.area, area.commits]),
    [
      ["(root)", 1],
      ["(root)", 1],
    ],
  );
  const summary = await client.callTool({ name: "summarize_activity", arguments: {} });
  const digest = value<ActivityDigest>(summary);
  assert.equal(digest.totals.commits, 2);
  assert.equal(digest.totals.previousCommits, 2);
  assert.deepEqual(
    digest.repositories.map(repo => repo.recent.map(commit => commit.subject)),
    [["Current week change"], ["Current week change"]],
  );
  const text = (summary.content as Array<{ type: string; text: string }>)[0].text;
  assert.match(text, /^BigBoard digest: all configured repositories, last 7 days/);
  assert.match(text, /Totals: 2 non-merge commits \(0 vs 2 in the previous period\)/);
  assert.match(text, /- example\/widget: 1 commit/);
  assert.match(text, /Contributor A <contributor@example\.invalid>: 2 commits/);
  assert.doesNotMatch(text, /[{}]/);
  const adjusted = value<SourceConfiguration>(
    await client.callTool({
      name: "configure_sources",
      arguments: { remove: ["example/other"], expected_revision: 1 },
    }),
  );
  assert.deepEqual(
    adjusted.repositories.map(repo => repo.id),
    ["example/widget"],
  );
});

test("terminal commands print the same results as the matching tools without saving boards", async t => {
  const { start, configure, cli, stateDirectory } = await installation(t);
  const client = await start();
  const configured = await configure(client);
  const empty = await cli("summary");
  assert.equal(empty.code, 0);
  assert.match(
    empty.stdout,
    /^BigBoard {2}last 7 days · all repositories\n.* · nothing collected yet\n/,
  );
  const refreshed = await cli("refresh");
  assert.equal(refreshed.code, 0);
  assert.match(refreshed.stdout, /^✓ Collected 2 repositories\n$/);
  assert.match(refreshed.stderr, /Git repositories checked 2\/2\./);
  const again = JSON.parse((await cli("refresh", "--json")).stdout);
  assert.deepEqual(
    [again.complete, again.repositoryCount, again.configurationRevision],
    [true, 2, configured.revision],
  );

  const summary = await client.callTool({
    name: "summarize_activity",
    arguments: { days: 14, repository: "example/widget" },
  });
  const summaryText = (summary.content as Array<{ text: string }>)[0].text;
  assert.deepEqual(
    JSON.parse((await cli("summary", "--days", "14", "--repo", "example/widget", "--json")).stdout),
    value<ActivityDigest>(summary),
  );
  const printed = (await cli("summary", "--days", "14", "--repo", "example/widget")).stdout;
  assert.match(printed, /^BigBoard {2}last 14 days · example\/widget\n/);
  assert.match(printed, /\n {2}2 commits/);
  assert.match(
    printed,
    /\nRepositories {24}commits {2}vs prev 14d {2}lines {2}contributors\n {2}example\/widget {2}/,
  );
  assert.notEqual(printed, `${summaryText}\n`);
  assert.deepEqual(
    JSON.parse((await cli("summary", "--json")).stdout),
    value<ActivityDigest>(await client.callTool({ name: "summarize_activity", arguments: {} })),
  );

  assert.deepEqual(
    JSON.parse((await cli("sources", "--json")).stdout),
    value<SourceConfiguration>(await client.callTool({ name: "list_sources", arguments: {} })),
  );
  const sources = (await cli("sources")).stdout;
  assert.match(
    sources,
    /^BigBoard {2}2 sources\ncollected .* · fetches each default branch on open and refresh\n/,
  );
  assert.match(
    sources,
    /\nRepositories in example {2}cloned in \S+\n {2}other {3}origin\/main {2}no fetch recorded {2}✓\n {2}widget {2}origin\/main {2}no fetch recorded {2}✓\n$/,
  );

  const database = new DatabaseSync(join(stateDirectory, "boards.sqlite"), { readOnly: true });
  t.after(() => database.close());
  const boards = () =>
    Number(database.prepare("SELECT count(*) AS total FROM boards").get()!.total);
  assert.equal(boards(), 0);
  const people = JSON.parse((await cli("people", "--lines", "--json")).stdout) as PeopleResult;
  const listing = (await cli("people")).stdout;
  assert.equal(boards(), 0);
  const opened = board(await client.callTool({ name: "open_board", arguments: {} }));
  const compared = board(
    await client.callTool({
      name: "update_board",
      arguments: { board_id: opened.boardId, expected_revision: opened.revision, compare: true },
    }),
  );
  const expected = value<PeopleResult>(
    await client.callTool({
      name: "query_people",
      arguments: { board_id: compared.boardId, snapshot_id: compared.snapshotId, sort: "lines" },
    }),
  );
  const identity = { boardId: "", revision: 0, snapshotId: "" };
  assert.deepEqual({ ...people, ...identity }, { ...expected, ...identity });
  assert.equal(people.people[0].commits, 2);
  assert.match(listing, /^BigBoard {2}last 7 days · all repositories · people by commits\n/);
  assert.match(listing, /^ {2}1 {2}Contributor A {2}█+ {8}2 {2}±0 +\+2 −0 {2}2 repos$/m);

  const missing = await cli("people", "--repo", "example/missing", "--json");
  assert.equal(missing.code, 1);
  assert.equal(JSON.parse(missing.stdout).error.code, "repository_not_configured");
  const period = await cli("people", "--days", "3");
  assert.deepEqual([period.code, period.stdout], [1, ""]);
  assert.match(period.stderr, /^bigboard people: Use days 1, 7, 14, 30, 90, 180/);
  const usage = await cli("sources", "--days", "7");
  assert.deepEqual([usage.code, usage.stdout], [2, ""]);
  assert.match(usage.stderr, /^bigboard sources: /);
});
