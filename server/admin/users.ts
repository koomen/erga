// The people of the Access page (/admin/access; client/admin/users.ts makes its changes): the listed people, under
// the option "Only these people" of Sign-in, and the admins, a section of their own. Each is a list of accounts and of
// people who wait for their first sign-in; a row has Remove.

import * as Effect from "effect/Effect";
import type { Identity, Person, User } from "../directory/index.ts";
import { ICON } from "../pages/index.ts";
import { dateTag, esc } from "../../shared/html.ts";
import { providerName, SIGN_IN_PROVIDERS } from "../../shared/sign-in.ts";
import { type LiveRow, type LiveRows, type Platform, type Session, whoOf } from "../platform.ts";
import { byLine } from "../../shared/attribution.ts";
import { avatarHtml } from "./parts.ts";

/** Which list an account is in: the admins, the listed people, or none (it came in through the group, while anyone signs in, or by single sign-on). */
const listOf = (u: User): "admins" | "people" | null => (u.role == "admin" ? "admins" : u.access ? "people" : null);

/**
 * What a user signs in with: their provider's account, the handle only where it isn't the login. One with no identity
 * (a bootstrap admin's, or one from before identities) signs in by its login, where a provider here has logins.
 */
const accountOf = (u: User, ids: Identity[], providers: readonly string[]) =>
  (ids.length
    ? ids
    : providers
        .filter((p) => SIGN_IN_PROVIDERS[p]?.handle == "login")
        .slice(0, 1)
        .map((provider) => ({ provider, handle: u.login }))
  )
    .map((i) => `${providerName(i.provider)}${i.handle && i.handle.toLowerCase() != u.login ? ` ${i.handle}` : ""}`)
    .join(", ");

/** What the Add user form's field asks for, by the provider's kind of handle. */
const handlePlaceholder = (provider: string) =>
  SIGN_IN_PROVIDERS[provider]?.handle == "login" ? `a ${providerName(provider)} login` : "someone@example.com";

/** Never seen: a dash in the column. */
const NEVER = `<time class="seen never" title="Never signed in">—</time>`;

function userRow(u: User, ids: Identity[], session: Session, lastAdmin: boolean, providers: readonly string[]): string {
  const me = u.login == session.login.toLowerCase(),
    admin = u.role == "admin";
  const joined = u.created ? ` · Joined ${dateTag(u.created, "joined")}` : "";
  const seen = u.lastSeen != null ? dateTag(u.lastSeen, "seen") : NEVER;
  const added = u.bootstrap ? "Admin by the dev server" : u.addedBy ? `Added by ${byLine(u.addedBy, u.addedVia)}` : "";
  // An admin who stays one: Remove is off, and the row says why.
  const fixed = !admin
    ? ""
    : u.bootstrap
      ? "The dev server's own admin (DEV_LOGIN)"
      : lastAdmin
        ? `${me ? "You're" : "The"} last admin: make someone else an admin first`
        : "";
  const remove = admin ? `Remove ${u.login} from the admins` : `Remove ${u.login}`;
  return `  <li data-login="${esc(u.login)}" data-live="user:${esc(u.login)}" data-sort="${esc(u.login)}"${fixed ? ` title="${esc(fixed)}"` : ""}>
    <div class="who">${avatarHtml(u.login, u.avatar)}<span class="name"><span class="title">${esc(u.login)}</span>${u.name && u.name.toLowerCase() != u.login ? `<span class="note">${esc(u.name)}</span>` : ""}${me ? `<span class="badge">you</span>` : ""}</span><span class="added"${u.bootstrap ? ` title="DEV_LOGIN"` : ""}>${esc([accountOf(u, ids, providers), added].filter(Boolean).join(" · "))}${joined}</span></div>
    ${seen}
    <button type="button" class="act remove" aria-label="${esc(remove)}" title="${admin ? "Remove from the admins" : "Remove from the list"}"${fixed ? " disabled" : ""}>${ICON.delete}</button>
  </li>`;
}

/** A waiting person's place: after the users (the list's order: by login, then by provider and handle). */
const personSort = (p: Person) => `~${p.provider}:${p.handle}`;

/** Someone an admin added who hasn't signed in yet: their provider account. */
function personRow(p: Person): string {
  const label = `${providerName(p.provider)} ${p.handle}`;
  return `  <li data-person="${p.id}" class="waiting" data-live="person:${p.id}" data-sort="${esc(personSort(p))}">
    <div class="who"><span class="avatar waiting" aria-hidden="true"></span><span class="name"><span class="title handle">${esc(p.handle)}</span><span class="badge">invited</span></span><span class="added">${providerName(p.provider)} · Added by ${esc(byLine(p.addedBy ?? "an admin", p.addedVia))}</span></div>
    ${NEVER}
    <button type="button" class="act remove" aria-label="Remove ${esc(label)}" title="Remove the invite">${ICON.delete}</button>
  </li>`;
}

/** What both lists read. */
const read = Effect.fnUntraced(function* (platform: Platform, session: Session) {
  const who = whoOf(session),
    dir = platform.directory;
  const [users, people, ids] = yield* Effect.all(
    [dir.users.list(who), dir.people.list(who), Effect.promise(() => dir.identities.byLogin())],
    { concurrency: "unbounded" }
  );
  const lastAdmin = users.filter((u) => u.role == "admin").length == 1;
  const row = (u: User) => userRow(u, ids.get(u.login) ?? [], session, lastAdmin, dir.providers);
  return { users, people, row, providers: dir.providers };
});

/** A list with the form that adds to it: the listed people (`role` user), or the admins. */
function list(of: "people" | "admins", r: Effect.Success<ReturnType<typeof read>>): string {
  const role = of == "admins" ? "admin" : "user";
  return `<form class="add-user" data-role="${role}">
      <select name="provider" aria-label="Provider">${r.providers.map((p) => `<option value="${esc(p)}" data-placeholder="${esc(handlePlaceholder(p))}">${esc(providerName(p))}</option>`).join("")}</select>
      <input class="input" name="handle" placeholder="${esc(handlePlaceholder(r.providers[0]))}" aria-label="The account's login or email" autocomplete="off" data-1p-ignore data-lpignore="true" data-bwignore autocapitalize="off" spellcheck="false" required>
      <button class="new">${of == "admins" ? "Add admin" : "Add user"}</button>
    </form>
    <p class="hint" role="status"></p>
    ${of == "people" ? `<div class="labels" aria-hidden="true"><span>User</span><span class="t seen">Last seen</span><span></span></div>` : ""}
    <ol class="rows users" data-live-kind="user person" data-live-view="${of}" data-live-order="asc" data-live-at="${Date.now()}">
${r.users.flatMap((u) => (listOf(u) == of ? [r.row(u)] : [])).join("\n")}
${r.people.flatMap((p) => (p.role == role ? [personRow(p)] : [])).join("\n")}
    </ol>`;
}

/**
 * The listed people, under Sign-in's option "Only these people" (/admin/access): every account an admin listed and
 * everyone who waits for their first sign-in; add one, remove one (client/admin/users.ts). An admin isn't here, and
 * nor is an account that came in another way.
 */
export const peopleList = async (platform: Platform, session: Session): Promise<string> =>
  `<div class="users-section">${list("people", await Effect.runPromise(read(platform, session)))}</div>`;

/** The admins, a section of the Access page: they can always sign in, whatever the choice above. */
export async function adminsSection(platform: Platform, session: Session): Promise<string> {
  return `<section class="users-section admins" aria-labelledby="admins-head">
    <h3 class="sub-head" id="admins-head">Admins</h3>
    <p class="lede">Admins can always sign in</p>
    ${list("admins", await Effect.runPromise(read(platform, session)))}
  </section>`;
}

/** A list's rows on /admin/access that `keys` name ("user:<login>", "person:<id>"), as they are now, for an open page (server/news/). */
const rowsOf =
  (of: "people" | "admins"): LiveRows =>
  (platform, session, keys) =>
    Effect.map(read(platform, session), (r) => {
      const out: Record<string, LiveRow> = Object.fromEntries(keys.map((k) => [k, null]));
      // (One that is in the other list, or in none, keeps null: its row goes.)
      for (const u of r.users) if (listOf(u) == of && `user:${u.login}` in out) out[`user:${u.login}`] = { html: r.row(u), sort: u.login };
      for (const p of r.people)
        if (p.role == (of == "admins" ? "admin" : "user") && `person:${p.id}` in out)
          out[`person:${p.id}`] = { html: personRow(p), sort: personSort(p) };
      return out;
    });
export const peopleRows = rowsOf("people");
export const adminsRows = rowsOf("admins");
