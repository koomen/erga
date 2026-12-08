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
  checkPublicOffLockdown,
  extractTokenExpSec,
  trustedRedirectLocation,
  trustedRedirectsOf,
  verifyGrantCapExpiry,
} from "../../../deploy/live/agents.ts";
import { checkAwsEdgeRefusal, evaluatePrivateProbe, privateListenerProbeScript } from "../../../deploy/live/aws.ts";
import { BROWSER_PERSON, BROWSERS, CHECKS, frameCssResult, liveChecks } from "../../../deploy/live/checks.ts";
import { checkServiceAgent, restoreSettingArgs, serviceSettingsFrom } from "../../../deploy/live/service-agent.ts";
import { mark, providerSetting, refusal, remove, setup, setupLine } from "../../../deploy/live/setup.ts";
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
    gate: "",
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
      "aws.pages.example.net",
      { principals: ["111122223333"] }
    )
  ).toBe(
    `bun erga setup staging-aws.example.com --host aws --profile erga --deploys cloud --auto-deploy commits --sign-in sso --issuer ${issuer.url} --client erga-live --pages aws.pages.example.net --private-mcp mcp.staging-aws.example.com --private-principal 111122223333`
  );
  expect(CHECKS).toContain("removal");
  expect(CHECKS).toContain("private-agent");
  expect(CHECKS).toContain("service-agent");
  expect(CHECKS).toContain("edit-comments");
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
