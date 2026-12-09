// The two halves together, as on Cloudflare with single sign-on: the whole app in memory (tests/helpers/app.ts), whose
// deploy says that the gate is inside its Worker with the organization's sign-in (the setting SSO: gate/sso.ts). Every
// request passes the gate first (server/identity/mount.ts), and nobody comes in without a proof.
//
// With an OIDC issuer, one browser, one person's journey: sign in one time, then documents open, on the app's site and
// on the documents' site (another site: the hand-off); an agent connects (authorize, approve, token, refresh); a
// revoke, after which the agent gets a 401; a token to paste; a code that is traded two times; sign-out, which ends
// her other browser's sign-in too. Then the same server behind Cloudflare Access: Access's proof is the sign-in. Last,
// a new server with no admin: the setup page (server/identity/setup.ts) behind the gate, with an issuer and behind
// Access: its link, the deployer's token, and the button that makes the admin.

import { expect, setSystemTime, test } from "bun:test";
import { ACCESS_OPEN } from "../../../gate/core.ts";
import { ssoOf } from "../../../gate/sso.ts";
import { makeHome } from "../../../server/documents/index.ts";
import { parseAgentMode } from "../../../server/identity/index.ts";
import { setupUrl } from "../../../server/identity/setup-link.ts";
import { server as app } from "../../helpers/app";
import { browser } from "../../helpers/gate.ts";
import { asNewServer, rowsOf, TOKEN } from "../../helpers/new-server.ts";

const SHELL = "erga.example";
// (The test server's documents are under localhost: <id>-<owner>.localhost, another site than the app's.)
const CONTENT = "localhost";
const ISSUER = "https://idp.example.com";
const IDP = { issuer: ISSUER, authorize: `${ISSUER}/authorize`, token: `${ISSUER}/token`, client: "client-1" };
/** Where the agent's app listens, on the person's computer. */
const APP = "http://localhost:53682/callback";
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const ORIGIN = `https://${SHELL}`;
const JSON_POST = { "content-type": "application/json", origin: ORIGIN };
const FORM_POST = { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN };

/** A new server whose people come in by `sso` only, each with an account named from their address. */
async function serverWith(sso: ReturnType<typeof ssoOf>) {
  // (The directory has the issuer to ask of a person who is away, as the Worker gives it: worker/d1.ts.)
  const s = app(sso.refresh ? { renewal: { provider: "sso", ask: sso.refresh, secret: "local:secret" } } : {});
  (s.platform as { signIn: unknown }).signIn = { mode: "gate", at: "inside", sso, devLogin: null, encryptionKey: "local:secret" };
  // The app's host, as the deploy's facts name it: the gate's shell, on a document's host too.
  (s.platform.deploy as { app: string | null }).app = SHELL;
  const admin = { login: "tester", admin: true };
  // Everybody whom the organization's sign-in lets through may make an account, named from their address.
  await s.dir.setAnyoneSignIn(admin, true);
  await s.dir.config.set(admin, "usernames", "email");
  return s;
}

/** A new server with the gate inside it, an issuer that signs Ada in, and her browser. */
async function setUp() {
  /** The issuer's token endpoint: Ada's ID token for the code "ada". */
  const issuer = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const sent = new URLSearchParams(String(init?.body));
    if (String(input) != IDP.token || sent.get("code") != "ada") return new Response("{}", { status: 400 });
    const claims = {
      iss: ISSUER,
      aud: "client-1",
      exp: Date.now() / 1000 + 300,
      sub: "sub-ada",
      email: "ada@example.com",
      email_verified: true,
    };
    return Response.json({ id_token: `${b64({ alg: "RS256" })}.${b64({ ...claims, name: "Ada Lovelace" })}.sig` });
  }) as typeof fetch;
  // (The issuer publishes a sign-out of its own: the deploy's setting names it, `end`.)
  const s = await serverWith(ssoOf(JSON.stringify({ oidc: { ...IDP, end: `${ISSUER}/logout` } }), "idp-secret", issuer));
  const gate = (request: Request) => s.fetch(request.url, request);
  /** The addresses the browser reached that are not the gate's: the issuer's sign-in page, and the agent's app. */
  const outside: URL[] = [];
  const net = async (request: Request) => {
    const url = new URL(request.url);
    if (url.host != "idp.example.com" && url.origin != new URL(APP).origin) return gate(request);
    outside.push(url);
    return new Response("outside");
  };
  return { s, gate, b: browser(net), phone: browser(net), outside };
}

test("the gate inside, with an issuer: one sign-in, then documents open on both sites; an agent connects, is revoked, and gets a 401; a token to paste; sign-out", async () => {
  const { s, gate, b, phone, outside } = await setUp();
  // Nothing of the server answers without a proof on the shell; direct files on content hosts return 403.
  expect((await gate(new Request(`${ORIGIN}/api/tools/whoami`, { method: "POST" }))).status).toBe(401);
  expect((await gate(new Request(`https://x-ada.${CONTENT}/t/x/style.css`))).status).toBe(403);
  // One address goes on with no proof, as nobody: the server's health report, which the account's deployer asks after
  // each deploy (gate/core.ts, Config.health). Its route is the Worker's own (worker/deploy-routes.ts): here the
  // server itself answers that it has none, where the gate answers a 401 for any other address.
  const status = async (path: string, init?: RequestInit) => (await gate(new Request(`${ORIGIN}${path}`, init))).status;
  expect([await status("/api/health"), await status("/api/nothing"), await status("/api/health", { method: "POST" })]).toEqual([
    404, 401, 401,
  ]);
  const forged = Buffer.from(JSON.stringify({ kind: "person", p: "sso", sub: "sub-ada", email: "ada@example.com", name: "Ada", i: 1 }));
  expect(
    (await gate(new Request(`${ORIGIN}/api/tools/whoami`, { method: "POST", headers: { "x-erga-caller": forged.toString("base64url") } })))
      .status
  ).toBe(401);

  // --- Sign in, one time. A page with no proof goes to the organization's sign-in; back, the server makes her account
  // from her address at once, and her list shows.
  await b.go(`${ORIGIN}/documents`);
  expect(outside.at(-1)!.origin + outside.at(-1)!.pathname).toBe(IDP.authorize);
  expect(outside.at(-1)!.searchParams.get("prompt")).toBeNull();
  const list = await b.go(`${ORIGIN}/_edge/callback?code=ada&state=${outside.at(-1)!.searchParams.get("state")}`);
  expect([list.status, b.trail.slice(-5)]).toEqual([
    200,
    [`${SHELL}/_edge/callback`, `${SHELL}/documents`, `${SHELL}/auth/sign-in`, `${SHELL}/auth/sso`, `${SHELL}/documents`],
  ]);
  expect((await s.dir.identities.find("sso", "sub-ada"))?.login).toBe("ada");
  // (Her phone signs in too: sign-out, at the end, ends its sign-in.)
  const signIn = async (browser: typeof b) => {
    await browser.go(`${ORIGIN}/documents`);
    return browser.go(`${ORIGIN}/_edge/callback?code=ada&state=${outside.at(-1)!.searchParams.get("state")}`);
  };
  expect((await signIn(phone)).status).toBe(200);
  // Her list has no legacy warm hand-off iframe.
  expect(await list.text()).not.toContain("erga-warm");

  // --- Documents open with parent-fetch: zero frame cookies, zero erga-pass, public loader + app-origin file fetch.
  const editor = await b.go(`${ORIGIN}/new`);
  expect(editor.status).toBe(200);
  const html = await editor.text();
  expect(html).toContain('<meta name="erga-doc"');
  expect(html).not.toContain('name="erga-pass"');
  const meta = (src: string, name: string) => new RegExp(`<meta name="${name}" content="([^"]+)"`).exec(src)![1];
  const frame = meta(html, "erga-pages");
  const docId = meta(html, "erga-doc");
  expect(frame).toMatch(new RegExp(`^https://[a-z0-9]{8}-ada\\.${CONTENT}/ada/[^/]+/$`));
  b.trail.length = 0;
  const loader = await b.go(`${frame}index.html`, { frame: true });
  expect([loader.status, b.trail.length, loader.headers.getSetCookie().length]).toEqual([200, 1, 0]);
  // App-origin parent-fetch file endpoint serves wrapped reader HTML with worker enabled; unauthenticated gets 401.
  const pfHeaders = { "x-erga-parent-fetch": "1", "x-erga-page": "1", "sec-fetch-site": "same-origin", "sec-fetch-dest": "empty" };
  const pfRes = await b.go(`${ORIGIN}/d/${docId}/files/index.html`, { dest: "empty", headers: pfHeaders });
  expect(pfRes.status).toBe(200);
  const framed = await pfRes.text();
  expect(framed).toContain("<!doctype html>");
  expect(framed).toContain('"worker":true');
  const script = new Request(`${new URL(frame).origin}/erga-sw.js`, {
    headers: { "sec-fetch-dest": "serviceworker", "service-worker": "script" },
  });
  expect((await gate(script)).status).toBe(200);
  // Direct file access on pages origin is blocked (403); unauthenticated app-origin parent-fetch gets 401.
  expect((await b.go(`${frame}style.css`, { frame: true, dest: "style", headers: { "sec-fetch-site": "same-origin" } })).status).toBe(403);
  expect((await gate(new Request(`${ORIGIN}/d/${docId}/files/index.html`, { headers: pfHeaders }))).status).toBe(401);

  // --- An agent connects: the gate's metadata and token endpoint, the server's approval page.
  const verifier = b64(crypto.getRandomValues(new Uint8Array(32)).join(""));
  const challenge = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url");
  const ask = `${ORIGIN}/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: "claude-code", redirect_uri: APP, code_challenge: challenge, code_challenge_method: "S256", state: "s-1" })}`;
  expect(await (await b.go(ask)).text()).toContain("An app that calls itself <b>claude code</b> wants to act for you");
  await b.go(ask, { method: "POST", headers: FORM_POST, body: "answer=approve" });
  const back = outside.at(-1)!;
  expect([back.origin + back.pathname, back.searchParams.get("state")]).toEqual([APP, "s-1"]);
  const token = (fields: Record<string, string>) =>
    gate(
      new Request(`${ORIGIN}/oauth/token`, {
        method: "POST",
        headers: { "content-type": FORM_POST["content-type"] },
        body: new URLSearchParams(fields),
      })
    );
  const got = (await (
    await token({
      grant_type: "authorization_code",
      code: back.searchParams.get("code")!,
      code_verifier: verifier,
      redirect_uri: APP,
      client_id: "claude-code",
    })
  ).json()) as { access_token: string; refresh_token: string };
  const mcp = (bearer: string) =>
    gate(
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "documents", arguments: { op: "whoami" } } }),
      })
    );
  const me = JSON.parse(
    ((await (await mcp(got.access_token)).json()) as { result: { content: { text: string }[] } }).result.content[0].text
  );
  expect(me).toMatchObject({ login: "ada", token: { label: "claude code", scope: "documents" } });
  // The refresh grant gives the next token, for the same grant.
  const next = (await (
    await token({ grant_type: "refresh_token", refresh_token: got.refresh_token, client_id: "claude-code" })
  ).json()) as typeof got;
  expect((await mcp(next.access_token)).status).toBe(200);

  // --- Revoke: the agent's next request gets a 401, with either token.
  const revoked = await b.go(`${ORIGIN}/api/tools/revoke`, {
    method: "POST",
    dest: "empty",
    headers: JSON_POST,
    body: JSON.stringify({ token: me.token.id }),
  });
  expect(revoked.status).toBe(200);
  for (const t of [got.access_token, next.access_token]) {
    const refused = await mcp(t);
    expect([refused.status, refused.headers.get("www-authenticate")]).toEqual([401, expect.stringContaining('error="invalid_token"')]);
  }

  // --- A token to paste: the server makes the grant, the gate signs the token, and what the server asked of the gate
  // never leaves it.
  const made = await b.go(`${ORIGIN}/tokens/new`, {
    method: "POST",
    dest: "empty",
    headers: JSON_POST,
    body: JSON.stringify({ label: "Script", scope: "documents" }),
  });
  const pasted = made.headers.get("x-erga-token")!;
  expect([made.status, made.headers.get("x-erga-gate")]).toEqual([200, null]);
  expect((await mcp(pasted)).status).toBe(200);

  // --- A code traded two times (the gate keeps no state: the code is good for its 60 seconds, with its verifier).
  // The grant is the exchange's whose token comes first; a token of the other ends the grant, for both.
  await b.go(ask.replace("state=s-1", "state=s-2"), { method: "POST", headers: FORM_POST, body: "answer=approve" });
  const again = { code: outside.at(-1)!.searchParams.get("code")!, code_verifier: verifier, redirect_uri: APP, client_id: "claude-code" };
  const trade = async () => (await (await token({ grant_type: "authorization_code", ...again })).json()) as typeof got;
  const [one, two] = [await trade(), await trade()];
  expect([(await mcp(one.access_token)).status, (await mcp(two.access_token)).status]).toEqual([200, 401]);
  expect((await mcp(one.access_token)).status).toBe(401);

  // --- Sign-out: the gate ends the shell cookie, and the tab goes straight to /auth/signed-out?end -> IdP logout.
  const copied = `__Host-erga=${b.cookie("__Host-erga", SHELL)!.value}`;
  const out = await b.go(`${ORIGIN}/auth/logout`, { method: "POST", headers: { origin: ORIGIN } });
  expect([out.status, out.headers.get("x-erga-gate")]).toEqual([200, null]);
  expect([b.cookie("__Host-erga", SHELL), b.cookie("__Host-vouch", SHELL)]).toEqual([undefined, undefined]);
  const signingOut = await out.text();
  const to = /"to":"([^"]+)"/.exec(signingOut)![1];
  expect(to).toBe("/auth/signed-out?end");
  b.trail.length = 0;
  await b.go(`${ORIGIN}${to}`);
  expect(b.trail).toEqual([`${SHELL}/auth/signed-out`, "idp.example.com/logout"]);
  expect(Object.fromEntries(outside.at(-1)!.searchParams)).toEqual({
    client_id: "client-1",
    post_logout_redirect_uri: `${ORIGIN}/auth/signed-out`,
  });
  // The organization sends her back to the page that says so, which needs no sign-in.
  const ended = await b.go(`${ORIGIN}/auth/signed-out`);
  expect([ended.status, b.trail.at(-1), (await ended.text()).includes("<h1>You signed out</h1>")]).toEqual([
    200,
    `${SHELL}/auth/signed-out`,
    true,
  ]);
  // Signed out: her list goes to the organization's sign-in again, which asks her which account this time; and
  // parent-fetch refuses access (401).
  const before = outside.length;
  await b.go(`${ORIGIN}/documents`);
  expect([outside.length, outside.at(-1)!.host, outside.at(-1)!.searchParams.get("prompt")]).toEqual([
    before + 1,
    "idp.example.com",
    "select_account",
  ]);
  expect((await gate(new Request(`${ORIGIN}/d/${docId}/files/index.html`, { headers: pfHeaders }))).status).toBe(401);
  // The agent's pasted token is not the browser's sign-in: it works until it ends or she revokes it.
  expect((await mcp(pasted)).status).toBe(200);

  // --- Sign-out ended every sign-in of hers. A copy of the cookie from before it is nobody's: the server refuses it.
  const ends = (r: Response) => r.headers.getSetCookie().map((c) => c.split("; ").slice(0, 3).join("; "));
  const ENDED = ["__Host-erga=; Path=/; Max-Age=0", "__Host-signin=; Path=/; Max-Age=0", "__Host-out=1; Path=/; Max-Age=2592000"];
  const stale = await gate(
    new Request(`${ORIGIN}/api/tools/whoami`, { method: "POST", headers: { ...JSON_POST, cookie: copied }, body: "{}" })
  );
  expect([stale.status, ends(stale), stale.headers.get("x-erga-gate")]).toEqual([401, [], null]);
  const stalePage = await gate(new Request(`${ORIGIN}/documents`, { headers: { cookie: copied, "sec-fetch-dest": "document" } }));
  expect([stalePage.status, ends(stalePage)]).toEqual([302, ENDED]);
  // Her phone still has the gate's cookies from before the sign-out: its next page goes to the organization's
  // sign-in (not around in a loop), and she signs in again there.
  const asked = outside.length;
  await phone.go(`${ORIGIN}/documents`);
  expect([outside.length, outside.at(-1)!.host, phone.cookie("__Host-erga", SHELL)]).toEqual([asked + 1, "idp.example.com", undefined]);
  const back2 = await phone.go(`${ORIGIN}/_edge/callback?code=ada&state=${outside.at(-1)!.searchParams.get("state")}`);
  expect([back2.status, phone.trail.at(-1)]).toEqual([200, `${SHELL}/documents`]);
});

let teams = 0;
/** A new server behind Cloudflare Access, whose team signs Ada's proof: `behind(jwt)` is Access in front, with that proof. */
async function behindAccess() {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"]
  );
  const jwks = { keys: [{ ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "k1" }] };
  // (A team of its own for each server: the gate keeps a team's keys for an hour.)
  const access = { team: `team-of-erga-${++teams}`, aud: "a1".repeat(32) };
  const certs = (async () => Response.json(jwks)) as unknown as typeof fetch;
  const s = await serverWith(ssoOf(JSON.stringify({ access }), "", certs));
  const proof = async (claims: object) => {
    const signed = `${b64({ alg: "RS256", kid: "k1" })}.${b64({ iss: `https://${access.team}.cloudflareaccess.com`, aud: [access.aud], exp: Math.floor(Date.now() / 1000) + 600, ...claims })}`;
    const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(signed));
    return `${signed}.${Buffer.from(sig).toString("base64url")}`;
  };
  const ada = await proof({ sub: "sub-ada", email: "ada@example.com", name: "Ada Lovelace" });
  // Access in front of the app's host: each request it lets through carries its proof; the paths that it lets through
  // with no sign-in (the gate's own list) carry none, and neither does the documents' site.
  const bypassed = (path: string) => ACCESS_OPEN.some((open) => path == open || path.startsWith(`${open}/`));
  const behind = (jwt: string | null) => (request: Request) => {
    const url = new URL(request.url);
    const headers = new Headers(request.headers);
    headers.delete("cf-access-jwt-assertion");
    if (jwt && url.host == SHELL && !bypassed(url.pathname)) headers.set("cf-access-jwt-assertion", jwt);
    return s.fetch(request.url, new Request(request, { headers }));
  };
  return { s, behind, proof, ada, access, pair };
}

test("the re-check: after its hours a page goes by the issuer and back with a new sign-in, and asks no account; the old sign-in's requests open nothing, and her agent's token stops until she is back", async () => {
  const { s, b, phone, outside } = await setUp();
  const HOUR = 3_600_000;
  const signIn = async (browser: typeof b) => {
    await browser.go(`${ORIGIN}/documents`);
    return browser.go(`${ORIGIN}/_edge/callback?code=ada&state=${outside.at(-1)!.searchParams.get("state")}`);
  };
  expect([(await signIn(b)).status, (await signIn(phone)).status]).toEqual([200, 200]);
  const whoami = (browser: typeof b) =>
    browser.go(`${ORIGIN}/api/tools/whoami`, { method: "POST", headers: JSON_POST, body: "{}", dest: "empty" });
  // Her agent's token, made in person.
  const made = await b.go(`${ORIGIN}/tokens/new`, {
    method: "POST",
    dest: "empty",
    headers: JSON_POST,
    body: JSON.stringify({ label: "Script", scope: "documents" }),
  });
  const agent = () =>
    s.fetch(`${ORIGIN}/api/tools/whoami`, {
      method: "POST",
      headers: { authorization: `Bearer ${made.headers.get("x-erga-token")}`, "content-type": "application/json" },
      body: "{}",
    });
  await s.dir.config.set({ login: "tester", admin: true }, "sign_in_recheck_hours", 8);
  expect([(await whoami(b)).status, (await agent()).status]).toEqual([200, 200]);
  setSystemTime(Date.now() + 9 * HOUR);
  try {
    // Her sign-in is 9 hours old: a request of it is nobody's, with no ask of the gate (its cookie stays).
    expect((await whoami(b)).status).toBe(401);
    // Her agent's token stops with it: her last sign-in is that old.
    expect((await agent()).status).toBe(401);
    expect(b.cookie("__Host-erga", SHELL)).toBeDefined();
    // Her page goes to the gate's sign-in and on to the issuer, which is not asked which account.
    const seen = outside.length;
    b.trail.length = 0;
    await b.go(`${ORIGIN}/documents?tab=mine`);
    expect(b.trail).toEqual([`${SHELL}/documents`, `${SHELL}/_edge/sign-in`, "idp.example.com/authorize"]);
    expect([outside.length - seen, outside.at(-1)!.searchParams.get("prompt")]).toEqual([1, null]);
    // The issuer still knows her: back, the same address opens, and her requests are hers again.
    b.trail.length = 0;
    const back = await b.go(`${ORIGIN}/_edge/callback?code=ada&state=${outside.at(-1)!.searchParams.get("state")}`);
    expect([back.status, b.trail]).toEqual([200, [`${SHELL}/_edge/callback`, `${SHELL}/documents`]]);
    expect((await whoami(b)).status).toBe(200);
    // And her agent's, with the same token.
    expect((await agent()).status).toBe(200);
    // Her phone, which the issuer does not sign in again: nothing opens there.
    expect((await whoami(phone)).status).toBe(401);
  } finally {
    setSystemTime();
  }
});

test("the gate inside, behind Cloudflare Access: Access's proof is the sign-in; the paths that Access lets through take the gate's own values", async () => {
  const { s, behind, proof, ada } = await behindAccess();
  const b = browser(behind(ada));
  // Her first page: no sign-in of the gate's own, and her account at once, from the address that Access gave.
  const list = await b.go(`${ORIGIN}/documents`);
  expect([list.status, b.trail]).toEqual([200, [`${SHELL}/documents`, `${SHELL}/auth/sign-in`, `${SHELL}/auth/sso`, `${SHELL}/documents`]]);
  expect((await s.dir.identities.find("sso", "sub-ada"))?.login).toBe("ada");
  expect([b.cookie("__Host-erga", SHELL), b.cookie("__Host-vouch", SHELL)]).toEqual([undefined, undefined]);
  // A document opens with parent-fetch (zero frame cookies, zero erga-pass).
  const html = await (await b.go(`${ORIGIN}/new`)).text();
  expect(html).not.toContain('name="erga-pass"');
  const frame = /<meta name="erga-pages" content="([^"]+)"/.exec(html)![1];
  const docId = /<meta name="erga-doc" content="([^"]+)"/.exec(html)![1];
  expect((await b.go(`${frame}index.html`, { frame: true })).status).toBe(200);
  const pfHeaders = { "x-erga-parent-fetch": "1", "x-erga-page": "1", "sec-fetch-site": "same-origin", "sec-fetch-dest": "empty" };
  expect((await b.go(`${ORIGIN}/d/${docId}/files/index.html`, { dest: "empty", headers: pfHeaders })).status).toBe(200);
  // With no proof, with a proof that the team did not sign, or for another application: nobody, and nothing of Erga.
  const other = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"]
  );
  const [head, body] = ada.split(".");
  const badSig = Buffer.from(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", other.privateKey, new TextEncoder().encode(`${head}.${body}`)));
  const whoami = (jwt: string | null) =>
    behind(jwt)(new Request(`${ORIGIN}/api/tools/whoami`, { method: "POST", headers: JSON_POST, body: "{}" }));
  expect((await whoami(ada)).status).toBe(200);
  for (const jwt of [null, `${head}.${body}.${badSig.toString("base64url")}`, await proof({ sub: "sub-ada", aud: ["b2".repeat(32)] })])
    expect((await whoami(jwt)).status).toBe(401);
  expect((await behind(null)(new Request(`${ORIGIN}/d/${docId}/files/index.html`, { headers: pfHeaders }))).status).toBe(401);
  // The deployer asks the server's health through its binding to the Worker, past Access and with no proof: the gate
  // lets that one address through, as nobody (the server in memory has no such route: its own 404).
  expect((await behind(null)(new Request(`${ORIGIN}/api/health`))).status).toBe(404);
  // Pasted API tokens are disabled behind Cloudflare Access: agents authenticate via Cloudflare Access Managed OAuth.
  const made = await b.go(`${ORIGIN}/tokens/new`, {
    method: "POST",
    dest: "empty",
    headers: JSON_POST,
    body: JSON.stringify({ label: "Script", scope: "documents" }),
  });
  expect(made.status).toBe(403);
  const agentJwt = await proof({ sub: "sub-ada", email: "ada@example.com", name: "Ada Lovelace", oauth: { client_id: "cf-client-1" } });
  const mcp = (jwt: string | null, bearer?: string) =>
    behind(jwt)(
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: {
          ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
          "content-type": "application/json",
          "user-agent": "erga-bridge/0.1.0",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "documents", arguments: { op: "whoami" } } }),
      })
    );
  const firstAgent = await mcp(agentJwt);
  expect(firstAgent.status).toBe(200);
  const firstPayload = JSON.parse(((await firstAgent.json()) as { result: { content: { text: string }[] } }).result.content[0].text);
  expect(firstPayload).toMatchObject({
    login: "ada",
    pastedTokens: false,
    token: { label: "Erga Bridge", scope: "documents" },
  });
  expect([(await mcp(null)).status, (await mcp(null, "a.forged.token")).status]).toEqual([401, 401]);
  // Revoking the Access agent's grant stops it immediately, and reusing the revoked client_id stays 401 (never recreated).
  const revoked = await b.go(`${ORIGIN}/api/tools/revoke`, {
    method: "POST",
    dest: "empty",
    headers: JSON_POST,
    body: JSON.stringify({ token: firstPayload.token.id }),
  });
  expect(revoked.status).toBe(200);
  expect((await mcp(agentJwt)).status).toBe(401);
  expect((await mcp(agentJwt)).status).toBe(401);
  // Sign-out: goes straight to /auth/signed-out?end -> /cdn-cgi/access/logout.
  const out = await b.go(`${ORIGIN}/auth/logout`, { method: "POST", headers: { origin: ORIGIN } });
  const to = /"to":"([^"]+)"/.exec(await out.text())![1];
  expect([out.status, b.cookie("__Host-vouch", SHELL), b.cookie("__Host-out", SHELL), to]).toEqual([
    200,
    undefined,
    undefined,
    "/auth/signed-out?end",
  ]);
  b.trail.length = 0;
  await b.go(`${ORIGIN}${to}`);
  expect(b.trail.slice(0, 2)).toEqual([`${SHELL}/auth/signed-out`, `${SHELL}/cdn-cgi/access/logout`]);
});

test("behind Cloudflare Access, a service-worker navigation opens /_home?edit with zero frame cookies", async () => {
  const { s, behind, ada } = await behindAccess();
  expect(await makeHome(s.platform)).toBe("made");
  const init = browser(behind(ada));
  await init.go(`${ORIGIN}/documents`);
  await s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin");

  const pfHeaders = { "x-erga-parent-fetch": "1", "x-erga-page": "1", "sec-fetch-site": "same-origin", "sec-fetch-dest": "empty" };
  for (const swHeaders of [
    { "sec-fetch-mode": "navigate" },
    { "sec-fetch-mode": "same-origin", accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" },
  ] as Record<string, string>[]) {
    const b = browser(behind(ada));
    const edit = await b.go(`${ORIGIN}/_home?edit`, { dest: "empty", headers: swHeaders });
    expect(edit.status).toBe(200);
    expect(b.cookie("__Host-vouch", SHELL)).toBeUndefined();
    const html = await edit.text();
    const pages = /<meta name="erga-pages" content="([^"]+)"/.exec(html)![1];
    const docId = /<meta name="erga-doc" content="([^"]+)"/.exec(html)![1];
    expect(pages).toMatch(new RegExp(`^https://[a-z0-9]{8}--home\\.${CONTENT}/_home/$`));
    expect((await b.go(`${pages}index.html`, { frame: true })).status).toBe(200);
    const pf = await b.go(`${ORIGIN}/d/${docId}/files/index.html`, { dest: "empty", headers: pfHeaders });
    expect(pf.status).toBe(200);
    expect(await pf.text()).toContain("erga-hello");
  }
});

test("behind Cloudflare Access, a custom domain's published site answers anyone, and no other host does", async () => {
  const { s, behind, ada } = await behindAccess();
  // The deploy's custom domain (`bun erga deploy <host> --domain <domain>`): Access is in front of the app's host only.
  s.platform.deploy.domains.push("site.example.com");
  // Ada, an admin, publishes a document there.
  await browser(behind(ada)).go(`${ORIGIN}/documents`);
  await s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin");
  const tool = async (name: string, args: object) =>
    (
      await behind(ada)(new Request(`${ORIGIN}/api/tools/${name}`, { method: "POST", headers: JSON_POST, body: JSON.stringify(args) }))
    ).json();
  const page = "<!doctype html><html><head><title>Alpha</title></head><body><h1>Alpha</h1></body></html>";
  const document = (await tool("create_document", { title: "Alpha", files: { "index.html": page, "about.html": page } })).result.id;
  await tool("set_publishing", { document, domain: "site.example.com" });
  expect((await tool("publish_document", { document })).result.publishing).toMatchObject({ state: "published", serving: true });
  // Nobody's request, with no proof: the site's pages as they are.
  const anyone = behind(null);
  for (const path of ["/", "/about"]) {
    const r = await anyone(new Request(`https://site.example.com${path}`));
    expect([r.status, await r.text()]).toEqual([200, expect.stringContaining("<h1>Alpha</h1>")]);
  }
  // Nothing at a host that the deploy did not name; the app's own host asks for a proof.
  expect((await anyone(new Request("https://other.example.com/"))).status).toBe(404);
  expect((await anyone(new Request(`${ORIGIN}/api/tools/whoami`, { method: "POST" }))).status).toBe(401);
});

test("the gate inside, on a new server: the setup page's link passes the organization's sign-in; the deployer's token goes to the deployer; one button makes the person the admin", async () => {
  const { s, b, gate, outside } = await setUp();
  const { directory, deployer } = await asNewServer(s, SHELL);
  const link = await setupUrl(SHELL, s.platform.secret);
  // The link, with no proof: the organization's sign-in first, and back to the link.
  await b.go(link);
  expect(outside.at(-1)!.origin + outside.at(-1)!.pathname).toBe(IDP.authorize);
  b.trail.length = 0;
  const page = await b.go(`${ORIGIN}/_edge/callback?code=ada&state=${outside.at(-1)!.searchParams.get("state")}`);
  expect([page.status, b.trail]).toEqual([200, [`${SHELL}/_edge/callback`, `${SHELL}/setup`, `${SHELL}/setup`]]);
  // The page has no provider's row: the gate signs people in. Its steps are the deployer's token and the admin's.
  let html = await page.text();
  expect(rowsOf(html)).toEqual(["deployer next open", "admin next"]);
  // The last step names her as the gate did, with one button: no sign-in is left to do.
  expect(html).toContain("You are signed in with your organization's sign-in, as <b>ada@example.com</b>.");
  expect(html).not.toContain('class="provider');
  // The deployer's token, behind the gate: a request with no proof gets nothing, and reaches no deployer.
  const post = (token: string) => `token=${token}`;
  expect((await gate(new Request(`${ORIGIN}/setup/deployer`, { method: "POST", headers: FORM_POST, body: post(TOKEN) }))).status).toBe(401);
  expect(deployer.asked).toEqual([]);
  // Hers goes straight to the deployer: its refusal is at the field, and its yes is the row's answer.
  const refused = await b.go(`${ORIGIN}/setup/deployer`, { method: "POST", headers: FORM_POST, body: post("w".repeat(40)) });
  html = await refused.text();
  expect([refused.status, rowsOf(html)]).toEqual([400, ["deployer next open", "admin next"]]);
  expect(html).toContain('<p class="problem" role="alert">The token can read another Worker (other).</p>');
  html = await (await b.go(`${ORIGIN}/setup/deployer`, { method: "POST", headers: FORM_POST, body: post(TOKEN) })).text();
  expect(rowsOf(html)).toEqual(["deployer done", "admin next open"]);
  expect(html).toContain("Ready (at <code>aaaaaaaaaaaa</code>)");
  expect(deployer.asked).toEqual(["w".repeat(40), TOKEN]);
  // The button: her account is new, so she names it, and comes back as the admin. The page is closed then.
  b.trail.length = 0;
  await b.go(`${ORIGIN}/setup/admin`, { method: "POST", headers: FORM_POST, body: "" });
  expect(b.trail).toEqual([`${SHELL}/setup/admin`, `${SHELL}/auth/sign-in`, `${SHELL}/auth/sso`, `${SHELL}/auth/username`]);
  b.trail.length = 0;
  await b.go(`${ORIGIN}/auth/username`, { method: "POST", headers: FORM_POST, body: "username=ada" });
  expect(b.trail.slice(0, 3)).toEqual([`${SHELL}/auth/username`, `${SHELL}/setup/admin`, `${SHELL}/`]);
  expect(await directory.users.isAdmin("ada")).toBe(true);
  expect((await b.go(`${ORIGIN}/setup`)).status).toBe(410);
});

test("behind Cloudflare Access, on a new server: Access's proof opens the setup page's link, and the same steps make the admin", async () => {
  const { s, behind, ada } = await behindAccess();
  const { directory, deployer } = await asNewServer(s, SHELL);
  const link = await setupUrl(SHELL, s.platform.secret);
  // With no proof (Access let nobody through): no page, whatever the link.
  expect((await behind(null)(new Request(link, { headers: { "sec-fetch-dest": "document" } }))).status).toBe(401);
  // With Access's proof: the page at once, with no sign-in of the gate's own, and her address as Access gave it.
  const b = browser(behind(ada));
  const page = await b.go(link);
  expect([page.status, b.trail]).toEqual([200, [`${SHELL}/setup`, `${SHELL}/setup`]]);
  let html = await page.text();
  expect(rowsOf(html)).toEqual(["deployer next open", "admin next"]);
  expect(html).toContain("You are signed in with your organization's sign-in, as <b>ada@example.com</b>.");
  // The token and the button, as with an issuer: her account is new, so she names it, and comes back as the admin.
  html = await (await b.go(`${ORIGIN}/setup/deployer`, { method: "POST", headers: FORM_POST, body: `token=${TOKEN}` })).text();
  expect([rowsOf(html), deployer.asked]).toEqual([["deployer done", "admin next open"], [TOKEN]]);
  b.trail.length = 0;
  await b.go(`${ORIGIN}/setup/admin`, { method: "POST", headers: FORM_POST, body: "" });
  expect(b.trail).toEqual([`${SHELL}/setup/admin`, `${SHELL}/auth/sign-in`, `${SHELL}/auth/sso`, `${SHELL}/auth/username`]);
  b.trail.length = 0;
  await b.go(`${ORIGIN}/auth/username`, { method: "POST", headers: FORM_POST, body: "username=ada" });
  expect(b.trail.slice(0, 3)).toEqual([`${SHELL}/auth/username`, `${SHELL}/setup/admin`, `${SHELL}/`]);
  expect(await directory.users.isAdmin("ada")).toBe(true);
  expect((await b.go(`${ORIGIN}/setup`)).status).toBe(410);
});

test("EXTERNAL_AGENTS switch (off | bridge | oauth) is enforced across Worker gate and server routes", async () => {
  expect([parseAgentMode(undefined), parseAgentMode(""), parseAgentMode("off"), parseAgentMode("bridge"), parseAgentMode("oauth")]).toEqual(
    ["oauth", "oauth", "off", "bridge", "oauth"]
  );
  expect(() => parseAgentMode("invalid")).toThrow("EXTERNAL_AGENTS");

  const s = app();
  await s.dir.setAnyoneSignIn({ login: "tester", admin: true }, true);
  await s.dir.config.set({ login: "tester", admin: true }, "usernames", "email");
  s.platform.deploy.app = SHELL;
  (s.platform as { signIn: unknown }).signIn = {
    mode: "gate",
    at: "inside",
    sso: ssoOf(JSON.stringify({ oidc: IDP }), "idp-secret", (async () =>
      Response.json({
        id_token: `${b64({ alg: "RS256" })}.${b64({
          iss: ISSUER,
          aud: IDP.client,
          exp: Date.now() / 1000 + 300,
          sub: "sub-ada",
          email: "ada@example.com",
          email_verified: true,
          name: "Ada Lovelace",
        })}.sig`,
      })) as unknown as typeof fetch),
    devLogin: null,
    encryptionKey: "local:secret",
  };
  const b = browser((request) => {
    const url = new URL(request.url);
    if (url.origin == ISSUER) {
      const back = new URL(url.searchParams.get("redirect_uri")!);
      back.searchParams.set("state", url.searchParams.get("state")!);
      back.searchParams.set("code", "ok");
      return Promise.resolve(new Response(null, { status: 302, headers: { location: back.href } }));
    }
    return s.fetch(request.url, request);
  });
  expect((await b.go(`${ORIGIN}/documents`)).status).toBe(200);

  // Start in bridge mode: OAuth AS is on for loopback + /oauth/device/done, hosted connectors' callbacks are 400,
  // removed RFC 8628 device endpoints are 404, and pasted tokens still work.
  s.platform.agents = "bridge";
  const bridgeMeta = await b.go(`${ORIGIN}/.well-known/oauth-authorization-server`, { dest: "empty" });
  expect(bridgeMeta.status).toBe(200);
  expect((await bridgeMeta.json()).device_authorization_endpoint).toBeUndefined();
  expect(
    (
      await s.fetch(`${ORIGIN}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_name: "Erga Bridge", redirect_uris: ["http://127.0.0.1:4321/callback"] }),
      })
    ).status
  ).toBe(201);
  expect(
    (
      await s.fetch(`${ORIGIN}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] }),
      })
    ).status
  ).toBe(400);
  const bridgeAuthQ = new URLSearchParams({
    response_type: "code",
    client_id: "Erga-Bridge.a1b2c3",
    redirect_uri: "http://127.0.0.1:4321/callback",
    code_challenge: "a".repeat(43),
    code_challenge_method: "S256",
    state: "st1",
  });
  expect((await b.go(`${ORIGIN}/oauth/authorize?${bridgeAuthQ}`, { dest: "document" })).status).toBe(200);
  bridgeAuthQ.set("redirect_uri", "https://claude.ai/api/mcp/auth_callback");
  expect((await b.go(`${ORIGIN}/oauth/authorize?${bridgeAuthQ}`, { dest: "document" })).status).toBe(400);
  // Removed RFC 8628 device endpoints are gone (404 when signed in, 401 anonymously behind SSO); /oauth/device/done stays for SSH PKCE paste.
  expect((await b.go(`${ORIGIN}/oauth/device`, { dest: "document" })).status).toBe(404);
  expect((await b.go(`${ORIGIN}/oauth/device/done?code=abc&state=st`, { dest: "document" })).status).toBe(200);
  expect(
    (
      await s.fetch(`${ORIGIN}/oauth/device_authorization`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_id: "c1", code_challenge: "a".repeat(43), code_challenge_method: "S256" }),
      })
    ).status
  ).toBe(401);
  expect(
    (
      await b.go(`${ORIGIN}/oauth/device_authorization`, {
        method: "POST",
        dest: "empty",
        headers: JSON_POST,
        body: JSON.stringify({ client_id: "c1", code_challenge: "a".repeat(43), code_challenge_method: "S256" }),
      })
    ).status
  ).toBe(404);
  const made = await b.go(`${ORIGIN}/tokens/new`, {
    method: "POST",
    dest: "empty",
    headers: JSON_POST,
    body: JSON.stringify({ label: "Bridge", scope: "documents" }),
  });
  expect(made.status).toBe(200);
  const tok = made.headers.get("x-erga-token")!;
  expect(tok).toStartWith("a.");
  const whoBridge = await s.fetch(`${ORIGIN}/api/tools/whoami`, {
    method: "POST",
    headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" },
    body: "{}",
  });
  expect(whoBridge.status).toBe(200);

  // Switch to off: existing valid Bearer token is rejected 401 at the gate, /mcp and /tokens/new return 404,
  // and whoami (as signed-in browser human) reports pastedTokens: false.
  s.platform.agents = "off";
  const whoOff = await s.fetch(`${ORIGIN}/api/tools/whoami`, {
    method: "POST",
    headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" },
    body: "{}",
  });
  expect(whoOff.status).toBe(401);
  expect((await b.go(`${ORIGIN}/mcp`, { method: "POST", dest: "empty", headers: JSON_POST, body: "{}" })).status).toBe(404);
  expect((await b.go(`${ORIGIN}/tokens/new`, { method: "POST", dest: "empty", headers: JSON_POST, body: "{}" })).status).toBe(404);
  const me = await b.go(`${ORIGIN}/api/tools/whoami`, { method: "POST", dest: "empty", headers: JSON_POST, body: "{}" });
  expect(((await me.json()) as { result: { pastedTokens: boolean } }).result.pastedTokens).toBe(false);
});

test("behind Cloudflare Access, another browser of a person who signed out goes by Access's own sign-out and back, and Access's new proof opens the app", async () => {
  const { s, behind, proof } = await behindAccess();
  const claims = { sub: "sub-ada", email: "ada@example.com", name: "Ada Lovelace" };
  const old = await proof({ ...claims, iat: Math.floor(Date.now() / 1000) - 5 });
  const b = browser(behind(old));
  expect((await b.go(`${ORIGIN}/documents`)).status).toBe(200);
  await s.dir.users.endSessions("ada", Date.now());
  // The proof that Access gave before: its request is refused, and its page goes to Access's sign-out, which comes
  // back to the same address. No loop: Erga sends it nowhere that the same proof would open.
  const whoami = (jwt: string) =>
    behind(jwt)(new Request(`${ORIGIN}/api/tools/whoami`, { method: "POST", headers: JSON_POST, body: "{}" }));
  expect((await whoami(old)).status).toBe(401);
  const page = await behind(old)(new Request(`${ORIGIN}/documents?tab=mine`, { headers: { "sec-fetch-dest": "document" } }));
  expect([page.status, page.headers.get("location"), page.headers.get("cache-control")]).toEqual([
    302,
    `/cdn-cgi/access/logout?returnTo=${encodeURIComponent(`${ORIGIN}/documents?tab=mine`)}`,
    "no-store",
  ]);
  // Access signs her in again (she still may): its new proof opens the app, with no admin's step.
  const fresh = await proof({ ...claims, iat: Math.floor(Date.now() / 1000) + 1 });
  expect((await whoami(fresh)).status).toBe(200);
  const b2 = browser(behind(fresh));
  expect([(await b2.go(`${ORIGIN}/documents`)).status, b2.trail]).toEqual([200, [`${SHELL}/documents`]]);
});

test("the gate inside, with an issuer and the re-check on: the callback keeps the sign-in's refresh token, and an agent of a person who is away goes on", async () => {
  const asked: string[] = [];
  const issuer = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const sent = new URLSearchParams(String(init?.body));
    if (String(input) != IDP.token) return new Response("{}", { status: 400 });
    if (sent.get("grant_type") == "refresh_token") {
      asked.push(sent.get("refresh_token") ?? "");
      return Response.json({ access_token: "at" });
    }
    const claims = {
      iss: ISSUER,
      aud: "client-1",
      exp: Date.now() / 1000 + 300,
      sub: "sub-ada",
      email: "ada@example.com",
      email_verified: true,
    };
    return Response.json({ id_token: `${b64({ alg: "RS256" })}.${b64(claims)}.sig`, refresh_token: "rt-ada" });
  }) as typeof fetch;
  const s = await serverWith(ssoOf(JSON.stringify({ oidc: IDP }), "idp-secret", issuer));
  await s.dir.config.set({ login: "tester", admin: true }, "sign_in_recheck_hours", 8);
  const outside: URL[] = [];
  const net = async (request: Request) => {
    const url = new URL(request.url);
    if (url.host != "idp.example.com") return s.fetch(request.url, request);
    outside.push(url);
    return new Response("outside");
  };
  const signIn = async () => {
    const b = browser(net);
    await b.go(`${ORIGIN}/documents`);
    return b.go(`${ORIGIN}/_edge/callback?code=ada&state=${outside.at(-1)!.searchParams.get("state")}`);
  };
  const kept = async () =>
    (await s.sql.all<{ refresh: string | null }>("SELECT refresh FROM sign_in_tokens WHERE provider = 'sso' AND subject = 'sub-ada'"))[0]
      ?.refresh;
  // Her first sign-in makes her account, after the callback: its token is kept already, encrypted.
  expect((await signIn()).status).toBe(200);
  expect(await kept()).toBeTruthy();
  expect(await kept()).not.toContain("rt-ada");
  // Four days later she has loaded no page: her agent's connection asks the issuer, with her token, and goes on.
  const grant = await s.platform.grants.make({ login: "ada", provider: "sso", subject: "sub-ada" }, "Claude Code", { scope: "documents" });
  try {
    setSystemTime(new Date(Date.now() + 100 * 3_600_000));
    expect([await s.platform.grants.live("ada", grant.id), asked]).toEqual([true, ["rt-ada"]]);
  } finally {
    setSystemTime();
  }
});
