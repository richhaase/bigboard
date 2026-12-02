import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { BoardStore } from "../../src/board-store";
import { type ActivityRecord, commitUrl } from "../../src/core/collection";
import type { ConfiguredRepository } from "../../src/core/sources";
import { DAY } from "../../src/core/time";
import type { Dependencies } from "../../src/sources/dependencies";

export const NOW = new Date("2026-11-17T12:00:00.000Z");

export const REPOSITORIES: ConfiguredRepository[] = ["example/widget", "example/other"].map(id => ({
  id,
  path: `/private/clones/${id}`,
  remote: "origin",
  defaultBranch: "main",
}));

export function sampleRecords(repository: string, offset: number, count = 30): ActivityRecord[] {
  return Array.from({ length: count }, (_, index) => {
    const sha = (offset + index).toString(16).padStart(40, "0");
    return {
      id: `${repository}@${sha}`,
      repository,
      sha,
      timestamp: new Date(NOW.getTime() - ((index % 6) + 0.5) * DAY).toISOString(),
      subject: `Change ${index}`,
      contributor: `Contributor ${index % 4}`,
      email: `person-${index % 4}@example.invalid`,
      additions: index,
      deletions: 1,
      files: [{ path: `src/area-${index % 3}/file.ts`, additions: index, deletions: 1 }],
      url: commitUrl(repository, sha),
    };
  });
}

export async function collectedStore(
  t: TestContext,
  overrides: Partial<Dependencies> = {},
): Promise<BoardStore> {
  const directory = await mkdtemp(join(tmpdir(), "bigboard-helper-"));
  const store = new BoardStore(directory, {
    now: () => NOW,
    timezone: () => "UTC",
    autoRefresh: () => false,
    fetchRepository: async () => null,
    probeRepository: async () => ({ head: "a".repeat(40), fetchedAt: null }),
    describeRepository: async path => {
      const found = REPOSITORIES.find(repo => repo.path === path);
      if (!found) throw new Error(`No fixture clone at ${path}`);
      return found;
    },
    collectGitHistory: async repository => ({
      repository,
      head: "a".repeat(40),
      ref: "refs/remotes/origin/main",
      shallow: false,
      partial: false,
      complete: true,
      linesComplete: true,
      records: sampleRecords(repository.id, repository.id === REPOSITORIES[0].id ? 0 : 500),
      error: null,
    }),
    ...overrides,
  });
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  await store.configure({ paths: REPOSITORIES.map(repo => repo.path) });
  await store.refresh();
  return store;
}
