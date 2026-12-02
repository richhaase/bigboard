import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { promisify } from "node:util";
import { discoverRepositories, importNativeSources } from "../src/sources/discovery";
import { fetchRepository, scrubGitMessage } from "../src/sources/git-fetch";
import { collectGitHistory, probeRepository } from "../src/sources/history";
import { describeRepository, githubRepository } from "../src/sources/repository";

const exec = promisify(execFile);
async function fixture(t: TestContext, root?: string) {
  const directory = root ?? (await mkdtemp(join(tmpdir(), "bigboard-git-")));
  if (root) await mkdir(directory, { recursive: true });
  else t.after(() => rm(directory, { recursive: true, force: true }));
  const git = async (args: string[], env: Record<string, string> = {}) =>
    (
      await exec("git", ["-C", directory, ...args], {
        env: { ...process.env, ...env },
        encoding: "utf8",
      })
    ).stdout.trim();
  await git(["init", "--initial-branch=main", "--quiet"]);
  await git(["config", "user.name", "Contributor A"]);
  await git(["config", "user.email", "alias@example.invalid"]);
  await git(["remote", "add", "origin", "git@github.com:sample/source.git"]);
  const commit = async (subject: string, author = "2026-11-12T12:00:00Z", committer = author) => {
    await git(["add", "--all"]);
    await git(["commit", "--quiet", "-m", subject], {
      GIT_AUTHOR_DATE: author,
      GIT_COMMITTER_DATE: committer,
    });
    return await git(["rev-parse", "HEAD"]);
  };
  const publish = async () => {
    const revision = await git(["rev-parse", "HEAD"]);
    await git(["update-ref", "refs/remotes/origin/main", revision]);
    await git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
    return revision;
  };
  return { directory, git, commit, publish };
}
const range = { since: "2026-11-09T00:00:00Z", until: "2026-11-17T00:00:00Z" };

test("GitHub remote parsing rejects credentials and non-GitHub hosts", () => {
  for (const value of [
    "git@github.com:Sample/Source.git",
    "https://github.com/Sample/Source.git",
    "ssh://git@github.com/Sample/Source/",
    "git://github.com/Sample/Source",
  ])
    assert.equal(githubRepository(value), "sample/source");
  for (const value of [
    "https://github.com.evil.invalid/sample/source",
    "https://secret@github.com/sample/source",
    "https://github.com/sample/source?token=value",
    "https://github.com/sample/../source",
  ])
    assert.equal(githubRepository(value), null);
});

test("history uses the remote default revision and author dates without changing the clone", async t => {
  const repo = await fixture(t);
  await writeFile(join(repo.directory, "content.txt"), "initial\n");
  await repo.commit("Before interval", "2026-11-01T12:00:00Z");
  await writeFile(join(repo.directory, "content.txt"), "initial\ninside\n");
  const included = await repo.commit(
    "Author date inside despite old committer date",
    "2026-11-12T12:00:00Z",
    "2026-10-01T12:00:00Z",
  );
  await writeFile(join(repo.directory, "later.txt"), "future\n");
  await repo.commit("Author date after interval", "2026-11-20T12:00:00Z");
  const revision = await repo.publish();
  await repo.git(["switch", "-c", "local-feature", "--quiet"]);
  await writeFile(join(repo.directory, "feature.txt"), "feature\n");
  const feature = await repo.commit("Local feature should not count");
  await writeFile(join(repo.directory, "dirty.txt"), "uncommitted\n");
  const status = await repo.git(["status", "--porcelain=v1"]);
  const config = await readFile(join(repo.directory, ".git", "config"), "utf8");
  const result = await collectGitHistory(await describeRepository(repo.directory), range);
  assert.equal(result.head, revision);
  assert.equal(result.ref, "refs/remotes/origin/main");
  assert.equal(result.complete, true);
  assert.equal(result.linesComplete, true);
  assert.deepEqual(
    result.records.map(record => record.sha),
    [included],
  );
  assert.equal(result.records[0].additions, 1);
  assert.equal(result.records[0].deletions, 0);
  assert.ok(result.records.every(record => record.sha !== feature));
  assert.equal(await repo.git(["status", "--porcelain=v1"]), status);
  assert.equal(await repo.git(["branch", "--show-current"]), "local-feature");
  assert.equal(await repo.git(["rev-parse", "refs/remotes/origin/main"]), revision);
  assert.equal(await readFile(join(repo.directory, ".git", "config"), "utf8"), config);
});

test("literal filenames and rename records survive numstat and a binary file adds no lines", async t => {
  const repo = await fixture(t);
  const original = "name\twith\nline.txt",
    renamed = "renamed\nname.txt";
  await writeFile(join(repo.directory, original), "one\ntwo\n");
  const initial = await repo.commit("Add literal filename");
  await repo.git(["mv", original, renamed]);
  const rename = await repo.commit("Rename literal filename", "2026-11-13T12:00:00Z");
  await writeFile(join(repo.directory, "binary.dat"), Buffer.from([0, 1, 2, 0, 255]));
  const binary = await repo.commit("Binary file", "2026-11-14T12:00:00Z");
  await repo.publish();
  const result = await collectGitHistory(await describeRepository(repo.directory), range);
  assert.equal(result.complete, true);
  assert.equal(result.records.find(record => record.sha === initial)?.files[0].path, original);
  assert.equal(result.records.find(record => record.sha === rename)?.files[0].path, renamed);
  assert.equal(result.records.find(record => record.sha === rename)?.additions, 0);
  assert.equal(result.records.find(record => record.sha === binary)?.additions, 0);
  assert.equal(result.records.find(record => record.sha === binary)?.files[0].path, "binary.dat");
  assert.equal(result.records.find(record => record.sha === binary)?.files[0].additions, null);
  assert.equal(result.linesComplete, true);
  assert.equal(result.error, null);
});

test("mailmap comes from the scanned revision rather than dirty worktree data", async t => {
  const repo = await fixture(t);
  await writeFile(join(repo.directory, "content.txt"), "one\n");
  await repo.commit("Mapped author");
  await writeFile(
    join(repo.directory, ".mailmap"),
    "Contributor Canonical <canonical@example.invalid> <alias@example.invalid>\n",
  );
  await repo.commit("Add identity rule", "2026-11-13T12:00:00Z");
  await repo.publish();
  await writeFile(
    join(repo.directory, ".mailmap"),
    "Uncommitted Identity <dirty@example.invalid> <alias@example.invalid>\n",
  );
  const result = await collectGitHistory(await describeRepository(repo.directory), range);
  assert.equal(result.complete, true);
  assert.ok(result.records.length > 0);
  assert.ok(result.records.every(record => record.email === "canonical@example.invalid"));
  assert.ok(result.records.every(record => record.contributor === "Contributor Canonical"));
});

test("large commits retain 25 paths and account for changes outside the sample", async t => {
  const repo = await fixture(t);
  const paths = Array.from({ length: 26 }, (_, index) => `file-${String(index).padStart(2, "0")}`);
  await Promise.all(paths.map(path => writeFile(join(repo.directory, path), "line\n")));
  const textCommit = await repo.commit("Add text files");
  await Promise.all(paths.map(path => writeFile(join(repo.directory, path), "updated\n")));
  await writeFile(join(repo.directory, "last.bin"), Buffer.from([0, 1, 2]));
  const binaryCommit = await repo.commit("Change text files and add a binary");
  await repo.publish();
  const result = await collectGitHistory(await describeRepository(repo.directory), range);
  const text = result.records.find(record => record.sha === textCommit)!;
  assert.deepEqual(
    text.files.map(file => file.path),
    paths.slice(0, 25),
  );
  assert.equal(text.filesTruncated, true);
  assert.equal(text.additions, 26);
  const binary = result.records.find(record => record.sha === binaryCommit)!;
  assert.deepEqual(
    binary.files.map(file => file.path),
    paths.slice(0, 25),
  );
  assert.equal(binary.filesTruncated, true);
  assert.equal(binary.additions, 26);
  assert.equal(binary.deletions, 26);
  assert.equal(result.linesComplete, true);
  assert.equal(result.error, null);
});

test("partial clones expose unknown lines and unavailable default refs never use HEAD", async t => {
  const repo = await fixture(t);
  await writeFile(join(repo.directory, "content.txt"), "one\n");
  await repo.commit("Available commit");
  await repo.publish();
  await repo.git(["config", "remote.origin.promisor", "true"]);
  const result = await collectGitHistory(await describeRepository(repo.directory), range);
  assert.equal(result.partial, true);
  assert.equal(result.complete, false);
  assert.equal(result.linesComplete, false);
  assert.equal(result.records.length, 1);
  assert.equal(result.records[0].additions, null);
  assert.deepEqual(result.records[0].files, []);
  await repo.git(["symbolic-ref", "--delete", "refs/remotes/origin/HEAD"]);
  const unavailable = await describeRepository(repo.directory);
  assert.equal(unavailable.defaultBranch, "");
  const failed = await collectGitHistory(unavailable, range);
  assert.equal(failed.complete, false);
  assert.deepEqual(failed.records, []);
  assert.match(failed.error ?? "", /default branch/);
});

test("a clone whose tracking branch was never fetched reports no revision", async t => {
  const repo = await fixture(t);
  await writeFile(join(repo.directory, "content.txt"), "one\n");
  await repo.commit("Published once");
  await repo.publish();
  const source = await describeRepository(repo.directory);
  await repo.git(["update-ref", "-d", `refs/remotes/origin/${source.defaultBranch}`]);
  const result = await collectGitHistory(source, range);
  assert.equal(result.head, null, "an unfetched clone must not report an empty revision");
  assert.match(result.error ?? "", /has not been fetched/);
  assert.deepEqual(await probeRepository(source), { head: null, fetchedAt: null });
});

test("shallow history remains explicitly incomplete", async t => {
  const repo = await fixture(t);
  await writeFile(join(repo.directory, "content.txt"), "one\n");
  const initial = await repo.commit("Available shallow root");
  await repo.publish();
  await writeFile(join(repo.directory, ".git", "shallow"), `${initial}\n`);
  const result = await collectGitHistory(await describeRepository(repo.directory), range);
  assert.equal(result.shallow, true);
  assert.equal(result.complete, false);
  assert.equal(result.records.length, 1);
  assert.match(result.error ?? "", /Shallow/);
});

test("native import honors selection and exclusions and reports missing clones", async t => {
  const root = await mkdtemp(join(tmpdir(), "bigboard-native-import-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = await fixture(t, join(root, "sources", "source"));
  await writeFile(join(repo.directory, "content.txt"), "one\n");
  await repo.commit("Importable source");
  await repo.publish();
  const other = await fixture(t, join(root, "sources", "other"));
  await other.git(["remote", "set-url", "origin", "https://github.com/sample/other.git"]);
  await writeFile(join(other.directory, "content.txt"), "other\n");
  await other.commit("Excluded source");
  await other.publish();
  const settings = join(root, "settings");
  await mkdir(settings);
  await writeFile(
    join(settings, "config.json"),
    JSON.stringify({
      sourceRoots: [join(root, "sources")],
      repositories: ["sample/source", "sample/other"],
      exclude: ["other"],
    }),
  );
  const imported = await importNativeSources(undefined, settings);
  assert.equal(imported.length, 1);
  assert.equal(imported[0].id, "sample/source");
  assert.equal(imported[0].path, await realpath(repo.directory));
  await writeFile(
    join(settings, "config.json"),
    JSON.stringify({ sourceRoots: [join(root, "sources")], repositories: ["sample/missing"] }),
  );
  await assert.rejects(importNativeSources(undefined, settings), /no discoverable local clone/);
});

test("upstream wins over origin and identity changes require reconfiguration", async t => {
  const repo = await fixture(t);
  await writeFile(join(repo.directory, "content.txt"), "one\n");
  await repo.commit("Source commit");
  await repo.publish();
  const original = await describeRepository(repo.directory);
  await repo.git(["remote", "add", "upstream", "git@github.com:sample/upstream.git"]);
  const next = await describeRepository(repo.directory);
  assert.equal(next.id, "sample/upstream");
  assert.equal(next.remote, "upstream");
  const changed = await collectGitHistory(original, range);
  assert.equal(changed.complete, false);
  assert.match(changed.error ?? "", /identity changed/);
});

test("discovery finds GitHub clones with a known default branch and reports when a clone was last fetched", async t => {
  const root = await mkdtemp(join(tmpdir(), "bigboard-discovery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = await fixture(t, join(root, "work", "source"));
  await writeFile(join(repo.directory, "content.txt"), "one\n");
  await repo.commit("Discoverable source");
  await repo.publish();
  const unpublished = await fixture(t, join(root, "work", "nested", "unpublished"));
  await unpublished.git([
    "remote",
    "set-url",
    "origin",
    "https://github.com/sample/unpublished.git",
  ]);
  const elsewhere = await fixture(t, join(root, "work", "elsewhere"));
  await elsewhere.git([
    "remote",
    "set-url",
    "origin",
    "https://example.invalid/sample/elsewhere.git",
  ]);
  const hidden = [
    ["work", "node_modules", "ignored"],
    ["work", ".cache", "ignored"],
    ["work", "a", "b", "c", "d", "too-deep"],
  ];
  for (const [index, parts] of hidden.entries()) {
    const clone = await fixture(t, join(root, ...parts));
    await clone.git([
      "remote",
      "set-url",
      "origin",
      `https://github.com/sample/hidden-${index}.git`,
    ]);
    await writeFile(join(clone.directory, "content.txt"), "hidden\n");
    await clone.commit("Hidden source");
    await clone.publish();
    assert.equal((await describeRepository(clone.directory)).id, `sample/hidden-${index}`);
  }
  const found = await discoverRepositories([join(root, "work")]);
  assert.deepEqual(
    found.map(item => [item.id, item.path, item.defaultBranch]),
    [["sample/source", await realpath(repo.directory), "main"]],
  );
  await assert.rejects(discoverRepositories(["relative/path"]), /absolute folders/);
  await assert.rejects(discoverRepositories([]), /absolute folders/);
  const before = await collectGitHistory(found[0], range);
  assert.equal(before.fetchedAt, null);
  await writeFile(join(repo.directory, ".git", "FETCH_HEAD"), "");
  const after = await collectGitHistory(found[0], range);
  assert.ok(Math.abs(Date.parse(after.fetchedAt!) - Date.now()) < 60_000);
  assert.equal(await repo.git(["status", "--porcelain=v1"]), "");
});

async function fetchable(t: TestContext) {
  const upstream = await fixture(t);
  await writeFile(join(upstream.directory, "content.txt"), "one\n");
  const first = await upstream.commit("First upstream commit");
  await upstream.git(["tag", "release"]);
  await upstream.git(["branch", "side"]);
  const repo = await fixture(t);
  await repo.git([
    "fetch",
    "--quiet",
    "--no-tags",
    upstream.directory,
    "+refs/heads/main:refs/remotes/origin/main",
  ]);
  await repo.git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  await repo.git(["switch", "--quiet", "-c", "main", "origin/main"]);
  await rm(join(repo.directory, ".git", "FETCH_HEAD"));
  const home = await mkdtemp(join(tmpdir(), "bigboard-git-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const script = async (name: string, body: string) => {
    const path = join(home, name);
    await writeFile(path, `#!/bin/sh\n${body}\n`);
    await chmod(path, 0o755);
    return path;
  };
  const transport = await script(
    "transport",
    `[ "$1" = "-G" ] && exit 1\necho "$*" >> "${join(home, "transport.calls")}"\nexec git upload-pack "${upstream.directory}"`,
  );
  const marker = join(home, "marker");
  const intruder = await script("intruder", `echo ran >> "${marker}"\nexit 1`);
  await writeFile(join(home, "gitconfig"), `[core]\n\tsshCommand = ${transport}\n`);
  const saved = new Map(
    [
      "GIT_CONFIG_GLOBAL",
      "GIT_CONFIG_NOSYSTEM",
      "GIT_SSH_COMMAND",
      "GIT_SSH",
      "GIT_ASKPASS",
      "SSH_ASKPASS",
      "GIT_DIR",
    ].map(name => [name, process.env[name]] as const),
  );
  t.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  for (const name of saved.keys()) delete process.env[name];
  process.env.GIT_CONFIG_GLOBAL = join(home, "gitconfig");
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  const ran = async (path: string) =>
    readFile(path, "utf8").then(
      () => true,
      () => false,
    );
  return {
    upstream,
    repo,
    first,
    home,
    marker,
    intruder,
    ran,
    source: await describeRepository(repo.directory),
  };
}

test("fetching updates only the default branch's tracking ref and leaves the rest of the clone alone", async t => {
  const { upstream, repo, first, source } = await fetchable(t);
  await writeFile(join(repo.directory, "content.txt"), "one\nlocal edit\n");
  await writeFile(join(upstream.directory, "content.txt"), "one\ntwo\n");
  const second = await upstream.commit("Second upstream commit");
  const config = await readFile(join(repo.directory, ".git", "config"), "utf8");
  assert.deepEqual(await probeRepository(source), { head: first, fetchedAt: null });

  assert.equal(await fetchRepository(source), null);
  const probe = await probeRepository(source);
  assert.equal(probe.head, second);
  assert.ok(
    Math.abs(Date.parse(probe.fetchedAt!) - Date.now()) < 60_000,
    `fetch time ${probe.fetchedAt}`,
  );
  assert.equal(
    await repo.git(["for-each-ref", "--format=%(refname) %(objectname)"]),
    `refs/heads/main ${first}\nrefs/remotes/origin/HEAD ${second}\nrefs/remotes/origin/main ${second}`,
  );
  assert.equal(await repo.git(["rev-parse", "HEAD"]), first);
  assert.equal(await repo.git(["status", "--porcelain=v1"]), "M content.txt");
  assert.equal(await readFile(join(repo.directory, ".git", "config"), "utf8"), config);

  await upstream.git(["reset", "--quiet", "--hard", first]);
  assert.equal(await fetchRepository(source), null);
  assert.equal((await probeRepository(source)).head, first);
  assert.match(
    (await fetchRepository({ ...source, id: "sample/elsewhere" })) ?? "",
    /GitHub identity changed/,
  );
  assert.match(
    (await fetchRepository({ ...source, defaultBranch: "side" })) ?? "",
    /default branch is unavailable or changed/,
  );
});

test("a failed fetch reports what Git said, without local paths", async t => {
  const { repo, home, source } = await fetchable(t);
  const failing = join(home, "failing-ssh");
  await writeFile(
    failing,
    `#!/bin/sh\necho "ERROR: ${repo.directory}/.git and ${home}/key were refused" >&2\nexit 128\n`,
  );
  await chmod(failing, 0o755);
  process.env.GIT_SSH_COMMAND = failing;
  const reason = (await fetchRepository(source)) ?? "";
  assert.match(reason, /^Git reported: ERROR: .* were refused fatal: Could not read from remote/);
  for (const path of [repo.directory, source.path, home])
    assert.equal(reason.includes(path), false, `the reason "${reason}" must not name ${path}`);
});

test("Git messages lose control characters, local paths, and the generic access hint", () => {
  assert.equal(
    scrubGitMessage(
      "remote: \u001b[31mdenied\u0007\nfatal: '/clones/widget' is not a repository\n\nPlease make sure you have the correct access rights\nand the repository exists.\n",
      ["/clones/widget"],
    ),
    "remote: [31mdenied fatal: 'the clone' is not a repository",
  );
  assert.equal(
    scrubGitMessage("fatal: cannot open /home/sample/.ssh/id", []),
    "fatal: cannot open a local path",
  );
  assert.equal(scrubGitMessage("x".repeat(400), []).length, 300);
  assert.equal(scrubGitMessage("\n\n", []), "");
});

test("a clone's own configuration and hooks cannot run commands or redirect the fetch", async t => {
  const { upstream, repo, first, home, marker, intruder, ran, source } = await fetchable(t);
  await writeFile(join(upstream.directory, "content.txt"), "one\ntwo\n");
  const second = await upstream.commit("Second upstream commit");
  const hook = join(repo.directory, ".git", "hooks", "reference-transaction");
  await mkdir(join(repo.directory, ".git", "hooks"), { recursive: true });
  await writeFile(hook, `#!/bin/sh\necho ran >> "${marker}"\n`);
  await chmod(hook, 0o755);

  const refused: Array<[string, string]> = [
    ["core.sshCommand", intruder],
    ["core.askPass", intruder],
    ["core.gitProxy", intruder],
    ["credential.helper", `!${intruder}`],
    ["credential.https://github.com.helper", `!${intruder}`],
    [`url.${upstream.directory}.insteadOf`, "git@github.com:sample/source.git"],
    ["remote.origin.uploadpack", intruder],
    ["protocol.file.allow", "always"],
    ["http.proxy", "http://proxy.invalid"],
    ["fetch.bundleURI", "https://bundle.invalid/x"],
  ];
  for (const [key, value] of refused) {
    await repo.git(["config", key, value]);
    assert.match((await fetchRepository(source)) ?? "", /own Git configuration/, key);
    await repo.git(["config", "--unset", key]);
  }
  await writeFile(join(repo.directory, ".git", "extra"), `[core]\n\tsshCommand = ${intruder}\n`);
  await repo.git(["config", "include.path", "extra"]);
  assert.match(
    (await fetchRepository(source)) ?? "",
    /own Git configuration/,
    "included core.sshCommand",
  );
  await repo.git(["config", "--unset", "include.path"]);
  assert.equal((await probeRepository(source)).head, first);
  assert.equal(await ran(join(home, "transport.calls")), false);

  await repo.git(["remote", "set-url", "origin", "http://github.com/sample/source.git"]);
  assert.match((await fetchRepository(source)) ?? "", /remote URL/, "plain http remote");
  await repo.git(["remote", "set-url", "origin", "git@github.com:sample/source.git"]);
  await mkdir(join(repo.directory, "planted"));
  await writeFile(
    join(repo.directory, "planted", "reference-transaction"),
    `#!/bin/sh\necho ran >> "${marker}"\n`,
  );
  await chmod(join(repo.directory, "planted", "reference-transaction"), 0o755);
  await repo.git(["config", "core.hooksPath", join(repo.directory, "planted")]);
  await repo.git(["config", "core.fsmonitor", intruder]);
  process.env.GIT_ASKPASS = intruder;
  process.env.SSH_ASKPASS = intruder;
  const other = await fixture(t);
  process.env.GIT_DIR = join(other.directory, ".git");
  assert.equal((await describeRepository(repo.directory)).path, source.path);
  assert.equal(await fetchRepository(source), null);
  delete process.env.GIT_DIR;
  assert.equal((await probeRepository(source)).head, second);
  assert.equal(await ran(join(home, "transport.calls")), true);
  assert.equal(await ran(marker), false);
});
