// The server's settings (server/directory/settings.ts, ServerConfig) across requests in the Workers runtime on this
// machine (Miniflare): a request that asks while another request's read is on its way reads for itself, since a Worker
// refuses a promise that another request made (the 500 of POST /api/tools/read on 12-15, "This promise was created by
// a request that has since ended"); the callers of one request share its read; and its rows serve the next request.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

const ROOT = join(import.meta.dir, "../../..");
let runtime: Miniflare;

// The Worker: one ServerConfig for its isolate, as worker/d1.ts keeps one, over a D1 whose settings read is slow (real
// work in the database, no timer), so that a read is still on its way when the request that started it has answered.
const ENTRY = `
import { ServerConfig } from "${ROOT}/server/directory/settings.ts";
import { tallied, thisRequest } from "${ROOT}/worker/timing.ts";
let config, reads = 0;
const SLOW = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 2000000) SELECT count(*) AS n FROM c";
const sqlOf = (db) => ({
  all: async (q, ...p) => {
    reads++;
    await db.prepare(SLOW).first();
    return (await db.prepare(q).bind(...p).all()).results;
  },
});
export default {
  async fetch(request, env) {
    config ??= new ServerConfig(sqlOf(env.DB), {}, { request: thisRequest });
    const path = new URL(request.url).pathname;
    const { value } = await tallied(async () => {
      if (path == "/start") return void config.get("public_sharing").catch(() => {}), "started";
      if (path == "/write") {
        // A read on its way, then a write (forget): the request's later callers read again, and share that read.
        config.forget();
        const before = reads;
        const first = config.get("public_sharing");
        config.forget();
        const values = await Promise.all([config.get("public_sharing"), config.get("templates_off")]);
        await first;
        return JSON.stringify({ values, reads: reads - before });
      }
      const before = reads;
      const values = await Promise.all([config.get("public_sharing"), config.get("templates_off")]);
      return JSON.stringify({ values, reads: reads - before });
    });
    return new Response(value);
  },
};
`;

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "erga-settings-worker-"));
  writeFileSync(join(dir, "entry.js"), ENTRY);
  const built = await Bun.build({
    entrypoints: [join(dir, "entry.js")],
    target: "browser",
    format: "esm",
    external: ["node:*", "cloudflare:*"],
  });
  if (!built.success) throw new Error(built.logs.join("\n"));
  runtime = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: await built.outputs[0].text(),
      compatibilityDate: "2026-09-01",
      compatibilityFlags: ["nodejs_compat"],
      d1Databases: ["DB"],
      // (No request's cf facts: Miniflare would fetch them from Cloudflare.)
      cf: false,
    })
  );
  const db = await runtime.getD1Database("DB");
  await db.exec(
    "CREATE TABLE server_config (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated INTEGER NOT NULL, updated_by TEXT, updated_via TEXT)"
  );
  await db.exec(
    "CREATE TABLE server_config_versions (n INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, by TEXT NOT NULL, changes TEXT NOT NULL, via TEXT)"
  );
  await db.prepare("INSERT INTO server_config (key, value, updated) VALUES ('public_sharing', 'false', 0)").run();
}, 120_000);
afterAll(() => runtime?.dispose());

const ask = async (path: string) => {
  const r = await runtime.dispatchFetch(`http://erga.test${path}`);
  return { status: r.status, text: await r.text() };
};

test("a request reads the settings for itself while another request's read is on its way; one request's callers share a read; the rows serve the next; after a write a request reads again", async () => {
  // The first request has answered, its read still on its way: the second reads its own, and both its callers share it.
  expect(await ask("/start")).toEqual({ status: 200, text: "started" });
  expect(await ask("/read")).toEqual({ status: 200, text: JSON.stringify({ values: [false, []], reads: 1 }) });
  // The rows (not a promise, which this request could not take) serve the next request: no read.
  expect(await ask("/read")).toEqual({ status: 200, text: JSON.stringify({ values: [false, []], reads: 0 }) });
  // A write while the request's read is on its way: its later callers don't take that read, but one of their own.
  expect(await ask("/write")).toEqual({ status: 200, text: JSON.stringify({ values: [false, []], reads: 2 }) });
}, 20_000);
