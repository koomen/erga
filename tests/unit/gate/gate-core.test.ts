// The gate's core (gate/core.ts): every path, and both sides of every check, with forged, expired and swapped values.
// No server and no browser: a request in, an answer out. (Its agents' side: tests/unit/gate/gate-agents.test.ts.)

import { describe, expect, test } from "bun:test";
import { after, type Config, GATE_COOKIES, HEALTH, open, seal, signedIn } from "../../../gate/core.ts";
import {
  access,
  ADA,
  forged,
  forwarded,
  gate,
  IDP,
  KEY,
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

describe("values", () => {
  test("a value opens only as its kind, under its key, before its end, unchanged", async () => {
    const v = await seal(port, KEY, "s", { sub: "a" }, now + 10);
    expect(v).toMatch(/^s\.[\w-]+\.[\w-]+$/);
    expect(await open<{ sub: string }>(port, KEY, "s", v, now)).toEqual({ sub: "a", e: now + 10 });
    expect(await open(port, KEY, "m", v, now)).toBeNull();
    expect(await open(port, "other-key", "s", v, now)).toBeNull();
    expect(await open(port, KEY, "s", v, now + 10)).toBeNull();
    expect(await open(port, KEY, "s", forged(v), now)).toBeNull();
    // One kind's signature under another kind's name.
    expect(await open(port, KEY, "m", `m.${v.split(".").slice(1).join(".")}`, now)).toBeNull();
    for (const bad of ["", "s", "s..", `${v}.x`, "s.e30.", "x".repeat(5000), undefined])
      expect(await open(port, KEY, "s", bad, now)).toBeNull();
  });

  test("a name outside ASCII comes back as it was", async () => {
    const v = await seal(port, KEY, "s", { name: "Zoë 木" }, now + 10);
    expect((await open<{ name: string }>(port, KEY, "s", v, now))?.name).toBe("Zoë 木");
  });
});

describe("the shell, SSO", () => {
  test("no proof: a page goes to sign in and comes back; anything else gets a 401 that names the metadata", async () => {
    const page = responded(await gate(req("https://erga.example.com/ada/notes?edit", { dest: "document" }), sso, port));
    expect(page.status).toBe(302);
    expect(page.headers.location).toBe(`/_edge/sign-in?next=${encodeURIComponent("/ada/notes?edit=")}`);
    for (const r of [
      req("https://erga.example.com/api/tools/x", { method: "POST" }),
      req("https://erga.example.com/mcp"),
      req("https://erga.example.com/x", { dest: "empty" }),
    ]) {
      const a = responded(await gate(r, sso, port));
      expect(a.status).toBe(401);
      expect(a.headers["www-authenticate"]).toBe(
        'Bearer resource_metadata="https://erga.example.com/.well-known/oauth-protected-resource"'
      );
    }
  });

  test("the health report, where the mount names it: a GET goes on as nobody with no proof; nothing else of the server does", async () => {
    // (The gate inside a Worker: the deployer asks the server's health after each deploy, and has no sign-in.)
    const inside = { ...sso, health: HEALTH };
    const health = (more: Parameters<typeof req>[1] = {}) => req("https://erga.example.com/api/health", more);
    expect(forwarded(await gate(health(), inside, port))).toEqual({ kind: "none" });
    // A proof that is no good changes nothing there: the report is nobody's.
    expect(forwarded(await gate(health({ cookie: { "__Host-shell": "s.bad.bad" }, bearer: "t.bad.bad" }), inside, port))).toEqual({
      kind: "none",
    });
    for (const r of [
      health({ method: "POST" }),
      req("https://erga.example.com/api/health/x"),
      req("https://erga.example.com/api/healthz"),
      req("https://erga.example.com/api/tools/whoami", { method: "POST" }),
    ])
      expect(responded(await gate(r, inside, port)).status).not.toBe(200);
    // Content host forwards as nobody (pagesSite handles/refuses /api/health on content hosts).
    expect(forwarded(await gate(req("https://x-ada.pages.example.net/api/health"), inside, port))).toEqual({ kind: "none" });
    // A mount that names no report (the gate in front, on AWS: the machine asks itself): a 401, as any other path.
    expect(responded(await gate(health(), sso, port)).status).toBe(401);
  });

  test("the shell cookie names the person; a forged, expired, other-key or other-kind one names nobody", async () => {
    const good = await shellCookie(sso);
    const who = forwarded(await gate(req("https://erga.example.com/documents", { cookie: { "__Host-erga": good } }), sso, port));
    expect(who).toEqual({ kind: "person", ...ADA, i: NOW, e: now + 3600 });
    const bad = [
      forged(good),
      await shellCookie(sso, ADA, now - 1),
      await shellCookie({ ...sso, key: "k2" }),
      await memberCookie(sso),
      await seal(port, KEY, "a", { ...ADA, g: "g1" }, now + 60),
    ];
    for (const cookie of bad) {
      const a = responded(
        await gate(req("https://erga.example.com/documents", { cookie: { "__Host-erga": cookie }, dest: "document" }), sso, port)
      );
      expect(a.status).toBe(302);
    }
  });

  test("two cookies with one name: any good one counts", async () => {
    const good = await shellCookie(sso);
    for (const pair of [
      ["junk", good],
      [good, "junk"],
      [forged(good), good],
    ])
      expect(forwarded(await gate(req("https://erga.example.com/", { cookie: { "__Host-erga": pair } }), sso, port)).kind).toBe("person");
  });

  test("a signed-in person sets zero frame/member cookies; unauthenticated SW navigations redirect to sign-in", async () => {
    const s = await shellCookie(sso, ADA, now + 7 * 3600, NOW - 5 * 3600_000);
    for (const r of [
      req("https://erga.example.com/", { cookie: { "__Host-erga": s }, dest: "document" }),
      req("https://erga.example.com/", { cookie: { "__Host-erga": s }, dest: "empty" }),
      req("https://erga.example.com/_home?edit", { cookie: { "__Host-erga": s }, dest: "empty", mode: "navigate" }),
      req("https://erga.example.com/_home?edit", {
        cookie: { "__Host-erga": s },
        dest: "empty",
        mode: "same-origin",
        accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      }),
    ]) {
      expect(await gate(r, sso, port)).toEqual({
        do: "forward",
        caller: { kind: "person", ...ADA, i: NOW - 5 * 3600_000, e: now + 7 * 3600 },
        cookies: [],
      });
    }
    // Unauthenticated service-worker navigations behind OIDC still redirect to sign-in rather than 401.
    for (const unauth of [
      req("https://erga.example.com/documents", { dest: "empty", mode: "navigate" }),
      req("https://erga.example.com/documents", { dest: "empty", mode: "same-origin", accept: "text/html,*/*;q=0.8" }),
    ])
      expect(responded(await gate(unauth, sso, port)).status).toBe(302);
  });

  test("a custom domain's published site is its own behind SSO too, with nobody; any other host is nothing", async () => {
    const withSite = { ...sso, sites: ["www.example.org"] };
    // (A proof of the shell's counts for nothing there: the site is nobody's.)
    const s = await shellCookie(sso);
    for (const r of [req("https://www.example.org/about"), req("https://www.example.org/", { cookie: { "__Host-erga": s } })])
      expect(forwarded(await gate(r, withSite, port))).toEqual({ kind: "none" });
    // The gate's own paths are not the site's.
    expect(responded(await gate(req("https://www.example.org/_edge/sign-in"), withSite, port)).status).toBe(404);
    for (const host of ["other.example.org", "x.www.example.org", "www.example.org.example.net"])
      expect(responded(await gate(req(`https://${host}/`), withSite, port)).status).toBe(404);
    expect(responded(await gate(req("https://www.example.org/"), sso, port)).status).toBe(404);
    // And where anyone may come in: a host that the deployment does not know is nothing (tests/unit/gate/gate-hosts.test.ts).
    expect(responded(await gate(req("https://www.example.org/"), oauth, port)).status).toBe(404);
  });

  test("the deny list refuses a person and their agent", async () => {
    const denied = { ...port, denied: (sub: string) => sub == "sub-ada" };
    const s = await shellCookie(sso);
    expect(responded(await gate(req("https://erga.example.com/", { cookie: { "__Host-erga": s } }), sso, denied)).status).toBe(401);
    const t = await seal(port, KEY, "a", { p: "sso", sub: "sub-ada", g: "g1" }, now + 60);
    expect(responded(await gate(req("https://erga.example.com/mcp", { bearer: t }), sso, denied)).status).toBe(401);
    expect(
      forwarded(
        await gate(
          req("https://erga.example.com/", { cookie: { "__Host-erga": await shellCookie(sso, { ...ADA, sub: "sub-bob" }) } }),
          sso,
          denied
        )
      ).kind
    ).toBe("person");
  });
});

describe("the shell, OAuth (anyone may come in)", () => {
  test("no proof goes on as nobody; a person as themselves", async () => {
    expect(await gate(req("https://erga.example.com/ada/notes"), oauth, port)).toEqual({
      do: "forward",
      caller: { kind: "none" },
      cookies: [],
    });
    const s = await shellCookie(oauth, { ...ADA, p: "github" });
    expect(forwarded(await gate(req("https://erga.example.com/", { cookie: { "__Host-erga": s } }), oauth, port))).toMatchObject({
      kind: "person",
      p: "github",
    });
  });

  test("a token that isn't good signs in nobody, whatever cookie comes with it", async () => {
    const s = await shellCookie(oauth);
    const a = responded(
      await gate(req("https://erga.example.com/api/tools/x", { bearer: "a.e30.nope", cookie: { "__Host-erga": s } }), oauth, port)
    );
    expect(a.status).toBe(401);
  });
});

describe("agent tokens", () => {
  test("a good token is the person's agent, by its grant; forged, expired, or another kind: 401", async () => {
    const t = await seal(port, KEY, "a", { p: "sso", sub: "sub-ada", g: "grant1" }, now + 60);
    expect(forwarded(await gate(req("https://erga.example.com/mcp", { method: "POST", bearer: t }), sso, port))).toEqual({
      kind: "agent",
      p: "sso",
      sub: "sub-ada",
      g: "grant1",
    });
    const refresh = await seal(port, KEY, "r", { p: "sso", sub: "sub-ada", g: "grant1", k: "c", u: now + 60 }, now + 60);
    for (const bad of [
      forged(t),
      await seal(port, KEY, "a", { p: "sso", sub: "sub-ada", g: "grant1" }, now),
      refresh,
      await shellCookie(sso),
    ]) {
      const refused = responded(await gate(req("https://erga.example.com/mcp", { method: "POST", bearer: bad }), sso, port));
      expect(refused.status).toBe(401);
      expect(refused.headers["www-authenticate"]).toBe(
        'Bearer resource_metadata="https://erga.example.com/.well-known/oauth-protected-resource", error="invalid_token"'
      );
    }
  });

  test("a token grants no caller on a content host (always forwarded as nobody)", async () => {
    const t = await seal(port, KEY, "a", { p: "sso", sub: "sub-ada", g: "grant1" }, now + 60);
    expect(await gate(req("https://abc-ada.pages.example.net/t/x/", { bearer: t }), sso, port)).toEqual({
      do: "forward",
      caller: { kind: "none" },
      cookies: [],
    });
  });
});

describe("sign-in", () => {
  const start = (c: Config, q = "") => gate(req(`https://erga.example.com/_edge/sign-in${q}`), c, port);

  test("the start goes to the issuer with a state and a PKCE challenge, and keeps both in the state cookie", async () => {
    const a = responded(await start(sso, "?next=/ada/notes"));
    const at = new URL(a.headers.location);
    expect(at.origin + at.pathname).toBe(IDP.authorize);
    expect(at.searchParams.get("client_id")).toBe("client-1");
    expect(at.searchParams.get("redirect_uri")).toBe("https://erga.example.com/_edge/callback");
    expect(at.searchParams.get("code_challenge_method")).toBe("S256");
    const c = set(a.cookies)["__Host-signin"];
    expect(c.attrs).toEqual(["Path=/", "Max-Age=600", "HttpOnly", "Secure", "SameSite=Lax"]);
    const st = await open<{ s: string; v: string; x: string; p: string }>(port, KEY, "i", c.value, now);
    expect(st).toMatchObject({ s: at.searchParams.get("state")!, x: "/ada/notes", p: "sso" });
    expect(await port.sha256(st!.v)).toBe(at.searchParams.get("code_challenge")!);
    expect(st!.v).toMatch(/^[\w-]{43}$/);
  });

  test("two requests get different states and verifiers", async () => {
    const one = responded(await gate(req("https://erga.example.com/_edge/sign-in", { id: "a" }), sso, port));
    const two = responded(await gate(req("https://erga.example.com/_edge/sign-in", { id: "b" }), sso, port));
    expect(new URL(one.headers.location).searchParams.get("state")).not.toBe(new URL(two.headers.location).searchParams.get("state"));
  });

  test("next is a path of this site only", async () => {
    for (const next of ["https://evil.example.org/", "//evil.example.org", "/\\evil.example.org", "javascript:alert(1)", "/a b"]) {
      const a = responded(await start(sso, `?next=${encodeURIComponent(next)}`));
      const st = await open<{ x: string }>(port, KEY, "i", set(a.cookies)["__Host-signin"].value, now);
      expect(st?.x).toBe("/");
    }
  });

  test("the issuer is by name where there are several; an unknown name is nothing", async () => {
    expect(responded(await start(oauth)).status).toBe(404);
    expect(responded(await start(oauth, "?idp=nope")).status).toBe(404);
    expect(responded(await start(oauth, "?idp=__proto__")).status).toBe(404);
    expect(responded(await start(oauth, "?idp=google")).status).toBe(302);
  });

  /** A sign-in started, and its callback's request. */
  async function callback(c: Config, o: { state?: string; query?: string; cookie?: string | string[] } = {}) {
    const a = responded(await start(c, "?next=/ada/notes"));
    const state = new URL(a.headers.location).searchParams.get("state")!;
    const cookie = set(a.cookies)["__Host-signin"].value;
    const q = req(`https://erga.example.com/_edge/callback?${o.query ?? "code=code-1"}&state=${o.state ?? state}`, {
      cookie: { "__Host-signin": o.cookie ?? cookie },
      id: "req-2",
    });
    return { q, cookie, state };
  }

  test("the callback with the browser's state asks the mount to trade the code, with the verifier", async () => {
    const { q, cookie } = await callback(sso);
    const st = await open<{ v: string }>(port, KEY, "i", cookie, now);
    expect(await gate(q, sso, port)).toEqual({
      do: "exchange",
      idp: "sso",
      code: "code-1",
      verifier: st!.v,
      redirect: "https://erga.example.com/_edge/callback",
      next: "/ada/notes",
      x: "",
    });
  });

  test("the callback refuses another state, no cookie, a forged cookie, and an old one", async () => {
    const other = await callback(sso, { state: "x".repeat(32) });
    expect(responded(await gate(other.q, sso, port)).status).toBe(400);
    const none = await callback(sso);
    expect(responded(await gate({ ...none.q, cookies: {} }, sso, port)).status).toBe(400);
    const bad = await callback(sso);
    expect(responded(await gate({ ...bad.q, cookies: { "__Host-signin": [forged(bad.cookie)] } }, sso, port)).status).toBe(400);
    const old = await callback(sso);
    expect(responded(await gate({ ...old.q, now: NOW + 601_000 }, sso, port)).status).toBe(400);
    // Another browser's sign-in (its state and its cookie do not match this one's).
    const mine = await callback(sso);
    const theirs = responded(await gate(req("https://erga.example.com/_edge/sign-in", { id: "theirs" }), sso, port));
    expect(
      responded(await gate({ ...mine.q, cookies: { "__Host-signin": [set(theirs.cookies)["__Host-signin"].value] } }, sso, port)).status
    ).toBe(400);
  });

  test("a sign-in canceled at the issuer goes back, with the state cleared and no exchange", async () => {
    const one = { ...oauth, idp: { sso: IDP } };
    const { q } = await callback(one, { query: "error=access_denied" });
    const a = responded(await gate(q, one, port));
    expect(a.status).toBe(302);
    expect(a.headers.location).toBe(`/auth/sign-in?next=${encodeURIComponent("/ada/notes")}&canceled=`);
    expect(set(a.cookies)["__Host-signin"].attrs).toContain("Max-Age=0");
  });

  test("signedIn sets only the shell cookie, clears state and sign-out mark, and goes on", async () => {
    const { q } = await callback(sso);
    const a = responded(await signedIn(q, sso, port, ADA));
    expect(a.status).toBe(302);
    expect(a.headers.location).toBe("/ada/notes");
    const c = set(a.cookies);
    expect(Object.keys(c)).toEqual(["__Host-erga", "__Host-signin", "__Host-out"]);
    expect(c["__Host-erga"].attrs).toEqual(["Path=/", `Max-Age=${30 * 86400}`, "HttpOnly", "Secure", "SameSite=Lax"]);
    expect<unknown>(await open(port, KEY, "s", c["__Host-erga"].value, now)).toEqual({ ...ADA, i: NOW, e: now + 30 * 86400 });
    expect(c["__Host-signin"].attrs).toContain("Max-Age=0");
    expect(c["__Host-out"].attrs).toContain("Max-Age=0");
    // The settings' hours (Config.hours), where they say: the shell cookie's life.
    const day = set(responded(await signedIn(q, { ...sso, hours: 24 }, port, ADA)).cookies);
    expect(day["__Host-erga"].attrs[1]).toBe("Max-Age=86400");
    // Erga's own next (the username step) in place of the sign-in's; never another site.
    expect(responded(await signedIn(q, sso, port, ADA, "/auth/username")).headers.location).toBe("/auth/username");
    expect(responded(await signedIn(q, sso, port, ADA, "https://evil.example.org")).headers.location).toBe("/");
  });

  test("signedIn counts only on the callback that proved its sign-in", async () => {
    const { q } = await callback(sso);
    // No state cookie; another path; another issuer's identity; no subject; another method.
    expect(responded(await signedIn({ ...q, cookies: {} }, sso, port, ADA)).status).toBe(400);
    expect(responded(await signedIn({ ...q, path: "/documents" }, sso, port, ADA)).status).toBe(400);
    expect(responded(await signedIn(q, sso, port, { ...ADA, p: "other" })).status).toBe(400);
    expect(responded(await signedIn(q, sso, port, { ...ADA, sub: "" })).status).toBe(400);
    expect(responded(await signedIn({ ...q, method: "POST" }, sso, port, ADA)).status).toBe(400);
    expect(responded(await signedIn({ ...q, query: { ...q.query, state: "nope" } }, sso, port, ADA)).status).toBe(400);
  });

  test("the gate's paths never go on to Erga, on any host or method", async () => {
    for (const url of [
      "https://erga.example.com/_edge/nope",
      "https://abc-ada.pages.example.net/_edge/accept",
      "https://erga.example.com/_edge/",
    ])
      expect(responded(await gate(req(url), sso, port)).status).toBe(404);
    expect(responded(await gate(req("https://erga.example.com/_edge/sign-in", { method: "POST" }), sso, port)).status).toBe(404);
  });
});

describe("content hosts (public parent-fetch loader, zero credentials)", () => {
  const PAGE = "https://abc12345-ada.pages.example.net/t/pass/index.html?x=1";
  const NEAR_PAGE = "https://abc12345-ada.pages.erga.example.com/t/pass/";

  test("every content host forwards as nobody with zero cookies, ignoring any cookie or bearer token", async () => {
    const s = await shellCookie(sso);
    const m = await memberCookie(sso);
    for (const cfg of [sso, oauth, access]) {
      for (const r of [
        req(PAGE, { dest: "iframe" }),
        req(PAGE, { dest: "document" }),
        req(PAGE, { dest: "empty", cookie: { "__Host-erga": s, member: m } }),
      ]) {
        expect(await gate(r, cfg, port)).toEqual({ do: "forward", caller: { kind: "none" }, cookies: [] });
      }
    }
    expect(await gate(req(NEAR_PAGE, { dest: "iframe", cookie: { member: m } }), near, port)).toEqual({
      do: "forward",
      caller: { kind: "none" },
      cookies: [],
    });
  });

  test("legacy hand-off endpoints (/_edge/vouch, /_edge/accept, /_edge/sign-out) return 404", async () => {
    const s = { "__Host-erga": await shellCookie(sso) };
    for (const url of [
      `https://erga.example.com/_edge/vouch?back=${encodeURIComponent(PAGE)}&n=${"a".repeat(43)}`,
      "https://accept.pages.example.net/_edge/accept?ticket=x",
      "https://accept.pages.example.net/_edge/sign-out",
      "https://accept.pages.erga.example.com/_edge/accept?ticket=x",
    ]) {
      expect(responded(await gate(req(url, { cookie: s }), sso, port)).status).toBe(404);
    }
  });
});

describe("behind Cloudflare Access", () => {
  const proof = { ...ADA, p: "access", e: now + 600 };

  test("the person is Access's, on each request: no shell cookie, no frame cookie, no sign-in, no callback", async () => {
    const a = await gate(req("https://erga.example.com/documents", { access: proof, dest: "document" }), access, port);
    if (a.do != "forward") throw new Error("not forwarded");
    expect(a.caller).toEqual({ kind: "person", ...ADA, p: "access", i: NOW, e: now + 600 });
    expect(a.cookies).toEqual([]);
    expect(responded(await gate(req("https://erga.example.com/_edge/sign-in"), access, port)).status).toBe(404);
    expect(responded(await gate(req("https://erga.example.com/_edge/callback?code=x&state=y"), access, port)).status).toBe(404);
  });

  test("the gate's own shell cookie counts for nothing there, and no proof (or an ended one) is a 401, never a redirect", async () => {
    const s = await shellCookie(access);
    for (const r of [
      req("https://erga.example.com/", { cookie: { "__Host-erga": s }, dest: "document" }),
      req("https://erga.example.com/", { access: { ...proof, e: now }, dest: "document" }),
    ])
      expect(responded(await gate(r, access, port)).status).toBe(401);
  });

  test("signedIn never signs there", async () => {
    expect(responded(await signedIn(req("https://erga.example.com/_edge/callback?code=x&state=y"), access, port, ADA)).status).toBe(400);
  });

  test("Access OAuth JWT is an agent; /_edge/vouch, Erga bearer tokens and OAuth endpoints are disabled", async () => {
    expect(responded(await gate(req("https://erga.example.com/_edge/vouch"), access, port)).status).toBe(404);
    // An Access JWT with oauthClient identifies an Access OAuth agent; one without identifies a person.
    const agentProof = { ...proof, oauthClient: "cf-client-1" };
    expect(forwarded(await gate(req("https://erga.example.com/mcp", { access: agentProof }), access, port))).toEqual({
      kind: "agent",
      p: "access",
      sub: "sub-ada",
      g: "",
      c: "cf-client-1",
    });
    // Erga-signed bearer tokens are ignored behind Access, and Erga's OAuth endpoints are disabled.
    const t = await seal(port, KEY, "a", { p: "access", sub: "sub-ada", g: "g1" }, now + 60);
    expect(responded(await gate(req("https://erga.example.com/mcp", { bearer: t }), access, port)).status).toBe(401);
    expect(responded(await gate(req("https://erga.example.com/.well-known/oauth-authorization-server"), access, port)).status).toBe(401);
    expect(responded(await gate(req("https://erga.example.com/.well-known/oauth-protected-resource"), access, port)).status).toBe(401);
    expect(responded(await gate(req("https://erga.example.com/oauth/device_authorization", { method: "POST" }), access, port)).status).toBe(
      401
    );
    expect(responded(await gate(req("https://erga.example.com/llms.txt"), access, port)).status).toBe(401);
    expect(responded(await gate(req("https://erga.example.com/bridge/install.sh"), access, port)).status).toBe(401);
    // after() never mints Erga OAuth codes or pasted tokens behind Access.
    const personCaller = { kind: "person" as const, ...ADA, p: "access", i: NOW, e: now + 600 };
    const r = req("https://erga.example.com/tokens/new", { method: "POST" });
    expect(await after(r, access, port, `token g1 ${now + 600}`, personCaller)).toBeNull();
    expect(await after(r, access, port, `code g1 client1 https://x.example/cb ${"c".repeat(43)}`, personCaller)).toBeNull();
  });
});

describe("this machine (no HTTPS)", () => {
  const dev: Config = {
    key: KEY,
    shell: "localhost:4712",
    content: "localhost:4712",
    https: false,
    open: true,
    idp: { github: IDP },
    agents: "oauth",
    tag: "_4712",
  };

  test("cookies have no __Host-, no Secure and no SameSite=None, and carry the port", async () => {
    const start = responded(await gate(req("http://localhost:4712/_edge/sign-in?next=/x"), dev, port));
    const state = set(start.cookies)["signin_4712"];
    expect(state.attrs).toEqual(["Path=/", "Max-Age=600", "HttpOnly", "SameSite=Lax"]);
    const q = req(`http://localhost:4712/_edge/callback?code=c&state=${new URL(start.headers.location).searchParams.get("state")}`, {
      cookie: { signin_4712: state.value },
    });
    const c = set(responded(await signedIn(q, dev, port, { ...ADA, p: "github" })).cookies);
    expect(c["erga_4712"].attrs).toEqual(["Path=/", `Max-Age=${30 * 86400}`, "HttpOnly", "SameSite=Lax"]);
    expect(c["member_4712"]).toBeUndefined();
    expect(forwarded(await gate(req("http://localhost:4712/", { cookie: { erga_4712: c["erga_4712"].value } }), dev, port)).kind).toBe(
      "person"
    );
    expect(forwarded(await gate(req("http://abc-ada.localhost:4712/t/x/"), dev, port)).kind).toBe("none");
  });

  test("the gate names every cookie of its own, for a mount to drop", () => {
    expect(GATE_COOKIES(sso)).toEqual(["__Host-erga", "__Host-signin", "__Host-out"]);
    expect(GATE_COOKIES(access).slice(3)).toEqual(["CF_Authorization", "CF_AppSession", "CF_Binding"]);
    expect(GATE_COOKIES(dev)).toEqual(["erga_4712", "signin_4712", "out_4712"]);
  });
});
