import { dateLabel } from "../../calendar";
import type { PersonSummary } from "../../shared";
import { count } from "../format";
import type { ViewProps } from "../view-model";
import { Delta, Sparkline } from "./parts";

export function PeopleView(props: ViewProps) {
  const { controller, state, board } = props;
  const { historyComplete, byLines } = props.view;
  return (
    <>
      <p className="inventory-count">
        {state.totalPeople}
        {historyComplete ? "" : "+"} {state.totalPeople === 1 ? "contributor" : "contributors"}
        {board.contributors?.new ? ` · ${board.contributors.new} new this period` : ""}
      </p>
      <p className="view-instruction">
        Contributors are ranked by {byLines ? "lines added plus removed" : "commits"} in this
        period. Git email identities use each repository’s mailmap.
      </p>
      {state.people.length === 0 ? (
        <p className="empty-view" role="status">
          {state.peopleLoading
            ? "Loading people…"
            : historyComplete
              ? "No people in this scope."
              : "No people are available. Check source coverage before treating this as zero."}
        </p>
      ) : (
        <section className="people-inventory" aria-label="People records">
          {state.people.map((person, index) => (
            <PersonRow key={person.id} {...props} person={person} index={index} />
          ))}
        </section>
      )}
      {state.peopleNextCursor && (
        <div className="load-more">
          <span>
            {state.people.length} of {state.totalPeople}
          </span>
          <button
            type="button"
            disabled={state.peopleLoading}
            onClick={() => void controller.loadMorePeople()}
          >
            {state.peopleLoading ? "Loading…" : "Load more people"}
          </button>
        </div>
      )}
    </>
  );
}

export function PersonRow(props: ViewProps & { person: PersonSummary; index: number }) {
  const { controller, board, person, index } = props;
  const { historyComplete, byLines, selectedPerson, personValue, peopleMax, totalValue, timezone } =
    props.view;
  return (
    <button
      type="button"
      key={person.id}
      data-person-id={person.id}
      className={selectedPerson?.id === person.id ? "person-row selected" : "person-row"}
      aria-label={`Select person ${person.name}: ${person.identity}`}
      aria-pressed={selectedPerson?.id === person.id}
      onClick={() =>
        void controller.selectPerson(selectedPerson?.id === person.id ? null : person.id)
      }
    >
      <span className="person-rank" aria-hidden="true">
        {index + 1}
      </span>
      <span className="person-main">
        <strong>
          {person.name}
          {person.newInPeriod && <span className="badge">new</span>}
        </strong>
        <span className="person-identity">{person.identity}</span>
        <span className="person-bar" aria-hidden="true">
          <span style={{ width: `${(personValue(person) / peopleMax) * 100}%` }} />
        </span>
      </span>
      <Sparkline series={byLines ? person.lineSeries : person.series} />
      <span className="person-numbers">
        {byLines ? (
          <strong>
            {count.format(person.additions + person.deletions)}
            {historyComplete && !person.unknownLineCommits ? "" : "+"} lines
          </strong>
        ) : (
          <strong>
            {count.format(person.commits)}
            {historyComplete ? "" : "+"} commits
          </strong>
        )}
        {byLines ? (
          <span>
            {totalValue > 0 && `${Math.round((personValue(person) / totalValue) * 100)}% of lines`}
            {board.query.compare &&
              person.previousAdditions !== null &&
              person.previousAdditions !== undefined &&
              person.previousDeletions !== null &&
              person.previousDeletions !== undefined && (
                <>
                  {" "}
                  ·{" "}
                  <Delta
                    commits={person.additions + person.deletions}
                    previous={person.previousAdditions + person.previousDeletions}
                  />
                </>
              )}
          </span>
        ) : (
          <span>
            {board.totals.commits > 0 &&
              `${Math.round((person.commits / board.totals.commits) * 100)}% of commits`}
            {board.query.compare &&
              person.previousCommits !== null &&
              person.previousCommits !== undefined && (
                <>
                  {" "}
                  · <Delta commits={person.commits} previous={person.previousCommits} />
                </>
              )}
          </span>
        )}
        <span>
          <span className="additions">+{count.format(person.additions)}</span>{" "}
          <span className="deletions">−{count.format(person.deletions)}</span>
          {person.unknownLineCommits > 0 ? " known lines" : " lines"}
          {byLines &&
            ` · ${count.format(person.commits)} ${person.commits === 1 ? "commit" : "commits"}`}
        </span>
        <span>
          {person.repositories.length}{" "}
          {person.repositories.length === 1 ? "repository" : "repositories"}
          {person.lastCommitAt ? ` · last ${dateLabel(person.lastCommitAt, timezone)}` : ""}
        </span>
      </span>
    </button>
  );
}
