import { type KeyboardEvent, useState, useSyncExternalStore } from "react";
import { BIGBOARD_ICON_DATA_URL } from "../branding";
import { zoneLabel } from "../calendar";
import {
  type ActivityBucket,
  type ActivityRecord,
  type BoardHighlight,
  type BoardSnapshot,
  type BucketInterval,
  PERIOD_DAYS,
  type RefreshProgress,
  STALE_FETCH_DAYS,
} from "../shared";
import { DAY } from "../time";
import type { BoardController } from "./controller";

type Metric = "commits" | "lines";

const count = new Intl.NumberFormat("en-US");
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

export function dateLabel(value: string, timezone = "UTC"): string {
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    timeZone: timezone,
  }).format(new Date(value));
}

function moment(value: string, timezone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: timezone,
    timeZoneName: "short",
  }).format(new Date(value));
}

function intervalLabel(value: string, interval: BucketInterval, timezone: string): string {
  return interval === "hour"
    ? new Intl.DateTimeFormat("en-US", {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZone: timezone,
      }).format(new Date(value))
    : dateLabel(value, timezone);
}

function axisLabel(value: string, interval: BucketInterval, timezone: string): string {
  return interval === "hour"
    ? new Intl.DateTimeFormat("en-US", {
        hour: "numeric",
        minute: "2-digit",
        timeZone: timezone,
      }).format(new Date(value))
    : dateLabel(value, timezone);
}

function age(value: string, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - Date.parse(value)) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}

const INTERVAL_TEXT: Record<BucketInterval, { chart: string; instruction: string }> = {
  hour: {
    chart: "Hourly commits",
    instruction: "Select a one-hour interval to inspect its commits.",
  },
  day: { chart: "Daily commits", instruction: "Select a day to inspect its commits." },
  week: {
    chart: "Weekly commits",
    instruction:
      "Select a week to inspect its commits. Weeks run Sunday to Saturday; the first and last may be shorter.",
  },
};

function periodLabel(days: number): string {
  return days === 1 ? "24 hours" : `${days} days`;
}

function githubLink(value: string): string | undefined {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "github.com" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function CommitRow({ record, timezone }: { record: ActivityRecord; timezone: string }) {
  return (
    <article className="evidence-row">
      <div className="record-main">
        <strong>
          <a href={githubLink(record.url)} target="_blank" rel="noopener noreferrer">
            {record.subject}
          </a>
        </strong>
        <div>
          <span className="repository-name">{record.repository}</span>
          <span>{record.contributor}</span>
          <time dateTime={record.timestamp}>{moment(record.timestamp, timezone)}</time>
        </div>
      </div>
      <div className="record-numbers">
        <span className="additions">
          {record.additions === null ? "unknown" : `+${record.additions}`}
        </span>
        <span className="deletions">
          {record.deletions === null ? "unknown" : `−${record.deletions}`}
        </span>
        <span className="record-id">{record.sha.slice(0, 10)}</span>
      </div>
    </article>
  );
}

type Trend = "up" | "down" | "flat";

function trend(difference: number): Trend {
  return difference > 0 ? "up" : difference < 0 ? "down" : "flat";
}

function signed(difference: number, format: Intl.NumberFormat = count): string {
  return `${difference > 0 ? "+" : difference < 0 ? "−" : "±"}${format.format(Math.abs(difference))}`;
}

function percentChange(commits: number, previous: number): string {
  if (previous === 0) return commits === 0 ? "0%" : "new";
  const value = Math.round((Math.abs(commits - previous) / previous) * 100);
  return `${commits > previous ? "+" : commits < previous ? "−" : ""}${value}%`;
}

function Delta({ commits, previous }: { commits: number; previous: number }) {
  const difference = commits - previous;
  return (
    <em
      className={`delta ${trend(difference)}`}
      title={`${count.format(previous)} in previous period`}
    >
      {signed(difference)} <span>{percentChange(commits, previous)}</span>
    </em>
  );
}

function highlightText(highlight: BoardHighlight, label: (value: string) => string): string {
  const total =
    highlight.previousCommits === null
      ? `${count.format(highlight.commits)} commits`
      : `${count.format(highlight.previousCommits)} → ${count.format(highlight.commits)} commits (${signed(highlight.commits - highlight.previousCommits)} vs previous period)`;
  if (highlight.kind === "repository-change") return `${highlight.repository}: ${total}`;
  return `${highlight.kind === "peak" ? "Busiest interval" : "Largest change"}, ${label(highlight.bucketStart)}: ${total}`;
}

function RefreshStatus({
  progress,
  starting,
}: {
  progress: RefreshProgress | null | undefined;
  starting: boolean;
}) {
  if (!progress && !starting) return null;
  const running = starting || progress?.status === "running";
  const status = running ? "running" : (progress?.status ?? "running");
  return (
    <section
      className={`refresh-progress ${status}`}
      aria-label="Source refresh progress"
      role="status"
      aria-atomic="true"
    >
      <div className="refresh-progress-heading">
        <strong>
          {starting
            ? "Starting source refresh…"
            : running
              ? "Refreshing sources"
              : status === "complete"
                ? "Refresh finished"
                : status === "cancelled"
                  ? "Refresh cancelled"
                  : "Refresh stopped"}
        </strong>
        {running && !starting && <span>Repositories processed</span>}
      </div>
      {starting ? (
        <progress aria-label="Starting source refresh" />
      ) : (
        <>
          <p>{progress?.message}</p>
          {running && (
            <div className="refresh-progress-sources">
              <label>
                <span>
                  Git history{" "}
                  <span>
                    {progress?.git.completedRepositories ?? 0} /{" "}
                    {progress?.git.totalRepositories ?? 0}
                  </span>
                </span>
                <progress
                  aria-label="Git repositories processed"
                  value={progress?.git.completedRepositories ?? 0}
                  max={Math.max(1, progress?.git.totalRepositories ?? 0)}
                />
              </label>
            </div>
          )}
        </>
      )}
    </section>
  );
}

function staleFetch(value: string | null | undefined): boolean {
  return value ? Date.now() - Date.parse(value) > STALE_FETCH_DAYS * DAY : false;
}

function SourceStatus({ board, timezone }: { board: BoardSnapshot; timezone: string }) {
  const label = !board.configuration.repositories.length
    ? "No sources"
    : board.refresh?.status === "running"
      ? "Refreshing"
      : !board.collectedAt
        ? "Not collected"
        : board.configuration.needsRefresh
          ? "Needs refresh"
          : board.coverage.complete
            ? "Collected"
            : "Partial coverage";
  return (
    <details className="source-status">
      <summary aria-label={`Source status: ${label}`}>
        <span
          className={
            board.coverage.complete && !board.configuration.needsRefresh
              ? "ready-dot"
              : "attention-dot"
          }
        />
        {label}
      </summary>
      <section className="status-panel" aria-label="Source coverage">
        <h2>Source coverage</h2>
        <p>{board.coverage.note}</p>
        <p>
          {board.collectedAt
            ? `Collected ${moment(board.collectedAt, timezone)}`
            : "No evidence collected yet"}
        </p>
        <p>
          BigBoard fetches each clone's default branch when a board opens and on refresh, unless
          fetching is turned off. A clone that cannot be fetched shows its last fetched history.
        </p>
        <p>
          To change collected repositories, ask your agent to use bigboard-configure with local Git
          clone paths or your native BigBoard selection.
        </p>
        <div className="source-coverage">
          {board.coverage.repositories.map(source => (
            <article key={source.repository}>
              <strong>{source.repository}</strong>
              <p>
                {source.historyComplete ? "Git history available" : "Git history incomplete"} ·{" "}
                {source.linesComplete ? "Line counts available" : "Line counts incomplete"}
              </p>
              <p className="repository-name">
                {source.ref} · {source.revision?.slice(0, 12) ?? "revision unavailable"}
                {source.shallow ? " · shallow clone" : ""}
                {source.partial ? " · partial clone" : ""}
              </p>
              {source.fetchedAt && (
                <p className={staleFetch(source.fetchedAt) ? "source-stale" : undefined}>
                  Last fetch recorded {age(source.fetchedAt)}
                </p>
              )}
              {source.fetchFailed && <p className="source-error">The last fetch failed</p>}
              {source.errors.map(error => (
                <p className="source-error" key={error}>
                  {error}
                </p>
              ))}
            </article>
          ))}
        </div>
        <details className="board-details">
          <summary>Board details</summary>
          <dl>
            <dt>Board</dt>
            <dd>{board.boardId}</dd>
            <dt>Revision</dt>
            <dd>{board.revision}</dd>
            <dt>Snapshot</dt>
            <dd>{board.snapshotId}</dd>
          </dl>
        </details>
      </section>
    </details>
  );
}

function Freshness({ board }: { board: BoardSnapshot }) {
  if (!board.collectedAt) return null;
  const fetched = board.coverage.repositories
    .flatMap(source =>
      source.fetchedAt ? [{ repository: source.repository, fetchedAt: source.fetchedAt }] : [],
    )
    .sort((a, b) => a.fetchedAt.localeCompare(b.fetchedAt));
  const oldest = fetched[0];
  const stale = fetched.filter(source => staleFetch(source.fetchedAt)).length;
  return (
    <p className="freshness">
      Collected {age(board.collectedAt)}
      {oldest && (
        <>
          {" "}
          ·{" "}
          <span
            className={stale ? "stale" : undefined}
            title={`${oldest.repository} was last fetched ${age(oldest.fetchedAt)}`}
          >
            {stale
              ? `${stale} ${stale === 1 ? "clone" : "clones"} not fetched in ${STALE_FETCH_DAYS}+ days`
              : `clones fetched within ${age(oldest.fetchedAt).replace(" ago", "")}`}
          </span>
        </>
      )}
    </p>
  );
}

function measure(bucket: ActivityBucket, metric: Metric): number {
  return metric === "commits" ? bucket.commits : bucket.additions + bucket.deletions;
}

function priorMeasure(bucket: ActivityBucket, metric: Metric): number | null {
  if (metric === "commits") return bucket.previousCommits;
  return bucket.previousAdditions === null ||
    bucket.previousAdditions === undefined ||
    bucket.previousDeletions === null ||
    bucket.previousDeletions === undefined
    ? null
    : bucket.previousAdditions + bucket.previousDeletions;
}

function ActivityChart({
  board,
  metric,
  selected,
  onSelect,
}: {
  board: BoardSnapshot;
  metric: Metric;
  selected: string | null;
  onSelect: (start: string | null) => void;
}) {
  const [hover, setHover] = useState<number | null>(null);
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
      <div
        className={`chart-frame${comparing ? " comparing" : ""}`}
        onPointerLeave={() => setHover(null)}
        onMouseLeave={() => setHover(null)}
      >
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
                  aria-label={`${label(bucket.start)}: ${bucket.commits} commits${bucket.previousCommits !== null ? `, ${bucket.previousCommits} in previous period (${label(bucket.previousStart ?? bucket.start)}), ${signed(bucket.commits - bucket.previousCommits)}` : ""}`}
                  aria-pressed={isSelected}
                  onClick={() => onSelect(isSelected ? null : bucket.start)}
                  onKeyDown={event => move(event, index)}
                  onPointerEnter={() => setHover(index)}
                  onMouseEnter={() => setHover(index)}
                  onFocus={() => setHover(index)}
                  onBlur={() => setHover(current => (current === index ? null : current))}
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
                {moment(hovered.start, timezone)} – {moment(hovered.end, timezone)}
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
                  Previous interval began {moment(hovered.previousStart, timezone)}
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

function HeatStrip({ series, max }: { series: number[]; max: number }) {
  return (
    <span className="heat-strip" aria-hidden="true">
      {series.map((value, index) => (
        <i
          key={index}
          className={`heat-${value === 0 ? 0 : Math.min(4, Math.ceil((value / max) * 4))}`}
        />
      ))}
    </span>
  );
}

function Sparkline({ series }: { series: number[] }) {
  const max = Math.max(1, ...series);
  return (
    <span className="sparkline" aria-hidden="true">
      {series.map((value, index) => (
        <i
          key={index}
          style={{ height: value === 0 ? "1px" : `${Math.max(12, (value / max) * 100)}%` }}
          className={value === 0 ? "idle" : undefined}
        />
      ))}
    </span>
  );
}

export function BoardView({ controller }: { controller: BoardController }) {
  const state = useSyncExternalStore(controller.subscribe, controller.getState);
  const board = state.snapshot;
  const activity = state.view === "activity";
  const peopleView = state.view === "people";
  const selected = activity
    ? board?.buckets.find(bucket => bucket.start === state.selectedBucket)
    : undefined;
  const selectedPerson = peopleView
    ? state.people.find(person => person.id === state.selectedPersonId)
    : undefined;
  const byLines = state.metric === "lines";
  const personValue = (person: { commits: number; additions: number; deletions: number }) =>
    byLines ? person.additions + person.deletions : person.commits;
  const peopleMax = Math.max(1, ...state.people.map(personValue));
  const totalValue = board
    ? byLines
      ? board.totals.additions + board.totals.deletions
      : board.totals.commits
    : 0;
  const timezone = board?.scope.timezone ?? "UTC";
  const hasSources = Boolean(board?.configuration.repositories.length);
  const hasCollection = hasSources && Boolean(board?.collectedAt);
  const refreshRunning = state.sourceRefreshing || board?.refresh?.status === "running";
  const historyComplete = Boolean(
    board?.coverage.repositories.every(source => source.historyComplete) && !board.historyStart,
  );
  const interval = board?.interval ?? "day";
  const label = (value: string) => intervalLabel(value, interval, timezone);
  const hasDetails = Boolean(selected || selectedPerson);
  const repositoryTotals = board?.repositories ?? [];
  const heatMax = Math.max(1, ...repositoryTotals.flatMap(total => total.series));
  const areaMax = Math.max(1, ...state.areas.map(area => area.commits));
  const closeActivity = () => {
    const start = selected?.start;
    void controller.selectBucket(null).then(() => {
      if (start)
        document.querySelector<HTMLButtonElement>(`[data-bucket-start="${start}"]`)?.focus();
    });
  };

  const closePerson = () => {
    const id = selectedPerson?.id;
    void controller.selectPerson(null).then(() => {
      if (id)
        [...document.querySelectorAll<HTMLButtonElement>("[data-person-id]")]
          .find(button => button.dataset.personId === id)
          ?.focus();
    });
  };
  const closeOnEscape = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape" || !hasDetails) return;
    if (selected) closeActivity();
    else closePerson();
  };

  return (
    <main className="bigboard" aria-label="BigBoard" onKeyDown={closeOnEscape}>
      <header className="board-header">
        <div className="wordmark">
          <img src={BIGBOARD_ICON_DATA_URL} alt="" aria-hidden="true" width="34" height="34" />
          <span>BigBoard</span>
        </div>
        <div className="source-controls">
          {board && <SourceStatus board={board} timezone={timezone} />}
          {state.local ? (
            <button
              type="button"
              className="refresh-sources"
              disabled={state.busy}
              onClick={() => void controller.requestRefresh()}
            >
              Ask to refresh
            </button>
          ) : (
            <button
              type="button"
              className="refresh-sources"
              disabled={state.busy || refreshRunning || !hasSources}
              onClick={() => void controller.refreshSources()}
            >
              {refreshRunning ? "Collecting…" : "Refresh sources"}
            </button>
          )}
        </div>
      </header>
      <nav className="board-navigation" aria-label="Board views">
        <button
          type="button"
          aria-pressed={activity}
          onClick={() => void controller.setView("activity")}
        >
          Activity
        </button>
        <button
          type="button"
          aria-pressed={peopleView}
          onClick={() => void controller.setView("people")}
        >
          People
        </button>
      </nav>
      {state.error && (
        <div className="message error" role="alert">
          <span>{state.error}</span>
          <button type="button" onClick={() => void controller.retry()}>
            Try again
          </button>
        </div>
      )}
      {state.local && board?.collectedAt && (
        <p className="local-mode" role="status">
          This app does not let the panel reach BigBoard's server. You are exploring data collected{" "}
          {moment(board.collectedAt, timezone)}. Filter changes apply to this panel only.
        </p>
      )}
      {board?.historyStart && (
        <p className="local-mode" role="status">
          {board.configuration.needsRefresh
            ? `Collected history starts ${moment(board.historyStart, timezone)}. Refresh sources to fill this period.`
            : `This panel holds history from ${moment(board.historyStart, timezone)}. Ask your agent for earlier commits.`}
        </p>
      )}
      {state.notice && (
        <div className="message success" role="status">
          {state.notice}
        </div>
      )}
      <RefreshStatus
        progress={board?.refresh}
        starting={
          state.sourceRefreshing && (board?.refresh?.id ?? null) === state.sourceRefreshPreviousId
        }
      />
      {!board ? (
        state.phase === "overdue" ? (
          <div className="waiting" role="status">
            <h2>The board has not arrived</h2>
            <p>
              This panel is connected but did not receive its board. Ask your agent to reopen it. A
              board that arrives late will still open here.
            </p>
            <button
              type="button"
              disabled={state.busy}
              onClick={() => void controller.requestReopen()}
            >
              Ask to reopen
            </button>
          </div>
        ) : (
          <div className="waiting" role="status">
            <span className="loading-mark" />
            <h2>
              {state.phase === "connecting"
                ? "Connecting to your conversation"
                : "Waiting for the board"}
            </h2>
            <p>
              {state.error
                ? "Reopen BigBoard from the conversation if the connection does not recover."
                : "BigBoard is fetching and collecting your repositories. Your board will appear here, usually within a minute."}
            </p>
          </div>
        )
      ) : (
        <>
          <div className="view-heading">
            <h1>{activity ? "Activity" : "People"}</h1>
            {hasCollection && (
              <div className="heading-meta">
                <p className="date-scope">
                  {label(board.scope.since)} – {label(board.scope.until)}
                  <span title={timezone}>{zoneLabel(board.scope.until, timezone)}</span>
                </p>
                <Freshness board={board} />
              </div>
            )}
          </div>
          <section
            className="toolbar"
            aria-label={activity ? "Activity controls" : "People controls"}
          >
            <label className="repository-filter">
              Repository
              <select
                value={board.query.repository}
                disabled={state.busy || !hasSources}
                onChange={event => void controller.changeQuery({ repository: event.target.value })}
              >
                <option value="all">All repositories</option>
                {board.configuration.repositories.map(repository => (
                  <option key={repository} value={repository}>
                    {repository}
                  </option>
                ))}
              </select>
            </label>
            <div className="period-control" role="group" aria-label="Date range">
              {PERIOD_DAYS.map(days => (
                <button
                  type="button"
                  key={days}
                  aria-pressed={board.query.days === days}
                  disabled={state.busy || !hasSources}
                  onClick={() => void controller.changeQuery({ days })}
                >
                  {periodLabel(days)}
                </button>
              ))}
            </div>
            {hasSources && (
              <div
                className="period-control metric-control"
                role="group"
                aria-label={activity ? "Chart measure" : "Ranking measure"}
              >
                <button
                  type="button"
                  aria-pressed={state.metric === "commits"}
                  onClick={() => void controller.setMetric("commits")}
                >
                  Commits
                </button>
                <button
                  type="button"
                  aria-pressed={state.metric === "lines"}
                  onClick={() => void controller.setMetric("lines")}
                >
                  Lines
                </button>
              </div>
            )}
            <label className="compare-control">
              <input
                type="checkbox"
                checked={board.query.compare}
                disabled={state.busy || !hasSources}
                onChange={event => void controller.changeQuery({ compare: event.target.checked })}
              />
              Compare previous period
            </label>
          </section>
          {!hasSources ? (
            <section className="setup-state" aria-label="Configure repositories">
              <h2>Choose the repositories to collect</h2>
              <p>
                Ask your agent to use bigboard-configure to find clones under a folder, reuse your
                native BigBoard selection, or choose local Git clones.
              </p>
              <p>Your saved collection selection is shared across boards.</p>
            </section>
          ) : !hasCollection ? (
            <section className="setup-state" aria-label="Collect repository evidence">
              <h2>Sources are ready</h2>
              <p>
                {refreshRunning ? "Collecting" : "Refresh sources to collect"} evidence for your{" "}
                {board.configuration.repositories.length} selected repositories.
              </p>
            </section>
          ) : (
            <div className={`workspace-layout${hasDetails ? " has-details" : ""}`}>
              <section
                className="view-content"
                aria-label={activity ? "Activity overview" : "People view"}
              >
                {activity ? (
                  <>
                    <div className="activity-summary" aria-label="Activity totals">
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
                                <span>
                                  {percentChange(
                                    board.totals.commits,
                                    board.totals.previousCommits,
                                  )}
                                </span>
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
                          <span className="additions">
                            +{compact.format(board.totals.additions)}
                          </span>
                          <span className="deletions">
                            −{compact.format(board.totals.deletions)}
                          </span>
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
                          of{" "}
                          {board.query.repository === "all"
                            ? board.configuration.repositories.length
                            : 1}{" "}
                          in scope
                        </p>
                      </div>
                    </div>
                    <ActivityChart
                      board={board}
                      metric={state.metric}
                      selected={state.selectedBucket}
                      onSelect={start => void controller.selectBucket(start)}
                    />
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
                                  board.query.repository === total.repository
                                    ? "all"
                                    : total.repository,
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
                    {state.areas.length > 0 && (
                      <section className="breakdown" aria-label="Most-changed areas">
                        <h2>Most-changed areas</h2>
                        {state.areas.slice(0, 8).map(area => (
                          <div key={`${area.repository}:${area.area}`} className="area-row">
                            <span className="repository-name">
                              {board.query.repository === "all" && (
                                <em>{area.repository.split("/")[1]} </em>
                              )}
                              {area.area}
                            </span>
                            <span className="area-bar" aria-hidden="true">
                              <span style={{ width: `${(area.commits / areaMax) * 100}%` }} />
                            </span>
                            <span>
                              {count.format(area.commits)}{" "}
                              {area.commits === 1 ? "commit" : "commits"}{" "}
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
                ) : (
                  <>
                    <p className="inventory-count">
                      {state.totalPeople}
                      {historyComplete ? "" : "+"}{" "}
                      {state.totalPeople === 1 ? "contributor" : "contributors"}
                      {board.contributors?.new
                        ? ` · ${board.contributors.new} new this period`
                        : ""}
                    </p>
                    <p className="view-instruction">
                      Contributors are ranked by {byLines ? "lines added plus removed" : "commits"}{" "}
                      in this period. Git email identities use each repository’s mailmap.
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
                      <div className="people-inventory" aria-label="People records">
                        {state.people.map((person, index) => (
                          <button
                            type="button"
                            key={person.id}
                            data-person-id={person.id}
                            className={
                              selectedPerson?.id === person.id
                                ? "person-row selected"
                                : "person-row"
                            }
                            aria-label={`Select person ${person.name}: ${person.identity}`}
                            aria-pressed={selectedPerson?.id === person.id}
                            onClick={() =>
                              void controller.selectPerson(
                                selectedPerson?.id === person.id ? null : person.id,
                              )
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
                                <span
                                  style={{ width: `${(personValue(person) / peopleMax) * 100}%` }}
                                />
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
                                  {totalValue > 0 &&
                                    `${Math.round((personValue(person) / totalValue) * 100)}% of lines`}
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
                                          previous={
                                            person.previousAdditions + person.previousDeletions
                                          }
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
                                        ·{" "}
                                        <Delta
                                          commits={person.commits}
                                          previous={person.previousCommits}
                                        />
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
                                {person.lastCommitAt
                                  ? ` · last ${dateLabel(person.lastCommitAt, timezone)}`
                                  : ""}
                              </span>
                            </span>
                          </button>
                        ))}
                      </div>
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
                )}
              </section>
              {hasDetails && (
                <aside
                  className="detail-pane"
                  aria-label={selected ? "Activity evidence" : "People evidence"}
                >
                  {selected ? (
                    <>
                      <div className="detail-heading">
                        <div>
                          <p className="eyebrow">Selected interval</p>
                          <h2>{label(selected.start)}</h2>
                        </div>
                        <button
                          type="button"
                          className="close-detail"
                          aria-label="Close activity evidence"
                          title="Close (Esc)"
                          onClick={closeActivity}
                        >
                          ×
                        </button>
                      </div>
                      <p className="selection-interval">
                        {moment(selected.start, timezone)} – {moment(selected.end, timezone)}
                      </p>
                      <p className="detail-count">
                        {selected.commits}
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
                            onClick={closePerson}
                          >
                            ×
                          </button>
                        </div>
                        <p className="repository-name person-detail-identity">
                          {selectedPerson.identity}
                        </p>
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
                    <div className="evidence-list" tabIndex={0} aria-label="Commit records">
                      {state.records.map(record => (
                        <CommitRow key={record.id} record={record} timezone={timezone} />
                      ))}
                    </div>
                  )}
                  {state.nextCursor && (
                    <div className="load-more">
                      <span>
                        {state.records.length} of {state.totalRecords}
                      </span>
                      <button
                        type="button"
                        disabled={state.evidenceLoading}
                        onClick={() => void controller.loadMore()}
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
              )}
            </div>
          )}
        </>
      )}
    </main>
  );
}

function SelectionAction({
  controller,
  busy,
  ready,
  failed,
}: {
  controller: BoardController;
  busy: boolean;
  ready: boolean;
  failed: boolean;
}) {
  return (
    <div className="selection-action">
      <button
        type="button"
        className="explain-button"
        disabled={busy || !ready}
        onClick={() => void controller.explainSelection()}
      >
        Explain selection
      </button>
      <p className="context-status" role="status">
        <span className={ready ? "ready-dot" : "pending-dot"} />
        {ready
          ? "Ready for your next question"
          : failed
            ? "Selection could not be shared. Try again above."
            : "Sharing selected scope…"}
      </p>
    </div>
  );
}
