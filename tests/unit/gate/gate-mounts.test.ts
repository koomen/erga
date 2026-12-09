// The gate inside a Worker (gate/mounts/web.ts): the same core behind a Worker's requests, with the organization's
// sign-in (gate/sso.ts: an OIDC issuer, or Cloudflare Access in front), and where anyone may come in. Each runs a
// whole sign-in and hand-off, through a pretend browser that keeps cookies as a browser does. (The gate in front, on
// CloudFront: tests/unit/gate/gate-cloudfront.test.ts.)

import { beforeAll, describe, expect, test } from "bun:test";
import { accessOf } from "../../../gate/access.ts";
import { ACCESS_OPEN, ASK, CALLER, type Caller, type Config, FRONT, open, seal, TOKEN } from "../../../gate/core.ts";
import { fromFront, handle, type Mount, readCaller } from "../../../gate/mounts/web.ts";
import { oidcExchange } from "../../../gate/oidc.ts";
import { webPort as port } from "../../../gate/port.ts";
import { ssoOf } from "../../../gate/sso.ts";
import { browser, insideMount } from "../../helpers/gate.ts";
import { b64, CONTENT, IDP, idToken, ISSUER, issuer, KEY, PAGE, SHELL } from "../../helpers/gate-mounts.ts";

/** A pretend Erga: it says who the gate named, and what reached it. */
function erga() {
  const seen: Request[] = [];
  const fetch = async (request: Request): Promise<Response> => {
    seen.push(request);
    const url = new URL(request.url);
    const who = readCaller(request, port);
    const headers = new Headers({ "content-type": "application/json" });
    const ask = url.searchParams.get("ask");
    if (ask) headers.set(ASK, ask);
    if (url.pathname == "/oauth/authorize" && request.method == "POST") headers.set(ASK, "code grant1");
    // (As Erga's page at a sign-out's end does: server/identity/sign-in.ts.)
    if (url.pathname == "/auth/signed-out" && url.searchParams.has("end")) headers.set(ASK, "end");
    return new Response(
      JSON.stringify({ who, cookie: request.headers.get("cookie"), authorization: request.headers.get("authorization") }),
      { headers }
    );
  };
  return { fetch, seen };
}

const OIDC = { oidc: { issuer: ISSUER, authorize: IDP.authorize, token: IDP.token, client: IDP.client } };
/** The gate inside a Worker, with the organization's sign-in: an issuer (the default), or Access. */
const inside = (upstream: { fetch: (request: Request) => Promise<Response> }, ask: typeof fetch, sso: object = OIDC) =>
  insideMount({ key: KEY, shell: SHELL, content: CONTENT, sso, secret: "idp-secret", ask, upstream: upstream.fetch });
const whoOf = async (answer: Response) => (await answer.json()) as { who: Caller; cookie: string | null; authorization: string | null };

describe("the gate inside a Worker, with the organization's sign-in: an OIDC issuer", () => {
  const setUp = () => {
    const upstream = erga();
    const traded: URLSearchParams[] = [];
    const mount = inside(upstream, issuer(traded));
    return { upstream, traded, mount, b: browser((r) => handle(r, mount)) };
  };

  /** Through the issuer's page (which this pretends): the callback, with the state the sign-in started with. */
  async function signIn(b: ReturnType<typeof browser>, code = "good") {
    const started = await b.go(`https://${SHELL}/documents`);
    // The issuer's own address: not the gate's to answer.
    expect(started.status).toBe(404);
    const at = new URL(`https://${b.trail.at(-1)}`);
    expect(at.host).toBe("idp.example.com");
    const state = b.cookie("__Host-signin", SHELL)!;
    const st = await open<{ s: string }>(port, KEY, "i", state.value, Date.now() / 1000);
    return b.go(`https://${SHELL}/_edge/callback?code=${code}&state=${st!.s}`);
  }

  test("nothing reaches Erga on the shell with no proof; content hosts always go on as nobody", async () => {
    const { upstream, mount } = setUp();
    expect((await handle(new Request(`https://${SHELL}/api/tools/x`, { method: "POST" }), mount)).status).toBe(401);
    expect((await handle(new Request("https://other.example.org/"), mount)).status).toBe(404);
    expect(upstream.seen.length).toBe(0);
    const doc = await handle(new Request(PAGE), mount);
    expect((await whoOf(doc)).who).toEqual({ kind: "none" });
    expect(doc.headers.getSetCookie()).toEqual([]);
  });

  test("a signed-in person's POST that another origin's page sent never reaches Erga; a frame with no proof is not sent to sign in", async () => {
    const { b, upstream, mount } = setUp();
    await signIn(b);
    const before = upstream.seen.length;
    const post = (headers: Record<string, string>) => b.go(`https://${SHELL}/api/tools/x`, { method: "POST", dest: "empty", headers });
    const elsewhere: Record<string, string>[] = [
      { "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "same-site" },
      { origin: "https://evil.example.org" },
    ];
    for (const from of elsewhere) {
      const answer = await post(from);
      expect([answer.status, await answer.text()]).toEqual([403, "Only this site's own pages may do this."]);
    }
    expect(upstream.seen.length).toBe(before);
    const own = await post({ "sec-fetch-site": "same-origin", origin: `https://${SHELL}` });
    expect((await whoOf(own)).who).toMatchObject({ kind: "person", sub: "sub-ada" });
    // A frame with no proof: a 401, at a page and at the sign-in's own address. A tab goes to sign in.
    for (const path of ["/documents", "/_edge/sign-in"]) {
      const at = `https://${SHELL}${path}`;
      const frame = await handle(new Request(at, { headers: { "sec-fetch-dest": "iframe" } }), mount);
      expect([frame.status, frame.headers.get("location"), frame.headers.getSetCookie()]).toEqual([401, null, []]);
      expect((await handle(new Request(at, { headers: { "sec-fetch-dest": "document" } }), mount)).status).toBe(302);
    }
  });

  test("sign-in, then the shell as the person: Erga hears the caller, and none of the gate's cookies", async () => {
    const { b, traded, upstream } = setUp();
    const answer = await signIn(b);
    expect(traded[0].get("redirect_uri")).toBe(`https://${SHELL}/_edge/callback`);
    expect(traded[0].get("code_verifier")).toMatch(/^[\w-]{43}$/);
    const said = await whoOf(answer);
    expect(said.who).toMatchObject({ kind: "person", p: "sso", sub: "sub-ada", email: "ada@example.com", name: "Ada" });
    expect(said.cookie).toBeNull();
    expect(new URL(upstream.seen.at(-1)!.url).pathname).toBe("/documents");
    expect(b.cookie("__Host-signin", SHELL)).toBeUndefined();
    expect(b.cookie("__Host-erga", SHELL)).toBeDefined();
    expect(b.cookie("__Host-vouch", SHELL)).toBeUndefined();
  });

  test("Erga's own cookies pass; a caller's header from outside never does", async () => {
    const { b, mount, upstream } = setUp();
    await signIn(b);
    const shell = b.cookie("__Host-erga", SHELL)!.value;
    const forged = Buffer.from(
      JSON.stringify({ kind: "person", p: "sso", sub: "sub-admin", email: "root@example.com", name: "Root", i: 1 })
    ).toString("base64url");
    const answer = await handle(
      new Request(`https://${SHELL}/x`, {
        headers: { cookie: `erga_join=abc; __Host-erga=${shell}; theme=dark`, [CALLER]: forged, [ASK]: "out" },
      }),
      mount
    );
    const said = await whoOf(answer);
    expect(said.who).toMatchObject({ sub: "sub-ada" });
    expect(said.cookie).toBe("erga_join=abc; theme=dark");
    expect(upstream.seen.at(-1)!.headers.get(ASK)).toBeNull();
    // The key of a gate in front is no header of a request from outside: it never goes on.
    await handle(new Request(`https://${SHELL}/x`, { headers: { cookie: `__Host-erga=${shell}`, [FRONT]: "a guess" } }), mount);
    expect(upstream.seen.at(-1)!.headers.get(FRONT)).toBeNull();
    // With no proof at all, the forged header gets nowhere.
    expect((await handle(new Request(`https://${SHELL}/x`, { headers: { [CALLER]: forged } }), mount)).status).toBe(401);
  });

  test("no header of the gate's own goes on to Erga as a client wrote it", async () => {
    const { b, mount, upstream } = setUp();
    await signIn(b);
    const names = ["caller", "gate", "form", "token", "front", "wire", "exchange", "identity"].map((n) => `x-erga-${n}`);
    const headers = Object.fromEntries(names.map((n) => [n, "written-by-the-client"]));
    await handle(
      new Request(`https://${SHELL}/x`, { headers: { ...headers, cookie: `__Host-erga=${b.cookie("__Host-erga", SHELL)!.value}` } }),
      mount
    );
    const got = upstream.seen.at(-1)!.headers;
    expect(names.filter((n) => got.get(n) == "written-by-the-client")).toEqual([]);
    expect(readCaller(upstream.seen.at(-1)!, port)).toMatchObject({ kind: "person", sub: "sub-ada" });
  });

  test("a sign-in the issuer refuses signs nobody in", async () => {
    const { b, upstream } = setUp();
    const answer = await signIn(b, "bad");
    expect(answer.status).toBe(400);
    expect(b.cookie("__Host-erga", SHELL)).toBeUndefined();
    expect(upstream.seen.length).toBe(0);
    // The sign-in ended: so did its state.
    expect(b.cookie("__Host-signin", SHELL)).toBeUndefined();
  });

  test("the page for a sign-in that the issuer refuses reaches a browser as text, with the state's end: through a real server", async () => {
    const { b, mount } = setUp();
    await b.go(`https://${SHELL}/documents`);
    const signin = b.cookie("__Host-signin", SHELL)!.value;
    const st = await open<{ s: string }>(port, KEY, "i", signin, Date.now() / 1000);
    const callback = () =>
      new Request(`https://${SHELL}/_edge/callback?code=bad&state=${st!.s}`, {
        headers: { cookie: `__Host-signin=${signin}`, "sec-fetch-dest": "document" },
      });
    // (A copy of the mount's page loses the content type that its text gave it, and a browser shows no page then.)
    const server = Bun.serve({ port: 0, fetch: () => handle(callback(), mount) });
    try {
      const answer = await fetch(`http://localhost:${server.port}/`);
      expect([answer.status, answer.headers.get("content-type"), await answer.text()]).toEqual([
        400,
        "text/plain;charset=utf-8",
        "Sign-in didn't work. Try again.",
      ]);
      expect(answer.headers.getSetCookie()).toEqual(["__Host-signin=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax"]);
    } finally {
      server.stop(true);
    }
  });

  test("the issuer says no: a page, not a redirect into the same sign-in; the state ends", async () => {
    const { b, upstream } = setUp();
    await b.go(`https://${SHELL}/documents`);
    const st = await open<{ s: string }>(port, KEY, "i", b.cookie("__Host-signin", SHELL)!.value, Date.now() / 1000);
    b.trail.length = 0;
    const answer = await b.go(`https://${SHELL}/_edge/callback?error=access_denied&state=${st!.s}`);
    expect([answer.status, await answer.text()]).toEqual([403, `The sign-in was refused. To try again, open https://${SHELL}/`]);
    expect(b.trail).toEqual([`${SHELL}/_edge/callback`]);
    expect(b.cookie("__Host-signin", SHELL)).toBeUndefined();
    expect(upstream.seen.length).toBe(0);
  });

  test("content hosts always forward as nobody with zero cookies, and legacy hand-off paths return 404", async () => {
    const { b, mount } = setUp();
    await signIn(b);
    b.trail.length = 0;
    const first = await b.go(PAGE, { frame: true });
    expect((await whoOf(first)).who).toEqual({ kind: "none" });
    expect(b.trail).toEqual([`abc12345-ada.${CONTENT}/t/pass/`]);
    expect(b.cookie("member", `x.${CONTENT}`)).toBeUndefined();
    expect(b.cookie("nonce", `x.${CONTENT}`)).toBeUndefined();
    for (const url of [
      `https://${SHELL}/_edge/vouch?back=${encodeURIComponent(PAGE)}&n=${"a".repeat(43)}`,
      `https://accept.${CONTENT}/_edge/accept?ticket=x&back=${encodeURIComponent(PAGE)}`,
      `https://accept.${CONTENT}/_edge/sign-out`,
    ]) {
      expect((await handle(new Request(url), mount)).status).toBe(404);
    }
  });

  test("an agent: authorize in the browser, the code for a token, the token on /mcp", async () => {
    const { b, mount, upstream } = setUp();
    await signIn(b);
    const verifier = "v".repeat(43);
    const query = new URLSearchParams({
      response_type: "code",
      client_id: "claude-code",
      redirect_uri: "http://localhost:8123/callback",
      state: "st",
      code_challenge: await port.sha256(verifier),
      code_challenge_method: "S256",
    });
    const shell = `__Host-erga=${b.cookie("__Host-erga", SHELL)!.value}`;
    const approved = await handle(
      new Request(`https://${SHELL}/oauth/authorize?${query}`, { method: "POST", headers: { cookie: shell } }),
      mount
    );
    expect(approved.status).toBe(302);
    expect(approved.headers.get(ASK)).toBeNull();
    const code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: "claude-code",
      redirect_uri: "http://localhost:8123/callback",
      code_verifier: verifier,
      code,
    });
    const traded = await handle(
      new Request(`https://${SHELL}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
      }),
      mount
    );
    expect(traded.status).toBe(200);
    const tokens = (await traded.json()) as { access_token: string; refresh_token: string };
    const before = upstream.seen.length;
    const said = await whoOf(
      await handle(
        new Request(`https://${SHELL}/mcp`, { method: "POST", headers: { authorization: `Bearer ${tokens.access_token}` } }),
        mount
      )
    );
    // (With the mark of the code's exchange: tests/unit/gate/gate-agents.test.ts.)
    expect(said.who).toEqual({ kind: "agent", p: "sso", sub: "sub-ada", g: "grant1", x: expect.stringMatching(/^[\w-]{16}$/) });
    // The token itself never reaches Erga; the token endpoint never does at all.
    expect(said.authorization).toBeNull();
    expect(upstream.seen.length).toBe(before + 1);
    // A body that is not a form, or too long, is no grant.
    const wrong = await handle(
      new Request(`https://${SHELL}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(Object.fromEntries(body)),
      }),
      mount
    );
    expect(wrong.status).toBe(400);
  });

  test("a token made on the page comes back in a header, for a person only", async () => {
    const { b, mount } = setUp();
    await signIn(b);
    const shell = `__Host-erga=${b.cookie("__Host-erga", SHELL)!.value}`;
    const end = Math.floor(Date.now() / 1000) + 3600;
    const made = await handle(
      new Request(`https://${SHELL}/tokens/new?ask=${encodeURIComponent(`token grant7 ${end}`)}`, {
        method: "POST",
        headers: { cookie: shell },
      }),
      mount
    );
    const token = made.headers.get(TOKEN)!;
    expect(await open(port, KEY, "a", token, Date.now() / 1000)).toMatchObject({ sub: "sub-ada", g: "grant7", e: end });
    const byAgent = await handle(
      new Request(`https://${SHELL}/tokens/new?ask=${encodeURIComponent(`token grant8 ${end}`)}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      }),
      mount
    );
    expect(byAgent.headers.get(TOKEN)).toBeNull();
  });

  test("two tabs sign in at once: both come back signed in", async () => {
    const { b } = setUp();
    await b.go(`https://${SHELL}/documents`);
    const one = await open<{ s: string }>(port, KEY, "i", b.cookie("__Host-signin", SHELL)!.value, Date.now() / 1000);
    await b.go(`https://${SHELL}/ada/notes`);
    const two = await open<{ s: string; x: string }>(port, KEY, "i", b.cookie("__Host-signin", SHELL)!.value, Date.now() / 1000);
    expect([two!.s, two!.x]).toEqual([one!.s, "/ada/notes"]);
    const first = await b.go(`https://${SHELL}/_edge/callback?code=good&state=${one!.s}`);
    expect((await whoOf(first)).who).toMatchObject({ kind: "person", sub: "sub-ada" });
    b.trail.length = 0;
    const second = await b.go(`https://${SHELL}/_edge/callback?code=good&state=${two!.s}`);
    expect((await whoOf(second)).who).toMatchObject({ kind: "person", sub: "sub-ada" });
    expect(b.trail).toEqual([`${SHELL}/_edge/callback`, `${SHELL}/`]);
  });

  test("sign-out ends the shell cookie, runs the issuer's own sign-out, and the last page needs no sign-in", async () => {
    const END = "https://idp.example.com/logout";
    const upstream = erga();
    const mount = inside(upstream, issuer(), { oidc: { ...OIDC.oidc, end: END } });
    const b = browser((r) => handle(r, mount));
    await signIn(b);
    await b.go(`https://${SHELL}/auth/logout?ask=out`, { method: "POST" });
    expect(b.cookie("__Host-erga", SHELL)).toBeUndefined();
    expect(b.cookie("__Host-out", SHELL)?.value).toBe("1");
    b.trail.length = 0;
    const asked: string[] = [];
    const answer = await handle(new Request(`https://${SHELL}/auth/signed-out?end`, { headers: { "sec-fetch-dest": "document" } }), {
      ...mount,
      upstream: async (r) => (asked.push(r.url), upstream.fetch(r)),
    });
    // The gate answers /auth/signed-out?end directly without calling Erga.
    expect([answer.status, answer.headers.get(ASK), asked]).toEqual([302, null, []]);
    const to = new URL(answer.headers.get("location")!);
    expect(`${to.origin}${to.pathname}`).toBe(END);
    expect(Object.fromEntries(to.searchParams)).toEqual({
      client_id: "client-1",
      post_logout_redirect_uri: `https://${SHELL}/auth/signed-out`,
    });
    // The tab: /auth/signed-out?end goes straight to the issuer (not the gate's to answer: 404 here).
    await b.go(`https://${SHELL}/auth/signed-out?end`);
    expect(b.trail).toEqual([`${SHELL}/auth/signed-out`, "idp.example.com/logout"]);
    // The issuer sends the tab back: the gate answers directly with the signed-out HTML, never reaching Erga.
    b.trail.length = 0;
    const last = await b.go(`https://${SHELL}/auth/signed-out`);
    expect([last.status, (await last.text()).includes("<h1>You signed out</h1>"), b.trail]).toEqual([
      200,
      true,
      [`${SHELL}/auth/signed-out`],
    ]);
    // The next sign-in asks the issuer which account, and ends the sign-out mark.
    const start = await handle(
      new Request(`https://${SHELL}/_edge/sign-in`, { headers: { "sec-fetch-dest": "document", cookie: "__Host-out=1" } }),
      mount
    );
    expect(new URL(start.headers.get("location")!).searchParams.get("prompt")).toBe("select_account");
    await signIn(b);
    expect(b.cookie("__Host-out", SHELL)).toBeUndefined();
    // An issuer with no sign-out of its own: the gate returns the signed-out HTML directly.
    const plain = setUp();
    const page = await plain.b.go(`https://${SHELL}/auth/signed-out?end`);
    expect([page.status, page.headers.get(ASK), plain.b.trail]).toEqual([200, null, [`${SHELL}/auth/signed-out`]]);
  });

  test("the deploy's values are checked: values that name no sign-in throw", () => {
    const good = JSON.stringify(OIDC);
    expect(ssoOf(good, "idp-secret").idp).toEqual({ sso: { authorize: IDP.authorize, client: "client-1", scope: "openid email profile" } });
    // An issuer needs its client's secret, and each of its addresses over https.
    expect(() => ssoOf(good, "")).toThrow("SSO_CLIENT_SECRET");
    for (const part of ["issuer", "authorize", "token", "client"])
      expect(() => ssoOf(JSON.stringify({ oidc: { ...OIDC.oidc, [part]: "" } }), "s")).toThrow('"oidc"');
    expect(() => ssoOf(JSON.stringify({ oidc: { ...OIDC.oidc, token: "http://idp.example.com/token" } }), "s")).toThrow('"oidc"');
    // The issuer's own sign-out, where it publishes one: https too, and the gate's to know.
    const end = "https://idp.example.com/logout";
    expect(ssoOf(JSON.stringify({ oidc: { ...OIDC.oidc, end } }), "s").idp).toEqual({
      sso: { authorize: IDP.authorize, client: "client-1", scope: "openid email profile", end },
    });
    for (const bad of ["http://idp.example.com/logout", "/logout", 7])
      expect(() => ssoOf(JSON.stringify({ oidc: { ...OIDC.oidc, end: bad } }), "s")).toThrow('"end"');
    // Access needs the team and the application's tag; one sign-in, never both, never none.
    const access = { team: "team1", aud: "a".repeat(64) };
    expect(ssoOf(JSON.stringify({ access }), "").idp).toBe("access");
    for (const bad of [{ team: "team1" }, { aud: access.aud }, { team: "Team 1", aud: access.aud }, { team: "team1", aud: "tag" }])
      expect(() => ssoOf(JSON.stringify({ access: bad }), "")).toThrow('"access"');
    for (const bad of ["", "{}", "null", "junk", JSON.stringify({ access, ...OIDC })]) expect(() => ssoOf(bad, "s")).toThrow("SSO must be");
  });

  test("a gate in front: only a request with its key passes, and the key ends there", () => {
    const key = "the-key-that-erga-has-too-".repeat(2);
    const ask = (sent?: string) =>
      fromFront(new Request(`https://${SHELL}/x`, { headers: sent == null ? {} : { [FRONT]: sent, other: "kept" } }), key);
    for (const sent of [undefined, "", key.slice(0, -1), `${key}x`, key.toUpperCase()]) expect(ask(sent)).toBeNull();
    const through = ask(key)!;
    expect([through.headers.get(FRONT), through.headers.get("other"), through.url]).toEqual([null, "kept", `https://${SHELL}/x`]);
    // A key too short to be a secret is no key.
    expect(fromFront(new Request(`https://${SHELL}/x`, { headers: { [FRONT]: "short" } }), "short")).toBeNull();
  });
});

describe("the code exchange with an OIDC issuer", () => {
  const X = { code: "good", verifier: "v".repeat(43), redirect: `https://${SHELL}/_edge/callback` };
  const withToken = (claims: Record<string, unknown> | null): typeof fetch =>
    (async () => (claims ? Response.json({ id_token: idToken(claims) }) : new Response("{}", { status: 400 }))) as unknown as typeof fetch;
  const oidc = { ...IDP, secret: "idp-secret" };

  test("the ID token's claims name the person", async () => {
    expect(await oidcExchange("sso", oidc, X, issuer())).toEqual({ p: "sso", sub: "sub-ada", email: "ada@example.com", name: "Ada" });
  });

  test("refused: the issuer's no, another issuer's token, another client's, an ended one, no subject", async () => {
    const ada = { sub: "sub-ada", email: "ada@example.com" };
    expect(await oidcExchange("sso", oidc, X, withToken(null))).toBeNull();
    expect(await oidcExchange("sso", oidc, X, withToken({ ...ada, iss: "https://evil.example.org" }))).toBeNull();
    expect(await oidcExchange("sso", oidc, X, withToken({ ...ada, aud: "another-client" }))).toBeNull();
    expect(await oidcExchange("sso", oidc, X, withToken({ ...ada, exp: Date.now() / 1000 - 1 }))).toBeNull();
    expect(await oidcExchange("sso", oidc, X, withToken({ email: "ada@example.com" }))).toBeNull();
    expect(
      await oidcExchange("sso", oidc, X, (async () => Response.json({ id_token: "not-a-jwt" })) as unknown as typeof fetch)
    ).toBeNull();
    expect(await oidcExchange("sso", oidc, X, (async () => Promise.reject(new Error("down"))) as unknown as typeof fetch)).toBeNull();
  });

  test("an address counts only when the issuer says it verified it; the person still signs in by their subject", async () => {
    const emailWith = async (claims: Record<string, unknown>) =>
      (await oidcExchange("sso", oidc, X, withToken({ sub: "s", email: "x@example.com", ...claims })))!.email;
    expect(await oidcExchange("sso", oidc, X, withToken({ sub: "s", email: "x@example.com", email_verified: false }))).toEqual({
      p: "sso",
      sub: "s",
      email: "",
      name: "",
    });
    // No claim at all says nothing: not verified. Only true, or the text "true" (some issuers send text).
    expect(await emailWith({})).toBe("");
    for (const said of ["false", "yes", 1, null, "TRUE"]) expect(await emailWith({ email_verified: said })).toBe("");
    expect(await emailWith({ email_verified: true })).toBe("x@example.com");
    expect(await emailWith({ email_verified: "true" })).toBe("x@example.com");
  });
  test("refused: a token that is not valid yet, and one for several audiences that names no authorized party, or another client", async () => {
    const ada = { sub: "sub-ada", email: "ada@example.com" };
    const soon = Math.floor(Date.now() / 1000);
    // Not valid for another hour (RFC 7519 4.1.5). The issuer's clock may be a little ahead of this server's.
    expect(await oidcExchange("sso", oidc, X, withToken({ ...ada, nbf: soon + 3600 }))).toBeNull();
    expect(await oidcExchange("sso", oidc, X, withToken({ ...ada, nbf: soon + 30 }))).toMatchObject({ sub: "sub-ada" });
    expect(await oidcExchange("sso", oidc, X, withToken({ ...ada, nbf: soon - 30 }))).toMatchObject({ sub: "sub-ada" });
    // Several audiences: the authorized party is this client (OpenID Connect Core 3.1.3.7, 4 and 5).
    const both = [IDP.client, "another-client"];
    expect(await oidcExchange("sso", oidc, X, withToken({ ...ada, aud: both }))).toBeNull();
    expect(await oidcExchange("sso", oidc, X, withToken({ ...ada, aud: both, azp: "another-client" }))).toBeNull();
    expect(await oidcExchange("sso", oidc, X, withToken({ ...ada, azp: "another-client" }))).toBeNull();
    expect(await oidcExchange("sso", oidc, X, withToken({ ...ada, aud: both, azp: IDP.client }))).toMatchObject({ sub: "sub-ada" });
    expect(await oidcExchange("sso", oidc, X, withToken({ ...ada, azp: IDP.client }))).toMatchObject({ sub: "sub-ada" });
  });

  test("a callback that names another issuer is a mix-up: nothing is traded; this issuer's name, or none, is traded", async () => {
    let asked = 0;
    const counting = (async (...args: Parameters<typeof fetch>) => {
      asked++;
      return issuer()(...args);
    }) as typeof fetch;
    expect(await oidcExchange("sso", oidc, { ...X, iss: "https://evil.example.org" }, counting)).toBeNull();
    expect(asked).toBe(0);
    expect(await oidcExchange("sso", oidc, { ...X, iss: IDP.issuer }, counting)).toMatchObject({ sub: "sub-ada" });
    expect(await oidcExchange("sso", oidc, X, counting)).toMatchObject({ sub: "sub-ada" });
    expect(asked).toBe(2);
  });
});

describe("behind Cloudflare Access", () => {
  const ACCESS = { team: "team1", aud: "a1".repeat(32) };
  let keys: CryptoKeyPair, other: CryptoKeyPair, jwks: { keys: JsonWebKey[] };
  let asked = 0;
  const certs = (async (input: RequestInfo | URL) => {
    asked++;
    return String(input) == "https://team1.cloudflareaccess.com/cdn-cgi/access/certs"
      ? Response.json(jwks)
      : new Response("", { status: 404 });
  }) as typeof fetch;

  beforeAll(async () => {
    const make = () =>
      crypto.subtle.generateKey(
        { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
        true,
        ["sign", "verify"]
      );
    [keys, other] = await Promise.all([make(), make()]);
    jwks = { keys: [{ ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: "k1" } as JsonWebKey] };
  });

  async function proof(claims: Record<string, unknown> = {}, o: { key?: CryptoKey; alg?: string; kid?: string } = {}) {
    const head = b64({ alg: o.alg ?? "RS256", kid: o.kid ?? "k1" });
    const body = b64({
      iss: "https://team1.cloudflareaccess.com",
      aud: [ACCESS.aud],
      exp: Math.floor(Date.now() / 1000) + 600,
      sub: "sub-ada",
      email: "ada@example.com",
      ...claims,
    });
    const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", o.key ?? keys.privateKey, new TextEncoder().encode(`${head}.${body}`));
    return `${head}.${body}.${Buffer.from(sig).toString("base64url")}`;
  }
  const withProof = (jwt: string | null, url = `https://${SHELL}/documents`, headers: Record<string, string> = {}) =>
    new Request(url, { headers: { "sec-fetch-dest": "document", ...(jwt ? { "cf-access-jwt-assertion": jwt } : {}), ...headers } });

  test("the proof counts when the team signed it, for this application, before its end, and extracts oauth.client_id when present", async () => {
    expect(await accessOf(withProof(await proof()), ACCESS, certs)).toMatchObject({
      p: "access",
      sub: "sub-ada",
      email: "ada@example.com",
    });
    expect((await accessOf(withProof(await proof()), ACCESS, certs))?.oauthClient).toBeUndefined();
    expect(
      await accessOf(
        withProof(await proof({ oauth: { client_id: "cf-oauth-1", client_redirect_uri: "http://127.0.0.1/cb" } })),
        ACCESS,
        certs
      )
    ).toMatchObject({
      p: "access",
      sub: "sub-ada",
      email: "ada@example.com",
      oauthClient: "cf-oauth-1",
    });
    expect(await accessOf(withProof(null), ACCESS, certs)).toBeNull();
    expect(await accessOf(withProof(await proof({ aud: ["another-app"] })), ACCESS, certs)).toBeNull();
    expect(await accessOf(withProof(await proof({ iss: "https://team2.cloudflareaccess.com" })), ACCESS, certs)).toBeNull();
    expect(await accessOf(withProof(await proof({ exp: Math.floor(Date.now() / 1000) - 1 })), ACCESS, certs)).toBeNull();
    expect(await accessOf(withProof(await proof({}, { key: other.privateKey })), ACCESS, certs)).toBeNull();
    expect(await accessOf(withProof(await proof({}, { alg: "none" })), ACCESS, certs)).toBeNull();
    expect(await accessOf(withProof(await proof({}, { kid: "unknown" })), ACCESS, certs)).toBeNull();
    expect(await accessOf(withProof(await proof({ sub: "" })), ACCESS, certs)).toBeNull();
    // Not valid for another hour (RFC 7519 4.1.5); Access's own `nbf` is the time it signed.
    expect(await accessOf(withProof(await proof({ nbf: Math.floor(Date.now() / 1000) + 3600 })), ACCESS, certs)).toBeNull();
    expect(await accessOf(withProof(await proof({ nbf: Math.floor(Date.now() / 1000) - 5 })), ACCESS, certs)).toMatchObject({
      sub: "sub-ada",
    });
    const [h, b] = (await proof()).split(".");
    expect(await accessOf(withProof(`${h}.${b}.`), ACCESS, certs)).toBeNull();
    expect(await accessOf(withProof("junk"), ACCESS, certs)).toBeNull();
  });

  test("the team's keys are asked for once, not for each request", async () => {
    await accessOf(withProof(await proof()), ACCESS, certs);
    const before = asked;
    await accessOf(withProof(await proof()), ACCESS, certs);
    expect(asked).toBe(before);
  });

  test("the gate behind Access: the person on each request, content hosts as nobody, and no sign-in of its own", async () => {
    const upstream = erga();
    const mount = inside(upstream, certs, { access: ACCESS });
    const jwt = await proof({ name: "Ada" });
    const bypassed = (path: string) => ACCESS_OPEN.some((open) => path == open || path.startsWith(`${open}/`));
    const b = browser((r) =>
      handle(
        new URL(r.url).host == SHELL && !bypassed(new URL(r.url).pathname)
          ? new Request(r, { headers: { ...Object.fromEntries(r.headers), "cf-access-jwt-assertion": jwt } })
          : r,
        mount
      )
    );
    const said = await whoOf(await b.go(`https://${SHELL}/documents`));
    expect(said.who).toMatchObject({ kind: "person", p: "access", sub: "sub-ada", name: "Ada" });
    expect(upstream.seen.at(-1)!.headers.get("cf-access-jwt-assertion")).toBeNull();
    // Access's proof is in its cookies too: none of them goes on to Erga; another cookie does.
    const cookie = `CF_Authorization=${jwt}; CF_AppSession=abc; other=1; CF_Binding=x`;
    await handle(withProof(jwt, `https://${SHELL}/documents`, { cookie }), mount);
    expect(upstream.seen.at(-1)!.headers.get("cookie")).toBe("other=1");
    expect(b.cookie("__Host-erga", SHELL)).toBeUndefined();
    expect(b.cookie("__Host-vouch", SHELL)).toBeUndefined();
    expect((await whoOf(await b.go(PAGE, { frame: true }))).who).toEqual({ kind: "none" });
    expect((await handle(new Request(`https://${SHELL}/_edge/sign-in`), mount)).status).toBe(404);
    expect((await handle(new Request(`https://${SHELL}/_edge/callback?code=good&state=x`), mount)).status).toBe(404);
    // No proof, or a forged one: nothing reaches Erga.
    const before = upstream.seen.length;
    expect((await handle(withProof(null), mount)).status).toBe(401);
    expect((await handle(withProof(await proof({}, { key: other.privateKey })), mount)).status).toBe(401);
    // Only /api/health is bypassed behind Access; /_edge/vouch is 404; every OAuth, MCP, llms.txt and bridge route requires Access's proof.
    const open = async (path: string, init: RequestInit = {}) => (await handle(new Request(`https://${SHELL}${path}`, init), mount)).status;
    expect(ACCESS_OPEN).toEqual(["/api/health"]);
    const form = {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "grant_type=authorization_code&code=x",
    };
    expect([
      await open("/_edge/vouch"),
      await open("/.well-known/oauth-protected-resource"),
      await open("/.well-known/oauth-authorization-server"),
      await open("/oauth/token", form),
      await open("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }),
      await open("/oauth/device_authorization", { method: "POST" }),
      await open("/mcp", { method: "POST" }),
      await open("/mcp", { method: "POST", headers: { authorization: "Bearer a.forged.token" } }),
      await open("/llms.txt"),
      await open("/bridge/install.sh"),
    ]).toEqual([404, 401, 401, 401, 401, 401, 401, 401, 401, 401]);
    expect(upstream.seen.length).toBe(before);
    // An Access OAuth agent JWT (carrying oauth.client_id) reaches Erga as Caller.kind == "agent" with c = client_id.
    const agentJwt = await proof({ name: "Ada", oauth: { client_id: "cf-agent-42" } });
    const agentSaid = await whoOf(await handle(withProof(agentJwt, `https://${SHELL}/mcp`), mount));
    expect(agentSaid.who).toEqual({ kind: "agent", p: "access", sub: "sub-ada", g: "", c: "cf-agent-42" });
  });
});

describe("in Erga's own Worker (anyone may come in)", () => {
  test("no proof goes on as nobody, on the shell and on a document's host; a person as themselves", async () => {
    const upstream = erga();
    const config: Config = {
      key: KEY,
      shell: SHELL,
      content: CONTENT,
      https: true,
      open: true,
      idp: {},
      chooser: "/auth/sign-in",
      agents: "oauth",
    };
    const mount: Mount = {
      config: () => config,
      port,
      exchange: async () => new Response("no", { status: 400 }),
      upstream: upstream.fetch,
    };
    expect((await whoOf(await handle(new Request(`https://${SHELL}/ada/notes`), mount))).who).toEqual({ kind: "none" });
    expect((await whoOf(await handle(new Request(PAGE), mount))).who).toEqual({ kind: "none" });
    const shell = await seal(port, KEY, "s", { p: "github", sub: "1", email: "", name: "Ada", i: 1 }, Date.now() / 1000 + 60);
    const said = await whoOf(
      await handle(new Request(`https://${SHELL}/ada/notes`, { headers: { cookie: `__Host-erga=${shell}` } }), mount)
    );
    expect(said.who).toMatchObject({ kind: "person", p: "github", sub: "1" });
  });
});
