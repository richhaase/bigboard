import { type KeyboardEvent, useSyncExternalStore } from "react";
import { ActivityChart } from "./components/ActivityChart";
import {
  ActivitySummary,
  AreaBreakdown,
  Highlights,
  RepositoryBreakdown,
} from "./components/ActivityView";
import {
  Banners,
  BoardHeader,
  SetupState,
  Toolbar,
  ViewHeading,
  ViewTabs,
  WaitingState,
} from "./components/Chrome";
import { DetailPane } from "./components/DetailPane";
import { PeopleView } from "./components/PeopleView";
import type { BoardController } from "./controller";
import { closeActivityEvidence, closePersonEvidence } from "./focus";
import { describeView } from "./view-model";

export function BoardView({ controller }: { controller: BoardController }) {
  const state = useSyncExternalStore(controller.subscribe, controller.getState);
  const board = state.snapshot;
  const view = describeView(state);
  const { activityView, selectedBucket, selectedPerson, hasDetails, hasSources, hasCollection } =
    view;
  const closeOnEscape = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape" || !hasDetails) return;
    if (selectedBucket) closeActivityEvidence(controller, selectedBucket.start);
    else closePersonEvidence(controller, selectedPerson?.id);
  };
  const shell = { controller, state, view };

  return (
    <main className="bigboard" aria-label="BigBoard" onKeyDown={closeOnEscape}>
      <BoardHeader {...shell} />
      <ViewTabs {...shell} />
      <Banners {...shell} />
      {!board ? (
        <WaitingState {...shell} />
      ) : (
        <>
          <ViewHeading {...shell} board={board} />
          <Toolbar {...shell} board={board} />
          {!hasSources || !hasCollection ? (
            <SetupState {...shell} board={board} />
          ) : (
            <div className={`workspace-layout${hasDetails ? " has-details" : ""}`}>
              <section
                className="view-content"
                aria-label={activityView ? "Activity overview" : "People view"}
              >
                {activityView ? (
                  <>
                    <ActivitySummary {...shell} board={board} />
                    <ActivityChart
                      board={board}
                      metric={state.metric}
                      selected={state.selectedBucket}
                      onSelect={start => void controller.selectBucket(start)}
                    />
                    <Highlights
                      highlights={board.highlights}
                      busy={state.busy}
                      label={view.label}
                      onShow={highlight => void controller.showHighlight(highlight)}
                    />
                    <RepositoryBreakdown
                      totals={view.repositoryTotals}
                      selected={board.query.repository}
                      heatMax={view.heatMax}
                      busy={state.busy}
                      onChoose={repository => void controller.changeQuery({ repository })}
                    />
                    <AreaBreakdown
                      areas={state.areas}
                      sampled={state.areasSampled}
                      allRepositories={board.query.repository === "all"}
                      areaMax={view.areaMax}
                    />
                  </>
                ) : (
                  <PeopleView {...shell} board={board} />
                )}
              </section>
              {hasDetails && <DetailPane {...shell} board={board} />}
            </div>
          )}
        </>
      )}
    </main>
  );
}
