import { localMoment, zoneLabel } from "./calendar";
import type { ActivityDigest, BoardSnapshot, EvidenceResult, PeopleResult } from "./shared";

function count(value: number, noun: string, plural = `${noun}s`): string {
  return `${value} ${value === 1 ? noun : plural}`;
}
function scopeText(scope: BoardSnapshot["scope"]): string {
  return `${localMoment(scope.since, scope.timezone)} to ${localMoment(scope.until, scope.timezone)} ${zoneLabel(scope.until, scope.timezone)} (calendar days in ${scope.timezone})`;
}
function unfetchedText(repositories: BoardSnapshot["coverage"]["repositories"]): string {
  const unfetched = repositories.filter(repo => repo.fetchFailed).map(repo => repo.repository);
  return unfetched.length
    ? ` Could not be fetched at the last refresh, so these show their last fetched history: ${unfetched.join(", ")}.`
    : "";
}
export function boardText(board: BoardSnapshot): string {
  return (
    `BigBoard ${board.boardId}, revision ${board.revision}, snapshot ${board.snapshotId}. ${board.query.repository}, ` +
    `${scopeText(board.scope)}. ${count(board.totals.commits, "recorded non-merge commit")}. ` +
    `${count(board.totals.unknownLineCommits, "commit has", "commits have")} unknown line counts. ${board.initialView ? `Opening ${board.initialView}. ` : ""}${board.coverage.note}` +
    (board.refresh
      ? ` ${board.refresh.message} Git repositories checked ${board.refresh.git.completedRepositories}/${board.refresh.git.totalRepositories}.`
      : "") +
    unfetchedText(board.coverage.repositories)
  );
}
export function evidenceText(evidence: EvidenceResult): string {
  return (
    `Commit evidence for board ${evidence.boardId}, snapshot ${evidence.snapshotId}. ` +
    (evidence.selectedPersonId ? `Selected contributor ${evidence.selectedPersonId}. ` : "") +
    (evidence.bucketStart
      ? `Selected interval starting ${localMoment(evidence.bucketStart, evidence.scope.timezone)}. `
      : "Whole board period. ") +
    `${evidence.records.length}/${count(evidence.totalRecords, "commit record")} on this page. ` +
    `${evidence.coverage.note}\n${JSON.stringify({ records: evidence.records, nextCursor: evidence.nextCursor })}`
  );
}
export function peopleText(people: PeopleResult): string {
  return (
    `Contributors for board ${people.boardId}, snapshot ${people.snapshotId}. Contributors are grouped by mailmapped author email. ` +
    `${people.people.length}/${count(people.totalPeople, "person", "people")} on this page. ${people.coverage.note}\n${JSON.stringify({ people: people.people, nextCursor: people.nextCursor })}`
  );
}
function change(current: number, previous: number | null | undefined): string {
  if (previous === null || previous === undefined) return "";
  const difference = current - previous;
  return ` (${difference > 0 ? "+" : ""}${difference} vs ${previous} in the previous period)`;
}
export function digestText(digest: ActivityDigest): string {
  const { totals } = digest;
  const lines = [
    `BigBoard digest: ${digest.query.repository === "all" ? "all configured repositories" : digest.query.repository}, last ${digest.query.days} day${digest.query.days === 1 ? "" : "s"}, ${scopeText(digest.scope)}.`,
    digest.collectedAt
      ? `Collected ${digest.collectedAt}. ${digest.coverage.note}`
      : digest.coverage.note,
    `Totals: ${count(totals.commits, "non-merge commit")}${change(totals.commits, totals.previousCommits)}, +${totals.additions}/-${totals.deletions} lines${totals.unknownLineCommits ? ` (${count(totals.unknownLineCommits, "commit has", "commits have")} unknown line counts)` : ""}, ${count(digest.contributors.total, "contributor")}${digest.contributors.new === null ? "" : `, ${digest.contributors.new} new in this period`}, ${count(digest.repositories.length + digest.otherRepositories, "active repository", "active repositories")}.`,
  ];
  if (digest.query.compare && totals.previousCommits === null && digest.collectedAt)
    lines.push("The previous period is not fully collected, so no comparison is given.");
  const stale = digest.coverage.repositories
    .filter(repo => repo.fetchedAt)
    .sort((a, b) => (a.fetchedAt ?? "").localeCompare(b.fetchedAt ?? ""))[0];
  if (stale) lines.push(`Oldest recorded fetch: ${stale.repository} at ${stale.fetchedAt}.`);
  const unfetched = unfetchedText(digest.coverage.repositories).trim();
  if (unfetched) lines.push(unfetched);
  if (digest.highlights.length) {
    lines.push("", "Highlights:");
    for (const item of digest.highlights)
      lines.push(
        `- ${item.kind === "repository-change" ? `${item.repository} moved most` : `${item.kind === "peak" ? "Busiest" : "Largest change in"} ${digest.interval} starting ${localMoment(item.bucketStart, digest.scope.timezone)}`}: ${count(item.commits, "commit")}${change(item.commits, item.previousCommits)}`,
      );
  }
  if (digest.repositories.length) {
    lines.push("", "Repositories:");
    for (const repo of digest.repositories) {
      lines.push(
        `- ${repo.repository}: ${count(repo.commits, "commit")}${change(repo.commits, repo.previousCommits)}, +${repo.additions ?? 0}/-${repo.deletions ?? 0}, ${count(repo.people ?? 0, "contributor")}`,
      );
      for (const commit of repo.recent)
        lines.push(
          `  - ${localMoment(commit.timestamp, digest.scope.timezone)} ${commit.sha} ${commit.contributor}: ${commit.subject}`,
        );
    }
    if (digest.otherRepositories)
      lines.push(
        `- and ${count(digest.otherRepositories, "more repository", "more repositories")}`,
      );
  }
  if (digest.people.length) {
    lines.push("", "People:");
    for (const person of digest.people) {
      lines.push(
        `- ${person.name} <${person.identity}>${person.newInPeriod ? " (new)" : ""}: ${count(person.commits, "commit")}${change(person.commits, person.previousCommits)}, +${person.additions}/-${person.deletions}, in ${person.repositories.join(", ")}`,
      );
      for (const subject of person.recent) lines.push(`  - ${subject}`);
    }
    if (digest.otherPeople) lines.push(`- and ${count(digest.otherPeople, "more contributor")}`);
  }
  if (digest.areas.length) {
    lines.push("", "Most-changed areas (from up to 25 paths per commit):");
    for (const area of digest.areas)
      lines.push(
        `- ${area.repository} ${area.area}: ${count(area.commits, "commit")}, +${area.additions}/-${area.deletions}`,
      );
  }
  return lines.join("\n");
}
