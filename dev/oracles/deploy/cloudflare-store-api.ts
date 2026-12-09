// Oracles for deploy/hosts/cloudflare/deployer/{store,cloudflare-api}.ts:
//   1. `deploy.cloudflare.deployer-store`: differential real-vs-toy for DeployerState Durable Object single-run
//      locking (LOCK_MS = 5 min), state put/take, independent token/renewed persistence, and storeOf stub wiring.
//   2. `deploy.cloudflare.api-client`: Cloudflare request/has/call/explain covering token renewal fn, bearer
//      override, FormData/Blob/JSON payloads, secret redaction in quoted() errors, allow404, success:false, need,
//      schema validation, Range bytes=0-0 + body cancel in has(), and all explain() status/code classes.
// Imported by dev/oracles/deploy/deploy-cloudflare.oracle.test.ts.

import { Arbitrary, Effect, Schema } from "effect";
import type { DeployError, Fetch } from "../../../deploy/deployer/http.ts";
import { API, Cloudflare, explain } from "../../../deploy/hosts/cloudflare/deployer/cloudflare-api.ts";
import { DeployerState, LOCK_MS, type Renewed, storeOf } from "../../../deploy/hosts/cloudflare/deployer/store.ts";
import type { Env, State } from "../../../deploy/hosts/cloudflare/deployer/worker.ts";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";

function checkEq(bad: string[], label: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) != JSON.stringify(expected)) {
    bad.push(`${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
}

// ============================================================================
// Law 1: deploy/hosts/cloudflare/deployer/store.ts (`DeployerState` + `storeOf`)
// ============================================================================

const StoreOpSchema = Schema.Union([
  Schema.Struct({ t: Schema.Literal("take"), dt: Schema.Literals([0, 10_000, 299_999, 300_000]) }),
  Schema.Struct({ t: Schema.Literal("put"), head: Schema.Literals(["sha-1", "sha-2"]), keepLock: Schema.Boolean }),
  Schema.Struct({ t: Schema.Literal("setToken"), token: Schema.Literals(["enc-1", "enc-2"]) }),
  Schema.Struct({ t: Schema.Literal("setRenewed"), version: Schema.Literals(["v1", "v2"]), why: Schema.Literals(["", "err"]) }),
  Schema.Struct({ t: Schema.Literal("saysEmpty") }),
]);
const StoreHistorySchema = Schema.Struct({
  ops: Schema.Array(StoreOpSchema).check(Schema.isMinLength(1), Schema.isMaxLength(12)),
});
type StoreHistory = typeof StoreHistorySchema.Type;

function makeToyStore(h: StoreHistory) {
  let now = 1_000_000;
  let state: State = {};
  let token: string | null = null;
  let renewed: Renewed | null = null;
  const out: unknown[] = [];
  for (const op of h.ops) {
    if (op.t == "take") {
      now += op.dt;
      if (state.lock && now - state.lock < 300_000) out.push(null);
      else {
        state = { ...state, lock: now };
        out.push({ ...state });
      }
    } else if (op.t == "put") {
      state = { head: op.head, ...(op.keepLock && state.lock ? { lock: state.lock } : {}) };
      out.push("put");
    } else if (op.t == "setToken") {
      token = op.token;
      out.push({ token, renewed, head: state.head ?? null });
    } else if (op.t == "setRenewed") {
      renewed = { at: now, version: op.version, why: op.why || null };
      out.push({ token, renewed, head: state.head ?? null });
    } else {
      out.push({ token, renewed, head: state.head ?? null });
    }
  }
  return { lockMs: 300_000, idName: "state", allPost: true, out };
}

async function runRealStore(h: StoreHistory) {
  const mem = new Map<string, unknown>();
  const doObj = new DeployerState({
    storage: {
      get: async (k) => (mem.has(k) ? structuredClone(mem.get(k)) : undefined),
      put: async (k, v) => {
        mem.set(k, structuredClone(v));
      },
    },
  });
  let seenIdName = "";
  let allPost = true;
  const env: Pick<Env, "STATE"> = {
    STATE: {
      idFromName(name: string) {
        seenIdName = name;
        return name;
      },
      get() {
        return {
          fetch: (url: string, init?: RequestInit) => {
            if (init?.method != "POST") allPost = false;
            return doObj.fetch(new Request(url, init));
          },
        };
      },
    },
  };
  const store = storeOf(env);
  let now = 1_000_000;
  let lastLock: number | undefined;
  const out: unknown[] = [];
  for (const op of h.ops) {
    if (op.t == "take") {
      now += op.dt;
      const got = await store.take(now);
      if (got) lastLock = got.lock;
      out.push(got);
    } else if (op.t == "put") {
      const next: State = { head: op.head, ...(op.keepLock && lastLock ? { lock: lastLock } : {}) };
      await store.put(next);
      lastLock = next.lock;
      out.push("put");
    } else if (op.t == "setToken") {
      out.push(await store.says({ token: op.token }));
    } else if (op.t == "setRenewed") {
      out.push(await store.says({ renewed: { at: now, version: op.version, why: op.why || null } }));
    } else {
      out.push(await store.says());
    }
  }
  return { lockMs: LOCK_MS, idName: seenIdName, allPost, out };
}

defineOracle<StoreHistory, StoreHistory, ReturnType<typeof makeToyStore>>({
  id: "deploy.cloudflare.deployer-store",
  owns: ["deploy/hosts/cloudflare/deployer/store.ts"],
  law: {
    id: "deploy.cloudflare.deployer-store.law",
    statement:
      "DeployerState and storeOf enforce a 5-minute (LOCK_MS) single-run lock on take(), reclaim it at exact LOCK_MS expiry, and persist token and renewed independently of full state put() overwrites.",
    authority: "deploy/hosts/cloudflare/deployer/store.ts",
  },
  arbitrary: Arbitrary.schema(StoreHistorySchema),
  histories: {
    fixedSeeds: [771, 772],
    runs: 30,
    random: true,
    fixed: [
      {
        name: "lock-held-until-exact-lock-ms-boundary-and-token-survives-put",
        history: {
          ops: [
            { t: "setToken", token: "enc-1" },
            { t: "take", dt: 0 },
            { t: "take", dt: 299_999 },
            { t: "take", dt: 10_000 },
            { t: "put", head: "sha-1", keepLock: false },
            { t: "setRenewed", version: "v1", why: "" },
            { t: "saysEmpty" },
          ],
        },
      },
      {
        name: "exact-300000ms-reclaims-lock",
        history: {
          ops: [
            { t: "take", dt: 0 },
            { t: "take", dt: 300_000 },
            { t: "put", head: "sha-2", keepLock: true },
            { t: "take", dt: 0 },
          ],
        },
      },
    ],
  },
  model: makeToyStore,
  targets: [
    { name: "real", kind: "real", drive: async (h, obs) => obs("out", await runRealStore(h)) },
    { name: "toy", kind: "toy", drive: (h, obs) => obs("out", makeToyStore(h)) },
  ],
  differential: { against: ["real", "toy"], project: (t) => t.find((o) => o.checkpoint == "out")?.value },
  check: (_h, trace, expected) => {
    const actual = trace.find((o: Observation) => o.checkpoint == "out")?.value;
    if (!actual) return violation("deploy.cloudflare.deployer-store.law", "out", "missing out");
    return differs("deploy.cloudflare.deployer-store.law", "out", actual, expected, "deployer store diverged") ?? pass;
  },
  calibrations: [
    {
      name: "catches-put-wiping-sealed-token",
      law: "deploy.cloudflare.deployer-store.law",
      difference: /diverged/,
      history: "lock-held-until-exact-lock-ms-boundary-and-token-survives-put",
      corrupt: (t) => t.map((o) => (o.checkpoint == "out" ? { ...o, value: { ...(o.value as Record<string, unknown>), lockMs: 1 } } : o)),
    },
  ],
  determinism: true,
});

// ============================================================================
// Law 2: deploy/hosts/cloudflare/deployer/cloudflare-api.ts
// ============================================================================

const ApiScenarioSchema = Schema.Literals(["requestPayloadsRedactionAndSchema", "hasAndExplainMatrix"]);
type ApiScenario = typeof ApiScenarioSchema.Type;

async function failOf<A>(eff: Effect.Effect<A, DeployError>): Promise<{ message: string; status: number } | null> {
  return Effect.runPromise(
    Effect.match(eff, {
      onFailure: (err) => ({ message: err.message, status: err.status }),
      onSuccess: () => null,
    })
  );
}

async function runApiScenario(scenario: ApiScenario): Promise<string[]> {
  const bad: string[] = [];
  if (scenario == "requestPayloadsRedactionAndSchema") {
    checkEq(bad, "api-base-url", API, "https://api.cloudflare.com/client/v4");
    const calls: { url: string; method: string; auth: string | null; ct: string | null; body: unknown }[] = [];
    let tokCount = 0;
    const responses: ((url: string) => Response | Promise<Response>)[] = [];
    const fakeFetch: Fetch = async (url, init) => {
      const hdrs = new Headers(init?.headers);
      calls.push({
        url: String(url),
        method: init?.method ?? "GET",
        auth: hdrs.get("authorization"),
        ct: hdrs.get("content-type"),
        body: init?.body,
      });
      return responses.shift()!(String(url));
    };
    const cf = new Cloudflare(() => `tok-${++tokCount}`, fakeFetch);

    // 1. JSON body, FormData, typed Blob, untyped Blob, bearer override, schema decode
    responses.push(() => Response.json({ success: true, result: { id: "db-1" }, errors: null, messages: null }));
    const r1 = await Effect.runPromise(
      cf.request("POST", "/accounts/a/d1", "make db", { name: "erga" }, { schema: Schema.Struct({ id: Schema.String }) })
    );
    checkEq(
      bad,
      "json-schema-ok",
      [r1, calls[0].url, calls[0].auth, calls[0].ct, calls[0].body],
      [{ id: "db-1" }, `${API}/accounts/a/d1`, "Bearer tok-1", "application/json", '{"name":"erga"}']
    );

    const fd = new FormData();
    fd.set("a", "1");
    responses.push(() => Response.json({ success: true, result: "ok" }));
    await cf.call("PUT", "/upload", "upload form", fd, { bearer: "override-jwt" });
    checkEq(
      bad,
      "formdata-and-bearer-override",
      [calls[1].auth, calls[1].ct, calls[1].body instanceof FormData],
      ["Bearer override-jwt", null, true]
    );

    responses.push(() => Response.json({ success: true, result: null }));
    const blobNoType = new Blob(["abc"]);
    const rBlob1 = await cf.call("PUT", "/obj1", "put blob", blobNoType);
    responses.push(() => Response.json({ success: true, result: "typed" }));
    const blobTyped = new Blob(["abc"], { type: "text/plain" });
    const rBlob2 = await cf.call("PUT", "/obj2", "put typed blob", blobTyped);
    checkEq(bad, "blob-content-types", [rBlob1, calls[2].ct, rBlob2, calls[3].ct], [null, "application/null", "typed", blobTyped.type]);

    // 2. allow404 true vs false
    responses.push(() => new Response("not found", { status: 404 }));
    checkEq(
      bad,
      "allow404-returns-null-and-no-content-type",
      [await cf.call("GET", "/missing", "read item", undefined, { allow404: true }), calls[4].ct, calls[4].body],
      [null, null, undefined]
    );
    responses.push(() => Response.json({ success: false, errors: [{ code: 7003, message: "No route" }] }, { status: 404 }));
    const e404 = await failOf(cf.request("GET", "/missing", "read item"));
    checkEq(bad, "404-without-allow404-fails", [e404?.status, e404?.message.includes("No route [code 7003]")], [404, true]);

    // 3. Non-JSON 200 error redacts secrets in quoted() and truncates strictly >400 chars (exact 400 is not truncated)
    const exact400 = "z".repeat(400);
    responses.push(() => new Response(exact400, { status: 200 }));
    const e400Len = await failOf(cf.request("GET", "/len400", "check len"));
    checkEq(bad, "quoted-400-not-truncated", [e400Len?.message.includes(`“${exact400}”`), e400Len?.message.includes("…")], [true, false]);
    const secretHtml = `proxy error {"jwt":"SECRET_JWT","token":"SECRET_TOK","access_token":"AT","refresh_token":"RT","signed_url":"SU","upload_url":"UU"} ${"x".repeat(450)}`;
    responses.push(() => new Response(secretHtml, { status: 200 }));
    const eNonJson = await failOf(cf.request("GET", "/x", "check health"));
    checkEq(
      bad,
      "non-json-redacts-all-secrets-and-truncates",
      [
        eNonJson?.status,
        eNonJson?.message.includes("SECRET_JWT"),
        eNonJson?.message.includes("SECRET_TOK"),
        eNonJson?.message.includes('"jwt": "…"'),
        eNonJson?.message.includes('"upload_url": "…"'),
        eNonJson?.message.includes("…”. Try again"),
      ],
      [200, false, false, true, true, true]
    );

    // Static string token in request() + function token in has()
    let fnHasAuth: string | null = null;
    const cfFnHas = new Cloudflare(
      () => "fn-tok",
      async (_u, init) => {
        fnHasAuth = new Headers(init?.headers).get("authorization");
        return new Response("ok", { status: 200 });
      }
    );
    checkEq(bad, "fn-token-in-has", [await Effect.runPromise(cfFnHas.has("/k", "check")), fnHasAuth], [true, "Bearer fn-tok"]);
    let strReqAuth: string | null = null;
    const cfStrReq = new Cloudflare("str-tok", async (_u, init) => {
      strReqAuth = new Headers(init?.headers).get("authorization");
      return Response.json({ success: true, result: "ok" });
    });
    checkEq(bad, "str-token-in-request", [await cfStrReq.call("GET", "/k", "read"), strReqAuth], ["ok", "Bearer str-tok"]);

    // 4. Empty 200 with `need` quotes "nothing"; success:false on 200 fails; schema mismatch fails; network failure fails
    responses.push(() => new Response("", { status: 200 }));
    const eNeed = await failOf(cf.request("POST", "/sess", "start upload", undefined, { need: "an upload token" }));
    checkEq(
      bad,
      "need-empty-quotes-nothing",
      [eNeed?.status, eNeed?.message.includes("no an upload token") && eNeed?.message.includes("nothing")],
      [200, true]
    );

    responses.push(() => Response.json({ success: false, errors: [{ code: 10000, message: "Auth error" }, "ignored"] }, { status: 200 }));
    const eSuccFalse = await failOf(cf.request("POST", "/op", "edit worker"));
    checkEq(
      bad,
      "success-false-200-fails",
      [eSuccFalse?.status, eSuccFalse?.message.includes("doesn't have that permission")],
      [200, true]
    );

    responses.push(() => Response.json({ success: false }, { status: 400 }));
    const eNoErrs = await failOf(cf.request("POST", "/op", "edit worker"));
    checkEq(bad, "missing-errors-array-uses-empty", [eNoErrs?.status, eNoErrs?.message.includes("(it answered 400)")], [400, true]);

    responses.push(() => Response.json({ success: false, errors: [{ message: "only-msg" }, { code: 42 }] }, { status: 400 }));
    const ePartialErrs = await failOf(cf.request("POST", "/op", "edit worker"));
    checkEq(
      bad,
      "partial-error-fields-default",
      [
        ePartialErrs?.message.includes("only-msg"),
        !ePartialErrs?.message.includes("[code undefined]"),
        ePartialErrs?.message.includes("[code 42]"),
      ],
      [true, true, true]
    );

    responses.push(() => Response.json({ success: true, result: { id: 123 } }));
    const eSchema = await failOf(cf.request("GET", "/item", "read item", undefined, { schema: Schema.Struct({ id: Schema.String }) }));
    checkEq(bad, "schema-mismatch-fails", [eSchema?.status, eSchema?.message.includes("doesn't understand")], [200, true]);

    responses.push(() => Promise.reject(new Error("DNS failed")));
    const eNet = await failOf(cf.request("GET", "/net", "reach api"));
    checkEq(bad, "network-fail", [eNet?.status, eNet?.message.includes("DNS failed")], [0, true]);
    return bad;
  }

  // hasAndExplainMatrix
  let cancelled = 0;
  const hasReqs: { range: string | null; auth: string | null }[] = [];
  const hasResps: (() => Response | Promise<Response>)[] = [
    () => {
      const r = new Response("x", { status: 206 });
      const orig = r.body!.cancel.bind(r.body);
      r.body!.cancel = () => {
        cancelled++;
        return orig();
      };
      return r;
    },
    () => new Response("", { status: 404 }),
    () => new Response("", { status: 403 }),
    () => Promise.reject(new Error("conn reset")),
    () => ({ ok: true, status: 206, body: null }) as unknown as Response,
  ];
  const cfStr = new Cloudflare("static-tok", async (_u, init) => {
    const hdrs = new Headers(init?.headers);
    hasReqs.push({ range: hdrs.get("range"), auth: hdrs.get("authorization") });
    return hasResps.shift()!();
  });
  checkEq(
    bad,
    "has-206-true-and-cancels",
    [await Effect.runPromise(cfStr.has("/r2/a", "check file")), cancelled, hasReqs[0]],
    [true, 1, { range: "bytes=0-0", auth: "Bearer static-tok" }]
  );
  checkEq(bad, "has-404-false", await Effect.runPromise(cfStr.has("/r2/b", "check file")), false);
  const eHas403 = await failOf(cfStr.has("/r2/c", "check file"));
  checkEq(bad, "has-403-fails", [eHas403?.status, eHas403?.message.includes("doesn't have that permission")], [403, true]);
  const eHasNet = await failOf(cfStr.has("/r2/d", "check file"));
  checkEq(bad, "has-net-fails", [eHasNet?.status, eHasNet?.message.includes("conn reset")], [0, true]);
  checkEq(bad, "has-null-body-ok", await Effect.runPromise(cfStr.has("/r2/e", "check file")), true);

  // explain() full status + code matrix
  checkEq(
    bad,
    "explain-401-and-codes",
    [
      explain("deploy", 401, []).includes("expired or revoked") && !explain("deploy", 401, []).includes("Cloudflare said"),
      explain("deploy", 200, [{ code: 1000, message: "bad" }]).includes("bad [code 1000]"),
      explain("deploy", 200, [{ code: 9109, message: "tok" }]).includes("expired or revoked"),
      explain("deploy", 200, [{ code: 6003, message: "hdr" }]).includes("expired or revoked"),
    ],
    [true, true, true, true]
  );
  checkEq(
    bad,
    "explain-403-and-codes",
    [
      explain("deploy", 403, []).includes("doesn't have that permission") && !explain("deploy", 403, []).includes("Cloudflare said"),
      explain("deploy", 403, [
        { code: 1, message: "a" },
        { code: 2, message: "b" },
      ]).includes("(Cloudflare said: a [code 1]; b [code 2])"),
      explain("deploy", 200, [{ code: 10000, message: "auth" }]).includes("doesn't have that permission"),
      explain("deploy", 200, [{ code: 9103, message: "scope" }]).includes("doesn't have that permission"),
    ],
    [true, true, true, true]
  );
  checkEq(
    bad,
    "explain-429-5xx-400",
    [
      explain("deploy", 429, [{ code: 0, message: "rate" }]).includes("slow down") &&
        explain("deploy", 429, [{ code: 0, message: "rate" }]).includes("(Cloudflare said: rate)"),
      explain("deploy", 429, []).includes("Cloudflare said"),
      explain("deploy", 500, []).includes("problem on its side") && explain("deploy", 500, []).includes("(it answered 500)"),
      explain("deploy", 502, []).includes("(it answered 502)"),
      explain("deploy", 500, [{ code: 500, message: "err" }]).includes("err [code 500]"),
      explain("deploy", 400, []).includes("(it answered 400)"),
      explain("deploy", 400, [{ code: 0, message: "bad req" }]).includes("refused to deploy: bad req."),
    ],
    [true, false, true, true, true, true, true]
  );
  return bad;
}

defineOracle<{ scenario: ApiScenario }, { scenario: ApiScenario }, null>({
  id: "deploy.cloudflare.api-client",
  owns: ["deploy/hosts/cloudflare/deployer/cloudflare-api.ts"],
  law: {
    id: "deploy.cloudflare.api-client.law",
    statement:
      "Cloudflare client handles renewable tokens, bearer overrides, FormData/Blob/JSON bodies, allow404, need, schema validation, Range bytes=0-0 body-cancelled has(), redacts secrets in quoted non-JSON/empty errors, and classifies all explain() error codes.",
    authority: "deploy/hosts/cloudflare/deployer/cloudflare-api.ts",
  },
  histories: {
    fixed: [
      { name: "request-payloads-redaction-and-schema", history: { scenario: "requestPayloadsRedactionAndSchema" } },
      { name: "has-and-explain-matrix", history: { scenario: "hasAndExplainMatrix" } },
    ],
  },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: async (h, obs) => obs("failures", await runApiScenario(h.scenario)) }],
  check: (_h, trace) => {
    const f = (trace.find((o: Observation) => o.checkpoint == "failures")?.value as string[] | undefined) ?? ["missing"];
    return f.length ? violation("deploy.cloudflare.api-client.law", "failures", f.join("; "), { actual: f, expected: [] }) : pass;
  },
  calibrations: [
    {
      name: "catches-unredacted-jwt-in-error",
      law: "deploy.cloudflare.api-client.law",
      difference: /non-json-redacts/,
      history: "request-payloads-redaction-and-schema",
      corrupt: (t) => t.map((o) => (o.checkpoint == "failures" ? { ...o, value: ["non-json-redacts-all-secrets-and-truncates"] } : o)),
    },
  ],
  determinism: true,
});
