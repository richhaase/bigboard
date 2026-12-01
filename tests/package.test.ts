import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";

test("the package and its skills carry consistent identities without title overrides", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.name, "bigboard");
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.match(pkg.packageManager, /^pnpm@\d+\.\d+\.\d+$/);
  const lock = await readFile(new URL("../pnpm-lock.yaml", import.meta.url), "utf8");
  for (const [name, version] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies }))
    assert.ok(
      lock.includes(`\n      '${name}':\n        specifier: ${version}\n`) ||
        lock.includes(`\n      ${name}:\n        specifier: ${version}\n`),
      `${name} ${version} is not in pnpm-lock.yaml`,
    );
  const names: string[] = [];
  for (const directory of await readdir(new URL("../skills/", import.meta.url), {
    withFileTypes: true,
  })) {
    if (!directory.isDirectory()) continue;
    const skill = new URL(`../skills/${directory.name}/`, import.meta.url);
    const source = await readFile(new URL("SKILL.md", skill), "utf8");
    const name = /^name:\s*([a-z0-9-]+)\s*$/m.exec(source)?.[1];
    assert.equal(name, directory.name);
    assert.doesNotMatch(source, /bigboard:/);
    names.push(directory.name);
    const ui = await readFile(new URL("agents/openai.yaml", skill), "utf8");
    assert.doesNotMatch(ui, /^\s*display_name\s*:/m);
    const prompt = /^\s*default_prompt:\s*"(.*)"\s*$/m.exec(ui)?.[1];
    assert.ok(prompt?.includes(`$${name}`), `${directory.name} default_prompt: ${prompt}`);
  }
  assert.deepEqual(names.sort(), ["bigboard-configure", "bigboard-explore"]);
});
