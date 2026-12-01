import { homedir } from "node:os";

export interface Screen {
  color: boolean;
  width: number;
  now: number;
}

const MINIMUM_WIDTH = 60;
const MAXIMUM_WIDTH = 120;
const DEFAULT_WIDTH = 80;
const CODES = { bold: 1, dim: 2, red: 31, green: 32, yellow: 33, cyan: 36 } as const;
const BLOCKS = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"];
const LEVELS = "▁▂▃▄▅▆▇█";
const ESCAPE = String.fromCharCode(27);
const ANSI = new RegExp(`${ESCAPE}\\[[0-9;]*m`, "g");
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
const whole = new Intl.NumberFormat("en-US");

export type Tone = keyof typeof CODES;

export function screenFor(
  stream: { isTTY?: boolean; columns?: number },
  environment: NodeJS.ProcessEnv = process.env,
  now = Date.now(),
): Screen {
  const forced = environment.FORCE_COLOR !== undefined && environment.FORCE_COLOR !== "0";
  const color = environment.NO_COLOR
    ? false
    : forced || (stream.isTTY === true && environment.TERM !== "dumb");
  const columns = stream.isTTY && stream.columns ? stream.columns : DEFAULT_WIDTH;
  return { color, width: Math.min(MAXIMUM_WIDTH, Math.max(MINIMUM_WIDTH, columns)), now };
}

export function paint(screen: Screen, text: string, ...tones: Tone[]): string {
  if (!screen.color || !tones.length || !text) return text;
  return `${ESCAPE}[${tones.map(tone => CODES[tone]).join(";")}m${text}${ESCAPE}[0m`;
}

export function visibleLength(text: string): number {
  return [...text.replace(ANSI, "")].length;
}

export function pad(text: string, width: number, align: "left" | "right" = "left"): string {
  const space = " ".repeat(Math.max(0, width - visibleLength(text)));
  return align === "right" ? space + text : text + space;
}

export function truncate(text: string, width: number): string {
  const characters = [...text];
  if (characters.length <= width) return text;
  return width <= 1 ? "…".slice(0, width) : `${characters.slice(0, width - 1).join("")}…`;
}

export function bar(value: number, maximum: number, width: number): string {
  if (maximum <= 0 || value <= 0 || width <= 0) return "";
  const eighths = Math.max(1, Math.round((value / maximum) * width * 8));
  return "█".repeat(Math.floor(eighths / 8)) + BLOCKS[eighths % 8];
}

export function sparkline(values: number[]): string {
  const maximum = Math.max(0, ...values);
  if (maximum === 0) return LEVELS[0].repeat(values.length);
  return values
    .map(value =>
      value === 0 ? LEVELS[0] : LEVELS[Math.max(1, Math.round((value / maximum) * 7))],
    )
    .join("");
}

export function number(value: number): string {
  return whole.format(value);
}

export function short(value: number): string {
  return value < 10_000 ? whole.format(value) : compact.format(value);
}

export function plural(value: number, noun: string, many = `${noun}s`): string {
  return `${number(value)} ${value === 1 ? noun : many}`;
}

export function ago(instant: string | null | undefined, now: number): string {
  if (!instant) return "never";
  const minutes = Math.max(0, Math.round((now - Date.parse(instant)) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}

export function homeRelative(path: string): string {
  const home = homedir();
  return path === home ? "~" : path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

export interface Column {
  align?: "left" | "right";
  shrink?: boolean;
}

export interface TableHead {
  title: string;
  labels: string[];
}

export function table(
  rows: string[][],
  columns: Column[],
  screen: Screen,
  indent = 2,
  head?: TableHead,
): string[] {
  if (!rows.length) return [];
  const gap = 2;
  const widths = columns.map((_, index) =>
    Math.max(
      visibleLength(head?.labels[index] ?? ""),
      ...rows.map(row => visibleLength(row[index] ?? "")),
    ),
  );
  const labelled = head ? head.labels.findIndex(label => label) : -1;
  const before = (index: number) =>
    indent + widths.slice(0, index).reduce((sum, width) => sum + width + gap, 0);
  if (head && labelled > 0)
    widths[labelled - 1] += Math.max(0, visibleLength(head.title) + gap - before(labelled));
  const available = screen.width - indent - gap * (columns.length - 1);
  const overflow = widths.reduce((sum, width) => sum + width, 0) - available;
  const flexible = columns.findIndex(column => column.shrink);
  if (overflow > 0 && flexible >= 0) widths[flexible] = Math.max(8, widths[flexible] - overflow);
  const top: string[] = [];
  if (head && labelled >= 0) {
    const labels = head.labels
      .slice(labelled)
      .map((label, offset) =>
        pad(label, widths[labelled + offset], columns[labelled + offset].align),
      )
      .join(" ".repeat(gap))
      .trimEnd();
    const start = Math.max(before(labelled), visibleLength(head.title) + gap);
    top.push(`${paint(screen, pad(head.title, start), "bold")}${paint(screen, labels, "dim")}`);
  }
  const body = rows.map(row =>
    (
      " ".repeat(indent) +
      row
        .map((cell, index) => {
          const fitted =
            index === flexible && visibleLength(cell) > widths[index]
              ? truncate(cell.replace(ANSI, ""), widths[index])
              : cell;
          return pad(fitted, widths[index], columns[index].align);
        })
        .join(" ".repeat(gap))
    ).trimEnd(),
  );
  return [...top, ...body];
}
