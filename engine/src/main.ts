import { runMcp } from "./mcp";
import { APP_VERSION } from "./shared";

const USAGE = `Usage: bigboard <command>

Commands:
  mcp        Run the BigBoard MCP server over stdio.

Options:
  --version  Print the version.
  --help     Print this help.
`;

const [command] = process.argv.slice(2);
if (command === "mcp") runMcp();
else if (command === "--version" || command === "-V") process.stdout.write(`${APP_VERSION}\n`);
else if (command === undefined || command === "--help" || command === "-h" || command === "help") process.stdout.write(USAGE);
else {
  process.stderr.write(`bigboard: unknown command "${command}".\n\n${USAGE}`);
  process.exitCode = 2;
}
