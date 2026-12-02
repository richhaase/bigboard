# BigBoard

This repository owns the `bigboard` program: the terminal commands, the MCP
server and its panel, and the `bigboard-explore` and `bigboard-configure`
skills. The earlier native macOS app is in the history at tag `v3.2.1`. The
[README](README.md) is a short introduction; keep it short. Data semantics
live in the [reference](docs/reference.md), and building, releasing, and the
desktop-host verification checklist in the
[development guide](docs/development.md). Check every statement in those
three, the skills, the usage text, and the tool descriptions against the code
when behaviour changes.

## Development and distribution

- Run Node commands here with `fnm exec` using `.node-version`, which pins
  the Node that Homebrew ships so the bundle is built, checked, and released
  on what users run. The minimum stays Node 24, tested as the second CI job;
  do not use an API that Node 24 lacks, and do not raise the minimum without
  a decision.
- The version lives in `package.json` alone.
- Rebuild and commit `bundle/server.cjs`, `bundle/board.html`, and bundled
  third-party licenses. Running the program requires no compiler, dependency
  download, or install script.
- Use pnpm, at the version in `packageManager`; `pnpm-lock.yaml` is the
  lockfile and `pnpm-workspace.yaml` records that no dependency may run an
  install script.
- Run `fnm exec pnpm run check` to typecheck, lint, build, and test the bundled
  stdio server, terminal commands, and rendered app. Biome formats and lints;
  run `fnm exec pnpm run format` before committing. Lint warnings mark known
  debt to remove, never to add to; do not silence a rule with a comment. Record actual desktop-host
  verification separately from protocol and rendered-bridge tests; claim a
  rendered host outcome only when observed.
- `bigboard mcp` is the MCP server. The terminal commands print the matching
  tool's structured result with `--json`. Their readable output comes from
  `src/terminal`, written for people: aligned tables, bars, and colour only
  on a terminal that wants it. `src/mcp/agent-text.ts` is the plain text that tools
  return to an agent. Keep the two apart, and keep every terminal renderer
  identical with colour off apart from the escape codes. In the terminal only `refresh`
  changes collected data; source and board settings stay with the MCP tools.
- `bigboard install` copies the skills to `$XDG_DATA_HOME/bigboard/skills`,
  links them into `~/.claude/skills` and `~/.agents/skills`, and registers
  `bigboard mcp` through `claude mcp add` and `codex mcp add` with an absolute
  command. It never replaces a skill folder it did not link, and copies
  `assets/icon.png` into each installed skill, which is where the skills'
  `./assets/icon.png` resolves. A wrapper names itself with an absolute
  `BIGBOARD_COMMAND`, registered as `<wrapper> mcp`. Skills call MCP tools and
  do not shell out to the terminal commands. Test it only against temporary
  home folders.
- Homebrew is the supported install: the formula puts `bigboard` on `PATH`
  at a path that survives upgrades and sets `BIGBOARD_COMMAND` to it. From a
  checkout the command is `node bundle/server.cjs`. Do not publish to npm
  without a decision: a global npm install lives inside one Node version, so
  the registered path breaks when that version changes.
- Release only when asked, by tagging `vX.Y.Z` on `main` after the version
  is raised in a pull request. The tag runs `.github/workflows/release.yml`,
  which checks the tagged code, creates the GitHub release, and writes the
  formula from `scripts/homebrew-formula.mjs` to `richhaase/homebrew-tap`.
  The program needs no signing or notarization because it ships no binary.
- Keep the skill names `bigboard-explore` and `bigboard-configure`, each equal
  to its folder name, without custom title overrides.
- The store records a schema version in SQLite's `user_version`. Raise
  `SCHEMA_VERSION` whenever the stored shape changes, so older copies stop
  instead of writing a shape they do not understand.
- Keep the packaged icon embedded in the MCP app and server metadata.
  Metadata support alone does not prove desktop rendering.

## Layout

- `src/main.ts` dispatches commands. `src/terminal` holds the terminal
  commands (`cli.ts`, with `install.ts` for install and doctor) and their
  renderers; `src/mcp` holds the MCP server (`stdio.ts` runs `server.ts`) and
  the agent text.
- `src/core` holds the modules with no I/O that the server, the terminal, and
  the panel share: the types, split by subject (`query`, `sources`,
  `collection`, `refresh`, `board`), errors, time, the calendar, projections,
  the panel protocol and data, and branding. Nothing in `src/core` imports
  from another source folder. `src/paths.ts` reads the environment's
  directory overrides for the store, the sources, and install.
- `src/board-store.ts` is the one entry point to stored state. It delegates to
  `src/store` (SQLite, schema version, saved boards, and validation of stored
  JSON), `src/sources/settings.ts` (the repository selection),
  `src/refresh` (fetching, collection, progress, and the open-time freshness
  rules), and the Git modules in `src/sources`: `repository.ts`,
  `discovery.ts`, `git-fetch.ts`, and `history.ts`. Every Git command runs
  through `runGit` in `src/sources/git-command.ts`, the only place that
  starts Git.
- `src/core/projection.ts` and `src/core/calendar.ts` turn collected history
  into boards and are shared with the panel in `src/ui`.
- In `src/ui`, `controller.ts` owns all panel state, `view-model.ts` derives
  what the screen needs from it, `format.ts` holds pure text helpers, and
  `components/` holds one file per screen region. `BoardView.tsx` only
  composes them.
- Stored JSON is parsed through `src/store/schemas.ts`. An unreadable row
  raises a named error that says how to recover; never cast a stored value.

## Data and access

- Preserve the existing `bigboard-mcp-app` state directory under
  `$XDG_STATE_HOME` or `~/.local/state`; updating the program must not reset saved
  sources, collected evidence, or boards. `BIGBOARD_STATE_DIR` supports isolated
  tests. Native app state is separate.
- Activity and People share a board's repository and date filters. Each board
  has its own saved filters. All boards use the same configured source
  repositories. Native repository selection import is read-only.
- Git collection reads existing clones and remote-tracking default branches.
  Fetch only a clone's default branch into
  `refs/remotes/<remote>/<default branch>`, with the user's own Git setup and
  without prompting. Never write local branches, tags, the index, the working
  tree, or Git config, and never run gc or other maintenance. A failed fetch
  keeps the last fetched history and is reported, never hidden. Treat a
  clone's own configuration and hooks as untrusted: run no hooks, refuse to
  fetch when repository-level configuration sets an SSH or askpass command,
  credentials, proxies, URL rewrites, a bundle URI, or `http.*`, `ssh.*`, or
  `protocol.*` options, and test each such case. Override, do not refuse,
  settings that are common and harmless once overridden, such as a hooks
  path. Tests must not
  reach the network: use `BIGBOARD_FETCH=0`, a fake, or a local remote.
- Tests load `tests/helpers/environment.ts` first. It clears `BIGBOARD_*`,
  `XDG_*`, and `GIT_*` variables, ignores the machine's Git configuration, and
  points SSH at a command that fails, so a test cannot depend on the machine
  or reach the network. Do not make a test pass by returning early; use
  `t.skip` with a reason. Give boolean assertions a message that shows why.
- Periods and intervals are calendar days in the machine's time zone, computed
  in `src/core/calendar.ts`; the zone travels with the workspace so the server and
  the panel agree. Tests run with `TZ=UTC` and name another zone explicitly.
- Keep board calculations in `src/core/projection.ts`, shared by the server and the
  panel's embedded-history fallback, so both produce the same results. Never
  embed clone paths or file lists in the panel page. Anything computed from
  file paths, such as most-changed areas, therefore comes from a server tool
  and is absent in the embedded-history fallback.
- Preserve cancellation, contributor identity rules, honest
  stale or partial coverage, and snapshot-bound evidence paging. Update affected
  projections and tests when changing data models.
- Source refreshes are manual, except that `open_board` fetches clones not
  fetched within `FETCH_INTERVAL_MINUTES`, collects the clones whose tracking
  branch or fetch time changed since the last collection before it returns,
  and starts a background collection when nothing is collected or the
  collection is over `AUTO_REFRESH_HOURS` old. `BIGBOARD_AUTO_REFRESH=0` turns
  that off, and opening also skips both within ten minutes of a refresh that
  failed or was cancelled. Every refresh fetches every clone first, except the
  open-time collection, which fetched only the clones that were due. A
  refresh that joins one already running reflects what that one fetched. The `fetch: false` source setting or
  `BIGBOARD_FETCH=0` turns fetching off. Bind selected intervals and people to the
  board's current snapshot when querying evidence.
- Text colours must reach 4.5 to 1 on every background token in both themes,
  no text is set below 10 pixels, and the dark tokens are repeated under
  `prefers-color-scheme` for hosts that name no theme; `tests/styles.test.ts`
  checks all three. The chart is one tab stop moved by arrow keys, and each
  column's name says what the column shows in the current measure. A scroll
  area that needs keyboard scrolling keeps `tabIndex={0}`, which is why that
  one lint rule is off.
- Chart fills for added and removed lines use the `--added` and `--removed`
  tokens, a pair checked for color-vision separation in both themes. Keep the
  green and red tokens for signed text only.
