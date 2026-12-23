// A person's lists of documents: those on /documents, those they archived (/documents/archived), their scratch ones
// (/documents/scratch), and an admin's search of everyone's. The archive is each person's own, on their permission (server/migrations/0001_erga.sql): it
// changes only their own lists, never the document or anyone else's. So are their own templates, the documents they
// marked with "Make this a template" (server/migrations/0015_person_templates.sql): a mark gives nobody access. The
// server's standard templates (server/migrations/0016_standard_templates.sql) are everyone's: whoever can sign in
// copies one, with no access to its document.

import * as Effect from "effect/Effect";
import { addressOf, HOME_OWNER } from "../../document/model/names.ts";
import type { Role } from "../../document/model/access.ts";
import {
  ANYONE,
  type DocFound,
  type DocRow,
  fromRow,
  ID,
  isPerson,
  LINK,
  mayShare,
  type News,
  RANK,
  type Row,
  type Shares,
  type Sql,
} from "./model.ts";
import { unfiled } from "./folders.ts";
import { type Actor, NotAllowed, type Users } from "./users.ts";

/** One of a person's lists: /documents, their archive (/documents/archived), or the scratch documents (/documents/scratch). */
export type ListView = "documents" | "archived" | "scratch";

export class Lists {
  constructor(
    private sql: Sql,
    private users: Users,
    /** Tells the open pages that show these rows (Directory.publish). */
    private publish: (news: News[]) => Promise<void>,
    /** Whether a share with everyone counts now (not everyone may sign in), and a share link (users may share by link). */
    private counts: { org(): Promise<boolean>; sharing(): Promise<boolean>; signedOutLinks(): Promise<boolean> }
  ) {}

  /**
   * The documents on someone's list (test and scratch documents aside), most recently edited first: those they have
   * a permission of their own on; those whose share link they hold, while users may share by link; and those shared
   * with everyone on the server that they opened, while not everyone may sign in (`held`: on the list with no
   * permission of their own). `role`: what they may do with it, the best of their own permission, everyone's
   * while not everyone may sign in, and the link's if they hold it (Directory.access says the same). `shares`: who
   * has it, as far as this person may know (Shares). With `ids`, only those of them. Those they
   * archived are apart (an archive is on their own permission, so nothing that is only held is in it), and their
   * own scratch ones that still exist, archived or not (`view`: only those; else none of them, nor anyone else's: a
   * scratch document is on no list but its owner's scratch list, whoever it is shared with). `folder`: the folder it
   * shows in for them (folders.ts): a shared one that they are in, else one of their own; `via`: their own permission
   * is the folder's alone, and neither a link they hold nor everyone's share gives it, so out of the folder they have it no more; `own`: what the document itself gives them.
   */
  async list(
    login: string,
    o: { ids?: readonly string[]; view?: ListView } = {}
  ): Promise<(DocRow & { role: Role; held: boolean; shares: Shares; folder: string | null; via: boolean; own: Role | null })[]> {
    const { ids, view = "documents" } = o;
    const which =
      view == "scratch"
        ? "d.scratch = 1 AND p.role = 'owner'"
        : `d.scratch = 0 AND p.archived IS ${view == "archived" ? "NOT NULL" : "NULL"}`;
    const only = ids ? ids.filter((id) => ID.test(id)) : null;
    if (only && !only.length) return [];
    const [org, links, signedOut] = await Promise.all([this.counts.org(), this.counts.sharing(), this.counts.signedOutLinks()]);
    type Found = Row & { perms: string; folder: string | null; via: number } & Record<"own" | "mine" | "anyone" | "link", Role | null>;
    const rows = await this.sql.all<Found>(
      `SELECT d.*, p.role AS own, a.role AS anyone, l.role AS link, p.folder IS NOT NULL AND p.own_role IS NULL AS via,
         CASE WHEN p.folder IS NULL THEN p.role ELSE p.own_role END AS mine,
         (SELECT fd.folder_id FROM folder_documents fd JOIN folders f ON f.id = fd.folder_id
           WHERE fd.doc_id = d.id AND (f.owner = ?1 OR EXISTS (SELECT 1 FROM folder_people fp WHERE fp.folder_id = f.id AND fp.login = ?1))
           ORDER BY EXISTS (SELECT 1 FROM folder_people fp WHERE fp.folder_id = f.id) DESC LIMIT 1) AS folder,
         (SELECT json_group_array(json_array(login, role)) FROM
           (SELECT q.login, q.role FROM permissions q WHERE q.doc_id = d.id ORDER BY q.role = 'owner' DESC, q.login)) AS perms
       FROM documents d
         LEFT JOIN permissions p ON p.doc_id = d.id AND p.login = ?1
         LEFT JOIN permissions a ON a.doc_id = d.id AND a.login = '${ANYONE}'
         LEFT JOIN everyone_visits e ON e.doc_id = d.id AND e.login = ?1
         LEFT JOIN permissions l ON l.doc_id = d.id AND l.login = '${LINK}'
           AND EXISTS (SELECT 1 FROM link_visits v WHERE v.doc_id = d.id AND v.login = ?1)
       WHERE d.id IN (SELECT doc_id FROM permissions WHERE login = ?1 UNION SELECT doc_id FROM link_visits WHERE login = ?1
           UNION SELECT doc_id FROM everyone_visits WHERE login = ?1)
         AND (p.login IS NOT NULL${links ? " OR l.login IS NOT NULL" : ""}${org ? " OR (a.login IS NOT NULL AND e.login IS NOT NULL)" : ""})
         AND ${which}${only ? ` AND d.id IN (${only.map((_, i) => `?${i + 2}`).join(", ")})` : ""}
       ORDER BY COALESCE(d.modified, d.created) DESC`,
      login.toLowerCase(),
      ...(only ?? [])
    );
    const top = (roles: (Role | null | false)[]) => roles.filter((r): r is Role => !!r).sort((x, y) => RANK[y] - RANK[x])[0]!;
    const me = login.toLowerCase();
    const listed = rows.map((r) => {
      const doc = fromRow(r);
      const role = top([r.own, org && r.anyone, links && r.link]);
      const all = JSON.parse(r.perms) as [string, Role][];
      const sharer = mayShare(doc, role, r.own);
      const link = (links && all.find(([who]) => who == LINK)?.[1]) || null;
      const shares: Shares = {
        people: all
          .filter(([who, its]) => isPerson(who) && who != me && (sharer || its == "owner"))
          .map(([who, its]) => ({ login: who, role: its })),
        everyone: org ? r.anyone : null,
        link,
        signedOut: signedOut && !!link,
        sharers: sharer ? "you" : doc.editorsShare ? "editors" : "owner",
      };
      return {
        ...doc,
        role,
        held: !r.own,
        shares,
        folder: r.folder,
        via: !!r.via && !(links && r.link) && !(org && r.anyone),
        own: r.mine,
      };
    });
    // An admin's list has the default homepage too, to edit (homeRole); no permission of theirs archives it.
    if (view != "documents" || listed.some((d) => d.owner == HOME_OWNER) || !(await this.users.isAdmin(login))) return listed;
    const [home] = await this.sql.all<Row>(
      `SELECT d.* FROM documents d WHERE d.owner = ?1${only ? ` AND d.id IN (${only.map((_, i) => `?${i + 2}`).join(", ")})` : ""}`,
      HOME_OWNER,
      ...(only ?? [])
    );
    if (!home) return listed;
    // The homepage is every admin's to edit and nobody's to share: its row says no one.
    const none: Shares = { people: [], everyone: null, link: null, signedOut: false, sharers: "owner" };
    const row = { ...fromRow(home), role: "editor" as Role, held: false, shares: none, folder: null, via: false, own: null };
    const at = listed.findIndex((d) => (d.modified ?? d.created) < (row.modified ?? row.created));
    return at < 0 ? [...listed, row] : [...listed.slice(0, at), row, ...listed.slice(at)];
  }

  /**
   * The server's documents and projects (test ones aside) whose title, owner,
   * address (/<owner>/<slug>, or a URL with it) or id has `query` in it, most
   * recently edited first, at most `limit` (and at most 100); with no query, the most recent. `total`: how many match.
   * Admins only (list_documents with all), since it names everyone's documents.
   */
  search(by: Actor, query: string, limit = 20): Effect.Effect<{ documents: DocFound[]; total: number }, NotAllowed> {
    return Effect.gen({ self: this }, function* () {
      yield* this.users.mustAdmin(by);
      let q = query.trim();
      try {
        if (/^https?:\/\//i.test(q)) q = new URL(q).pathname;
      } catch {
        /* searched as typed */
      }
      q = q.replace(/^\/+|\/+$/g, "").toLowerCase();
      // instr, not LIKE: D1 refuses a LIKE pattern over 50 bytes, and a query is a person's text. An owner and a slug are
      // kept in lower case (add, slugify), and "owner/slug" holds every part of the owner: the title alone needs LOWER.
      const match = `scratch = 0 AND (?1 = '' OR instr(LOWER(title), ?1) > 0 OR instr(owner || '/' || slug, ?1) > 0 OR id = ?1)`;
      const [rows, [count]] = yield* Effect.promise(() =>
        Promise.all([
          this.sql.all<Row>(
            `SELECT * FROM documents WHERE ${match} ORDER BY COALESCE(modified, created) DESC LIMIT ?2`,
            q,
            Math.max(1, Math.min(100, Math.floor(typeof limit == "number" && !Number.isNaN(limit) ? limit : 20)))
          ),
          this.sql.all<{ n: number }>(`SELECT COUNT(*) AS n FROM documents WHERE ${match}`, q),
        ])
      );
      return {
        documents: rows.map(fromRow).map((d) => ({ id: d.id, title: d.title, owner: d.owner, address: addressOf(d) })),
        total: Number(count?.n ?? 0),
      };
    });
  }

  /** Moves a document off `login`'s list into their archive (/documents/archived), or back: theirs only, by their own permission. */
  archive(id: string, login: string, archived: boolean): Effect.Effect<void, NotAllowed> {
    return Effect.gen({ self: this }, function* () {
      const who = login.toLowerCase();
      const [row] = yield* Effect.promise(() =>
        this.sql.all<{ archived: number | null }>("SELECT archived FROM permissions WHERE doc_id = ?1 AND login = ?2", id, who)
      );
      if (!row)
        return yield* new NotAllowed({
          message: "That document isn't on your list: only a document shared with you by name can be archived.",
        });
      if ((row.archived != null) == archived) return;
      // (Archived, it leaves the folders of their own that nobody else sees: folders.ts.)
      yield* Effect.promise(() =>
        this.sql.batch([
          ["UPDATE permissions SET archived = ?3 WHERE doc_id = ?1 AND login = ?2", id, who, archived ? Date.now() : null],
          ...(archived ? [unfiled(id, who)] : []),
        ])
      );
      yield* Effect.promise(() => this.publish([{ key: `doc:${id}`, to: [who] }]));
    });
  }

  /** Whether the document is one of `login`'s own templates. */
  async isTemplate(id: string, login: string): Promise<boolean> {
    const rows = await this.sql.all("SELECT 1 FROM person_templates WHERE login = ?1 AND doc_id = ?2", login.toLowerCase(), id);
    return rows.length > 0;
  }

  /** `login`'s own templates, the first made first. Whether they may still open each is the caller's to check. */
  async templates(login: string): Promise<DocRow[]> {
    const rows = await this.sql.all<Row>(
      "SELECT d.* FROM person_templates t JOIN documents d ON d.id = t.doc_id WHERE t.login = ?1 ORDER BY t.added, t.rowid",
      login.toLowerCase()
    );
    return rows.map(fromRow);
  }

  /** Whether the document is one of the server's standard templates. */
  async isStandard(id: string): Promise<boolean> {
    return (await this.sql.all("SELECT 1 FROM standard_templates WHERE doc_id = ?1", id)).length > 0;
  }

  /** The server's standard templates that are documents, the first added first. */
  async standard(): Promise<DocRow[]> {
    const rows = await this.sql.all<Row>(
      "SELECT d.* FROM standard_templates t JOIN documents d ON d.id = t.doc_id ORDER BY t.added, t.rowid"
    );
    return rows.map(fromRow);
  }

  /** Makes the document a standard template, or takes it off. Whether they may is the caller's to check. */
  async setStandard(id: string, on: boolean): Promise<void> {
    if (on) await this.sql.run("INSERT OR IGNORE INTO standard_templates (doc_id, added) VALUES (?1, ?2)", id, Date.now());
    else await this.sql.run("DELETE FROM standard_templates WHERE doc_id = ?1", id);
  }

  /** Makes the document one of `login`'s own templates, or stops. Whether they may open it is the caller's to check. */
  async template(id: string, login: string, on: boolean): Promise<void> {
    const who = login.toLowerCase();
    if (on) await this.sql.run("INSERT OR IGNORE INTO person_templates (login, doc_id, added) VALUES (?1, ?2, ?3)", who, id, Date.now());
    else await this.sql.run("DELETE FROM person_templates WHERE login = ?1 AND doc_id = ?2", who, id);
  }
}
