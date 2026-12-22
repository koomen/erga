// The viewer on a document: the page at /<owner>/<slug>, which is
// the editor too for whoever may edit (?edit). It holds the document's page in one frame,
// on the document's own pages origin (pages-origin.ts: the page with what the viewer and
// the editor need in it, pages/reader.ts), for readers and editors alike: the page loads
// once, and going into the editor loads the editor into it.
//
// One call to the document's host says what this page needs (Platform.docs.view): what the
// person may do (the host decides, on its copy of the document's permissions), and which
// file the address is. The answer is kept: what someone may see at an address (the
// document, their role, the file), by the address and who they are, for DECISION_MS (in
// this isolate's memory and the edge's cache), when the document is quiet (no file changed
// in the last minute: one being edited is asked each time). It's theirs alone: the key
// names them (someone signed out, on a public document: nobody). A change of permissions,
// or of a quiet document, reaches it within that time
// (this isolate forgets a change of permissions at once).
//
// So a second view in a short while asks neither the database nor the document. A first
// one asks for the document's row while the session is found (`locating`), not after. The page
// has an ETag (everything it says); the browser checks it each time (`private, no-cache`),
// and an unchanged page is a 304.
//
// The page is rendered whole here, with the account corner and live.js (what server/app.ts
// adds to the site's other pages, reading them back).

import * as Base64Url from "effect/encoding/Base64Url";
import * as Effect from "effect/Effect";
import { HttpServerResponse } from "effect/http";
import { call, ctx, fromWeb, html, redirect } from "../http.ts";
import { pageAddress } from "../../document/model/pages.ts";
import type { ViewAnswer } from "../../document/api/view.ts";
import type { PageHead } from "../../shared/page-head.ts";
import { type DocRow, ID, OWNER, roleMay, type Who } from "../directory/index.ts";
import type { Role } from "../../document/model/access.ts";
import { BUILD_HEADER, CHECK_HEADER, pageBuild } from "../live.ts";
import { type Platform, type Session, whoOf } from "../platform.ts";
import { pastedTokensOn } from "../identity/index.ts";
import { bridgeInstallUrl } from "../../shared/bridge-install.ts";
import { githubRepo } from "../../shared/release-run.ts";
import { reads } from "./link-reader.ts";
import { FILE, pagesOrigin } from "./pages-origin.ts";
import { forwarded } from "./routes.ts";
import {
  accountHtml,
  accountOf,
  editButton,
  hasAgent,
  inlineScript,
  link,
  OWN_ACCOUNT,
  page,
  scriptTag,
  signInUrl,
  viewerPage,
  withEdit,
} from "../pages/index.ts";
import { esc } from "../../shared/html.ts";
import { pageToken } from "../sites/index.ts";

const HALF_HOUR = 1_800_000;
import { sha256 } from "../../shared/bytes.ts";
import { addressOf, HOME_OWNER } from "../../document/model/names.ts";
import { colorFor } from "../../shared/author.ts";

/** How long a decision (who may see what at an address) is kept: as long as the directory keeps who's an admin (users.ts). */
export const DECISION_MS = 10_000;

/**
 * What is seen at an address: the document, its name, the version viewers see and the file it is. For someone who isn't
 * signed in this is all of it, and it has no role: there is nobody for a role to be of (a share link's role is theirs
 * once they sign in), so nothing can read one for them.
 */
interface Seen {
  id: string;
  owner: string;
  slug: string;
  title: string;
  titleSet: boolean;
  ver: string;
  file: string;
  /** The page's own address under the document's ("" for its own page). */
  canonical: string;
  /** How many pages the document has (more than one: its crumb opens its tree); null if not counted yet. */
  pages?: number | null;
  /** The page's head's details (shared/page-head.ts): the tab's title and icon, and a link's preview. */
  head?: PageHead;
  /** A scratch document: when it goes (null: never). */
  scratch?: { expires: number | null };
}

/** What someone signed in may see at an address: the same, with their role on the document. */
interface Decision extends Seen {
  role: Role | null;
}

/** Nobody is signed in: no session, and no role (the type lets none be written for them). */
const NOBODY = { session: null, role: null } as const;

/** Decisions in this isolate: key -> when, and what. */
const decisions = new Map<string, { at: number; d: Seen }>();
/** Documents whose permissions or lifecycle changed, and when: a decision made before (here or kept at the edge) no longer holds. */
const changed = new Map<string, number>();
/** Addresses whose document mapping changed (delete, create, rename), and when. */
const addressChanged = new Map<string, number>();
/** When every decision made before stopped holding (public sharing went on or off). */
let allChanged = 0;
/** Monotonic invalidation counters: prevent an in-flight docs.view started before forgetDecisions/forgetAddress from poisoning the cache, even within 1 ms. */
let allEpoch = 0;
const docEpoch = new Map<string, number>();
const addressEpoch = new Map<string, number>();
/** Addresses with a decision kept here, and when: `locating` asks for no row that a kept decision makes needless. */
const keptAt = new Map<string, number>();

const VIEW_CACHE_PREFIX = "/_erga-cache/view";

// (Keys on this site's own origin, at a path nothing serves: the edge's cache holds only its own zone's addresses.)
const addressKey = (url: URL) => `${url.origin}${VIEW_CACHE_PREFIX}${url.pathname}`;
const decisionKey = (url: URL, who: string) => `${addressKey(url)}?who=${encodeURIComponent(who)}`;

/** Who's asking, as a decision's key names them: everything Directory.decide looks at. */
const whoKey = (session: Session | null) => (session ? JSON.stringify(whoOf(session)) : "");

/** Lowercase decoded pathname of a document address (`/<owner>/<slug>`). */
function normAddress(address: string): string {
  try {
    return decodeURIComponent(address).replace(/\/+$/, "").toLowerCase();
  } catch {
    return address.replace(/\/+$/, "").toLowerCase();
  }
}

/** Whether a cached key's pathname belongs to `normAddr` (the document itself or one of its subpages). */
function keyMatchesAddress(key: string, normAddr: string): boolean {
  const start = key.indexOf(VIEW_CACHE_PREFIX);
  if (start < 0) return false;
  const q = key.indexOf("?who=", start);
  const path = normAddress(key.slice(start + VIEW_CACHE_PREFIX.length, q < 0 ? key.length : q));
  return path == normAddr || path.startsWith(`${normAddr}/`);
}

export interface ForgetOptions {
  origin?: string;
  address?: string;
  who?: Who;
  logins?: string[];
}

function edgeOriginOf(platform?: Platform, origin?: string): string | null {
  if (origin) return origin.replace(/\/+$/, "");
  const app = platform?.deploy?.app;
  return app ? `https://${app}` : null;
}

/** Deterministic edge-cache keys for a document's canonical address, so cross-isolate views drop stale mappings at once. */
function edgeKeysFor(origin: string, address: string, opts?: ForgetOptions): string[] {
  const base = `${origin}${VIEW_CACHE_PREFIX}${address}`;
  const whos = new Set<string>([""]);
  if (opts?.who) whos.add(JSON.stringify(opts.who));
  const logins = new Set<string>();
  const owner = address.split("/").filter(Boolean)[0];
  if (owner && owner != "d") logins.add(owner.toLowerCase());
  if (opts?.who?.login) logins.add(opts.who.login.toLowerCase());
  for (const l of opts?.logins ?? []) if (l) logins.add(l.toLowerCase());
  for (const login of logins) {
    whos.add(JSON.stringify({ login }));
    whos.add(JSON.stringify({ login, admin: true }));
  }
  return [...whos].map((w) => `${base}?who=${encodeURIComponent(w)}`);
}

async function deleteEdgeKeys(platform: Platform | undefined, keys: Iterable<string>): Promise<void> {
  const cache = platform?.edge?.cache;
  if (!cache) return;
  const list = [...new Set(keys)];
  if (!list.length) return;
  await Promise.all(list.map((k) => cache.delete(k).catch(() => false)));
}

interface DecisionStamp {
  all: number;
  doc: number;
  reqAddr: string | null;
  reqAddrEpoch: number;
  rowAddr: string | null;
  rowAddrEpoch: number;
}

async function keptDecision<D extends Seen>(platform: Platform, key: string, reqAddr: string | null): Promise<D | null> {
  const mine = decisions.get(key) as { at: number; d: D } | undefined;
  if (mine && Date.now() - mine.at < DECISION_MS) return mine.d;
  const hit = await platform.edge.cache?.match(key).catch(() => undefined);
  if (!hit) return null;
  const kept = (await hit.json().catch(() => null)) as { at: number; d: D } | null;
  if (!kept) return null;
  const invalidAt = Math.max(
    allChanged,
    changed.get(kept.d.id) ?? 0,
    addressChanged.get(normAddress(addressOf(kept.d))) ?? 0,
    reqAddr ? (addressChanged.get(reqAddr) ?? 0) : 0
  );
  if (Date.now() - kept.at >= DECISION_MS || kept.at <= invalidAt) return null;
  decisions.set(key, kept);
  return kept.d;
}

function keepDecision(platform: Platform, key: string, d: Seen, stamp: DecisionStamp): void {
  if (
    allEpoch != stamp.all ||
    (docEpoch.get(d.id) ?? 0) != stamp.doc ||
    (stamp.reqAddr && (addressEpoch.get(stamp.reqAddr) ?? 0) != stamp.reqAddrEpoch) ||
    (stamp.rowAddr && (addressEpoch.get(stamp.rowAddr) ?? 0) != stamp.rowAddrEpoch)
  )
    return;
  const kept = { at: Date.now(), d };
  if (decisions.size > 5000) decisions.clear();
  decisions.set(key, kept);
  if (keptAt.size > 5000) keptAt.clear();
  keptAt.set(key.slice(0, key.indexOf("?who=")), kept.at);
  const cache = platform.edge.cache;
  if (cache)
    platform.edge.background(
      cache.put(key, Response.json(kept, { headers: { "Cache-Control": `max-age=${Math.ceil(DECISION_MS / 1000)}` } })).catch(() => {})
    );
}

/**
 * Forgets cached decisions for a document (permissions changed, deleted, renamed, or saved) — or every decision when
 * `id` is omitted (public sharing or open sign-in changed). When `platform` is passed, also deletes matching entries
 * from `platform.edge.cache` so other isolates in the same POP drop stale mappings immediately.
 */
export function forgetDecisions(id?: string, platform?: Platform, opts?: ForgetOptions): Promise<void> {
  const edgeKeys = new Set<string>();
  if (id == null) {
    allChanged = Date.now();
    allEpoch++;
    for (const key of decisions.keys()) edgeKeys.add(key);
    decisions.clear();
    keptAt.clear();
    return deleteEdgeKeys(platform, edgeKeys);
  }
  const now = Date.now();
  if (changed.size > 5000) changed.clear();
  changed.set(id, now);
  if (docEpoch.size > 5000) docEpoch.clear();
  docEpoch.set(id, (docEpoch.get(id) ?? 0) + 1);
  const norm = opts?.address ? normAddress(opts.address) : null;
  if (norm) {
    if (addressChanged.size > 5000) addressChanged.clear();
    addressChanged.set(norm, now);
    if (addressEpoch.size > 5000) addressEpoch.clear();
    addressEpoch.set(norm, (addressEpoch.get(norm) ?? 0) + 1);
  }
  for (const [key, { d }] of decisions) {
    if (d.id == id || (norm && keyMatchesAddress(key, norm))) {
      edgeKeys.add(key);
      decisions.delete(key);
      keptAt.delete(key.slice(0, key.indexOf("?who=")));
    }
  }
  if (norm) {
    for (const k of keptAt.keys()) if (keyMatchesAddress(k, norm)) keptAt.delete(k);
  }
  const origin = edgeOriginOf(platform, opts?.origin);
  if (origin && opts?.address) {
    for (const k of edgeKeysFor(origin, opts.address, opts)) edgeKeys.add(k);
  }
  return deleteEdgeKeys(platform, edgeKeys);
}

/**
 * Forgets cached decisions bound to a document address (`/<owner>/<slug>`), e.g. when a new document is created or
 * renamed onto a slug previously held by another document.
 */
export function forgetAddress(address: string, platform?: Platform, opts?: Omit<ForgetOptions, "address">): Promise<void> {
  const norm = normAddress(address);
  if (addressChanged.size > 5000) addressChanged.clear();
  addressChanged.set(norm, Date.now());
  if (addressEpoch.size > 5000) addressEpoch.clear();
  addressEpoch.set(norm, (addressEpoch.get(norm) ?? 0) + 1);
  const edgeKeys = new Set<string>();
  for (const key of decisions.keys()) {
    if (keyMatchesAddress(key, norm)) {
      edgeKeys.add(key);
      decisions.delete(key);
      keptAt.delete(key.slice(0, key.indexOf("?who=")));
    }
  }
  for (const k of keptAt.keys()) if (keyMatchesAddress(k, norm)) keptAt.delete(k);
  const origin = edgeOriginOf(platform, opts?.origin);
  if (origin) {
    for (const k of edgeKeysFor(origin, address, opts)) edgeKeys.add(k);
  }
  return deleteEdgeKeys(platform, edgeKeys);
}

/** Whether two paths are the same address, however each is percent-encoded. */
const samePath = (a: string, b: string) => {
  try {
    return decodeURIComponent(a) == decodeURIComponent(b);
  } catch {
    return a == b;
  }
};

const nothing = () => page("Not found", 'There\'s no document here. <a href="/">Back to the start</a>.', 404);

/** A document that's there, at a page that isn't. */
const noPage = (address: string) =>
  page("Not found", `This document has no page here. <a href="${esc(address)}">Go to its first page</a>.`, 404);

/**
 * A document that isn't shared with the person signed in: who owns it, and three ways out. "Ask <owner> for access"
 * sends a request (the operation request_access; `asked`: they did already), which the owner sees on their documents
 * list; "Use another account" signs out; "Your documents" is their list.
 */
const refused = (session: Session, doc: { id: string; owner: string }, asked: boolean) =>
  page(
    "Not shared with you",
    `<b>${esc(doc.owner)}</b> has not shared this document with <b>${esc(session.login)}</b>.</p>
<p class="ways"><button type="button" class="new" id="ask-access" data-doc="${esc(doc.id)}"${asked ? " disabled" : ""}>${asked ? "Asked" : `Ask ${esc(doc.owner)} for access`}</button><a class="way" href="/auth/logout">Use another account</a><a class="way" href="${esc(link("/documents", session))}">Your documents</a></p>
<p id="ask-note" role="status" data-asked="${esc(doc.owner)} sees your request on their documents list.">${asked ? `${esc(doc.owner)} sees your request on their documents list.` : ""}${inlineScript("ask-access")}`,
    403
  );

/** A page's address under its document's, as the address bar has it. */
const suffix = (canonical: string) => (canonical ? `/${canonical.split("/").map(encodeURIComponent).join("/")}` : "");

/** A document's row at /<owner>/<slug>, as Directory.locate finds it. */
type Located = Awaited<ReturnType<Platform["directory"]["locate"]>>;

/**
 * The row of the document at /<first>/<second>, asked for now: the route finds the session meanwhile, so the two
 * questions to the database don't wait for each other. Null where the view needs no row: an id (its host names
 * it), or an address with a decision kept here a moment ago.
 */
export function locating(platform: Platform, url: URL, first: string, second: string): Promise<Located> | null {
  if (first == "d" || !OWNER.test(first) || Date.now() - (keptAt.get(addressKey(url)) ?? 0) < DECISION_MS) return null;
  const row = platform.directory.locate(first, second);
  // Awaited by the view, or (a kept decision after all) by nobody.
  row.catch(() => {});
  return row;
}

/**
 * Serves a document's raw non-HTML file directly on the app origin (live session or public document access).
 * PDFs render inline with `default-src 'none'` (no sandbox, since Chromium blocks its built-in PDF viewer under sandbox);
 * all other files run inside `CSP: sandbox` with `nosniff`.
 */
async function serveRawFile(
  platform: Platform,
  request: Request,
  url: URL,
  at: { id: string; owner: string },
  wanted: string,
  session: Session | null
): Promise<HttpServerResponse.HttpServerResponse> {
  const inner = forwarded(request, url, `/doc/${wanted}`, session, session ? undefined : "files");
  const answer = await platform.docs.fetch({ id: at.id, owner: at.owner.toLowerCase() }, inner);
  if (answer.status == 404) {
    await answer.body?.cancel();
    return fromWeb(
      new Response("Not found", {
        status: 404,
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" },
      })
    );
  }
  const headers = new Headers(answer.headers);
  const isPdf = /^application\/pdf\b/i.test(headers.get("content-type") ?? "");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("Cache-Control", "private, no-cache");
  headers.set("Vary", "Cookie, Authorization, Range");
  headers.set(OWN_ACCOUNT, "1");
  if (isPdf) {
    headers.set("Content-Disposition", "inline");
    headers.set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'self'");
  } else {
    headers.set("Content-Security-Policy", "sandbox");
  }
  return fromWeb(new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers }));
}

/**
 * The viewer at /<first>/<second>[/<page>] (`first` an owner, or "d" with an id): the document's page for whoever
 * it's shared with, at its canonical address (other addresses redirect there). `located`: its row, asked for already.
 */
export const viewAddress = (session: Session, first: string, second: string, wanted: string, located: Promise<Located> | null) =>
  Effect.flatMap(ctx, ({ platform, request }) => call(() => address(platform, request, session, first, second, wanted, located)));

async function address(
  platform: Platform,
  request: Request,
  session: Session,
  first: string,
  second: string,
  wanted: string,
  located: Promise<Located> | null
): Promise<HttpServerResponse.HttpServerResponse> {
  const url = new URL(request.url);
  const key = decisionKey(url, whoKey(session));
  const reqAddr = first != "d" && OWNER.test(first) ? normAddress(`/${first}/${second}`) : null;
  let d = await keptDecision<Decision>(platform, key, reqAddr);
  let answer: ViewAnswer | null = null;
  if (!d) {
    const stampAll = allEpoch;
    const stampReqAddr = reqAddr ? (addressEpoch.get(reqAddr) ?? 0) : 0;
    // The document at the address: by id straight from its host; by slug, the directory finds it.
    let row: DocRow | null = null;
    if (first == "d") {
      if (!ID.test(second)) return nothing();
    } else {
      if (!OWNER.test(first)) return nothing();
      row = (await (located ?? platform.directory.locate(first, second)))?.doc ?? null;
      if (!row) return nothing();
    }
    const id = row?.id ?? second;
    const rowAddr = row ? normAddress(addressOf(row)) : null;
    const stamp: DecisionStamp = {
      all: stampAll,
      doc: docEpoch.get(id) ?? 0,
      reqAddr,
      reqAddrEpoch: stampReqAddr,
      rowAddr,
      rowAddrEpoch: rowAddr ? (addressEpoch.get(rowAddr) ?? 0) : 0,
    };
    answer = await platform.docs.view(id, whoOf(session), { page: wanted });
    if (!answer) return nothing();
    if (!answer.role) {
      const doc = row ?? (await platform.directory.route(id));
      if (!doc) return nothing();
      return refused(session, { id, owner: doc.owner }, (await platform.directory.requests.state(id, session.login)) != null);
    }
    const name = row ?? answer.name ?? (await platform.directory.get(id));
    if (!name) return nothing();
    // A file that isn't a page (style.css, assets/owl.png, report.pdf) is served directly on the app origin with live
    // session auth (inline with default-src 'none' for PDFs; sandboxed for all other files).
    if (answer.file == null && FILE.test(wanted)) return serveRawFile(platform, request, url, { id, owner: name.owner }, wanted, session);
    if (answer.file == null || answer.ver == null) return noPage(addressOf(name));
    d = {
      id,
      owner: name.owner,
      slug: name.slug,
      title: name.title,
      titleSet: name.titleSet,
      role: answer.role,
      ver: answer.ver,
      file: answer.file,
      canonical: answer.canonical ?? "",
      pages: row?.pages ?? null,
      head: answer.head,
      ...(row?.scratch ? { scratch: { expires: row.expires } } : {}),
    };
    if (answer.quiet) keepDecision(platform, key, d, stamp);
    // Someone else's document, opened by the person: on their list from now, if it is theirs by the share with
    // everyone (Links.seen). Not by their agent, nor by the page the server's own browser renders for it (view_page).
    if (d.owner != session.login.toLowerCase() && !session.agent && !session.view)
      platform.edge.background(platform.directory.links.seen(id, session.login));
  }
  const canonical = `${addressOf(d)}${suffix(d.canonical)}`;
  if (!samePath(url.pathname, canonical) && !samePath(url.pathname, `${canonical}/`))
    return redirect(canonical + url.search, 302, { "Cache-Control": "no-store" });
  return render(platform, request, { session, role: d.role }, d, null);
}

/**
 * The viewer for someone who isn't signed in, at /<owner>/<slug>[/<page>]: the default homepage (/_home), and a document
 * whose share link this browser opened, where a link opens signed out (link-reader.ts, reads). They view it only. Null
 * for any other: they sign in first, as before.
 */
export const viewPublic = (first: string, second: string, wanted: string, located: Promise<Located> | null) =>
  Effect.flatMap(ctx, ({ platform, request }) => call(() => publicView(platform, request, first, second, wanted, located)));

async function publicView(
  platform: Platform,
  request: Request,
  first: string,
  second: string,
  wanted: string,
  located: Promise<Located> | null
): Promise<HttpServerResponse.HttpServerResponse | null> {
  const url = new URL(request.url);
  if (first == "d" || !OWNER.test(first)) return null;
  // Kept as a signed-in person's is: a busy public document asks neither the database nor the document.
  const key = decisionKey(url, "");
  const reqAddr = normAddress(`/${first}/${second}`);
  let d = await keptDecision<Seen>(platform, key, reqAddr);
  // By its share link: asked each time, and never kept (the key is nobody's: a kept one would open for anyone).
  let byLink: Role | null = null;
  if (!d) {
    const stampAll = allEpoch;
    const stampReqAddr = addressEpoch.get(reqAddr) ?? 0;
    const row = (await (located ?? platform.directory.locate(first, second)))?.doc ?? null;
    if (!row) return null;
    // The default homepage is public.
    if (row.owner != HOME_OWNER) {
      byLink = await reads(platform, request, row.id);
      if (!byLink) return null;
    }
    const rowAddr = normAddress(addressOf(row));
    const stamp: DecisionStamp = {
      all: stampAll,
      doc: docEpoch.get(row.id) ?? 0,
      reqAddr,
      reqAddrEpoch: stampReqAddr,
      rowAddr,
      rowAddrEpoch: addressEpoch.get(rowAddr) ?? 0,
    };
    const answer = await platform.docs.view(row.id, null, { page: wanted, anyone: true });
    if (!answer) return null;
    if (answer.file == null && FILE.test(wanted))
      return serveRawFile(platform, request, url, { id: row.id, owner: row.owner }, wanted, null);
    if (answer.file == null || answer.ver == null) return null;
    d = {
      id: row.id,
      owner: row.owner,
      slug: row.slug,
      title: row.title,
      titleSet: row.titleSet,
      ver: answer.ver,
      file: answer.file,
      canonical: answer.canonical ?? "",
      head: answer.head,
    };
    if (answer.quiet && !byLink) keepDecision(platform, key, d, stamp);
  }
  const canonical = `${addressOf(d)}${suffix(d.canonical)}`;
  if (!samePath(url.pathname, canonical) && !samePath(url.pathname, `${canonical}/`))
    return redirect(canonical + url.search, 302, { "Cache-Control": "no-store" });
  return render(platform, request, NOBODY, d, byLink);
}

/**
 * Sign in to edit, or to comment: the role of the share link that someone reads by, signed out (link-reader.ts, adopt).
 * On a phone "Sign in" alone, which leaves the document's title its room (client/inline/bars.css).
 */
const signInTo = (role: Role | null, here: string) =>
  roleMay(role, "comment")
    ? `<a class="erga-sign-in-to" href="${esc(signInUrl(here))}">Sign in<span> to ${roleMay(role, "edit") ? "edit" : "comment"}</span></a>`
    : "";

/** What the editor's menu on your avatar needs to know that the document doesn't: the links it offers. */
const accountMeta = (session: Session, admin: boolean, feedback: boolean, feedbackContext: boolean) => {
  const links = {
    docs: link("/documents", session),
    settings: "#settings",
    agents: "#agents",
    ...(admin ? { admin: link("/admin", session) } : {}),
    ...(feedback ? { feedback: "#feedback" } : {}),
    // (No link: the agent's panel sends the editor's context for a feedback with each message, client/agent/person-agent.ts.)
    ...(feedback && feedbackContext ? { feedbackContext: true } : {}),
    signOut: "/auth/logout",
  };
  return `<meta name="erga-account" content="${esc(JSON.stringify(links))}">`;
};

/** A short digest of text, for the page's ETag. */
async function digestOf(text: string): Promise<string> {
  return Base64Url.encode((await sha256(text)).slice(0, 16));
}

/**
 * The page: the band, the controls, the document's page in its frame on its pages origin (with the token that opens its
 * files there: an editor's says so, and its pages come with what the editor needs). For whoever may edit, what the
 * editor needs too (the document's host, the account's links); opened with ?edit, the editor from the first response.
 */
async function render(
  platform: Platform,
  request: Request,
  /** Who is signed in, with their role on the document; or nobody, who has none (`byLink` is for the sign-in's offer). */
  who: { session: Session; role: Role | null } | typeof NOBODY,
  d: Seen,
  byLink: Role | null
): Promise<HttpServerResponse.HttpServerResponse> {
  const url = new URL(request.url);
  const dir = platform.directory;
  const { session, role } = who;
  const canEdit = !!session && !session.agent && roleMay(role, "edit");
  const editing = canEdit && url.searchParams.has("edit");
  // Someone who may comment and not edit: the comments alone, on the page (client/viewer/comment.ts).
  const canComment = !canEdit && !!session && !session.agent && roleMay(role, "comment");
  // Send feedback, in the menu on the avatar: while the setting is on.
  const gated = platform.signIn?.mode == "gate";
  const [admin, feedback, feedbackContext, repo, embedded, handle] = session
    ? await Promise.all([
        dir.users.isAdmin(whoOf(session)),
        dir.config.get("feedback"),
        dir.config.get("feedback_context"),
        gated ? dir.deploys.repo().catch(() => null) : Promise.resolve(null),
        dir.config.get("embedded_agent"),
        dir.config.get("agent_service_handle"),
      ])
    : [false, false, false, null, null, null];
  const slug = repo ? githubRepo(repo) : null;
  const accountExtra = {
    pastedTokens: pastedTokensOn(platform),
    ...(slug ? { bridgeInstall: bridgeInstallUrl(url.origin, slug) } : {}),
  };
  const address = addressOf(d);
  const origin = pagesOrigin(d.owner, d.id, url, platform);
  const files = `${origin}${address}/`;
  // Favicons go through same-origin /d/<id>/doc/ when signed in (public docs use their pass-free public path).
  const iconFiles = session ? `/d/${d.id}/doc/` : `${address}/`;
  const imageFiles = `${url.origin}${address}/`;
  const clone = link(`/new?from=${d.id}`, session);
  const here = pageAddress(d.file) ? `${address}/${pageAddress(d.file).split("/").map(encodeURIComponent).join("/")}` : address;
  // Where the pencil is, for a share link's reader who isn't signed in: what signing in gives, if more than reading.
  const edit = canEdit ? editButton(withEdit(link(here, session)), false) : signInTo(byLink, url.pathname + url.search);
  // Everyone signed in who may open it has their agent here.
  const agent = hasAgent(session) && roleMay(role, "open");
  // Someone signed out: the page's token, for its model where the owner lets all viewers call it (agents/page-llm.ts).
  // Made at the start of a half hour, so the page, and its ETag, stay the same for a while. None for a share link's
  // reader: the Document LLM API is for people who signed in, and for a public document's visitors.
  const llmToken = session || byLink ? "" : await pageToken(platform.secret, d.id, Math.floor(Date.now() / HALF_HOUR) * HALF_HOUR);
  const meta =
    `<meta name="erga-address" content="${esc(address)}"><meta name="erga-page" content="${esc(d.file)}"><meta name="erga-pages" content="${esc(files)}">` +
    (session && !session.agent && !session.view ? `<meta name="erga-person" content="${esc(session.login.toLowerCase())}">` : "") +
    (embedded === "quartermaster" && handle ? `<meta name="erga-agent-handle" content="${esc(handle)}">` : "") +
    (llmToken ? `<meta name="erga-llm-token" content="${esc(llmToken)}">` : "") +
    (canEdit ? `<meta name="erga-base" content="/d/${d.id}">${accountMeta(session!, admin, feedback, feedbackContext)}` : "");
  const shell = viewerPage({
    title: d.title,
    titleSet: d.titleSet,
    head: d.head ?? {},
    file: d.file,
    iconFiles,
    imageFiles,
    docId: d.id,
    pages: origin,
    meta,
    session,
    editable: canEdit,
    agent,
    editing,
    clone,
    edit,
    corner: accountHtml(accountOf(session, admin, feedback, accountExtra), url.pathname + url.search),
    // The page follows each change while it's open: for someone signed in in their browser, who may open its room. Not
    // the server's browser (view_page: Session.view): its page stays as it loaded, while the picture is taken.
    ...(session && !session.agent && !session.view ? { live: d.ver } : {}),
    ...(session && !session.agent ? { tree: { address } } : {}),
    ...(canComment && session
      ? {
          commenter: {
            user: session.login,
            name: session.name,
            color: colorFor(session.login),
            ...(session.avatar ? { avatar: session.avatar } : {}),
          },
        }
      : {}),
    // A scratch document, for its owner: Save, with how long an unsaved one stays (the setting; none if this one stays).
    ...(canEdit && role == "owner" && d.scratch
      ? { scratch: { hours: d.scratch.expires == null ? null : await platform.directory.config.get("delete_docs_after_hours") } }
      : {}),
  });
  const before = shell.before,
    after = shell.after;
  const build = await pageBuild(before + after);
  const headers: Record<string, string> = {
    "Cache-Control": "private, no-cache",
    "Referrer-Policy": "no-referrer",
    [BUILD_HEADER]: build,
    [OWN_ACCOUNT]: "1",
    Vary: "Cookie",
    // The page's origin, connected to as early as can be (an early hint, where the edge sends them).
    Link: `<${origin}>; rel=preconnect`,
  };
  const empty = (status: number) =>
    HttpServerResponse.empty({ status, headers: { "Content-Type": "text/html; charset=utf-8", ...headers } });
  // live.js asking whether the page's code changed: the build alone.
  if (request.headers.get(CHECK_HEADER) == "build") return empty(204);
  // A view of the document, in the day's counts (server/directory/activity.ts), after the answer; never a prefetch.
  if (request.method == "GET" && !request.headers.get("sec-purpose")?.includes("prefetch"))
    platform.edge.background(
      dir.activity.add(session?.login ?? null, { view: 1 }).catch((e) => console.log(`couldn't count a view: ${e}`))
    );
  // (data-for: the address this page is made for. A tab can hold it at another: the pencil's, and the browser's copy
  // of before the pencil, client/inline/offline-sw.ts.)
  const live = `<meta name="erga-build" content="${build}" data-for="${esc(url.pathname + url.search)}">${scriptTag("live.js")}`;
  const body = before + after + live + "\n</body>\n</html>";
  const etag = `"${await digestOf(body)}"`;
  headers.ETag = etag;
  if (
    request.headers
      .get("if-none-match")
      ?.split(",")
      .some((t) => t.trim().replace(/^W\//, "") == etag)
  )
    return empty(304);
  return request.method == "HEAD" ? empty(200) : html(body, 200, headers);
}
