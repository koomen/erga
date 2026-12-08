// The gate and other sites' pages (gate/core.ts, Framing): a nonce that a document's script chose, the cookies that a
// frame in another site's tab sends, who may hold the gate's own pages in a frame, what a frame with no proof gets,
// and a person's request that a page of another origin sent. (The same at the mounts: tests/unit/gate/gate-mounts.test.ts,
// tests/unit/gate/gate-cloudfront.test.ts.)

import { expect, test } from "bun:test";
import { after as afterAs, type Caller, type Port, seal } from "../../../gate/core.ts";
import {
  access,
  ADA,
  after,
  forwarded,
  gate,
  KEY,
  near,
  NOW,
  now,
  oauth,
  port,
  req,
  responded,
  shellCookie,
  sso,
} from "../../helpers/gate.ts";

const SHELL = "https://erga.example.com";
const PAGE = "https://abc12345-ada.pages.example.net/t/pass/";

test("the gate never sets SameSite=None, Partitioned, or frame/member cookies on any route", async () => {
  const s = await shellCookie(sso);
  const lines: string[] = [];
  const page = await gate(req(`${SHELL}/documents`, { dest: "document", cookie: { "__Host-erga": s } }), sso, port);
  if (page.do != "forward") throw new Error("not forwarded");
  expect(page.cookies).toEqual([]);
  const content = await gate(req(PAGE, { dest: "iframe" }), sso, port);
  if (content.do != "forward") throw new Error("not forwarded");
  expect(content.cookies).toEqual([]);
  lines.push(...(await after(req(`${SHELL}/auth/sign-out`, { method: "POST", cookie: { "__Host-erga": s } }), sso, port, "out"))!.cookies);
  for (const line of lines) {
    expect(line).not.toContain("SameSite=None");
    expect(line).not.toContain("Partitioned");
    expect(line).not.toMatch(/^(?:__Host-vouch|member|nonce)=/);
  }
});

test("a frame with no proof gets a 401 and is never sent to sign in; a tab still is", async () => {
  const authorize = `/oauth/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: "claude-code",
    redirect_uri: "http://localhost:8123/callback",
    code_challenge: await port.sha256("v".repeat(43)),
    code_challenge_method: "S256",
  })}`;
  for (const path of ["/documents", "/_edge/sign-in", "/_edge/sign-in?next=/documents", authorize]) {
    for (const dest of ["iframe", "frame"]) {
      const a = responded(await gate(req(SHELL + path, { dest }), sso, port));
      expect<unknown>([path, dest, a.status, a.headers.location, a.cookies]).toEqual([path, dest, 401, undefined, []]);
    }
    const tab = responded(await gate(req(SHELL + path, { dest: "document" }), sso, port));
    expect([path, tab.status]).toEqual([path, 302]);
  }
  expect(responded(await gate(req(`${SHELL}/_edge/vouch`, { dest: "iframe" }), sso, port)).status).toBe(404);
  // Where anyone may come in, with the provider's name: the same. A sign-in that names none is no address, as before.
  expect(responded(await gate(req(`${SHELL}/_edge/sign-in?idp=github`, { dest: "iframe" }), oauth, port)).status).toBe(401);
  expect(responded(await gate(req(`${SHELL}/_edge/sign-in?idp=github`, { dest: "document" }), oauth, port)).status).toBe(302);
  expect(responded(await gate(req(`${SHELL}/_edge/sign-in`, { dest: "iframe" }), oauth, port)).status).toBe(404);
});

test("a person's request that changes something counts only from the shell's own pages: another origin's gets a 403", async () => {
  const cookie = { "__Host-erga": await shellCookie(sso) };
  const DOC = "https://abc12345-ada.pages.erga.example.com";
  const at = `${SHELL}/api/tools/x`;
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    // As a browser says it (Sec-Fetch-Site), whatever the Origin says; and with no such header, by the Origin.
    const refused = [
      { site: "same-site" },
      { site: "cross-site" },
      { site: "same-site", origin: SHELL },
      { origin: DOC },
      { origin: "https://evil.example.org" },
      { origin: "null" },
      { origin: "http://erga.example.com" },
    ];
    for (const from of refused) {
      const a = responded(await gate(req(at, { method, cookie, ...from }), near, port));
      expect([method, from, a.status, a.body, a.cookies]).toEqual([method, from, 403, "Only this site's own pages may do this.", []]);
    }
    // The shell's own page, an address that the person typed, and a client that is no browser.
    for (const from of [{ site: "same-origin" }, { site: "none" }, { site: "same-origin", origin: SHELL }, { origin: SHELL }, {}])
      expect(forwarded(await gate(req(at, { method, cookie, ...from }), near, port))).toMatchObject({ kind: "person", sub: ADA.sub });
  }
  // A request that changes nothing: a link from anywhere opens the page.
  for (const method of ["GET", "HEAD"])
    for (const from of [{ site: "cross-site" }, { site: "same-site", origin: DOC }])
      expect(forwarded(await gate(req(`${SHELL}/documents`, { method, cookie, ...from }), near, port)).kind).toBe("person");
  // Everywhere a person has a cookie: documents on another site, where anyone may come in, and behind Access.
  for (const c of [sso, oauth])
    expect(responded(await gate(req(at, { method: "POST", cookie, site: "cross-site" }), c, port)).status).toBe(403);
  const proof = { p: "access", sub: "sub-ada", email: "ada@example.com", name: "Ada", e: now + 600 };
  expect(responded(await gate({ ...req(at, { method: "POST", site: "cross-site" }), access: proof }, access, port)).status).toBe(403);
  expect(forwarded(await gate({ ...req(at, { method: "POST", site: "same-origin" }), access: proof }, access, port)).kind).toBe("person");
  // Not an agent (its token is no cookie: no page sends it by itself), and nobody is still nobody.
  const token = await seal(port, KEY, "a", { p: ADA.p, sub: ADA.sub, g: "grant1" }, now + 600);
  expect(forwarded(await gate(req(at, { method: "POST", bearer: token, site: "cross-site", origin: DOC }), near, port)).kind).toBe("agent");
  expect(responded(await gate(req(at, { method: "POST", site: "cross-site" }), near, port)).status).toBe(401);
  expect(forwarded(await gate(req(at, { method: "POST", site: "cross-site" }), oauth, port)).kind).toBe("none");
  // A removed person reads that first.
  const denying: Port = { ...port, denied: () => true };
  expect(responded(await gate(req(at, { method: "POST", cookie, site: "cross-site" }), near, denying)).status).toBe(401);
});

test("the gate signs nothing that Erga's answer asks for another origin's request", async () => {
  const ada: Caller = { kind: "person", ...ADA, i: NOW, e: now + 3600 };
  const token = `token grant1 ${now + 600}`;
  const post = (from: { site?: string; origin?: string }) => req(`${SHELL}/tokens/new`, { method: "POST", ...from });
  for (const from of [{ site: "same-site" }, { site: "cross-site" }, { origin: "https://abc12345-ada.pages.erga.example.com" }])
    expect(await afterAs(post(from), near, port, token, ada)).toBeNull();
  for (const from of [{ site: "same-origin" }, { origin: SHELL }, {}])
    expect((await afterAs(post(from), near, port, token, ada))?.headers["x-erga-token"]).toMatch(/^a\./);
});
