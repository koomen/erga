// Whom a share goes to (Directory.share): what someone typed in the Share box, or an agent gave as share_document's
// login. People type an email as often as a username:
//
//   a username   its account, when it may sign in (the rule that is set: Directory.maySignIn).
//   an email     the account whose sign-in verified that address, by its key (email-key.ts) (the emails table); else, when the address may join
//                at its first sign-in (anyone signs in; the group is a Workspace with its domain; an admin listed it: people.ts),
//                the address itself. Such a share waits under the address, and its account takes it at the first
//                sign-in that verifies the address (Directory.claimShares).
//
// Anyone else doesn't have access to this server yet: the refusal says so, and to an admin it offers to let them in
// (`offer`: the Share box's button; `add`: what it does), as the Access page's Add user does, and then to share: while
// the listed people are who signs in (with a group, only its members do, and no list lets someone else in).

import * as Effect from "effect/Effect";
import { isPerson, mayShare, noShare, shareLogin, type Who } from "./model.ts";
import type { Directory } from "./directory.ts";
import { EMAIL, LOGIN } from "./people.ts";
import { groupOf } from "./access.ts";
import { type Actor, NotAllowed, type NotFound } from "./users.ts";
import { providerName, SIGN_IN_PROVIDERS } from "../../shared/sign-in.ts";

/**
 * The login (or address) a share of `typed` goes to, by `who`. `giving`: a role (stopping a share needs no check);
 * `add`: an admin lets them sign in first. A NotAllowed says why not, and to an admin offers `add`.
 */
export const sharee = Effect.fnUntraced(function* (
  dir: Directory,
  typed: string,
  giving: boolean,
  who: Actor | null = null,
  add = false
): Effect.fn.Return<string, NotAllowed | NotFound> {
  const t = shareLogin(typed);
  if (!isPerson(t)) return t;
  const email = EMAIL.test(t);
  if (!email && !LOGIN.test(t))
    return yield* new NotAllowed({
      message: `"${t}" isn't a username or an email address (or "*" for everyone who can sign in to this server).`,
    });
  const login = email ? yield* accountOf(dir, t) : t;
  if (!giving) return login ?? t;
  if (yield* Effect.promise(() => everyone(dir))) return login ?? t;
  const user = login ? yield* Effect.promise(() => dir.users.get(login)) : null;
  if (user ? yield* Effect.promise(() => dir.maySignIn(user)) : email && (yield* Effect.promise(() => joins(dir, t)))) return login ?? t;
  if (!user && !email)
    return yield* new NotAllowed({
      message: `There's no user ${t} on this server: a username comes at the first sign-in. Share it with their email address instead.`,
    });
  const lacks = `${t} doesn't have access to this Erga server yet.`;
  // Only the group's members sign in: a place on the people's list would let nobody in.
  if ((yield* Effect.promise(() => dir.signIn())) == "group")
    return yield* new NotAllowed({ message: `${lacks} Only the members of this server's group can sign in.` });
  // An account gets access; an address waits as a person, by a sign-in that adds people by email.
  const by = user ? null : dir.providers.find((p) => SIGN_IN_PROVIDERS[p]?.handle == "email");
  if (add && who) {
    if (user) yield* dir.users.setRole(who, user.login, "user");
    else if (by) yield* dir.people.addUser(who, { provider: by, handle: t }, "user");
    else return yield* new NotAllowed({ message: byLogin(dir, t) });
    return login ?? t;
  }
  if (!who || !(yield* Effect.promise(() => dir.users.actsAsAdmin(who))))
    return yield* new NotAllowed({ message: `${lacks} Ask an admin to add them, then share it again.` });
  if (!user && !by) return yield* new NotAllowed({ message: `${lacks} ${byLogin(dir, t)}` });
  // (An agent reads what add_user does in its description: contracts/tools/documents.ts.)
  return yield* new NotAllowed({ message: lacks, offer: `Add ${t} to this server and share` });
});

/** What an admin does where no sign-in adds a person by an address (GitHub's alone: by login). */
const byLogin = (dir: Directory, email: string) =>
  `This server's sign-in (${dir.providers.map(providerName).join(" or ")}) adds people by login, not email: add their login on the Access page; once they've signed in, share it with ${email}.`;

/** The account whose sign-in verified `email`; null: none. Two accounts with it: refused, naming both. */
const accountOf = Effect.fnUntraced(function* (dir: Directory, email: string): Effect.fn.Return<string | null, NotAllowed> {
  const logins = yield* Effect.promise(() => dir.identities.loginsOf(email));
  if (logins.length > 1)
    return yield* new NotAllowed({
      message: `More than one account here has ${email}: share it with one by username (${logins.join(", ")}).`,
    });
  return logins[0] ?? null;
});

/**
 * The organization a share with everyone ("*") is with: null on a server where anyone may sign in (no such share
 * there). `name`: where single sign-on or a group decides who signs in, the admins' name for it (organization_name),
 * else the group's; else null, "Everyone on this server" (the listed people are no organization with a name).
 */
export async function organizationOf(dir: Directory, opts?: { fresh?: boolean }): Promise<{ name: string | null } | null> {
  if (!(await dir.org(opts))) return null;
  if (!dir.sso && (await dir.signIn(opts)) != "group") return { name: null };
  const named = await dir.config.get("organization_name", opts);
  return { name: named || (dir.sso ? null : ((await dir.rules.all(opts))[0]?.value ?? null)) };
}

/** Whether everyone may sign in: the rule is anyone (or single sign-on), or local development while the rules are as a server starts. */
async function everyone(dir: Directory): Promise<boolean> {
  return (await dir.signIn()) == "anyone" || (dir.local && (await dir.defaultRules()));
}

/**
 * Whether someone with no account yet, by this address, may join at their first sign-in (Directory.joining): an admin
 * added them as an admin; else by the rule that is set: an admin listed them (people), or the group is a Workspace
 * with its domain (group).
 */
async function joins(dir: Directory, email: string): Promise<boolean> {
  const people = (await dir.signIn()) == "people";
  if (await dir.people.waits(email, !people)) return true;
  return !people && dir.rules.matches({ groups: [groupOf("workspace", email.slice(email.lastIndexOf("@") + 1))] });
}

/**
 * Why someone may not share a document (noShare, model.ts), as the database has it now; null: they may (mayShare):
 * Directory.may's "share". One reading decides and says why: a switch turned meanwhile never gives the other's words.
 */
export async function unshared(dir: Directory, who: Who | null, doc: { id: string; owner: string }): Promise<string | null> {
  const [role, now, own] = await Promise.all([dir.access(who, doc), dir.get(doc.id), who && dir.role(doc.id, who.login)]);
  return mayShare(now, role, own) ? null : noShare(now);
}
