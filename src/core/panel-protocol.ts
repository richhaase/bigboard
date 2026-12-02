import type { EvidenceSelection, PeoplePage } from "./board";
import type { BoardMetric, BoardQuery } from "./query";

export const BOARD_RESOURCE_URI = "ui://bigboard/activity.html";

type SnapshotArgs = { board_id: string; snapshot_id: string };

export type PanelToolArgs = {
  read_board: { board_id: string; known_snapshot_id?: string };
  update_board: { board_id: string; expected_revision: number } & Partial<BoardQuery>;
  query_people: SnapshotArgs & { cursor?: string; sort?: BoardMetric };
  query_evidence: SnapshotArgs & { bucket_start?: string; person_id?: string; cursor?: string };
  query_areas: SnapshotArgs;
  refresh_sources: Record<string, never>;
};

export type PanelTool = keyof PanelToolArgs;

export function toPeoplePage({ cursor, sort }: PanelToolArgs["query_people"]): PeoplePage {
  return { cursor, sort };
}

export function toEvidenceSelection({
  bucket_start,
  cursor,
  person_id,
}: PanelToolArgs["query_evidence"]): EvidenceSelection {
  return { bucketStart: bucket_start, cursor, personId: person_id };
}

export function toQueryPatch({
  days,
  repository,
  compare,
}: PanelToolArgs["update_board"]): Partial<BoardQuery> {
  return {
    ...(days === undefined ? {} : { days }),
    ...(repository === undefined ? {} : { repository }),
    ...(compare === undefined ? {} : { compare }),
  };
}
