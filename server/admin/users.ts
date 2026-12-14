// The people of the Access page (/admin/access; client/admin/users.ts makes its changes): the people who may sign in,
// under the option "Only these people" of Sign-in (the listed people and the admins), and the admins, a section of
// their own. Each is a list of accounts and of people who wait for their first sign-in; a row has Remove, but an
// admin's among the people who may sign in: an admin leaves the admins first.

import * as Effect from "effect/Effect";
import { type Identity, type Person, ROLE_LABEL, type User } from "../directory/index.ts";
import { ICON } from "../pages/index.ts";
import { dateTag, esc } from "../../shared/html.ts";
import { providerName, SIGN_IN_PROVIDERS } from "../../shared/sign-in.ts";
import { type LiveRow, type LiveRows, type Platform, type Session, whoOf } from "../platform.ts";
import { byLine } from "../../shared/attribution.ts";
import { avatarHtml } from "./parts.ts";

type List = "people" | "admins";
/**
 * Whether someone with `role` is in a list: an admin in both, a listed person (`access`) in the people who may sign in.
 * An account that came in through the group, while anyone signs in, or by single sign-on is in none.
 */
const inList = (of: List, role: User["role"], access: boolean) => role == "admin" || (of == "people" && access);
/** An admin among the people who may sign in: the row says so, and why it has no Remove. */
const ADMIN_BADGE = `<span class="badge">${ROLE_LABEL.admin}</span>`,
  ADMIN_STAYS = "Admins can always sign in: remove them from the admins first";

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

function userRow(of: List, u: User, ids: Identity[], session: Session, lastAdmin: boolean, providers: readonly string[]): string {
  const me = u.login == session.login.toLowerCase(),
    admin = u.role == "admin";
  const joined = u.created ? ` · Joined ${dateTag(u.created, "joined")}` : "";
  const seen = u.lastSeen != null ? dateTag(u.lastSeen, "seen") : NEVER;
  const added = u.bootstrap ? "Admin by the dev server" : u.addedBy ? `Added by ${byLine(u.addedBy, u.addedVia)}` : "";
  // An admin who stays one: Remove is off, and the row says why.
  const fixed = !admin
    ? ""
    : of == "people"
      ? ADMIN_STAYS
      : u.bootstrap
        ? "The dev server's own admin (DEV_LOGIN)"
        : lastAdmin
          ? `${me ? "You're" : "The"} last admin: make someone else an admin first`
          : "";
  const remove = of == "admins" ? `Remove ${u.login} from the admins` : `Remove ${u.login}`;
  return `  <li data-login="${esc(u.login)}" data-live="user:${esc(u.login)}" data-sort="${esc(u.login)}"${fixed ? ` title="${esc(fixed)}"` : ""}>
    <div class="who">${avatarHtml(u.login, u.avatar)}<span class="name"><span class="title">${esc(u.login)}</span>${u.name && u.name.toLowerCase() != u.login ? `<span class="note">${esc(u.name)}</span>` : ""}${me ? `<span class="badge">you</span>` : ""}${admin && of == "people" ? ADMIN_BADGE : ""}</span><span class="added"${u.bootstrap ? ` title="DEV_LOGIN"` : ""}>${esc([accountOf(u, ids, providers), added].filter(Boolean).join(" · "))}${joined}</span></div>
    ${seen}
    <button type="button" class="act remove" aria-label="${esc(remove)}" title="${of == "admins" ? "Remove from the admins" : "Remove from the list"}"${fixed ? " disabled" : ""}>${ICON.delete}</button>
  </li>`;
}

/** A waiting person's place: after the users (the list's order: by login, then by provider and handle). */
const personSort = (p: Person) => `~${p.provider}:${p.handle}`;

/** Someone an admin added who hasn't signed in yet: their provider account. */
function personRow(of: List, p: Person): string {
  const label = `${providerName(p.provider)} ${p.handle}`,
    stays = of == "people" && p.role == "admin";
  return `  <li data-person="${p.id}" class="waiting" data-live="person:${p.id}" data-sort="${esc(personSort(p))}"${stays ? ` title="${ADMIN_STAYS}"` : ""}>
    <div class="who"><span class="avatar waiting" aria-hidden="true"></span><span class="name"><span class="title handle">${esc(p.handle)}</span><span class="badge">invited</span>${stays ? ADMIN_BADGE : ""}</span><span class="added">${providerName(p.provider)} · Added by ${esc(byLine(p.addedBy ?? "an admin", p.addedVia))}</span></div>
    ${NEVER}
    <button type="button" class="act remove" aria-label="Remove ${esc(label)}" title="Remove the invite"${stays ? " disabled" : ""}>${ICON.delete}</button>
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
  const row = (of: List, u: User) => userRow(of, u, ids.get(u.login) ?? [], session, lastAdmin, dir.providers);
  return { users, people, row, providers: dir.providers };
});

/** A list with the form that adds to it: the people who may sign in (it adds a user), or the admins. */
function list(of: List, r: Effect.Success<ReturnType<typeof read>>): string {
  const role = of == "admins" ? "admin" : "user";
  return `<form class="add-user" data-role="${role}">
      <select name="provider" aria-label="Provider">${r.providers.map((p) => `<option value="${esc(p)}" data-placeholder="${esc(handlePlaceholder(p))}">${esc(providerName(p))}</option>`).join("")}</select>
      <input class="input" name="handle" placeholder="${esc(handlePlaceholder(r.providers[0]))}" aria-label="The account's login or email" autocomplete="off" data-1p-ignore data-lpignore="true" data-bwignore autocapitalize="off" spellcheck="false" required>
      <button class="new">${of == "admins" ? "Add admin" : "Add user"}</button>
    </form>
    <p class="hint" role="status"></p>
    ${of == "people" ? `<div class="labels" aria-hidden="true"><span>User</span><span class="t seen">Last seen</span><span></span></div>` : ""}
    <ol class="rows users" data-live-kind="user person" data-live-view="${of}" data-live-order="asc" data-live-at="${Date.now()}">
${r.users.flatMap((u) => (inList(of, u.role, u.access) ? [r.row(of, u)] : [])).join("\n")}
${r.people.flatMap((p) => (inList(of, p.role, true) ? [personRow(of, p)] : [])).join("\n")}
    </ol>`;
}

/**
 * The people who may sign in, under Sign-in's option "Only these people" (/admin/access): every account an admin
 * listed, every admin, and everyone who waits for their first sign-in; add one, remove one (client/admin/users.ts).
 * An account that came in another way isn't here.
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
  (of: List): LiveRows =>
  (platform, session, keys) =>
    Effect.map(read(platform, session), (r) => {
      const out: Record<string, LiveRow> = Object.fromEntries(keys.map((k) => [k, null]));
      // (One that is not in this list keeps null: its row goes.)
      for (const u of r.users)
        if (inList(of, u.role, u.access) && `user:${u.login}` in out) out[`user:${u.login}`] = { html: r.row(of, u), sort: u.login };
      for (const p of r.people)
        if (inList(of, p.role, true) && `person:${p.id}` in out) out[`person:${p.id}`] = { html: personRow(of, p), sort: personSort(p) };
      return out;
    });
export const peopleRows = rowsOf("people");
export const adminsRows = rowsOf("admins");
