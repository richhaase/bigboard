import {
  type ActivityBucket,
  type BoardHighlight,
  type BucketInterval,
  STALE_FETCH_DAYS,
} from "../shared";
import { DAY } from "../time";

export type Metric = "commits" | "lines";

export const count = new Intl.NumberFormat("en-US");
export const compact = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 1,
});

export function dateLabel(value: string, timezone = "UTC"): string {
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    timeZone: timezone,
  }).format(new Date(value));
}

export function moment(value: string, timezone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: timezone,
    timeZoneName: "short",
  }).format(new Date(value));
}

export function intervalLabel(value: string, interval: BucketInterval, timezone: string): string {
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

export function axisLabel(value: string, interval: BucketInterval, timezone: string): string {
  return interval === "hour"
    ? new Intl.DateTimeFormat("en-US", {
        hour: "numeric",
        minute: "2-digit",
        timeZone: timezone,
      }).format(new Date(value))
    : dateLabel(value, timezone);
}

export function age(value: string, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - Date.parse(value)) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}

export const INTERVAL_TEXT: Record<BucketInterval, { chart: string; instruction: string }> = {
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

export function periodLabel(days: number): string {
  return days === 1 ? "24 hours" : `${days} days`;
}

export function githubLink(value: string): string | undefined {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "github.com" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

export type Trend = "up" | "down" | "flat";

export function trend(difference: number): Trend {
  return difference > 0 ? "up" : difference < 0 ? "down" : "flat";
}

export function signed(difference: number, format: Intl.NumberFormat = count): string {
  return `${difference > 0 ? "+" : difference < 0 ? "−" : "±"}${format.format(Math.abs(difference))}`;
}

export function percentChange(commits: number, previous: number): string {
  if (previous === 0) return commits === 0 ? "0%" : "new";
  const value = Math.round((Math.abs(commits - previous) / previous) * 100);
  return `${commits > previous ? "+" : commits < previous ? "−" : ""}${value}%`;
}

export function highlightText(highlight: BoardHighlight, label: (value: string) => string): string {
  const total =
    highlight.previousCommits === null
      ? `${count.format(highlight.commits)} commits`
      : `${count.format(highlight.previousCommits)} → ${count.format(highlight.commits)} commits (${signed(highlight.commits - highlight.previousCommits)} vs previous period)`;
  if (highlight.kind === "repository-change") return `${highlight.repository}: ${total}`;
  return `${highlight.kind === "peak" ? "Busiest interval" : "Largest change"}, ${label(highlight.bucketStart)}: ${total}`;
}

export function staleFetch(value: string | null | undefined): boolean {
  return value ? Date.now() - Date.parse(value) > STALE_FETCH_DAYS * DAY : false;
}

export function columnName(
  bucket: ActivityBucket,
  metric: Metric,
  label: (value: string) => string,
): string {
  const commits = `${count.format(bucket.commits)} ${bucket.commits === 1 ? "commit" : "commits"}`;
  const current =
    metric === "lines"
      ? `${count.format(bucket.additions)} lines added, ${count.format(bucket.deletions)} removed${bucket.unknownLineCommits ? ", a lower bound" : ""}, ${commits}`
      : commits;
  const before = priorMeasure(bucket, metric);
  if (before === null) return `${label(bucket.start)}: ${current}`;
  const unit = metric === "lines" ? "lines changed" : before === 1 ? "commit" : "commits";
  return `${label(bucket.start)}: ${current}, ${count.format(before)} ${unit} in previous period (${label(bucket.previousStart ?? bucket.start)}), ${signed(measure(bucket, metric) - before)}`;
}

export function measure(bucket: ActivityBucket, metric: Metric): number {
  return metric === "commits" ? bucket.commits : bucket.additions + bucket.deletions;
}

export function priorMeasure(bucket: ActivityBucket, metric: Metric): number | null {
  if (metric === "commits") return bucket.previousCommits;
  return bucket.previousAdditions === null ||
    bucket.previousAdditions === undefined ||
    bucket.previousDeletions === null ||
    bucket.previousDeletions === undefined
    ? null
    : bucket.previousAdditions + bucket.previousDeletions;
}
