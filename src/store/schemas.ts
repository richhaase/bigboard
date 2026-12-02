import { z } from "zod";
import type { CollectedWorkspace } from "../core/collection";
import { BoardError } from "../core/errors";
import type { RefreshProgress } from "../core/refresh";
import type { SourceConfiguration } from "../core/sources";

const repository = z.object({
  id: z.string(),
  path: z.string(),
  remote: z.string(),
  defaultBranch: z.string(),
});

const configuration = z.object({
  revision: z.number().int().nonnegative(),
  repositories: z.array(repository),
  fetch: z.literal(false).optional(),
});

const count = z.number().int().nonnegative().nullable();

const record = z.object({
  id: z.string(),
  repository: z.string(),
  sha: z.string(),
  timestamp: z.string(),
  subject: z.string(),
  contributor: z.string(),
  email: z.string(),
  additions: count,
  deletions: count,
  files: z.array(z.object({ path: z.string(), additions: count, deletions: count })),
  filesTruncated: z.boolean().optional(),
  url: z.string(),
});

const collected = z.object({
  repository,
  head: z.string().nullable(),
  ref: z.string(),
  shallow: z.boolean(),
  partial: z.boolean(),
  complete: z.boolean(),
  linesComplete: z.boolean(),
  records: z.array(record),
  error: z.string().nullable(),
  fetchedAt: z.string().nullable().optional(),
  fetchFailed: z.boolean().optional(),
  fetchError: z.string().optional(),
});

const collection = z.object({
  id: z.string(),
  configurationRevision: z.number().int().nonnegative(),
  collectedAt: z.string(),
  since: z.string(),
  until: z.string(),
  git: z.array(collected),
});

const progress = z.object({
  id: z.string(),
  status: z.enum(["running", "complete", "failed", "cancelled"]),
  startedAt: z.string(),
  updatedAt: z.string(),
  finishedAt: z.string().nullable(),
  git: z.object({
    completedRepositories: z.number().int().nonnegative(),
    totalRepositories: z.number().int().nonnegative(),
  }),
  message: z.string(),
});

const savedBoard = z.object({
  version: z.literal(2),
  boardId: z.string(),
  revision: z.number().int().positive(),
  updatedAt: z.string().refine(value => Number.isFinite(Date.parse(value))),
  query: z.record(z.string(), z.unknown()),
});

export type StoredBoard = z.infer<typeof savedBoard>;

function read<T>(schema: z.ZodType<T>, text: unknown, failure: () => BoardError): T {
  try {
    return schema.parse(JSON.parse(String(text)));
  } catch {
    throw failure();
  }
}

export function readConfiguration(text: unknown): SourceConfiguration {
  return read<SourceConfiguration>(
    configuration,
    text,
    () =>
      new BoardError(
        "configuration_unreadable",
        "The saved source settings could not be read. Configure sources again to replace them.",
      ),
  );
}

export function readCollection(text: unknown): CollectedWorkspace {
  return read<CollectedWorkspace>(
    collection,
    text,
    () =>
      new BoardError(
        "collection_unreadable",
        "The collected evidence could not be read. Reconfigure sources to rebuild it.",
      ),
  );
}

export function readProgress(text: unknown): RefreshProgress | null {
  try {
    const value: unknown = JSON.parse(String(text));
    return progress.parse(value);
  } catch {
    return null;
  }
}

export function readBoard(text: unknown): StoredBoard {
  return read(
    savedBoard,
    text,
    () =>
      new BoardError(
        "board_unreadable",
        "The saved board could not be read. Create a new board to continue.",
      ),
  );
}
