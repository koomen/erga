// Erga Security Oracle: In-Memory Caller Unforgeability & Gate Header Stripping (Empty-Headers Boundary).
// Proves:
//   1. `gate/caller.ts` (`withCaller` / `callerOf`) stores verified callers strictly in an in-memory WeakMap:
//      forged `x-erga-caller` HTTP headers and cloned `new Request(req)` objects never forge or inherit a caller.
//   2. `gate/private.ts` (`fromPrivate`), `gate/alb.ts` (`fromAlb`), `gate/mounts/web.ts` (`handle`), and `gated()`
//      strip all boundary/ALB/Access headers, Bearer `Authorization`, and gate/ALB cookies even when zero non-stripped
//      headers remain on the request (guarding against Bun's `new Request(request, { headers })` empty-Headers bug).

import { Arbitrary, Schema } from "effect";
import { ALB_COOKIE_PREFIX, ALB_HEADER, ALB_HEADERS, ALB_NONCE_COOKIE, ALB_STRIP_HEADERS, fromAlb } from "../../../gate/alb.ts";
import { callerOf, NOBODY } from "../../../gate/caller.ts";
import { GATE_HEADERS, seal, signInCookies } from "../../../gate/core.ts";
import { handle } from "../../../gate/mounts/web.ts";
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
const TEST_KID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

let albFixturePromise: Promise<{ ask: typeof fetch; jwt: string }> | null = null;
function albFixture() {
  return (albFixturePromise ??= (async () => {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const spki = Buffer.from(await crypto.subtle.exportKey("spki", pair.publicKey)).toString("base64");
    const pem = `-----BEGIN PUBLIC KEY-----\n${spki}\n-----END PUBLIC KEY-----\n`;
    const ask = (async () => new Response(pem, { status: 200 })) as unknown as typeof fetch;
    const head = Buffer.from(
      JSON.stringify({
        alg: "ES256",
        kid: TEST_KID,
        signer: TEST_ALB.signer,
        iss: TEST_ALB.issuer,
        client: TEST_ALB.client,
        exp: Math.floor(Date.now() / 1000) + 3600,
      })
    ).toString("base64url");
    const body = Buffer.from(JSON.stringify({ sub: "alb-sub", email: "ada@example.com", email_verified: true, name: "Ada" })).toString(
      "base64url"
    );
    const sig = new Uint8Array(
      await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(`${head}.${body}`))
    );
    return { ask, jwt: `${head}.${body}.${Buffer.from(sig).toString("base64url")}` };
  })());
}

const HeaderStripPlanSchema = Schema.Struct({
  vector: Schema.Literals(["fromPrivateDirect", "gatedPrivate", "fromAlbDirect", "webMountHandle"]),
  withProof: Schema.Boolean,
  extraHeader: Schema.Boolean,
  method: Schema.Literals(["GET", "POST"]),
  keyValid: Schema.Boolean,
  includeForgedCallerHeader: Schema.Boolean,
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
  readonly cloneInheritsCaller: boolean;
  readonly rawForgedHeaderAccepted: boolean;
}

function expectedHeaderStrip(plan: HeaderStripPlan): HeaderStripObs {
  const body = plan.method === "POST" ? "body-payload" : null;
  const isPriv = plan.vector === "fromPrivateDirect" || plan.vector === "gatedPrivate";
  const reachesServer = isPriv ? plan.keyValid && plan.withProof : plan.withProof;
  const callerKind = !reachesServer ? null : isPriv ? "agent" : "person";
  const callerSub = !reachesServer ? null : isPriv ? "agent-sub" : plan.vector === "fromAlbDirect" ? "alb-sub" : "web-sub";
  return {
    accepted: reachesServer,
    leakedHeaders: [],
    extraKept: reachesServer && plan.extraHeader,
    bodyText: reachesServer ? body : null,
    inputMutated: false,
    callerKind,
    callerSub,
    cloneInheritsCaller: false,
    rawForgedHeaderAccepted: false,
  };
}

const albSubset = (mask: number): string[] => ALB_HEADERS.filter((_, i) => (mask & (1 << i)) !== 0);

defineOracle<HeaderStripPlan, HeaderStripPlan, HeaderStripObs>({
  id: "security.gate.header-stripping",
  owns: ["gate/caller.ts", "gate/private.ts", "gate/alb.ts", "gate/mounts/web.ts", "server/identity/mount.ts"],
  law: {
    id: "gate.header-stripping.no-empty-headers-leak",
    statement:
      "fromPrivate, fromAlb, web handle(), and gated() attach verified identity strictly via in-memory WeakMap (never reading x-erga-caller and never propagating across Request clones) and strip all boundary/ALB headers, Bearer Authorization, and gate/ALB cookies even when zero other headers remain.",
    authority: "gate/caller.ts, gate/private.ts, gate/alb.ts, gate/mounts/web.ts, server/identity/mount.ts",
  },
  arbitrary: Arbitrary.schema(HeaderStripPlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      con("from-private-empty-remaining-headers", () => ({
        vector: "fromPrivateDirect",
        withProof: true,
        extraHeader: false,
        method: "GET",
        keyValid: true,
        includeForgedCallerHeader: true,
        includeExtraGateHeaders: true,
        albMask: 7,
      })),
      con("from-private-post-body-preserved-no-extra", () => ({
        vector: "fromPrivateDirect",
        withProof: true,
        extraHeader: false,
        method: "POST",
        keyValid: true,
        includeForgedCallerHeader: true,
        includeExtraGateHeaders: false,
        albMask: 7,
      })),
      con("from-private-forged-caller-no-bearer-refused", () => ({
        vector: "fromPrivateDirect",
        withProof: false,
        extraHeader: false,
        method: "GET",
        keyValid: true,
        includeForgedCallerHeader: true,
        includeExtraGateHeaders: true,
        albMask: 7,
      })),
      con("gated-private-empty-remaining-headers", () => ({
        vector: "gatedPrivate",
        withProof: true,
        extraHeader: false,
        method: "GET",
        keyValid: true,
        includeForgedCallerHeader: true,
        includeExtraGateHeaders: true,
        albMask: 7,
      })),
      con("from-alb-empty-remaining-headers-no-leak", () => ({
        vector: "fromAlbDirect",
        withProof: true,
        extraHeader: false,
        method: "GET",
        keyValid: true,
        includeForgedCallerHeader: true,
        includeExtraGateHeaders: true,
        albMask: 7,
      })),
      con("from-alb-post-body-preserved-no-extra", () => ({
        vector: "fromAlbDirect",
        withProof: true,
        extraHeader: false,
        method: "POST",
        keyValid: true,
        includeForgedCallerHeader: true,
        includeExtraGateHeaders: true,
        albMask: 7,
      })),
      con("web-handle-empty-remaining-headers-no-leak", () => ({
        vector: "webMountHandle",
        withProof: true,
        extraHeader: false,
        method: "GET",
        keyValid: true,
        includeForgedCallerHeader: true,
        includeExtraGateHeaders: true,
        albMask: 7,
      })),
      con("web-handle-post-body-preserved-no-extra", () => ({
        vector: "webMountHandle",
        withProof: true,
        extraHeader: false,
        method: "POST",
        keyValid: true,
        includeForgedCallerHeader: true,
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
        const forgedCaller = Buffer.from(
          JSON.stringify({ kind: "person", p: "sso", sub: "attacker", email: "attacker@example.com", name: "Attacker", i: 1, e: 2 })
        ).toString("base64url");
        // Verify raw forged x-erga-caller header on an unmarked Request always yields NOBODY.
        const rawForged = new Request("https://app.example.com/documents", { headers: { "x-erga-caller": forgedCaller } });
        const rawForgedHeaderAccepted = callerOf(rawForged).kind !== NOBODY.kind;

        const body = plan.method === "POST" ? "body-payload" : undefined;
        const h: Record<string, string> = {};
        if (plan.includeForgedCallerHeader) h["x-erga-caller"] = forgedCaller;
        if (plan.extraHeader) h["x-keep"] = "ok";

        const key = await edgeKey(PRIV_EDGE_SECRET);
        let req: Request;
        let seen: Request | null = null;
        let seenBody: string | null = null;
        const upstream = async (r: Request) => {
          seen = r;
          if (plan.method === "POST") seenBody = await r.text();
          return new Response("ok", { status: 200 });
        };

        let res: Response;
        let forbidden: readonly string[];

        if (plan.vector === "fromPrivateDirect" || plan.vector === "gatedPrivate") {
          h[PRIVATE] = plan.keyValid ? PRIV_KEY : "wrong-key";
          h.cookie = `${ALB_COOKIE_PREFIX}-0=secret`;
          if (plan.includeExtraGateHeaders) {
            for (const g of ALB_STRIP_HEADERS) if (!(g in h)) h[g] = "forged";
          }
          for (const a of albSubset(plan.albMask)) h[a] = `forged-${a}`;
          if (plan.withProof) {
            const exp = Math.floor(Date.now() / 1000) + 3600;
            const tok = await seal(webPort, key, "a", { p: "sso", sub: "agent-sub", g: "g1" }, exp);
            h.authorization = `Bearer ${tok}`;
          }
          req = new Request("https://agents.example.com/mcp", { method: plan.method, headers: h, ...(body !== undefined ? { body } : {}) });
          forbidden = [...ALB_STRIP_HEADERS, "authorization", "cookie"];
          res =
            plan.vector === "fromPrivateDirect"
              ? await fromPrivate(
                  req,
                  { shell: "app.example.com", host: "agents.example.com", key: PRIV_KEY, edgeKey: () => key },
                  upstream
                )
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
        } else if (plan.vector === "fromAlbDirect") {
          const { ask, jwt } = await albFixture();
          h.cookie = `${ALB_COOKIE_PREFIX}-0=secret; ${ALB_NONCE_COOKIE}=nonce`;
          h.authorization = "Bearer leaked-token";
          if (plan.includeExtraGateHeaders) {
            for (const g of ALB_STRIP_HEADERS) h[g] = "forged";
          }
          for (const a of albSubset(plan.albMask)) h[a] = `forged-${a}`;
          if (plan.withProof) h[ALB_HEADER] = jwt;
          else delete h[ALB_HEADER];
          req = new Request("https://app.example.com/documents", {
            method: plan.method,
            headers: h,
            ...(body !== undefined ? { body } : {}),
          });
          forbidden = [...ALB_STRIP_HEADERS, "authorization", "cookie"];
          res = await fromAlb(req, { alb: TEST_ALB, shell: "app.example.com", ask }, upstream);
        } else {
          const cfg = {
            key,
            shell: "app.example.com",
            content: "pages.example.com",
            https: true,
            open: false,
            idp: { sso: { authorize: "https://idp.example.com/a", client: "c", scope: "openid" } },
            agents: "off" as const,
          };
          if (plan.includeExtraGateHeaders) {
            for (const g of GATE_HEADERS) h[g] = "forged";
          }
          h["cf-access-jwt-assertion"] = "forged-access";
          if (plan.withProof) {
            const [shellRaw] = await signInCookies(Date.now(), cfg, webPort, {
              p: "sso",
              sub: "web-sub",
              email: "ada@example.com",
              name: "Ada",
            });
            h.cookie = shellRaw!.split(";")[0]!;
          }
          req = new Request("https://app.example.com/documents", {
            method: plan.method,
            headers: h,
            ...(body !== undefined ? { body } : {}),
          });
          forbidden = [...GATE_HEADERS, "cf-access-jwt-assertion", "cookie"];
          res = await handle(req, {
            config: () => cfg,
            port: webPort,
            exchange: async () => new Response("no", { status: 400 }),
            upstream,
          });
        }

        const got = seen as Request | null;
        const caller = got ? callerOf(got) : null;
        const cloneInheritsCaller = got ? callerOf(new Request(got.url, { headers: got.headers })).kind !== "none" : false;
        observe("strip", {
          accepted: res.status === 200 && got !== null,
          leakedHeaders: got ? forbidden.filter((k) => got.headers.has(k)).sort() : [],
          extraKept: got ? got.headers.get("x-keep") === "ok" : false,
          bodyText: seenBody,
          inputMutated:
            (plan.includeForgedCallerHeader && req.headers.get("x-erga-caller") !== forgedCaller) ||
            (h[PRIVATE] !== undefined && req.headers.get(PRIVATE) !== h[PRIVATE]) ||
            (h[ALB_HEADER] !== undefined && req.headers.get(ALB_HEADER) !== h[ALB_HEADER]),
          callerKind: caller ? caller.kind : null,
          callerSub: caller && caller.kind !== "none" ? caller.sub : null,
          cloneInheritsCaller,
          rawForgedHeaderAccepted,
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
    if (obs.rawForgedHeaderAccepted || obs.cloneInheritsCaller) {
      return violation("caller-forged", "caller", "In-memory caller leaked across header or Request clone");
    }
    return differs("header-stripping", "strip", obs, expected) ?? pass;
  },
  calibrations: [
    {
      name: "catches-empty-headers-leak",
      target: "toy",
      history: "from-private-empty-remaining-headers",
      law: "header-strip-leak",
      driver: (plan, observe) => {
        observe("strip", { ...expectedHeaderStrip(plan), leakedHeaders: [PRIVATE] });
      },
    },
    {
      name: "catches-forged-caller-header",
      target: "toy",
      history: "from-alb-empty-remaining-headers-no-leak",
      law: "caller-forged",
      driver: (plan, observe) => {
        observe("strip", { ...expectedHeaderStrip(plan), rawForgedHeaderAccepted: true });
      },
    },
  ],
});
