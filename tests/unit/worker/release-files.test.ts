// The editor's files of the releases of the last day: what a deploy puts in the database (deploy/hosts/cloudflare/
// deployer/release-files.ts), and the version that answers serves them from there (worker/release-files.ts).
//
// Pete's (2026-12-11): as cf7d0b4a rolled out on erga.dev, his page of the new release named chunk-76kp15ar.js, and the
// old version, still answering, had no such static file: "The script /_erga/chunk-76kp15ar.js didn't load".

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HAVE_SQL, KEEP_MS, releaseFileStatements } from "../../../deploy/hosts/cloudflare/deployer/release-files";
import type { Env } from "../../../worker/env";

const MIGRATION = readFileSync(join(import.meta.dir, "../../../server/migrations/0014_release_files.sql"), "utf8");
// The Worker's platform, where it serves the static files, as it runs: its templates are the build's (import.meta.glob,
// which only Vite knows), and none here.
Bun.plugin({
  name: "platform-without-vite",
  setup(build) {
    build.onLoad({ filter: /\/worker\/platform\.ts$/ }, (args) => ({
      contents: readFileSync(args.path, "utf8").replace("import.meta.glob(", "((..._: unknown[]) => ({}))("),
      loader: "ts",
    }));
  },
});
const { platform } = await import("../../../worker/platform");

const b64 = (text: string) => Buffer.from(text).toString("base64");

/** A database with the table, as D1's binding gives it to the Worker (prepare, bind, first). */
function database() {
  const db = new Database(":memory:");
  db.exec(MIGRATION);
  const run = (sql: string, ...params: (string | number)[]) => db.query(sql).run(...params);
  const binding = {
    prepare: (sql: string) => ({
      bind: (...params: string[]) => ({ first: async () => db.query(sql.replace(/\?1/g, "?")).get(...params) ?? null }),
    }),
  };
  return { db, run, binding };
}

/** A version of the Worker whose static files are `own`, on `db`. */
const version = (own: Record<string, string>, binding: unknown) =>
  ({
    ASSETS: {
      fetch: async (r: Request) =>
        new URL(r.url).pathname in own ? new Response(own[new URL(r.url).pathname]) : new Response("Not found", { status: 404 }),
    },
    DB: binding,
    NEWS: { getByName: () => ({}) },
    OWN: { getByName: () => ({}) },
  }) as unknown as Env;

const deploy = (run: (sql: string, ...p: (string | number)[]) => unknown, db: Database, files: Record<string, string>, now: number) => {
  const have = new Set((db.query(HAVE_SQL).all() as { path: string }[]).map((r) => r.path));
  for (const [sql, ...params] of releaseFileStatements(files, have, now)) {
    // (D1 refuses a statement of more than 100 parameters: SQLite here takes them.)
    expect(params.length).toBeLessThanOrEqual(100);
    run(sql, ...params);
  }
};

test("as a release rolls out, the old version answers the new release's chunk, and the new version the old one's", async () => {
  const { db, run, binding } = database();
  const OLD = { "/_erga/frame-3a2njn1k.js": "old frame", "/_erga/chunk-14207ejs.js": "old chunk" };
  const NEW = { "/_erga/frame-pmgvmjmy.js": "new frame", "/_erga/chunk-76kp15ar.js": "new chunk" };
  const b64s = (f: Record<string, string>) => Object.fromEntries(Object.entries(f).map(([p, t]) => [p, b64(t)]));
  deploy(run, db, b64s(OLD), 1000);
  // The new release's deploy, before its Worker: its files go in the database.
  deploy(run, db, b64s(NEW), 2000);
  const old = version(OLD, binding),
    next = version(NEW, binding);
  const get = async (env: Env, path: string) => {
    const r = await platform(env).assets(new Request(`https://erga.example.com${path}`));
    return `${r.status} ${r.headers.get("content-type") ?? ""} ${await r.text()}`;
  };
  expect(await get(old, "/_erga/chunk-76kp15ar.js")).toBe("200 text/javascript; charset=utf-8 new chunk");
  expect(await get(next, "/_erga/chunk-14207ejs.js")).toBe("200 text/javascript; charset=utf-8 old chunk");
  expect(await get(next, "/_erga/frame-pmgvmjmy.js")).toBe("200  new frame");
  // A file no release of the last day had is still missing; so is any other path, and a shared part (not kept).
  expect(await get(next, "/_erga/chunk-nnnnnnnn.js")).toBe("404  Not found");
  expect(await get(next, "/index.html")).toBe("404  Not found");
  run("INSERT INTO release_files (path, body, at) VALUES (?, ?, ?)", "/_erga/shared/abc/x.wasm", b64("x"), 2000);
  expect(await get(next, "/_erga/shared/abc/x.wasm")).toBe("404  Not found");
  // A database that fails (the table not made yet): the static files' miss.
  const broken = version(NEW, { prepare: () => ({ bind: () => ({ first: () => Promise.reject(new Error("no such table")) }) }) });
  expect(await get(broken, "/_erga/chunk-14207ejs.js")).toBe("404  Not found");
});

test("a deploy puts in what the table lacks, renews the rest, and a file no release of the last day had goes", () => {
  const { db, run } = database();
  const kept = () =>
    (db.query("SELECT path, at FROM release_files ORDER BY path").all() as { path: string; at: number }[]).map((r) => `${r.path}@${r.at}`);
  deploy(run, db, { "/_erga/a-1.js": b64("a"), "/_erga/b-1.js": b64("b"), "/_erga/shared/x/big.wasm": b64("w"), "/logo.png": b64("p") }, 0);
  expect(kept()).toEqual(["/_erga/a-1.js@0", "/_erga/b-1.js@0"]);
  deploy(run, db, { "/_erga/a-1.js": b64("a"), "/_erga/c-2.js": b64("c") }, KEEP_MS);
  expect(kept()).toEqual([`/_erga/a-1.js@${KEEP_MS}`, "/_erga/b-1.js@0", `/_erga/c-2.js@${KEEP_MS}`]);
  deploy(run, db, { "/_erga/c-2.js": b64("c") }, KEEP_MS + 1);
  expect(kept()).toEqual([`/_erga/a-1.js@${KEEP_MS}`, `/_erga/c-2.js@${KEEP_MS + 1}`]);
  // A file too large for a row is left out; a release of more files than one statement's parameters renews them all.
  const many = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`/_erga/m-${i}.js`, b64("m")]));
  deploy(run, db, { ...many, "/_erga/huge.js": "A".repeat(1_400_000) }, 5);
  deploy(run, db, many, 6);
  expect(db.query("SELECT COUNT(*) AS n FROM release_files WHERE at = 6").get()).toEqual({ n: 200 });
  expect(db.query("SELECT COUNT(*) AS n FROM release_files WHERE path = '/_erga/huge.js'").get()).toEqual({ n: 0 });
});
