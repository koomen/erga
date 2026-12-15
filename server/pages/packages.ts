// A package of Typst's registry that a paper names ("@preview/cetz:0.3.1"; the Typst engine asks for its archive at
// /erga/typst/packages/preview/cetz-0.3.1.tar.gz: templates/shared/typst/worker.js). The server fetches the archive
// from the registry the first time, checks it, and keeps it in the instance's blob store for every document after
// (which blob: server/directory/packages.ts).
//
// Anyone can ask for a package, and its name is the asker's. So:
// - the fetch goes to the registry's own address and no other, made here from a name and a version of the exact form
//   that the registry has (lower-case letters, digits and hyphens; three numbers), with no redirect followed;
// - an archive is at most ARCHIVE_MAX bytes, and UNPACKED_MAX unpacked; it is a gzip of a tar whose entries are plain
//   files and folders inside it (no link, no path that leaves it or names a place), with a typst.toml;
// - the instance fetches at most NEW_HOUR new packages an hour (counted in its table, so for all its isolates), and an
//   isolate at most FAILED_HOUR fetches an hour that fail (a name that the registry lacks): past either, a package that
//   is not kept is none, with no fetch. One whose archive the store has comes all the same. Whoever uses a limit up
//   (30 real names, 60 made-up ones, or a registry that is down) stops new packages for all, for an hour at most.
//   (No limit on what the store holds: a blob is kept by its hash and never deleted, so the store has at most the
//   registry itself, each version one time.)
// - one fetch at a time, and at most WAITING in line; who asks for a package that is under way waits for that fetch;
//   after a failure the package is not tried again for five minutes (fetched.ts, `once`); a fetch has 30 seconds.
// Each fetch says how it ended in one line of the log.
// Trap: this state is one isolate's. Two isolates may each fetch a package one time: the store takes the same bytes twice.

import type { Packages } from "../directory/index.ts";
import type { Platform } from "../platform.ts";
import type { BlobStore } from "../../document/store/blobs.ts";
import { sha256Hex } from "../../shared/bytes.ts";
import { once } from "./fetched.ts";

export const REGISTRY = "https://packages.typst.org/preview/";
export const ARCHIVE_MAX = 8_000_000,
  UNPACKED_MAX = 32_000_000,
  FILES_MAX = 2000,
  NEW_HOUR = 30,
  FAILED_HOUR = 60;
const WAIT_MS = 30_000,
  WAITING = 8,
  HOUR = 3_600_000;
let line: Promise<unknown> = Promise.resolve(),
  waiting = 0;
/** When each fetch of the last hour failed, oldest first. */
const fails: number[] = [];

type Kept = { hash: string; size: number };

/** The package that the shared path names ("typst/packages/preview/cetz-0.3.1.tar.gz"): "cetz-0.3.1", or null. */
export const packageOf = (path: string): string | null =>
  /^typst\/packages\/preview\/([a-z][a-z0-9-]{0,63}-\d{1,5}\.\d{1,5}\.\d{1,5})\.tar\.gz$/.exec(path)?.[1] ?? null;

/** A body's bytes, if it has at most `max` of them: it reads no more than that. */
async function atMost(body: ReadableStream<Uint8Array> | null, max: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const parts: Uint8Array[] = [];
  let n = 0;
  const reader = body?.getReader();
  for (let part = await reader?.read(); part && !part.done; part = await reader!.read()) {
    if ((n += part.value.length) > max) {
      void reader!.cancel().catch(() => {});
      return null;
    }
    parts.push(part.value);
  }
  const out = new Uint8Array(n);
  for (let i = 0, at = 0; i < parts.length; at += parts[i++].length) out.set(parts[i], at);
  return out;
}

/** What is wrong with the unpacked archive `tar` as a package, or null: every entry is a file or a folder inside it. */
export function wrongTar(tar: Uint8Array): string | null {
  const text = new TextDecoder("latin1");
  let files = 0,
    toml = false;
  for (let at = 0; at + 512 <= tar.length; ) {
    const head = tar.subarray(at, at + 512);
    if (head.every((b) => b == 0)) break;
    const field = (from: number, n: number) => text.decode(head.subarray(from, from + n)).replace(/\0[^]*$/, "");
    const name = [field(345, 155), field(0, 100)].filter(Boolean).join("/"),
      type = field(156, 1) || "0",
      size = /^ *[0-7]+ ?$/.test(field(124, 12)) ? Number.parseInt(field(124, 12).trim(), 8) : Number.NaN;
    if (type != "0" && type != "5") return `an entry is no file and no folder (${JSON.stringify(name)})`;
    if (/^\/|\\|[\x00-\x1f]/.test(name) || name.split("/").includes(".."))
      return `an entry's path leaves the package (${JSON.stringify(name)})`;
    if (Number.isNaN(size) || ++files > FILES_MAX) return Number.isNaN(size) ? "an entry has no size" : `it has over ${FILES_MAX} entries`;
    toml ||= type == "0" && name.replace(/^\.\//, "") == "typst.toml";
    at += 512 + Math.ceil(size / 512) * 512;
    if (at > tar.length) return "it ends in the middle of a file";
  }
  return toml ? null : "it has no typst.toml";
}

/**
 * The archive of `name` ("cetz-0.3.1") from the registry, checked. Fails with the reason.
 * Trap: Cloudflare's fetch refuses `redirect: "error"`. With "manual" a redirect is an answer that is not ok.
 */
async function archiveOf(name: string): Promise<Uint8Array> {
  const r = await fetch(`${REGISTRY}${name}.tar.gz`, { signal: AbortSignal.timeout(WAIT_MS), redirect: "manual" });
  if (!r.ok) {
    await r.body?.cancel();
    throw new Error(`the registry answered ${r.status}`);
  }
  const bytes = await atMost(r.body, ARCHIVE_MAX);
  if (!bytes) throw new Error(`it is over ${ARCHIVE_MAX} bytes`);
  const tar = await atMost(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip")), UNPACKED_MAX).catch(() => {
    throw new Error("it is no gzip archive");
  });
  if (!tar) throw new Error(`it is over ${UNPACKED_MAX} bytes unpacked`);
  const wrong = wrongTar(tar);
  if (wrong) throw new Error(wrong);
  return bytes;
}

/**
 * The archive of the package `name` ("cetz-0.3.1") as a blob of `blobs`: the one the instance keeps, or else fetched
 * from the registry now and kept; null: there is none (see the top). `now`: the time, for the tests.
 */
export async function bringPackage(name: string, blobs: BlobStore, kept: Packages, now: () => number = Date.now): Promise<Kept | null> {
  const spec = `preview/${name}`;
  const has = await kept.find(spec);
  if (has && (await blobs.head(has.hash))) return has;
  return once(
    spec,
    `the package ${name}`,
    async () => {
      if (waiting >= WAITING) throw new Error(`${WAITING} packages wait for their fetch`);
      waiting++;
      const mine = line.then(async (): Promise<Kept> => {
        const hour = now() - HOUR;
        while (fails.length && fails[0] <= hour) fails.shift();
        if (fails.length >= FAILED_HOUR) throw new Error(`${FAILED_HOUR} fetches failed in the last hour`);
        if ((await kept.since(hour)) >= NEW_HOUR) throw new Error(`${NEW_HOUR} new packages came in the last hour`);
        const bytes = await archiveOf(name).catch((e: unknown) => {
          fails.push(now());
          throw e;
        });
        const hash = await sha256Hex(bytes);
        await blobs.put(hash, bytes, bytes.length);
        await kept.keep(spec, hash, bytes.length, now());
        return { hash, size: bytes.length };
      });
      line = mine.then(
        () => void waiting--,
        () => void waiting--
      );
      return mine;
    },
    now
  );
}

/** The archive of the package `name`, for GET /erga/typst/packages/preview/<name>.tar.gz; null: there is none here. */
export async function packageBytes(platform: Pick<Platform, "blobs" | "directory">, name: string): Promise<Uint8Array | null> {
  const blobs = platform.blobs?.();
  // (No answer of the database, as before its table is there, is no package.)
  const kept = blobs ? await bringPackage(name, blobs, platform.directory.packages).catch(() => null) : null;
  return kept && blobs ? blobs.bytes(kept.hash) : null;
}
