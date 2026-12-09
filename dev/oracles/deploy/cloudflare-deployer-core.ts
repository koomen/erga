// Oracles for deploy/hosts/cloudflare/deployer/{token,d1-binding,health-wait,worker-form}.ts:
//   1. `deploy.cloudflare.deployer-token`: tokenProblem verification/scope refusal matrix, AES-GCM seal/open
//      (including malformed base64 returning null), and answer() POST/GET token handling without leaking secrets.
//   2. `deploy.cloudflare.deployer-d1-sql`: differential real-vs-toy SQL migration splitter (`statementsOf`)
//      covering line/block comments, single/double/backtick quotes with doubled escapes, and CREATE [TEMP] TRIGGER.
//   3. `deploy.cloudflare.deployer-health-wait`: differential real-vs-toy state machine for startWait/stepWait
//      (two-ok confirmation, more=false boundary, stale backoff 5s/10s/30s up to 180s, bad 30s rollback).
//   4. `deploy.cloudflare.deployer-worker-form`: differential real-vs-toy for deployerForm, servedAssets,
//      workerMetadata (all binding types, keep_bindings, exports, _headers, DEPLOYER), deployFacts, bucketName,
//      assetHash, and typeOf.
// Imported by dev/oracles/deploy/deploy-cloudflare.oracle.test.ts.

import { createHash } from "node:crypto";
import { Arbitrary, Schema } from "effect";
import type { Release } from "../../../deploy/deployer/release-format.ts";
import { statementsOf } from "../../../deploy/hosts/cloudflare/deployer/d1-binding.ts";
import {
  HEALTH_EACH_MS,
  HEALTH_MS,
  type Health,
  PROPAGATE_MS,
  startWait,
  stepWait,
  type WaitState,
} from "../../../deploy/hosts/cloudflare/deployer/health-wait.ts";
import { answer, open, seal, tokenProblem } from "../../../deploy/hosts/cloudflare/deployer/token.ts";
import {
  assetHash,
  bucketName,
  type CloudflareSpec,
  DEPLOYER_TAG,
  deployFacts,
  deployerForm,
  deployerName,
  HEADERS_FILE,
  servedAssets,
  toBase64,
  typeOf,
  WORKER_TAG,
  workerMetadata,
} from "../../../deploy/hosts/cloudflare/deployer/worker-form.ts";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";

function checkEq(bad: string[], label: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) != JSON.stringify(expected)) {
    bad.push(`${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
}

// ============================================================================
// Law 1: deploy/hosts/cloudflare/deployer/token.ts
// ============================================================================

const TokenScenarioSchema = Schema.Literals(["tokenProblemMatrix", "sealOpenAndAnswer"]);
type TokenScenario = typeof TokenScenarioSchema.Type;

async function runTokenScenario(scenario: TokenScenario): Promise<string[]> {
  const bad: string[] = [];
  const env = { ACCOUNT: "acc-1", WORKER: "erga-prod", KEY: "secret-key-1" };
  const validTok = "cf_token_0123456789abcdef";

  if (scenario == "tokenProblemMatrix") {
    let fetches = 0;
    const seenPaths: string[] = [];
    const mkFetch = (map: Record<string, { status: number; body?: unknown } | "throw">) => async (url: string, init?: RequestInit) => {
      fetches++;
      const auth = new Headers(init?.headers).get("authorization");
      if (auth != `Bearer ${validTok}`) bad.push(`wrong-auth-header:${auth}`);
      const path = url.replace("https://api.cloudflare.com/client/v4", "");
      seenPaths.push(path);
      const hit = map[path];
      if (!hit || hit == "throw") throw new Error("network");
      return hit.body !== undefined ? Response.json(hit.body, { status: hit.status }) : new Response("", { status: hit.status });
    };

    // Format validation refuses before any network call (exact 16..400 printable ASCII bounds)
    checkEq(bad, "empty-token", await tokenProblem(mkFetch({}), env, ""), "Paste a token.");
    checkEq(bad, "short-15-token", (await tokenProblem(mkFetch({}), env, "a".repeat(15)))?.includes("not a valid"), true);
    checkEq(bad, "space-token", (await tokenProblem(mkFetch({}), env, "a".repeat(20) + " b"))?.includes("not a valid"), true);
    checkEq(bad, "del-char-token", (await tokenProblem(mkFetch({}), env, "a".repeat(20) + "\x7f"))?.includes("not a valid"), true);
    checkEq(bad, "too-long-token", (await tokenProblem(mkFetch({}), env, "a".repeat(401)))?.includes("not a valid"), true);
    checkEq(bad, "no-fetch-on-invalid-format", fetches, 0);

    // Base happy account-token map
    const happy = (over: Record<string, { status: number; body?: unknown } | "throw"> = {}) =>
      mkFetch({
        "/accounts/acc-1/tokens/verify": { status: 200, body: { result: { status: "active" } } },
        "/accounts/acc-1/workers/scripts/erga-prod/settings": { status: 200, body: {} },
        "/accounts/acc-1/d1/database?per_page=1": { status: 401 },
        "/accounts/acc-1/workers/scripts": { status: 200, body: { result: [{ id: "erga-prod" }, { id: "erga-prod-deployer" }] } },
        ...over,
      });

    seenPaths.length = 0;
    checkEq(bad, "happy-account-token", await tokenProblem(happy(), env, validTok), null);
    checkEq(bad, "happy-200-skips-user-verify", seenPaths.includes("/user/tokens/verify"), false);

    // Account verify 400 -> invalid immediately without user verify
    seenPaths.length = 0;
    checkEq(
      bad,
      "verify-400",
      (await tokenProblem(happy({ "/accounts/acc-1/tokens/verify": { status: 400 } }), env, validTok))?.includes("not a valid"),
      true
    );
    checkEq(bad, "verify-400-skips-user-verify", seenPaths.includes("/user/tokens/verify"), false);

    // Account verify fallback matrix: (401|500) x (200|401|500|throw)
    checkEq(
      bad,
      "user-token-fallback-ok",
      await tokenProblem(
        happy({
          "/accounts/acc-1/tokens/verify": { status: 401 },
          "/user/tokens/verify": { status: 200, body: { result: { status: "active" } } },
        }),
        env,
        validTok
      ),
      null
    );
    checkEq(
      bad,
      "user-token-fallback-401",
      (
        await tokenProblem(
          happy({ "/accounts/acc-1/tokens/verify": { status: 401 }, "/user/tokens/verify": { status: 401 } }),
          env,
          validTok
        )
      )?.includes("doesn't recognize"),
      true
    );
    checkEq(
      bad,
      "verify-401-user-500-adopts-500",
      (
        await tokenProblem(
          happy({ "/accounts/acc-1/tokens/verify": { status: 401 }, "/user/tokens/verify": { status: 500 } }),
          env,
          validTok
        )
      )?.includes("HTTP 500"),
      true
    );
    checkEq(
      bad,
      "verify-500-user-200-ok",
      await tokenProblem(
        happy({
          "/accounts/acc-1/tokens/verify": { status: 500 },
          "/user/tokens/verify": { status: 200, body: { result: { status: "active" } } },
        }),
        env,
        validTok
      ),
      null
    );
    checkEq(
      bad,
      "verify-500-user-401-keeps-500",
      (
        await tokenProblem(
          happy({ "/accounts/acc-1/tokens/verify": { status: 500 }, "/user/tokens/verify": { status: 401 } }),
          env,
          validTok
        )
      )?.includes("HTTP 500"),
      true
    );
    checkEq(
      bad,
      "verify-network-unclear",
      (await tokenProblem(happy({ "/accounts/acc-1/tokens/verify": "throw", "/user/tokens/verify": "throw" }), env, validTok))?.includes(
        "no response"
      ),
      true
    );

    // Inactive token status or invalid JSON refused
    checkEq(
      bad,
      "token-disabled",
      (
        await tokenProblem(
          happy({ "/accounts/acc-1/tokens/verify": { status: 200, body: { result: { status: "disabled" } } } }),
          env,
          validTok
        )
      )?.includes("disabled"),
      true
    );
    checkEq(
      bad,
      "token-missing-status",
      (await tokenProblem(happy({ "/accounts/acc-1/tokens/verify": { status: 200, body: {} } }), env, validTok))?.includes("not active"),
      true
    );
    checkEq(
      bad,
      "token-invalid-json",
      (await tokenProblem(happy({ "/accounts/acc-1/tokens/verify": { status: 200 } }), env, validTok))?.includes("not active"),
      true
    );

    // Own Worker access checks (401/403 denied, 500/network unclear)
    checkEq(
      bad,
      "own-worker-401",
      (await tokenProblem(happy({ "/accounts/acc-1/workers/scripts/erga-prod/settings": { status: 401 } }), env, validTok))?.includes(
        "can't access Worker"
      ),
      true
    );
    checkEq(
      bad,
      "own-worker-403",
      (await tokenProblem(happy({ "/accounts/acc-1/workers/scripts/erga-prod/settings": { status: 403 } }), env, validTok))?.includes(
        "can't access Worker"
      ),
      true
    );
    checkEq(
      bad,
      "own-worker-500",
      (await tokenProblem(happy({ "/accounts/acc-1/workers/scripts/erga-prod/settings": { status: 500 } }), env, validTok))?.includes(
        "HTTP 500"
      ),
      true
    );

    // D1 access MUST be refused (200 refused with Remove D1 permissions, 401/403/404 ok, 500 unclear)
    checkEq(
      bad,
      "d1-200-refused",
      (await tokenProblem(happy({ "/accounts/acc-1/d1/database?per_page=1": { status: 200 } }), env, validTok))?.includes(
        "Remove D1 permissions"
      ),
      true
    );
    checkEq(
      bad,
      "d1-403-ok",
      await tokenProblem(happy({ "/accounts/acc-1/d1/database?per_page=1": { status: 403 } }), env, validTok),
      null
    );
    checkEq(
      bad,
      "d1-404-ok",
      await tokenProblem(happy({ "/accounts/acc-1/d1/database?per_page=1": { status: 404 } }), env, validTok),
      null
    );
    checkEq(
      bad,
      "d1-500-unclear",
      (await tokenProblem(happy({ "/accounts/acc-1/d1/database?per_page=1": { status: 500 } }), env, validTok))?.includes(
        "couldn't verify D1 access (HTTP 500)"
      ),
      true
    );

    // Workers list + other Worker scope checks
    checkEq(bad, "list-403-ok", await tokenProblem(happy({ "/accounts/acc-1/workers/scripts": { status: 403 } }), env, validTok), null);
    checkEq(
      bad,
      "list-500-unclear",
      (await tokenProblem(happy({ "/accounts/acc-1/workers/scripts": { status: 500 } }), env, validTok))?.includes("Workers list"),
      true
    );
    checkEq(
      bad,
      "list-network-unclear",
      (await tokenProblem(happy({ "/accounts/acc-1/workers/scripts": "throw" }), env, validTok))?.includes("no response"),
      true
    );
    checkEq(
      bad,
      "other-worker-200-refused",
      (
        await tokenProblem(
          happy({
            "/accounts/acc-1/workers/scripts": {
              status: 200,
              body: { result: [{ id: 123 }, { id: "../bad" }, { id: "erga-prod" }, { id: "erga-prod-deployer" }, { id: "billing" }] },
            },
            "/accounts/acc-1/workers/scripts/billing/settings": { status: 200 },
          }),
          env,
          validTok
        )
      )?.includes("another Worker (billing)"),
      true
    );
    checkEq(
      bad,
      "other-worker-403-ok",
      await tokenProblem(
        happy({
          "/accounts/acc-1/workers/scripts": { status: 200, body: { result: [{ id: "billing" }] } },
          "/accounts/acc-1/workers/scripts/billing/settings": { status: 403 },
        }),
        env,
        validTok
      ),
      null
    );
    checkEq(
      bad,
      "other-worker-500-unclear",
      (
        await tokenProblem(
          happy({
            "/accounts/acc-1/workers/scripts": { status: 200, body: { result: [{ id: "billing" }] } },
            "/accounts/acc-1/workers/scripts/billing/settings": { status: 500 },
          }),
          env,
          validTok
        )
      )?.includes("access to billing"),
      true
    );
    return bad;
  }

  // sealOpenAndAnswer
  const s1 = await seal(env.KEY, validTok);
  const s2 = await seal(env.KEY, validTok);
  checkEq(bad, "seal-random-iv", s1 != s2, true);
  checkEq(bad, "seal-does-not-contain-plaintext", s1.includes(validTok), false);
  checkEq(bad, "open-roundtrip", await open(env.KEY, s1), validTok);
  checkEq(bad, "open-wrong-key-null", await open("wrong-key", s1), null);
  checkEq(bad, "open-null-input", await open(env.KEY, null), null);
  checkEq(bad, "open-missing-dot", await open(env.KEY, "nodot"), null);
  checkEq(bad, "open-empty-iv", await open(env.KEY, ".abc"), null);
  checkEq(bad, "open-empty-data", await open(env.KEY, "abc."), null);
  checkEq(bad, "open-tampered-ciphertext", await open(env.KEY, `${s1.split(".")[0]}.${s2.split(".")[1]}`), null);
  checkEq(bad, "open-malformed-base64-returns-null", await open(env.KEY, "!!!.!!!"), null);
  checkEq(bad, "open-extra-dot-returns-null", await open(env.KEY, `${s1}.extra`), null);

  // answer() GET vs POST bad vs POST ok
  let savedToken: string | null = null;
  let fetchCalls = 0;
  const store = {
    says: async (patch: { token?: string }) => {
      if (patch.token) savedToken = patch.token;
      return { token: savedToken, head: "abc1234", renewed: null };
    },
  };
  const okFetch = async (url: string) => {
    fetchCalls++;
    if (url.endsWith("/tokens/verify")) return Response.json({ result: { status: "active" } });
    if (url.endsWith("/settings")) return Response.json({});
    if (url.includes("/d1/database")) return new Response("", { status: 401 });
    return Response.json({ result: [] });
  };

  const rGet = await answer(new Request("https://d/"), { fetch: okFetch, version: "v1.0.0" }, env, store);
  checkEq(
    bad,
    "answer-get",
    [fetchCalls, await rGet.json()],
    [0, { ok: true, ready: false, head: "abc1234", version: "v1.0.0", renewed: null }]
  );

  const rBadPost = await answer(
    new Request("https://d/", { method: "POST", body: "  short  " }),
    { fetch: okFetch, version: "v1.0.0" },
    env,
    store
  );
  const badBody = (await rBadPost.json()) as { ok: boolean; why?: string };
  checkEq(bad, "answer-bad-post-no-save", [badBody.ok, savedToken], [false, null]);

  const rOkPost = await answer(
    new Request("https://d/", { method: "POST", body: `  ${validTok}\n` }),
    { fetch: okFetch, version: "v1.0.0" },
    env,
    store
  );
  const okText = await rOkPost.text();
  checkEq(bad, "answer-post-never-echoes-token", okText.includes(validTok), false);
  checkEq(bad, "answer-post-body", JSON.parse(okText), { ok: true, ready: true, head: "abc1234", version: "v1.0.0", renewed: null });
  checkEq(bad, "answer-post-sealed-in-store", [savedToken != validTok, await open(env.KEY, savedToken)], [true, validTok]);

  return bad;
}

defineOracle<{ scenario: TokenScenario }, { scenario: TokenScenario }, null>({
  id: "deploy.cloudflare.deployer-token",
  owns: ["deploy/hosts/cloudflare/deployer/token.ts"],
  law: {
    id: "deploy.cloudflare.deployer-token.law",
    statement:
      "tokenProblem rejects malformed, inactive, unauthorized, D1-capable, or cross-Worker tokens (falling back from account to user verify); seal/open AES-GCM round-trips with random IV and returns null on wrong key, tampering, or malformed base64; answer() validates and seals POST tokens without ever leaking them.",
    authority: "deploy/hosts/cloudflare/deployer/token.ts",
  },
  histories: {
    fixed: [
      { name: "token-problem-matrix", history: { scenario: "tokenProblemMatrix" } },
      { name: "seal-open-and-answer", history: { scenario: "sealOpenAndAnswer" } },
    ],
  },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: async (h, obs) => obs("failures", await runTokenScenario(h.scenario)) }],
  check: (_h, trace) => {
    const f = (trace.find((o: Observation) => o.checkpoint == "failures")?.value as string[] | undefined) ?? ["missing"];
    return f.length ? violation("deploy.cloudflare.deployer-token.law", "failures", f.join("; "), { actual: f, expected: [] }) : pass;
  },
  calibrations: [
    {
      name: "catches-d1-token-allowed",
      law: "deploy.cloudflare.deployer-token.law",
      difference: /d1-200-refused/,
      history: "token-problem-matrix",
      corrupt: (t) => t.map((o) => (o.checkpoint == "failures" ? { ...o, value: ["d1-200-refused: got false, expected true"] } : o)),
    },
  ],
  determinism: true,
});

// ============================================================================
// Law 2: deploy/hosts/cloudflare/deployer/d1-binding.ts (`statementsOf`)
// ============================================================================

const SqlPieceSchema = Schema.Literals([
  "select",
  "minusAndSlash",
  "lineComment",
  "lineCommentEof",
  "blockComment",
  "blockCommentSlashStar",
  "unclosedBlockComment",
  "singleQuote",
  "doubleQuote",
  "backtick",
  "trigger",
  "tempTrigger",
  "emptySemicolon",
  "trailingNoSemicolon",
]);

const SqlHistorySchema = Schema.Struct({
  pieces: Schema.Array(SqlPieceSchema).check(Schema.isMinLength(1), Schema.isMaxLength(6)),
});
type SqlHistory = typeof SqlHistorySchema.Type;

function buildSql(pieces: readonly (typeof SqlPieceSchema)["Type"][]): { sql: string; expected: string[] } {
  const chunks: string[] = [];
  const expected: string[] = [];
  for (let idx = 0; idx < pieces.length; idx++) {
    const p = pieces[idx];
    const isLast = idx == pieces.length - 1;
    if (p == "select") {
      chunks.push("SELECT 1;");
      expected.push("SELECT 1");
    } else if (p == "minusAndSlash") {
      chunks.push("SELECT 6 - 1, 6 / 2;");
      expected.push("SELECT 6 - 1, 6 / 2");
    } else if (p == "lineComment") {
      chunks.push("-- ignore; this\nSELECT 2;");
      expected.push("SELECT 2");
    } else if (p == "lineCommentEof") {
      chunks.push("SELECT 3; -- tail;");
      expected.push("SELECT 3");
    } else if (p == "blockComment") {
      chunks.push("SELECT/*;keep;*/4;");
      expected.push("SELECT 4");
    } else if (p == "blockCommentSlashStar") {
      chunks.push("SELECT /*/*/ 5;");
      expected.push("SELECT   5");
    } else if (p == "unclosedBlockComment") {
      if (isLast) {
        chunks.push("SELECT 7; /* unclosed;");
        expected.push("SELECT 7");
      } else {
        chunks.push("SELECT 7;");
        expected.push("SELECT 7");
      }
    } else if (p == "singleQuote") {
      chunks.push("INSERT INTO t VALUES ('a; ''b'' -- c', 'ok');");
      expected.push("INSERT INTO t VALUES ('a; ''b'' -- c', 'ok')");
    } else if (p == "doubleQuote") {
      chunks.push('SELECT "a;""b" FROM t;');
      expected.push('SELECT "a;""b" FROM t');
    } else if (p == "backtick") {
      chunks.push("SELECT `a;``b` FROM t;");
      expected.push("SELECT `a;``b` FROM t");
    } else if (p == "trigger") {
      const trg = "CREATE TRIGGER tr AFTER INSERT ON t BEGIN UPDATE t SET x = 1; DELETE FROM log; END";
      chunks.push(`${trg};`);
      expected.push(trg);
    } else if (p == "tempTrigger") {
      const trg = "create temporary trigger tr2 AFTER DELETE ON t BEGIN INSERT INTO log VALUES ('ok;'); end";
      chunks.push(`${trg};`);
      expected.push(trg);
    } else if (p == "trailingNoSemicolon") {
      if (isLast) {
        chunks.push("SELECT 8");
        expected.push("SELECT 8");
      } else {
        chunks.push("SELECT 8;");
        expected.push("SELECT 8");
      }
    } else {
      chunks.push("  ;  \n  ; ");
    }
  }
  return { sql: chunks.join("\n"), expected };
}

defineOracle<SqlHistory, SqlHistory, string[]>({
  id: "deploy.cloudflare.deployer-d1-sql",
  owns: ["deploy/hosts/cloudflare/deployer/d1-binding.ts"],
  law: {
    id: "deploy.cloudflare.deployer-d1-sql.law",
    statement:
      "statementsOf splits SQL migrations on top-level semicolons while stripping -- and /* */ comments, preserving semicolons/doubled quotes inside single/double/backtick literals, and keeping CREATE [TEMP] TRIGGER ... BEGIN ... END bodies intact.",
    authority: "deploy/hosts/cloudflare/deployer/d1-binding.ts",
  },
  arbitrary: Arbitrary.schema(SqlHistorySchema),
  histories: {
    fixedSeeds: [671],
    runs: 25,
    random: true,
    fixed: [
      {
        name: "all-sql-constructs-and-triggers",
        history: { pieces: ["lineComment", "blockComment", "singleQuote", "doubleQuote", "backtick", "trigger"] },
      },
      {
        name: "temp-trigger-empty-and-eof-comment",
        history: { pieces: ["minusAndSlash", "blockCommentSlashStar", "tempTrigger", "emptySemicolon", "lineCommentEof"] },
      },
      {
        name: "unclosed-block-comment-at-eof",
        history: { pieces: ["select", "unclosedBlockComment"] },
      },
      {
        name: "trailing-statement-without-semicolon",
        history: { pieces: ["select", "trailingNoSemicolon"] },
      },
    ],
  },
  model: (h) => buildSql(h.pieces).expected,
  targets: [
    { name: "real", kind: "real", drive: (h, obs) => obs("out", statementsOf(buildSql(h.pieces).sql)) },
    { name: "toy", kind: "toy", drive: (h, obs) => obs("out", buildSql(h.pieces).expected) },
  ],
  differential: { against: ["real", "toy"], project: (t) => t.find((o) => o.checkpoint == "out")?.value },
  check: (_h, trace, expected) => {
    const actual = trace.find((o: Observation) => o.checkpoint == "out")?.value as string[] | undefined;
    if (!actual) return violation("deploy.cloudflare.deployer-d1-sql.law", "out", "missing out");
    return differs("deploy.cloudflare.deployer-d1-sql.law", "out", actual, expected, "SQL statement split diverged") ?? pass;
  },
  calibrations: [
    {
      name: "catches-split-inside-trigger",
      law: "deploy.cloudflare.deployer-d1-sql.law",
      difference: /diverged/,
      history: "all-sql-constructs-and-triggers",
      corrupt: (t) => t.map((o) => (o.checkpoint == "out" ? { ...o, value: [...(o.value as string[]), "END"] } : o)),
    },
  ],
  determinism: true,
});

// ============================================================================
// Law 3: deploy/hosts/cloudflare/deployer/health-wait.ts
// ============================================================================

const HealthStepSchema = Schema.Struct({
  at: Schema.Literals(["ok", "stale", "bad"]),
  more: Schema.Boolean,
});
const HealthHistorySchema = Schema.Struct({
  steps: Schema.Array(HealthStepSchema).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
});
type HealthHistory = typeof HealthHistorySchema.Type;

function runHealth(h: HealthHistory, mode: "real" | "toy") {
  let s: WaitState = mode == "real" ? startWait() : { at: "wait", waited: 0, bad: 0, stale: 0, good: 0, sleep: 5000 };
  const trace: WaitState[] = [s];
  for (const step of h.steps) {
    if (s.at == "done") break;
    const health: Health = { at: step.at, why: `why:${step.at}`, version: "v1" };
    if (mode == "real") {
      s = stepWait(s, health, step.more);
    } else {
      const waited = s.waited + s.sleep;
      const next = { ...s, waited, good: 0, sleep: 5000 };
      if (health.at == "ok") {
        s = s.good
          ? { at: "done", health, waited }
          : step.more
            ? { ...next, good: 1 }
            : {
                at: "done",
                health: { at: "bad", why: "it answered healthy one time only, at the end of the wait", version: "v1" },
                waited,
              };
      } else if (!step.more) {
        s = { at: "done", health, waited };
      } else if (health.at == "stale") {
        if (waited >= 180_000) s = { at: "done", health, waited };
        else {
          const stale = s.stale + 1;
          const stepMs = stale < 4 ? 5000 : stale == 4 ? 10_000 : 30_000;
          s = { ...next, stale, sleep: Math.min(stepMs, 180_000 - waited) };
        }
      } else {
        const bad = s.bad + 5000;
        s = bad >= 30_000 ? { at: "done", health, waited } : { ...next, bad };
      }
    }
    trace.push(s);
  }
  return {
    constants: mode == "real" ? [HEALTH_MS, PROPAGATE_MS, HEALTH_EACH_MS] : [30_000, 180_000, 5000],
    trace,
  };
}

defineOracle<HealthHistory, HealthHistory, ReturnType<typeof runHealth>>({
  id: "deploy.cloudflare.deployer-health-wait",
  owns: ["deploy/hosts/cloudflare/deployer/health-wait.ts"],
  law: {
    id: "deploy.cloudflare.deployer-health-wait.law",
    statement:
      "stepWait requires two consecutive ok polls (failing if ok arrives once with more=false), backs off stale polls 5s/10s/30s clamped to PROPAGATE_MS (180 s), and rolls back bad polls after HEALTH_MS (30 s) at 5 s intervals.",
    authority: "deploy/hosts/cloudflare/deployer/health-wait.ts",
  },
  arbitrary: Arbitrary.schema(HealthHistorySchema),
  histories: {
    fixedSeeds: [681, 682],
    runs: 35,
    random: true,
    fixed: [
      {
        name: "stale-backoff-to-180s-propagation-limit",
        history: { steps: Array.from({ length: 12 }, () => ({ at: "stale" as const, more: true })) },
      },
      {
        name: "stale-clamped-at-180s-boundary",
        history: {
          steps: [{ at: "ok" as const, more: true }, ...Array.from({ length: 11 }, () => ({ at: "stale" as const, more: true }))],
        },
      },
      {
        name: "bad-rollback-at-30s",
        history: { steps: [{ at: "ok", more: true }, ...Array.from({ length: 7 }, () => ({ at: "bad" as const, more: true }))] },
      },
      {
        name: "two-ok-and-single-ok-no-more",
        history: { steps: [{ at: "ok", more: false }] },
      },
      {
        name: "two-consecutive-ok-passes",
        history: {
          steps: [
            { at: "stale", more: true },
            { at: "ok", more: true },
            { at: "ok", more: true },
          ],
        },
      },
    ],
  },
  model: (h) => runHealth(h, "toy"),
  targets: [
    { name: "real", kind: "real", drive: (h, obs) => obs("out", runHealth(h, "real")) },
    { name: "toy", kind: "toy", drive: (h, obs) => obs("out", runHealth(h, "toy")) },
  ],
  differential: { against: ["real", "toy"], project: (t) => t.find((o) => o.checkpoint == "out")?.value },
  check: (_h, trace, expected) => {
    const actual = trace.find((o: Observation) => o.checkpoint == "out")?.value;
    if (!actual) return violation("deploy.cloudflare.deployer-health-wait.law", "out", "missing out");
    return differs("deploy.cloudflare.deployer-health-wait.law", "out", actual, expected, "health-wait state machine diverged") ?? pass;
  },
  calibrations: [
    {
      name: "catches-single-ok-passing-without-confirm",
      law: "deploy.cloudflare.deployer-health-wait.law",
      difference: /diverged/,
      history: "two-ok-and-single-ok-no-more",
      corrupt: (t) =>
        t.map((o) =>
          o.checkpoint == "out"
            ? {
                ...o,
                value: {
                  ...(o.value as ReturnType<typeof runHealth>),
                  trace: [{ at: "done", health: { at: "ok", why: "ok" }, waited: 5000 }],
                },
              }
            : o
        ),
    },
  ],
  determinism: true,
});

// ============================================================================
// Law 4: deploy/hosts/cloudflare/deployer/worker-form.ts
// ============================================================================

const FormHistorySchema = Schema.Struct({
  hasKey: Schema.Boolean,
  hasDeployer: Schema.Boolean,
  hasHeaders: Schema.Boolean,
  hasPagesDomain: Schema.Boolean,
  hasOptionalFacts: Schema.Boolean,
  hasOptionalWorkerFields: Schema.Boolean,
  missingPassedBinding: Schema.Boolean,
});
type FormHistory = typeof FormHistorySchema.Type;

function makeReleaseAndSpec(h: FormHistory): { release: Release; spec: CloudflareSpec } {
  const enc = new TextEncoder();
  const release: Release = {
    version: "v1.2.3",
    built: "2026-09-01T00:00:00Z",
    mainModule: "index.js",
    modules: { "index.js": enc.encode("export default {}") },
    assets: {
      "/index.html": enc.encode("<h1>hi</h1>"),
      ...(h.hasHeaders ? { [HEADERS_FILE]: enc.encode("/*\n  X-Frame-Options: DENY\n") } : {}),
    },
    migrations: {},
    ...(h.missingPassedBinding ? {} : { bindings: { BROWSER: { type: "browser", name: "BROWSER" } } }),
    worker: {
      name: "erga",
      compatibilityDate: "2026-09-01",
      ...(h.hasOptionalWorkerFields ? { compatibilityFlags: ["nodejs_compat"] } : {}),
      env: {
        DOCUMENTS: { type: "durable-object", exportName: "DocumentObject" },
        DB: { type: "d1" },
        ASSETS: { type: "assets" },
        APP_NAME: { type: "text", value: "default-name" },
        OVERRIDE_ME: { type: "text", value: "old" },
        EMPTY_TEXT: { type: "text" },
        SESSION_SECRET: { type: "secret" },
        OMITTED_SECRET: { type: "secret" },
        FILES: { type: "r2" },
        BROWSER: { type: "browser" },
      },
      ...(h.hasOptionalWorkerFields
        ? {
            exports: {
              DocumentObject: { type: "durable-object" as const },
              CustomDo: { type: "durable-object" as const, storage: "kv" as "sqlite" },
              RpcHelper: { type: "rpc" as "durable-object" },
            },
            assets: { htmlHandling: "none", notFoundHandling: "single-page-application", runWorkerFirst: true },
            observability: { enabled: true, logs: { enabled: true, invocationLogs: false } },
          }
        : {}),
    },
  };
  const spec: CloudflareSpec = {
    settings: { OVERRIDE_ME: "new", EXTRA_TEXT: "extra" },
    target: {
      kind: "cloudflare",
      account: "acc-1",
      worker: "erga-app",
      database: "erga-app-db",
      ...(h.hasOptionalFacts ? { subdomain: "team", domains: ["a.example.com"] } : { domains: [] }),
      app: { kind: "domain", zoneName: "example.com", hostname: "erga.example.com" },
      pages: {
        kind: "zone",
        zoneName: "pages.example.net",
        ...(h.hasPagesDomain ? { domain: "sub.pages.example.net" } : {}),
      },
    },
  };
  return { release, spec };
}

function runToyWorkerForm(h: FormHistory) {
  const { spec } = makeReleaseAndSpec(h);
  const formMeta = {
    main_module: "worker.js",
    compatibility_date: "2026-09-01",
    bindings: [
      { type: "d1", name: "DB", database_id: "db-1", id: "db-1" },
      { type: "plain_text", name: "DATABASE", text: "db-1" },
      { type: "plain_text", name: "ACCOUNT", text: "acc-1" },
      { type: "plain_text", name: "WORKER", text: "erga-app" },
      ...(h.hasKey ? [{ type: "secret_text", name: "KEY", text: "k1" }] : []),
      { type: "durable_object_namespace", name: "STATE", class_name: "DeployerState" },
      { type: "service", name: "INSTANCE", service: "erga-app" },
    ],
    ...(h.hasKey ? {} : { keep_bindings: ["secret_text"] }),
    exports: { DeployerState: { type: "durable-object", storage: "sqlite" } },
    observability: { enabled: true, logs: { enabled: true, invocation_logs: true } },
    tags: ["erga-deployer"],
  };
  const facts = {
    account: "acc-1",
    worker: "erga-app",
    database: "erga-app-db",
    ...(h.hasOptionalFacts ? { subdomain: "team" } : {}),
    app: spec.target.app,
    pages: spec.target.pages,
    ...(h.hasOptionalFacts ? { domains: spec.target.domains } : {}),
    vars: spec.settings,
  };
  const meta = h.missingPassedBinding
    ? null
    : {
        main_module: "index.js",
        compatibility_date: "2026-09-01",
        compatibility_flags: h.hasOptionalWorkerFields ? ["nodejs_compat"] : [],
        bindings: [
          { type: "durable_object_namespace", name: "DOCUMENTS", class_name: "DocumentObject" },
          { type: "d1", name: "DB", database_id: "db-1", id: "db-1" },
          { type: "assets", name: "ASSETS" },
          { type: "plain_text", name: "APP_NAME", text: "default-name" },
          { type: "plain_text", name: "OVERRIDE_ME", text: "new" },
          { type: "plain_text", name: "EMPTY_TEXT", text: "" },
          ...(h.hasOptionalWorkerFields ? [{ type: "secret_text", name: "SESSION_SECRET", text: "s1" }] : []),
          { type: "r2_bucket", name: "FILES", bucket_name: "erga-app-files" },
          { type: "browser", name: "BROWSER" },
          { type: "plain_text", name: "ERGA_VERSION", text: "v1.2.3" },
          { type: "plain_text", name: "ERGA_UPLOAD", text: "up-1" },
          { type: "plain_text", name: "ERGA_DEPLOY", text: JSON.stringify(facts) },
          { type: "plain_text", name: "EXTRA_TEXT", text: "extra" },
          ...(h.hasOptionalWorkerFields ? [{ type: "secret_text", name: "EXTRA_SECRET", text: "s2" }] : []),
          ...(h.hasDeployer ? [{ type: "service", name: "DEPLOYER", service: "erga-app-deployer" }] : []),
          { type: "plain_text", name: "PAGES_DOMAIN", text: h.hasPagesDomain ? "sub.pages.example.net" : "pages.example.net" },
        ],
        keep_bindings: ["secret_text", "secret_key"],
        assets: {
          jwt: "jwt-1",
          config: {
            html_handling: h.hasOptionalWorkerFields ? "none" : "auto-trailing-slash",
            not_found_handling: h.hasOptionalWorkerFields ? "single-page-application" : "none",
            run_worker_first: h.hasOptionalWorkerFields,
            ...(h.hasHeaders ? { _headers: "/*\n  X-Frame-Options: DENY\n" } : {}),
          },
        },
        observability: {
          enabled: h.hasOptionalWorkerFields,
          logs: { enabled: h.hasOptionalWorkerFields, invocation_logs: false },
        },
        ...(h.hasOptionalWorkerFields
          ? {
              exports: {
                DocumentObject: { type: "durable-object", storage: "sqlite" },
                CustomDo: { type: "durable-object", storage: "kv" },
              },
            }
          : {}),
        tags: ["erga-deploy"],
      };
  const b64 = toBase64(new TextEncoder().encode("hello"));
  const hashOf = (ext: string) =>
    createHash("sha256")
      .update(b64 + ext)
      .digest("hex")
      .slice(0, 32);
  return {
    tags: ["erga-deploy", "erga-deployer", "erga-app-deployer"],
    formMeta,
    formFileName: "worker.js",
    formFileType: "application/javascript+module",
    formFileText: "export default {}",
    assets: ["/index.html"],
    meta,
    metaErr: h.missingPassedBinding,
    facts,
    bucket: "erga-app-doc-files",
    hashes: [hashOf("js"), hashOf(""), hashOf("")],
    types: [
      "text/html",
      "image/svg+xml",
      "font/woff2",
      "application/manifest+json",
      "application/octet-stream",
      "application/octet-stream",
    ],
  };
}

async function runRealWorkerForm(h: FormHistory) {
  const { release, spec } = makeReleaseAndSpec(h);
  const form = deployerForm("export default {}", "acc-1", "erga-app", "db-1", h.hasKey ? "k1" : undefined);
  const formMeta = JSON.parse(String(form.get("metadata")));
  const formFile = form.get("worker.js") as File;
  const assets = Object.keys(servedAssets(release));
  let meta: unknown = null;
  let metaErr = false;
  try {
    meta = workerMetadata(release, spec, {
      dbId: "db-1",
      assetsJwt: "jwt-1",
      upload: "up-1",
      ...(h.hasOptionalWorkerFields ? { secrets: { SESSION_SECRET: "s1", EXTRA_SECRET: "s2" } } : {}),
      deployer: h.hasDeployer,
    });
  } catch {
    metaErr = true;
  }
  const sampleBytes = new TextEncoder().encode("hello");
  return {
    tags: [WORKER_TAG, DEPLOYER_TAG, deployerName("erga-app")],
    formMeta,
    formFileName: formFile.name,
    formFileType: formFile.type,
    formFileText: await formFile.text(),
    assets,
    meta,
    metaErr,
    facts: deployFacts(spec.target, spec.settings),
    bucket: bucketName("erga-app", "DOC_FILES"),
    hashes: [
      await assetHash("/app.js", sampleBytes),
      await assetHash("/README", sampleBytes),
      await assetHash("/dir.v1/noext", sampleBytes),
    ],
    types: [typeOf("/a.HTML"), typeOf("/a.svg"), typeOf("/a.woff2"), typeOf("/a.webmanifest"), typeOf("/a.unknown"), typeOf("/noext")],
  };
}

defineOracle<FormHistory, FormHistory, ReturnType<typeof runToyWorkerForm>>({
  id: "deploy.cloudflare.deployer-worker-form",
  owns: ["deploy/hosts/cloudflare/deployer/worker-form.ts"],
  law: {
    id: "deploy.cloudflare.deployer-worker-form.law",
    statement:
      "deployerForm, servedAssets, workerMetadata, deployFacts, bucketName, assetHash, and typeOf assemble target-specific Cloudflare Worker/deployer upload metadata preserving existing secrets, stripping /_headers from assets into assets.config._headers, binding PAGES_DOMAIN/DEPLOYER/R2/D1/DO/passed bindings, and hashing assets deterministically.",
    authority: "deploy/hosts/cloudflare/deployer/worker-form.ts",
  },
  arbitrary: Arbitrary.schema(FormHistorySchema),
  histories: {
    fixedSeeds: [691],
    runs: 20,
    random: true,
    fixed: [
      {
        name: "full-options-with-key-deployer-headers",
        history: {
          hasKey: true,
          hasDeployer: true,
          hasHeaders: true,
          hasPagesDomain: true,
          hasOptionalFacts: true,
          hasOptionalWorkerFields: true,
          missingPassedBinding: false,
        },
      },
      {
        name: "minimal-no-key-keeps-secrets",
        history: {
          hasKey: false,
          hasDeployer: false,
          hasHeaders: false,
          hasPagesDomain: false,
          hasOptionalFacts: false,
          hasOptionalWorkerFields: false,
          missingPassedBinding: false,
        },
      },
      {
        name: "missing-passed-binding-throws",
        history: {
          hasKey: false,
          hasDeployer: false,
          hasHeaders: false,
          hasPagesDomain: false,
          hasOptionalFacts: false,
          hasOptionalWorkerFields: false,
          missingPassedBinding: true,
        },
      },
    ],
  },
  model: runToyWorkerForm,
  targets: [
    { name: "real", kind: "real", drive: async (h, obs) => obs("out", await runRealWorkerForm(h)) },
    { name: "toy", kind: "toy", drive: (h, obs) => obs("out", runToyWorkerForm(h)) },
  ],
  differential: { against: ["real", "toy"], project: (t) => t.find((o) => o.checkpoint == "out")?.value },
  check: (_h, trace, expected) => {
    const actual = trace.find((o: Observation) => o.checkpoint == "out")?.value;
    if (!actual) return violation("deploy.cloudflare.deployer-worker-form.law", "out", "missing out");
    return differs("deploy.cloudflare.deployer-worker-form.law", "out", actual, expected, "worker-form diverged") ?? pass;
  },
  calibrations: [
    {
      name: "catches-missing-keep-bindings-wiping-secrets",
      law: "deploy.cloudflare.deployer-worker-form.law",
      difference: /diverged/,
      history: "minimal-no-key-keeps-secrets",
      corrupt: (t) =>
        t.map((o) => (o.checkpoint == "out" ? { ...o, value: { ...(o.value as Record<string, unknown>), tags: ["wrong"] } } : o)),
    },
  ],
  determinism: true,
});
