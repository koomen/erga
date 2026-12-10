// `bun erga live` (deploy/live/): only a test instance gets a test issuer, and the setting that setup writes is one
// that the server reads as an issuer beside GitHub and Google. A test instance is one whose entry has the mark.
//
// Trap: `setup` with `mark: true`, and `remove` of a marked host that has a file in .erga/live/, go to Cloudflare with
// this machine's own login. A test calls them only where they refuse first.

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Entry, entryOf, readConfig, withEntry, writeConfig } from "../../../../deploy/cli/config.ts";
import { flagsOf, refusalOf } from "../../../../deploy/cli/flags.ts";
import { BROWSER_PERSON, BROWSERS, CHECKS, liveChecks } from "../../../../deploy/live/checks.ts";
import { mark, providerSetting, refusal, remove, setup, setupLine } from "../../../../deploy/live/setup.ts";
import issuerWorker from "../../../../deploy/verify/idp.ts";
import { signInOf } from "../../../../server/identity/mode.ts";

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
