// A gate in front of the server (server/identity/mode.ts, the mode "gate", at the front; on AWS: gate/mounts/
// cloudfront.ts): the whole app in memory, as its Worker runs with GATE_KEY set. The server runs no gate of its own: a request counts only with the key that the
// gate sends, the caller is who the gate names, and the server's answers ask the gate for what only the gate does
// (a code, a token, sign-out). The gate itself is tested in tests/gate-*.test.ts.

import { expect, test } from "bun:test";
import { ASK, type Caller, FRONT } from "../../../gate/core.ts";
import { HttpServerResponse } from "effect/http";
import { toWeb } from "../../../server/http.ts";
import { forwarded } from "../../../server/documents/index.ts";
import { asking, callerOf } from "../../../server/identity/caller";
import { authOps, gated, signInChoices, signInOf } from "../../../server/identity/index.ts";
import { setupUrl } from "../../../server/identity/setup-link.ts";
import { calling, server as app } from "../../helpers/app";
import { browser } from "../../helpers/gate.ts";
import { asNewServer, rowsOf, TOKEN } from "../../helpers/new-server.ts";

const KEY = "front-gate-key-".repeat(3);
const ORIGIN = "https://erga.example";
const person = (sub: string, email: string, name = "", i = Date.now()): Caller => ({
  kind: "person",
  p: "corp-oidc",
  sub,
  email,
  name,
  i,
  e: Math.floor(i / 1000) + 3600,
});
const ADA = person("sub-ada", "ada@example.com", "Ada Lovelace");

/**
 * A server whose deploy says a gate is in front, where anyone the gate lets through may make an account (Anyone's
 * level: the organization's sign-in is the wall); `ask` is a request as the gate sends it on: with the key and
 * the caller.
 */
async function front() {
  const s = app({ providers: ["sso"] });
  const admin = { login: "tester", admin: true };
  await s.dir.setAnyone(admin, "write");
  (s.platform as { signIn: unknown }).signIn = { mode: "gate", at: "front", key: KEY, devLogin: null, encryptionKey: "local:secret" };
  const ask = (path: string, caller: Caller, init: RequestInit = {}) =>
    s.fetch(ORIGIN + path, {
      redirect: "manual",
      ...init,
      headers: { [FRONT]: KEY, ...calling(caller), ...(init.headers as Record<string, string>) },
    });
  /** The cookies an answer set, as a browser sends them back. */
  const cookiesOf = (r: Response) =>
    r.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
  return { s, ask, cookiesOf };
}

test("a request counts only with the gate's key: without it, nothing, whoever its header names", async () => {
  const { s, ask } = await front();
  const admin: Caller = { kind: "person", p: "dev", sub: "tester", email: "", name: "tester", i: Date.now(), e: Date.now() / 1000 + 3600 };
  for (const headers of [{}, { [FRONT]: "" }, { [FRONT]: KEY.slice(0, -1) }, { [FRONT]: `${KEY}x` }, { [FRONT]: KEY.toUpperCase() }]) {
    const r = await s.fetch(`${ORIGIN}/documents`, { headers: { ...calling(admin), ...headers } as Record<string, string> });
    expect([r.status, await r.text()]).toEqual([403, ""]);
  }
  // A key that is too short to be a secret is no key: the server answers nobody.
  (s.platform.signIn as { key: string }).key = "short";
  expect((await s.fetch(`${ORIGIN}/documents`, { headers: { [FRONT]: "short", ...calling(ADA) } })).status).toBe(403);
  (s.platform.signIn as { key: string }).key = KEY;
  // With the key, the caller is who the gate names: nobody is nobody (no dev login here), and local development's
  // issuer names nobody on a server behind a gate.
  expect((await ask("/documents", { kind: "none" })).headers.get("location")).toBe("/auth/sign-in?next=%2Fdocuments");
  expect((await ask("/documents", admin)).headers.get("location")).toBe("/auth/sign-in?next=%2Fdocuments");
});

test("a gate in front, on a new server (AWS): the setup page names the person as the gate did, has no step for a deployer's token, and one button makes them the admin", async () => {
  const { s } = await front();
  const { directory } = await asNewServer(s, "erga.example");
  // On AWS the deployer is a Lambda function with a role of its own: the server binds none, and takes no token.
  s.platform.deploy.deployer = null;
  // Ada's browser, behind the gate: each request comes on with the gate's key, and with her as the caller.
  const b = browser((request) => {
    const headers = new Headers(request.headers);
    headers.set(FRONT, KEY);
    for (const [name, value] of Object.entries(calling(ADA))) headers.set(name, value);
    return s.fetch(request.url, new Request(request, { headers }));
  });
  const form = { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" };
  const page = await b.go(await setupUrl("erga.example", s.platform.secret));
  expect([page.status, b.trail]).toEqual([200, ["erga.example/setup", "erga.example/setup"]]);
  const html = await page.text();
  expect(rowsOf(html)).toEqual(["admin next open"]);
  expect(html).toContain("You are signed in with your organization's sign-in, as <b>ada@example.com</b>.");
  expect(html).not.toContain('class="provider');
  // A token for a deployer has no place here.
  const token = await b.go(`${ORIGIN}/setup/deployer`, { method: "POST", headers: form, body: `token=${TOKEN}` });
  expect(rowsOf(await token.text())).toEqual(["admin next open"]);
  // The button: her account is new, so she names it, and comes back as the admin. The page is closed then.
  b.trail.length = 0;
  await b.go(`${ORIGIN}/setup/admin`, { method: "POST", headers: form, body: "" });
  expect(b.trail).toEqual(["erga.example/setup/admin", "erga.example/auth/sign-in", "erga.example/auth/sso", "erga.example/auth/username"]);
  b.trail.length = 0;
  await b.go(`${ORIGIN}/auth/username`, { method: "POST", headers: form, body: "username=ada" });
  expect(b.trail.slice(0, 3)).toEqual(["erga.example/auth/username", "erga.example/setup/admin", "erga.example/"]);
  expect(await directory.users.isAdmin("ada")).toBe(true);
  expect((await b.go(`${ORIGIN}/setup`)).status).toBe(410);
});

test("the gate's key ends at the check: the app never hears it, nor does a document's host after the app", async () => {
  const { s } = await front();
  const heard: Request[] = [];
  const asked = new Request(`${ORIGIN}/ada/notes/api/room`, { headers: { [FRONT]: KEY, ...calling(ADA), "x-other": "kept" } });
  const answer = await gated(s.platform, asked, async (request) => {
    heard.push(request);
    return new Response("the app's");
  });
  expect([await answer.text(), heard.length]).toEqual(["the app's", 1]);
  expect([heard[0].headers.get(FRONT), heard[0].headers.get("x-other"), heard[0].url]).toEqual([null, "kept", asked.url]);
  expect(callerOf(heard[0])).toMatchObject({ kind: "person", sub: "sub-ada" });
  // The app copies a request's headers on to a document's host: the key is not among them.
  expect(forwarded(heard[0], new URL(asked.url), "/api/room", null).headers.get(FRONT)).toBeNull();
});

test("the mode is the deploy's: a gate in front (GATE_KEY), the gate inside (SSO), or anyone; values that name no sign-in do not come up", () => {
  const none = { clientId: "", secret: "" };
  const values = {
    gate: "",
    sso: "",
    ssoSecret: "",
    oidc: "",
    oidcSecret: "",
    proxy: "",
    apps: { github: none, google: none },
    origins: { github: null, google: null },
  };
  expect(signInOf(values).mode).toBe("oauth");
  expect(signInOf({ ...values, gate: KEY })).toEqual({ mode: "gate", at: "front", key: KEY });
  // The gate inside the Worker: Cloudflare Access in front, or an issuer with its client's secret.
  const access = JSON.stringify({ access: { team: "acme", aud: "f".repeat(64) } });
  expect(signInOf({ ...values, sso: access })).toMatchObject({ mode: "gate", at: "inside", sso: { idp: "access" } });
  const oidc = JSON.stringify({
    oidc: { issuer: "https://idp.example.com", authorize: "https://idp.example.com/a", token: "https://idp.example.com/t", client: "c" },
  });
  expect(signInOf({ ...values, sso: oidc, ssoSecret: "s" })).toMatchObject({
    mode: "gate",
    at: "inside",
    sso: { idp: { sso: { client: "c" } } },
  });
  const oidcCustomLogout = JSON.stringify({
    oidc: { ...JSON.parse(oidc).oidc, end: "https://idp.example.com/logout", logoutParam: "logout_uri" },
  });
  expect(signInOf({ ...values, sso: oidcCustomLogout, ssoSecret: "s" })).toMatchObject({
    mode: "gate",
    at: "inside",
    sso: { idp: { sso: { client: "c", end: "https://idp.example.com/logout", logoutParam: "logout_uri" } } },
  });
  for (const bad of ["client_id", "a&b=c", "", 42]) {
    const ssoBad = JSON.stringify({ oidc: { ...JSON.parse(oidc).oidc, logoutParam: bad } });
    expect(() => signInOf({ ...values, sso: ssoBad, ssoSecret: "s" })).toThrow("logoutParam");
  }
  // A setting that names no sign-in, an issuer with no secret, or both places at once: the server does not come up.
  // It never comes up as one where anyone may come in.
  expect(() => signInOf({ ...values, sso: oidc })).toThrow("SSO_CLIENT_SECRET");
  expect(() => signInOf({ ...values, sso: "{}" })).toThrow("SSO must be");
  expect(() => signInOf({ ...values, sso: access, gate: KEY })).toThrow("one of them");
  // An issuer beside GitHub and Google (OIDC_PROVIDER): only where anyone may come in, with its secret and a label.
  const beside = JSON.stringify({ label: "Test issuer", oidc: JSON.parse(oidc).oidc });
  expect(signInOf(values)).toMatchObject({ mode: "oauth", issuer: null });
  expect(signInOf({ ...values, oidc: beside, oidcSecret: "s" })).toMatchObject({
    mode: "oauth",
    issuer: { label: "Test issuer", idp: { oidc: { client: "c" } } },
  });
  expect(() => signInOf({ ...values, oidc: beside })).toThrow("OIDC_CLIENT_SECRET");
  expect(() => signInOf({ ...values, oidc: JSON.stringify({ oidc: JSON.parse(oidc).oidc }), oidcSecret: "s" })).toThrow('"label"');
  expect(() => signInOf({ ...values, oidc: beside, oidcSecret: "s", sso: oidc, ssoSecret: "s" })).toThrow("takes none");
});

test("a first sign-in: the gate signed them in, and the account comes with a username; then every request is theirs", async () => {
  const { s, ask, cookiesOf } = await front();
  // One way to sign in here, the organization's: the server shows no providers and keeps no OAuth app.
  expect(await signInChoices(s.platform)).toEqual([{ id: "sso", label: "your organization's sign-in" }]);
  expect(await authOps(s.platform, ORIGIN).status({ login: "tester", admin: true })).toEqual({ mode: "gate" });
  // No account yet: her documents ask her to sign in, and the sign-in is the gate's already: on to the username step.
  expect((await ask("/documents", ADA)).headers.get("location")).toBe("/auth/sign-in?next=%2Fdocuments");
  expect((await ask("/auth/sign-in?next=%2Fdocuments", ADA)).headers.get("location")).toBe("/auth/sso?next=%2Fdocuments");
  const step = await ask("/auth/sso?next=%2Fdocuments", ADA);
  expect(step.headers.get("location")).toBe("/auth/username");
  const cookie = cookiesOf(step);
  const page = await (await ask("/auth/username", ADA, { headers: { Cookie: cookie } })).text();
  expect(page).toContain("You signed in with <b>ada@example.com</b>");
  // Another person with her cookie waits for no account of hers.
  expect((await ask("/auth/username", person("sub-eve", "eve@example.com"), { headers: { Cookie: cookie } })).status).toBe(400);
  const made = await ask("/auth/username", ADA, {
    method: "POST",
    headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
    body: "username=ada",
  });
  expect(made.headers.get("location")).toBe("/documents");
  expect((await ask("/documents", ADA)).status).toBe(200);
  // Her account is by the sign-in's subject, under the organization's sign-in: another address, the same person.
  expect((await s.dir.identities.find("sso", "sub-ada"))?.login).toBe("ada");
  expect((await ask("/documents", person("sub-ada", "ada@new.example.com"))).status).toBe(200);
  expect((await ask("/documents", person("sub-other", "ada@example.com"))).status).toBe(302);
});

test("with usernames from email addresses, the first sign-in makes the account at once", async () => {
  const { s, ask, cookiesOf } = await front();
  await s.dir.config.set({ login: "tester", admin: true }, "usernames", "email");
  expect((await ask("/auth/sso?next=%2Fnew", ADA)).headers.get("location")).toBe("/new");
  expect((await s.dir.identities.find("sso", "sub-ada"))?.login).toBe("ada");
  // A sign-in that gives no address has no name to take: the username step.
  expect((await ask("/auth/sso", person("sub-anon", ""))).headers.get("location")).toBe("/auth/username");
  // The organization has a second email domain, with the same prefix: never a second ada. Its person chooses.
  const other = person("sub-ada-2", "ada@example.net");
  const step = await ask("/auth/sso", other);
  expect(step.headers.get("location")).toBe("/auth/username");
  const page = await (await ask("/auth/username", other, { headers: { Cookie: cookiesOf(step) } })).text();
  expect(page).toContain('id="username-hint">The Erga account <b>ada</b> is already taken.</p>');
  expect(page).toContain('name="username" value="ada2"');
});

test("the server asks the gate: sign-out, a token to paste, and MCP's code, each in the answer's header", async () => {
  const { s, ask } = await front();
  await s.dir.config.set({ login: "tester", admin: true }, "usernames", "email");
  await ask("/auth/sso", ADA);
  // A token to paste: the grant is the server's, the token is the gate's to sign, for the person it named.
  const made = await ask("/tokens/new", ADA, {
    method: "POST",
    headers: { Origin: ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify({ label: "Script", scope: "documents" }),
  });
  const { info } = (await made.json()) as { info: { id: string; expires: number } };
  expect(made.headers.get(ASK)).toBe(`token ${info.id} ${Math.floor(info.expires / 1000)}`);
  // Each answer that asks the gate is for this one request: no cache keeps it, to give its ask to another browser.
  const kept = (answer: Response) => answer.headers.get("cache-control");
  expect(kept(made)).toBe("no-store");
  // The token names her as the gate does (its issuer, not the server's name for it), and the grant: the agent is hers.
  const agent: Caller = { kind: "agent", p: "corp-oidc", sub: "sub-ada", g: info.id };
  const me = await ask("/api/tools/whoami", agent, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  expect(((await me.json()) as { result: { login: string } }).result.login).toBe("ada");
  expect((await ask("/api/tools/whoami", { ...agent, sub: "sub-eve" }, { method: "POST", body: "{}" })).status).toBe(401);
  // What is a person's own, in a browser, is not her agent's: the panel refuses it, and the Document LLM API takes it for
  // nobody. The server knows the agent by the caller alone (no token reaches it: the gate keeps it).
  const panel = await ask("/api/agent", agent);
  expect([panel.status, await panel.json()]).toEqual([403, { error: "Sign in as yourself to talk to your agent." }]);
  const model = await ask("/api/llm?document=none", agent);
  expect([model.status, await model.json()]).toEqual([200, expect.objectContaining({ on: false, signedIn: false })]);
  // MCP's approval: the answer asks for a code for the new grant, or says the person denied.
  const at = (state: string) =>
    `/oauth/authorize?response_type=code&client_id=app&redirect_uri=http%3A%2F%2Flocalhost%3A1%2Fcb&code_challenge=x&code_challenge_method=S256&state=${state}`;
  const post = (answer: string) =>
    ask(at(answer), ADA, {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
      body: `answer=${answer}`,
    });
  const [approved, denied] = [await post("approve"), await post("deny")];
  expect([approved.headers.get(ASK), kept(approved)]).toEqual([expect.stringMatching(/^code [a-z0-9]{16}$/), "no-store"]);
  expect([denied.headers.get(ASK), kept(denied)]).toEqual(["deny", "no-store"]);
  // Sign-out: the answer asks the gate to end its cookies, and every sign-in of hers made until now is nobody's.
  const out = await ask("/auth/logout", ADA, { method: "POST", headers: { Origin: ORIGIN } });
  expect([out.status, out.headers.get(ASK), kept(out)]).toEqual([200, "out", "no-store"]);
  // Sign-out goes straight to /auth/signed-out?end (no cross-site pages hand-off cookies to clear).
  expect(/"to":"([^"]+)"/.exec(await out.text())![1]).toBe("/auth/signed-out?end");
  // In open/dev mode Erga's /auth/signed-out serves the page directly (behind a gate, the gate handles /auth/signed-out?end itself).
  const NOBODY: Caller = { kind: "none" };
  const onTheWay = await ask("/auth/signed-out?end", NOBODY);
  expect([onTheWay.status, onTheWay.headers.get(ASK), kept(onTheWay)]).toEqual([200, null, "no-store"]);
  const ended = await ask("/auth/signed-out", NOBODY);
  expect([ended.status, ended.headers.get(ASK), kept(ended)]).toEqual([200, null, "no-store"]);
  const said = await ended.text();
  expect(said).toContain("<h1>You signed out</h1>");
  expect(said).toContain('<a href="/">Sign in again</a>');
  // (Its look is its own: where only members come in, the gate gives nobody the app's stylesheet or its typeface.)
  expect(said).not.toMatch(/<link|url\(/);
  // Someone who is signed in did not sign out: on to the app.
  const later2 = person("sub-ada", "ada@example.com", "Ada", Date.now() + 1);
  const there = await ask("/auth/signed-out", later2);
  expect([there.status, there.headers.get("location"), there.headers.get(ASK)]).toEqual([302, "/", null]);
  // The server asks the gate to end the cookies of a sign-in from before it (another browser of hers, a copy).
  const old = await ask("/documents", ADA);
  expect([old.status, old.headers.get(ASK), kept(old)]).toEqual([302, "out", "no-store"]);
  // Whatever the route said of its answer: one that a shared cache would keep for the next browser, too.
  const shared = HttpServerResponse.text("a file", { headers: { "Cache-Control": "public, max-age=31536000, immutable" } });
  expect(toWeb(asking(shared, "out")).headers.get("cache-control")).toBe("no-store");
  const later = person("sub-ada", "ada@example.com", "Ada", Date.now() + 1);
  expect((await ask("/documents", later)).status).toBe(200);
});

test("sign-out behind Cloudflare Access: goes straight to signed-out?end where the gate sends to Access sign-out", async () => {
  const { s, ask } = await front();
  await s.dir.config.set({ login: "tester", admin: true }, "usernames", "email");
  // Access's proof names her on each request: the gate says so in the caller (gate/core.ts: the issuer "access").
  const ada = { ...person("sub-ada", "ada@example.com", "Ada Lovelace"), p: "access" } as Caller;
  await ask("/auth/sso", ada);
  const out = await ask("/auth/logout", ada, { method: "POST", headers: { Origin: ORIGIN } });
  // First the answer asks the gate to end its cookies.
  expect([out.status, out.headers.get(ASK)]).toEqual([200, "out"]);
  const page = await out.text();
  const config = JSON.parse(/\{"to":[^<]*?\}/.exec(page)![0]) as { to: string };
  expect(config.to).toBe("/auth/signed-out?end");
});

test("with a custom domain, the sign-out's tab goes by the domain's sign-out, and from the last one to signed-out?end", async () => {
  const { s, ask } = await front();
  Object.assign(s.platform.deploy, { domains: ["site.test"], app: "erga.example" });
  await ask("/auth/sso", ADA);
  const out = await ask("/auth/logout", ADA, { method: "POST", headers: { Origin: ORIGIN } });
  expect(/"to":"([^"]+)"/.exec(await out.text())![1]).toBe("https://site.test/_erga/sign-out");
  // The domain's own cookie ends, and the tab goes on to /auth/signed-out?end (not to an app page that re-authenticates).
  const hop = await s.fetch("https://site.test/_erga/sign-out", {
    redirect: "manual",
    headers: { [FRONT]: KEY, ...calling({ kind: "none" }) },
  });
  expect([hop.status, hop.headers.get("location")]).toEqual([302, "https://erga.example/auth/signed-out?end"]);
});

test("behind single sign-on the sign-in decides who is in: whoever it lets through joins, with view or edit as the admin chose, and no level refuses them", async () => {
  const { s, ask } = await front();
  const admin = { login: "tester", admin: true };
  await s.dir.config.set(admin, "usernames", "email");
  // A level from before the server had single sign-on, which let nobody in: it reads as view only.
  await s.dir.config.set(admin, "anyone_access", "none");
  const BOB = person("sub-bob", "bob@example.com", "Bob");
  expect((await ask("/auth/sso?next=%2Fdocuments", ADA)).headers.get("location")).toBe("/documents");
  await s.dir.users.setRole(admin, "ada", "admin");
  // Bob, whom nobody added: no "Ask an admin to add you" page. He is in, and views.
  const joined = await ask("/auth/sso?next=%2Fdocuments", BOB);
  expect([joined.status, joined.headers.get("location")]).toEqual([302, "/documents"]);
  expect((await ask("/documents", BOB)).status).toBe(200);
  const refused = await ask("/new", BOB);
  expect(refused.status).toBe(403);
  expect(await refused.text()).toContain("<title>You can&#39;t make documents here · Erga</title>");
  // The Access page: what everyone who signs in may do, view or edit. No "No access", no "Can view public documents".
  const row = (html: string) => /<li class="setting" data-live="setting:anyone_access"[\s\S]*?<\/li>/.exec(html)![0];
  const options = (html: string) => [...row(html).matchAll(/<option value="(\w+)"( selected)?>([^<]+)</g)].map((m) => [m[1], !!m[2], m[3]]);
  const page = await (await ask("/admin/access", ADA)).text();
  expect(row(page)).toContain('for="anyone-access" title="anyone_access">Everyone who signs in</label>');
  expect(options(page)).toEqual([
    ["read", true, "Can view documents shared with them"],
    ["write", false, "Can create and edit documents"],
  ]);
  // The levels that let nobody in are refused, with the reason, on the page's own call; write saves.
  const set = async (level: string) => {
    const r = await ask("/api/tools/set_access", ADA, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ action: "anyone", level }),
    });
    return [r.status, (await r.json()) as { error?: string; result?: { anyone: string; before: string } }] as const;
  };
  for (const level of ["none", "public"]) {
    const [status, said] = await set(level);
    expect(status).toBe(403);
    expect(said.error).toBe(
      "With single sign-on, the sign-in decides who is in. The level of everyone who signs in is read (Can view documents shared with them) or write (Can create and edit documents)."
    );
  }
  expect(await set("write")).toEqual([
    200,
    expect.objectContaining({ result: expect.objectContaining({ anyone: "write", before: "read" }) }),
  ]);
  // Bob edits now; the row that an open page gets again says the same.
  expect((await ask("/new", BOB)).headers.get("location")).toBe("/bob/untitled?edit");
  const live = (await (await ask("/api/news/rows?view=access&keys=setting:anyone_access", ADA)).json()) as {
    rows: Record<string, { html: string } | null>;
  };
  expect(options(live.rows["setting:anyone_access"]!.html)).toEqual([
    ["read", false, "Can view documents shared with them"],
    ["write", true, "Can create and edit documents"],
  ]);
});

test("documents on another site: no warm hand-off frame, no accept preconnect, and parent-fetch serves reader HTML with worker enabled", async () => {
  const { s, ask } = await front();
  await s.dir.config.set({ login: "tester", admin: true }, "usernames", "email");
  await ask("/auth/sso", ADA);
  expect(await (await ask("/documents", ADA)).text()).not.toContain("erga-warm");
  const warm = await s.fetch("https://warm.localhost/erga-warm", {
    headers: { [FRONT]: KEY, ...calling({ kind: "none" }) },
  });
  expect(warm.status).toBe(403);
  const at = (await ask("/new", ADA)).headers.get("location")!;
  const editor = await ask(at, ADA);
  expect(editor.status).toBe(200);
  expect(editor.headers.get("link")).toMatch(/^<https:\/\/[a-z0-9-]+\.localhost>; rel=preconnect$/);
  const html = await editor.text();
  expect(html).not.toContain('name="erga-pass"');
  const id = /<meta name="erga-doc" content="([^"]+)"/.exec(html)![1];
  const pf = await ask(`/d/${id}/files/index.html`, ADA, {
    headers: { "x-erga-parent-fetch": "1", "x-erga-page": "1", "sec-fetch-site": "same-origin", "sec-fetch-dest": "empty" },
  });
  expect(pf.status).toBe(200);
  expect(pf.headers.getSetCookie()).toEqual([]);
  expect(/"worker":(true|false)/.exec(await pf.text())?.[1]).toBe("true");
});

test("behind a gate, /admin/access and share dialogs say anyone who can sign in to this server instead of publicly", async () => {
  const { s, ask } = await front();
  const admin = { login: "tester", admin: true };
  await s.dir.config.set(admin, "usernames", "email");
  await ask("/auth/sso", ADA);
  await s.dir.users.setRole(admin, "ada", "admin");
  const accessHtml = await (await ask("/admin/access", ADA)).text();
  expect(accessHtml).toContain("Users can share by link");
  expect(accessHtml).toContain("anyone who can sign in to this server, with the link");
  expect(accessHtml).toContain('id="public-sharing" data-gated="1"');
  expect(accessHtml).not.toContain("Users can share publicly");
  // Live-updated setting row on /admin/access preserves the gated wording too.
  const liveAccess = (await (await ask("/api/news/rows?view=access&keys=setting:public_sharing", ADA)).json()) as {
    rows: Record<string, { html: string } | null>;
  };
  expect(liveAccess.rows["setting:public_sharing"]?.html).toContain("Users can share by link");
  expect(liveAccess.rows["setting:public_sharing"]?.html).toContain('id="public-sharing" data-gated="1"');
  const docsHtml = await (await ask("/documents", ADA)).text();
  expect(docsHtml).toContain("Anyone who can sign in to this server, with the link");
  expect(docsHtml).not.toContain("Signed in or not");
  const docLoc = (await ask("/new", ADA)).headers.get("location")!;
  const editorHtml = await (await ask(docLoc, ADA)).text();
  expect(editorHtml).toContain('<meta name="erga-share" content="owner">');
  expect(editorHtml).toContain('<meta name="erga-gated" content="1">');
  // Without a gate (OAuth mode): keeps the public wording.
  const open = app();
  const openAccess = await (await open.fetch("http://127.0.0.1/admin/access")).text();
  expect(openAccess).toContain("Users can share publicly");
  expect(openAccess).not.toContain('data-gated="1"');
  const openDocs = await (await open.fetch("http://127.0.0.1/documents")).text();
  expect(openDocs).toContain("Signed in or not");
});
