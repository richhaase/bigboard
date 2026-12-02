import type { BoardSnapshot } from "../../core/board";
import { type RefreshProgress, STALE_FETCH_DAYS } from "../../core/refresh";
import { ago } from "../../core/time";
import { plural, staleFetch, timeLabel } from "../format";

export function RefreshStatus({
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

export function SourceStatus({ board, timezone }: { board: BoardSnapshot; timezone: string }) {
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
            ? `Collected ${timeLabel(board.collectedAt, timezone)}`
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
                {source.ref} · {source.head?.slice(0, 12) ?? "revision unavailable"}
                {source.shallow ? " · shallow clone" : ""}
                {source.partial ? " · partial clone" : ""}
              </p>
              {source.fetchedAt && (
                <p className={staleFetch(source.fetchedAt) ? "source-stale" : undefined}>
                  Last fetch recorded {ago(source.fetchedAt)}
                </p>
              )}
              {source.fetchFailed && (
                <p className="source-error">
                  The last fetch failed.{source.fetchError ? ` ${source.fetchError}` : ""}
                </p>
              )}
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

export function Freshness({ board }: { board: BoardSnapshot }) {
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
      Collected {ago(board.collectedAt)}
      {oldest && (
        <>
          {" "}
          ·{" "}
          <span
            className={stale ? "stale" : undefined}
            title={`${oldest.repository} was last fetched ${ago(oldest.fetchedAt)}`}
          >
            {stale
              ? `${plural(stale, "clone")} not fetched in ${STALE_FETCH_DAYS}+ days`
              : `clones fetched within ${ago(oldest.fetchedAt).replace(" ago", "")}`}
          </span>
        </>
      )}
    </p>
  );
}
