// Who calls, as Erga hears it (gate/core.ts, `Caller`): nobody, a person, or an agent. Where only members come in,
// a document's request with a member cookie goes on as the person whom the cookie names. The cookie proves no
// sign-in: the gate makes no credential for that caller, and the app makes no session of it (a document's page runs
// its authors' code, and must not act as the person who looks at it).

import { expect, test } from "bun:test";
import { after as afterAs, type Caller, memberFor } from "../../../gate/core.ts";
import { readCaller } from "../../../gate/mounts/web.ts";
import { webPort } from "../../../gate/port.ts";
import { ssoOf } from "../../../gate/sso.ts";
import { callerOf } from "../../../server/identity/caller";
import { gated, sessionOf } from "../../../server/identity/index.ts";
import { server as app } from "../../helpers/app";
import {
  access,
  ADA,
  browser,
  forwarded,
  gate,
  memberCookie,
  NOW,
  near,
  now,
  oauth,
  port,
  req,
  shellCookie,
  sso,
} from "../../helpers/gate.ts";

const DOC = "https://abc12345-ada.pages.example.net/t/pass/";
const NEAR = "https://abc12345-ada.pages.erga.example.com/t/pass/";
const SHELL = "https://erga.example.com";

test("a caller is nobody, a person or an agent: a document's request goes on as the person of its member cookie, with no sign-in", async () => {
  const member: Caller = { kind: "person", p: ADA.p, sub: ADA.sub };
  const doc = async (url: string, c: typeof sso) =>
    forwarded(await gate(req(url, { dest: "iframe", cookie: { member: await memberCookie(c) } }), c, port));
  // Documents on another site, on the shell's site, and behind Cloudflare Access: who, and no more.
  expect(await doc(DOC, sso)).toEqual(member);
  expect(await doc(NEAR, near)).toEqual(member);
  expect(await doc(DOC, access)).toEqual(member);
  // Where anyone may come in, a document's request is nobody's, with the cookie too.
  expect(await doc(DOC, oauth)).toEqual({ kind: "none" });
  // On the shell, the same person by their sign-in: when they signed in, until when, and what the issuer said of them.
  const signed = forwarded(
    await gate(req(`${SHELL}/documents`, { dest: "document", cookie: { "__Host-erga": await shellCookie(sso) } }), sso, port)
  );
  expect(signed).toEqual({ kind: "person", ...ADA, i: NOW, e: now + 3600 });
});

test("the person of a member cookie did not sign in: the gate makes no credential and no cookie for them", async () => {
  const member: Caller = { kind: "person", p: ADA.p, sub: ADA.sub };
  const signed: Caller = { kind: "person", ...ADA, i: NOW, e: now + 3600 };
  const form = (path: string, query: Record<string, string> = {}) => ({
    ...req(`${SHELL}${path}`, { method: "POST", headers: { origin: SHELL } }),
    query,
  });
  const token = `token g7 ${now + 3600}`;
  // (The caller of a request to the shell is never one: this is the function's own word on it.)
  expect(await afterAs(form("/settings/tokens"), sso, port, token, signed)).not.toBeNull();
  expect(await afterAs(form("/settings/tokens"), sso, port, token, member)).toBeNull();
  const page = req(`${SHELL}/documents`, { dest: "document" });
  expect((await memberFor(page, sso, port, signed)).length).toBe(1);
  expect(await memberFor(page, sso, port, member)).toEqual([]);
});

// ---------------------------------------------------------------- with Erga's server

const HOST = "erga.example";
const ORIGIN = `https://${HOST}`;
const ISSUER = "https://idp.example.com";
const IDP = { issuer: ISSUER, authorize: `${ISSUER}/authorize`, token: `${ISSUER}/token`, client: "client-1" };
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");

test("a member's document request reaches Erga as that person, and the app makes no session of it: a document's script acts as nobody", async () => {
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
  const s = app();
  const sign = { mode: "gate", at: "inside", sso: ssoOf(JSON.stringify({ oidc: IDP }), "idp-secret", issuer), devLogin: null };
  (s.platform as { signIn: unknown }).signIn = { ...sign, encryptionKey: "local:secret" };
  (s.platform.deploy as { app: string | null }).app = HOST;
  const admin = { login: "tester", admin: true };
  await s.dir.setAnyone(admin, "write");
  await s.dir.config.set(admin, "usernames", "email");
  await s.dir.config.set(admin, "parent_fetch_frames", false);
  /** Each request that reached the app: its host, the gate's caller, the caller as the app reads it, and the app's session. */
  const heard: { host: string; gate: Caller; app: Caller; session: string | null }[] = [];
  const outside: URL[] = [];
  const b = browser(async (request) => {
    const url = new URL(request.url);
    if (url.host == "idp.example.com") {
      outside.push(url);
      return new Response("outside");
    }
    return gated(s.platform, request, async (through) => {
      const session = await sessionOf(s.platform, through);
      heard.push({ host: url.host, gate: readCaller(through, webPort), app: callerOf(through), session: session?.login ?? null });
      return s.erga(through);
    });
  });
  await b.go(`${ORIGIN}/documents`);
  const list = await b.go(`${ORIGIN}/_edge/callback?code=ada&state=${outside.at(-1)!.searchParams.get("state")}`);
  expect(list.status).toBe(200);
  // On the app's host she is the person who signed in, and the app's session is hers.
  expect(heard.at(-1)).toMatchObject({
    host: HOST,
    gate: { kind: "person", p: "sso", sub: "sub-ada", email: "ada@example.com" },
    session: "ada",
  });
  expect((heard.at(-1)!.gate as { i?: number }).i).toBeGreaterThan(0);

  const html = await (await b.go(`${ORIGIN}/new`)).text();
  const meta = (name: string) => new RegExp(`<meta name="${name}" content="([^"]+)"`).exec(html)![1];
  const frame = meta("erga-pages");
  const id = meta("erga-doc");
  const page = await b.go(`${frame}index.html?erga-pass=${encodeURIComponent(meta("erga-pass"))}`, { frame: true });
  expect(page.status).toBe(200);
  // The document's host: the gate names her, by the member cookie, and no more. To the app she is nobody there.
  const at = new URL(frame);
  expect(heard.at(-1)).toEqual({ host: at.host, gate: { kind: "person", p: "sso", sub: "sub-ada" }, app: { kind: "none" }, session: null });

  // The document's own script, in her browser (its requests carry her member cookie, and its own origin). A pages
  // origin's comment ops go on to the app's own tools when their edit key names no document: they run for nobody.
  // (Seen 5 December 2026: with a session made of this caller, both went on to the tool as her.)
  const script = (path: string, body: unknown) =>
    b.go(`${at.origin}${path}`, {
      method: "POST",
      frame: true,
      dest: "empty",
      headers: { origin: at.origin, "sec-fetch-site": "same-origin", "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  for (const r of [
    await script("/api/tools/comments?key=x", { document: id }),
    await script("/api/tools/comment?key=x", { action: "add", document: id, text: "as her" }),
  ])
    expect([r.status, (await r.json()).error]).toEqual([401, "Sign in first."]);
  for (const h of heard.slice(-2)) expect([h.host, h.gate.kind, h.app.kind, h.session]).toEqual([at.host, "person", "none", null]);
});
