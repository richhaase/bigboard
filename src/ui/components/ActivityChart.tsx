import { type KeyboardEvent, useState } from "react";
import type { BoardSnapshot } from "../../core/board";
import type { BoardMetric } from "../../core/query";
import {
  axisLabel,
  columnName,
  compact,
  count,
  INTERVAL_TEXT,
  intervalLabel,
  measure,
  priorMeasure,
  signed,
  timeLabel,
  trend,
} from "../format";

export function ActivityChart({
  board,
  metric,
  selected,
  onSelect,
}: {
  board: BoardSnapshot;
  metric: BoardMetric;
  selected: string | null;
  onSelect: (start: string | null) => void;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const [focused, setFocused] = useState<number | null>(null);
  const timezone = board.scope.timezone;
  const interval = board.interval;
  const label = (value: string) => intervalLabel(value, interval, timezone);
  const columns = board.buckets.length;
  const labelStep = columns > 14 ? Math.ceil(columns / 8) : 1;
  const comparing = Boolean(board.query.compare && board.totals.previousCommits !== null);
  const chartMax = Math.max(
    1,
    ...board.buckets.flatMap(bucket => [
      measure(bucket, metric),
      comparing ? (priorMeasure(bucket, metric) ?? 0) : 0,
    ]),
  );
  const deltaMax = Math.max(
    1,
    ...board.buckets.map(bucket =>
      Math.abs(measure(bucket, metric) - (priorMeasure(bucket, metric) ?? measure(bucket, metric))),
    ),
  );
  const short = metric === "lines" ? compact : count;
  const hovered = hover === null ? undefined : board.buckets[hover];
  const leave = (index: number) => setHover(current => (current === index ? null : current));
  const selectedIndex = board.buckets.findIndex(bucket => bucket.start === selected);
  const tabStop =
    focused !== null && focused < columns
      ? focused
      : selectedIndex >= 0
        ? selectedIndex
        : columns - 1;
  const move = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const target =
      event.key === "ArrowRight"
        ? index + 1
        : event.key === "ArrowLeft"
          ? index - 1
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? columns - 1
              : null;
    if (target === null || target < 0 || target >= columns) return;
    event.preventDefault();
    event.currentTarget.parentElement
      ?.querySelectorAll<HTMLButtonElement>(".day-column")
      [target]?.focus();
  };
  return (
    <section className="activity-chart" aria-label={INTERVAL_TEXT[interval].chart}>
      <div className="chart-heading">
        <h2>{metric === "commits" ? "Commits by author date" : "Lines changed by author date"}</h2>
        {(board.query.compare || metric === "lines") && (
          <div className="legend">
            {metric === "lines" ? (
              <>
                <span>
                  <i className="additions-key" />
                  Added
                </span>
                <span>
                  <i className="deletions-key" />
                  Removed
                </span>
              </>
            ) : (
              <span>
                <i className="current-key" />
                This period
              </span>
            )}
            {board.query.compare && (
              <span>
                <i className="previous-key" />
                Previous
              </span>
            )}
            {comparing && (
              <span>
                <i className="change-key" />
                Change
              </span>
            )}
          </div>
        )}
      </div>
      <div className={`chart-frame${comparing ? " comparing" : ""}`}>
        <div className="chart-scale" aria-hidden="true">
          <span>{short.format(chartMax)}</span>
          <span>{short.format(Math.round(chartMax / 2))}</span>
          <span>0</span>
        </div>
        <div className="chart-plot">
          <div
            className={`chart-columns${columns > 14 ? " many" : columns > 7 ? " dense" : ""}`}
            style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
          >
            {board.buckets.map((bucket, index) => {
              const value = measure(bucket, metric);
              const prior = priorMeasure(bucket, metric);
              const isSelected = selected === bucket.start;
              return (
                <button
                  type="button"
                  className={`day-column${isSelected ? " selected" : ""}`}
                  key={bucket.start}
                  data-bucket-start={bucket.start}
                  aria-label={columnName(bucket, metric, label)}
                  aria-pressed={isSelected}
                  tabIndex={index === tabStop ? 0 : -1}
                  onClick={() => onSelect(isSelected ? null : bucket.start)}
                  onKeyDown={event => move(event, index)}
                  onPointerEnter={() => setHover(index)}
                  onMouseEnter={() => setHover(index)}
                  onFocus={() => {
                    setHover(index);
                    setFocused(index);
                  }}
                  onPointerLeave={() => leave(index)}
                  onMouseLeave={() => leave(index)}
                  onBlur={() => leave(index)}
                >
                  <span className="column-count">
                    {columns <= 14 || value === chartMax || isSelected ? short.format(value) : " "}
                  </span>
                  <span className="bar-track">
                    {board.query.compare && prior !== null && (
                      <span
                        className="bar previous-bar"
                        style={{ height: `${(prior / chartMax) * 100}%` }}
                      />
                    )}
                    {metric === "commits" || value === 0 ? (
                      <span
                        className={`bar current-bar${value === 0 ? " empty-bar" : ""}`}
                        style={{ height: `${(value / chartMax) * 100}%` }}
                      />
                    ) : (
                      <span
                        className="bar line-stack"
                        style={{ height: `${(value / chartMax) * 100}%` }}
                      >
                        {bucket.deletions > 0 && (
                          <span className="deletions-bar" style={{ flexGrow: bucket.deletions }} />
                        )}
                        {bucket.additions > 0 && (
                          <span className="additions-bar" style={{ flexGrow: bucket.additions }} />
                        )}
                      </span>
                    )}
                  </span>
                  {comparing && (
                    <span className="delta-track" aria-hidden="true">
                      {prior !== null && value !== prior && (
                        <>
                          <span
                            className={`delta-bar ${trend(value - prior)}`}
                            style={{ height: `${(Math.abs(value - prior) / deltaMax) * 50}%` }}
                          />
                          {(columns <= 14 || isSelected) && (
                            <span className={`delta-label ${trend(value - prior)}`}>
                              {signed(value - prior, short)}
                            </span>
                          )}
                        </>
                      )}
                    </span>
                  )}
                  <span className="day-label">
                    {index % labelStep === 0 ? axisLabel(bucket.start, interval, timezone) : " "}
                  </span>
                  <span className="selection-tick" />
                </button>
              );
            })}
          </div>
          {hovered && hover !== null && (
            <div
              className={`chart-tooltip${hover < columns / 3 ? " left" : hover > (columns * 2) / 3 ? " right" : ""}`}
              style={{ left: `${((hover + 0.5) / columns) * 100}%` }}
              aria-hidden="true"
            >
              <p className="tooltip-title">
                {timeLabel(hovered.start, timezone)} – {timeLabel(hovered.end, timezone)}
              </p>
              <p>
                <strong>{count.format(hovered.commits)}</strong>{" "}
                {hovered.commits === 1 ? "commit" : "commits"}
                {comparing && hovered.previousCommits !== null && (
                  <span className="tooltip-muted">
                    {" "}
                    · {signed(hovered.commits - hovered.previousCommits)} vs{" "}
                    {count.format(hovered.previousCommits)}
                  </span>
                )}
              </p>
              <p>
                <strong>+{count.format(hovered.additions)}</strong> added ·{" "}
                <strong>−{count.format(hovered.deletions)}</strong> removed
                {hovered.unknownLineCommits > 0 && (
                  <span className="tooltip-muted"> · lower bound</span>
                )}
              </p>
              {comparing && hovered.previousCommits !== null && hovered.previousStart && (
                <p className="tooltip-muted">
                  Previous interval began {timeLabel(hovered.previousStart, timezone)}
                </p>
              )}
            </div>
          )}
        </div>
      </div>
      <p className="chart-instruction">
        {INTERVAL_TEXT[interval].instruction} Arrow keys move between intervals.
      </p>
    </section>
  );
}
