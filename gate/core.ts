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
//              callback and no shell cookie of its own).
//   content    the documents' domain (<id>.<content>). Document hosts hold zero credentials and serve only the public
//              parent-fetch loader and service worker, so every content-host request goes on as nobody.
//
// Every value is `<kind>.<claims>.<HMAC>` (seal), under the one edge key:
//
//   s  shell cookie   the person (provider, subject, email, name), 30 days (Config.hours). __Host-, HttpOnly, Lax.
//   i  sign-in state  the state, the PKCE verifier and where to go after, 10 minutes. __Host-, HttpOnly, Lax.
//   a  agent token    the person and a grant's ID, 1 hour (or the time its person chose, on the page). A bearer token.
//                     From a code: with the mark of the code's exchange that made it (`x`).
//   c  code           the person and the grant, with the client, its redirect and its PKCE challenge, 60 seconds.
//   w  wire           the caller, from CloudFront's request function to its response function, 60 seconds
//                     (gate/mounts/aws/cloudfront.ts, WIRE).
//   r  refresh grant  the same as the token, with the client, until the grant's end.
//   q  refresh pass   the gate's short pass to Erga to confirm a refresh grant is still live.
//
// What answers a request with no proof, where not everyone may come in: only these. Anything else is a 401 or a 404,
// and nothing else goes on to Erga.
//
//   the agents' metadata, /oauth/token,   an agent's app has no proof before its token. The token endpoint gives one
//   /oauth/register                       only for a code with its PKCE verifier, or for a refresh grant; register
//                                         keeps nothing, and takes only redirects that authorize takes anyway.
//   /_edge/sign-in, /_edge/callback       where a proof is made. The callback counts only with the browser's state.
//   a document's host (<id>.<content>)    on as nobody: serves only the public parent-fetch loader and service worker.
//   a custom domain (Config.sites)        its published site, as nobody: an admin published it there, for everyone.
//                                         Erga answers nothing else at that host (server/app.ts).
//
// Removal (an admin took a person's access away before their proofs end): every value that lets a person through
// names them (the shell cookie, a token, a code, a grant). Inside Erga's Worker (Cloudflare SSO and the EC2 private
// listener), Erga's directory feeds `Port.denied` (server/identity/mount.ts), so the gate refuses a removed person at
// once and ends their shell cookie. On AWS CloudFront there is no edge deny list (the KeyValueStore holds only the edge
// signing key): a removed person's existing cookie is refused at Erga's server on the next request
// (server/identity/admit.ts -> 401 on APIs, live WebSockets closed, and 302 with x-erga-gate: out to clear the cookie on
// pages).
//
// Behind Cloudflare Access, Access must let the paths through that carry no proof of its own (`ACCESS_OPEN`): `/api/health`.
// Every other path of the shell comes with Access's proof, or goes nowhere.
// A gate in front proves itself to Erga with a key (`front`): Erga answers no request without it.
//
// Framing: a frame is never sent to sign in (a provider refuses to be framed, and a sign-in cookie set in a frame is
// lost). A person's request that changes something counts only from the shell's own pages (`elsewhere`).
//
// Trap: the gate's cookies and tokens never reach Erga (`GATE_COOKIES`; a mount drops them and Authorization; behind
// Access, Access's proof too: its header and its cookies). Erga hears only the caller, in a header that the mount
// always writes itself.
//
// Trap: CloudFront Functions (cloudfront-js-2.0) runs this file directly with no Babel lowering (gate/build.ts checks
// each bundle with Vite's parseAst): no spread, destructuring, default params, ?., ??, for...of, bare catch {}, or
// unsettled await.

import {
  agentAfter,
  agentBlocked,
  type AgentMode,
  agents,
  asked,
  DEVICE_AUTH,
  DEVICE_DONE,
  DEVICE_POLL,
  FORM,
  privateGate,
  REFRESH,
  RESOURCE,
  SERVER,
} from "./agents.ts";
import {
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
  isContent,
  isPage,
  local,
  NOBODY,
  OUT,
  open,
  parseForm,
  respond,
  same,
  scheme,
  seal,
  SHELL,
  SIGN_IN_DAYS,
  SIGN_IN_DAYS_MAX,
  STATE,
  to,
  TOKEN,
  typed,
  withQuery,
} from "./http.ts";

export { EXCHANGE, formOf, front, GATE_COOKIES, isPage, open, parseForm, respond, seal, SIGN_IN_DAYS, SIGN_IN_DAYS_MAX, TOKEN, typed };
export { agents, allowedRedirect, clientLabel, type AgentMode } from "./agents.ts";
export { DEVICE_AUTH, DEVICE_DONE, DEVICE_POLL, FORM, REFRESH, RESOURCE, SERVER };

// Optional compile-time flags injected only by gate/build.ts for CloudFront Functions (always undefined elsewhere).
declare const GATE_ACCESS: boolean | undefined;
declare const GATE_AGENTS_OFF: boolean | undefined;
declare const GATE_OPEN: boolean | undefined;
declare const GATE_OAUTH_AS: boolean | undefined;
declare const GATE_OAUTH_UI: boolean | undefined;
declare const GATE_PRIVATE: boolean | undefined;
declare const GATE_PRIVATE_LOCAL: boolean | undefined;
declare const GATE_LOGOUT_PARAM: string | undefined;
declare const GATE_NO_DENY: boolean | undefined;
declare const GATE_NO_SITES: boolean | undefined;
declare const GATE_NO_HEALTH: boolean | undefined;
declare const GATE_NO_CHOOSER: boolean | undefined;
declare const GATE_NO_END: boolean | undefined;
declare const GATE_NO_MORE: boolean | undefined;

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
  /** Query parameter for the return address on `end` (default `post_logout_redirect_uri`, e.g. `logout_uri`). */
  logoutParam?: string;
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
  /** External agents: off (blocked), bridge (pasted/Access grants, no OAuth AS), or oauth (full MCP OAuth 2.1 AS). */
  agents: AgentMode;
  /** OAuth redirect URIs an agent's app may use, besides this computer's (loopback). */
  redirects?: string[];
  /** Deploy-trusted redirect URIs (subset of allowed redirects) that may silently receive a documents-only code on top-level GET /oauth/authorize. */
  trustedRedirects?: string[];
  /** Optional private agent host (AWS PrivateLink): serves only agent OAuth/MCP endpoints with matching issuer while /oauth/authorize stays on shell. */
  privateHost?: string;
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
export type Caller = Proven;

export interface Req {
  method: string;
  /** The Host header, lowercase. */
  host: string;
  path: string;
  /** The query, decoded (the first value of each name). */
  query: Record<string, string>;
  /** True when two different raw query parameter names decode to the same key. */
  dupQuery?: boolean;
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
  /** On to Erga, with the caller; `cookies`: for the mount to add to Erga's answer. */
  | { do: "forward"; caller: Caller; cookies: string[] }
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

/** The gate's own paths, and those of MCP's authorization server that are open with no proof. */
const EDGE = "/_edge/";
export const SIGN_IN = "/_edge/sign-in";
export const CALLBACK = "/_edge/callback";
/** The server's health report (Config.health). */
export const HEALTH = "/api/health";
/**
 * Where a sign-out ends: answered directly by the gate where only members come in (`pass`), so no unauthenticated
 * request reaches Erga. With `?end` and a single OIDC provider that publishes `Idp.end`, redirects straight to the
 * provider's own sign-out and back here.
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
 * Behind Cloudflare Access: the path of the shell's host that the Access application lets through with no sign-in
 * (a bypass policy for everyone): `/api/health` (read-only deploy health report checked by each instance's cloud
 * deployer and `bun erga status`; names only release/checks, nothing of a person or a document).
 * Agents authenticate directly through Cloudflare Access Managed OAuth, so /mcp, /api/* (except /api/health),
 * WebSockets, and OAuth metadata stay behind Access.
 */
export const ACCESS_OPEN = [HEALTH];

/** The header a gate in front proves itself to Erga with: the key that the deploy gave both. Never from outside. */
export const FRONT = "x-erga-front";
/** The header the EC2 private agent listener proves itself to Erga with (AWS PrivateLink). Never from outside. */
export const PRIVATE = "x-erga-private";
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
 * Trap: plain text, as PATTERNS above, so CloudFront functions don't retain unused header constants.
 */
export const GATE_HEADERS = [
  "x-erga-caller",
  "x-erga-gate",
  "x-erga-form",
  "x-erga-token",
  "x-erga-front",
  "x-erga-private",
  "x-erga-wire",
  "x-erga-exchange",
  "x-erga-identity",
];

// ---------------------------------------------------------------- the gate

/** The gate's answer to a request: its three parts in turn (see the top). */
export async function gate(q: Req, c: Config, p: Port): Promise<Answer> {
  if (q.dupQuery) return respond(400, "Bad request");
  if (c.privateHost && q.host == c.privateHost) return await privateGate(q, c, p, callerOf, unauthorized);
  const ag = await agents(q, c, p);
  if (ag) return ag;
  const ed = await edge(q, c, p);
  if (ed) return ed;
  return await pass(q, c, p);
}

/** The gate's own addresses: its paths (/_edge/...). */
const own = (q: Req) => q.path.startsWith(EDGE);

const notFound = () => respond(404, "Not found");

/** A request to any address but the gate's own and the agents' open ones: an answer, or on to Erga with the caller. */
export async function pass(q: Req, c: Config, p: Port): Promise<Answer> {
  const now = Math.floor(q.now / 1000);
  // (On CloudFront `edge` is another function's. An address of the gate's own never goes on, whatever sent it here.)
  if (own(q)) return notFound();
  if (q.dupQuery) return respond(400, "Bad request");
  // Document pages hosts serve only the public parent-fetch loader and /erga-sw.js (zero credentials, zero document content).
  if (isContent(q.host, c)) return forward(NOBODY);
  // Custom domain's published site goes on as nobody; any other unknown host is 404.
  if (q.host != c.shell)
    return !(typeof GATE_NO_SITES != "undefined" && GATE_NO_SITES) && c.sites && c.sites.includes(q.host) ? forward(NOBODY) : notFound();
  if (
    !(typeof GATE_NO_HEALTH != "undefined" && GATE_NO_HEALTH) &&
    c.health &&
    (q.method == "GET" || q.method == "HEAD") &&
    q.path == c.health
  )
    return forward(NOBODY);
  const who = await callerOf(q, c, p, now);
  if (who == "gone") {
    if (typeof GATE_NO_DENY != "undefined" && GATE_NO_DENY) return unauthorized(c);
    else {
      const clear = (typeof GATE_ACCESS == "undefined" ? c.idp == "access" : GATE_ACCESS) ? [] : [cookie(c, SHELL(c), "", 0)];
      return respond(401, GONE, {}, clear);
    }
  }
  if (who == "bad") return unauthorized(c, BEARER.test(q.headers.authorization || ""));
  if (typeof GATE_OAUTH_AS == "undefined" ? c.agents == "oauth" && c.idp != "access" : GATE_OAUTH_AS && !GATE_ACCESS) {
    if (q.method == "POST" && q.path == REFRESH) return who.kind == "agent" ? forward(who) : unauthorized(c);
    if (q.method == "POST" && (q.path == DEVICE_AUTH || q.path == DEVICE_POLL)) return forward(NOBODY);
  }
  if (who.kind == "person" && elsewhere(q, c)) return respond(403, "Only this site's own pages may do this.");
  if (
    typeof GATE_OAUTH_UI == "undefined"
      ? (c.agents == "oauth" || !!c.privateHost) && c.idp != "access"
      : (GATE_OAUTH_UI || GATE_PRIVATE) && !GATE_ACCESS
  ) {
    if (
      ((typeof GATE_AGENTS_OFF == "undefined" ? c.agents != "off" : !GATE_AGENTS_OFF) ||
        (typeof GATE_PRIVATE_LOCAL == "undefined" ? !!c.privateHost : GATE_PRIVATE_LOCAL)) &&
      who.kind == "agent" &&
      (q.path == "/oauth/authorize" ||
        ((typeof GATE_OAUTH_AS == "undefined" ? c.agents == "oauth" : GATE_OAUTH_AS) && /^\/oauth\/device(\/done)?$/.test(q.path)))
    )
      return respond(403, "Not for an agent.");
    if (q.path == "/oauth/authorize") {
      if (!/^(GET|HEAD|POST)$/.test(q.method)) return respond(405, "GET or POST only");
      if (who.kind != "person") return isPage(q) ? toSignIn(q, c) : unauthorized(c);
      if (typeof GATE_OAUTH_UI == "undefined" || GATE_OAUTH_UI)
        return asked(q, c) ? forward(who) : respond(400, "This authorization request isn't valid.");
      return forward(who);
    }
  }
  if (q.method == "GET" && q.path == SIGNED_OUT_AT) {
    if (typeof GATE_ACCESS == "undefined" ? c.idp == "access" : GATE_ACCESS) return to("/cdn-cgi/access/logout");
    if (who.kind == "none" && !(typeof GATE_OPEN == "undefined" ? c.open : GATE_OPEN)) {
      if (!(typeof GATE_NO_END != "undefined" && GATE_NO_END) && "end" in q.query) {
        const idps = c.idp as Record<string, Idp>;
        const names = Object.keys(idps);
        const idp = names.length == 1 ? idps[names[0]] : undefined;
        if (idp && idp.end) {
          const param = typeof GATE_LOGOUT_PARAM == "undefined" ? idp.logoutParam || "post_logout_redirect_uri" : GATE_LOGOUT_PARAM;
          const query: Record<string, string> = { client_id: idp.client };
          query[param] = `${scheme(c)}${c.shell}${SIGNED_OUT_AT}`;
          return to(withQuery(idp.end, query));
        }
      }
      // Trap: keep the HTML inline here (not a module-level const) so bundles that omit `pass` (edge, agents, lambda) don't retain it.
      return respond(
        200,
        '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Signed out · Erga</title>' +
          "<style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;max-width:34em;margin:12vh auto;padding:0 1em}h1{font-size:1.5em}</style>" +
          '<h1>You signed out</h1><p><a href="/">Sign in again</a></p></html>',
        {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
        }
      );
    }
  }
  if (who.kind == "none" && !(typeof GATE_OPEN == "undefined" ? c.open : GATE_OPEN)) return isPage(q) ? toSignIn(q, c) : unauthorized(c);
  if (agentBlocked(q, c)) return notFound();
  return forward(who);
}

const unauthorized = (c: Config, invalid?: boolean, host?: string) =>
  respond(401, "Sign in first.", {
    "www-authenticate": `${
      (typeof GATE_OAUTH_AS == "undefined" ? c.agents == "oauth" : GATE_OAUTH_AS) ||
      ((typeof GATE_PRIVATE_LOCAL == "undefined" ? true : GATE_PRIVATE_LOCAL) && host)
        ? `Bearer resource_metadata="${scheme(c)}${host || c.shell}${RESOURCE}"`
        : 'Bearer realm="erga"'
    }${invalid ? ', error="invalid_token"' : ""}`,
  });

/**
 * Off to sign in, and back to this address. Never a frame: it gets the 401 (a provider refuses to be framed, and a
 * sign-in cookie set in a frame is lost). Under Access there is no sign-in of the gate's: Access signs in before it.
 */
const toSignIn = (q: Req, c: Config) =>
  (typeof GATE_ACCESS == "undefined" ? c.idp == "access" : GATE_ACCESS) || framed(q)
    ? unauthorized(c)
    : to(
        withQuery(!(typeof GATE_NO_CHOOSER != "undefined" && GATE_NO_CHOOSER) && c.chooser != null ? c.chooser : SIGN_IN, {
          next: withQuery(q.path, q.query),
        })
      );

const BEARER = /^Bearer(?:\s|$)/i;

export async function callerOf(q: Req, c: Config, p: Port, now?: number): Promise<Proven | "bad" | "gone"> {
  const t = now != null ? now : Math.floor(q.now / 1000);
  const auth = q.headers.authorization || "";
  let who: Proven = NOBODY;
  if (typeof GATE_ACCESS == "undefined" ? c.idp == "access" : GATE_ACCESS) {
    if (p.access) who = p.access(q, c, t);
    if (c.agents == "off" && who.kind == "agent") return "bad";
  } else if (BEARER.test(auth)) {
    if (
      (typeof GATE_AGENTS_OFF == "undefined" ? c.agents != "off" : !GATE_AGENTS_OFF) ||
      (typeof GATE_PRIVATE_LOCAL == "undefined" ? !!c.privateHost : GATE_PRIVATE_LOCAL)
    ) {
      if ((typeof GATE_AGENTS_OFF == "undefined" ? c.agents == "off" : GATE_AGENTS_OFF) && !(c.privateHost && q.host == c.privateHost))
        return "bad";
      const m = /^Bearer\s+(\S+)\s*$/i.exec(auth);
      if (!m) return "bad";
      const isRef =
        ((typeof GATE_OAUTH_AS == "undefined" ? c.agents == "oauth" : GATE_OAUTH_AS) ||
          ((typeof GATE_PRIVATE_LOCAL == "undefined" ? !!c.privateHost : GATE_PRIVATE_LOCAL) && q.host == c.privateHost)) &&
        q.method == "POST" &&
        q.path == REFRESH;
      const a = await open<{ p: string; sub: string; g: string; x?: string }>(p, c.key, isRef ? "q" : "a", m[1], t);
      if (!a) return "bad";
      who = { kind: "agent", p: a.p, sub: a.sub, g: a.g, x: a.x };
    } else {
      return "bad";
    }
  } else {
    const s = await each<Identity & { i: number }>(p, c.key, "s", q.cookies[SHELL(c)], t);
    if (s) who = { kind: "person", p: s.p, sub: s.sub, email: s.email, name: s.name, i: s.i, e: s.e };
  }
  if (
    !(typeof GATE_NO_DENY != "undefined" && GATE_NO_DENY) &&
    (who.kind == "person" ||
      (((typeof GATE_AGENTS_OFF == "undefined" ? c.agents != "off" : !GATE_AGENTS_OFF) ||
        (typeof GATE_PRIVATE_LOCAL == "undefined" ? !!c.privateHost : GATE_PRIVATE_LOCAL)) &&
        who.kind == "agent"))
  ) {
    const isGone = await gone(p, who);
    if (isGone) return who.kind == "person" ? "gone" : "bad";
  }
  return who;
}

/** What a removed person reads. */
const GONE = "Your access to this server was removed. Ask one of its admins.";

/** The gate's own addresses (`own`): an answer, each time. Null: another address. */
export async function edge(q: Req, c: Config, p: Port): Promise<Answer | null> {
  if (!own(q)) return null;
  if (q.dupQuery) return respond(400, "Bad request");
  const now = Math.floor(q.now / 1000);
  const shell = !(typeof GATE_ACCESS == "undefined" ? c.idp == "access" : GATE_ACCESS) && q.host == c.shell;
  if (q.method != "GET") return notFound();
  if (shell && q.path == SIGN_IN) return await signIn(q, c, p, now);
  if (shell && q.path == CALLBACK) return await callback(q, c, p, now);
  return notFound();
}

// ---------------------------------------------------------------- sign-in

/** /_edge/sign-in?next=&idp=[&x=]: off to the issuer, with the state cookie. */
async function signIn(q: Req, c: Config, p: Port, now: number): Promise<Answer> {
  const idps = c.idp as Record<string, Idp>;
  const names = Object.keys(idps);
  const name = q.query.idp != null ? q.query.idp : names.length == 1 ? names[0] : "";
  const idp = Object.prototype.hasOwnProperty.call(idps, name) ? idps[name] : null;
  if (!idp) return notFound();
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
  const state = await seal(p, c.key, "i", { s, v, x: local(q.query.next), p: name, t: x }, now + 600);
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
    typeof GATE_NO_MORE != "undefined" && GATE_NO_MORE ? {} : idp.more || {}
  );
  const at = withQuery(idp.authorize, params);
  return to(at, [cookie(c, STATE(c), state, 600)]);
}

interface State {
  s: string;
  v: string;
  x: string;
  p: string;
  t: string;
}

/** The end of a sign-in's state cookie: in each answer that ends a sign-in (a mount's too, when the exchange fails). */
export const endState = (c: Config) => cookie(c, STATE(c), "", 0);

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
    if (!(typeof GATE_NO_DENY != "undefined" && GATE_NO_DENY)) {
      const isGone = await gone(p, s);
      if (isGone) return respond(401, GONE, {}, [cookie(c, SHELL(c), "", 0)]);
    }
    return to("/");
  }
  const clear = [endState(c)];
  if (q.query.error || !q.query.code)
    // The issuer said no. With one issuer, a page says so: any address of the site would start the same sign-in again.
    return !(typeof GATE_NO_CHOOSER != "undefined" && GATE_NO_CHOOSER) && c.chooser != null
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
 * The callback's end, after the mount traded the code: the shell cookie, and on to where the sign-in started (`next`:
 * another path of this site instead). It checks the callback's state again itself: an identity counts only on the
 * request that proved its sign-in. A person on the deny list gets a page that says so.
 */
export async function signedIn(q: Req, c: Config, p: Port, id: Identity, next?: string): Promise<Answer> {
  const now = Math.floor(q.now / 1000);
  let st: State | null = null;
  if (
    q.method == "GET" &&
    q.host == c.shell &&
    q.path == CALLBACK &&
    !(typeof GATE_ACCESS == "undefined" ? c.idp == "access" : GATE_ACCESS)
  )
    st = await stateOf(q, c, p, now);
  const expired = "This sign-in expired. Start again.";
  if (!st) return respond(400, expired);
  // Another issuer's identity than the sign-in's, or nobody's: the sign-in is over, and its state with it.
  if (st.p != id.p || !id.sub || typeof id.sub != "string") return respond(400, expired, {}, [endState(c)]);
  // The issuer knows them, and an admin removed them: no cookie, and a page that says so (sent on, they would start
  // the sign-in again).
  if (!(typeof GATE_NO_DENY != "undefined" && GATE_NO_DENY)) {
    const isGone = await gone(p, { p: id.p, sub: id.sub.slice(0, 200) });
    if (isGone) return respond(403, GONE, {}, [endState(c)]);
  }
  const cookies = await signInCookies(q.now, c, p, id);
  return to(local(next != null ? next : st.x), cookies.concat([endState(c), cookie(c, OUT(c), "", 0)]));
}

/**
 * A sign-in's shell cookie naming `id`, for the cookie's hours.
 * (`signedIn` sets it. Local development's sign-in, which has no issuer, calls this itself: server/identity.)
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
  return [cookie(c, SHELL(c), shellVal, e - now)];
}

// ---------------------------------------------------------------- what follows a request

// Sign-out's order, where only members come in. The page that asks "out" keeps it (Erga's: server/identity/sign-in.ts):
//
//   1. the page's answer asks "out": the gate's cookies on the shell end, and the mark that this browser signed out
//      is set (`OUT`: the next sign-in asks the provider which account)
//   2. the tab comes to SIGNED_OUT_AT with `?end`, which `pass` answers directly: on to the provider's own sign-out
//      where it has one (`Idp.end`), which comes back to SIGNED_OUT_AT. Behind Access `pass` sends the tab to Access's
//      own sign-out instead, on the shell's host (Cloudflare answers it, before the gate).
//   3. SIGNED_OUT_AT: answered directly by `pass` with the signed-out page, never forwarding an unauthenticated request
//      to Erga. A page of the app would sign the person in again at once.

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
  if (!ask) return null;
  const parts = ask.split(" ");
  const verb = parts[0];
  if (q.host == c.shell && verb == "out")
    return {
      headers: {},
      cookies: (typeof GATE_ACCESS == "undefined" ? c.idp == "access" : GATE_ACCESS)
        ? []
        : [cookie(c, SHELL(c), "", 0), endState(c), cookie(c, OUT(c), "1", 30 * 24 * HOUR)],
    };
  if (
    (typeof GATE_AGENTS_OFF == "undefined" ? c.agents != "off" : !GATE_AGENTS_OFF) ||
    (typeof GATE_OAUTH_UI == "undefined" ? !!c.privateHost : GATE_OAUTH_UI) ||
    (typeof GATE_PRIVATE_LOCAL == "undefined" ? !!c.privateHost : GATE_PRIVATE_LOCAL)
  ) {
    return await agentAfter(q, c, p, parts, who, Math.floor(q.now / 1000));
  }
  return null;
}
