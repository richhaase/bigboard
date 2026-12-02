const DEFAULT_TIMEOUT = 6000;

export async function waitFor(
  predicate: () => boolean,
  description: string,
  { timeout = DEFAULT_TIMEOUT, pause = () => new Promise(resolve => setTimeout(resolve, 5)) } = {},
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${description}`);
    await pause();
  }
}

export function flushTasks(): Promise<void> {
  return new Promise(resolve => setImmediate(() => setImmediate(resolve)));
}
