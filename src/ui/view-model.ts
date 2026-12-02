import type { ActivityBucket, BoardSnapshot, PersonSummary, RepositoryTotal } from "../core/board";
import type { BucketInterval } from "../core/query";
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

interface BoardFacts {
  timezone: string;
  hasSources: boolean;
  hasCollection: boolean;
  interval: BucketInterval;
  repositoryTotals: RepositoryTotal[];
  totalValue: number;
  historyComplete: boolean;
  refreshing: boolean;
}

function boardFacts(board: BoardSnapshot | null, byLines: boolean): BoardFacts {
  if (!board)
    return {
      timezone: "UTC",
      hasSources: false,
      hasCollection: false,
      interval: "day",
      repositoryTotals: [],
      totalValue: 0,
      historyComplete: false,
      refreshing: false,
    };
  const hasSources = board.configuration.repositories.length > 0;
  return {
    timezone: board.scope.timezone,
    hasSources,
    hasCollection: hasSources && Boolean(board.collectedAt),
    interval: board.interval,
    repositoryTotals: board.repositories,
    totalValue: byLines ? board.totals.additions + board.totals.deletions : board.totals.commits,
    historyComplete:
      board.coverage.repositories.every(source => source.historyComplete) && !board.historyStart,
    refreshing: board.refresh?.status === "running",
  };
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
  const { refreshing, ...facts } = boardFacts(board, byLines);
  return {
    ...facts,
    activityView,
    peopleView,
    selectedBucket,
    selectedPerson,
    byLines,
    personValue,
    peopleMax: Math.max(1, ...state.people.map(personValue)),
    refreshRunning: state.sourceRefreshing || refreshing,
    label: (value: string) => intervalLabel(value, facts.interval, facts.timezone),
    hasDetails: Boolean(selectedBucket || selectedPerson),
    heatMax: Math.max(1, ...facts.repositoryTotals.flatMap(total => total.series)),
    areaMax: Math.max(1, ...state.areas.map(area => area.commits)),
  };
}
