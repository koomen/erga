// Removal: an admin takes a person's access away before their cookies and tokens end (gate/core.ts, Removal). Every
// value of the gate's that lets a person through names them, and the gate asks the deny list each time it reads one.
// The list is Erga's directory, where the gate is inside Erga with the organization's sign-in; behind a gate in front,
// Erga refuses a removed member itself (server/identity/mount.ts).
//
// The first tests are the core's, with a deny list that has Ada. The last two are the whole server in memory.

import { expect, test } from "bun:test";
import { after, type Caller, FRONT, gate, type Port, seal, signedIn } from "../../../gate/core.ts";
import { ssoOf } from "../../../gate/sso.ts";
import { calling, server as app } from "../../helpers/app";
import {
  access,
  ADA,
  browser,
  forwarded,
  hopped,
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
/** The gate's tools with a deny list: Ada, at her issuer. */
const denying: Port = { ...port, denied: (sub, p) => sub == ADA.sub && p == ADA.p };
const PAGE = "https://ab12cd34-ada.pages.example.net/ada/notes/";
const NEAR_PAGE = "https://ab12cd34-ada.pages.erga.example.com/ada/notes/";
const ended = (cookies: string[]) =>
  Object.entries(set(cookies))
    .filter(([, c]) => c.value == "" && c.attrs.includes("Max-Age=0"))
    .map(([name]) => name)
    .sort();

test("the member cookie and the ticket name their person, and a removed person's browser gets nothing at a document's host, the vouch or the accept", async () => {
  const mine = await memberCookie(sso);
  // The member's name goes on to Erga; with no deny list, and for another person, the request goes on.
  for (const p of [port, denying]) {
    const who = p == port ? ADA : BEA;
    expect(await gate(req(PAGE, { dest: "iframe", cookie: { member: await memberCookie(sso, now + 3600, who) } }), sso, p)).toEqual({
      do: "forward",
      caller: { kind: "person", p: who.p, sub: who.sub },
      cookies: [],
    });
  }
  // Removed: a refusal, and the documents' cookie ends, with the hand-off's mark. A script's request too.
  for (const dest of ["iframe", "empty"]) {
    const a = responded(await gate(req(PAGE, { dest, cookie: { member: mine } }), sso, denying));
    expect([a.status, a.body, ended(a.cookies)]).toEqual([401, GONE, ["member", "nonce"]]);
    expect(set(a.cookies).member.attrs).toContain("Domain=pages.example.net");
  }
  // Documents on the shell's site: the one member cookie of the shell's domain ends.
  const same = responded(await gate(req(NEAR_PAGE, { dest: "iframe", cookie: { member: await memberCookie(near) } }), near, denying));
  expect([same.status, ended(same.cookies), set(same.cookies).member.attrs.includes("Domain=erga.example.com")]).toEqual([
    401,
    ["member"],
    true,
  ]);

  // The vouch: no ticket for a removed person, and the shell's member cookie ends. Bea's ticket names her.
  const nonce = await seal(port, sso.key, "n", { r: "req-1" }, now + 120);
  const n = await port.sha256(nonce);
  const vouch = (who: typeof ADA) =>
    memberCookie(sso, now + 3600, who).then((m) =>
      gate(
        req(`https://erga.example.com/_edge/vouch?back=${encodeURIComponent(PAGE)}&n=${n}`, {
          dest: "iframe",
          cookie: { "__Host-vouch": m },
        }),
        sso,
        denying
      )
    );
  const refused = responded(await vouch(ADA));
  expect([refused.status, refused.body, ended(refused.cookies)]).toEqual([401, GONE, ["__Host-vouch"]]);
  const ticket = new URL(hopped(await vouch(BEA))).searchParams.get("ticket")!;
  expect(JSON.parse(port.dec(ticket.split(".")[1])!)).toMatchObject({ p: "sso", sub: "sub-bea" });

  // The accept: a ticket made in the minute before the removal gives no cookie; Bea's gives a cookie that names her.
  const accept = (t: string, p: Port) =>
    gate(
      req(`https://accept.pages.example.net/_edge/accept?ticket=${t}&back=${encodeURIComponent(PAGE)}`, {
        dest: "iframe",
        cookie: { nonce },
      }),
      sso,
      p
    );
  const adas = await seal(port, sso.key, "t", { n, m: now + 3600, p: ADA.p, sub: ADA.sub }, now + 60);
  const late = responded(await accept(adas, denying));
  expect([late.status, late.body, late.cookies]).toEqual([400, GONE, []]);
  const got = set(responded(await accept(ticket, denying)).cookies).member.value;
  expect(JSON.parse(port.dec(got.split(".")[1])!)).toMatchObject({ p: "sso", sub: "sub-bea" });

  // A member cookie or a ticket that names nobody (the gate made such ones before) is none.
  const nameless = await seal(port, sso.key, "m", {}, now + 3600);
  expect(new URL(hopped(await gate(req(PAGE, { dest: "iframe", cookie: { member: nameless } }), sso, port))).pathname).toBe("/_edge/vouch");
  const old = await seal(port, sso.key, "t", { n, m: now + 3600 }, now + 60);
  expect(responded(await accept(old, port)).status).toBe(400);
});

test("a removed person signs in to nothing: the callback's end says so and sets no cookie, and the gate signs no code or token for them", async () => {
  const state = await seal(port, sso.key, "i", { s: "state-1", v: "v".repeat(43), x: "/documents", p: "sso", t: "" }, now + 600);
  const q = req("https://erga.example.com/_edge/callback?code=c&state=state-1", { cookie: { "__Host-signin": state } });
  const no = responded(await signedIn(q, sso, denying, ADA));
  expect([no.status, no.body, ended(no.cookies), Object.keys(set(no.cookies))]).toEqual([403, GONE, ["__Host-signin"], ["__Host-signin"]]);
  // Bea, at the same list, signs in.
  expect(Object.keys(set(responded(await signedIn(q, sso, denying, BEA)).cookies)).sort()).toEqual([
    "__Host-erga",
    "__Host-out",
    "__Host-signin",
    "__Host-vouch",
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

test("a removed person's refusal on the shell ends their cookies; their agent's token is as one that ended", async () => {
  const cookies = { "__Host-erga": await shellCookie(sso), "__Host-vouch": await memberCookie(sso) };
  const a = responded(await gate(req("https://erga.example.com/documents", { dest: "document", cookie: cookies }), sso, denying));
  expect([a.status, a.body, ended(a.cookies)]).toEqual([401, GONE, ["__Host-erga", "__Host-vouch"]]);
  // Documents on the shell's site: the member cookie of the shell's domain.
  const nearCookies = { "__Host-erga": await shellCookie(near), member: await memberCookie(near) };
  const b = responded(await gate(req("https://erga.example.com/api/tools/whoami", { method: "POST", cookie: nearCookies }), near, denying));
  expect([b.status, ended(b.cookies)]).toEqual([401, ["__Host-erga", "member"]]);
  // Behind Cloudflare Access there is no shell cookie of the gate's: the member cookie ends.
  const proof = { p: "access", sub: "sub-ada", email: "ada@example.com", name: "Ada", e: now + 600 };
  const everyone: Port = { ...port, denied: () => true };
  const c = responded(await gate({ ...req("https://erga.example.com/documents", { dest: "document" }), access: proof }, access, everyone));
  expect([c.status, ended(c.cookies)]).toEqual([401, ["__Host-vouch"]]);
  // An agent's token: a 401 that says the token is not good, and no cookie.
  const token = await seal(port, sso.key, "a", { p: ADA.p, sub: ADA.sub, g: "g1" }, now + 600);
  const d = responded(await gate(req("https://erga.example.com/mcp", { method: "POST", bearer: token }), sso, denying));
  expect([d.status, d.headers["www-authenticate"]?.includes('error="invalid_token"'), d.cookies]).toEqual([401, true, []]);
});

test("where anyone may come in, a document's request is nobody's, with a member cookie or without", async () => {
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

test("the gate inside Erga, members only: an admin removes Ada, and her open document, the app and a new sign-in all refuse her at the next request; added back, she signs in", async () => {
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
  await s.dir.config.set(ADMIN, "parent_fetch_frames", false);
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
  // Her new document's page, in its frame on the documents' site: the hand-off, then the page.
  const html = await (await b.go(`${ORIGIN}/new`)).text();
  const meta = (name: string) => new RegExp(`<meta name="${name}" content="([^"]+)"`).exec(html)![1];
  const frame = `${meta("erga-pages")}index.html`;
  expect((await b.go(`${frame}?erga-pass=${encodeURIComponent(meta("erga-pass"))}`, { frame: true })).status).toBe(200);
  expect((await b.go(frame, { frame: true })).status).toBe(200);

  // Removed: nobody but the admin has access now, and her account has no role of its own.
  await s.dir.setAnyone(ADMIN, "none");
  // The open document, at its next request: nothing, and the documents' cookie is gone.
  const page = await b.go(frame, { frame: true });
  expect([page.status, await page.text()]).toEqual([401, GONE]);
  expect(b.cookie("member", new URL(frame).host)).toBeUndefined();
  // Its next load starts the hand-off, which ends at the vouch: no ticket, and the shell's member cookie is gone.
  b.trail.length = 0;
  const again = await b.go(frame, { frame: true });
  expect([again.status, await again.text(), b.trail.at(-1)]).toEqual([401, GONE, `${SHELL}/_edge/vouch`]);
  expect(b.cookie("__Host-vouch", SHELL)).toBeUndefined();
  // The app: a refusal that ends her sign-in.
  const list = await b.go(`${ORIGIN}/documents`);
  expect([list.status, await list.text()]).toEqual([401, GONE]);
  expect(b.cookie("__Host-erga", SHELL)).toBeUndefined();
  // A new sign-in, which the issuer still gives her: a page that says so, and no cookie.
  const refused = await signIn();
  expect([refused.status, await refused.text()]).toEqual([403, GONE]);
  expect([b.cookie("__Host-erga", SHELL), b.cookie("__Host-vouch", SHELL)]).toEqual([undefined, undefined]);
  // Added back: she signs in, and the document opens again.
  await s.dir.setAnyone(ADMIN, "write");
  expect((await signIn()).status).toBe(200);
  expect((await b.go(frame, { frame: true })).status).toBe(200);
});

test("a gate in front has no deny list: it names the member of a document's request, and Erga refuses a removed one", async () => {
  const KEY = "front-gate-key-".repeat(3);
  const s = app();
  await s.dir.setAnyone(ADMIN, "write");
  await s.dir.config.set(ADMIN, "usernames", "email");
  await s.dir.config.set(ADMIN, "parent_fetch_frames", false);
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
  const ask = (url: string, caller: Caller) => s.fetch(url, { redirect: "manual", headers: { [FRONT]: KEY, ...calling(caller) } });
  await ask(`${ORIGIN}/auth/sso`, ada);
  expect((await s.dir.identities.find("sso", "sub-ada"))?.login).toBe("ada");
  const member: Caller = { kind: "person", p: "corp-oidc", sub: "sub-ada" };
  const warm = () => ask("https://warm.localhost/erga-warm", member);
  expect((await warm()).status).toBe(200);
  await s.dir.setAnyone(ADMIN, "none");
  const no = await warm();
  expect([no.status, await no.text(), no.headers.get("x-erga-gate")]).toEqual([403, GONE, null]);
  // A member whom this server has no account for is not removed, and another member goes on.
  expect((await ask("https://warm.localhost/erga-warm", { kind: "person", p: "corp-oidc", sub: "sub-new" })).status).toBe(200);
  await s.dir.setAnyone(ADMIN, "write");
  expect((await warm()).status).toBe(200);
});

test("where anyone may come in, a document's pass names its person: an admin removes Ada, and her open document refuses its pass at the next request; added back, it opens", async () => {
  // The gate lets everyone through to a document's host there, and Erga's pass for the document is what opens it
  // (server/documents/pages-origin.ts). It lasts an hour, and each load of the frame makes a new one.
  const s = app();
  await s.dir.config.set(ADMIN, "parent_fetch_frames", false);
  const b = browser((request) => s.fetch(request.url, request));
  expect((await b.go("http://localhost/auth/github?as=ada&next=/documents")).status).toBe(200);
  const html = await (await b.go("http://localhost/new")).text();
  const meta = (name: string) => new RegExp(`<meta name="${name}" content="([^"]+)"`).exec(html)![1];
  const frame = `${meta("erga-pages")}index.html`;
  const file = (path = "index.html") => b.go(`${meta("erga-pages")}${path}`, { frame: true });
  expect((await b.go(`${frame}?erga-pass=${encodeURIComponent(meta("erga-pass"))}`, { frame: true })).status).toBe(200);
  expect((await file()).status).toBe(200);

  // Removed (locally an account has a role of its own): her account has none now, and Anyone's level gives her none.
  await s.dir.setAnyone(ADMIN, "none");
  await s.dir.users.remove(ADMIN, "ada");
  const page = await file();
  expect([page.status, (await page.text()).includes("This link has expired: reload the page.")]).toEqual([403, true]);
  // The pass of the page that she still has open, in a new frame: the same.
  expect((await b.go(`${frame}?erga-pass=${encodeURIComponent(meta("erga-pass"))}`, { frame: true })).status).toBe(403);
  // Added back, the pass opens the document until its own end.
  await s.dir.users.add(ADMIN, "ada");
  expect((await file()).status).toBe(200);
});
