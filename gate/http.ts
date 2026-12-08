// Internal value, cookie, query and response helpers for gate/core.ts.
// Written in CloudFront-JS-2.0-compatible syntax (no spread, destructuring, default params, ?., ??, for...of,
// bare catch {}, or unsettled await) so gate/build.ts bundles the gate directly with no Babel lowering.

import type { Answer, Caller, Config, Port, Req } from "./core.ts";

// Optional compile-time flags injected only by gate/build.ts for CloudFront Functions (always undefined elsewhere).
declare const GATE_ACCESS: boolean | undefined;
declare const GATE_HTTPS: boolean | undefined;
declare const GATE_OPEN: boolean | undefined;
declare const GATE_SAME_SITE: boolean | undefined;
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

/** Whether the deny list has the person (`Port.denied`: a mount without one has no list). */
export async function gone(p: Port, who: { p: string; sub: string }) {
  if (!p.denied) return false;
  const is = await p.denied(who.sub, who.p);
  return is;
}

// ---------------------------------------------------------------- names, cookies, addresses

export const scheme = (c: Pick<Config, "https">) => ((typeof GATE_HTTPS == "undefined" ? c.https : GATE_HTTPS) ? "https://" : "http://");
/** The host that takes the ticket: it has no documents. */
export const acceptHost = (c: Config) => `accept.${c.content}`;
/** Content under the shell's own host: one member cookie for both, and no hand-off. */
export const sameSite = (c: Config) => (typeof GATE_SAME_SITE == "undefined" ? `.${c.content}`.endsWith(`.${c.shell}`) : GATE_SAME_SITE);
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
/** The member cookie's name on the shell: the content domain's own (same site), or the copy only the vouch reads. */
export const SHELL_MEMBER = (c: Config) =>
  (typeof GATE_SAME_SITE == "undefined" ? sameSite(c) : GATE_SAME_SITE) ? MEMBER(c) : host(c, "vouch");
export const MEMBER = (c: Config) => `member${(typeof GATE_NO_TAG == "undefined" ? false : GATE_NO_TAG) ? "" : c.tag || ""}`;
export const NONCE = (c: Config) => `nonce${(typeof GATE_NO_TAG == "undefined" ? false : GATE_NO_TAG) ? "" : c.tag || ""}`;
/** Every cookie of the gate's, and behind Access, Access's: a mount drops them from what goes on to Erga. */
export const GATE_COOKIES = (c: Config) => {
  const out = [SHELL(c), STATE(c), OUT(c), host(c, "vouch"), MEMBER(c), NONCE(c)];
  if (typeof GATE_ACCESS == "undefined" ? c.idp == "access" : GATE_ACCESS)
    return out.concat(["CF_Authorization", "CF_AppSession", "CF_Binding"]);
  return out;
};

/**
 * A Set-Cookie. `site`: "Lax", or "None" (a frame's request from another site's page sends it). Max-Age 0 clears it.
 * Trap: a "None" cookie is always Partitioned (CHIPS): the browser keeps it under the site of the tab that it was set
 * in, and sends it only to frames in a tab of that site. Without that, a frame in any other site's page sends it too.
 */
export function cookie(c: Config, name: string, value: string, age: number, site: "Lax" | "None", domain?: string): string {
  // Without HTTPS (this machine) a browser refuses SameSite=None: Lax there, where every host is one site.
  // When sameSite is true at build time, no cookie is ever set with SameSite=None.
  const base =
    `${name}=${value}; Path=/; Max-Age=${Math.max(0, Math.floor(age))}; HttpOnly` +
    (domain ? `; Domain=${domain.replace(/:\d+$/, "")}` : "") +
    ((typeof GATE_HTTPS == "undefined" ? c.https : GATE_HTTPS) ? "; Secure" : "");
  if (typeof GATE_SAME_SITE == "undefined" ? false : GATE_SAME_SITE) return `${base}; SameSite=Lax`;
  else {
    const frame = site == "None" && (typeof GATE_HTTPS == "undefined" ? c.https : GATE_HTTPS);
    return base + `; SameSite=${frame ? "None" : "Lax"}` + (frame ? "; Partitioned" : "");
  }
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

/** Whether `url` is an address on a document's host (never the accept host, never another site). */
export function onContent(url: string | undefined, c: Config): url is string {
  const m = /^(https?:\/\/)([a-z0-9.-]+(?::\d+)?)(\/[\x21-\x7e]*)?$/.exec(url || "");
  return !!m && url!.length <= 1400 && m[1] == scheme(c) && isContent(m[2], c) && m[2] != acceptHost(c) && !url!.includes("\\");
}

/** Where a sign-in goes next: a path of this site (`local`), or, where only members come in, a document's address. */
export const nextOf = (next: string | undefined, c: Config) =>
  !(typeof GATE_OPEN == "undefined" ? c.open : GATE_OPEN) && onContent(next, c) ? next : local(next);

export const NO_STORE = { "cache-control": "no-store", "referrer-policy": "no-referrer" };

export const respond = (status: number, body?: string, headers?: Record<string, string>, cookies?: string[]): Answer => ({
  do: "respond",
  status,
  headers: Object.assign({}, NO_STORE, { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" }, headers || {}),
  cookies: cookies || [],
  body: body || "",
});

export const to = (location: string, cookies?: string[]) => respond(302, "", { location }, cookies);

/** What a page of the gate's own says of its frame: only the shell's pages may hold it (never another site's). */
const framedBy = (c: Config) => `default-src 'none'; frame-ancestors ${scheme(c)}${c.shell}`;

/** A page that goes on to `url` by itself: a hand-off's step (see core.ts). It runs no script and loads nothing. */
export const hop = (c: Config, url: string, cookies?: string[]) =>
  respond(
    200,
    `<!doctype html><meta http-equiv="refresh" content="0;url=${url.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")}">`,
    { "content-type": "text/html; charset=utf-8", "content-security-policy": framedBy(c) },
    cookies
  );

/**
 * The page for a browser that can't end the hand-off (see core.ts): it kept no cookie that the frame set. Fixed text:
 * it runs no script and loads nothing.
 */
export const unsupported = (c: Config, status: number) =>
  respond(
    status,
    `<!doctype html><meta name="viewport" content="width=device-width"><title>Erga</title>` +
      `<style>body{font:1em/1.5 system-ui;max-width:34em;margin:12vh auto;padding:0 1em}</style>` +
      `<h3>This browser can't open documents on this server</h3>` +
      `<p>Use Chrome or Edge 114 or later, Firefox 103 or later, Safari 26.2 or later on macOS 26.2 or later, or any browser on an iPhone or iPad with iOS or iPadOS 26.2 or later.</p>` +
      `<p>If your browser is one of these, it blocks cookies. Allow cookies for this site, then open the document again.</p>`,
    { "content-type": "text/html; charset=utf-8", "content-security-policy": `${framedBy(c)}; style-src 'unsafe-inline'` }
  );

export const json = (status: number, body: unknown, headers?: Record<string, string>) =>
  respond(
    status,
    JSON.stringify(body),
    Object.assign({ "content-type": "application/json", "access-control-allow-origin": "*" }, headers || {})
  );

export const forward = (caller: Caller, m?: boolean): Answer => ({
  do: "forward",
  caller,
  cookies: [],
  m: m || undefined,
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
