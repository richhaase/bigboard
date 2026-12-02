import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { BoardStore } from "../../src/board-store";
import type { ActivityRecord, GitCollectionResult } from "../../src/core/collection";
import { BoardError } from "../../src/core/errors";
import type { ConfiguredRepository } from "../../src/core/sources";
import { DAY } from "../../src/core/time";
import { NOW } from "./store";

export const FETCH_REFUSED = "Git reported: fatal: Could not read from remote repository.";

export const repos: ConfiguredRepository[] = [
  { id: "example/widget", path: "/example/widget", remote: "origin", defaultBranch: "main" },
  { id: "example/other", path: "/example/other", remote: "origin", defaultBranch: "main" },
];
export const code = (expected: string) => (error: unknown) =>
  error instanceof BoardError && error.code === expected;
export function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => {
    resolve = done;
  });
  return { promise, resolve };
}

export function commit(repository: string, index: number, timestamp: string): ActivityRecord {
  const sha = (index + 1).toString(16).padStart(40, "0");
  return {
    id: `${repository}@${sha}`,
    repository,
    sha,
    timestamp,
    subject: `Change ${index}`,
    contributor: "Contributor A",
    email: "a@example.invalid",
    additions: 10,
    deletions: 2,
    files: [{ path: "source.txt", additions: 10, deletions: 2 }],
    url: `https://github.com/${repository}/commit/${sha}`,
  };
}
export function fixtures() {
  let records = repos.flatMap((repo, repoIndex) =>
    Array.from({ length: 28 }, (_, day) =>
      commit(
        repo.id,
        repoIndex * 100 + day,
        new Date(NOW.getTime() - (day + 0.5) * DAY).toISOString(),
      ),
    ),
  );
  const calls = { describe: 0, native: 0, git: 0, probe: 0, fetch: 0 };
  let onFetch: (id: string) => boolean = () => true;
  const broken = new Set<string>();
  const tips = new Map<string, { head: string | null; fetchedAt: string | null }>();
  const tip = (id: string) => tips.get(id) ?? { head: "a".repeat(40), fetchedAt: null };
  let beforeGit: (() => Promise<void>) | undefined;
  const switches = { autoRefresh: true, fetch: true };
  const dependencies = {
    now: () => NOW,
    autoRefresh: () => switches.autoRefresh,
    fetchEnabled: () => switches.fetch,
    describeRepository: async (path: string) => {
      calls.describe += 1;
      return repos.find(repo => repo.path === path)!;
    },
    importNativeSources: async () => {
      calls.native += 1;
      return [...repos, repos[0]];
    },
    collectGitHistory: async (
      repository: ConfiguredRepository,
      options: { since: string; until: string },
    ): Promise<GitCollectionResult> => {
      calls.git += 1;
      assert.equal(Date.parse(options.until) - Date.parse(options.since), 180 * DAY);
      await beforeGit?.();
      if (broken.has(repository.id))
        return {
          repository,
          head: null,
          fetchedAt: null,
          ref: `refs/remotes/origin/${repository.defaultBranch}`,
          shallow: false,
          partial: false,
          complete: false,
          linesComplete: false,
          records: [],
          error:
            "The clone's GitHub identity changed. Reconfigure the source before collecting it.",
        };
      const selected = records.filter(record => record.repository === repository.id);
      return {
        repository,
        head: tip(repository.id).head,
        fetchedAt: tip(repository.id).fetchedAt,
        ref: `refs/remotes/origin/${repository.defaultBranch}`,
        shallow: false,
        partial: false,
        complete: true,
        linesComplete: selected.every(
          record => record.additions !== null && record.deletions !== null,
        ),
        records: selected,
        error: null,
      };
    },
    probeRepository: async (repository: ConfiguredRepository) => {
      calls.probe += 1;
      return tip(repository.id);
    },
    fetchRepository: async (repository: ConfiguredRepository) => {
      calls.fetch += 1;
      return onFetch(repository.id) ? null : FETCH_REFUSED;
    },
  };
  return {
    dependencies,
    calls,
    switches,
    setTip: (id: string, revision: string | null, fetchedAt: string | null = null) => {
      tips.set(id, { head: revision, fetchedAt });
    },
    onFetch: (value: (id: string) => boolean) => {
      onFetch = value;
    },
    failCollection: (id: string) => {
      broken.add(id);
    },
    setRecords: (value: ActivityRecord[]) => {
      records = value;
    },
    delayGit: (value: () => Promise<void>) => {
      beforeGit = value;
    },
  };
}
export async function installation(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "bigboard-core-"));
  const data = fixtures();
  const stores: BoardStore[] = [];
  const open = () => {
    const store = new BoardStore(directory, data.dependencies);
    stores.push(store);
    return store;
  };
  t.after(async () => {
    for (const store of stores) store.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { directory, data, open, store: open() };
}
