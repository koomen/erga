// Internal value, cookie, query and response helpers for gate/core.ts.
// Written in CloudFront-JS-2.0-compatible syntax (no spread, destructuring, default params, ?., ??, for...of,
// bare catch {}, or unsettled await) so gate/build.ts bundles the gate directly with no Babel lowering.

import type { Answer, Caller, Config, Port, Req } from "./core.ts";

// Optional compile-time flags injected only by gate/build.ts for CloudFront Functions (always undefined elsewhere).
declare const GATE_ACCESS: boolean | undefined;
declare const GATE_HTTPS: boolean | undefined;
declare const GATE_NO_DENY: boolean | undefined;
declare const GATE_NO_TAG: boolean | undefined;

export const same = (a: string, b: string) => {
  let d = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i % (b.length || 1));
  return d == 0;
};

/**
 * Whether a request came through the gate in front: it carries the key that only that gate and Erga hold (`sent`: the
 * header FRONT). A key too short to be a secret is no key: then nothing passes.
 */
export const front = (sent: string | null | undefined, key: string) => key.length >= 32 && same(sent || "", key);

/** The value `<kind>.<claims>.<HMAC>`: `claims` with its end `e` (seconds). */
export async function seal(p: Port, key: string, kind: string, claims: object, e: number): Promise<string> {
  const body = `${kind}.${p.enc(JSON.stringify(Object.assign({}, claims, { e })))}`;
  const mac = await p.hmac(key, body);
  return `${body}.${mac}`;
}

/** A value's claims, if it is this kind's, the key's, and has not ended. */
export async function open<T = Record<string, unknown>>(
  p: Port,
  key: string,
  kind: string,
  text: string | undefined,
  now: number
): Promise<(T & { e: number }) | null> {
  if (!text || text.length > 4096) return null;
  const parts = text.split(".");
  if (parts.length != 3 || parts[0] != kind || !parts[1] || !parts[2]) return null;
  const expected = await p.hmac(key, `${kind}.${parts[1]}`);
  if (!same(parts[2], expected)) return null;
  try {
    const c = JSON.parse(p.dec(parts[1]) || "");
    return c && typeof c.e == "number" && c.e > now ? c : null;
  } catch (_e) {
    return null;
  }
}

/** The first of a cookie's values that opens (two cookies may share a name). */
export async function each<T = Record<string, unknown>>(p: Port, key: string, kind: string, values: string[] | undefined, now: number) {
  const list = values || [];
  for (let i = 0; i < list.length; i++) {
    const c = await open<T>(p, key, kind, list[i], now);
    if (c) return c;
  }
  return null;
}

/** The header used internally between gate mounts and functions (body pass, refresh check/verify pass). */
export const EXCHANGE = "x-erga-exchange";
/** The header a pasted token or refresh verification pass goes back in. */
export const TOKEN = "x-erga-token";

export const HOUR = 3600;
export const B64 = /^[A-Za-z0-9_-]+$/;
/**
 * How many days a sign-in lasts when nobody says (Config.hours), and the most that a deploy or an admin may say (from
 * 1 day). The gate asks the issuer only at a sign-in: a person whom the issuer removed keeps their shell cookie until
 * its end. Only the deny list, or their removal from Erga's users, ends it before.
 */
export const SIGN_IN_DAYS = 30;
export const SIGN_IN_DAYS_MAX = 90;

/** Whether the deny list has the person (`Port.denied`: a mount without one, such as CloudFront, has no list). */
export async function gone(p: Port, who: { p: string; sub: string }) {
  if (typeof GATE_NO_DENY != "undefined" && GATE_NO_DENY) return false;
  if (!p.denied) return false;
  const is = await p.denied(who.sub, who.p);
  return is;
}

// ---------------------------------------------------------------- names, cookies, addresses

export const scheme = (c: Pick<Config, "https">) => ((typeof GATE_HTTPS == "undefined" ? c.https : GATE_HTTPS) ? "https://" : "http://");
export const isContent = (host: string, c: Config) =>
  host != c.shell &&
  host.endsWith(`.${c.content}`) &&
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host.slice(0, -(c.content.length + 1)));

const host = (c: Config, n: string) =>
  ((typeof GATE_HTTPS == "undefined" ? c.https : GATE_HTTPS) ? "__Host-" : "") +
  n +
  ((typeof GATE_NO_TAG == "undefined" ? false : GATE_NO_TAG) ? "" : c.tag || "");
export const SHELL = (c: Config) => host(c, "erga");
export const STATE = (c: Config) => host(c, "signin");
/** This browser signed out: the next sign-in asks the provider which account (`signIn`). It names nobody. */
export const OUT = (c: Config) => host(c, "out");
/** Every cookie of the gate's, and behind Access, Access's: a mount drops them from what goes on to Erga. */
export const GATE_COOKIES = (c: Config) => {
  const out = [SHELL(c), STATE(c), OUT(c)];
  if (typeof GATE_ACCESS == "undefined" ? c.idp == "access" : GATE_ACCESS)
    return out.concat(["CF_Authorization", "CF_AppSession", "CF_Binding"]);
  return out;
};

/** A host-locked HttpOnly SameSite=Lax Set-Cookie. Max-Age 0 clears it. */
export function cookie(c: Config, name: string, value: string, age: number): string {
  return (
    `${name}=${value}; Path=/; Max-Age=${Math.max(0, Math.floor(age))}; HttpOnly` +
    ((typeof GATE_HTTPS == "undefined" ? c.https : GATE_HTTPS) ? "; Secure" : "") +
    "; SameSite=Lax"
  );
}

export const withQuery = (path: string, o: Record<string, string>) => {
  const q = Object.keys(o)
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(o[k])}`)
    .join("&");
  return q ? `${path}${path.includes("?") ? "&" : "?"}${q}` : path;
};

/** A form's (or a query's) fields, the first value of each. */
export function parseForm(text: string): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  const parts = text.split("&");
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const at = part.indexOf("=");
    try {
      const k = decodeURIComponent((at < 0 ? part : part.slice(0, at)).replace(/\+/g, " "));
      if (k && !(k in out)) out[k] = at < 0 ? "" : decodeURIComponent(part.slice(at + 1).replace(/\+/g, " "));
    } catch (_e) {}
  }
  return out;
}

/**
 * The body of /oauth/token (a form) or /oauth/register (JSON, RFC 7591) as the gate reads it, from the body that a
 * mount read: one of another kind (`typed`: its Content-Type is one of the two), and one over 8 KB, is no body.
 */
export const typed = (type: string | null | undefined) => /^application\/(x-www-form-urlencoded|json)\b/i.test(type || "");
export const formOf = (ok: boolean, body: string) => (ok && body.length <= 8192 ? body : "");

/** A path of this site to go to next: never another site's address, and never one of the gate's own (/_edge/...). */
export const local = (next: string | undefined) =>
  next && next.length <= 1400 && /^\/(?![/\\]|_edge\/)[\x21-\x7e]*$/.test(next) && !next.includes("\\") ? next : "/";

export const NO_STORE = { "cache-control": "no-store", "referrer-policy": "no-referrer" };

export const respond = (status: number, body?: string, headers?: Record<string, string>, cookies?: string[]): Answer => ({
  do: "respond",
  status,
  headers: Object.assign({}, NO_STORE, { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" }, headers || {}),
  cookies: cookies || [],
  body: body || "",
});

export const to = (location: string, cookies?: string[]) => respond(302, "", { location }, cookies);

export const json = (status: number, body: unknown, headers?: Record<string, string>) =>
  respond(
    status,
    JSON.stringify(body),
    Object.assign({ "content-type": "application/json", "access-control-allow-origin": "*" }, headers || {})
  );

export const forward = (caller: Caller): Answer => ({
  do: "forward",
  caller,
  cookies: [],
});

export const NOBODY: { kind: "none" } = { kind: "none" };

/**
 * A page's own request (a frame's or a tab's document): the only kind a redirect to sign in helps, and the only answer
 * that carries a new member cookie. A service worker's own fetch of a tab's navigation sends Sec-Fetch-Dest: empty,
 * with Sec-Fetch-Mode: navigate (Chromium, WebKit) or Accept: text/html (Firefox).
 */
/** A frame's document, inside another page: never a tab's. */
export const framed = (q: Req) => /^(i?frame|object|embed|fencedframe)$/.test(q.headers["sec-fetch-dest"] || "");

/**
 * Whether a request that changes something came from a page of another origin, as its browser says: Sec-Fetch-Site,
 * or, from a browser without it, the Origin (a browser names it on every such request). A client that says neither is
 * no browser with someone's cookie on a page: a program, a test.
 */
export const elsewhere = (q: Req, c: Config) => {
  const site = q.headers["sec-fetch-site"];
  const origin = q.headers.origin;
  return (
    !/^(GET|HEAD|OPTIONS)$/.test(q.method) &&
    (site ? site != "same-origin" && site != "none" : origin != null && origin != scheme(c) + q.host)
  );
};

export const isPage = (q: Req) => {
  if (q.method != "GET") return false;
  const dest = q.headers["sec-fetch-dest"] || "";
  if (/^(document|iframe|frame)$/.test(dest) || q.headers["sec-fetch-mode"] == "navigate") return true;
  const accept = q.headers.accept;
  return dest == "empty" && accept != null && accept.indexOf("text/html") >= 0;
};
