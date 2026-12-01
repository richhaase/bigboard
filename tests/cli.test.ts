import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const bundle = fileURLToPath(new URL("../bundle/server.cjs", import.meta.url));
const version = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;

test("the command prints help and its version without opening the store, and rejects unknown commands", async t => {
  const state = await mkdtemp(join(tmpdir(), "bigboard-cli-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [bundle, ...args], {
      encoding: "utf8",
      env: { ...process.env, BIGBOARD_STATE_DIR: state },
      timeout: 10_000,
    });
  for (const args of [[], ["--help"], ["help"]]) {
    const help = run(...args);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /^Usage: bigboard <command>/);
    for (const name of ["summary", "people", "sources", "refresh"])
      assert.match(help.stdout, new RegExp(`^\\s+${name}\\s`, "m"));
    assert.match(help.stdout, /^\s+mcp\s/m);
    assert.equal(help.stderr, "");
  }
  const reported = run("--version");
  assert.equal(reported.status, 0);
  assert.equal(reported.stdout, `${version}\n`);
  const unknown = run("synthetic-command");
  assert.equal(unknown.status, 2);
  assert.equal(unknown.stdout, "");
  assert.match(unknown.stderr, /unknown command "synthetic-command"/);
  assert.deepEqual(await readdir(state), []);
});

test("wrong options and values are reported with the command, a reason and the right exit code", async t => {
  const state = await mkdtemp(join(tmpdir(), "bigboard-cli-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [bundle, ...args], {
      encoding: "utf8",
      env: { ...process.env, BIGBOARD_STATE_DIR: state },
      timeout: 10_000,
    });
  const usage: Array<[args: string[], reason: RegExp]> = [
    [["sources", "--days", "7"], /^bigboard sources: Unknown option '--days'/],
    [["summary", "--lines"], /^bigboard summary: Unknown option '--lines'/],
    [["summary", "extra"], /^bigboard summary: Unexpected argument 'extra'/],
    [["summary", "--days"], /^bigboard summary: Option '--days <value>' argument missing/],
    [["people", "--json", "--nope"], /^bigboard people: Unknown option '--nope'/],
    [["refresh", "--repo", "example/widget"], /^bigboard refresh: Unknown option '--repo'/],
    [["doctor", "--days", "7"], /^bigboard doctor: Unknown option '--days'/],
  ];
  for (const [args, reason] of usage) {
    const result = run(...args);
    const lines = result.stderr.split("\n");
    assert.equal(result.status, 2, args.join(" "));
    assert.equal(result.stdout, "", args.join(" "));
    assert.match(lines[0], reason, args.join(" "));
    assert.deepEqual(lines.slice(1), ['Run "bigboard --help" for usage.', ""], args.join(" "));
  }
  assert.deepEqual(await readdir(state), []);

  const rejected: Array<[args: string[], code: string, message: RegExp]> = [
    [["summary", "--days", "abc"], "invalid_query", /^Use a period of 1 to 180 days\.$/],
    [["summary", "--days", "0"], "invalid_query", /^Use a period of 1 to 180 days\.$/],
    [["summary", "--days", "181"], "invalid_query", /^Use a period of 1 to 180 days\.$/],
    [["people", "--days", "3"], "invalid_query", /^Use days 1, 7, 14, 30, 90, 180,/],
    [
      ["summary", "--repo", "example/absent"],
      "repository_not_configured",
      /^Choose a repository returned by list_sources\.$/,
    ],
    [["people", "--repo", "example/absent"], "repository_not_configured", /^Choose a repository/],
    [["refresh"], "sources_required", /^Configure repository paths/],
  ];
  for (const [args, code, message] of rejected) {
    const text = run(...args);
    assert.equal(text.status, 1, args.join(" "));
    assert.equal(text.stdout, "", args.join(" "));
    assert.match(text.stderr, new RegExp(`^bigboard ${args[0]}: `), args.join(" "));
    assert.match(
      text.stderr.slice(`bigboard ${args[0]}: `.length).trimEnd(),
      message,
      args.join(" "),
    );
    const json = run(...args, "--json");
    const parsed = JSON.parse(json.stdout);
    assert.equal(json.status, 1, args.join(" "));
    assert.equal(json.stderr, "", args.join(" "));
    assert.deepEqual(Object.keys(parsed), ["error"]);
    assert.equal(parsed.error.code, code, args.join(" "));
    assert.match(parsed.error.message, message, args.join(" "));
  }

  const empty = run("sources");
  assert.equal(empty.status, 0);
  assert.match(
    empty.stdout,
    /^BigBoard {2}0 sources\nnothing collected yet · fetches each default branch on open and refresh\n\n {2}No repositories are configured\./,
  );
  assert.deepEqual(JSON.parse(run("sources", "--json").stdout), { revision: 0, repositories: [] });
  const none = run("summary", "--days", "1");
  assert.equal(none.status, 0);
  assert.match(
    none.stdout,
    /^BigBoard {2}last 24 hours · all repositories\n.* · nothing collected yet\n/,
  );
});
