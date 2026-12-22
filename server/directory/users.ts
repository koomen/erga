// Who may use the server, and who runs it: the users table,
// behind the directory's `Sql`, so the tests run it on
// bun:sqlite as D1 runs it on a deployed server.
//
// Each account has a row in users. On the server a person is either an admin
// ("Admin", who may see and change the server's settings and users) or a user
// ("User"). An account an admin added explicitly (or demoted from admin) is
// listed (users.access non-null) and appears on the Access page: the listed
// people sign in while the setting sign_in is people (Directory.maySignIn).
// One that came in through the group, while anyone signs in, or by single
// sign-on has no row there. An admin lists a person and takes one off the
// list (unlist); the account stays. A person an
// admin added before their first sign-in waits in people.ts. The server always keeps an
// admin: nobody may demote the last one. Every admin is a row: a new
// server's first one is written into its database when it is set up, and an admin
// makes the others. No deploy names an admin. Only locally, DEV_LOGIN is always
// an admin and may always sign in (a bootstrap admin), and gets their row the first
// time they do; they can't be demoted here. Their row says user: they are an admin
// only while the server names them.
//
// Reads that every request makes (whether someone may still sign in, whether
// they're an admin) are remembered for a few seconds, so a document's many
// requests don't each ask the database; a change made through this object
// is seen at once.

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ROLE_LABEL, USER_ROLES, type UserRole } from "../../contracts/tools/index.ts";
import { changeLogEntry } from "../../shared/attribution.ts";
import { endConnected } from "./connected-agent.ts";
import type { Sql, Statement } from "./model.ts";
import { safeAvatar } from "../../shared/avatars.ts";
import { RESERVED_NAMES, reservedAs, reservedProblem } from "../../shared/reserved-names.ts";

export { ROLE_LABEL, USER_ROLES, type UserRole };
/** A role as given, checked; a NotAllowed says what's wrong. */
export const roleValue = Effect.fnUntraced(function* (raw: unknown): Effect.fn.Return<UserRole, NotAllowed> {
  const r = String(raw).trim().toLowerCase();
  if ((USER_ROLES as readonly string[]).includes(r)) return r as UserRole;
  return yield* new NotAllowed({
    message: `A user's role is admin (${ROLE_LABEL.admin}) or user (${ROLE_LABEL.user}).`,
  });
});

export interface User {
  /** Their Erga username, lowercase. */
  login: string;
  /** What to call them: their display name at their last sign-in (their login until then). */
  name: string;
  /** Their role on the server (a bootstrap admin's is always "admin"). */
  role: UserRole;
  /** Whether an admin gave them explicit individual access (users.access non-null); false: they are not on the list of people. */
  access: boolean;
  /** The dev server's DEV_LOGIN (local development only): always an admin, and can't be demoted or removed here. */
  bootstrap: boolean;
  created: number;
  /** The admin who added them; null for those who came in by themselves (DEV_LOGIN, a server's first admin). */
  addedBy: string | null;
  /** How `addedBy` added them, when not in person: "their admin agent", "a shared agent (label)". */
  addedVia?: string | null;
  /** When they last used the server (to the nearest few minutes); null if never. */
  lastSeen: number | null;
  /** Their picture (users.avatar, shared/avatars.ts), from their last sign-in; null: none, so their initial shows. */
  avatar: string | null;
  /** When they last signed out (users.sessions, milliseconds; 0: never): a sign-in made before it works no more (endSessions). */
  ended: number;
}

/**
 * Someone acting, to a guarded call: a login (lowercase), and whether they come with admin power
 * (`admin`): a signed-in browser session does, a token only with the admin
 * scope. Every admin-only call needs it, and the person must be
 * an admin too (actsAsAdmin). The app sets `admin`.
 */
export interface Actor {
  login: string;
  admin?: boolean;
  /** How they act, when not in person: through one of their agents. What they change is recorded under their login, with this. */
  via?: string;
  /** The acting agent's grant id, when acting with a token. Recorded beside `via` in the changelog. */
  grant?: string;
}

// Each failure a call refuses with carries the HTTP status it answers (`status`): the words of its message can
// change, and the status can't. An operation answers it (server/operations/operation.ts).

/**
 * What an admin-only call says to someone who isn't one, or a change it can't make (the message says why). `offer`: a
 * page's button that does it another way (the Share box's, for an admin: server/directory/sharee.ts).
 */
export class NotAllowed extends Schema.TaggedError<NotAllowed>()("NotAllowed", {
  message: Schema.String,
  offer: Schema.optionalKey(Schema.String),
}) {
  readonly status = 403;
}

/** There's no such thing: the user, or the document, that the call names. */
export class NotFound extends Schema.TaggedError<NotFound>()("NotFound", { message: Schema.String }) {
  readonly status = 404;
}

/** What an admin acting through a token without the admin scope is told, wherever they try. */
export const LOCKED = "This token has no admin power: make a token with the admin scope in Settings.";

const LOGIN = /^[a-z0-9](?:[a-z0-9-]{0,38})$/;
/** How long a looked-up user is trusted before asking again. */
const REMEMBER_MS = 10_000;
/** The settings' version (server_config_versions' last n), as a column of a query that reads something else (ServerConfig.confirm). */
export const SETTINGS_VERSION = "(SELECT MAX(n) FROM server_config_versions)";
/** How often someone's last_seen is written, at most. */
const SEEN_EVERY_MS = 5 * 60_000;

export interface UserRow {
  login: string;
  name: string;
  role: UserRole;
  access?: string | null;
  created: number;
  added_by: string | null;
  added_via?: string | null;
  last_seen: number | null;
  avatar?: string | null;
  sessions?: number | null;
}

export class Users {
  private readonly admins: Set<string>;
  private known = new Map<string, { user: User | null; at: number }>();
  /**
   * Whether an account may sign in now: an admin, single sign-on, or the one rule that is set (Directory.maySignIn sets
   * this). Everyone with a row, until it's set.
   */
  gate: (user: User, opts?: { fresh?: boolean }) => Promise<boolean> = async () => true;
  /** Called after a user's access changed here: the directory forgets the access it remembered (for `login`, or all). */
  accessChanged: (login?: string) => void = () => {};
  /** Told the settings' version each time a query reads it with a user (the directory: ServerConfig.confirm). */
  settingsRead: (n: number | null) => void = () => {};
  /**
   * Called after a change the admin pages show (a user, a waiting person, a rule, an API key, a setting), with the keys
   * of their rows ("user:<login>"): the directory tells the open pages (server/news/). The other parts call it too.
   */
  pagesChanged: (keys: string[]) => Promise<void> = async () => {};
  private seenAt = new Map<string, number>();

  /** `admins`: the bootstrap admins (locally, DEV_LOGIN), always admins and always allowed in. */
  constructor(
    private sql: Sql,
    admins: Iterable<string> = []
  ) {
    this.admins = new Set([...admins].map((a) => a.trim().toLowerCase()).filter(Boolean));
  }

  /** Whether `login` is a bootstrap admin (locally, DEV_LOGIN). */
  isBootstrapAdmin(login: string): boolean {
    return this.admins.has(login.toLowerCase());
  }

  /** A user by login: null if they may not sign in. A bootstrap admin who hasn't yet is one all the same. */
  async get(login: string, opts?: { fresh?: boolean }): Promise<User | null> {
    login = login.toLowerCase();
    const known = this.known.get(login);
    if (!opts?.fresh && known && Date.now() - known.at < REMEMBER_MS) return known.user;
    // (The settings' version comes with it, for their remembered table: settingsRead.)
    const [row] = await this.sql.all<UserRow & { settings: number | null }>(
      `SELECT *, ${SETTINGS_VERSION} AS settings FROM users WHERE login = ?1`,
      login
    );
    if (row) this.settingsRead(row.settings);
    const user = row ? this.fromRow(row) : this.isBootstrapAdmin(login) ? this.bootstrapUser(login) : null;
    this.accessChanged(login);
    if (this.known.size > 10_000) this.known.clear();
    this.known.set(login, { user, at: Date.now() });
    return user;
  }

  /**
   * Whether `login` may sign in: an account, and the rule that is set admits it (admins always).
   * A negative verdict from cached state always re-reads live state so giving a person access again takes effect at once
   * on every isolate (never rejecting fresh sign-ins at /_edge/callback with a stale cached refusal).
   */
  async allowed(login: string): Promise<boolean> {
    const user = await this.get(login);
    if (user != null && (await this.gate(user))) return true;
    const fresh = await this.get(login, { fresh: true });
    return fresh != null && (await this.gate(fresh, { fresh: true }));
  }

  /**
   * Sign-out: every sign-in of `login` made until now stops, on every device and every isolate at once
   * (the gate's caller says when each was made, and server/identity/admit.ts reads `users.sessions` live with `identities`).
   */
  async endSessions(login: string, now = Date.now()): Promise<void> {
    login = login.toLowerCase();
    await this.sql.run("UPDATE users SET sessions = ?2 WHERE login = ?1", login, now);
    this.known.delete(login);
    this.accessChanged(login);
  }

  /** Remembers a live `users` row already read by another query (Identities.find), evicting cached access if anything changed. */
  rememberRow(row: UserRow): User {
    const user = this.fromRow(row);
    const prev = this.known.get(user.login);
    if (!prev?.user || prev.user.ended < user.ended || prev.user.role != user.role || prev.user.access != user.access) {
      this.accessChanged(user.login);
    }
    if (this.known.size > 10_000) this.known.clear();
    this.known.set(user.login, { user, at: Date.now() });
    return user;
  }

  /** Evicts any cached row and access verdict for `login` that pre-date a live `users.sessions` cutoff read from SQL. */
  evictBefore(login: string, sessionsEnded: number): void {
    const key = login.toLowerCase();
    const known = this.known.get(key);
    if (known?.user && known.user.ended < sessionsEnded) {
      this.known.delete(key);
      this.accessChanged(key);
    }
  }

  /** Whether the server has an admin: a user, a person an admin added as one, or a bootstrap admin. */
  async hasAdmin(): Promise<boolean> {
    if (this.admins.size) return true;
    const rows = await this.sql.all(
      "SELECT 1 FROM users WHERE role = 'admin' UNION ALL SELECT 1 FROM people WHERE role = 'admin' AND login IS NULL LIMIT 1"
    );
    return rows.length > 0;
  }

  /**
   * A server with no admin takes `login`, an account, as its first one (server/identity/setup.ts). In one statement, so
   * of two claims at once only the first makes an admin. The result: whether `login` is the admin now.
   */
  async claim(login: string): Promise<boolean> {
    login = login.toLowerCase();
    if (await this.hasAdmin()) return false;
    const [, at, by, changes, via] = this.logged({ login }, Date.now(), { login, event: "role", role: "admin" });
    const noAdmin =
      "NOT EXISTS (SELECT 1 FROM users WHERE role = 'admin') AND NOT EXISTS (SELECT 1 FROM people WHERE role = 'admin' AND login IS NULL)";
    await this.sql.batch([
      [
        `INSERT INTO server_config_versions (at, by, changes, via)
         SELECT ?1, ?2, ?3, ?4 WHERE EXISTS (SELECT 1 FROM users WHERE login = ?5) AND ${noAdmin}`,
        at,
        by,
        changes,
        via,
        login,
      ],
      [`UPDATE users SET role = 'admin' WHERE login = ?1 AND ${noAdmin}`, login],
    ]);
    this.known.delete(login);
    const won = await this.isAdmin(login);
    if (won) {
      this.accessChanged();
      await this.pagesChanged([`user:${login}`]);
    }
    return won;
  }

  /** Whether `login` is an admin. */
  async isAdmin(who: Actor | string, opts?: { fresh?: boolean }): Promise<boolean> {
    const actor = typeof who == "string" ? { login: who } : who;
    return (await this.get(actor.login, opts))?.role == "admin";
  }

  /**
   * Whether `who` may use admin power now: they come with it (Actor.admin: a
   * browser session, or an admin token) and they're an admin, as of now.
   * isAdmin is asked on every request (remembered REMEMBER_MS), so an admin
   * made a user loses admin power within seconds, whatever tokens they hold.
   */
  async actsAsAdmin(who: Actor | string): Promise<boolean> {
    if (typeof who == "string" || !who.admin) return false;
    return this.isAdmin(who);
  }

  /**
   * Someone signed in, or came back: when, and (given) their name as GitHub
   * gives it now. A bootstrap admin gets their row the first time; `create`
   * makes one for anyone (local development, where everyone may sign in).
   * Returns them, or null if they may not sign in. The time is written at
   * most every few minutes, unless the name changed.
   */
  async signedIn(
    login: string,
    name?: string | null,
    opts: { create?: boolean; background?: (work: Promise<unknown>) => void } = {}
  ): Promise<User | null> {
    login = login.toLowerCase();
    const given = name?.trim().slice(0, 100) || null;
    let user = await this.get(login);
    const now = Date.now();
    if (!user && !opts.create) user = await this.get(login, { fresh: true });
    // No new row is made under a reserved name (shared/reserved-names.ts): local development's ?user=agent signs in
    // nobody. (A bootstrap admin is a user already, above: dev/start.ts refuses a reserved DEV_LOGIN.)
    if (!user && (!opts.create || reservedAs(login))) return null;
    if (user && !(await this.gate(user))) {
      user = await this.get(login, { fresh: true });
      if (!user || !(await this.gate(user, { fresh: true }))) return null;
    }
    // A bootstrap admin with no row yet has created 0.
    if (user && user.created != 0 && (given == null || user.name == given)) {
      const seen = Math.max(this.seenAt.get(login) ?? 0, user.lastSeen ?? 0);
      if (now - seen < SEEN_EVERY_MS) {
        if (this.seenAt.size > 10_000) this.seenAt.clear();
        this.seenAt.set(login, seen);
        return user;
      }
      if (this.seenAt.size > 10_000) this.seenAt.clear();
      this.seenAt.set(login, now);
      const updated: User = { ...user, lastSeen: now };
      const keptAt = this.known.get(login)?.at ?? now;
      if (this.known.size > 10_000) this.known.clear();
      this.known.set(login, { user: updated, at: keptAt });
      const write = this.sql.run("UPDATE users SET last_seen = ?2 WHERE login = ?1", login, now);
      if (opts.background) opts.background(write.catch(() => {}));
      else await write;
      return updated;
    }
    this.seenAt.set(login, now);
    if (this.seenAt.size > 10_000) this.seenAt.clear();
    await this.sql.batch([
      // Local development, where everyone may sign in: a new row gets explicit user access.
      [
        `INSERT INTO users (login, name, role, access, created, added_by, last_seen) VALUES (?1, COALESCE(?2, ?1), 'user', ?4, ?3, NULL, ?3)
       ON CONFLICT (login) DO UPDATE SET name = COALESCE(?2, name), last_seen = ?3`,
        login,
        given,
        now,
        opts.create ? "user" : null,
      ],
    ]);
    if (opts.create && !user) this.accessChanged();
    this.known.delete(login);
    if (!user || user.created == 0) await this.pagesChanged([`user:${login}`]);
    return this.get(login);
  }

  /** Forgets what was remembered of `login` (a row written elsewhere: a new account, server/directory/identities.ts). */
  /** Each login's picture, for a list of people (a share list): those with one; anyone ("*") has none. */
  async avatars(logins: string[]): Promise<Record<string, string>> {
    const wanted = [...new Set(logins.map((l) => l.toLowerCase()).filter((l) => l != "*"))];
    const rows = await this.among<{ login: string; avatar: string | null }>(
      (logins) => `SELECT login, avatar FROM users WHERE login IN (${logins}) AND avatar IS NOT NULL`,
      wanted
    );
    return Object.fromEntries(rows.flatMap((r) => (safeAvatar(r.avatar) ? [[r.login, safeAvatar(r.avatar)!]] : [])));
  }

  forget(login: string): void {
    this.known.delete(login.toLowerCase());
  }

  /** The rows of a statement about these logins (`sql` gets their places). D1 binds at most 100 values to a statement. */
  private async among<T>(sql: (logins: string) => string, logins: readonly string[]): Promise<T[]> {
    const rows: T[] = [];
    for (let i = 0; i < logins.length; i += 90) {
      const some = logins.slice(i, i + 90);
      rows.push(...(await this.sql.all<T>(sql(some.map((_, j) => `?${j + 1}`).join(", ")), ...some)));
    }
    return rows;
  }

  /**
   * The accounts that hold a reserved name (shared/reserved-names.ts), from before it was one, for the health check
   * (server/health.ts). By the names themselves, not all that read as one: it runs each minute.
   */
  async reserved(): Promise<string[]> {
    const held = await this.among<{ login: string }>((logins) => `SELECT login FROM users WHERE login IN (${logins})`, RESERVED_NAMES);
    return held.map((r) => r.login).sort();
  }

  // ------------------------------------------------------------ admin only

  /** Every user, bootstrap admins who haven't signed in yet included, by login. Admins only. */
  list(by: Actor): Effect.Effect<User[], NotAllowed> {
    return Effect.gen({ self: this }, function* () {
      yield* this.mustAdmin(by);
      const rows = (yield* Effect.promise(() => this.sql.all<UserRow>("SELECT * FROM users ORDER BY login"))).map((r) => this.fromRow(r));
      const listed = new Set(rows.map((u) => u.login));
      const pending = [...this.admins].filter((a) => !listed.has(a)).map((a) => this.bootstrapUser(a));
      return [...rows, ...pending].sort((a, b) => a.login.localeCompare(b.login));
    });
  }

  /**
   * An account by its username, with explicit access unless `access: false` (or changes the role of one that's there).
   * Admins only. A person who hasn't signed in yet is added by their provider account instead (People.addUser).
   */
  add(by: Actor, login: string, opts: { role?: UserRole; name?: string; access?: boolean } = {}): Effect.Effect<User, NotAllowed> {
    return Effect.gen({ self: this }, function* () {
      yield* this.mustAdmin(by);
      login = login.trim().toLowerCase();
      if (!LOGIN.test(login)) return yield* new NotAllowed({ message: `"${login}" isn't a GitHub login.` });
      const role = opts.role ?? "user";
      if (role != "admin" && this.isBootstrapAdmin(login))
        return yield* new NotAllowed({ message: `${login} is the dev server's own admin (DEV_LOGIN): they stay one.` });
      const had = yield* Effect.promise(() => this.get(login)),
        at = Date.now();
      // A new account never gets a reserved name; one that holds it from before keeps its row, and its role may change.
      const reserved = had ? null : reservedProblem(login);
      if (reserved) return yield* new NotAllowed({ message: reserved });
      yield* Effect.promise(() =>
        this.sql.batch([
          [
            `INSERT INTO users (login, name, role, access, created, added_by, added_via) VALUES (?1, ?2, ?3, ?7, ?4, ?5, ?6)
       ON CONFLICT (login) DO UPDATE SET role = ?3, access = ?7`,
            login,
            opts.name?.trim() || login,
            this.isBootstrapAdmin(login) ? "admin" : role,
            at,
            by.login.toLowerCase(),
            by.via ?? null,
            opts.access === false ? null : "user",
          ],
          this.logged(by, at, had && had.created != 0 ? { login, event: "role", role } : { login, event: "added", role }),
        ])
      );
      this.known.delete(login);
      this.accessChanged();
      yield* Effect.promise(() => this.pagesChanged([`user:${login}`]));
      return (yield* Effect.promise(() => this.get(login)))!;
    });
  }

  /**
   * Changes a user's server role: admin or user. Admins only; the server keeps an admin, and a bootstrap admin stays
   * one. Demoting an admin to user (or explicitly giving someone the user role) gives them explicit user access so they
   * stay allowed and listed on the Access page.
   */
  setRole(by: Actor, login: string, role: UserRole): Effect.Effect<User, NotAllowed | NotFound> {
    return Effect.gen({ self: this }, function* () {
      yield* this.mustAdmin(by);
      login = login.toLowerCase();
      const user = yield* Effect.promise(() => this.get(login, { fresh: true }));
      if (!user) return yield* new NotFound({ message: `${login} isn't a user: add them first.` });
      if (role == "admin" && user.role == "admin") return user;
      if (role != "admin" && user.bootstrap)
        return yield* new NotAllowed({ message: `${login} is the dev server's own admin (DEV_LOGIN): they stay one.` });
      if (role != "admin" && user.role == "admin") yield* this.mustKeepAnAdmin(by, login);
      const access = role == "admin" ? (user.access ? "user" : null) : "user";
      yield* Effect.promise(() =>
        this.sql.batch([
          // A bootstrap admin with no row yet gets it, as signing in would.
          ["INSERT INTO users (login, name, role, created) VALUES (?1, ?1, 'user', ?2) ON CONFLICT (login) DO NOTHING", login, Date.now()],
          ["UPDATE users SET role = ?2, access = ?3 WHERE login = ?1", login, role, access],
          this.logged(by, Date.now(), { login, event: "role", role }),
        ])
      );
      this.known.delete(login);
      this.accessChanged();
      yield* Effect.promise(() => this.pagesChanged([`user:${login}`]));
      return (yield* Effect.promise(() => this.get(login)))!;
    });
  }

  /** Takes a user off the people's list: while only the listed people sign in, they can't any more. The connected agent's access to their documents ends, however people sign in. Their account and documents stay. Admins only. */
  unlist(by: Actor, login: string): Effect.Effect<User, NotAllowed | NotFound> {
    return Effect.gen({ self: this }, function* () {
      yield* this.mustAdmin(by);
      login = login.toLowerCase();
      const user = yield* Effect.promise(() => this.get(login, { fresh: true }));
      if (!user) return yield* new NotFound({ message: `${login} isn't a user.` });
      if (user.role == "admin")
        return yield* new NotAllowed({ message: `${login} is an admin: admins can always sign in. Change their role first.` });
      yield* Effect.promise(() =>
        this.sql.batch([
          ["UPDATE users SET access = NULL WHERE login = ?1", login],
          endConnected(login),
          this.logged(by, Date.now(), { login, event: "removed" }),
        ])
      );
      this.known.delete(login);
      this.accessChanged();
      yield* Effect.promise(() => this.pagesChanged([`user:${login}`]));
      return (yield* Effect.promise(() => this.get(login)))!;
    });
  }

  /** Throws NotAllowed if `login` is the server's last admin (bootstrap admins count, signed in or not). */
  private mustKeepAnAdmin(by: Actor, login: string): Effect.Effect<void, NotAllowed> {
    return Effect.gen({ self: this }, function* () {
      const rows = yield* Effect.promise(() => this.sql.all<{ login: string }>("SELECT login FROM users WHERE role = 'admin'"));
      const others = new Set([...rows.map((r) => r.login), ...this.admins]);
      others.delete(login);
      if (others.size > 0) return;
      return yield* new NotAllowed({
        message: `${login == by.login.toLowerCase() ? "You're" : `${login} is`} the last admin: make someone else an admin first, so the server keeps one.`,
      });
    });
  }

  /** The changelog's entry for a change to a user, under the admin who made it and how. */
  private logged(by: Actor, at: number, user: { login: string; event: "added" | "role" | "removed"; role?: string }): Statement {
    return changeLogEntry(at, by.login, by.via, [{ key: "user", from: null, to: null, user }], by.grant);
  }

  /** Fails with NotAllowed unless `by` is an admin with admin power (actsAsAdmin). */
  mustAdmin(by: Actor): Effect.Effect<void, NotAllowed> {
    return Effect.gen({ self: this }, function* () {
      if (yield* Effect.promise(() => this.actsAsAdmin(by))) return;
      if (yield* Effect.promise(() => this.isAdmin(by))) return yield* new NotAllowed({ message: LOCKED });
      return yield* new NotAllowed({ message: "Only an admin can do that." });
    });
  }

  private fromRow(r: UserRow): User {
    const bootstrap = this.isBootstrapAdmin(r.login),
      role = bootstrap ? "admin" : r.role;
    return {
      login: r.login,
      name: r.name,
      role,
      access: r.access != null,
      bootstrap,
      created: Number(r.created),
      addedBy: r.added_by,
      addedVia: r.added_via ?? null,
      lastSeen: r.last_seen == null ? null : Number(r.last_seen),
      avatar: safeAvatar(r.avatar),
      ended: Number(r.sessions ?? 0),
    };
  }

  /** A bootstrap admin with no row yet (created 0: never signed in). */
  private bootstrapUser(login: string): User {
    return {
      login,
      name: login,
      role: "admin",
      access: false,
      bootstrap: true,
      created: 0,
      addedBy: null,
      lastSeen: null,
      avatar: null,
      ended: 0,
    };
  }
}
