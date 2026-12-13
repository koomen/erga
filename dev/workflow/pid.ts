// A process by its pid and its start time: a lock or a job record names both, so a pid that the system gives to
// another process later does not keep a lock held, or a job "running", for ever.

import { spawnSync } from "node:child_process";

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

// (Node's spawn, not Bun's: the browser tests' server helpers run in Node.)
/** Every process under `pid` (one `ps` snapshot instead of recursive `pgrep` spawns). */
export function descendants(pid: number): number[] {
  const children = new Map<number, number[]>();
  const raw = spawnSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf8", timeout: 30_000 }).stdout ?? "";
  for (const line of raw.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)/.exec(line);
    if (!m) continue;
    const p = Number(m[1]),
      pp = Number(m[2]);
    let list = children.get(pp);
    if (!list) children.set(pp, (list = []));
    list.push(p);
  }
  const out: number[] = [];
  const stack = [...(children.get(pid) ?? [])];
  while (stack.length) {
    const cur = stack.pop()!;
    out.push(cur);
    const next = children.get(cur);
    if (next) stack.push(...next);
  }
  return out;
}

/** Kills `pid` and every process under it: a process its child started lives on after the child alone. */
export function killTree(pid: number): void {
  for (const p of [...descendants(pid), pid])
    try {
      process.kill(p, "SIGKILL");
    } catch {}
}
