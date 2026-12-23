// How each account signs in: the identities table (server/migrations/0001_erga.sql),
// one row for each identity a provider vouches for, by the provider's stable
// subject id (GitHub's numeric account id, Google's `sub`), never by an email
// or a GitHub login. Each provider's account is its own Erga account (one
// identity each); nothing links two. The emails table keeps the
// addresses the provider verified at the last sign-in: they match a person an
// admin added by an email (people.ts), and never find or link an account.
//
// The directory never asks which provider an identity is of: a provider is an
// id (shared/sign-in.ts has its name), and a `Vouched` says all that the
// directory reads of a sign-in. How a sign-in works is server/identity/'s.
//
// A username is the account's name in its addresses (/<username>/<id>): free
// to choose on the first sign-in, valid for an address, and not a name in use
// (an account, a bootstrap admin, a document's owner, a share, an old
// address) nor one that reads as a reserved name (shared/reserved-names.ts: the app's routes, Erga's own names, the
// agents'). The accounts from before identities keep their GitHub login as their username.

import * as Effect from "effect/Effect";
import type { Sql, Statement } from "./model.ts";
import { reservedProblem } from "../../shared/reserved-names.ts";
import { providerLabel } from "../../shared/sign-in.ts";
import { NotAllowed, SETTINGS_VERSION, type UserRole, type Users } from "./users.ts";
import { emailKey, emailKeySql } from "./email-key.ts";

/** A provider's id: an OAuth provider's ("github", "google"), or "sso" (shared/sign-in.ts, SIGN_IN_PROVIDERS). */
export type SignInProvider = string;

/** An identity, as kept. */
export interface Identity {
  provider: SignInProvider;
  subject: string;
  login: string;
  /** What the provider called them at their last sign-in (a GitHub login, a Google email): to show only. */
  handle: string | null;
  created: number;
  lastUsed: number | null;
  /** The groups the provider said they are in, as the access rules match them (access.ts, groupOf); none known: []. */
  groups: string[];
}

/**
 * Who a provider says someone is, at a sign-in: all the app knows of one, the same from every way to sign in. Each
 * mode of sign-in has one place that makes it (server/identity/providers.ts for an OAuth provider, caller.ts for the
 * gate in front); the steps after it are shared (accounts.ts). Always there: `subject`, which finds the account, and
 * `handle`, a name the person knows as theirs.
 */
export interface Vouched {
  provider: SignInProvider;
  /** The provider's stable id for them (GitHub's account id, as text; Google's sub; the organization's sign-in's sub). */
  subject: string;
  /** What the provider calls them (a GitHub login; a Google email; the email the organization's sign-in gives, "" when it gives none). */
  handle: string;
  /** Their display name, if the provider gives one. */
  name: string | null;
  /** Their email addresses, as the provider gives them, and whether it verified each (a provider that vouches for none gives none). */
  emails: { email: string; verified: boolean }[];
  /**
   * The groups the provider says they are in at this sign-in, as the access rules match them (access.ts, groupOf);
   * null or absent: not asked, or no answer, so those of their last sign-in stand.
   */
  groups?: string[] | null;
  /** Their picture's address, one a page may show (shared/avatars.ts); null or absent: none. */
  picture?: string | null;
}

/** The addresses the provider verified, lowercase: never a noreply one. No address ever finds or links an account. */
export function vouchedEmails(v: Pick<Vouched, "emails">): string[] {
  return [
    ...new Set(
      v.emails
        .filter((e) => e.verified)
        .map((e) => e.email.trim().toLowerCase())
        .filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && !e.endsWith("@users.noreply.github.com"))
    ),
  ];
}

/** The keys of the addresses the provider verified (email-key.ts): what a share or a person waits under is matched by. */
export const vouchedKeys = (v: Pick<Vouched, "emails">): string[] => [...new Set(vouchedEmails(v).map(emailKey))];

export const USERNAME = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/;
/** A text as a username's characters: lowercase letters and digits, with one dash for each run of anything else. */
const valid = (from: string) =>
  from
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/, "");
/** The username a provider's name for someone gives: a login, or an address's part before the @, made valid. "": none. */
export const usernameFrom = (handle: string): string => valid(handle.split("@")[0]);

interface Row {
  provider: SignInProvider;
  subject: string;
  login: string;
  handle: string | null;
  created: number;
  last_used: number | null;
  groups?: string | null;
}
/** The groups kept on an identity (a JSON list); [] for none, or for anything else. */
export const groupsOf = (raw: string | null | undefined): string[] => {
  try {
    const v = raw ? JSON.parse(raw) : null;
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
};
const fromRow = (r: Row): Identity => ({
  provider: r.provider,
  subject: String(r.subject),
  login: r.login,
  handle: r.handle,
  created: Number(r.created),
  lastUsed: r.last_used == null ? null : Number(r.last_used),
  groups: groupsOf(r.groups),
});

export class Identities {
  /** Told the stored row of the setting sign_in each time `find` reads it with an identity (the directory remembers it: ServerConfig.remember). */
  signInRead: (stored: string | null) => void = () => {};

  constructor(
    private sql: Sql,
    private users: Users
  ) {}

  /**
   * The identity a provider's subject id is, if any account has it, together with the account's live `users` row read
   * in the same query. Hydrates `Users`'s cache with the live row (evicting stale access when `sessions`, `role` or
   * `access` moved) so a sign-out and a role's change take effect at once everywhere with no extra query. The stored
   * row of the setting sign_in comes in the same query (signInRead): whether the account may sign in is asked next,
   * with no query more for a listed person, and another isolate's change of the rule counts at once.
   */
  async find(provider: SignInProvider, subject: string): Promise<(Identity & { sessionsEnded: number }) | null> {
    const [row] = await this.sql.all<
      Row & {
        // (The account's row, or null in each when the account is gone: a LEFT JOIN.)
        u_login: string | null;
        u_name: string | null;
        u_role: UserRole | null;
        u_access: string | null;
        u_created: number | null;
        u_added_by: string | null;
        u_added_via: string | null;
        u_last_seen: number | null;
        u_avatar: string | null;
        u_sessions: number | null;
        sign_in: string | null;
        settings: number | null;
      }
    >(
      `SELECT i.*, u.login AS u_login, u.name AS u_name, u.role AS u_role, u.access AS u_access,
         u.created AS u_created, u.added_by AS u_added_by, u.added_via AS u_added_via,
         u.last_seen AS u_last_seen, u.avatar AS u_avatar, u.sessions AS u_sessions,
         (SELECT c.value FROM server_config c WHERE c.key = 'sign_in') AS sign_in, ${SETTINGS_VERSION} AS settings
       FROM identities i LEFT JOIN users u ON u.login = i.login
       WHERE i.provider = ?1 AND i.subject = ?2`,
      provider,
      subject
    );
    if (!row) return null;
    this.users.settingsRead(row.settings);
    this.signInRead(row.sign_in);
    const sessionsEnded = Number(row.u_sessions);
    if (row.u_login != null && row.u_role != null && row.u_created != null) {
      this.users.rememberRow({
        login: row.u_login,
        name: row.u_name ?? row.u_login,
        role: row.u_role,
        access: row.u_access,
        created: Number(row.u_created),
        added_by: row.u_added_by,
        added_via: row.u_added_via,
        last_seen: row.u_last_seen == null ? null : Number(row.u_last_seen),
        avatar: row.u_avatar,
        sessions: sessionsEnded,
      });
    } else {
      this.users.forget(row.login);
      this.users.accessChanged(row.login);
    }
    return { ...fromRow(row), sessionsEnded };
  }

  /** An account's identities, by provider. */
  async of(login: string): Promise<Identity[]> {
    return (await this.sql.all<Row>("SELECT * FROM identities WHERE login = ?1 ORDER BY provider", login.toLowerCase())).map(fromRow);
  }

  /** Every account's identities, by login (the Access page). */
  async byLogin(): Promise<Map<string, Identity[]>> {
    const map = new Map<string, Identity[]>();
    for (const r of await this.sql.all<Row>("SELECT * FROM identities ORDER BY provider"))
      map.set(r.login, [...(map.get(r.login) ?? []), fromRow(r)]);
    return map;
  }

  /** The statements that make an identity's kept addresses those it vouches for now (vouchedEmails). */
  private emailStatements(login: string, v: Vouched, at: number): Statement[] {
    return [
      ["DELETE FROM emails WHERE provider = ?1 AND subject = ?2", v.provider, v.subject],
      ...vouchedEmails(v).map(
        (email): Statement => [
          "INSERT OR REPLACE INTO emails (provider, subject, email, login, seen) VALUES (?1, ?2, ?3, ?4, ?5)",
          v.provider,
          v.subject,
          email,
          login.toLowerCase(),
          at,
        ]
      ),
    ];
  }

  /** An identity's addresses, refreshed at its sign-in: its account stays the one its subject id names. */
  async refreshEmails(login: string, v: Vouched): Promise<void> {
    await this.sql.batch(this.emailStatements(login, v, Date.now()));
  }

  /** The accounts whose sign-ins verified an address, by any spelling of it (email-key.ts). */
  async loginsOf(email: string): Promise<string[]> {
    return (
      await this.sql.all<{ login: string }>(
        `SELECT DISTINCT login FROM emails WHERE ${emailKeySql("email")} = ?1 ORDER BY login`,
        emailKey(email)
      )
    ).map((r) => r.login);
  }

  /** An account's verified addresses, from all its identities. */
  async emailsOf(login: string): Promise<string[]> {
    return (
      await this.sql.all<{ email: string }>("SELECT DISTINCT email FROM emails WHERE login = ?1 ORDER BY email", login.toLowerCase())
    ).map((r) => r.email);
  }

  /** The statement that links an identity to an account (with `link`, or in a batch that makes the account). */
  private linkStatement(login: string, v: Vouched, at: number): Statement {
    return [
      "INSERT INTO identities (provider, subject, login, handle, created, last_used, groups) VALUES (?1, ?2, ?3, ?4, ?5, ?5, ?6)",
      v.provider,
      v.subject,
      login.toLowerCase(),
      v.handle || null,
      at,
      v.groups ? JSON.stringify(v.groups) : null,
    ];
  }

  /**
   * Links an identity to an account. Refused when the identity is another account's, or the account already has one
   * of that provider (rule: at most one each).
   */
  link(login: string, v: Vouched): Effect.Effect<void, NotAllowed> {
    return Effect.gen({ self: this }, function* () {
      login = login.toLowerCase();
      const had = yield* Effect.promise(() => this.find(v.provider, v.subject));
      if (had) {
        if (had.login == login) return;
        return yield* new NotAllowed({
          message: `This ${label(v.provider)} account already signs in to another Erga account (${had.login}).`,
        });
      }
      if ((yield* Effect.promise(() => this.of(login))).some((i) => i.provider == v.provider))
        return yield* new NotAllowed({ message: `${login} already signs in with another ${label(v.provider)} account.` });
      yield* Effect.tryPromise({
        try: async () => {
          await this.sql.batch([
            this.linkStatement(login, v, Date.now()),
            ...this.emailStatements(login, v, Date.now()),
            avatarStatement(login, v),
          ]);
          this.users.forget(login);
        },
        catch: () =>
          new NotAllowed({
            message: `${login} already signs in with ${label(v.provider)}, or this ${label(v.provider)} account signs in to another Erga account.`,
          }),
      });
    });
  }

  /** An identity signed in again: when, what the provider calls them now, and their picture now. */
  async used(v: Pick<Vouched, "provider" | "subject" | "handle" | "groups" | "picture">): Promise<void> {
    const at = Date.now();
    const [row] = await this.sql.all<{ login: string }>(
      "UPDATE users SET avatar = ?3 WHERE login = (SELECT login FROM identities WHERE provider = ?1 AND subject = ?2) RETURNING login",
      v.provider,
      v.subject,
      v.picture ?? null
    );
    if (row) this.users.forget(row.login);
    // Its groups, when the provider answered this time: recorded, the old answer replaced.
    await this.sql.run(
      "UPDATE identities SET last_used = ?3, handle = COALESCE(?4, handle), groups = COALESCE(?5, groups) WHERE provider = ?1 AND subject = ?2",
      v.provider,
      v.subject,
      at,
      v.handle || null,
      v.groups ? JSON.stringify(v.groups) : null
    );
  }

  /** Why `name` can't be a new account's username, or null if it can. */
  async usernameProblem(raw: string): Promise<string | null> {
    const name = raw.trim().toLowerCase();
    if (!name) return "Choose a username.";
    // First: a name that reads as a reserved one ("admin.", "аdmin") is told so, not which characters a username has.
    const reserved = reservedProblem(name);
    if (reserved) return reserved;
    if (name.length > 39) return "A username is at most 39 characters.";
    if (!USERNAME.test(name))
      return "A username has only lowercase letters, digits and dashes, and starts and ends with a letter or a digit.";
    if (name.includes("--")) return "A username has no two dashes together.";
    if (await this.inUse(name)) return `"${name}" is taken: choose another.`;
    return null;
  }

  /** Whether a name is in use: an account, a bootstrap admin, an identity's account, a document's owner, a share, an old address, a folder's owner or one of its people. */
  async inUse(name: string): Promise<boolean> {
    const login = name.trim().toLowerCase();
    if (this.users.isBootstrapAdmin(login)) return true;
    const [row] = await this.sql.all<{ n: number }>(
      `SELECT (SELECT COUNT(*) FROM users WHERE login = ?1) + (SELECT COUNT(*) FROM identities WHERE login = ?1)
        + (SELECT COUNT(*) FROM documents WHERE owner = ?1) + (SELECT COUNT(*) FROM permissions WHERE login = ?1)
        + (SELECT COUNT(*) FROM slug_history WHERE owner = ?1) + (SELECT COUNT(*) FROM folders WHERE owner = ?1)
        + (SELECT COUNT(*) FROM folder_people WHERE login = ?1) AS n`,
      login
    );
    return Number(row?.n) > 0;
  }

  /**
   * A username to offer first: the provider's name for them (usernameFrom), with a number when it's taken; without one,
   * their display name ("Ada Lovelace": ada-lovelace). Never the provider's id for them. "": nothing to offer, or
   * nothing free.
   */
  async suggest(v: Pick<Vouched, "handle" | "name">): Promise<string> {
    const base = usernameFrom(v.handle) || valid(v.name ?? "");
    if (!base) return "";
    for (let i = 1; i < 50; i++) {
      const name = i == 1 ? base : `${base}${i}`;
      if (!(await this.usernameProblem(name))) return name;
    }
    return "";
  }

  /**
   * A new account, under the username its person chose, with the identity that signed them in: both or neither.
   * `role`: the one an admin gave them (people.ts; `waited`, the person whose wait it ends), or local development's; none: only the
   * group rules let them in. The username must have no problem (usernameProblem); two people who choose one at once
   * can't both have it.
   */
  createAccount(username: string, v: Vouched, o: { role?: UserRole; waited?: number } = {}): Effect.Effect<string, NotAllowed> {
    return Effect.gen({ self: this }, function* () {
      const login = username.trim().toLowerCase();
      const problem = yield* Effect.promise(() => this.usernameProblem(login));
      if (problem) return yield* new NotAllowed({ message: problem });
      if (yield* Effect.promise(() => this.find(v.provider, v.subject)))
        return yield* new NotAllowed({ message: `This ${label(v.provider)} account already signs in to an Erga account.` });
      const at = Date.now(),
        name = v.name?.trim().slice(0, 100) || login;
      yield* Effect.tryPromise({
        try: () =>
          this.sql.batch([
            [
              "INSERT INTO users (login, name, role, access, created, added_by, last_seen) VALUES (?1, ?2, ?4, ?5, ?3, NULL, ?3)",
              login,
              name,
              at,
              o.role == "admin" ? "admin" : "user",
              o.role == "user" ? "user" : null,
            ],
            this.linkStatement(login, v, at),
            ...this.emailStatements(login, v, at),
            avatarStatement(login, v),
            ...(o.waited != null ? [["DELETE FROM people WHERE id = ?1", o.waited] as Statement] : []),
          ]),
        catch: () => new NotAllowed({ message: `"${login}" is taken: choose another.` }),
      });
      this.users.forget(login);
      if (o.role) this.users.accessChanged();
      yield* Effect.promise(() => this.users.pagesChanged([`user:${login}`, ...(o.waited != null ? [`person:${o.waited}`] : [])]));
      return login;
    });
  }
}

export const label = providerLabel;

/** The account's picture, from the identity it signed in with now (shared/avatars.ts). */
const avatarStatement = (login: string, v: Vouched): Statement => [
  "UPDATE users SET avatar = ?2 WHERE login = ?1",
  login,
  v.picture ?? null,
];
