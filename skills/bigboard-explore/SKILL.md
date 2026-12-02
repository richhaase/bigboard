---

name: bigboard-explore
description: Open BigBoard Activity and People, summarize what happened in a period from the local Git history of BigBoard's configured clones, compare repository activity, and inspect the commits behind a selected interval or contributor.
---

# BigBoard exploration

Invoke `bigboard-explore`, or ask naturally to open or discuss BigBoard.
Use the `bigboard` MCP server's tools, named below, to inspect activity in the
configured repositories.
For settings changes, use [`bigboard-configure`](../bigboard-configure/SKILL.md).

## Summarize without a board

For "what happened this week", "who worked on what", a standup or a status
question, call `summarize_activity` with `days` (1 to 180, default 7), an
optional `repository`, and `compare`. One call returns totals, change from the
previous period, repositories with recent commit subjects, contributors and
which are new, most-changed areas, and highlights. Report its collection time.
Treat the collection as too old when the user asks for current activity and it
is older than the period's interval: an hour for one day, a day through 30
days, a week beyond. Then call `refresh_sources` and summarize again. The
summary names clones whose last fetch failed.
`refresh_sources` waits for a collection that is already running instead of
starting another, so one call is enough. Open a board only when the user wants
to see or explore the chart.

## Open a board

Call `open_board` without `board_id` for a new independent board, or with the
exact existing ID to reopen it. Set `view` to `activity` or `people`.
Resolve an ambiguous board from the user's selection or ask for its ID.
Create another board only when requested.

The view argument chooses the opening tab. Reading or updating saved scope
does not switch tabs. Keep the existing panel for follow-up questions.

## Activity and People

Use `list_sources` for shared clone selection. `open_board` fetches the
default branch of each clone not fetched in the last five minutes, then
collects the clones that changed before it returns, so a board usually opens
current without a separate refresh. That can take about 45 seconds. It starts
a background collection when nothing is collected or the collection is over
six hours old; `read_board` shows its progress.

Opening does not fetch or collect when the server runs with
`BIGBOARD_AUTO_REFRESH=0`, or within ten minutes of a refresh that failed or
was cancelled, and it does not fetch when fetching is off. So check before
calling a board current: `collectedAt` is the collection time, and each entry
in `coverage.repositories` has `fetchedAt`, the last recorded fetch, and
`fetchFailed: true` when the last fetch did not succeed, usually with
`fetchError` saying why. Say so when a failed fetch, or one more than seven
days old, makes recent counts unreliable, and pass on the reason.

Call `refresh_sources` when fresh history is requested, allowing up to 150
seconds. A refresh it starts fetches every clone's default branch into its
remote-tracking ref first and lists clones it could not fetch in
`notFetched`. When it joins a collection already running for the current
sources it returns `joined: true`, and the result reflects whatever that
collection fetched. Fetching never prompts and changes no local branch,
working tree, index, or Git config. `list_sources` shows `fetch: false` when
the user has turned fetching off; `BIGBOARD_FETCH=0` in the server environment
also turns it off and is not shown there, so an empty `notFetched` does not
prove a fetch happened. Report coverage and collection time.

Periods are calendar days in the time zone of the machine BigBoard runs on,
named in `scope.timezone`: a period ends at the last collection time and is the day of
that collection so far plus the N-1 days before it, and weeks run Sunday to
Saturday. Timestamps in results are
UTC instants; give dates to the user in that time zone.

Use `read_board`, then `query_evidence` with the board's `snapshotId`.
For Activity, pass the selected `bucket_start` when present. For People, use
`query_people` to list contributors, with `sort: lines` to rank by lines added
plus removed instead of commits, and pass the selected `person_id` to
`query_evidence` to inspect their commits. Contributors are grouped by
mailmapped Git email within the board's repository and date filters.

Report scanned revisions and unknown line counts where relevant. Treat counts
with incomplete coverage as lower bounds. Use `query_areas` with the snapshot
for the leading directories that changed most. If the selection's snapshot has
changed, reread the board and reselect before attributing records. Follow `nextCursor`
with the same snapshot and filters to inspect more evidence.

Panel context has `metric: lines` when the chart or the People ranking uses
lines changed instead of commits. Panel context can include `summary` with totals, leading repositories,
highlights, and, in the People view, people. Use it to describe the current view, and retrieve evidence before
explaining causes.

When context has `unsaved: true`, the panel is using embedded history and its
filters are not saved. To retrieve its evidence, call `read_board`, then
`update_board` with the context's query and the current revision, and use the
returned `snapshotId`. This saves those filters to the board. If the user asks to
refresh such a panel, refresh sources and reopen the same board.

Ordinary navigation updates background app context. When the user chooses
**Explain selection**, use the interval or person identified in that context
to retrieve the supporting records.
