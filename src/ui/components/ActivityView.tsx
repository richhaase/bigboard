import {
  compact,
  count,
  highlightText,
  percentChange,
  periodLabel,
  signed,
  trend,
} from "../format";
import type { ViewProps } from "../view-model";
import { Delta, HeatStrip } from "./parts";

export function ActivitySummary(props: ViewProps) {
  const { controller, board } = props;
  const { historyComplete, repositoryTotals } = props.view;
  return (
    <section className="activity-summary" aria-label="Activity totals">
      <div className="stat-tile">
        <p className="stat-label">Commits</p>
        <p className="primary-total">
          <strong>
            {count.format(board.totals.commits)}
            {historyComplete ? "" : "+"}
          </strong>
        </p>
        {board.query.compare ? (
          board.totals.previousCommits === null ? (
            <p className="comparison-total">Previous period unavailable</p>
          ) : (
            <p
              className={`comparison-total ${trend(board.totals.commits - board.totals.previousCommits)}`}
            >
              <strong>
                <span aria-hidden="true">
                  {board.totals.commits > board.totals.previousCommits
                    ? "▲"
                    : board.totals.commits < board.totals.previousCommits
                      ? "▼"
                      : "■"}{" "}
                </span>
                {signed(board.totals.commits - board.totals.previousCommits)}{" "}
                <span>{percentChange(board.totals.commits, board.totals.previousCommits)}</span>
              </strong>
              <span>
                vs {count.format(board.totals.previousCommits)} in the previous{" "}
                {periodLabel(board.query.days)}
              </span>
            </p>
          )
        ) : (
          <p className="stat-note">non-merge, by author date</p>
        )}
      </div>
      <div className="stat-tile">
        <p className="stat-label">Lines changed</p>
        <p className="line-total">
          <span className="additions">+{compact.format(board.totals.additions)}</span>
          <span className="deletions">−{compact.format(board.totals.deletions)}</span>
        </p>
        <p className="stat-note">
          {board.totals.unknownLineCommits
            ? "known lines · lower bound"
            : `${count.format(board.totals.additions + board.totals.deletions)} total`}
        </p>
      </div>
      {board.contributors && (
        <button
          type="button"
          className="stat-tile stat-action"
          onClick={() => void controller.setView("people")}
          aria-label={`${board.contributors.total} contributors. Open People`}
        >
          <span className="stat-label">Contributors</span>
          <span className="stat-value">
            {count.format(board.contributors.total)}
            {historyComplete ? "" : "+"}
          </span>
          <span className="stat-note">
            {board.contributors.new === null
              ? "see who is active"
              : board.contributors.new === 0
                ? "none new this period"
                : `${board.contributors.new} new this period`}
          </span>
        </button>
      )}
      <div className="stat-tile">
        <p className="stat-label">Active repositories</p>
        <p className="stat-value">{repositoryTotals.length}</p>
        <p className="stat-note">
          of {board.query.repository === "all" ? board.configuration.repositories.length : 1} in
          scope
        </p>
      </div>
    </section>
  );
}

export function Highlights(props: ViewProps) {
  const { controller, state, board } = props;
  const { label } = props.view;
  return (
    <>
      {Boolean(board.highlights?.length) && (
        <section className="breakdown" aria-label="Highlights">
          <h2>Highlights</h2>
          {board.highlights.map(highlight => (
            <button
              type="button"
              key={highlight.kind}
              className="breakdown-row"
              disabled={state.busy}
              onClick={() => void controller.showHighlight(highlight)}
            >
              <span>{highlightText(highlight, label)}</span>
            </button>
          ))}
        </section>
      )}
    </>
  );
}

export function RepositoryBreakdown(props: ViewProps) {
  const { controller, state, board } = props;
  const { repositoryTotals, heatMax } = props.view;
  return (
    <>
      {Boolean(repositoryTotals.length) && (
        <section className="breakdown" aria-label="Repository totals">
          <h2>
            Repositories
            {repositoryTotals.some(total => total.series) && (
              <span> · darker cells are busier intervals</span>
            )}
          </h2>
          {repositoryTotals.slice(0, 8).map(total => (
            <button
              type="button"
              key={total.repository}
              className="breakdown-row repository-row"
              aria-pressed={board.query.repository === total.repository}
              disabled={state.busy}
              onClick={() =>
                void controller.changeQuery({
                  repository:
                    board.query.repository === total.repository ? "all" : total.repository,
                })
              }
            >
              <span className="repository-name">{total.repository}</span>
              {total.series && <HeatStrip series={total.series} max={heatMax} />}
              <span>
                {count.format(total.commits)}
                {total.previousCommits !== null && (
                  <Delta commits={total.commits} previous={total.previousCommits} />
                )}
              </span>
            </button>
          ))}
          {repositoryTotals.length > 8 && (
            <p className="breakdown-more">and {repositoryTotals.length - 8} more</p>
          )}
        </section>
      )}
    </>
  );
}

export function AreaBreakdown(props: ViewProps) {
  const { state, board } = props;
  const { areaMax } = props.view;
  return (
    <>
      {state.areas.length > 0 && (
        <section className="breakdown" aria-label="Most-changed areas">
          <h2>Most-changed areas</h2>
          {state.areas.slice(0, 8).map(area => (
            <div key={`${area.repository}:${area.area}`} className="area-row">
              <span className="repository-name">
                {board.query.repository === "all" && <em>{area.repository.split("/")[1]} </em>}
                {area.area}
              </span>
              <span className="area-bar" aria-hidden="true">
                <span style={{ width: `${(area.commits / areaMax) * 100}%` }} />
              </span>
              <span>
                {count.format(area.commits)} {area.commits === 1 ? "commit" : "commits"}{" "}
                <span className="additions">+{compact.format(area.additions)}</span>{" "}
                <span className="deletions">−{compact.format(area.deletions)}</span>
              </span>
            </div>
          ))}
          <p className="breakdown-more">
            Grouped by leading directories
            {state.areasSampled ? ", from the first 25 paths of each commit" : ""}.
          </p>
        </section>
      )}
    </>
  );
}
