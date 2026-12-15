// The names no account may take: the one list, and how a name is read against it. An account's username is the first
// part of its documents' addresses (/<username>/<slug>), what people type after "@" and in the Share box, and the
// author of its edits, so a username that reads as one of Erga's own would be taken for Erga.
//
// Every place that makes a username asks here: the first sign-in with any provider, and the name a rule gives
// (Identities.usernameProblem, server/directory/identities.ts); an account an admin adds by its username (Users.add);
// local development's people (Users.signedIn; its own admin, DEV_LOGIN: dev/start.ts). No username changes after
// that: Erga has no rename of an account. A server where an account from before holds one fails its health check
// (server/health.ts), and its log names the account.
//
// A name is refused when it reads as a reserved one (`skeleton`): whatever its case, its punctuation ("admin.",
// "a-d-m-i-n", "@agent"), its accents and its width ("ａｄｍｉｎ"), with the letters of other scripts that look like
// Latin ones ("аdmin", with a Cyrillic а) and the digits that look like letters ("adm1n", "r00t").
// Trap: HOMOGLYPHS holds the common Cyrillic, Greek and Armenian look-alikes, not Unicode's whole table of
// confusables (UTS #39). A username has only a-z, 0-9 and dashes (USERNAME), so no other letter reaches an address:
// the table decides what the refusal says, not what gets in.
//
// The lists, by why a name is on them. tests/rules/reserved-names.test.ts holds ROUTES equal to the first parts of the
// router's paths, so a new route that is not here fails there, and finds in AUTHORS each name the code gives an author.

/**
 * The first part of every path that Erga answers: the app's routes (server/app.ts and the lists it calls), the gate's
 * (gate/), the static files, the dev server's, and the paths a host in front answers (Cloudflare's, a load balancer's).
 * A new route's first part goes here: the test names it.
 */
export const ROUTES = [
  ".well-known",
  "__deployer",
  "__erga",
  "__github",
  "__providers",
  "__sso",
  "_edge",
  "_erga",
  "_home",
  "_home-files",
  "admin",
  "api",
  "auth",
  "bridge",
  "cdn-cgi",
  "d",
  "documents",
  "erga",
  "erga-clear",
  "erga-loader",
  "erga-sw.js",
  "llms.txt",
  "logo.png",
  "manifest.webmanifest",
  "mcp",
  "new",
  "oauth",
  "oauth2",
  "s",
  "scratch",
  "setup",
  "tokens",
] as const;

/**
 * Words kept for addresses: a document's own (document/model/pages.ts) and its host's files, and pages Erga may get.
 * No document's slug is one of them either (server/directory/model.ts, RESERVED).
 */
export const ADDRESSES = [
  "about",
  "assets",
  "delete",
  "doc",
  "docs",
  "fonts",
  "frame.js",
  "help",
  "login",
  "logout",
  "members",
  "page.js",
  "rename",
  "settings",
  "share",
  "static",
  "style.css",
  "t",
] as const;

/** Paths that browsers, crawlers and other servers ask a host for, and hosts' names under a domain. */
export const WELL_KNOWN = [
  "apple-touch-icon.png",
  "favicon.ico",
  "ftp",
  "humans.txt",
  "imap",
  "mail",
  "ns",
  "pop",
  "robots.txt",
  "security.txt",
  "sitemap.xml",
  "smtp",
  "webmail",
  "www",
] as const;

/** Names people would read as Erga's own, or as nobody's, and words that addresses and pages may want later. */
export const ERGAS = [
  "abuse",
  "account",
  "accounts",
  "administrator",
  "admins",
  "agents",
  "all",
  "anonymous",
  "anyone",
  "billing",
  "blog",
  "contact",
  "dashboard",
  "deploy",
  "dev",
  "document",
  "edit",
  "everyone",
  "git",
  "guest",
  "here",
  "home",
  "hostmaster",
  "info",
  "install",
  "legal",
  "me",
  "moderator",
  "nobody",
  "none",
  "noreply",
  "null",
  "official",
  "ops",
  "owner",
  "postmaster",
  "pricing",
  "privacy",
  "public",
  "register",
  "root",
  "search",
  "security",
  "signin",
  "signout",
  "signup",
  "staff",
  "status",
  "sudo",
  "superuser",
  "support",
  "team",
  "templates",
  "terms",
  "trash",
  "undefined",
  "unknown",
  "user",
  "users",
  "webmaster",
  "you",
] as const;

/**
 * The names an agent, the bridge or the server acts or writes under, which are never an account's: what "@" calls the
 * agent by (shared/agent-tag.ts: "agent"), the author of
 * what is on disk (document/room/room.ts), the actor of what the server does by itself (shared/attribution.ts,
 * SYSTEM; "setup" is a route), the label the bridge's edits are under when its person gives none
 * (bridge/core/auth.ts, "Erga Bridge"; "bridge" is a route), and what people call an agent. Not an agent product's name: a person may have it, and each agent's edits are its person's (shared/attribution.ts).
 */
export const AUTHORS = ["agent", "ai", "assistant", "bot", "disk", "erga-bridge", "system"] as const;

export const RESERVED_NAMES: readonly string[] = [...ROUTES, ...ADDRESSES, ...WELL_KNOWN, ...ERGAS, ...AUTHORS];

/** The letters of other scripts that read as a Latin one (lowercase: `skeleton` lowers first), each before its Latin letter. */
const HOMOGLYPHS = new Map(
  (
    "аa вb сc ԁd еe ғf ԍg һh нh іi јj кk ӏl мm пn оo рp ԛq гr ѕs тt уy ѵv ԝw хx " + // Cyrillic
    "αa βb γy δd εe ηn ιi κk μu νv οo ρp σo τt υu χx ωw " + // Greek
    "աw ցg հh ոn օo սu " + // Armenian
    "ıi ɩi ɑa ɡg ǀl ʟl øo łl đd ħh ßb"
  )
    .split(" ")
    .map((pair) => [...pair] as [string, string])
);

/**
 * A name as it reads: lowercase, without accents, width, punctuation or spaces, each look-alike letter as its Latin
 * one. Two names with one skeleton read as the same name. (Digits stay: `readsAs` takes a 0 for an o, a 1 for an i or an l.)
 */
export const skeleton = (name: string): string =>
  [...name.normalize("NFKD").toLowerCase()]
    .map((c) => HOMOGLYPHS.get(c) ?? c)
    .join("")
    .replace(/[^a-z0-9]+/g, "");

/** Each reserved name's skeleton. Not a route's that starts with "_": no username starts so, and its letters alone ("github") are free. */
const SKELETONS = RESERVED_NAMES.filter((name) => !name.startsWith("_")).map((name) => [skeleton(name), name] as const);

/** Whether the skeleton `s` reads as the skeleton `r`: the same, but that a 0 may stand for an o, and a 1 for an i or an l. */
const readsAs = (s: string, r: string) =>
  s.length == r.length && [...s].every((c, i) => c == r[i] || (c == "0" && r[i] == "o") || (c == "1" && (r[i] == "i" || r[i] == "l")));

/** The reserved name that `name` reads as (itself, when it is one); null: none. */
export function reservedAs(name: string): string | null {
  if (RESERVED_NAMES.includes(name)) return name;
  const s = skeleton(name);
  return SKELETONS.find(([r]) => readsAs(s, r))?.[1] ?? null;
}

/** Why `name` can't be a username, when it reads as a reserved name; null: it doesn't. */
export function reservedProblem(name: string): string | null {
  const reserved = reservedAs(name);
  if (!reserved) return null;
  return name == reserved
    ? `"${name}" is reserved: choose another.`
    : `"${name}" reads as "${reserved}", which is reserved: choose another.`;
}
