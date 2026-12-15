// A package of Typst's registry that a paper names (server/pages/packages.ts): the server fetches its archive one
// time, from the registry only, checks it, and keeps it for every document of the instance.

import { gzipSync } from "node:zlib";
import { expect, test } from "bun:test";
import { tar } from "../../../deploy/hosts/aws/deployer/celld.ts";
import {
  ARCHIVE_MAX,
  bringPackage,
  FILES_MAX,
  packageOf,
  REGISTRY,
  FAILED_HOUR,
  NEW_HOUR,
  UNPACKED_MAX,
  wrongTar,
} from "../../../server/pages/packages.ts";
import { server, signedOut } from "../../helpers/app";
import { withFetch } from "../../helpers/world-fetch";

const enc = new TextEncoder();
/** A tar of `files` (each header at 1024 bytes after the last, for a short file); `change` makes it another. */
function tarOf(files: Record<string, string>, change?: (tar: Uint8Array) => void): Uint8Array<ArrayBuffer> {
  const out = tar(Object.fromEntries(Object.entries(files).map(([path, text]) => [path, enc.encode(text)])), 0);
  change?.(out);
  return out;
}
const gz = (...of: Parameters<typeof tarOf>) => new Uint8Array(gzipSync(tarOf(...of)));
const TOML = { "typst.toml": '[package]\nname = "mine"\n' };
const FILES = { ...TOML, "lib.typ": "#let twice(x) = 2 * x\n" };
const GOOD = gz(FILES);
/** The second file's header, with `text` at `at`. */
const second = (at: number, text: string) => (t: Uint8Array) => t.set(enc.encode(text), 1024 + at);
const at = (name: string) => `/erga/typst/packages/preview/${name}.tar.gz`;

test("a package's archive comes from the registry one time, at the registry's own address, and from the store after; a name that is not of the registry's form is a 404 with no fetch", async () => {
  const s = server();
  await withFetch(
    (_, init) => {
      expect([init?.redirect, init?.signal instanceof AbortSignal]).toEqual(["manual", true]);
      return new Response(GOOD);
    },
    async (asked) => {
      for (let i = 0; i < 2; i++) {
        const got = await s.fetch(at("mine-0.1.0"), { headers: signedOut() });
        expect([
          got.status,
          got.headers.get("content-type"),
          got.headers.get("cache-control"),
          got.headers.get("access-control-allow-origin"),
        ]).toEqual([200, "application/gzip", "public, max-age=31536000, immutable", "*"]);
        expect(new Uint8Array(await got.arrayBuffer())).toEqual(GOOD);
      }
      expect(asked).toEqual([`${REGISTRY}mine-0.1.0.tar.gz`]);
      expect(await s.dir.packages.since(0)).toBe(1);
      for (const name of [
        "Mine-0.1.0",
        "mine-0.1",
        "mine-0.1.0.1",
        "mi_ne-0.1.0",
        "mi.ne-0.1.0",
        "a/mine-0.1.0",
        "%2e%2e%2fmine-0.1.0",
        "mine-0.1.0%00",
        "-0.1.0",
      ]) {
        const got = await s.fetch(at(name), { headers: signedOut() });
        expect([name, got.status, got.headers.get("cache-control")]).toEqual([name, 404, "no-store"]);
      }
      // (Another namespace than the registry's, and a path beside it.)
      for (const path of [
        "typst/packages/local/mine-0.1.0.tar.gz",
        "typst/packages/preview/../mine-0.1.0.tar.gz",
        "typst/packages/preview/mine-0.1.0.tar.gz/x",
      ])
        expect(packageOf(path)).toBeNull();
      expect(asked.length).toBe(1);
    }
  );
});

test("a package is fetched one at a time, and two asks for one share its fetch; what is no package is not kept, with the reason in the log, and not tried again for five minutes", async () => {
  const s = server();
  const said: string[] = [],
    log = console.log;
  console.log = (line: string) => void said.push(line);
  let time = 0;
  const now = () => time;
  const bring = (name: string) => bringPackage(name, s.blobs, s.dir.packages, now);
  try {
    let go!: () => void;
    const held = new Promise<void>((done) => (go = done));
    await withFetch(
      async () => (await held, new Response(GOOD)),
      async (asked) => {
        const all = [bring("one-1.0.0"), bring("one-1.0.0"), bring("two-1.0.0")];
        await new Promise((r) => setTimeout(r));
        expect(asked).toEqual([`${REGISTRY}one-1.0.0.tar.gz`]);
        go();
        expect((await Promise.all(all)).map((k) => k?.size)).toEqual([GOOD.length, GOOD.length, GOOD.length]);
        expect(asked).toEqual([`${REGISTRY}one-1.0.0.tar.gz`, `${REGISTRY}two-1.0.0.tar.gz`]);
      }
    );
    expect(said[0]).toBe("erga: the package one-1.0.0: kept in the blob store");
    const late = (): Response => {
      throw new DOMException("no answer in time", "TimeoutError");
    };
    const cases: [string, () => Response, string][] = [
      ["late-1.0.0", late, "no answer in time"],
      ["gone-1.0.0", () => new Response("no", { status: 404 }), "the registry answered 404"],
      [
        "moved-1.0.0",
        () => new Response(null, { status: 302, headers: { Location: "https://other.example/x" } }),
        "the registry answered 302",
      ],
      ["large-1.0.0", () => new Response(new Uint8Array(ARCHIVE_MAX + 1)), `it is over ${ARCHIVE_MAX} bytes`],
      ["plain-1.0.0", () => new Response(tarOf(TOML)), "it is no gzip archive"],
      ["bomb-1.0.0", () => new Response(gzipSync(new Uint8Array(UNPACKED_MAX + 1))), `it is over ${UNPACKED_MAX} bytes unpacked`],
      ["link-1.0.0", () => new Response(gz(FILES, second(156, "2"))), 'an entry is no file and no folder ("./lib.typ")'],
      ["up-1.0.0", () => new Response(gz({ ...TOML, "a/../../lib.typ": "x" })), `an entry's path leaves the package ("./a/../../lib.typ")`],
      ["root-1.0.0", () => new Response(gz(FILES, second(0, "/etc/lib.typ\0"))), `an entry's path leaves the package ("/etc/lib.typ")`],
      ["slash-1.0.0", () => new Response(gz({ ...TOML, "a\\b.typ": "x" })), `an entry's path leaves the package ("./a\\\\b.typ")`],
      ["size-1.0.0", () => new Response(gz(FILES, second(124, "zzzzzzzzzzz"))), "an entry has no size"],
      [
        "many-1.0.0",
        () => new Response(gz({ ...TOML, ...Object.fromEntries(Array.from({ length: FILES_MAX }, (_, i) => [`f${i}.typ`, ""])) })),
        `it has over ${FILES_MAX} entries`,
      ],
      ["bare-1.0.0", () => new Response(gz({ "lib.typ": "x" })), "it has no typst.toml"],
    ];
    for (const [name, answer, why] of cases)
      await withFetch(answer, async (asked) => {
        expect(await bring(name)).toBeNull();
        time += 299_000;
        expect(await bring(name)).toBeNull();
        expect(asked.length).toBe(1);
        time += 1_000;
        expect(await bring(name)).toBeNull();
        expect(asked.length).toBe(2);
        expect(said.at(-1)).toBe(`erga: the package ${name}: not fetched (${why}): the next try is in five minutes`);
      });
    expect(await s.dir.packages.since(-1)).toBe(2);
    expect(wrongTar(tarOf({ ...TOML, "cut.typ": "x".repeat(600) }).subarray(0, 2048))).toBe("it ends in the middle of a file");
    // A package that the instance kept, whose archive the store has no more: fetched again.
    await s.dir.packages.keep("preview/lost-1.0.0", "1".repeat(64), 7, 0);
    await withFetch(
      () => new Response(GOOD),
      async (asked) => {
        expect((await bring("lost-1.0.0"))?.size).toBe(GOOD.length);
        expect(asked.length).toBe(1);
      }
    );
    // More packages than may wait in line: the ones over it are not fetched.
    let on!: () => void;
    const queue = new Promise<void>((done) => (on = done));
    await withFetch(
      async () => (await queue, new Response(GOOD)),
      async (asked) => {
        const all = Array.from({ length: 10 }, (_, i) => bring(`q${i}-1.0.0`));
        await new Promise((r) => setTimeout(r));
        on();
        expect((await Promise.all(all)).map((k) => k?.size ?? null)).toEqual([...Array(8).fill(GOOD.length), null, null]);
        expect(asked.length).toBe(8);
      }
    );
    expect(said.at(-1)).toBe("erga: the package q7-1.0.0: kept in the blob store");
    expect(said).toContain("erga: the package q9-1.0.0: not fetched (8 packages wait for their fetch): the next try is in five minutes");
  } finally {
    console.log = log;
  }
});

test("the server fetches so many new packages an hour, and so many that fail, and no more; a kept package comes all the same, and the store's size stops none", async () => {
  const s = server();
  const said: string[] = [],
    log = console.log;
  console.log = (line: string) => void said.push(line);
  // (After the other tests' times: the failed fetches are one list for the process.)
  let time = 1e12;
  const bring = (name: string) => bringPackage(name, s.blobs, s.dir.packages, () => time);
  try {
    await withFetch(
      () => new Response(GOOD),
      async (asked) => {
        // The table holds more than the store's limit was (512 MB: main stopped there), from long ago: a new package comes.
        for (let i = 0; i < NEW_HOUR - 1; i++)
          await s.dir.packages.keep(`preview/old${i}-1.0.0`, "0".repeat(64), 20_000_000, time - 2 * 3_600_000);
        expect((await bring("kept-1.0.0"))?.size).toBe(GOOD.length);
        // With it, 30 new ones in this hour: the next is not fetched; the kept one comes. An hour later, it is.
        for (let i = 0; i < NEW_HOUR - 1; i++) await s.dir.packages.keep(`preview/new${i}-1.0.0`, "0".repeat(64), 1, time);
        expect([await bring("more-1.0.0"), (await bring("kept-1.0.0"))?.size, asked.length]).toEqual([null, GOOD.length, 1]);
        expect(said.at(-1)).toBe(
          `erga: the package more-1.0.0: not fetched (${NEW_HOUR} new packages came in the last hour): the next try is in five minutes`
        );
        time += 3_600_000;
        expect([(await bring("more-1.0.0"))?.size, asked.length]).toEqual([GOOD.length, 2]);
      }
    );
    // Names that the registry lacks: each is asked there, until 60 failed in the hour. Then none is.
    await withFetch(
      () => new Response("no", { status: 404 }),
      async (asked) => {
        for (let i = 0; i <= FAILED_HOUR; i++) expect(await bring(`none${i}-1.0.0`)).toBeNull();
        expect(asked.length).toBe(FAILED_HOUR);
        expect(said.at(-1)).toBe(
          `erga: the package none${FAILED_HOUR}-1.0.0: not fetched (${FAILED_HOUR} fetches failed in the last hour): the next try is in five minutes`
        );
        expect((await bring("kept-1.0.0"))?.size).toBe(GOOD.length);
        time += 3_600_000;
        expect(await bring("none-again-1.0.0")).toBeNull();
        expect(asked.length).toBe(FAILED_HOUR + 1);
      }
    );
  } finally {
    console.log = log;
  }
});
