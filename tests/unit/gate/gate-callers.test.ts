// Who calls, as Erga hears it (gate/core.ts, `Caller`): nobody, a person, or an agent. A document's pages origin
// never receives identity or cookies from the gate: it serves only the public parent-fetch loader and /erga-sw.js, so
// a document's script always runs as nobody.

import * as Effect from "effect/Effect";
import { expect, test } from "bun:test";
import { callerOf as gateCallerOf } from "../../../gate/caller.ts";
import { after as afterAs, type Caller } from "../../../gate/core.ts";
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

test("a caller is nobody, a person or an agent: a document's pages origin always goes on as nobody with zero cookies", async () => {
  const doc = async (url: string, c: typeof sso) =>
    forwarded(await gate(req(url, { dest: "iframe", cookie: { member: await memberCookie(c) } }), c, port));
  // Documents on another site, on the shell's site, behind Cloudflare Access, and OAuth: always nobody.
  expect(await doc(DOC, sso)).toEqual({ kind: "none" });
  expect(await doc(NEAR, near)).toEqual({ kind: "none" });
  expect(await doc(DOC, access)).toEqual({ kind: "none" });
  expect(await doc(DOC, oauth)).toEqual({ kind: "none" });
  // On the shell, the signed-in person keeps their sign-in timestamp, expiry, and issuer claims.
  const signed = forwarded(
    await gate(req(`${SHELL}/documents`, { dest: "document", cookie: { "__Host-erga": await shellCookie(sso) } }), sso, port)
  );
  expect(signed).toEqual({ kind: "person", ...ADA, i: NOW, e: now + 3600 });
});

test("after mints tokens only for a signed-in person, never for nobody", async () => {
  const signed: Caller = { kind: "person", ...ADA, i: NOW, e: now + 3600 };
  const form = (path: string, query: Record<string, string> = {}) => ({
    ...req(`${SHELL}${path}`, { method: "POST", headers: { origin: SHELL } }),
    query,
  });
  const token = `token g7 ${now + 3600}`;
  expect(await afterAs(form("/settings/tokens"), sso, port, token, signed)).not.toBeNull();
  expect(await afterAs(form("/settings/tokens"), sso, port, token, { kind: "none" })).toBeNull();
});

// ---------------------------------------------------------------- with Erga's server

const HOST = "erga.example";
const ORIGIN = `https://${HOST}`;
const ISSUER = "https://idp.example.com";
const IDP = { issuer: ISSUER, authorize: `${ISSUER}/authorize`, token: `${ISSUER}/token`, client: "client-1" };
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");

test("a document's pages origin reaches Erga as nobody with no session, and blocks API calls from document scripts", async () => {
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
  await Effect.runPromise(s.dir.setSignIn(admin, "anyone"));
  await Effect.runPromise(s.dir.config.set(admin, "usernames", "email"));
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
      heard.push({ host: url.host, gate: gateCallerOf(through), app: callerOf(through), session: session?.login ?? null });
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
  const meta = (name: string) => new RegExp(`<meta name="${name}" content="([^"]+)"`).exec(html)?.[1] ?? null;
  const frame = meta("erga-pages")!;
  const id = meta("erga-doc")!;
  expect(meta("erga-pass")).toBeNull();
  const page = await b.go(`${frame}index.html`, { frame: true });
  expect(page.status).toBe(200);
  expect(page.headers.getSetCookie()).toEqual([]);
  // The document's host: always nobody with zero session.
  const at = new URL(frame);
  expect(heard.at(-1)).toEqual({ host: at.host, gate: { kind: "none" }, app: { kind: "none" }, session: null });

  // A document's script trying to call app APIs on the pages origin is blocked (403) and runs as nobody.
  const script = (path: string, body: unknown) =>
    b.go(`${at.origin}${path}`, {
      method: "POST",
      frame: true,
      dest: "empty",
      headers: { origin: at.origin, "sec-fetch-site": "same-origin", "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  for (const r of [
    await script("/api/tools/comments", { document: id }),
    await script("/api/tools/comment", { action: "add", document: id, text: "as her" }),
  ])
    expect(r.status).toBe(403);
  for (const h of heard.slice(-2)) expect([h.host, h.gate.kind, h.app.kind, h.session]).toEqual([at.host, "none", "none", null]);
});
