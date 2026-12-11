// A temp folder that goes with the process that made it. Its name holds the process's id: its owner removes it at its
// end (`gone`), and if the process was killed, or ended with no "exit" (`bun test` fires none: Bun 1.4), the next
// process that makes one with the same prefix in the same folder removes it. Before, the test processes left theirs in
// the machine's temp folder: 358,649 entries on 2026-12-11.
//
// Trap: Bun's own removal of a folder in which Miniflare's dispose still removes its part fails, and says nothing (the
// process still sees the part that another process sees gone): `rm`, a process of its own, removes it.
// Trap: tests/helpers/no-real-erga.ts loads this before gaps.ts registers its mutator: import nothing from deploy/ here.

import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** Whether a process with this id runs (a process of another user's answers EPERM: it runs). */
function runs(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code == "EPERM";
  }
}

const remove = (dir: string) => {
  if (existsSync(dir)) Bun.spawnSync(["rm", "-rf", dir]);
};

/** `<root>/<prefix><pid>-XXXXXX`, after removing the ones in `root` of processes that no longer run. */
export function ownTemp(root: string, prefix: string): { dir: string; gone: () => void } {
  for (const name of readdirSync(root)) {
    if (!name.startsWith(prefix)) continue;
    const pid = Number(/^(\d+)-[^-]{6}$/.exec(name.slice(prefix.length))?.[1]);
    if (pid && pid != process.pid && !runs(pid)) remove(join(root, name));
  }
  const dir = mkdtempSync(join(root, `${prefix}${process.pid}-`));
  return { dir, gone: () => remove(dir) };
}
