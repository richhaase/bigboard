# Developing BigBoard

See [AGENTS.md](../AGENTS.md) for the working rules.

## Setup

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
build. MCP SDK 1.32.2 and MCP Apps 1.7.5 are pinned.

## Releasing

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

## Icon

`assets/icon.svg` is the source: a black sun with a neon corona around a
rising bar chart. Export it to `assets/icon.png` (1024 px) and
`assets/icon-256.png` (256 px) with transparent rounded corners, using a
renderer that keeps transparency, such as Inkscape or `rsvg-convert`. Then
check both files at the 34 px the panel header uses. `install` copies
`assets/icon.png` into each installed skill as its small and large icon. The
256 px copy is embedded as a data URI in the panel page and the server bundle,
so the panel renders it without fetching an image and the bundles stay small.
Server and UI-resource metadata advertise the embedded copy at 256x256. The pinned SDK's tool
registration does not forward tool icons.

## Verifying in a desktop host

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
