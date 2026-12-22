// The gate's cookies, requests and answers, for core.ts and agents.ts. (Its signed values are in private.ts, which
// imports nothing of the rest of the gate.)

import { type Caller, NOBODY } from "./caller.ts";
import type { Answer, Config, Req, Respond } from "./core.ts";
import { B64, hmac, open, same, seal, sha256 } from "./private.ts";

export { B64, hmac, NOBODY, open, same, seal, sha256 };

/** The first of a cookie's values that opens (two cookies may share a name). */
export async function each<T = Record<string, unknown>>(key: string, kind: string, values: string[] | undefined, now: number) {
  for (const value of values ?? []) {
    const c = await open<T>(key, kind, value, now);
    if (c) return c;
  }
  return null;
}

/** The header a pasted token goes back in. */
export const TOKEN = "x-erga-token";

export const HOUR = 3600;
/**
 * How many days a sign-in lasts when nobody says (Config.hours), and the most that a deploy or an admin may say (from
 * 1 day). The gate asks the issuer only at a sign-in: a person whom the issuer removed keeps their shell cookie until
 * its end. Only their own sign-out (Erga's server refuses a sign-in older than it) ends it before.
 */
export const SIGN_IN_DAYS = 30;
export const SIGN_IN_DAYS_MAX = 90;

// ---------------------------------------------------------------- names, cookies, addresses

export const scheme = (c: Pick<Config, "https">) => (c.https ? "https://" : "http://");
export const isContent = (host: string, c: Config) =>
  host != c.shell &&
  host.endsWith(`.${c.content}`) &&
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host.slice(0, -(c.content.length + 1)));

const host = (c: Config, n: string) => (c.https ? "__Host-" : "") + n + (c.tag || "");
export const SHELL = (c: Config) => host(c, "erga");
export const STATE = (c: Config) => host(c, "signin");
/** This browser signed out: the next sign-in asks the provider which account (`signIn`). It names nobody. */
export const OUT = (c: Config) => host(c, "out");
/** Every cookie of the gate's, and behind Access, Access's: a mount drops them from what goes on to Erga. */
export const GATE_COOKIES = (c: Config) => {
  const out = [SHELL(c), STATE(c), OUT(c)];
  return c.idp == "access" ? [...out, "CF_Authorization", "CF_AppSession", "CF_Binding"] : out;
};

/** A host-locked HttpOnly SameSite=Lax Set-Cookie. Max-Age 0 clears it. */
export function cookie(c: Config, name: string, value: string, age: number): string {
  return `${name}=${value}; Path=/; Max-Age=${Math.max(0, Math.floor(age))}; HttpOnly${c.https ? "; Secure" : ""}; SameSite=Lax`;
}

export const withQuery = (path: string, o: Record<string, string>) => {
  const q = Object.entries(o)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");
  return q ? `${path}${path.includes("?") ? "&" : "?"}${q}` : path;
};

/** A path of this site to go to next: never another site's address, and never one of the gate's own (/_edge/...). */
export const local = (next: string | undefined) =>
  next && next.length <= 1400 && /^\/(?![/\\]|_edge\/)[\x21-\x7e]*$/.test(next) && !next.includes("\\") ? next : "/";

export const NO_STORE = { "cache-control": "no-store", "referrer-policy": "no-referrer" };

export const respond = (status: number, body = "", headers: Record<string, string> = {}, cookies: string[] = []): Respond => ({
  do: "respond",
  status,
  headers: { ...NO_STORE, "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", ...headers },
  cookies,
  body,
});

export const to = (location: string, cookies?: string[]) => respond(302, "", { location }, cookies);

export const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  respond(status, JSON.stringify(body), { "content-type": "application/json", "access-control-allow-origin": "*", ...headers });

export const forward = (caller: Caller): Answer => ({ do: "forward", caller });

/** A frame's document, inside another page: never a tab's. */
export const framed = (q: Req) => /^(i?frame|object|embed|fencedframe)$/.test(q.headers["sec-fetch-dest"] ?? "");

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

/**
 * A page's own request (a frame's or a tab's document): the only kind a redirect to sign in helps. A service worker's
 * own fetch of a tab's navigation sends Sec-Fetch-Dest: empty, with Sec-Fetch-Mode: navigate (Chromium, WebKit) or
 * Accept: text/html (Firefox).
 */
export const isPage = (q: Req) => {
  if (q.method != "GET") return false;
  const dest = q.headers["sec-fetch-dest"] ?? "";
  if (/^(document|iframe|frame)$/.test(dest) || q.headers["sec-fetch-mode"] == "navigate") return true;
  return dest == "empty" && !!q.headers.accept?.includes("text/html");
};
