// Who is asking: the one function the rest of the app calls, request -> Session | null. The gate found the caller
// (caller.ts: it checked the proof, and Erga never sees one); this file says who that caller is here, and what they
// come with:
//
//   - an agent, by its token: the person of its grant (grants.ts), as their agent (Session.agent), within the grant's
//     scope: admin power only with the admin scope, one document only with the document scope. The grant's row is
//     read on every request. An agent whose grant isn't good (revoked, ended, another person's) is nobody, and the
//     app refuses its request before any route (`refusedAgent`);
//   - a person, by their sign-in: their account, found by the issuer and its subject for them (accounts.ts makes the
//     account at the first sign-in). Only users may sign in (users.ts), and a sign-in lasts only while its person
//     still is one, and until they sign out (Users.endSessions ends every sign-in made before it, on every device:
//     the caller says when its sign-in was made). The gate keeps no state, and no list of people: it still takes an
//     ended sign-in's cookie for good, so the app's answer asks the gate to end that browser's cookies (`signedOut`).
//     With the admins' re-check (the setting sign_in_recheck_hours), a sign-in older than its hours is nobody's too,
//     and its page goes by the provider again (`tooOld`); an agent's grant is good only while its person's last
//     sign-in is younger than those hours (grants.ts, directory/recheck.ts);
//   - nobody the gate knows, in a request of the server's own browser: while it renders a document's page in the viewer
//     for an agent (view_page), Erga answers its requests for Erga's own addresses in process (worker/render.ts),
//     and marks each request that the viewer's own page made (`viewRequest`). The mark names the person and one
//     document. It signs them in only on that document's own paths (its viewer and its API), never with admin power
//     and never with their agent (Session.view). It runs an agent's code, so it acts as an agent (whoOf) and makes no
//     token. Anywhere else it signs in nobody.
//
// Trap: the mark is on the Request object, in this isolate's memory. No header, cookie or address can make one, so
// nothing from outside can. Never read it from the request's content.
//
// In local development the gate's issuer is "dev" (mount.ts signs each request in as the person a tab names with
// ?user=Ada, else as the dev login, unless the browser signed in or out itself): its subject is the account's login.
// It counts on this machine only.

import { ACCESS_SIGN_OUT, CALLER, type Proven, SIGN_IN } from "../../gate/core.ts";
import type { Users } from "../directory/index.ts";
import { type Platform, type Session, whoOf } from "../platform.ts";
import { redirect } from "../http.ts";
import { safeNext } from "../pages/index.ts";
import { asking, callerOf, DEV, providerFor } from "./caller.ts";
import { agentModeOf, isAccessMode } from "./mode.ts";

/** Asked more than once for one request (the route, then the account corner): worked out once. */
const sessions = new WeakMap<Request, Promise<Session | null>>();

/** Who is asking, if anyone: see the top of this file. */
export function sessionOf(platform: Platform, request: Request): Promise<Session | null> {
  let session = sessions.get(request);
  if (!session) sessions.set(request, (session = admit(platform, request)));
  return session;
}

/** Whether the request is an agent's whose grant isn't good: the app answers it 401, whatever it asks. */
export const refusedAgent = async (platform: Platform, request: Request) =>
  callerOf(request).kind == "agent" && !(await sessionOf(platform, request));

async function admit(platform: Platform, request: Request): Promise<Session | null> {
  const url = new URL(request.url);
  // The server's own browser first: its request is never who a header names.
  const mark = views.get(request);
  if (mark) return view(platform, mark, url);
  const who = callerOf(request);
  if (who.kind == "agent") return agent(platform, request, who, url);
  if (who.kind == "person") return person(platform, request, who, url);
  return null;
}

/** The requests that came with a sign-in from before their person's last sign-out. */
const ended = new WeakSet<Request>();

/**
 * The app's answer to a request, which asks the gate to end the browser's cookies when the request came with an ended
 * sign-in (another browser of the person who signed out, or a copy of the cookie). Without it, that browser's pages go
 * around in a loop behind a gate in front: the gate lets it in, the server sends it to sign in, and the gate has
 * signed it in already.
 */
export const signedOut = <A extends Parameters<typeof asking>[0]>(platform: Pick<Platform, "signIn">, request: Request, answer: A) => {
  const again = old.get(request);
  if (again != null) return again ? redirect(again, 302, { "Cache-Control": "no-store" }) : answer;
  if (!ended.has(request)) return answer;
  const page = request.method == "GET" && /^(document|iframe|frame)$/.test(request.headers.get("sec-fetch-dest") ?? "");
  const url = new URL(request.url);
  const here = safeNext(url.pathname + url.search);
  // Behind Cloudflare Access the gate has no cookie to end, and Access's token for this browser stays as old as it is.
  // So a page goes by Access's own sign-out and back to the same address (`returnTo`: an application's own domain,
  // Cloudflare's session management docs): Access signs the person in again, with a new token, if they still may.
  if (isAccessMode(platform.signIn))
    return page
      ? redirect(`${ACCESS_SIGN_OUT}?returnTo=${encodeURIComponent(url.origin + here)}`, 302, { "Cache-Control": "no-store" })
      : answer;
  if (answer.status < 400) return asking(answer, "out");
  // Trap: CloudFront runs no viewer-response function on an origin's answer of 400 or more (seen on a real
  // distribution, 2026-11-19): the ask would reach the browser, and the cookies stay. So a page gets the same address
  // again, as a redirect that asks; any other request keeps its refusal, with no ask (its next page ends the cookies).
  if (!page) return answer;
  return asking(redirect(here, 302, { "Cache-Control": "no-store" }), "out");
};

/**
 * The requests that came with a sign-in older than the admins' re-check (sign_in_recheck_hours). A page of the app's
 * own: the address that signs its person in again, at the same provider, and comes back to it. Any other: "", and it
 * keeps the answer that nobody gets.
 */
const old = new WeakMap<Request, string>();
const HOUR = 3_600_000;

/**
 * Whether the sign-in is older than the admins' re-check. A page load asks from half its hours on, so that few open
 * documents meet the end: nothing renews a sign-in under a page that stays open. Never behind Cloudflare Access or
 * AWS's load balancer: the session is theirs, and its length is the re-check there (directory/recheck.ts).
 *
 * Trap: a page under /auth/ is a step of the sign-in itself (the chooser after Cancel, a refusal's page), and a
 * document's own origin has no sign-in: neither is ever sent to the provider, or a sign-in that fails goes round.
 */
function tooOld(platform: Platform, request: Request, url: URL, who: { p: string; i: number }, recheck: string | null): boolean {
  // (Its row came with the account's, in the one query of a person's request: read live, on every isolate.)
  const hours = platform.directory.recheck.hours(recheck);
  if (hours == null) return false;
  const page =
    request.method == "GET" &&
    request.headers.get("sec-fetch-dest") == "document" &&
    !url.pathname.startsWith("/auth/") &&
    !url.hostname.endsWith(`.${platform.pagesDomain(url)}`);
  if (Date.now() - who.i < (page ? hours / 2 : hours) * HOUR) return false;
  const start = platform.signIn.mode == "oauth" ? `/auth/${who.p}` : SIGN_IN;
  old.set(request, page ? `${start}?next=${encodeURIComponent(safeNext(url.pathname + url.search))}` : "");
  return true;
}

/** Whether the caller is of local development's issuer (mount.ts), which a gate in front never is: it counts on this machine only. */
const ofDev = (platform: Platform, who: { p: string }) => platform.signIn.mode == "oauth" && who.p == DEV;

/** The account a person's sign-in is (with live `users.sessions` cutoff): by the issuer's subject; locally, the dev issuer's subject is the login. */
async function accountOf(
  platform: Platform,
  who: { p: string; sub: string },
  url: URL
): Promise<{ login: string; sessionsEnded: number; recheck: string | null; checked: number | null } | null> {
  if (ofDev(platform, who)) return platform.dev(url) ? { login: who.sub, sessionsEnded: 0, recheck: null, checked: null } : null;
  const id = await platform.directory.identities.find(providerFor(platform, who), who.sub);
  return id ? { login: id.login, sessionsEnded: id.sessionsEnded, recheck: id.recheck, checked: id.lastUsed } : null;
}

async function person(platform: Platform, request: Request, who: Extract<Proven, { kind: "person" }>, url: URL): Promise<Session | null> {
  const dev = platform.dev(url);
  const account = await accountOf(platform, who, url);
  if (!account) return null;
  // Their sign-out since ended it, on every device and every isolate at once (`users.sessions`
  // read live with `identities` in the same query). Not local development's issuer: mount.ts makes its sign-in anew
  // for each request.
  if (!ofDev(platform, who) && who.i <= account.sessionsEnded) {
    ended.add(request);
    return null;
  }
  if (!ofDev(platform, who) && tooOld(platform, request, url, who, account.recheck)) return null;
  const { login } = account;
  // Their first name, as the pages call them; locally, the name the tab gave, whole.
  const name = (ofDev(platform, who) ? who.name : who.name.trim().split(/\s+/)[0]) || login;
  // Locally everyone may sign in, and gets a user's row the first time (last seen, the next). The access rules may say no.
  const user = await platform.directory.users.signedIn(login, dev ? name : null, {
    create: dev,
    background: platform.edge?.background,
  });
  if (!user) return null;
  if (!ofDev(platform, who) && who.i <= user.ended) {
    ended.add(request);
    return null;
  }
  // This sign-in is their last check with a provider, when the gate made it by itself, or Cloudflare Access did: their
  // agents' tokens and open connections count by it (directory/recheck.ts).
  if (!ofDev(platform, who))
    await platform.directory.recheck.passed(providerFor(platform, who), who.sub, who, account.checked, account.recheck).catch(() => {});
  const as = dev ? url.searchParams.get("user")?.trim().slice(0, 40) : null;
  return {
    login: user.login,
    name,
    // A signed-in browser session comes with admin power: Users.isAdmin decides whether that's any.
    admin: true,
    ...(as ? { as } : {}),
    // Their picture, from their row.
    ...(user.avatar ? { avatar: user.avatar } : {}),
  };
}

/** Display label for an auto-created Cloudflare Access OAuth agent grant, derived from User-Agent or client_id. */
export function accessAgentLabel(request: Request, clientId: string): string {
  const ua = request.headers.get("user-agent") ?? "";
  if (/\berga-bridge\b/i.test(ua)) return "Erga Bridge";
  if (/\bclaude[- ]?code\b/i.test(ua)) return "Claude Code";
  if (/\bclaude\b|\banthropic\b/i.test(ua)) return "Claude";
  if (/\bcodex\b/i.test(ua)) return "Codex";
  if (/\bchatgpt\b|\bopenai\b/i.test(ua)) return "ChatGPT";
  const short = clientId.replace(/[^A-Za-z0-9-]/g, "").slice(0, 8);
  return short ? `Access agent (${short})` : "Access agent";
}

/** The person an agent's grant stands for, within the grant's scope; null for a grant that isn't good. */
async function agent(platform: Platform, request: Request, who: Extract<Proven, { kind: "agent" }>, url: URL): Promise<Session | null> {
  const onPrivate = !!platform.oauth?.privateHost && url.host.toLowerCase() == platform.oauth.privateHost;
  if (agentModeOf(platform) == "off" && !onPrivate) return null;
  const users = platform.directory.users;
  if (who.p == "access" && who.c) {
    const account = await accountOf(platform, who, url);
    const login = account?.login ?? null;
    if (!login || !(await users.allowed(login))) return null;
    // Access asks nobody again for an agent: it works only while its person's own session at Access, as Erga last saw
    // it, lasts (directory/recheck.ts). It works again by itself after the person's next page here.
    if (!platform.directory.recheck.counts(account!.checked, account!.recheck)) return null;
    const grant = await platform.grants
      .forAccessClient({ p: who.p, sub: who.sub, c: who.c }, login, accessAgentLabel(request, who.c))
      .catch(() => null);
    if (!grant) return null;
    return {
      login: grant.login,
      name: (await users.get(grant.login))?.name || grant.login,
      agent: grant,
      ...(grant.scope == "admin" ? { admin: true } : {}),
    };
  }
  // The dev issuer's grants count on this machine only, as its sign-ins do.
  const grant = ofDev(platform, who) && !platform.dev(url) ? null : await platform.grants.good(who).catch(() => null);
  if (!grant || !(platform.dev(url) || (await users.allowed(grant.login)))) return null;
  return {
    login: grant.login,
    name: (await users.get(grant.login))?.name || grant.login,
    agent: grant,
    // Admin power only with the admin scope (Users.isAdmin still decides); a document grant, its one document.
    ...(grant.scope == "admin" ? { admin: true } : {}),
    ...(grant.scope == "document" ? { onlyDoc: grant.docId ?? "-" } : {}),
  };
}

// ---------------------------------------------------------------- the server's own browser

/** The requests of the server's own browser that Erga answers in process (see the top of this file): each one's person and document. */
const views = new WeakMap<Request, { login: string; doc: string }>();

/** What a gate or the edge in front writes in a request, or reads from it: never a page's script's to say. */
const NOT_A_PAGES = [CALLER, "authorization", "cookie", "cf-connecting-ip", "x-forwarded-for"];

/**
 * A request of the server's own browser, for the app to answer in process (worker/render.ts). It is nobody the
 * gate knows, whatever its headers say (a page's script wrote some of them): it brings no caller, no token, no
 * cookie, and no address that it came from. `as`: the viewer's own page made it, so it is that person's, on the
 * document `doc` (its id).
 */
export function viewRequest(
  url: string,
  init: { method: string; headers: Headers; body?: Blob | string | null },
  as: { login: string; doc: string } | null
): Request {
  const headers = new Headers(init.headers);
  for (const h of NOT_A_PAGES) headers.delete(h);
  const request = new Request(url, { method: init.method, headers, body: init.body, redirect: "manual" });
  if (as) views.set(request, as);
  return request;
}

async function view(platform: Platform, v: { login: string; doc: string }, url: URL): Promise<Session | null> {
  if (!(await onDocument(platform, url.pathname, v.doc))) return null;
  const user = (await platform.directory.users.allowed(v.login)) ? await platform.directory.users.get(v.login) : null;
  return user ? { login: user.login, name: user.login, onlyDoc: v.doc, view: true, ...(user.avatar ? { avatar: user.avatar } : {}) } : null;
}

/**
 * Whether `path` is one of the document `doc`'s own: its viewer and API at /d/<doc>/..., at its address, or at /_home;
 * or the operations (/api/tools/...), which reach only that document for a session with onlyDoc (operations/operation.ts).
 */
async function onDocument(platform: Platform, path: string, doc: string): Promise<boolean> {
  if (path.startsWith("/api/tools/")) return true;
  const [, first, second] = /^\/([^/]+)(?:\/([^/]+))?/.exec(path) ?? [];
  if (!first) return false;
  if (first == "d") return second == doc;
  const ref = first == "_home" ? "/_home" : second ? `/${first}/${second}` : null;
  return !!ref && (await platform.directory.find(ref))?.id == doc;
}

/**
 * Whether the session has admin power now: an admin in person, or with an admin-scope grant (Users.actsAsAdmin). An
 * admin's agent without the admin scope never has it.
 */
export const actingAdmin = async (users: Users, session: Session | null) => !!session && (await users.actsAsAdmin(whoOf(session)));
