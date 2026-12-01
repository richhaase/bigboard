---

name: bigboard-configure
description: Inspect and update BigBoard settings, including finding local clones, adding or removing shared repository sources, importing native selections, and per-board date, repository, and comparison controls.
---

# BigBoard configuration

Invoke `bigboard-configure`, or ask naturally to change BigBoard settings.
Inspect current state, apply the requested change when its choices are clear,
and keep unrelated settings intact. For a general request, explain the current
settings and clarify the desired change. Skip saves that would change nothing.
Every tool named below belongs to the `bigboard` MCP server.

## Shared history sources

`list_sources` returns local clone selection and its separate configuration
revision. `configure_sources` changes sources shared by Activity/People boards.
Each call uses exactly one way of selecting: adjust (`add_paths`, `remove`),
replace (`paths`), or import (`import_native`).

- To find clones, call `discover_sources` with absolute `roots` such as the
  user's source folder. It is read-only and marks clones already configured.
  Show what it found and add only what the user chooses.
- To adjust the selection, pass `add_paths` (absolute clone paths), `remove`
  (repository IDs from `list_sources`), or both, with the current
  `expected_revision`. Other selected repositories stay as they are.
- To replace the whole selection, pass absolute `paths` and the current
  `expected_revision`. A repository URL is not a clone path; ask for the
  existing local path rather than cloning it.
- For the user's native BigBoard selection, pass `import_native:true` and
  `expected_revision`, omitting `paths`. Import reads native settings without
  modifying them or the clones.
- To stop or resume BigBoard fetching clones, pass `fetch:false` or
  `fetch:true` and `expected_revision` on its own; collected evidence is
  kept. Fetching is on unless `list_sources` shows `fetch: false`.

Any call that sets the repository selection clears previously collected
evidence, even when the selection ends up the same, and returns boards
filtered to a removed repository to all repositories. Verify the selection with
`list_sources`. On conflict, reread and reconcile.
For fresh history, call `refresh_sources` once; it fetches each clone's
default branch, then collects, and joins a collection already running for the
current sources. Allow up to 150 seconds and report coverage gaps and any
clones in `notFetched`.
Opening a board fetches and collects what changed, and collects in the
background when the collection is missing or over six hours old;
`BIGBOARD_AUTO_REFRESH=0` in the server environment keeps refreshes manual.
`BIGBOARD_FETCH=0` there turns fetching off without showing in
`list_sources`.
Honor an explicit request to save without collecting.

## Activity/People viewing settings

Resolve `boardId` from current app context or the user's supplied ID. If the
intended board is unclear, ask them to select it. Create a new board only when
requested. Call `read_board`, then `update_board` with that board's current
`expected_revision` and only requested fields: `days` (1, 7, 14, 30, 90 or 180), `repository`
(`all` or an ID from `list_sources`), and `compare` (boolean). Verify the
resulting query and revision; reconcile conflicts against current state.
These settings apply to the saved board and use the existing collection.

## Limits

Read/update tools do not switch the active tab. They do not configure global
viewing defaults, the chart measure, refresh cadence, authentication, credentials, or
contributor identity mappings. Explain unsupported requests rather than editing
code, host configuration, credentials, or clones as a workaround. Configuration help authorizes only the requested settings.
