import assert from "node:assert/strict";
import { test } from "node:test";
import {
  calendarEdges,
  edgeIndex,
  intervalFor,
  machineTimezone,
  periodFor,
  previousEdge,
  resolveTimezone,
  zoneLabel,
} from "../src/calendar";

const HOUR = 3_600_000;
const hours = (edge: { start: string; end: string }) =>
  (Date.parse(edge.end) - Date.parse(edge.start)) / HOUR;
const days = (since: string, until: string, timezone: string) =>
  calendarEdges(since, until, "day", timezone).map(edge => [edge.start, hours(edge)]);

test("a day is 23 or 25 hours long when clocks change by an hour", () => {
  assert.deepEqual(days("2026-03-07T07:00:00.000Z", "2026-03-10T06:00:00.000Z", "America/Denver"), [
    ["2026-03-07T07:00:00.000Z", 24],
    ["2026-03-08T07:00:00.000Z", 23],
    ["2026-03-09T06:00:00.000Z", 24],
  ]);
  assert.deepEqual(days("2026-10-31T06:00:00.000Z", "2026-11-03T07:00:00.000Z", "America/Denver"), [
    ["2026-10-31T06:00:00.000Z", 24],
    ["2026-11-01T06:00:00.000Z", 25],
    ["2026-11-02T07:00:00.000Z", 24],
  ]);
});

test("a zone whose clocks change by half an hour has days of 23.5 and 24.5 hours", () => {
  assert.deepEqual(
    days("2024-04-06T13:00:00.000Z", "2024-04-08T13:30:00.000Z", "Australia/Lord_Howe"),
    [
      ["2024-04-06T13:00:00.000Z", 24.5],
      ["2024-04-07T13:30:00.000Z", 24],
    ],
  );
  assert.deepEqual(
    days("2024-10-05T13:30:00.000Z", "2024-10-07T13:00:00.000Z", "Australia/Lord_Howe"),
    [
      ["2024-10-05T13:30:00.000Z", 23.5],
      ["2024-10-06T13:00:00.000Z", 24],
    ],
  );
});

test("a day whose midnight is skipped starts when the clock resumes", () => {
  assert.deepEqual(
    days("2024-09-07T04:00:00.000Z", "2024-09-10T03:00:00.000Z", "America/Santiago"),
    [
      ["2024-09-07T04:00:00.000Z", 24],
      ["2024-09-08T04:00:00.000Z", 23],
      ["2024-09-09T03:00:00.000Z", 24],
    ],
  );
  const period = periodFor(7, "2024-09-08T12:00:00.000Z", "America/Santiago");
  assert.equal(period.since, "2024-09-02T04:00:00.000Z");
  assert.equal(
    calendarEdges(period.since, period.until, "day", "America/Santiago").at(-1)!.start,
    "2024-09-08T04:00:00.000Z",
  );
});

test("zones on either side of the date line put the same moment on different days", () => {
  const until = "2026-11-17T12:00:00.000Z";
  assert.equal(periodFor(7, until, "Pacific/Kiritimati").since, "2026-11-11T10:00:00.000Z");
  assert.equal(
    calendarEdges("2026-11-11T10:00:00.000Z", until, "day", "Pacific/Kiritimati").at(-1)!.start,
    "2026-11-17T10:00:00.000Z",
  );
  assert.equal(periodFor(7, until, "Pacific/Pago_Pago").since, "2026-11-11T11:00:00.000Z");
  assert.equal(
    calendarEdges("2026-11-11T11:00:00.000Z", until, "day", "Pacific/Pago_Pago").at(-1)!.start,
    "2026-11-17T11:00:00.000Z",
  );
});

test("the 24-hour view uses clock hours in zones offset by 30 or 45 minutes", () => {
  for (const [timezone, since, lastStart] of [
    ["Asia/Kolkata", "2026-11-16T12:30:00.000Z", "2026-11-17T11:30:00.000Z"],
    ["Asia/Kathmandu", "2026-11-16T12:15:00.000Z", "2026-11-17T11:15:00.000Z"],
  ]) {
    const period = periodFor(1, "2026-11-17T12:00:00.000Z", timezone);
    const edges = calendarEdges(period.since, period.until, "hour", timezone);
    assert.equal(period.since, since, timezone);
    assert.deepEqual(
      [edges.length, edges.at(-1)!.start, edges.at(-1)!.end],
      [24, lastStart, "2026-11-17T12:00:00.000Z"],
      timezone,
    );
    assert.ok(
      edges.slice(0, -1).every(edge => hours(edge) === 1),
      timezone,
    );
  }
  const whole = periodFor(1, "2026-11-17T12:00:00.000Z", "UTC");
  assert.equal(whole.since, "2026-11-16T12:00:00.000Z");
  assert.equal(calendarEdges(whole.since, whole.until, "hour", "UTC").length, 24);
});

test("the hour that repeats when clocks go back is two separate intervals, and the 24-hour comparison never overlaps the period", () => {
  const period = periodFor(1, "2025-11-02T12:30:00.000Z", "America/Denver");
  const edges = calendarEdges(period.since, period.until, "hour", "America/Denver");
  assert.deepEqual([period.since, edges.length], ["2025-11-01T13:00:00.000Z", 24]);
  assert.deepEqual(
    edges
      .filter(
        edge => edge.start >= "2025-11-02T07:00:00.000Z" && edge.start < "2025-11-02T09:00:00.000Z",
      )
      .map(edge => [edge.start, hours(edge)]),
    [
      ["2025-11-02T07:00:00.000Z", 1],
      ["2025-11-02T08:00:00.000Z", 1],
    ],
  );
  assert.deepEqual(
    [period.previousSince, period.previousUntil],
    ["2025-10-31T13:00:00.000Z", "2025-11-01T12:30:00.000Z"],
  );
  const spring = periodFor(1, "2025-03-09T23:23:00.000Z", "America/Denver");
  assert.deepEqual(
    [spring.since, spring.previousUntil],
    ["2025-03-09T00:00:00.000Z", "2025-03-08T23:23:00.000Z"],
  );
});

test("weeks run Sunday to Saturday in the local zone and a period ending at midnight keeps its last day whole", () => {
  const period = periodFor(90, "2026-11-17T12:00:00.000Z", "America/Denver");
  const weeks = calendarEdges(period.since, period.until, "week", "America/Denver");
  assert.equal(period.since, "2026-08-20T06:00:00.000Z");
  assert.deepEqual(
    weeks.slice(0, 2).map(edge => edge.start),
    ["2026-08-20T06:00:00.000Z", "2026-08-23T06:00:00.000Z"],
  );
  assert.deepEqual(
    weeks
      .slice(1, -1)
      .map(edge =>
        new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: "America/Denver" }).format(
          new Date(edge.start),
        ),
      )
      .filter(day => day !== "Sun"),
    [],
  );
  assert.equal(hours(weeks.find(edge => edge.start === "2026-11-01T06:00:00.000Z")!), 7 * 24 + 1);
  const midnight = periodFor(7, "2026-11-17T07:00:00.000Z", "America/Denver");
  assert.equal(midnight.since, "2026-11-10T07:00:00.000Z");
  assert.deepEqual(
    days(midnight.since, midnight.until, "America/Denver").map(([, length]) => length),
    [24, 24, 24, 24, 24, 24, 24],
  );
});

test("comparison shifts by local days, keeping the time of day across a clock change", () => {
  const period = periodFor(7, "2026-11-03T19:30:00.000Z", "America/Denver");
  assert.deepEqual(period, {
    since: "2026-10-28T06:00:00.000Z",
    until: "2026-11-03T19:30:00.000Z",
    previousSince: "2026-10-21T06:00:00.000Z",
    previousUntil: "2026-10-27T18:30:00.000Z",
  });
  const today = calendarEdges(period.since, period.until, "day", "America/Denver").at(-1)!;
  assert.deepEqual(previousEdge(today, 7, "America/Denver"), {
    start: "2026-10-27T06:00:00.000Z",
    end: "2026-10-27T18:30:00.000Z",
  });
});

test("for every zone and period the intervals touch, cover the period and stay within a clock change of their nominal length", () => {
  const zones = [
    "UTC",
    "America/Denver",
    "America/Santiago",
    "Australia/Lord_Howe",
    "Asia/Kathmandu",
    "Pacific/Kiritimati",
    "Pacific/Pago_Pago",
    "Europe/London",
    "Africa/Cairo",
    "America/St_Johns",
  ];
  for (const timezone of zones)
    for (let step = 0; step < 150; step += 1) {
      const until = new Date(
        Date.UTC(2024, 0, 1) + step * (5 * 24 + 7) * HOUR + step * 61_000 + 1,
      ).toISOString();
      for (const length of [1, 7, 30, 90, 180]) {
        const context = `${timezone} ${until} ${length}`;
        const interval = intervalFor(length);
        const period = periodFor(length, until, timezone);
        const edges = calendarEdges(period.since, period.until, interval, timezone);
        assert.equal(edges[0].start, period.since, context);
        assert.equal(edges.at(-1)!.end, until, context);
        for (let index = 1; index < edges.length; index += 1)
          assert.equal(edges[index].start, edges[index - 1].end, context);
        if (interval !== "week") assert.equal(edges.length, length === 1 ? 24 : length, context);
        const nominal = interval === "hour" ? 1 : interval === "day" ? 24 : 7 * 24;
        for (const edge of edges.slice(interval === "week" ? 1 : 0, -1))
          assert.ok(
            Math.abs(hours(edge) - nominal) <= 1,
            `${context} ${edge.start} ${hours(edge)}`,
          );
        assert.ok(hours(edges.at(-1)!) > 0 && hours(edges.at(-1)!) <= nominal + 1, context);
        assert.ok(
          period.previousSince < period.previousUntil && period.previousUntil <= period.since,
          context,
        );
        const before = edges.map(edge => previousEdge(edge, length, timezone));
        assert.equal(before[0].start, period.previousSince, context);
        assert.equal(before.at(-1)!.end, period.previousUntil, context);
        for (let index = 0; index < before.length; index += 1) {
          assert.ok(before[index].start <= before[index].end, context);
          if (index) assert.equal(before[index].start, before[index - 1].end, context);
        }
        assert.equal(edgeIndex(edges, period.since), 0, context);
        assert.equal(
          edgeIndex(edges, new Date(Date.parse(until) - 1).toISOString()),
          edges.length - 1,
          context,
        );
        assert.equal(edgeIndex(edges, until), -1, context);
        assert.equal(
          edgeIndex(edges, new Date(Date.parse(period.since) - 1).toISOString()),
          -1,
          context,
        );
        const middle = edges[edges.length >> 1];
        assert.equal(edgeIndex(edges, middle.start), edges.length >> 1, context);
      }
    }
});

test("an unknown zone falls back to UTC and the machine's zone is always usable", () => {
  assert.equal(resolveTimezone("Not/AZone"), "UTC");
  assert.equal(resolveTimezone(undefined), "UTC");
  assert.equal(resolveTimezone("America/Denver"), "America/Denver");
  assert.equal(resolveTimezone(machineTimezone()), machineTimezone());
  assert.equal(zoneLabel("2026-11-17T12:00:00.000Z", "America/Denver"), "MST");
  assert.equal(zoneLabel("2026-07-17T12:00:00.000Z", "America/Denver"), "MDT");
});
