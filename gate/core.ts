// The gate: the one check in front of every request, in every configuration. Plain functions that read a request and
// give an answer (a redirect, a cookie, a token) or who is calling (`Caller`): `gate`, for a request; `signedIn` and
// `after`, for what follows it. It does no IO: it reads no body, calls no network and keeps no state, and its only
// tools are HMAC and SHA-256 (`Port`). So it runs as it is in CloudFront Functions (in front of Erga, on AWS) and
// inside Erga's own Worker (on Cloudflare, and wherever anyone may come in). `gate` is three parts in turn (`agents`,
// `edge`, `pass`): on CloudFront each part is a function of its own, for its own paths (`PATTERNS`), under
// CloudFront's 10 KB (tests/unit/gate/gate-mounts.test.ts holds each there).
//
// Every decision about who may pass is in this folder, and most of them in this file. The two that need the network
// are beside it: the check of Cloudflare Access's proof (access.ts) and the sign-in's code exchange (oidc.ts); and
// MCP's authorization server, for the agents' apps, is in agents.ts (this file is at the size that one file may be). A mount
// (gate/mounts/) decides nothing: it turns its platform's request into a `Req`, does what an answer asks, calls those
// two, and reads /oauth/token's body into a header (`formOf`). No other folder holds a list of open paths or a check of a
// sign-in (tests/rules/gate-one-place.test.ts).
//
// The configuration decides what runs, never a second design:
//
//   open       anyone may come in (OAuth mode): a request with no proof goes on as nobody. Else (SSO) only a request
//              with a proof goes on.
//   idp        who signs people in: OIDC issuers by name, or "access" (Cloudflare Access in front of the shell's host:
//              the mount gives each request's person, as access.ts found them, and the gate has no sign-in, no
//              callback and no shell cookie of its own; /_edge/sign-in only sets the member cookie for a tab on its
//              way to a document, `accessIn`).
//   content    the documents' domain. Under the shell's host (pages.erga.dev under erga.dev): one member cookie for the
//              shell's domain, and no vouch, accept, ticket or nonce. Anywhere else: the hand-off below.
//
// Every value is `<kind>.<claims>.<HMAC>` (seal), under the one edge key:
//
//   s  shell cookie   the person (provider, subject, email, name), 30 days (Config.hours). __Host-, HttpOnly, Lax.
//   m  member cookie  a member is here: their issuer and subject, no document. Ends with the shell cookie.
//   t  ticket         a nonce's hash, the member and the member cookie's end, 60 seconds, in an address to the accept
//                     host only.
//   i  sign-in state  the state, the PKCE verifier and where to go after, 10 minutes. __Host-, HttpOnly, Lax.
//   a  agent token    the person and a grant's ID, 1 hour (or the time its person chose, on the page). A bearer token.
//                     From a code: with the mark of the code's exchange that made it (`x`).
//   c  code           the person and the grant, with the client, its redirect and its PKCE challenge, 60 seconds.
//   w  wire           the caller, from CloudFront's request function to its response function, 60 seconds
//                     (gate/mounts/aws/cloudfront.ts, WIRE).
//   r  refresh grant  the same as the token, with the client, until the grant's end.
//   d  the mark       the accept gave this browser the member cookie, 20 seconds. In the nonce's cookie, after it.
//   n  nonce          the request's ID, 120 seconds, in a cookie of the content domain. Its hash goes to the vouch.
//
// The hand-off, when content is on another site (the frame has no cookie there, and sign-in can't run in a frame):
//
//   <id>.<content>/...             no member cookie: on to the shell's vouch, with a nonce cookie and the nonce's hash
//   <shell>/_edge/vouch            reads __Host-vouch (SameSite=None: the frame's request comes from another site's
//                                  page, and no browser sends a Lax cookie with it; Partitioned: only in a tab of the
//                                  shell's site): on to the accept host, with a ticket
//   accept.<content>/_edge/accept  the ticket is good and its hash is this browser's nonce: the member cookie for the
//                                  content domain (Partitioned), and back
//
// Each of the three steps answers a page that goes on by itself (`hop`: a meta refresh), never a 302.
// The hand-off needs a browser that keeps a cookie set in a frame on another site (Partitioned). From the browsers'
// documentation (not tested): Chrome and Edge 114, Firefox 103, Safari 26.2 on macOS 26.2, any browser on iOS or
// iPadOS 26.2. An older browser's nonce never comes to the accept: it gets a page that says so (`unsupported`), each
// time, and nothing goes on from there. Content on the shell's site opens in every browser.
// Trap: WebKit sends no cookie at all, not even the shell's own SameSite=None one, with a frame's request that a 302
// from another site started; with a request that the other site's page started, it sends them (observed in Playwright
// WebKit 26.6). A page costs no more requests than a redirect.
//
// What answers a request with no proof, where not everyone may come in: only these. Anything else is a 401 or a 404,
// and nothing else goes on to Erga.
//
//   the agents' metadata, /oauth/token,   an agent's app has no proof before its token. The token endpoint gives one
//   /oauth/register                       only for a code with its PKCE verifier, or for a refresh grant; register
//                                         keeps nothing, and takes only redirects that authorize takes anyway.
//   /_edge/sign-in, /_edge/callback       where a proof is made. The callback counts only with the browser's state.
//   a document's page (other site)        a page that goes on to the vouch, and a nonce: nothing of the document.
//                                         A tab with no member cookie goes from the vouch (on the shell's site: from
//                                         the document) to sign in, and back to the document.
//   a custom domain (Config.sites)        its published site, as nobody: an admin published it there, for everyone.
//                                         Erga answers nothing else at that host (server/app.ts).
//   accept.<content>/_edge/accept         its proof is the ticket, with the browser's nonce.
//
// The vouch and sign-out's frame on the accept host need a member cookie.
//
// Removal (an admin took a person's access away before their proofs end): every value that lets a person through
// names them (the shell cookie, the member cookie, the ticket, a token, a code, a grant), and the gate asks the deny
// list (`Port.denied`) each time it reads one. A removed person gets a refusal, and their browser's cookies end.
// Who feeds the list: inside Erga's Worker, Erga's directory (server/identity/mount.ts). In front of Erga (CloudFront)
// nothing does: a function can read only its KeyValueStore, and no code writes a `deny:` key there. So the gate names
// a document's person to Erga (`Caller`), and Erga refuses a removed one's request itself (server/identity/mount.ts).
//
// Behind Cloudflare Access, Access must let the paths through that carry no proof of its own (`ACCESS_OPEN`): there the
// gate checks its own values, as everywhere. Every other path of the shell comes with Access's proof, or goes nowhere.
// A gate in front proves itself to Erga with a key (`front`): Erga answers no request without it.
//
// Framing: another site's page must get nothing through a member's browser. So the cookie that the vouch reads is
// Partitioned (a frame in another site's tab does not send it), each page of the gate's own names the shell as the
// only page that may hold it in a frame (`hop`, `unsupported`), and a frame is never sent to sign in: a provider
// refuses to be framed, and a sign-in cookie set in a frame is lost. A person's request that changes something counts
// only from the shell's own pages (`elsewhere`): a document's script, on the shell's site, sends the person's cookie too.
//
// Trap: the ticket goes only to the accept host, which has no documents. A document's script reads the address of any
// frame on its own origin (an error page's too), so a ticket in an address there is a ticket stolen.
// Trap: a document's script can set a cookie for the whole content domain, with any name. So two cookies may share a
// name: the gate takes any one that is good (`each`), and never trusts a cookie's presence, only its signature. The
// nonce too is a value that the gate signed: the accept takes no nonce that a script chose.
// Trap: the gate's cookies and tokens never reach Erga (`GATE_COOKIES`; a mount drops them and Authorization; behind
// Access, Access's proof too: its header and its cookies). Erga hears only the caller, in a header that the mount
// always writes itself.
//
// Trap: CloudFront Functions (cloudfront-js-2.0) runs this file directly with no Babel lowering (gate/build.ts checks
// each bundle with Vite's parseAst): no spread, destructuring, default params, ?., ??, for...of, bare catch {}, or
// unsettled await.

import { agents, asked, DEVICE_AUTH, DEVICE_DONE, DEVICE_POLL, FORM, REFRESH, RESOURCE, SERVER } from "./agents.ts";
import {
  acceptHost,
  B64,
  cookie,
  each,
  elsewhere,
  EXCHANGE,
  formOf,
  forward,
  framed,
  front,
  GATE_COOKIES,
  gone,
  HOUR,
  hop,
  isContent,
  isPage,
  nextOf,
  MEMBER,
  NO_STORE,
  NOBODY,
  NONCE,
  onContent,
  OUT,
  open,
  parseForm,
  respond,
  same,
  sameSite,
  scheme,
  seal,
  SHELL,
  SHELL_MEMBER,
  STATE,
  to,
  typed,
  unsupported,
  withQuery,
} from "./http.ts";

export { acceptHost, EXCHANGE, formOf, front, GATE_COOKIES, isPage, open, parseForm, sameSite, seal, typed };
export { agents, clientLabel } from "./agents.ts";
export { DEVICE_AUTH, DEVICE_DONE, DEVICE_POLL, FORM, REFRESH, RESOURCE, SERVER };

/** The gate's tools, from where it runs. Each text result is base64url. */
export interface Port {
  hmac(key: string, text: string): string | Promise<string>;
  sha256(text: string): string | Promise<string>;
  /** UTF-8 text as base64url, and back (null: not base64url). */
  enc(text: string): string;
  dec(text: string): string | null;
  /** The optional deny list: a person (their subject at the issuer `p`) removed before their proofs end. */
  denied?(sub: string, p: string): boolean | Promise<boolean>;
  /**
   * Behind Cloudflare Access (idp "access"): who the request's proof names (access.ts, `accessCaller`). A Worker's
   * port has it. CloudFront's has none: Access is never in front of it, and its functions have no room for the code.
   */
  access?(q: Req, c: Config, now: number): Proven;
}

/** One OIDC issuer (GitHub: an adapter in the mount's exchange). */
export interface Idp {
  /** Its authorization endpoint, and this server's client there. */
  authorize: string;
  client: string;
  scope: string;
  /** More query values for the authorization endpoint. */
  more?: Record<string, string>;
  /** Its sign-out (end_session_endpoint), where it publishes one: a sign-out here goes on to it (`after`, "end"). */
  end?: string;
}

export interface Config {
  /** The edge key. */
  key: string;
  /** The shell's host (with its port, locally), and the content domain: documents at <label>.<content>. */
  shell: string;
  content: string;
  /** HTTPS (not on this machine): Secure, __Host- and SameSite=None need it. */
  https: boolean;
  /** Anyone may come in; a request with no proof goes on as nobody. */
  open: boolean;
  /**
   * The custom domains' hosts (the deploy's, with the port locally): each has a published site, which is everyone's.
   * A request there goes on as nobody. Any other host that is not the shell's or a document's is a 404.
   */
  sites?: string[];
  /** Who signs people in. */
  idp: Record<string, Idp> | "access";
  /** Where a browser with no sign-in goes: Erga's page of providers (OAuth), else the gate's own sign-in. */
  chooser?: string;
  /** MCP's authorization server (metadata, authorize, token). Off: a person makes each token on the page. */
  oauth: boolean;
  /** OAuth redirect URIs an agent's app may use, besides this computer's (loopback). */
  redirects?: string[];
  /** The shell cookie's hours (SIGN_IN_DAYS, as hours), and a grant's days (30). */
  hours?: number;
  grantDays?: number;
  /** Local development: a suffix of every cookie's name (one server for each port). */
  tag?: string;
  /**
   * The path of the server's health report (HEALTH), where the deploy's own check has no other way to it: a GET (or a
   * HEAD) of it goes on as nobody, with no proof. Only the gate inside a Worker names it: the account's deployer asks the report
   * after each deploy, through its binding to the Worker, and that request passes the gate as every other does. The
   * report names the release and its checks, and nothing of a person or a document. A gate in front names none: there
   * the machine asks itself.
   */
  health?: string;
}

/** Who a sign-in says someone is. */
export interface Identity {
  /** The issuer's name (Config.idp's key, or "access"). */
  p: string;
  sub: string;
  email: string;
  name: string;
}

/** Who the shell's own proofs name (`callerOf`): nobody, a person, or an agent. */
export type Proven =
  | { kind: "none" }
  /** A person, by their sign-in. `i`: when they signed in (milliseconds); `e`: when this sign-in ends (seconds). */
  | ({ kind: "person"; i: number; e: number } & Identity)
  /** An agent of the person, by the grant `g` (or Access OAuth client `c` when `p == "access"`). `x`: the exchange of the grant's code that made its token (`token`). */
  | { kind: "agent"; p: string; sub: string; g: string; x?: string; c?: string };

/** Who is calling, as Erga hears it: nobody, a person, or an agent. */
export type Caller =
  | Proven
  /**
   * On a document's host, where only members come in: the person that the browser's member cookie names. The cookie
   * says who, and no more: it proves no sign-in (no `i`), so no credential is made for this caller (`after`), and
   * Erga makes no session of it (server/identity/caller.ts: a document's page runs its authors' code).
   */
  | { kind: "person"; p: string; sub: string; i?: undefined };

export interface Req {
  method: string;
  /** The Host header, lowercase. */
  host: string;
  path: string;
  /** The query, decoded (the first value of each name). */
  query: Record<string, string>;
  /** The headers the gate reads, lowercase (READ), and x-erga-form. */
  headers: Record<string, string | undefined>;
  /** Every value of each cookie. */
  cookies: Record<string, string[] | undefined>;
  /** The platform's ID of this request: unique. */
  id: string;
  /** Milliseconds. */
  now: number;
  /** idp "access" only: the person (or OAuth agent, with `oauthClient`) of Access's proof, which the mount checked (`e`: its end, seconds; `i`: issued-at, ms). */
  access?: (Identity & { e: number; i?: number; oauthClient?: string }) | null;
}

export type Answer =
  /** The gate's own answer. */
  | { do: "respond"; status: number; headers: Record<string, string>; cookies: string[]; body: string }
  /**
   * On to Erga, with the caller; `cookies`: for the mount to add to Erga's answer. `m`: a person's page that came
   * with no member cookie, and gets one (`gate` makes it; on CloudFront, the response function).
   */
  | { do: "forward"; caller: Caller; cookies: string[]; m?: boolean }
  /**
   * The callback: the mount trades the code at the issuer, then calls `signedIn`. `x`: what `signIn`'s caller put.
   * `iss`: the issuer that the callback named, if it named one (RFC 9207): the trade refuses another's than its own.
   */
  | { do: "exchange"; idp: string; code: string; verifier: string; redirect: string; next: string; x: string; iss?: string }
  /** /oauth/token and /oauth/register: the mount copies the body into x-erga-form, and asks again. */
  | { do: "body" }
  /** /oauth/token refresh: the mount checks the grant is still live at Erga (POST REFRESH), then asks again with the signed pass. */
  | { do: "refresh"; agent: { p: string; sub: string; g: string; x?: string } };

/** The headers of a request that the gate reads (Req.headers), besides the body's (FORM): a mount copies these. */
export const READ = ["authorization", "sec-fetch-dest", "sec-fetch-mode", "sec-fetch-site", "origin", "accept"];

/** The header Erga hears the caller in; a mount always writes it. */
export const CALLER = "x-erga-caller";
/** The header Erga's answer asks the gate in (`after`); a mount always removes it. */
export const ASK = "x-erga-gate";
/** The header a pasted token goes back in. */
export const TOKEN = "x-erga-token";

/** The gate's own paths, and those of MCP's authorization server that are open with no proof. */
const EDGE = "/_edge/";
export const SIGN_IN = "/_edge/sign-in";
export const CALLBACK = "/_edge/callback";
const VOUCH = "/_edge/vouch";
const ACCEPT = "/_edge/accept";
export const SIGN_OUT = "/_edge/sign-out";
/** The server's health report (Config.health). */
export const HEALTH = "/api/health";
/**
 * Where a sign-out ends: Erga's page that says so, which goes on with no proof (`pass`). With `?end` Erga's answer
 * asks "end" (`after`): the provider's own sign-out first, where there is one, and back to this address.
 */
export const SIGNED_OUT_AT = "/auth/signed-out";

/**
 * The paths of each part, as patterns, for a mount that runs the parts apart (CloudFront: a behavior each). `edge`: the
 * gate's own paths. `forms`: the agents' paths whose POST has a body for the gate (agents.ts, TOKEN_PATH and
 * REGISTER). `fixed`: the agents' metadata. Every other path is `pass`'s.
 * On CloudFront the agents' function has these paths on every host, and answers 404 where `agents` has no answer: on
 * a custom domain, on a document's host, and with the OAuth server off. A Worker's gate goes on to `pass` there. So
 * on AWS a published site or a document can serve no file at those paths. Accepted (2026-12-04): the function has no
 * room for `pass` (built so, it is 14,152 bytes of CloudFront's 10,240).
 * Trap: plain text, not the paths' constants. The bundler keeps a list that names another value in every function,
 * also where nothing reads it (116 bytes of a function's 10 KB); tests/unit/gate/gate-agents.test.ts holds the two alike.
 */
export const PATTERNS = { edge: ["/_edge/*"], forms: ["/oauth/token", "/oauth/register"], fixed: ["/.well-known/oauth-*"] };

/**
 * Behind Cloudflare Access: the two paths of the shell's host that the Access application must let through with no
 * sign-in (a bypass policy for everyone):
 *   - /_edge/vouch: loaded in cross-origin document iframes where browsers send no Lax CF_Authorization cookie; the
 *     gate checks its own signed __Host-vouch cookie there.
 *   - /api/health: read-only deploy health report checked by each instance's cloud deployer and `bun erga status`
 *     (names only release/checks, nothing of a person or a document).
 * Agents authenticate directly through Cloudflare Access Managed OAuth, so /mcp, /api/* (except /api/health),
 * WebSockets, and OAuth metadata stay behind Access.
 */
export const ACCESS_OPEN = [VOUCH, HEALTH];

/** The header a gate in front proves itself to Erga with: the key that the deploy gave both. Never from outside. */
export const FRONT = "x-erga-front";
/**
 * The headers between the parts of a gate in front (gate/mounts/aws): the caller, sealed, for the response function;
 * what a function gives the Lambda (the callback: what to trade; a body's address: a pass, which comes back with the
 * body); and who the Lambda says signed in. The distribution passes the Lambda only EXCHANGE (deploy/hosts/aws).
 */
export const WIRE = "x-erga-wire";
export const IDENTITY = "x-erga-identity";
/**
 * Every header of the gate's own. A mount drops each of them from a request that goes on, whoever wrote it, and
 * then writes its own: no part of the gate, and not Erga, reads one that a client sent.
 */
export const GATE_HEADERS = [CALLER, ASK, FORM, TOKEN, FRONT, WIRE, EXCHANGE, IDENTITY];

/**
 * How many days a sign-in lasts when nobody says (Config.hours), and the most that a deploy or an admin may say (from
 * 1 day). The gate asks the issuer only at a sign-in: a person whom the issuer removed keeps their shell cookie until
 * its end. Only the deny list, or their removal from Erga's users, ends it before.
 */
export const SIGN_IN_DAYS = 30;
export const SIGN_IN_DAYS_MAX = 90;

// ---------------------------------------------------------------- the gate

/** The gate's answer to a request: its three parts in turn (see the top). */
export async function gate(q: Req, c: Config, p: Port): Promise<Answer> {
  const ag = await agents(q, c, p);
  if (ag) return ag;
  if (c.idp == "access" && q.host == c.shell && q.path == SIGN_IN && q.method == "GET") return await accessIn(q, c, p);
  const ed = await edge(q, c, p);
  if (ed) return ed;
  const a = await pass(q, c, p);
  // (Not in `pass`: CloudFront's request function can set no cookie, and has no room for the code that makes one.)
  if (a.do == "forward" && a.m) a.cookies = await memberFor(q, c, p, a.caller);
  return a;
}

/**
 * Behind Access, the sign-in's address: where a tab on its way to a document comes with no member cookie (`vouch`,
 * `content`). Access signed the person in before this request, so the gate sets the member cookie and sends the tab
 * back. (Only `gate` calls it: Access is never in front of CloudFront.)
 */
async function accessIn(q: Req, c: Config, p: Port): Promise<Answer> {
  const who = await callerOf(q, c, p);
  if (who == "gone") return respond(401, GONE, {}, [endMember(c)]);
  if (who == "bad" || who.kind != "person" || framed(q)) return unauthorized(c);
  const m = await member(c, p, who, who.e, Math.floor(q.now / 1000));
  return to(nextOf(q.query.next, c), [m]);
}

/** The gate's own addresses: its paths (/_edge/...), and everything on the accept host. */
const own = (q: Req, c: Config) => q.path.startsWith(EDGE) || q.host == acceptHost(c);

/** A request to any address but the gate's own and the agents' open ones: an answer, or on to Erga with the caller. */
export async function pass(q: Req, c: Config, p: Port): Promise<Answer> {
  const now = Math.floor(q.now / 1000);
  // (On CloudFront `edge` is another function's. An address of the gate's own never goes on, whatever sent it here.)
  if (own(q, c)) return respond(404, "Not found");
  if (isContent(q.host, c)) return await content(q, c, p, now);
  // Another host: a custom domain's published site is its own, with nobody, behind SSO too. Any other: nothing, also
  // where anyone may come in (Erga would build addresses from a host name that a stranger chose).
  if (q.host != c.shell) return c.sites && c.sites.includes(q.host) ? forward(NOBODY) : respond(404, "Not found");
  // The health report (Config.health): nobody's, whatever came with the request.
  if (c.health && (q.method == "GET" || q.method == "HEAD") && q.path == c.health) return forward(NOBODY);
  const who = await callerOf(q, c, p, now);
  // A removed person's browser: its cookies end with the refusal, so that nothing of the sign-in is left.
  if (who == "gone") return respond(401, GONE, {}, c.idp == "access" ? [endMember(c)] : [cookie(c, SHELL(c), "", 0, "Lax"), endMember(c)]);
  if (who == "bad") return unauthorized(c, BEARER.test(q.headers.authorization || ""));
  const ergaOauth = c.oauth && c.idp != "access";
  if (ergaOauth && q.method == "POST" && q.path == REFRESH) return who.kind == "agent" ? forward(who) : unauthorized(c);
  if (ergaOauth && q.method == "POST" && (q.path == DEVICE_AUTH || q.path == DEVICE_POLL)) return forward(NOBODY);
  // A person's cookie goes with a request from any page of the shell's site: a document's script there is not them.
  if (who.kind == "person" && elsewhere(q, c)) return respond(403, "Only this site's own pages may do this.");
  // The pages where a person approves an agent: an agent never approves an agent.
  if (ergaOauth && who.kind == "agent" && /^\/oauth\/(authorize|device(\/done)?)$/.test(q.path)) return respond(403, "Not for an agent.");
  if (ergaOauth && q.path == "/oauth/authorize") {
    // The approval page is read and answered: no other method does anything there.
    if (!/^(GET|HEAD|POST)$/.test(q.method)) return respond(405, "GET or POST only");
    if (who.kind != "person") return isPage(q) ? toSignIn(q, c) : unauthorized(c);
    return asked(q, c) ? forward(who) : respond(400, "This authorization request isn't valid.");
  }
  // Where a sign-out ends: Erga's page, for nobody too. Behind Access, Access's own sign-out is last (it ends Access's
  // sign-in in this browser: without it the next page comes with Access's proof again).
  if (q.method == "GET" && q.path == SIGNED_OUT_AT) {
    if (c.idp == "access") return to("/cdn-cgi/access/logout");
    if (who.kind == "none") return forward(who);
  }
  if (who.kind == "none" && !c.open) return isPage(q) ? toSignIn(q, c) : unauthorized(c);
  const m = await lacksMember(q, c, p, who);
  return forward(who, m);
}

/**
 * The member cookie for a person's page of the shell that came with none: a browser that lost it, and under Access
 * every browser's first page (there is no callback to set it). Only a page: its answer is never a shared cache's.
 * A mount adds it to Erga's answer (on CloudFront the response function asks for it here: the request function's
 * answer is the request).
 */
export async function memberFor(q: Req, c: Config, p: Port, who: Caller): Promise<string[]> {
  const lacks = await lacksMember(q, c, p, who);
  if (!lacks || who.kind != "person" || who.i == null) return [];
  const m = await member(c, p, who, who.e, Math.floor(q.now / 1000));
  return [m];
}

/** Whether a request is a person's page of the shell that came with no member cookie (`memberFor`). */
async function lacksMember(q: Req, c: Config, p: Port, who: Caller): Promise<boolean> {
  if (q.host != c.shell || who.kind != "person" || !isPage(q)) return false;
  const has = await memberOf(q.cookies[SHELL_MEMBER(c)], c, p, Math.floor(q.now / 1000));
  return !has || has.p != who.p || has.sub != who.sub;
}

const unauthorized = (c: Config, invalid?: boolean) =>
  respond(401, "Sign in first.", {
    "www-authenticate": `Bearer resource_metadata="${scheme(c)}${c.shell}${RESOURCE}"${invalid ? ', error="invalid_token"' : ""}`,
  });

/**
 * Off to sign in, and back to this address (`next`: to a document's instead). Never a frame: it gets the 401 (see the
 * top, Framing). Under Access there is no sign-in of the gate's: Access signs in, before it; only a tab on its way
 * to a document goes to the sign-in's address there (`accessIn`).
 */
const toSignIn = (q: Req, c: Config, next?: string) =>
  (c.idp == "access" && next == null) || framed(q)
    ? unauthorized(c)
    : to(withQuery(c.chooser != null ? c.chooser : SIGN_IN, { next: next != null ? next : withQuery(q.path, q.query) }));

/**
 * Who calls the shell: an agent by its token, else a person by the shell cookie (or Access's proof). "bad": a token
 * that isn't good (whatever cookie comes with it), or an agent of someone on the deny list. "gone": a person on it.
 */
const BEARER = /^Bearer(?:\s|$)/i;

export async function callerOf(q: Req, c: Config, p: Port, now?: number): Promise<Proven | "bad" | "gone"> {
  const t = now != null ? now : Math.floor(q.now / 1000);
  const auth = q.headers.authorization || "";
  let who: Proven = NOBODY;
  if (c.idp == "access") {
    // Behind Access, only Access's signed JWT counts (never Erga-signed Bearer tokens): access.ts reads who it names.
    if (p.access) who = p.access(q, c, t);
  } else if (BEARER.test(auth)) {
    const m = /^Bearer\s+(\S+)\s*$/i.exec(auth);
    if (!m) return "bad";
    const kind = c.oauth && q.method == "POST" && q.path == REFRESH ? "q" : "a";
    const a = await open<{ p: string; sub: string; g: string; x?: string }>(p, c.key, kind, m[1], t);
    if (!a) return "bad";
    who = { kind: "agent", p: a.p, sub: a.sub, g: a.g, x: a.x };
  } else {
    const s = await each<Identity & { i: number }>(p, c.key, "s", q.cookies[SHELL(c)], t);
    if (s) who = { kind: "person", p: s.p, sub: s.sub, email: s.email, name: s.name, i: s.i, e: s.e };
  }
  if (who.kind == "person" || who.kind == "agent") {
    const isGone = await gone(p, who);
    if (isGone) return who.kind == "person" ? "gone" : "bad";
  }
  return who;
}

/** What a removed person reads. */
const GONE = "Your access to this server was removed. Ask one of its admins.";

/** Whose a member cookie is: the first of its values that opens and names a person (one from before they did names none). */
async function memberOf(values: string[] | undefined, c: Config, p: Port, now: number) {
  const list = values || [];
  for (let i = 0; i < list.length; i++) {
    const m = await open<{ p: string; sub: string }>(p, c.key, "m", list[i], now);
    if (m && m.sub) return m;
  }
  return null;
}

/** The member cookie for the shell, until `e`: for the shell's domain (same site), or the copy that only the vouch reads. */
async function member(c: Config, p: Port, who: { p: string; sub: string }, e: number, now: number) {
  const sealed = await seal(p, c.key, "m", { p: who.p, sub: who.sub }, e);
  return sameSite(c) ? cookie(c, MEMBER(c), sealed, e - now, "Lax", c.shell) : cookie(c, SHELL_MEMBER(c), sealed, e - now, "None");
}

/** The end of the shell's member cookie (`member`). */
const endMember = (c: Config) => (sameSite(c) ? cookie(c, MEMBER(c), "", 0, "Lax", c.shell) : cookie(c, SHELL_MEMBER(c), "", 0, "None"));

/** A document's host: a member's browser goes on, as its person; another's page goes to the vouch (other site); anything else gets a 401. */
async function content(q: Req, c: Config, p: Port, now: number): Promise<Answer> {
  // Where anyone may come in, a document's request is nobody's, with a member cookie (the shell's site sets one for
  // its documents) or without (another site: no hand-off runs): Erga's own pass for the document decides.
  if (c.open) return forward(NOBODY);
  const m = await memberOf(q.cookies[MEMBER(c)], c, p, now);
  if (m) {
    const isGone = await gone(p, m);
    // (On another site the accept's mark ends too: else the next page would say that the browser dropped a cookie.)
    if (isGone)
      return respond(
        401,
        GONE,
        {},
        sameSite(c) ? [endMember(c)] : [cookie(c, MEMBER(c), "", 0, "None", c.content), cookie(c, NONCE(c), "", 0, "None", c.content)]
      );
    return forward({ kind: "person", p: m.p, sub: m.sub });
  }
  // Only a page's own request goes for a cookie (a script's request can't follow the steps).
  if (!isPage(q) || (sameSite(c) && framed(q))) return respond(401, "Sign in to Erga, then open the document again.");
  const back = withQuery(`${scheme(c)}${q.host}${q.path}`, q.query);
  // Documents on the shell's site: a tab signs in at the shell (its member cookie is this host's too), and comes back.
  if (sameSite(c)) return to(withQuery(`${scheme(c)}${c.shell}${c.chooser || SIGN_IN}`, { next: back }));
  // And one time: the accept leaves its mark (20 seconds). A browser that has the mark and no member cookie dropped
  // the member cookie: it sees the page for it, not a loop. Sign-out ends the mark with the member cookie.
  // Trap: the mark is a signed value, as every cookie that the gate reads. A document's script can set a cookie of
  // this name for the whole content domain: a plain word here would let one document stop every other from opening.
  const mark = await each(p, c.key, "d", q.cookies[NONCE(c)], now);
  // (Plain text, not the accept's page for a browser that kept no cookie at all: that page is 900 bytes, and this
  // answer is in CloudFront's request function, which has 10 KB for the whole gate.)
  if (mark)
    return respond(401, "This browser did not keep the document's cookie. Allow cookies for this site, then open the document again.");
  const nonce = await seal(p, c.key, "n", { r: q.id }, now + 120);
  const hash = await p.sha256(nonce);
  return hop(c, withQuery(`${scheme(c)}${c.shell}${VOUCH}`, { back, n: hash }), [cookie(c, NONCE(c), nonce, 120, "None", c.content)]);
}

/** The gate's own addresses (`own`): an answer, each time. Null: another address. */
export async function edge(q: Req, c: Config, p: Port): Promise<Answer | null> {
  if (!own(q, c)) return null;
  const now = Math.floor(q.now / 1000);
  const shell = c.idp != "access" && q.host == c.shell;
  if (q.method != "GET") return respond(404, "Not found");
  if (q.host == acceptHost(c) && !sameSite(c)) {
    if (q.path == ACCEPT) return await accept(q, c, p, now);
    // Sign-out's hidden frame: the content domain's member cookie ends, in the shell's partition, and the accept's
    // mark with it (else the next sign-in's first frame gets a 401 while the mark lasts). Only for a browser that has
    // the member cookie (where anyone may come in, there is no proof to ask for).
    if (q.path == SIGN_OUT) {
      const ends = [cookie(c, MEMBER(c), "", 0, "None", c.content), cookie(c, NONCE(c), "", 0, "None", c.content)];
      // A tab (sign-out's last step but one): the cookies that a document's own tab keeps end here, under the
      // documents' site, and the tab goes on to where a sign-out ends. Anyone may: it only takes access away.
      if (!c.open && !framed(q) && isPage(q)) return to(`${scheme(c)}${c.shell}${SIGNED_OUT_AT}?end`, ends);
      let ok = c.open;
      if (!ok) {
        const m = await memberOf(q.cookies[MEMBER(c)], c, p, now);
        ok = !!m;
      }
      return ok ? respond(200, "", {}, ends) : respond(401, "Sign in first.");
    }
  } else if (q.host == c.shell && q.path == VOUCH && !sameSite(c)) return await vouch(q, c, p, now);
  else if (shell && q.path == SIGN_IN) return await signIn(q, c, p, now);
  else if (shell && q.path == CALLBACK) return await callback(q, c, p, now);
  return respond(404, "Not found");
}

// ---------------------------------------------------------------- sign-in

/** /_edge/sign-in?next=&idp=[&x=]: off to the issuer, with the state cookie. */
async function signIn(q: Req, c: Config, p: Port, now: number): Promise<Answer> {
  const idps = c.idp as Record<string, Idp>;
  const names = Object.keys(idps);
  const name = q.query.idp != null ? q.query.idp : names.length == 1 ? names[0] : "";
  const idp = Object.prototype.hasOwnProperty.call(idps, name) ? idps[name] : null;
  if (!idp) return respond(404, "Not found");
  if (framed(q)) return unauthorized(c);
  // A sign-in that this browser has under way (another tab's): this one joins it, with its state and its secret. A
  // new state here would take the other tab's place in the one cookie, and that tab's callback would find another's.
  const had = await each<State>(p, c.key, "i", q.cookies[STATE(c)], now);
  const rawState = await p.hmac(c.key, `state.${q.id}`);
  const rawSecret = await p.hmac(c.key, `pkce.${q.id}`);
  // `x`: a word of the mount's own, which the callback's exchange hears again (Erga's test of new sign-in values).
  const qx = q.query.x || "";
  const x = /^[a-z]{1,16}$/.test(qx) ? qx : "";
  const join = had && had.p == name && had.t == x;
  const s = join ? had.s : rawState.slice(0, 32);
  const v = join ? had.v : rawSecret;
  const state = await seal(p, c.key, "i", { s, v, x: nextOf(q.query.next, c), p: name, t: x }, now + 600);
  const challenge = await p.sha256(v);
  const out = q.cookies[OUT(c)];
  const params = Object.assign(
    {
      response_type: "code",
      client_id: idp.client,
      redirect_uri: `${scheme(c)}${c.shell}${CALLBACK}`,
      scope: idp.scope,
      state: s,
      code_challenge: challenge,
      code_challenge_method: "S256",
    },
    // After a sign-out the provider asks which account: its own session would sign the same person in at once.
    out && out.length ? { prompt: "select_account" } : {},
    idp.more || {}
  );
  const at = withQuery(idp.authorize, params);
  return to(at, [cookie(c, STATE(c), state, 600, "Lax")]);
}

interface State {
  s: string;
  v: string;
  x: string;
  p: string;
  t: string;
}

/** The end of a sign-in's state cookie: in each answer that ends a sign-in (a mount's too, when the exchange fails). */
export const endState = (c: Config) => cookie(c, STATE(c), "", 0, "Lax");

/** The sign-in this callback ends, if the browser holds its state. */
async function stateOf(q: Req, c: Config, p: Port, now: number) {
  const st = await each<State>(p, c.key, "i", q.cookies[STATE(c)], now);
  return st && q.query.state && same(st.s, q.query.state) ? st : null;
}

/** /_edge/callback?code=&state=: the issuer's answer. The mount trades the code, then `signedIn` signs. */
async function callback(q: Req, c: Config, p: Port, now: number): Promise<Answer> {
  const st = await stateOf(q, c, p, now);
  if (!st) {
    // A browser that is signed in by now (another tab ended this sign-in): on to the site. Any other reads why: sent
    // on, a browser that keeps no cookie would start the sign-in again, and again.
    const s = await each<Identity>(p, c.key, "s", q.cookies[SHELL(c)], now);
    if (!s) return respond(400, "This sign-in expired. Start again.");
    const isGone = await gone(p, s);
    return isGone ? respond(401, GONE, {}, [cookie(c, SHELL(c), "", 0, "Lax"), endMember(c)]) : to("/");
  }
  const clear = [endState(c)];
  if (q.query.error || !q.query.code)
    // The issuer said no. With one issuer, a page says so: any address of the site would start the same sign-in again.
    return c.chooser != null
      ? to(withQuery(c.chooser, { next: st.x, canceled: "" }), clear)
      : respond(403, `The sign-in was refused. To try again, open ${scheme(c)}${c.shell}/`, {}, clear);
  return {
    do: "exchange",
    idp: st.p,
    code: q.query.code,
    verifier: st.v,
    redirect: `${scheme(c)}${c.shell}${CALLBACK}`,
    next: st.x,
    x: st.t,
    iss: q.query.iss,
  };
}

/**
 * The callback's end, after the mount traded the code: the shell cookie and the member cookie, and on to where the
 * sign-in started (`next`: another path of this site instead). It checks the callback's state again itself: an
 * identity counts only on the request that proved its sign-in. A person on the deny list gets a page that says so.
 */
export async function signedIn(q: Req, c: Config, p: Port, id: Identity, next?: string): Promise<Answer> {
  const now = Math.floor(q.now / 1000);
  let st: State | null = null;
  if (q.method == "GET" && q.host == c.shell && q.path == CALLBACK && c.idp != "access") st = await stateOf(q, c, p, now);
  const expired = "This sign-in expired. Start again.";
  if (!st) return respond(400, expired);
  // Another issuer's identity than the sign-in's, or nobody's: the sign-in is over, and its state with it.
  if (st.p != id.p || !id.sub || typeof id.sub != "string") return respond(400, expired, {}, [endState(c)]);
  // The issuer knows them, and an admin removed them: no cookie, and a page that says so (sent on, they would start
  // the sign-in again).
  const isGone = await gone(p, { p: id.p, sub: id.sub.slice(0, 200) });
  if (isGone) return respond(403, GONE, {}, [endState(c)]);
  const cookies = await signInCookies(q.now, c, p, id);
  return to(nextOf(next != null ? next : st.x, c), cookies.concat([endState(c), cookie(c, OUT(c), "", 0, "Lax")]));
}

/**
 * A sign-in's two cookies: the shell cookie that names `id`, and the member cookie, both for the cookie's hours.
 * (`signedIn` sets them. Local development's sign-in, which has no issuer, calls this itself: server/identity.)
 */
export async function signInCookies(nowMs: number, c: Config, p: Port, id: Identity): Promise<string[]> {
  const now = Math.floor(nowMs / 1000);
  const hours = c.hours != null ? c.hours : SIGN_IN_DAYS * 24;
  const e = now + hours * HOUR;
  const person = {
    p: id.p,
    sub: id.sub.slice(0, 200),
    email: String(id.email != null ? id.email : "").slice(0, 254),
    name: String(id.name != null ? id.name : "").slice(0, 100),
    i: nowMs,
  };
  const shellVal = await seal(p, c.key, "s", person, e);
  const memberCookie = await member(c, p, person, e, now);
  return [cookie(c, SHELL(c), shellVal, e - now, "Lax"), memberCookie];
}

// ---------------------------------------------------------------- the hand-off

/** /_edge/vouch?back=&n=, on the shell, in the frame: a member's browser gets a ticket for its nonce, to the accept host. */
async function vouch(q: Req, c: Config, p: Port, now: number): Promise<Answer> {
  const m = await memberOf(q.cookies[SHELL_MEMBER(c)], c, p, now);
  // With no proof, a tab goes to sign in and then to its document, where the hand-off starts again with a new nonce
  // (this one may have ended by then: a sign-in takes its time). An address that is no document's: to the site.
  if (!m) return isPage(q) ? toSignIn(q, c, onContent(q.query.back, c) ? q.query.back : "/") : unauthorized(c);
  const isGone = await gone(p, m);
  if (isGone) return respond(401, GONE, {}, [endMember(c)]);
  const back = q.query.back;
  const n = q.query.n;
  if (!onContent(back, c) || !n || n.length != 43 || !B64.test(n)) return respond(400, "Not a document's address.");
  const ticket = await seal(p, c.key, "t", { n, m: m.e, p: m.p, sub: m.sub }, Math.min(now + 60, m.e));
  return hop(c, withQuery(`${scheme(c)}${acceptHost(c)}${ACCEPT}`, { ticket, back }));
}

/** /_edge/accept?ticket=&back=, on the accept host: the ticket, by the browser that holds its nonce, for the member cookie. */
async function accept(q: Req, c: Config, p: Port, now: number): Promise<Answer> {
  const t = await open<{ n: string; m: number; p: string; sub: string }>(p, c.key, "t", q.query.ticket, now);
  if (!t || !t.sub || !onContent(q.query.back, c) || !(t.m > now)) return respond(400, "Open the document again.");
  // Removed in the ticket's minute.
  const isGone = await gone(p, t);
  if (isGone) return respond(400, GONE);
  const nonces = q.cookies[NONCE(c)] || [];
  // A good ticket and no nonce at all: the browser kept no cookie that the frame set.
  if (!nonces.length) return unsupported(c, 400);
  // Only a nonce that the gate made (a document's script can set a cookie of this name, with a value that it knows).
  let mine = false;
  for (let i = 0; i < nonces.length; i++) {
    const made = await open(p, c.key, "n", nonces[i], now);
    const hashed = await p.sha256(nonces[i]);
    if (made && same(hashed, t.n)) mine = true;
  }
  if (!mine) return respond(400, "Open the document again.");
  const memVal = await seal(p, c.key, "m", { p: t.p, sub: t.sub }, t.m);
  const markVal = await seal(p, c.key, "d", {}, now + 20);
  return hop(c, q.query.back, [
    cookie(c, MEMBER(c), memVal, t.m - now, "None", c.content),
    cookie(c, NONCE(c), markVal, 20, "None", c.content),
  ]);
}

// ---------------------------------------------------------------- what follows a request

// Sign-out's order, where only members come in. The page that asks "out" keeps it (Erga's: server/identity/sign-in.ts):
//
//   1. the page's answer asks "out": the gate's cookies on the shell end, and the mark that this browser signed out
//      is set (`OUT`: the next sign-in asks the provider which account)
//   2. the page's hidden frame on the accept host: the content's member cookie ends, in the shell's partition (the
//      frame needs that cookie)
//   3. the page's tab goes to the accept host's sign-out: the member cookie that a document's own tab keeps ends,
//      under the documents' site. (Documents on the shell's site: no step 2 or 3.)
//   4. the tab comes to SIGNED_OUT_AT with `?end`, where Erga's answer asks "end": on to the provider's own sign-out,
//      where it has one (Idp.end), which comes back to SIGNED_OUT_AT. Behind Access `pass` sends the tab to Access's
//      own sign-out there instead, on the shell's host (Cloudflare answers it, before the gate): last, since each
//      step before it is behind Access.
//   5. SIGNED_OUT_AT: Erga's page that says so, which goes on with no proof. A page of the app would sign the person
//      in again at once.

/**
 * What Erga's answer asks of the gate (the header x-erga-gate), on the shell: Erga authorizes, and only the gate signs.
 * Null: nothing (the mount still removes the header). Else what to change in the answer.
 *
 *   code <grant>           POST /oauth/authorize, approved: 302 back to the app with a code for the grant
 *   deny                   POST /oauth/authorize, refused: 302 back to the app with access_denied
 *   token <grant> <end>    a person's POST: an agent token for the grant, until `end` (seconds), in x-erga-token
 *   out                    sign-out: the shell's cookies end (the steps after it: above). Erga asks it too for a
 *                          request whose sign-in is from before its person's last sign-out: the gate keeps no state,
 *                          and takes that cookie for good until its end, so Erga refuses it (the cookie's `i`) and
 *                          has the browser's cookies end
 *   end                    the tab of a sign-out, at SIGNED_OUT_AT: 302 to the provider's own sign-out, where the one
 *                          provider has one (Idp.end), which sends the tab back to SIGNED_OUT_AT. Else nothing
 *
 * The first three need a person here in a browser (never an agent: an agent makes no token), on the shell. `who`: the
 * caller the gate found for this request.
 */
export async function after(
  q: Req,
  c: Config,
  p: Port,
  ask: string | null | undefined,
  who: Caller
): Promise<{ status?: number; headers: Record<string, string>; cookies: string[] } | null> {
  if (!ask || q.host != c.shell) return null;
  const now = Math.floor(q.now / 1000);
  const parts = ask.split(" ");
  const verb = parts[0];
  const g = parts[1];
  const end = parts[2];
  if (verb == "out")
    return {
      headers: {},
      cookies: [cookie(c, SHELL(c), "", 0, "Lax"), endMember(c), endState(c)].concat(
        c.idp == "access" ? [] : [cookie(c, OUT(c), "1", 30 * 24 * HOUR, "Lax")]
      ),
    };
  if (verb == "end") {
    const idps = c.idp == "access" ? {} : c.idp;
    const names = Object.keys(idps);
    const end = names.length == 1 ? idps[names[0]].end : undefined;
    if (!end || q.method != "GET" || q.path != SIGNED_OUT_AT) return null;
    const back = `${scheme(c)}${c.shell}${SIGNED_OUT_AT}`;
    return {
      status: 302,
      headers: Object.assign({ location: withQuery(end, { client_id: idps[names[0]].client, post_logout_redirect_uri: back }) }, NO_STORE),
      cookies: [],
    };
  }
  if (verb == "refresh" && c.oauth && c.idp != "access" && who.kind == "agent" && q.method == "POST" && q.path == REFRESH) {
    const rGone = await gone(p, who);
    if (rGone) return null;
    const v = await seal(p, c.key, "v", { p: who.p, sub: who.sub, g: who.g, x: who.x }, now + 60);
    return { headers: Object.assign({ [TOKEN]: v }, NO_STORE), cookies: [] };
  }
  // (And only for the shell's own page: a credential is never made for another origin's request. Nor for a person
  // whom only a member cookie names, with no `i`: they did not sign in here.)
  if (who.kind != "person" || who.i == null || q.method != "POST" || c.idp == "access" || elsewhere(q, c)) return null;
  // A removed person makes no credential.
  const isGone = await gone(p, who);
  if (isGone) return null;
  const days = now + (c.grantDays != null ? c.grantDays : 30) * 24 * HOUR;
  const a = c.oauth && q.path == "/oauth/authorize" ? asked(q, c) : null;
  // The answer to the app names its issuer, this server (RFC 9207), as the metadata says it does.
  const back = (o: Record<string, string>) => ({
    status: 302,
    headers: Object.assign(
      { location: withQuery(a!.redirect, Object.assign(o, a!.state ? { state: a!.state } : {}, { iss: `${scheme(c)}${c.shell}` })) },
      NO_STORE
    ),
    cookies: [],
  });
  if (verb == "deny" && a) return back({ error: "access_denied" });
  if (!g || !B64.test(g) || g.length > 64) return null;
  if (verb == "code" && a) {
    const code = await seal(p, c.key, "c", { p: who.p, sub: who.sub, g, k: a.client, r: a.redirect, ch: a.challenge, u: days }, now + 60);
    return back({ code });
  }
  if (verb == "token" && Number(end) > now) {
    const tok = await seal(p, c.key, "a", { p: who.p, sub: who.sub, g }, Math.min(Number(end), days));
    return {
      headers: Object.assign({ [TOKEN]: tok }, NO_STORE),
      cookies: [],
    };
  }
  return null;
}
