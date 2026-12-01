# <img src="assets/icon.png" width="64" height="64" align="middle" alt=""> BigBoard

See what happened across your repositories: commits, lines changed, and who
did the work, over the last day to the last six months.

BigBoard reads the Git clones already on your machine. It shows the result as
a board inside a chat with your agent, and as quick summaries in the
terminal.

## Install

```sh
brew install richhaase/tap/bigboard
bigboard install
```

`bigboard install` links BigBoard's two skills and registers its MCP server
with Claude Code and Codex. Start a fresh chat afterwards. You
rarely need it again: after an upgrade, `bigboard doctor` says if the skills
changed and `install` should be rerun.

You need Git 2.31 or later and local clones of the GitHub repositories you
want to see. The board needs a chat app that supports MCP Apps; the terminal
commands need nothing else. To install without Homebrew, see the
[reference](docs/reference.md#installing-without-homebrew).

## In a chat

Ask your agent:

- "Set up BigBoard with the clones under ~/src."
- "Open BigBoard."
- "What happened in the last two weeks?"

The board has two views. **Activity** charts commits or lines over the
period, with totals, the busiest repositories, and the most-changed areas.
**People** ranks contributors. Select a bar or a person to see the commits
behind it, and turn on comparison to see the change from the period before.

## In a terminal

```sh
bigboard summary            # the last 7 days: totals, a chart, repositories, people
bigboard summary --days 30  # any period from 1 to 180 days
bigboard people             # contributors, ranked
bigboard sources            # the clones BigBoard reads, and when each was fetched
bigboard refresh            # fetch and collect now
bigboard doctor             # check the installation
```

Add `--json` for the same data as structured output, and `--help` for every
option.

## How it works

- **It reads your clones.** BigBoard never clones. It counts non-merge
  commits on each clone's default branch, by author date.
- **It keeps itself current.** Opening a board fetches each clone's default
  branch and collects what changed. It fetches only that branch and changes
  nothing else in the clone.
- **Days are your days.** Periods are calendar days in your machine's time
  zone. The last day is the day of the latest collection, usually today so
  far.
- **It stays on your machine.** History is kept in one local SQLite file.
  Nothing is sent anywhere except Git fetching from each clone's own remote.
  What your agent reads from BigBoard, including author names and emails,
  goes wherever your agent's conversations go.

## More

- [Reference](docs/reference.md): what each view shows, how fetching and
  periods work, limits, what is stored, and troubleshooting.
- [Development](docs/development.md): building, testing, and releasing.
- [AGENTS.md](AGENTS.md): the rules this repository is worked by.

The earlier native macOS app is in this repository's history at tag
`v3.2.1`.
