import { execFile } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  type Stats,
  symlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { BoardError } from "./errors";
import { APP_VERSION } from "./shared";
import { SCHEMA_VERSION, userVersion } from "./store/database";
import { STORE_FILE, stateDirectory } from "./store/paths";

const exec = promisify(execFile);
const SERVER_NAME = "bigboard";
const HARNESSES = [
  {
    name: "claude",
    home: ".claude",
    remove: ["mcp", "remove", "-s", "user", SERVER_NAME],
    add: ["mcp", "add", "-s", "user", SERVER_NAME, "--"],
    get: ["mcp", "get", SERVER_NAME],
  },
  {
    name: "codex",
    home: ".codex",
    remove: ["mcp", "remove", SERVER_NAME],
    add: ["mcp", "add", SERVER_NAME, "--"],
    get: ["mcp", "get", SERVER_NAME],
  },
];
const SKILL_HOMES = [".claude", ".agents"];

type LinkState = "linked" | "missing" | "conflict";
export interface SkillLink {
  path: string;
  state: LinkState;
}
export interface Registration {
  harness: string;
  state:
    | "registered"
    | "registered_elsewhere"
    | "plugin"
    | "not_registered"
    | "not_installed"
    | "failed";
  detail?: string;
}
export interface InstallReport {
  version: string;
  command: string[];
  skills: { directory: string; names: string[]; links: SkillLink[] };
  servers: Registration[];
  ok: boolean;
}
export interface DoctorReport {
  version: string;
  command: string[];
  store: {
    path: string;
    exists: boolean;
    schemaVersion: number | null;
    supportedSchemaVersion: number;
  };
  skills: { directory: string; installed: string[]; links: SkillLink[] };
  servers: Registration[];
}

function dataDirectory(): string {
  const base = process.env.XDG_DATA_HOME;
  return join(base && isAbsolute(base) ? base : join(homedir(), ".local", "share"), "bigboard");
}
function packageRoot(): string {
  return join(__dirname, "..");
}
export function serverCommand(): string[] {
  const wrapper = process.env.BIGBOARD_COMMAND;
  if (wrapper && isAbsolute(wrapper)) return [wrapper, "mcp"];
  return [process.execPath, realpathSync(process.argv[1]), "mcp"];
}
function skillNames(directory: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && existsSync(join(directory, entry.name, "SKILL.md")))
    .map(entry => entry.name)
    .sort();
}
function linkTargets(names: string[]): Array<{ path: string; target: string }> {
  const skills = join(dataDirectory(), "skills");
  return SKILL_HOMES.filter(home => existsSync(join(homedir(), home))).flatMap(home =>
    names.map(name => ({
      path: join(homedir(), home, "skills", name),
      target: join(skills, name),
    })),
  );
}
function linkState(path: string, target: string): LinkState {
  let stat: Stats;
  try {
    stat = lstatSync(path);
  } catch {
    return "missing";
  }
  return stat.isSymbolicLink() && readlinkSync(path) === target ? "linked" : "conflict";
}
async function run(
  command: string,
  args: string[],
): Promise<{ found: boolean; ok: boolean; output: string }> {
  try {
    const { stdout, stderr } = await exec(command, args, { encoding: "utf8", timeout: 60_000 });
    return { found: true, ok: true, output: stdout + stderr };
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
    return {
      found: failure.code !== "ENOENT",
      ok: false,
      output: `${failure.stdout ?? ""}${failure.stderr ?? ""}`.trim(),
    };
  }
}
async function registration(
  harness: (typeof HARNESSES)[number],
  command: string[],
): Promise<Registration> {
  const current = await run(harness.name, harness.get);
  if (!current.found) return { harness: harness.name, state: "not_installed" };
  if (!current.ok) return { harness: harness.name, state: "not_registered" };
  if (command.slice(0, -1).every(part => current.output.includes(part)))
    return { harness: harness.name, state: "registered" };
  return {
    harness: harness.name,
    state: /[\\/]plugins[\\/]/.test(current.output) ? "plugin" : "registered_elsewhere",
  };
}

export async function install(): Promise<InstallReport> {
  const source = join(packageRoot(), "skills");
  const names = skillNames(source);
  if (!names.length)
    throw new BoardError(
      "skills_missing",
      `BigBoard's skills were not found beside the program at ${source}. Reinstall BigBoard.`,
    );
  const directory = join(dataDirectory(), "skills");
  mkdirSync(directory, { recursive: true });
  for (const name of names) {
    rmSync(join(directory, name), { recursive: true, force: true });
    cpSync(join(source, name), join(directory, name), { recursive: true });
    const icon = join(packageRoot(), "assets", "icon.png");
    if (existsSync(icon)) {
      mkdirSync(join(directory, name, "assets"), { recursive: true });
      cpSync(icon, join(directory, name, "assets", "icon.png"));
    }
  }
  const links: SkillLink[] = [];
  for (const { path, target } of linkTargets(names)) {
    let state = linkState(path, target);
    if (state === "missing") {
      mkdirSync(join(path, ".."), { recursive: true });
      symlinkSync(target, path, "dir");
      state = "linked";
    }
    links.push({ path, state });
  }
  const command = serverCommand();
  const servers: Registration[] = [];
  for (const harness of HARNESSES) {
    const before = await registration(harness, command);
    if (
      before.state === "not_installed" ||
      before.state === "registered" ||
      before.state === "plugin"
    ) {
      servers.push(before);
      continue;
    }
    if (before.state === "registered_elsewhere") await run(harness.name, harness.remove);
    const added = await run(harness.name, [...harness.add, ...command]);
    servers.push(
      added.ok
        ? { harness: harness.name, state: "registered" }
        : { harness: harness.name, state: "failed", detail: added.output.split("\n")[0] },
    );
  }
  return {
    version: APP_VERSION,
    command,
    skills: { directory, names, links },
    servers,
    ok:
      links.every(link => link.state === "linked") &&
      servers.every(server => server.state !== "failed"),
  };
}

export async function doctor(): Promise<DoctorReport> {
  const path = join(stateDirectory(), STORE_FILE);
  let schemaVersion: number | null = null;
  if (existsSync(path)) {
    const database = new DatabaseSync(path, { readOnly: true });
    try {
      schemaVersion = userVersion(database);
    } finally {
      database.close();
    }
  }
  const directory = join(dataDirectory(), "skills");
  const installed = skillNames(directory);
  const expected = [
    ...new Set([...skillNames(join(packageRoot(), "skills")), ...installed]),
  ].sort();
  const command = serverCommand();
  const servers: Registration[] = [];
  for (const harness of HARNESSES) servers.push(await registration(harness, command));
  return {
    version: APP_VERSION,
    command,
    store: {
      path,
      exists: schemaVersion !== null,
      schemaVersion,
      supportedSchemaVersion: SCHEMA_VERSION,
    },
    skills: {
      directory,
      installed,
      links: linkTargets(expected).map(({ path: link, target }) => ({
        path: link,
        state: linkState(link, target),
      })),
    },
    servers,
  };
}

const LINK_TEXT: Record<LinkState, string> = {
  linked: "linked",
  missing: "not linked",
  conflict: "something else is already there; left as it is",
};
const SERVER_TEXT: Record<Registration["state"], string> = {
  registered: "registered",
  registered_elsewhere: "registered with a different command; run bigboard install to update it",
  plugin:
    "a plugin already provides a server with this name; left as it is. Remove that plugin, then run bigboard install",
  not_registered: "not registered; run bigboard install",
  not_installed: "command not found, skipped",
  failed: "could not be registered",
};
function serverLines(servers: Registration[]): string[] {
  return servers.map(
    server =>
      `- ${server.harness}: ${SERVER_TEXT[server.state]}${server.detail ? ` (${server.detail})` : ""}`,
  );
}
export function installText(report: InstallReport): string {
  return [
    `BigBoard ${report.version} ${report.ok ? "installed its skills and MCP server." : "could not finish installing. See the lines marked below."}`,
    "",
    `Skills (${report.skills.names.join(", ")}) copied to ${report.skills.directory}:`,
    ...(report.skills.links.length
      ? report.skills.links.map(link => `- ${link.path}: ${LINK_TEXT[link.state]}`)
      : ["- no harness skill folders found"]),
    "",
    `MCP server "${SERVER_NAME}" runs ${report.command.join(" ")}:`,
    ...serverLines(report.servers),
    "",
    "Start a new chat in each harness to pick up the changes.",
  ].join("\n");
}
function storeState({ schemaVersion, supportedSchemaVersion }: DoctorReport["store"]): string {
  if (schemaVersion === null) return "not created yet";
  if (schemaVersion === 0)
    return `no schema version yet (this copy writes schema ${supportedSchemaVersion})`;
  if (schemaVersion > supportedSchemaVersion)
    return `schema ${schemaVersion}, newer than this copy reads (${supportedSchemaVersion}); update BigBoard`;
  return `schema ${schemaVersion}`;
}
export function doctorText(report: DoctorReport): string {
  const { store } = report;
  return [
    `BigBoard ${report.version}`,
    `Store: ${store.path}, ${storeState(store)}.`,
    "",
    `Skills in ${report.skills.directory}: ${report.skills.installed.length ? report.skills.installed.join(", ") : "none; run bigboard install"}`,
    ...report.skills.links.map(link => `- ${link.path}: ${LINK_TEXT[link.state]}`),
    "",
    `MCP server "${SERVER_NAME}" for ${report.command.join(" ")}:`,
    ...serverLines(report.servers),
  ].join("\n");
}
