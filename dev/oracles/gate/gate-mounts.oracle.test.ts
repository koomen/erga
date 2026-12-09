// Erga Oracle suite for Gate Mounts (`web.ts`, `aws/lambda.ts`, `aws/cloudfront.ts`).

import { mock } from "bun:test";
import { Arbitrary, Schema } from "effect";
import {
  ASK,
  CALLER,
  CALLBACK,
  type Config,
  EXCHANGE,
  FORM,
  FRONT,
  GATE_COOKIES,
  GATE_HEADERS,
  IDENTITY,
  seal,
  signInCookies,
  TOKEN,
} from "../../../gate/core.ts";
import { fromFront, handle, parseCookies, readCaller, reqOf, writeCaller } from "../../../gate/mounts/web.ts";
import { webPort } from "../../../gate/port.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { ALICE, buildConfig } from "./drivers-auth.ts";
import { parseSetCookie, TEST_KEY } from "./harness.ts";

mock.module("cloudfront", () => ({
  default: { kvs: () => ({ get: async (k: string) => (k === "key" ? TEST_KEY : null) }) },
}));
const cfMod = await import("../../../gate/mounts/aws/cloudfront.ts");
const lambdaMod = await import("../../../gate/mounts/aws/lambda.ts");

const con = <H>(name: string, enters: readonly string[], build: () => H) => ({ name, bases: 1, enters, build });
const b64u = (v: unknown) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");

// ============================================================================
// Oracle 8: Web Mount, AWS Lambda@Edge, and CloudFront Adapter Isolation
// ============================================================================

const MountScenarioSchema = Schema.Struct({
  scenario: Schema.Literals([
    "fromFrontValidation",
    "webIsolationAndCaller",
    "webAskOutWithArgNoConflict",
    "webAskCodeAndToken",
    "webExchangeOkAndFail",
    "webBodyLimitAndType",
    "lambdaTokenAndRegister",
    "lambdaCallbackOkAndFail",
    "cloudfrontAdapter",
    "cloudfrontQueryDup",
  ]),
  variant: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })),
});
type MountScenarioPlan = Schema.Schema.Type<typeof MountScenarioSchema>;

defineOracle<MountScenarioPlan, MountScenarioPlan, { ok: true }>({
  id: "gate.mounts-web-and-aws",
  owns: ["gate/mounts/web.ts", "gate/mounts/aws/lambda.ts", "gate/mounts/aws/cloudfront.ts"],
  law: {
    id: "gate.mounts-isolation",
    statement:
      "Web, Lambda@Edge, and CloudFront mounts strip all gate cookies/headers/Bearer/Access tokens before upstream, never emit live member cookies alongside sign-out ('out' or 'out <arg>'), clear __Host-signin directly on Lambda 400 callback failure, and round-trip CloudFront events/cookies safely.",
    authority: "gate/mounts/web.ts, gate/mounts/aws/lambda.ts, gate/mounts/aws/cloudfront.ts, server/identity/admit.ts:71",
  },
  arbitrary: Arbitrary.schema(MountScenarioSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 27,
    constructed: [
      con("from-front", ["fromFrontValidation"], () => ({ scenario: "fromFrontValidation", variant: 0 })),
      con("web-isolation", ["webIsolationAndCaller"], () => ({ scenario: "webIsolationAndCaller", variant: 0 })),
      con("web-ask-out-arg", ["webAskOutWithArgNoConflict"], () => ({ scenario: "webAskOutWithArgNoConflict", variant: 1 })),
      con("web-ask-code-token", ["webAskCodeAndToken"], () => ({ scenario: "webAskCodeAndToken", variant: 0 })),
      con("web-exchange", ["webExchangeOkAndFail"], () => ({ scenario: "webExchangeOkAndFail", variant: 0 })),
      con("web-body", ["webBodyLimitAndType"], () => ({ scenario: "webBodyLimitAndType", variant: 0 })),
      con("lambda-forms", ["lambdaTokenAndRegister"], () => ({ scenario: "lambdaTokenAndRegister", variant: 0 })),
      con("lambda-callback", ["lambdaCallbackOkAndFail"], () => ({ scenario: "lambdaCallbackOkAndFail", variant: 0 })),
      con("cf-adapter", ["cloudfrontAdapter"], () => ({ scenario: "cloudfrontAdapter", variant: 0 })),
      con("cf-query-dup", ["cloudfrontQueryDup"], () => ({ scenario: "cloudfrontQueryDup", variant: 0 })),
    ],
  },
  states: [
    "fromFrontValidation",
    "webIsolationAndCaller",
    "webAskOutWithArgNoConflict",
    "webAskCodeAndToken",
    "webExchangeOkAndFail",
    "webBodyLimitAndType",
    "lambdaTokenAndRegister",
    "lambdaCallbackOkAndFail",
    "cloudfrontAdapter",
    "cloudfrontQueryDup",
  ],
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        observe("reach", plan.scenario);
        const cfg: Config = buildConfig({ https: true, open: false, topology: "cross", idpMode: "single" });
        const nowMs = Date.now();
        const nowS = Math.floor(nowMs / 1000);
        const [shellRaw] = await signInCookies(nowMs, cfg, webPort, ALICE);
        const shellVal = parseSetCookie(shellRaw!).value;

        switch (plan.scenario) {
          case "fromFrontValidation": {
            const key = "f".repeat(32);
            const rGood = new Request("https://erga.example.com/app", { headers: { [FRONT]: key, "x-keep": "1" } });
            const outGood = fromFront(rGood, key);
            const rBad = new Request("https://erga.example.com/app", { headers: { [FRONT]: "wrong" } });
            const rShort = new Request("https://erga.example.com/app", { headers: { [FRONT]: "short" } });
            const pc = parseCookies("a=1; a=2; badpart; =noname; constructor=ok; __proto__=safe; b = 3 ");
            const wc = writeCaller(
              { kind: "person", p: "sso", sub: "u1", email: "a@example.com", name: "Ada", i: nowMs, e: nowS + 3600 },
              webPort
            );
            const rcOk = readCaller(new Request("https://erga.example.com/", { headers: { [CALLER]: wc } }), webPort);
            const rcBad = readCaller(new Request("https://erga.example.com/", { headers: { [CALLER]: "not-b64" } }), webPort);
            const rcNoKind = readCaller(new Request("https://erga.example.com/", { headers: { [CALLER]: webPort.enc("{}") } }), webPort);
            const ownVal = (k: string) => (Object.getOwnPropertyDescriptor(pc, k)?.value as string[] | undefined)?.[0];
            observe(
              "ok",
              outGood !== null &&
                outGood.headers.get(FRONT) === null &&
                outGood.headers.get("x-keep") === "1" &&
                fromFront(rBad, key) === null &&
                fromFront(rShort, "short") === null &&
                pc.a?.join(",") === "1,2" &&
                !("" in pc) &&
                !("badpart" in pc) &&
                ownVal("constructor") === "ok" &&
                ownVal("__proto__") === "safe" &&
                pc.b?.[0] === "3" &&
                rcOk.kind === "person" &&
                rcBad.kind === "none" &&
                rcNoKind.kind === "none"
            );
            break;
          }
          case "webIsolationAndCaller": {
            const headers: Record<string, string> = {
              "sec-fetch-dest": "document",
              cookie: `${GATE_COOKIES(cfg)
                .map((n) => `${n}=${n === "__Host-erga" ? shellVal : "val"}`)
                .join("; ")}; keep=yes; k2=two`,
              "cf-access-jwt-assertion": "forged-access",
              authorization: "Basic dXNlcjpwYXNz",
            };
            for (const h of GATE_HEADERS) headers[h] = "spoofed";
            let seenHeaders = null as Headers | null;
            const res = await handle(new Request(`https://${cfg.shell}/documents`, { headers }), {
              config: () => cfg,
              port: webPort,
              exchange: async () => new Response("no", { status: 500 }),
              upstream: async (req) => {
                seenHeaders = req.headers;
                return new Response("ok", { status: 200, headers: { [ASK]: "unknown-verb" } });
              },
            });
            const resNoMemberCookie = res.headers.getSetCookie().length === 0;
            const hdrs = seenHeaders as Headers | null;
            const caller = hdrs ? readCaller(new Request("https://erga.example.com/", { headers: hdrs }), webPort) : null;
            const strippedAllGate =
              hdrs !== null &&
              GATE_HEADERS.filter((h) => h !== CALLER).every((h) => hdrs.get(h) === null) &&
              hdrs.get("cf-access-jwt-assertion") === null &&
              hdrs.get("cookie") === "keep=yes; k2=two" &&
              hdrs.get("authorization") === "Basic dXNlcjpwYXNz";
            // Also check agent Bearer is stripped & cookie header deleted when only gate cookies present
            const tok = await seal(webPort, TEST_KEY, "a", { p: "sso", sub: "u1", g: "g1" }, nowS + 300);
            let seenAuth: string | null = "untouched";
            let seenCookieOnlyGate: string | null = "untouched";
            const apiRes = await handle(
              new Request(`https://${cfg.shell}/api/x`, { headers: { authorization: `Bearer ${tok}`, cookie: `__Host-erga=${shellVal}` } }),
              {
                config: () => cfg,
                port: webPort,
                exchange: async () => new Response("no", { status: 500 }),
                upstream: async (req) => {
                  seenAuth = req.headers.get("authorization");
                  seenCookieOnlyGate = req.headers.get("cookie");
                  return new Response("api-ok");
                },
              }
            );
            const unauthRes = await handle(new Request(`https://${cfg.shell}/api/x`), {
              config: () => cfg,
              port: webPort,
              exchange: async () => new Response("no", { status: 500 }),
              upstream: async () => new Response("no"),
            });
            const optRes = await handle(new Request(`https://${cfg.shell}/oauth/token`, { method: "OPTIONS" }), {
              config: () => cfg,
              port: webPort,
              exchange: async () => new Response("no", { status: 500 }),
              upstream: async () => new Response("no"),
            });
            observe(
              "ok",
              res.status === 200 &&
                res.headers.get(ASK) === null &&
                resNoMemberCookie &&
                strippedAllGate &&
                caller?.kind === "person" &&
                seenAuth === null &&
                seenCookieOnlyGate === null &&
                (await apiRes.text()) === "api-ok" &&
                unauthRes.status === 401 &&
                (await unauthRes.text()).length > 0 &&
                optRes.status === 204 &&
                (await optRes.text()) === ""
            );
            break;
          }
          case "webAskOutWithArgNoConflict": {
            const askVal = plan.variant % 2 === 0 ? "out" : "out extra";
            const res = await handle(
              new Request(`https://${cfg.shell}/documents`, {
                headers: { "sec-fetch-dest": "document", cookie: `__Host-erga=${shellVal}` },
              }),
              {
                config: () => cfg,
                port: webPort,
                exchange: async () => new Response("no", { status: 500 }),
                upstream: async () => new Response("bye", { status: 200, headers: { [ASK]: askVal } }),
              }
            );
            const setCookies = res.headers.getSetCookie().map(parseSetCookie);
            const clearsShell = setCookies.some((c) => c.name === "__Host-erga" && c.maxAge === 0);
            const setsLiveMember = setCookies.some((c) => (c.name === "__Host-vouch" || c.name === "member") && c.maxAge !== 0);
            observe("ok", res.headers.get(ASK) === null && clearsShell && !setsLiveMember);
            break;
          }
          case "webAskCodeAndToken": {
            const res = await handle(
              new Request(`https://${cfg.shell}/api/tokens`, {
                method: "POST",
                headers: { "sec-fetch-site": "same-origin", cookie: `__Host-erga=${shellVal}` },
              }),
              {
                config: () => cfg,
                port: webPort,
                exchange: async () => new Response("no", { status: 500 }),
                upstream: async () => new Response("minted", { status: 200, headers: { [ASK]: `token g9 ${nowS + 600}` } }),
              }
            );
            const ch = await webPort.sha256("v".repeat(43));
            const authzUrl = `https://${cfg.shell}/oauth/authorize?response_type=code&client_id=c1&redirect_uri=${encodeURIComponent("http://localhost:9999/cb")}&code_challenge=${ch}&code_challenge_method=S256&state=st`;
            const resCode = await handle(
              new Request(authzUrl, { method: "POST", headers: { "sec-fetch-site": "same-origin", cookie: `__Host-erga=${shellVal}` } }),
              {
                config: () => cfg,
                port: webPort,
                exchange: async () => new Response("no", { status: 500 }),
                upstream: async () => new Response("ignored", { status: 200, headers: { [ASK]: "code g9" } }),
              }
            );
            observe(
              "ok",
              res.status === 200 &&
                !!res.headers.get(TOKEN) &&
                res.headers.get(ASK) === null &&
                resCode.status === 302 &&
                (resCode.headers.get("location") ?? "").includes("code=")
            );
            break;
          }
          case "webExchangeOkAndFail": {
            const start = await handle(new Request(`https://${cfg.shell}/_edge/sign-in?next=/docs`), {
              config: () => cfg,
              port: webPort,
              exchange: async () => new Response("no", { status: 500 }),
              upstream: async () => new Response("no", { status: 500 }),
            });
            const stateCookie = parseSetCookie(start.headers.getSetCookie()[0]!).value;
            const st = new URL(start.headers.get("location")!).searchParams.get("state")!;
            const cbFail = await handle(
              new Request(`https://${cfg.shell}${CALLBACK}?code=bad&state=${st}`, { headers: { cookie: `__Host-signin=${stateCookie}` } }),
              {
                config: () => cfg,
                port: webPort,
                exchange: async () => new Response("refused", { status: 400 }),
                upstream: async () => new Response("no", { status: 500 }),
              }
            );
            const cbOk = await handle(
              new Request(`https://${cfg.shell}${CALLBACK}?code=good&state=${st}`, { headers: { cookie: `__Host-signin=${stateCookie}` } }),
              {
                config: () => cfg,
                port: webPort,
                exchange: async () => ({ identity: ALICE, next: "/home", cookies: ["extra=1; Path=/"] }),
                upstream: async () => new Response("no", { status: 500 }),
              }
            );
            const failClearsState = cbFail.headers
              .getSetCookie()
              .map(parseSetCookie)
              .some((c) => c.name === "__Host-signin" && c.maxAge === 0);
            const okHasExtra = cbOk.headers.getSetCookie().some((c) => c.startsWith("extra=1"));
            observe(
              "ok",
              cbFail.status === 400 && failClearsState && cbOk.status === 302 && cbOk.headers.get("location") === "/home" && okHasExtra
            );
            break;
          }
          case "webBodyLimitAndType": {
            const regOk = await handle(
              new Request(`https://${cfg.shell}/oauth/register`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ redirect_uris: ["http://localhost:8080/cb"], client_name: "Demo" }),
              }),
              {
                config: () => cfg,
                port: webPort,
                exchange: async () => new Response("no", { status: 500 }),
                upstream: async () => new Response("no", { status: 500 }),
              }
            );
            const regBadType = await handle(
              new Request(`https://${cfg.shell}/oauth/register`, {
                method: "POST",
                headers: { "content-type": "text/plain" },
                body: JSON.stringify({ redirect_uris: ["http://localhost:8080/cb"] }),
              }),
              {
                config: () => cfg,
                port: webPort,
                exchange: async () => new Response("no", { status: 500 }),
                upstream: async () => new Response("no", { status: 500 }),
              }
            );
            observe("ok", regOk.status === 201 && regBadType.status === 400);
            break;
          }
          case "lambdaTokenAndRegister": {
            (globalThis as Record<string, unknown>).GATE_LAMBDA = {
              shell: cfg.shell,
              region: "us-west-2",
              idp: { sso: { issuer: "https://idp.example.com", token: "https://idp.example.com/token", client: "cid", secret: "/ssm/s" } },
            };
            const frontKey = "f".repeat(32);
            let gotForm = "";
            let gotEx = "";
            let gotMethod = "";
            const fakeFetch = (async (_u: string, init?: RequestInit) => {
              const h = init?.headers as Record<string, string>;
              gotMethod = init?.method ?? "";
              gotForm = h[FORM] ?? "";
              gotEx = h[EXCHANGE] ?? "";
              return new Response('{"ok":true}', {
                status: 201,
                headers: { "content-type": "application/json", "access-control-allow-origin": "*", "x-cache": "Miss" },
              });
            }) as unknown as typeof fetch;
            const raw = '{"redirect_uris":["http://localhost:8080/cb"]}';
            const rNoFront = await lambdaMod.handler(
              {
                rawPath: "/oauth/register",
                requestContext: { http: { method: "POST" } },
                headers: { [EXCHANGE]: "pass-1" },
                body: raw,
              },
              null,
              { fetch: fakeFetch, frontSecret: async () => frontKey }
            );
            const res = await lambdaMod.handler(
              {
                rawPath: "/oauth/register",
                requestContext: { http: { method: "POST" } },
                headers: { [EXCHANGE]: "pass-1", [FRONT]: frontKey },
                body: plan.variant % 2 === 0 ? Buffer.from(raw).toString("base64") : raw,
                isBase64Encoded: plan.variant % 2 === 0,
              },
              null,
              { fetch: fakeFetch, frontSecret: async () => frontKey }
            );
            const firstForm = gotForm;
            const firstEx = gotEx;
            const rTokEmpty = await lambdaMod.handler(
              {
                rawPath: "/oauth/token",
                requestContext: { http: { method: "POST" } },
                headers: { [EXCHANGE]: "pass-2", [FRONT]: frontKey },
              },
              null,
              { fetch: fakeFetch, frontSecret: async () => frontKey }
            );
            observe(
              "ok",
              rNoFront.statusCode === 403 &&
                res.statusCode === 201 &&
                Buffer.from(firstForm, "base64url").toString() === raw &&
                firstEx === "pass-1" &&
                gotMethod === "POST" &&
                rTokEmpty.statusCode === 201 &&
                gotForm === "" &&
                gotEx === "pass-2" &&
                res.headers["x-cache"] === undefined &&
                res.headers["cache-control"] === undefined &&
                res.headers["content-type"] === "application/json"
            );
            break;
          }
          case "lambdaCallbackOkAndFail": {
            (globalThis as Record<string, unknown>).GATE_LAMBDA = {
              shell: cfg.shell,
              region: "us-west-2",
              idp: { sso: { issuer: "https://idp.example.com", token: "https://idp.example.com/token", client: "cid", secret: "/ssm/s" } },
            };
            const ex = b64u({
              do: "exchange",
              idp: "sso",
              code: "c1",
              verifier: "v1",
              redirect: `https://${cfg.shell}${CALLBACK}`,
              next: "/",
              x: "",
            });
            const jwt = `${b64u({ alg: "RS256" })}.${b64u({ iss: "https://idp.example.com", aud: "cid", sub: "ada", email: "ada@example.com", email_verified: true, exp: nowS + 600 })}.sig`;
            const rOk = await lambdaMod.handler(
              { rawPath: CALLBACK, requestContext: { http: { method: "GET" } }, headers: { [EXCHANGE]: ex } },
              null,
              {
                secret: async () => "sec",
                fetch: (async () => new Response(JSON.stringify({ id_token: jwt }), { status: 200 })) as unknown as typeof fetch,
              }
            );
            const rFail = await lambdaMod.handler(
              { rawPath: CALLBACK, requestContext: { http: { method: "GET" } }, headers: { [EXCHANGE]: ex } },
              null,
              { secret: async () => "sec", fetch: (async () => new Response("err", { status: 400 })) as unknown as typeof fetch }
            );
            const rBadJson = await lambdaMod.handler(
              { rawPath: CALLBACK, requestContext: { http: { method: "GET" } }, headers: { [EXCHANGE]: b64u("{bad") } },
              null,
              { secret: async () => "sec" }
            );
            const r404 = await lambdaMod.handler({ rawPath: "/other", requestContext: { http: { method: "GET" } }, headers: {} }, null);
            const rCbNoEx = await lambdaMod.handler({ rawPath: CALLBACK, requestContext: { http: { method: "GET" } }, headers: {} }, null);
            const clearsOnFail = (rFail.cookies ?? []).some((c) => c.startsWith("__Host-signin=;") && c.includes("Max-Age=0"));
            const clearsOnBadJson = (rBadJson.cookies ?? []).some((c) => c.startsWith("__Host-signin=;") && c.includes("Max-Age=0"));
            observe(
              "ok",
              rOk.statusCode === 200 &&
                !!rOk.headers[IDENTITY] &&
                rOk.headers["cache-control"] === "no-store" &&
                rOk.headers["content-type"] === "text/plain; charset=utf-8" &&
                rFail.statusCode === 400 &&
                rFail.body === "Sign-in didn't work. Try again." &&
                clearsOnFail &&
                rBadJson.statusCode === 400 &&
                clearsOnBadJson &&
                r404.statusCode === 404 &&
                r404.body === "Not found" &&
                rCbNoEx.statusCode === 404
            );
            break;
          }
          case "cloudfrontAdapter": {
            (globalThis as Record<string, unknown>).GATE_CONFIG = { ...cfg, key: undefined };
            const loaded = await cfMod.config();
            const ev = {
              context: { requestId: "cf-req-1" },
              request: {
                method: "GET",
                uri: "/app",
                querystring: { "a+b": { value: "1%202" }, bad: { value: "%ZZ" } },
                headers: { host: { value: "ERGA.EXAMPLE.COM" }, "sec-fetch-dest": { value: "document" }, [CALLER]: { value: "spoof" } },
                cookies: { c1: { value: "v1" }, c2: { value: "x", multiValue: [{ value: "m1" }, { value: "m2" }] } },
              },
            };
            const q = cfMod.reqOf(ev);
            const scrubbed = cfMod.scrub({ ...ev.request, headers: { ...ev.request.headers } });
            const cfRes = cfMod.responseOf({
              do: "respond",
              status: 302,
              headers: { location: "/" },
              cookies: ["a=1; Path=/; HttpOnly"],
              body: "",
            });
            const cf404 = cfMod.responseOf(null);
            observe(
              "ok",
              loaded.key === TEST_KEY &&
                q.host === "erga.example.com" &&
                q.query["a b"] === "1 2" &&
                q.query.bad === "" &&
                q.cookies.c1?.[0] === "v1" &&
                q.cookies.c2?.join(",") === "m1,m2" &&
                scrubbed.headers[CALLER] === undefined &&
                cfRes.statusCode === 302 &&
                cfRes.cookies.a?.value === "1" &&
                cfRes.cookies.a?.attributes === "Path=/; HttpOnly" &&
                cf404.statusCode === 404 &&
                cfMod.port.denied === undefined
            );
            break;
          }
          case "cloudfrontQueryDup": {
            // 1. Clean + malformed/empty decoded keys: empty/undecodable keys are skipped (never stored as "" or counted as dupQuery).
            const qEmpty = cfMod.reqOf({
              context: { requestId: "cf-q-empty" },
              request: {
                method: "GET",
                uri: "/oauth/authorize",
                querystring: {
                  "": { value: "drop0" },
                  "%ZZ": { value: "drop1" },
                  "%YY": { value: "drop2" },
                  constructor: { value: "proto-safe" },
                  client_id: { value: "first" },
                },
                headers: { host: { value: "erga.example.com" } },
                cookies: {},
              },
            });
            // 2. Same decoded key given twice under two raw encodings: flags dupQuery and keeps first decoded value.
            const qDup = cfMod.reqOf({
              context: { requestId: "cf-q-dup" },
              request: {
                method: "GET",
                uri: "/oauth/authorize",
                querystring: {
                  client_id: { value: "first" },
                  "client%5Fid": { value: "second" },
                },
                headers: { host: { value: "erga.example.com" } },
                cookies: {},
              },
            });
            // 3. Web mount parity (`web.ts` reqOf): skips empty/bad decoded keys, accepts same raw key twice (first wins), refuses two encodings.
            const wEmpty = await reqOf(
              new Request("https://erga.example.com/oauth/authorize?=drop0&%ZZ=drop1&%YY=drop2&client_id=first&client_id=second"),
              {}
            );
            const wDup = await reqOf(new Request("https://erga.example.com/oauth/authorize?client_id=first&client%5Fid=second"), {});
            observe(
              "ok",
              qEmpty.dupQuery === false &&
                !("" in qEmpty.query) &&
                Object.getOwnPropertyDescriptor(qEmpty.query, "constructor")?.value === "proto-safe" &&
                qEmpty.query.client_id === "first" &&
                qDup.dupQuery === true &&
                qDup.query.client_id === "first" &&
                wEmpty.dupQuery === false &&
                !("" in wEmpty.query) &&
                wEmpty.query.client_id === "first" &&
                wDup.dupQuery === true &&
                wDup.query.client_id === "first"
            );
            break;
          }
        }
      },
    },
  ],
  model: () => ({ ok: true as const }),
  check: (plan, trace, expected) =>
    differs("gate.mounts-isolation", plan.scenario, trace.find((o) => o.checkpoint === "ok")?.value, expected.ok) ?? pass,
  calibrations: [
    {
      name: "catches web mount out+arg cookie conflict",
      law: "gate.mounts-isolation",
      history: "web-ask-out-arg",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "ok" ? { checkpoint: o.checkpoint, value: false } : o)),
    },
    {
      name: "catches Lambda 400 failing to clear __Host-signin",
      law: "gate.mounts-isolation",
      history: "lambda-callback",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "ok" ? { checkpoint: o.checkpoint, value: false } : o)),
    },
    {
      name: "catches CloudFront duplicate encoded query key bypass",
      law: "gate.mounts-isolation",
      history: "cf-query-dup",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "ok" ? { checkpoint: o.checkpoint, value: false } : o)),
    },
  ],
  determinism: true,
});
