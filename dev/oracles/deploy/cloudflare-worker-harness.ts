// Shared mock D1, Durable Object state, GitHub refs/Atom, and GHCR bundle helpers
// for dev/oracles/deploy/cloudflare-worker-deployer.ts.

import { Database } from "bun:sqlite";
import { Clock, Effect } from "effect";
import { TestClock } from "effect/testing";
import type { Release } from "../../../deploy/deployer/release-format.ts";
import { DEPLOYER_MODULE, sha256Hex } from "../../../deploy/deployer/source.ts";
import type { CloudflareSpec } from "../../../deploy/hosts/cloudflare/deployer/cloudflare.ts";
import { type D1 } from "../../../deploy/hosts/cloudflare/deployer/d1-binding.ts";
import { DeployerState } from "../../../deploy/hosts/cloudflare/deployer/store.ts";
import { seal } from "../../../deploy/hosts/cloudflare/deployer/token.ts";
import { CALLS, deployer, type Env, type IO, type State, UPLOAD_MS } from "../../../deploy/hosts/cloudflare/deployer/worker.ts";

export const ACC = "a".repeat(32);
export const WORKER = "erga-example";
export const DB_ID = "db-1111";
export const KEY = Buffer.from("0123456789abcdef0123456789abcdef").toString("base64");
export const SHA1 = "1".repeat(40);
export const SHA2 = "2".repeat(40);
export const VER1 = SHA1.slice(0, 12);
export const VER2 = SHA2.slice(0, 12);

export function makeD1(db: Database): D1 {
  const prep = (sql: string, vals: unknown[] = []) => ({
    bind: (...next: unknown[]) => prep(sql, next),
    all: async () => ({ results: db.query(sql).all(...(vals as (string | number | null)[])) as Record<string, unknown>[] }),
    run: async () => {
      db.query(sql).run(...(vals as (string | number | null)[]));
      return {};
    },
  });
  return {
    prepare: (sql: string) => prep(sql),
    batch: async (stmts) => {
      const out = [];
      for (const s of stmts) out.push(await s.all());
      return out;
    },
  };
}

export function makeDb(opts: {
  spec?: unknown;
  control?: { auto?: number; auto_mode?: string; ask?: string | null; ask_by?: string | null; ask_at?: number | null };
  existingJobs?: Array<{ kind: string; sha: string | null; state: string; alive: number }>;
}): Database {
  const db = new Database(":memory:");
  db.run(`
    CREATE TABLE deploy_spec (id INTEGER PRIMARY KEY CHECK (id = 1), spec TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE deploy_control (id INTEGER PRIMARY KEY CHECK (id = 1), auto INTEGER NOT NULL DEFAULT 0, ask TEXT, ask_by TEXT, ask_at INTEGER, looked INTEGER, head TEXT, error TEXT, commits TEXT NOT NULL DEFAULT '[]', auto_mode TEXT NOT NULL DEFAULT 'commits', latest_release TEXT);
    CREATE TABLE deploy_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, command TEXT NOT NULL, source TEXT NOT NULL, sha TEXT, started INTEGER NOT NULL, alive INTEGER NOT NULL, state TEXT NOT NULL, log TEXT NOT NULL DEFAULT '');
    CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE);
  `);
  if (opts.spec !== undefined) {
    db.query("INSERT INTO deploy_spec (id, spec, at) VALUES (1, ?, 1)").run(JSON.stringify(opts.spec));
  }
  if (opts.control) {
    db.query("INSERT INTO deploy_control (id, auto, auto_mode, ask, ask_by, ask_at) VALUES (1, ?, ?, ?, ?, ?)").run(
      opts.control.auto ?? 0,
      opts.control.auto_mode ?? "commits",
      opts.control.ask ?? null,
      opts.control.ask_by ?? null,
      opts.control.ask_at ?? null
    );
  }
  for (const j of opts.existingJobs ?? []) {
    db.query(
      "INSERT INTO deploy_jobs (kind, command, source, sha, started, alive, state) VALUES (?, 'cmd', 'auto-deploy', ?, 1000, ?, ?)"
    ).run(j.kind, j.sha, j.alive, j.state);
  }
  return db;
}

export function validSpec() {
  return {
    repo: "github.com/example/erga",
    branch: "main",
    target: {
      kind: "cloudflare",
      account: ACC,
      worker: WORKER,
      database: "erga-example",
      app: { kind: "domain", zoneName: "example.com", hostname: "erga.example.com" },
      pages: { kind: "zone", zoneName: "pages.example.com" },
    },
    settings: { SITE_NAME: "Demo" },
    secrets: ["SESSION_SECRET"],
  };
}

export function makeStateDO(initial: Record<string, unknown> = {}) {
  const mem = new Map<string, unknown>(Object.entries(initial));
  const doObj = new DeployerState({
    storage: {
      get: async <T>(k: string) => mem.get(k) as T | undefined,
      put: async (k: string, v: unknown) => {
        mem.set(k, v);
      },
    },
  });
  return {
    mem,
    binding: {
      idFromName: (n: string) => n,
      get: () => ({ fetch: (url: string, init?: RequestInit) => doObj.fetch(new Request(url, init)) }),
    },
  };
}

export async function makeBundle(
  sha: string,
  opts: {
    withSelf?: boolean;
    withHeaders?: boolean;
    migration?: string;
    migrationSql?: string;
    large?: { path: string; source: string; sha256: string; size: number }[];
    badVersion?: string;
    missingModule?: boolean;
    unknownBinding?: boolean;
  } = {}
) {
  const appB64 = Buffer.from("console.log(1)").toString("base64");
  const files: Record<string, string> = {
    "assets/app.js": appB64,
    "assets/a1.txt": Buffer.from("a").toString("base64"),
    "assets/a2.txt": Buffer.from("ab").toString("base64"),
    "assets/a3.txt": Buffer.from("abc").toString("base64"),
  };
  const assets = ["app.js", "a1.txt", "a2.txt", "a3.txt"];
  if (opts.withHeaders !== false) {
    files["assets/_headers"] = Buffer.from("/*\n  X-Test: 1\n").toString("base64");
    assets.push("_headers");
  }
  if (!opts.missingModule) files["bundle/index.js"] = Buffer.from("export default {}").toString("base64");
  const migrations: string[] = [];
  if (opts.migration) {
    files[`migrations/${opts.migration}`] = Buffer.from(opts.migrationSql ?? "CREATE TABLE m_test (id INT);").toString("base64");
    migrations.push(opts.migration);
  }
  if (opts.withSelf) {
    files[DEPLOYER_MODULE] = Buffer.from("export default {}").toString("base64");
  }
  const index = {
    version: opts.badVersion ?? sha.slice(0, 12),
    built: "2026-12-01T00:00:00Z",
    worker: {
      name: "erga",
      compatibilityDate: "2026-11-01",
      env: opts.unknownBinding ? { DB: { type: "d1" }, MY_KV: { type: "kv_namespace" } } : { DB: { type: "d1" } },
    },
    mainModule: "index.js",
    modules: ["index.js"],
    assets,
    migrations,
    ...(opts.large ? { large: opts.large } : {}),
  };
  const bytes = new TextEncoder().encode(JSON.stringify({ index, files }));
  const digest = `sha256:${await sha256Hex(bytes)}`;
  const appHash = (await sha256Hex(new TextEncoder().encode(`${appB64}js`))).slice(0, 32);
  return { bytes, digest, size: bytes.byteLength, appHash };
}

export function makeRefsBody(headSha: string, tag?: { name: string; sha: string }): string {
  const pkt = (s: string) => `${(s.length + 4).toString(16).padStart(4, "0")}${s}`;
  return `${pkt("# service=git-upload-pack\n")}0000${pkt(`${headSha} refs/heads/main\0symref=HEAD:refs/heads/main\n`)}${tag ? pkt(`${tag.sha} refs/tags/${tag.name}\n`) : ""}0000`;
}

export function makeCommitsAtom(shas: string[]): string {
  return `<feed>${shas
    .map(
      (s, i) =>
        `<entry><id>tag:github.com,2008:Grit::Commit/${s}</id><title>Commit ${i}</title><updated>2026-12-01T00:0${i}:00Z</updated></entry>`
    )
    .join("")}</feed>`;
}

export function makeJwt(claims: Record<string, unknown>): string {
  const b64u = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  return `${b64u({ alg: "HS256" })}.${b64u(claims)}.sig`;
}

export function makeStepsRelease(over: Partial<Release> = {}): Release {
  return {
    version: "aaaaaaaaaaaa",
    built: "2026-12-01T00:00:00Z",
    worker: {
      name: "erga",
      compatibilityDate: "2026-11-01",
      env: {
        DB: { type: "d1" },
        FILES: { type: "r2" },
        DO: { type: "durable-object", exportName: "DocumentObject" },
      },
    },
    mainModule: "index.js",
    modules: { "index.js": new TextEncoder().encode("export default {}") },
    assets: { "/index.html": new TextEncoder().encode("<h1>hi</h1>"), "/app.js": new TextEncoder().encode("1") },
    migrations: { "0001_init.sql": "CREATE TABLE t (x INT);" },
    ...over,
  };
}

export function makeStepsSpec(): CloudflareSpec {
  return {
    target: {
      kind: "cloudflare",
      account: ACC,
      worker: WORKER,
      database: WORKER,
      app: { kind: "domain", zoneName: "example.com", hostname: "erga.example.com" },
      pages: { kind: "zone", zoneName: "pages.example.com", domain: "p.pages.example.com" },
    },
    settings: { PUBLIC: "1" },
  };
}

export async function runWithTestClock<A, E>(eff: Effect.Effect<A, E>, startMs: number, stepMs = 1_000, maxSteps = 260) {
  return Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(startMs);
      const fib = yield* Effect.forkChild(Effect.result(eff));
      for (let i = 0; i < maxSteps && !fib.pollUnsafe(); i++) {
        yield* Effect.promise(() => new Promise((r) => setImmediate(r)));
        if (fib.pollUnsafe()) break;
        yield* TestClock.adjust(`${stepMs} millis`);
      }
      const exit = fib.pollUnsafe();
      if (!exit) throw new Error("runWithTestClock exceeded maxSteps");
      const result = yield* exit;
      const endMs = yield* Clock.currentTimeMillis;
      return { result, elapsedMs: endMs - startMs };
    }).pipe(Effect.provide(TestClock.layer()))
  );
}

export interface SubCaseConfig {
  state?: State;
  control?: { auto?: number; auto_mode?: string; ask?: string | null; ask_by?: string | null; ask_at?: number | null };
  existingJobs?: Array<{ kind: string; sha: string | null; state: string; alive: number }>;
  subBundle?: Awaited<ReturnType<typeof makeBundle>>;
  manifestMode?: "ok" | "404" | "refused" | "no-token";
  /** The registry has the head's release only this long after the run starts (GitHub still builds it). */
  releaseAfterMs?: number;
  blob404?: boolean;
  refsStatus?: number;
  /** How many of the first asks for the refs GitHub refuses with refsStatus; the rest answer. Default: all. */
  refsRefused?: number;
  refsEmpty?: boolean;
  badFeed?: boolean;
  sessionMode?: "empty" | "no-jwt" | "unknown-hash" | "no-done" | "too-many";
  headOk?: boolean;
  healthOk?: boolean;
  healthJson?: unknown;
  rollbackFail?: boolean;
  cfHttp200False?: boolean;
  noToken?: boolean;
}

export async function runWorkerSubCase(
  base: ReturnType<typeof validSpec>,
  defaultBundle: Awaited<ReturnType<typeof makeBundle>>,
  now: number,
  cfg: SubCaseConfig
) {
  const sealedTok = cfg.noToken ? undefined : await seal(KEY, "cf-secret-token");
  const subDb = makeDb({
    spec: base,
    control: cfg.control ?? { auto: 1, auto_mode: "commits" },
    existingJobs: cfg.existingJobs,
  });
  const subDo = makeStateDO({ ...(sealedTok ? { token: sealedTok } : {}), ...(cfg.state ? { state: cfg.state } : {}) });
  const b = cfg.subBundle ?? defaultBundle;
  let subNow = now;
  const subLogs: string[] = [];
  const prevLog = console.log;
  console.log = (...a: unknown[]) => subLogs.push(a.map(String).join(" "));
  try {
    const subFetch: IO["fetch"] = async (url, init) => {
      if (url.includes("/info/refs?service=git-upload-pack")) {
        if (cfg.refsStatus && (cfg.refsRefused == null || cfg.refsRefused-- > 0)) return new Response("err", { status: cfg.refsStatus });
        if (cfg.refsEmpty) return new Response("0000", { status: 200 });
        return new Response(makeRefsBody(SHA2), { status: 200 });
      }
      if (url.includes("/commits/main.atom")) {
        return new Response(cfg.badFeed ? "<entry>broken</entry>" : makeCommitsAtom([SHA2, SHA1]), { status: 200 });
      }
      if (url.includes("ghcr.io/token")) {
        return Response.json(cfg.manifestMode == "no-token" ? {} : { token: "reg-tok" });
      }
      if (url.includes("/manifests/")) {
        if (cfg.manifestMode == "404" || subNow - now < (cfg.releaseAfterMs ?? 0)) return new Response("no", { status: 404 });
        if (cfg.manifestMode == "refused") return Response.json({ layers: [] });
        return Response.json({
          layers: [{ mediaType: "application/vnd.erga.release.v1+json", digest: b.digest, size: b.size }],
        });
      }
      if (url.includes("/blobs/")) {
        if (cfg.blob404) return new Response("no", { status: 404 });
        return new Response(b.bytes, { status: 200 });
      }
      if (url.includes("/deployments") && (init?.method ?? "GET") == "GET") {
        if (cfg.cfHttp200False) return Response.json({ success: false, errors: [{ code: 7, message: "cf-logical-err" }] }, { status: 200 });
        return Response.json({
          success: true,
          result: {
            deployments: [
              { created_on: "2026-11-01T00:00:00Z", versions: [{ version_id: "v-prev-1", percentage: 100 }] },
              { created_on: "2026-12-01T00:00:00Z", versions: [{ version_id: "v-cur", percentage: 100 }] },
            ],
          },
        });
      }
      if (url.includes("/versions/v-prev-1")) {
        return Response.json({
          success: true,
          result: { resources: { bindings: [{ name: "ERGA_VERSION", text: VER1 }] } },
        });
      }
      if (url.includes("/deployments?force=true") && init?.method == "POST") {
        if (cfg.rollbackFail) return Response.json({ success: false, errors: [{ code: 9, message: "rb-err" }] }, { status: 500 });
        return Response.json({ success: true, result: { id: "d-rb" } });
      }
      if (url.includes("/assets-upload-session")) {
        if (cfg.sessionMode == "no-jwt") return Response.json({ success: true, result: {} });
        if (cfg.sessionMode == "unknown-hash") return Response.json({ success: true, result: { jwt: "tok", buckets: [["deadbeef"]] } });
        if (cfg.sessionMode == "no-done") return Response.json({ success: true, result: { jwt: "tok", buckets: [[b.appHash]] } });
        if (cfg.sessionMode == "too-many")
          return Response.json({
            success: true,
            result: { jwt: "tok", buckets: Array.from({ length: CALLS }, () => [b.appHash]) },
          });
        return Response.json({ success: true, result: { jwt: "done-jwt", buckets: [] } });
      }
      if (url.includes("/assets/upload")) {
        return Response.json({ success: true, result: {} });
      }
      if (url.endsWith(`/scripts/${WORKER}`) && init?.method == "PUT") {
        return Response.json({ success: true, result: {} });
      }
      if (url.endsWith("/api/health")) {
        if (cfg.healthJson !== undefined) return Response.json(cfg.healthJson);
        return Response.json(
          cfg.healthOk
            ? { ok: true, version: VER2, checks: { db: { ok: true } } }
            : { ok: false, version: VER1, checks: { db: { ok: false } } }
        );
      }
      return new Response("404", { status: 404 });
    };
    const subEnv: Env = {
      KEY,
      ACCOUNT: ACC,
      WORKER,
      DATABASE: DB_ID,
      DB: makeD1(subDb),
      STATE: subDo.binding,
      INSTANCE: {
        fetch: async (_u, init) => {
          if (init?.method == "HEAD") return new Response(null, { status: cfg.headOk ? 200 : 404 });
          return Response.json({ ok: !!cfg.healthOk, version: VER1, checks: {} });
        },
      },
    };
    const dw = deployer({
      fetch: subFetch,
      now: () => subNow,
      sleep: async (ms) => {
        subNow += ms;
      },
      version: VER1,
    });
    await dw.scheduled({}, subEnv);
    const jobRow = subDb.query("SELECT state, log FROM deploy_jobs ORDER BY id DESC LIMIT 1").get() as {
      state: string;
      log: string;
    } | null;
    return { line: subLogs[0] ?? "", jobRow, waitedMs: subNow - now };
  } finally {
    console.log = prevLog;
    subDb.close();
  }
}

export async function runUploadRetryMatrix(
  base: ReturnType<typeof validSpec>,
  bundle: Awaited<ReturnType<typeof makeBundle>>,
  now: number
): Promise<boolean> {
  const runCase = async (opts: {
    auto?: boolean;
    state?: State;
    putFailures: Array<() => Response | Promise<Response>>;
    healthAfterPut?: "stale" | "ok" | "bad-new" | "bad-net";
    alwaysStale?: boolean;
    blobFailFirst?: "timeout" | "404";
    ticks: number;
  }) => {
    const sealedTok = await seal(KEY, "cf-secret-token");
    const db = makeDb({
      spec: base,
      control: opts.auto === false ? { auto: 0, ask: `deploy ${SHA2}`, ask_by: "ada", ask_at: now } : { auto: 1, auto_mode: "commits" },
    });
    const doStore = makeStateDO({ token: sealedTok, ...(opts.state ? { state: opts.state } : {}) });
    let curNow = now;
    let putCount = 0;
    let healthAfterPutCalls = 0;
    let rolledBackTo = "";
    let lastUpload = "";
    let putTimeoutMs = 0;
    let otherTimeoutMs = 0;
    let blobCalls = 0;
    const origTimeout = AbortSignal.timeout;
    let lastSignalMs = 0;
    AbortSignal.timeout = ((ms: number) => {
      lastSignalMs = ms;
      return origTimeout(ms);
    }) as typeof AbortSignal.timeout;

    const lines: string[] = [];
    const prevLog = console.log;
    console.log = (...a: unknown[]) => lines.push(a.map(String).join(" "));
    try {
      const mockFetch: IO["fetch"] = async (url, init) => {
        if (url.includes("/info/refs")) {
          otherTimeoutMs = lastSignalMs;
          return new Response(makeRefsBody(SHA2), { status: 200 });
        }
        if (url.includes("/commits/main.atom")) return new Response(makeCommitsAtom([SHA2, SHA1]), { status: 200 });
        if (url.includes("ghcr.io/token")) return Response.json({ token: "reg-tok" });
        if (url.includes("/manifests/"))
          return Response.json({
            layers: [{ mediaType: "application/vnd.erga.release.v1+json", digest: bundle.digest, size: bundle.size }],
          });
        if (url.includes("/blobs/")) {
          if (opts.blobFailFirst && ++blobCalls == 1) {
            if (opts.blobFailFirst == "404") return new Response("no", { status: 404 });
            throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
          }
          return new Response(bundle.bytes, { status: 200 });
        }
        if (url.includes("/deployments") && (init?.method ?? "GET") == "GET")
          return Response.json({
            success: true,
            result: { deployments: [{ created_on: "2026-12-01T00:00:00Z", versions: [{ version_id: "v-cur", percentage: 100 }] }] },
          });
        if (url.includes("/deployments?force=true") && init?.method == "POST") {
          const b = JSON.parse(String(init.body ?? "{}")) as { versions?: Array<{ version_id: string }> };
          rolledBackTo = b.versions?.[0]?.version_id ?? "";
          return Response.json({ success: true, result: { id: "d-rb" } });
        }
        if (url.includes("/assets-upload-session")) return Response.json({ success: true, result: { jwt: "done-jwt", buckets: [] } });
        if (url.endsWith(`/scripts/${WORKER}`) && init?.method == "PUT") {
          putTimeoutMs = lastSignalMs;
          const fd = init.body as FormData;
          const meta = JSON.parse(String(fd.get("metadata"))) as { bindings?: Array<{ name: string; text?: string }> };
          lastUpload = meta.bindings?.find((b) => b.name == "ERGA_UPLOAD")?.text ?? "";
          const fail = opts.putFailures[putCount++];
          if (fail) return await fail();
          return Response.json({ success: true, result: {} });
        }
        if (url.endsWith("/api/health")) {
          if (putCount > 0) healthAfterPutCalls++;
          if (opts.alwaysStale || putCount == 0)
            return Response.json({ ok: true, version: VER1, upload: `${VER1}-0`, checks: { db: { ok: true } } });
          if (putCount <= opts.putFailures.length) {
            if (opts.healthAfterPut == "ok")
              return Response.json({ ok: true, version: VER2, upload: lastUpload, checks: { db: { ok: true } } });
            if (opts.healthAfterPut == "bad-new")
              return Response.json({ ok: false, version: VER2, upload: lastUpload, checks: { db: { ok: false, error: "bad" } } });
            if (opts.healthAfterPut == "bad-net") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
            return Response.json({ ok: true, version: VER1, upload: `${VER1}-0`, checks: { db: { ok: true } } });
          }
          return Response.json({ ok: true, version: VER2, upload: lastUpload, checks: { db: { ok: true } } });
        }
        return new Response("404", { status: 404 });
      };
      const env: Env = {
        KEY,
        ACCOUNT: ACC,
        WORKER,
        DATABASE: DB_ID,
        DB: makeD1(db),
        STATE: doStore.binding,
        INSTANCE: { fetch: async () => new Response("no", { status: 500 }) },
      };
      const w = deployer({
        fetch: mockFetch,
        now: () => curNow,
        sleep: async (ms) => {
          curNow += ms;
        },
        version: VER1,
      });
      for (let i = 0; i < opts.ticks; i++) {
        curNow += 60_000;
        await w.scheduled({}, env);
      }
      const jobs = db.query("SELECT state, log FROM deploy_jobs ORDER BY id ASC").all() as Array<{ state: string; log: string }>;
      return {
        lines,
        state: doStore.mem.get("state") as State | undefined,
        jobs,
        healthAfterPutCalls,
        rolledBackTo,
        putTimeoutMs,
        otherTimeoutMs,
      };
    } finally {
      AbortSignal.timeout = origTimeout;
      console.log = prevLog;
      db.close();
    }
  };

  const timeoutErr = () => {
    throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  };
  const cfErr = (status: number) => () =>
    Response.json({ success: false, errors: [{ code: status, message: `err-${status}` }] }, { status });

  const r1 = await runCase({ putFailures: [timeoutErr], ticks: 2 });
  const r2 = await runCase({ putFailures: [timeoutErr, timeoutErr, timeoutErr], ticks: 4 });
  const r3 = await runCase({ putFailures: [cfErr(502), cfErr(429)], ticks: 3 });
  const r3b = await runCase({ putFailures: [cfErr(408)], ticks: 2 });
  const r4 = await runCase({ putFailures: [cfErr(400)], ticks: 2 });
  const r5a = await runCase({ putFailures: [timeoutErr], healthAfterPut: "ok", ticks: 1 });
  const r5b = await runCase({ putFailures: [timeoutErr], healthAfterPut: "bad-new", ticks: 2 });
  const r5c = await runCase({ putFailures: [timeoutErr], healthAfterPut: "bad-net", ticks: 2 });
  const r6 = await runCase({ putFailures: [], blobFailFirst: "timeout", ticks: 2 });
  const r7 = await runCase({ auto: false, state: { tried: { sha: SHA2, n: 1, ok: false } }, putFailures: [timeoutErr], ticks: 1 });
  const r7b = await runCase({ auto: false, putFailures: [timeoutErr], ticks: 1 });
  const r7c = await runCase({
    auto: false,
    state: { tried: { sha: SHA2, n: 1, ok: false } },
    putFailures: [],
    blobFailFirst: "timeout",
    ticks: 1,
  });
  const r8 = await runCase({ state: { tried: { sha: SHA2, n: 2, ok: false } }, putFailures: [], alwaysStale: true, ticks: 1 });
  const r9 = await runCase({ putFailures: [], blobFailFirst: "404", ticks: 1 });

  return (
    r1.putTimeoutMs == UPLOAD_MS &&
    r1.otherTimeoutMs == 20_000 &&
    r1.lines[0].includes("Upload the Worker: The operation was aborted due to timeout It will try again on the next run.") &&
    r1.lines[1].includes("Its deploy is done.") &&
    r1.jobs.length == 2 &&
    r2.lines[0].includes("It will try again on the next run.") &&
    r2.lines[1].includes("It will try again on the next run.") &&
    !r2.lines[2].includes("It will try again") &&
    r2.lines[3].includes("waits for a new commit") &&
    r2.state?.tried?.n == 3 &&
    r2.jobs.length == 3 &&
    r3.lines[0].includes("It will try again on the next run.") &&
    r3.lines[1].includes("It will try again on the next run.") &&
    r3.lines[2].includes("Its deploy is done.") &&
    r3b.lines[0].includes("It will try again on the next run.") &&
    r3b.lines[1].includes("It will try again on the next run.") == false &&
    r3b.lines[1].includes("Its deploy is done.") &&
    r4.healthAfterPutCalls == 0 &&
    !r4.lines[0].includes("It will try again") &&
    r4.lines[1].includes("waits for a new commit") &&
    r5a.lines[0].includes("Its deploy is done.") &&
    r5a.jobs[0].log.includes(`but ${VER2} answers`) &&
    r5b.rolledBackTo == "v-cur" &&
    !r5b.lines[0].includes("It will try again") &&
    r5b.lines[1].includes("waits for a new commit") &&
    r5c.lines[0].includes("It will try again on the next run.") &&
    r5c.lines[1].includes("Its deploy is done.") &&
    r6.lines[0].includes("It will try again on the next run.") &&
    r6.lines[1].includes("Its deploy is done.") &&
    !r7.lines[0].includes("It will try again") &&
    r7.state?.tried?.n == 3 &&
    !r7b.lines[0].includes("It will try again") &&
    !r7c.lines[0].includes("It will try again") &&
    !r8.lines[0].includes("It will try once more.") &&
    r8.state?.tried?.n == 3 &&
    !r9.lines[0].includes("It will try again")
  );
}
