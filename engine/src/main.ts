import { COMMANDS, runCommand } from "./cli";
import { runMcp } from "./mcp";
import { APP_VERSION } from "./shared";

const USAGE = `Usage: bigboard <command> [options]

Commands:
  summary    What happened: totals, repositories, contributors, areas, highlights.
             --days <1-180> (default 7), --repo <id>, --json
  people     Contributors ranked by commits, or by lines changed with --lines.
             --days <1|7|14|30|90|180> (default 7), --repo <id>, --lines, --json
  sources    Configured clones and when each last recorded a fetch. --json
  refresh    Collect Git history from the configured clones now. --json
  mcp        Run the BigBoard MCP server over stdio.

Options:
  --version  Print the version.
  --help     Print this help.
`;

const [command, ...rest] = process.argv.slice(2);
const known = COMMANDS.find(name => name === command);
if (command === "mcp") runMcp();
else if (known) void runCommand(known, rest);
else if (command === "--version" || command === "-V") process.stdout.write(`${APP_VERSION}\n`);
else if (command === undefined || command === "--help" || command === "-h" || command === "help") process.stdout.write(USAGE);
else {
  process.stderr.write(`bigboard: unknown command "${command}".\n\n${USAGE}`);
  process.exitCode = 2;
}
