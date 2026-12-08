// Removal: an admin takes a person's access away before their cookies and tokens end (gate/core.ts, Removal). Every
// value of the gate's that lets a person through names them, and the gate asks the deny list each time it reads one.
// Because every document file request goes over app-origin parent-fetch (`/d/<id>/files/<rel>`), removal takes effect
// immediately on open documents too, with zero frame cookies to chase down.

import { expect, test } from "bun:test";
import { after, type Caller, FRONT, gate, type Port, seal, signedIn } from "../../../gate/core.ts";
import { ssoOf } from "../../../gate/sso.ts";
import { calling, server as app } from "../../helpers/app";
import {
  access,
  ADA,
  browser,
  forwarded,
  memberCookie,
  near,
  NOW,
  now,
  oauth,
  port,
  req,
  responded,
  set,
  shellCookie,
  sso,
} from "../../helpers/gate.ts";

const GONE = "Your access to this server was removed. Ask one of its admins.";
const BEA = { p: "sso", sub: "sub-bea", email: "bea@example.com", name: "Bea" };
const denying: Port = { ...port, denied: (sub, p) => sub == ADA.sub && p == ADA.p };
const NEAR_PAGE = "https://ab12cd34-ada.pages.erga.example.com/ada/notes/";
const ended = (cookies: string[]) =>
  Object.entries(set(cookies))
    .filter(([, c]) => c.value == "" && c.attrs.includes("Max-Age=0"))
    .map(([name]) => name)
    .sort();
const PF_HEADERS = { "x-erga-parent-fetch": "1", "x-erga-page": "1", "sec-fetch-site": "same-origin", "sec-fetch-dest": "empty" };

test("a removed person signs in to nothing: the callback's end says so and sets no cookie, and the gate signs no code or token for them", async () => {
  const state = await seal(port, sso.key, "i", { s: "state-1", v: "v".repeat(43), x: "/documents", p: "sso", t: "" }, now + 600);
  const q = req("https://erga.example.com/_edge/callback?code=c&state=state-1", { cookie: { "__Host-signin": state } });
  const no = responded(await signedIn(q, sso, denying, ADA));
  expect([no.status, no.body, ended(no.cookies), Object.keys(set(no.cookies))]).toEqual([403, GONE, ["__Host-signin"], ["__Host-signin"]]);
  // Bea, at the same list, signs in (shell cookie only — zero frame/member cookies).
  expect(Object.keys(set(responded(await signedIn(q, sso, denying, BEA)).cookies)).sort()).toEqual([
    "__Host-erga",
    "__Host-out",
    "__Host-signin",
  ]);

  // What Erga's answer asks: nothing for a removed person, whatever Erga said.
  const ada: Caller = { kind: "person", ...ADA, i: NOW, e: now + 3600 };
  const authorize = req(
    `https://erga.example.com/oauth/authorize?response_type=code&client_id=app.abc123&redirect_uri=${encodeURIComponent("http://localhost:1/cb")}&code_challenge=${"c".repeat(43)}&code_challenge_method=S256`,
    { method: "POST" }
  );
  expect(await after(authorize, sso, denying, "code grant1", ada)).toBeNull();
  expect(
    await after(req("https://erga.example.com/settings", { method: "POST" }), sso, denying, `token grant1 ${now + 600}`, ada)
  ).toBeNull();
  expect((await after(authorize, sso, port, "code grant1", ada))?.status).toBe(302);
});

test("a removed person's refusal on the shell ends their shell cookie; their agent's token is as one that ended", async () => {
  const cookies = { "__Host-erga": await shellCookie(sso) };
  const a = responded(await gate(req("https://erga.example.com/documents", { dest: "document", cookie: cookies }), sso, denying));
  expect([a.status, a.body, ended(a.cookies)]).toEqual([401, GONE, ["__Host-erga"]]);
  const nearCookies = { "__Host-erga": await shellCookie(near) };
  const b = responded(await gate(req("https://erga.example.com/api/tools/whoami", { method: "POST", cookie: nearCookies }), near, denying));
  expect([b.status, ended(b.cookies)]).toEqual([401, ["__Host-erga"]]);
  // Behind Cloudflare Access there is no shell cookie of the gate's: zero cookies ended.
  const proof = { p: "access", sub: "sub-ada", email: "ada@example.com", name: "Ada", e: now + 600 };
  const everyone: Port = { ...port, denied: () => true };
  const c = responded(await gate({ ...req("https://erga.example.com/documents", { dest: "document" }), access: proof }, access, everyone));
  expect([c.status, ended(c.cookies)]).toEqual([401, []]);
  // An agent's token: a 401 that says the token is not good, and no cookie.
  const token = await seal(port, sso.key, "a", { p: ADA.p, sub: ADA.sub, g: "g1" }, now + 600);
  const d = responded(await gate(req("https://erga.example.com/mcp", { method: "POST", bearer: token }), sso, denying));
  expect([d.status, d.headers["www-authenticate"]?.includes('error="invalid_token"'), d.cookies]).toEqual([401, true, []]);
});

test("where anyone may come in, a document's request is nobody's, with a cookie or without", async () => {
  const open = { ...oauth, content: "pages.erga.example.com" };
  for (const cookie of [{}, { member: await memberCookie(open) }] as Record<string, string>[])
    expect(forwarded(await gate(req(NEAR_PAGE, { dest: "iframe", cookie }), open, port))).toEqual({ kind: "none" });
});

// ---------------------------------------------------------------- the whole server

const SHELL = "erga.example";
const ORIGIN = `https://${SHELL}`;
const ISSUER = "https://idp.example.com";
const IDP = { issuer: ISSUER, authorize: `${ISSUER}/authorize`, token: `${ISSUER}/token`, client: "client-1" };
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const ADMIN = { login: "tester", admin: true };

test("the gate inside Erga, members only: an admin removes Ada, and her open document parent-fetch, the app and a new sign-in all refuse her at the next request; added back, she signs in", async () => {
  const issuer = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) != IDP.token || new URLSearchParams(String(init?.body)).get("code") != "ada")
      return new Response("{}", { status: 400 });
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
  const s = app();
  const sso = ssoOf(JSON.stringify({ oidc: IDP }), "idp-secret", issuer);
  (s.platform as { signIn: unknown }).signIn = { mode: "gate", at: "inside", sso, devLogin: null, encryptionKey: "local:secret" };
  (s.platform.deploy as { app: string | null }).app = SHELL;
  await s.dir.setAnyone(ADMIN, "write");
  await s.dir.config.set(ADMIN, "usernames", "email");
  const outside: URL[] = [];
  const b = browser(async (request) => {
    const url = new URL(request.url);
    if (url.host != "idp.example.com") return s.fetch(request.url, request);
    outside.push(url);
    return new Response("outside");
  });
  const signIn = async () => {
    await b.go(`${ORIGIN}/documents`);
    return b.go(`${ORIGIN}/_edge/callback?code=ada&state=${outside.at(-1)!.searchParams.get("state")}`);
  };
  expect((await signIn()).status).toBe(200);
  const html = await (await b.go(`${ORIGIN}/new`)).text();
  const id = /<meta name="erga-doc" content="([^"]+)"/.exec(html)![1];
  const fileUrl = `${ORIGIN}/d/${id}/files/index.html`;
  expect((await b.go(fileUrl, { dest: "empty", headers: PF_HEADERS })).status).toBe(200);

  // Removed: nobody but the admin has access now, and her account has no role of its own.
  await s.dir.setAnyone(ADMIN, "none");
  // The open document's next parent-fetch request is refused immediately and clears her shell cookie.
  const page = await b.go(fileUrl, { dest: "empty", headers: PF_HEADERS });
  expect([page.status, await page.text()]).toEqual([401, GONE]);
  expect(b.cookie("__Host-erga", SHELL)).toBeUndefined();
  // A new sign-in, which the issuer still gives her: a page that says so, and no cookie.
  const refused = await signIn();
  expect([refused.status, await refused.text()]).toEqual([403, GONE]);
  expect(b.cookie("__Host-erga", SHELL)).toBeUndefined();
  // Added back: she signs in, and the document's parent-fetch opens again.
  await s.dir.setAnyone(ADMIN, "write");
  expect((await signIn()).status).toBe(200);
  expect((await b.go(fileUrl, { dest: "empty", headers: PF_HEADERS })).status).toBe(200);
});

test("a gate in front has no deny list: Erga refuses a removed person on app-origin parent-fetch immediately", async () => {
  const KEY = "front-gate-key-".repeat(3);
  const s = app();
  await s.dir.setAnyone(ADMIN, "write");
  await s.dir.config.set(ADMIN, "usernames", "email");
  (s.platform as { signIn: unknown }).signIn = { mode: "gate", at: "front", key: KEY, devLogin: null, encryptionKey: "local:secret" };
  const ada: Caller = {
    kind: "person",
    p: "corp-oidc",
    sub: "sub-ada",
    email: "ada@example.com",
    name: "Ada",
    i: Date.now(),
    e: Date.now() / 1000 + 3600,
  };
  const ask = (url: string, caller: Caller, headers: Record<string, string> = {}) =>
    s.fetch(url, { redirect: "manual", headers: { [FRONT]: KEY, ...calling(caller), ...headers } });
  await ask(`${ORIGIN}/auth/sso`, ada);
  expect((await s.dir.identities.find("sso", "sub-ada"))?.login).toBe("ada");
  const at = (await ask(`${ORIGIN}/new`, ada)).headers.get("location")!;
  const html = await (await ask(`${ORIGIN}${at}`, ada)).text();
  const id = /<meta name="erga-doc" content="([^"]+)"/.exec(html)![1];
  const file = () => ask(`${ORIGIN}/d/${id}/files/index.html`, ada, PF_HEADERS);
  expect((await file()).status).toBe(200);
  await s.dir.setAnyone(ADMIN, "none");
  expect((await file()).status).toBe(401);
  await s.dir.setAnyone(ADMIN, "write");
  expect((await file()).status).toBe(200);
});

test("where anyone may come in, removing Ada refuses her app-origin parent-fetch at the next request; added back, it opens", async () => {
  const s = app();
  const b = browser((request) => s.fetch(request.url, request));
  expect((await b.go("http://localhost/auth/github?as=ada&next=/documents")).status).toBe(200);
  const html = await (await b.go("http://localhost/new")).text();
  const id = /<meta name="erga-doc" content="([^"]+)"/.exec(html)![1];
  const file = () => b.go(`http://localhost/d/${id}/files/index.html`, { dest: "empty", headers: PF_HEADERS });
  expect((await file()).status).toBe(200);

  await s.dir.setAnyone(ADMIN, "none");
  await s.dir.users.remove(ADMIN, "ada");
  expect((await file()).status).toBe(401);
  await s.dir.users.add(ADMIN, "ada");
  expect((await file()).status).toBe(200);
});
