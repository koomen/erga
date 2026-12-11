// The bridge's ask of a folder whether its files swap (bridge/core/write-over.ts canSwap). On a FAT disk image, macOS's
// renamex_np(RENAME_SWAP) answered 0 and did a plain rename (the old text was gone); on exFAT it refused. Only a swap
// whose old text really comes out is used; elsewhere the bridge writes as before.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canSwap, native, writeOver } from "../../../bridge/core/write-over.ts";

/** A swap as FAT does it: it answers 0 and renames. */
const renames = (a: Buffer, b: Buffer) => (renameSync(a.toString().slice(0, -1), b.toString().slice(0, -1)), 0);
const dirs: string[] = [];
const folder = () => {
  const dir = mkdtempSync(join(tmpdir(), "erga-swap-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  native.exchange = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("a folder whose files swap uses the swap, and the ask leaves no file", async () => {
  const dir = folder();
  expect(await canSwap(dir)).toBe(process.platform == "darwin" || process.platform == "linux");
  expect(readdirSync(dir)).toEqual([]);
});

test("a swap that can't load, that the folder refuses, or that renames (FAT) is not used, and the write goes as before", async () => {
  const fakes = {
    none: null,
    refuses: () => -1,
    renames,
  };
  for (const [name, fake] of Object.entries(fakes)) {
    native.exchange = fake;
    const dir = folder();
    expect(await canSwap(dir), name).toBe(false);
    await Bun.write(join(dir, "a.md"), "old\n");
    expect(await writeOver(dir, join(dir, "a.md"), new TextEncoder().encode("old\n"), "new\n"), name).toBe(true);
    expect(await Bun.file(join(dir, "a.md")).text(), name).toBe("new\n");
    expect(readdirSync(dir), name).toEqual(["a.md"]);
  }
});

test("a swap that the folder refuses or turns into a rename after the ask (another file system under the folder) goes as before, and is not used again", async () => {
  for (const [name, fake] of Object.entries({ refuses: () => -1, renames })) {
    const dir = folder();
    expect(await canSwap(dir), name).toBe(process.platform == "darwin" || process.platform == "linux");
    native.exchange = fake;
    await Bun.write(join(dir, "a.md"), "old\n");
    expect(await writeOver(dir, join(dir, "a.md"), new TextEncoder().encode("old\n"), "new\n"), name).toBe(true);
    expect(await Bun.file(join(dir, "a.md")).text(), name).toBe("new\n");
    expect(readdirSync(dir), name).toEqual(["a.md"]);
    expect(await canSwap(dir), name).toBe(false);
    native.exchange = undefined;
  }
});

test("a folder that can't be written yet is asked again at the next write", async () => {
  const dir = join(folder(), "not-yet");
  expect(await canSwap(dir)).toBe(false);
  await Bun.write(join(dir, "x"), "");
  expect(await canSwap(dir)).toBe(process.platform == "darwin" || process.platform == "linux");
});
