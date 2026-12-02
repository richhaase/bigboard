import { closeActivityEvidence, closePersonEvidence } from "../focus";
import { timeLabel } from "../format";
import type { ViewProps } from "../view-model";
import { CommitRow, SelectionAction } from "./parts";

export function DetailPane(props: ViewProps) {
  const { controller, state } = props;
  const { selectedBucket, selectedPerson, label, timezone, historyComplete } = props.view;
  return (
    <aside
      className="detail-pane"
      aria-label={selectedBucket ? "Activity evidence" : "People evidence"}
    >
      {selectedBucket ? (
        <>
          <div className="detail-heading">
            <div>
              <p className="eyebrow">Selected interval</p>
              <h2>{label(selectedBucket.start)}</h2>
            </div>
            <button
              type="button"
              className="close-detail"
              aria-label="Close activity evidence"
              title="Close (Esc)"
              onClick={() => closeActivityEvidence(controller, selectedBucket?.start)}
            >
              ×
            </button>
          </div>
          <p className="selection-interval">
            {timeLabel(selectedBucket.start, timezone)} – {timeLabel(selectedBucket.end, timezone)}
          </p>
          <p className="detail-count">
            {selectedBucket.commits}
            {historyComplete ? "" : "+"} supporting commits
          </p>
        </>
      ) : (
        selectedPerson && (
          <>
            <div className="detail-heading">
              <div>
                <p className="eyebrow">Git contributor</p>
                <h2>{selectedPerson.name}</h2>
              </div>
              <button
                type="button"
                className="close-detail"
                aria-label="Close people evidence"
                title="Close (Esc)"
                onClick={() => closePersonEvidence(controller, selectedPerson?.id)}
              >
                ×
              </button>
            </div>
            <p className="repository-name person-detail-identity">{selectedPerson.identity}</p>
            <p className="detail-count">{selectedPerson.repositories.join(" · ")}</p>
          </>
        )
      )}
      {state.records.length === 0 ? (
        <p className="evidence-empty">
          {state.evidenceLoading
            ? "Loading supporting commits…"
            : historyComplete
              ? "No commits in this scope."
              : "No commits are available. Source coverage is incomplete."}
        </p>
      ) : (
        <section className="evidence-list" tabIndex={0} aria-label="Commit records">
          {state.records.map(record => (
            <CommitRow key={record.id} record={record} timezone={timezone} />
          ))}
        </section>
      )}
      {state.evidenceNextCursor && (
        <div className="load-more">
          <span>
            {state.records.length} of {state.totalRecords}
          </span>
          <button
            type="button"
            disabled={state.evidenceLoading}
            onClick={() => void controller.loadMoreEvidence()}
          >
            {state.evidenceLoading ? "Loading…" : "Load more evidence"}
          </button>
        </div>
      )}
      <SelectionAction
        controller={controller}
        busy={state.busy}
        ready={state.contextReady}
        failed={state.contextFailed}
      />
    </aside>
  );
}
