// AWS Application Load Balancer OIDC authentication in front of the app host (AWS `--front alb`):
// Self-contained EC2 `:8080` admission boundary (zero runtime imports from `gate/core.ts` or CloudFront code, so
// reviewers auditing `--front alb` read only this file plus `server/identity/{mount,mode}.ts`).
//
// ALB signs each person in with the organization's OIDC provider (`authenticate-oidc`) and injects `x-amzn-oidc-data`,
// an ES256 JWT signed by AWS's regional load balancer key. On every request, `fromAlb()` enforces:
//   1. VPC private IP / loopback `GET|HEAD /api/health` passes as `none` (never unauthenticated on the public Host);
//   2. Unknown hosts and `/_edge/*` return `404`;
//   3. `albOf()` verifies `x-amzn-oidc-data` (`alg == "ES256"`, valid `kid`, exact `signer == ALB ARN`, exact `iss` and
//      `client`, unexpired header & payload `exp`, valid `nbf`, ES256 signature against AWS's regional key derived
//      strictly from the configured `signer` ARN, non-empty `sub`, and email from either `email` + `email_verified`
//      (true/"true") or, when configured, a named signed claim after a required prefix, failing closed otherwise);
//   4. Because AWS hardcodes `AWSELBAuthSessionCookie` to `SameSite=None`, cross-origin mutations fail closed with `403`;
//   5. External-agent internet paths (`/mcp`, `/tokens/*`, `/api/agent/bridge`, `/.well-known/oauth-*`, `/oauth/*`) return
//      `404`, except `/oauth/authorize` when `privateHost` is configured (strictly for configured `redirects`/`trustedRedirects`,
//      refusing duplicate query keys with `400` and sealing `c.*` codes for PrivateLink `:8082`);
//   6. Strips every gate header, ALB OIDC header, Bearer token, and gate/ALB cookie before forwarding with `x-erga-caller`,
//      strips `x-erga-gate` on every response, and clears all 4 ALB cookie shards on `x-erga-gate: out`.

/** ALB's signed identity JWT header. */
export const ALB_HEADER = "x-amzn-oidc-data";
/** Every ALB OIDC header: stripped before forwarding to Erga and on the PrivateLink listener. */
export const ALB_HEADERS = ["x-amzn-oidc-data", "x-amzn-oidc-identity", "x-amzn-oidc-accesstoken"] as const;
/** ALB OIDC session cookie prefix (ALB shards cookies at 4 KB: `-0`, `-1`, `-2`, `-3`). */
export const ALB_COOKIE_PREFIX = "AWSELBAuthSessionCookie";
/** ALB OIDC nonce cookie (stripped before forwarding to Erga alongside `AWSELBAuthSessionCookie-*`). */
export const ALB_NONCE_COOKIE = "AWSALBAuthNonce";
/** AWS ALB `AuthenticateOidcActionConfig.SessionTimeout` maximum (604,800 seconds = 7 days). */
export const ALB_SIGN_IN_DAYS_MAX = 7;

/** Every gate, Access, and ALB header scrubbed before forwarding a request to Erga (kept in sync with GATE_HEADERS). */
export const ALB_STRIP_HEADERS = [
  "x-erga-caller",
  "x-erga-gate",
  "x-erga-form",
  "x-erga-token",
  "x-erga-front",
  "x-erga-private",
  "x-erga-wire",
  "x-erga-exchange",
  "x-erga-identity",
  "cf-access-jwt-assertion",
  ...ALB_HEADERS,
] as const;

/** Static signed-out HTML (370 bytes <= AWS ALB's 1,024-char FixedResponseActionConfig limit; shared by server and ALB rule). */
export const SIGNED_OUT_HTML =
  '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Signed out · Erga</title>' +
  "<style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;max-width:34em;margin:12vh auto;padding:0 1em}h1{font-size:1.5em}</style>" +
  '<h1>You signed out</h1><p><a href="/">Sign in again</a></p></html>';

export interface AlbEmailClaim {
  /** Signed claim in `x-amzn-oidc-data` payload holding the email address after `prefix` (e.g. `username`). */
  claim: string;
  /** Required literal prefix before the email address in `claim` (e.g. `corp|`). */
  prefix: string;
}

export interface Alb {
  /** Exact ARN of the Application Load Balancer (`signer` in `x-amzn-oidc-data` JWT header). */
  signer: string;
  /** Expected OIDC issuer URL (`iss` in JWT header). */
  issuer: string;
  /** Expected OIDC client ID (`client` in JWT header). */
  client: string;
  /** Optional IdP `end_session_endpoint` for browser sign-out. */
  end?: string;
  /** Query parameter for the return URL on `end` (default `post_logout_redirect_uri`, e.g. `logout_uri`). */
  logoutParam?: string;
  /** Optional signed claim + required prefix holding the email address when the issuer omits `email` / `email_verified`. */
  email?: AlbEmailClaim;
}

export interface AlbProof {
  p: "sso";
  sub: string;
  email: string;
  name: string;
  e: number;
  i?: number;
}

export interface AlbMount {
  alb: Alb;
  /** App host (e.g. `erga.example.com`). Any other Host gets 404 except VPC/loopback `/api/health`. */
  shell: string;
  /** Whether the external front door is HTTPS (defaults to true for AWS ALB). */
  https?: boolean;
  /** Optional PrivateLink agent host (`--private-mcp`): enables `/oauth/authorize` strictly for configured redirects. */
  privateHost?: string;
  redirects?: readonly string[];
  trustedRedirects?: readonly string[];
  /** Shared EC2 edge signing key (used only to seal 60 s `c.*` OAuth codes for PrivateLink `:8082`). */
  edgeKey?: () => string | Promise<string>;
  signInDays?: () => number | Promise<number>;
  grantDays?: number;
  /** Injectable fetch for AWS regional ELB public key retrieval (defaults to global `fetch`). */
  ask?: typeof fetch;
  /** Injectable clock in ms for deterministic tests (defaults to `Date.now()`). */
  now?: number;
}

const SIGNED_OUT_AT = "/auth/signed-out";
const HEALTH = "/api/health";
const CALLER = "x-erga-caller";
const ASK = "x-erga-gate";
const CLOCK_SKEW_MS = 60_000;
const NO_STORE: Record<string, string> = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "content-type": "text/plain; charset=utf-8",
  "x-content-type-options": "nosniff",
};
const ALB_ARN = /^arn:aws(?:-[a-z0-9]+)*:elasticloadbalancing:([a-z0-9-]+):\d{12}:loadbalancer\/app\/[A-Za-z0-9-]{1,32}\/[0-9a-f]{16}$/;
const KID = /^[A-Za-z0-9-]{1,128}$/;
const B64 = /^[A-Za-z0-9_-]+$/;
const LOGOUT_PARAM = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const GATE_COOKIE = /^(?:__Host-)?(?:erga|signin|erga_out)(?:_\d+)?$/;
/** Valid signed JWT claim name for `--email-claim` (e.g. `username`, `preferred_username`). */
export const ALB_EMAIL_CLAIM = /^[A-Za-z_][\w.-]{0,63}$/;
/** Valid required prefix for `--email-claim` (1-64 chars, no whitespace, `@`, or `:`). */
export const ALB_EMAIL_PREFIX = /^[^\s@:]{1,64}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const enc = new TextEncoder();
const b64url = (bytes: Uint8Array): string => {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const decodeB64 = (b64: string) => Uint8Array.from(atob(b64.replace(/-/g, "+").replace(/_/g, "/")), (ch) => ch.charCodeAt(0));
const decodeRecord = (b64: string): Record<string, unknown> | null => {
  const v = JSON.parse(new TextDecoder().decode(decodeB64(b64)));
  return v && typeof v == "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
};
const isHttpsUrl = (v: unknown): v is string =>
  typeof v == "string" &&
  /^https:\/\/[^\s/\x00-\x1f\x7f][^\s\x00-\x1f\x7f]*$/.test(v) &&
  URL.canParse(v) &&
  new URL(v).protocol == "https:" &&
  !!new URL(v).hostname;
const withQuery = (path: string, params: Record<string, string>): string => {
  const q = new URLSearchParams(params).toString();
  return q ? `${path}${path.includes("?") ? "&" : "?"}${q}` : path;
};
const decQuery = (s: string): string | null => {
  try {
    return decodeURIComponent(s.replace(/\+/g, " "));
  } catch {
    return null;
  }
};
const plain = (status: number, body: string, extra: Record<string, string> = {}, cookies: string[] = []): Response => {
  const headers = new Headers({ ...NO_STORE, ...extra });
  for (const c of cookies) headers.append("set-cookie", c);
  return new Response(body, { status, headers });
};

/** Validates an AWS ALB ARN and extracts its region (never derived from an incoming token). */
export function albRegionOf(signer: string): string | null {
  const m = ALB_ARN.exec(signer);
  return m ? m[1] : null;
}

/**
 * Parses `SSO` JSON when it configures AWS ALB (`{"alb":{...}}`). Returns null for non-ALB JSON (`access` / `oidc`)
 * so `ssoOf()` handles them unchanged; throws on invalid or mixed ALB config.
 */
export function parseAlbSetting(value: string): Alb | null {
  let o: { access?: unknown; alb?: unknown; oidc?: unknown } | null = null;
  try {
    o = JSON.parse(value);
  } catch {
    return null;
  }
  if (!o || typeof o != "object" || Array.isArray(o) || !("alb" in o) || !o.alb) return null;
  if (o.access || o.oidc) throw new Error('SSO must be JSON with one of "access", "alb" and "oidc".');
  if (typeof o.alb != "object" || Array.isArray(o.alb))
    throw new Error('SSO\'s "alb" needs an ALB ARN ("signer"), an https:// "issuer", and "client".');
  const { signer, issuer, client, end, logoutParam, email } = o.alb as Record<string, unknown>;
  if (typeof signer != "string" || !albRegionOf(signer) || !isHttpsUrl(issuer) || typeof client != "string" || !client)
    throw new Error('SSO\'s "alb" needs an ALB ARN ("signer"), an https:// "issuer", and "client".');
  if (end != null && !isHttpsUrl(end))
    throw new Error('SSO\'s "alb" has an "end" that is no https://... address (the issuer\'s sign-out).');
  if (logoutParam != null && (typeof logoutParam != "string" || !LOGOUT_PARAM.test(logoutParam) || logoutParam == "client_id"))
    throw new Error('SSO\'s "alb" has a bad "logoutParam" (use a query parameter name like logout_uri).');
  let parsedEmail: AlbEmailClaim | undefined;
  if (email != null) {
    const { claim, prefix } = email as Record<string, unknown>;
    if (typeof claim != "string" || !ALB_EMAIL_CLAIM.test(claim) || typeof prefix != "string" || !ALB_EMAIL_PREFIX.test(prefix))
      throw new Error('SSO\'s "alb" has a bad "email" (use {"claim":"...","prefix":"..."} with a non-empty prefix).');
    parsedEmail = { claim, prefix };
  }
  return {
    signer,
    issuer,
    client,
    ...(end ? { end } : {}),
    ...(logoutParam ? { logoutParam } : {}),
    ...(parsedEmail ? { email: parsedEmail } : {}),
  };
}

/** Whether a cookie name belongs to AWS ALB OIDC authentication (dropped before reaching Erga). */
export function isAlbCookie(name: string): boolean {
  return name == ALB_NONCE_COOKIE || name == ALB_COOKIE_PREFIX || name.startsWith(`${ALB_COOKIE_PREFIX}-`);
}

/** Set-Cookie headers expiring all four AWS ALB OIDC session shards (`-0` through `-3`) with `SameSite=None`. */
export function albClearCookies(https: boolean): string[] {
  const tail = `Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/; HttpOnly${https ? "; Secure" : ""}; SameSite=None`;
  return [0, 1, 2, 3].map((i) => `${ALB_COOKIE_PREFIX}-${i}=; ${tail}`);
}

const PRIVATE_HOST_RE = /^(localhost|\[::1\]|(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2}))(?::([1-9]\d{0,4}))?$/;

/** Whether `host` is a VPC private IPv4 (RFC 1918) or loopback address (optional port): ALB target-group & SSM health probes. */
export function isPrivateHealthHost(host: string): boolean {
  const m = PRIVATE_HOST_RE.exec(host);
  if (!m || (m[6] && Number(m[6]) > 65535)) return false;
  if (m[1] == "localhost" || m[1] == "[::1]") return true;
  const [a, b, c, d] = [m[2], m[3], m[4], m[5]].map(Number);
  return (
    a <= 255 && b <= 255 && c <= 255 && d <= 255 && (a == 127 || a == 10 || (a == 172 && b >= 16 && b <= 31) || (a == 192 && b == 168))
  );
}

/** Where a browser goes after clearing Erga and ALB session cookies on sign-out. */
export function albEndUrl(o: Alb, origin: string): string {
  if (!o.end) return SIGNED_OUT_AT;
  const param = o.logoutParam || "post_logout_redirect_uri";
  return withQuery(o.end, { client_id: o.client, [param]: `${origin}${SIGNED_OUT_AT}` });
}

/** Strips every ALB OIDC header from a request (defense-in-depth on the PrivateLink `:8082` listener). */
export function stripAlbHeaders(request: Request): Request {
  const headers = new Headers(request.headers);
  for (const h of ALB_HEADERS) headers.delete(h);
  return new Request(request, { headers });
}

/** Per-fetcher public key cache (real `fetch` caches across requests; each test mock gets a clean cache). */
const kept = new WeakMap<typeof fetch, Map<string, Promise<CryptoKey>>>();

function keyOf(region: string, kid: string, ask: typeof fetch): Promise<CryptoKey> {
  let map = kept.get(ask);
  if (!map) kept.set(ask, (map = new Map()));
  const id = `${region}/${kid}`;
  let pending = map.get(id);
  if (!pending) {
    if (map.size >= 16) map.clear();
    pending = (async () => {
      const r = await ask(`https://public-keys.auth.elb.${region}.amazonaws.com/${kid}`);
      if (!r.ok) throw new Error(`ALB key ${kid}: ${r.status}`);
      const pem = (await r.text()).replace(/-----[A-Z ]+-----|\s+/g, "");
      if (!pem) throw new Error(`ALB key ${kid}: empty PEM`);
      const der = Uint8Array.from(atob(pem), (ch) => ch.charCodeAt(0));
      return crypto.subtle.importKey("spki", der, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    })();
    map.set(id, pending);
    pending.catch(() => map!.delete(id));
  }
  return pending;
}

/** Extracts a person's email from a signed ALB claim after its required prefix, failing closed with null. */
function emailFromClaim(claims: Record<string, unknown>, cfg: AlbEmailClaim): string | null {
  if (!ALB_EMAIL_CLAIM.test(cfg.claim) || !ALB_EMAIL_PREFIX.test(cfg.prefix)) return null;
  const raw = claims[cfg.claim];
  if (typeof raw != "string" || !raw.startsWith(cfg.prefix)) return null;
  const email = raw.slice(cfg.prefix.length).toLowerCase();
  return EMAIL.test(email) ? email : null;
}

/** Verifies AWS ALB's `x-amzn-oidc-data` ES256 JWT and returns the signed-in person, or null. */
export async function albOf(request: Request, o: Alb, ask: typeof fetch = fetch, now = Date.now()): Promise<AlbProof | null> {
  const region = albRegionOf(o.signer);
  if (!region) return null;
  const jwt = request.headers.get(ALB_HEADER);
  if (!jwt || jwt.length > 16384) return null;
  try {
    const parts = jwt.split(".");
    if (parts.length != 3 || !parts[0] || !parts[1] || !parts[2]) return null;
    const [head, body, mac] = parts;
    const h = decodeRecord(head);
    if (
      !h ||
      h.alg !== "ES256" ||
      typeof h.kid != "string" ||
      !KID.test(h.kid) ||
      h.signer !== o.signer ||
      h.iss !== o.issuer ||
      h.client !== o.client ||
      typeof h.exp != "number" ||
      !Number.isFinite(h.exp) ||
      h.exp * 1000 <= now
    )
      return null;
    const key = await keyOf(region, h.kid, ask);
    // ALB signs the exact base64/base64url `${head}.${body}` string as transmitted (including any padding).
    const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, decodeB64(mac), enc.encode(`${head}.${body}`));
    if (!ok) return null;
    const c = decodeRecord(body);
    if (!c || typeof c.sub != "string" || !c.sub) return null;
    if (c.exp !== undefined && (typeof c.exp != "number" || !Number.isFinite(c.exp) || c.exp * 1000 <= now)) return null;
    if (c.nbf !== undefined && (typeof c.nbf != "number" || !Number.isFinite(c.nbf) || c.nbf * 1000 > now + CLOCK_SKEW_MS)) return null;
    // Cognito `/oauth2/userInfo` encodes `email_verified` as the string "true".
    const email = o.email
      ? emailFromClaim(c, o.email)
      : typeof c.email == "string" && (c.email_verified === true || c.email_verified === "true")
        ? c.email
        : "";
    if (email == null) return null;
    const i = typeof c.iat == "number" && Number.isFinite(c.iat) ? Math.floor(c.iat * 1000) : undefined;
    const e = typeof c.exp == "number" ? Math.min(h.exp, c.exp) : h.exp;
    return { p: "sso", sub: c.sub, email, name: typeof c.name == "string" ? c.name : "", e, ...(i != null ? { i } : {}) };
  } catch {
    return null;
  }
}

interface AuthRequest {
  client: string;
  redirect: string;
  challenge: string;
  state?: string;
}

/** Strict OAuth `/oauth/authorize` query parser for ALB + PrivateLink (rejects duplicate encoded keys and unconfigured redirects). */
function parseAuthorizeQuery(
  search: string,
  redirects: readonly string[] = [],
  trustedRedirects: readonly string[] = []
): AuthRequest | "dup" | null {
  const query: Record<string, string> = Object.create(null);
  const rawKey: Record<string, string> = Object.create(null);
  for (const part of search.replace(/^\?/, "").split("&")) {
    if (!part) continue;
    const at = part.indexOf("=");
    const rk = at < 0 ? part : part.slice(0, at);
    const dk = decQuery(rk);
    if (!dk) continue;
    if (dk in rawKey && rawKey[dk] != rk) return "dup";
    rawKey[dk] = rk;
    if (!(dk in query)) query[dk] = at < 0 ? "" : (decQuery(part.slice(at + 1)) ?? "");
  }
  const { client_id: client, redirect_uri: redirect, code_challenge: challenge, state } = query;
  const ok =
    query.response_type == "code" &&
    !!client &&
    client.length <= 200 &&
    !!redirect &&
    redirect.length <= 500 &&
    !redirect.includes("#") &&
    (redirects.includes(redirect) || trustedRedirects.includes(redirect)) &&
    query.code_challenge_method == "S256" &&
    !!challenge &&
    challenge.length == 43 &&
    B64.test(challenge);
  return ok ? { client, redirect, challenge, ...(state ? { state } : {}) } : null;
}

/** HMAC-SHA256 sealed OAuth authorization code (`c.<payload>.<mac>`) compatible with PrivateLink's `privateGate()`. */
const hmacKeys = new Map<string, Promise<CryptoKey>>();
async function sealCode(edgeKey: string, claims: Record<string, unknown>): Promise<string> {
  let k = hmacKeys.get(edgeKey);
  if (!k) {
    if (hmacKeys.size > 4) hmacKeys.clear();
    hmacKeys.set(edgeKey, (k = crypto.subtle.importKey("raw", enc.encode(edgeKey), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])));
  }
  const body = `c.${b64url(enc.encode(JSON.stringify(claims)))}`;
  const mac = b64url(new Uint8Array(await crypto.subtle.sign("HMAC", await k, enc.encode(body))));
  return `${body}.${mac}`;
}

/** Scrubs gate/ALB headers, Bearer Authorization, and gate/ALB cookies before forwarding to Erga with `x-erga-caller`. */
function scrubRequest(request: Request, caller: Record<string, unknown>): Request {
  const headers = new Headers(request.headers);
  const keptCookies = (headers.get("cookie") ?? "").split(";").filter((part) => {
    const name = part.split("=")[0].trim();
    return Boolean(part.trim()) && !GATE_COOKIE.test(name) && !isAlbCookie(name);
  });
  if (keptCookies.length) headers.set("cookie", keptCookies.map((s) => s.trim()).join("; "));
  else headers.delete("cookie");
  if (/^Bearer(?:\s|$)/i.test(headers.get("authorization") ?? "")) headers.delete("authorization");
  for (const h of ALB_STRIP_HEADERS) headers.delete(h);
  headers.set(CALLER, b64url(enc.encode(JSON.stringify(caller))));
  return new Request(request, { headers });
}

/** Direct EC2 `:8080` admission boundary behind AWS ALB (`--front alb`), replacing the shared multi-mode `handle()` path. */
export async function fromAlb(request: Request, opts: AlbMount, upstream: (request: Request) => Promise<Response>): Promise<Response> {
  const now = opts.now ?? Date.now();
  const nowSec = Math.floor(now / 1000);
  const https = opts.https ?? true;
  const url = new URL(request.url);
  const host = url.host.toLowerCase();
  const path = url.pathname;
  const method = request.method;

  // 1. ALB Target Group (VPC RFC 1918 IP) and SSM (loopback) health probes: never unauthenticated on the public Host.
  if ((method == "GET" || method == "HEAD") && path == HEALTH && isPrivateHealthHost(host)) {
    const answer = await upstream(scrubRequest(request, { kind: "none" }));
    if (answer.status == 101 || !answer.headers.has(ASK)) return answer;
    const out = new Headers(answer.headers);
    out.delete(ASK);
    return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers: out });
  }

  // 2. Refuse unknown hosts (fail closed if shell is unset) and gate-internal `/_edge/*` paths.
  if (!opts.shell || host != opts.shell.toLowerCase() || path.startsWith("/_edge/")) return plain(404, "Not found");

  // 3. Verify AWS ALB's ES256 signed identity JWT (`x-amzn-oidc-data`).
  const proof = await albOf(request, opts.alb, opts.ask, now);
  if (!proof) return plain(401, "Sign in first.", { "www-authenticate": 'Bearer realm="erga"' });
  const caller = { kind: "person", p: proof.p, sub: proof.sub, email: proof.email, name: proof.name, i: proof.i ?? now, e: proof.e };

  // 4. Cross-site & SameSite=None guard (AWS hardcodes AWSELBAuthSessionCookie to SameSite=None):
  //    - Any request with an Origin header other than this app's own is refused for every method
  //      (blocks cross-site WebSockets, CORS fetches, and cross-site mutations).
  //    - Any WebSocket upgrade requires Origin == this app's origin (refuses missing or mismatched Origin).
  //    - Any cross-site or same-site request (Sec-Fetch-Site other than same-origin/none) is refused
  //      unless it is a top-level GET/HEAD document navigation (Sec-Fetch-Mode: navigate and
  //      Sec-Fetch-Dest: document), closing SameSite=None subresource XS-Leaks and hidden non-nav GETs.
  const appOrigin = `${https ? "https://" : "http://"}${host}`;
  const origin = request.headers.get("origin");
  const site = request.headers.get("sec-fetch-site");
  const topLevelNav =
    (method == "GET" || method == "HEAD") &&
    request.headers.get("sec-fetch-mode") == "navigate" &&
    request.headers.get("sec-fetch-dest") == "document";
  const isUpgrade = request.headers.get("upgrade")?.toLowerCase() == "websocket";
  if (
    (origin != null && origin != appOrigin) ||
    (isUpgrade && origin != appOrigin) ||
    (site != null && site != "same-origin" && site != "none" && !topLevelNav)
  )
    return plain(403, "Only this site's own pages may do this.");

  // 5. Block external-agent internet paths (`agents: "off"`), permitting `/oauth/authorize` only for PrivateLink.
  if (/^\/(mcp|tokens\/(new|scope)|api\/agent\/bridge)(\/|$)/.test(path) || /^\/\.well-known\/oauth-/.test(path))
    return plain(404, "Not found");
  let authReq: AuthRequest | null = null;
  if (path.startsWith("/oauth")) {
    if (path != "/oauth/authorize" || !opts.privateHost) return plain(404, "Not found");
    if (!/^(GET|HEAD|POST)$/.test(method)) return plain(405, "GET or POST only");
    const parsed = parseAuthorizeQuery(url.search, opts.redirects, opts.trustedRedirects);
    if (parsed == "dup") return plain(400, "Bad request");
    if (!parsed) return plain(400, "This authorization request isn't valid.");
    authReq = parsed;
  }

  // 6. Scrub incoming headers/cookies, write verified `x-erga-caller`, and forward to Erga.
  const answer = await upstream(scrubRequest(request, caller));
  const ask = answer.headers.get(ASK)?.trim() ?? "";
  // Preserve WebSocket `101` upgrades and ordinary responses without cloning.
  if (answer.status == 101 || !ask) return answer;

  // 7. Strip `x-erga-gate` on every response and execute allowed directives (`out`, PrivateLink `code`/`deny`).
  const out = new Headers(answer.headers);
  out.delete(ASK);
  if (ask == "out") {
    for (const c of albClearCookies(https)) out.append("set-cookie", c);
    return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers: out });
  }
  if (authReq && opts.privateHost) {
    const parts = ask.split(" ");
    const verb = parts[0];
    const grant = parts[1];
    const framed = /^(i?frame|object|embed|fencedframe)$/.test(request.headers.get("sec-fetch-dest") ?? "");
    const silent = method == "GET" && verb == "code" && !framed && !!opts.trustedRedirects?.includes(authReq.redirect);
    if (method == "POST" || silent) {
      const iss = `${https ? "https://" : "http://"}${opts.privateHost}`;
      const back = (extra: Record<string, string>) => {
        const params: Record<string, string> = { ...extra, ...(authReq.state ? { state: authReq.state } : {}), iss };
        return plain(302, "", { location: withQuery(authReq.redirect, params) });
      };
      if (verb == "deny" && method == "POST") {
        await answer.body?.cancel();
        return back({ error: "access_denied" });
      }
      if (verb == "code" && grant && B64.test(grant) && grant.length <= 64 && opts.edgeKey) {
        const key = await opts.edgeKey();
        const days = Math.min(opts.grantDays ?? 30, (await opts.signInDays?.()) ?? ALB_SIGN_IN_DAYS_MAX);
        const code = await sealCode(key, {
          p: caller.p,
          sub: caller.sub,
          g: grant,
          k: authReq.client,
          r: authReq.redirect,
          ch: authReq.challenge,
          u: nowSec + days * 86400,
          e: nowSec + 60,
        });
        await answer.body?.cancel();
        return back({ code });
      }
    }
  }
  return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers: out });
}
