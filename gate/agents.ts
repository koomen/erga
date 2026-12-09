// MCP's authorization server, as the gate's first part (core.ts, `gate`): the addresses that are open to an agent's app
// with no proof (its metadata, registration, the token endpoint), and the check of an authorization request (`asked`),
// which the core's `pass` and `after` use. As the core, it does no IO and runs in a CloudFront Function as it is:
// no spread, destructuring, default params, ?., ??, for...of, bare catch {}, or unsettled await (see core.ts).

import type { Answer, Caller, Config, Port, Proven, Req } from "./core.ts";
import {
  B64,
  elsewhere,
  EXCHANGE,
  forward,
  framed,
  gone,
  HOUR,
  json,
  NO_STORE,
  open,
  parseForm,
  respond,
  same,
  scheme,
  seal,
  SIGN_IN_DAYS,
  TOKEN,
  withQuery,
} from "./http.ts";

declare const GATE_ACCESS: boolean | undefined;
declare const GATE_AGENTS_OFF: boolean | undefined;
declare const GATE_OAUTH_AS: boolean | undefined;
declare const GATE_OAUTH_UI: boolean | undefined;
declare const GATE_TRUSTED: boolean | undefined;
declare const GATE_TRUSTED_ALLOWED: boolean | undefined;
declare const GATE_PRIVATE: boolean | undefined;
declare const GATE_PRIVATE_LOCAL: boolean | undefined;
declare const GATE_NO_DENY: boolean | undefined;
declare const GATE_NO_REDIRECTS: boolean | undefined;

/** External agents mode: off (blocked at public edge; privateHost still serves configured redirects), bridge, or oauth. */
export type AgentMode = "off" | "bridge" | "oauth";

/** The header /oauth/token's and /oauth/register's body comes in. */
export const FORM = "x-erga-form";
export const TOKEN_PATH = "/oauth/token";
export const REGISTER = "/oauth/register";
/** Internal route the gate calls on Erga to confirm a grant is still live before refreshing its token. */
export const REFRESH = "/oauth/refresh";
/** Device authorization for remote or headless agents (RFC 8628): start and poll are POST-only; browser approves at /oauth/device. */
export const DEVICE_AUTH = "/oauth/device_authorization";
export const DEVICE_POLL = "/oauth/device_authorization/poll";
export const DEVICE_DONE = "/oauth/device/done";
/** Where an agent's app reads which server signs it in (RFC 9728), and that server's addresses (RFC 8414). */
export const RESOURCE = "/.well-known/oauth-protected-resource";
export const SERVER = "/.well-known/oauth-authorization-server";

/** Loopback and hosted MCP apps' own OAuth callbacks, allowed beside DEVICE_DONE and Config.redirects (not when agents is off). */
const ALLOWED_URI =
  /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/[\x21-\x7e]*)?$|^https:\/\/(antigravity\.google\/oauth-callback|claude\.(ai|com)\/api\/mcp\/auth_callback|chatgpt\.com\/connector_platform_oauth_redirect)$/;
export const allowedRedirect = (
  u: string,
  c: Pick<Config, "https" | "shell" | "redirects" | "trustedRedirects"> & { agents?: AgentMode }
) =>
  (!(typeof GATE_AGENTS_OFF == "undefined" ? c.agents == "off" : GATE_AGENTS_OFF)
    ? ALLOWED_URI.test(u) || u == `${scheme(c)}${c.shell}${DEVICE_DONE}`
    : false) ||
  (!(typeof GATE_NO_REDIRECTS != "undefined" && GATE_NO_REDIRECTS) && !!(c.redirects && c.redirects.includes(u))) ||
  ((typeof GATE_TRUSTED_ALLOWED == "undefined" ? false : GATE_TRUSTED_ALLOWED)
    ? !!(c.trustedRedirects && c.trustedRedirects.includes(u))
    : false);

/** An authorization request's values, if they are whole: a client, a redirect it may have, a PKCE challenge (S256). */
export function asked(q: Req, c: Config) {
  const a = q.query;
  const k = a.client_id;
  const r = a.redirect_uri;
  const ch = a.code_challenge;
  const ok =
    a.response_type == "code" &&
    !!k &&
    k.length <= 200 &&
    !!r &&
    r.length <= 500 &&
    !r.includes("#") &&
    allowedRedirect(r, c) &&
    a.code_challenge_method == "S256" &&
    !!ch &&
    ch.length == 43 &&
    B64.test(ch);
  return ok ? { client: k, redirect: r, challenge: ch, state: a.state } : null;
}

/** Whether a shell path belongs to an external-agent feature turned off by Config.agents. */
export function agentBlocked(q: Req, c: Config): boolean {
  if (typeof GATE_OAUTH_AS == "undefined" ? c.agents == "oauth" : GATE_OAUTH_AS) return false;
  else {
    const off = typeof GATE_AGENTS_OFF == "undefined" ? c.agents == "off" : GATE_AGENTS_OFF;
    if (/^\/(oauth(\/|$)|\.well-known\/oauth-)/.test(q.path)) {
      if ((typeof GATE_PRIVATE == "undefined" ? !!c.privateHost : GATE_PRIVATE) && q.path == "/oauth/authorize") return false;
      return off || !(typeof GATE_ACCESS == "undefined" ? c.idp == "access" : GATE_ACCESS) || q.path != DEVICE_DONE || q.method != "GET";
    }
    return off && /^\/(mcp|tokens\/(new|scope)|api\/agent\/bridge)(\/|$)/.test(q.path);
  }
}

/** Handles all traffic addressed to `c.privateHost`: strictly agent OAuth metadata/register/token/refresh and /mcp; 404 elsewhere. */
export async function privateGate(
  q: Req,
  c: Config,
  p: Port,
  whoOf: (q: Req, c: Config, p: Port, now: number) => Promise<Proven | "bad" | "gone">,
  unauth: (c: Config, invalid?: boolean, host?: string) => Answer
): Promise<Answer> {
  if (c.idp == "access") return respond(404, "Not found");
  const ag = await agents(q, c, p);
  if (ag) return ag;
  if (q.path != "/mcp" && (q.method != "POST" || q.path != REFRESH)) return respond(404, "Not found");
  const who = await whoOf(q, c, p, Math.floor(q.now / 1000));
  if (who == "bad" || who == "gone" || who.kind != "agent") return unauth(c, who == "bad", c.privateHost);
  return forward(who);
}

/**
 * The addresses of MCP's authorization server that are open to an agent's app with no proof: its metadata, and the
 * token endpoint. Null: another address, or the server is off.
 */
export async function agents(q: Req, c: Config, p: Port): Promise<Answer | null> {
  if (typeof GATE_ACCESS == "undefined" ? c.idp == "access" : GATE_ACCESS) return null;
  const priv = !!(
    (typeof GATE_PRIVATE_LOCAL == "undefined" ? !!c.privateHost : GATE_PRIVATE_LOCAL) &&
    c.privateHost &&
    q.host == c.privateHost
  );
  if (!priv && !((typeof GATE_OAUTH_AS == "undefined" ? c.agents == "oauth" : GATE_OAUTH_AS) && q.host == c.shell)) return null;
  const now = Math.floor(q.now / 1000);
  if (q.path == TOKEN_PATH) return await token(q, c, p, now);
  if (q.path == REGISTER) return await register(q, c, p, now);
  return metadata(q, c);
}

/**
 * POST /oauth/register (its body in x-erga-form): an agent's app registers itself (OAuth Dynamic Client Registration,
 * RFC 7591), as MCP's clients expect when a server names no client of theirs (Claude Code asks no --client-id then).
 * Nothing is kept: the answer is a client ID made here, and the redirects the app asked for, if each is one that
 * `asked` takes anyway (this computer's, a known app's, or the deploy's list). A client ID proves nothing, as before: authorize
 * checks the redirect again, the code binds it with the client and the PKCE challenge. The client ID carries the app's
 * own name (client_name, readable: "Claude-Code.x1y2z3"), the label of its approval page and its grant in Settings.
 *
 * The name is the app's own claim: anyone may register any name, and `asked` takes a client ID that was never given
 * out here. A client ID that the gate signed would prove no more (the same app could register the same name), so the
 * approval page says "An app that calls itself <name>" (server/identity/authorize.ts), and the redirect's rule is
 * what keeps the code from another place.
 */
async function register(q: Req, c: Config, p: Port, now: number): Promise<Answer> {
  const cors = {
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "content-type",
    "access-control-allow-methods": "POST",
  };
  if (q.method == "OPTIONS") return respond(204, "", cors);
  if (q.method != "POST") return respond(405, "POST only");
  const body = q.headers[FORM];
  if (body == null) return { do: "body" };
  const bad = (error_description: string) => json(400, { error: "invalid_client_metadata", error_description });
  let m: { redirect_uris?: unknown; client_name?: unknown; token_endpoint_auth_method?: unknown } | null = null;
  try {
    m = JSON.parse(body);
  } catch (_e) {}
  const uris = m && Array.isArray(m.redirect_uris) ? m.redirect_uris : null;
  if (!uris || !uris.length || uris.length > 10) return bad("redirect_uris: one to ten addresses");
  for (let i = 0; i < uris.length; i++) {
    const u = uris[i];
    if (typeof u != "string" || u.length > 500 || u.includes("#") || !allowedRedirect(u, c))
      return json(400, {
        error: "invalid_redirect_uri",
        error_description: (typeof GATE_AGENTS_OFF == "undefined" ? c.agents == "off" : GATE_AGENTS_OFF)
          ? "Only configured redirect URIs are allowed."
          : "Only this computer's addresses (http://localhost) or allowed app callbacks.",
      });
  }
  if (m!.token_endpoint_auth_method != null && m!.token_endpoint_auth_method != "none")
    return bad("token_endpoint_auth_method: none only (a public client)");
  const name = typeof m!.client_name == "string" ? m!.client_name : "";
  // (The app's name, before any part in brackets: Claude Code names itself "Claude Code (<the server's name>)".
  //  A middle dot separates `<client> · <host>`, encoded as `~` so the host survives in the client ID.)
  // Trap: no String.normalize here. CloudFront Functions' runtime has none: the function stopped, and a registration
  // got a 503 (seen on a real distribution, 2026-11-21). gate/build.ts refuses it in a build.
  const seg = (s: string) => s.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const parts = name.replace(/\s*\(.*$/, "").split("·");
  const head = seg(parts[0]);
  const host = parts.length > 1 ? seg(parts.slice(1).join("-")) : "";
  const label = (host ? `${head ? `${head.slice(0, 26)}~` : ""}${host.slice(0, 22)}` : head.slice(0, 40)) || "app";
  const rawTail = await p.hmac(c.key, `client.${q.id}`);
  const tail = rawTail
    .replace(/[^A-Za-z0-9]/g, "")
    .slice(0, 6)
    .toLowerCase();
  const out: Record<string, unknown> = {
    client_id: `${label}.${tail}`,
    client_id_issued_at: now,
    redirect_uris: uris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
  if (name) out.client_name = name.slice(0, 100);
  return json(201, out);
}

/** A client ID as a person reads it: the app's name that it carries (register), with no random tail (`~` -> ` · `). */
export function clientLabel(clientId: string): string {
  const base = clientId.replace(/\.[a-z0-9]{6}$/, "");
  const at = base.indexOf("~");
  const out = at < 0 ? base.replace(/-/g, " ") : `${base.slice(0, at).replace(/-/g, " ")} · ${base.slice(at + 1)}`;
  return out.slice(0, 80);
}

/** The metadata an agent's app reads before it has a token: fixed JSON. */
function metadata(q: Req, c: Config): Answer | null {
  const priv = !!(
    (typeof GATE_PRIVATE_LOCAL == "undefined" ? !!c.privateHost : GATE_PRIVATE_LOCAL) &&
    c.privateHost &&
    q.host == c.privateHost
  );
  const origin = `${scheme(c)}${priv ? c.privateHost : c.shell}`;
  const authOrigin = `${scheme(c)}${c.shell}`;
  const cache = { "cache-control": "public, max-age=3600" };
  const resource = q.path == RESOURCE || q.path == `${RESOURCE}/mcp`;
  if (!resource && q.path != SERVER) return null;
  // Read, never written.
  if (!/^(GET|HEAD|OPTIONS)$/.test(q.method)) return respond(405, "GET only");
  if (resource)
    return json(
      200,
      { resource: `${origin}/mcp`, authorization_servers: [origin], bearer_methods_supported: ["header"], resource_name: "Erga" },
      cache
    );
  return json(
    200,
    Object.assign(
      {
        issuer: origin,
        authorization_endpoint: `${authOrigin}/oauth/authorize`,
        token_endpoint: `${origin}${TOKEN_PATH}`,
        registration_endpoint: `${origin}${REGISTER}`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["none"],
        code_challenge_methods_supported: ["S256"],
        // The approval's answer names this issuer (RFC 9207; agentAfter).
        authorization_response_iss_parameter_supported: true,
      },
      !priv && (typeof GATE_OAUTH_AS == "undefined" ? c.agents == "oauth" : GATE_OAUTH_AS)
        ? { device_authorization_endpoint: `${authOrigin}${DEVICE_AUTH}` }
        : {}
    ),
    cache
  );
}

interface Grant {
  p: string;
  sub: string;
  g: string;
  /** The client. */
  k: string;
  /** The grant's end (seconds). */
  u: number;
  /** The mark of the code's exchange that these tokens come of. */
  x?: string;
}

/**
 * POST /oauth/token (its body in x-erga-form): a code with its PKCE verifier, or a refresh grant, for an agent token.
 *
 * The gate keeps no state, so a code is good for each request of its 60 seconds, to whoever holds its PKCE verifier.
 * Each such exchange marks its tokens with an ID of its own (`x`), which a refresh keeps. Erga takes the tokens of
 * one exchange only for a grant, and ends the grant when a token of another comes (server/identity/grants.ts): a
 * second use of a code gives nothing, and the person sees it.
 */
async function token(q: Req, c: Config, p: Port, now: number): Promise<Answer> {
  const cors = {
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "content-type",
    "access-control-allow-methods": "POST",
  };
  if (q.method == "OPTIONS") return respond(204, "", cors);
  if (q.method != "POST") return respond(405, "POST only");
  const body = q.headers[FORM];
  if (body == null) return { do: "body" };
  const f = parseForm(body);
  const bad = (error?: string) => json(400, { error: error != null ? error : "invalid_grant" });
  let g: (Grant & { e: number }) | null = null;
  if (f.grant_type == "authorization_code") {
    const code = await open<Grant & { r: string; ch: string }>(p, c.key, "c", f.code, now);
    const v = f.code_verifier != null ? f.code_verifier : "";
    if (code && code.r == f.redirect_uri && allowedRedirect(code.r, c) && /^[A-Za-z0-9._~-]{43,128}$/.test(v)) {
      const hash = await p.sha256(v);
      if (same(hash, code.ch)) {
        const rawX = await p.hmac(c.key, `exchange.${q.id}`);
        g = Object.assign({}, code, { x: rawX.slice(0, 16) });
      }
    }
  } else if (f.grant_type == "refresh_token") {
    g = await open<Grant>(p, c.key, "r", f.refresh_token, now);
  } else return bad("unsupported_grant_type");
  if (!g || g.k != f.client_id || !(g.u > now)) return bad();
  if (!(typeof GATE_NO_DENY != "undefined" && GATE_NO_DENY)) {
    const isGone = await gone(p, g);
    if (isGone) return bad();
  }
  const who = { p: g.p, sub: g.sub, g: g.g, x: g.x };
  if (f.grant_type == "refresh_token") {
    const v = await open<{ p: string; sub: string; g: string; x?: string }>(p, c.key, "v", q.headers[EXCHANGE], now);
    if (!v || v.p != g.p || v.sub != g.sub || v.g != g.g || v.x != g.x) return { do: "refresh", agent: who };
  }
  const e = Math.min(now + HOUR, g.u);
  const accessToken = await seal(p, c.key, "a", who, e);
  const refreshToken = await seal(p, c.key, "r", Object.assign({}, who, { k: g.k, u: g.u }), g.u);
  return json(200, {
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: e - now,
    refresh_token: refreshToken,
  });
}

/**
 * Signs agent credentials asked by Erga (`x-erga-gate`) in `after`: refresh pass (shell or privateHost),
 * OAuth authorize `code`/`deny` (POST consent or top-level GET for a deploy-trusted redirect), and pasted `token`.
 */
export async function agentAfter(
  q: Req,
  c: Config,
  p: Port,
  parts: string[],
  who: Caller,
  now: number
): Promise<{ status?: number; headers: Record<string, string>; cookies: string[] } | null> {
  if (
    (typeof GATE_AGENTS_OFF == "undefined" ? c.agents != "off" : !GATE_AGENTS_OFF) ||
    (typeof GATE_OAUTH_UI == "undefined" ? !!c.privateHost : GATE_OAUTH_UI) ||
    (typeof GATE_PRIVATE_LOCAL == "undefined" ? !!c.privateHost : GATE_PRIVATE_LOCAL)
  ) {
    const verb = parts[0];
    const g = parts[1];
    const end = parts[2];
    const onPriv = (typeof GATE_PRIVATE_LOCAL == "undefined" ? !!c.privateHost : GATE_PRIVATE_LOCAL) && q.host == c.privateHost;
    if (q.host != c.shell && !onPriv) return null;
    if (
      ((typeof GATE_OAUTH_AS == "undefined" ? c.agents == "oauth" : GATE_OAUTH_AS) ||
        (typeof GATE_PRIVATE_LOCAL == "undefined" ? !!c.privateHost : GATE_PRIVATE_LOCAL)) &&
      !(typeof GATE_ACCESS == "undefined" ? c.idp == "access" : GATE_ACCESS) &&
      verb == "refresh" &&
      ((typeof GATE_OAUTH_AS == "undefined" ? c.agents == "oauth" : GATE_OAUTH_AS) || onPriv) &&
      who.kind == "agent" &&
      q.method == "POST" &&
      q.path == REFRESH
    ) {
      if (!(typeof GATE_NO_DENY != "undefined" && GATE_NO_DENY)) {
        const rGone = await gone(p, who);
        if (rGone) return null;
      }
      const v = await seal(p, c.key, "v", { p: who.p, sub: who.sub, g: who.g, x: who.x }, now + 60);
      return { headers: Object.assign({ [TOKEN]: v }, NO_STORE), cookies: [] };
    }
    if (q.host != c.shell) return null;
    const silent =
      (typeof GATE_TRUSTED == "undefined"
        ? (c.agents == "oauth" || !!c.privateHost) && !!(c.trustedRedirects && c.trustedRedirects.length)
        : GATE_TRUSTED) &&
      q.method == "GET" &&
      q.path == "/oauth/authorize" &&
      verb == "code" &&
      !framed(q);
    if (
      who.kind != "person" ||
      who.i == null ||
      (!silent && q.method != "POST") ||
      (typeof GATE_ACCESS == "undefined" ? c.idp == "access" : GATE_ACCESS) ||
      elsewhere(q, c)
    )
      return null;
    if (!(typeof GATE_NO_DENY != "undefined" && GATE_NO_DENY)) {
      const isGone = await gone(p, who);
      if (isGone) return null;
    }
    const maxH = Math.min((c.grantDays != null ? c.grantDays : 30) * 24, c.hours != null ? c.hours : SIGN_IN_DAYS * 24);
    const days = now + maxH * HOUR;
    if ((typeof GATE_OAUTH_UI == "undefined" ? c.agents == "oauth" || !!c.privateHost : GATE_OAUTH_UI) && q.path == "/oauth/authorize") {
      const a = asked(q, c);
      if (silent && !(a && c.trustedRedirects && c.trustedRedirects.includes(a.redirect))) return null;
      if (a) {
        const iss = `${scheme(c)}${(typeof GATE_PRIVATE == "undefined" ? c.privateHost : GATE_PRIVATE ? c.privateHost : "") || c.shell}`;
        const back = (o: Record<string, string>) => ({
          status: 302,
          headers: Object.assign(
            { location: withQuery(a.redirect, Object.assign(o, a.state ? { state: a.state } : {}, { iss })) },
            NO_STORE
          ),
          cookies: [],
        });
        if (verb == "deny") return back({ error: "access_denied" });
        if (verb == "code" && g && B64.test(g) && g.length <= 64) {
          const code = await seal(
            p,
            c.key,
            "c",
            { p: who.p, sub: who.sub, g, k: a.client, r: a.redirect, ch: a.challenge, u: days },
            now + 60
          );
          return back({ code });
        }
      }
    }
    if (
      (typeof GATE_AGENTS_OFF == "undefined" ? c.agents != "off" : !GATE_AGENTS_OFF) &&
      !silent &&
      verb == "token" &&
      g &&
      B64.test(g) &&
      g.length <= 64 &&
      Number(end) > now
    ) {
      const tok = await seal(p, c.key, "a", { p: who.p, sub: who.sub, g }, Math.min(Number(end), days));
      return {
        headers: Object.assign({ [TOKEN]: tok }, NO_STORE),
        cookies: [],
      };
    }
  }
  return null;
}
