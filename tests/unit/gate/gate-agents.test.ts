// The gate's core, for agents (gate/agents.ts): MCP's authorization server, and what Erga's answer asks of the gate. Both
// sides of every check, with forged, expired and swapped values. (The rest: tests/unit/gate/gate-core.test.ts.)

import { describe, expect, test } from "bun:test";
import { clientLabel, REGISTER, TOKEN_PATH } from "../../../gate/agents.ts";
import {
  type Answer,
  ASK,
  CALLER,
  type Config,
  EXCHANGE,
  FORM,
  FRONT,
  GATE_HEADERS,
  IDENTITY,
  open,
  PATTERNS,
  PRIVATE,
  seal,
  TOKEN,
  WIRE,
} from "../../../gate/core.ts";
import {
  access,
  after,
  forged,
  forwarded,
  gate,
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

describe("MCP's authorization server", () => {
  const VERIFIER = "v".repeat(43);
  const authorize = async (c: Config, more = "") =>
    `https://erga.example.com/oauth/authorize?response_type=code&client_id=claude-code&redirect_uri=${encodeURIComponent("http://localhost:8123/callback")}&state=st-1&code_challenge=${await port.sha256(VERIFIER)}&code_challenge_method=S256${more}`;

  test("the paths and headers that are written as plain text are the constants' (a function's bytes: core.ts, PATTERNS, GATE_HEADERS)", () => {
    expect(PATTERNS.forms).toEqual([TOKEN_PATH, REGISTER]);
    expect(GATE_HEADERS).toEqual([CALLER, ASK, FORM, TOKEN, FRONT, PRIVATE, WIRE, EXCHANGE, IDENTITY]);
  });

  test("the metadata is fixed JSON, open, and names the registration endpoint", async () => {
    const server = responded(await gate(req("https://erga.example.com/.well-known/oauth-authorization-server"), sso, port));
    expect(server.status).toBe(200);
    const body = JSON.parse(server.body);
    expect(body).toMatchObject({
      issuer: "https://erga.example.com",
      token_endpoint: "https://erga.example.com/oauth/token",
      registration_endpoint: "https://erga.example.com/oauth/register",
      grant_types_supported: ["authorization_code", "refresh_token"],
    });
    expect(body.device_authorization_endpoint).toBeUndefined();
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"])
      expect(JSON.parse(responded(await gate(req(`https://erga.example.com${path}`), sso, port)).body).resource).toBe(
        "https://erga.example.com/mcp"
      );
  });

  test("register: open, keeps nothing, takes allowed redirects only, and names the client by the app", async () => {
    const at = "https://erga.example.com/oauth/register";
    const asks = (form: unknown, id = "req-1") =>
      gate(req(at, { method: "POST", form: typeof form == "string" ? form : JSON.stringify(form), id }), sso, port);
    // No body yet: the mount reads it, and asks again (on AWS, through the Lambda).
    expect(await gate(req(at, { method: "POST" }), sso, port)).toEqual({ do: "body" });
    const ok = responded(await asks({ client_name: "Claude Code", redirect_uris: ["http://localhost:51234/callback"] }));
    expect(ok.status).toBe(201);
    const made = JSON.parse(ok.body);
    expect(made).toMatchObject({
      client_name: "Claude Code",
      redirect_uris: ["http://localhost:51234/callback"],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
    });
    expect(made.client_id).toMatch(/^Claude-Code\.[a-z0-9]{6}$/);
    // A per-machine label ("<client> · <host>") survives registration and clientLabel() with host hyphens intact.
    const hostReg = JSON.parse(
      responded(await asks({ client_name: "Erga Bridge · petes-mac", redirect_uris: ["http://127.0.0.1:9/cb"] }, "req-host")).body
    ).client_id as string;
    expect(hostReg).toMatch(/^Erga-Bridge~petes-mac\.[a-z0-9]{6}$/);
    expect(clientLabel(hostReg)).toBe("Erga Bridge · petes-mac");
    // Another request: another client ID; no name: "app".
    const other = JSON.parse(responded(await asks({ redirect_uris: ["http://127.0.0.1:9/cb"] }, "req-2")).body).client_id;
    expect(other).toMatch(/^app\.[a-z0-9]{6}$/);
    expect(other).not.toBe(made.client_id);
    // A name with anything in it: a safe, short label.
    expect(
      JSON.parse(responded(await asks({ client_name: '<script>é&"x"</script>'.repeat(9), redirect_uris: ["http://[::1]/"] })).body)
        .client_id
    ).toMatch(/^[A-Za-z0-9-]{1,40}\.[a-z0-9]{6}$/);
    // Refused: another site's redirect, none, too many, a fragment, a secret, and a body that isn't JSON.
    for (const bad of [
      { redirect_uris: ["https://elsewhere.example/callback"] },
      { redirect_uris: ["http://localhost.evil.example/cb"] },
      { redirect_uris: [] },
      { redirect_uris: Array(11).fill("http://localhost/cb") },
      { redirect_uris: ["http://localhost/cb#x"] },
      { redirect_uris: ["http://localhost/cb"], token_endpoint_auth_method: "client_secret_basic" },
      "not json",
    ])
      expect(responded(await asks(bad)).status).toBe(400);
    // A deploy's own redirects (a hosted app's) count too.
    expect(
      responded(
        await gate(
          req(at, { method: "POST", form: JSON.stringify({ redirect_uris: ["https://app.example/cb"] }) }),
          { ...sso, redirects: ["https://app.example/cb"] },
          port
        )
      ).status
    ).toBe(201);
    // Known hosted MCP apps' own callbacks count without deploy config; other paths or fragments on those hosts do not.
    for (const uri of [
      "https://antigravity.google/oauth-callback",
      "https://claude.ai/api/mcp/auth_callback",
      "https://claude.com/api/mcp/auth_callback",
      "https://chatgpt.com/connector_platform_oauth_redirect",
    ]) {
      const got = responded(await asks({ client_name: "Google Antigravity", redirect_uris: [uri] }));
      expect(got.status).toBe(201);
      expect(JSON.parse(got.body).redirect_uris).toEqual([uri]);
    }
    for (const bad of [
      "https://antigravity.google/oauth-callback/extra",
      "https://antigravity.google/oauth-callback#frag",
      "http://antigravity.google/oauth-callback",
    ])
      expect(responded(await asks({ redirect_uris: [bad] })).status).toBe(400);
  });

  test("authorize needs the shell cookie: without one a page goes to sign in; with one it goes on to Erga's approval", async () => {
    const url = await authorize(sso);
    const a = responded(await gate(req(url, { dest: "document" }), sso, port));
    expect(a.status).toBe(302);
    expect(a.headers.location.startsWith("/_edge/sign-in?next=%2Foauth%2Fauthorize")).toBe(true);
    // Also where anyone may come in.
    expect(
      responded(await gate(req(await authorize(oauth), { dest: "document" }), oauth, port)).headers.location.startsWith(
        "/auth/sign-in?next="
      )
    ).toBe(true);
    const s = { "__Host-erga": await shellCookie(sso), "__Host-vouch": await memberCookie(sso) };
    expect(forwarded(await gate(req(url, { cookie: s }), sso, port)).kind).toBe("person");
    // An agent approves nothing.
    const t = await seal(port, KEY, "a", { p: "sso", sub: "sub-ada", g: "g1" }, now + 60);
    expect(responded(await gate(req(url, { bearer: t }), sso, port)).status).toBe(403);
  });

  test("authorize refuses a request that isn't whole, before Erga sees it", async () => {
    const s = { "__Host-erga": await shellCookie(sso), "__Host-vouch": await memberCookie(sso) };
    const base = new URL(await authorize(sso));
    const change = (k: string, v: string | null) => {
      const u = new URL(base);
      if (v == null) u.searchParams.delete(k);
      else u.searchParams.set(k, v);
      return u.toString();
    };
    const bad = [
      change("response_type", "token"),
      change("client_id", null),
      change("redirect_uri", "https://evil.example.org/cb"),
      change("redirect_uri", "http://localhost.evil.example.org/cb"),
      change("redirect_uri", "http://localhost:1/cb#frag"),
      change("redirect_uri", "javascript:alert(1)"),
      change("code_challenge", null),
      change("code_challenge", "short"),
      change("code_challenge_method", "plain"),
    ];
    for (const url of bad) expect(responded(await gate(req(url, { cookie: s }), sso, port)).status).toBe(400);
    // A redirect the deploy lists, exactly.
    const listed = { ...sso, redirects: ["https://app.example.org/cb"] };
    expect(forwarded(await gate(req(change("redirect_uri", "https://app.example.org/cb"), { cookie: s }), listed, port)).kind).toBe(
      "person"
    );
    expect(responded(await gate(req(change("redirect_uri", "https://app.example.org/cb/x"), { cookie: s }), listed, port)).status).toBe(
      400
    );
    // Known hosted MCP apps' callbacks are accepted by authorize too, and only those exact addresses.
    expect(
      forwarded(await gate(req(change("redirect_uri", "https://antigravity.google/oauth-callback"), { cookie: s }), sso, port)).kind
    ).toBe("person");
    expect(responded(await gate(req(change("redirect_uri", "https://antigravity.google/other"), { cookie: s }), sso, port)).status).toBe(
      400
    );
  });

  /** Erga approved: the code, as the app gets it. */
  async function approved(c: Config = sso) {
    const q = req(await authorize(c), { method: "POST", cookie: { "__Host-erga": await shellCookie(c) } });
    const a = await after(q, c, port, "code grant1");
    const back = new URL(a!.headers.location);
    return { q, a: a!, code: back.searchParams.get("code")!, back };
  }
  const form = (o: Record<string, string>) => new URLSearchParams(o).toString();
  const trade = (o: Record<string, string>, c: Config = sso, at = NOW) =>
    gate(req("https://erga.example.com/oauth/token", { method: "POST", form: form(o), now: at }), c, port);
  const CODE = {
    grant_type: "authorization_code",
    client_id: "claude-code",
    redirect_uri: "http://localhost:8123/callback",
    code_verifier: VERIFIER,
  };

  test("Erga's approval becomes a code, back at the app with its state; a refusal says access_denied", async () => {
    const { a, back, code } = await approved();
    expect(a.status).toBe(302);
    expect(back.origin + back.pathname).toBe("http://localhost:8123/callback");
    expect(back.searchParams.get("state")).toBe("st-1");
    expect(await open(port, KEY, "c", code, now)).toMatchObject({
      p: "sso",
      sub: "sub-ada",
      g: "grant1",
      k: "claude-code",
      r: "http://localhost:8123/callback",
      e: now + 60,
      u: now + 30 * 86400,
    });
    const q = req(await authorize(sso), { method: "POST", cookie: { "__Host-erga": await shellCookie(sso) } });
    const no = await after(q, sso, port, "deny");
    expect(no!.headers.location).toBe(
      `http://localhost:8123/callback?error=access_denied&state=st-1&iss=${encodeURIComponent("https://erga.example.com")}`
    );
  });

  test("a code is made only for a person's POST of a whole request on the shell", async () => {
    const { q } = await approved();
    expect(await after({ ...q, method: "GET" }, sso, port, "code grant1")).toBeNull();
    expect(await after({ ...q, cookies: {} }, sso, port, "code grant1")).toBeNull();
    expect(await after({ ...q, path: "/documents" }, sso, port, "code grant1")).toBeNull();
    expect(await after({ ...q, query: { ...q.query, redirect_uri: "https://evil.example.org/" } }, sso, port, "code grant1")).toBeNull();
    expect(await after({ ...q, host: "abc-ada.pages.example.net" }, sso, port, "code grant1")).toBeNull();
    expect(await after(q, sso, port, "code")).toBeNull();
    expect(await after(q, sso, port, "code bad.grant")).toBeNull();
    expect(await after(q, sso, port, "nope grant1")).toBeNull();
    expect(await after(q, sso, port, null)).toBeNull();
    expect(await after(q, { ...sso, agents: "bridge" }, port, "code grant1")).not.toBeNull();
    expect(
      await after(
        { ...q, query: { ...q.query, redirect_uri: "https://claude.ai/api/mcp/auth_callback" } },
        { ...sso, agents: "bridge" },
        port,
        "code grant1"
      )
    ).toBeNull();
    expect(await after(q, { ...sso, agents: "off" }, port, "code grant1")).toBeNull();
    const t = await seal(port, KEY, "a", { p: "sso", sub: "sub-ada", g: "g1" }, now + 60);
    expect(await after({ ...q, cookies: {}, headers: { authorization: `Bearer ${t}` } }, sso, port, "code grant1")).toBeNull();
  });

  test("the token endpoint asks the mount for the body first", async () => {
    expect(await gate(req("https://erga.example.com/oauth/token", { method: "POST" }), sso, port)).toEqual({ do: "body" });
    expect(responded(await gate(req("https://erga.example.com/oauth/token"), sso, port)).status).toBe(405);
    expect(responded(await gate(req("https://erga.example.com/oauth/token", { method: "OPTIONS" }), sso, port)).status).toBe(204);
  });

  test("the code with its verifier, client and redirect gives an agent token for an hour and a refresh grant", async () => {
    const { code } = await approved();
    const a = responded(await trade({ ...CODE, code }));
    expect(a.status).toBe(200);
    expect(a.headers["cache-control"]).toBe("no-store");
    const body = JSON.parse(a.body);
    expect(body).toMatchObject({ token_type: "Bearer", expires_in: 3600 });
    const { x, ...token } = (await open<{ x: string }>(port, KEY, "a", body.access_token, now))!;
    expect<unknown>(token).toEqual({ p: "sso", sub: "sub-ada", g: "grant1", e: now + 3600 });
    expect(await open(port, KEY, "r", body.refresh_token, now)).toMatchObject({ g: "grant1", k: "claude-code", x, e: now + 30 * 86400 });
    // The token is the person's agent on the shell, of this exchange of the code.
    expect(forwarded(await gate(req("https://erga.example.com/mcp", { method: "POST", bearer: body.access_token }), sso, port))).toEqual({
      kind: "agent",
      p: "sso",
      sub: "sub-ada",
      g: "grant1",
      x,
    });
    // A refresh grant is no token.
    expect(
      responded(await gate(req("https://erga.example.com/mcp", { method: "POST", bearer: body.refresh_token }), sso, port)).status
    ).toBe(401);
  });

  test("a code traded two times gives two exchanges, each with its own mark in its tokens; a refresh keeps its exchange's mark", async () => {
    const { code } = await approved();
    // (The gate keeps no state: the code is good for its 60 seconds. Erga takes one exchange's tokens only for a
    // grant, and ends the grant when it sees another's: tests/unit/server/agent-grants.test.ts.)
    const tradeAs = async (id: string, o: Record<string, string>) =>
      JSON.parse(responded(await gate(req("https://erga.example.com/oauth/token", { method: "POST", form: form(o), id }), sso, port)).body);
    const markOf = async (kind: string, value: string) => (await open<{ x?: string }>(port, KEY, kind, value, now))!.x;
    const one = await tradeAs("req-a", { ...CODE, code });
    const two = await tradeAs("req-b", { ...CODE, code });
    const [x1, x2] = [await markOf("a", one.access_token), await markOf("a", two.access_token)];
    expect(x1).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(x2).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(x2).not.toBe(x1);
    expect([await markOf("r", one.refresh_token), await markOf("r", two.refresh_token)]).toEqual([x1, x2]);
    const nextAsk = await gate(
      req("https://erga.example.com/oauth/token", {
        method: "POST",
        form: form({ grant_type: "refresh_token", client_id: "claude-code", refresh_token: one.refresh_token }),
        id: "req-c",
      }),
      sso,
      port
    );
    expect(nextAsk.do).toBe("refresh");
    const vPass = await seal(port, KEY, "v", (nextAsk as Extract<Answer, { do: "refresh" }>).agent, now + 60);
    const next = JSON.parse(
      responded(
        await gate(
          req("https://erga.example.com/oauth/token", {
            method: "POST",
            form: form({ grant_type: "refresh_token", client_id: "claude-code", refresh_token: one.refresh_token }),
            headers: { [EXCHANGE]: vPass },
            id: "req-c",
          }),
          sso,
          port
        )
      ).body
    );
    expect([await markOf("a", next.access_token), await markOf("r", next.refresh_token)]).toEqual([x1, x1]);
    // A token made on the page is of no exchange.
    const q = req("https://erga.example.com/tokens/new", { method: "POST", cookie: { "__Host-erga": await shellCookie(sso) } });
    const made = await after(q, sso, port, `token grant2 ${now + 3600}`);
    expect(await markOf("a", made!.headers["x-erga-token"])).toBeUndefined();
  });

  test("the code is refused with another verifier, client or redirect, when forged or old, and as a refresh grant", async () => {
    const { code } = await approved();
    const bad: [Record<string, string>, number?][] = [
      [{ ...CODE, code, code_verifier: "w".repeat(43) }],
      [{ ...CODE, code, code_verifier: "" }],
      [{ ...CODE, code, client_id: "other" }],
      [{ ...CODE, code, redirect_uri: "http://localhost:8124/callback" }],
      [{ ...CODE, code: forged(code) }],
      [{ ...CODE, code: "" }],
      [{ ...CODE, code }, NOW + 61_000],
      [{ grant_type: "refresh_token", client_id: "claude-code", refresh_token: code }],
      [
        {
          ...CODE,
          code: await seal(
            port,
            "k2",
            "c",
            { p: "sso", sub: "sub-ada", g: "g", k: "claude-code", r: CODE.redirect_uri, ch: await port.sha256(VERIFIER), u: now + 99 },
            now + 60
          ),
        },
      ],
    ];
    for (const [o, at] of bad) {
      const a = responded(await trade(o, sso, at));
      expect(a.status).toBe(400);
      expect(JSON.parse(a.body)).toEqual({ error: "invalid_grant" });
    }
    expect(JSON.parse(responded(await trade({ grant_type: "password" })).body)).toEqual({ error: "unsupported_grant_type" });
  });

  test("the refresh grant asks origin to verify then gives new tokens until the grant's end, to its client only; a token or a code is no refresh grant", async () => {
    const { code } = await approved();
    const first = JSON.parse(responded(await trade({ ...CODE, code })).body);
    const verifiedRefresh = async (o: Record<string, string>, at: number) => {
      const ask = await trade(o, sso, at);
      expect(ask.do).toBe("refresh");
      const vPass = await seal(port, KEY, "v", (ask as Extract<Answer, { do: "refresh" }>).agent, Math.floor(at / 1000) + 60);
      return responded(
        await gate(
          req("https://erga.example.com/oauth/token", { method: "POST", form: form(o), headers: { [EXCHANGE]: vPass }, now: at }),
          sso,
          port
        )
      );
    };
    const later = NOW + 20 * 86400_000;
    const a = await verifiedRefresh({ grant_type: "refresh_token", client_id: "claude-code", refresh_token: first.refresh_token }, later);
    expect(a.status).toBe(200);
    const body = JSON.parse(a.body);
    expect((await open(port, KEY, "a", body.access_token, later / 1000))?.e).toBe(later / 1000 + 3600);
    // The grant's end stays where the approval put it.
    expect((await open(port, KEY, "r", body.refresh_token, later / 1000))?.e).toBe(now + 30 * 86400);
    // The last hour's token ends with the grant.
    const last = JSON.parse(
      (
        await verifiedRefresh(
          { grant_type: "refresh_token", client_id: "claude-code", refresh_token: first.refresh_token },
          NOW + 30 * 86400_000 - 60_000
        )
      ).body
    );
    expect(last.expires_in).toBe(60);
    for (const [o, at] of [
      [{ grant_type: "refresh_token", client_id: "other", refresh_token: first.refresh_token }, NOW],
      [{ grant_type: "refresh_token", client_id: "claude-code", refresh_token: first.access_token }, NOW],
      [{ grant_type: "refresh_token", client_id: "claude-code", refresh_token: forged(first.refresh_token) }, NOW],
      [{ grant_type: "refresh_token", client_id: "claude-code", refresh_token: first.refresh_token }, NOW + 30 * 86400_000],
    ] as const)
      expect(responded(await trade(o, sso, at)).status).toBe(400);
  });

  test("an agent's token on the pages where a person approves an agent is refused: an agent never approves an agent", async () => {
    const bearer = await seal(port, KEY, "a", { p: "sso", sub: "sub-ada", g: "g1" }, now + 60);
    const whole = await authorize(sso);
    for (const [url, method] of [
      [whole, "GET"],
      [whole, "POST"],
      ["https://erga.example.com/oauth/device/done?code=c", "GET"],
    ])
      for (const dest of ["document", "empty"]) {
        const a = responded(await gate(req(url, { method, dest, bearer }), sso, port));
        expect([url, method, a.status, a.body]).toEqual([url, method, 403, "Not for an agent."]);
      }
    // The agent's own addresses go on as before, and a person's approval pages too.
    expect(forwarded(await gate(req("https://erga.example.com/mcp", { method: "POST", bearer }), sso, port)).kind).toBe("agent");
    const cookie = { "__Host-erga": await shellCookie(sso) };
    for (const url of [whole, "https://erga.example.com/oauth/device/done"])
      expect(forwarded(await gate(req(url, { dest: "document", cookie }), sso, port)).kind).toBe("person");
  });

  test("methods: the metadata is read only, the approval page takes GET and POST, and the health report passes for HEAD too", async () => {
    const status = async (url: string, method: string, o: Parameters<typeof req>[1] = {}) =>
      responded(await gate(req(url, { method, ...o }), sso, port)).status;
    for (const path of [
      "/.well-known/oauth-authorization-server",
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
    ]) {
      const at = `https://erga.example.com${path}`;
      expect([path, await status(at, "GET"), await status(at, "HEAD"), await status(at, "OPTIONS")]).toEqual([path, 200, 200, 200]);
      expect([path, await status(at, "POST"), await status(at, "DELETE"), await status(at, "PUT")]).toEqual([path, 405, 405, 405]);
    }
    // The approval page: any other method does nothing, for a person and for nobody.
    const whole = await authorize(sso);
    const cookie = { "__Host-erga": await shellCookie(sso) };
    for (const method of ["DELETE", "PUT", "PATCH", "OPTIONS"]) {
      expect([method, await status(whole, method, { cookie, site: "same-origin" })]).toEqual([method, 405]);
      expect([method, await status(whole, method, { dest: "document" })]).toEqual([method, 405]);
    }
    for (const method of ["GET", "HEAD", "POST"])
      expect(forwarded(await gate(req(whole, { method, cookie, site: "same-origin" }), sso, port)).kind).toBe("person");
    // The health report (Config.health) is nobody's for GET and HEAD, whatever comes with the request.
    const health = { ...sso, health: "/api/health" };
    for (const method of ["GET", "HEAD"])
      expect(forwarded(await gate(req("https://erga.example.com/api/health", { method, cookie }), health, port))).toEqual({ kind: "none" });
    expect(responded(await gate(req("https://erga.example.com/api/health", { method: "POST" }), health, port)).status).toBe(401);
  });

  test("the issuer's name (RFC 9207): the metadata says the approval's answer carries it, and the code's and the refusal's do", async () => {
    const server = JSON.parse(
      responded(await gate(req("https://erga.example.com/.well-known/oauth-authorization-server"), sso, port)).body
    );
    expect([server.issuer, server.authorization_response_iss_parameter_supported]).toEqual(["https://erga.example.com", true]);
    const { q } = await approved();
    for (const ask of ["code grant1", "deny"]) {
      const back = new URL((await after(q, sso, port, ask))!.headers.location);
      expect([ask, back.searchParams.get("iss"), back.searchParams.get("state")]).toEqual([ask, server.issuer, "st-1"]);
    }
    // With no state of the app's, too.
    const bare = req((await authorize(sso)).replace("&state=st-1", ""), {
      method: "POST",
      cookie: { "__Host-erga": await shellCookie(sso) },
    });
    expect(new URL((await after(bare, sso, port, "deny"))!.headers.location).search).toBe(
      `?error=access_denied&iss=${encodeURIComponent("https://erga.example.com")}`
    );
  });

  test("bridge mode: OAuth AS on for loopback and /oauth/device/done, hosted connectors off, Bearer and pasted tokens work", async () => {
    const bridge = { ...sso, agents: "bridge" as const };
    const s = { "__Host-erga": await shellCookie(bridge), "__Host-vouch": await memberCookie(bridge) };
    const meta = responded(await gate(req("https://erga.example.com/.well-known/oauth-authorization-server"), bridge, port));
    expect(meta.status).toBe(200);
    expect(JSON.parse(meta.body).device_authorization_endpoint).toBeUndefined();
    expect(responded(await gate(req("https://erga.example.com/.well-known/oauth-protected-resource"), bridge, port)).status).toBe(200);
    // Loopback and remote SSH /oauth/device/done register and authorize in bridge mode.
    for (const uri of ["http://127.0.0.1:4321/callback", "http://localhost:8123/cb", "https://erga.example.com/oauth/device/done"]) {
      expect(
        responded(
          await gate(
            req("https://erga.example.com/oauth/register", { method: "POST", form: JSON.stringify({ redirect_uris: [uri] }) }),
            bridge,
            port
          )
        ).status
      ).toBe(201);
      const authUrl = (await authorize(bridge)).replace(encodeURIComponent("http://localhost:8123/callback"), encodeURIComponent(uri));
      expect(forwarded(await gate(req(authUrl, { cookie: s }), bridge, port)).kind).toBe("person");
    }
    // Hosted connectors' callbacks are rejected 400 in bridge mode on both register and authorize.
    for (const hosted of [
      "https://antigravity.google/oauth-callback",
      "https://claude.ai/api/mcp/auth_callback",
      "https://claude.com/api/mcp/auth_callback",
      "https://chatgpt.com/connector_platform_oauth_redirect",
    ]) {
      expect(
        responded(
          await gate(
            req("https://erga.example.com/oauth/register", { method: "POST", form: JSON.stringify({ redirect_uris: [hosted] }) }),
            bridge,
            port
          )
        ).status
      ).toBe(400);
      const hostedAuth = (await authorize(bridge)).replace(
        encodeURIComponent("http://localhost:8123/callback"),
        encodeURIComponent(hosted)
      );
      expect(responded(await gate(req(hostedAuth, { cookie: s }), bridge, port)).status).toBe(400);
    }
    // Full PKCE approval + code exchange works in bridge mode.
    const { code } = await approved(bridge);
    const exchanged = responded(await trade({ ...CODE, code }, bridge));
    expect(exchanged.status).toBe(200);
    const { access_token } = JSON.parse(exchanged.body);
    expect(forwarded(await gate(req("https://erga.example.com/mcp", { method: "POST", bearer: access_token }), bridge, port)).kind).toBe(
      "agent"
    );
    // Pasted tokens still mint and Bearer tokens authenticate.
    const tokQ = req("https://erga.example.com/tokens/new", { method: "POST", cookie: s });
    expect(forwarded(await gate(tokQ, bridge, port)).kind).toBe("person");
    const minted = await after(tokQ, bridge, port, `token grant1 ${now + 3600}`);
    expect(minted?.headers[TOKEN]).toBeTruthy();
    expect(
      forwarded(await gate(req("https://erga.example.com/mcp", { method: "POST", bearer: minted!.headers[TOKEN] }), bridge, port)).kind
    ).toBe("agent");
    // Behind Access in bridge mode, GET /oauth/device/done stays open for remote code paste.
    const accBridge = { ...access, agents: "bridge" as const };
    const accPort = {
      ...port,
      access: () => ({
        kind: "person" as const,
        p: "access",
        sub: "sub-ada",
        email: "ada@example.com",
        name: "Ada",
        i: NOW,
        e: now + 3600,
      }),
    };
    expect(forwarded(await gate(req("https://erga.example.com/oauth/device/done"), accBridge, accPort)).kind).toBe("person");
  });

  test("off mode: blocks valid Bearer tokens, Access agent JWTs, pasted tokens, /mcp, /tokens/new, /api/agent/bridge, and OAuth", async () => {
    const off = { ...sso, agents: "off" as const };
    const s = { "__Host-erga": await shellCookie(off), "__Host-vouch": await memberCookie(off) };
    const validTok = await seal(port, KEY, "a", { p: "sso", sub: "sub-ada", g: "g1" }, now + 3600);
    // Valid Bearer token is rejected 401 (even if a valid shell cookie is also present), with no resource_metadata hint.
    const rTok = responded(await gate(req("https://erga.example.com/api/tools", { bearer: validTok, cookie: s }), off, port));
    expect([rTok.status, rTok.headers["www-authenticate"]]).toEqual([401, 'Bearer realm="erga", error="invalid_token"']);
    // Signed-in human gets 404 on agent/OAuth endpoints, while normal app routes still work.
    for (const p of [
      "/mcp",
      "/mcp/x",
      "/tokens/new",
      "/tokens/scope",
      "/api/agent/bridge",
      "/oauth/authorize",
      "/oauth/device",
      "/.well-known/oauth-authorization-server",
    ]) {
      expect([p, responded(await gate(req(`https://erga.example.com${p}`, { cookie: s }), off, port)).status]).toEqual([p, 404]);
    }
    expect(forwarded(await gate(req("https://erga.example.com/documents", { cookie: s }), off, port)).kind).toBe("person");
    // after() never mints a pasted token or OAuth code when agents: "off".
    expect(
      await after(req("https://erga.example.com/tokens/new", { method: "POST", cookie: s }), off, port, `token g1 ${now + 3600}`)
    ).toBeNull();
    // Open mode (open: true) also blocks /mcp and /oauth/* with 404 and rejects Bearer tokens with 401.
    const openOff = { ...oauth, agents: "off" as const };
    expect(responded(await gate(req("https://erga.example.com/mcp", { method: "POST" }), openOff, port)).status).toBe(404);
    expect(responded(await gate(req("https://erga.example.com/api/tools", { bearer: validTok }), openOff, port)).status).toBe(401);
    // Behind Cloudflare Access, agents: "off" rejects Access OAuth agent JWTs with 401 and blocks /oauth/device/done with 404.
    const accOff = { ...access, agents: "off" as const };
    const accAgentPort = { ...port, access: () => ({ kind: "agent" as const, p: "access", sub: "sub-ada", g: "", c: "cid" }) };
    const accHumanPort = {
      ...port,
      access: () => ({
        kind: "person" as const,
        p: "access",
        sub: "sub-ada",
        email: "ada@example.com",
        name: "Ada",
        i: NOW,
        e: now + 3600,
      }),
    };
    expect(responded(await gate(req("https://erga.example.com/api/tools"), accOff, accAgentPort)).status).toBe(401);
    expect(responded(await gate(req("https://erga.example.com/oauth/device/done"), accOff, accHumanPort)).status).toBe(404);
  });
});

describe("what Erga asks of the gate", () => {
  test("a token for a grant, made on the page: for a person's POST, until the end asked, at most the grant's days", async () => {
    const q = req("https://erga.example.com/tokens/new", { method: "POST", cookie: { "__Host-erga": await shellCookie(sso) } });
    const a = await after(q, sso, port, `token grant9 ${now + 7 * 86400}`);
    expect<unknown>(await open(port, KEY, "a", a!.headers[TOKEN], now)).toEqual({
      p: "sso",
      sub: "sub-ada",
      g: "grant9",
      e: now + 7 * 86400,
    });
    const long = await after(q, sso, port, `token grant9 ${now + 400 * 86400}`);
    expect((await open(port, KEY, "a", long!.headers[TOKEN], now))?.e).toBe(now + 30 * 86400);
    expect(await after(q, sso, port, `token grant9 ${now}`)).toBeNull();
    expect(await after(q, sso, port, "token grant9")).toBeNull();
    expect(await after({ ...q, method: "GET" }, sso, port, `token grant9 ${now + 60}`)).toBeNull();
    expect(await after({ ...q, cookies: {} }, sso, port, `token grant9 ${now + 60}`)).toBeNull();
  });

  test("an agent never gets a token made", async () => {
    const t = await seal(port, KEY, "a", { p: "sso", sub: "sub-ada", g: "g1" }, now + 60);
    const q = req("https://erga.example.com/tokens/new", { method: "POST", bearer: t });
    expect(await after(q, sso, port, `token grant9 ${now + 60}`)).toBeNull();
  });

  test("sign-out ends the shell cookie and state cookie and sets the sign-out mark (zero frame/member cookies)", async () => {
    const q = req("https://erga.example.com/auth/logout", { method: "POST" });
    const far = set((await after(q, sso, port, "out"))!.cookies);
    expect(far["__Host-erga"].attrs).toEqual(["Path=/", "Max-Age=0", "HttpOnly", "Secure", "SameSite=Lax"]);
    expect(far["__Host-vouch"]).toBeUndefined();
    const same = set((await after(q, near, port, "out"))!.cookies);
    expect(same["__Host-erga"].attrs).toEqual(["Path=/", "Max-Age=0", "HttpOnly", "Secure", "SameSite=Lax"]);
    expect(same.member).toBeUndefined();
    // Nothing on a content host, whatever a document's answer says.
    expect(await after(req("https://abc-ada.pages.example.net/t/x/"), sso, port, "out")).toBeNull();
  });
});
