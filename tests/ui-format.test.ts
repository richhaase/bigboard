import assert from "node:assert/strict";
import { test } from "node:test";
import { dateLabel } from "../src/core/calendar";
import type { ActivityBucket, BoardHighlight } from "../src/core/shared";
import { ago } from "../src/core/time";
import {
  axisLabel,
  columnName,
  githubLink,
  highlightText,
  intervalLabel,
  measure,
  percentChange,
  periodLabel,
  priorMeasure,
  signed,
  staleFetch,
  timeLabel,
  trend,
} from "../src/ui/format";

const NOW = Date.parse("2026-11-17T12:00:00.000Z");
const MINUTE = 60_000;
const before = (milliseconds: number) => new Date(NOW - milliseconds).toISOString();

test("ages read as just now, minutes, hours up to two days, then days", () => {
  const cases: Array<[number, string]> = [
    [0, "just now"],
    [29_000, "just now"],
    [31_000, "1m ago"],
    [59 * MINUTE, "59m ago"],
    [60 * MINUTE, "1h ago"],
    [47 * 60 * MINUTE, "47h ago"],
    [48 * 60 * MINUTE, "2d ago"],
    [10 * 24 * 60 * MINUTE, "10d ago"],
    [-5 * MINUTE, "just now"],
  ];
  for (const [elapsed, expected] of cases) assert.equal(ago(before(elapsed), NOW), expected);
});

test("a fetch is stale only after seven days, and a missing fetch time is not stale", () => {
  const sevenDays = 7 * 24 * 60 * MINUTE;
  assert.equal(staleFetch(new Date(Date.now() - sevenDays - MINUTE).toISOString()), true);
  assert.equal(staleFetch(new Date(Date.now() - sevenDays + MINUTE).toISOString()), false);
  for (const missing of [null, undefined, ""]) assert.equal(staleFetch(missing), false);
});

test("changes are signed, compared in percent and classed by direction", () => {
  assert.deepEqual(
    [signed(3), signed(-3), signed(0), signed(12_345)],
    ["+3", "−3", "±0", "+12,345"],
  );
  assert.deepEqual([trend(2), trend(-2), trend(0)], ["up", "down", "flat"]);
  assert.deepEqual(
    [
      percentChange(15, 10),
      percentChange(5, 10),
      percentChange(10, 10),
      percentChange(4, 0),
      percentChange(0, 0),
    ],
    ["+50%", "−50%", "0%", "new", "0%"],
  );
});

test("dates and times show in the board's time zone", () => {
  const instant = "2026-11-17T02:30:00.000Z";
  assert.equal(dateLabel(instant, "America/Denver"), "Nov 16");
  assert.equal(dateLabel(instant), "Nov 17");
  assert.equal(timeLabel(instant, "America/Denver"), "Nov 16, 7:30 PM MST");
  assert.equal(intervalLabel(instant, "day", "America/Denver"), "Nov 16");
  assert.equal(intervalLabel(instant, "hour", "America/Denver"), "Nov 16, 7:30 PM");
  assert.equal(axisLabel(instant, "hour", "America/Denver"), "7:30 PM");
  assert.equal(axisLabel(instant, "week", "America/Denver"), "Nov 16");
  assert.deepEqual(
    [periodLabel(1), periodLabel(7), periodLabel(180)],
    ["24 hours", "7 days", "180 days"],
  );
});

test("only https links to github.com are offered", () => {
  assert.equal(
    githubLink("https://github.com/example/widget/commit/abc"),
    "https://github.com/example/widget/commit/abc",
  );
  for (const unsafe of [
    "http://github.com/example/widget",
    "https://github.com.evil.invalid/example",
    "javascript:alert(1)",
    "not a url",
  ])
    assert.equal(githubLink(unsafe), undefined, unsafe);
});

test("a highlight names its interval or repository and how it changed", () => {
  const label = (value: string) => dateLabel(value, "UTC");
  const peak: BoardHighlight = {
    kind: "peak",
    commits: 1200,
    previousCommits: null,
    bucketStart: "2026-11-16T00:00:00.000Z",
    repository: null,
  };
  assert.equal(highlightText(peak, label), "Busiest interval, Nov 16: 1,200 commits");
  assert.equal(
    highlightText({ ...peak, kind: "interval-change", commits: 4, previousCommits: 9 }, label),
    "Largest change, Nov 16: 9 → 4 commits (−5 vs previous period)",
  );
  assert.equal(
    highlightText(
      {
        kind: "repository-change",
        commits: 5,
        previousCommits: 3,
        bucketStart: null,
        repository: "example/widget",
      },
      label,
    ),
    "example/widget: 3 → 5 commits (+2 vs previous period)",
  );
});

test("a bar measures commits or lines, and the earlier period only when it is known", () => {
  const bucket: ActivityBucket = {
    start: "2026-11-16T00:00:00.000Z",
    end: "2026-11-17T00:00:00.000Z",
    previousStart: "2026-11-09T00:00:00.000Z",
    commits: 3,
    additions: 40,
    deletions: 2,
    unknownLineCommits: 0,
    previousCommits: 5,
    previousAdditions: 7,
    previousDeletions: 1,
    recordIds: [],
    recordIdsTruncated: false,
  };
  assert.deepEqual([measure(bucket, "commits"), measure(bucket, "lines")], [3, 42]);
  assert.deepEqual([priorMeasure(bucket, "commits"), priorMeasure(bucket, "lines")], [5, 8]);
  assert.equal(priorMeasure({ ...bucket, previousAdditions: null }, "lines"), null);
  assert.equal(priorMeasure({ ...bucket, previousCommits: null }, "commits"), null);
});

test("a chart column is named by what it shows, in commits or in lines", () => {
  const label = (value: string) => dateLabel(value, "UTC");
  const bucket: ActivityBucket = {
    start: "2026-11-16T00:00:00.000Z",
    end: "2026-11-17T00:00:00.000Z",
    previousStart: null,
    commits: 1,
    additions: 1240,
    deletions: 30,
    unknownLineCommits: 0,
    previousCommits: null,
    previousAdditions: null,
    previousDeletions: null,
    recordIds: [],
    recordIdsTruncated: false,
  };
  assert.equal(columnName(bucket, "commits", label), "Nov 16: 1 commit");
  assert.equal(
    columnName(bucket, "lines", label),
    "Nov 16: 1,240 lines added, 30 removed, 1 commit",
  );
  const compared = {
    ...bucket,
    commits: 3,
    unknownLineCommits: 1,
    previousStart: "2026-11-09T00:00:00.000Z",
    previousCommits: 1,
    previousAdditions: 200,
    previousDeletions: 70,
  };
  assert.equal(
    columnName(compared, "commits", label),
    "Nov 16: 3 commits, 1 commit in previous period (Nov 9), +2",
  );
  assert.equal(
    columnName(compared, "lines", label),
    "Nov 16: 1,240 lines added, 30 removed, a lower bound, 3 commits, 270 lines changed in previous period (Nov 9), +1,000",
  );
});
