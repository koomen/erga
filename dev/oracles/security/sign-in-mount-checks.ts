// Protocol & boundary verification helpers for `security.grants.readd-callback-succeeds-at-once`: the mount
// (server/identity/mount.ts) and the gate (gate/core.ts), after the shared core of users, directory and admission.
// Pure helper module (no defineOracle), imported only by `dev/oracles/security/sign-in-decides.ts`.

import { ALB_HEADERS } from "../../../gate/alb.ts";
import { callerOf, type Proven } from "../../../gate/caller.ts";
import { fromPrivate } from "../../../gate/private.ts";
import { HEALTH, type Config as GateConfig, type Req as GateRequest, PRIVATE, after, edge, gate, seal } from "../../../gate/core.ts";
import { webPort } from "../../../gate/port.ts";
import { SIGNED_OUT } from "../../../server/identity/caller.ts";
import { cookieName } from "../../../server/identity/cookies.ts";
import { gated } from "../../../server/identity/mount.ts";
import { APP_HOST, makeHttpsApp, PAGES_DOMAIN, PLAN_KEY, PLAN_NOW_MS, PLAN_NOW_S, planGateConfig } from "../https-app.ts";
import { check, checkUsersDirectoryAdmitCore } from "./sign-in-decides-checks.ts";

/** Exercises `server/identity/mount.ts`, `gate/core.ts`, and shared core boundaries for `security.grants.readd-callback-succeeds-at-once`. */
export async function checkReAddAndMountBoundaries(failures: string[]): Promise<void> {
  await checkUsersDirectoryAdmitCore(failures);

  // 1. server/identity/mount.ts: ALB route, privateAgent listener (wrong host / missing deploy.app -> 404, http -> https + ALB stripped), SSO exchange null -> signInFailed, devRequest.
  const albBase = makeHttpsApp({ signInMode: "gate" });
  const albPlatform = {
    ...albBase.platform,
    deploy: { ...albBase.platform.deploy, app: APP_HOST },
    signIn: {
      mode: "gate" as const,
      at: "alb" as const,
      alb: {
        signer: "arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/erga/abcdef0123456789",
        issuer: "https://idp.example.com",
        client: "cid",
      },
      devLogin: null,
      encryptionKey: null,
    },
  };
  const albNoHdr = await gated(albPlatform, new Request(`https://${APP_HOST}/documents`), albBase.callApp);

  // Private agent listener on ALB gate: wrong host -> 404, missing deploy.app -> 404, valid privateHost (http normalized to https + ALB/gate headers stripped) -> gate handles.
  const privHost = "mcp.app.example.com";
  const privKey = `${PLAN_KEY}-priv`;
  const privPlatform = {
    ...albPlatform,
    privateAgent: { host: privHost, key: privKey },
    oauth: { redirects: [], trustedRedirects: [], privateHost: privHost },
  };
  const privEdgeKey = await (async () => {
    const { edgeKey } = await import("../../../server/identity/caller.ts");
    return edgeKey(privPlatform.secret);
  })();
  const privTok = await seal(webPort, privEdgeKey, "a", { p: "sso", sub: "sub-ada", g: "g1" }, Math.floor(Date.now() / 1000) + 3600);

  // Regression checks for Bun empty-Headers Request copy bug: stripping ALL headers must never leak gate/ALB secrets.
  let strippedDirectSeen: Request | null = null;
  const strippedNoBearer = await fromPrivate(
    new Request(`https://${privHost}/mcp`, {
      headers: {
        [PRIVATE]: privKey,
        "x-erga-caller": "forged",
        ...Object.fromEntries(ALB_HEADERS.map((h) => [h, "forged"])),
      },
    }),
    { shell: APP_HOST, host: privHost, key: privKey, edgeKey: () => privEdgeKey },
    async (r) => {
      strippedDirectSeen = r;
      return new Response("ok", { status: 200 });
    }
  );
  const strippedWithBearer = await fromPrivate(
    new Request(`https://${privHost}/mcp`, {
      headers: {
        [PRIVATE]: privKey,
        "x-erga-caller": "forged",
        authorization: `Bearer ${privTok}`,
        ...Object.fromEntries(ALB_HEADERS.map((h) => [h, "forged"])),
      },
    }),
    { shell: APP_HOST, host: privHost, key: privKey, edgeKey: () => privEdgeKey },
    async (r) => {
      strippedDirectSeen = r;
      return new Response("ok", { status: 200 });
    }
  );
  const strippedReq = strippedDirectSeen as Request | null;
  const strippedCaller = strippedReq ? callerOf(strippedReq) : null;
  check(
    failures,
    strippedNoBearer.status === 401 &&
      strippedWithBearer.status === 200 &&
      strippedReq != null &&
      !strippedReq.headers.has(PRIVATE) &&
      !strippedReq.headers.has("authorization") &&
      strippedCaller?.kind === "agent" &&
      strippedCaller.sub === "sub-ada" &&
      ALB_HEADERS.every((h) => !strippedReq.headers.has(h)),
    "fromPrivate leaked stripped secret or ALB headers when no other headers remained"
  );

  const privWrongHost = await gated(
    privPlatform,
    new Request(`https://${APP_HOST}/mcp`, { headers: { [PRIVATE]: privKey } }),
    albBase.callApp
  );
  const privNoApp = await gated(
    { ...privPlatform, deploy: { ...privPlatform.deploy, app: null } },
    new Request(`https://${privHost}/mcp`, { headers: { [PRIVATE]: privKey } }),
    albBase.callApp
  );
  let privSeenUrl = "";
  let privHadAlb: boolean | null = null;
  const privHttpNorm = await gated(
    privPlatform,
    new Request(`http://${privHost}/mcp`, {
      method: "POST",
      headers: { [PRIVATE]: privKey, authorization: `Bearer ${privTok}`, "x-amzn-oidc-data": "forged" },
      body: "{}",
    }),
    async (req) => {
      privSeenUrl = req.url;
      privHadAlb = req.headers.has("x-amzn-oidc-data");
      return new Response("ok", { status: 200 });
    }
  );

  // Inside SSO mode: null exchange renders signInFailed error page.
  const failSsoApp = makeHttpsApp({ signInMode: "gate", ssoExchange: async () => null });
  const failStart = await gated(
    failSsoApp.platform,
    new Request(`https://${APP_HOST}/_edge/sign-in?next=%2Fdocuments`),
    failSsoApp.callApp
  );
  const failCookie =
    failStart.headers
      .getSetCookie()
      .find((c) => c.startsWith("__Host-signin="))
      ?.split(";")[0] ?? "";
  const failLoc = failStart.headers.get("location");
  const failState = failLoc ? new URL(failLoc).searchParams.get("state") : "";
  const failCb = await gated(
    failSsoApp.platform,
    new Request(`https://${APP_HOST}/_edge/callback?code=bad&state=${encodeURIComponent(failState ?? "")}`, {
      headers: { cookie: failCookie },
    }),
    failSsoApp.callApp
  );

  // Local devRequest: auto-signs-in on localhost with devLogin and ?user=Ada Lovelace -> ada-lovelace; ignores non-dev HTTPS.
  const devApp = makeHttpsApp({ signInMode: "oauth" });
  const devPlat = {
    ...devApp.platform,
    deploy: { ...devApp.platform.deploy, app: null },
    dev: (u: URL) => u.hostname === "127.0.0.1",
    signIn: { ...devApp.platform.signIn, devLogin: "pete" },
  };
  let devCaller1 = { kind: "none" } as Proven;
  await gated(devPlat, new Request("http://127.0.0.1:8787/documents"), async (req) => {
    devCaller1 = callerOf(req);
    return new Response("ok");
  });
  let devCallerAs = { kind: "none" } as Proven;
  await gated(devPlat, new Request("http://127.0.0.1:8787/documents?user=Ada%20Lovelace"), async (req) => {
    devCallerAs = callerOf(req);
    return new Response("ok");
  });
  let devSignedOutKept = { kind: "none" } as Proven;
  const devOutName = cookieName(new URL("http://127.0.0.1:8787/documents"), SIGNED_OUT);
  await gated(devPlat, new Request("http://127.0.0.1:8787/documents", { headers: { cookie: `${devOutName}=1` } }), async (req) => {
    devSignedOutKept = callerOf(req);
    return new Response("ok");
  });
  const dc1 = devCaller1 as Proven;
  const dcAs = devCallerAs as Proven;
  const dcOut = devSignedOutKept as Proven;
  check(
    failures,
    privWrongHost.status === 404 &&
      privWrongHost.headers.get("cache-control") === "no-store" &&
      privNoApp.status === 404 &&
      privHttpNorm.status === 200 &&
      privSeenUrl === `https://${privHost}/mcp` &&
      privHadAlb === false &&
      failCb.status >= 400 &&
      albNoHdr.status === 401 &&
      dc1.kind === "person" &&
      dc1.sub === "pete" &&
      dcAs.kind === "person" &&
      dcAs.sub === "ada-lovelace" &&
      dcOut.kind === "none",
    "server/identity/mount.ts private/sso-fail/alb/dev checks failed"
  );

  // 2. gate/core.ts: content host NOBODY, unknown host 404, dupQuery 400, HEALTH GET vs POST, framed sign-in 401, CSRF elsewhere 403, Bearer invalid/valid/off, callback errors, signed-out, after("out"), Access mode.
  const cfg: GateConfig = planGateConfig({ key: PLAN_KEY, agents: "oauth", open: false });
  const nowS = PLAN_NOW_S;
  const gReq = (overrides: Partial<GateRequest> = {}): GateRequest =>
    ({
      method: "GET",
      host: APP_HOST,
      path: "/documents",
      query: {},
      headers: {},
      cookies: {},
      now: PLAN_NOW_MS,
      ...overrides,
    }) as GateRequest;
  const goodPersonTok = await seal(
    webPort,
    PLAN_KEY,
    "s",
    { p: "sso", sub: "sub-ada", email: "ada@example.com", name: "Ada", i: PLAN_NOW_MS, e: nowS + 3600 },
    nowS + 3600
  );
  const goodAgentTok = await seal(webPort, PLAN_KEY, "a", { p: "sso", sub: "sub-ada", g: "grant-1" }, nowS + 3600);
  const gContent = await gate(
    gReq({
      host: `doc1.${PAGES_DOMAIN}`,
      path: "/",
      cookies: { "__Host-erga": [goodPersonTok] },
      headers: { authorization: `Bearer ${goodAgentTok}` },
    }),
    cfg,
    webPort
  );
  const gUnknownHost = await gate(gReq({ host: "other.example.com" }), cfg, webPort);
  const gDup = await gate(gReq({ dupQuery: true }), cfg, webPort);
  const healthCfg: GateConfig = { ...cfg, health: HEALTH };
  const gHealthGet = await gate(gReq({ path: HEALTH }), healthCfg, webPort);
  const gHealthPost = await gate(gReq({ method: "POST", path: HEALTH }), healthCfg, webPort);
  const gHealthOff = await gate(gReq({ path: HEALTH }), { ...cfg, health: undefined }, webPort);
  const gFramed = await gate(gReq({ headers: { "sec-fetch-dest": "iframe" } }), cfg, webPort);
  const gCsrf = await gate(
    gReq({
      method: "POST",
      path: "/api/tools/people",
      cookies: { "__Host-erga": [goodPersonTok] },
      headers: { origin: "https://evil.example.com" },
    }),
    cfg,
    webPort
  );
  const gBadBearer = await gate(gReq({ path: "/mcp", headers: { authorization: "Bearer not-a-token" } }), cfg, webPort);
  const gGoodBearer = await gate(gReq({ path: "/mcp", headers: { authorization: `Bearer ${goodAgentTok}` } }), cfg, webPort);
  const gOffBearer = await gate(
    gReq({ path: "/mcp", headers: { authorization: `Bearer ${goodAgentTok}` } }),
    planGateConfig({ key: PLAN_KEY, agents: "off" }),
    webPort
  );
  const gAuthzAgentBlocked = await gate(
    gReq({ path: "/oauth/authorize", headers: { authorization: `Bearer ${goodAgentTok}` } }),
    cfg,
    webPort
  );
  const gPassDup = await edge(gReq({ path: "/_edge/sign-in", dupQuery: true }), cfg, webPort);
  const gPassPost = await edge(gReq({ method: "POST", path: "/_edge/sign-in" }), cfg, webPort);
  const gPassFramed = await edge(gReq({ path: "/_edge/sign-in", headers: { "sec-fetch-dest": "iframe" } }), cfg, webPort);
  const gPassBadIdp = await edge(gReq({ path: "/_edge/sign-in", query: { idp: "nope" } }), cfg, webPort);
  const gCbNoState = await edge(gReq({ path: "/_edge/callback", query: { code: "c" } }), cfg, webPort);
  const gCbErr = await edge(gReq({ path: "/_edge/callback", query: { error: "access_denied" } }), cfg, webPort);
  const gAfterOut = await after(gReq({ cookies: { "__Host-erga": [goodPersonTok] } }), cfg, webPort, "out", { kind: "none" });
  const accessCfg: GateConfig = { ...cfg, idp: "access" };
  const gAccessOut = await after(gReq({}), accessCfg, webPort, "out", { kind: "none" });
  const gAccessSignIn = await edge(gReq({ path: "/_edge/sign-in" }), accessCfg, webPort);
  check(
    failures,
    gContent.do === "forward" &&
      gContent.caller.kind === "none" &&
      gUnknownHost.do === "respond" &&
      gUnknownHost.status === 404 &&
      gDup.do === "respond" &&
      gDup.status === 400 &&
      gHealthGet.do === "forward" &&
      gHealthPost.do === "respond" &&
      gHealthOff.do === "respond" &&
      gFramed.do === "respond" &&
      gFramed.status === 401 &&
      gCsrf.do === "respond" &&
      gCsrf.status === 403 &&
      gBadBearer.do === "respond" &&
      gBadBearer.status === 401 &&
      gGoodBearer.do === "forward" &&
      gGoodBearer.caller.kind === "agent" &&
      gOffBearer.do === "respond" &&
      gOffBearer.status === 401 &&
      gAuthzAgentBlocked.do === "respond" &&
      gAuthzAgentBlocked.status === 403 &&
      gPassDup?.do === "respond" &&
      gPassDup.status === 400 &&
      gPassPost?.do === "respond" &&
      gPassPost.status === 404 &&
      gPassFramed?.do === "respond" &&
      gPassFramed.status === 401 &&
      gPassBadIdp?.do === "respond" &&
      gPassBadIdp.status === 404 &&
      gCbNoState?.do === "respond" &&
      gCbNoState.status === 400 &&
      gCbErr?.do === "respond" &&
      gCbErr.status === 400 &&
      (gAfterOut?.cookies.length ?? 0) >= 2 &&
      (gAccessOut?.cookies.length ?? 0) === 0 &&
      gAccessSignIn?.do === "respond" &&
      gAccessSignIn.status === 404,
    "gate/core.ts content/host/dup/health/csrf/bearer/callback/access checks failed"
  );
}
