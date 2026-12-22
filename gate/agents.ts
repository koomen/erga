// MCP's authorization server, as the gate's first part (core.ts, `gate`): the addresses that are open to an agent's app
// with no proof (its metadata, registration, the token endpoint), and the check of an authorization request (`asked`),
// which the core's `pass` and `after` use.

import { NO_END } from "./caller.ts";
import type { Answer, Caller, Config, Req } from "./core.ts";
import {
  B64,
  elsewhere,
  framed,
  hmac,
  HOUR,
  json,
  NO_STORE,
  open,
  respond,
  same,
  scheme,
  seal,
  sha256,
  SIGN_IN_DAYS,
  TOKEN,
  withQuery,
} from "./http.ts";
import { metadataMethod } from "./metadata.ts";
import { parseQuery } from "./private.ts";

/** External agents mode: off (blocked), bridge (local OAuth, hosted callbacks off), or oauth (full MCP OAuth). */
export type AgentMode = "off" | "bridge" | "oauth";

export const TOKEN_PATH = "/oauth/token";
export const REGISTER = "/oauth/register";
/** One-time OAuth code display page for remote/SSH local agents (PKCE authorization_code callback). */
export const DEVICE_DONE = "/oauth/device/done";
/** Where an agent's app reads which server signs it in (RFC 9728), and that server's addresses (RFC 8414). */
export const RESOURCE = "/.well-known/oauth-protected-resource";
export const SERVER = "/.well-known/oauth-authorization-server";

/** Loopback callbacks for local agents (erga-bridge, local MCP), allowed whenever agents != "off". */
const LOOPBACK_URI = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/[\x21-\x7e]*)?$/;
/** Hosted MCP apps' own OAuth callbacks, allowed only when agents == "oauth". */
const HOSTED_URI =
  /^https:\/\/(antigravity\.google\/oauth-callback|claude\.(ai|com)\/api\/mcp\/auth_callback|chatgpt\.com\/connector_platform_oauth_redirect)$/;
export const allowedRedirect = (u: string, c: Pick<Config, "https" | "shell" | "redirects" | "service"> & { agents?: AgentMode }) =>
  (c.agents != "off" &&
    (LOOPBACK_URI.test(u) || u == `${scheme(c)}${c.shell}${DEVICE_DONE}` || (c.agents != "bridge" && HOSTED_URI.test(u)))) ||
  !!c.redirects?.includes(u) ||
  (!!c.service && u == c.service);

/** An authorization request's values, if they are whole: a client, a redirect it may have, a PKCE challenge (S256). */
export function asked(q: Req, c: Config) {
  const { client_id: client, redirect_uri: redirect, code_challenge: challenge, state } = q.query;
  const ok =
    q.query.response_type == "code" &&
    !!client &&
    client.length <= 200 &&
    !!redirect &&
    redirect.length <= 500 &&
    !redirect.includes("#") &&
    allowedRedirect(redirect, c) &&
    q.query.code_challenge_method == "S256" &&
    challenge?.length == 43 &&
    B64.test(challenge);
  return ok ? { client, redirect, challenge, state } : null;
}

/** Whether a shell path belongs to an external-agent feature turned off by Config.agents. */
export function agentBlocked(q: Req, c: Config): boolean {
  if (c.agents != "off") return false;
  if (/^\/(oauth(\/|$)|\.well-known\/oauth-)/.test(q.path)) return true;
  return /^\/(mcp|tokens\/(new|scope)|api\/agent\/bridge)(\/|$)/.test(q.path);
}

/**
 * The addresses of MCP's authorization server that are open to an agent's app with no proof: its metadata, and the
 * token endpoint. Null: another address, or the server is off.
 */
export async function agents(q: Req, c: Config): Promise<Answer | null> {
  if (c.idp == "access" || c.agents == "off" || q.host != c.shell) return null;
  if (q.path != TOKEN_PATH && q.path != REGISTER) return metadata(q, c);
  if (q.method == "OPTIONS") return respond(204, "", CORS);
  if (q.method != "POST") return respond(405, "POST only");
  const now = Math.floor(q.now / 1000);
  return q.path == TOKEN_PATH ? token(q, c, now) : register(q, c, now);
}

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "content-type",
  "access-control-allow-methods": "POST",
};

/**
 * POST /oauth/register: an agent's app registers itself (OAuth Dynamic Client Registration,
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
async function register(q: Req, c: Config, now: number): Promise<Answer> {
  const bad = (error_description: string) => json(400, { error: "invalid_client_metadata", error_description });
  let m: { redirect_uris?: unknown; client_name?: unknown; token_endpoint_auth_method?: unknown } | null = null;
  try {
    m = JSON.parse(await q.body());
  } catch {}
  const uris = m && Array.isArray(m.redirect_uris) ? m.redirect_uris : null;
  if (!uris || !uris.length || uris.length > 10) return bad("redirect_uris: one to ten addresses");
  for (const u of uris)
    if (typeof u != "string" || u.length > 500 || u.includes("#") || !allowedRedirect(u, c))
      return json(400, {
        error: "invalid_redirect_uri",
        error_description:
          c.agents != "bridge"
            ? "Only this computer's addresses (http://localhost) or allowed app callbacks."
            : "Only this computer's addresses (http://localhost) or configured redirect URIs.",
      });
  if (m!.token_endpoint_auth_method != null && m!.token_endpoint_auth_method != "none")
    return bad("token_endpoint_auth_method: none only (a public client)");
  const name = typeof m!.client_name == "string" ? m!.client_name : "";
  // (The app's name, before any part in brackets: Claude Code names itself "Claude Code (<the server's name>)".
  //  A middle dot separates `<client> · <host>`, encoded as `~` so the host survives in the client ID.)
  const seg = (s: string) => s.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const [first, ...rest] = name.replace(/\s*\(.*$/, "").split("·");
  const head = seg(first);
  const host = seg(rest.join("-"));
  const label = (host ? `${head ? `${head.slice(0, 26)}~` : ""}${host.slice(0, 22)}` : head.slice(0, 40)) || "app";
  const tail = (await hmac(c.key, `client.${q.id}`))
    .replace(/[^A-Za-z0-9]/g, "")
    .slice(0, 6)
    .toLowerCase();
  return json(201, {
    client_id: `${label}.${tail}`,
    client_id_issued_at: now,
    redirect_uris: uris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    ...(name ? { client_name: name.slice(0, 100) } : {}),
  });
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
  const origin = `${scheme(c)}${c.shell}`;
  const cache = { "cache-control": "public, max-age=3600" };
  const resource = q.path == RESOURCE || q.path == `${RESOURCE}/mcp`;
  if (!resource && q.path != SERVER) return null;
  // Read, never written.
  const m = metadataMethod(q.method);
  if (m) return respond(m.status, m.body, m.headers);
  if (resource)
    return json(
      200,
      { resource: `${origin}/mcp`, authorization_servers: [origin], bearer_methods_supported: ["header"], resource_name: "Erga" },
      cache
    );
  return json(
    200,
    {
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}${TOKEN_PATH}`,
      registration_endpoint: `${origin}${REGISTER}`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: ["S256"],
      // The approval's answer names this issuer (RFC 9207; agentAfter).
      authorization_response_iss_parameter_supported: true,
    },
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
 * POST /oauth/token: a code with its PKCE verifier, or a refresh grant that Erga still has (`Req.live`), for an agent
 * token.
 *
 * The gate keeps no state, so a code is good for each request of its 60 seconds, to whoever holds its PKCE verifier.
 * Each such exchange marks its tokens with an ID of its own (`x`), which a refresh keeps. Erga takes the tokens of
 * one exchange only for a grant, and ends the grant when a token of another comes (server/identity/grants.ts): a
 * second use of a code gives nothing, and the person sees it.
 */
async function token(q: Req, c: Config, now: number): Promise<Answer> {
  const f = parseQuery(await q.body()).query;
  const bad = (error = "invalid_grant") => json(400, { error });
  let g: Grant | null = null;
  if (f.grant_type == "authorization_code") {
    const code = await open<Grant & { r: string; ch: string }>(c.key, "c", f.code, now);
    const v = f.code_verifier ?? "";
    if (code && code.r == f.redirect_uri && allowedRedirect(code.r, c) && /^[A-Za-z0-9._~-]{43,128}$/.test(v))
      if (same(await sha256(v), code.ch)) g = { ...code, x: (await hmac(c.key, `exchange.${q.id}`)).slice(0, 16) };
  } else if (f.grant_type == "refresh_token") {
    g = await open<Grant>(c.key, "r", f.refresh_token, now);
  } else return bad("unsupported_grant_type");
  if (!g || g.k != f.client_id || !(g.u > now)) return bad();
  const who = { p: g.p, sub: g.sub, g: g.g, x: g.x };
  if (f.grant_type == "refresh_token") {
    // No answer about the grant (an outage): the app keeps its refresh grant, and tries again.
    const live = await q.live({ kind: "agent", ...who }).catch(() => null);
    if (live == null) return json(503, { error: "temporarily_unavailable" });
    if (!live) return bad();
  }
  const e = Math.min(now + HOUR, g.u);
  return json(200, {
    access_token: await seal(c.key, "a", who, e),
    token_type: "Bearer",
    expires_in: e - now,
    refresh_token: await seal(c.key, "r", { ...who, k: g.k, u: g.u }, g.u),
  });
}

/**
 * Signs agent credentials asked by Erga (`x-erga-gate`) in `after`: OAuth authorize `code`/`deny` (POST consent or
 * top-level GET for the connected agent), and pasted `token`.
 */
export async function agentAfter(
  q: Req,
  c: Config,
  [verb, g, end]: string[],
  who: Caller,
  now: number
): Promise<{ status?: number; headers: Record<string, string>; cookies: string[] } | null> {
  if (c.agents == "off" || q.host != c.shell || c.idp == "access") return null;
  const silent =
    !!c.service && q.method == "GET" && q.path == "/oauth/authorize" && q.query.redirect_uri == c.service && verb == "code" && !framed(q);
  if (who.kind != "person" || who.i == null || (!silent && q.method != "POST") || elsewhere(q, c)) return null;
  const maxH = Math.min((c.grantDays ?? 30) * 24, c.hours ?? SIGN_IN_DAYS * 24);
  const days = now + maxH * HOUR;
  if (q.path == "/oauth/authorize") {
    const a = asked(q, c);
    if (a) {
      const iss = `${scheme(c)}${c.shell}`;
      const back = (o: Record<string, string>) => ({
        status: 302,
        headers: { location: withQuery(a.redirect, { ...o, ...(a.state ? { state: a.state } : {}), iss }), ...NO_STORE },
        cookies: [],
      });
      if (verb == "deny") return back({ error: "access_denied" });
      if (verb == "code" && g && B64.test(g) && g.length <= 64) {
        const code = await seal(
          c.key,
          "c",
          { p: who.p, sub: who.sub, g, k: a.client, r: a.redirect, ch: a.challenge, u: silent ? NO_END : days },
          now + 60
        );
        return back({ code });
      }
    }
  }
  if (!silent && verb == "token" && g && B64.test(g) && g.length <= 64 && Number(end) > now) {
    const token = await seal(c.key, "a", { p: who.p, sub: who.sub, g }, Math.min(Number(end), days));
    return { headers: { [TOKEN]: token, ...NO_STORE }, cookies: [] };
  }
  return null;
}
