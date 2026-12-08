// Unified Auth Plan Oracle (Active — Phase 0):
//   1. OAuth mode end-to-end parity across Worker (`gate/mounts/web.ts`) and CloudFront (`cloudfront.ts`).
//   2. Allowed/disallowed redirects, consent page on untrusted redirects, and AGENTS.md Rule 1 (no agent authorizes or mints tokens).
//   3. Token decision parity between the in-process listener mount (`gate/mounts/web.ts`) and CloudFront sharing GATE_KEY,
//      including cross-mount PKCE code exchange.

import { Arbitrary, Schema } from "effect";
import { after, gate, open, RESOURCE, seal, SERVER, TOKEN } from "../../../gate/core.ts";
import { webPort } from "../../../gate/port.ts";
import { ScopeError } from "../../../server/identity/grants.ts";
import { distribution } from "../../machines/gate/model/cloudfront.ts";
import { World } from "../../machines/gate/model/world.ts";
import { defineOracle, differs, pass } from "../index.ts";
import {
  APP_HOST,
  callerHeader,
  makeHttpsApp,
  PLAN_KEY,
  PLAN_NOW_MS,
  PLAN_NOW_S,
  PLAN_PHASE_LABEL,
  planGateConfig,
  planPort,
  planReq,
} from "./phases.ts";
import { specIsAllowedRedirect, specTrustedAuthorize } from "./spec-model.ts";

// Cached CloudFront & Worker worlds so CloudFront Functions compile once per process.
let cachedOauthWorker: World | null = null;
let cachedOauthCf: World | null = null;

async function getOauthPair(): Promise<{ worker: World; cf: World }> {
  if (!cachedOauthWorker) {
    cachedOauthWorker = new World(
      { open: false, idp: "oidc", site: "cross" },
      { mount: "worker", agents: "oauth", denyList: false, config: { health: undefined } }
    );
  }
  if (!cachedOauthCf) {
    const cf = new World(
      { open: false, idp: "oidc", site: "cross" },
      { mount: "cloudfront", agents: "oauth", denyList: false, config: { health: undefined } }
    );
    cf.front = await distribution(cf);
    cachedOauthCf = cf;
  }
  for (const w of [cachedOauthWorker, cachedOauthCf]) {
    w.removed.clear();
    w.revokedGrants.clear();
    w.reached.length = 0;
  }
  return { worker: cachedOauthWorker, cf: cachedOauthCf };
}

// ============================================================================
// Oracle 1: OAuth Mode End-to-End Worker <-> CloudFront Parity
// ============================================================================

const OauthFlowSchema = Schema.Struct({
  clientName: Schema.Literals(["Claude Code", "Local Bridge", "Hosted App"]),
  portNum: Schema.Int.check(Schema.isBetween({ minimum: 4000, maximum: 9999 })),
  revokeBeforeRefresh: Schema.Boolean,
});
type OauthFlow = typeof OauthFlowSchema.Type;

interface OauthParityObs {
  readonly resourceOk: boolean;
  readonly serverOk: boolean;
  readonly registerStatus: number;
  readonly authorizeStatus: number;
  readonly authorizeHasIss: boolean;
  readonly tokenStatus: number;
  readonly mcpWithAccessStatus: number;
  readonly pastedTokenWorks: boolean;
  readonly refreshStatus: number;
}

async function driveOauthMount(world: World, plan: OauthFlow): Promise<OauthParityObs> {
  const origin = world.origin();
  const nowS = Math.floor(Date.now() / 1000);
  const shellCookie = await seal(
    webPort,
    world.c.key,
    "s",
    { p: "sso", sub: "sub-ada", email: "ada@example.com", name: "Ada", i: Date.now() },
    nowS + 3600
  );
  const redirectUri = `http://127.0.0.1:${plan.portNum}/cb`;
  const verifier = `verifier-${plan.portNum}-${"v".repeat(40)}`.slice(0, 56);
  const challenge = await webPort.sha256(verifier);

  // 1. Metadata
  const resMeta = await world.fetch(new Request(`${origin}${RESOURCE}`));
  const srvMeta = await world.fetch(new Request(`${origin}${SERVER}`));
  const resJson = resMeta.status === 200 ? ((await resMeta.json()) as { resource?: string }) : null;
  const srvJson = srvMeta.status === 200 ? ((await srvMeta.json()) as { issuer?: string; token_endpoint?: string }) : null;
  const resourceOk = resMeta.status === 200 && resJson?.resource === `${origin}/mcp`;
  const serverOk = srvMeta.status === 200 && srvJson?.issuer === origin && srvJson?.token_endpoint === `${origin}/oauth/token`;

  // 2. Dynamic client registration
  const regRes = await world.fetch(
    new Request(`${origin}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: plan.clientName, redirect_uris: [redirectUri], token_endpoint_auth_method: "none" }),
    })
  );
  const regJson = regRes.status === 201 ? ((await regRes.json()) as { client_id: string }) : { client_id: "Fallback.abc123" };

  // 3. Approve on /oauth/authorize -> 302 with code & iss
  const authUrl = new URL(`${origin}/oauth/authorize`);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", regJson.client_id);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("state", "st123456");

  const authRes = await world.fetch(
    new Request(authUrl, {
      method: "POST",
      headers: {
        cookie: `__Host-erga=${shellCookie}`,
        origin,
        "sec-fetch-site": "same-origin",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "answer=approve",
    })
  );
  const loc = authRes.headers.get("location") ?? "";
  const locUrl = loc ? new URL(loc) : null;
  const code = locUrl?.searchParams.get("code") ?? "";
  const authorizeHasIss = locUrl?.searchParams.get("iss") === origin && locUrl?.searchParams.get("state") === "st123456";

  // 4. Token exchange
  const tokRes = await world.fetch(
    new Request(`${origin}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: regJson.client_id,
        code_verifier: verifier,
      }).toString(),
    })
  );
  const tokJson = tokRes.status === 200 ? ((await tokRes.json()) as { access_token: string; refresh_token: string }) : null;

  // 5. Call /mcp with Bearer access_token
  const mcpRes = await world.fetch(
    new Request(`${origin}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${tokJson?.access_token ?? ""}` },
      body: "{}",
    })
  );

  // 6. Pasted token flow (/settings/tokens in World.erga triggers after("token"))
  const pasteRes = await world.fetch(
    new Request(`${origin}/settings/tokens`, {
      method: "POST",
      headers: { cookie: `__Host-erga=${shellCookie}`, origin, "sec-fetch-site": "same-origin" },
      body: "ok",
    })
  );
  const pastedTok = pasteRes.headers.get(TOKEN) ?? "";
  const pastedMcp = pastedTok
    ? await world.fetch(new Request(`${origin}/mcp`, { method: "POST", headers: { authorization: `Bearer ${pastedTok}` }, body: "{}" }))
    : null;

  // 7. Refresh (with or without prior revoke of grant g7)
  if (plan.revokeBeforeRefresh) world.revokedGrants.add("g7");
  const refRes = await world.fetch(
    new Request(`${origin}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokJson?.refresh_token ?? "",
        client_id: regJson.client_id,
      }).toString(),
    })
  );

  return {
    resourceOk,
    serverOk,
    registerStatus: regRes.status,
    authorizeStatus: authRes.status,
    authorizeHasIss,
    tokenStatus: tokRes.status,
    mcpWithAccessStatus: mcpRes.status,
    pastedTokenWorks: pastedMcp?.status === 200,
    refreshStatus: refRes.status,
  };
}

defineOracle<OauthFlow, OauthFlow, OauthParityObs>({
  id: "plan.agents.oauth-mode-worker-cloudfront-parity",
  owns: ["gate/core.ts", "gate/agents.ts", "gate/mounts/web.ts"],
  law: {
    id: "PLAN.PHASE0.AGENTS_OAUTH_MOUNT_PARITY",
    statement:
      "[Phase 0] In oauth mode, discovery, DCR, PKCE authorize/token exchange, Bearer /mcp calls, pasted tokens, and live grant refresh produce identical outcomes on Worker and CloudFront mounts.",
    authority: `${PLAN_PHASE_LABEL["Phase 0"]}; unified auth plan (Agents switch parity); gate/core.ts; gate/agents.ts; gate/mounts/web.ts`,
  },
  arbitrary: Arbitrary.schema(OauthFlowSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 8,
    constructed: [
      {
        name: "live-refresh-parity",
        enters: ["refresh-live"],
        build: () => ({ clientName: "Claude Code", portNum: 5123, revokeBeforeRefresh: false }),
      },
      {
        name: "revoked-refresh-parity",
        enters: ["refresh-revoked"],
        build: () => ({ clientName: "Hosted App", portNum: 6234, revokeBeforeRefresh: true }),
      },
    ],
  },
  states: ["refresh-live", "refresh-revoked"],
  reached: (plan) => [plan.revokeBeforeRefresh ? "refresh-revoked" : "refresh-live"],
  determinism: true,
  model: (plan) => ({
    resourceOk: true,
    serverOk: true,
    registerStatus: 201,
    authorizeStatus: 302,
    authorizeHasIss: true,
    tokenStatus: 200,
    mcpWithAccessStatus: 200,
    pastedTokenWorks: true,
    refreshStatus: plan.revokeBeforeRefresh ? 400 : 200,
  }),
  targets: [
    {
      name: "worker",
      kind: "real",
      async drive(plan, observe) {
        const { worker } = await getOauthPair();
        observe("flow", await driveOauthMount(worker, plan));
      },
    },
    {
      name: "cloudfront",
      kind: "real",
      async drive(plan, observe) {
        const { cf } = await getOauthPair();
        observe("flow", await driveOauthMount(cf, plan));
      },
    },
  ],
  differential: {
    against: ["worker", "cloudfront"],
    project: (trace) => trace.find((o) => o.checkpoint === "flow")?.value,
  },
  check: (_plan, trace, expected) =>
    differs("PLAN.PHASE0.AGENTS_OAUTH_MOUNT_PARITY", "flow", trace.find((o) => o.checkpoint === "flow")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-refresh-allowed-after-revoke",
      law: "PLAN.PHASE0.AGENTS_OAUTH_MOUNT_PARITY",
      history: "revoked-refresh-parity",
      target: "worker",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "flow" ? { ...o, value: { ...(o.value as OauthParityObs), refreshStatus: 200 } } : o)),
    },
    {
      name: "catches-missing-iss-parameter",
      law: "PLAN.PHASE0.AGENTS_OAUTH_MOUNT_PARITY",
      history: "live-refresh-parity",
      target: "worker",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "flow" ? { ...o, value: { ...(o.value as OauthParityObs), authorizeHasIss: false } } : o)),
    },
  ],
});

// ============================================================================
// Oracle 2: Allowed/Disallowed Redirects, Consent Page & Rule 1 (No Agent Mints)
// ============================================================================

const RedirectRule1Schema = Schema.Struct({
  redirectKind: Schema.Literals(["configured-extra", "loopback", "unlisted-https", "fragment", "javascript", "https-loopback", "userinfo"]),
  agentScope: Schema.Literals(["document", "documents", "admin"]),
  portNum: Schema.Int.check(Schema.isBetween({ minimum: 3000, maximum: 9000 })),
});
type RedirectRule1 = typeof RedirectRule1Schema.Type;

interface RedirectRule1Obs {
  readonly registerAllowed: boolean;
  readonly authorizeStatus: number;
  readonly consentPageShownWithoutGrant: boolean;
  readonly agentAuthorizeRefused403: boolean;
  readonly agentTokensNewRefused403: boolean;
  readonly agentAfterMintNull: boolean;
  readonly agentGrantsMakeRefused: boolean;
}

const EXTRA_REDIRECT = "https://connector.example.org/v1/connectors/oauth/erga/callback";

function redirectUriOf(plan: RedirectRule1): string {
  switch (plan.redirectKind) {
    case "configured-extra":
      return EXTRA_REDIRECT;
    case "loopback":
      return `http://127.0.0.1:${plan.portNum}/cb`;
    case "unlisted-https":
      return "https://untrusted.example.org/callback";
    case "fragment":
      return `http://127.0.0.1:${plan.portNum}/cb#frag`;
    case "javascript":
      return "javascript:alert(1)";
    case "https-loopback":
      return `https://127.0.0.1:${plan.portNum}/cb`;
    case "userinfo":
      return "http://127.0.0.1@evil.example.org/cb";
  }
}

defineOracle<RedirectRule1, RedirectRule1, RedirectRule1Obs>({
  id: "plan.trusted-client.allowed-redirects-and-rule1",
  owns: ["gate/core.ts", "gate/agents.ts", "server/identity/authorize.ts", "server/identity/tokens-page.ts", "server/identity/grants.ts"],
  law: {
    id: "PLAN.PHASE0.TRUSTED_CLIENT_REDIRECTS_AND_RULE1",
    statement:
      "[Phase 0] Disallowed redirect URIs are refused (400) on /oauth/register and /oauth/authorize; allowed untrusted redirects (including Config.redirects) render the consent page (200) without creating a grant; agents of any scope are always refused on /oauth/authorize, /tokens/new, Grants.make, and after() (Rule 1).",
    authority: `${PLAN_PHASE_LABEL["Phase 0"]}; AGENTS.md Rule 1; unified auth plan (Trusted client); gate/agents.ts; server/identity/authorize.ts`,
  },
  arbitrary: Arbitrary.schema(RedirectRule1Schema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 20,
    constructed: [
      {
        name: "configured-extra-redirect-shows-consent",
        enters: ["configured-extra"],
        build: () => ({ redirectKind: "configured-extra", agentScope: "admin", portNum: 5555 }),
      },
      {
        name: "unlisted-https-refused",
        enters: ["unlisted-https"],
        build: () => ({ redirectKind: "unlisted-https", agentScope: "documents", portNum: 5556 }),
      },
      {
        name: "fragment-redirect-refused",
        enters: ["fragment"],
        build: () => ({ redirectKind: "fragment", agentScope: "document", portNum: 5557 }),
      },
      {
        name: "loopback-shows-consent",
        enters: ["loopback"],
        build: () => ({ redirectKind: "loopback", agentScope: "admin", portNum: 5558 }),
      },
    ],
  },
  states: ["configured-extra", "unlisted-https", "fragment", "loopback"],
  measured: ["javascript", "https-loopback", "userinfo"],
  reached: (plan) => [plan.redirectKind],
  determinism: true,
  model: (plan) => {
    const uri = redirectUriOf(plan);
    const allowed = specIsAllowedRedirect(uri, [EXTRA_REDIRECT]);
    const auth = specTrustedAuthorize({
      callerKind: "person",
      callerIsAdmin: true,
      method: "GET",
      redirectUri: uri,
      allowedRedirects: [EXTRA_REDIRECT],
      trustedRedirects: [],
      requestedScope: "documents",
    });
    const agentAuth = specTrustedAuthorize({
      callerKind: "agent",
      callerIsAdmin: true,
      method: "GET",
      redirectUri: EXTRA_REDIRECT,
      allowedRedirects: [EXTRA_REDIRECT],
      trustedRedirects: [],
      requestedScope: "documents",
    });
    return {
      registerAllowed: allowed,
      authorizeStatus: allowed ? 200 : 400,
      consentPageShownWithoutGrant: auth.outcome === "consent-page-200" && !auth.createsGrant,
      agentAuthorizeRefused403: agentAuth.outcome === "refused-agent-403",
      agentTokensNewRefused403: true,
      agentAfterMintNull: true,
      agentGrantsMakeRefused: true,
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const port = planPort();
        const cfg = planGateConfig({ redirects: [EXTRA_REDIRECT], agents: "oauth" });
        const uri = redirectUriOf(plan);
        const challenge = await port.sha256(`verifier-${plan.portNum}-${"a".repeat(40)}`.slice(0, 56));
        const personClaims = { p: "sso", sub: "sub-ada", email: "ada@example.com", name: "Ada", i: PLAN_NOW_MS };
        const shellCookie = await seal(port, PLAN_KEY, "s", personClaims, PLAN_NOW_S + 3600);
        const agentTok = await seal(port, PLAN_KEY, "a", { p: "sso", sub: "sub-ada", g: "g-existing" }, PLAN_NOW_S + 3600);

        // 1. DCR check
        const regAns = await gate(
          planReq({
            method: "POST",
            path: "/oauth/register",
            headers: { "x-erga-form": JSON.stringify({ client_name: "Connector", redirect_uris: [uri] }) },
          }),
          cfg,
          port
        );
        const registerAllowed = regAns.do === "respond" && regAns.status === 201;

        // 2. Gate check on GET /oauth/authorize for person
        const authQuery = {
          response_type: "code",
          client_id: "Connector.abc123",
          redirect_uri: uri,
          code_challenge: challenge,
          code_challenge_method: "S256",
          state: "st9999",
        };
        const gateAuthAns = await gate(
          planReq({
            method: "GET",
            path: "/oauth/authorize",
            cookies: { "__Host-erga": [shellCookie] },
            query: authQuery,
          }),
          cfg,
          port
        );

        // 3. If gate forwards, verify Erga's /oauth/authorize renders consent page (200 HTML) with ZERO grants created
        const h = makeHttpsApp({ signInMode: "gate", oauth: { redirects: [EXTRA_REDIRECT] } });
        const ada = await h.seedUser("ada", { role: "admin", access: "write", sub: "sub-ada" });
        await h.seedDoc("ada", "docrule1", "doc");
        let authorizeStatus = gateAuthAns.do === "respond" ? gateAuthAns.status : 0;
        let consentPageShownWithoutGrant = false;
        if (gateAuthAns.do === "forward") {
          const authUrl = new URL(`https://${APP_HOST}/oauth/authorize`);
          for (const [k, v] of Object.entries(authQuery)) authUrl.searchParams.set(k, v);
          const appRes = await h.callApp(
            new Request(authUrl, {
              method: "GET",
              headers: callerHeader({
                kind: "person",
                p: ada.provider,
                sub: ada.sub,
                email: "ada@example.com",
                name: "Ada",
                i: PLAN_NOW_MS,
                e: PLAN_NOW_S + 3600,
              }),
            })
          );
          const html = await appRes.text();
          authorizeStatus = appRes.status;
          const { total } = await h.grants.list("ada", 20);
          consentPageShownWithoutGrant = appRes.status === 200 && html.includes('method="post"') && total === 0;
        }

        // 4. Rule 1: agent cannot call /oauth/authorize (gate & app), /tokens/new, after(), or Grants.make
        const agentGateAuth = await gate(
          planReq({
            method: "GET",
            path: "/oauth/authorize",
            headers: { authorization: `Bearer ${agentTok}` },
            query: { ...authQuery, redirect_uri: EXTRA_REDIRECT },
          }),
          cfg,
          port
        );
        const existingGrant = await h.grants.make({ login: "ada", provider: ada.provider, subject: ada.sub }, "Caller Agent", {
          scope: plan.agentScope,
          ...(plan.agentScope === "document" ? { docId: "docrule1" } : {}),
        });
        const agentAppAuth = await h.callApp(
          new Request(`https://${APP_HOST}/oauth/authorize?client_id=Connector.abc123&redirect_uri=${encodeURIComponent(EXTRA_REDIRECT)}`, {
            method: "GET",
            headers: callerHeader({ kind: "agent", p: ada.provider, sub: ada.sub, g: existingGrant.id }),
          })
        );
        const agentTokensNew = await h.callApp(
          new Request(`https://${APP_HOST}/tokens/new`, {
            method: "POST",
            headers: {
              ...callerHeader({ kind: "agent", p: ada.provider, sub: ada.sub, g: existingGrant.id }),
              origin: `https://${APP_HOST}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ label: "Sneaky", scope: "documents" }),
          })
        );
        const agentAfterCode = await after(
          planReq({
            method: "POST",
            path: "/oauth/authorize",
            headers: { origin: `https://${APP_HOST}`, "sec-fetch-site": "same-origin" },
            query: { ...authQuery, redirect_uri: EXTRA_REDIRECT },
          }),
          cfg,
          port,
          "code g-sneaky",
          { kind: "agent", p: "sso", sub: "sub-ada", g: existingGrant.id }
        );
        const agentAfterTok = await after(
          planReq({
            method: "POST",
            path: "/tokens/new",
            headers: { origin: `https://${APP_HOST}`, "sec-fetch-site": "same-origin" },
          }),
          cfg,
          port,
          `token g-sneaky ${PLAN_NOW_S + 3600}`,
          { kind: "agent", p: "sso", sub: "sub-ada", g: existingGrant.id }
        );
        let agentGrantsMakeRefused = false;
        try {
          await h.grants.make({ login: "ada", provider: ada.provider, subject: ada.sub, via: "a shared agent (Caller Agent)" }, "Sneaky", {
            scope: "documents",
          });
        } catch (e) {
          agentGrantsMakeRefused = e instanceof ScopeError;
        }

        observe("obs", {
          registerAllowed,
          authorizeStatus,
          consentPageShownWithoutGrant,
          agentAuthorizeRefused403: agentGateAuth.do === "respond" && agentGateAuth.status === 403 && agentAppAuth.status === 403,
          agentTokensNewRefused403: agentTokensNew.status === 403,
          agentAfterMintNull: agentAfterCode === null && agentAfterTok === null,
          agentGrantsMakeRefused,
        } satisfies RedirectRule1Obs);
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        const uri = redirectUriOf(plan);
        const allowed = specIsAllowedRedirect(uri, [EXTRA_REDIRECT]);
        const auth = specTrustedAuthorize({
          callerKind: "person",
          callerIsAdmin: true,
          method: "GET",
          redirectUri: uri,
          allowedRedirects: [EXTRA_REDIRECT],
          trustedRedirects: [],
          requestedScope: "documents",
        });
        const agentAuth = specTrustedAuthorize({
          callerKind: "agent",
          callerIsAdmin: true,
          method: "GET",
          redirectUri: EXTRA_REDIRECT,
          allowedRedirects: [EXTRA_REDIRECT],
          trustedRedirects: [],
          requestedScope: "documents",
        });
        observe("obs", {
          registerAllowed: allowed,
          authorizeStatus: allowed ? 200 : 400,
          consentPageShownWithoutGrant: auth.outcome === "consent-page-200" && !auth.createsGrant,
          agentAuthorizeRefused403: agentAuth.outcome === "refused-agent-403",
          agentTokensNewRefused403: true,
          agentAfterMintNull: true,
          agentGrantsMakeRefused: true,
        } satisfies RedirectRule1Obs);
      },
    },
  ],
  differential: {
    against: ["real", "toy"],
    project: (trace) => trace.find((o) => o.checkpoint === "obs")?.value,
  },
  check: (_plan, trace, expected) =>
    differs("PLAN.PHASE0.TRUSTED_CLIENT_REDIRECTS_AND_RULE1", "obs", trace.find((o) => o.checkpoint === "obs")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-unlisted-redirect-accepted",
      law: "PLAN.PHASE0.TRUSTED_CLIENT_REDIRECTS_AND_RULE1",
      history: "unlisted-https-refused",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as RedirectRule1Obs), authorizeStatus: 200 } } : o)),
    },
    {
      name: "catches-agent-minting-token-rule1",
      law: "PLAN.PHASE0.TRUSTED_CLIENT_REDIRECTS_AND_RULE1",
      history: "configured-extra-redirect-shows-consent",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "obs" ? { ...o, value: { ...(o.value as RedirectRule1Obs), agentAuthorizeRefused403: false } } : o
        ),
    },
  ],
});

// ============================================================================
// Oracle 3: Private Listener Mount (`gate/mounts/web.ts`) <-> CloudFront Token Decision Parity
// ============================================================================

const TokenParitySchema = Schema.Struct({
  tokenKind: Schema.Literals([
    "valid-access",
    "expired-access",
    "tampered-access",
    "wrong-kind-shell",
    "wrong-kind-refresh",
    "removed-user-access",
    "missing-bearer",
    "cf-code-to-worker-exchange",
  ]),
});
type TokenParity = typeof TokenParitySchema.Type;

interface TokenParityObs {
  readonly mcpStatus: number;
  readonly forwardedKind: string;
  readonly crossMountCodeOk: boolean;
}

defineOracle<TokenParity, TokenParity, TokenParityObs>({
  id: "plan.private-listener.token-decision-parity",
  owns: ["gate/core.ts", "gate/agents.ts", "gate/mounts/web.ts"],
  law: {
    id: "PLAN.PHASE0.PRIVATE_LISTENER_TOKEN_PARITY",
    statement:
      "[Phase 0] The in-process gate mount (`gate/mounts/web.ts`) and the CloudFront mount sharing GATE_KEY make identical allow/deny decisions for every token kind and verify each other's sealed PKCE authorization codes.",
    authority: `${PLAN_PHASE_LABEL["Phase 0"]}; unified auth plan (Private listener parity); gate/mounts/web.ts; dev/machines/gate/model/cloudfront.ts`,
  },
  arbitrary: Arbitrary.schema(TokenParitySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 16,
    constructed: [
      { name: "valid-access", enters: ["valid-access"], build: () => ({ tokenKind: "valid-access" }) },
      { name: "expired-access", enters: ["expired-access"], build: () => ({ tokenKind: "expired-access" }) },
      { name: "tampered-access", enters: ["tampered-access"], build: () => ({ tokenKind: "tampered-access" }) },
      { name: "wrong-kind-shell", enters: ["wrong-kind-shell"], build: () => ({ tokenKind: "wrong-kind-shell" }) },
      { name: "removed-user-access", enters: ["removed-user-access"], build: () => ({ tokenKind: "removed-user-access" }) },
      {
        name: "cf-code-to-worker-exchange",
        enters: ["cf-code-to-worker-exchange"],
        build: () => ({ tokenKind: "cf-code-to-worker-exchange" }),
      },
    ],
  },
  states: ["valid-access", "expired-access", "tampered-access", "wrong-kind-shell", "removed-user-access", "cf-code-to-worker-exchange"],
  measured: ["wrong-kind-refresh", "missing-bearer"],
  reached: (plan) => [plan.tokenKind],
  determinism: true,
  model: (plan) => {
    if (plan.tokenKind === "valid-access") return { mcpStatus: 200, forwardedKind: "agent", crossMountCodeOk: true };
    if (plan.tokenKind === "cf-code-to-worker-exchange") return { mcpStatus: 200, forwardedKind: "agent", crossMountCodeOk: true };
    return { mcpStatus: 401, forwardedKind: "none", crossMountCodeOk: true };
  },
  targets: [
    {
      name: "worker",
      kind: "real",
      async drive(plan, observe) {
        const { worker, cf } = await getOauthPair();
        observe("obs", await evalTokenOnMount(worker, cf, plan));
      },
    },
    {
      name: "cloudfront",
      kind: "real",
      async drive(plan, observe) {
        const { worker, cf } = await getOauthPair();
        observe("obs", await evalTokenOnMount(cf, worker, plan));
      },
    },
  ],
  differential: {
    against: ["worker", "cloudfront"],
    project: (trace) => trace.find((o) => o.checkpoint === "obs")?.value,
  },
  check: (_plan, trace, expected) =>
    differs("PLAN.PHASE0.PRIVATE_LISTENER_TOKEN_PARITY", "obs", trace.find((o) => o.checkpoint === "obs")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-expired-token-accepted",
      law: "PLAN.PHASE0.PRIVATE_LISTENER_TOKEN_PARITY",
      history: "expired-access",
      target: "worker",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as TokenParityObs), mcpStatus: 200 } } : o)),
    },
    {
      name: "catches-wrong-kind-token-accepted",
      law: "PLAN.PHASE0.PRIVATE_LISTENER_TOKEN_PARITY",
      history: "wrong-kind-shell",
      target: "worker",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as TokenParityObs), mcpStatus: 200 } } : o)),
    },
  ],
});

async function evalTokenOnMount(target: World, peer: World, plan: TokenParity): Promise<TokenParityObs> {
  const nowS = Math.floor(Date.now() / 1000);
  const key = target.c.key;
  const origin = target.origin();
  let authHeader: string | undefined;
  let crossMountCodeOk = true;

  switch (plan.tokenKind) {
    case "valid-access": {
      const tok = await seal(webPort, key, "a", { p: "sso", sub: "sub-ada", g: "g7" }, nowS + 3600);
      authHeader = `Bearer ${tok}`;
      break;
    }
    case "expired-access": {
      const tok = await seal(webPort, key, "a", { p: "sso", sub: "sub-ada", g: "g7" }, nowS - 60);
      authHeader = `Bearer ${tok}`;
      break;
    }
    case "tampered-access": {
      const tok = await seal(webPort, key, "a", { p: "sso", sub: "sub-ada", g: "g7" }, nowS + 3600);
      authHeader = `Bearer ${tok.slice(0, -4)}AAAA`;
      break;
    }
    case "wrong-kind-shell": {
      const tok = await seal(
        webPort,
        key,
        "s",
        { p: "sso", sub: "sub-ada", email: "ada@example.com", name: "Ada", i: Date.now() },
        nowS + 3600
      );
      authHeader = `Bearer ${tok}`;
      break;
    }
    case "wrong-kind-refresh": {
      const tok = await seal(webPort, key, "r", { p: "sso", sub: "sub-ada", g: "g7", k: "App.abc123", u: nowS + 3600 }, nowS + 3600);
      authHeader = `Bearer ${tok}`;
      break;
    }
    case "removed-user-access": {
      target.removed.add("sub-ada");
      const tok = await seal(webPort, key, "a", { p: "sso", sub: "sub-ada", g: "g7" }, nowS + 3600);
      authHeader = `Bearer ${tok}`;
      break;
    }
    case "missing-bearer": {
      authHeader = undefined;
      break;
    }
    case "cf-code-to-worker-exchange": {
      // Peer mints a 60s PKCE code with the shared key; target exchanges it and uses the resulting access token!
      const verifier = "cross-mount-verifier-0123456789abcdefghijklmnopqrstuvwxyz";
      const challenge = await webPort.sha256(verifier);
      const redirectUri = "http://127.0.0.1:7777/cb";
      const shellCookie = await seal(
        webPort,
        peer.c.key,
        "s",
        { p: "sso", sub: "sub-ada", email: "ada@example.com", name: "Ada", i: Date.now() },
        nowS + 3600
      );
      const authUrl = new URL(`${peer.origin()}/oauth/authorize`);
      authUrl.searchParams.set("response_type", "code");
      authUrl.searchParams.set("client_id", "CrossMount.abc123");
      authUrl.searchParams.set("redirect_uri", redirectUri);
      authUrl.searchParams.set("code_challenge", challenge);
      authUrl.searchParams.set("code_challenge_method", "S256");
      const authRes = await peer.fetch(
        new Request(authUrl, {
          method: "POST",
          headers: { cookie: `__Host-erga=${shellCookie}`, origin: peer.origin(), "sec-fetch-site": "same-origin" },
          body: "answer=approve",
        })
      );
      const code = new URL(authRes.headers.get("location") ?? "http://127.0.0.1:7777/cb").searchParams.get("code") ?? "";
      const exRes = await target.fetch(
        new Request(`${origin}/oauth/token`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code,
            redirect_uri: redirectUri,
            client_id: "CrossMount.abc123",
            code_verifier: verifier,
          }).toString(),
        })
      );
      const exJson = exRes.status === 200 ? ((await exRes.json()) as { access_token?: string }) : null;
      const opened = exJson?.access_token ? await open(webPort, key, "a", exJson.access_token, nowS) : null;
      crossMountCodeOk = exRes.status === 200 && opened?.g === "g7";
      authHeader = exJson?.access_token ? `Bearer ${exJson.access_token}` : undefined;
      break;
    }
  }

  const headers: Record<string, string> = {};
  if (authHeader) headers.authorization = authHeader;
  const res = await target.fetch(new Request(`${origin}/mcp`, { method: "POST", headers, body: "{}" }));
  const forwardedKind = res.status === 200 ? (res.headers.get("x-erga-stub") ?? "none") : "none";
  return { mcpStatus: res.status, forwardedKind, crossMountCodeOk };
}
