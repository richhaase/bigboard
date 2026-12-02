import type { BucketInterval } from "./shared";
import { HOUR, SECOND } from "./time";

const WEEK_STARTS_ON = 0;
const formatters = new Map<string, Intl.DateTimeFormat>();

export interface Period {
  since: string;
  until: string;
  previousSince: string;
  previousUntil: string;
}
export interface Span {
  start: string;
  end: string;
}

export function resolveTimezone(value: string | undefined): string {
  if (!value) return "UTC";
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    return "UTC";
  }
}

export function machineTimezone(): string {
  return resolveTimezone(new Intl.DateTimeFormat().resolvedOptions().timeZone);
}

function formatter(timezone: string): Intl.DateTimeFormat {
  let value = formatters.get(timezone);
  if (!value) {
    value = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formatters.set(timezone, value);
  }
  return value;
}

function wallTime(
  instant: number,
  timezone: string,
): [year: number, month: number, day: number, hour: number, minute: number, second: number] {
  const parts: Record<string, number> = {};
  for (const part of formatter(timezone).formatToParts(new Date(instant)))
    if (part.type !== "literal") parts[part.type] = Number(part.value);
  return [parts.year, parts.month, parts.day, parts.hour, parts.minute, parts.second];
}

function offset(instant: number, timezone: string): number {
  const [year, month, day, hour, minute, second] = wallTime(instant, timezone);
  return (
    Date.UTC(year, month - 1, day, hour, minute, second) - Math.floor(instant / SECOND) * SECOND
  );
}

function instantAt(
  timezone: string,
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
): number {
  const wall = Date.UTC(year, month - 1, day, hour, minute, second);
  const first = wall - offset(wall, timezone);
  const settled = wall - offset(first, timezone);
  const shows = (instant: number) => instant + offset(instant, timezone) === wall;
  return first === settled || shows(settled)
    ? settled
    : shows(first)
      ? first
      : Math.max(first, settled);
}

function startOfDay(instant: number, timezone: string, addDays = 0): number {
  const [year, month, day] = wallTime(instant, timezone);
  return instantAt(timezone, year, month, day + addDays);
}

function startOfHour(instant: number, timezone: string): number {
  const local = instant + offset(instant, timezone);
  return instant - (((local % HOUR) + HOUR) % HOUR);
}

function shiftDays(instant: number, timezone: string, days: number): number {
  const [year, month, day, hour, minute, second] = wallTime(instant, timezone);
  return instantAt(timezone, year, month, day + days, hour, minute, second) + (instant % 1000);
}

function startOfWeek(instant: number, timezone: string): number {
  const [year, month, day] = wallTime(instant, timezone);
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return instantAt(timezone, year, month, day - ((weekday - WEEK_STARTS_ON + 7) % 7));
}

const iso = (instant: number) => new Date(instant).toISOString();

export function intervalFor(days: number): BucketInterval {
  return days === 1 ? "hour" : days <= 30 ? "day" : "week";
}

export function periodFor(days: number, until: string, timezone: string): Period {
  const end = Date.parse(until);
  const since =
    days === 1
      ? startOfHour(end - 1, timezone) - 23 * HOUR
      : startOfDay(end - 1, timezone, 1 - days);
  return {
    since: iso(since),
    until,
    previousSince: iso(onePeriodEarlier(since, days, timezone)),
    previousUntil: iso(onePeriodEarlier(end, days, timezone)),
  };
}

function onePeriodEarlier(instant: number, days: number, timezone: string): number {
  return days === 1 ? instant - 24 * HOUR : shiftDays(instant, timezone, -days);
}

export function previousSpan(edge: Span, days: number, timezone: string): Span {
  return {
    start: iso(onePeriodEarlier(Date.parse(edge.start), days, timezone)),
    end: iso(onePeriodEarlier(Date.parse(edge.end), days, timezone)),
  };
}

export function bucketSpans(
  since: string,
  until: string,
  interval: BucketInterval,
  timezone: string,
): Span[] {
  const first = Date.parse(since),
    last = Date.parse(until);
  const edges: Span[] = [];
  const next = (start: number) =>
    interval === "hour"
      ? startOfHour(start, timezone) + HOUR
      : interval === "day"
        ? startOfDay(start, timezone, 1)
        : startOfDay(startOfWeek(start, timezone), timezone, 7);
  for (let start = first; start < last && edges.length < 400; ) {
    const end = Math.min(last, Math.max(next(start), start + 1));
    edges.push({ start: iso(start), end: iso(end) });
    start = end;
  }
  return edges;
}

export function spanIndex(edges: Span[], timestamp: string): number {
  let low = 0,
    high = edges.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (timestamp < edges[middle].start) high = middle - 1;
    else if (timestamp >= edges[middle].end) low = middle + 1;
    else return middle;
  }
  return -1;
}

export function zoneLabel(instant: string, timezone: string): string {
  return (
    new Intl.DateTimeFormat("en-US", { timeZone: timezone, timeZoneName: "short" })
      .formatToParts(new Date(instant))
      .find(part => part.type === "timeZoneName")?.value ?? timezone
  );
}

export function dateLabel(instant: string, timezone = "UTC"): string {
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    timeZone: timezone,
  }).format(new Date(instant));
}

export function dateTimeLabel(instant: string, timezone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(instant));
}
