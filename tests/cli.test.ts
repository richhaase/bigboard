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
