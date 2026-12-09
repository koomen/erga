// Dual-target Erga Oracle suite for Gate Content Hand-off, Cookies & Core Security Regressions.

import { Arbitrary, Schema } from "effect";
import { type Identity, parseForm } from "../../../gate/core.ts";
import { defineOracle, differs, type OracleTarget, pass, violation } from "../index.ts";
import {
  BASE_NOW_S,
  buildConfig,
  cookieNameOf,
  driveHandoff,
  ENGINES,
  type HandoffHistory,
  HandoffHistorySchema,
  schemeOf,
} from "./drivers-auth.ts";
import { BASE_NOW_MS, canonicalCaller, denyKeyOf, makeReq, parseSetCookie, parseUrlParts } from "./harness.ts";

const con = <H>(name: string, enters: readonly string[], build: () => H) => ({ name, bases: 1, enters, build });

// ============================================================================
// Oracle 3: Content Access, Cross-Site Hand-off, and Cookie Security Attributes
// ============================================================================

const mkHandoff = (overrides: Partial<HandoffHistory>): HandoffHistory => ({
  https: true,
  open: false,
  topology: "cross",
  withTag: false,
  idpMode: "single",
  scenario: "contentIframe",
  docLabel: "doc1",
  ...overrides,
});

defineOracle<HandoffHistory, HandoffHistory, { expect404: boolean }>({
  id: "gate.content-handoff-and-cookies",
  owns: ["gate/core.ts", "gate/http.ts"],
  law: {
    id: "gate.content-handoff",
    statement:
      "Document content hosts always forward as nobody with zero cookies in every mode; deleted hand-off routes (/_edge/vouch, /_edge/accept, /_edge/sign-out) return 404.",
    authority: "gate/core.ts (pass, edge)",
  },
  arbitrary: Arbitrary.schema(HandoffHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    constructed: [
      con("content-iframe-nobody", ["content-nobody"], () => mkHandoff({ scenario: "contentIframe" })),
      con("content-doc-open-nobody", ["content-nobody"], () => mkHandoff({ open: true, scenario: "contentDocument" })),
      con("content-api-nobody", ["content-nobody"], () => mkHandoff({ scenario: "contentApi" })),
      con("removed-vouch-404", ["removed-edge-404"], () => mkHandoff({ scenario: "removedVouch404" })),
      con("removed-accept-404", ["removed-edge-404"], () => mkHandoff({ scenario: "removedAccept404" })),
      con("removed-signout-404", ["removed-edge-404"], () => mkHandoff({ scenario: "removedSignOut404" })),
    ],
  },
  states: ["content-nobody", "removed-edge-404"],
  targets: ENGINES.map(driveHandoff),
  model: (plan) => ({ expect404: plan.scenario.startsWith("removed") }),
  check: (_plan, trace, expected) => {
    const c = trace.find((o) => o.checkpoint === "content")?.value as Record<string, any> | undefined;
    if (!c) return violation("gate.content-handoff", "content", "missing content observation");
    if (expected.expect404) {
      return (
        differs("gate.content-handoff", "removed.do", c.do, "respond") ??
        differs("gate.content-handoff", "removed.status", c.status, 404) ??
        differs("gate.content-handoff", "removed.cookies", c.cookies?.length ?? 0, 0) ??
        pass
      );
    }
    return (
      differs("gate.content-handoff", "content.do", c.do, "forward") ??
      differs("gate.content-handoff", "content.caller", c.caller?.kind, "none") ??
      differs("gate.content-handoff", "content.cookies", c.cookies?.length ?? 0, 0) ??
      pass
    );
  },
  differential: { against: ["real", "toy"] },
  calibrations: [
    {
      name: "catches content host forwarding a person",
      law: "gate.content-handoff",
      history: "content-iframe-nobody",
      corrupt: (trace) => {
        const c = trace.find((o) => o.checkpoint === "content");
        if (c) (c.value as any).caller = { kind: "person" };
        return trace;
      },
    },
    {
      name: "catches deleted vouch route responding 200",
      law: "gate.content-handoff",
      history: "removed-vouch-404",
      corrupt: (trace) => {
        const c = trace.find((o) => o.checkpoint === "content");
        if (c) (c.value as any).status = 200;
        return trace;
      },
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 4: Core & HTTP Security Regressions (dual-target real <-> toy)
// ============================================================================

const CoreRegressionSchema = Schema.Struct({
  https: Schema.Boolean,
  topology: Schema.Literals(["same", "cross"]),
  scenario: Schema.Literals([
    "malformedBearer",
    "embeddedDest",
    "longSub",
    "malformedDns",
    "afterEndNoStore",
    "fractionalMaxAge",
    "deniedCallback",
    "longNextRoundtrip",
    "twoTabXMix",
    "emptyOutArray",
    "parseFormProto",
  ]),
  variant: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 })),
});
type CoreRegressionPlan = Schema.Schema.Type<typeof CoreRegressionSchema>;

const MALFORMED_BEARERS = ["Bearer", "Bearer ", "Bearer   ", "Bearer tok1 tok2", "bearer a b"] as const;
const EMBEDDED_DESTS = ["object", "embed", "fencedframe"] as const;
const BAD_DNS = ["", "a.", "-bad", "bad-", "a.b"] as const;
const PROTO_KEYS = ["toString", "constructor", "valueOf", "hasOwnProperty", "__proto__"] as const;

defineOracle<CoreRegressionPlan, CoreRegressionPlan, { ok: true }>({
  id: "gate.core-security-regressions",
  owns: ["gate/core.ts", "gate/http.ts"],
  law: {
    id: "gate.core-regressions",
    statement:
      "Gate core & HTTP enforce malformed Bearer rejection, embedded framing guards, consistent sub truncation, RFC 1123 DNS labels, NO_STORE on after('end'), integer Max-Age, denied callback refusal, bounded next state round-trips, two-tab x-mode isolation, empty OUT array handling, and prototype-safe form parsing.",
    authority: "gate/core.ts & gate/http.ts (folded security & protocol regressions)",
  },
  arbitrary: Arbitrary.schema(CoreRegressionSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      con("malformed-bearer-401", ["malformedBearer"], () => ({ https: true, topology: "cross", scenario: "malformedBearer", variant: 3 })),
      con("embedded-dest-framed-401", ["embeddedDest"], () => ({ https: true, topology: "cross", scenario: "embeddedDest", variant: 0 })),
      con("long-sub-consistent", ["longSub"], () => ({ https: true, topology: "same", scenario: "longSub", variant: 2 })),
      con("malformed-dns-rejected", ["malformedDns"], () => ({ https: true, topology: "cross", scenario: "malformedDns", variant: 2 })),
      con("after-end-no-store", ["afterEndNoStore"], () => ({ https: true, topology: "cross", scenario: "afterEndNoStore", variant: 0 })),
      con("fractional-max-age-int", ["fractionalMaxAge"], () => ({
        https: true,
        topology: "cross",
        scenario: "fractionalMaxAge",
        variant: 0,
      })),
      con("denied-callback-401", ["deniedCallback"], () => ({ https: true, topology: "cross", scenario: "deniedCallback", variant: 0 })),
      con("long-next-roundtrips", ["longNextRoundtrip"], () => ({
        https: true,
        topology: "cross",
        scenario: "longNextRoundtrip",
        variant: 1,
      })),
      con("two-tab-x-isolated", ["twoTabXMix"], () => ({ https: true, topology: "cross", scenario: "twoTabXMix", variant: 0 })),
      con("empty-out-no-prompt", ["emptyOutArray"], () => ({ https: true, topology: "cross", scenario: "emptyOutArray", variant: 0 })),
      con("parse-form-proto-keys", ["parseFormProto"], () => ({ https: true, topology: "cross", scenario: "parseFormProto", variant: 1 })),
    ],
  },
  states: [
    "malformedBearer",
    "embeddedDest",
    "longSub",
    "malformedDns",
    "afterEndNoStore",
    "fractionalMaxAge",
    "deniedCallback",
    "longNextRoundtrip",
    "twoTabXMix",
    "emptyOutArray",
    "parseFormProto",
  ],
  targets: ENGINES.map(
    (engine): OracleTarget<CoreRegressionPlan> => ({
      name: engine.name,
      kind: engine.kind,
      async drive(plan, observe) {
        observe("reach", plan.scenario);
        const cfg = buildConfig({ https: plan.https, open: false, topology: plan.topology, idpMode: "single" });
        const shellCk = cookieNameOf(cfg, "erga");
        const stateCk = cookieNameOf(cfg, "signin");
        const outCk = cookieNameOf(cfg, "out");
        const sch = schemeOf(cfg);

        switch (plan.scenario) {
          case "malformedBearer": {
            const cfgOpen = buildConfig({ https: plan.https, open: plan.variant % 2 === 1, topology: plan.topology, idpMode: "single" });
            const sc = await engine.signInCookies(BASE_NOW_MS, cfgOpen, { p: "sso", sub: "alice", email: "a@example.com", name: "Alice" });
            const ans = await engine.gate(
              makeReq({
                host: cfgOpen.shell,
                path: "/api/docs",
                headers: { authorization: MALFORMED_BEARERS[plan.variant % MALFORMED_BEARERS.length]!, "sec-fetch-dest": "empty" },
                cookies: { [cookieNameOf(cfgOpen, "erga")]: [parseSetCookie(sc[0]!).value] },
                id: "mb-1",
              }),
              cfgOpen,
              new Set()
            );
            observe(
              "ok",
              ans.do === "respond" && ans.status === 401 && (ans.headers["www-authenticate"] ?? "").includes('error="invalid_token"')
            );
            break;
          }
          case "embeddedDest": {
            const dest = EMBEDDED_DESTS[plan.variant % EMBEDDED_DESTS.length]!;
            const headers = { "sec-fetch-dest": dest, "sec-fetch-mode": "navigate" };
            const reqs = [
              makeReq({ host: cfg.shell, path: "/app", headers, id: "e1" }),
              makeReq({ host: cfg.shell, path: "/_edge/sign-in", headers, id: "e2" }),
            ];
            const answers = await Promise.all(reqs.map((r) => engine.gate(r, cfg, new Set())));
            observe(
              "ok",
              answers.every((a) => a.do === "respond" && a.status === 401 && !a.headers.location)
            );
            break;
          }
          case "longSub": {
            const longSub = "u".repeat(205 + plan.variant * 10);
            const id: Identity = { p: "sso", sub: longSub, email: "u@example.com", name: "User" };
            const [sRaw] = await engine.signInCookies(BASE_NOW_MS, cfg, id);
            const sClaims = await engine.open<{ p: string; sub: string }>(cfg.key, "s", parseSetCookie(sRaw!).value, BASE_NOW_S);
            const denied = new Set<string>(sClaims ? [denyKeyOf(sClaims.p, sClaims.sub)] : []);
            const shellAns = await engine.gate(
              makeReq({
                host: cfg.shell,
                path: "/documents",
                headers: { "sec-fetch-dest": "document" },
                cookies: { [shellCk]: [parseSetCookie(sRaw!).value] },
                id: "lsub-1",
              }),
              cfg,
              denied
            );
            observe("ok", sClaims?.sub.length === 200 && shellAns.do === "respond" && shellAns.status === 401);
            break;
          }
          case "malformedDns": {
            const badHost = `${BAD_DNS[plan.variant % BAD_DNS.length]!}.${cfg.content}`;
            const rHost = await engine.gate(
              makeReq({ host: badHost, path: "/doc", headers: { "sec-fetch-dest": "document" }, id: "dns-1" }),
              cfg,
              new Set()
            );
            const rNext = await engine.gate(
              makeReq({ host: cfg.shell, path: "/_edge/sign-in", query: { next: `${sch}${badHost}/doc` }, id: "dns-2" }),
              cfg,
              new Set()
            );
            const st =
              rNext.do === "respond" && rNext.cookies[0]
                ? await engine.open<{ x: string }>(cfg.key, "i", parseSetCookie(rNext.cookies[0]).value, BASE_NOW_S)
                : null;
            observe("ok", rHost.do === "respond" && rHost.status === 404 && st?.x === "/");
            break;
          }
          case "afterEndNoStore": {
            const cfgEnd = buildConfig({ https: plan.https, open: false, topology: plan.topology, idpMode: "singleWithEnd" });
            const res = await engine.gate(makeReq({ host: cfgEnd.shell, path: "/auth/signed-out", query: { end: "" } }), cfgEnd, new Set());
            observe(
              "ok",
              res.do === "respond" &&
                res.status === 302 &&
                res.headers["cache-control"] === "no-store" &&
                res.headers["referrer-policy"] === "no-referrer"
            );
            break;
          }
          case "fractionalMaxAge": {
            const cfgFrac = buildConfig({ https: plan.https, open: false, topology: plan.topology, idpMode: "single", hours: 0.001 });
            const cks = await engine.signInCookies(BASE_NOW_MS, cfgFrac, { p: "sso", sub: "alice", email: "a@example.com", name: "Alice" });
            const allRaw = cks.map((c) => parseSetCookie(c).maxAgeRaw);
            observe("ok", allRaw.length === 1 && allRaw.every((v) => v !== null && /^\d+$/.test(v)));
            break;
          }
          case "deniedCallback": {
            const id: Identity = { p: "sso", sub: "removed", email: "r@example.com", name: "Removed" };
            const [sRaw] = await engine.signInCookies(BASE_NOW_MS, cfg, id);
            const ans = await engine.gate(
              makeReq({
                host: cfg.shell,
                path: "/_edge/callback",
                query: { code: "c", state: "missing" },
                cookies: { [shellCk]: [parseSetCookie(sRaw!).value] },
                id: "dcb-1",
              }),
              cfg,
              new Set([denyKeyOf(id.p, id.sub)])
            );
            const clearsShell =
              ans.do === "respond" && ans.cookies.some((c) => parseSetCookie(c).name === shellCk && parseSetCookie(c).maxAge === 0);
            observe("ok", ans.do === "respond" && ans.status === 401 && clearsShell);
            break;
          }
          case "longNextRoundtrip": {
            const longNext = `/${"a".repeat(2950 + plan.variant * 100)}`;
            const r1 = await engine.gate(
              makeReq({ host: cfg.shell, path: "/_edge/sign-in", query: { next: longNext }, id: "ln-1" }),
              cfg,
              new Set()
            );
            const stVal = r1.do === "respond" && r1.cookies[0] ? parseSetCookie(r1.cookies[0]).value : "";
            const stParam =
              r1.do === "respond" && r1.headers.location
                ? (parseUrlParts(r1.headers.location, `${sch}${cfg.shell}`).query.state ?? "")
                : "";
            const r2 = await engine.gate(
              makeReq({
                host: cfg.shell,
                path: "/_edge/callback",
                query: { code: "idp-code", state: stParam },
                cookies: stVal ? { [stateCk]: [stVal] } : {},
                id: "ln-2",
              }),
              cfg,
              new Set()
            );
            observe("ok", stVal.length <= 4096 && r2.do === "exchange" && r2.next === "/");
            break;
          }
          case "twoTabXMix": {
            const r1 = await engine.gate(
              makeReq({ host: cfg.shell, path: "/_edge/sign-in", query: { next: "/docs" }, id: "tt-1" }),
              cfg,
              new Set()
            );
            const st1Val = r1.do === "respond" && r1.cookies[0] ? parseSetCookie(r1.cookies[0]).value : "";
            const st1Param =
              r1.do === "respond" && r1.headers.location
                ? (parseUrlParts(r1.headers.location, `${sch}${cfg.shell}`).query.state ?? "")
                : "";
            const r2 = await engine.gate(
              makeReq({
                host: cfg.shell,
                path: "/_edge/sign-in",
                query: { next: "/settings", x: "pending" },
                cookies: { [stateCk]: [st1Val] },
                id: "tt-2",
              }),
              cfg,
              new Set()
            );
            const st2Val = r2.do === "respond" && r2.cookies[0] ? parseSetCookie(r2.cookies[0]).value : "";
            const st2Param =
              r2.do === "respond" && r2.headers.location
                ? (parseUrlParts(r2.headers.location, `${sch}${cfg.shell}`).query.state ?? "")
                : "";
            const cb1 = await engine.gate(
              makeReq({
                host: cfg.shell,
                path: "/_edge/callback",
                query: { code: "tab1", state: st1Param },
                cookies: { [stateCk]: [st2Val] },
                id: "tt-3",
              }),
              cfg,
              new Set()
            );
            observe("ok", st1Param !== st2Param && cb1.do === "respond" && cb1.status === 400);
            break;
          }
          case "emptyOutArray": {
            const r1 = await engine.gate(
              makeReq({ host: cfg.shell, path: "/_edge/sign-in", query: { next: "/docs" }, cookies: { [outCk]: [] }, id: "eo-1" }),
              cfg,
              new Set()
            );
            const prompt =
              r1.do === "respond" && r1.headers.location ? parseUrlParts(r1.headers.location, `${sch}${cfg.shell}`).query.prompt : null;
            observe("ok", r1.do === "respond" && r1.status === 302 && prompt == null);
            break;
          }
          case "parseFormProto": {
            const k = PROTO_KEYS[plan.variant % PROTO_KEYS.length]!;
            const out = parseForm(`${k}=payload&other=1`);
            observe("ok", Object.hasOwn(out, k) && out[k] === "payload" && out.other === "1");
            break;
          }
        }
        // Keep canonicalCaller imported for consistent trace helpers
        void canonicalCaller;
      },
    })
  ),
  model: () => ({ ok: true as const }),
  check: (plan, trace, expected) => {
    const ok = trace.find((o) => o.checkpoint === "ok")?.value;
    return differs("gate.core-regressions", plan.scenario, ok, expected.ok, `regression failed for ${plan.scenario}`) ?? pass;
  },
  differential: { against: ["real", "toy"] },
  calibrations: [
    {
      name: "catches long sub truncation regression",
      law: "gate.core-regressions",
      history: "long-sub-consistent",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "ok" ? { checkpoint: o.checkpoint, value: false } : o)),
    },
    {
      name: "catches malformed Bearer regression",
      law: "gate.core-regressions",
      history: "malformed-bearer-401",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "ok" ? { checkpoint: o.checkpoint, value: false } : o)),
    },
  ],
  determinism: true,
});
