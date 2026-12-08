// Pure executable toy model of Erga's Gate & Sign-in (`gate/`).
// Zero production runtime imports (`import type` only). Encodes the intended security
// and protocol laws checked lockstep against `gate/` across `dev/oracles/gate/`.

import type { Answer, Caller, Config, Identity, Proven, Req } from "../../../gate/core.ts";

export interface ToyEnv {
  readonly denied?: (sub: string, p: string) => boolean;
}

const HOUR = 3600;
const B64 = /^[A-Za-z0-9_-]+$/;
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const REDIR =
  /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/[\x21-\x7e]*)?$|^https:\/\/(antigravity\.google\/oauth-callback|claude\.(ai|com)\/api\/mcp\/auth_callback|chatgpt\.com\/connector_platform_oauth_redirect)$/;
const NO_STORE = { "cache-control": "no-store", "referrer-policy": "no-referrer" };
const NONE: Proven = { kind: "none" };

export const toyHash = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("base64url");
export const toySeal = (key: string, kind: string, claims: object, e: number) => {
  const b = `${kind}.${Buffer.from(JSON.stringify({ ...claims, e })).toString("base64url")}`;
  return `${b}.${toyHash(`${key}:${b}`)}`;
};
export function toyOpen<T = Record<string, unknown>>(key: string, kind: string, text: string | undefined, now: number) {
  if (!text || text.length > 4096) return null;
  const [k, body, mac, extra] = text.split(".");
  if (k !== kind || !body || extra !== undefined || mac !== toyHash(`${key}:${k}.${body}`)) return null;
  try {
    const c = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    return c && typeof c === "object" && typeof c.e === "number" && c.e > now ? (c as T & { e: number }) : null;
  } catch {
    return null;
  }
}

const any = <T>(k: string, kind: string, vs: string[] | undefined, now: number) =>
  (vs ?? []).map((v) => toyOpen<T>(k, kind, v, now)).find(Boolean) ?? null;
const sch = (c: Config) => (c.https ? "https://" : "http://");
const ss = (c: Config) => `.${c.content}`.endsWith(`.${c.shell}`);
const cn = (c: Config, n: string, h = true) => `${h && c.https ? "__Host-" : ""}${n}${c.tag ?? ""}`;
const sm = (c: Config) => (ss(c) ? cn(c, "member", false) : cn(c, "vouch"));
const isDoc = (h: string, c: Config) => h !== c.shell && h.endsWith(`.${c.content}`) && LABEL.test(h.slice(0, -(c.content.length + 1)));
const onDoc = (u: string | undefined, c: Config): u is string => {
  const m = /^(https?:\/\/)([a-z0-9.-]+(?::\d+)?)(\/[\x21-\x7e]*)?$/.exec(u ?? "");
  return !!m && u!.length <= 1400 && m[1] === sch(c) && isDoc(m[2]!, c) && m[2] !== `accept.${c.content}` && !u!.includes("\\");
};
const nextOf = (n: string | undefined, c: Config) =>
  !c.open && onDoc(n, c) ? n : n && n.length <= 1400 && /^\/(?![/\\]|_edge\/)[\x21-\x7e]*$/.test(n) && !n.includes("\\") ? n : "/";
const wq = (p: string, o: Record<string, string>) => {
  const q = new URLSearchParams(o).toString();
  return q ? `${p}${p.includes("?") ? "&" : "?"}${q}` : p;
};
const ck = (c: Config, n: string, v: string, age: number, site: "Lax" | "None", dom?: string) => {
  const f = site === "None" && c.https;
  return `${n}=${v}; Path=/; Max-Age=${Math.max(0, Math.floor(age))}; HttpOnly${dom ? `; Domain=${dom.replace(/:\d+$/, "")}` : ""}${c.https ? "; Secure" : ""}; SameSite=${f ? "None" : "Lax"}${f ? "; Partitioned" : ""}`;
};
const mkM = (c: Config, w: { p: string; sub: string }, e: number, now: number) =>
  ck(c, sm(c), toySeal(c.key, "m", { p: w.p, sub: w.sub }, e), e - now, ss(c) ? "Lax" : "None", ss(c) ? c.shell : undefined);
const endM = (c: Config) => ck(c, sm(c), "", 0, ss(c) ? "Lax" : "None", ss(c) ? c.shell : undefined);
const fwd = (caller: Caller, cookies: string[] = [], m?: boolean): Answer => ({ do: "forward", caller, cookies, m: m || undefined });
const res = (status: number, body = "", headers: Record<string, string> = {}, cookies: string[] = []): Answer => ({
  do: "respond",
  status,
  headers: { ...NO_STORE, "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", ...headers },
  cookies,
  body,
});
const to = (location: string, cookies: string[] = []) => res(302, "", { location }, cookies);
const hop = (c: Config, u: string, cookies: string[] = []) =>
  res(
    200,
    `<meta http-equiv="refresh" content="0;url=${u.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")}">`,
    { "content-type": "text/html; charset=utf-8", "content-security-policy": `default-src 'none'; frame-ancestors ${sch(c)}${c.shell}` },
    cookies
  );
const json = (s: number, b: unknown, h: Record<string, string> = {}) =>
  res(s, JSON.stringify(b), { "content-type": "application/json", "access-control-allow-origin": "*", ...h });
const unauth = (c: Config, bad?: boolean) =>
  res(401, "Sign in first.", {
    "www-authenticate": `${
      c.agents === "oauth" ? `Bearer resource_metadata="${sch(c)}${c.shell}/.well-known/oauth-protected-resource"` : 'Bearer realm="erga"'
    }${bad ? ', error="invalid_token"' : ""}`,
  });
const framed = (q: Req) => /^(iframe|frame|object|embed|fencedframe)$/.test(q.headers["sec-fetch-dest"] ?? "");
const isPage = (q: Req) => {
  const d = q.headers["sec-fetch-dest"] ?? "";
  return (
    q.method === "GET" &&
    (/^(document|iframe|frame)$/.test(d) ||
      q.headers["sec-fetch-mode"] === "navigate" ||
      (d === "empty" && (q.headers.accept ?? "").includes("text/html")))
  );
};
const elsewhere = (q: Req, c: Config) => {
  const s = q.headers["sec-fetch-site"];
  return (
    !/^(GET|HEAD|OPTIONS)$/.test(q.method) &&
    (s ? !/^(same-origin|none)$/.test(s) : q.headers.origin != null && q.headers.origin !== sch(c) + q.host)
  );
};
const toIn = (q: Req, c: Config, next?: string) =>
  (c.idp === "access" && next == null) || framed(q)
    ? unauth(c)
    : to(wq(c.chooser ?? "/_edge/sign-in", { next: next ?? wq(q.path, q.query) }));
const gone = (env: ToyEnv, w: { p: string; sub: string }) => !!env.denied?.(w.sub, w.p);
const okUri = (u: string, c: Config) => REDIR.test(u) || u === `${sch(c)}${c.shell}/oauth/device/done` || !!c.redirects?.includes(u);
const asked = (q: Req, c: Config) => {
  const { client_id: k, redirect_uri: r, code_challenge: ch, code_challenge_method: m, response_type: rt, state } = q.query;
  return rt === "code" &&
    k &&
    k.length <= 200 &&
    r &&
    r.length <= 500 &&
    !r.includes("#") &&
    okUri(r, c) &&
    m === "S256" &&
    ch?.length === 43 &&
    B64.test(ch)
    ? { client: k, redirect: r, challenge: ch, state }
    : null;
};

function callerOf(q: Req, c: Config, env: ToyEnv, now: number): Proven | "bad" | "gone" {
  let who: Proven = NONE;
  const auth = q.headers.authorization ?? "";
  if (c.idp === "access") {
    const a = q.access;
    if (a && a.e > now)
      who = a.oauthClient
        ? { kind: "agent", p: "access", sub: a.sub, g: "", c: a.oauthClient }
        : {
            kind: "person",
            p: "access",
            sub: a.sub,
            email: a.email,
            name: a.name,
            i: a.i ?? q.now,
            e: Math.min(a.e, now + (c.hours ?? 720) * HOUR),
          };
    if (c.agents === "off" && who.kind === "agent") return "bad";
  } else if (/^Bearer(?:\s|$)/i.test(auth)) {
    if (c.agents === "off") return "bad";
    const m = /^Bearer\s+(\S+)\s*$/i.exec(auth);
    const kind = c.agents === "oauth" && q.method === "POST" && q.path === "/oauth/refresh" ? "q" : "a";
    const a = m ? toyOpen<{ p: string; sub: string; g: string; x?: string }>(c.key, kind, m[1], now) : null;
    if (!a) return "bad";
    who = { kind: "agent", p: a.p, sub: a.sub, g: a.g, x: a.x };
  } else {
    const s = any<Identity & { i: number }>(c.key, "s", q.cookies[cn(c, "erga")], now);
    if (s) who = { kind: "person", p: s.p, sub: s.sub, email: s.email, name: s.name, i: s.i, e: s.e };
  }
  return who.kind !== "none" && gone(env, who) ? (who.kind === "person" ? "gone" : "bad") : who;
}

export function toySignInCookies(nowMs: number, c: Config, id: Identity): string[] {
  const now = Math.floor(nowMs / 1000);
  const e = now + (c.hours ?? 720) * HOUR;
  const p = {
    p: id.p,
    sub: id.sub.slice(0, 200),
    email: String(id.email ?? "").slice(0, 254),
    name: String(id.name ?? "").slice(0, 100),
    i: nowMs,
  };
  return [ck(c, cn(c, "erga"), toySeal(c.key, "s", p, e), e - now, "Lax"), mkM(c, p, e, now)];
}

export function toySignedIn(q: Req, c: Config, env: ToyEnv, id: Identity, next?: string): Answer {
  const now = Math.floor(q.now / 1000);
  const st =
    q.method === "GET" && q.host === c.shell && q.path === "/_edge/callback" && c.idp !== "access"
      ? any<{ s: string; v: string; x: string; p: string; t: string }>(c.key, "i", q.cookies[cn(c, "signin")], now)
      : null;
  if (!st || !q.query.state || st.s !== q.query.state) return res(400, "expired");
  const clr = ck(c, cn(c, "signin"), "", 0, "Lax");
  if (st.p !== id.p || !id.sub || typeof id.sub !== "string") return res(400, "expired", {}, [clr]);
  const canon = { ...id, sub: id.sub.slice(0, 200) };
  if (gone(env, canon)) return res(403, "gone", {}, [clr]);
  return to(nextOf(next ?? st.x, c), [...toySignInCookies(q.now, c, canon), clr, ck(c, cn(c, "out"), "", 0, "Lax")]);
}

export function toyAfter(q: Req, c: Config, env: ToyEnv, ask: string | null | undefined, who: Caller) {
  if (!ask || q.host !== c.shell) return null;
  const now = Math.floor(q.now / 1000);
  const [verb, g, end] = ask.split(" ");
  if (verb === "out")
    return {
      headers: {},
      cookies: [
        ck(c, cn(c, "erga"), "", 0, "Lax"),
        endM(c),
        ck(c, cn(c, "signin"), "", 0, "Lax"),
        ...(c.idp === "access" ? [] : [ck(c, cn(c, "out"), "1", 30 * 24 * HOUR, "Lax")]),
      ],
    };
  if (verb === "end") {
    const idps = c.idp === "access" ? {} : c.idp;
    const keys = Object.keys(idps);
    const endUrl = keys.length === 1 ? idps[keys[0]!]!.end : undefined;
    if (!endUrl || q.method !== "GET" || q.path !== "/auth/signed-out") return null;
    return {
      status: 302,
      headers: {
        location: wq(endUrl, { client_id: idps[keys[0]!]!.client, post_logout_redirect_uri: `${sch(c)}${c.shell}/auth/signed-out` }),
        ...NO_STORE,
      },
      cookies: [] as string[],
    };
  }
  if (
    verb === "refresh" &&
    c.agents === "oauth" &&
    c.idp !== "access" &&
    who.kind === "agent" &&
    q.method === "POST" &&
    q.path === "/oauth/refresh"
  ) {
    if (gone(env, who)) return null;
    return {
      headers: { "x-erga-token": toySeal(c.key, "v", { p: who.p, sub: who.sub, g: who.g, x: who.x }, now + 60), ...NO_STORE },
      cookies: [] as string[],
    };
  }
  if (
    c.agents === "off" ||
    who.kind !== "person" ||
    who.i == null ||
    q.method !== "POST" ||
    c.idp === "access" ||
    elsewhere(q, c) ||
    gone(env, who)
  )
    return null;
  const days = now + (c.grantDays ?? 30) * 24 * HOUR;
  const a = c.agents === "oauth" && q.path === "/oauth/authorize" ? asked(q, c) : null;
  const back = (o: Record<string, string>) => ({
    status: 302,
    headers: { location: wq(a!.redirect, { ...o, ...(a!.state ? { state: a!.state } : {}), iss: `${sch(c)}${c.shell}` }), ...NO_STORE },
    cookies: [] as string[],
  });
  if (verb === "deny" && a) return back({ error: "access_denied" });
  if (!g || !B64.test(g) || g.length > 64) return null;
  if (verb === "code" && a)
    return back({
      code: toySeal(c.key, "c", { p: who.p, sub: who.sub, g, k: a.client, r: a.redirect, ch: a.challenge, u: days }, now + 60),
    });
  if (verb === "token" && Number(end) > now)
    return {
      headers: { "x-erga-token": toySeal(c.key, "a", { p: who.p, sub: who.sub, g }, Math.min(Number(end), days)), ...NO_STORE },
      cookies: [] as string[],
    };
  return null;
}

function toyAgents(q: Req, c: Config, env: ToyEnv, now: number, o: string): Answer | null {
  const isRes = q.path === "/.well-known/oauth-protected-resource" || q.path === "/.well-known/oauth-protected-resource/mcp";
  if (isRes || q.path === "/.well-known/oauth-authorization-server") {
    if (!/^(GET|HEAD|OPTIONS)$/.test(q.method)) return res(405, "GET only");
    const body = isRes ? { resource: `${o}/mcp`, authorization_servers: [o] } : { issuer: o, token_endpoint: `${o}/oauth/token` };
    return json(200, body, { "cache-control": "public, max-age=3600" });
  }
  if (q.path !== "/oauth/token" && q.path !== "/oauth/register") return null;
  if (q.method === "OPTIONS") return res(204, "", { "access-control-allow-origin": "*" });
  if (q.method !== "POST") return res(405, "POST only");
  const body = q.headers["x-erga-form"];
  if (body == null) return { do: "body" };
  if (q.path === "/oauth/register") {
    let m: Record<string, unknown> | null = null;
    try {
      m = JSON.parse(body);
    } catch {}
    const uris = m && Array.isArray(m.redirect_uris) ? m.redirect_uris : null;
    if (!uris?.length || uris.length > 10) return json(400, { error: "invalid_client_metadata" });
    if (uris.some((u) => typeof u !== "string" || u.length > 500 || u.includes("#") || !okUri(u, c)))
      return json(400, { error: "invalid_redirect_uri" });
    if (m!.token_endpoint_auth_method != null && m!.token_endpoint_auth_method !== "none")
      return json(400, { error: "invalid_client_metadata" });
    const name = typeof m!.client_name === "string" ? m!.client_name : "";
    const lbl =
      name
        .replace(/\s*\(.*$/, "")
        .replace(/[^A-Za-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 40) || "app";
    const tail = toyHash(`${c.key}:client.${q.id}`)
      .replace(/[^A-Za-z0-9]/g, "")
      .slice(0, 6)
      .toLowerCase();
    return json(201, { client_id: `${lbl}.${tail}`, client_id_issued_at: now, redirect_uris: uris });
  }
  const f = Object.fromEntries(new URLSearchParams(body));
  let g: { p: string; sub: string; g: string; k: string; u: number; x?: string } | null = null;
  if (f.grant_type === "authorization_code") {
    const code = toyOpen<{ p: string; sub: string; g: string; k: string; r: string; ch: string; u: number }>(c.key, "c", f.code, now);
    if (
      code &&
      code.r === f.redirect_uri &&
      /^[A-Za-z0-9._~-]{43,128}$/.test(f.code_verifier ?? "") &&
      toyHash(f.code_verifier!) === code.ch
    )
      g = { ...code, x: toyHash(`${c.key}:exchange.${q.id}`).slice(0, 16) };
  } else if (f.grant_type === "refresh_token") g = toyOpen(c.key, "r", f.refresh_token, now);
  else return json(400, { error: "unsupported_grant_type" });
  if (!g || g.k !== f.client_id || !(g.u > now) || gone(env, g)) return json(400, { error: "invalid_grant" });
  const who = { p: g.p, sub: g.sub, g: g.g, x: g.x };
  if (f.grant_type === "refresh_token") {
    const v = toyOpen<{ p: string; sub: string; g: string; x?: string }>(c.key, "v", q.headers["x-erga-exchange"], now);
    if (!v || v.p !== g.p || v.sub !== g.sub || v.g !== g.g || v.x !== g.x) return { do: "refresh", agent: who };
  }
  const e = Math.min(now + HOUR, g.u);
  return json(200, {
    access_token: toySeal(c.key, "a", who, e),
    token_type: "Bearer",
    expires_in: e - now,
    refresh_token: toySeal(c.key, "r", { ...who, k: g.k, u: g.u }, g.u),
  });
}

export function toyGate(q: Req, c: Config, env: ToyEnv = {}): Answer {
  const now = Math.floor(q.now / 1000);
  const o = `${sch(c)}${c.shell}`;
  const [S, I, O, M, N] = [cn(c, "erga"), cn(c, "signin"), cn(c, "out"), cn(c, "member", false), cn(c, "nonce", false)];
  const oauth = c.agents === "oauth" && c.idp !== "access";
  if (oauth && q.host === c.shell) {
    const ag = toyAgents(q, c, env, now, o);
    if (ag) return ag;
  }
  if (c.idp === "access" && q.host === c.shell && q.path === "/_edge/sign-in" && q.method === "GET") {
    const who = callerOf(q, c, env, now);
    if (who === "gone") return res(401, "gone", {}, [endM(c)]);
    return who === "bad" || who.kind !== "person" || framed(q) ? unauth(c) : to(nextOf(q.query.next, c), [mkM(c, who, who.e, now)]);
  }
  if (q.path.startsWith("/_edge/") || q.host === `accept.${c.content}`) {
    if (q.method !== "GET") return res(404, "Not found");
    if (q.host === `accept.${c.content}` && !ss(c)) {
      if (q.path === "/_edge/accept") {
        const t = toyOpen<{ n: string; m: number; p: string; sub: string }>(c.key, "t", q.query.ticket, now);
        if (!t?.sub || !onDoc(q.query.back, c) || !(t.m > now)) return res(400, "retry");
        if (gone(env, t)) return res(400, "gone");
        const ns = q.cookies[N] ?? [];
        if (!ns.length) return res(400, "unsupported", { "content-type": "text/html; charset=utf-8" });
        if (!ns.some((n) => toyOpen(c.key, "n", n, now) && toyHash(n) === t.n)) return res(400, "retry");
        return hop(c, q.query.back, [
          ck(c, M, toySeal(c.key, "m", { p: t.p, sub: t.sub }, t.m), t.m - now, "None", c.content),
          ck(c, N, toySeal(c.key, "d", {}, now + 20), 20, "None", c.content),
        ]);
      }
      if (q.path === "/_edge/sign-out") {
        const ends = [ck(c, M, "", 0, "None", c.content), ck(c, N, "", 0, "None", c.content)];
        if (!c.open && !framed(q) && isPage(q)) return to(`${o}/auth/signed-out?end`, ends);
        return c.open || any<{ p: string; sub: string }>(c.key, "m", q.cookies[M], now)?.sub
          ? res(200, "", {}, ends)
          : res(401, "Sign in first.");
      }
    } else if (q.host === c.shell && q.path === "/_edge/vouch" && !ss(c)) {
      const m = any<{ p: string; sub: string }>(c.key, "m", q.cookies[sm(c)], now);
      if (!m?.sub) return isPage(q) ? toIn(q, c, onDoc(q.query.back, c) ? q.query.back : "/") : unauth(c);
      if (gone(env, m)) return res(401, "gone", {}, [endM(c)]);
      if (!onDoc(q.query.back, c) || q.query.n?.length !== 43 || !B64.test(q.query.n)) return res(400, "bad");
      return hop(
        c,
        wq(`${sch(c)}accept.${c.content}/_edge/accept`, {
          ticket: toySeal(c.key, "t", { n: q.query.n, m: m.e, p: m.p, sub: m.sub }, Math.min(now + 60, m.e)),
          back: q.query.back,
        })
      );
    } else if (c.idp !== "access" && q.host === c.shell && q.path === "/_edge/sign-in") {
      const names = Object.keys(c.idp);
      const name = q.query.idp ?? (names.length === 1 ? names[0]! : "");
      const idp = Object.hasOwn(c.idp, name) ? c.idp[name]! : null;
      if (!idp) return res(404, "Not found");
      if (framed(q)) return unauth(c);
      const had = any<{ s: string; v: string; p: string; t: string }>(c.key, "i", q.cookies[I], now);
      const t = /^[a-z]{1,16}$/.test(q.query.x ?? "") ? q.query.x! : "";
      const join = had && had.p === name && had.t === t;
      const s = join ? had.s : toyHash(`${c.key}:state.${q.id}`).slice(0, 32);
      const v = join ? had.v : toyHash(`${c.key}:pkce.${q.id}`);
      const st = toySeal(c.key, "i", { s, v, x: nextOf(q.query.next, c), p: name, t }, now + 600);
      return to(
        wq(idp.authorize, {
          response_type: "code",
          client_id: idp.client,
          redirect_uri: `${o}/_edge/callback`,
          scope: idp.scope,
          state: s,
          code_challenge: toyHash(v),
          code_challenge_method: "S256",
          ...(q.cookies[O]?.length ? { prompt: "select_account" } : {}),
          ...(idp.more ?? {}),
        }),
        [ck(c, I, st, 600, "Lax")]
      );
    } else if (c.idp !== "access" && q.host === c.shell && q.path === "/_edge/callback") {
      const st = any<{ s: string; v: string; x: string; p: string; t: string }>(c.key, "i", q.cookies[I], now);
      if (!st || !q.query.state || st.s !== q.query.state) {
        const s = any<Identity>(c.key, "s", q.cookies[S], now);
        if (s && gone(env, s)) return res(401, "gone", {}, [ck(c, S, "", 0, "Lax"), endM(c)]);
        return s ? to("/") : res(400, "expired");
      }
      const clr = [ck(c, I, "", 0, "Lax")];
      if (q.query.error || !q.query.code)
        return c.chooser != null ? to(wq(c.chooser, { next: st.x, canceled: "" }), clr) : res(403, "refused", {}, clr);
      return {
        do: "exchange",
        idp: st.p,
        code: q.query.code,
        verifier: st.v,
        redirect: `${o}/_edge/callback`,
        next: st.x,
        x: st.t,
        iss: q.query.iss,
      };
    }
    return res(404, "Not found");
  }
  if (isDoc(q.host, c)) {
    if (c.open) return fwd(NONE);
    const m = any<{ p: string; sub: string }>(c.key, "m", q.cookies[M], now);
    if (m?.sub)
      return gone(env, m)
        ? res(401, "gone", {}, ss(c) ? [endM(c)] : [ck(c, M, "", 0, "None", c.content), ck(c, N, "", 0, "None", c.content)])
        : fwd({ kind: "person", p: m.p, sub: m.sub });
    if (!isPage(q) || (ss(c) && framed(q))) return res(401, "Sign in first.");
    const back = wq(`${sch(c)}${q.host}${q.path}`, q.query);
    if (ss(c)) return to(wq(`${o}${c.chooser ?? "/_edge/sign-in"}`, { next: back }));
    if (any(c.key, "d", q.cookies[N], now)) return res(401, "dropped-cookie");
    const nonce = toySeal(c.key, "n", { r: q.id }, now + 120);
    return hop(c, wq(`${o}/_edge/vouch`, { back, n: toyHash(nonce) }), [ck(c, N, nonce, 120, "None", c.content)]);
  }
  if (q.host !== c.shell) return c.sites?.includes(q.host) ? fwd(NONE) : res(404, "Not found");
  if (c.health && (q.method === "GET" || q.method === "HEAD") && q.path === c.health) return fwd(NONE);
  const who = callerOf(q, c, env, now);
  if (who === "gone") return res(401, "gone", {}, c.idp === "access" ? [endM(c)] : [ck(c, S, "", 0, "Lax"), endM(c)]);
  if (who === "bad") return unauth(c, /^Bearer(?:\s|$)/i.test(q.headers.authorization ?? ""));
  if (oauth && q.method === "POST" && q.path === "/oauth/refresh") return who.kind === "agent" ? fwd(who) : unauth(c);
  if (oauth && q.method === "POST" && (q.path === "/oauth/device_authorization" || q.path === "/oauth/device_authorization/poll"))
    return fwd(NONE);
  if (who.kind === "person" && elsewhere(q, c)) return res(403, "csrf");
  if (oauth && who.kind === "agent" && /^\/oauth\/(authorize|device(\/done)?)$/.test(q.path)) return res(403, "no-agent");
  if (oauth && q.path === "/oauth/authorize") {
    if (!/^(GET|HEAD|POST)$/.test(q.method)) return res(405, "GET or POST only");
    if (who.kind !== "person") return isPage(q) ? toIn(q, c) : unauth(c);
    return asked(q, c) ? fwd(who) : res(400, "invalid");
  }
  if (q.method === "GET" && q.path === "/auth/signed-out") {
    if (c.idp === "access") return to("/cdn-cgi/access/logout");
    if (who.kind === "none") return fwd(who);
  }
  if (who.kind === "none" && !c.open) return isPage(q) ? toIn(q, c) : unauth(c);
  if (
    c.agents !== "oauth" &&
    ((/^\/(oauth(\/|$)|\.well-known\/oauth-)/.test(q.path) &&
      (c.agents === "off" || c.idp !== "access" || q.path !== "/oauth/device/done" || q.method !== "GET")) ||
      (c.agents === "off" && /^\/(mcp|tokens\/(new|scope)|api\/agent\/bridge)(\/|$)/.test(q.path)))
  )
    return res(404, "Not found");
  const has = who.kind === "person" ? any<{ p: string; sub: string }>(c.key, "m", q.cookies[sm(c)], now) : null;
  const need = who.kind === "person" && isPage(q) && (!has?.sub || has.p !== who.p || has.sub !== who.sub);
  return fwd(who, need ? [mkM(c, who, who.e, now)] : [], need);
}
