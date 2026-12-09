// Sign-out, where only members come in (gate/core.ts, "Sign-out's order"): it ends on a page that the gate lets
// through with no sign-in, the cookies that a document's own tab keeps end too, the provider's own sign-out follows
// where it has one, and the next sign-in asks the provider which account. (The whole journeys, through the mounts
// and Erga's server: tests/unit/gate/gate-erga.test.ts, tests/unit/gate/gate-mounts.test.ts,
// tests/unit/gate/gate-cloudfront.test.ts.)

import { expect, test } from "bun:test";
import { after as afterAs, type Caller, type Config, signedIn } from "../../../gate/core.ts";
import {
  access,
  ADA,
  after,
  forwarded,
  gate,
  IDP,
  NOW,
  near,
  now,
  oauth,
  port,
  req,
  responded,
  set,
  shellCookie,
  sso,
} from "../../helpers/gate.ts";

const SHELL = "https://erga.example.com";
const ACCEPT = "https://accept.pages.example.net";
const END = "https://idp.example.com/logout";
/** The one provider publishes its own sign-out. */
const withEnd: Config = { ...sso, idp: { sso: { ...IDP, end: END } } };
const ENDED = ["Path=/", "Max-Age=0", "HttpOnly", "Secure", "SameSite=Lax"];
const ada: Caller = { kind: "person", ...ADA, i: NOW, e: now + 3600 };

test("a sign-out marks the browser, the next sign-in asks the provider which account, and a sign-in ends the mark", async () => {
  const out = await afterAs(req(`${SHELL}/auth/logout`, { method: "POST" }), sso, port, "out", ada);
  expect(set(out!.cookies)["__Host-out"]).toEqual({
    value: "1",
    attrs: ["Path=/", "Max-Age=2592000", "HttpOnly", "Secure", "SameSite=Lax"],
  });
  // Behind Access the gate starts no sign-in: no mark.
  const behind = await afterAs(req(`${SHELL}/auth/logout`, { method: "POST" }), access, port, "out", ada);
  expect(Object.keys(set(behind!.cookies))).not.toContain("__Host-out");

  const start = async (cookie: Record<string, string>) => {
    const a = responded(await gate(req(`${SHELL}/_edge/sign-in`, { dest: "document", cookie }), sso, port));
    return { prompt: new URL(a.headers.location).searchParams.get("prompt"), state: a };
  };
  expect((await start({})).prompt).toBeNull();
  const marked = await start({ "__Host-out": "1" });
  expect(marked.prompt).toBe("select_account");

  // The sign-in that follows ends the mark, with the state.
  const state = new URL(marked.state.headers.location).searchParams.get("state")!;
  const q = req(`${SHELL}/_edge/callback?code=c&state=${state}`, {
    dest: "document",
    cookie: { "__Host-signin": set(marked.state.cookies)["__Host-signin"].value, "__Host-out": "1" },
  });
  const signed = responded(await signedIn(q, sso, port, ADA));
  expect(signed.status).toBe(302);
  expect(set(signed.cookies)["__Host-out"]).toEqual({ value: "", attrs: ENDED });
});

test("where a sign-out ends: the gate answers directly with no sign-in, and nothing else of the app does", async () => {
  const at = `${SHELL}/auth/signed-out`;
  for (const url of [at, `${at}?end`]) {
    const page = responded(await gate(req(url, { dest: "document" }), sso, port));
    expect([
      page.status,
      page.headers["content-type"],
      page.headers["cache-control"],
      page.headers["content-security-policy"],
      page.body.includes("<h1>You signed out</h1>"),
    ]).toEqual([
      200,
      "text/html; charset=utf-8",
      "no-store",
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      true,
    ]);
  }
  // A person's request goes on as theirs: Erga sends them on to the app.
  const signed = forwarded(await gate(req(at, { dest: "document", cookie: { "__Host-erga": await shellCookie(sso) } }), sso, port));
  expect(signed).toMatchObject({ kind: "person", sub: ADA.sub });
  // Only that address, and only a GET.
  for (const q of [
    req(`${at}/more`, { dest: "document" }),
    req(`${SHELL}/auth/signed-outs`, { dest: "document" }),
    req(`${SHELL}/auth/logout`, { dest: "document" }),
  ]) {
    const a = responded(await gate(q, sso, port));
    expect([a.status, a.headers.location.startsWith("/_edge/sign-in?")]).toEqual([302, true]);
  }
  expect(responded(await gate(req(at, { method: "POST" }), sso, port)).status).toBe(401);
  // A document's host forwards as nobody (no sign-out page or cookies there).
  expect(forwarded(await gate(req("https://abc12345-ada.pages.example.net/auth/signed-out", { dest: "document" }), sso, port))).toEqual({
    kind: "none",
  });
  // Behind Access the page is Access's own sign-out: without it the next page comes with Access's proof again.
  const behind = responded(await gate(req(`${at}?end`, { dest: "document" }), access, port));
  expect([behind.status, behind.headers.location]).toEqual([302, "/cdn-cgi/access/logout"]);
});

test("the provider's own sign-out: the gate redirects directly on /auth/signed-out?end without forwarding to Erga", async () => {
  const at = req(`${SHELL}/auth/signed-out?end`, { dest: "document" });
  const a = responded(await gate(at, withEnd, port));
  expect([a.status, a.headers.location, a.headers["cache-control"], a.headers["referrer-policy"], a.cookies]).toEqual([
    302,
    `${END}?client_id=client-1&post_logout_redirect_uri=${encodeURIComponent(`${SHELL}/auth/signed-out`)}`,
    "no-store",
    "no-referrer",
    [],
  ]);
  // Custom sign-out return parameter (e.g. logout_uri): replaces post_logout_redirect_uri.
  const withLogoutUri = { ...withEnd, idp: { sso: { ...IDP, end: END, logoutParam: "logout_uri" } } };
  const custom = responded(await gate(at, withLogoutUri, port));
  expect([custom.status, custom.headers.location]).toEqual([
    302,
    `${END}?client_id=client-1&logout_uri=${encodeURIComponent(`${SHELL}/auth/signed-out`)}`,
  ]);
  // Without ?end: returns the signed-out HTML page directly (never loops back to the provider).
  const landed = responded(await gate(req(`${SHELL}/auth/signed-out`, { dest: "document" }), withEnd, port));
  expect([landed.status, landed.body.includes("<h1>You signed out</h1>")]).toEqual([200, true]);
  // No provider's sign-out: the page is the answer. Open (multi-provider) forwards as nobody; behind Access redirects to Access logout.
  expect(responded(await gate(at, sso, port)).status).toBe(200);
  expect(forwarded(await gate(at, { ...oauth, idp: { github: { ...IDP, end: END }, google: IDP } }, port))).toEqual({ kind: "none" });
  expect(responded(await gate(at, access, port)).headers.location).toBe("/cdn-cgi/access/logout");
  // after("end") is gone (returns null).
  expect(await after(at, withEnd, port, "end")).toBeNull();
});

test("legacy accept host sign-out endpoint is deleted (404 everywhere)", async () => {
  for (const [host, cfg] of [
    [ACCEPT, sso],
    [ACCEPT, oauth],
    ["https://accept.pages.erga.example.com", near],
  ] as const) {
    expect(responded(await gate(req(`${host}/_edge/sign-out`, { dest: "document" }), cfg, port)).status).toBe(404);
    expect(responded(await gate(req(`${host}/_edge/sign-out`, { dest: "iframe" }), cfg, port)).status).toBe(404);
  }
});
