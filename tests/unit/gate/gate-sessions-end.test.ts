// A person's sign-out ends their sessions before their other browsers' cookies end (gate/core.ts). The gate keeps no
// list of people: it passes a sign-in with its time, Erga's server refuses one older than the sign-out
// (server/identity/admit.ts) and asks the gate to end the cookie, and the next sign-in, which the issuer gives, opens
// the app again. Every document file request goes over app-origin parent-fetch (`/d/<id>/files/<rel>`), so an open
// document's next request is refused too, with zero frame cookies to chase down.

import * as Effect from "effect/Effect";
import { expect, test } from "bun:test";
import { after, type Caller, gate, seal, signedIn } from "../../../gate/core.ts";
import { ssoOf } from "../../../gate/sso.ts";
import { calling, server as app } from "../../helpers/app";
import {
  access,
  ADA,
  browser,
  forwarded,
  memberCookie,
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

const NEAR_PAGE = "https://ab12cd34-ada.pages.erga.example.com/ada/notes/";
const ended = (cookies: string[]) =>
  Object.entries(set(cookies))
    .filter(([, c]) => c.value == "" && c.attrs.includes("Max-Age=0"))
    .map(([name]) => name)
    .sort();
const PF_HEADERS = { "x-erga-parent-fetch": "1", "x-erga-page": "1", "sec-fetch-site": "same-origin", "sec-fetch-dest": "empty" };

test("the gate keeps no list of people: it passes each sign-in with its time, ends the shell cookie when Erga asks, and signs the same person in again", async () => {
  // An old sign-in and a new one both pass the gate, each with its own time: Erga's server compares it with the
  // person's sessions' end.
  const old = { "__Host-erga": await shellCookie(sso, ADA, now + 3600, NOW - 60_000) };
  const page = req("https://erga.example.com/documents", { dest: "document", cookie: old });
  const first = forwarded(await gate(page, sso, port));
  expect([first.kind, first.kind == "person" && first.sub, first.kind == "person" && first.i]).toEqual(["person", ADA.sub, NOW - 60_000]);
  const fresh = forwarded(
    await gate(req("https://erga.example.com/documents", { cookie: { "__Host-erga": await shellCookie(sso) } }), sso, port)
  );
  expect(fresh.kind == "person" && fresh.i).toBe(NOW);
  // Erga refuses the old one and asks "out": the shell cookie ends.
  expect(ended((await after(page, sso, port, "out", first))!.cookies)).toContain("__Host-erga");
  // The issuer gives them a sign-in again: the callback's end sets a shell cookie, whoever ended their sessions.
  const state = await seal(port, sso.key, "i", { s: "state-1", v: "v".repeat(43), x: "/documents", p: "sso", t: "" }, now + 600);
  const q = req("https://erga.example.com/_edge/callback?code=c&state=state-1", { cookie: { "__Host-signin": state } });
  const again = responded(await signedIn(q, sso, port, ADA));
  expect([again.status, Object.keys(set(again.cookies)).sort()]).toEqual([302, ["__Host-erga", "__Host-out", "__Host-signin"]]);
  // Behind Cloudflare Access the proof's own time passes the same way.
  const proof = { p: "access", sub: "sub-ada", email: "ada@example.com", name: "Ada", i: NOW - 60_000, e: now + 600 };
  const behind = forwarded(await gate({ ...req("https://erga.example.com/documents", { dest: "document" }), access: proof }, access, port));
  expect(behind.kind == "person" && behind.i).toBe(NOW - 60_000);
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

test("the gate inside Erga, members only: Ada signs out in another browser, and her open document's parent-fetch and the app refuse this sign-in at the next request; a new sign-in, which the issuer gives her, opens them again", async () => {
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
  await Effect.runPromise(s.dir.setSignIn(ADMIN, "anyone"));
  await Effect.runPromise(s.dir.config.set(ADMIN, "usernames", "email"));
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

  // She signs out in another browser: her sessions end. The open document's next parent-fetch request is refused at once.
  const removedAt = Date.now();
  await s.dir.users.endSessions("ada", removedAt);
  expect((await b.go(fileUrl, { dest: "empty", headers: PF_HEADERS })).status).toBe(401);
  // Her next page ends her shell cookie and goes to the issuer, which still gives her a sign-in: she is in again, with
  // no admin's step, and the document opens.
  while (Date.now() <= removedAt);
  const before = outside.length;
  expect((await signIn()).status).toBe(200);
  expect(outside.length).toBe(before + 1);
  expect((await b.go(fileUrl, { dest: "empty", headers: PF_HEADERS })).status).toBe(200);

  // Her access taken away (only the listed people sign in now, and her account is not on the list): Erga refuses
  // the document's next request, and her next page is Erga's own, which says so: no trip to the issuer, and no loop.
  await Effect.runPromise(s.dir.setSignIn(ADMIN, "people"));
  expect((await b.go(fileUrl, { dest: "empty", headers: PF_HEADERS })).status).toBe(401);
  const trips = outside.length;
  const refused = await b.go(`${ORIGIN}/documents`);
  expect([refused.status, /You need permission to join/.test(await refused.text()), outside.length - trips]).toEqual([403, true, 0]);
  // Added back: her sign-in opens the app, and the document's parent-fetch, again.
  await Effect.runPromise(s.dir.setSignIn(ADMIN, "anyone"));
  expect((await b.go(`${ORIGIN}/documents`)).status).toBe(200);
  expect((await b.go(fileUrl, { dest: "empty", headers: PF_HEADERS })).status).toBe(200);
});

test("behind ALB SSO: Erga refuses a person whose access ended on app-origin parent-fetch at the next request", async () => {
  const s = app();
  await Effect.runPromise(s.dir.setSignIn(ADMIN, "anyone"));
  await Effect.runPromise(s.dir.config.set(ADMIN, "usernames", "email"));
  (s.platform as { signIn: unknown }).signIn = {
    mode: "gate",
    at: "alb",
    alb: {
      signer: "arn:aws:elasticloadbalancing:us-west-2:123456789012:loadbalancer/app/erga/0123456789abcdef",
      issuer: "https://idp.example.com",
      client: "client-1",
    },
    devLogin: null,
    encryptionKey: "local:secret",
  };
  const ada: Caller = {
    kind: "person",
    p: "sso",
    sub: "sub-ada",
    email: "ada@example.com",
    name: "Ada",
    i: Date.now(),
    e: Date.now() / 1000 + 3600,
  };
  const ask = (url: string, caller: Caller, headers: Record<string, string> = {}) =>
    s.erga(calling(url, caller, { redirect: "manual", headers }));
  await ask(`${ORIGIN}/auth/sso`, ada);
  expect((await s.dir.identities.find("sso", "sub-ada"))?.login).toBe("ada");
  const at = (await ask(`${ORIGIN}/new`, ada)).headers.get("location")!;
  const html = await (await ask(`${ORIGIN}${at}`, ada)).text();
  const id = /<meta name="erga-doc" content="([^"]+)"/.exec(html)![1];
  const file = () => ask(`${ORIGIN}/d/${id}/files/index.html`, ada, PF_HEADERS);
  expect((await file()).status).toBe(200);
  // Each rule that does not name her refuses her at the next request: the listed people, and the group (there is none).
  for (const rule of ["people", "group"] as const) {
    await Effect.runPromise(s.dir.setSignIn(ADMIN, rule));
    expect((await file()).status).toBe(401);
    await Effect.runPromise(s.dir.setSignIn(ADMIN, "anyone"));
    expect((await file()).status).toBe(200);
  }
});

test("where the listed people sign in, taking Ada off the list refuses her app-origin parent-fetch at the next request; added back, it opens", async () => {
  const s = app();
  const b = browser((request) => s.fetch(request.url, request));
  expect((await b.go("http://localhost/auth/github?as=ada&next=/documents")).status).toBe(200);
  const html = await (await b.go("http://localhost/new")).text();
  const id = /<meta name="erga-doc" content="([^"]+)"/.exec(html)![1];
  const file = () => b.go(`http://localhost/d/${id}/files/index.html`, { dest: "empty", headers: PF_HEADERS });
  expect((await file()).status).toBe(200);

  // (Local development let her in, as a listed person.)
  expect([await s.dir.signIn(), (await s.dir.users.get("ada"))?.access]).toEqual(["people", true]);
  await Effect.runPromise(s.dir.users.unlist(ADMIN, "ada"));
  expect((await file()).status).toBe(401);
  await Effect.runPromise(s.dir.users.add(ADMIN, "ada"));
  expect((await file()).status).toBe(200);
});
