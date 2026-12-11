// How the bridge writes a file of the folder that an agent may write at the same moment (yjs-sync.ts). A pass looks
// at the file, and writes its own text only if the file is still what it saw: before, a write of the agent's between
// the look and the bridge's write was gone under the bridge's text, and never reached the document (steady.e2e.ts).
//
// Trap: POSIX has no "replace if unchanged". The new text, whole in a file beside the name, swaps with the name's file
// in one step (renamex_np on macOS, renameat2 on Linux): a reader gets the old text or the new, whole, and never "no
// such file" (a move aside, then a new file, had that instant: a reader in a loop met it in a unit test). What the
// name had comes out whole too: if it is not the text the bridge saw, an agent wrote it after the look, and it swaps
// back (a reader in that instant gets the bridge's text).
//
// Trap: a file system may lack the swap, or say it swapped and do a plain rename (FAT: the old text is gone, seen on a
// disk image), and the library may not load. So each folder is asked once, at its mount, with two files of its own
// (`canSwap`): only a swap whose old text really comes out is used. Elsewhere the bridge writes as before the swap: a
// temp file renamed over the name (an agent's write in that instant is lost there, as it was).
//
// Trap: a text that swapped out of the name is removed only when the bridge has it (the text it saw, its own, or one
// that a later write replaced, as that write would have). Else it stays beside its name, as `<name>.<digits>.new.tmp`:
// `recover` puts it back at the next pass, or at the next mount after a kill.

import { existsSync } from "node:fs";
import { link, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/** A text of a write that did not end, beside its name. */
export const LEFT = /\.\d+\.new\.tmp$/;

/** The texts beside their names that this process could not put back yet. */
const stranded = new Set<string>();
/** Each mounted folder's answer to `canSwap`. */
const swaps = new Map<string, boolean>();

const code = (e: unknown) => (e as NodeJS.ErrnoException).code;
const cPath = (path: string) => Buffer.from(`${path}\0`);

type Exchange = (a: Buffer, b: Buffer) => number;
/** The system's swap of two names, loaded at the first ask (`load`; null: it can't load); the oracle sets `exchange`. */
export const native: { exchange?: Exchange | null; load(): Exchange | null } = {
  load() {
    try {
      // (Not at import: the browser tests' runner, Node, loads this file with the bridge and has no bun:ffi.)
      const { dlopen, FFIType } = import.meta.require("bun:ffi") as typeof import("bun:ffi");
      if (process.platform == "darwin") {
        const args = [FFIType.ptr, FFIType.ptr, FFIType.u32];
        const f = dlopen("libc.dylib", { renamex_np: { args, returns: FFIType.i32 } }).symbols.renamex_np;
        return (a, b) => f(a, b, 2);
      }
      const args = [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32];
      for (const lib of ["libc.so.6", "libc.so"]) {
        try {
          const f = dlopen(lib, { renameat2: { args, returns: FFIType.i32 } }).symbols.renameat2;
          return (a, b) => f(-100, a, -100, b, 2);
        } catch {}
      }
    } catch {}
    return null;
  },
};

/** Asks the folder, at its mount, whether its files swap: two files of its own swap, and each has the other's text. */
export async function canSwap(dir: string): Promise<boolean> {
  const known = swaps.get(dir);
  if (known != null) return known;
  if (native.exchange === undefined) native.exchange = native.load();
  const [a, b] = [join(dir, ".erga-swap-a.tmp"), join(dir, ".erga-swap-b.tmp")];
  let can = false;
  try {
    await writeFile(a, "a");
    await writeFile(b, "b");
    can = !!native.exchange && native.exchange(cPath(a), cPath(b)) == 0;
    can &&= (await readFile(a, "utf8").catch(() => "")) == "b" && (await readFile(b, "utf8").catch(() => "")) == "a";
    swaps.set(dir, can);
  } catch {
    // (A folder that can't be written yet: no swap, and it is asked again at the next write.)
  } finally {
    await rm(a, { force: true });
    await rm(b, { force: true });
  }
  return can;
}

/** Swaps the files of two names in one step: "gone" when `b` is gone, "no" when the swap was refused. */
function swap(a: string, b: string): "done" | "gone" | "no" {
  if (native.exchange?.(cPath(a), cPath(b)) == 0) return existsSync(a) ? "done" : "no";
  return existsSync(b) ? "no" : "gone";
}

/** The file `text` takes the name only while it is free; false: a write took it. */
const takeFree = (text: string, file: string) =>
  link(text, file).then(
    () => true,
    (e) => (code(e) == "EEXIST" ? false : Promise.reject(e))
  );

/**
 * Writes `content` to `file` in the mounted folder `dir` only while the file is `was` (null: no file), and says if it
 * did. A file that is gone when the write comes is a free name: the text takes it (a file that one removed and the
 * other changed stays). Where the folder can't swap, the text goes over the name as before (`canSwap`).
 */
export async function writeOver(dir: string, file: string, was: Uint8Array | null, content: string): Promise<boolean> {
  // (A name of its own for each write: a text that one could not put back waits for `recover`.)
  const beside = `${file}.${Date.now()}${Math.floor(Math.random() * 1e6)}.new.tmp`;
  await mkdir(dirname(file), { recursive: true });
  await writeFile(beside, content);
  const plain = async () => {
    await rename(beside, file);
    return true;
  };
  if (!(await canSwap(dir))) return plain();
  /** Whether `beside` has a text that the bridge has. */
  let spare = true;
  try {
    const first = was ? swap(beside, file) : "gone";
    // (A swap that the folder refused, or that left no file beside the name, went as a rename: no swap from now on.)
    if (first == "no") swaps.set(dir, false);
    if (first == "no") return existsSync(beside) ? await plain() : true;
    if (first == "gone") return await takeFree(beside, file);
    spare = false;
    let back = await readFile(beside);
    if (back.equals(was!)) return (spare = true);
    // An agent wrote the file after the look: its text goes back. A write still later, over the bridge's text, wins.
    for (let ours = Buffer.from(content); ; ) {
      const again = swap(beside, file);
      if (again == "gone") {
        await takeFree(beside, file);
        return !(spare = true);
      }
      if (again == "no") return false;
      const out = await readFile(beside);
      if (out.equals(ours)) return !(spare = true);
      [ours, back] = [back, out];
    }
  } finally {
    if (spare) await rm(beside, { force: true });
    else stranded.add(beside);
  }
}

/**
 * Ends the writes in `dir` that did not end: `left` (files that match LEFT, after a kill) and the ones this process
 * could not end. A text that the bridge has (`known`) goes. Another goes back to its name, over the bridge's own text
 * or to a free name; when a later write has the name, it stays beside it (`keep`, as a mount keeps what it can't merge).
 */
export async function recover(
  dir: string,
  known: (file: string, bytes: Uint8Array) => boolean,
  keep: (beside: string, file: string) => Promise<void>,
  left: string[] = []
): Promise<void> {
  for (const beside of new Set([...left, ...[...stranded].filter((p) => p.startsWith(join(dir, "/")))])) {
    const file = beside.replace(LEFT, "");
    if (existsSync(beside) && !known(file, await readFile(beside))) {
      const now = await readFile(file).catch(() => null);
      const can = await canSwap(dir);
      let back = false;
      if (!now && can) back = await takeFree(beside, file).catch(() => false);
      // (Over the bridge's own text, or to a free name: by a swap, or where the folder can't swap (and has no links,
      // as FAT), by a rename, as the bridge writes there.)
      else if (now && known(file, now) && can) back = swap(beside, file) == "done";
      else if (!now || known(file, now)) {
        await rename(beside, file);
        back = true;
      }
      // (A text that swapped out of the name, and that the bridge lacks too: a write that came in that instant.)
      if (!back || (can && now && existsSync(beside) && !known(file, await readFile(beside)))) await keep(beside, file);
    }
    await rm(beside, { force: true });
    stranded.delete(beside);
  }
}
