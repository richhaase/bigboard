import { readFile } from "node:fs/promises";

export async function load(url, context, nextLoad) {
  if (!url.endsWith(".png")) return nextLoad(url, context);
  const bytes = await readFile(new URL(url));
  return {
    format: "module",
    shortCircuit: true,
    source: `export default ${JSON.stringify(`data:image/png;base64,${bytes.toString("base64")}`)};`,
  };
}
