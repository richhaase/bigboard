import { randomUUID } from "node:crypto";
import type { Dependencies } from "../dependencies";
import { BoardError } from "../errors";
import { type BoardQuery, type ProjectedBoard, validateQuery } from "../shared";
import type { StoreDatabase } from "./database";
import { readBoard, type StoredBoard } from "./schemas";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DEFAULT_QUERY: BoardQuery = { days: 7, repository: "all", compare: false };
const UNREADABLE = "The saved board could not be read. Create a new board to continue.";

export interface SavedBoard extends ProjectedBoard {
  version: 2;
}

export class Boards {
  constructor(
    private readonly database: StoreDatabase,
    private readonly deps: Pick<Dependencies, "now">,
  ) {}

  create(): SavedBoard {
    const saved: SavedBoard = {
      version: 2,
      boardId: randomUUID(),
      revision: 1,
      updatedAt: this.deps.now().toISOString(),
      query: { ...DEFAULT_QUERY },
    };
    this.database
      .connection()
      .prepare("INSERT INTO boards (id,revision,state) VALUES (?,?,?)")
      .run(saved.boardId, saved.revision, JSON.stringify(saved));
    return saved;
  }

  load(boardId: string): SavedBoard {
    if (!UUID.test(boardId))
      throw new BoardError("invalid_board_id", "Use the boardId returned by open_board.");
    const row = this.database
      .connection()
      .prepare("SELECT revision,state FROM boards WHERE id=?")
      .get(boardId);
    if (!row)
      throw new BoardError(
        "board_not_found",
        "This board was not found. Call open_board without an ID to create one.",
      );
    const stored = readBoard(row.state);
    if (stored.boardId !== boardId || stored.revision !== row.revision)
      throw new BoardError("board_unreadable", UNREADABLE);
    if (stored.version === 1) return this.upgrade(boardId, stored.revision, stored.query);
    try {
      return { ...stored, version: 2, query: validateQuery(stored.query) };
    } catch {
      throw new BoardError("board_unreadable", UNREADABLE);
    }
  }

  private upgrade(boardId: string, revision: number, query: Record<string, unknown>): SavedBoard {
    const next: StoredBoard = {
      version: 2,
      boardId,
      revision: revision + 1,
      updatedAt: this.deps.now().toISOString(),
      query: { ...query, repository: "all" },
    };
    this.database
      .connection()
      .prepare("UPDATE boards SET revision=?,state=? WHERE id=? AND revision=?")
      .run(next.revision, JSON.stringify(next), boardId, revision);
    return this.load(boardId);
  }

  save(saved: SavedBoard, query: BoardQuery): SavedBoard {
    const next: SavedBoard = {
      ...saved,
      query,
      revision: saved.revision + 1,
      updatedAt: this.deps.now().toISOString(),
    };
    const changed = this.database
      .connection()
      .prepare("UPDATE boards SET revision=?,state=? WHERE id=? AND revision=?")
      .run(next.revision, JSON.stringify(next), saved.boardId, saved.revision);
    if (Number(changed.changes) !== 1) throw revisionConflict(this.load(saved.boardId).revision);
    return next;
  }

  showAllWhereRemoved(retained: Set<string>): void {
    const connection = this.database.connection();
    const update = connection.prepare("UPDATE boards SET revision=?,state=? WHERE id=?");
    for (const row of connection.prepare("SELECT id,state FROM boards").all()) {
      let stored: StoredBoard;
      try {
        stored = readBoard(row.state);
      } catch (error) {
        if (error instanceof BoardError) continue;
        throw error;
      }
      const { repository } = stored.query;
      if (repository === "all" || (typeof repository === "string" && retained.has(repository)))
        continue;
      const next: StoredBoard = {
        ...stored,
        revision: stored.revision + 1,
        updatedAt: this.deps.now().toISOString(),
        query: { ...stored.query, repository: "all" },
      };
      update.run(next.revision, JSON.stringify(next), String(row.id));
    }
  }
}

export function revisionConflict(revision: number): BoardError {
  return new BoardError(
    "revision_conflict",
    `Board revision ${revision} is current. Call read_board, then retry with that revision.`,
  );
}
