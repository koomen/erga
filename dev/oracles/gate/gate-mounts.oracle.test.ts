// Erga Oracle suite for Gate Web Mount (`gate/mounts/web.ts`).

import { Arbitrary, Schema } from "effect";
import { ASK, CALLER, CALLBACK, type Config, GATE_COOKIES, GATE_HEADERS, PRIVATE, seal, signInCookies, TOKEN } from "../../../gate/core.ts";
import { fromPrivate, handle, parseCookies, readCaller, reqOf, writeCaller } from "../../../gate/mounts/web.ts";
import { webPort } from "../../../gate/port.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { ALICE, buildConfig } from "./drivers-auth.ts";
import { parseSetCookie, TEST_KEY } from "./harness.ts";

const con = <H>(name: string, enters: readonly string[], build: () => H) => ({ name, bases: 1, enters, build });

// ============================================================================
// Oracle 8: Web Mount Isolation, Private Key Check, and Query Normalization
// ============================================================================

const MountScenarioSchema = Schema.Struct({
  scenario: Schema.Literals([
    "fromPrivateAndHelpers",
    "webIsolationAndCaller",
    "webAskOutWithArgNoConflict",
    "webAskCodeAndToken",
    "webExchangeOkAndFail",
    "webBodyLimitAndType",
    "webQueryDup",
  ]),
  variant: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })),
});
type MountScenarioPlan = Schema.Schema.Type<typeof MountScenarioSchema>;

defineOracle<MountScenarioPlan, MountScenarioPlan, { ok: true }>({
  id: "gate.mounts-web-and-aws",
  owns: ["gate/mounts/web.ts"],
  law: {
    id: "gate.mounts-isolation",
    statement:
      "Web mount validates x-erga-private in constant time, strips all gate cookies/headers/Bearer/Access tokens before upstream, never emits live member cookies alongside sign-out ('out' or 'out <arg>'), clears __Host-signin on callback failure, enforces body size/type limits, and flags duplicate encoded query keys.",
    authority: "gate/mounts/web.ts, server/identity/admit.ts:71",
  },
  arbitrary: Arbitrary.schema(MountScenarioSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 27,
    constructed: [
      con("from-private", ["fromPrivateAndHelpers"], () => ({ scenario: "fromPrivateAndHelpers", variant: 0 })),
      con("web-isolation", ["webIsolationAndCaller"], () => ({ scenario: "webIsolationAndCaller", variant: 0 })),
      con("web-ask-out-arg", ["webAskOutWithArgNoConflict"], () => ({ scenario: "webAskOutWithArgNoConflict", variant: 1 })),
      con("web-ask-code-token", ["webAskCodeAndToken"], () => ({ scenario: "webAskCodeAndToken", variant: 0 })),
      con("web-exchange", ["webExchangeOkAndFail"], () => ({ scenario: "webExchangeOkAndFail", variant: 0 })),
      con("web-body", ["webBodyLimitAndType"], () => ({ scenario: "webBodyLimitAndType", variant: 0 })),
      con("web-query-dup", ["webQueryDup"], () => ({ scenario: "webQueryDup", variant: 0 })),
    ],
  },
  states: [
    "fromPrivateAndHelpers",
    "webIsolationAndCaller",
    "webAskOutWithArgNoConflict",
    "webAskCodeAndToken",
    "webExchangeOkAndFail",
    "webBodyLimitAndType",
    "webQueryDup",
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
          case "fromPrivateAndHelpers": {
            const key = "p".repeat(32);
            const rGood = new Request("https://mcp.erga.example.com/mcp", { headers: { [PRIVATE]: key, "x-keep": "1" } });
            const outGood = fromPrivate(rGood, key);
            const rBad = new Request("https://mcp.erga.example.com/mcp", { headers: { [PRIVATE]: "wrong" } });
            const rShort = new Request("https://mcp.erga.example.com/mcp", { headers: { [PRIVATE]: "short" } });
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
                outGood.headers.get(PRIVATE) === null &&
                outGood.headers.get("x-keep") === "1" &&
                fromPrivate(rBad, key) === null &&
                fromPrivate(rShort, "short") === null &&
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
          case "webQueryDup": {
            const wEmpty = await reqOf(
              new Request("https://erga.example.com/oauth/authorize?=drop0&%ZZ=drop1&%YY=drop2&client_id=first&client_id=second"),
              {}
            );
            const wDup = await reqOf(new Request("https://erga.example.com/oauth/authorize?client_id=first&client%5Fid=second"), {});
            observe(
              "ok",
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
      name: "catches duplicate encoded query key bypass",
      law: "gate.mounts-isolation",
      history: "web-query-dup",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "ok" ? { checkpoint: o.checkpoint, value: false } : o)),
    },
  ],
  determinism: true,
});
