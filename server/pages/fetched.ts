// A typeface that no build holds (shared/fetched.ts), brought into the instance's blob store the first time someone
// asks for it: from its pinned address, checked against its size and its sha-256, and kept for every document after.
//
// Anyone can ask for a typeface's address. So: only a file of the list is fetched (the caller found it there, by its
// sha-256, and nothing of the request goes into the address); one fetch of a file at a time, and who asks meanwhile
// waits for that one; after a failure the file is not tried again for five minutes; a fetch has 90 seconds, and reads
// no more than the file's size. Each fetch says how it ended in one line of the log.
// Trap: this state is one isolate's. Two isolates may each fetch a file one time: the store takes the same bytes twice.

import { exactly } from "../../document/api/uploads.ts";
import type { BlobStore } from "../../document/store/blobs.ts";
import { sha256Hex } from "../../shared/bytes.ts";

const AGAIN_MS = 5 * 60_000,
  WAIT_MS = 90_000;
const coming = new Map<string, Promise<unknown>>(),
  failed = new Map<string, number>();

/**
 * What `get` brings for `key`, by one `get` at a time: who asks meanwhile waits for that one. A `get` that fails gives
 * null, and so does every ask of the five minutes after it. One line of the log says how it ended, of `what`. `now`:
 * the time, for the tests. (Also for a package of Typst's registry: packages.ts.)
 */
export function once<A>(key: string, what: string, get: () => Promise<A>, now: () => number = Date.now): Promise<A | null> {
  if (now() - (failed.get(key) ?? Number.NEGATIVE_INFINITY) < AGAIN_MS) return Promise.resolve(null);
  let job = coming.get(key) as Promise<A | null> | undefined;
  if (!job) {
    job = get()
      .then(
        (a) => [a, "kept in the blob store"] as const,
        (e: unknown) => {
          // (Anyone can name a package: the list of failures stays short.)
          if (failed.size >= 1000) failed.delete(failed.keys().next().value!);
          failed.set(key, now());
          return [null, `not fetched (${e instanceof Error ? e.message : String(e)}): the next try is in five minutes`] as const;
        }
      )
      .then(([a, said]) => {
        coming.delete(key);
        console.log(`erga: ${what}: ${said}`);
        return a;
      });
    coming.set(key, job);
  }
  return job;
}

/** The bytes at `from`: exactly `size` of them, with that sha-256. Fails with the reason. */
async function bytesAt({ from, size, sha256 }: { from: string; size: number; sha256: string }): Promise<Uint8Array> {
  const r = await fetch(from, { signal: AbortSignal.timeout(WAIT_MS) });
  if (!r.ok) {
    await r.body?.cancel();
    throw new Error(`its address answered ${r.status}`);
  }
  const bytes = await exactly(r.body, size);
  if (!bytes) throw new Error(`what came is not ${size} bytes`);
  if ((await sha256Hex(bytes)) != sha256) throw new Error("the bytes are not those that the list names");
  return bytes;
}

/**
 * Brings the typeface `part` of the list into `blobs`, if no fetch of it failed in the last five minutes: whether the
 * store has it now. `now`: the time, for the tests.
 */
export const bring = (part: { sha256: string; size: number; from: string }, blobs: BlobStore, now?: () => number): Promise<boolean> =>
  once(
    part.sha256,
    `the typeface ${part.from.split("/").pop()} (${part.size} bytes)`,
    () => bytesAt(part).then((bytes) => blobs.put(part.sha256, bytes, part.size).then(() => true)),
    now
  ).then(Boolean);
