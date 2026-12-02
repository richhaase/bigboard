import type { DatabaseSync } from "node:sqlite";

type Json = Record<string, unknown>;

function parsed(text: unknown): Json | null {
  try {
    const value: unknown = JSON.parse(String(text));
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : null;
  } catch {
    return null;
  }
}

function renamed(value: Json, from: string, to: string): Json {
  if (!(from in value) || to in value) return value;
  const { [from]: moved, ...rest } = value;
  return { ...rest, [to]: moved };
}

export function renameCollectionFields(text: unknown): string | null {
  const value = parsed(text);
  if (!value) return null;
  const next = renamed(
    renamed(value, "configRevision", "configurationRevision"),
    "generatedAt",
    "collectedAt",
  );
  if (Array.isArray(next.git))
    next.git = next.git.map(item =>
      item && typeof item === "object" && !Array.isArray(item)
        ? renamed(item as Json, "revision", "head")
        : item,
    );
  return JSON.stringify(next);
}

export function upgradeFirstVersionBoard(
  text: unknown,
  revision: number,
  now: Date,
): { revision: number; state: string } | null {
  const value = parsed(text);
  if (value?.version !== 1 || value.revision !== revision) return null;
  const query =
    value.query && typeof value.query === "object" && !Array.isArray(value.query)
      ? value.query
      : {};
  const next = {
    ...value,
    version: 2,
    revision: revision + 1,
    updatedAt: now.toISOString(),
    query: { ...query, repository: "all" },
  };
  return { revision: next.revision, state: JSON.stringify(next) };
}

export function migrateToVersion3(database: DatabaseSync, now: Date): void {
  const workspace = database.prepare("SELECT collection FROM workspace WHERE id=1").get();
  if (workspace && workspace.collection !== null) {
    const collection = renameCollectionFields(workspace.collection);
    if (collection !== null)
      database.prepare("UPDATE workspace SET collection=? WHERE id=1").run(collection);
  }
  const update = database.prepare("UPDATE boards SET revision=?,state=? WHERE id=? AND revision=?");
  for (const row of database.prepare("SELECT id,revision,state FROM boards").all()) {
    const upgraded = upgradeFirstVersionBoard(row.state, Number(row.revision), now);
    if (upgraded)
      update.run(upgraded.revision, upgraded.state, String(row.id), Number(row.revision));
  }
  database.prepare("DELETE FROM refresh_progress").run();
}
