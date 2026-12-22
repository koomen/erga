// Standalone AWS PrivateLink agent boundary (`:8082`) and browser `/oauth/authorize` code signing:
// Imports only `./caller.ts` (in-memory `WeakMap<Request, Proven>`) and `./metadata.ts` (the metadata's
// methods, which imports nothing) so reviewers auditing AWS ALB + PrivateLink read `gate/caller.ts`,
// `gate/metadata.ts`, `gate/alb.ts`, this file, and `server/identity/{mount,mode}.ts`.
//
// Serves strictly:
//   - GET|HEAD `/.well-known/oauth-protected-resource` (and `/mcp` suffix); OPTIONS: a preflight's 204; else 405
//   - GET|HEAD `/.well-known/oauth-authorization-server`; OPTIONS and other methods as above (`gate/metadata.ts`)
//   - POST|OPTIONS     `/oauth/register` (RFC 7591 DCR, configured redirects and the connected agent's only)
//   - POST|OPTIONS     `/oauth/token` (PKCE S256 `authorization_code` and live-checked `refresh_token`)
//   - *                `/mcp` (Bearer-authenticated agent requests only; scrubs all private/ALB headers, Authorization, and Cookie)
// Every other path (including `/oauth/authorize`, `/documents`, `/admin`, `/_edge/*`) returns 404.

import { NO_END, type Proven, withCaller } from "./caller.ts";
import { metadataMethod } from "./metadata.ts";

/** Shared secret header injected by EC2's private nginx listener (`:8082`). Never accepted from outside. */
export const PRIVATE = "x-erga-private";

/** The listener's paths, as the pattern of nginx's one location (deploy/hosts/aws/machine.ts): any other is a 404 there. */
export const PRIVATE_AGENT_LOCATIONS = "^(/\\.well-known/oauth-|/oauth/token$|/oauth/register$|/mcp($|/))";

const ASK = "x-erga-gate";
const RESOURCE = "/.well-known/oauth-protected-resource";
const SERVER = "/.well-known/oauth-authorization-server";
const REGISTER = "/oauth/register";
const TOKEN_PATH = "/oauth/token";
const HOUR = 3600;
export const B64 = /^[A-Za-z0-9_-]+$/;
const BEARER = /^Bearer(?:\s|$)/i;
const NO_STORE = { "cache-control": "no-store", "referrer-policy": "no-referrer" };
const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type", "access-control-allow-methods": "POST" };
const STRIP_HEADERS = [ASK, PRIVATE, "x-amzn-oidc-data", "x-amzn-oidc-identity", "x-amzn-oidc-accesstoken"] as const;

const enc = new TextEncoder();
const b64url = (bytes: ArrayBuffer | Uint8Array) => Buffer.from(bytes as Uint8Array).toString("base64url");

/** Whether two texts are the same, in a time that does not say where they differ. */
export const same = (a: string, b: string) => {
  let d = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d == 0;
};

/** Whether a request carries the EC2 private nginx listener's shared secret (`>= 32` chars, constant time). */
export const isPrivateRequest = (request: Request, key: string): boolean =>
  key.length >= 32 && same(request.headers.get(PRIVATE) ?? "", key);

/** The gate's key, imported once for each isolate. */
const keys = new Map<string, Promise<CryptoKey>>();

/** The HMAC-SHA-256 of `text` under the gate's key, as base64url. */
export async function hmac(key: string, text: string): Promise<string> {
  let k = keys.get(key);
  if (!k) {
    if (keys.size > 4) keys.clear();
    keys.set(key, (k = crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])));
  }
  return b64url(await crypto.subtle.sign("HMAC", await k, enc.encode(text)));
}

export const sha256 = async (text: string) => b64url(await crypto.subtle.digest("SHA-256", enc.encode(text)));

/** The value `<kind>.<claims>.<HMAC>`: `claims` with its end `e` (seconds). */
export async function seal(key: string, kind: string, claims: object, e: number): Promise<string> {
  const body = `${kind}.${b64url(enc.encode(JSON.stringify({ ...claims, e })))}`;
  return `${body}.${await hmac(key, body)}`;
}

/** A value's claims, if it is this kind's, the key's, and has not ended. */
export async function open<T = Record<string, unknown>>(
  key: string,
  kind: string,
  value: string | undefined,
  now: number
): Promise<(T & { e: number }) | null> {
  if (!value || value.length > 4096) return null;
  const [is, claims, mac, more] = value.split(".");
  if (is != kind || !B64.test(claims ?? "") || !mac || more != null) return null;
  if (!same(mac, await hmac(key, `${kind}.${claims}`))) return null;
  try {
    const c = JSON.parse(Buffer.from(claims, "base64url").toString("utf8"));
    return c && typeof c.e == "number" && c.e > now ? c : null;
  } catch {
    return null;
  }
}

const plain = (status: number, body: string | null = null, headers: Record<string, string> = {}) =>
  new Response(body, {
    status,
    headers: { ...NO_STORE, "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", ...headers },
  });

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      ...NO_STORE,
      "content-type": "application/json",
      "access-control-allow-origin": "*",
      "x-content-type-options": "nosniff",
      ...headers,
    },
  });

const withQuery = (path: string, params: Record<string, string>) =>
  `${path}${path.includes("?") ? "&" : "?"}${new URLSearchParams(params)}`;

const decParam = (s: string) => {
  try {
    return decodeURIComponent(s.replace(/\+/g, " "));
  } catch {
    return "";
  }
};

/** First-value-wins query/form parser that flags two different raw parameter names decoding to the same key. */
export function parseQuery(raw: string): { query: Record<string, string>; dup: boolean } {
  const query: Record<string, string> = Object.create(null);
  const rawKey: Record<string, string> = Object.create(null);
  let dup = false;
  for (const part of raw.split("&")) {
    const at = part.indexOf("=");
    const rk = at < 0 ? part : part.slice(0, at);
    const dk = decParam(rk);
    if (!dk) continue;
    if (dk in rawKey) {
      if (rawKey[dk] != rk) dup = true;
      continue;
    }
    rawKey[dk] = rk;
    query[dk] = at < 0 ? "" : decParam(part.slice(at + 1));
  }
  return { query, dup };
}

/** The body of the token endpoint (a form) or of registration (JSON, RFC 7591): "" for one of another type, or over 8 KB. */
export const readBody = async (request: Request): Promise<string> => {
  if (!/^application\/(x-www-form-urlencoded|json)\b/i.test(request.headers.get("content-type") ?? "")) return "";
  const body = await request.text();
  return body.length <= 8192 ? body : "";
};

/** The redirects an agent's app may use here: the configured ones, and the connected agent's. */
export const withService = (redirects: readonly string[] = [], service?: string | null): readonly string[] =>
  service ? [...redirects, service] : redirects;

export interface PrivateAuthRequest {
  client: string;
  redirect: string;
  challenge: string;
  state?: string;
}

/** Strict OAuth `/oauth/authorize` query validator for ALB + PrivateLink (the given `redirects` only, never loopback/hosted). */
export function parsePrivateAuthorize(search: string, redirects: readonly string[] = []): PrivateAuthRequest | "dup" | null {
  const { query, dup } = parseQuery(search.startsWith("?") ? search.slice(1) : search);
  if (dup) return "dup";
  const { client_id: client, redirect_uri: redirect, code_challenge: challenge, state } = query;
  const ok =
    query.response_type == "code" &&
    !!client &&
    client.length <= 200 &&
    !!redirect &&
    redirect.length <= 500 &&
    !redirect.includes("#") &&
    redirects.includes(redirect) &&
    query.code_challenge_method == "S256" &&
    !!challenge &&
    challenge.length == 43 &&
    B64.test(challenge);
  return ok ? { client, redirect, challenge, ...(state ? { state } : {}) } : null;
}

export interface FinishPrivateAuthorize {
  request: Request;
  answer: Response;
  ask: string;
  authReq: PrivateAuthRequest;
  caller: { p: string; sub: string };
  privateHost: string;
  /** The connected agent's redirect URI (gate/core.ts, Config.service). */
  service?: string | null;
  edgeKey: () => Promise<string> | string;
  maxDays: () => Promise<number> | number;
  nowSec: number;
}

/** Signs a browser `/oauth/authorize` `code` or `deny` redirect for `privateHost` (POST consent, or silent top-level GET for the connected agent). */
export async function finishPrivateAuthorize(o: FinishPrivateAuthorize): Promise<Response | null> {
  const [verb, grant] = o.ask.split(" ");
  const method = o.request.method;
  const framed = /^(i?frame|object|embed|fencedframe)$/.test(o.request.headers.get("sec-fetch-dest") ?? "");
  const silent = method == "GET" && verb == "code" && !framed && !!o.service && o.authReq.redirect == o.service;
  if (method != "POST" && !silent) return null;
  const iss = `https://${o.privateHost}`;
  const back = (extra: Record<string, string>) =>
    plain(302, null, {
      location: withQuery(o.authReq.redirect, { ...extra, ...(o.authReq.state ? { state: o.authReq.state } : {}), iss }),
    });
  if (verb == "deny") {
    await o.answer.body?.cancel();
    return back({ error: "access_denied" });
  }
  if (verb == "code" && grant && grant.length <= 64 && B64.test(grant)) {
    const code = await seal(
      await o.edgeKey(),
      "c",
      {
        p: o.caller.p,
        sub: o.caller.sub,
        g: grant,
        k: o.authReq.client,
        r: o.authReq.redirect,
        ch: o.authReq.challenge,
        u: silent ? NO_END : o.nowSec + (await o.maxDays()) * 86400,
      },
      o.nowSec + 60
    );
    await o.answer.body?.cancel();
    return back({ code });
  }
  return null;
}

export interface PrivateMount {
  /** Public shell host (fail closed 404 if empty). */
  shell: string;
  /** PrivateLink agent host (e.g. `mcp.erga.example.com`). */
  host: string;
  /** Shared secret from EC2 private nginx (`PRIVATE_AGENT_KEY`, `>= 32` chars). */
  key: string;
  /** EC2 signing key for OAuth codes, access tokens, and refresh tokens (`edgeKey(SESSION_SECRET)`). */
  edgeKey: () => Promise<string> | string;
  /** Configured redirect URIs permitted for private agents. */
  redirects?: readonly string[];
  /** The connected agent's redirect URI (gate/core.ts, Config.service), as the settings say now: asked only where a redirect counts. */
  service?: () => Promise<string | null>;
  /** Whether Erga still has an agent's grant. It throws when Erga can't say. */
  live: (agent: Extract<Proven, { kind: "agent" }>) => Promise<boolean>;
  /** Optional wall-clock override in ms (for deterministic tests). */
  now?: number;
}

interface Grant {
  p: string;
  sub: string;
  g: string;
  k: string;
  u: number;
  x?: string;
}

/** Standalone EC2 `:8082` handler for AWS PrivateLink agent traffic. */
export async function fromPrivate(
  request: Request,
  opts: PrivateMount,
  upstream: (request: Request) => Promise<Response>
): Promise<Response> {
  if (!isPrivateRequest(request, opts.key)) return plain(404, "Not found");
  const url = new URL(request.url);
  const priv = opts.host.toLowerCase();
  const shell = opts.shell.toLowerCase();
  if (!shell || url.host.toLowerCase() != priv) return plain(404, "Not found");
  if (parseQuery(url.search.slice(1)).dup) return plain(400, "Bad request");

  const nowSec = Math.floor((opts.now ?? Date.now()) / 1000);
  const path = url.pathname;
  const method = request.method;
  const origin = `https://${priv}`;
  const allowed = async () => withService(opts.redirects, await opts.service?.());

  // 1. OAuth 2.1 / MCP discovery metadata (RFC 9728 + RFC 8414).
  if (path == RESOURCE || path == `${RESOURCE}/mcp` || path == SERVER) {
    const m = metadataMethod(method);
    if (m) return plain(m.status, m.body || null, m.headers);
    const cache = { "cache-control": "public, max-age=3600" };
    if (path != SERVER)
      return json(
        200,
        { resource: `${origin}/mcp`, authorization_servers: [origin], bearer_methods_supported: ["header"], resource_name: "Erga" },
        cache
      );
    return json(
      200,
      {
        issuer: origin,
        authorization_endpoint: `https://${shell}/oauth/authorize`,
        token_endpoint: `${origin}${TOKEN_PATH}`,
        registration_endpoint: `${origin}${REGISTER}`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["none"],
        code_challenge_methods_supported: ["S256"],
        authorization_response_iss_parameter_supported: true,
      },
      cache
    );
  }

  // 2. Dynamic Client Registration (RFC 7591), configured redirects and the connected agent's only.
  if (path == REGISTER) {
    if (method == "OPTIONS") return plain(204, null, CORS);
    if (method != "POST") return plain(405, "POST only");
    let m: { redirect_uris?: unknown; client_name?: unknown; token_endpoint_auth_method?: unknown } | null = null;
    try {
      m = JSON.parse(await readBody(request));
    } catch {}
    const uris = m && Array.isArray(m.redirect_uris) ? m.redirect_uris : null;
    if (!uris || !uris.length || uris.length > 10)
      return json(400, { error: "invalid_client_metadata", error_description: "redirect_uris: one to ten addresses" });
    const redirects = await allowed();
    for (const u of uris) {
      if (typeof u != "string" || u.length > 500 || u.includes("#") || !redirects.includes(u))
        return json(400, { error: "invalid_redirect_uri", error_description: "Only configured redirect URIs are allowed." });
    }
    if (m!.token_endpoint_auth_method != null && m!.token_endpoint_auth_method != "none")
      return json(400, { error: "invalid_client_metadata", error_description: "token_endpoint_auth_method: none only (a public client)" });
    const name = typeof m!.client_name == "string" ? m!.client_name : "";
    const seg = (s: string) => s.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    const parts = name.replace(/\s*\(.*$/, "").split("·");
    const head = seg(parts[0]);
    const hostSeg = seg(parts.slice(1).join("-"));
    const label = (hostSeg ? `${head ? `${head.slice(0, 26)}~` : ""}${hostSeg.slice(0, 22)}` : head.slice(0, 40)) || "app";
    const tail = (await hmac(await opts.edgeKey(), `client.${crypto.randomUUID()}`)).replace(/[-_]/g, "").slice(0, 6).toLowerCase();
    return json(201, {
      client_id: `${label}.${tail}`,
      client_id_issued_at: nowSec,
      redirect_uris: uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      ...(name ? { client_name: name.slice(0, 100) } : {}),
    });
  }

  // 3. OAuth token exchange (`authorization_code` with PKCE S256, and live-verified `refresh_token`).
  if (path == TOKEN_PATH) {
    if (method == "OPTIONS") return plain(204, null, CORS);
    if (method != "POST") return plain(405, "POST only");
    const f = parseQuery(await readBody(request)).query;
    const key = await opts.edgeKey();
    let g: (Grant & { e: number }) | null = null;
    if (f.grant_type == "authorization_code") {
      const code = await open<Grant & { r: string; ch: string }>(key, "c", f.code, nowSec);
      const verifier = f.code_verifier ?? "";
      if (code && code.r == f.redirect_uri && (await allowed()).includes(code.r) && /^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) {
        if (same(await sha256(verifier), code.ch)) {
          const x = (await hmac(key, `exchange.${crypto.randomUUID()}`)).slice(0, 16);
          g = { ...code, x };
        }
      }
    } else if (f.grant_type == "refresh_token") {
      g = await open<Grant>(key, "r", f.refresh_token, nowSec);
    } else {
      return json(400, { error: "unsupported_grant_type" });
    }
    if (!g || g.k != f.client_id || !(g.u > nowSec)) return json(400, { error: "invalid_grant" });
    const who = { p: g.p, sub: g.sub, g: g.g, ...(g.x !== undefined ? { x: g.x } : {}) };
    if (f.grant_type == "refresh_token") {
      // No answer about the grant (an outage): the app keeps its refresh token, and tries again.
      const live = await opts.live({ kind: "agent", ...who }).catch(() => null);
      if (live == null) return json(503, { error: "temporarily_unavailable" });
      if (!live) return json(400, { error: "invalid_grant" });
    }
    const exp = Math.min(nowSec + HOUR, g.u);
    return json(200, {
      access_token: await seal(key, "a", who, exp),
      token_type: "Bearer",
      expires_in: exp - nowSec,
      refresh_token: await seal(key, "r", { ...who, k: g.k, u: g.u }, g.u),
    });
  }

  // 4. Bearer-authenticated `/mcp` forwarding (scrubs every gate/ALB/Access header, Bearer Authorization, and Cookie).
  if (path == "/mcp") {
    const auth = request.headers.get("authorization") ?? "";
    const m = /^Bearer\s+(\S+)\s*$/i.exec(auth);
    const tok = m ? await open<{ p: string; sub: string; g: string; x?: string }>(await opts.edgeKey(), "a", m[1], nowSec) : null;
    if (!tok) {
      const invalid = BEARER.test(auth);
      return plain(401, "Sign in first.", {
        "www-authenticate": `Bearer resource_metadata="${origin}${RESOURCE}"${invalid ? ', error="invalid_token"' : ""}`,
      });
    }
    const headers = new Headers(request.headers);
    for (const h of STRIP_HEADERS) headers.delete(h);
    headers.delete("authorization");
    headers.delete("cookie");
    const fwd = withCaller(new Request(`${origin}${path}${url.search}`, { method, headers, body: request.body }), {
      kind: "agent",
      p: tok.p,
      sub: tok.sub,
      g: tok.g,
      ...(tok.x !== undefined ? { x: tok.x } : {}),
    });
    const answer = await upstream(fwd);
    if (answer.status == 101 || !answer.headers.has(ASK)) return answer;
    const out = new Headers(answer.headers);
    out.delete(ASK);
    return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers: out });
  }

  return plain(404, "Not found");
}
