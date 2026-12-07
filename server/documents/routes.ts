// The app for documents (server/app.ts hands it every document address,
// on a deployed instance and in local development alike). It's written against web
// Requests and Responses, and the Worker supplies the rest (`Platform`):
// who's signed in, the templates, the directory of documents (server/directory/,
// in D1) and the documents themselves (Durable Objects).
//
//   /new                       a blank document for you, in the editor (signs you in first); /new?template=<id> one from
//                              a template; /new?from=<id> a copy of a document you may open (the viewer's Clone)
//   /documents                      your documents, latest edit first (archive, delete and share are operations: POST /api/tools/<name>)
//   /documents/archived             the documents you archived, the same rows (unarchive is an operation too)
//   /documents/scratch              your scratch documents that still exist, the same rows (save is an operation too)
//   /admin                     the server's analytics, settings and users, for admins (each change an operation: POST /api/tools/<name>)
//   /<owner>/<slug>            the viewer on that document (for those it's shared with; for people not signed in, a
//                              document shared with anyone with the link while the server lets people share publicly): its canonical address;
//                              Clone, and Edit for those who may edit it
//   /<owner>/<slug>?edit       the editor on it, under Documents (its breadcrumbs): the same page, which
//                              goes into the editor (the pencil goes there and back without a reload)
//   /_home[/<page>]            the default homepage (nobody's: document/model/names.ts), as /<owner>/<slug>[/<page>] above
//   /<owner>/<slug>/<page>     another of its pages (document/model/pages.ts: blog is blog.html, else blog/index.html), ?edit
//                              for its editor; never with a slash added at the end
//   /<owner>/<id>, /<owner>/<old slug>, /d/<id> (and pages under them)
//                              redirect there
//   /d/<id>/<rest>             the document's own host: /api/..., /doc/..., the sockets; the
//                              editor uses this address, which never changes. Under any of the
//                              addresses above it works too (older tabs and share links use them).
//
// The routes with a function here are ROUTES, below; the rest of a document's address is its host's (contracts/http/document.ts).
//
// Who may open, edit, rename, delete or share a document is the directory's
// rule (`Directory.decide`, from the document's permissions). For a request to
// a document, its host applies it, on the copy of its permissions it keeps
// (document/life/document.ts, authorize): the app says only who's asking
// (x-erga-who), and asks the database nothing. The viewer's page asks the host
// once for everything (view.ts).
//
// The server's API for agents (/api/..., /mcp, /llms.txt) and /tokens are
// server/api.ts's.
//
// Anywhere, an agent's token (server/identity/grants.ts) signs in as the person
// it stands for, as their agent (Session.agent), with that person's permissions.
//
// Signing in, the editor's own files and the WebSockets stay with the
// Worker.

import * as Effect from "effect/Effect";
import { adminRoutes, isAdminPath } from "../admin/index.ts";
import { ID, type ListView, OWNER, roleMay, type Route, type Who } from "../directory/index.ts";
import { type Platform, type Session, whoOf } from "../platform.ts";
import { addressOf, HOME_OWNER, HOME_SLUG } from "../../document/model/names.ts";
import { NO_WAIT } from "../../document/api/waits.ts";
import { handOff } from "../identity/index.ts";
import { newDoc, scratchDoc } from "./make.ts";
import { BOOT_TTL, isSharedPagesHost, pagesHost, pagesOrigin, pagesRoutes, pagesToken } from "./pages-origin.ts";
import { editKey, type KeyPerson, keyWho, readEditKey } from "./edit-key.ts";
import { locating, viewAddress, viewPublic } from "./view.ts";
import { documentsPage, notFound, OWN_ACCOUNT, page, signInFirst } from "../pages/index.ts";
import { call, ctx, fromWeb, html, plainJson, text, type Route as HttpRoute } from "../http.ts";
import { DOC_HEADERS, routeAt, routeFor, SECRET, type RouteRow } from "../../contracts/http/index.ts";

/** The app's answer to a request, for any path (a page saying so when there's nothing there). */
export const documentRoutes: HttpRoute = Effect.gen(function* () {
  const { request, url, platform } = yield* ctx;
  const path = url.pathname;
  // A document's pages origin: its files; and its page's own socket and start, with an edit key (below).
  const pages = pagesHost(url, platform);
  if (pages && !(KEYED_PATH.test(path) && url.searchParams.has("key"))) return yield* pagesRoutes(pages);
  const sharedPages = !pages && isSharedPagesHost(url, platform);
  if (sharedPages && !(KEYED_PATH.test(path) && url.searchParams.has("key"))) {
    const home = /^\/_home(\/.*)$/.exec(path);
    const m = home ? null : /^\/([^/]+)\/([^/]+)(\/.*)$/.exec(path);
    const doc = home
      ? yield* call(() => documentRoute(platform, HOME_OWNER, HOME_SLUG))
      : m
        ? yield* call(() => documentRoute(platform, m[1], m[2]))
        : null;
    return doc ? yield* pagesRoutes({ ...doc, shared: true }) : text("Not found", 404, { "Cache-Control": "private, no-store" });
  }
  const list = routeAt(PAGES, path);
  if (list) {
    const allowsPost = list.path == "/new" || list.path == "/scratch";
    if (request.method != "GET" && request.method != "HEAD" && !(allowsPost && request.method == "POST"))
      return text("Method not allowed", 405, { Allow: allowsPost ? "GET, HEAD, POST" : "GET, HEAD" });
    return yield* list.run;
  }
  if (isAdminPath(path)) return yield* adminRoutes;

  // The default homepage's address, /_home[/<page>], is its row's /<HOME_OWNER>/<HOME_SLUG> (document/model/names.ts).
  const home = /^\/_home(\/.*)?$/.exec(path);
  const routed = home ? `/${HOME_OWNER}/${HOME_SLUG}${home[1] ?? ""}` : path;
  const [, first, second, rest] = /^\/([^/]+)\/([^/]+)(\/.*)?$/.exec(routed) ?? [];
  const nothing = () => page("Not found", 'There\'s no document here. <a href="/">Back to the start</a>.', 404);
  if (!first || (first != "d" && !OWNER.test(first))) return notFound();
  // A document's page: its row is asked for while the session is found (view.ts, locating).
  const viewing = !/^\/(api|doc)(\/|$)/.test(rest ?? "");
  const located = viewing ? locating(platform, url, first, second) : null;
  const session = yield* call(() => platform.sessionOf(request));

  // A document's address is the document: /<owner>/<slug>, and /<page> after it for its other pages. Its editor
  // is the same page with ?edit. Sign in first, then the page, at its canonical address.
  // /api/... and /doc/... under it are the document's host (so no page or folder at its top may be called api or doc).
  if (viewing) {
    // Not signed in: a document shared publicly opens for them, to view (Directory.isPublic); any other, sign in first.
    if (!session)
      return (
        (yield* viewPublic(first, second, (rest ?? "").replace(/^\/+|\/+$/g, ""), located)) ?? signInFirst(path + url.search, "document")
      );
    if (first == "d" && !ID.test(second)) return nothing();
    return yield* viewAddress(session, first, second, (rest ?? "").replace(/^\/+|\/+$/g, ""), located);
  }
  // By id (the editor's address), the document's host is asked straight away: it says whether there's such a document.
  const route =
    first == "d" ? (ID.test(second) ? { id: second, owner: "" } : null) : yield* call(() => documentRoute(platform, first, second));
  if (!route) return text("No such document", 404);
  // A document's operations are the server's one API's (POST /api/tools/<name>, with "document"): the document's own
  // route for them is the server's to call (forwardedAs), never reached from outside; so is an agent's "turn done".
  if (/^\/api\/(operations|tools|turn-done)(\/|$)/.test(rest))
    return plainJson(
      {
        ok: false,
        error: `A document's tools are at POST ${url.origin}/api/tools/<name>, with the document as "document". Or use the MCP server: ${url.origin}/mcp`,
      },
      404
    );
  // From the document's own page, on its pages origin (which has no cookies), with an edit key (edit-key.ts): its socket
  // and its start. As the person the key names, never as a cookie that came with it; the document decides what they
  // may do. (The files dropped on the page go from the viewer, with the person's session: client/shell/uploads.ts.)
  // Only on that origin: a document's page calls no other, so the gate in front checks one cookie for each origin.
  // (The Origin check stops what always names its Origin: a socket's first request, and another site's script that
  // asks to read the answer (CORS). A page's own GET names none, and neither does another site's plain GET (a link, a
  // frame, an image, a request with no CORS): there the key alone is the proof, and no other site has one.)
  const key = url.searchParams.get("key");
  if (key != null && keyed(request, rest)) {
    const doc = yield* call(() => platform.directory.route(route.id));
    const origin = doc ? pagesOrigin(doc.owner, doc.id, url, platform) : "";
    const from = request.headers.get("origin");
    if (!doc || url.origin != origin || (from != null && from != origin)) return text("Not from this document's page", 403);
    const person = yield* call(() => readEditKey(platform.secret, key, doc.owner, doc.id));
    if (!person) return text("This key has expired: reload the page.", 403);
    const headers = new Headers(request.headers);
    headers.delete("cookie");
    const inner = new URL(url);
    inner.searchParams.delete("key");
    const answer = yield* call(() =>
      platform.docs.fetch(
        route,
        forwardedAs(
          new Request(inner, { method: request.method, headers, body: request.body }),
          inner,
          rest,
          person,
          keyWho(person, doc.id)
        )
      )
    );
    return fromWeb(answer);
  }
  // A pages origin has nothing else of the document's host: its files, and those two.
  if (pages || sharedPages) return text("Not found", 404, { "Cache-Control": "private, no-store" });
  // The bytes of a file that an agent's write waits for (document/api/uploads.ts, arrive): from its shell, which has no
  // session. The document takes them only where a write named their sha-256 and size, as the person who wrote; so
  // nobody is forwarded, whoever asks. A document there is, before its host is asked.
  if (request.method == "PUT" && AWAITED.test(rest)) {
    if (!(yield* call(() => platform.directory.route(route.id))))
      return plainJson({ ok: false, error: NO_WAIT }, 404, { "Cache-Control": "no-store" });
    return fromWeb(yield* call(() => platform.docs.fetch(route, forwardedAs(request, url, rest, null, null))));
  }
  if (!session) {
    if (request.method == "POST" && rest == "/api/pass") {
      if (request.headers.get("origin") != url.origin) return text("Not allowed", 403);
      const doc = yield* call(() => platform.directory.get(route.id));
      if (!doc || (doc.owner != HOME_OWNER && !(yield* call(() => platform.directory.isPublic(route.id)))))
        return text("Sign in first", 401);
      const answer = yield* call(() => platform.docs.view(route.id, null, { page: "", anyone: true }));
      if (!answer) return text("Sign in first", 401);
      const now = Date.now();
      const pass = yield* call(() =>
        pagesToken(platform.secret, doc.owner, route.id, url.origin, addressOf(doc), now, { shares: answer.shares })
      );
      return plainJson({ pass, expires: now + BOOT_TTL * 1000 }, 200, { "Cache-Control": "no-store" });
    }
    return text("Sign in first", 401);
  }
  const own = routeFor(ROUTES, request.method, `/d/${route.id}${rest}`);
  if (own) return yield* own.route.run({ request, url, platform, session, id: route.id });
  // The document's sockets (its room, its events) are opened by this site's own pages: a page of another origin, even
  // of this site (another subdomain, which the session cookie reaches), may not open one as whoever's signed in.
  const origin = request.headers.get("origin");
  if (request.headers.get("upgrade")?.toLowerCase() == "websocket" && origin && origin != url.origin)
    return text("Not from this site", 403);
  // Who's asking: the document decides what they may do (document/life/document.ts, authorize), and refuses the rest.
  const answer = yield* call(() => platform.docs.fetch(route, forwarded(request, url, rest, session)));
  if (answer.status == 101) return fromWeb(answer);
  // A document's files (an HTML page, an SVG) are its authors' code. Here, on this site's own origin, they run in a
  // sandbox of their own (an opaque origin, no scripts): opened at this address, a page's script would otherwise act as
  // whoever opened it, with their session. Pages run on their pages origin (pagesRoutes), never here.
  const headers = new Headers(answer.headers);
  headers.set("Content-Security-Policy", "sandbox");
  headers.set("X-Content-Type-Options", "nosniff");
  if (!/\bprivate\b|\bno-store\b/i.test(headers.get("cache-control") ?? "")) headers.set("Cache-Control", "private, no-cache");
  // A document's own files are its own: nothing of the site's goes into them.
  if (/^text\/html\b/i.test(answer.headers.get("content-type") ?? "")) headers.set(OWN_ACCOUNT, "1");
  return fromWeb(new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers }));
});

/** /documents: the signed-in person's documents, most recently edited first; /documents/archived, /documents/scratch: those lists of theirs. */
const listDocuments = (view: ListView) =>
  Effect.gen(function* () {
    const { request, url, platform } = yield* ctx;
    const session = yield* call(() => platform.sessionOf(request));
    if (!session) return signInFirst(url.pathname);
    if (session.onlyDoc != null) return page("One document only", "This token is for one document: it can't list others.", 403);
    const [docs, hours, asks] = yield* call(() =>
      Promise.all([
        platform.docs.list(session.login, { view }),
        platform.directory.config.get("delete_docs_after_hours"),
        view == "documents" ? platform.directory.requests.waiting(session.login) : [],
      ])
    );
    // The browser keeps the list for Back, for this person only: it shows at once, and follows what changed since (its
    // rows are live: server/news/). Any other visit asks the server again.
    return html(documentsPage(session, docs, Date.now(), hours, view, asks, handOff(platform, url)?.warm), 200, {
      "Cache-Control": "private, no-cache",
      Vary: "Cookie",
    });
  });

/** The pages of the documents list, and a new document. (Each function answers any method.) */
export const PAGES: readonly RouteRow<HttpRoute>[] = [
  // Latest edit first (archive, delete and share are operations: POST /api/tools/<name>).
  {
    method: "GET",
    path: "/documents",
    run: listDocuments("documents"),
    action: "Read your documents (Documents)",
    domain: "document",
    tool: "list_documents",
  },
  {
    method: "GET",
    path: "/documents/archived",
    run: listDocuments("archived"),
    action: "Read your archived documents (Archived)",
    domain: "document",
    tool: "list_documents",
  },
  {
    method: "GET",
    path: "/documents/scratch",
    run: listDocuments("scratch"),
    action: "Read your scratch documents (Scratch)",
    domain: "document",
    tool: "list_documents",
  },
  // In the editor (signs you in first); ?template=<id> one from a template; ?from=<id> a copy of a document,
  // ?from=<id> of another you may open (the viewer's Clone).
  {
    method: "GET",
    path: "/new",
    run: newDoc,
    action: "Make a document: blank, from a template, or a copy (Documents, New; the viewer's Clone)",
    domain: "document",
    tool: "create_document",
  },
  {
    method: "GET",
    path: "/scratch",
    run: scratchDoc,
    action: "Make a scratch document: off the list, deleted after delete_docs_after_hours (Documents, + Scratch)",
    domain: "document",
    tool: "create_document",
  },
];

/** Someone signed in, who asks for a document by its id. */
interface Asked {
  readonly request: Request;
  readonly url: URL;
  readonly platform: Platform;
  readonly session: Session;
  readonly id: string;
}

/** The document, for someone who may open it; else null. */
const openable = ({ platform, session, id }: Asked) =>
  call(async () => {
    const doc = await platform.directory.route(id);
    return doc && (await platform.directory.access(whoOf(session), doc)) ? doc : null;
  });

/** What the app answers under a document's address itself; the document's host answers the rest. */
export const ROUTES: readonly RouteRow<(a: Asked) => HttpRoute>[] = [
  {
    method: "POST",
    path: "/d/<id>/api/key",
    // An edit key for the document's page (edit-key.ts): with it, the page opens the document's socket and puts dropped
    // files into its files, from the pages origin, as the person it names. For whoever may open the document, asked by
    // this site's own page.
    run: (a) =>
      Effect.gen(function* () {
        const { request, url, platform, session } = a;
        const origin = request.headers.get("origin");
        if (session.agent || origin != url.origin) return text("Not allowed", 403);
        const doc = yield* openable(a);
        if (!doc) return text("Not allowed", 403);
        const who = whoOf(session);
        const person = {
          login: session.login,
          name: session.name,
          ...(session.avatar ? { avatar: session.avatar } : {}),
          ...(who.admin ? { admin: true } : {}),
          // The server's browser (Session.view): its key is an agent's too.
          ...(who.via ? { via: who.via } : {}),
        };
        return plainJson(yield* call(() => editKey(platform.secret, doc.owner, doc.id, person)), 200, { "Cache-Control": "no-store" });
      }),
    action: "The edit key the page's editor opens its socket with, on the pages origin (editor)",
    domain: "document",
    exempt: `${SECRET}: a key that opens the document as the person, which only their own viewer holds`,
  },
  {
    method: "POST",
    path: "/d/<id>/api/pass",
    // A fresh 60-second frame bootstrap pass for the viewer (pages-origin.ts): lets an open viewer refresh its frame
    // cookie or pass-relay service worker without reloading the tab (after >1 h, background resume, or dropped cookies).
    run: (a) =>
      Effect.gen(function* () {
        const { request, url, platform, session, id } = a;
        if (session.agent || request.headers.get("origin") != url.origin) return text("Not allowed", 403);
        const answer = yield* call(() => platform.docs.view(id, whoOf(session), { page: "" }));
        if (!answer?.role) return text("Not allowed", 403);
        const doc = answer.name ?? (yield* call(() => platform.directory.get(id)));
        if (!doc) return text("No such document", 404);
        const canEdit = roleMay(answer.role, "edit");
        const canComment = !canEdit && roleMay(answer.role, "comment");
        const now = Date.now();
        const pass = yield* call(() =>
          pagesToken(platform.secret, doc.owner, id, url.origin, addressOf(doc), now, {
            ...(canEdit || canComment ? { edit: true } : {}),
            shares: answer.shares,
            login: session.login,
          })
        );
        return plainJson({ pass, expires: now + BOOT_TTL * 1000 }, 200, { "Cache-Control": "no-store" });
      }),
    action: "A fresh bootstrap pass for the viewer's document frame on its pages origin",
    domain: "document",
    exempt: `${SECRET}: a frame pass that opens this document on its pages origin, which only its viewer holds`,
  },
];

/**
 * What an edit key opens, from the document's page: its socket, and the room's text in one answer (the editor starts
 * from it while the socket connects).
 */
const keyed = (request: Request, rest: string) =>
  (rest == "/api/room" && request.headers.get("upgrade")?.toLowerCase() == "websocket") ||
  (rest == "/api/start" && request.method == "GET");

/** The same, as a path of the document's pages origin: /d/<id>/api/room and /d/<id>/api/start, as on the app's. */
const KEYED_PATH = /^\/d\/[^/]+\/api\/(room|start)$/;

/** Whether a request to a pages origin is a comment op of the document's page, with its edit key (keyedOp). */
export const isKeyedOp = (url: URL) => KEYED_OPS.test(url.pathname) && url.searchParams.has("key");

/** PUT <document>/api/blobs/<sha-256>: the bytes of a file that a write waits for. */
const AWAITED = /^\/api\/blobs\/[0-9a-f]{64}$/;

/** The comment ops a document's page calls with its edit key (server/api.ts): POST /api/tools/<op>?doc=<id>&key=<key>. */
const KEYED_OPS = /^\/api\/tools\/(comment|comments)$/;

/**
 * A comment op from a document's page, on its pages origin (no cookie there): the document, the person its edit key
 * names and who they are to it (null when the key is bad or old), and the page's origin, the only one it may come
 * from. Null for any other request.
 */
export async function keyedOp(
  platform: Platform,
  url: URL
): Promise<{ doc: Route; person: KeyPerson | null; who: Who | null; origin: string } | null> {
  const id = url.searchParams.get("doc"),
    key = url.searchParams.get("key");
  if (!KEYED_OPS.test(url.pathname) || !id || !ID.test(id) || key == null) return null;
  const doc = await platform.directory.route(id);
  if (!doc) return null;
  const person = await readEditKey(platform.secret, key, doc.owner, doc.id);
  return { doc, person, who: person && keyWho(person, doc.id), origin: pagesOrigin(doc.owner, doc.id, url, platform) };
}

/** The pages documentRoutes answers by name, whatever the Erga domain's published site has. */
const ERGA_PAGES = /^\/(new|scratch|documents|admin|_home|d)(\/|$)/;

/**
 * Whether an address is Erga's, not the published site's (Erga's paths win, server/sites/addresses.ts): one of the pages
 * above, or a document's address that has a document. `notFound`: what documentRoutes says of it is "There's nothing
 * here", which the site's own 404 page may say instead.
 */
export function ergaAddress(
  platform: Pick<Platform, "directory">,
  path: string
): { named: boolean; notFound: boolean; taken: () => Promise<boolean> } {
  const [, first, second] = /^\/([^/]+)\/([^/]+)/.exec(path) ?? [];
  const document = !!first && (first == "d" || OWNER.test(first));
  return {
    named: ERGA_PAGES.test(path),
    notFound: !document,
    taken: async () => document && !!(await documentRoute(platform, first, second)),
  };
}

/**
 * How to reach the document at /<first>/<second>, for the requests under
 * it. By id it's remembered (an id is never another of the owner's slugs,
 * server/directory/), so a document's many subrequests rarely ask the database.
 */
export async function documentRoute(platform: Pick<Platform, "directory">, first: string, second: string): Promise<Route | null> {
  if (first == "d") return ID.test(second) ? platform.directory.route(second) : null;
  if (!OWNER.test(first)) return null;
  const owner = first.toLowerCase();
  if (ID.test(second)) {
    const byId = await platform.directory.route(second);
    if (byId?.owner == owner) return byId;
  }
  const found = await platform.directory.locate(owner, second);
  return found && { id: found.doc.id, owner: found.doc.owner };
}

// ---------------------------------------------------------------- pages

// A document's page never runs as this site: its scripts, whoever wrote
// them, can't act as the person viewing it. It runs on an origin of its own,
// <id>-<owner>.<pages domain> (or <id>-<owner>.localhost:<port> on this
// machine), for readers and editors alike, in the viewer's one frame
// (view.ts), and the page editor reaches into it there (see page-runtime/room/frame.ts).
// That origin has no cookies. It serves the document's files under a token,
// signed here, that opens this one document for a week; the viewer's page
// hands it out to whoever may open the document.

/**
 * A request for the document's host: the path inside the document, who's asking (x-erga-who: the document decides what they
 * may do), and whether it's an agent with a token; never what the browser
 * claimed: those headers are replaced. `checked`: a file read with a key the
 * app checked itself (the document's pages origin),
 * for nobody in particular.
 */
export function forwarded(request: Request, url: URL, rest: string, session: Session | null, checked?: "files"): Request {
  const person = session && {
    login: session.login,
    name: session.name,
    ...(session.avatar ? { avatar: session.avatar } : {}),
  };
  return forwardedAs(request, url, rest, person, session && whoOf(session), checked);
}

/**
 * The same, for a caller the server itself vouches for: a person (and their picture), and who they are
 * (Who: how they act, `via`, when through one of their agents: an agent token's, or the editor's or admin's agent
 * reaching another document): the document names its participant by the two. Only a request from the server itself
 * runs one of the document's operations there (/api/operations/<name>: agents/tools.ts, runInDocument).
 */
export function forwardedAs(
  request: Request,
  url: URL,
  rest: string,
  person: { login: string; name: string; avatar?: string } | null,
  who: Who | null,
  checked?: "files"
): Request {
  const inner = new URL(rest + url.search, url.origin);
  const headers = new Headers(request.headers);
  for (const h of [...Object.values(DOC_HEADERS), "authorization"]) headers.delete(h);
  if (person)
    headers.set(
      DOC_HEADERS.person,
      ascii(JSON.stringify({ id: person.login.toLowerCase(), name: person.name, ...(person.avatar ? { avatar: person.avatar } : {}) }))
    );
  if (who) headers.set(DOC_HEADERS.who, ascii(JSON.stringify(who)));
  if (checked) headers.set(DOC_HEADERS.checked, checked);
  // An agent's request says so, with how the person acts through it (JSON: a header is ASCII).
  if (who?.via) {
    headers.set(DOC_HEADERS.via, ascii(JSON.stringify(who.via)));
  }
  return new Request(inner, { method: request.method, headers, body: request.body, redirect: "manual" });
}

/** JSON as a header holds it: ASCII, the rest escaped. */
const ascii = (json: string) => json.replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
