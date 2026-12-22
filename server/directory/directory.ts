// The directory: every document's address, title, owner and permissions in SQL (D1 / bun:sqlite).
// Content and live rooms stay with each document's host (DocumentObject). Users, settings, and keys live on the same DB.
// Addresses: /d/<id> always works; /<owner>/<slug> is canonical; old slugs stay in slug_history until reused.
// Permissions (`may`): open (viewer+), edit/rename (editor+), delete (owner), share (owner, or named editor when mayShare).
// Server admins get nothing on documents by being admins; /_home (HOME_OWNER) is editable by any admin.
// Hosts cache permissions (`decide`); D1 stays the truth and pushes every change (`permissionsChanged`).

import * as Effect from "effect/Effect";
import { type ConfigError, ServerConfig, type SignInRule } from "./settings.ts";
import { AccessRules, SIGN_IN_KEY, type Facts } from "./access.ts";
import { type AccountLookup, People, type Person } from "./people.ts";
import { type Actor, NotAllowed, NotFound, type User, Users } from "./users.ts";

import { Credentials, PersonKeys, type KeyCheck } from "./api-keys.ts";
import { PageLlm } from "./page-llm.ts";
import { type LinkHeld, Links } from "./links.ts";
import { Deploys } from "./deploys.ts";
import { Feedback } from "./feedback.ts";
import { Packages } from "./packages.ts";
import { Activity } from "./activity.ts";
import { Lists } from "./lists.ts";
import { Requests } from "./requests.ts";
import { Identities, type SignInProvider, type Vouched, vouchedKeys } from "./identities.ts";
import { emailKey, emailKeySql } from "./email-key.ts";
import { CHOOSE_AGENT, connectedAgent, endConnected } from "./connected-agent.ts";
import { sharee, unshared } from "./sharee.ts";
import { SSO } from "../../shared/sign-in.ts";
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
  NO_ORGANIZATION,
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
  mayShare,
  RANK,
  roleMay,
} from "./model.ts";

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
  /** The packages of Typst's registry that the instance keeps. */
  readonly packages: Packages;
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
  /** The providers an admin adds a person by on this server (the sign-in's: server/identity/). */
  readonly providers: readonly SignInProvider[];

  /**
   * `admins`: the deploy's bootstrap admins. `locked`: settings the deploy fixes. `credentialSecret`: what the API keys
   * are encrypted with (none: they can't be stored); `fallback`: which Worker secrets stand in for them.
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
      /** The request a call is made for (ServerConfig's `request`). */
      request?: () => object | undefined;
    } = {}
  ) {
    this.permissionsChanged = opts.permissionsChanged ?? (async () => {});
    this.news = opts.news ?? null;
    this.local = !!opts.local;
    this.users = new Users(sql, opts.admins);
    this.identities = new Identities(sql, this.users);
    this.rules = new AccessRules(sql, this.users);
    this.lists = new Lists(sql, this.users, (news) => this.publish(news), this);
    this.requests = new Requests(sql);
    this.providers = opts.providers ?? [];
    this.people = new People(sql, this.users, this.identities, this.providers, opts.lookup ?? null);
    this.sso = this.providers.includes(SSO);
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
    this.packages = new Packages(sql);
    this.deploys = new Deploys(sql, this.users);
    this.activity = new Activity(sql, this.users);
    this.config = new ServerConfig(sql, this.users, {
      locked: opts.locked,
      // With single sign-on a new account is named by its address's prefix (server/identity/usernames.ts): the default
      // says so, over the deploy's.
      defaults: { ...opts.defaults, ...(this.sso ? { usernames: "email" } : {}) },
      changed: async (key) => {
        if (key == "sign_in") this.rules.forget();
        // (Every link went with the write: `also`.) Their permissions go, and their hosts hear.
        if (key == "public_sharing") for (const id of await this.links.unshared()) await this.tell(id, await this.permissions(id));
        await opts.changed?.(key);
        await this.adminChanged([key, ...this.config.under(key)].map((k) => `setting:${k}`).concat(key == "sign_in" ? [SIGN_IN_KEY] : []));
      },
      // Sharing by link is switched, on or off: every link goes with it, so no switch brings one back.
      // Another default agent, or the same at another address: the access that people gave the one before ends with it.
      also: (key) => (key == "public_sharing" ? this.links.noneLeft() : CHOOSE_AGENT.includes(key) ? [endConnected(null)] : []),
      request: opts.request,
    });
    this.identities.signInRead = (stored) => this.config.remember("sign_in", stored);
    this.users.settingsRead = (n) => this.config.confirm(n);
  }

  /** The connected agent (./connected-agent.ts), or null: Erga's built-in one. */
  connectedAgent(o: { fresh?: boolean } = {}): Promise<string | null> {
    return connectedAgent(this.config, o);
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
   * query, since a tool call needs both before it can answer. `shares`: whether they may share it (mayShare).
   */
  async openAs(who: Who, owner: string, segment: string): Promise<{ doc: DocRow; role: Role | null; shares: boolean } | null> {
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
    const role = await this.decide(who, doc, permissions);
    return { doc, role, shares: mayShare(doc, role, row.own) };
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
          `INSERT INTO documents (id, owner, slug, title, title_set, slug_set, created, modified, expires, pages, scratch, starter_template)
          VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`,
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
          doc.starterTemplate ?? null,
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
    return Effect.runPromise(
      Effect.tryPromise(once).pipe(
        Effect.retry({ times: 4, while: (e) => unique(e.cause) }),
        Effect.mapError((e) => e.cause)
      )
    );
  }

  /**
   * An edit landed: when (null leaves the time alone), and the page's
   * title now. The title follows it unless someone set the title, and the
   * slug follows the title unless someone set the slug.
   */
  async edited(id: string, at: { modified: number | null; pageTitle: string | null }): Promise<{ doc: DocRow; renamed: boolean } | null> {
    let doc = await this.get(id);
    if (!doc) return null;
    const moved = at.modified != null && at.modified != doc.modified;
    if (at.modified != null)
      await this.sql.run(
        "UPDATE documents SET modified = ?2, expires = CASE scratch WHEN 1 THEN expires END WHERE id = ?1",
        id,
        at.modified
      );
    const title = clip(at.pageTitle ?? "") || UNTITLED;
    // (Someone named it between the read and the write: the row as it is now says whether the title still follows.)
    for (let looks = 0; !doc.titleSet && title != doc.title; looks++) {
      if (looks == 4) throw new Error(`${id}'s name changed at each of four looks: its heading is not written`);
      const r = await this.write(doc, {
        title,
        titleSet: false,
        slug: doc.slugSet ? null : slugify(title) || "untitled",
        slugSet: doc.slugSet,
        explicit: false,
      });
      if (r) return r;
      if (!(doc = await this.get(id))) return null;
    }
    if (moved) await this.docChanged(id);
    return { doc: (await this.get(id)) ?? doc, renamed: false };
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
    pageTitle: string | null,
    looks = 4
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
    const r = await this.write(doc, { title, titleSet, slug, slugSet, explicit });
    if (r) return r;
    // (Named by someone else between the read and the write: this rename goes onto the row as it is now.)
    if (!looks) throw new NameError({ message: "Its name changed at the same moment: try again." });
    return this.rename(id, patch, pageTitle, looks - 1);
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

  /**
   * Writes a new title and slug (null: keep the slug), keeping the old slug as history: only onto the row as it was
   * read (`doc`). Null: its name changed meanwhile, nothing is written, and the caller looks again.
   * Trap: the read and this write are awaits apart. Written whatever the row held, an edit's heading replaced the
   * title that a person set in between, for good (dev/oracles/data/directory-names.ts).
   */
  private async write(
    doc: DocRow,
    next: { title: string; titleSet: boolean; slug: string | null; slugSet: boolean; explicit: boolean }
  ): Promise<{ doc: DocRow; renamed: boolean } | null> {
    const once = async (): Promise<{ doc: DocRow; renamed: boolean } | null> => {
      const slug = next.slug == null || next.slug == doc.slug ? doc.slug : await this.free(doc.owner, doc.id, next.slug, next.explicit);
      const was = [doc.id, doc.title, doc.titleSet ? 1 : 0, doc.slug, doc.slugSet ? 1 : 0];
      const asRead = (n: number) =>
        `id = ?${n} AND title = ?${n + 1} AND title_set = ?${n + 2} AND slug = ?${n + 3} AND slug_set = ?${n + 4}`;
      const statements: Statement[] = [];
      if (slug != doc.slug) {
        statements.push(
          [
            `INSERT OR REPLACE INTO slug_history (owner, slug, doc_id) SELECT ?1, slug, id FROM documents WHERE ${asRead(2)}`,
            doc.owner,
            ...was,
          ],
          [
            `DELETE FROM slug_history WHERE owner = ?1 AND slug = ?2 AND EXISTS (SELECT 1 FROM documents WHERE ${asRead(3)})`,
            doc.owner,
            slug,
            ...was,
          ]
        );
      }
      statements.push([
        `UPDATE documents SET title = ?1, title_set = ?2, slug = ?3, slug_set = ?4 WHERE ${asRead(5)}`,
        next.title,
        next.titleSet ? 1 : 0,
        slug,
        next.slugSet ? 1 : 0,
        ...was,
      ]);
      await this.sql.batch(statements);
      const now = await this.get(doc.id);
      const took = now && now.title == next.title && now.titleSet == next.titleSet && now.slug == slug && now.slugSet == next.slugSet;
      return took ? { doc: now, renamed: now.title != doc.title || now.slug != doc.slug } : null;
    };
    // Someone took the slug at the same moment: look again (four times at most), unless they asked for that one.
    const r = await Effect.runPromise(
      Effect.tryPromise(once).pipe(
        Effect.retry({ times: 4, while: (e) => unique(e.cause) && !next.explicit }),
        Effect.mapError(({ cause: e }) =>
          unique(e) && next.explicit ? new NameError({ message: `/${doc.owner}/${next.slug} was just taken: pick another address.` }) : e
        )
      )
    );
    if (r) await this.docChanged(doc.id);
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
    // The link's permission counts while users may share by link; everyone's, while not everyone may sign in.
    const has = (l: string) => permissions.some((p) => p.login == l);
    const shared = has(LINK) && (await this.sharing());
    const all = has(ANYONE) && (await this.org());
    const top = (roles: Role[]) => roles.sort((a, b) => RANK[b] - RANK[a])[0] ?? null;
    const mine = permissions.filter((p) => p.login == login || (all && p.login == ANYONE)).map((p) => p.role);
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

  /** Whether not everyone may sign in: only then is a share with everyone ("*") made, and only then it counts. */
  async org(opts?: { fresh?: boolean }): Promise<boolean> {
    return this.sso || (await this.config.get("sign_in", opts)) != "anyone";
  }

  /** Whether users may share a document by its share link now: else no link is made, and none made before counts. */
  async sharing(opts?: { fresh?: boolean }): Promise<boolean> {
    return this.config.get("public_sharing", opts);
  }

  /** Whether a share link opens signed out: the admins' switch, while users may share by link; never with single sign-on. */
  async signedOutLinks(opts?: { fresh?: boolean }): Promise<boolean> {
    return !this.sso && (await this.sharing(opts)) && this.config.get("signed_out_links", opts);
  }

  /** Refuses with single sign-on: the provider decides who is in, so the server's own rule and its group don't change. */
  ownsSignIn(): Effect.Effect<void, NotAllowed> {
    return this.sso
      ? Effect.fail(new NotAllowed({ message: "With single sign-on, the organization's sign-in decides who is in." }))
      : Effect.void;
  }

  /** Sets who can sign in (OAuth servers only: ownsSignIn). */
  setSignIn(by: Actor, rule: SignInRule): Effect.Effect<SignInRule, NotAllowed | ConfigError> {
    return Effect.gen({ self: this }, function* () {
      yield* this.users.mustAdmin(by);
      yield* this.ownsSignIn();
      return (yield* this.config.set(by, "sign_in", rule)).value as SignInRule;
    });
  }

  /** Turns public sharing on or off. */
  setPublicSharing(by: Actor, on: boolean): Effect.Effect<boolean, NotAllowed | ConfigError> {
    return Effect.map(this.config.set(by, "public_sharing", on), (e) => e.value as boolean);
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

  /** Why a share with `typed` (a username or an email) would be refused (sharee.ts), or null: it wouldn't. */
  async whyNoShare(typed: string): Promise<string | null> {
    return Effect.runPromise(
      sharee(this, typed, true).pipe(
        Effect.as(null),
        Effect.catchTag("NotAllowed", (e) => Effect.succeed(e.message))
      )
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

  /** Whether someone may do something with a document: every such decision comes here (see the top of this file). */
  async may(who: Who | null, action: Action | "share", doc: { id: string; owner: string }): Promise<boolean> {
    return action == "share" ? !(await unshared(this, who, doc)) : roleMay(await this.access(who, doc), action);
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

  /** Whether a document's editors may share it: its owner's switch. The open pages hear, as of a share. */
  setEditorsShare(who: Who, doc: { id: string; owner: string }, on: boolean): Effect.Effect<void, NotAllowed> {
    return Effect.gen({ self: this }, function* () {
      if ((yield* Effect.promise(() => this.access(who, doc))) != "owner")
        return yield* new NotAllowed({ message: "Only the owner can change this." });
      yield* Effect.promise(() => this.sql.run("UPDATE documents SET editors_share = ?2 WHERE id = ?1", doc.id, on ? 1 : 0));
      yield* Effect.promise(async () => this.tell(doc.id, await this.permissions(doc.id)));
    });
  }

  /**
   * Gives someone (by username or email: sharee.ts; "*": everyone who can sign in, while not everyone may: org;
   * "/s": whoever opens its share link, links.ts; `reset`: a new link in its place) a role on a document, or takes
   * theirs away (null), as `who`, who must be one who may share it. The owner's own permission can't be changed. A
   * share by link is refused while users may not share so (sharing); one made before stays, and counts for nothing
   * until they may again. `add`: an admin lets them sign in first. Returns everyone's permissions now.
   */
  share(
    who: Who,
    id: string,
    typed: string,
    role: Grant | null,
    o: { add?: boolean; reset?: boolean } = {}
  ): Effect.Effect<Permission[], NotAllowed | NotFound> {
    return Effect.gen({ self: this }, function* () {
      const doc = yield* Effect.promise(() => this.get(id));
      if (!doc) return yield* new NotFound({ message: "There's no such document." });
      const no = yield* Effect.promise(() => unshared(this, who, doc));
      if (no) return yield* new NotAllowed({ message: no });
      if (role != null && !GRANTS.includes(role))
        return yield* new NotAllowed({ message: `"${role}" isn't a role: editor, commenter or viewer.` });
      // A person: by username or email, only one who may sign in (sharee.ts). A share made before stays: sign-in checks them anyway.
      const to = yield* sharee(this, typed, role != null, who, !!o.add);
      // An address that waits is one person by any spelling (email-key.ts): its row on the document, as first typed.
      const [same] = to.includes("@")
        ? yield* Effect.promise(() =>
            this.sql.all<{ login: string }>(
              `SELECT login FROM permissions WHERE doc_id = ?1 AND ${emailKeySql("login")} = ?2`,
              id,
              emailKey(to)
            )
          )
        : [];
      const login = same?.login ?? to;
      if (login == doc.owner) return yield* new NotAllowed({ message: "The owner's own permission can't be changed." });
      // (Read fresh: another isolate may have changed it.)
      if (login == LINK && role != null && !(yield* Effect.promise(() => this.sharing({ fresh: true }))))
        return yield* new NotAllowed({ message: NO_LINK_SHARING });
      if (login == ANYONE && role != null && !(yield* Effect.promise(() => this.org({ fresh: true }))))
        return yield* new NotAllowed({ message: NO_ORGANIZATION });
      // The link itself: there with its role, new with `reset`, gone with it.
      if (login == LINK && role != null) yield* this.links.make(id, !!o.reset);
      if (role == null)
        yield* Effect.promise(() =>
          this.sql.batch([["DELETE FROM permissions WHERE doc_id = ?1 AND login = ?2", id, login], ...this.links.gone(id, login)])
        );
      else
        yield* Effect.promise(() =>
          this.sql.run(
            `INSERT INTO permissions (doc_id, login, role, granted, granted_by, granted_via) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT (doc_id, login) DO UPDATE SET role = ?3, granted = ?4, granted_by = ?5, granted_via = ?6`,
            id,
            login,
            role,
            Date.now(),
            who.login.toLowerCase(),
            who.via ?? null
          )
        );
      // The person's request for access, if they asked: answered (requests.ts).
      yield* Effect.promise(() => this.requests.answered(id, login, role != null));
      const now = yield* Effect.promise(() => this.permissions(id));
      yield* Effect.promise(() => this.tell(id, now));
      yield* Effect.promise(() => this.docChanged(id, [login]));
      return now;
    });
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
    const emails = vouchedKeys(v);
    if (!emails.length) return;
    const of = (from: number) => `${emailKeySql("login")} IN (${emails.map((_, i) => `?${i + from}`).join(", ")})`;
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

/** A title as it is kept: one line, cut to TITLE_MAX, and without the half of an emoji that the cut went through. */
const clip = (s: string) =>
  s
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, TITLE_MAX)
    .replace(/\p{Cs}/gu, "");
