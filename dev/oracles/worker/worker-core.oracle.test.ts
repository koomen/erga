// Oracles for the worker's timing, sandbox and D1:
//   1. `worker.core.timing-and-sandbox`: Server-Timing tally/isolation/error-accounting, slowQueryLine
//      formatting & truncation (`worker/timing.ts`), and Worker Loader sandbox isolation, hashing,
//      error forwarding, and timeout (`worker/sandbox.ts`).
//   2. `worker.core.d1-directory-and-grants`: sqlOn counting + slow-query logging + batch aggregation,
//      secretsKey resolution, directoryOf memoization/locks/callbacks/news/fallback, and grantsOf
//      revocation eviction (`worker/d1.ts`).

import { Arbitrary, Schema } from "effect";
import { SANDBOX_MAIN } from "../../../document/api/page-api.ts";
import type { Directory } from "../../../server/directory/index.ts";
import type { Grants } from "../../../server/identity/index.ts";
import { sha256Hex } from "../../../shared/bytes.ts";
import { counted, SLOW_QUERY_MS, slowQueryLine, tallied } from "../../../worker/timing.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { installDocumentObjectMock, makeFakeD1, workerMod } from "./worker-harness.ts";

installDocumentObjectMock();

type SandboxMod = {
  sandboxOf: (
    loader:
      | {
          get: (
            key: string,
            factory: () => {
              compatibilityDate: string;
              mainModule: string;
              modules: Record<string, string>;
              globalOutbound: null;
            }
          ) => { getEntrypoint: () => { fetch: (url: string, init: RequestInit) => Promise<Response> } };
        }
      | undefined
  ) => (code: string, call: unknown) => Promise<unknown>;
};

type D1Mod = {
  sqlOn: (db: unknown) => {
    all: <T>(q: string, ...p: (string | number | null)[]) => Promise<T[]>;
    run: (q: string, ...p: (string | number | null)[]) => Promise<void>;
    batch: (stmts: [string, ...(string | number | null)[]][]) => Promise<void>;
  };
  secretsKey: (env: Record<string, unknown>) => string | null;
  directoryOf: (env: Record<string, unknown>) => Directory;
  grantsOf: (env: Record<string, unknown>) => Grants;
};

let sandboxMod: SandboxMod | null = null;
let d1Mod: D1Mod | null = null;

const loadSandbox = async () => (sandboxMod ??= (await import(workerMod("sandbox.ts"))) as SandboxMod);
const loadD1 = async () => (d1Mod ??= (await import(workerMod("d1.ts"))) as D1Mod);

// ============================================================================
// Oracle 1: Timing & Sandbox (worker/timing.ts, worker/sandbox.ts)
// ============================================================================

const TimingSandboxSchema = Schema.Struct({
  dbCount: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })),
  docCount: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })),
  slowMs: Schema.Literals([0, 499, 500, 1250]),
  sqlDur: Schema.Literals([-1, 0, 12.34, 98.76]),
  attempts: Schema.Literals([0, 1, 2, 4]),
  sandboxMode: Schema.Literals(["ok", "err-msg", "err-default", "missing-loader", "timeout"]),
});
type TimingSandboxCase = typeof TimingSandboxSchema.Type;

interface TimingSandboxObs {
  constSlowMsExact: boolean;
  tallyFormatAndIsolationOk: boolean;
  countedOutsideAndThrowOk: boolean;
  slowLineExact: boolean;
  slowLineTruncates200: boolean;
  sandboxBehaviorExact: boolean;
}

async function runTimingAndSandbox(c: TimingSandboxCase): Promise<TimingSandboxObs> {
  const constSlowMsExact = SLOW_QUERY_MS === 500;

  // 1. tallied + counted with deterministic Date.now progression
  let fakeNow = 1000;
  const origNow = Date.now;
  Date.now = () => fakeNow;
  let tallyFormatAndIsolationOk = false;
  let countedOutsideAndThrowOk = false;
  try {
    const res = await tallied(async () => {
      for (let i = 0; i < c.dbCount; i++) {
        await counted("db", async () => {
          fakeNow += 10;
          return i;
        });
      }
      for (let i = 0; i < c.docCount; i++) {
        await counted("doc", async () => {
          fakeNow += 7;
          return i;
        });
      }
      return "done";
    });
    const expectedTiming = [
      ...(c.dbCount ? [`db;desc="${c.dbCount} quer${c.dbCount == 1 ? "y" : "ies"}";dur=${c.dbCount * 10}`] : []),
      ...(c.docCount ? [`doc;desc="${c.docCount} call${c.docCount == 1 ? "" : "s"}";dur=${c.docCount * 7}`] : []),
    ];

    // Concurrent tallied contexts stay isolated, and failing call still counts + records duration
    const [isoA, isoB] = await Promise.all([
      tallied(async () => {
        try {
          await counted("db", async () => {
            fakeNow += 5;
            throw new Error("db-fail");
          });
        } catch {
          /* counted in finally */
        }
        return "A";
      }),
      tallied(async () => {
        await counted("doc", async () => {
          fakeNow += 3;
        });
        return "B";
      }),
    ]);
    tallyFormatAndIsolationOk =
      res.value === "done" &&
      JSON.stringify(res.timing) === JSON.stringify(expectedTiming) &&
      isoA.value === "A" &&
      isoA.timing.length === 1 &&
      isoA.timing[0]!.startsWith('db;desc="1 query";dur=') &&
      isoB.value === "B" &&
      isoB.timing.length === 1 &&
      isoB.timing[0]!.startsWith('doc;desc="1 call";dur=');

    // counted outside tallied works cleanly for both success and throw
    const outOk = await counted("db", async () => 42);
    let outThrew = false;
    try {
      await counted("doc", async () => {
        throw new Error("out");
      });
    } catch (e) {
      outThrew = e instanceof Error && e.message === "out";
    }
    countedOutsideAndThrowOk = outOk === 42 && outThrew;
  } finally {
    Date.now = origNow;
  }

  // 2. slowQueryLine exact formatting + 200-char cap
  const took =
    c.sqlDur < 0 && c.attempts == 0
      ? undefined
      : {
          ...(c.sqlDur >= 0 ? { duration: c.sqlDur } : {}),
          ...(c.attempts > 0 ? { total_attempts: c.attempts } : {}),
        };
  const rawSql = "  SELECT  id,\n  title\tFROM   documents   WHERE id = ?1  ";
  const line = slowQueryLine(c.slowMs, rawSql, took);
  let slowLineExact = false;
  if (c.slowMs < 500) {
    slowLineExact = line === null;
  } else {
    const expDur = c.sqlDur >= 0 ? `, sql ${Math.round(c.sqlDur * 10) / 10}ms` : "";
    const expAtt = c.attempts > 1 ? `, ${c.attempts} attempts` : "";
    const exp = `slow d1 query: ${c.slowMs}ms${expDur}${expAtt}: SELECT id, title FROM documents WHERE id = ?1`;
    slowLineExact = line === exp;
  }
  const longSql = `SELECT ${"a".repeat(250)} FROM t`;
  const truncLine = slowQueryLine(500, longSql);
  const truncBody = truncLine ? truncLine.slice(truncLine.indexOf(": ", 16) + 2) : "";
  const slowLineTruncates200 = truncBody.length === 200 && truncBody === longSql.slice(0, 200);

  // 3. sandboxOf (worker/sandbox.ts)
  const { sandboxOf } = await loadSandbox();
  const code = "export default () => 1;";
  const expectedKey = `page-api:${await sha256Hex(code)}`;
  const payload = { op: "run", html: "<p>hi</p>" };
  let sandboxBehaviorExact = false;

  if (c.sandboxMode == "missing-loader") {
    const sb = sandboxOf(undefined);
    try {
      await sb(code, payload);
    } catch (e) {
      sandboxBehaviorExact = e instanceof Error && e.message.includes("no Worker Loader (the LOADER binding)");
    }
  } else {
    let seenKey = "";
    let seenConfig: {
      compatibilityDate: string;
      mainModule: string;
      modules: Record<string, string>;
      globalOutbound: null;
    } | null = null;
    let seenUrl = "";
    let seenMethod = "";
    let seenBody = "";

    const origSetTimeout = globalThis.setTimeout;
    let capturedTimeoutMs = -1;
    if (c.sandboxMode == "timeout") {
      globalThis.setTimeout = ((fn: () => void, ms?: number) => {
        capturedTimeoutMs = ms ?? -1;
        queueMicrotask(fn);
        return 0 as unknown as ReturnType<typeof setTimeout>;
      }) as typeof setTimeout;
    }

    try {
      const sb = sandboxOf({
        get(key, factory) {
          seenKey = key;
          seenConfig = factory();
          return {
            getEntrypoint: () => ({
              fetch: async (url, init) => {
                seenUrl = url;
                seenMethod = init.method ?? "";
                seenBody = String(init.body ?? "");
                if (c.sandboxMode == "timeout") return new Promise<Response>(() => {});
                if (c.sandboxMode == "ok") return Response.json({ ok: true, value: { edited: true } });
                if (c.sandboxMode == "err-msg") return Response.json({ ok: false, error: "bad page op" });
                return Response.json({ ok: false });
              },
            }),
          };
        },
      });

      const configOk = () =>
        seenKey === expectedKey &&
        seenConfig != null &&
        seenConfig.compatibilityDate === "2026-09-30" &&
        seenConfig.mainModule === "main.js" &&
        seenConfig.modules["main.js"] === SANDBOX_MAIN &&
        seenConfig.modules["api.js"] === code &&
        seenConfig.globalOutbound === null &&
        seenUrl === "http://sandbox/" &&
        seenMethod === "POST" &&
        seenBody === JSON.stringify(payload);

      if (c.sandboxMode == "ok") {
        const out = (await sb(code, payload)) as { edited?: boolean };
        sandboxBehaviorExact = configOk() && out?.edited === true;
      } else {
        try {
          await sb(code, payload);
        } catch (e) {
          const msg = e instanceof Error ? e.message : "";
          if (c.sandboxMode == "err-msg") sandboxBehaviorExact = configOk() && msg === "bad page op";
          else if (c.sandboxMode == "err-default") sandboxBehaviorExact = configOk() && msg === "it failed";
          else sandboxBehaviorExact = configOk() && capturedTimeoutMs === 5_000 && msg === "it took over 5 s";
        }
      }
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
  }

  return {
    constSlowMsExact,
    tallyFormatAndIsolationOk,
    countedOutsideAndThrowOk,
    slowLineExact,
    slowLineTruncates200,
    sandboxBehaviorExact,
  };
}

const timingFixedCases: readonly { name: string; enters: string[]; history: TimingSandboxCase }[] = [
  {
    name: "ts-zero-below-threshold-sandbox-ok",
    enters: ["worker:timing", "worker:sandbox"],
    history: { dbCount: 0, docCount: 0, slowMs: 499, sqlDur: -1, attempts: 0, sandboxMode: "ok" },
  },
  {
    name: "ts-singular-exact500-err-msg",
    enters: ["worker:timing", "worker:sandbox"],
    history: { dbCount: 1, docCount: 1, slowMs: 500, sqlDur: 0, attempts: 1, sandboxMode: "err-msg" },
  },
  {
    name: "ts-plural-slow-attempts-err-default",
    enters: ["worker:timing", "worker:sandbox"],
    history: { dbCount: 2, docCount: 3, slowMs: 1250, sqlDur: 12.34, attempts: 2, sandboxMode: "err-default" },
  },
  {
    name: "ts-missing-loader-and-timeout",
    enters: ["worker:timing", "worker:sandbox"],
    history: { dbCount: 3, docCount: 0, slowMs: 500, sqlDur: 98.76, attempts: 4, sandboxMode: "missing-loader" },
  },
  {
    name: "ts-sandbox-timeout-5s",
    enters: ["worker:timing", "worker:sandbox"],
    history: { dbCount: 0, docCount: 2, slowMs: 0, sqlDur: -1, attempts: 1, sandboxMode: "timeout" },
  },
];

const TIMING_EXPECTED: TimingSandboxObs = {
  constSlowMsExact: true,
  tallyFormatAndIsolationOk: true,
  countedOutsideAndThrowOk: true,
  slowLineExact: true,
  slowLineTruncates200: true,
  sandboxBehaviorExact: true,
};

defineOracle({
  id: "worker.core.timing-and-sandbox",
  owns: ["worker/timing.ts", "worker/sandbox.ts"],
  law: {
    id: "worker-core-timing-and-sandbox-invariants",
    statement:
      "tallied/counted isolates AsyncLocalStorage request counts, formats singular/plural Server-Timing entries, records duration even on throws, and works outside tallied; slowQueryLine returns null below 500 ms and formats rounded sql duration, >1 attempts, collapsed SQL capped at 200 chars; sandboxOf refuses missing LOADER, hashes code into page-api:<sha256>, enforces globalOutbound:null network isolation, forwards errors, and times out after 5 s.",
    authority: "worker/timing.ts, worker/sandbox.ts",
  },
  arbitrary: Arbitrary.schema(TimingSandboxSchema),
  histories: { fixedSeeds: [5701], runs: 20, fixed: timingFixedCases },
  states: ["worker:timing", "worker:sandbox"],
  model: () => TIMING_EXPECTED,
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const obs = await runTimingAndSandbox(h);
        if (obs.constSlowMsExact && obs.tallyFormatAndIsolationOk && obs.slowLineExact) observe("reach", "worker:timing");
        if (obs.sandboxBehaviorExact) observe("reach", "worker:sandbox");
        observe("ts", obs);
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "ts")?.value;
    return differs("worker-core-timing-and-sandbox-invariants", "ts", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "sandbox-allows-outbound-network-caught",
      law: "worker-core-timing-and-sandbox-invariants",
      history: "ts-zero-below-threshold-sandbox-ok",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint == "ts" ? { ...o, value: { ...(o.value as TimingSandboxObs), sandboxBehaviorExact: false } } : o)),
    },
  ],
});

// ============================================================================
// Oracle 2: D1 sqlOn, secretsKey, directoryOf, grantsOf (worker/d1.ts)
// ============================================================================

const D1CaseSchema = Schema.Struct({
  secretsKey: Schema.Literals(["", "   ", "  prod-key-1  "]),
  hasLinkSecret: Schema.Boolean,
  devLogin: Schema.Literals(["", "  ", "  Ada  "]),
  hasAlbSso: Schema.Boolean,
  simulateSlow: Schema.Boolean,
  fallbackKey: Schema.Literals(["", "   ", "sk-live"]),
});
type D1Case = typeof D1CaseSchema.Type;

interface D1Obs {
  secretsKeyExact: boolean;
  sqlOnCountedAndLoggedOk: boolean;
  directoryMemoAndConfigOk: boolean;
  directoryCallbacksOk: boolean;
  grantsRevokeEvictsOk: boolean;
}

async function runD1(c: D1Case): Promise<D1Obs> {
  const { sqlOn, secretsKey, directoryOf, grantsOf } = await loadD1();

  // 1. secretsKey
  const keyEnv = {
    SECRETS_KEY: c.secretsKey || undefined,
    ERGA_LINK_SECRET: c.hasLinkSecret ? "lnk" : undefined,
    DEV_LOGIN: c.devLogin || undefined,
    SESSION_SECRET: "sess-xyz",
  };
  const gotKey = secretsKey(keyEnv);
  const expKey = c.secretsKey.trim() ? c.secretsKey.trim() : c.hasLinkSecret && c.devLogin ? "local:sess-xyz" : null;
  const secretsKeyExact = gotKey === expKey;

  // 2. sqlOn: all, run, batch counted in tallied + slow query log (including batch duration/attempts & throw in finally)
  const { d1: slowD1 } = makeFakeD1({ durationMs: 14.5, attempts: 3 });
  const sql = sqlOn(slowD1);
  const logs: string[] = [];
  const origLog = console.log;
  const origNow = Date.now;
  let clock = 5_000;
  console.log = (...a: unknown[]) => logs.push(a.map(String).join(" "));
  if (c.simulateSlow) {
    Date.now = () => {
      const v = clock;
      clock += 600;
      return v;
    };
  }
  let sqlOnCountedAndLoggedOk = false;
  try {
    const talliedRes = await tallied(async () => {
      await sql.run("INSERT INTO users (login, name, role, created) VALUES (?1, ?2, ?3, ?4)", "alice", "Alice", "admin", 1);
      const rows = await sql.all<{ login: string }>("SELECT login FROM users WHERE login = ?1", "alice");
      await sql.batch([
        ["INSERT INTO users (login, name, role, created) VALUES (?1, ?2, ?3, ?4)", "bob", "Bob", "user", 2],
        ["INSERT INTO users (login, name, role, created) VALUES (?1, ?2, ?3, ?4)", "cy", "Cy", "user", 3],
      ]);
      // Also verify error path still logs in finally when slow
      try {
        await sql.all("SELECT * FROM nonexistent_table_xyz");
      } catch {
        /* expected */
      }
      return rows;
    });
    const countedOk =
      talliedRes.value.length === 1 &&
      talliedRes.value[0]!.login === "alice" &&
      talliedRes.timing.length === 1 &&
      talliedRes.timing[0]!.startsWith('db;desc="4 queries";dur=');
    const logOk = c.simulateSlow
      ? logs.some((l) => l.includes("INSERT INTO users") && l.includes("3 attempts")) &&
        logs.some((l) => l.includes("batch of 2:") && l.includes("sql 29ms") && l.includes("3 attempts")) &&
        logs.some((l) => l.includes("nonexistent_table_xyz"))
      : logs.length === 0;
    sqlOnCountedAndLoggedOk = countedOk && logOk;
  } finally {
    Date.now = origNow;
    console.log = origLog;
  }

  // 3. directoryOf: memoization by env.DB, DEV_LOGIN bootstrap/local/defaults, SERVER_CONFIG/SSO locks, callbacks
  const { d1: dirD1, mem } = makeFakeD1();
  const { d1: otherD1 } = makeFakeD1();
  const permsPushed: { id: string; perms: { login: string; role: string }[] }[] = [];
  const newsPublished: unknown[] = [];
  const evictedAgents: { name: string; who: string; id: string }[] = [];

  const ssoJson = c.hasAlbSso
    ? JSON.stringify({
        alb: { signer: "https://alb.example.com", issuer: "https://idp.example.com", client: "c1", hours: 24 },
      })
    : undefined;

  const env: Record<string, unknown> = {
    DB: dirD1,
    SECRETS_KEY: "test-secrets-key",
    SESSION_SECRET: "sess-1",
    DEV_LOGIN: c.devLogin || undefined,
    ERGA_DEV_ORIGIN: c.devLogin.trim() ? "http://127.0.0.1:4321" : undefined,
    SERVER_CONFIG: JSON.stringify({ sign_in_days: 7 }),
    SERVER_DEFAULTS: JSON.stringify({ public_sharing: false }),
    SSO: ssoJson,
    ANTHROPIC_API_KEY: c.fallbackKey,
    DOCUMENTS: {
      getByName: (id: string) => ({
        call: async (op: string, args: readonly unknown[]) => {
          if (op == "setPermissions") {
            permsPushed.push({ id, perms: args[0] as { login: string; role: string }[] });
            return { ok: true, value: undefined };
          }
          return { ok: false, unknown: op };
        },
        fetch: async () => new Response("ok"),
      }),
    },
    NEWS: {
      getByName: (_name: string) => ({
        publish: async (news: unknown) => {
          newsPublished.push(news);
          return 1;
        },
      }),
    },
    AGENTS: {
      getByName: (name: string) => ({
        evict: async (who: string, id: string) => {
          evictedAgents.push({ name, who, id });
        },
      }),
    },
  };

  const dir1 = directoryOf(env);
  const dir2 = directoryOf(env);
  const dirOther = directoryOf({ ...env, DB: otherD1 });
  // Restore env.DB as active cached dir
  const dir = directoryOf(env);
  const memoOk = dir1 === dir2 && dir1 !== dirOther && dir !== dirOther;

  mem.db.query("INSERT INTO users (login, name, role, created) VALUES (?1, ?2, ?3, ?4)").run("root", "Root", "admin", 1);
  mem.db.query("INSERT INTO users (login, name, role, created) VALUES (?1, ?2, ?3, ?4)").run("bob", "Bob", "user", 2);
  mem.db
    .query("INSERT INTO documents (id, owner, slug, title, created) VALUES (?1, ?2, ?3, ?4, ?5)")
    .run("doc-d1-1", "root", "doc-one", "Doc One", 1);
  mem.db.query("INSERT INTO permissions (doc_id, login, role, granted) VALUES (?1, ?2, ?3, ?4)").run("doc-d1-1", "root", "owner", 1);

  const isLocalDev = !!c.devLogin.trim();
  const isLockedSignIn = dir.config.isLocked("sign_in_days");
  // (A front's session, 24 hours here, is how long a sign-in lasts: it wins over SERVER_CONFIG's 7 days.)
  const signInDays = await dir.config.get("sign_in_days");
  const pubDefault = await dir.config.get("public_sharing");
  const credList = await dir.credentials.list({ login: "root", admin: true });
  const hasFallback = credList.find((x) => x.env === "ANTHROPIC_API_KEY")?.fallback ?? false;
  const devAdminLogin = c.devLogin.trim().toLowerCase();
  const bootstrapOk = isLocalDev ? await dir.users.isAdmin(devAdminLogin) : !(await dir.users.isAdmin("ada"));

  const directoryMemoAndConfigOk =
    memoOk &&
    isLockedSignIn &&
    signInDays === (c.hasAlbSso ? 1 : 7) &&
    pubDefault === isLocalDev &&
    hasFallback === !!c.fallbackKey.trim() &&
    bootstrapOk;

  // Callbacks: changed (public_sharing & anyone_sign_in), permissionsChanged (share -> non-empty, unshare -> empty), news

  await dir.config.set({ login: "root", admin: true }, "public_sharing", true);
  await dir.config.set({ login: "root", admin: true }, "anyone_sign_in", true);
  await dir.share({ login: "root", admin: true }, "doc-d1-1", "bob", "editor");
  const pushedAfterShare = permsPushed.length;
  await dir.share({ login: "root", admin: true }, "doc-d1-1", "bob", null);
  const directoryCallbacksOk =
    pushedAfterShare === 1 &&
    permsPushed[0]!.id === "doc-d1-1" &&
    permsPushed[0]!.perms.some((p) => p.login === "bob" && p.role === "editor") &&
    permsPushed.length === 2 &&
    !permsPushed[1]!.perms.some((p) => p.login === "bob") &&
    newsPublished.length >= 1;

  // 4. grantsOf: revoking a live grant evicts env.AGENTS.getByName(who).evict(who, id)
  const grants = grantsOf(env);
  const now = Date.now();
  mem.db
    .query(
      "INSERT INTO agent_grants (id, login, provider, subject, label, scope, expires, created) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)"
    )
    .run("gr-1", "root", "github", "sub1", "CLI", "documents", now + 60_000, now);
  const revoked = await grants.revoke("ROOT", "gr-1", null, now);
  const grantsRevokeEvictsOk =
    revoked === true &&
    evictedAgents.length === 1 &&
    evictedAgents[0]!.name === "root" &&
    evictedAgents[0]!.who === "root" &&
    evictedAgents[0]!.id === "gr-1";

  return {
    secretsKeyExact,
    sqlOnCountedAndLoggedOk,
    directoryMemoAndConfigOk,
    directoryCallbacksOk,
    grantsRevokeEvictsOk,
  };
}

const d1FixedCases: readonly { name: string; enters: string[]; history: D1Case }[] = [
  {
    name: "d1-prod-alb-slow-with-fallback",
    enters: ["d1:sql-and-secrets", "d1:directory-and-grants"],
    history: {
      secretsKey: "  prod-key-1  ",
      hasLinkSecret: false,
      devLogin: "",
      hasAlbSso: true,
      simulateSlow: true,
      fallbackKey: "sk-live",
    },
  },
  {
    name: "d1-local-dev-fast-no-fallback",
    enters: ["d1:sql-and-secrets", "d1:directory-and-grants"],
    history: {
      secretsKey: "   ",
      hasLinkSecret: true,
      devLogin: "  Ada  ",
      hasAlbSso: false,
      simulateSlow: false,
      fallbackKey: "   ",
    },
  },
  {
    name: "d1-no-secrets-key-no-dev",
    enters: ["d1:sql-and-secrets", "d1:directory-and-grants"],
    history: {
      secretsKey: "",
      hasLinkSecret: true,
      devLogin: "",
      hasAlbSso: false,
      simulateSlow: false,
      fallbackKey: "",
    },
  },
];

const D1_EXPECTED: D1Obs = {
  secretsKeyExact: true,
  sqlOnCountedAndLoggedOk: true,
  directoryMemoAndConfigOk: true,
  directoryCallbacksOk: true,
  grantsRevokeEvictsOk: true,
};

defineOracle({
  id: "worker.core.d1-directory-and-grants",
  owns: ["worker/d1.ts"],
  law: {
    id: "worker-core-d1-directory-and-grants-invariants",
    statement:
      "sqlOn counts all/run/batch under tallied('db'), logs slow queries >=500 ms (summing batch duration and taking max attempts >=1, even on throws); secretsKey trims SECRETS_KEY else falls back to local:<SESSION_SECRET> only when both ERGA_LINK_SECRET and DEV_LOGIN are set; directoryOf memoizes per DB, locks SERVER_CONFIG and, over it, sign_in_days to the days of a front's session (SSO), applies DEV_LOGIN bootstrap/local/defaults, pushes non-empty permissions to documentOf, publishes news, and checks trimmed fallback keys; grantsOf evicts lowercased AGENTS DO on grant revocation.",
    authority: "worker/d1.ts",
  },
  arbitrary: Arbitrary.schema(D1CaseSchema),
  histories: { fixedSeeds: [5702], runs: 16, fixed: d1FixedCases },
  states: ["d1:sql-and-secrets", "d1:directory-and-grants"],
  model: () => D1_EXPECTED,
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const obs = await runD1(h);
        if (obs.secretsKeyExact && obs.sqlOnCountedAndLoggedOk) observe("reach", "d1:sql-and-secrets");
        if (obs.directoryMemoAndConfigOk && obs.directoryCallbacksOk && obs.grantsRevokeEvictsOk)
          observe("reach", "d1:directory-and-grants");
        observe("d1", obs);
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "d1")?.value;
    return differs("worker-core-d1-directory-and-grants-invariants", "d1", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "revoked-grant-skips-agent-evict-caught",
      law: "worker-core-d1-directory-and-grants-invariants",
      history: "d1-prod-alb-slow-with-fallback",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint == "d1" ? { ...o, value: { ...(o.value as D1Obs), grantsRevokeEvictsOk: false } } : o)),
    },
  ],
});
