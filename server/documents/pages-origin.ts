// A document's pages origin (<id>-<owner>.<pages domain>, or one shared host): where the
// document's page runs, for readers and editors alike, apart from the app's origin. The
// viewer (view.ts) holds it in its one frame; the page editor runs inside it there (the
// page needs an origin of its own for that, holding nothing but this one document). The
// frame loads at the document's public path (/<owner>/<slug>/<path> or /_home/<path>):
// the first load carries a 60-second ?erga-pass= query parameter (Sec-Fetch-Dest: iframe),
// which this origin exchanges in 200 OK for a 1-hour sliding HttpOnly cookie (__Host-erga-pass,
// Partitioned when cross-site). Every response carries Cache-Control: private so shared caches
// (CloudFront) never cache one person's file for another.
//
// Trap: a pass carries the document's share counter (document/model/access.ts, `shares`), and the document refuses a pass
// from before a share ended. A test that asks the document for a file with a checked key sends `x-erga-shares` too.
// An open page keeps its old cookie: after a share ends, its next file gets a 403 until the person loads the page again.
// Trap: a tab that opens an address here goes to the app's host (tabAddress). That host is the server's own, and the
// request's path goes after it as text. Never `new URL(path, origin)`: a path "//evil.example" would name the host.

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { call, ctx, fromWeb } from "../http.ts";
import { signed } from "../signed.ts";
import { ID, OWNER, roleMay } from "../directory/index.ts";
import { addressOf, HOME_OWNER } from "../../document/model/names.ts";
import { base64url, fromBase64url, sha256 } from "../../shared/bytes.ts";
import { esc } from "../../shared/html.ts";
import { handOff } from "../identity/index.ts";
import { type Platform, type Session, whoOf } from "../platform.ts";
import { forwarded } from "./routes.ts";
import { sourceDigest } from "../../shared/page-html.ts";
import { OWN_ACCOUNT, readerPage, readerVersion } from "../pages/index.ts";
import { badRel, PAGE_HEADER } from "../../shared/offline.ts";

const PAGES_LABEL = /^([a-z0-9]{8})-([a-z0-9-]{1,39})$/;

/** Bootstrap query pass lifetime (seconds), rounded into 15-second buckets so viewer ETags stay stable briefly. */
export const BOOT_TTL = 60;
const BOOT_BUCKET = 15;
/** Sliding frame cookie lifetime (seconds). */
export const COOKIE_TTL = 3600;

/** Whether a request came to a document's pages origin (any of them), rather than the app's own. */
export const isPagesSite = (url: URL, platform: Platform) =>
  url.hostname.endsWith(`.${platform.pagesDomain(url)}`) || isSharedPagesHost(url, platform);

/** Whether a request came to the single shared pages host (`pagesHost` setting). */
export const isSharedPagesHost = (url: URL, platform: Pick<Platform, "pagesShared">) =>
  !!platform.pagesShared?.(url) && url.hostname == platform.pagesShared(url);

/** Whether `url` is a potentially trustworthy (Secure Context) origin where browsers accept `Secure` and `__Host-` cookies. */
export const isSecureOrigin = (url: URL) => url.protocol == "https:" || url.hostname == "localhost" || url.hostname.endsWith(".localhost");

/**
 * Whether `url` (a pages origin) is same-site with `shell` (the viewer's origin) for cookie attributes:
 * HTTPS under the shell's host uses SameSite=Lax; cross-site HTTPS and `*.localhost` (browsers treat `localhost` as an
 * eTLD, so `<id>-<owner>.localhost` is cross-site to both `localhost` and `127.0.0.1`) use SameSite=None; Partitioned.
 */
export function isSameSite(url: URL, shell: string): boolean {
  try {
    const shellUrl = new URL(shell);
    if (url.protocol != shellUrl.protocol) return false;
    const host = url.hostname.toLowerCase(),
      shellHost = shellUrl.hostname.toLowerCase();
    if (host == shellHost) return true;
    if (host.endsWith(".localhost")) return false;
    return host.endsWith(`.${shellHost}`);
  } catch {
    return false;
  }
}

/** Whether `url` is a cross-site pages origin (used by the offline service worker to bypass Chrome's partitioned-cookie gap). */
export function isCrossSitePages(url: URL, platform: Platform): boolean {
  if (!isPagesSite(url, platform)) return false;
  const app = appOrigin(url, platform);
  return app != null && !isSameSite(url, app);
}

/**
 * Whether this origin has Erga's service worker (server/pages/worker.ts): the app's own, and a document's own pages
 * origin. Never a shared pages host (the setting pagesHost: one host for every document), where the copy and the
 * replica the editor keeps would not be one document's.
 */
export const workerHere = (url: URL, platform: Pick<Platform, "pagesDomain" | "pagesShared">) =>
  !(isPagesSite(url, platform as Platform) && platform.pagesShared?.(url) == url.hostname);

/**
 * Whether a document's page at `url`, in a frame of the viewer at `shell`, asks for Erga's service worker: where this
 * origin has it, but not behind a gate in front with the documents on another site than the viewer's (handOff). There
 * the gate's member cookie is another site's cookie in the frame, and a browser sends it with the frame's requests but
 * with none of a worker's: not for the worker's script, and not with a request that the worker passes on (observed in
 * Chromium 153 and Firefox 155). The gate refuses those requests, so a worker
 * there would break the page it answers. Such a server keeps no copy of a document's page for a reload offline.
 */
export const workerFor = (url: URL, shell: string, platform: Platform) => workerHere(url, platform) && !handOff(platform, new URL(shell));

/** The origin a document's page runs on. */
export function pagesOrigin(owner: string, id: string, url: URL, platform: Platform): string {
  const shared = platform.pagesShared?.(url);
  if (shared) return shared == "localhost" ? `${url.protocol}//localhost${url.port ? `:${url.port}` : ""}` : `https://${shared}`;
  const domain = platform.pagesDomain(url);
  return domain == "localhost"
    ? `${url.protocol}//${id}-${owner.toLowerCase()}.localhost${url.port ? `:${url.port}` : ""}`
    : `https://${id}-${owner.toLowerCase()}.${domain}`;
}

/** The document a per-document pages origin is for, if the request came to one. (Shared hosts resolve by path.) */
export function pagesHost(url: URL, platform: Platform): { owner: string; id: string } | null {
  if (isSharedPagesHost(url, platform)) return null;
  const domain = platform.pagesDomain(url);
  if (!url.hostname.endsWith(`.${domain}`)) return null;
  const m = PAGES_LABEL.exec(url.hostname.slice(0, -domain.length - 1));
  return m && OWNER.test(m[2]) && ID.test(m[1]) ? { owner: m[2], id: m[1] } : null;
}

/** Splits a document path on a pages origin (`/<owner>/<slug>/<rest>` or `/_home/<rest>`) into its prefix and file rest. */
export function pagesPath(pathname: string, owner: string): { prefix: string; rest: string } | null {
  if (owner.toLowerCase() == HOME_OWNER) {
    const m = /^\/_home(\/.*)$/.exec(pathname);
    return m ? { prefix: "/_home/", rest: m[1] } : null;
  }
  const m = /^\/([^/]+)\/([^/]+)(\/.*)$/.exec(pathname);
  if (!m || m[1].toLowerCase() != owner.toLowerCase()) return null;
  return { prefix: `/${m[1]}/${m[2]}/`, rest: m[3] };
}

/**
 * Signed pass claims (server/signed.ts): the document (d), the viewer's origin (s), the canonical public document
 * path (a, e.g. "/ada/notes" or "/_home"), whether for an editor (w), the document's share counter (n), and the
 * account of the person it was made for, sealed (u, sealPerson; none: nobody signed in). A person's pass opens
 * nothing once an admin has removed them (pageFile).
 */
const PagesClaimsSchema = Schema.Struct({
  d: Schema.String,
  s: Schema.String,
  a: Schema.String,
  w: Schema.optionalKey(Schema.Literal(1)),
  n: Schema.optionalKey(Schema.Number),
  u: Schema.optionalKey(Schema.String),
});

/** Separate signed purposes so a 60 s bootstrap pass cannot be replayed as a cookie, nor a cookie in ?erga-pass=. */
const PagesBootToken = signed("pages-boot", PagesClaimsSchema, BOOT_TTL);
const PagesCookieToken = signed("pages-cookie", PagesClaimsSchema, COOKIE_TTL);

export interface PagesClaims {
  shell: string;
  address: string;
  edit?: boolean;
  shares: number;
  login?: string;
}

/**
 * The person of a pass, sealed: the pass tells who it was made for to this server only. A document's own scripts can
 * read the address that their frame was loaded from, with its pass (the navigation's entry of the Performance API
 * keeps it), and a document does not learn who reads it. AES-GCM under a key from the server's secret, bound to the
 * document. The IV comes from what is sealed and the pass's end: a pass made again in its 15 seconds is the same text
 * (the viewer's page is compared with the browser's copy), and no IV seals two values.
 */
const personKeys = new Map<string, Promise<CryptoKey>>();
function personKey(secret: string): Promise<CryptoKey> {
  let key = personKeys.get(secret);
  if (!key) {
    key = sha256(`erga-pass-person:${secret}`).then((raw) => crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]));
    if (personKeys.size > 8) personKeys.clear();
    personKeys.set(secret, key);
  }
  return key;
}
const enc = new TextEncoder();

async function sealPerson(secret: string, d: string, login: string, until: number): Promise<string> {
  const iv = (await sha256(`erga-pass-iv:${secret}:${d}:${until}:${login}`)).slice(0, 12);
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: enc.encode(d) },
    await personKey(secret),
    enc.encode(login)
  );
  return `${base64url(iv)}.${base64url(data)}`;
}

/** The login a pass's `u` seals for the document `d`, or null if it doesn't open. */
async function openPerson(secret: string, d: string, sealed: string): Promise<string | null> {
  try {
    const parts = sealed.split(".");
    if (parts.length != 2) return null;
    const [iv, data] = parts.map(fromBase64url);
    return new TextDecoder().decode(
      await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: enc.encode(d) }, await personKey(secret), data)
    );
  } catch {
    return null;
  }
}

interface PassOptions {
  edit?: boolean;
  ttl?: number;
  shares?: number;
  /** The account of the person the pass is for (none: nobody signed in). */
  login?: string;
}

async function claimsFor(secret: string, owner: string, id: string, shell: string, address: string, until: number, opts: PassOptions) {
  const d = `${owner.toLowerCase()}/${id}`;
  return {
    d,
    s: shell,
    a: address,
    ...(opts.edit ? { w: 1 as const } : {}),
    ...(opts.shares ? { n: opts.shares } : {}),
    ...(opts.login ? { u: await sealPerson(secret, d, opts.login, until) } : {}),
  };
}

/**
 * Mints a 60-second bootstrap pass (`?erga-pass=`) for the frame's first load. Without an explicit `ttl`, expiry is
 * bucketed to 15-second boundaries (always 45–60 s remaining) so immediate conditional viewer checks still 304.
 */
export async function pagesToken(
  secret: string,
  owner: string,
  id: string,
  shell: string,
  address: string,
  now = Date.now(),
  opts: PassOptions = {}
): Promise<string> {
  const until = opts.ttl != null ? Math.ceil(now / 1000 + opts.ttl) : Math.floor(now / 1000 / BOOT_BUCKET) * BOOT_BUCKET + BOOT_TTL;
  return PagesBootToken.seal(secret, await claimsFor(secret, owner, id, shell, address, until, opts), { until });
}

/** Mints a 1-hour cookie token stored in `__Host-erga-pass` (or `erga-pass` on local HTTP). */
export async function pagesCookieToken(
  secret: string,
  owner: string,
  id: string,
  shell: string,
  address: string,
  now = Date.now(),
  opts: PassOptions = {}
): Promise<string> {
  const until = Math.ceil(now / 1000 + (opts.ttl ?? COOKIE_TTL));
  return PagesCookieToken.seal(secret, await claimsFor(secret, owner, id, shell, address, until, opts), { until });
}

async function decodeClaims(
  secret: string,
  c: (typeof PagesClaimsSchema)["Type"] | null,
  owner: string,
  id: string
): Promise<PagesClaims | null> {
  if (!c || c.d != `${owner.toLowerCase()}/${id}` || !c.a.startsWith("/")) return null;
  const login = c.u ? await openPerson(secret, c.d, c.u) : undefined;
  if (login === null) return null;
  try {
    const u = new URL(c.s);
    return (u.protocol == "https:" || u.protocol == "http:") && u.origin == c.s
      ? { shell: c.s, address: c.a, ...(c.w === 1 ? { edit: true } : {}), shares: c.n ?? 0, ...(login ? { login } : {}) }
      : null;
  } catch {
    return null;
  }
}

/** Verifies a 60-second bootstrap pass for `(owner, id)`. */
export async function readPagesBoot(
  secret: string,
  token: string,
  owner: string,
  id: string,
  now = Date.now()
): Promise<PagesClaims | null> {
  return decodeClaims(secret, await PagesBootToken.open(secret, token, now), owner, id);
}

/** Verifies a 1-hour cookie pass for `(owner, id)`. */
export async function readPagesCookie(
  secret: string,
  token: string,
  owner: string,
  id: string,
  now = Date.now()
): Promise<PagesClaims | null> {
  return decodeClaims(secret, await PagesCookieToken.open(secret, token, now), owner, id);
}

/** Cookie name for a pages origin: host-locked on HTTPS and `*.localhost`, per-document on a shared pages host. */
export const passCookieName = (url: URL, docId: string, shared: boolean) =>
  `${isSecureOrigin(url) ? "__Host-" : ""}${shared ? `erga-p-${docId}` : "erga-pass"}`;

/** Formats a Set-Cookie header for a pages origin's pass cookie. */
export function passSetCookie(url: URL, shell: string, docId: string, shared: boolean, value: string, maxAge = COOKIE_TTL): string {
  const secure = isSecureOrigin(url);
  const sameSite = !secure || isSameSite(url, shell);
  const name = passCookieName(url, docId, shared);
  return `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly${secure ? "; Secure" : ""}; SameSite=${sameSite ? "Lax" : "None"}${!sameSite && secure ? "; Partitioned" : ""}`;
}

/** Set-Cookie headers that expire pass cookies on this pages origin (served on /erga-clear at sign-out). */
export function clearPassCookies(request: Request, url: URL, platform: Platform): string[] {
  const secure = isSecureOrigin(url);
  const app = appOrigin(url, platform);
  const sameSite = !secure || (app != null && isSameSite(url, app));
  const attrs = `Path=/; Max-Age=0; HttpOnly${secure ? "; Secure" : ""}; SameSite=${sameSite ? "Lax" : "None"}${!sameSite && secure ? "; Partitioned" : ""}`;
  const pfx = secure ? "__Host-" : "";
  if (!isSharedPagesHost(url, platform)) return [`${pfx}erga-pass=; ${attrs}`];
  const prefix = `${pfx}erga-p-`;
  const names = new Set<string>();
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    if (name.startsWith(prefix) && ID.test(name.slice(prefix.length))) names.add(name);
  }
  return [...names].map((name) => `${name}=; ${attrs}`);
}

/** Reads every cookie value matching `name` from a Cookie header (defends against duplicate-name cookie tossing). */
function readCookies(header: string | null, name: string): string[] {
  if (!header) return [];
  const out: string[] = [];
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() == name) out.push(part.slice(eq + 1).trim());
  }
  return out;
}

/** An address under a document's that names a file that isn't a page: its last part has an extension, not .html. */
export const FILE = /(?:^|\/)[^/]+\.(?!html?$)[a-z0-9]+$/i;

/** The app's own origin, for a request that came to a pages origin: the deploy's (locally: localhost, on the same port); null: unknown here. */
function appOrigin(url: URL, platform: Platform): string | null {
  const local = url.hostname.endsWith(".localhost");
  const host = platform.deploy.app ?? (local ? "localhost" : null);
  if (!host) return null;
  const origin = `${local ? url.protocol : "https:"}//${host}${local && url.port ? `:${url.port}` : ""}`;
  // (Never a pages origin itself: the tab would come back here.)
  return isPagesSite(new URL(origin), platform) ? null : origin;
}

/**
 * Where a tab goes that opened any address on a pages origin (Open Link in New Tab, window.open, or a copied address):
 * the same path and query on the app's host, stripping Erga's own frame query marks (?erga-pass, ?erga-edit, etc.).
 * Redirects HTML pages AND non-HTML files alike (view.ts serves raw files directly on the app host, so there is no loop).
 * Null for non-document requests (frames, scripts, styles, fetches, sockets, POST/HEAD) or when the app host is unknown.
 */
function isErgaParam(pair: string): boolean {
  const eq = pair.indexOf("=");
  const key = eq >= 0 ? pair.slice(0, eq) : pair;
  if (key.startsWith("erga-")) return true;
  try {
    return decodeURIComponent(key.replace(/\+/g, " ")).startsWith("erga-");
  } catch {
    return false;
  }
}

export function tabAddress(request: Request, url: URL, platform: Platform): string | null {
  if (request.method != "GET" || request.headers.get("sec-fetch-dest") != "document") return null;
  const app = appOrigin(url, platform);
  if (!app) return null;
  const query = url.search
    .slice(1)
    .split("&")
    .filter((q) => q && !isErgaParam(q));
  return `${app}${url.pathname}${query.length ? `?${query.join("&")}` : ""}`;
}

/**
 * A request to a document's pages origin: `/<owner>/<slug>/<path>` (or `/_home/<path>`) is the document's file at `<path>`.
 * Authenticated by a 60 s `?erga-pass=` on the first iframe load (`Sec-Fetch-Dest: iframe`) or the 1 h `__Host-erga-pass`
 * cookie thereafter (`Sec-Fetch-Site: same-origin` required for non-frame subresources).
 */
export const pagesRoutes = (doc: { owner: string; id: string; shared?: boolean }) =>
  Effect.flatMap(ctx, ({ request, url, platform }) =>
    Effect.map(
      call(() => pageFile(request, url, doc, platform)),
      fromWeb
    )
  );

/**
 * A pass or cookie that opens nothing (expired, missing, revoked share, or cross-site subresource). As a frame's page
 * it tells its viewer, which fetches a fresh page and bootstrap pass (client/inline/viewer-refused.ts).
 */
function refused(page: boolean): Response {
  const said = "This link has expired: reload the page.";
  const headers = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
  if (!page) return new Response(said, { status: 403, headers: { ...headers, "Content-Type": "text/plain; charset=utf-8" } });
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>Erga</title><body style="margin: 0; padding: 96px 24px; font: 15px/1.4 system-ui, sans-serif; background: #fff; color: #1c1c1f">${said}<script>parent.postMessage({ type: "erga-refused" }, "*")</script>`,
    { status: 403, headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } }
  );
}

/** A styled 404 page shown when a frame navigates to a missing page inside an authorized document. */
function missingPage(shell: string, prefix: string, cookie?: string): Response {
  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "private, no-store",
    "Content-Security-Policy": `frame-ancestors ${shell}`,
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  });
  if (cookie) headers.append("Set-Cookie", cookie);
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Page not found</title>` +
      `<style>body{margin:0;padding:96px 24px;font:15px/1.5 system-ui,sans-serif;background:#fff;color:#1c1c1f}main{max-width:440px;margin:0 auto}h1{margin:0 0 8px;font-size:18px;font-weight:600}p{margin:0 0 16px;color:#52525b}a{color:#0066cc;text-decoration:none}a:hover{text-decoration:underline}@media(prefers-color-scheme:dark){body{background:#111113;color:#f4f4f5}p{color:#a1a1aa}a{color:#60a5fa}}</style>` +
      `<main><h1>Page not found</h1><p>This document has no page here.</p><a href="${esc(prefix)}index.html">Open index.html</a></main>` +
      `<script>if(parent!=window)parent.postMessage({type:"erga-missing"},${JSON.stringify(shell).replace(/</g, "\\u003c")})</script>`,
    { status: 404, headers }
  );
}

/** The answer of pagesRoutes, as a web Response: mostly the document's own, passed on with private cache headers. */
async function pageFile(
  request: Request,
  url: URL,
  doc: { owner: string; id: string; shared?: boolean },
  platform: Platform
): Promise<Response> {
  const notFound = () =>
    new Response("Not found", {
      status: 404,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" },
    });
  if (request.method != "GET" && request.method != "HEAD") return notFound();
  const parsed = pagesPath(url.pathname, doc.owner);
  if (!parsed) return notFound();
  const { prefix, rest } = parsed;
  const dest = request.headers.get("sec-fetch-dest") ?? "";
  const site = request.headers.get("sec-fetch-site") ?? "";
  const isFrameDest = dest == "iframe" || dest == "frame";
  const isPageHeader = request.headers.get(PAGE_HEADER) == "1";
  // A frame's document (Sec-Fetch-Dest says so: a page's own fetch of an HTML file gets the file as it is), or the page's
  // editor / service worker asking for its page as the frame got it (x-erga-page: 1).
  const page = request.method == "GET" && (isFrameDest || isPageHeader);

  let claims: PagesClaims | null = null;
  let bootstrapped = false;
  // First-load bootstrap: ?erga-pass= is accepted ONLY on a GET with Sec-Fetch-Dest: iframe|frame.
  const bootParam = url.searchParams.get("erga-pass");
  if (bootParam && request.method == "GET" && isFrameDest) {
    claims = await readPagesBoot(platform.secret, bootParam, doc.owner, doc.id);
    if (claims) bootstrapped = true;
  }
  if (!claims) {
    // Normal cookie auth: non-frame subresources must originate from this same pages origin.
    if (!isFrameDest && site != "same-origin") return refused(page);
    const name = passCookieName(url, doc.id, !!doc.shared);
    for (const value of readCookies(request.headers.get("cookie"), name)) {
      const got = await readPagesCookie(platform.secret, value, doc.owner, doc.id);
      if (got) {
        claims = got;
        break;
      }
    }
  }
  if (!claims) return refused(page);
  const shell = claims.shell;

  // Its ETag is the file's with what goes in it (this code's version and the pass's kind), so the browser's copy is
  // checked against the file's: the file's own (stripped of ours) goes to the document.
  const ours = `.${readerVersion()}${claims.edit ? "w" : ""}`;
  const asked = new Headers(request.headers);
  // Cookies from the browser (including any tossed domain cookie if pagesDomain is not on the PSL) never reach the document.
  asked.delete("cookie");
  asked.delete("x-erga-ver");
  const inm = asked.get("if-none-match");
  if (page && inm) {
    const theirs = inm
      .split(",")
      .map((t) => t.trim().replace(/^W\//, ""))
      .filter((t) => t.endsWith(`${ours}"`))
      .map((t) => t.slice(0, -ours.length - 1) + '"');
    if (theirs.length) asked.set("if-none-match", theirs.join(", "));
    else asked.delete("if-none-match");
  }
  // Strip erga-pass before forwarding so it never leaks into DO logs or relative redirect Location headers.
  const cleanUrl = new URL(url);
  cleanUrl.searchParams.delete("erga-pass");
  const at = { id: doc.id, owner: doc.owner.toLowerCase() };
  const inner = forwarded(new Request(cleanUrl, { method: request.method, headers: asked }), cleanUrl, `/doc${rest}`, null, "files");
  inner.headers.set("x-erga-shares", String(claims.shares));
  // The pass's person, asked each time: an admin may have removed them since it was made (it lasts an hour, and each
  // load of the frame makes a new one). The gate asks the same of its own cookies (server/identity/admit.ts, removed).
  const [route, answer, allowed] = await Promise.all([
    platform.directory.route(doc.id),
    platform.docs.fetch(at, inner),
    claims.login ? platform.directory.users.allowed(claims.login) : true,
  ]);
  if (!route || route.owner != at.owner) {
    await answer.body?.cancel();
    return notFound();
  }
  if (!allowed) {
    await answer.body?.cancel();
    return refused(page);
  }
  // The document refused the pass (a share ended since: document/model/access.ts): the frame's page tells its viewer, too.
  if (answer.status == 403) {
    await answer.body?.cancel();
    return refused(page);
  }

  const type = answer.headers.get("content-type") ?? "";
  const found = answer.status == 200 || answer.status == 304;
  const isHtmlPage = page && found && /^text\/html\b/i.test(type);
  const mintCookie = async () =>
    passSetCookie(
      url,
      shell,
      doc.id,
      !!doc.shared,
      await pagesCookieToken(platform.secret, doc.owner, doc.id, shell, claims.address, Date.now(), {
        ...(claims.edit ? { edit: true } : {}),
        shares: claims.shares,
        ...(claims.login ? { login: claims.login } : {}),
      })
    );

  // Missing page navigated inside an authorized frame: styled 404 with a link back to index.html.
  if (page && answer.status == 404) {
    await answer.body?.cancel();
    return missingPage(shell, prefix, bootstrapped ? await mintCookie() : undefined);
  }

  const shouldSetCookie = bootstrapped ? found || answer.status == 302 : isFrameDest && isHtmlPage;
  const cookieHeader = shouldSetCookie ? await mintCookie() : null;

  if (!isHtmlPage) {
    const headers = new Headers(answer.headers);
    headers.set("Cache-Control", bootstrapped || answer.status == 302 || answer.status == 404 ? "private, no-store" : "private, no-cache");
    headers.set("Content-Security-Policy", `frame-ancestors ${shell}`);
    if (cookieHeader) headers.append("Set-Cookie", cookieHeader);
    return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers });
  }

  const etag = answer.headers.get("etag");
  const headers = new Headers(answer.headers);
  for (const h of ["content-length", "content-range", "accept-ranges"]) headers.delete(h);
  if (etag) headers.set("ETag", etag.replace(/"$/, `${ours}"`));
  headers.set("Cache-Control", bootstrapped ? "private, no-store" : "private, no-cache");
  // Only the viewer that the pass names may frame it.
  headers.set("Content-Security-Policy", `frame-ancestors ${shell}`);
  headers.set("Referrer-Policy", "no-referrer");
  if (cookieHeader) headers.append("Set-Cookie", cookieHeader);
  if (answer.status == 304) return new Response(null, { status: 304, headers });
  const text = await answer.text();
  return new Response(
    readerPage(text, {
      shell,
      prefix,
      address: `${shell}${claims.address}`,
      src: sourceDigest(text),
      editor: !!claims.edit,
      worker: workerFor(url, shell, platform),
    }),
    { status: 200, headers }
  );
}

const PF_VARY = "X-Erga-Parent-Fetch, X-Erga-Page, Range, Cookie, Authorization, Sec-Fetch-Site, Sec-Fetch-Dest, Service-Worker";

/**
 * App-origin file endpoint for parent-fetch frames and in-process rendering (`GET|HEAD /d/<id>/files/<rel>`):
 * authenticates with the viewer's first-party session (or public document access), checks access in the directory and
 * document host, wraps navigated HTML pages with `readerPage`, and serves all other files (CSS, JS, images, PDFs,
 * Range requests) directly.
 *
 * Defense in depth on the app origin: requires `X-Erga-Parent-Fetch: 1` (never sent by top-level navigations or tags),
 * refuses non-same-origin `Sec-Fetch-Site` and navigation `Sec-Fetch-Dest`, sets `CSP: sandbox` and `Vary` on the HTTP
 * response itself, and carries the frame's CSP (`frame-ancestors <shell>`) in `X-Erga-Frame-CSP`.
 */
export async function serveParentFetchFile(
  request: Request,
  url: URL,
  id: string,
  relPath: string,
  session: Session | null,
  platform: Platform
): Promise<Response> {
  const plain = (body: string, status: number) =>
    new Response(body, {
      status,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "private, no-store",
        "Content-Security-Policy": "sandbox",
        "X-Content-Type-Options": "nosniff",
        Vary: PF_VARY,
        [OWN_ACCOUNT]: "1",
      },
    });
  if (request.method != "GET" && request.method != "HEAD") return plain("Method not allowed", 405);
  if (!session?.view && !(await platform.directory.config.get("parent_fetch_frames"))) return plain("Not found", 404);
  if (request.headers.get("x-erga-parent-fetch") != "1") return plain("Parent fetch header required", 403);
  const site = request.headers.get("sec-fetch-site");
  if (site && site != "same-origin") return plain("Same-origin only", 403);
  const dest = request.headers.get("sec-fetch-dest") ?? "";
  if (
    request.headers.get("service-worker")?.trim().toLowerCase() == "script" ||
    /^(document|iframe|frame|script|worker|serviceworker)$/.test(dest)
  )
    return plain("Not for direct navigation", 403);
  if (!ID.test(id)) return plain("Not found", 404);
  const relClean = relPath.replace(/^\/+/, "");
  if (badRel(relClean)) return plain("Forbidden", 403);

  const doc = await platform.directory.get(id);
  if (!doc) return plain("Not found", 404);
  let canEdit = false;
  let canComment = false;
  let publicShares: number | undefined;
  if (session) {
    const role = await platform.directory.access(whoOf(session), doc);
    if (!role) return plain("Not allowed", 403);
    canEdit = !session.agent && roleMay(role, "edit");
    canComment = !canEdit && !session.agent && roleMay(role, "comment");
  } else {
    if (doc.owner != HOME_OWNER && !(await platform.directory.isPublic(doc.id))) return plain("Sign in first", 401);
    const v = await platform.docs.view(doc.id, null, { page: "", anyone: true });
    if (!v) return plain("Not found", 404);
    publicShares = v.shares ?? 0;
  }

  const shell = url.origin;
  const address = addressOf(doc);
  const prefix = `${address}/`;
  const isPage = request.method == "GET" && request.headers.get(PAGE_HEADER) == "1";
  const ownOrigin = !session?.view && !platform.pagesShared?.(url);
  const ours = `.${readerVersion()}${canEdit || canComment ? "w" : ""}${session?.view ? "v" : ownOrigin ? "pfo" : "pf"}`;
  const asked = new Headers(request.headers);
  asked.delete("cookie");
  asked.delete("x-erga-parent-fetch");
  asked.delete("x-erga-page");
  asked.delete("x-erga-ver");
  const inm = asked.get("if-none-match");
  if (isPage && inm) {
    const theirs = inm
      .split(",")
      .map((t) => t.trim().replace(/^W\//, ""))
      .filter((t) => t.endsWith(`${ours}"`))
      .map((t) => t.slice(0, -ours.length - 1) + '"');
    if (theirs.length) asked.set("if-none-match", theirs.join(", "));
    else asked.delete("if-none-match");
  }
  const rel = `/${relClean}`;
  const cleanUrl = new URL(url);
  cleanUrl.search = "";
  const at = { id: doc.id, owner: doc.owner.toLowerCase() };
  const inner = forwarded(
    new Request(cleanUrl, { method: request.method, headers: asked }),
    cleanUrl,
    `/doc${rel}`,
    session,
    session ? undefined : "files"
  );
  if (publicShares != null) inner.headers.set("x-erga-shares", String(publicShares));
  const answer = await platform.docs.fetch(at, inner);
  if (answer.status == 403) {
    await answer.body?.cancel();
    return plain("Not allowed", 403);
  }
  // Translate DO relative page redirects (e.g. "blog" -> "blog/index.html") into a header so browser fetch() doesn't
  // turn them into opaque redirects; the service worker builds the real 302 Response on the pages origin.
  if (answer.status == 302) {
    const location = answer.headers.get("location") ?? "";
    await answer.body?.cancel();
    return new Response(null, {
      status: 204,
      headers: {
        "X-Erga-Redirect": location,
        "Cache-Control": "private, no-store",
        "Content-Security-Policy": "sandbox",
        "X-Content-Type-Options": "nosniff",
        Vary: PF_VARY,
        [OWN_ACCOUNT]: "1",
      },
    });
  }
  if (isPage && answer.status == 404) {
    await answer.body?.cancel();
    const res = missingPage(shell, prefix);
    const headers = new Headers(res.headers);
    headers.set("Content-Security-Policy", "sandbox");
    headers.set("X-Erga-Frame-CSP", `frame-ancestors ${shell}`);
    headers.set("Vary", PF_VARY);
    headers.set(OWN_ACCOUNT, "1");
    return new Response(res.body, { status: 404, headers });
  }

  const type = answer.headers.get("content-type") ?? "";
  const found = answer.status == 200 || answer.status == 304;
  const isHtmlPage = isPage && found && /^text\/html\b/i.test(type);
  if (!isHtmlPage) {
    const headers = new Headers(answer.headers);
    headers.set("Cache-Control", answer.status == 404 ? "private, no-store" : "private, no-cache");
    headers.set("Content-Security-Policy", "sandbox");
    headers.set("X-Erga-Frame-CSP", `frame-ancestors ${shell}`);
    headers.set("Referrer-Policy", "no-referrer");
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Vary", PF_VARY);
    headers.set(OWN_ACCOUNT, "1");
    if (/^application\/pdf\b/i.test(type)) headers.set("Content-Disposition", "inline");
    return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers });
  }

  const etag = answer.headers.get("etag");
  const headers = new Headers(answer.headers);
  for (const h of ["content-length", "content-range", "accept-ranges"]) headers.delete(h);
  if (etag) headers.set("ETag", etag.replace(/"$/, `${ours}"`));
  headers.set("Cache-Control", "private, no-cache");
  headers.set("Content-Security-Policy", "sandbox");
  headers.set("X-Erga-Frame-CSP", `frame-ancestors ${shell}`);
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Vary", PF_VARY);
  headers.set(OWN_ACCOUNT, "1");
  if (answer.status == 304) return new Response(null, { status: 304, headers });
  const text = await answer.text();
  return new Response(
    readerPage(text, {
      shell,
      prefix,
      address: `${shell}${address}`,
      src: sourceDigest(text),
      editor: canEdit || canComment,
      worker: ownOrigin,
      ...(session?.view ? {} : { parentFetch: true }),
    }),
    { status: 200, headers }
  );
}
