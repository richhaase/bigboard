# <img src="assets/icon.png" width="64" height="64" align="middle" alt=""> BigBoard

Explore commit activity and contributors across your repositories. Select a
chart interval or a person to inspect the underlying commits with your agent.

BigBoard is one program with two surfaces: an MCP server whose board opens
inside a chat, and terminal commands for quick summaries. Both read the same
collected history.

## Requirements

- Node.js 24 or later. Homebrew installs its own Node, currently 26, which
  is the version BigBoard is built and released on.
- Git 2.31 or later.
- Existing local clones with a `github.com` remote and a known remote default
  branch. BigBoard never clones.
- For the visual board, a host with MCP Apps support. The terminal commands
  need no host.

BigBoard fetches each clone's default branch to stay current and otherwise
works from local Git history, so it still opens offline.

## Install or update

With Homebrew:

```sh
brew install richhaase/tap/bigboard
bigboard install
```

Homebrew installs Node if needed and puts a `bigboard` command on your
`PATH`. After `brew upgrade bigboard`, run `bigboard install` again to
refresh the skills.

Without Homebrew, BigBoard runs from the committed bundle in a checkout of
this repository. It needs no compiler, package install, or install script:

```sh
git clone https://github.com/richhaase/bigboard.git
cd bigboard
node bundle/server.cjs install
```

From a checkout there is no `bigboard` command; run `node bundle/server.cjs`
wherever this guide says `bigboard`, or add an alias:

```sh
alias bigboard='node /absolute/path/to/bigboard/bundle/server.cjs'
```

`install` does three things and is safe to run again:

- Copies the `bigboard-explore` and `bigboard-configure` skills to
  `$XDG_DATA_HOME/bigboard/skills` (`~/.local/share/bigboard/skills` when
  unset).
- Links them into `~/.claude/skills` and `~/.agents/skills`, for whichever of
  `~/.claude` and `~/.agents` exist. It never replaces a skill folder it did
  not link, and reports a conflict instead.
- Registers the MCP server with Claude Code (`claude mcp add -s user`) and
  Codex (`codex mcp add`) when those commands are installed. It replaces an
  existing `bigboard` registration that points elsewhere, and leaves alone
  one that a plugin provides.

What the registration records depends on how BigBoard was installed:

- **Homebrew:** the `bigboard` command at a path that stays the same across
  upgrades, so the registration survives them.
- **A checkout:** the absolute path of the Node binary that ran `install` and
  of the checkout's `bundle/server.cjs`. Keep the checkout in place, and run
  `install` again after updating it, moving it, or changing Node versions.

Start a fresh chat after installing or updating.

A launcher registers itself by setting `BIGBOARD_COMMAND` to its own absolute
path when it runs `install`; the registered command is then `<launcher> mcp`.
The Homebrew command does this.

The earlier native macOS app was also installed as `bigboard`, through a
Homebrew cask that the formula replaces. It is a different program with
different commands, and remains in this repository's history at tag
`v3.2.1`. If you have it, run `brew uninstall --cask bigboard` first.

### Uninstall

```sh
claude mcp remove -s user bigboard
codex mcp remove bigboard
rm ~/.claude/skills/bigboard-explore ~/.claude/skills/bigboard-configure
rm ~/.agents/skills/bigboard-explore ~/.agents/skills/bigboard-configure
rm -r ~/.local/share/bigboard
brew uninstall bigboard
```

If `XDG_DATA_HOME` is set, the last path is `$XDG_DATA_HOME/bigboard`.

To also discard saved sources, boards, and collected history, delete the
state directory described under [What is stored](#what-is-stored).

## Terminal commands

```sh
bigboard summary [--days 1-180] [--repo owner/name] [--commits] [--json]
bigboard people [--days 1|7|14|30|90|180] [--repo owner/name] [--lines] [--json]
bigboard sources [--json]
bigboard refresh [--json]
bigboard install [--json]
bigboard doctor [--json]
bigboard mcp
bigboard --version
bigboard --help
```

- `summary` and `people` default to 7 days. `summary` shows totals, a chart of
  commits per interval, and the leading repositories, people, and areas;
  `--commits` adds recent commits under each repository. `people` ranks by
  commits, or by lines changed with `--lines`, and shows the first 25
  contributors.
- `sources` lists the configured clones and when each last recorded a fetch.
- `refresh` fetches each clone's default branch, then collects history.
- `doctor` reports the version, the store and its schema version, the skill
  links, and the registrations, without changing anything.
- `mcp` runs the MCP server over stdio. Hosts start it; you rarely need to.

Output is laid out for reading: aligned columns, bars, and colour on a
terminal. Colour is left out when the output is piped, when `NO_COLOR` is
set, or when `TERM` is `dumb`; `FORCE_COLOR=1` turns it on. Tables fit the
terminal's width, between 60 and 120 columns.

With `--json`, `summary`, `people`, `sources`, and `refresh` print the same
structured result as the matching MCP tool. Only `refresh` changes collected
data. Choosing sources and changing board settings stay with the MCP tools.

## Using BigBoard in a chat

Ask your agent to set up BigBoard and open a board. The
[`bigboard-configure`](skills/bigboard-configure/SKILL.md) skill chooses the
repositories to collect and changes a board's period, repository filter, and
comparison. The [`bigboard-explore`](skills/bigboard-explore/SKILL.md) skill
opens boards, summarizes a period, and inspects the commits behind a
selection.

### Choosing sources

`discover_sources` searches folders up to four levels deep and lists each
clone with a `github.com` remote and a known default branch, without changing
anything. `configure_sources` then takes `add_paths` and `remove` (repository
IDs) to adjust the selection, `paths` to replace it, or `import_native:true`
to copy the selection from the native app's settings, read-only. Native
import honors exclusions and reports missing selected clones instead of
silently shrinking the selection.

All boards share one source selection. Pass the revision returned by
`list_sources` as `expected_revision` so a change is rejected if the settings
moved in the meantime; it is optional. Any call that sets the selection
clears collected history, even when the selection ends up the same, and
boards filtered to a removed repository return to all repositories. Changing
only `fetch` keeps collected history.

### Activity

Activity opens with four totals (commits, lines changed, contributors, and
active repositories) above a chart. The chart measures commits or, with
**Lines**, lines added and removed per interval. Hovering or focusing an
interval shows its figures, arrow keys move between intervals, and selecting
one reveals its commits. Escape or closing details returns to the overview.

With comparison on, the previous period's bars sit beside this period's, the
total shows the signed change and percent, and a change row under each bar
shows how much that interval rose or fell. Highlights point to the busiest
interval and the largest changes. Repository totals filter the board, show
each repository's rhythm as a strip of cells that darken with busier
intervals, and, with comparison on, show each repository's change.

**Most-changed areas** lists the leading directories touched by the most
commits. It is counted from the first 25 paths of each commit and needs a
host that runs panel tool calls.

### People

People ranks contributors by commit count for the selected period and
repositories, with each person's share of commits and, with comparison on, a
signed change and percent from the previous period. Each row shows the
person's activity across the period and the date of their last commit, and
marks contributors with no earlier commits in the collected history as new
when that history covers the previous period. **Lines** ranks contributors by
lines added plus removed instead. Select a contributor to see their commits.

Contributors are grouped by author email after the repository's mailmap is
applied. Names do not merge distinct email addresses. Mailmap is not applied
to partial clones.

### One-call summaries

`summarize_activity` answers "what happened" without opening a board. For the
last 1 to 180 days it returns totals, change from the previous period, the
most active repositories with recent commit subjects, contributors and which
are new, most-changed areas, and highlights. It reads the existing collection
and reports its collection time.

### Selections and the agent

`open_board` accepts `view:activity` or `view:people` and an optional
existing `board_id`. Navigating the board updates the agent's background
context with the board, snapshot, and selected interval or person, in hosts
that support it. **Explain selection** sends a short message asking the agent
to inspect the commits behind the selection.

## How history is collected

Git activity counts non-merge commits reachable from each clone's
remote-tracking default branch, by author date. A commit found in two
selected repositories counts once per repository. Line totals use all changed
files; a commit that touches a binary file has unknown line counts.

### Fetching

BigBoard fetches only each clone's default branch, into its remote-tracking
ref, with your own Git credentials and without prompting. It never changes
local branches, the working tree, the index, tags, or Git config, and runs no
maintenance. Git hooks never run for BigBoard's commands.

- **When:** opening a board fetches the clones not fetched in the last five
  minutes. `refresh_sources`, `bigboard refresh`, and background collection
  fetch every clone. A refresh that joins a collection already running
  reports `joined: true` and reflects whatever that collection fetched.
- **When a fetch fails:** the clone keeps its last fetched history. It is
  marked in the board's coverage (`fetchFailed`) and named in the refresh
  result's `notFetched`.
- **Clones BigBoard declines to fetch:** a clone whose own Git configuration,
  as opposed to your user-level configuration, sets an SSH or askpass
  command, credential helper, proxy, URL rewrite, bundle URI, or any
  `http.*`, `ssh.*`, or `protocol.*` option, including through a file it
  includes; a clone whose remote, repository, or default branch changed since
  it was configured; and a clone whose remote uses plain `http` or `git`.
  These show as a failed fetch. A clone's own hooks path and file-system
  monitor setting are ignored, not refused.
- **Prompts:** a credential helper's own dialog, such as a keychain prompt,
  is outside BigBoard's control.
- **Turning it off:** ask the agent to turn fetching off, which calls
  `configure_sources` with `fetch:false` and shows in `list_sources`, or set
  `BIGBOARD_FETCH=0` in the server's environment, which does not.

A configured clone is trusted as far as reading its history. BigBoard does
not treat its configuration or hooks as trusted.

### Opening and refreshing

Opening a board fetches as above, then compares each clone's tracking branch
and fetch time with the last collection and collects the clones that changed
before the board opens, so it opens current. This usually takes a few seconds
and is limited to about 45 seconds. Opening also starts a background
collection when nothing has been collected or the collection is more than six
hours old.

Opening does not fetch or collect when `BIGBOARD_AUTO_REFRESH=0` is set in
the server's environment, or within ten minutes of a refresh that failed or
was cancelled. Check the collection time and coverage before treating a board
as current.

**Refresh sources** or `refresh_sources` fetches every clone and collects up
to 180 days of history. It is limited to 150 seconds; if the limit is
reached, the previous collection stays in place. A refresh requested while
one is already running for the same sources waits for it instead of starting
another.

The board shows when each clone last recorded a fetch and flags clones not
fetched in seven days. Scanned revisions and shallow or partial clones remain
visible in coverage.

### Periods and time zone

Periods are 24 hours, or 7, 14, 30, 90, or 180 calendar days in the time
zone of the machine BigBoard runs on. Dates and times show in that time zone,
and the board names it.

- A period ends at the last collection time, which is normally moments
  before the board opened. A period of N days is the day of that collection
  so far plus the N-1 days before it, so the last interval is usually today
  and usually partial. The 24-hour period is the clock hour of that
  collection so far plus the 23 hours before it.
- Charts use clock hours for 24 hours, days from midnight to midnight through
  30 days, and weeks from Sunday to Saturday beyond. The first and last weeks
  may be shorter.
- Days are 23 or 25 hours long when clocks change.
- Comparison uses the same days and time of day one period earlier, so the
  last, partial day is compared with the same part of the matching earlier
  day. The 24-hour view compares with the 24 hours before.
- 180 days of history covers comparison for every period except 180 days.

When collected history starts inside the selected period, the board says when
it starts and reports counts as lower bounds.

### Limits

- Up to 100 repositories.
- Up to 20,000 non-merge commits of a clone's whole history are read, newest
  first. A clone with more is always reported as incomplete, and comparison
  is then unavailable for boards that include it.
- Most-changed areas lists up to 12 areas, each a repository plus up to two
  leading directories.
- Commit details list the first 25 paths per commit and say when the list is
  truncated.
- Discovery searches up to 20 folders, four levels deep.

## Hosts and the panel

### Panels that do not receive their board

If a panel connects but its board has not arrived after 60 seconds, it says
so and offers **Ask to reopen**, which sends a chat message. Until then it
says BigBoard is fetching and collecting. A board that arrives later still
opens in that panel.

### Hosts that do not run panel tool calls

Some MCP Apps hosts display the panel without letting it call the server. The
server therefore embeds the collected history in the panel page. The panel
always tries the host first. If the host has never run a panel call, the
panel uses the embedded history for period, repository, comparison, interval,
and contributor views, and says so. Filter changes then stay in that panel.
Most-changed areas are left out because the page carries no file paths.
**Ask to refresh** sends a chat message because collection needs the server.

Each panel checks its history against the board that opened it. If the host
served an older page, the panel rereads it once, then asks you to reopen the
board.

Embedded history includes repository names, commit hashes, subjects, author
names, emails, dates, and line counts. It omits local clone paths and file
lists. Above about 4 million characters it keeps the most recent 90, 60, 28,
or 14 days that fit, and embeds nothing if 14 days does not fit. The panel makes no network requests.

Host-controlled card headers may show a generic icon in place of BigBoard's.

## What is stored

BigBoard keeps one SQLite file, `boards.sqlite`, in
`$XDG_STATE_HOME/bigboard-mcp-app`, or `~/.local/state/bigboard-mcp-app` when
that variable is unset. The directory is created readable only by you. The
directory name is kept from the earlier MCP plugin so that its saved sources,
boards, and history carry over.

The file holds the paths of your configured clones, your saved boards, and up
to 180 days of collected commits: hashes, subjects, author names and emails,
dates, line counts, and changed paths. Deleting the directory resets
BigBoard.

Nothing is sent anywhere by BigBoard except Git fetching from each clone's
own remote. Tool results go to the agent you are using and so to its model
provider: summaries and contributor lists include author names and emails,
commit details include subjects, author names, emails, and paths, and source
listings include local clone paths. The selection context a panel shares
includes contributor names. In hosts that do not run panel
tool calls, the embedded history described above is handed to the host with
the panel page.

## Troubleshooting

Run `bigboard doctor` first.

- **`not registered; run bigboard install`:** run `install`, then start a
  fresh chat.
- **`registered to another copy of BigBoard`:** the harness runs a different
  copy from the one you ran `doctor` with: for example the Homebrew install
  while you are in a checkout, or a checkout that moved. Nothing is broken.
  Run `install` only if you want the harness to use this copy.
- **`a plugin already provides a server with this name`:** remove that
  plugin, then run `install`.
- **`something else is already there; left as it is`:** a skill folder of the
  same name exists that BigBoard did not link. Move it aside, then run
  `install`.
- **Store schema newer than this copy reads:** update this checkout; the
  store was left unchanged.
- **A clone's coverage says its remote default branch is unavailable, or
  discovery does not list it:** run `git remote set-head <remote> --auto` in
  it, then configure it again. BigBoard uses the `github.com` remote named
  `upstream` when there is one, otherwise `origin`, otherwise the first by
  name.
- **A clone shows a failed fetch:** run `git fetch` in it to see Git's own
  error, and see the clones BigBoard declines to fetch under
  [Fetching](#fetching).
- **The board has not arrived:** ask the agent to reopen it.

## Development

Development uses the Node version in `.node-version`, currently Node 26, and
pnpm at the version in `package.json`'s `packageManager`. Install pnpm with
Homebrew (`brew install pnpm`); Node 25 and later no longer include
corepack. BigBoard still runs on Node 24, and CI tests both.

```sh
fnm install
fnm exec pnpm install
fnm exec pnpm run check
```

`pnpm run check` typechecks, checks formatting and lint rules with Biome,
rebuilds the bundle, and runs the tests. `pnpm run format` applies the
formatting and the safe lint fixes. Tests run
with `TZ=UTC`, use temporary Git repositories and state, and do not reach the
network. `bundle/server.cjs`, `bundle/board.html`, and the bundled third-party
licenses are committed, and CI rejects a bundle that differs from a fresh
build. MCP SDK 1.32.2 and MCP Apps 1.7.5 are pinned. See
[AGENTS.md](AGENTS.md) for the working rules.

Environment variables:

| Variable                  | Effect                                                                                                                         |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `BIGBOARD_STATE_DIR`      | Use this directory for the store. For isolated tests.                                                                          |
| `BIGBOARD_FETCH=0`        | Never fetch.                                                                                                                   |
| `BIGBOARD_AUTO_REFRESH=0` | Do not fetch or collect when a board opens.                                                                                    |
| `BIGBOARD_COMMAND`        | Absolute path of a wrapper for `install` to register.                                                                          |
| `BIGBOARD_CONFIG_ROOT`    | Directory holding the native app's `config.json` for import. Defaults to `$XDG_CONFIG_HOME/bigboard`, or `~/.config/bigboard`. |

Boards saved by the earliest plugin versions are upgraded on first read:
they keep their IDs and period, and their repository filter resets to all.

### Releasing

A release is a version tag on `main`. Raise `version` in `package.json` in a
pull request, then tag the merged commit `vX.Y.Z`. The
Release workflow then:

- checks the tag matches the version and is on `main`;
- runs `pnpm run check` on the tagged code and rejects bundle drift;
- creates the GitHub release if it does not exist;
- downloads the published archive, checks it runs and reports the version;
- writes `Formula/bigboard.rb` in `richhaase/homebrew-tap` with that
  archive's checksum.

A tag with a suffix, such as `v4.1.0-rc.1`, becomes a prerelease and does not
touch the tap. To publish a tag that already exists, run the workflow by hand
with the tag name.

### Icon

`assets/icon.png` is copied into each installed skill as its small and large
icon by `install`, and is embedded as a data URI in the panel page and the
server bundle, so the panel renders it without fetching an image. Server and
UI-resource metadata advertise the same icon. The pinned SDK's tool
registration does not forward tool icons.

### Verifying in a desktop host

Automated tests cover the protocol and the rendered panel through the
official MCP Apps bridge. They do not prove a desktop host renders it. Check
an updated installation in a fresh chat, and record the host and outcome
separately from the automated checks:

- Open Activity and People, and check the icon in the panel header.
- Check that repository and period filters apply to both views.
- Switch the chart and the People ranking between commits and lines, hover an
  interval, and check the repository strips, most-changed areas, and people
  sparklines in light and dark themes.
- Select an interval and a person, then use **Explain selection**.
- Check that a refresh reports partial coverage when applicable.
- In a host that does not run panel calls, check that filters, People, and
  commit details work from embedded history and that reopening shows newly
  collected data.
