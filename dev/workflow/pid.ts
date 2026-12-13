// A process by its pid and its start time: a lock or a job record names both, so a pid that the system gives to
// another process later does not keep a lock held, or a job "running", for ever.

/** The process's start time, as `ps` says it, or null: no such process. */
export function processStart(pid: number): string | null {
  try {
    const r = Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" });
    const out = r.stdout.toString().trim();
    return r.exitCode == 0 && out ? out : null;
  } catch {
    return null;
  }
}

// (Not kept while null: a `ps` that could not run asks again at the next call.)
let cachedOwnStart: string | null = null;
/** This process's start time: a lock and a job record write it beside the pid (cached once per process). */
export const ownStart = () => (cachedOwnStart ??= processStart(process.pid));

/**
 * Whether the process `pid` lives and started at `start`. A `ps` that could not run (no memory, no free process)
 * says nothing: a holder that is there keeps its lock or slot, which a waiter took else.
 */
export function alive(pid: number, start: unknown, startOf = processStart): boolean {
  if (typeof start != "string") return false;
  try {
    process.kill(pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code != "EPERM") return false;
  }
  const now = startOf(pid);
  return now == null || now == start;
}
