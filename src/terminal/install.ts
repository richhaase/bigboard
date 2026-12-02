import { execFile } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  type Stats,
  symlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { SCHEMA_VERSION, storedSchemaVersion } from "../board-store";
import { BoardError } from "../core/errors";
import { byCodeUnit } from "../core/text";
import { MINUTE } from "../core/time";
import { APP_VERSION } from "../core/version";
import { absoluteEnvironmentPath, xdgDirectory } from "../paths";

const REGISTRATION_TIMEOUT = MINUTE;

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
  skills: { directory: string; installed: string[]; outdated: string[]; links: SkillLink[] };
  servers: Registration[];
}

function dataDirectory(): string {
  return join(xdgDirectory("XDG_DATA_HOME", ".local", "share"), "bigboard");
}
function packageRoot(): string {
  for (let directory = __dirname; ; directory = dirname(directory)) {
    if (existsSync(join(directory, "skills"))) return directory;
    if (dirname(directory) === directory) return join(__dirname, "..");
  }
}
export function serverCommand(): string[] {
  const wrapper = absoluteEnvironmentPath("BIGBOARD_COMMAND");
  if (wrapper) return [wrapper, "mcp"];
  return [process.execPath, realpathSync(process.argv[1]), "mcp"];
}
function skillNames(directory: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && existsSync(join(directory, entry.name, "SKILL.md")))
    .map(entry => entry.name)
    .sort(byCodeUnit);
}
function sameFile(shipped: string, installed: string): boolean {
  try {
    return readFileSync(shipped).equals(readFileSync(installed));
  } catch {
    return false;
  }
}
function skillUpToDate(shipped: string, installed: string): boolean {
  const icon = join(packageRoot(), "assets", "icon.png");
  if (existsSync(icon) && !sameFile(icon, join(installed, "assets", "icon.png"))) return false;
  return readdirSync(shipped, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .every(entry => {
      const file = join(entry.parentPath, entry.name);
      return sameFile(file, join(installed, file.slice(shipped.length + 1)));
    });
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
    const { stdout, stderr } = await exec(command, args, {
      encoding: "utf8",
      timeout: REGISTRATION_TIMEOUT,
    });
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
  const listing = await run(harness.name, harness.get);
  if (!listing.found) return { harness: harness.name, state: "not_installed" };
  if (!listing.ok) return { harness: harness.name, state: "not_registered" };
  if (command.slice(0, -1).every(part => listing.output.includes(part)))
    return { harness: harness.name, state: "registered" };
  return {
    harness: harness.name,
    state: /[\\/]plugins[\\/]/.test(listing.output) ? "plugin" : "registered_elsewhere",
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
  const { path, version: schemaVersion } = storedSchemaVersion();
  const directory = join(dataDirectory(), "skills");
  const installed = skillNames(directory);
  const source = join(packageRoot(), "skills");
  const shipped = skillNames(source);
  const expected = [...new Set([...shipped, ...installed])].sort(byCodeUnit);
  const outdated = installed.length
    ? shipped.filter(name => !skillUpToDate(join(source, name), join(directory, name)))
    : [];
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
      outdated,
      links: linkTargets(expected).map(({ path: link, target }) => ({
        path: link,
        state: linkState(link, target),
      })),
    },
    servers,
  };
}
