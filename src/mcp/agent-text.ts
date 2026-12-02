import type { ActivityDigest, BoardSnapshot, EvidenceResult, PeopleResult } from "../core/board";
import { dateTimeLabel, zoneLabel } from "../core/calendar";
import { MAX_EVIDENCE_FILES } from "../core/collection";
import { progressSentence } from "../core/refresh";

function plural(value: number, noun: string, many = `${noun}s`): string {
  return `${value} ${value === 1 ? noun : many}`;
}
function scopeText(scope: BoardSnapshot["scope"]): string {
  return `${dateTimeLabel(scope.since, scope.timezone)} to ${dateTimeLabel(scope.until, scope.timezone)} ${zoneLabel(scope.until, scope.timezone)} (calendar days in ${scope.timezone})`;
}
function unfetchedText(repositories: BoardSnapshot["coverage"]["repositories"]): string {
  const unfetched = repositories
    .filter(repo => repo.fetchFailed)
    .map(repo =>
      repo.fetchError
        ? `${repo.repository} (${repo.fetchError.replace(/\.$/, "")})`
        : repo.repository,
    );
  return unfetched.length
    ? ` Could not be fetched at the last refresh, so these show their last fetched history: ${unfetched.join(", ")}.`
    : "";
}
export function boardText(board: BoardSnapshot): string {
  return (
    `BigBoard ${board.boardId}, revision ${board.revision}, snapshot ${board.snapshotId}. ${board.query.repository}, ` +
    `${scopeText(board.scope)}. ${plural(board.totals.commits, "recorded non-merge commit")}. ` +
    `${plural(board.totals.unknownLineCommits, "commit has", "commits have")} unknown line counts. ${board.initialView ? `Opening ${board.initialView}. ` : ""}${board.coverage.note}` +
    (board.refresh
      ? ` ${progressSentence(board.refresh.message, board.refresh.git.completedRepositories, board.refresh.git.totalRepositories)}`
      : "") +
    unfetchedText(board.coverage.repositories)
  );
}
export function evidenceText(evidence: EvidenceResult): string {
  return (
    `Commit evidence for board ${evidence.boardId}, snapshot ${evidence.snapshotId}. ` +
    (evidence.selectedPersonId ? `Selected contributor ${evidence.selectedPersonId}. ` : "") +
    (evidence.bucketStart
      ? `Selected interval starting ${dateTimeLabel(evidence.bucketStart, evidence.scope.timezone)}. `
      : "Whole board period. ") +
    `${evidence.records.length}/${plural(evidence.totalRecords, "commit record")} on this page. ` +
    `${evidence.coverage.note}\n${JSON.stringify({ records: evidence.records, nextCursor: evidence.nextCursor })}`
  );
}
export function peopleText(people: PeopleResult): string {
  return (
    `Contributors for board ${people.boardId}, snapshot ${people.snapshotId}. Contributors are grouped by mailmapped author email. ` +
    `${people.people.length}/${plural(people.totalPeople, "person", "people")} on this page. ${people.coverage.note}\n${JSON.stringify({ people: people.people, nextCursor: people.nextCursor })}`
  );
}
function versusPrevious(current: number, previous: number | null | undefined): string {
  if (previous === null || previous === undefined) return "";
  const difference = current - previous;
  return ` (${difference > 0 ? "+" : ""}${difference} vs ${previous} in the previous period)`;
}
function section(title: string, lines: string[]): string[] {
  return lines.length ? ["", title, ...lines] : [];
}
function digestSummary(digest: ActivityDigest): string[] {
  const { totals } = digest;
  const lines = [
    `BigBoard digest: ${digest.query.repository === "all" ? "all configured repositories" : digest.query.repository}, ${digest.query.days === 1 ? "last 24 hours" : `last ${digest.query.days} days`}, ${scopeText(digest.scope)}.`,
    digest.collectedAt
      ? `Collected ${digest.collectedAt}. ${digest.coverage.note}`
      : digest.coverage.note,
    `Totals: ${plural(totals.commits, "non-merge commit")}${versusPrevious(totals.commits, totals.previousCommits)}, +${totals.additions}/-${totals.deletions} lines${totals.unknownLineCommits ? ` (${plural(totals.unknownLineCommits, "commit has", "commits have")} unknown line counts)` : ""}, ${plural(digest.contributors.total, "contributor")}${digest.contributors.new === null ? "" : `, ${digest.contributors.new} new in this period`}, ${plural(digest.repositories.length + digest.otherRepositories, "active repository", "active repositories")}.`,
  ];
  if (digest.query.compare && totals.previousCommits === null && digest.collectedAt)
    lines.push("The previous period is not fully collected, so no comparison is given.");
  const stale = digest.coverage.repositories
    .filter(repo => repo.fetchedAt)
    .sort((a, b) => (a.fetchedAt ?? "").localeCompare(b.fetchedAt ?? ""))[0];
  if (stale) lines.push(`Oldest recorded fetch: ${stale.repository} at ${stale.fetchedAt}.`);
  const unfetched = unfetchedText(digest.coverage.repositories).trim();
  if (unfetched) lines.push(unfetched);
  return lines;
}
function highlightLines(digest: ActivityDigest): string[] {
  return digest.highlights.map(
    item =>
      `- ${item.kind === "repository-change" ? `${item.repository} moved most` : `${item.kind === "peak" ? "Busiest" : "Largest change in"} ${digest.interval} starting ${dateTimeLabel(item.bucketStart, digest.scope.timezone)}`}: ${plural(item.commits, "commit")}${versusPrevious(item.commits, item.previousCommits)}`,
  );
}
function repositoryLines(digest: ActivityDigest): string[] {
  const lines = digest.repositories.flatMap(repo => [
    `- ${repo.repository}: ${plural(repo.commits, "commit")}${versusPrevious(repo.commits, repo.previousCommits)}, +${repo.additions}/-${repo.deletions}, ${plural(repo.people, "contributor")}`,
    ...repo.recent.map(
      commit =>
        `  - ${dateTimeLabel(commit.timestamp, digest.scope.timezone)} ${commit.sha} ${commit.contributor}: ${commit.subject}`,
    ),
  ]);
  if (lines.length && digest.otherRepositories)
    lines.push(`- and ${plural(digest.otherRepositories, "more repository", "more repositories")}`);
  return lines;
}
function peopleLines(digest: ActivityDigest): string[] {
  const lines = digest.people.flatMap(person => [
    `- ${person.name} <${person.identity}>${person.newInPeriod ? " (new)" : ""}: ${plural(person.commits, "commit")}${versusPrevious(person.commits, person.previousCommits)}, +${person.additions}/-${person.deletions}, in ${person.repositories.join(", ")}`,
    ...person.recent.map(subject => `  - ${subject}`),
  ]);
  if (lines.length && digest.otherPeople)
    lines.push(`- and ${plural(digest.otherPeople, "more contributor")}`);
  return lines;
}
export function digestText(digest: ActivityDigest): string {
  return [
    ...digestSummary(digest),
    ...section("Highlights:", highlightLines(digest)),
    ...section("Repositories:", repositoryLines(digest)),
    ...section("People:", peopleLines(digest)),
    ...section(
      `Most-changed areas (from up to ${MAX_EVIDENCE_FILES} paths per commit):`,
      digest.areas.map(
        area =>
          `- ${area.repository} ${area.area}: ${plural(area.commits, "commit")}, +${area.additions}/-${area.deletions}`,
      ),
    ),
  ].join("\n");
}
