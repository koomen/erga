// The app for documents (server/app.ts hands it every document address,
// on a deployed instance and in local development alike). It's written against web
// Requests and Responses, and the Worker supplies the rest (`Platform`):
// who's signed in, the templates, the directory of documents (server/directory/,
// in D1) and the documents themselves (Durable Objects).
//
//   /new                       a blank document for you, in the editor (signs you in first); /new?template=<id> one from
//                              a template; /new?from=<id> a copy of a document you may open (the bars' Clone)
//   /documents                      your documents, latest edit first (archive, delete and share are operations: POST /api/tools/<name>)
//   /documents/archived             the documents you archived, the same rows (unarchive is an operation too)
//   /documents/scratch              your scratch documents that still exist, the same rows (save is an operation too)
//   /admin                     the server's analytics, settings and users, for admins (each change an operation: POST /api/tools/<name>)
//   /<owner>/<slug>            the viewer on that document (for those it's shared with; for people not signed in, the
//                              default homepage, and a document by its share link where the admins let one open so): its canonical address;
//                              Clone, and Edit for those who may edit it
//   /<owner>/<slug>?edit       the editor on it: the same page, which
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

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { adminRoutes, isAdminPath } from "../admin/index.ts";
import { ID, type ListView, OWNER, type Route, type Who } from "../directory/index.ts";
import { type Platform, type Session, whoOf } from "../platform.ts";
import { HOME_OWNER, HOME_SLUG } from "../../document/model/names.ts";
import { NO_WAIT } from "../../document/api/waits.ts";
import { newDoc, scratchDoc } from "./make.ts";
import { adopt, mayTry, openSignedOut, without } from "./link-reader.ts";
import { loadingFile, serveParentFetchFile } from "./pages-origin.ts";
import { serveExportZip } from "./export-zip.ts";
import { serveExportPdf } from "./export-pdf.ts";
import { locating, viewAddress, viewPublic } from "./view.ts";
import { documentsPage, facesOf, inlineScript, notFound, OWN_ACCOUNT, page, signInFirst } from "../pages/index.ts";
import { call, ctx, fromWeb, html, plainJson, text, type Route as HttpRoute } from "../http.ts";
import { DOC_HEADERS, routeAt, routeFor, type RouteRow } from "../../contracts/http/index.ts";

/**
 * The app's answer to a request, for any path (a page saying so when there's nothing there). A browser that opened
 * share links signed out, now signed in: its account holds them from its first page on, and their cookies go
 * (link-reader.ts, adopt).
 */
export const documentRoutes: HttpRoute = Effect.gen(function* () {
  const { request, url, platform } = yield* ctx;
  const held = request.method == "GET" ? yield* call(() => adopt(platform, request)) : [];
  return without(yield* answered, url, held);
});

const answered: HttpRoute = Effect.gen(function* () {
  const { request, url, platform } = yield* ctx;
  const path = url.pathname;
  const list = routeAt(PAGES, path);
  if (list) {
    const allowsPost = list.path == "/new" || list.path == "/scratch" || list.path == "/s/";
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
  // A document's page or parent-fetch file: its row is asked for while the session is found (view.ts, pages-origin.ts).
  const pfFile = first == "d" && /^\/files(\/|$)/.test(rest ?? "");
  const exportZip = first == "d" && rest == "/export.zip";
  const exportPdf = first == "d" && rest == "/export.pdf";
  const viewing = !(/^\/(api|doc)(\/|$)/.test(rest ?? "") || pfFile || exportZip || exportPdf);
  const located = viewing ? locating(platform, url, first, second) : null;
  const loaded =
    pfFile && (request.method == "GET" || request.method == "HEAD") && request.headers.get("x-erga-parent-fetch") == "1"
      ? loadingFile(platform, second)
      : null;
  const session = yield* call(() => platform.sessionOf(request));

  // A document's address is the document: /<owner>/<slug>, and /<page> after it for its other pages. Its editor
  // is the same page with ?edit. Sign in first, then the page, at its canonical address.
  // /api/... and /doc/... under it are the document's host (so no page or folder at its top may be called api or doc).
  if (viewing) {
    // Not signed in: the default homepage, or a document by its share link, opens to view (viewPublic); any other, sign in first.
    if (!session)
      return (
        (yield* viewPublic(first, second, (rest ?? "").replace(/^\/+|\/+$/g, ""), located)) ?? signInFirst(path + url.search, url.origin)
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
  // The bytes of a file that an agent's write waits for (document/api/uploads.ts, arrive): from its shell, which has no
  // session. The document takes them only where a write named their sha-256 and size, as the person who wrote; so
  // nobody is forwarded, whoever asks. A document there is, before its host is asked.
  if (request.method == "PUT" && AWAITED.test(rest)) {
    if (!(yield* call(() => platform.directory.route(route.id))))
      return plainJson({ ok: false, error: NO_WAIT }, 404, { "Cache-Control": "no-store" });
    return fromWeb(yield* call(() => platform.docs.fetch(route, forwardedAs(request, url, rest, null, null))));
  }
  // Parent-fetch & in-process render document files endpoint (GET|HEAD /d/<id>/files/<path>): runs on the app origin
  // with first-party session auth (or public doc access).
  if (pfFile) {
    const relPath = (rest ?? "").slice("/files".length) || "/";
    return fromWeb(yield* call(() => serveParentFetchFile(request, url, route.id, relPath, session, platform, loaded)));
  }
  // Self-contained offline ZIP and server-rendered PDF downloads: same read access as parent-fetch (signed-in readers, /_home, share links).
  if (exportZip) return fromWeb(yield* call(() => serveExportZip(request, url, route.id, session, platform)));
  if (exportPdf) return fromWeb(yield* call(() => serveExportPdf(request, url, route.id, session, platform)));
  if (!session) return text("Sign in first", 401);
  const own = routeFor(ROUTES, request.method, `/d/${route.id}${rest}`);
  if (own) return yield* own.route.run({ request, url, platform, session, id: route.id });
  // The document's sockets (its room, its events) are opened by this site's own pages: a page of another origin, even
  // of this site (another subdomain, which the session cookie reaches), may not open one as whoever's signed in.
  const origin = request.headers.get("origin");
  if (request.headers.get("upgrade")?.toLowerCase() == "websocket" && origin && origin != url.origin)
    return text("Not from this site", 403);
  // Who's asking: the document decides what they may do (document/life/document.ts, authorize), and refuses the rest.
  const answer = yield* call(() => platform.docs.fetch(route, forwarded(request, url, rest, session)));
  if (answer.status == 101) {
    if (rest.startsWith("/api/room")) {
      const login = session.login.toLowerCase();
      yield* call(
        () =>
          platform
            .personAgent?.(login)
            ?.trackRoom?.(login, route.id, session.agent?.id ?? null)
            .catch(() => {}) ?? Promise.resolve()
      );
    }
    return fromWeb(answer);
  }
  // A document's files (an HTML page, an SVG) are its authors' code. Here, on this site's own origin, they run in a
  // sandbox of their own (an opaque origin, no scripts): opened at this address, a page's script would otherwise act as
  // whoever opened it, with their session. Pages run on their pages origin (pages-origin.ts), never here.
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
    const [docs, hours, off, asks, folders] = yield* call(() =>
      Promise.all([
        platform.docs.list(session.login, { view }),
        platform.directory.config.get("delete_docs_after_hours"),
        platform.directory.config.get("templates_off"),
        view == "documents" ? platform.directory.requests.waiting(session.login) : [],
        view == "documents" ? platform.directory.folders.list(session.login) : [],
      ])
    );
    const faces = yield* call(() => facesOf(platform.directory, docs, folders));
    // The browser keeps the list for Back, for this person only: it shows at once, and follows what changed since (its
    // rows are live: server/news/). Any other visit asks the server again.
    return html(documentsPage(session, docs, yield* Clock.currentTimeMillis, hours, view, asks, faces, off, folders), 200, {
      "Cache-Control": "private, no-cache",
      Vary: "Cookie",
    });
  });

/**
 * POST /s/, from the link's page where nobody is signed in: the token, in the body, opens its document for this
 * browser to view, where the admins let a link open signed out (link-reader.ts). Only this site's own page asks, at
 * most a few times a minute; any token that opens nothing gets the one answer, which names no reason.
 */
const openLink = Effect.gen(function* () {
  const { request, url, platform } = yield* ctx;
  const no = (error: string, status: number) => plainJson({ ok: false, error }, status, { "Cache-Control": "no-store" });
  if (request.headers.get("origin") != url.origin) return no("Only this site's own pages may do this.", 403);
  if (!mayTry(request, platform.deploy.cloudflare)) return no("Too many tries: wait a minute.", 429);
  const token = (yield* call(() => request.text())).trim();
  const opened = yield* call(() => openSignedOut(platform, request, token));
  if (!opened) return no("Sign in to open this document.", 401);
  return opened.set(plainJson({ ok: true, address: opened.address }, 200, { "Cache-Control": "no-store" }));
});

/**
 * A share link's page, /s/#<token>: the part after "#" reaches no server, so the page's script sends the token
 * (client/inline/open-link.ts) and goes on to the document. The page says whether someone is signed in: its script
 * opens the link as theirs then (ls), and else asks with no sign-in (POST: openLink), never as someone the server
 * would refuse. Signed out, it opens the document to view where the admins let it; else it offers the sign-in, which
 * comes back here.
 */
const shareLink = Effect.gen(function* () {
  const { request, platform } = yield* ctx;
  if (request.method == "POST") return yield* openLink;
  return sharePage(!!(yield* call(() => platform.sessionOf(request))));
});
const sharePage = (signedIn: boolean) =>
  page(
    "Share link",
    `<span id="open-link" role="status"${signedIn ? " data-signed-in" : ""} data-none="This share link isn't whole. Open it again from where you got it." data-sign-in="Sign in to open this document.">Opening the document…</span></p>
<p class="ways"><a class="new" id="open-link-sign-in" href="/auth/sign-in?next=%2Fs%2F" hidden>Sign in</a>${inlineScript("open-link")}`,
    200
  );

/** The pages of the documents list, a share link's, and a new document. (Each function answers any method.) */
export const PAGES: readonly RouteRow<HttpRoute>[] = [
  { method: "GET", path: "/s/", run: shareLink, action: "Open a document by its share link", domain: "document", tool: "ls" },
  {
    method: "POST",
    path: "/s/",
    run: shareLink,
    action: "Open a document by its share link to view it, signed out",
    domain: "none",
    exempt: "someone who isn't signed in: no agent acts for them",
  },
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
  // ?from=<id> of another you may open (the bars' Clone).
  {
    method: "GET",
    path: "/new",
    run: Effect.suspend(() => newDoc),
    action: "Make a document: blank, from a template, or a copy (Documents, New; the bars' Clone)",
    domain: "document",
    tool: "create_document",
  },
  {
    method: "GET",
    path: "/scratch",
    run: Effect.suspend(() => scratchDoc),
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

/** What the app answers under a document's address itself; the document's host answers the rest. */
export const ROUTES: readonly RouteRow<(a: Asked) => HttpRoute>[] = [
  {
    method: "GET",
    path: "/d/<id>/files/<path>",
    run: (a) =>
      Effect.map(
        call(() =>
          serveParentFetchFile(a.request, a.url, a.id, a.url.pathname.slice(`/d/${a.id}/files`.length) || "/", a.session, a.platform)
        ),
        fromWeb
      ),
    action: "Read a document's file for a parent-fetch frame (viewer)",
    domain: "document",
    tool: "read",
  },
  {
    method: "GET",
    path: "/d/<id>/export.zip",
    run: (a) =>
      Effect.map(
        call(() => serveExportZip(a.request, a.url, a.id, a.session, a.platform)),
        fromWeb
      ),
    action: "Download a document as a self-contained offline ZIP (Export)",
    domain: "document",
    tool: "export_document",
  },
  {
    method: "GET",
    path: "/d/<id>/export.pdf",
    run: (a) =>
      Effect.map(
        call(() => serveExportPdf(a.request, a.url, a.id, a.session, a.platform)),
        fromWeb
      ),
    action: "Export a page of a document as a PDF (Export)",
    domain: "document",
    tool: "export_document",
  },
];

/** PUT <document>/api/blobs/<sha-256>: the bytes of a file that a write waits for. */
const AWAITED = /^\/api\/blobs\/[0-9a-f]{64}$/;

/** The pages documentRoutes answers by name, whatever the Erga domain's published site has. */
const ERGA_PAGES = /^\/(new|scratch|documents|admin|_home|d)(\/|$)|^\/s\/$/;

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
// That origin holds no cookies, passes or keys: its public loader boots a
// service worker that relays every file request over a MessageChannel port to
// the viewer shell on the app origin (`GET /d/<id>/files/*`, pages-origin.ts),
// where access is checked live against the user's session or public sharing.

/**
 * A request for the document's host: the path inside the document, who's asking (x-erga-who: the document decides what they
 * may do), and whether it's an agent with a token; never what the browser
 * claimed: those headers are replaced. `checked`: a live-verified public or
 * `/_home` file read (`"files"`) authorized by the app server for no signed-in caller.
 */
export function forwarded(request: Request, url: URL, rest: string, session: Session | null, checked?: "files"): Request {
  const person = session && {
    login: session.login,
    name: session.name,
    ...(session.avatar ? { avatar: session.avatar } : {}),
  };
  return forwardedAs(request, url, rest, person, session && whoOf(session), checked, session?.agent?.id, session?.ends);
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
  checked?: "files",
  grant?: string | null,
  ends?: number
): Request {
  const inner = new URL(rest + url.search, url.origin);
  const headers = new Headers(request.headers);
  for (const h of [...Object.values(DOC_HEADERS), "x-erga-shares", "authorization"]) headers.delete(h);
  if (person)
    headers.set(
      DOC_HEADERS.person,
      ascii(JSON.stringify({ id: person.login.toLowerCase(), name: person.name, ...(person.avatar ? { avatar: person.avatar } : {}) }))
    );
  if (who) headers.set(DOC_HEADERS.who, ascii(JSON.stringify(who)));
  if (checked) headers.set(DOC_HEADERS.checked, checked);
  if (grant) headers.set(DOC_HEADERS.grant, grant);
  if (ends != null) headers.set(DOC_HEADERS.ends, String(ends));
  // An agent's request says so, with how the person acts through it (JSON: a header is ASCII).
  if (who?.via) {
    headers.set(DOC_HEADERS.via, ascii(JSON.stringify(who.via)));
  }
  return new Request(inner, { method: request.method, headers, body: request.body, redirect: "manual" });
}

/** JSON as a header holds it: ASCII, the rest escaped. */
const ascii = (json: string) => json.replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
