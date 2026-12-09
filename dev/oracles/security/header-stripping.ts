// Erga Security Oracle: Gate Header Stripping (Empty-Headers & Forged Caller/ALB Boundary).
// Proves fromPrivate, stripAlbHeaders, and gated() strip all GATE_HEADERS (including forged x-erga-caller and
// x-erga-private) and all ALB_HEADERS (x-amzn-oidc-*) even when no other headers remain on the request (guarding
// against Bun's `new Request(request, { headers })` silently keeping original headers when `headers` is empty).

import { Arbitrary, Schema } from "effect";
import { ALB_HEADERS, stripAlbHeaders } from "../../../gate/alb.ts";
import { CALLER, GATE_HEADERS, PRIVATE, seal } from "../../../gate/core.ts";
import { fromPrivate, readCaller, writeCaller } from "../../../gate/mounts/web.ts";
import { webPort } from "../../../gate/port.ts";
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
  vector: Schema.Literals(["fromPrivate", "stripAlb", "privatePipeline", "gatedPrivate"]),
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
  switch (plan.vector) {
    case "fromPrivate":
    case "privatePipeline":
      return {
        accepted: plan.keyValid,
        leakedHeaders: [],
        extraKept: plan.keyValid && plan.extraHeader,
        bodyText: plan.keyValid ? body : null,
        inputMutated: false,
        callerKind: null,
        callerSub: null,
      };
    case "stripAlb":
      return {
        accepted: true,
        leakedHeaders: [],
        extraKept: plan.extraHeader,
        bodyText: body,
        inputMutated: false,
        callerKind: null,
        callerSub: null,
      };
    case "gatedPrivate": {
      const reachesServer = plan.keyValid && plan.extraHeader;
      return {
        accepted: reachesServer,
        leakedHeaders: [],
        extraKept: reachesServer,
        bodyText: reachesServer ? body : null,
        inputMutated: false,
        callerKind: reachesServer ? "agent" : null,
        callerSub: reachesServer ? "agent-sub" : null,
      };
    }
  }
}

const albSubset = (mask: number): string[] => ALB_HEADERS.filter((_, i) => (mask & (1 << i)) !== 0);

defineOracle<HeaderStripPlan, HeaderStripPlan, HeaderStripObs>({
  id: "security.gate.header-stripping",
  owns: ["gate/mounts/web.ts", "gate/alb.ts", "server/identity/mount.ts"],
  law: {
    id: "gate.header-stripping.no-empty-headers-leak",
    statement:
      "fromPrivate and stripAlbHeaders strip all GATE_HEADERS (including forged x-erga-caller and x-erga-private) and all ALB_HEADERS (x-amzn-oidc-*) even when no other headers remain on the request, preserving non-stripped headers and request bodies without mutating the input Request.",
    authority: "gate/mounts/web.ts, gate/alb.ts, server/identity/mount.ts",
  },
  arbitrary: Arbitrary.schema(HeaderStripPlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    constructed: [
      con("from-private-only-forged-caller", () => ({
        vector: "fromPrivate",
        extraHeader: false,
        method: "GET",
        keyValid: true,
        includeCaller: true,
        includeExtraGateHeaders: true,
        albMask: 7,
      })),
      con("from-private-post-body-preserved", () => ({
        vector: "fromPrivate",
        extraHeader: false,
        method: "POST",
        keyValid: true,
        includeCaller: true,
        includeExtraGateHeaders: false,
        albMask: 1,
      })),
      con("strip-alb-only-oidc-headers", () => ({
        vector: "stripAlb",
        extraHeader: false,
        method: "GET",
        keyValid: true,
        includeCaller: false,
        includeExtraGateHeaders: false,
        albMask: 7,
      })),
      con("strip-alb-post-body-preserved", () => ({
        vector: "stripAlb",
        extraHeader: false,
        method: "POST",
        keyValid: true,
        includeCaller: false,
        includeExtraGateHeaders: false,
        albMask: 7,
      })),
      con("private-pipeline-forged-caller-and-alb", () => ({
        vector: "privatePipeline",
        extraHeader: false,
        method: "GET",
        keyValid: true,
        includeCaller: true,
        includeExtraGateHeaders: false,
        albMask: 7,
      })),
      con("gated-private-forged-caller-and-alb-with-bearer", () => ({
        vector: "gatedPrivate",
        extraHeader: true,
        method: "POST",
        keyValid: true,
        includeCaller: true,
        includeExtraGateHeaders: true,
        albMask: 7,
      })),
      con("gated-private-forged-caller-no-bearer-refused", () => ({
        vector: "gatedPrivate",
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
        const init = (headers: Record<string, string>): RequestInit => ({
          method: plan.method,
          headers,
          ...(body !== undefined ? { body } : {}),
        });
        const extraGate = (h: Record<string, string>) => {
          if (plan.includeCaller) h[CALLER] = forgedCaller;
          if (plan.includeExtraGateHeaders) {
            for (const g of GATE_HEADERS) if (!(g in h)) h[g] = "forged";
          }
        };
        const addAlb = (h: Record<string, string>) => {
          for (const a of albSubset(plan.albMask)) h[a] = `forged-${a}`;
        };

        switch (plan.vector) {
          case "fromPrivate": {
            const h: Record<string, string> = { [PRIVATE]: plan.keyValid ? PRIV_KEY : "wrong-key" };
            extraGate(h);
            if (plan.extraHeader) h["x-keep"] = "ok";
            const req = new Request("https://agents.example.com/mcp", init(h));
            const out = fromPrivate(req, PRIV_KEY);
            observe("strip", {
              accepted: out !== null,
              leakedHeaders: out ? GATE_HEADERS.filter((k) => out.headers.has(k)).sort() : [],
              extraKept: out ? out.headers.get("x-keep") === "ok" : false,
              bodyText: out && plan.method === "POST" ? await out.text() : null,
              inputMutated: req.headers.get(PRIVATE) !== h[PRIVATE] || (plan.includeCaller && !req.headers.has(CALLER)),
              callerKind: null,
              callerSub: null,
            } satisfies HeaderStripObs);
            return;
          }
          case "stripAlb": {
            const h: Record<string, string> = {};
            addAlb(h);
            if (plan.extraHeader) h["x-keep"] = "ok";
            const req = new Request("https://agents.example.com/mcp", init(h));
            const out = stripAlbHeaders(req);
            observe("strip", {
              accepted: true,
              leakedHeaders: ALB_HEADERS.filter((k) => out.headers.has(k)).sort(),
              extraKept: out.headers.get("x-keep") === "ok",
              bodyText: plan.method === "POST" ? await out.text() : null,
              inputMutated: albSubset(plan.albMask).some((k) => !req.headers.has(k)),
              callerKind: null,
              callerSub: null,
            } satisfies HeaderStripObs);
            return;
          }
          case "privatePipeline": {
            const h: Record<string, string> = { [PRIVATE]: plan.keyValid ? PRIV_KEY : "wrong-key" };
            extraGate(h);
            addAlb(h);
            if (plan.extraHeader) h["x-keep"] = "ok";
            const req = new Request("https://agents.example.com/mcp", init(h));
            const via = fromPrivate(req, PRIV_KEY);
            const clean = via ? stripAlbHeaders(via) : null;
            observe("strip", {
              accepted: clean !== null,
              leakedHeaders: clean ? [...GATE_HEADERS, ...ALB_HEADERS].filter((k) => clean.headers.has(k)).sort() : [],
              extraKept: clean ? clean.headers.get("x-keep") === "ok" : false,
              bodyText: clean && plan.method === "POST" ? await clean.text() : null,
              inputMutated: req.headers.get(PRIVATE) !== h[PRIVATE] || albSubset(plan.albMask).some((k) => !req.headers.has(k)),
              callerKind: null,
              callerSub: null,
            } satisfies HeaderStripObs);
            return;
          }
          case "gatedPrivate": {
            const platform = {
              signIn: { mode: "gate", at: "alb", alb: TEST_ALB },
              privateAgent: { host: "agents.example.com", key: PRIV_KEY },
              deploy: { app: "app.example.com", pages: "pages.example.com", sites: [] },
              pagesDomain: () => "pages.example.com",
              secret: PRIV_EDGE_SECRET,
              oauth: { redirects: [], trustedRedirects: [] },
              dev: () => false,
            } as unknown as Platform;
            const h: Record<string, string> = { [PRIVATE]: plan.keyValid ? PRIV_KEY : "wrong-key" };
            extraGate(h);
            addAlb(h);
            if (plan.extraHeader) {
              const key = await edgeKey(PRIV_EDGE_SECRET);
              const exp = Math.floor(Date.now() / 1000) + 3600;
              const tok = await seal(webPort, key, "a", { p: "sso", sub: "agent-sub", g: "g1" }, exp);
              h.authorization = `Bearer ${tok}`;
              h["x-keep"] = "ok";
            }
            const req = new Request("https://agents.example.com/mcp", init(h));
            let seen: Request | null = null;
            let seenBody: string | null = null;
            const res = await gated(platform, req, async (r) => {
              seen = r;
              if (plan.method === "POST") seenBody = await r.text();
              return new Response("ok", { status: 200 });
            });
            const got = seen as Request | null;
            const caller = got ? readCaller(got, webPort) : null;
            const forbidden = [...GATE_HEADERS.filter((k) => k !== CALLER), ...ALB_HEADERS];
            observe("strip", {
              accepted: res.status === 200 && got !== null,
              leakedHeaders: got ? forbidden.filter((k) => got.headers.has(k)).sort() : [],
              extraKept: got ? got.headers.get("x-keep") === "ok" : false,
              bodyText: seenBody,
              inputMutated: req.headers.get(PRIVATE) !== h[PRIVATE],
              callerKind: caller ? caller.kind : null,
              callerSub: caller && caller.kind !== "none" ? caller.sub : null,
            } satisfies HeaderStripObs);
            return;
          }
        }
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
      history: "from-private-only-forged-caller",
      law: "header-strip-leak",
      driver: (plan, observe) => {
        observe("strip", { ...expectedHeaderStrip(plan), leakedHeaders: [CALLER, PRIVATE] });
      },
    },
  ],
});
