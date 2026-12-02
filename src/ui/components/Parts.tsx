import type { ActivityRecord } from "../../core/collection";
import type { BoardController } from "../controller";
import { count, githubLink, percentChange, signed, timeLabel, trend } from "../format";

export function CommitRow({ record, timezone }: { record: ActivityRecord; timezone: string }) {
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
          <time dateTime={record.timestamp}>{timeLabel(record.timestamp, timezone)}</time>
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

export function Delta({ commits, previous }: { commits: number; previous: number }) {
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

export function HeatStrip({ series, max }: { series: number[]; max: number }) {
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

export function Sparkline({ series }: { series: number[] }) {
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

export function SelectionAction({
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
