# <img src="assets/icon.png" width="64" height="64" align="middle" alt=""> BigBoard

Explore commit activity and contributors across your repositories. Select a
chart interval or a person to inspect the underlying records with your agent.

BigBoard is one program, `bigboard`, with two surfaces: an MCP server whose
board opens inside a chat, and terminal commands for quick summaries. The
earlier native macOS app remains in this repository's history at tag
`v3.2.1`.

## Install or update

Requires Node.js 24 or later, Git, and existing local clones with a github.com
remote. BigBoard fetches each clone's default branch to stay current and
otherwise works from local Git history, so it still opens offline. The visual
board requires a host with MCP Apps support. The program runs from committed
bundles and needs no compiler, `npm install`, or install script.

From a checkout of this repository:

```sh
node bundle/server.cjs install
```

`install` copies the `bigboard-explore` and `bigboard-configure` skills to
`$XDG_DATA_HOME/bigboard/skills`, links them into `~/.claude/skills` and
`~/.agents/skills`, and registers the `bigboard mcp` server with Claude Code
and Codex through their own commands. It never replaces a skill folder it did
not link, and it leaves alone a server of the same name that a plugin
provides. Run it again after updating. `bigboard doctor` reports the version,
the store, the skill links, and the registrations without changing anything.

Start a fresh chat after installing or updating. Saved sources, evidence, and
boards live in the state directory, outside the checkout.

## Terminal commands

```sh
bigboard summary [--days N] [--repo owner/name] [--json]
bigboard people [--days N] [--repo owner/name] [--lines] [--json]
bigboard sources [--json]
bigboard refresh [--json]
```

With `--json` each command prints the same structured result as the matching
MCP tool. Only `refresh` changes collected data; source and board settings
stay with the MCP tools.

## Activity and People

Configure existing clones through `bigboard-configure`. For example, ask the
agent to find the clones under your source folder, add the ones you want, and
open Activity. `discover_sources` searches folders up to four levels deep and
lists each clone with a github.com remote and a known default branch, without
changing anything. `configure_sources` then takes `add_paths` and `remove`
(repository IDs) to adjust the selection, `paths` to replace it, or
`import_native:true` to copy selected repositories from native settings
read-only. Native import honors exclusions and reports missing selected clones
instead of silently shrinking the selection. Source settings are shared by
history boards and require the revision returned by `list_sources` when
updated.

**Activity** opens with four totals (commits, lines changed, contributors, and
active repositories) above a chart. The chart measures commits or, with
**Lines**, lines added and removed per interval. Hovering or focusing an
interval shows its figures, arrow keys move between intervals, and selecting
one reveals its supporting commits. Escape or closing details returns to the
overview.
With comparison on, the previous period's bars sit beside this period's, the
total shows the signed change and percent, and a change row under each bar
shows how much that interval rose or fell. Highlights point to the busiest
interval and the largest changes. Repository totals filter the board, show
each repository's rhythm as a strip of cells that darken with busier
intervals, and, with comparison on, show each repository's change.
**Most-changed areas** lists the leading directories touched by the most
commits. It is counted from the first 25 paths of each commit and needs a host
that runs panel tool calls.
**People** ranks contributors by commit count for the selected period and
repositories, with each person's share of commits and, with comparison on, a
colored signed change and percent from the previous period. Each row shows the
person's activity across the period and the date of their last commit, and
marks contributors with no earlier commits in the collected history as new
when that history covers the previous period. **Lines** ranks contributors by
lines added plus removed instead, with their share, change, and activity
measured in lines. Select a contributor to see their commits.

### One-call summaries

`summarize_activity` answers "what happened" without opening a board. For the
last 1 to 180 days it returns totals, change from the previous period, the
most active repositories with recent commit subjects, contributors and which
are new, most-changed areas, and highlights. It reads the existing collection
and reports its collection time.

### Panels that do not receive their board

If a panel connects but its board does not arrive within ten seconds, it says so
and offers **Ask to reopen**, which sends a chat message. This does not depend on
panel tool calls. A board that arrives later still opens in that panel.

### Hosts that do not run panel tool calls

Some MCP Apps hosts display the panel without letting it call the server. The
server therefore embeds the collected Git history in the panel page. The panel
always tries the host first. If the host has never run a panel call, the panel
uses the embedded history for date, repository, comparison, interval, and
contributor views. Most-changed areas are left out there because the page
carries no file paths. It says so, and filter changes stay in that panel. **Ask to
refresh** sends a chat message because collection needs the server.

Each panel checks its history against the board that opened it. If the host
served an older page, the panel rereads it once, then asks the user to reopen
the board. Embedded history includes commit subjects, authors, emails, and line
counts. It omits local clone paths and file lists. Above 4 MiB it keeps the most
recent 90, 60, 28, or 14 days that fit. The panel still makes no network requests.

Opening a board first fetches the default branch of each clone not fetched in
the last five minutes, then checks each clone's tracking branch and fetch time
against the last collection. When any changed, it collects the changed clones
before the board opens, waiting up to 45 seconds, so the board opens current.
Opening also starts a collection in the background when nothing has been
collected or the collection is more than six hours old. Set
`BIGBOARD_AUTO_REFRESH=0` in the server's environment to keep refreshes manual.
Use **Refresh sources** or `refresh_sources` to fetch every clone and collect
up to 180 days of Git history at any time. A refresh requested while the server is already collecting
the current sources waits for that collection and reports `joined: true`
instead of starting another. The status panel shows progress and coverage for the configured
repositories. Upgrading from 0.3 preserves saved boards, filters, sources,
and Git history. The next source refresh replaces the old collection with
Git-only data.

Git activity counts non-merge commits reachable from each clone's remote-tracking
default branch, using author dates in half-open intervals. BigBoard fetches
only that default branch into its remote-tracking ref, with your own Git
credentials and without prompting. It never changes local branches, the
working tree, the index, tags, or Git config, and runs no maintenance. A clone
that cannot be fetched, for example offline, keeps its last fetched history
and is marked in coverage and in the refresh result's `notFetched`. BigBoard
also declines to fetch a clone whose own Git configuration, as opposed to
your user-level configuration, sets an SSH command, credential helper, proxy,
URL rewrite, or transport option, and a clone whose remote uses plain `http`
or `git`. Git hooks never run for BigBoard's commands. A credential helper's
own dialog, such as a keychain prompt, is outside BigBoard's control. To stop
BigBoard fetching, ask the agent to turn fetching off, which calls
`configure_sources` with `fetch:false`, or set `BIGBOARD_FETCH=0` in the
server's environment. The board shows when each clone last recorded a fetch
and flags clones not fetched in seven days, so stale counts are visible. Scanned revisions and shallow/partial
coverage remain visible. A commit found in two
selected repositories counts once per repository.

Periods are the last 24 hours, or 7, 14, 30, 90, or 180 calendar days in the
time zone of the machine BigBoard runs on. A period of N days is today so far
plus the N-1 days before it, so the last interval is always today and is
usually partial. Charts use hourly intervals for 24 hours, daily intervals
from midnight to midnight through 30 days, and weekly intervals from
Sunday to Saturday beyond; the first and last weeks may be shorter. Days are 23 or 25
hours long when clocks change. Dates and times show in that time zone, and
the board names it. Comparison uses the same days and time of day one period
earlier, so today so far is compared with the same part of the matching
earlier day. 180 days of history covers comparison for every period except
180 days. When collected history starts inside the selected period,
the board says when it starts and reports counts as lower bounds. Git authors use the
scanned revision's mailmap; names do not merge distinct email identities.
Line totals use all changed files. Evidence includes the first 25 paths per
commit and indicates when the list is truncated or line counts are unknown.

## Agent interaction and configuration

Use [`bigboard-configure`](skills/bigboard-configure/SKILL.md) to choose shared
repository sources or change a board's date range, repository filter, and
comparison. Activity and People share the board's repository and date filters.

Use [`bigboard-explore`](skills/bigboard-explore/SKILL.md) to open a board or discuss
a selection. `open_board` accepts `view:activity` or `view:people` and an
optional existing `board_id`. Navigation updates the agent's background
context with the board, snapshot, and selected interval or person.
**Explain selection** sends a short message asking the agent to inspect the
supporting evidence.

## Icons and desktop verification

The selected activity-easel PNG is packaged as both skills' small/large icon. It is also embedded as a data URI
inside the app HTML and MCP server bundle. The app renders it without fetching
an external image; server and UI-resource metadata advertise the same icon.
The pinned SDK's high-level tool registration does not forward tool icons, so
no unsupported tool-icon field is added. Host-controlled card headers may
still show a generic icon.

Actual desktop acceptance should check both an updated installation and a
fresh chat. Open Activity and People, verify the easel in the app header, and
check that repository and date filters apply to both views. Switch the chart
and the People ranking between commits and lines, hover an interval, and check the repository strips,
most-changed areas, and people sparklines in light and dark themes. Select a
chart interval and a person, then use **Explain selection** to check their
supporting records. Verify that source refresh reports partial coverage when applicable.
In a host that refuses panel calls, check that filters, People, and commit
details work from embedded history and that reopening shows newly collected data.
Record the desktop host and outcome separately from automated protocol and
rendered-bridge checks.

## Build and state

```sh
fnm install
fnm exec npm ci
fnm exec npm run check
```

`bundle/server.cjs`, `bundle/board.html`, and bundled third-party licenses are
committed. CI rebuilds and rejects drift. MCP SDK 1.32.2 and MCP Apps 1.7.5 remain
pinned. Tests cover temporary Git repositories, the packaged stdio server,
durable state, and the app through the official MCP Apps bridge. Desktop-host
verification is recorded separately.

The server starts with `node bundle/server.cjs`. SQLite state stays under
`$XDG_STATE_HOME/bigboard-mcp-app`, or `~/.local/state/bigboard-mcp-app` when
unset. The legacy name preserves saved sources and boards. `BIGBOARD_STATE_DIR`
provides isolated state for tests. Native import honors `BIGBOARD_CONFIG_ROOT`
or `$XDG_CONFIG_HOME/bigboard/config.json`. Native data remains separate.
Early fixture boards keep their IDs and date controls while synthetic scope
is cleared.
