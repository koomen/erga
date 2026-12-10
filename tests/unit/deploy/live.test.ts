// `bun erga live` (deploy/live/): only a test instance gets a test issuer, and the setting that setup writes is one
// that the server reads as an issuer beside GitHub and Google. A test instance is one whose entry has the mark.
//
// Trap: `setup` with `mark: true`, and `remove` of a marked host that has a file in .erga/live/, go to Cloudflare with
// this machine's own login. A test calls them only where they refuse first.

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Entry, entryOf, readConfig, withEntry, writeConfig } from "../../../deploy/cli/config.ts";
import { flagsOf, refusalOf } from "../../../deploy/cli/flags.ts";
import {
  approvalRedirectOf,
  checkPublicOffLockdown,
  evaluateApprovalWords,
  extractTokenExpSec,
  trustedRedirectLocation,
  trustedRedirectsOf,
  verifyGrantCapExpiry,
} from "../../../deploy/live/agents.ts";
import {
  albDirectEc2ProbeScript,
  checkAwsEdgeRefusal,
  evaluateAlbCrossSiteProbe,
  evaluateAlbDirectProbe,
  evaluatePrivateProbe,
  privateListenerProbeScript,
} from "../../../deploy/live/aws.ts";
import { BROWSER_PERSON, BROWSERS, CHECKS, liveChecks } from "../../../deploy/live/checks.ts";
import {
  formatPageTrace,
  frameCssResult,
  issuerLanding,
  liveConcurrency,
  maskCallbackUrl,
  maskLiveUrl,
  removeToken,
  runPool,
  traceOf,
  watchCallback,
  watchPage,
} from "../../../deploy/live/helpers.ts";
import { checkServiceAgent, reloadUntil, restoreSettingArgs, serviceSettingsFrom } from "../../../deploy/live/service-agent.ts";
import { mark, providerSetting, refusal, remove, setup, setupLine } from "../../../deploy/live/setup.ts";
import issuerWorker from "../../../deploy/verify/idp.ts";
import { SIGNED_OUT_HTML } from "../../../gate/alb.ts";
import { signInOf } from "../../../server/identity/mode.ts";

const entry = (host: string): Entry => ({
  host,
  repo: "github.com/example/erga",
  branch: "main",
  account: "a1",
  worker: host.replace(/\./g, "-"),
  database: "d1",
  app: { kind: "workers.dev" },
  pages: { kind: "zone", zoneName: "example-pages.com" },
  vars: {},
});
/** A clone's .erga/ with two instances: one that only has a test instance's name, and one that has the mark. */
function clone() {
  const dir = mkdtempSync(join(tmpdir(), "erga-live-"));
  writeConfig(dir, { instances: [entry("staging.example.com"), { ...entry("notes.example.com"), live: true }] });
  return dir;
}
const NOT = "is not marked as a test instance";

test("a test instance is one whose entry has the mark, by no name: setup, the checks and remove refuse any other before they ask anything", async () => {
  const dir = clone();
  expect(refusal("staging.example.com", dir)).toContain(`staging.example.com ${NOT}`);
  expect(refusal("nobody.example.com", dir)).toContain(NOT);
  expect(refusal("notes.example.com", dir)).toBeNull();
  // Each has a file of a test sign-in, which a marked instance's commands would act on.
  mkdirSync(join(dir, "live"));
  const file = join(dir, "live", "staging.example.com.json");
  writeFileSync(file, "{}");
  await expect(setup("staging.example.com", { members: false, mark: false }, dir)).rejects.toThrow(NOT);
  await expect(setup("nobody.example.com", { members: true, pages: "pages.example.com", mark: false }, dir)).rejects.toThrow(NOT);
  await expect(liveChecks("staging.example.com", { browsers: ["chromium"], only: null }, dir)).rejects.toThrow(NOT);
  await expect(remove("staging.example.com", dir)).rejects.toThrow(NOT);
  expect([existsSync(file), readConfig(dir)]).toEqual([
    true,
    { instances: [entry("staging.example.com"), { ...entry("notes.example.com"), live: true }] },
  ]);
  // The marked one goes on to the next question, whatever its name: it has no test sign-in yet.
  await expect(liveChecks("notes.example.com", { browsers: ["chromium"], only: null }, dir)).rejects.toThrow("has no test sign-in");
});

test("only bun erga live writes the mark: --test-instance is setup's, a write of the entry keeps it, and remove takes it away", async () => {
  const dir = clone();
  expect(refusalOf("live", flagsOf("live", ["setup", "staging.example.com", "--test-instance"]))).toBeNull();
  mark("staging.example.com", true, dir);
  expect(readConfig(dir).instances).toEqual([
    { ...entry("staging.example.com"), live: true },
    { ...entry("notes.example.com"), live: true },
  ]);
  expect(refusal("staging.example.com", dir)).toBeNull();
  // A command that writes the entry anew (register, setup) has no mark to give: the entry keeps its own.
  writeConfig(dir, withEntry(readConfig(dir), { ...entry("notes.example.com"), branch: "next" }));
  expect(entryOf(readConfig(dir), "notes.example.com")).toEqual({ ...entry("notes.example.com"), branch: "next", live: true });
  // And a new entry gets none.
  expect(entryOf(withEntry(readConfig(dir), entry("new.example.com")), "new.example.com")).toEqual(entry("new.example.com"));
  // Remove, with no test sign-in left to delete: the mark goes, and the rest of the entry stays.
  expect(await remove("notes.example.com", dir)).toEqual([
    "PASS  notes.example.com has no test sign-in, and its entry has no mark of a test instance now.",
  ]);
  expect(entryOf(readConfig(dir), "notes.example.com")).toEqual({ ...entry("notes.example.com"), branch: "next" });
  expect(await remove("nobody.example.com", dir)).toEqual(["PASS  nobody.example.com has no test sign-in."]);
});

test("setup's OIDC_PROVIDER is an issuer beside GitHub and Google, with the label Test issuer; setup's command names it", () => {
  const issuer = { worker: "erga-live-staging", url: "https://erga-live-staging.example.workers.dev" };
  const none = { clientId: "", secret: "" };
  const signIn = signInOf({
    sso: "",
    ssoSecret: "",
    oidc: providerSetting({ issuer, client: "erga-live" }),
    oidcSecret: "s",
    apps: { github: none, google: none },
    origins: { github: null, google: null },
  });
  expect(signIn).toMatchObject({
    mode: "oauth",
    issuer: { label: "Test issuer", idp: { oidc: { authorize: `${issuer.url}/authorize`, client: "erga-live" } } },
  });
  const l = { host: "staging-members.example.com", issuer, client: "erga-live" } as Parameters<typeof setupLine>[0];
  expect(setupLine(l, "pages.example.com")).toBe(
    `bun erga setup staging-members.example.com --host cloudflare --deploys cloud --auto-deploy commits --sign-in sso --issuer ${issuer.url} --client erga-live --pages pages.example.com`
  );
  // AWS live setupLine includes profile and optional --private-mcp / --private-principal.
  expect(
    setupLine(
      {
        host: "staging-aws.example.com",
        issuer,
        client: "erga-live",
        where: "aws",
        aws: { profile: "erga", region: "us-west-2", stack: "staging-aws-example-com", privateMcp: "mcp.staging-aws.example.com" },
      },
      "aws.pages.example.net"
    )
  ).toBe(
    `Apply deploy/hosts/aws/terraform/ for staging-aws.example.com (pages=aws.pages.example.net, issuer=${issuer.url}, client=erga-live (private_agent host=mcp.staging-aws.example.com)), export erga_bootstrap, then: bun erga register staging-aws.example.com --host aws --profile erga --terraform erga-bootstrap.json --bootstrap`
  );
  expect(CHECKS).toContain("private-agent");
  expect(CHECKS).toContain("cross-site");
  expect(CHECKS).toContain("service-agent");
  expect(CHECKS).toContain("edit-comments");
  expect(CHECKS).toContain("agent-writes");
  expect(CHECKS).toContain("bridge-sync");
  expect(CHECKS).toContain("offline");
  expect(CHECKS).toContain("grant-cap");
  expect(CHECKS).toContain("trusted-connect");
  // Parallel browsers must use distinct test people so /auth/logout (users.endSessions) never revokes a sibling browser.
  const people = BROWSERS.map((b) => BROWSER_PERSON[b]);
  expect(new Set(people).size).toBe(BROWSERS.length);
});

test("live agent check helpers validate token expiry caps and parse trusted redirect vars", () => {
  const now = 1_800_000_000_000;
  const day = 86_400_000;
  const payload = Buffer.from(JSON.stringify({ p: "sso", sub: "sub-ada", g: "g1", e: Math.floor((now + 2 * day) / 1000) })).toString(
    "base64url"
  );
  const tok = `a.${payload}.sig`;
  expect(extractTokenExpSec(tok, "e")).toBe(Math.floor((now + 2 * day) / 1000));
  expect(extractTokenExpSec("not-a-token", "e")).toBeNull();
  const refreshPayload = Buffer.from(JSON.stringify({ p: "sso", sub: "sub-ada", g: "g1", u: Math.floor((now + 2 * day) / 1000) })).toString(
    "base64url"
  );
  expect(extractTokenExpSec(`r.${refreshPayload}.sig`, "u")).toBe(Math.floor((now + 2 * day) / 1000));
  expect(extractTokenExpSec(`r.${refreshPayload}.sig`, "e")).toBeNull();
  expect(extractTokenExpSec(`a.${Buffer.from("{bad-json").toString("base64url")}.sig`, "e")).toBeNull();
  expect(extractTokenExpSec(`a.${Buffer.from(JSON.stringify({ e: "string" })).toString("base64url")}.sig`, "e")).toBeNull();

  // Within 2-day cap -> ok
  expect(
    verifyGrantCapExpiry({
      beforeMs: now,
      afterMs: now + 500,
      capDays: 2,
      grantExpiresMs: now + 2 * day,
      tokenExpSec: Math.floor((now + 2 * day) / 1000),
      label: "pasted token",
    })
  ).toBeNull();

  // Exceeds 2-day cap -> clear error
  expect(
    verifyGrantCapExpiry({
      beforeMs: now,
      afterMs: now + 500,
      capDays: 2,
      grantExpiresMs: now + 30 * day,
      tokenExpSec: Math.floor((now + 2 * day) / 1000),
      label: "pasted token",
    })
  ).toContain("exceeding 2 d sign_in_days cap");

  // Signed token exceeds 2-day cap -> clear error
  expect(
    verifyGrantCapExpiry({
      beforeMs: now,
      afterMs: now + 500,
      capDays: 2,
      grantExpiresMs: now + 2 * day,
      tokenExpSec: Math.floor((now + 30 * day) / 1000),
      label: "OAuth refresh token",
    })
  ).toContain("exceeding 2 d sign_in_days cap");

  // OAuth refresh token within cap (grantExpiresMs: null) -> ok
  expect(
    verifyGrantCapExpiry({
      beforeMs: now,
      afterMs: now + 500,
      capDays: 2,
      grantExpiresMs: null,
      tokenExpSec: Math.floor((now + 2 * day) / 1000),
      label: "OAuth refresh token",
    })
  ).toBeNull();

  // Missing both expiry values and expiring too soon -> clear errors
  expect(
    verifyGrantCapExpiry({
      beforeMs: now,
      afterMs: now + 500,
      capDays: 2,
      grantExpiresMs: null,
      tokenExpSec: null,
      label: "OAuth refresh token",
    })
  ).toContain("returned neither grant expiry nor signed token expiry");
  expect(
    verifyGrantCapExpiry({
      beforeMs: now,
      afterMs: now + 500,
      capDays: 5,
      grantExpiresMs: now + day,
      tokenExpSec: null,
      label: "pasted token",
    })
  ).toContain("expires too soon");
  expect(
    verifyGrantCapExpiry({
      beforeMs: now,
      afterMs: now + 500,
      capDays: 5,
      grantExpiresMs: null,
      tokenExpSec: Math.floor((now + day) / 1000),
      label: "OAuth refresh token",
    })
  ).toContain("signed token expires too soon");

  expect(trustedRedirectsOf(undefined)).toEqual([]);
  expect(() => trustedRedirectsOf({ OAUTH_TRUSTED_REDIRECTS: "not-a-uri" })).toThrow(/invalid redirect URI/);
  expect(trustedRedirectsOf({ OAUTH_TRUSTED_REDIRECTS: "https://a.example.org/cb, https://b.example.org/cb" })).toEqual([
    "https://a.example.org/cb",
    "https://b.example.org/cb",
  ]);
  expect(trustedRedirectsOf({ OAUTH_TRUSTED_REDIRECTS: '["https://trusted.example.org/cb","https://other.example.org/cb"]' })).toEqual([
    "https://trusted.example.org/cb",
    "https://other.example.org/cb",
  ]);

  const authEndpoint = "https://staging.example.com/oauth/authorize";
  const redirectUri = "https://trusted.example.org/cb";
  const hit = trustedRedirectLocation({
    status: 302,
    url: `${authEndpoint}?client_id=c`,
    authEndpoint,
    location: `${redirectUri}?code=abc&state=s`,
    redirectUri,
  });
  expect(hit?.searchParams.get("code")).toBe("abc");
  expect(
    trustedRedirectLocation({ status: 200, url: authEndpoint, authEndpoint, location: `${redirectUri}?code=abc`, redirectUri })
  ).toBeNull();
  expect(
    trustedRedirectLocation({ status: 302, url: authEndpoint, authEndpoint, location: "https://evil.example.org/cb?code=abc", redirectUri })
  ).toBeNull();
});

test("AWS live checks: edge refusal and private agent listener probe evaluation", async () => {
  const okNet = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname == "/documents") return new Response(null, { status: 302, headers: { location: "/_edge/sign-in" } });
    return new Response("Sign in", { status: 401 });
  }) as unknown as typeof fetch;
  expect((await checkAwsEdgeRefusal("https://staging-aws.example.com", okNet)).problems).toEqual([]);

  const leakyHealth = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname == "/documents") return new Response(null, { status: 302 });
    if (url.pathname == "/api/health") return new Response('{"ok":true}', { status: 200 });
    return new Response("Sign in", { status: 401 });
  }) as unknown as typeof fetch;
  expect((await checkAwsEdgeRefusal("https://staging-aws.example.com", leakyHealth)).problems.join("\n")).toContain("/api/health");

  const goodProbe = {
    via: "privatelink-tls",
    refused: {
      "/": 404,
      "/documents": 404,
      "/admin": 404,
      "/api/health": 404,
      "/_edge/sign-in": 404,
      "/oauth/authorize": 404,
      "/tokens/new": 404,
    },
    mcpUnauth: 401,
    mcpForged: 401,
    resourceStatus: 200,
    resourceBody: JSON.stringify({
      resource: "https://mcp.staging-aws.example.com/mcp",
      authorization_servers: ["https://mcp.staging-aws.example.com"],
    }),
    serverStatus: 200,
    serverBody: JSON.stringify({
      issuer: "https://mcp.staging-aws.example.com",
      authorization_endpoint: "https://staging-aws.example.com/oauth/authorize",
    }),
  };
  const evaluated = evaluatePrivateProbe(goodProbe, "staging-aws.example.com", "mcp.staging-aws.example.com");
  expect(evaluated.problems).toEqual([]);
  expect(evaluated.note).toContain("via privatelink-tls");

  // With EXTERNAL_AGENTS=off, private listener must reject loopback & hosted DCR (400) and accept configured redirect (201).
  const offProbe = { ...goodProbe, registerLoopback: 400, registerHosted: 400, registerConfigured: 201 };
  const offOk = evaluatePrivateProbe(offProbe, "staging-aws.example.com", "mcp.staging-aws.example.com", {
    agentsOff: true,
    configuredRedirect: "https://trusted.example.com/callback",
  });
  expect(offOk.problems).toEqual([]);
  expect(offOk.note).toContain("DCR (loopback 400, hosted 400, configured 201)");
  const offBad = evaluatePrivateProbe(
    { ...goodProbe, registerLoopback: 201, registerHosted: 201, registerConfigured: 400 },
    "staging-aws.example.com",
    "mcp.staging-aws.example.com",
    { agentsOff: true, configuredRedirect: "https://trusted.example.com/callback" }
  );
  expect(offBad.problems).toHaveLength(3);

  // Public shell lockdown check for EXTERNAL_AGENTS=off + privateHost.
  const okReq = {
    get: async (u: string) => ({ status: () => (u.includes("/oauth/authorize") ? 400 : 404) }),
    post: async () => ({ status: () => 404 }),
  };
  expect(await checkPublicOffLockdown("https://staging-aws.example.com", okReq)).toEqual([]);
  const leakyReq = {
    get: async (u: string) => ({ status: () => (u.includes("/oauth/authorize") ? 200 : 404) }),
    post: async (u: string) => ({ status: () => (u.endsWith("/tokens/new") ? 200 : 404) }),
  };
  expect(await checkPublicOffLockdown("https://staging-aws.example.com", leakyReq)).toHaveLength(3);

  const badResProbe = {
    ...goodProbe,
    resourceBody: JSON.stringify({ resource: "https://staging-aws.example.com/mcp", authorization_servers: [] }),
  };
  expect(evaluatePrivateProbe(badResProbe, "staging-aws.example.com", "mcp.staging-aws.example.com").problems.length).toBe(2);

  const leakyProbe = { ...goodProbe, refused: { ...goodProbe.refused, "/admin": 200 } };
  expect(evaluatePrivateProbe(leakyProbe, "staging-aws.example.com", "mcp.staging-aws.example.com").problems).toEqual([
    "private listener /admin answered 200, expected 404",
  ]);
  // Parent-fetch is the only frame mode: every browser (including WebKit) must apply style.css with no exception.
  expect(frameCssResult({ h1Color: "rgb(0, 128, 128)" })).toEqual({
    ok: true,
    note: "CSS ok",
  });
  expect(frameCssResult({ h1Color: "rgb(0, 0, 0)" }).ok).toBe(false);
  expect(privateListenerProbeScript("mcp.staging-aws.example.com")).toContain("127.0.0.1:8082");
  expect(
    refusalOf(
      "live",
      flagsOf("live", [
        "setup",
        "staging-aws.example.com",
        "--host",
        "aws",
        "--profile",
        "erga",
        "--region",
        "us-west-2",
        "--members",
        "--pages",
        "aws.pages.example.net",
        "--private-mcp",
        "mcp.staging-aws.example.com",
        "--private-principal",
        "111122223333",
        "--test-instance",
      ])
    )
  ).toBeNull();
});

test("service-agent live check reads unwrapped tool() settings, skips only when locked/missing, and restores changed settings on failure", async () => {
  const rows = [
    { key: "embedded_agent", value: "builtin", default: "builtin", source: "default", locked: false },
    { key: "agent_service_kind", value: "quartermaster", default: "quartermaster", source: "default", locked: false },
    { key: "agent_service_url", value: "https://prior.example.com", default: "", source: "set", locked: false },
    { key: "agent_service_name", value: "Prior Agent", default: "", source: "set", locked: false },
    { key: "agent_service_logo", value: "", default: "", source: "default", locked: false },
  ];
  const saved = serviceSettingsFrom({ settings: rows });
  expect(saved.has("embedded_agent")).toBe(true);
  expect(restoreSettingArgs("embedded_agent", saved.get("embedded_agent"))).toEqual({ key: "embedded_agent", reset: true });
  expect(restoreSettingArgs("agent_service_url", saved.get("agent_service_url"))).toEqual({
    key: "agent_service_url",
    value: "https://prior.example.com",
  });

  // Unwrapped tool() returning { settings } must NOT skip; on a failure after setting keys, all touched keys are restored in reverse order.
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const res = await checkServiceAgent({
    origin: "https://staging.example.com",
    context: {
      newPage: async () => {
        throw new Error("simulated browser error");
      },
    } as never,
    adminPage: {} as never,
    tool: (async (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      if (name == "settings") return { settings: rows };
      return { key: args.key, value: args.value };
    }) as never,
    until: async () => null,
  });
  expect(res).toEqual({ ok: false, note: "simulated browser error" });
  const setCalls = calls.filter((c) => c.name == "set_setting").map((c) => c.args);
  // First 5 calls configure the fake service; last 5 restore in reverse order (embedded_agent first).
  expect(setCalls.slice(0, 5).map((a) => a.key)).toEqual([
    "agent_service_kind",
    "agent_service_url",
    "agent_service_name",
    "agent_service_logo",
    "embedded_agent",
  ]);
  expect(setCalls.slice(5)).toEqual([
    { key: "embedded_agent", reset: true },
    { key: "agent_service_logo", reset: true },
    { key: "agent_service_name", value: "Prior Agent" },
    { key: "agent_service_url", value: "https://prior.example.com" },
    { key: "agent_service_kind", reset: true },
  ]);
});

test("test OIDC issuer supports /userinfo, /logout, and optional ALB non-PKCE mode while keeping PKCE mandatory by default", async () => {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"]
  );
  const signingKey = JSON.stringify({ ...(await crypto.subtle.exportKey("jwk", pair.privateKey)), kid: "k1" });
  const baseEnv = {
    CLIENT: "erga-live",
    CLIENT_SECRET: "live-secret",
    REDIRECT: "https://staging-alb.example.com/oauth2/idpresponse",
    PASSWORD: "pw",
    KEY: "hmac-key",
    SIGNING_KEY: signingKey,
  };
  const issuer = "https://idp.example.workers.dev";
  const disc = (await (await issuerWorker.fetch(new Request(`${issuer}/.well-known/openid-configuration`), baseEnv)).json()) as Record<
    string,
    string
  >;
  expect(disc.userinfo_endpoint).toBe(`${issuer}/userinfo`);
  expect(disc.end_session_endpoint).toBe(`${issuer}/logout`);

  // Default (ALLOW_NO_PKCE unset): non-PKCE authorize is still refused 400.
  const noPkceParams = `client_id=erga-live&redirect_uri=${encodeURIComponent(baseEnv.REDIRECT)}&response_type=code&state=s1`;
  expect((await issuerWorker.fetch(new Request(`${issuer}/authorize?${noPkceParams}`), baseEnv)).status).toBe(400);

  // With ALLOW_NO_PKCE=1 (AWS ALB confidential client): authorize -> token -> /userinfo -> /logout works end to end.
  const albEnv = { ...baseEnv, ALLOW_NO_PKCE: "1" };
  const authPost = await issuerWorker.fetch(
    new Request(`${issuer}/authorize?${noPkceParams}`, {
      method: "POST",
      body: new URLSearchParams({ who: "ada", pass: "pw" }),
    }),
    albEnv
  );
  expect(authPost.status).toBe(302);
  const back = new URL(authPost.headers.get("location")!);
  expect(back.origin + back.pathname).toBe(baseEnv.REDIRECT);
  const code = back.searchParams.get("code")!;
  expect(code).toBeTruthy();

  const tokRes = await issuerWorker.fetch(
    new Request(`${issuer}/token`, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: albEnv.CLIENT,
        client_secret: albEnv.CLIENT_SECRET,
        redirect_uri: albEnv.REDIRECT,
      }),
    }),
    albEnv
  );
  expect(tokRes.status).toBe(200);
  const tok = (await tokRes.json()) as { access_token: string; id_token: string };
  expect(tok.access_token).not.toBe("none");

  const uiOk = await issuerWorker.fetch(
    new Request(`${issuer}/userinfo`, { headers: { authorization: `Bearer ${tok.access_token}` } }),
    albEnv
  );
  expect(uiOk.status).toBe(200);
  expect(await uiOk.json()).toEqual({ sub: "sub-ada", email: "ada@example.com", name: "Ada", email_verified: true });
  expect((await issuerWorker.fetch(new Request(`${issuer}/userinfo`, { headers: { authorization: "Bearer bad" } }), albEnv)).status).toBe(
    401
  );

  // /logout clears issuer_session and only redirects back to the client's own origin.
  const outOk = await issuerWorker.fetch(
    new Request(`${issuer}/logout?post_logout_redirect_uri=${encodeURIComponent("https://staging-alb.example.com/auth/signed-out")}`),
    albEnv
  );
  expect(outOk.status).toBe(302);
  expect(outOk.headers.get("location")).toBe("https://staging-alb.example.com/auth/signed-out");
  expect(outOk.headers.get("set-cookie")).toContain("Max-Age=0");
  const outEvil = await issuerWorker.fetch(
    new Request(`${issuer}/logout?post_logout_redirect_uri=${encodeURIComponent("https://evil.example.org/")}`),
    albEnv
  );
  expect(outEvil.status).toBe(200);
});

test("ALB live setup flags, edge refusal sweep, and direct-to-EC2 anti-spoofing probe evaluation", async () => {
  expect(
    refusalOf(
      "live",
      flagsOf("live", [
        "setup",
        "staging-alb.example.com",
        "--host",
        "aws",
        "--profile",
        "erga",
        "--region",
        "us-west-2",
        "--members",
        "--pages",
        "aws.pages.example.net",
        "--test-instance",
      ])
    )
  ).toBeNull();
  const cmd = setupLine(
    {
      host: "staging-alb.example.com",
      issuer: { worker: "erga-live-staging-alb", url: "https://idp.example.workers.dev" },
      client: "erga-live",
      where: "aws",
      aws: { profile: "erga", region: "us-west-2", stack: "staging-alb-example-com" },
    },
    "aws.pages.example.net"
  );
  expect(cmd).toContain("deploy/hosts/aws/terraform/");
  expect(cmd).toContain("bun erga register staging-alb.example.com --host aws --profile erga --terraform erga-bootstrap.json --bootstrap");

  const okAlbNet = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const h = new Headers(init?.headers);
    if (h.has("x-forwarded-host")) return new Response("Bad request", { status: 400 });
    if (url.pathname == "/auth/signed-out") return new Response(SIGNED_OUT_HTML, { status: 200 });
    if (h.get("upgrade") == "websocket" || (init?.method ?? "GET") != "GET") return new Response("Unauthorized", { status: 401 });
    if (url.pathname == "/documents")
      return new Response(null, { status: 302, headers: { location: "https://idp.example.workers.dev/authorize" } });
    return new Response("Unauthorized", { status: 401 });
  }) as unknown as typeof fetch;
  expect((await checkAwsEdgeRefusal("https://staging-alb.example.com", okAlbNet, { alb: true })).problems).toEqual([]);

  expect(albDirectEc2ProbeScript("staging-alb.example.com")).toContain("x-amzn-oidc-data");
  expect(
    evaluateAlbDirectProbe({ unauth: 401, forgedJwt: 401, forgedCaller: 401, healthPublicHost: 401, healthLoopback: 200 }).problems
  ).toEqual([]);
  expect(
    evaluateAlbDirectProbe({ unauth: 401, forgedJwt: 200, forgedCaller: 401, healthPublicHost: 200, healthLoopback: 200 }).problems
  ).toHaveLength(2);
  expect(maskCallbackUrl("https://staging-alb.example.com/oauth2/idpresponse?state=secret-state&code=secret-code")).toBe(
    "https://staging-alb.example.com/oauth2/idpresponse?state=%3Cmasked%3E&code=%3Cmasked%3E"
  );
  expect(
    evaluateAlbCrossSiteProbe({
      sockets: [
        { path: "/api/agent/events", opened: false, status: 403 },
        { path: "/api/news", opened: false, status: 403 },
      ],
      noCorsFetchStatus: 403,
    }).problems
  ).toEqual([]);
  expect(
    evaluateAlbCrossSiteProbe({
      sockets: [
        { path: "/api/agent/events", opened: true, status: 101 },
        { path: "/api/news", opened: false, status: 401 },
      ],
      noCorsFetchStatus: 200,
    }).problems
  ).toHaveLength(4);
});

test("approval-words skips 400 loopback refusal only when public OAuth metadata is 404, or uses an untrusted configured redirect", () => {
  expect(approvalRedirectOf(undefined)).toEqual({ uri: "http://127.0.0.1:49152/callback", configured: false });
  expect(
    approvalRedirectOf({
      EXTERNAL_AGENTS: "off",
      OAUTH_REDIRECTS: JSON.stringify(["https://trusted.example.com/callback"]),
      OAUTH_TRUSTED_REDIRECTS: JSON.stringify(["https://trusted.example.com/callback"]),
    })
  ).toEqual({ uri: "http://127.0.0.1:49152/callback", configured: false });
  expect(
    approvalRedirectOf({
      EXTERNAL_AGENTS: "off",
      OAUTH_REDIRECTS: JSON.stringify(["https://trusted.example.com/callback", "https://app.example.com/cb"]),
      OAUTH_TRUSTED_REDIRECTS: JSON.stringify(["https://trusted.example.com/callback"]),
    })
  ).toEqual({ uri: "https://app.example.com/cb", configured: true });

  // agents=off + privateHost (staging-aws, staging-alb): 400 loopback refusal + 404 metadata skips cleanly.
  expect(
    evaluateApprovalWords({
      status: 400,
      body: "This authorization request isn't valid.",
      card: "",
      metaStatus: 404,
      configuredRedirect: false,
    })
  ).toEqual({ ok: null, note: "public OAuth is off (400 loopback refused, metadata 404)" });
  // 401/404 skips cleanly.
  expect(evaluateApprovalWords({ status: 404, body: "Not found", card: "", metaStatus: null })).toEqual({
    ok: null,
    note: "public OAuth is off (404)",
  });
  // 400 when public OAuth IS enabled (metadata 200) or for a configured redirect must FAIL, never skip.
  expect(
    evaluateApprovalWords({
      status: 400,
      body: "This authorization request isn't valid.",
      card: "",
      metaStatus: 200,
      configuredRedirect: false,
    })
  ).toEqual({ ok: false, note: "authorize answered 400: This authorization request isn't valid." });
  expect(
    evaluateApprovalWords({
      status: 400,
      body: "This authorization request isn't valid.",
      card: "",
      metaStatus: 404,
      configuredRedirect: true,
    })
  ).toEqual({ ok: false, note: "authorize answered 400: This authorization request isn't valid." });
  // 200 with expected approval words passes; unexpected words fail.
  expect(
    evaluateApprovalWords({
      status: 200,
      body: "",
      card: "An app that calls itself Erga live check wants to act for you: reading and editing your documents.",
      metaStatus: null,
    })
  ).toEqual({ ok: true, note: "authorize page (not approved)" });
  expect(evaluateApprovalWords({ status: 200, body: "", card: "Something else", metaStatus: null })).toEqual({
    ok: false,
    note: "the authorize page says: Something else",
  });
});

test("live check pool bounds concurrency and removeToken removes by value safely under parallel runs", async () => {
  const tokens = ["t1", "t2", "t3"];
  removeToken(tokens, "t2");
  expect(tokens).toEqual(["t1", "t3"]);
  removeToken(tokens, "missing");
  expect(tokens).toEqual(["t1", "t3"]);

  let active = 0;
  let peak = 0;
  const done: number[] = [];
  const tasks = [0, 1, 2, 3, 4, 5].map((i) => async () => {
    active++;
    peak = Math.max(peak, active);
    await Promise.resolve();
    await Promise.resolve();
    done.push(i);
    active--;
  });
  await runPool(tasks, 2);
  expect(peak).toBe(2);
  expect(done.sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5]);
  await runPool([], 3);
  expect(liveConcurrency(false)).toEqual({
    browserParallel: true,
    overlapOnceWithBrowsers: true,
    phase1Concurrency: 3,
    cleanupConcurrency: 6,
  });
  expect(liveConcurrency(true)).toEqual({
    browserParallel: true,
    overlapOnceWithBrowsers: true,
    phase1Concurrency: 3,
    cleanupConcurrency: 4,
  });

  const o = { origin: "https://app.example.com", issuer: "https://idp.example.com", doneAt: "/documents" };
  expect(issuerLanding("https://idp.example.com/authorize?state=x", o)).toBe("issuer");
  expect(issuerLanding("https://app.example.com/documents", o)).toBe("done");
  expect(issuerLanding("https://app.example.com/auth/username", o)).toBe("done");
  expect(issuerLanding("https://app.example.com/auth/oidc?next=/", { ...o, doneAt: "/" })).toBeNull();
  expect(issuerLanding("https://app.example.com/oauth2/idpresponse?code=1", { ...o, doneAt: "/" })).toBeNull();
  expect(issuerLanding("https://app.example.com/_edge/callback?code=1", { ...o, doneAt: "/" })).toBeNull();
  expect(issuerLanding("https://app.example.com/documents", { origin: o.origin, issuer: o.issuer })).toBeNull();
});

test("live page trace records main-doc status, pending nav, request failures, page errors, and masks secrets", async () => {
  expect(maskLiveUrl("https://app.example.com/cb?code=abc&state=xyz&erga-pass=p1&t=tok&ok=1")).toBe(
    "https://app.example.com/cb?code=<masked>&state=<masked>&erga-pass=<masked>&t=<masked>&ok=1"
  );
  // A share link's token is after the "#", with or without a query before it; another page's fragment stays.
  expect(maskLiveUrl("goto https://app.example.com/s/#abc-DEF_123 tried twice")).toBe(
    "goto https://app.example.com/s/#<masked> tried twice"
  );
  expect(maskLiveUrl("https://app.example.com/s/?user=bob#abc-DEF_123")).toBe("https://app.example.com/s/?user=bob#<masked>");
  expect(maskLiveUrl("https://app.example.com/ada/doc#section-2")).toBe("https://app.example.com/ada/doc#section-2");
  expect(formatPageTrace(null, null)).toBe("");
  expect(
    formatPageTrace(
      {
        pendingDoc: { url: "https://pages.example.com/bob/doc/other.html", at: 1_000 },
        lastDoc: { url: "https://app.example.com/cy/doc", status: 200, cl: "141565" },
        reqFailed: [{ type: "document", url: "https://app.example.com/cy/doc", err: "The network connection was lost." }],
        pageErrors: ["ReferenceError: boom"],
      },
      { readyState: "complete", htmlLen: 38210, hasFrame: false, opacity: "0" },
      16_000
    )
  ).toBe(
    " (dom=complete/38210B/iframe=0, opacity=0, doc=200(141565B), pending=https://pages.example.com/bob/doc/other.html(15000ms), reqfail=[document https://app.example.com/cy/doc:The network connection was lost.], pageerr=[ReferenceError: boom])"
  );

  // Exercise watchPage and watchCallback with a minimal EventEmitter-like Page stub.
  const listeners = new Map<string, ((...args: unknown[]) => void)[]>();
  const main = { id: "main" };
  const stub = {
    mainFrame: () => main,
    on: (ev: string, fn: (...args: unknown[]) => void) => {
      listeners.set(ev, [...(listeners.get(ev) ?? []), fn]);
    },
    innerText: async () => "fallback body",
  };
  const emit = (ev: string, arg: unknown) => {
    for (const fn of listeners.get(ev) ?? []) fn(arg);
  };
  const page = stub as unknown as Parameters<typeof watchPage>[0];
  const trace = watchPage(page);
  expect(watchPage(page)).toBe(trace);
  expect(traceOf(page)).toBe(trace);
  const cb = watchCallback(page, "https://app.example.com");
  expect(cb.failed()).toBe(false);

  const navReq = {
    isNavigationRequest: () => true,
    frame: () => main,
    url: () => "https://app.example.com/cy/doc?t=secret",
    resourceType: () => "document",
    failure: () => ({ errorText: "net::ERR_ABORTED" }),
  };
  emit("request", navReq);
  expect(trace.pendingDoc?.url).toBe("https://app.example.com/cy/doc?t=<masked>");
  emit("response", {
    request: () => navReq,
    url: () => "https://app.example.com/cy/doc",
    status: () => 200,
    headers: () => ({ "content-length": "1234" }),
  });
  expect(trace.pendingDoc).toBeNull();
  expect(trace.lastDoc).toEqual({ url: "https://app.example.com/cy/doc", status: 200, cl: "1234" });

  // A request the browser has no answer to after UNANSWERED_MS shows in the trace: a stalled connection, named.
  const script = { isNavigationRequest: () => false, frame: () => main, url: () => "https://app.example.com/_erga/viewer.js?t=x" };
  const early = Date.now();
  emit("request", script);
  expect(formatPageTrace(trace, null, early + 4000)).not.toContain("unanswered");
  expect(formatPageTrace(trace, null, early + 20_000)).toMatch(
    /unanswered=1\(oldest \d+ms: https:\/\/app\.example\.com\/_erga\/viewer\.js\?t=<masked>\)/
  );
  emit("response", { request: () => script, url: () => script.url(), status: () => 200, headers: () => ({}) });
  expect(formatPageTrace(trace, null, early + 20_000)).not.toContain("unanswered");
  // A document whose connection was lost (WebKit's words) had no answer either: a stall, counted the same.
  const frameDoc = {
    isNavigationRequest: () => true,
    frame: () => ({}),
    url: () => "https://ab12cd34-cy.pages.example.net/cy/doc/index.html",
    resourceType: () => "document",
    failure: () => ({ errorText: "The network connection was lost." }),
  };
  emit("request", frameDoc);
  emit("requestfailed", frameDoc);
  expect(formatPageTrace(trace, null, early + 20_000)).toContain(
    "unanswered=1(connection lost: https://ab12cd34-cy.pages.example.net/cy/doc/index.html)"
  );
  trace.lost = [];
  trace.reqFailed.length = 0;

  emit("requestfailed", navReq);
  emit("pageerror", new Error("bad\nsecond line"));
  expect(trace.reqFailed).toEqual([{ type: "document", url: "https://app.example.com/cy/doc?t=<masked>", err: "net::ERR_ABORTED" }]);
  expect(trace.pageErrors).toEqual(["bad"]);

  emit("response", {
    request: () => navReq,
    url: () => "https://app.example.com/oauth2/idpresponse?code=secret",
    status: () => 500,
    headers: () => ({}),
    text: async () => "ALB 500 error",
  });
  expect(cb.failed()).toBe(true);
  await Promise.resolve();
  expect(await cb.detail()).toBe(" (callback 500: ALB 500 error)");
});

test("reader-recheck keeps the sign-in rule's first value in the instance's file before it changes it, and a round puts back what a killed one left", async () => {
  const { checkReaderRecheck, restorePending } = await import("../../../deploy/live/reader-recheck.ts");
  const { loadLive, setPending } = await import("../../../deploy/live/setup.ts");
  const { until } = await import("../../../deploy/live/session.ts");
  const dir = mkdtempSync(join(tmpdir(), "erga-live-pending-"));
  const host = "staging.example.com";
  mkdirSync(join(dir, "live"));
  writeFileSync(join(dir, "live", `${host}.json`), JSON.stringify({ host, mode: "open", password: "p" }));
  const remember = (p: Parameters<typeof setPending>[1]) => setPending(host, p, dir);

  // The check: the file has the value before the first change, and loses it once it is back.
  const calls: string[] = [];
  const deps = (backFails: boolean) =>
    ({
      remember,
      tool: async (name: string, args: Record<string, unknown>) => {
        if (name == "people") return { signIn: "group" };
        calls.push(`${name}:${args.rule}:${JSON.stringify(loadLive(host, dir)?.pendingRestore ?? null)}`);
        if (backFails && args.rule == "group") throw new Error("the round was killed");
        return {};
      },
      newDoc: async () => ({ address: "/d/x/", id: "x", marker: "m" }),
      fresh: async () => ({ close: async () => {} }),
      until,
      signIn: async () => {
        throw new Error("dee can't sign in");
      },
    }) as unknown as Parameters<typeof checkReaderRecheck>[0];
  await expect(checkReaderRecheck(deps(false))).rejects.toThrow("dee can't sign in");
  expect(calls).toEqual([
    'set_access:anyone:{"signIn":"group"}',
    'share_document:undefined:{"signIn":"group"}',
    'set_access:group:{"signIn":"group"}',
  ]);
  expect(loadLive(host, dir)?.pendingRestore).toBeUndefined();
  expect(loadLive(host, dir)?.password).toBe("p");

  // Put back fails (the round dies): the value stays, and the next round's first act puts it back and clears it.
  calls.length = 0;
  await expect(checkReaderRecheck(deps(true))).rejects.toThrow("dee can't sign in");
  expect(loadLive(host, dir)?.pendingRestore).toEqual({ signIn: "group" });
  const asked: unknown[] = [];
  const line = await restorePending(loadLive(host, dir)?.pendingRestore, async (name, args) => asked.push([name, args]), remember);
  expect(asked).toEqual([["set_access", { action: "sign_in", rule: "group" }]]);
  expect(line).toContain("(group)");
  expect(loadLive(host, dir)?.pendingRestore).toBeUndefined();
  // Nothing pending: nothing asked. A put-back that fails stays pending.
  expect(await restorePending(undefined, async () => asked.push("no"), remember)).toBeNull();
  remember({ signIn: "anyone" });
  await expect(
    restorePending(
      { signIn: "anyone" },
      async () => {
        throw new Error("down");
      },
      remember
    )
  ).rejects.toThrow("down");
  expect(loadLive(host, dir)?.pendingRestore).toEqual({ signIn: "anyone" });

  // Each isolate of the server may remember open sign-in as off for 10 s after it goes on (staging, 13:07Z: share_document
  // 403): the check asks again while the server still says Dee has no access, and signs her in again while it refuses her.
  remember(null);
  calls.length = 0;
  let shares = 0,
    signIns = 0;
  const remembering = {
    ...deps(false),
    tool: async (name: string, args: Record<string, unknown>) => {
      if (name == "people") return { signIn: "group" };
      calls.push(`${name}:${args.rule}`);
      if (name == "share_document" && ++shares < 3) throw new Error("share_document: 403 dee doesn't have access to this Erga server yet.");
      return {};
    },
    signIn: async () => {
      if (++signIns < 2) throw new Error("dee's sign-in ended at https://staging.example.com/auth/refused");
      throw new Error("dee can't sign in");
    },
  } as unknown as Parameters<typeof checkReaderRecheck>[0];
  await expect(checkReaderRecheck(remembering)).rejects.toThrow("dee can't sign in");
  expect([calls, signIns]).toEqual([
    ["set_access:anyone", "share_document:undefined", "share_document:undefined", "share_document:undefined", "set_access:group"],
    2,
  ]);
  // Another refusal is not waited out.
  calls.length = 0;
  const refused = {
    ...remembering,
    tool: async (name: string, args: Record<string, unknown>) => {
      if (name == "people") return { signIn: "group" };
      calls.push(`${name}:${args.rule}`);
      if (name == "share_document") throw new Error("share_document: 404 No such document");
      return {};
    },
  } as unknown as Parameters<typeof checkReaderRecheck>[0];
  await expect(checkReaderRecheck(refused)).rejects.toThrow("404 No such document");
  expect(calls).toEqual(["set_access:anyone", "share_document:undefined", "set_access:group"]);
});

test("a goto the browser aborts before any answer (Firefox's NS_ERROR_ABORT) is tried once more, and the check's line says so", async () => {
  const { gotoPage, withGotoNotes } = await import("../../../deploy/live/session.ts");
  const fakePage = (errors: string[]) => {
    const listeners = new Map<string, ((...a: unknown[]) => void)[]>();
    const main = {};
    let gotos = 0;
    const page = {
      mainFrame: () => main,
      frames: () => [],
      evaluate: async () => null,
      on: (ev: string, fn: (...a: unknown[]) => void) => void listeners.set(ev, [...(listeners.get(ev) ?? []), fn]),
      goto: async (url: string) => {
        const err = errors[gotos++];
        if (err == "answered") {
          const req = {
            isNavigationRequest: () => true,
            frame: () => main,
            url: () => url,
          };
          for (const fn of listeners.get("response") ?? [])
            fn({
              request: () => req,
              url: () => url,
              status: () => 200,
              headers: () => ({}),
            });
          throw new Error("page.goto: NS_ERROR_ABORT");
        }
        if (err) throw new Error(err);
      },
    };
    return {
      page: page as unknown as Parameters<typeof gotoPage>[0],
      gotos: () => gotos,
    };
  };
  const url = "https://app.example.com/bob/doc?t=secret";

  const aborted = fakePage(["page.goto: NS_ERROR_ABORT"]);
  const r = await withGotoNotes(async () => (await gotoPage(aborted.page, url), { ok: true, note: "frame ok" }));
  expect(aborted.gotos()).toBe(2);
  expect(r).toEqual({
    ok: true,
    note: "frame ok; goto https://app.example.com/bob/doc?t=<masked> tried twice: the browser aborted the first before any answer",
  });

  // Twice aborted: the check fails, as before.
  const twice = fakePage(["page.goto: NS_ERROR_ABORT", "page.goto: NS_ERROR_ABORT"]);
  await expect(gotoPage(twice.page, url)).rejects.toThrow(/NS_ERROR_ABORT/);
  // The server answered, or another error: never tried again.
  for (const errors of [["answered"], ["page.goto: Timeout 30000ms exceeded"]]) {
    const once = fakePage(errors);
    await expect(withGotoNotes(async () => (await gotoPage(once.page, url), { ok: true, note: "" }))).rejects.toThrow();
    expect(once.gotos()).toBe(1);
  }
  expect(await withGotoNotes(async () => ({ ok: true, note: "fine" }))).toEqual({ ok: true, note: "fine" });
});

test("a failed AWS check says when celld started again on the machine, and why it stopped (2026-12-10 13:53Z)", async () => {
  const { celldRestartNote } = await import("../../../deploy/live/aws.ts");
  const fenced = `ExecMainStartTimestamp=@1796910822
NRestarts=1
2026-12-10T13:53:39.297308Z  WARN celld::actor: SELF-FENCE: node lease not renewed within TTL — halting event="node_lease_watchdog_fence" code=3`;
  expect(celldRestartNote(fenced, 1796910822_000 + 41_000)).toBe(
    'celld on the machine started at 13:53:42Z, 41 s before (systemd restarts: 1): 2026-12-10T13:53:39.297308Z  WARN celld::actor: SELF-FENCE: node lease not renewed within TTL — halting event="node_lease_watchdog_fence" code=3'
  );
  // Up for long, or a read that failed: the note says nothing.
  expect(celldRestartNote(fenced, 1796910822_000 + 3_600_000)).toBe("");
  expect(celldRestartNote("", 1796910822_000)).toBe("");
});

test("share-link is skipped where users may not share by link; else the link is off at the end, and no line of it has a token", async () => {
  const { checkShareLink } = await import("../../../deploy/live/share-link.ts");
  const origin = "https://staging.example.com";
  const doc = `${origin}/ada/doc`;
  /** A small server: the document's link, whether Bob holds it, and where his page is. */
  const world = (o: { sharing?: boolean; resetKeepsBob?: boolean; linkOpensNothing?: boolean }) => {
    let made = 0;
    let link: string | null = null;
    let holds = false;
    let at = "";
    const calls: string[] = [];
    const page = {
      url: () => at,
      innerText: async (sel: string) =>
        sel == "#open-link"
          ? at.startsWith(`${origin}/s/`)
            ? "That share link doesn't work."
            : ""
          : holds
            ? "the marker"
            : "Not shared with you",
    };
    const deps = {
      origin,
      waitMs: 10,
      tool: async (name: string, args: Record<string, unknown>) => {
        calls.push(name == "people" ? name : `${name}:${args.role}${args.reset_link ? ":reset" : ""}`);
        if (name == "people") return { publicSharing: o.sharing !== false };
        if (args.role == "none") return ((link = null), (holds = false), {});
        if (!link || args.reset_link) {
          link = `${origin}/s/#${`token${++made}`.padEnd(43, "x")}`;
          holds &&= !!o.resetKeepsBob;
        }
        return { link };
      },
      newDoc: async () => ({ address: "/ada/doc", id: "x", marker: "the marker" }),
      fresh: async () => ({ close: async () => void calls.push("closed") }),
      signIn: async () => ({ page, form: true }),
      gotoPage: async (_page: unknown, url: string) => {
        holds ||= url == link && !o.linkOpensNothing;
        at = url == link && holds ? doc : url;
      },
      docFrame: async () => (holds && at == doc ? {} : null),
      describeFrames: async () => `${at} ["…"]`,
      until: async (ready: () => unknown) => (await ready()) ?? null,
    } as unknown as Parameters<typeof checkShareLink>[0];
    return { deps, calls };
  };
  const end = ["share_document:none", "closed"];

  const off = world({ sharing: false });
  expect((await checkShareLink(off.deps)).ok).toBeNull();
  expect(off.calls).toEqual(["people"]);

  const good = world({});
  expect(await checkShareLink(good.deps)).toEqual({ ok: true, note: "Bob opened it, and was out 0 s after the reset" });
  expect(good.calls).toEqual(["people", "share_document:viewer", "share_document:viewer:reset", ...end]);

  // A reset that leaves Bob in fails, and a link that opens nothing: the page's address has the token, the line has not.
  const kept = world({ resetKeepsBob: true });
  const stays = await checkShareLink(kept.deps);
  expect(stays).toMatchObject({ ok: false, note: expect.stringContaining("Bob still reads the document 0 s after its link was reset") });
  expect(kept.calls.slice(-2)).toEqual(end);
  const dead = world({ linkOpensNothing: true });
  expect(await checkShareLink(dead.deps)).toEqual({
    ok: false,
    note: `the link did not show Bob the document: ${origin}/s/#<token> ["…"]`,
  });
  expect(dead.calls.slice(-2)).toEqual(end);
});

test("the service pane's check reloads past the 10 s another isolate keeps the old settings, not once at 6 s", async () => {
  // A page reads GET /api/agent when it loads: each reload is one answer, stale until the window has passed.
  const answers = [false, false, true];
  let reloads = 0;
  const until = async <T>(ready: () => T | Promise<T>) => (await ready()) || null;
  expect(
    await reloadUntil(
      async () => answers[reloads],
      async () => void reloads++,
      until
    )
  ).toBe(2);
  // Never branded: three reloads, then null.
  let tries = 0;
  expect(
    await reloadUntil(
      async () => false,
      async () => void tries++,
      until
    )
  ).toBeNull();
  expect(tries).toBe(3);
});
