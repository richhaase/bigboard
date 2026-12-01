import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/homebrew-formula.mjs", import.meta.url));
const workflows = fileURLToPath(new URL("../.github/workflows/", import.meta.url));
const CHECKSUM = "1b820684c8990a88b0fd41977560594dcd09145b947e79e185cf74d7847078b0";
const generate = (...args: string[]) =>
  spawnSync(process.execPath, [script, ...args], { encoding: "utf8", timeout: 10_000 });
const ruby = () => spawnSync("ruby", ["--version"], { encoding: "utf8" }).status === 0;

test("the formula installs the bundle, skills and icon behind a stable bigboard command", () => {
  const result = generate("4.0.0", CHECKSUM);
  assert.equal(result.status, 0, result.stderr);
  const formula = result.stdout;
  assert.match(formula, /^class Bigboard < Formula$/m);
  assert.match(
    formula,
    /^ {2}url "https:\/\/github\.com\/richhaase\/bigboard\/archive\/refs\/tags\/v4\.0\.0\.tar\.gz"$/m,
  );
  assert.match(formula, new RegExp(`^ {2}sha256 "${CHECKSUM}"$`, "m"));
  assert.match(formula, /^ {2}depends_on "node"$/m);
  assert.match(formula, /libexec\.install "bundle", "skills", "assets"/);
  assert.match(formula, /export BIGBOARD_COMMAND="#\{opt_bin\}\/bigboard"/);
  assert.match(
    formula,
    /exec "#\{Formula\["node"\]\.opt_bin\}\/node" "#\{libexec\}\/bundle\/server\.cjs" "\$@"/,
  );
  assert.match(formula, /chmod 0755, bin\/"bigboard"/);
  assert.match(formula, /shell_output\("#\{bin\}\/bigboard --version"\)/);
  const description = /^ {2}desc "(.*)"$/m.exec(formula)?.[1] ?? "";
  assert.ok(description.length > 0 && description.length <= 80, description);
  assert.doesNotMatch(description, /^(A|An|The) |\.$/);
});

test("the formula generator refuses a prerelease version or a malformed checksum", () => {
  for (const args of [
    ["4.1.0-rc.1", CHECKSUM],
    ["4.0", CHECKSUM],
    ["4.0.0", "abc"],
    ["4.0.0"],
    [],
  ]) {
    const result = generate(...args);
    assert.equal(result.status, 2, args.join(" "));
    assert.equal(result.stdout, "", args.join(" "));
    assert.match(result.stderr, /Usage: homebrew-formula\.mjs VERSION SHA256/);
  }
});

test("the generated formula and the workflows are valid Ruby and YAML", async t => {
  if (!ruby()) return t.skip("ruby is not installed");
  const directory = await mkdtemp(join(tmpdir(), "bigboard-release-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const formula = join(directory, "bigboard.rb");
  await writeFile(formula, generate("4.0.0", CHECKSUM).stdout);
  const syntax = spawnSync("ruby", ["-c", formula], { encoding: "utf8" });
  assert.equal(syntax.status, 0, syntax.stderr);
  for (const name of await readdir(workflows)) {
    const parsed = spawnSync(
      "ruby",
      [
        "-ryaml",
        "-rjson",
        "-e",
        "puts JSON.generate(YAML.load_file(ARGV[0]))",
        join(workflows, name),
      ],
      { encoding: "utf8" },
    );
    assert.equal(parsed.status, 0, `${name}: ${parsed.stderr}`);
    assert.ok(Object.keys(JSON.parse(parsed.stdout).jobs).length > 0, name);
  }
});

test("the release workflow runs on version tags, checks before publishing, and pins its actions", async () => {
  const workflow = await readFile(join(workflows, "release.yml"), "utf8");
  assert.match(workflow, /tags:\n\s+- "v\*"/);
  assert.match(workflow, /workflow_dispatch:/);
  const order = [
    "Check the tag name",
    "Check the tag is the released version on main",
    "Check the tagged code",
    "Publish the GitHub release",
    "Check the published archive",
    "Publish the Homebrew formula",
  ];
  const positions = order.map(name => workflow.indexOf(`name: ${name}`));
  assert.ok(
    positions.every(position => position >= 0),
    positions.join(","),
  );
  assert.deepEqual(
    [...positions].sort((a, b) => a - b),
    positions,
  );
  const actions = [...workflow.matchAll(/uses: (\S+)/g)].map(match => match[1]);
  assert.ok(actions.length >= 4);
  for (const action of actions) assert.match(action, /@[0-9a-f]{40}$/, action);
  let scriptIndent: number | null = null;
  for (const line of workflow.split("\n")) {
    const indent = line.length - line.trimStart().length;
    if (scriptIndent !== null && line.trim() && indent <= scriptIndent) scriptIndent = null;
    const starts = /^\s+(?:- )?run: (.*)$/.exec(line);
    if (starts) {
      assert.doesNotMatch(starts[1], /\$\{\{/, line);
      scriptIndent = indent;
    } else if (scriptIndent !== null) assert.doesNotMatch(line, /\$\{\{/, line);
  }
});
