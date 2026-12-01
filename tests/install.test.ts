import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { SCHEMA_VERSION } from "../src/board-store";
import { type DoctorReport, doctorText } from "../src/install";

const exec = promisify(execFile);
const SKILLS = ["bigboard-configure", "bigboard-explore"];
const HARNESS = `#!/bin/sh
state="$0.server"
echo "$*" >> "$0.calls"
case "$1 $2" in
  "mcp get") [ -f "$state" ] || { echo "No MCP server named bigboard" >&2; exit 1; }; cat "$state" ;;
  "mcp remove") mv "$state" "$state.old" ;;
  "mcp add") [ -f "$0.fail" ] && { echo "synthetic registration failure" >&2; echo "second line" >&2; exit 1; }; while [ "$1" != "--" ]; do shift; done; shift; echo "command: $*" > "$state" ;;
  *) exit 2 ;;
esac
`;

async function installation(t: TestContext, harnesses = ["claude", "codex"]) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "bigboard-install-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const installed = join(root, "installed"),
    home = join(root, "home"),
    bin = join(root, "bin");
  for (const part of ["bundle", "skills", "assets"])
    await cp(fileURLToPath(new URL(`../${part}/`, import.meta.url)), join(installed, part), {
      recursive: true,
    });
  await mkdir(join(home, ".claude"), { recursive: true });
  await mkdir(join(home, ".agents"));
  await mkdir(bin);
  for (const name of harnesses) {
    await writeFile(join(bin, name), HARNESS);
    await chmod(join(bin, name), 0o755);
  }
  const program = join(installed, "bundle", "server.cjs");
  const run = async (args: string[], extra: Record<string, string> = {}) => {
    const env = {
      HOME: home,
      PATH: `${bin}:/usr/bin:/bin`,
      XDG_STATE_HOME: join(root, "state"),
      ...extra,
    };
    try {
      return {
        code: 0,
        ...(await exec(process.execPath, [program, ...args], {
          encoding: "utf8",
          env,
          timeout: 30_000,
        })),
      };
    } catch (error) {
      const failed = error as { code: number; stdout: string; stderr: string };
      return { code: failed.code, stdout: failed.stdout, stderr: failed.stderr };
    }
  };
  const calls = async (name: string) =>
    (await readFile(join(bin, `${name}.calls`), "utf8")).trim().split("\n");
  return {
    root,
    home,
    bin,
    program,
    run,
    calls,
    data: join(home, ".local", "share", "bigboard", "skills"),
  };
}

test("install links the skills and registers an absolute command, and running it again changes nothing", async t => {
  const { root, home, program, run, calls, data } = await installation(t);
  const before = JSON.parse((await run(["doctor", "--json"])).stdout);
  assert.deepEqual(before.store, {
    path: join(root, "state", "bigboard-mcp-app", "boards.sqlite"),
    exists: false,
    schemaVersion: null,
    supportedSchemaVersion: SCHEMA_VERSION,
  });
  assert.deepEqual(before.skills.installed, []);
  assert.deepEqual(
    before.skills.links.map((link: { state: string }) => link.state),
    ["missing", "missing", "missing", "missing"],
  );
  assert.deepEqual(before.servers, [
    { harness: "claude", state: "not_registered" },
    { harness: "codex", state: "not_registered" },
  ]);
  assert.deepEqual((await readdir(home)).sort(), [".agents", ".claude"]);
  assert.equal((await readdir(root)).includes("state"), false);

  const first = await run(["install"]);
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stdout, /installed its skills and MCP server\./);
  for (const folder of [".claude", ".agents"])
    for (const name of SKILLS) {
      const link = join(home, folder, "skills", name);
      assert.equal(await readlink(link), join(data, name));
      assert.match(
        await readFile(join(link, "SKILL.md"), "utf8"),
        new RegExp(`^name: ${name}$`, "m"),
      );
      assert.ok((await lstat(join(link, "assets", "icon.png"))).isFile());
    }
  const command = `${process.execPath} ${program} mcp`;
  assert.deepEqual(await calls("claude"), [
    "mcp get bigboard",
    "mcp get bigboard",
    `mcp add -s user bigboard -- ${command}`,
  ]);
  assert.deepEqual(await calls("codex"), [
    "mcp get bigboard",
    "mcp get bigboard",
    `mcp add bigboard -- ${command}`,
  ]);

  await writeFile(join(data, "bigboard-explore", "SKILL.md"), "stale\n");
  const second = JSON.parse((await run(["install", "--json"])).stdout);
  assert.equal(second.ok, true);
  assert.deepEqual(second.command, [process.execPath, program, "mcp"]);
  assert.deepEqual(
    second.servers.map((server: { state: string }) => server.state),
    ["registered", "registered"],
  );
  assert.equal((await calls("claude")).filter(call => call.startsWith("mcp add")).length, 1);
  assert.match(
    await readFile(join(home, ".claude", "skills", "bigboard-explore", "SKILL.md"), "utf8"),
    /^name: bigboard-explore$/m,
  );

  assert.equal((await run(["sources"])).code, 0);
  const after = JSON.parse((await run(["doctor", "--json"])).stdout);
  assert.deepEqual([after.store.exists, after.store.schemaVersion], [true, SCHEMA_VERSION]);
  assert.deepEqual(after.skills.installed, SKILLS);
  assert.ok(after.skills.links.every((link: { state: string }) => link.state === "linked"));
  assert.deepEqual(
    after.servers.map((server: { state: string }) => server.state),
    ["registered", "registered"],
  );
  const report = (await run(["doctor"])).stdout;
  assert.match(report, new RegExp(`schema ${SCHEMA_VERSION}\\.`));
  assert.match(report, /- claude: registered\n- codex: registered/);
});

test("install replaces a registration for another path, skips a missing harness, and leaves a foreign skill folder alone", async t => {
  const { home, bin, run, calls } = await installation(t, ["claude"]);
  assert.equal((await run(["install"])).code, 0);
  await writeFile(join(bin, "codex"), HARNESS);
  await chmod(join(bin, "codex"), 0o755);
  await writeFile(
    join(bin, "codex.server"),
    '"cwd": "/synthetic/.codex/plugins/cache/example/bigboard/0.0.1/."\n',
  );
  const beside = await run(["install"]);
  assert.equal(beside.code, 0);
  assert.match(
    beside.stdout,
    /- codex: a plugin already provides a server with this name; left as it is\./,
  );
  assert.deepEqual(await calls("codex"), ["mcp get bigboard"]);
  await rm(join(bin, "codex"));
  const moved = await run(["install", "--json"], { BIGBOARD_COMMAND: "/synthetic/bin/bigboard" });
  const report = JSON.parse(moved.stdout);
  assert.deepEqual(report.command, ["/synthetic/bin/bigboard", "mcp"]);
  assert.deepEqual(report.servers, [
    { harness: "claude", state: "registered" },
    { harness: "codex", state: "not_installed" },
  ]);
  assert.deepEqual((await calls("claude")).slice(-2), [
    "mcp remove -s user bigboard",
    "mcp add -s user bigboard -- /synthetic/bin/bigboard mcp",
  ]);
  assert.match(
    (await run(["doctor"])).stdout,
    /- claude: registered with a different command; run bigboard install to update it\n- codex: command not found, skipped/,
  );

  const foreign = join(home, ".agents", "skills", "bigboard-explore");
  await rm(foreign);
  await mkdir(foreign);
  await writeFile(join(foreign, "SKILL.md"), "synthetic\n");
  const blocked = await run(["install"]);
  assert.equal(blocked.code, 1);
  assert.match(blocked.stdout, /could not finish installing/);
  assert.match(
    blocked.stdout,
    /\.agents\/skills\/bigboard-explore: something else is already there; left as it is/,
  );
  assert.equal(await readFile(join(foreign, "SKILL.md"), "utf8"), "synthetic\n");
});

for (const [kind, plant] of [
  [
    "a link to another target",
    (path: string) => symlink("/synthetic/elsewhere/bigboard-explore", path),
  ],
  [
    "a link whose target is gone",
    (path: string) => symlink(join(path, "..", "missing-target"), path),
  ],
  ["a plain file", (path: string) => writeFile(path, "synthetic\n")],
] as const)
  test(`install leaves ${kind} where a skill link would go and reports the conflict`, async t => {
    const { home, run } = await installation(t);
    const path = join(home, ".claude", "skills", "bigboard-explore");
    await mkdir(join(home, ".claude", "skills"));
    await plant(path);
    const before = await lstat(path);
    const result = await run(["install", "--json"]);
    const report = JSON.parse(result.stdout);
    assert.equal(result.code, 1, result.stdout);
    assert.equal(report.ok, false);
    assert.deepEqual(
      report.skills.links.filter((link: { state: string }) => link.state !== "linked"),
      [{ path, state: "conflict" }],
    );
    const after = await lstat(path);
    assert.deepEqual([after.isSymbolicLink(), after.ino], [before.isSymbolicLink(), before.ino]);
    const doctor = await run(["doctor"]);
    assert.match(doctor.stdout, /bigboard-explore: something else is already there; left as it is/);
  });

test("a registration the harness rejects is reported with its first line and fails the install", async t => {
  const { bin, run, calls } = await installation(t);
  await writeFile(join(bin, "codex.fail"), "");
  const result = await run(["install", "--json"]);
  const report = JSON.parse(result.stdout);
  assert.equal(result.code, 1, result.stdout);
  assert.equal(report.ok, false);
  assert.deepEqual(report.servers, [
    { harness: "claude", state: "registered" },
    { harness: "codex", state: "failed", detail: "synthetic registration failure" },
  ]);
  assert.ok(report.skills.links.every((link: { state: string }) => link.state === "linked"));
  const text = await run(["install"]);
  assert.equal(text.code, 1);
  assert.match(text.stdout, /could not finish installing/);
  assert.match(text.stdout, /- codex: could not be registered \(synthetic registration failure\)/);
  assert.equal((await calls("codex")).filter(call => call.startsWith("mcp add")).length, 2);
  await rm(join(bin, "codex.fail"));
  assert.equal((await run(["install"])).code, 0);
});

test("install links nothing when no harness folder exists and honours a custom data folder", async t => {
  const { root, home, run } = await installation(t);
  await rm(join(home, ".claude"), { recursive: true });
  await rm(join(home, ".agents"), { recursive: true });
  const data = join(root, "custom-data");
  const result = await run(["install", "--json"], { XDG_DATA_HOME: data });
  const report = JSON.parse(result.stdout);
  assert.equal(result.code, 0, result.stdout);
  assert.deepEqual(report.skills.links, []);
  assert.equal(report.skills.directory, join(data, "bigboard", "skills"));
  assert.deepEqual((await readdir(join(data, "bigboard", "skills"))).sort(), SKILLS);
  assert.deepEqual(await readdir(home), []);
  const text = await run(["install"], { XDG_DATA_HOME: data });
  assert.match(text.stdout, /- no harness skill folders found/);
  const relative = JSON.parse(
    (await run(["install", "--json"], { XDG_DATA_HOME: "relative/data" })).stdout,
  );
  assert.equal(relative.skills.directory, join(home, ".local", "share", "bigboard", "skills"));
});

test("doctor describes a store with no schema version and one newer than this copy reads", () => {
  const report = (schemaVersion: number | null): DoctorReport => ({
    version: "0.0.0",
    command: ["/synthetic/node", "/synthetic/server.cjs", "mcp"],
    store: {
      path: "/synthetic/boards.sqlite",
      exists: schemaVersion !== null,
      schemaVersion,
      supportedSchemaVersion: SCHEMA_VERSION,
    },
    skills: { directory: "/synthetic/skills", installed: [], links: [] },
    servers: [{ harness: "claude", state: "not_installed" }],
  });
  assert.match(
    doctorText(report(null)),
    /^Store: \/synthetic\/boards\.sqlite, not created yet\.$/m,
  );
  assert.match(
    doctorText(report(0)),
    new RegExp(`no schema version yet \\(this copy writes schema ${SCHEMA_VERSION}\\)\\.$`, "m"),
  );
  assert.match(
    doctorText(report(SCHEMA_VERSION)),
    new RegExp(`, schema ${SCHEMA_VERSION}\\.$`, "m"),
  );
  assert.match(
    doctorText(report(SCHEMA_VERSION + 1)),
    new RegExp(
      `schema ${SCHEMA_VERSION + 1}, newer than this copy reads \\(${SCHEMA_VERSION}\\); update BigBoard\\.$`,
      "m",
    ),
  );
  assert.match(
    doctorText(report(null)),
    /Skills in \/synthetic\/skills: none; run bigboard install/,
  );
  assert.match(doctorText(report(null)), /- claude: command not found, skipped/);
});
