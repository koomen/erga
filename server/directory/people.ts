// The people an admin added before their first sign-in (the people table,
// server/migrations/0001_erga.sql; the Access page): one provider account each, and the
// role their account gets. An Erga username comes only at the first sign-in,
// so until then a person is their provider account, by what the provider's
// row in shared/sign-in.ts says an admin gives (`handle`):
//
//   a login  the provider's id for it is found then (GitHub's public users
//            API), kept, and matched: a login that changes hands brings
//            nothing.
//   an email the first sign-in whose email the provider verified as that one
//            (by its key: email-key.ts, so any spelling of a Gmail address)
//            matches, and writes its subject id, which alone matches from
//            then on.
//
// The deploy adds a server's first admin in the same way (deploy/own/first.ts).
//
// Their first sign-in makes their account with that role (Identities.createAccount),
// and the row goes: from then on they're a user (server/directory/users.ts). A sign-in
// of an account that has the provider account already gives it that role too (Directory.invited).
//
// A row with a `login` is no person who waits: it is an account that keeps its person across a change of the server's
// sign-in (server/migrations/0001_erga.sql). `bun erga setup` alone writes it, with the person's address at the new sign-in,
// when it moves a server to single sign-on (deploy/own/first.ts): no route of the server does. The first sign-in with
// that address, verified, takes the account (`keeps`; server/identity/accounts.ts, resolve). Such a row gives no
// role and lets nobody join: every other function here leaves it out.

import * as Effect from "effect/Effect";
import { changeLogEntry } from "../../shared/attribution.ts";
import type { Sql, Statement } from "./model.ts";
import { providerName, SIGN_IN_PROVIDERS } from "../../shared/sign-in.ts";
import type { Identities, SignInProvider, Vouched } from "./identities.ts";
import { vouchedKeys } from "./identities.ts";
import { emailKey, emailKeySql } from "./email-key.ts";
import { type Actor, NotAllowed, type NotFound, type User, type UserRole, type Users } from "./users.ts";

/** A person added, waiting for their first sign-in. */
export interface Person {
  id: number;
  provider: SignInProvider;
  /** The login or the email the admin gave (lowercase). */
  handle: string;
  /** The provider's id for them: found when they were added (a login), or once a sign-in matched (an email); else null. */
  subject: string | null;
  role: UserRole;
  created: number;
  addedBy: string | null;
  addedVia?: string | null;
}

/**
 * A provider's account by its login, as the provider answers now: its stable id, and its login now; null: there's no
 * such account. (GitHub's public users API: server/identity/.)
 */
export type AccountLookup = (
  provider: SignInProvider,
  login: string
) => Effect.Effect<{ subject: string; handle: string } | null, NotAllowed>;

/** A login, and an email address, as a person is added by (and a share is typed: sharee.ts). */
export const LOGIN = /^[a-z0-9](?:[a-z0-9-]{0,38})$/;
export const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface Row {
  id: number;
  provider: SignInProvider;
  handle: string;
  subject: string | null;
  role: UserRole;
  created: number;
  added_by: string | null;
  added_via: string | null;
}
const fromRow = (r: Row): Person => ({
  id: Number(r.id),
  provider: r.provider,
  handle: r.handle,
  subject: r.subject ?? null,
  role: r.role,
  created: Number(r.created),
  addedBy: r.added_by,
  ...(r.added_via ? { addedVia: r.added_via } : {}),
});

/**
 * The provider account a person is, as given: checked and tidied; a NotAllowed says what's wrong. `providers`: those an
 * admin may add a person by on this server.
 */
export const personHandle = Effect.fnUntraced(function* (
  provider: unknown,
  raw: unknown,
  providers: readonly SignInProvider[]
): Effect.fn.Return<{ provider: SignInProvider; handle: string }, NotAllowed> {
  const p = String(provider ?? "")
    .trim()
    .toLowerCase();
  const info = providers.includes(p) ? SIGN_IN_PROVIDERS[p] : undefined;
  if (!info) return yield* new NotAllowed({ message: `"${provider}" isn't a provider here: ${providers.join(" or ")}.` });
  let h = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/^@/, "");
  // A profile's URL, pasted: its login.
  if (info.profile) h = h.replace(info.profile, "$1");
  if (!h)
    return yield* new NotAllowed({
      message: info.handle == "login" ? `Give the ${info.name} login.` : "Give the account's email address.",
    });
  if (info.handle == "login" && !LOGIN.test(h)) return yield* new NotAllowed({ message: `"${h}" isn't a ${info.name} login.` });
  if (info.handle == "email" && (!EMAIL.test(h) || h.endsWith("@users.noreply.github.com")))
    return yield* new NotAllowed({ message: `"${h}" isn't an account's email address.` });
  return { provider: p, handle: h };
});

export class People {
  /** `providers`: those an admin adds a person by on this server; `lookup`: how a login's account is found. */
  constructor(
    private sql: Sql,
    private users: Users,
    private identities: Identities,
    private providers: readonly SignInProvider[],
    private lookup: AccountLookup | null
  ) {}

  /** Everyone waiting, by provider and handle. Admins only. */
  list(by: Actor): Effect.Effect<Person[], NotAllowed> {
    return Effect.gen({ self: this }, function* () {
      yield* this.users.mustAdmin(by);
      return (yield* Effect.promise(() => this.sql.all<Row>("SELECT * FROM people WHERE login IS NULL ORDER BY provider, handle"))).map(
        fromRow
      );
    });
  }

  async get(id: number): Promise<Person | null> {
    const [row] = await this.sql.all<Row>("SELECT * FROM people WHERE id = ?1 AND login IS NULL", id);
    return row ? fromRow(row) : null;
  }

  /** Whether anyone waits (the share check: then someone not yet signed in may come). */
  async any(): Promise<boolean> {
    return (await this.sql.all<{ n: number }>("SELECT COUNT(*) AS n FROM people WHERE login IS NULL"))[0]?.n > 0;
  }

  /** Whether someone waits as this address, by any provider (a share with them waits too: sharee.ts); `admin`: as an admin. */
  async waits(email: string, admin: boolean): Promise<boolean> {
    return (
      (
        await this.sql.all(
          `SELECT 1 FROM people WHERE ${HANDLE_KEY} = ?1 AND login IS NULL${admin ? " AND role = 'admin'" : ""}`,
          emailKey(email)
        )
      ).length > 0
    );
  }

  /** The person a provider just vouched for, if an admin added them: by the provider's id for them; else by an email the provider verified. Reads only. */
  async waiting(v: Vouched): Promise<Person | null> {
    const [bound] = await this.sql.all<Row>(
      "SELECT * FROM people WHERE provider = ?1 AND subject = ?2 AND login IS NULL",
      v.provider,
      v.subject
    );
    if (bound) return fromRow(bound);
    const emails = vouchedKeys(v);
    if (!emails.length) return null;
    const [row] = await this.sql.all<Row>(
      `SELECT * FROM people WHERE provider = ?1 AND subject IS NULL AND login IS NULL AND ${HANDLE_KEY} IN (${emails.map((_, i) => `?${i + 2}`).join(", ")}) ORDER BY id`,
      v.provider,
      ...emails
    );
    return row ? fromRow(row) : null;
  }

  /** That person (`waiting`), as this account's from now on: an email's first match writes the provider's id, which alone matches then. */
  async match(v: Vouched): Promise<Person | null> {
    const p = await this.waiting(v);
    if (!p || p.subject != null) return p;
    await this.sql.run("UPDATE people SET subject = ?2 WHERE id = ?1 AND subject IS NULL", p.id, v.subject);
    const [won] = await this.sql.all<Row>("SELECT * FROM people WHERE id = ?1 AND subject = ?2 AND login IS NULL", p.id, v.subject);
    return won ? fromRow(won) : null;
  }

  /**
   * The account that the person a provider just vouched for keeps (the top of this file): the row that setup wrote
   * for an address that the provider verified now, with its account. Null: none.
   */
  async keeps(v: Vouched): Promise<{ id: number; login: string } | null> {
    const emails = vouchedKeys(v);
    if (!emails.length) return null;
    const [row] = await this.sql.all<{ id: number; login: string }>(
      `SELECT id, login FROM people WHERE provider = ?1 AND login IS NOT NULL AND ${HANDLE_KEY} IN (${emails.map((_, i) => `?${i + 2}`).join(", ")}) ORDER BY id`,
      v.provider,
      ...emails
    );
    return row ? { id: Number(row.id), login: row.login } : null;
  }

  /** The person took their account (`keeps`): each row for that account goes. */
  async kept(login: string): Promise<void> {
    await this.sql.run("DELETE FROM people WHERE login = ?1", login.toLowerCase());
  }

  /**
   * Someone with an account signed in: a person who waits as their provider account (an email their account verified
   * only later) waits no more. The row goes (its role is the account's: Directory.invited). Answers the row's id, or null.
   */
  async signedIn(v: Vouched): Promise<number | null> {
    const p = await this.match(v);
    if (!p) return null;
    await this.sql.run("DELETE FROM people WHERE id = ?1", p.id);
    await this.users.pagesChanged([`person:${p.id}`]);
    return p.id;
  }

  /** Adds a person, or changes the role of the one waiting for that account. Admins only; addUser decides first whether they're a user already. */
  add(
    by: Actor,
    p: { provider: SignInProvider; handle: string; subject: string | null },
    role: UserRole
  ): Effect.Effect<Person, NotAllowed> {
    return Effect.gen({ self: this }, function* () {
      yield* this.users.mustAdmin(by);
      // Another spelling of the same address (email-key.ts) is the same person: their row, as first typed.
      const [same] = yield* Effect.promise(() =>
        this.sql.all<{ handle: string }>(
          `SELECT handle FROM people WHERE provider = ?1 AND login IS NULL AND ${HANDLE_KEY} = ?2 ORDER BY id`,
          p.provider,
          emailKey(p.handle)
        )
      );
      if (same) p = { ...p, handle: same.handle };
      const at = Date.now();
      yield* Effect.promise(() =>
        this.sql.batch([
          [
            `INSERT INTO people (provider, handle, subject, role, created, added_by, added_via) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
        ON CONFLICT (provider, handle) DO UPDATE SET role = ?4, subject = COALESCE(?3, subject)`,
            p.provider,
            p.handle,
            p.subject,
            role,
            at,
            by.login.toLowerCase(),
            by.via ?? null,
          ],
          logged(by, at, `${providerName(p.provider)} ${p.handle}`, "added", role),
        ])
      );
      const [row] = yield* Effect.promise(() =>
        this.sql.all<Row>("SELECT * FROM people WHERE provider = ?1 AND handle = ?2", p.provider, p.handle)
      );
      yield* Effect.promise(() => this.users.pagesChanged([`person:${row.id}`]));
      return fromRow(row);
    });
  }

  setRole(by: Actor, id: number, role: UserRole): Effect.Effect<Person, NotAllowed> {
    return Effect.gen({ self: this }, function* () {
      yield* this.users.mustAdmin(by);
      const p = yield* Effect.promise(() => this.get(id));
      if (!p) return yield* new NotAllowed({ message: `Nobody waits as ${id}: people lists them.` });
      yield* Effect.promise(() =>
        this.sql.batch([
          ["UPDATE people SET role = ?2 WHERE id = ?1 AND login IS NULL", id, role],
          logged(by, Date.now(), `${providerName(p.provider)} ${p.handle}`, "role", role),
        ])
      );
      yield* Effect.promise(() => this.users.pagesChanged([`person:${id}`]));
      return { ...p, role };
    });
  }

  remove(by: Actor, id: number): Effect.Effect<void, NotAllowed> {
    return Effect.gen({ self: this }, function* () {
      yield* this.users.mustAdmin(by);
      const p = yield* Effect.promise(() => this.get(id));
      if (!p) return yield* new NotAllowed({ message: `Nobody waits as ${id}: people lists them.` });
      yield* Effect.promise(() =>
        this.sql.batch([
          ["DELETE FROM people WHERE id = ?1 AND login IS NULL", id],
          logged(by, Date.now(), `${providerName(p.provider)} ${p.handle}`, "removed"),
        ])
      );
      yield* Effect.promise(() => this.users.pagesChanged([`person:${id}`]));
    });
  }

  /**
   * Adds a user by their provider account, with a role (the Access page's Add user): a login (the provider's id for it
   * found now; refused when the provider has no such account) or an email. An account that signs in with it already
   * gets the role (an admin is not made a user so: refused); anyone else waits for their first sign-in. A bootstrap admin is an admin already:
   * `note` says so, and nothing changes.
   */
  addUser(
    by: Actor,
    input: { provider: unknown; handle: unknown },
    role: UserRole
  ): Effect.Effect<{ user?: User; person?: Person; note?: string }, NotAllowed | NotFound> {
    return Effect.gen({ self: this }, function* () {
      yield* this.users.mustAdmin(by);
      const { provider, handle } = yield* personHandle(input.provider, input.handle, this.providers);
      if (SIGN_IN_PROVIDERS[provider].handle == "login") {
        if (this.users.isBootstrapAdmin(handle))
          return { user: (yield* Effect.promise(() => this.users.get(handle)))!, note: `${handle} is already an admin.` };
        const lookup = this.lookup;
        if (!lookup) return yield* new NotAllowed({ message: `This server can't ask ${providerName(provider)} for an account's id.` });
        const found = yield* lookup(provider, handle);
        if (!found) return yield* new NotAllowed({ message: `${providerName(provider)} has no account "${handle}": check the login.` });
        const known = yield* Effect.promise(() => this.identities.find(provider, found.subject));
        if (known) return yield* this.roleOfUser(by, known.login, role);
        return {
          person: yield* this.add(by, { provider, handle: found.handle.toLowerCase(), subject: found.subject }, role),
        };
      }
      const [had] = yield* Effect.promise(() =>
        this.sql.all<{ login: string }>(
          `SELECT login FROM emails WHERE provider = ?1 AND ${emailKeySql("email")} = ?2`,
          provider,
          emailKey(handle)
        )
      );
      if (had) return yield* this.roleOfUser(by, had.login, role);
      // An account that keeps its person by that address (people.ts, `keeps`): the role is the account's.
      const [keeps] = yield* Effect.promise(() =>
        this.sql.all<{ login: string }>(
          `SELECT login FROM people WHERE provider = ?1 AND ${HANDLE_KEY} = ?2 AND login IS NOT NULL`,
          provider,
          emailKey(handle)
        )
      );
      if (keeps && (yield* Effect.promise(() => this.users.get(keeps.login)))) return yield* this.roleOfUser(by, keeps.login, role);
      return { person: yield* this.add(by, { provider, handle, subject: null }, role) };
    });
  }

  /** Gives a user that role. An admin stays one: asked as an admin, they are one already; as a user, it is refused. */
  private roleOfUser(by: Actor, login: string, role: UserRole): Effect.Effect<{ user: User; note?: string }, NotAllowed | NotFound> {
    return Effect.gen({ self: this }, function* () {
      const user = yield* Effect.promise(() => this.users.get(login));
      if (user?.role == "admin" && role == "admin") return { user, note: `${login} is already an admin.` };
      if (user?.role == "admin")
        return yield* new NotAllowed({
          message: `${login} is an admin, who can always sign in. To make them a user, remove them from Admins.`,
        });
      return { user: yield* this.users.setRole(by, login, role) };
    });
  }
}

/** A person's handle as matched: an address by its key (email-key.ts); a login is lowercase already, its own key. */
const HANDLE_KEY = emailKeySql("handle");

/** The changelog's entry, as a user's change is logged (its `login`: the provider account). */
const logged = (by: Actor, at: number, login: string, event: "added" | "role" | "removed", role?: string): Statement =>
  changeLogEntry(
    at,
    by.login,
    by.via,
    [{ key: "user", from: null, to: null, user: { login, event, ...(role ? { role } : {}) } }],
    by.grant
  );
