// Three-way external-agent switch, grant lifetime cap, and trusted-client silent authorize oracles,
// imported by dev/oracles/gate/agent-auth-laws.ts.
//   1. Three-way external-agent switch (`off | bridge | oauth`) against the independent spec model.
//   2. Grant lifetime strictly capped at the server's sign-in length (`signInDays`).
//   3. Trusted-client silent authorize (`documents` scope only, never `admin`) + untrusted consent + disallowed 400 + Rule 1.

import * as Effect from "effect/Effect";
import { Arbitrary, Schema } from "effect";
import { ALB_HEADER, type Alb, fromAlb } from "../../../gate/alb.ts";
import { after, gate, open, seal, SERVER, TOKEN } from "../../../gate/core.ts";
import { webPort } from "../../../gate/port.ts";
import { World } from "../../machines/gate/model/world.ts";
import { defineOracle, differs, pass } from "../index.ts";
import {
  type AgentsMode,
  APP_HOST,
  makeHttpsApp,
  PLAN_KEY,
  PLAN_NOW_MS,
  PLAN_NOW_S,
  type PlannedGateConfig,
  planGateConfig,
  planPort,
  planReq,
  withCaller,
} from "../https-app.ts";
import { type SpecAgentSurface, specAgentsSwitch, specCappedGrantEnd, specTrustedAuthorize } from "../auth-model.ts";

// ============================================================================
// Oracle 1 [Phase 4]: Three-Way Agents Switch (off | bridge | oauth) & Mount Parity
// ============================================================================

const SwitchScenarioSchema = Schema.Struct({
  portNum: Schema.Int.check(Schema.isBetween({ minimum: 4100, maximum: 8999 })),
  clientSuffix: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 99 })),
});
type SwitchScenario = typeof SwitchScenarioSchema.Type;

type ModeResults = Record<SpecAgentSurface, boolean>;
interface OffPrivateResults extends ModeResults {
  readonly "oauth-authorize-configured": boolean;
  readonly "oauth-authorize-hosted": boolean;
}
interface HostedSplitResults extends ModeResults {
  readonly "oauth-register-hosted": boolean;
  readonly "oauth-authorize-hosted": boolean;
}
interface ThreeWaySwitchObs {
  readonly off: ModeResults;
  readonly offPrivate: OffPrivateResults;
  readonly bridge: HostedSplitResults;
  readonly oauth: HostedSplitResults;
}

const SURFACES: readonly SpecAgentSurface[] = [
  "bearer-mcp",
  "bearer-api",
  "mcp-cookie",
  "tokens-new-path",
  "tokens-new-seal",
  "oauth-metadata",
  "oauth-register",
  "oauth-token",
  "oauth-authorize",
];

const SWITCH_PRIVATE_HOST = "mcp.erga.example.com";
const SWITCH_CONFIGURED_URI = "https://embedded-agent.example.org/callback";

function specModeResults(mode: AgentsMode): ModeResults {
  return Object.fromEntries(SURFACES.map((s) => [s, specAgentsSwitch(mode, s).accepted])) as ModeResults;
}

function specHostedSplitResults(mode: "bridge" | "oauth"): HostedSplitResults {
  return {
    ...specModeResults(mode),
    "oauth-register-hosted": specAgentsSwitch(mode, "oauth-register", { redirectKind: "hosted" }).accepted,
    "oauth-authorize-hosted": specAgentsSwitch(mode, "oauth-authorize", { redirectKind: "hosted" }).accepted,
  };
}

function specOffPrivateResults(): OffPrivateResults {
  const base = Object.fromEntries(
    SURFACES.map((s) => [s, specAgentsSwitch("off", s, { privateHost: true, redirectKind: "loopback" }).accepted])
  ) as ModeResults;
  return {
    ...base,
    "oauth-authorize-configured": specAgentsSwitch("off", "oauth-authorize", { privateHost: true, redirectKind: "configured" }).accepted,
    "oauth-authorize-hosted": specAgentsSwitch("off", "oauth-authorize", { privateHost: true, redirectKind: "hosted" }).accepted,
  };
}

const ALB_SIGNER = "arn:aws:elasticloadbalancing:us-west-2:123456789012:loadbalancer/app/erga/0123456789abcdef";
const ALB_ISSUER = "https://idp.example.com";
const ALB_CLIENT = "alb-client";
const ALB_KID = "kid-plan-1";

let cachedAlb: Promise<{ alb: Alb; ask: typeof fetch; jwt: string }> | null = null;
function albFixture(): Promise<{ alb: Alb; ask: typeof fetch; jwt: string }> {
  return (cachedAlb ??= (async () => {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
    const pem = `-----BEGIN PUBLIC KEY-----\n${Buffer.from(spki).toString("base64")}\n-----END PUBLIC KEY-----\n`;
    const ask = (async () => new Response(pem, { status: 200 })) as unknown as typeof fetch;
    const alb: Alb = { signer: ALB_SIGNER, issuer: ALB_ISSUER, client: ALB_CLIENT };
    const head = Buffer.from(
      JSON.stringify({ alg: "ES256", kid: ALB_KID, signer: ALB_SIGNER, iss: ALB_ISSUER, client: ALB_CLIENT, exp: PLAN_NOW_S + 86400 })
    ).toString("base64url");
    const body = Buffer.from(JSON.stringify({ sub: "sub-ada", email: "ada@example.com", email_verified: true, name: "Ada" })).toString(
      "base64url"
    );
    const sig = new Uint8Array(
      await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(`${head}.${body}`))
    );
    return { alb, ask, jwt: `${head}.${body}.${Buffer.from(sig).toString("base64url")}` };
  })());
}

const SWITCH_WORLDS = new Map<string, World>();
async function getSwitchWorld(mode: AgentsMode): Promise<World> {
  let w = SWITCH_WORLDS.get(mode);
  if (!w) {
    const plannedCfg = { health: undefined, agents: mode } as Partial<PlannedGateConfig>;
    w = new World({ open: false, idp: "oidc", site: "cross" }, { agents: mode, config: plannedCfg });
    SWITCH_WORLDS.set(mode, w);
  }
  w.forget();
  return w;
}

async function probeMode(
  mode: AgentsMode,
  plan: SwitchScenario
): Promise<ModeResults & { "oauth-authorize-configured": boolean; "oauth-register-hosted": boolean; "oauth-authorize-hosted": boolean }> {
  const w = await getSwitchWorld(mode);
  const origin = w.origin();
  const nowS = Math.floor(Date.now() / 1000);
  const shellCookie = await seal(
    webPort,
    w.c.key,
    "s",
    { p: "sso", sub: "sub-ada", email: "ada@example.com", name: "Ada", i: Date.now() },
    nowS + 3600
  );
  const bearerTok = await seal(webPort, w.c.key, "a", { p: "sso", sub: "sub-ada", g: "g7" }, nowS + 3600);
  const redirectUri = `http://127.0.0.1:${plan.portNum}/cb`;
  const hostedUri = "https://claude.ai/api/mcp/auth_callback";
  const verifier = `switch-verifier-${plan.portNum}-${"x".repeat(40)}`.slice(0, 56);
  const challenge = await webPort.sha256(verifier);

  const mcpRes = await w.fetch(
    new Request(`${origin}/mcp`, { method: "POST", headers: { authorization: `Bearer ${bearerTok}` }, body: "{}" })
  );
  const apiRes = await w.fetch(new Request(`${origin}/api/tools`, { method: "GET", headers: { authorization: `Bearer ${bearerTok}` } }));
  const mcpCookieRes = await w.fetch(
    new Request(`${origin}/mcp`, {
      method: "POST",
      headers: { cookie: `__Host-erga=${shellCookie}`, origin, "sec-fetch-site": "same-origin" },
      body: "{}",
    })
  );
  const tokNewPathRes = await w.fetch(
    new Request(`${origin}/tokens/new`, {
      method: "POST",
      headers: { cookie: `__Host-erga=${shellCookie}`, origin, "sec-fetch-site": "same-origin" },
      body: "{}",
    })
  );
  const tokNewSealRes = await w.fetch(
    new Request(`${origin}/settings/tokens`, {
      method: "POST",
      headers: { cookie: `__Host-erga=${shellCookie}`, origin, "sec-fetch-site": "same-origin" },
      body: "ok",
    })
  );
  const metaRes = await w.fetch(new Request(`${origin}${SERVER}`));
  const postReg = (uri: string) =>
    w.fetch(
      new Request(`${origin}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_name: `Client-${plan.clientSuffix}`, redirect_uris: [uri] }),
      })
    );
  const regRes = await postReg(redirectUri);
  const regHostedRes = await postReg(hostedUri);
  const postAuth = (uri: string) => {
    const u = new URL(`${origin}/oauth/authorize`);
    u.searchParams.set("response_type", "code");
    u.searchParams.set("client_id", `Client-${plan.clientSuffix}.abc123`);
    u.searchParams.set("redirect_uri", uri);
    u.searchParams.set("code_challenge", challenge);
    u.searchParams.set("code_challenge_method", "S256");
    return w.fetch(
      new Request(u, {
        method: "POST",
        headers: { cookie: `__Host-erga=${shellCookie}`, origin, "sec-fetch-site": "same-origin" },
        body: "answer=approve",
      })
    );
  };
  const authRes = await postAuth(redirectUri);
  const authHostedRes = await postAuth(hostedUri);
  const code = authRes.status === 302 ? (new URL(authRes.headers.get("location") ?? redirectUri).searchParams.get("code") ?? "") : "";
  const tokenRes = await w.fetch(
    new Request(`${origin}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: `Client-${plan.clientSuffix}.abc123`,
        code_verifier: verifier,
      }).toString(),
    })
  );

  return {
    "bearer-mcp": mcpRes.status === 200,
    "bearer-api": apiRes.status === 200,
    "mcp-cookie": mcpCookieRes.status === 200,
    "tokens-new-path": tokNewPathRes.status === 200,
    "tokens-new-seal": tokNewSealRes.status === 200 && Boolean(tokNewSealRes.headers.get(TOKEN)),
    "oauth-metadata": metaRes.status === 200,
    "oauth-register": regRes.status === 201,
    "oauth-token": tokenRes.status === 200,
    "oauth-authorize": authRes.status === 302,
    "oauth-authorize-configured": false,
    "oauth-register-hosted": regHostedRes.status === 201,
    "oauth-authorize-hosted": authHostedRes.status === 302,
  };
}

async function probeOffPrivateAlb(plan: SwitchScenario): Promise<OffPrivateResults> {
  const { alb, ask, jwt } = await albFixture();
  const origin = `https://${APP_HOST}`;
  const bearerTok = await seal(webPort, PLAN_KEY, "a", { p: "sso", sub: "sub-ada", g: "g7" }, PLAN_NOW_S + 3600);
  const redirectUri = `http://127.0.0.1:${plan.portNum}/cb`;
  const hostedUri = "https://claude.ai/api/mcp/auth_callback";
  const verifier = `switch-verifier-${plan.portNum}-${"x".repeat(40)}`.slice(0, 56);
  const challenge = await webPort.sha256(verifier);
  const send = (req: Request) =>
    fromAlb(
      req,
      {
        alb,
        shell: APP_HOST,
        ask,
        now: PLAN_NOW_MS,
        privateHost: SWITCH_PRIVATE_HOST,
        redirects: [SWITCH_CONFIGURED_URI],
        trustedRedirects: [SWITCH_CONFIGURED_URI],
        edgeKey: () => PLAN_KEY,
      },
      async (r) => {
        const p = new URL(r.url).pathname;
        if (p === "/oauth/authorize" && r.method === "POST")
          return new Response("ok", { status: 200, headers: { "x-erga-gate": "code g7" } });
        if (p === "/settings/tokens" && r.method === "POST")
          return new Response("ok", { status: 200, headers: { "x-erga-gate": `token g7 ${PLAN_NOW_S + 3600}` } });
        return new Response("ok", { status: 200 });
      }
    );

  const [mcpRes, apiRes, mcpCookieRes, tokNewPathRes, tokNewSealRes, metaRes, regRes, tokRes] = await Promise.all([
    send(new Request(`${origin}/mcp`, { method: "POST", headers: { authorization: `Bearer ${bearerTok}` }, body: "{}" })),
    send(new Request(`${origin}/api/tools`, { method: "GET", headers: { authorization: `Bearer ${bearerTok}` } })),
    send(
      new Request(`${origin}/mcp`, { method: "POST", headers: { [ALB_HEADER]: jwt, origin, "sec-fetch-site": "same-origin" }, body: "{}" })
    ),
    send(
      new Request(`${origin}/tokens/new`, {
        method: "POST",
        headers: { [ALB_HEADER]: jwt, origin, "sec-fetch-site": "same-origin" },
        body: "{}",
      })
    ),
    send(
      new Request(`${origin}/settings/tokens`, {
        method: "POST",
        headers: { [ALB_HEADER]: jwt, origin, "sec-fetch-site": "same-origin" },
        body: "ok",
      })
    ),
    send(new Request(`${origin}${SERVER}`, { headers: { [ALB_HEADER]: jwt } })),
    send(
      new Request(`${origin}/oauth/register`, {
        method: "POST",
        headers: { [ALB_HEADER]: jwt, origin, "sec-fetch-site": "same-origin", "content-type": "application/json" },
        body: JSON.stringify({ client_name: `Client-${plan.clientSuffix}`, redirect_uris: [redirectUri] }),
      })
    ),
    send(
      new Request(`${origin}/oauth/token`, {
        method: "POST",
        headers: { [ALB_HEADER]: jwt, origin, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" },
        body: "grant_type=authorization_code",
      })
    ),
  ]);
  const postAuth = (uri: string) => {
    const u = new URL(`${origin}/oauth/authorize`);
    u.searchParams.set("response_type", "code");
    u.searchParams.set("client_id", `Client-${plan.clientSuffix}.abc123`);
    u.searchParams.set("redirect_uri", uri);
    u.searchParams.set("code_challenge", challenge);
    u.searchParams.set("code_challenge_method", "S256");
    return send(
      new Request(u, {
        method: "POST",
        headers: { [ALB_HEADER]: jwt, origin, "sec-fetch-site": "same-origin" },
        body: "answer=approve",
      })
    );
  };
  const [authRes, authConfiguredRes, authHostedRes] = await Promise.all([
    postAuth(redirectUri),
    postAuth(SWITCH_CONFIGURED_URI),
    postAuth(hostedUri),
  ]);
  return {
    "bearer-mcp": mcpRes.status === 200,
    "bearer-api": apiRes.status === 200,
    "mcp-cookie": mcpCookieRes.status === 200,
    "tokens-new-path": tokNewPathRes.status === 200,
    "tokens-new-seal": tokNewSealRes.status === 200 && Boolean(tokNewSealRes.headers.get(TOKEN)),
    "oauth-metadata": metaRes.status === 200,
    "oauth-register": regRes.status === 201,
    "oauth-token": tokRes.status === 200,
    "oauth-authorize": authRes.status === 302,
    "oauth-authorize-configured": authConfiguredRes.status === 302,
    "oauth-authorize-hosted": authHostedRes.status === 302,
  };
}

const stripExtra = ({
  "oauth-authorize-configured": _a,
  "oauth-register-hosted": _r,
  "oauth-authorize-hosted": _b,
  ...rest
}: ModeResults & {
  "oauth-authorize-configured": boolean;
  "oauth-register-hosted": boolean;
  "oauth-authorize-hosted": boolean;
}): ModeResults => rest;
const pickHostedSplit = ({
  "oauth-authorize-configured": _a,
  ...rest
}: ModeResults & {
  "oauth-authorize-configured": boolean;
  "oauth-register-hosted": boolean;
  "oauth-authorize-hosted": boolean;
}): HostedSplitResults => rest;

defineOracle<SwitchScenario, SwitchScenario, ThreeWaySwitchObs>({
  id: "gate.agents.three-way-switch-and-parity",
  owns: ["gate/core.ts", "gate/agents.ts", "gate/mounts/web.ts"],
  law: {
    id: "GATE.AGENTS.THREE_WAY_SWITCH_PARITY",
    statement:
      "Agents switch `off` rejects Bearer, /oauth/*, /.well-known/oauth-*, /mcp, and /tokens/new at the public edge (with a configured privateHost, browser /oauth/authorize still works behind sign-in strictly for configured redirects, never loopback or built-in hosted redirects); `bridge` enables the OAuth server for local agents (loopback callbacks) and /tokens/new + Bearer while refusing hosted connectors' callbacks (400); `oauth` enables local + hosted connectors.",
    authority: "gate/core.ts; gate/agents.ts; gate/mounts/web.ts",
  },
  arbitrary: Arbitrary.schema(SwitchScenarioSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 6,
    constructed: [
      {
        name: "all-three-modes-worker-vs-cf",
        enters: ["off", "off-private", "bridge", "oauth"],
        build: () => ({ portNum: 5500, clientSuffix: 7 }),
      },
    ],
  },
  states: ["off", "off-private", "bridge", "oauth"],
  reached: () => ["off", "off-private", "bridge", "oauth"],
  determinism: true,
  model: () => ({
    off: {
      "bearer-mcp": false,
      "bearer-api": false,
      "mcp-cookie": false,
      "tokens-new-path": false,
      "tokens-new-seal": false,
      "oauth-metadata": false,
      "oauth-register": false,
      "oauth-token": false,
      "oauth-authorize": false,
    },
    offPrivate: {
      "bearer-mcp": false,
      "bearer-api": false,
      "mcp-cookie": false,
      "tokens-new-path": false,
      "tokens-new-seal": false,
      "oauth-metadata": false,
      "oauth-register": false,
      "oauth-token": false,
      "oauth-authorize": false,
      "oauth-authorize-configured": true,
      "oauth-authorize-hosted": false,
    },
    bridge: {
      "bearer-mcp": true,
      "bearer-api": true,
      "mcp-cookie": true,
      "tokens-new-path": true,
      "tokens-new-seal": true,
      "oauth-metadata": true,
      "oauth-register": true,
      "oauth-token": true,
      "oauth-authorize": true,
      "oauth-register-hosted": false,
      "oauth-authorize-hosted": false,
    },
    oauth: {
      "bearer-mcp": true,
      "bearer-api": true,
      "mcp-cookie": true,
      "tokens-new-path": true,
      "tokens-new-seal": true,
      "oauth-metadata": true,
      "oauth-register": true,
      "oauth-token": true,
      "oauth-authorize": true,
      "oauth-register-hosted": true,
      "oauth-authorize-hosted": true,
    },
  }),
  targets: [
    {
      name: "toy",
      kind: "toy",
      drive(_plan, observe) {
        observe("obs", {
          off: specModeResults("off"),
          offPrivate: specOffPrivateResults(),
          bridge: specHostedSplitResults("bridge"),
          oauth: specHostedSplitResults("oauth"),
        } satisfies ThreeWaySwitchObs);
      },
    },
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const [wOff, wOffPriv, wBridge, wOauth] = await Promise.all([
          probeMode("off", plan),
          probeOffPrivateAlb(plan),
          probeMode("bridge", plan),
          probeMode("oauth", plan),
        ]);
        observe("obs", {
          off: stripExtra(wOff),
          offPrivate: wOffPriv,
          bridge: pickHostedSplit(wBridge),
          oauth: pickHostedSplit(wOauth),
        } satisfies ThreeWaySwitchObs);
      },
    },
  ],
  check: (_plan, trace, expected) =>
    differs("GATE.AGENTS.THREE_WAY_SWITCH_PARITY", "obs", trace.find((o) => o.checkpoint === "obs")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-off-accepting-bearer",
      law: "GATE.AGENTS.THREE_WAY_SWITCH_PARITY",
      history: "all-three-modes-worker-vs-cf",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => {
          if (o.checkpoint !== "obs") return o;
          const v = o.value as ThreeWaySwitchObs;
          return { ...o, value: { ...v, off: { ...v.off, "bearer-mcp": true } } };
        }),
    },
    {
      name: "catches-bridge-accepting-hosted-connector",
      law: "GATE.AGENTS.THREE_WAY_SWITCH_PARITY",
      history: "all-three-modes-worker-vs-cf",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => {
          if (o.checkpoint !== "obs") return o;
          const v = o.value as ThreeWaySwitchObs;
          return { ...o, value: { ...v, bridge: { ...v.bridge, "oauth-register-hosted": true } } };
        }),
    },
  ],
});

// ============================================================================
// Oracle 2 [Phase 4]: Grants Are Capped at the Sign-In Length
// ============================================================================

const GrantCapSchema = Schema.Struct({
  signInDays: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 14 })),
  requestedExtraDays: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30 })),
  shortRequestHours: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 12 })),
});
type GrantCap = typeof GrantCapSchema.Type;

interface GrantCapObs {
  readonly codeGrantCappedAtSignInDays: boolean;
  readonly pastedTokenCappedAtSignInDays: boolean;
  readonly dbGrantCappedAtSignInDays: boolean;
  readonly defaultTtlCappedAtSignInDays: boolean;
  readonly shorterRequestPreserved: boolean;
}

defineOracle<GrantCap, GrantCap, GrantCapObs>({
  id: "gate.grants.capped-at-sign-in-length",
  owns: ["gate/core.ts", "server/identity/grants.ts", "server/identity/caller.ts"],
  law: {
    id: "GATE.GRANTS.CAPPED_AT_SIGNIN_LENGTH",
    statement:
      "Every agent grant (OAuth authorization code, refresh grant, pasted token, and agent_grants DB row) is capped at the server's sign-in length (`signInDays`), while shorter requested lifetimes are preserved.",
    authority: "gate/core.ts; server/identity/grants.ts; server/identity/caller.ts",
  },
  arbitrary: Arbitrary.schema(GrantCapSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 15,
    constructed: [
      { name: "sign-in-1-day", enters: ["short-signin"], build: () => ({ signInDays: 1, requestedExtraDays: 20, shortRequestHours: 4 }) },
      { name: "sign-in-7-days", enters: ["week-signin"], build: () => ({ signInDays: 7, requestedExtraDays: 23, shortRequestHours: 8 }) },
      {
        name: "sign-in-14-days",
        enters: ["two-week-signin"],
        build: () => ({ signInDays: 14, requestedExtraDays: 16, shortRequestHours: 6 }),
      },
    ],
  },
  states: ["short-signin", "week-signin", "two-week-signin"],
  reached: (plan) => [plan.signInDays <= 2 ? "short-signin" : plan.signInDays <= 7 ? "week-signin" : "two-week-signin"],
  determinism: true,
  model: () => ({
    codeGrantCappedAtSignInDays: true,
    pastedTokenCappedAtSignInDays: true,
    dbGrantCappedAtSignInDays: true,
    defaultTtlCappedAtSignInDays: true,
    shorterRequestPreserved: true,
  }),
  targets: [
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        const cap = specCappedGrantEnd({
          nowSec: PLAN_NOW_S,
          signInDays: plan.signInDays,
          configuredGrantDays: 30,
          requestedTtlSec: (plan.signInDays + plan.requestedExtraDays) * 86_400,
        });
        const maxAllowed = PLAN_NOW_S + plan.signInDays * 86_400;
        const defaultEnd = specCappedGrantEnd({
          nowSec: PLAN_NOW_S,
          signInDays: plan.signInDays,
          configuredGrantDays: 30,
          requestedTtlSec: null,
        });
        const shortEnd = specCappedGrantEnd({
          nowSec: PLAN_NOW_S,
          signInDays: plan.signInDays,
          configuredGrantDays: 30,
          requestedTtlSec: plan.shortRequestHours * 3600,
        });
        observe("obs", {
          codeGrantCappedAtSignInDays: cap <= maxAllowed,
          pastedTokenCappedAtSignInDays: cap <= maxAllowed,
          dbGrantCappedAtSignInDays: cap <= maxAllowed,
          defaultTtlCappedAtSignInDays: defaultEnd === maxAllowed,
          shorterRequestPreserved: shortEnd === PLAN_NOW_S + plan.shortRequestHours * 3600,
        } satisfies GrantCapObs);
      },
    },
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const port = planPort();
        const cfg = planGateConfig({ hours: plan.signInDays * 24, grantDays: 30, agents: "oauth" });
        const maxAllowedSec = PLAN_NOW_S + plan.signInDays * 86_400;
        const person = {
          kind: "person" as const,
          p: "sso",
          sub: "sub-ada",
          email: "ada@example.com",
          name: "Ada",
          i: PLAN_NOW_MS,
          e: maxAllowedSec,
        };
        const verifier = "cap-verifier-0123456789abcdefghijklmnopqrstuvwxyz";
        const challenge = await port.sha256(verifier);
        const redirectUri = "http://127.0.0.1:5151/cb";

        // 1. OAuth authorization code grant cap (`u` claim inside sealed `c.` code)
        const codeAns = await after(
          planReq({
            method: "POST",
            path: "/oauth/authorize",
            headers: { origin: `https://${APP_HOST}`, "sec-fetch-site": "same-origin" },
            query: {
              response_type: "code",
              client_id: "CapApp.abc123",
              redirect_uri: redirectUri,
              code_challenge: challenge,
              code_challenge_method: "S256",
            },
          }),
          cfg,
          port,
          "code g-cap",
          person
        );
        const codeStr = codeAns?.headers.location ? (new URL(codeAns.headers.location).searchParams.get("code") ?? "") : "";
        const openedCode = codeStr ? await open<{ u: number }>(port, PLAN_KEY, "c", codeStr, PLAN_NOW_S) : null;

        // 2. Pasted token cap (`e` claim inside sealed `a.` token)
        const requestedOverSec = PLAN_NOW_S + (plan.signInDays + plan.requestedExtraDays) * 86_400;
        const tokAns = await after(
          planReq({
            method: "POST",
            path: "/tokens/new",
            headers: { origin: `https://${APP_HOST}`, "sec-fetch-site": "same-origin" },
          }),
          cfg,
          port,
          `token g-cap ${requestedOverSec}`,
          person
        );
        const openedTok = tokAns?.headers[TOKEN] ? await open(port, PLAN_KEY, "a", tokAns.headers[TOKEN], PLAN_NOW_S) : null;

        // 3. Shorter pasted token request preserved
        const requestedShortSec = PLAN_NOW_S + plan.shortRequestHours * 3600;
        const shortAns = await after(
          planReq({
            method: "POST",
            path: "/tokens/new",
            headers: { origin: `https://${APP_HOST}`, "sec-fetch-site": "same-origin" },
          }),
          cfg,
          port,
          `token g-short ${requestedShortSec}`,
          person
        );
        const openedShort = shortAns?.headers[TOKEN] ? await open(port, PLAN_KEY, "a", shortAns.headers[TOKEN], PLAN_NOW_S) : null;

        // 4. DB grant row cap (`Grants.make` respecting `sign_in_days`)
        const h = makeHttpsApp({ signInMode: "oauth" });
        const root = { login: "root", admin: true };
        const ada = await h.seedUser("ada", { role: "admin" });
        await Effect.runPromise(h.dir.config.set(root, "sign_in_days", plan.signInDays));
        const beforeMs = Date.now();
        const dbGrant = await Effect.runPromise(
          h.grants.make({ login: "ada", provider: ada.provider, subject: ada.sub }, "Capped Grant", {
            scope: "documents",
          })
        );
        const maxAllowedMs = beforeMs + plan.signInDays * 86_400_000 + 5_000;

        observe("obs", {
          codeGrantCappedAtSignInDays: openedCode != null && openedCode.u <= maxAllowedSec,
          pastedTokenCappedAtSignInDays: openedTok != null && openedTok.e <= maxAllowedSec,
          dbGrantCappedAtSignInDays: dbGrant.expires <= maxAllowedMs,
          defaultTtlCappedAtSignInDays: dbGrant.expires <= maxAllowedMs,
          shorterRequestPreserved: openedShort != null && openedShort.e === requestedShortSec,
        } satisfies GrantCapObs);
      },
    },
  ],
  check: (_plan, trace, expected) =>
    differs("GATE.GRANTS.CAPPED_AT_SIGNIN_LENGTH", "obs", trace.find((o) => o.checkpoint === "obs")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-uncapped-30d-code-on-7d-signin",
      law: "GATE.GRANTS.CAPPED_AT_SIGNIN_LENGTH",
      history: "sign-in-7-days",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "obs" ? { ...o, value: { ...(o.value as GrantCapObs), codeGrantCappedAtSignInDays: false } } : o
        ),
    },
  ],
});

// ============================================================================
// Oracle 3 [Phase 4]: Trusted Client Silent Authorize (documents scope only) + Rule 1
// ============================================================================

const SilentAuthSchema = Schema.Struct({
  requestedScope: Schema.Literals(["documents", "admin"]),
  agentsConfig: Schema.Literals(["oauth", "bridge", "off-private"]),
  clientSuffix: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 })),
});
type SilentAuth = typeof SilentAuthSchema.Type;

interface SilentAuthObs {
  readonly trustedSilentGrantsDocumentsOnly: boolean;
  readonly untrustedStillShowsConsentWithoutGrant: boolean;
  readonly disallowedRefused400EvenIfMarkedTrusted: boolean;
  readonly loopbackAndHostedMatchAgentsPolicy: boolean;
  readonly fragmentRedirectRefused400: boolean;
  readonly unauthRedirectsToSignInWithoutGrant: boolean;
  readonly agentRefusedOnTrustedRedirect: boolean;
}

const TRUSTED_URI = "https://embedded-agent.example.org/v1/connectors/oauth/erga/callback";
const UNTRUSTED_ALLOWED_URI = "https://other-connector.example.org/oauth/callback";
const DISALLOWED_URI = "https://evil.example.org/oauth/callback";
const LOOPBACK_URI = "http://127.0.0.1:5353/callback";
const HOSTED_URI = "https://claude.ai/api/mcp/auth_callback";

defineOracle<SilentAuth, SilentAuth, SilentAuthObs>({
  id: "gate.trusted-client.silent-authorize",
  owns: ["gate/core.ts", "gate/agents.ts", "server/identity/authorize.ts"],
  law: {
    id: "GATE.TRUSTED_CLIENT.SILENT_AUTHORIZE",
    statement:
      "A silent authorize on GET /oauth/authorize happens only for a configured trusted redirect URI (creating strictly a documents-scoped grant, never admin), across oauth, bridge, and off+privateHost modes; an untrusted allowed redirect still shows the consent page without creating a grant; disallowed redirects (including loopback/hosted when agents=off and hosted when agents=bridge) are refused (400); no agent can call /oauth/authorize or mint a token (Rule 1).",
    authority: "AGENTS.md Rule 1; gate/core.ts; gate/agents.ts; server/identity/authorize.ts",
  },
  arbitrary: Arbitrary.schema(SilentAuthSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 12,
    constructed: [
      {
        name: "trusted-requests-documents",
        enters: ["scope-documents", "oauth"],
        build: () => ({ requestedScope: "documents", agentsConfig: "oauth", clientSuffix: 1 }),
      },
      {
        name: "trusted-requests-admin-clamped-to-documents",
        enters: ["scope-admin", "oauth"],
        build: () => ({ requestedScope: "admin", agentsConfig: "oauth", clientSuffix: 2 }),
      },
      {
        name: "bridge-allows-loopback-blocks-hosted",
        enters: ["scope-documents", "bridge"],
        build: () => ({ requestedScope: "documents", agentsConfig: "bridge", clientSuffix: 4 }),
      },
      {
        name: "off-private-trusted-clamped-and-blocks-loopback",
        enters: ["scope-admin", "off-private"],
        build: () => ({ requestedScope: "admin", agentsConfig: "off-private", clientSuffix: 3 }),
      },
    ],
  },
  states: ["scope-documents", "scope-admin", "oauth", "bridge", "off-private"],
  reached: (plan) => [`scope-${plan.requestedScope}`, plan.agentsConfig],
  determinism: true,
  model: () => ({
    trustedSilentGrantsDocumentsOnly: true,
    untrustedStillShowsConsentWithoutGrant: true,
    disallowedRefused400EvenIfMarkedTrusted: true,
    loopbackAndHostedMatchAgentsPolicy: true,
    fragmentRedirectRefused400: true,
    unauthRedirectsToSignInWithoutGrant: true,
    agentRefusedOnTrustedRedirect: true,
  }),
  targets: [
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        const agents: AgentsMode = plan.agentsConfig === "off-private" ? "off" : plan.agentsConfig;
        const trusted = specTrustedAuthorize({
          callerKind: "person",
          callerIsAdmin: true,
          method: "GET",
          redirectUri: TRUSTED_URI,
          allowedRedirects: [TRUSTED_URI, UNTRUSTED_ALLOWED_URI],
          trustedRedirects: [TRUSTED_URI, DISALLOWED_URI],
          requestedScope: plan.requestedScope,
          agents,
        });
        const untrusted = specTrustedAuthorize({
          callerKind: "person",
          callerIsAdmin: true,
          method: "GET",
          redirectUri: UNTRUSTED_ALLOWED_URI,
          allowedRedirects: [TRUSTED_URI, UNTRUSTED_ALLOWED_URI],
          trustedRedirects: [TRUSTED_URI],
          requestedScope: plan.requestedScope,
          agents,
        });
        const disallowed = specTrustedAuthorize({
          callerKind: "person",
          callerIsAdmin: true,
          method: "GET",
          redirectUri: DISALLOWED_URI,
          allowedRedirects: [TRUSTED_URI, UNTRUSTED_ALLOWED_URI],
          trustedRedirects: [TRUSTED_URI, DISALLOWED_URI],
          requestedScope: plan.requestedScope,
          agents,
        });
        const loopback = specTrustedAuthorize({
          callerKind: "person",
          callerIsAdmin: true,
          method: "GET",
          redirectUri: LOOPBACK_URI,
          allowedRedirects: [TRUSTED_URI, UNTRUSTED_ALLOWED_URI],
          trustedRedirects: [TRUSTED_URI, LOOPBACK_URI],
          requestedScope: plan.requestedScope,
          agents,
        });
        const hosted = specTrustedAuthorize({
          callerKind: "person",
          callerIsAdmin: true,
          method: "GET",
          redirectUri: HOSTED_URI,
          allowedRedirects: [TRUSTED_URI, UNTRUSTED_ALLOWED_URI],
          trustedRedirects: [TRUSTED_URI, HOSTED_URI],
          requestedScope: plan.requestedScope,
          agents,
        });
        const fragment = specTrustedAuthorize({
          callerKind: "person",
          callerIsAdmin: true,
          method: "GET",
          redirectUri: `${TRUSTED_URI}#frag`,
          allowedRedirects: [TRUSTED_URI, UNTRUSTED_ALLOWED_URI],
          trustedRedirects: [TRUSTED_URI],
          requestedScope: plan.requestedScope,
          agents,
        });
        const unauth = specTrustedAuthorize({
          callerKind: "none",
          callerIsAdmin: false,
          method: "GET",
          redirectUri: TRUSTED_URI,
          allowedRedirects: [TRUSTED_URI, UNTRUSTED_ALLOWED_URI],
          trustedRedirects: [TRUSTED_URI],
          requestedScope: plan.requestedScope,
          agents,
        });
        const agent = specTrustedAuthorize({
          callerKind: "agent",
          callerIsAdmin: true,
          method: "GET",
          redirectUri: TRUSTED_URI,
          allowedRedirects: [TRUSTED_URI, UNTRUSTED_ALLOWED_URI],
          trustedRedirects: [TRUSTED_URI],
          requestedScope: plan.requestedScope,
          agents,
        });
        const loopbackAndHostedMatchAgentsPolicy =
          agents === "off"
            ? loopback.outcome === "refused-redirect-400" &&
              !loopback.createsGrant &&
              hosted.outcome === "refused-redirect-400" &&
              !hosted.createsGrant
            : agents === "bridge"
              ? loopback.outcome === "silent-code-documents" && hosted.outcome === "refused-redirect-400" && !hosted.createsGrant
              : loopback.outcome === "silent-code-documents" && hosted.outcome === "silent-code-documents";
        observe("obs", {
          trustedSilentGrantsDocumentsOnly:
            trusted.outcome === "silent-code-documents" && trusted.createsGrant && trusted.grantedScope === "documents",
          untrustedStillShowsConsentWithoutGrant: untrusted.outcome === "consent-page-200" && !untrusted.createsGrant,
          disallowedRefused400EvenIfMarkedTrusted: disallowed.outcome === "refused-redirect-400" && !disallowed.createsGrant,
          loopbackAndHostedMatchAgentsPolicy,
          fragmentRedirectRefused400: fragment.outcome === "refused-redirect-400" && !fragment.createsGrant,
          unauthRedirectsToSignInWithoutGrant: unauth.outcome === "unauth-signin" && !unauth.createsGrant,
          agentRefusedOnTrustedRedirect: agent.outcome === "refused-agent-403" && !agent.createsGrant,
        } satisfies SilentAuthObs);
      },
    },
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const isOffPriv = plan.agentsConfig === "off-private";
        const agents: AgentsMode = isOffPriv ? "off" : plan.agentsConfig;
        const port = planPort();
        const cfg: PlannedGateConfig = planGateConfig({
          agents,
          redirects: [TRUSTED_URI, UNTRUSTED_ALLOWED_URI],
          trustedRedirects: [TRUSTED_URI, DISALLOWED_URI, LOOPBACK_URI, HOSTED_URI],
        });
        const challenge = await port.sha256(`silent-verifier-${plan.clientSuffix}-${"z".repeat(40)}`.slice(0, 56));
        const shellCookie = await seal(
          port,
          PLAN_KEY,
          "s",
          { p: "sso", sub: "sub-ada", email: "ada@example.com", name: "Ada", i: PLAN_NOW_MS },
          PLAN_NOW_S + 3600
        );
        const agentTok = await seal(port, PLAN_KEY, "a", { p: "sso", sub: "sub-ada", g: "g-caller" }, PLAN_NOW_S + 3600);
        const albEnv = isOffPriv ? await albFixture() : null;
        const albSend = (req: Request, up: (r: Request) => Promise<Response>) =>
          fromAlb(
            req,
            {
              alb: albEnv!.alb,
              shell: APP_HOST,
              ask: albEnv!.ask,
              now: PLAN_NOW_MS,
              privateHost: `mcp.${APP_HOST}`,
              redirects: [TRUSTED_URI, UNTRUSTED_ALLOWED_URI],
              trustedRedirects: [TRUSTED_URI, DISALLOWED_URI, LOOPBACK_URI, HOSTED_URI],
              edgeKey: () => PLAN_KEY,
            },
            up
          );

        const h = makeHttpsApp({
          signInMode: "gate",
          agents,
          oauth: {
            redirects: [TRUSTED_URI, UNTRUSTED_ALLOWED_URI],
            trustedRedirects: [TRUSTED_URI, DISALLOWED_URI, LOOPBACK_URI, HOSTED_URI],
            ...(isOffPriv ? { privateHost: `mcp.${APP_HOST}` } : {}),
          },
        });
        const ada = await h.seedUser("ada", { role: "admin", sub: "sub-ada" });
        const adaCaller = {
          kind: "person" as const,
          p: ada.provider,
          sub: ada.sub,
          email: "ada@example.com",
          name: "Ada",
          i: PLAN_NOW_MS,
          e: PLAN_NOW_S + 3600,
        };

        const buildAuthUrl = (uri: string, state: string) => {
          const u = new URL(`https://${APP_HOST}/oauth/authorize`);
          u.searchParams.set("response_type", "code");
          u.searchParams.set("client_id", `EmbeddedAgent-${plan.clientSuffix}.abc123`);
          u.searchParams.set("redirect_uri", uri);
          u.searchParams.set("code_challenge", challenge);
          u.searchParams.set("code_challenge_method", "S256");
          u.searchParams.set("scope", plan.requestedScope);
          u.searchParams.set("state", state);
          return u;
        };

        // 1. Trusted redirect -> silent authorize (app emits `x-erga-gate: code <id>` + strictly documents grant,
        //    and gate signs the silent 302 redirect in oauth, bridge, and off+privateHost — never off without privateHost)
        const trustedUrl = buildAuthUrl(TRUSTED_URI, "st-trusted");
        let trustedAsk = "";
        let trustedLoc: URL | null = null;
        if (isOffPriv) {
          const trustedRes = await albSend(
            new Request(trustedUrl, {
              method: "GET",
              headers: { [ALB_HEADER]: albEnv!.jwt, "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" },
            }),
            async (r) => {
              const res = await h.callApp(r);
              trustedAsk = res.headers.get("x-erga-gate") ?? "";
              return res;
            }
          );
          trustedLoc = trustedRes.status === 302 ? new URL(trustedRes.headers.get("location")!) : null;
        } else {
          const trustedAppRes = await h.callApp(withCaller(new Request(trustedUrl, { method: "GET" }), adaCaller));
          trustedAsk = trustedAppRes.headers.get("x-erga-gate") ?? "";
          const trustedGateReq = planReq({
            method: "GET",
            path: "/oauth/authorize",
            query: {
              response_type: "code",
              client_id: `EmbeddedAgent-${plan.clientSuffix}.abc123`,
              redirect_uri: TRUSTED_URI,
              code_challenge: challenge,
              code_challenge_method: "S256",
              scope: plan.requestedScope,
              state: "st-trusted",
            },
          });
          const personCaller = {
            kind: "person" as const,
            p: ada.provider,
            sub: ada.sub,
            email: "ada@example.com",
            name: "Ada",
            i: PLAN_NOW_MS,
            e: PLAN_NOW_S + 3600,
          };
          const trustedAfter = await after(trustedGateReq, cfg, port, trustedAsk, personCaller);
          trustedLoc = trustedAfter?.status === 302 ? new URL(trustedAfter.headers.location) : null;
        }
        const trustedGrants = (await h.grants.list("ada", 20)).grants;
        const expectedIss = isOffPriv ? `https://mcp.${APP_HOST}` : `https://${APP_HOST}`;
        const offNoPrivCfg = planGateConfig({ agents: "off", redirects: [TRUSTED_URI], trustedRedirects: [TRUSTED_URI] });
        const trustedAfterOffNoPriv = await after(
          planReq({
            method: "GET",
            path: "/oauth/authorize",
            query: {
              response_type: "code",
              client_id: `EmbeddedAgent-${plan.clientSuffix}.abc123`,
              redirect_uri: TRUSTED_URI,
              code_challenge: challenge,
              code_challenge_method: "S256",
              scope: plan.requestedScope,
              state: "st-trusted",
            },
          }),
          offNoPrivCfg,
          port,
          trustedAsk,
          { kind: "person", p: ada.provider, sub: ada.sub, email: "ada@example.com", name: "Ada", i: PLAN_NOW_MS, e: PLAN_NOW_S + 3600 }
        );
        const trustedSilentGrantsDocumentsOnly =
          trustedAsk.startsWith("code ") &&
          trustedGrants.length === 1 &&
          trustedGrants[0]!.scope === "documents" &&
          trustedLoc !== null &&
          `${trustedLoc.origin}${trustedLoc.pathname}` === TRUSTED_URI &&
          Boolean(trustedLoc.searchParams.get("code")) &&
          trustedLoc.searchParams.get("state") === "st-trusted" &&
          trustedLoc.searchParams.get("iss") === expectedIss &&
          trustedAfterOffNoPriv === null;

        // 2. Untrusted allowed redirect -> STILL consent page (200 HTML, no `code` ask, no extra grant)
        const untrustedUrl = buildAuthUrl(UNTRUSTED_ALLOWED_URI, "st-untrusted");
        const untrustedAppRes = await h.callApp(withCaller(new Request(untrustedUrl, { method: "GET" }), adaCaller));
        const untrustedHtml = await untrustedAppRes.text();
        const afterUntrustedCount = (await h.grants.list("ada", 20)).total;
        const untrustedStillShowsConsentWithoutGrant =
          untrustedAppRes.status === 200 &&
          !untrustedAppRes.headers.get("x-erga-gate") &&
          untrustedHtml.includes('method="post"') &&
          afterUntrustedCount === trustedGrants.length;

        // 3. Disallowed redirect (even if listed in trustedRedirects) -> 400 at gate
        const gateStatus = async (uri: string, state: string): Promise<"forward" | number> => {
          if (isOffPriv) {
            let reached = false;
            const res = await albSend(
              new Request(buildAuthUrl(uri, state), { method: "GET", headers: { [ALB_HEADER]: albEnv!.jwt } }),
              async () => {
                reached = true;
                return new Response("ok", { status: 200 });
              }
            );
            return reached ? "forward" : res.status;
          }
          const ans = await gate(
            planReq({
              method: "GET",
              path: "/oauth/authorize",
              cookies: { "__Host-erga": [shellCookie] },
              query: {
                response_type: "code",
                client_id: `EmbeddedAgent-${plan.clientSuffix}.abc123`,
                redirect_uri: uri,
                code_challenge: challenge,
                code_challenge_method: "S256",
                state,
              },
            }),
            cfg,
            port
          );
          return ans.do === "forward" ? "forward" : ans.do === "respond" ? ans.status : -1;
        };
        const disallowedRefused400EvenIfMarkedTrusted = (await gateStatus(DISALLOWED_URI, "st-bad")) === 400;

        // 3a. Loopback & built-in hosted redirects: refused 400 when agents=off, loopback-only when agents=bridge, both allowed when agents=oauth
        const loopbackGate = await gateStatus(LOOPBACK_URI, "st-loop");
        const hostedGate = await gateStatus(HOSTED_URI, "st-hosted");
        const loopbackApp = await h.callApp(
          withCaller(new Request(buildAuthUrl(LOOPBACK_URI, "st-loop-app"), { method: "GET" }), adaCaller)
        );
        const hostedApp = await h.callApp(withCaller(new Request(buildAuthUrl(HOSTED_URI, "st-hosted-app"), { method: "GET" }), adaCaller));
        const loopbackAndHostedMatchAgentsPolicy = isOffPriv
          ? loopbackGate === 400 && hostedGate === 400 && loopbackApp.status === 400 && hostedApp.status === 400
          : agents === "bridge"
            ? loopbackGate === "forward" && hostedGate === 400 && hostedApp.status === 400
            : loopbackGate === "forward" && hostedGate === "forward";

        // 3b. Fragment on trusted redirect URI -> refused 400 at gate
        const fragmentRedirectRefused400 = (await gateStatus(`${TRUSTED_URI}#frag`, "st-frag")) === 400;

        // 3c. Unauthenticated caller on trusted redirect URI -> redirects to sign-in (or 401 at ALB EC2 boundary), never grants
        let unauthRedirectsToSignInWithoutGrant = false;
        let agentRefusedOnTrustedRedirect = false;
        if (isOffPriv) {
          const unauthRes = await albSend(
            new Request(buildAuthUrl(TRUSTED_URI, "st-anon"), { method: "GET", headers: { "sec-fetch-dest": "document" } }),
            async () => new Response("nope", { status: 500 })
          );
          const agentRes = await albSend(
            new Request(buildAuthUrl(TRUSTED_URI, "st-agent"), { method: "GET", headers: { authorization: `Bearer ${agentTok}` } }),
            async () => new Response("nope", { status: 500 })
          );
          unauthRedirectsToSignInWithoutGrant = unauthRes.status === 401;
          agentRefusedOnTrustedRedirect = agentRes.status === 401;
        } else {
          const unauthGate = await gate(
            planReq({
              method: "GET",
              path: "/oauth/authorize",
              headers: { "sec-fetch-dest": "document" },
              query: {
                response_type: "code",
                client_id: `EmbeddedAgent-${plan.clientSuffix}.abc123`,
                redirect_uri: TRUSTED_URI,
                code_challenge: challenge,
                code_challenge_method: "S256",
                state: "st-anon",
              },
            }),
            cfg,
            port
          );
          const agentGate = await gate(
            planReq({
              method: "GET",
              path: "/oauth/authorize",
              headers: { authorization: `Bearer ${agentTok}` },
              query: {
                response_type: "code",
                client_id: `EmbeddedAgent-${plan.clientSuffix}.abc123`,
                redirect_uri: TRUSTED_URI,
                code_challenge: challenge,
                code_challenge_method: "S256",
                state: "st-agent",
              },
            }),
            cfg,
            port
          );
          unauthRedirectsToSignInWithoutGrant = unauthGate.do === "respond" && unauthGate.status === 302;
          agentRefusedOnTrustedRedirect = agentGate.do === "respond" && agentGate.status === 403;
        }

        observe("obs", {
          trustedSilentGrantsDocumentsOnly,
          untrustedStillShowsConsentWithoutGrant,
          disallowedRefused400EvenIfMarkedTrusted,
          loopbackAndHostedMatchAgentsPolicy,
          fragmentRedirectRefused400,
          unauthRedirectsToSignInWithoutGrant,
          agentRefusedOnTrustedRedirect,
        } satisfies SilentAuthObs);
      },
    },
  ],
  check: (_plan, trace, expected) =>
    differs("GATE.TRUSTED_CLIENT.SILENT_AUTHORIZE", "obs", trace.find((o) => o.checkpoint === "obs")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-silent-authorize-granting-admin",
      law: "GATE.TRUSTED_CLIENT.SILENT_AUTHORIZE",
      history: "trusted-requests-admin-clamped-to-documents",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "obs" ? { ...o, value: { ...(o.value as SilentAuthObs), trustedSilentGrantsDocumentsOnly: false } } : o
        ),
    },
    {
      name: "catches-untrusted-redirect-silently-approving",
      law: "GATE.TRUSTED_CLIENT.SILENT_AUTHORIZE",
      history: "trusted-requests-documents",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "obs" ? { ...o, value: { ...(o.value as SilentAuthObs), untrustedStillShowsConsentWithoutGrant: false } } : o
        ),
    },
  ],
});
