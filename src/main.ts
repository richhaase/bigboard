import { APP_VERSION } from "./core/version";
import { runMcp } from "./mcp/stdio";
import { COMMANDS, runCommand } from "./terminal/cli";

const USAGE = `Usage: bigboard <command> [options]

Commands:
  summary    What happened: totals, repositories, contributors, areas, highlights.
             --days <1-180> (default 7), --repo <id>, --commits to list
             recent commits, --json
  people     Contributors ranked by commits, or by lines changed with --lines.
             --days <1|7|14|30|90|180> (default 7), --repo <id>, --lines, --json
  sources    Configured clones and when each last recorded a fetch. --json
  refresh    Fetch each clone's default branch, then collect Git history.
             BIGBOARD_FETCH=0 skips the fetch. --json
  mcp        Run the BigBoard MCP server over stdio.
  install    Link BigBoard's skills into each harness and register the MCP
             server with each one. Safe to run again. --json
  doctor     Report the version, the store's schema version, whether the
             installed skills match this version, where they are linked,
             and which harnesses have the server registered. --json

Options:
  --version  Print the version.
  --help     Print this help.
`;

const [command, ...rest] = process.argv.slice(2);
const known = COMMANDS.find(name => name === command);
if (command === "mcp") runMcp();
else if (known) void runCommand(known, rest);
else if (command === "--version" || command === "-V") process.stdout.write(`${APP_VERSION}\n`);
else if (command === undefined || command === "--help" || command === "-h" || command === "help")
  process.stdout.write(USAGE);
else {
  process.stderr.write(`bigboard: unknown command "${command}".\n\n${USAGE}`);
  process.exitCode = 2;
}
