import { basename, dirname } from "node:path";
import type { RefreshResult } from "../board-store";
import type {
  ActivityDigest,
  BoardSnapshot,
  PeopleResult,
  RepositoryCoverage,
} from "../core/board";
import { dateLabel, zoneLabel } from "../core/calendar";
import type { BoardMetric } from "../core/query";
import type { SourceConfiguration } from "../core/sources";
import { ago } from "../core/time";
import type { DoctorReport, InstallReport, Registration, SkillLink } from "./install";
import {
  bar,
  homeRelative,
  number,
  pad,
  paint,
  plural,
  type Screen,
  short,
  sparkline,
  table,
  truncate,
  visibleLength,
} from "./style";

const BAR_WIDTH = 16;
const NARROWEST_BAR = 3;
const MOST_ROWS_AS_BARS = 14;

const AREA_LABELS = ["", "", "commits", "lines"];

function against(days: number, compared: (number | null | undefined)[]): string {
  if (compared.every(value => value === null || value === undefined)) return "";
  return `vs prev ${days === 1 ? "24h" : `${days}d`}`;
}

type Scope = BoardSnapshot["scope"];
type Coverage = BoardSnapshot["coverage"];

function weekday(instant: string, timezone: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: timezone, weekday: "short" }).format(
    new Date(instant),
  );
}

function hour(instant: string, timezone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hour: "numeric",
    hour12: true,
  }).format(new Date(instant));
}

function period(days: number): string {
  return days === 1 ? "last 24 hours" : `last ${days} days`;
}

function heading(screen: Screen, title: string, detail = ""): string {
  return `${paint(screen, title, "bold")}${detail ? paint(screen, `  ${detail}`, "dim") : ""}`;
}

function titleLines(
  screen: Screen,
  scope: Scope,
  days: number,
  repository: string,
  collectedAt: string | null,
  suffix = "",
): string[] {
  const where = repository === "all" ? "all repositories" : repository;
  const range = `${dateLabel(scope.since, scope.timezone)} – ${dateLabel(scope.until, scope.timezone)} ${zoneLabel(scope.until, scope.timezone)}`;
  const collected = collectedAt
    ? `collected ${ago(collectedAt, screen.now)}`
    : "nothing collected yet";
  return [
    `${paint(screen, "BigBoard", "bold", "cyan")}  ${paint(screen, `${period(days)} · ${where}${suffix}`, "bold")}`,
    paint(screen, `${range} · ${collected}`, "dim"),
  ];
}

function change(screen: Screen, current: number, previous: number | null | undefined): string {
  if (previous === null || previous === undefined) return "";
  const difference = current - previous;
  if (difference === 0) return paint(screen, "±0", "dim");
  return difference > 0
    ? paint(screen, `▲ ${short(difference)}`, "green")
    : paint(screen, `▼ ${short(-difference)}`, "red");
}

function lines(screen: Screen, additions: number, deletions: number): string {
  return `${paint(screen, `+${short(additions)}`, "green")} ${paint(screen, `−${short(deletions)}`, "red")}`;
}

function sharedOwner(repositories: string[]): string | null {
  const owners = new Set(repositories.map(repository => repository.split("/")[0]));
  return repositories.length > 1 && owners.size === 1 ? repositories[0].split("/")[0] : null;
}

function named(owner: string | null): (repository: string) => string {
  return repository => (owner ? repository.slice(owner.length + 1) : repository);
}

function drawBars(
  screen: Screen,
  rows: string[][],
  column: number,
  values: number[],
  labels: string[],
  indent = 2,
): string[][] {
  const maximum = Math.max(0, ...values);
  const columns = rows[0]?.length ?? 0;
  const used = Array.from({ length: columns }, (_, index) =>
    index === column
      ? 0
      : Math.max(visibleLength(labels[index] ?? ""), ...rows.map(row => visibleLength(row[index]))),
  ).reduce((sum, width) => sum + width, 2 * (columns - 1));
  const width = Math.max(NARROWEST_BAR, Math.min(BAR_WIDTH, screen.width - indent - used));
  return rows.map((row, position) =>
    row.map((cell, index) =>
      index === column
        ? paint(screen, pad(bar(values[position], maximum, width), width), "cyan")
        : cell,
    ),
  );
}

function displayNames(
  people: { name: string; identity: string; newInPeriod: boolean | null }[],
): string[] {
  const seen = new Map<string, number>();
  for (const person of people) seen.set(person.name, (seen.get(person.name) ?? 0) + 1);
  return people.map(
    person =>
      `${person.name}${(seen.get(person.name) ?? 0) > 1 ? ` <${person.identity}>` : ""}${person.newInPeriod ? " (new)" : ""}`,
  );
}

function wrapped(screen: Screen, items: string[]): string[] {
  const separator = "  ·  ";
  const rows: string[][] = [[]];
  let used = 2;
  for (const item of items) {
    const length = visibleLength(item);
    const current = rows[rows.length - 1];
    if (current.length && used + separator.length + length > screen.width) {
      rows.push([item]);
      used = 2 + length;
    } else {
      used += (current.length ? separator.length : 0) + length;
      current.push(item);
    }
  }
  return rows.map(row => `  ${row.join(paint(screen, separator, "dim"))}`);
}

function coverageNotes(screen: Screen, coverage: Coverage, collectedAt: string | null): string[] {
  if (!collectedAt) return [paint(screen, coverage.note, "yellow")];
  const notes: string[] = [];
  const unfetched = coverage.repositories
    .filter(repo => repo.fetchFailed)
    .map(repo => repo.repository);
  if (unfetched.length)
    notes.push(
      paint(
        screen,
        `! ${plural(unfetched.length, "clone")} could not be fetched and may be behind: ${unfetched.join(", ")}`,
        "yellow",
      ),
    );
  const incomplete = coverage.repositories
    .filter(repo => !repo.historyComplete)
    .map(repo => repo.repository);
  if (incomplete.length)
    notes.push(
      paint(
        screen,
        `! History is incomplete for ${incomplete.join(", ")}; counts are lower bounds.`,
        "yellow",
      ),
    );
  const partial = coverage.repositories.filter(
    repo => repo.historyComplete && !repo.linesComplete,
  ).length;
  if (partial)
    notes.push(
      paint(
        screen,
        `${plural(partial, "repository", "repositories")} ${partial === 1 ? "has" : "have"} commits with unknown line counts, so line totals are lower bounds.`,
        "dim",
      ),
    );
  return notes;
}

function activityLines(screen: Screen, digest: ActivityDigest): string[] {
  const { activity, interval, scope } = digest;
  if (!activity.length) return [];
  const maximum = Math.max(0, ...activity.map(item => item.commits));
  const label = (start: string) =>
    interval === "hour"
      ? hour(start, scope.timezone)
      : interval === "day"
        ? `${weekday(start, scope.timezone)} ${dateLabel(start, scope.timezone)}`
        : `week of ${dateLabel(start, scope.timezone)}`;
  if (activity.length > MOST_ROWS_AS_BARS) {
    const peak = activity.reduce((best, item) => (item.commits > best.commits ? item : best));
    return [
      heading(screen, "Activity", `commits per ${interval}`),
      `  ${paint(screen, dateLabel(activity[0].start, scope.timezone), "dim")} ${paint(screen, sparkline(activity.map(item => item.commits)), "cyan")} ${paint(screen, dateLabel(activity[activity.length - 1].start, scope.timezone), "dim")}`,
      paint(screen, `  busiest ${label(peak.start)} with ${plural(peak.commits, "commit")}`, "dim"),
    ];
  }
  const width = Math.max(10, Math.min(40, screen.width - 30));
  const rows = activity.map(item => [
    paint(screen, label(item.start), "dim"),
    paint(screen, pad(bar(item.commits, maximum, width), width), "cyan"),
    number(item.commits),
  ]);
  return [
    heading(screen, "Activity", `commits per ${interval}`),
    ...table(rows, [{}, {}, { align: "right" }], screen),
  ];
}

function repositoryLines(screen: Screen, digest: ActivityDigest, commits: boolean): string[] {
  if (!digest.repositories.length) return [];
  const { scope, query } = digest;
  const out: string[] = [];
  const owner = sharedOwner(digest.coverage.repositories.map(repo => repo.repository));
  const name = named(owner);
  const cells = digest.repositories.map(repo => [
    name(repo.repository),
    "",
    number(repo.commits),
    change(screen, repo.commits, repo.previousCommits),
    lines(screen, repo.additions, repo.deletions),
    paint(screen, plural(repo.people, "person", "people"), "dim"),
  ]);
  const labels = [
    "",
    "",
    "commits",
    against(
      query.days,
      digest.repositories.map(repo => repo.previousCommits),
    ),
    "lines",
    "contributors",
  ];
  const rows = drawBars(
    screen,
    cells,
    1,
    digest.repositories.map(repo => repo.commits),
    labels,
  );
  out.push(
    "",
    ...table(rows, [{ shrink: true }, {}, { align: "right" }, {}, {}, {}], screen, 2, {
      title: owner ? `Repositories in ${owner}` : "Repositories",
      labels,
    }),
  );
  if (commits)
    for (const repo of digest.repositories) {
      if (!repo.recent.length) continue;
      out.push("", paint(screen, `  ${name(repo.repository)}`, "bold"));
      out.push(
        ...table(
          repo.recent.map(commit => [
            paint(screen, dateLabel(commit.timestamp, scope.timezone), "dim"),
            paint(screen, commit.sha.slice(0, 7), "yellow"),
            commit.subject,
            paint(screen, commit.contributor, "dim"),
          ]),
          [{}, {}, { shrink: true }, {}],
          screen,
          4,
        ),
      );
    }
  if (digest.otherRepositories)
    out.push(
      paint(
        screen,
        `  and ${plural(digest.otherRepositories, "more repository", "more repositories")}`,
        "dim",
      ),
    );
  return out;
}

function peopleLines(screen: Screen, digest: ActivityDigest): string[] {
  if (!digest.people.length) return [];
  const out: string[] = [];
  const names = displayNames(digest.people);
  const labels = [
    "",
    "",
    "commits",
    against(
      digest.query.days,
      digest.people.map(person => person.previousCommits),
    ),
    "lines",
  ];
  const rows = drawBars(
    screen,
    digest.people.map((person, index) => [
      names[index],
      "",
      number(person.commits),
      change(screen, person.commits, person.previousCommits),
      lines(screen, person.additions, person.deletions),
    ]),
    1,
    digest.people.map(person => person.commits),
    labels,
  );
  out.push(
    "",
    ...table(rows, [{ shrink: true }, {}, { align: "right" }, {}, {}], screen, 2, {
      title: "People",
      labels,
    }),
  );
  if (digest.otherPeople)
    out.push(paint(screen, `  and ${plural(digest.otherPeople, "more contributor")}`, "dim"));
  return out;
}

function areaLines(screen: Screen, digest: ActivityDigest): string[] {
  if (!digest.areas.length) return [];
  const { query } = digest;
  const out: string[] = [];
  const rows = drawBars(
    screen,
    digest.areas.map(area => [
      `${query.repository === "all" ? `${area.repository.split("/")[1] ?? area.repository} ` : ""}${area.area}`,
      "",
      number(area.commits),
      lines(screen, area.additions, area.deletions),
    ]),
    1,
    digest.areas.map(area => area.commits),
    AREA_LABELS,
  );
  out.push(
    "",
    ...table(rows, [{ shrink: true }, {}, { align: "right" }, {}], screen, 2, {
      title: "Most-changed areas",
      labels: AREA_LABELS,
    }),
  );
  return out;
}

export function renderSummary(digest: ActivityDigest, screen: Screen, commits = false): string {
  const { totals, scope, query } = digest;
  const out = titleLines(screen, scope, query.days, query.repository, digest.collectedAt);
  if (!digest.collectedAt)
    return [...out, "", ...coverageNotes(screen, digest.coverage, null)].join("\n");
  const active = digest.repositories.length + digest.otherRepositories;
  const configured = digest.coverage.repositories.length;
  const stats = [
    `${paint(screen, number(totals.commits), "bold")} ${totals.commits === 1 ? "commit" : "commits"} ${change(screen, totals.commits, totals.previousCommits)}`.trimEnd(),
    `${lines(screen, totals.additions, totals.deletions)} lines`,
    `${paint(screen, number(digest.contributors.total), "bold")} ${digest.contributors.total === 1 ? "contributor" : "contributors"}${digest.contributors.new ? paint(screen, ` (${digest.contributors.new} new)`, "dim") : ""}`,
    `${paint(screen, number(active), "bold")} of ${plural(configured, "repository", "repositories")} active`,
  ];
  out.push("", ...wrapped(screen, stats));
  if (query.compare && totals.previousCommits === null)
    out.push(
      paint(
        screen,
        "  The previous period is not fully collected, so no comparison is shown.",
        "dim",
      ),
    );
  const chart = activityLines(screen, digest);
  if (chart.length) out.push("", ...chart);

  out.push(
    ...repositoryLines(screen, digest, commits),
    ...peopleLines(screen, digest),
    ...areaLines(screen, digest),
  );

  const notes = coverageNotes(screen, digest.coverage, digest.collectedAt);
  if (notes.length) out.push("", ...notes.map(note => truncate(note, 400)));
  return out.join("\n");
}

export function renderPeople(
  people: PeopleResult,
  sort: BoardMetric,
  screen: Screen,
  collectedAt: string | null,
): string {
  const { query, scope } = people;
  const out = titleLines(
    screen,
    scope,
    query.days,
    query.repository,
    collectedAt,
    ` · people by ${sort === "lines" ? "lines changed" : "commits"}`,
  );
  if (!people.people.length)
    return [...out, "", paint(screen, "  No contributors in this period.", "dim")].join("\n");
  const value = (person: PeopleResult["people"][number]) =>
    sort === "lines" ? person.additions + person.deletions : person.commits;
  const names = displayNames(people.people);
  const labels = [
    "",
    "",
    "",
    "commits",
    against(
      query.days,
      people.people.map(person => person.previousCommits),
    ),
    "lines",
    "repos",
  ];
  const rows = drawBars(
    screen,
    people.people.map((person, index) => [
      paint(screen, `${index + 1}`, "dim"),
      names[index],
      "",
      number(person.commits),
      change(screen, person.commits, person.previousCommits),
      lines(screen, person.additions, person.deletions),
      paint(screen, plural(person.repositories.length, "repo"), "dim"),
    ]),
    2,
    people.people.map(value),
    labels,
  );
  out.push(
    "",
    ...table(
      rows,
      [{ align: "right" }, { shrink: true }, {}, { align: "right" }, {}, {}, {}],
      screen,
      2,
      { title: "Contributors", labels },
    ),
  );
  if (people.totalPeople > people.people.length)
    out.push(
      paint(
        screen,
        `  and ${plural(people.totalPeople - people.people.length, "more contributor")}`,
        "dim",
      ),
    );
  const notes = coverageNotes(screen, people.coverage, collectedAt);
  if (notes.length) out.push("", ...notes);
  return out.join("\n");
}

function sourceState(screen: Screen, coverage: RepositoryCoverage | undefined): string {
  if (coverage?.fetchFailed) return paint(screen, "✗ fetch failed", "red");
  if (!coverage?.head) return paint(screen, "· not collected", "dim");
  if (!coverage.historyComplete) return paint(screen, "! history incomplete", "yellow");
  if (!coverage.linesComplete) return paint(screen, "! lines incomplete", "yellow");
  return paint(screen, "✓", "green");
}

export function renderSources(
  sources: SourceConfiguration,
  board: BoardSnapshot,
  screen: Screen,
): string {
  const count = sources.repositories.length;
  const out = [
    `${paint(screen, "BigBoard", "bold", "cyan")}  ${paint(screen, plural(count, "source"), "bold")}`,
    paint(
      screen,
      `${board.collectedAt ? `collected ${ago(board.collectedAt, screen.now)}` : "nothing collected yet"} · ${sources.fetch === false ? "fetching is off" : "fetches each default branch on open and refresh"}`,
      "dim",
    ),
  ];
  if (!count)
    return [
      ...out,
      "",
      paint(screen, "  No repositories are configured. Ask your agent to set up BigBoard.", "dim"),
    ].join("\n");
  const owner = sharedOwner(sources.repositories.map(repo => repo.id));
  const name = named(owner);
  const parents = new Set(sources.repositories.map(repo => dirname(repo.path)));
  const folder = count > 1 && parents.size === 1 ? [...parents][0] : null;
  const location = (repo: SourceConfiguration["repositories"][number]) => {
    if (!folder) return homeRelative(repo.path);
    const directory = basename(repo.path);
    return directory === repo.id.split("/")[1] ? "" : directory;
  };
  const rows = sources.repositories.map(repo => {
    const coverage = board.coverage.repositories.find(value => value.repository === repo.id);
    const state = sourceState(screen, coverage);
    return [
      name(repo.id),
      paint(screen, `${repo.remote}/${repo.defaultBranch}`, "dim"),
      coverage?.fetchedAt
        ? `fetched ${ago(coverage.fetchedAt, screen.now)}`
        : paint(screen, "no fetch recorded", "dim"),
      state,
      location(repo),
    ];
  });
  const title = owner ? `Repositories in ${owner}` : "Repositories";
  if (owner || folder)
    out.push("", heading(screen, title, folder ? `cloned in ${homeRelative(folder)}` : ""));
  else out.push("");
  const located = rows.some(row => row[4]);
  out.push(
    ...table(
      located ? rows : rows.map(row => row.slice(0, 4)),
      located ? [{}, {}, {}, {}, { shrink: true }] : [{}, {}, {}, {}],
      screen,
    ),
  );
  const gaps = board.coverage.repositories.filter(
    repo => repo.head && repo.errors.length && !(repo.historyComplete && repo.linesComplete),
  );
  const unfetched = board.coverage.repositories.filter(repo => repo.fetchFailed);
  if (gaps.length || unfetched.length)
    out.push(
      "",
      ...unfetched.map(repo =>
        paint(
          screen,
          `✗ ${name(repo.repository)}: the last fetch failed.${repo.fetchError ? ` ${repo.fetchError}` : ""}`,
          "red",
        ),
      ),
      ...gaps.map(repo =>
        paint(screen, `! ${name(repo.repository)}: ${repo.errors.join(" ")}`, "yellow"),
      ),
    );
  return out.join("\n");
}

export function renderRefresh(result: RefreshResult, screen: Screen): string {
  const mark =
    result.notFetched.length || !result.complete
      ? paint(screen, "!", "yellow")
      : paint(screen, "✓", "green");
  const out = [
    `${mark} Collected ${plural(result.repositoryCount, "repository", "repositories")}${result.joined ? paint(screen, " (joined a refresh already running)", "dim") : ""}`,
  ];
  if (!result.complete)
    out.push(
      paint(
        screen,
        "  Some history or line counts are incomplete; run `bigboard sources` for details.",
        "yellow",
      ),
    );
  if (result.notFetched.length)
    out.push(
      paint(
        screen,
        `  Not fetched, showing last fetched history: ${result.notFetched.join(", ")}`,
        "yellow",
      ),
    );
  return out.join("\n");
}

function linkLine(screen: Screen, link: SkillLink): string {
  const path = homeRelative(link.path);
  if (link.state === "linked")
    return `    ${paint(screen, "✓", "green")} ${paint(screen, path, "dim")}`;
  if (link.state === "missing")
    return `    ${paint(screen, "·", "dim")} ${paint(screen, `${path}  not linked`, "dim")}`;
  return `    ${paint(screen, "✗", "red")} ${path}  ${paint(screen, "something else is already there; left as it is", "red")}`;
}

const SERVER_TEXT: Record<
  Registration["state"],
  [mark: string, tone: "green" | "red" | "yellow" | "dim", text: string]
> = {
  registered: ["✓", "green", "registered"],
  registered_elsewhere: [
    "!",
    "yellow",
    "registered to another copy of BigBoard; run `bigboard install` to use this one",
  ],
  plugin: ["!", "yellow", "a plugin provides this server; remove it, then run `bigboard install`"],
  not_registered: ["·", "dim", "not registered; run `bigboard install`"],
  not_installed: ["·", "dim", "not installed, skipped"],
  failed: ["✗", "red", "could not be registered"],
};

function serverLines(screen: Screen, servers: Registration[]): string[] {
  return servers.map(server => {
    const [mark, tone, text] = SERVER_TEXT[server.state];
    return `  ${paint(screen, mark, tone)} ${pad(server.harness, 7)} ${paint(screen, `${text}${server.detail ? ` (${server.detail})` : ""}`, tone === "green" ? "dim" : tone)}`;
  });
}

function storeLine(screen: Screen, store: DoctorReport["store"]): string {
  const path = paint(screen, homeRelative(store.path), "dim");
  if (store.schemaVersion === null)
    return `  ${paint(screen, "·", "dim")} Store   not created yet  ${path}`;
  if (store.schemaVersion > store.supportedSchemaVersion)
    return `  ${paint(screen, "✗", "red")} Store   schema ${store.schemaVersion} is newer than this copy reads (${store.supportedSchemaVersion}); update BigBoard  ${path}`;
  const schema =
    store.schemaVersion === 0 ? "no schema version yet" : `schema ${store.schemaVersion}`;
  return `  ${paint(screen, "✓", "green")} Store   ${schema}  ${path}`;
}

function skillsLine(screen: Screen, skills: DoctorReport["skills"]): string {
  if (!skills.installed.length)
    return `  ${paint(screen, "·", "dim")} Skills  none installed; run \`bigboard install\``;
  if (skills.outdated.length)
    return `  ${paint(screen, "!", "yellow")} Skills  ${paint(screen, `${skills.outdated.join(", ")} ${skills.outdated.length === 1 ? "differs" : "differ"} from this version; run \`bigboard install\``, "yellow")}`;
  return `  ${paint(screen, "✓", "green")} Skills  ${skills.installed.join(", ")}`;
}

export function renderDoctor(report: DoctorReport, screen: Screen): string {
  return [
    `${paint(screen, "BigBoard", "bold", "cyan")} ${paint(screen, report.version, "bold")}`,
    "",
    storeLine(screen, report.store),
    skillsLine(screen, report.skills),
    ...report.skills.links.map(link => linkLine(screen, link)),
    "",
    heading(screen, "MCP server", report.command.map(homeRelative).join(" ")),
    ...serverLines(screen, report.servers),
  ].join("\n");
}

export function renderInstall(report: InstallReport, screen: Screen): string {
  return [
    `${paint(screen, "BigBoard", "bold", "cyan")} ${paint(screen, report.version, "bold")}  ${report.ok ? paint(screen, "installed", "green") : paint(screen, "could not finish installing", "red")}`,
    "",
    `  ${paint(screen, "✓", "green")} Skills  ${report.skills.names.join(", ")}  ${paint(screen, homeRelative(report.skills.directory), "dim")}`,
    ...(report.skills.links.length
      ? report.skills.links.map(link => linkLine(screen, link))
      : [paint(screen, "    no harness skill folders found", "dim")]),
    "",
    heading(screen, "MCP server", report.command.map(homeRelative).join(" ")),
    ...serverLines(screen, report.servers),
    "",
    paint(screen, "Start a new chat in each harness to pick up the changes.", "dim"),
  ].join("\n");
}

export function renderProgress(
  completed: number,
  total: number,
  message: string,
  screen: Screen,
): string {
  const width = 20;
  return `${paint(screen, pad(bar(completed, Math.max(1, total), width), width, "left"), "cyan")} ${completed}/${total}  ${paint(screen, message, "dim")}`;
}

export function renderError(command: string, message: string, screen: Screen): string {
  return `${paint(screen, `bigboard ${command}:`, "red", "bold")} ${message}`;
}
