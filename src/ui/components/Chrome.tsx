import { BIGBOARD_ICON_DATA_URL } from "../../core/branding";
import { zoneLabel } from "../../core/calendar";
import { PERIOD_DAYS } from "../../core/shared";
import { periodLabel, timeLabel } from "../format";
import type { ShellProps, ViewProps } from "../view-model";
import { Freshness, RefreshStatus, SourceStatus } from "./SourceStatus";

export function BoardHeader(props: ShellProps) {
  const { controller, state } = props;
  const board = state.snapshot;
  const { timezone, refreshRunning, hasSources } = props.view;
  return (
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
            onClick={() => void controller.askConversationToRefresh()}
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
  );
}

export function ViewTabs(props: ShellProps) {
  const { controller } = props;
  const { activityView, peopleView } = props.view;
  return (
    <nav className="board-navigation" aria-label="Board views">
      <button
        type="button"
        aria-pressed={activityView}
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
  );
}

export function Banners(props: ShellProps) {
  const { controller, state } = props;
  const board = state.snapshot;
  const { timezone } = props.view;
  return (
    <>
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
          {timeLabel(board.collectedAt, timezone)}. Filter changes apply to this panel only.
        </p>
      )}
      {board?.historyStart && (
        <p className="local-mode" role="status">
          {board.configuration.needsRefresh
            ? `Collected history starts ${timeLabel(board.historyStart, timezone)}. Refresh sources to fill this period.`
            : `This panel holds history from ${timeLabel(board.historyStart, timezone)}. Ask your agent for earlier commits.`}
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
    </>
  );
}

export function WaitingState(props: ShellProps) {
  const { controller, state } = props;
  return (
    <>
      {state.phase === "overdue" ? (
        <div className="waiting">
          <div role="status">
            <h2>The board has not arrived</h2>
            <p>
              This panel is connected but did not receive its board. Ask your agent to reopen it. A
              board that arrives late will still open here.
            </p>
          </div>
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
      )}
    </>
  );
}

export function ViewHeading(props: ViewProps) {
  const { board } = props;
  const { activityView, hasCollection, label, timezone } = props.view;
  return (
    <div className="view-heading">
      <h1>{activityView ? "Activity" : "People"}</h1>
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
  );
}

export function Toolbar(props: ViewProps) {
  const { controller, state, board } = props;
  const { activityView, hasSources } = props.view;
  return (
    <section
      className="toolbar"
      aria-label={activityView ? "Activity controls" : "People controls"}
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
      <fieldset className="period-control" aria-label="Date range">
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
      </fieldset>
      {hasSources && (
        <fieldset
          className="period-control metric-control"
          aria-label={activityView ? "Chart measure" : "Ranking measure"}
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
        </fieldset>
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
  );
}

export function SetupState(props: ViewProps) {
  const { board } = props;
  const { hasSources, hasCollection, refreshRunning } = props.view;
  return (
    <>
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
      ) : null}
    </>
  );
}
