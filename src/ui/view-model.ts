import type {
  ActivityBucket,
  BoardSnapshot,
  BucketInterval,
  PersonSummary,
  RepositoryTotal,
} from "../shared";
import type { BoardController, BoardViewState } from "./controller";
import { intervalLabel } from "./format";

export interface View {
  activityView: boolean;
  peopleView: boolean;
  selectedBucket: ActivityBucket | undefined;
  selectedPerson: PersonSummary | undefined;
  byLines: boolean;
  personValue: (person: { commits: number; additions: number; deletions: number }) => number;
  peopleMax: number;
  totalValue: number;
  timezone: string;
  hasSources: boolean;
  hasCollection: boolean;
  refreshRunning: boolean;
  historyComplete: boolean;
  interval: BucketInterval;
  label: (value: string) => string;
  hasDetails: boolean;
  repositoryTotals: RepositoryTotal[];
  heatMax: number;
  areaMax: number;
}

export interface ShellProps {
  controller: BoardController;
  state: BoardViewState;
  view: View;
}

export interface ViewProps extends ShellProps {
  board: BoardSnapshot;
}

export function describeView(state: BoardViewState): View {
  const board = state.snapshot;
  const activityView = state.view === "activity";
  const peopleView = state.view === "people";
  const selectedBucket = activityView
    ? board?.buckets.find(bucket => bucket.start === state.selectedBucket)
    : undefined;
  const selectedPerson = peopleView
    ? state.people.find(person => person.id === state.selectedPersonId)
    : undefined;
  const byLines = state.metric === "lines";
  const personValue = (person: { commits: number; additions: number; deletions: number }) =>
    byLines ? person.additions + person.deletions : person.commits;
  const timezone = board?.scope.timezone ?? "UTC";
  const hasSources = Boolean(board?.configuration.repositories.length);
  const interval = board?.interval ?? "day";
  const repositoryTotals = board?.repositories ?? [];
  return {
    activityView,
    peopleView,
    selectedBucket,
    selectedPerson,
    byLines,
    personValue,
    peopleMax: Math.max(1, ...state.people.map(personValue)),
    totalValue: board
      ? byLines
        ? board.totals.additions + board.totals.deletions
        : board.totals.commits
      : 0,
    timezone,
    hasSources,
    hasCollection: hasSources && Boolean(board?.collectedAt),
    refreshRunning: state.sourceRefreshing || board?.refresh?.status === "running",
    historyComplete: Boolean(
      board?.coverage.repositories.every(source => source.historyComplete) && !board.historyStart,
    ),
    interval,
    label: (value: string) => intervalLabel(value, interval, timezone),
    hasDetails: Boolean(selectedBucket || selectedPerson),
    repositoryTotals,
    heatMax: Math.max(1, ...repositoryTotals.flatMap(total => total.series)),
    areaMax: Math.max(1, ...state.areas.map(area => area.commits)),
  };
}
