// A document's pages origin (<id>-<owner>.<pages domain>): where the document's page runs, for readers and editors
// alike, apart from the app's origin. The viewer (view.ts) holds it in its one frame; the pages origin serves only the
// public parent-fetch loader and /erga-sw.js (zero cookies, zero passes, zero document bytes), and the viewer shell
// fetches every document file over the first-party app-origin endpoint (`GET|HEAD /d/<id>/files/<rel>`).

import { ANYONE, type DocRow, ID, OWNER, roleMay } from "../directory/index.ts";
import type { Role } from "../../document/model/access.ts";
import { addressOf, HOME_OWNER } from "../../document/model/names.ts";
import { esc } from "../../shared/html.ts";
import { type Platform, type Session, whoOf } from "../platform.ts";
import { forwarded } from "./routes.ts";
import { sourceDigest } from "../../shared/page-html.ts";
import { OWN_ACCOUNT, readerPage, readerVersion } from "../pages/index.ts";
import { badRel, PAGE_HEADER } from "../../shared/offline.ts";

const PAGES_LABEL = /^([a-z0-9]{8})-([a-z0-9-]{1,39})$/;

/** Whether a request came to a document's pages origin (any of them), rather than the app's own. */
export const isPagesSite = (url: URL, platform: Platform) => url.hostname.endsWith(`.${platform.pagesDomain(url)}`);

/** The origin a document's page runs on: one origin per document under pagesDomain. */
export function pagesOrigin(owner: string, id: string, url: URL, platform: Platform): string {
  const domain = platform.pagesDomain(url);
  return domain == "localhost"
    ? `${url.protocol}//${id}-${owner.toLowerCase()}.localhost${url.port ? `:${url.port}` : ""}`
    : `https://${id}-${owner.toLowerCase()}.${domain}`;
}

/** The document a per-document pages origin is for, if the request came to one. */
export function pagesHost(url: URL, platform: Platform): { owner: string; id: string } | null {
  const domain = platform.pagesDomain(url);
  if (!url.hostname.endsWith(`.${domain}`)) return null;
  const m = PAGES_LABEL.exec(url.hostname.slice(0, -domain.length - 1));
  return m && OWNER.test(m[2]) && ID.test(m[1]) ? { owner: m[2], id: m[1] } : null;
}

/** An address under a document's that names a file that isn't a page: its last part has an extension, not .html. */
export const FILE = /(?:^|\/)[^/]+\.(?!html?$)[a-z0-9]+$/i;

/** A styled 404 page shown when a frame navigates to a missing page inside an authorized document. */
function missingPage(shell: string, prefix: string): Response {
  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "private, no-store",
    "Content-Security-Policy": `frame-ancestors ${shell}`,
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  });
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Page not found</title>` +
      `<style>body{margin:0;padding:96px 24px;font:15px/1.5 system-ui,sans-serif;background:#fff;color:#1c1c1f}main{max-width:440px;margin:0 auto}h1{margin:0 0 8px;font-size:18px;font-weight:600}p{margin:0 0 16px;color:#52525b}a{color:#0066cc;text-decoration:none}a:hover{text-decoration:underline}@media(prefers-color-scheme:dark){body{background:#111113;color:#f4f4f5}p{color:#a1a1aa}a{color:#60a5fa}}</style>` +
      `<main><h1>Page not found</h1><p>This document has no page here.</p><a href="${esc(prefix)}index.html">Open index.html</a></main>` +
      `<script>if(parent!=window)parent.postMessage({type:"erga-missing"},${JSON.stringify(shell).replace(/</g, "\\u003c")})</script>`,
    { status: 404, headers }
  );
}

const PF_VARY = "X-Erga-Parent-Fetch, X-Erga-Page, Range, Cookie, Authorization, Sec-Fetch-Site, Sec-Fetch-Dest, Service-Worker";

/** How long a document's public share counter is reused across its parent-fetch subresources (same window as view.ts). */
const SHARES_MS = 10_000;
let sharesAllEpoch = 0;
const sharesDocEpoch = new Map<string, number>();
const docShares = new WeakMap<Platform["docs"], Map<string, { at: number; shares: number; all: number; doc: number }>>();

/** Remembers a document's share counter for SHARES_MS (fail-safe: the DO still enforces exact x-erga-shares). */
export function rememberShares(docs: Platform["docs"], id: string, shares: number): void {
  let map = docShares.get(docs);
  if (!map) docShares.set(docs, (map = new Map()));
  if (map.size > 5000) map.clear();
  map.set(id, { at: Date.now(), shares, all: sharesAllEpoch, doc: sharesDocEpoch.get(id) ?? 0 });
}

/** Drops remembered public share counters when permissions or public sharing change (called by view.ts forgetDecisions). */
export function invalidateShares(id?: string): void {
  if (id == null) {
    sharesAllEpoch++;
    return;
  }
  if (sharesDocEpoch.size > 5000) sharesDocEpoch.clear();
  sharesDocEpoch.set(id, (sharesDocEpoch.get(id) ?? 0) + 1);
}

function knownShares(docs: Platform["docs"], id: string): number | null {
  const hit = docShares.get(docs)?.get(id);
  if (!hit) return null;
  if (hit.all != sharesAllEpoch || hit.doc != (sharesDocEpoch.get(id) ?? 0) || Date.now() - hit.at >= SHARES_MS) return null;
  return hit.shares;
}

/** A document and its permissions, asked for alongside sessionOf so parent-fetch file reads pay one DB round trip. */
export type LoadedFileDoc = Awaited<ReturnType<Platform["directory"]["load"]>>;

/** Starts loading a document and its permissions in parallel with sessionOf (routes.ts). */
export function loadingFile(platform: Platform, id: string): Promise<LoadedFileDoc> | null {
  if (!ID.test(id)) return null;
  const row = platform.directory.load(id);
  // Awaited by serveParentFetchFile, or dropped if an early header check refuses the request.
  row.catch(() => {});
  return row;
}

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
  platform: Platform,
  loaded?: Promise<LoadedFileDoc> | null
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

  let doc: DocRow | null;
  let permissions: { login: string; role: Role }[] | null = null;
  if (loaded) {
    const row = await loaded;
    doc = row?.doc ?? null;
    permissions = row?.permissions ?? null;
  } else {
    doc = await platform.directory.get(id);
  }
  if (!doc) return plain("Not found", 404);
  let canEdit = false;
  let canComment = false;
  let publicShares: number | undefined;
  let cachedShares: number | null = null;
  if (session) {
    const role = permissions
      ? await platform.directory.decide(whoOf(session), doc, permissions)
      : await platform.directory.access(whoOf(session), doc);
    if (!role) return plain("Not allowed", 403);
    canEdit = !session.agent && roleMay(role, "edit");
    canComment = !canEdit && !session.agent && roleMay(role, "comment");
  } else {
    const isPublic =
      doc.owner == HOME_OWNER ||
      (permissions
        ? permissions.some((p) => p.login == ANYONE) && (await platform.directory.sharing())
        : await platform.directory.isPublic(doc.id));
    if (!isPublic) return plain("Sign in first", 401);
    cachedShares = knownShares(platform.docs, doc.id);
    if (cachedShares != null) {
      publicShares = cachedShares;
    } else {
      const v = await platform.docs.view(doc.id, null, { page: "", anyone: true });
      if (!v) return plain("Not found", 404);
      publicShares = v.shares ?? 0;
      rememberShares(platform.docs, doc.id, publicShares);
    }
  }

  const shell = url.origin;
  const address = addressOf(doc);
  const prefix = `${address}/`;
  const isPage = request.method == "GET" && request.headers.get(PAGE_HEADER) == "1";
  const wantVer = request.method == "GET" && !request.headers.has("range") && (isPage || request.headers.get("x-erga-ver") == "1");
  const ownOrigin = !session?.view;
  const ours = `.${readerVersion()}${canEdit || canComment ? "w" : ""}${session?.view ? "v" : ownOrigin ? "pfo" : "pf"}`;
  const asked = new Headers(request.headers);
  asked.delete("cookie");
  asked.delete("x-erga-parent-fetch");
  asked.delete("x-erga-page");
  if (wantVer) asked.set("x-erga-ver", "1");
  else asked.delete("x-erga-ver");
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
  const makeInner = (shares?: number) => {
    const req = forwarded(
      new Request(cleanUrl, { method: request.method, headers: asked }),
      cleanUrl,
      `/doc${rel}`,
      session,
      session ? undefined : "files"
    );
    if (shares != null) req.headers.set("x-erga-shares", String(shares));
    return req;
  };
  let answer = await platform.docs.fetch(at, makeInner(publicShares));
  // If a cached public share counter went stale, re-verify public access live before refreshing the share counter once.
  if (answer.status == 403 && !session && cachedShares != null) {
    await answer.body?.cancel();
    docShares.get(platform.docs)?.delete(doc.id);
    if (doc.owner != HOME_OWNER && !(await platform.directory.isPublic(doc.id))) return plain("Sign in first", 401);
    const v = await platform.docs.view(doc.id, null, { page: "", anyone: true });
    if (!v) return plain("Not found", 404);
    publicShares = v.shares ?? 0;
    rememberShares(platform.docs, doc.id, publicShares);
    answer = await platform.docs.fetch(at, makeInner(publicShares));
  }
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
    }),
    { status: 200, headers }
  );
}
