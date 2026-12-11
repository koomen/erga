// Reading a document by its share link with no sign-in (the admins' switch signed_out_links: Directory.signedOutLinks).
// Signed out there is no account to hold the link, and a browser sends no server the part after "#": the link's page
// (client/inline/open-link.ts) sends the token in the body of POST /s/, and gets a cookie for that one document. The
// cookie says which link the browser opened (the document's id and the link's SHA-256, signed: no token), for 7 days.
// It gives nothing by itself: each request for the document's page or one of its files asks the database whether that
// is still the document's link and both switches are on (`reads`), so a reset, a link turned off, or either switch ends
// it at the next request. Whoever reads so only views. When the browser signs in, its account comes to hold each link
// that it opened signed out, and the cookies go (`adopt`).
//
// Trap: the token is in no address, cookie, log or error, here as everywhere (server/directory/links.ts). And no
// decision of a link's reader is kept (view.ts): a kept one would open the page for whoever comes next with no cookie.

import * as Duration from "effect/Duration";
import * as Schema from "effect/Schema";
import { HttpServerResponse } from "effect/http";
import { addressOf } from "../../document/model/names.ts";
import { callerAddress } from "../../shared/http.ts";
import type { Role } from "../../document/model/access.ts";
import type { LinkHeld } from "../directory/index.ts";
import { cookieName, cookies } from "../identity/index.ts";
import { type Platform, whoOf } from "../platform.ts";
import { signed } from "../signed.ts";
import { forgetDecisions } from "./view.ts";

/** How long a browser keeps a link it opened signed out. */
export const LINK_DAYS = 7;
const SECONDS = LINK_DAYS * 86_400;
const Held = signed("link-reader", Schema.Struct({ doc: Schema.String, hash: Schema.String }), SECONDS);
/** The most links a browser keeps (each is a cookie on every request): a new one past it takes the place of the first. */
const MOST = 12;

/**
 * The cookie's name for document `id`, as cookies() reads it. Over HTTPS it has the prefix __Host-: a browser takes
 * such a cookie only from this host itself, Secure, with Path=/ and no Domain, so no other host of the domain sets one.
 */
const plain = (at: Request | URL, id: string) =>
  `${new URL(at instanceof URL ? at : at.url).protocol == "https:" ? "__Host-" : ""}erga_link_${id}`;
const NAMED = /^(?:__Host-)?erga_link_([a-z0-9]{8})$/;

const options = (at: URL, maxAge: number) =>
  ({ path: "/", maxAge: Duration.seconds(maxAge), httpOnly: true, sameSite: "lax", secure: at.protocol == "https:" }) as const;

/** The answer, with the cookie of each of these documents taken from the browser. */
export const without = (response: HttpServerResponse.HttpServerResponse, at: URL, ids: readonly string[]) =>
  ids.reduce((r, id) => HttpServerResponse.setCookieUnsafe(r, cookieName(at, plain(at, id)), "", options(at, 0)), response);

/** The documents whose link this browser says it opened signed out (their cookies, read or not). */
const named = (request: Request): string[] => [
  ...new Set([...cookies(request).keys()].flatMap((name) => NAMED.exec(name)?.slice(1) ?? [])),
];

/** The link this browser opened for document `id`, as its cookie says: this server's own, for this document, not expired. */
async function held(platform: Platform, request: Request, id: string): Promise<LinkHeld | null> {
  const value = await Held.open(platform.secret, cookies(request).get(plain(request, id)));
  return value && value.doc == id ? value : null;
}

/**
 * Whether this request, from someone who isn't signed in, reads document `id` by its share link: the browser opened
 * the link that is the document's now, and a link opens signed out on this server now. Asked of the database each time.
 * What it gives is the link's role, which they have once they sign in (`adopt`); signed out they view only. Null: no.
 */
export async function reads(platform: Platform, request: Request, id: string): Promise<Role | null> {
  const link = await held(platform, request, id);
  const dir = platform.directory;
  return link && (await dir.signedOutLinks({ fresh: true })) ? dir.links.live(link) : null;
}

/**
 * POST /s/, the link's page with no sign-in: the token in the body opens its document for this browser. The answer
 * has the document's address and sets the cookie; null where the token opens nothing or a link opens for nobody
 * signed out (the page then offers the sign-in, and says no more: nothing tells a wrong token from a server that asks
 * for a sign-in).
 */
export async function openSignedOut(
  platform: Platform,
  request: Request,
  token: string
): Promise<{ address: string; set: (r: HttpServerResponse.HttpServerResponse) => HttpServerResponse.HttpServerResponse } | null> {
  const dir = platform.directory;
  if (!(await dir.signedOutLinks({ fresh: true }))) return null;
  const link = await dir.links.find(token);
  const doc = link && (await dir.get(link.doc));
  if (!link || !doc) return null;
  const at = new URL(request.url);
  const value = await Held.seal(platform.secret, link);
  const others = named(request).filter((id) => id != doc.id);
  return {
    address: addressOf(doc),
    set: (r) =>
      HttpServerResponse.setCookieUnsafe(
        without(r, at, others.slice(0, Math.max(0, others.length + 1 - MOST))),
        cookieName(at, plain(at, doc.id)),
        value,
        options(at, SECONDS)
      ),
  };
}

/**
 * Someone signed in, in a browser that opened links signed out: their account holds each of those links from now, as
 * if they had opened it signed in (Directory.openLink: only a link that is still its document's, while users may share
 * by link). The documents whose cookies the answer takes from the browser (`without`): every one it sent; none while
 * nobody is signed in.
 */
export async function adopt(platform: Platform, request: Request): Promise<string[]> {
  const ids = named(request);
  const session = ids.length ? await platform.sessionOf(request) : null;
  if (!session || session.agent || session.onlyDoc != null) return [];
  const who = whoOf(session);
  for (const id of ids) {
    const link = await held(platform, request, id);
    const doc = link && (await platform.directory.openLink(who, link));
    if (doc) await forgetDecisions(doc.id, platform, { origin: new URL(request.url).origin, address: addressOf(doc), who });
  }
  return ids;
}

/** The exchange's tries a minute, for one address (and for all with none), in this isolate. */
const TRIES = 30;
const tries = new Map<string | null, { since: number; n: number }>();

/** One more try by `key` at `now`: the count in its minute, and whether it is within the limit. */
export function tried(was: { since: number; n: number } | undefined, now: number): { since: number; n: number; ok: boolean } {
  const next = was && now - was.since < 60_000 ? { since: was.since, n: was.n + 1 } : { since: now, n: 1 };
  return { ...next, ok: next.n <= TRIES };
}

/**
 * Whether this request may try a token now: TRIES a minute from one address, as the server's front names it
 * (`cloudflare`: Platform.deploy). Past 5,000 addresses the counts that refuse nobody yet go, and those whose minute
 * is over: an address that is refused stays refused for its minute, however many others try.
 */
export function mayTry(request: Request, cloudflare: boolean, now = Date.now()): boolean {
  const key = callerAddress(request.headers, cloudflare);
  if (tries.size > 5000) for (const [k, t] of tries) if (t.n < TRIES || now - t.since >= 60_000) tries.delete(k);
  const { ok, ...count } = tried(tries.get(key), now);
  tries.set(key, count);
  return ok;
}
