// Erga Security Oracle: Gate Header Stripping (Empty-Headers & Forged Caller/ALB Boundary).
// Proves standalone `gate/private.ts` (`fromPrivate`) and `gated()` strip all GATE_HEADERS (including forged
// x-erga-caller and x-erga-private), all ALB_HEADERS (x-amzn-oidc-*), Authorization, and Cookie even when no other
// non-stripped headers remain on the request (guarding against Bun's `new Request(request, { headers })` empty-Headers bug).

import { Arbitrary, Schema } from "effect";
import { ALB_HEADERS } from "../../../gate/alb.ts";
import { CALLER, GATE_HEADERS, seal } from "../../../gate/core.ts";
import { readCaller, writeCaller } from "../../../gate/mounts/web.ts";
import { webPort } from "../../../gate/port.ts";
import { fromPrivate, PRIVATE } from "../../../gate/private.ts";
import { edgeKey } from "../../../server/identity/caller.ts";
import { gated } from "../../../server/identity/mount.ts";
import type { Platform } from "../../../server/platform.ts";
import { defineOracle, differs, pass, violation } from "../index.ts";

const con = <H>(name: string, build: () => H) => ({ name, bases: 1, enters: [] as readonly string[], build });

const PRIV_KEY = "private-agent-secret-key-0123456789abc";
const PRIV_EDGE_SECRET = "header-strip-edge-secret-0123456789";
const TEST_ALB = {
  signer: "arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/erga/0123456789abcdef",
  issuer: "https://idp.example.com",
  client: "erga-client",
};

const HeaderStripPlanSchema = Schema.Struct({
  vector: Schema.Literals(["fromPrivateDirect", "gatedPrivate"]),
  withBearer: Schema.Boolean,
  extraHeader: Schema.Boolean,
  method: Schema.Literals(["GET", "POST"]),
  keyValid: Schema.Boolean,
  includeCaller: Schema.Boolean,
  includeExtraGateHeaders: Schema.Boolean,
  albMask: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 7 })),
});
type HeaderStripPlan = Schema.Schema.Type<typeof HeaderStripPlanSchema>;

interface HeaderStripObs {
  readonly accepted: boolean;
  readonly leakedHeaders: readonly string[];
  readonly extraKept: boolean;
  readonly bodyText: string | null;
  readonly inputMutated: boolean;
  readonly callerKind: string | null;
  readonly callerSub: string | null;
}

function expectedHeaderStrip(plan: HeaderStripPlan): HeaderStripObs {
  const body = plan.method === "POST" ? "body-payload" : null;
  const reachesServer = plan.keyValid && plan.withBearer;
  return {
    accepted: reachesServer,
    leakedHeaders: [],
    extraKept: reachesServer && plan.extraHeader,
    bodyText: reachesServer ? body : null,
    inputMutated: false,
    callerKind: reachesServer ? "agent" : null,
    callerSub: reachesServer ? "agent-sub" : null,
  };
}

const albSubset = (mask: number): string[] => ALB_HEADERS.filter((_, i) => (mask & (1 << i)) !== 0);

defineOracle<HeaderStripPlan, HeaderStripPlan, HeaderStripObs>({
  id: "security.gate.header-stripping",
  owns: ["gate/private.ts", "server/identity/mount.ts"],
  law: {
    id: "gate.header-stripping.no-empty-headers-leak",
    statement:
      "fromPrivate and gated() strip all GATE_HEADERS (except the freshly verified x-erga-caller), all ALB_HEADERS (x-amzn-oidc-*), Authorization, and Cookie even when no other headers remain on the request, preserving non-stripped headers and request bodies without mutating the input Request.",
    authority: "gate/private.ts, server/identity/mount.ts",
  },
  arbitrary: Arbitrary.schema(HeaderStripPlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    constructed: [
      con("from-private-only-forged-caller-and-alb-no-extra", () => ({
        vector: "fromPrivateDirect",
        withBearer: true,
        extraHeader: false,
        method: "GET",
        keyValid: true,
        includeCaller: true,
        includeExtraGateHeaders: true,
        albMask: 7,
      })),
      con("from-private-post-body-preserved-no-extra", () => ({
        vector: "fromPrivateDirect",
        withBearer: true,
        extraHeader: false,
        method: "POST",
        keyValid: true,
        includeCaller: true,
        includeExtraGateHeaders: false,
        albMask: 7,
      })),
      con("from-private-forged-caller-no-bearer-refused", () => ({
        vector: "fromPrivateDirect",
        withBearer: false,
        extraHeader: false,
        method: "GET",
        keyValid: true,
        includeCaller: true,
        includeExtraGateHeaders: true,
        albMask: 7,
      })),
      con("gated-private-forged-caller-and-alb-with-bearer", () => ({
        vector: "gatedPrivate",
        withBearer: true,
        extraHeader: true,
        method: "POST",
        keyValid: true,
        includeCaller: true,
        includeExtraGateHeaders: true,
        albMask: 7,
      })),
      con("gated-private-forged-caller-no-extra-with-bearer", () => ({
        vector: "gatedPrivate",
        withBearer: true,
        extraHeader: false,
        method: "GET",
        keyValid: true,
        includeCaller: true,
        includeExtraGateHeaders: true,
        albMask: 7,
      })),
      con("gated-private-forged-caller-no-bearer-refused", () => ({
        vector: "gatedPrivate",
        withBearer: false,
        extraHeader: false,
        method: "GET",
        keyValid: true,
        includeCaller: true,
        includeExtraGateHeaders: true,
        albMask: 7,
      })),
    ],
  },
  model: expectedHeaderStrip,
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const forgedCaller = writeCaller(
          { kind: "person", p: "sso", sub: "attacker", email: "attacker@example.com", name: "Attacker", i: 1, e: 2 },
          webPort
        );
        const body = plan.method === "POST" ? "body-payload" : undefined;
        const h: Record<string, string> = {
          [PRIVATE]: plan.keyValid ? PRIV_KEY : "wrong-key",
          cookie: "AWSELBAuthSessionCookie-0=secret",
        };
        if (plan.includeCaller) h[CALLER] = forgedCaller;
        if (plan.includeExtraGateHeaders) {
          for (const g of GATE_HEADERS) if (!(g in h)) h[g] = "forged";
        }
        for (const a of albSubset(plan.albMask)) h[a] = `forged-${a}`;
        const key = await edgeKey(PRIV_EDGE_SECRET);
        if (plan.withBearer) {
          const exp = Math.floor(Date.now() / 1000) + 3600;
          const tok = await seal(webPort, key, "a", { p: "sso", sub: "agent-sub", g: "g1" }, exp);
          h.authorization = `Bearer ${tok}`;
        }
        if (plan.extraHeader) h["x-keep"] = "ok";
        const req = new Request("https://agents.example.com/mcp", {
          method: plan.method,
          headers: h,
          ...(body !== undefined ? { body } : {}),
        });
        let seen: Request | null = null;
        let seenBody: string | null = null;
        const upstream = async (r: Request) => {
          seen = r;
          if (plan.method === "POST") seenBody = await r.text();
          return new Response("ok", { status: 200 });
        };
        const res =
          plan.vector === "fromPrivateDirect"
            ? await fromPrivate(req, { shell: "app.example.com", host: "agents.example.com", key: PRIV_KEY, edgeKey: () => key }, upstream)
            : await gated(
                {
                  signIn: { mode: "gate", at: "alb", alb: TEST_ALB },
                  privateAgent: { host: "agents.example.com", key: PRIV_KEY },
                  deploy: { app: "app.example.com", pages: "pages.example.com", sites: [] },
                  pagesDomain: () => "pages.example.com",
                  secret: PRIV_EDGE_SECRET,
                  oauth: { redirects: [], trustedRedirects: [] },
                  dev: () => false,
                } as unknown as Platform,
                req,
                upstream
              );
        const got = seen as Request | null;
        const caller = got ? readCaller(got, webPort) : null;
        const forbidden = [...GATE_HEADERS.filter((k) => k !== CALLER), ...ALB_HEADERS, "authorization", "cookie"];
        observe("strip", {
          accepted: res.status === 200 && got !== null,
          leakedHeaders: got ? forbidden.filter((k) => got.headers.has(k)).sort() : [],
          extraKept: got ? got.headers.get("x-keep") === "ok" : false,
          bodyText: seenBody,
          inputMutated:
            req.headers.get(PRIVATE) !== h[PRIVATE] ||
            (plan.includeCaller && req.headers.get(CALLER) !== forgedCaller) ||
            albSubset(plan.albMask).some((k) => !req.headers.has(k)),
          callerKind: caller ? caller.kind : null,
          callerSub: caller && caller.kind !== "none" ? caller.sub : null,
        } satisfies HeaderStripObs);
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive: (plan, observe) => {
        observe("strip", expectedHeaderStrip(plan));
      },
    },
  ],
  differential: { against: ["real", "toy"] },
  check: (_plan, trace, expected) => {
    const obs = trace.find((t) => t.checkpoint === "strip")?.value as HeaderStripObs | undefined;
    if (!obs) return violation("missing-observation", "strip", "Driver did not observe strip checkpoint");
    if (obs.leakedHeaders.length > 0) {
      return violation("header-strip-leak", "leakedHeaders", `Stripped headers leaked: ${obs.leakedHeaders.join(", ")}`);
    }
    return differs("header-stripping", "strip", obs, expected) ?? pass;
  },
  calibrations: [
    {
      name: "catches-empty-headers-leak",
      target: "toy",
      history: "from-private-only-forged-caller-and-alb-no-extra",
      law: "header-strip-leak",
      driver: (plan, observe) => {
        observe("strip", { ...expectedHeaderStrip(plan), leakedHeaders: [CALLER, PRIVATE] });
      },
    },
  ],
});
