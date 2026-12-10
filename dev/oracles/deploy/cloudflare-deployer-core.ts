// Oracle for deploy/hosts/cloudflare/deployer/token.ts (`deploy.cloudflare.deployer-token`): tokenProblem
// verification/scope refusal matrix, AES-GCM seal/open (including malformed base64 returning null), and answer()
// POST/GET token handling without leaking secrets. It holds the fix of open().
// Imported by dev/oracles/deploy/deploy-cloudflare.oracle.test.ts.

import { Schema } from "effect";
import { answer, open, seal, tokenProblem } from "../../../deploy/hosts/cloudflare/deployer/token.ts";
import { defineOracle, type Observation, pass, violation } from "../index.ts";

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
