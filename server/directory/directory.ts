// The directory: every document's address, title, owner and who may do what
// with it, in SQL, on D1 (worker/d1.ts; locally, the dev
// server's D1). It sits behind the three-method `Sql` below, so the tests
// run it on bun:sqlite. A document's content and live room stay with its own
// host (a DocumentObject Durable Object, named by the document's id). The server's
// users and admins and its settings are on the same
// database, and reached through the directory: `dir.users`, `dir.config`,
// and the API keys admins enter, `dir.credentials`, and each person's own, `dir.personKeys`.
//
// Addresses: /d/<id> always works. /<owner>/<slug> is the pretty, canonical
// one; /<owner>/<id> and /<owner>/<an old slug> lead to it. A slug is unique
// among one owner's documents, lowercase letters, digits and dashes. It
// follows the title (slugified) until someone sets it, and the title follows
// the page's first heading until someone sets it. Every slug a document
// leaves is kept in slug_history, so old links keep working, until another
// of the owner's documents takes that slug (as GitHub does with renamed
// repositories).
//
// Permissions: a document has one owner (who made it, whose address it's
// under), and may have editors and viewers; a permission for "*" is one for
// anyone who has the link, which counts only while the server lets users
// share so (`sharing`: the Access page's switch). Whether someone may do
// something with a document is decided in one place, `may`:
//
//   open           owner, editor, viewer
//   edit, rename   owner, editor
//   delete, share  owner
//
// Server admins get nothing on documents by being admins. No list shows a
// test document (`test`: one the test people made, whom Erga no longer has).
//
// The default homepage (owner HOME_OWNER, at /_home: nobody's) is the
// exception: every admin edits it (homeRole), and it is on their list (`list`).
//
// A document's host (its Durable Object) keeps a copy of the document's
// permissions, so a request to the document needs no query here: it decides
// with `decide`, the same rule `access` uses. D1 stays the truth: every
// change here (`share`) is pushed to the host at once (`permissionsChanged`),
// and the host reads them afresh when it has none, or an old copy.

import * as Effect from "effect/Effect";
import { ServerConfig, type SignInRule } from "./settings.ts";
import { AccessRules, SIGN_IN_KEY, type Facts } from "./access.ts";
import { type AccountLookup, People, type Person, personHandle } from "./people.ts";
import { type Actor, NotAllowed, NotFound, type User, type UserRole, Users } from "./users.ts";

import { Credentials, PersonKeys, type KeyCheck } from "./api-keys.ts";
import { PageLlm } from "./page-llm.ts";
import { type LinkHeld, Links } from "./links.ts";
import { Deploys } from "./deploys.ts";
import { Feedback } from "./feedback.ts";
import { Activity } from "./activity.ts";
import { Lists } from "./lists.ts";
import { Requests } from "./requests.ts";
import { Identities, type SignInProvider, type Vouched, vouchedEmails } from "./identities.ts";
import { sharee } from "./sharee.ts";
import { providerName, SIGN_IN_PROVIDERS, SSO } from "../../shared/sign-in.ts";
import { PROVIDERS } from "../../shared/models.ts";
import { SLUG_MAX, slugify } from "../../document/model/pages.ts";
import { HOME_OWNER, HOME_SLUG, NameError, UNTITLED } from "../../document/model/names.ts";
import type { Role } from "../../document/model/access.ts";
import {
  type Action,
  ANYONE,
  type DocRow,
  fromRow,
  idShaped,
  isPerson,
  LINK,
  NO_LINK_SHARING,
  type NewDoc,
  type News,
  type Permission,
  RESERVED,
  type Route,
  type Row,
  type Sql,
  type Statement,
  type Who,
  type Grant,
  GRANTS,
} from "./model.ts";

const RANK: Record<Role, number> = { viewer: 1, commenter: 2, editor: 3, owner: 4 };
// "comment": see, add and reply to comments, and resolve one's own threads. The least role that may: a commenter,
// between viewer and editor. Viewers see no comments.
const ALLOWS: Record<Action, Role> = {
  open: "viewer",
  comment: "commenter",
  edit: "editor",
  rename: "editor",
  delete: "owner",
  share: "owner",
};

/** Whether a role (from `Directory.access`) allows an action: what `may` decides, for a caller that already has the role. */
export const roleMay = (role: Role | null, action: Action): boolean => role != null && RANK[role] >= RANK[ALLOWS[action]];

export const TITLE_MAX = 200;

const unique = (e: unknown) => /UNIQUE constraint failed|SQLITE_CONSTRAINT/i.test(String((e as Error)?.message ?? e));

export class Directory {
  /** Routes by id (they never change), so a document's subrequests don't each ask the database. */
  private routes = new Map<string, Route>();
  /** Who may sign in, and who's an admin. */
  readonly users: Users;
  /** The server's settings. */
  readonly config: ServerConfig;
  /** The API keys admins enter, encrypted. */
  readonly credentials: Credentials;
  /** Each person's own API keys, for their own agent. */
  readonly personKeys: PersonKeys;
  /** The Document LLM API (a document's script calls a model as its viewer): each document's setting, and the log of the calls. */
  readonly pageLlm: PageLlm;
  /** Each document's share link, and who holds it. */
  readonly links: Links;
  /** The feedback people sent, and the status of each. */
  readonly feedback: Feedback;
  /** The instance's deploys and rollbacks, and what it and its deployer tell each other (the Deploy page). */
  readonly deploys: Deploys;
  /** What people did each day: the Analytics page (/admin). */
  readonly activity: Activity;
  /** How each account signs in (its GitHub and Google identities), and usernames. */
  readonly identities: Identities;
  /** Who may use the server, by group: the one group (the Access page). */
  readonly rules: AccessRules;
  /** The people an admin added before their first sign-in (the Access page). */
  readonly people: People;
  /** A person's lists of documents (/documents, /documents/archived), and an admin's search of everyone's. */
  readonly lists: Lists;
  /** Requests for access to a document, for its owner to answer (requests.ts). */
  readonly requests: Requests;
  /** The providers an admin adds a person by on this server (the sign-in's: server/identity/), and how a login's account is found. */
  readonly providers: readonly SignInProvider[];
  private readonly lookup: AccountLookup | null;

  /**
   * `admins`: the deploy's bootstrap admins. `locked`: settings
   * the deploy fixes. `credentialSecret`: what the API keys are
   * encrypted with (none: they can't be stored); `fallback`: which Worker
   * secrets stand in for them.
   */
  /** Tells a document's host its permissions now (the platform's: its Durable Object keeps a copy); none: the document is gone. */
  private readonly permissionsChanged: (id: string, permissions: Permission[]) => Promise<void>;
  /** Tells the open pages that show these rows (the platform's news hub: server/news/); none: nobody listens. */
  private readonly news: ((news: News[]) => Promise<void>) | null;

  /** Local development, where everyone may sign in while the access rules let in accounts one by one (accounts.ts, mayJoin). */
  readonly local: boolean;
  /** Single sign-on: the organization's sign-in decides who is in, so anyone admitted signs in as a user. */
  readonly sso: boolean;

  constructor(
    private sql: Sql,
    opts: {
      admins?: Iterable<string>;
      locked?: Record<string, unknown>;
      defaults?: Record<string, unknown>;
      local?: boolean;
      providers?: readonly SignInProvider[];
      lookup?: AccountLookup;
      changed?: (key: string) => Promise<void>;
      credentialSecret?: string | null;
      fallback?: (env: string) => boolean;
      keyCheck?: KeyCheck;
      permissionsChanged?: (id: string, permissions: Permission[]) => Promise<void>;
      news?: (news: News[]) => Promise<void>;
    } = {}
  ) {
    this.permissionsChanged = opts.permissionsChanged ?? (async () => {});
    this.news = opts.news ?? null;
    this.local = !!opts.local;
    this.users = new Users(sql, opts.admins);
    this.identities = new Identities(sql, this.users);
    this.rules = new AccessRules(sql, this.users);
    this.people = new People(sql, this.users);
    this.lists = new Lists(sql, this.users, (news) => this.publish(news));
    this.requests = new Requests(sql);
    this.providers = opts.providers ?? [];
    this.sso = this.providers.includes(SSO);
    this.lookup = opts.lookup ?? null;
    // The one rule that is set (anyone, the group, the listed people) or SSO decides who may sign in (Users.allowed, Users.signedIn).
    this.users.gate = (user, opts) => this.maySignIn(user, opts);
    this.users.accessChanged = (login) => {
      if (login) this.known.delete(login.toLowerCase());
      else this.rules.forget();
    };
    this.users.pagesChanged = (keys) => this.adminChanged(keys);
    this.credentials = new Credentials(sql, this.users, opts.credentialSecret ?? null, opts.fallback, opts.keyCheck);
    this.personKeys = new PersonKeys(sql, opts.credentialSecret ?? null, opts.keyCheck);
    this.pageLlm = new PageLlm(sql);
    this.links = new Links(sql, opts.credentialSecret);
    this.feedback = new Feedback(sql, this.users);
    this.deploys = new Deploys(sql, this.users);
    this.activity = new Activity(sql, this.users);
    this.config = new ServerConfig(sql, this.users, {
      locked: opts.locked,
      defaults: opts.defaults,
      changed: async (key) => {
        if (key == "sign_in") this.rules.forget();
        // (Every link went with the write: `also`.) Their permissions go, and their hosts hear.
        if (key == "public_sharing") for (const id of await this.links.unshared()) await this.tell(id, await this.permissions(id));
        await opts.changed?.(key);
        await this.adminChanged([key, ...this.config.under(key)].map((k) => `setting:${k}`).concat(key == "sign_in" ? [SIGN_IN_KEY] : []));
      },
      // Sharing by link is switched, on or off: every link goes with it, so no switch brings one back.
      also: (key) => (key == "public_sharing" ? this.links.noneLeft() : []),
    });
    this.identities.signInRead = (stored) => this.config.remember("sign_in", stored);
  }

  /**
   * Keeps the server's own health report (server/health.ts, tick) as the one row of `health`: the ops tool reads it
   * there, through the platform's database API.
   */
  async keepHealth(report: { ok: boolean; version: string | null; checks: object }, at: number): Promise<void> {
    await this.sql.run(
      "INSERT INTO health (id, at, version, ok, checks) VALUES (1, ?1, ?2, ?3, ?4) ON CONFLICT (id) DO UPDATE SET at = excluded.at, version = excluded.version, ok = excluded.ok, checks = excluded.checks",
      at,
      report.version,
      report.ok ? 1 : 0,
      JSON.stringify(report.checks)
    );
  }

  /** The custom domains that a deploy removed, and whose documents are not unpublished yet (server/sites/domains.ts, unpublishRemoved). */
  async removedDomains(): Promise<string[]> {
    return (await this.sql.all<{ domain: string }>("SELECT domain FROM removed_domains")).map((r) => r.domain);
  }
  async forgetRemovedDomain(domain: string): Promise<void> {
    await this.sql.run("DELETE FROM removed_domains WHERE domain = ?1", domain);
  }

  /**
   * The document a reference names: its id, its address (/<owner>/<slug>,
   * an old slug, /d/<id>) or a URL with one of those as its path.
   */
  async find(ref: string): Promise<DocRow | null> {
    let path = ref.trim();
    try {
      if (/^https?:\/\//i.test(path)) path = new URL(path).pathname;
    } catch {
      return null;
    }
    if (idShaped(path)) return this.get(path);
    if (/^\/?_home\/?$/.test(path)) return (await this.locate(HOME_OWNER, HOME_SLUG))?.doc ?? null;
    const [, first, second] = /^\/?([^/]+)\/([^/?#]+)\/?$/.exec(path) ?? [];
    if (!first || !second) return null;
    if (first == "d") return idShaped(second) ? this.get(second) : null;
    return (await this.locate(first, second))?.doc ?? null;
  }

  /**
   * The default homepage is nobody's: every admin edits it, with admin power (Users.actsAsAdmin: not through a token
   * without the admin scope), and anyone else signed in views it. Any other document: `role`, as its permissions say.
   */
  async homeRole(who: Who, doc: { owner: string }, role: Role | null): Promise<Role | null> {
    if (doc.owner != HOME_OWNER) return role;
    return (await this.users.actsAsAdmin(who)) ? "editor" : "viewer";
  }

  async get(id: string): Promise<DocRow | null> {
    const [row] = await this.sql.all<Row>("SELECT * FROM documents WHERE id = ?1", id);
    return row ? fromRow(row) : null;
  }

  /** A document and its permissions in one query (parent-fetch file reads, overlapped with sessionOf). */
  async load(id: string): Promise<{ doc: DocRow; permissions: { login: string; role: Role }[] } | null> {
    const rows = await this.sql.all<Row & { p_login: string | null; p_role: Role | null }>(
      `SELECT d.*, p.login AS p_login, p.role AS p_role
       FROM documents d LEFT JOIN permissions p ON p.doc_id = d.id
       WHERE d.id = ?1`,
      id
    );
    if (!rows.length) return null;
    const doc = fromRow(rows[0]);
    const permissions = rows.flatMap((r) => (r.p_login && r.p_role ? [{ login: r.p_login, role: r.p_role }] : []));
    return { doc, permissions };
  }

  /** How to reach a document by id, from memory when it's been asked before. */
  async route(id: string): Promise<Route | null> {
    const known = this.routes.get(id);
    if (known) return known;
    const doc = await this.get(id);
    if (!doc) return null;
    const route = { id: doc.id, owner: doc.owner };
    if (this.routes.size > 10_000) this.routes.clear();
    this.routes.set(id, route);
    return route;
  }

  /**
   * The document at /<owner>/<segment>: the one with that slug now, else
   * the owner's with that id, else the one that last had that slug.
   */
  async locate(owner: string, segment: string): Promise<{ doc: DocRow; via: "slug" | "id" | "history" } | null> {
    const [row] = await this.sql.all<Row & { via: number }>(
      `SELECT d.*, 0 AS via FROM documents d WHERE d.owner = ?1 AND d.slug = ?2
       UNION ALL SELECT d.*, 1 AS via FROM documents d WHERE d.owner = ?1 AND d.id = ?2
       UNION ALL SELECT d.*, 2 AS via FROM slug_history h JOIN documents d ON d.id = h.doc_id WHERE h.owner = ?1 AND h.slug = ?2
       ORDER BY via LIMIT 1`,
      owner.toLowerCase(),
      segment.toLowerCase()
    );
    return row ? { doc: fromRow(row), via: row.via == 0 ? "slug" : row.via == 1 ? "id" : "history" } : null;
  }

  /**
   * The document at /<owner>/<segment>, as `locate` finds it (or by id, given
   * `owner` "d"), and the role `who` has on it, as `access` decides: in one
   * query, since a tool call needs both before it can answer.
   */
  async openAs(who: Who, owner: string, segment: string): Promise<{ doc: DocRow; role: Role | null } | null> {
    const ownerLow = owner.toLowerCase();
    const found =
      ownerLow == "d"
        ? "SELECT d.*, 0 AS via FROM documents d WHERE d.id = ?2"
        : `SELECT d.*, 0 AS via FROM documents d WHERE d.owner = ?1 AND d.slug = ?2
         UNION ALL SELECT d.*, 1 AS via FROM documents d WHERE d.owner = ?1 AND d.id = ?2
         UNION ALL SELECT d.*, 2 AS via FROM slug_history h JOIN documents d ON d.id = h.doc_id WHERE h.owner = ?1 AND h.slug = ?2
         ORDER BY via LIMIT 1`;
    const login = who.login.toLowerCase();
    const [row] = await this.sql.all<Row & Record<"own" | "anyone" | "link", Role | null>>(
      `SELECT x.*, (SELECT p.role FROM permissions p WHERE p.doc_id = x.id AND p.login = ?3) AS own,
         (SELECT p.role FROM permissions p WHERE p.doc_id = x.id AND p.login = ?4) AS anyone,
         (SELECT p.role FROM permissions p WHERE p.doc_id = x.id AND p.login = ?5) AS link
       FROM (${found}) x`,
      ownerLow,
      segment.toLowerCase(),
      login,
      ANYONE,
      LINK
    );
    if (!row) return null;
    const doc = fromRow(row);
    const permissions = [
      { login, role: row.own },
      { login: ANYONE, role: row.anyone },
      { login: LINK, role: row.link },
    ].filter((p): p is { login: string; role: Role } => p.role != null);
    return { doc, role: await this.decide(who, doc, permissions) };
  }

  /**
   * Adds a document and its owner's permission. If one with that id is
   * already there it's left as it is, and `added` says so.
   */
  async add(doc: NewDoc): Promise<{ doc: DocRow; added: boolean }> {
    const owner = doc.owner.toLowerCase();
    const title = clip(doc.title) || UNTITLED;
    const once = async (): Promise<{ doc: DocRow; added: boolean }> => {
      const base = slugify(doc.slug ?? title) || slugify(title) || "untitled";
      // Asked at the same time (each is a trip to the database): the id as an id, the id as a slug of the owner's, and
      // a free slug. Taken, the slug gets -2, -3..., even when it's fixed (slugSet: a folder's name, a test document's id).
      const [existing, [takenBySlug], slug] = await Promise.all([
        this.get(doc.id),
        this.sql.all<Row>("SELECT * FROM documents WHERE owner = ?1 AND slug = ?2", owner, doc.id.toLowerCase()),
        this.free(owner, doc.id, base, false),
      ]);
      if (existing) return { doc: existing, added: false };
      if (takenBySlug) return { doc: fromRow(takenBySlug), added: false };
      await this.sql.batch([
        ["DELETE FROM slug_history WHERE owner = ?1 AND slug = ?2", owner, slug],
        [
          `INSERT INTO documents (id, owner, slug, title, title_set, slug_set, created, modified, expires, pages, scratch)
          VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
          doc.id,
          owner,
          slug,
          title,
          doc.titleSet ? 1 : 0,
          doc.slugSet ? 1 : 0,
          doc.created,
          doc.modified ?? null,
          doc.expires ?? null,
          doc.pages ?? null,
          doc.scratch ? 1 : 0,
        ],
        [
          "INSERT OR REPLACE INTO permissions (doc_id, login, role, granted, granted_by) VALUES (?1, ?2, 'owner', ?3, NULL)",
          doc.id,
          owner,
          Date.now(),
        ],
        ...(doc.everyone
          ? [
              [
                "INSERT OR REPLACE INTO permissions (doc_id, login, role, granted, granted_by) VALUES (?1, ?2, ?3, ?4, ?5)",
                doc.id,
                ANYONE,
                doc.everyone,
                Date.now(),
                owner,
              ] as Statement,
            ]
          : []),
      ]);
      // The row as stored, while the lists that show it hear of it.
      const [row] = await Promise.all([this.get(doc.id), this.docChanged(doc.id)]);
      return { doc: row!, added: true };
    };
    // Someone took the slug (or the id) at the same moment: look again, four times at most.
    return Effect.runPromise(Effect.tryPromise({ try: once, catch: (e) => e }).pipe(Effect.retry({ times: 4, while: unique })));
  }

  /**
   * An edit landed: when (null leaves the time alone), and the page's
   * title now. The title follows it unless someone set the title, and the
   * slug follows the title unless someone set the slug.
   */
  async edited(id: string, at: { modified: number | null; pageTitle: string | null }): Promise<{ doc: DocRow; renamed: boolean } | null> {
    const doc = await this.get(id);
    if (!doc) return null;
    if (at.modified != null)
      await this.sql.run(
        "UPDATE documents SET modified = ?2, expires = CASE scratch WHEN 1 THEN expires END WHERE id = ?1",
        id,
        at.modified
      );
    const title = clip(at.pageTitle ?? "") || UNTITLED;
    if (doc.titleSet || title == doc.title) {
      if (at.modified != null && at.modified != doc.modified) await this.docChanged(id);
      return { doc: (await this.get(id)) ?? doc, renamed: false };
    }
    return this.write(doc, {
      title,
      titleSet: false,
      slug: doc.slugSet ? null : slugify(title) || "untitled",
      slugSet: doc.slugSet,
      explicit: false,
    });
  }

  /**
   * Sets the title and/or the slug. An empty one (or null) goes back to
   * following: the title the page's first heading (`pageTitle`), the slug
   * the title. A slug is made from what's given ("Q3 Plan" → "q3-plan");
   * one that's taken or reserved is refused with a NameError saying so.
   */
  async rename(
    id: string,
    patch: { title?: string | null; slug?: string | null },
    pageTitle: string | null
  ): Promise<{ doc: DocRow; renamed: boolean }> {
    const doc = await this.get(id);
    if (!doc) throw new NameError({ message: "There's no such document." });
    if (doc.owner == HOME_OWNER && patch.slug !== undefined)
      throw new NameError({ message: "The default homepage's address is /_home: it doesn't change." });
    let { title, titleSet, slugSet } = doc;
    if (patch.title !== undefined) {
      const given = clip(patch.title ?? "");
      [title, titleSet] = given ? [given, true] : [clip(pageTitle ?? "") || UNTITLED, false];
    }
    let slug: string | null = null,
      explicit = false;
    if (patch.slug !== undefined && patch.slug !== null && patch.slug.trim()) {
      slug = slugify(patch.slug);
      if (!slug) throw new NameError({ message: `"${patch.slug}" can't be an address: use letters, digits and dashes.` });
      if (RESERVED.has(slug)) throw new NameError({ message: `"${slug}" is reserved: pick another address.` });
      [slugSet, explicit] = [true, true];
    } else if (patch.slug !== undefined || !slugSet) {
      // Back to following the title (or still following it).
      [slug, slugSet] = [slugify(title) || "untitled", false];
    }
    if (title == doc.title && titleSet == doc.titleSet && (slug == null || slug == doc.slug) && slugSet == doc.slugSet)
      return { doc, renamed: false };
    return this.write(doc, { title, titleSet, slug, slugSet, explicit });
  }

  /**
   * Gives the default homepage's address (/_home) to a document the server just made as nobody's
   * (server/documents/landing.ts, makeHome), only if no document has it. Whether it got it: of several at once, one does
   * (an address is one document's).
   */
  async takeHome(id: string): Promise<boolean> {
    try {
      await this.sql.batch([
        [
          "DELETE FROM slug_history WHERE owner = ?1 AND slug = ?2 AND EXISTS (SELECT 1 FROM documents WHERE id = ?3 AND owner = ?1)",
          HOME_OWNER,
          HOME_SLUG,
          id,
        ],
        ["UPDATE documents SET slug = ?2, slug_set = 1 WHERE id = ?1 AND owner = ?3", id, HOME_SLUG, HOME_OWNER],
      ]);
    } catch (e) {
      if (!unique(e)) throw e;
      return false;
    }
    const doc = await this.get(id);
    if (!doc || doc.owner != HOME_OWNER || doc.slug != HOME_SLUG) return false;
    await this.docChanged(id);
    return true;
  }

  /** Writes a new title and slug (null: keep the slug), keeping the old slug as history. */
  private async write(
    doc: DocRow,
    next: { title: string; titleSet: boolean; slug: string | null; slugSet: boolean; explicit: boolean }
  ): Promise<{ doc: DocRow; renamed: boolean }> {
    const once = async (): Promise<{ doc: DocRow; renamed: boolean }> => {
      const slug = next.slug == null || next.slug == doc.slug ? doc.slug : await this.free(doc.owner, doc.id, next.slug, next.explicit);
      const statements: Statement[] = [];
      if (slug != doc.slug) {
        statements.push(
          ["INSERT OR REPLACE INTO slug_history (owner, slug, doc_id) VALUES (?1, ?2, ?3)", doc.owner, doc.slug, doc.id],
          ["DELETE FROM slug_history WHERE owner = ?1 AND slug = ?2", doc.owner, slug]
        );
      }
      statements.push([
        "UPDATE documents SET title = ?2, title_set = ?3, slug = ?4, slug_set = ?5 WHERE id = ?1",
        doc.id,
        next.title,
        next.titleSet ? 1 : 0,
        slug,
        next.slugSet ? 1 : 0,
      ]);
      await this.sql.batch(statements);
      const now = (await this.get(doc.id))!;
      return { doc: now, renamed: now.title != doc.title || now.slug != doc.slug };
    };
    // Someone took the slug at the same moment: look again (four times at most), unless they asked for that one.
    const r = await Effect.runPromise(
      Effect.tryPromise({ try: once, catch: (e) => e }).pipe(
        Effect.retry({ times: 4, while: (e) => unique(e) && !next.explicit }),
        Effect.mapError((e) =>
          unique(e) && next.explicit ? new NameError({ message: `/${doc.owner}/${next.slug} was just taken: pick another address.` }) : e
        )
      )
    );
    await this.docChanged(doc.id);
    return r;
  }

  /**
   * A slug for one of `owner`'s documents: `base` if it's free, else (unless
   * `explicit`, which is refused) base-2, base-3... Free means no other of
   * their documents has it now or has it as its id; one that only used to
   * have it gives it up.
   */
  private async free(owner: string, id: string, base: string, explicit: boolean): Promise<string> {
    const stem = base.length > SLUG_MAX - 4 ? base.slice(0, SLUG_MAX - 4).replace(/-+$/, "") : base;
    const taken = new Set(
      (
        await this.sql.all<{ s: string; title: string }>(
          // A prefix by substr, not LIKE: D1 refuses a LIKE pattern over 50 bytes, and an address has up to SLUG_MAX.
          `SELECT slug AS s, title FROM documents WHERE owner = ?1 AND id != ?2 AND (slug = ?3 OR substr(slug, 1, length(?4)) = ?4)
       UNION ALL SELECT id AS s, title FROM documents WHERE owner = ?1 AND id != ?2 AND id = ?3`,
          owner,
          id,
          base,
          `${stem}-`
        )
      ).map((r) => r.s)
    );
    if (explicit) {
      if (RESERVED.has(base)) throw new NameError({ message: `"${base}" is reserved: pick another address.` });
      if (taken.has(base)) {
        const [other] = await this.sql.all<{ title: string }>(
          "SELECT title FROM documents WHERE owner = ?1 AND (slug = ?2 OR id = ?2) AND id != ?3",
          owner,
          base,
          id
        );
        throw new NameError({
          message: `/${owner}/${base} is already ${other ? `the address of "${other.title}"` : "taken"}: pick another.`,
        });
      }
      return base;
    }
    if (!taken.has(base) && !RESERVED.has(base)) return base;
    for (let n = 2; ; n++) if (!taken.has(`${stem}-${n}`)) return `${stem}-${n}`;
  }

  /** Its number of pages, as its object counts them: as it opens, and at each change. */
  async setPages(id: string, pages: number): Promise<void> {
    const changed = await this.sql.all("UPDATE documents SET pages = ?2 WHERE id = ?1 AND pages IS NOT ?2 RETURNING id", id, pages);
    if (changed.length) await this.docChanged(id);
  }

  /** A scratch document saved: on its owner's list, and kept. */
  async keep(id: string): Promise<void> {
    await this.sql.run("UPDATE documents SET scratch = 0, expires = NULL WHERE id = ?1", id);
    await this.docChanged(id);
  }

  async setExpires(id: string, expires: number | null): Promise<void> {
    await this.sql.run("UPDATE documents SET expires = ?2 WHERE id = ?1", id, expires);
    await this.docChanged(id);
  }

  /** Takes a document out of the directory (its content is its host's to delete). */
  async remove(id: string): Promise<void> {
    this.routes.delete(id);
    const had = await this.readers(id);
    await this.sql.batch([
      ["DELETE FROM slug_history WHERE doc_id = ?1", id],
      ["DELETE FROM permissions WHERE doc_id = ?1", id],
      ...this.links.gone(id),
      ["DELETE FROM documents WHERE id = ?1", id],
    ]);
    // Nobody may do anything with it now: whatever was decided about it goes.
    await this.tell(id, []);
    await this.docChanged(id, had);
  }

  /** The role someone's own permission gives them ("*" for anyone's), not counting anyone's. */
  async role(id: string, login: string): Promise<Role | null> {
    const [row] = await this.sql.all<{ role: Role }>(
      "SELECT role FROM permissions WHERE doc_id = ?1 AND login = ?2",
      id,
      login.toLowerCase()
    );
    return row?.role ?? null;
  }

  /**
   * What someone may do with a document, as a role: the best of their own
   * permission, anyone's ("*") and the share link's, if they hold it. A document token's
   * person (`onlyDoc`) has nothing on any other document. Null: nothing at all.
   */
  async access(who: Who | null, doc: { id: string; owner: string }): Promise<Role | null> {
    if (!who || (who.onlyDoc != null && who.onlyDoc != doc.id)) return this.decide(who, doc, []);
    const rows = await this.sql.all<{ login: string; role: Role }>(
      "SELECT login, role FROM permissions WHERE doc_id = ?1 AND login IN (?2, ?3, ?4)",
      doc.id,
      who.login.toLowerCase(),
      ANYONE,
      LINK
    );
    return this.decide(who, doc, rows);
  }

  /**
   * `access`'s rule, on permissions already at hand (`access` reads them here; a document's host keeps a copy:
   * document/life/document.ts). Only two rules may ask the database: the default homepage's (homeRole: its users,
   * remembered a few seconds), and the share link's, where it would give more: whether `who` holds it (Links.holds).
   */
  async decide(
    who: Who | null,
    doc: { id: string; owner: string },
    permissions: readonly { login: string; role: Role }[]
  ): Promise<Role | null> {
    if (!who) return null;
    if (who.onlyDoc != null && who.onlyDoc != doc.id) return null;
    const login = who.login.toLowerCase();
    // Anyone's permission and the share link's count only while users may share by link (asked only where there is one).
    const shared = permissions.some((p) => !isPerson(p.login)) && (await this.sharing());
    const top = (roles: Role[]) => roles.sort((a, b) => RANK[b] - RANK[a])[0] ?? null;
    const mine = permissions.filter((p) => p.login == login || (shared && p.login == ANYONE)).map((p) => p.role);
    const own = top(mine);
    // The share link's role, for who holds it: asked only where it would give them more.
    const link = shared ? permissions.filter((p) => p.login == LINK).map((p) => p.role) : [];
    const most = top([...mine, ...link]);
    const best = most != own && (await this.links.holds(doc.id, login)) ? most : own;
    // The owner as the permissions say: a host's copy of its owner is the one it was made with, and on a server older
    // than /_home, the default homepage was an admin's document first, so its host still names that admin.
    const owner = permissions.find((p) => p.role == "owner")?.login ?? doc.owner;
    return this.homeRole(who, { owner }, best);
  }

  // ------------------------------------------------------------ who can sign in (the group: server/directory/access.ts)

  private known = new Map<string, { may: boolean; rule: SignInRule; at: number; version: number }>();

  /** Who can sign in as a user: the one rule (the setting sign_in). With single sign-on the provider decides: anyone it admits. */
  async signIn(opts?: { fresh?: boolean }): Promise<SignInRule> {
    return this.sso ? "anyone" : this.config.get("sign_in", opts);
  }

  /** Whether users may share a document with anyone with the link now: else no such share is made, and none made before counts. */
  async sharing(opts?: { fresh?: boolean }): Promise<boolean> {
    return this.config.get("public_sharing", opts);
  }

  /** Whether a share link opens signed out: the admins' switch, while users may share by link; never with single sign-on. */
  async signedOutLinks(opts?: { fresh?: boolean }): Promise<boolean> {
    return !this.sso && (await this.sharing(opts)) && this.config.get("signed_out_links", opts);
  }

  /** Refuses with single sign-on: the provider decides who is in, so the server's own rule and its group don't change. */
  ownsSignIn(): void {
    if (this.sso) throw new NotAllowed({ message: "With single sign-on, the organization's sign-in decides who is in." });
  }

  /** Sets who can sign in (OAuth servers only: ownsSignIn). */
  async setSignIn(by: Actor, rule: SignInRule): Promise<SignInRule> {
    await this.users.mustAdmin(by);
    this.ownsSignIn();
    return (await this.config.set(by, "sign_in", rule)).value as SignInRule;
  }

  /** Turns public sharing on or off. */
  async setPublicSharing(by: Actor, on: boolean): Promise<boolean> {
    await this.users.mustAdmin(by);
    return (await this.config.set(by, "public_sharing", on)).value as boolean;
  }

  /**
   * Whether an account may sign in now: always for admins and under single sign-on; otherwise by the one rule that is
   * set (sign_in): anyone; the group's members only; or the listed people only (users.access). No rule but the one set
   * lets a user in (remembered a few seconds; `fresh: true` bypasses caches).
   */
  async maySignIn(user: User, opts?: { fresh?: boolean }): Promise<boolean> {
    if (user.role == "admin" || this.sso) return true;
    // (The rule first: it comes with each request's identity (Identities.find), so another isolate's change of it counts at once.)
    const rule = await this.signIn(opts);
    const had = this.known.get(user.login);
    if (!opts?.fresh && had && had.rule == rule && had.version == this.rules.version && Date.now() - had.at < 10_000) return had.may;
    const version = this.rules.version;
    const may = rule == "anyone" || (rule == "people" ? user.access : await this.inGroup(user.login, opts));
    if (this.known.size > 10_000) this.known.clear();
    this.known.set(user.login, { may, rule, at: Date.now(), version });
    return may;
  }

  /** Whether the group has an account, by the groups its sign-ins said it is in (both read at once). */
  private async inGroup(login: string, opts?: { fresh?: boolean }): Promise<boolean> {
    const [facts] = await Promise.all([this.factsOf(login), this.rules.all(opts)]);
    return this.rules.matches(facts);
  }

  /** Forgets what was remembered of an account's access: a sign-in just recorded what its provider vouches for now. */
  forgetAccess(login: string): void {
    this.known.delete(login.toLowerCase());
  }

  /** What the group reads of an account: the groups its providers said it is in, at its last sign-in. */
  async factsOf(login: string): Promise<Facts> {
    return { groups: (await this.identities.of(login)).flatMap((i) => i.groups) };
  }

  /** What the group reads of someone with no account yet, from what their provider vouched for. */
  factsOfVouched(v: Vouched): Facts {
    return { groups: v.groups ?? [] };
  }

  /**
   * Adds a user by their provider account, with a role (the Access page's Add user): a login (the provider's id for it
   * found now; refused when the provider has no such account) or an email. An account that signs in with it already
   * gets the role (an admin is not made a user so: refused); anyone else waits for their first sign-in (people.ts). A bootstrap admin is an admin already:
   * `note` says so, and nothing changes.
   */
  async addUser(
    by: Actor,
    input: { provider: unknown; handle: unknown },
    role: UserRole
  ): Promise<{ user?: User; person?: Person; note?: string }> {
    await this.users.mustAdmin(by);
    const { provider, handle } = personHandle(input.provider, input.handle, this.providers);
    if (SIGN_IN_PROVIDERS[provider].handle == "login") {
      if (this.users.isBootstrapAdmin(handle)) return { user: (await this.users.get(handle))!, note: `${handle} is already an admin.` };
      if (!this.lookup) throw new NotAllowed({ message: `This server can't ask ${providerName(provider)} for an account's id.` });
      const found = await this.lookup(provider, handle);
      if (!found) throw new NotAllowed({ message: `${providerName(provider)} has no account "${handle}": check the login.` });
      const known = await this.identities.find(provider, found.subject);
      if (known) return this.roleOfUser(by, known.login, role);
      return { person: await this.people.add(by, { provider, handle: found.handle.toLowerCase(), subject: found.subject }, role) };
    }
    const [had] = await this.sql.all<{ login: string }>("SELECT login FROM emails WHERE provider = ?1 AND email = ?2", provider, handle);
    if (had) return this.roleOfUser(by, had.login, role);
    // An account that keeps its person by that address (people.ts, `keeps`): the role is the account's.
    const [keeps] = await this.sql.all<{ login: string }>(
      "SELECT login FROM people WHERE provider = ?1 AND handle = ?2 AND login IS NOT NULL",
      provider,
      handle
    );
    if (keeps && (await this.users.get(keeps.login))) return this.roleOfUser(by, keeps.login, role);
    return { person: await this.people.add(by, { provider, handle, subject: null }, role) };
  }

  /** Gives a user that role. An admin stays one: asked as an admin, they are one already; as a user, it is refused. */
  private async roleOfUser(by: Actor, login: string, role: UserRole): Promise<{ user: User; note?: string }> {
    const user = await this.users.get(login);
    if (user?.role == "admin" && role == "admin") return { user, note: `${login} is already an admin.` };
    if (user?.role == "admin")
      throw new NotAllowed({ message: `${login} is an admin, who can always sign in. To make them a user, remove them from Admins.` });
    return { user: await this.users.setRole(by, login, role) };
  }

  /** Why a share with `typed` (a username or an email) would be refused (sharee.ts), or null: it wouldn't. */
  async whyNoShare(typed: string): Promise<string | null> {
    return sharee(this, typed, true).then(
      () => null,
      (e) => {
        if (e instanceof NotAllowed) return e.message;
        throw e;
      }
    );
  }

  /** Whether the rules are as a server starts: only listed people sign in, and no group is set. */
  async defaultRules(): Promise<boolean> {
    const [rules, rule] = await Promise.all([this.rules.all(), this.signIn()]);
    return !rules.length && rule == "people";
  }

  /**
   * What someone with no account yet gets at their first sign-in: whether they come in at all (an admin always, and a
   * user by the one rule that is set: maySignIn), and the role an admin added them with (`person`). The person is
   * theirs only where it lets them in: a listed user whom the group refuses keeps waiting, for any account.
   */
  async joining(v: Vouched): Promise<{ may: boolean; person: Person | null }> {
    const [waits, rule] = await Promise.all([this.people.waiting(v), this.signIn()]);
    const open = rule == "anyone" || (rule == "group" && (await this.rules.matches(this.factsOfVouched(v))));
    const person = waits && (open || rule == "people" || waits.role == "admin") ? await this.people.match(v) : null;
    return { may: open || !!person, person };
  }

  /**
   * An account signed in, and its provider verifies an address that an admin added someone by: the invite is that
   * account's, as a new account's would be (joining). Its role is the account's from now on (an admin stays one), and
   * the wait ends. Where the rule refuses them, the invite waits on.
   */
  async invited(login: string, v: Vouched): Promise<void> {
    const { person } = await this.joining(v);
    if (!person) return;
    await this.sql.run(
      person.role == "admin"
        ? "UPDATE users SET role = 'admin' WHERE login = ?1"
        : `UPDATE users SET access = 'user', added_by = (SELECT added_by FROM people WHERE id = ?2),
            added_via = (SELECT added_via FROM people WHERE id = ?2) WHERE login = ?1`,
      ...(person.role == "admin" ? [login] : [login, person.id])
    );
    await this.people.signedIn(v);
    this.users.forget(login);
    this.users.accessChanged(login);
    await this.users.pagesChanged([`user:${login}`]);
  }

  /** Whether someone with no account yet may make one at their first sign-in. */
  async mayJoin(v: Vouched): Promise<boolean> {
    return (await this.joining(v)).may;
  }

  /**
   * Whether a document opens for people who aren't signed in: the default homepage always does, and
   * one shared with anyone with the link does while users may share so (sharing). They view it only.
   */
  async isPublic(id: string): Promise<boolean> {
    if (!(await this.sharing())) return false;
    const [row] = await this.sql.all<{ n: number }>("SELECT COUNT(*) AS n FROM permissions WHERE doc_id = ?1 AND login = ?2", id, ANYONE);
    return Number(row?.n ?? 0) > 0;
  }

  /** Whether someone may do something with a document: every such decision comes here (see the top of this file). */
  async may(who: Who | null, action: Action, doc: { id: string; owner: string }): Promise<boolean> {
    return roleMay(await this.access(who, doc), action);
  }

  /** Everyone with a permission on a document: its owner first, then by login ("*" first among the rest). */
  async permissions(id: string): Promise<Permission[]> {
    const rows = await this.sql.all<{ login: string; role: Role; granted: number; granted_by: string | null; granted_via: string | null }>(
      "SELECT login, role, granted, granted_by, granted_via FROM permissions WHERE doc_id = ?1 ORDER BY role = 'owner' DESC, login",
      id
    );
    return rows.map((r) => ({
      login: r.login,
      role: r.role,
      granted: Number(r.granted),
      grantedBy: r.granted_by,
      ...(r.granted_via ? { grantedVia: r.granted_via } : {}),
    }));
  }

  /**
   * Gives someone (by username or email: sharee.ts; "*": anyone who has the address; signed out, they view it only;
   * "/s": whoever opens its share link signed in, links.ts; `reset`: a new link in its place) a
   * role on a document, or takes theirs away (null), as `who`, whom `may` must allow
   * to share it. The owner's own permission can't be changed. A share with
   * anyone is refused while users may not share so (sharing); one made before
   * stays, and counts for nothing until they may again. `add`: an admin lets them sign in first. Returns everyone's
   * permissions now.
   */
  async share(who: Who, id: string, typed: string, role: Grant | null, o: { add?: boolean; reset?: boolean } = {}): Promise<Permission[]> {
    const doc = await this.get(id);
    if (!doc) throw new NotFound({ message: "There's no such document." });
    if (!(await this.may(who, "share", doc))) throw new NotAllowed({ message: "Only its owner can share a document." });
    if (role != null && !GRANTS.includes(role)) throw new NotAllowed({ message: `"${role}" isn't a role: editor, commenter or viewer.` });
    // A person: by username or email, only one who may sign in (sharee.ts). A share made before stays: sign-in checks them anyway.
    const login = await sharee(this, typed, role != null, who, !!o.add);
    if (login == doc.owner) throw new NotAllowed({ message: "The owner's own permission can't be changed." });
    // (Read fresh: another isolate may have switched it off a moment ago.)
    if (!isPerson(login) && role != null && !(await this.sharing({ fresh: true }))) throw new NotAllowed({ message: NO_LINK_SHARING });
    // The link itself: there with its role, new with `reset`, gone with it.
    if (login == LINK && role != null) await this.links.make(id, !!o.reset);
    if (role == null)
      await this.sql.batch([
        ["DELETE FROM permissions WHERE doc_id = ?1 AND login = ?2", id, login],
        ...(login == LINK ? this.links.gone(id) : []),
      ]);
    else
      await this.sql.run(
        `INSERT INTO permissions (doc_id, login, role, granted, granted_by, granted_via) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT (doc_id, login) DO UPDATE SET role = ?3, granted = ?4, granted_by = ?5, granted_via = ?6`,
        id,
        login,
        role,
        Date.now(),
        who.login.toLowerCase(),
        who.via ?? null
      );
    // The person's request for access, if they asked: answered (requests.ts).
    await this.requests.answered(id, login, role != null);
    const now = await this.permissions(id);
    await this.tell(id, now);
    await this.docChanged(id, [login]);
    return now;
  }

  /**
   * `who` opens a share link (links.ts), and holds it from now: the link's role is theirs at the document's own
   * address. The document; null: no such link, or users may not share by link now (also by the deploy's lock).
   */
  async openLink(who: Who, token: string | LinkHeld): Promise<DocRow | null> {
    const at = (await this.sharing({ fresh: true })) ? await this.links.open(token, who.login) : null;
    if (!at) return null;
    // What was decided about them and this document a moment ago no longer holds.
    if (!at.held) await this.tell(at.id, await this.permissions(at.id));
    return this.get(at.id);
  }

  /**
   * The shares that wait under an address (sharee.ts) go to the account that just signed in with it verified; one it
   * has already stays. Their hosts and lists hear.
   */
  async claimShares(login: string, v: Vouched): Promise<void> {
    const emails = vouchedEmails(v);
    if (!emails.length) return;
    const of = (from: number) => `login IN (${emails.map((_, i) => `?${i + from}`).join(", ")})`;
    const ids = await this.sql.all<{ doc_id: string }>(`SELECT doc_id FROM permissions WHERE ${of(1)}`, ...emails);
    if (!ids.length) return;
    await this.sql.batch([
      [`UPDATE OR IGNORE permissions SET login = ?1 WHERE ${of(2)}`, login.toLowerCase(), ...emails],
      [`DELETE FROM permissions WHERE ${of(1)}`, ...emails],
    ]);
    for (const { doc_id } of ids) {
      await this.tell(doc_id, await this.permissions(doc_id));
      await this.docChanged(doc_id);
    }
  }

  /** Who has a permission of their own on a document: whose lists show it ("*" has no list). */
  private async readers(id: string): Promise<string[]> {
    if (!this.news) return [];
    return (await this.sql.all<{ login: string }>("SELECT login FROM permissions WHERE doc_id = ?1", id))
      .map((r) => r.login)
      .filter(isPerson);
  }

  /** Document `id`'s row changed (or went): the lists that show it hear, and `also`, who just lost it. A failure is logged. */
  private async docChanged(id: string, also: string[] = []): Promise<void> {
    if (!this.news) return;
    const to = [...new Set([...(await this.readers(id)), ...also])].filter(isPerson);
    await this.publish([{ key: `doc:${id}`, to }]);
  }

  /**
   * A change the admin pages show, to every admin: its rows' keys; for a user, every admin's row too (a row says
   * whether its admin is the last); and the changelog's newest line.
   */
  private async adminChanged(keys: string[]): Promise<void> {
    if (!this.news) return;
    // How a new account gets its username depends on the providers that are on, and on who can sign in
    // (server/identity/usernames.ts): its row on the Sign-in page says so again.
    if (keys.some((k) => k.startsWith("auth:") || k == SIGN_IN_KEY)) keys = [...keys, "setting:usernames"];
    // The models' boxes on the Agents and models page (server/admin/agents.ts): the Document LLM API's row has a line
    // of boxes for each provider with a key, and each provider's row shows the agents' models.
    if (keys.some((k) => k.startsWith("apikey:"))) keys = [...keys, "setting:document_llm_models"];
    if (keys.includes("setting:agent_models_off")) keys = [...keys, ...PROVIDERS.map((p) => `apikey:${p}`)];
    const [{ n }] = await this.sql.all<{ n: number | null }>("SELECT MAX(n) AS n FROM server_config_versions");
    const admins = keys.some((k) => k.startsWith("user:"))
      ? (await this.sql.all<{ login: string }>("SELECT login FROM users WHERE role = 'admin'")).map((r) => `user:${r.login}`)
      : [];
    await this.publish(
      [...new Set([...keys, ...admins, ...(n != null ? [`change:${n}`] : [])])].map((key) => ({ key, to: "admins" as const }))
    );
  }

  /** Tells the open pages (the news hub); a failure is logged: the pages catch up on their next change or reconnect. */
  async publish(news: News[]): Promise<void> {
    const send = this.news;
    if (!send || !news.some((n) => n.to == "admins" || n.to.length)) return;
    await Effect.runPromise(
      Effect.tryPromise(() => send(news)).pipe(
        Effect.catch((e) =>
          Effect.log(
            `couldn't tell the open pages of ${news.map((n) => n.key).join(", ")}: ${e.cause instanceof Error ? e.cause.message : e.cause}`
          )
        )
      )
    );
  }

  /** The document's host hears its permissions now (it keeps a copy, and decides with it); a failure is logged, and its copy is read afresh in a while. */
  private async tell(id: string, permissions: Permission[]): Promise<void> {
    await Effect.runPromise(
      Effect.tryPromise(() => this.permissionsChanged(id, permissions)).pipe(
        Effect.retry({ times: 1 }),
        Effect.catch((e) =>
          Effect.log(`couldn't tell ${id}'s host its permissions: ${e.cause instanceof Error ? e.cause.message : e.cause}`)
        )
      )
    );
  }
}

const clip = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, TITLE_MAX);
