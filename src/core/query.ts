import { BoardError } from "./errors";

export const PERIOD_DAYS = [1, 7, 14, 30, 90, 180] as const;
export type PeriodDays = (typeof PERIOD_DAYS)[number];
export type BucketInterval = "hour" | "day" | "week";
export type RepositoryFilter = string;
export type BoardViewMode = "activity" | "people";
export type BoardMetric = "commits" | "lines";

export interface ScopeQuery {
  days: number;
  repository: RepositoryFilter;
  compare: boolean;
}

export interface BoardQuery extends ScopeQuery {
  days: PeriodDays;
}

export function validateQuery(value: unknown): BoardQuery {
  const query: { days?: unknown; repository?: unknown; compare?: unknown } =
    typeof value === "object" && value !== null ? value : {};
  const days = PERIOD_DAYS.find(option => option === query.days);
  if (
    days === undefined ||
    typeof query.repository !== "string" ||
    !query.repository ||
    typeof query.compare !== "boolean"
  ) {
    throw new BoardError(
      "invalid_query",
      `Use days ${PERIOD_DAYS.join(", ")}, a configured repository or all, and a boolean comparison setting.`,
    );
  }
  return { days, repository: query.repository, compare: query.compare };
}
