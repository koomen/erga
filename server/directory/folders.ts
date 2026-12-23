// Folders on a person's Documents list (server/migrations/0023_folders.sql). A folder is its owner's alone until they
// share it: a place on their own list, which gives nobody access. Folders hold documents, never folders, and a document
// shows in one folder or in none for each person: a shared folder it is in, for that folder's owner and people; else
// the folder of their own that they put it in.
//
// A shared folder adds no rule for access. Directory.decide still reads a document's own permissions and nothing
// else, and each document's host keeps its copy of them. The folder keeps those permissions in step (settle): each
// of its people has its role for them on every document in it, and its owner can edit what others put there. A
// permission says which folder gives it (`folder`) and what the document itself gives that person (`own_role`): while
// both do, the role is the higher of the two, and when the folder's part goes the document's own share is as it was.
// So only someone who may share a document puts it in a shared folder, and it stays there only while whoever put it
// there, or the folder's owner, may share it by what the document itself gives them; a document is in one shared
// folder at most. Whoever may share a document takes it out of the shared folder it is in, as they end any share.
// (A folder's editor is an editor of each document in it by name: where its owner lets editors share, they share it
// as one, and a share they make is the document's own, which stays.)
//
// Trap: every change of what a folder holds, of who it is shared with, or of a document's own shares goes through
// `settle`, in one batch with the change itself. A permission that a folder gave and no longer gives shows a document
// to someone it should not: no write may end between the two.

import * as Effect from "effect/Effect";
import { HOME_OWNER } from "../../document/model/names.ts";
import { andList } from "../../shared/time.ts";
import type { Directory } from "./directory.ts";
import { emailKey, emailKeySql } from "./email-key.ts";
import {
  ANYONE,
  clip,
  type DocRow,
  type Grant,
  GRANTS,
  isPerson,
  LINK,
  newDocId,
  permissionOf,
  type PermissionRow,
  type Sql,
  type Statement,
  type Who,
} from "./model.ts";
import { sharee, unshared } from "./sharee.ts";
import { NotAllowed, type NotFound } from "./users.ts";

/** A folder, as one of the people who see it has it. */
export interface Folder {
  id: string;
  /** Its owner's login, lowercase. */
  owner: string;
  name: string;
  /** What they may do with it: its owner; else the role it is shared with them by. */
  role: "owner" | Grant;
  /** Who it is shared with, by login. None: only its owner sees it, and it gives nothing. */
  people: { login: string; role: Grant }[];
}
/** A document whose permissions a folder's change wrote: whose roles changed, and who of them has it no more. */
export interface Settled {
  id: string;
  logins: string[];
  lost: string[];
}
/** What a shared folder gives on a document in it, apart from the document's own shares: for its Share dialog. */
export interface FolderPart {
  id: string;
  name: string;
  owner: string;
  people: { login: string; role: Grant }[];
  /** Each person the folder gives a role, with the role that the document itself gives them (null: none). */
  own: Record<string, Grant | null>;
}

export const FOLDER_NAME_MAX = 80;
/** A folder's name as it is kept: one line, no space around it. */
const clean = (name: unknown) => clip(String(name ?? ""), FOLDER_NAME_MAX);
/**
 * The statement that takes a document out of the folders of `login`'s own that they share with nobody: they archived
 * it, so it shows in no folder of theirs, and a folder they share later must not give it.
 */
export const unfiled = (doc: string, login: string): Statement => [
  `DELETE FROM folder_documents WHERE doc_id = ?1 AND folder_id IN (SELECT f.id FROM folders f WHERE f.owner = ?2 AND NOT ${SHARED})`,
  doc,
  login,
];
/** A folder's place among folders: by its name, whatever its capitals (the page's rows sort by the same: documents.ts). */
export const folderKey = (f: { name: string; id: string }) => `${f.name.toLowerCase()}\t${f.id}`;
/** Who a shared folder gives a role on a document of `owner`'s: its people, and its own owner as an editor. */
export const givenBy = (f: Pick<Folder, "owner" | "people">, owner: string): { login: string; role: Grant }[] =>
  [{ login: f.owner, role: "editor" as Grant }, ...f.people].filter((p) => p.login != owner);

type Raw = { id: string; owner: string; name: string; people: string };
type Held = Pick<Folder, "id" | "owner" | "name" | "people">;
const SELECT = `SELECT f.id, f.owner, f.name, (SELECT json_group_array(json_array(login, role)) FROM
  (SELECT login, role FROM folder_people WHERE folder_id = f.id ORDER BY login)) AS people FROM folders f`;
const SHARED = "EXISTS (SELECT 1 FROM folder_people p WHERE p.folder_id = f.id)";
const held = (r: Raw): Held => ({
  id: r.id,
  owner: r.owner,
  name: r.name,
  people: (JSON.parse(r.people) as [string, Grant][]).map(([login, role]) => ({ login, role })),
});

// What settle writes, for the documents whose ids are ?1 (a JSON list). IDS: they. GIVES: what the shared folders give
// now (givenBy). OWN: what the document itself gives the person of a permission. SHARES: whether `login` may share
// document x by what x itself gives them (mayShare, model.ts).
const IDS = "(SELECT value FROM json_each(?1))";
const GIVES = `(SELECT d.doc_id, g.login, d.folder_id AS folder, g.role FROM folder_documents d
  JOIN (SELECT folder_id, login, role FROM folder_people UNION ALL SELECT f.id, f.owner, 'editor' FROM folders f WHERE ${SHARED}) g
    ON g.folder_id = d.folder_id
  JOIN documents x ON x.id = d.doc_id AND x.owner != g.login)`;
const OWN = (p = "permissions") => `(CASE WHEN ${p}.folder IS NULL THEN ${p}.role ELSE ${p}.own_role END)`;
const RANKED = (role: string) => `(CASE ${role} WHEN 'editor' THEN 3 WHEN 'commenter' THEN 2 ELSE 1 END)`;
const SHARES = (login: string) =>
  `(x.owner IN (${login}) OR (x.editors_share AND EXISTS (SELECT 1 FROM permissions q WHERE q.doc_id = x.id AND q.login IN (${login}) AND ${OWN("q")} = 'editor')))`;
const NOT_GIVEN = `folder IS NOT NULL AND doc_id IN ${IDS}
  AND NOT EXISTS (SELECT 1 FROM ${GIVES} g WHERE g.doc_id = permissions.doc_id AND g.login = permissions.login)`;
const IN_SHARED = (d: string) => `EXISTS (SELECT 1 FROM folder_people p WHERE p.folder_id = ${d}.folder_id)`;
const SETTLE = [
  // Out of a shared folder: a document that another shared folder had first (two folders shared at one moment), and
  // one that neither who put it there nor the folder's owner may share any more.
  `DELETE FROM folder_documents WHERE doc_id IN ${IDS} AND ${IN_SHARED("folder_documents")} AND EXISTS (SELECT 1 FROM folder_documents e
     WHERE e.doc_id = folder_documents.doc_id AND e.rowid < folder_documents.rowid AND ${IN_SHARED("e")})`,
  `DELETE FROM folder_documents WHERE doc_id IN ${IDS} AND ${IN_SHARED("folder_documents")}
     AND NOT EXISTS (SELECT 1 FROM documents x JOIN folders f ON f.id = folder_documents.folder_id
       WHERE x.id = folder_documents.doc_id AND ${SHARES("folder_documents.added_by, f.owner")})`,
  // What a folder gave and gives no more: gone, or as the document itself gives it.
  `DELETE FROM permissions WHERE own_role IS NULL AND ${NOT_GIVEN}`,
  `UPDATE permissions SET role = own_role, folder = NULL, own_role = NULL WHERE ${NOT_GIVEN}`,
  // What a folder gives: beside the document's own share, the higher of the two; else a permission of its own.
  `UPDATE permissions SET own_role = ${OWN()}, folder = g.folder,
     role = CASE WHEN ${OWN()} IS NULL OR ${RANKED("g.role")} > ${RANKED(OWN())} THEN g.role ELSE ${OWN()} END
     FROM ${GIVES} g WHERE g.doc_id = permissions.doc_id AND g.login = permissions.login AND permissions.doc_id IN ${IDS}`,
];
// Someone a folder gives the document they asked for has their answer (requests.ts).
const SETTLE_ASKED = `DELETE FROM access_requests WHERE doc_id IN ${IDS} AND EXISTS (SELECT 1 FROM permissions p
  WHERE p.doc_id = access_requests.doc_id AND p.login = access_requests.login AND p.folder IS NOT NULL)`;
const SETTLE_NEW = `INSERT INTO permissions (doc_id, login, role, granted, granted_by, folder)
  SELECT g.doc_id, g.login, g.role, ?2, ?3, g.folder FROM ${GIVES} g WHERE g.doc_id IN ${IDS}
    AND NOT EXISTS (SELECT 1 FROM permissions p WHERE p.doc_id = g.doc_id AND p.login = g.login)`;

export class Folders {
  constructor(
    private sql: Sql,
    private dir: Directory
  ) {}

  /** The folders on `login`'s list, by name: their own, and those shared with them. */
  async list(login: string): Promise<Folder[]> {
    const me = login.toLowerCase();
    const rows = await this.sql.all<Raw>(
      `${SELECT} WHERE f.owner = ?1 OR EXISTS (SELECT 1 FROM folder_people p WHERE p.folder_id = f.id AND p.login = ?1)`,
      me
    );
    return rows
      .map(held)
      .map((f): Folder => ({ ...f, role: f.owner == me ? "owner" : f.people.find((p) => p.login == me)!.role }))
      .sort((a, b) => (folderKey(a) < folderKey(b) ? -1 : 1));
  }

  /**
   * One of `login`'s folders, by its id or its name (their own first). `own`: a name is one of their own folders'
   * only, so a name never puts a document in someone else's folder.
   */
  async find(login: string, ref: unknown, own = false): Promise<Folder | null> {
    const all = await this.list(login),
      me = login.toLowerCase(),
      name = clean(ref).toLowerCase();
    return (
      all.find((f) => f.id == ref) ??
      all.find((f) => f.owner == me && f.name.toLowerCase() == name) ??
      (own ? null : (all.find((f) => f.name.toLowerCase() == name) ?? null))
    );
  }

  /** The documents in a folder. */
  private async docs(id: string): Promise<string[]> {
    return (await this.sql.all<{ doc_id: string }>("SELECT doc_id FROM folder_documents WHERE folder_id = ?1", id)).map((r) => r.doc_id);
  }

  /** The shared folder a document is in, on whoever's list; null: it is in none. */
  private async sharedOf(doc: string): Promise<Held | null> {
    const [f] = await this.sql.all<Raw>(`${SELECT} JOIN folder_documents d ON d.folder_id = f.id WHERE d.doc_id = ?1 AND ${SHARED}`, doc);
    return f ? held(f) : null;
  }

  /** A name for a folder of `login`'s: given, and of no other folder of theirs (`but`: the one it names now), whatever its capitals. */
  private named(login: string, name: unknown, but?: string): Effect.Effect<string, NotAllowed> {
    return Effect.gen({ self: this }, function* () {
      const named = clean(name);
      if (!named) return yield* new NotAllowed({ message: "Give the folder a name." });
      const me = login.toLowerCase();
      const twin = (yield* Effect.promise(() => this.list(me))).find(
        (f) => f.owner == me && f.id != but && f.name.toLowerCase() == named.toLowerCase()
      );
      if (twin) return yield* new NotAllowed({ message: `You already have a folder named “${twin.name}”.` });
      return named;
    });
  }

  /** The rows a folder's change shows on: its own, and its documents', on its owner's list and its people's (and `also`). */
  private news(f: Held, docs: readonly string[] = [], also: string[] = []): Promise<void> {
    const to = [...new Set([f.owner, ...f.people.map((p) => p.login), ...also])].filter(isPerson);
    return this.dir.publish([`folder:${f.id}`, ...docs.map((id) => `doc:${id}`)].map((key) => ({ key, to })));
  }

  /** A new folder of `who`'s: theirs alone. */
  make(who: Who, name: unknown): Effect.Effect<Folder, NotAllowed> {
    return Effect.gen({ self: this }, function* () {
      const me = who.login.toLowerCase();
      const named = yield* this.named(me, name);
      return yield* Effect.promise(() => this.ensure(me, named));
    });
  }

  /** `me`'s own folder of this name, made if they have none (two at once with one name: both have the first's folder). */
  private async ensure(me: string, named: string): Promise<Folder> {
    await this.sql.run("INSERT INTO folders (id, owner, name) VALUES (?1, ?2, ?3) ON CONFLICT DO NOTHING", newDocId(), me, named);
    const f = (await this.list(me)).find((x) => x.owner == me && x.name.toLowerCase() == named.toLowerCase())!;
    await this.news(f);
    return f;
  }

  /** A folder's new name: its owner's to give. */
  rename(who: Who, f: Folder, name: unknown): Effect.Effect<Folder, NotAllowed> {
    return Effect.gen({ self: this }, function* () {
      if (f.role != "owner") return yield* new NotAllowed({ message: `Only ${f.owner} can rename the folder “${f.name}”.` });
      const named = yield* this.named(who.login, name, f.id);
      yield* Effect.promise(() => this.sql.run("UPDATE folders SET name = ?2 WHERE id = ?1", f.id, named));
      // (Each of its documents' rows has its place by the folder's name.)
      yield* Effect.promise(async () => this.news(f, await this.docs(f.id)));
      return { ...f, name: named };
    });
  }

  /** Deletes a folder, its owner's to do: its documents stay, in no folder, without what the folder gave. */
  remove(who: Who, f: Folder): Effect.Effect<Settled[], NotAllowed> {
    return Effect.gen({ self: this }, function* () {
      if (f.role != "owner") return yield* new NotAllowed({ message: `Only ${f.owner} can delete the folder “${f.name}”.` });
      return yield* Effect.promise(async () => {
        const docs = await this.docs(f.id);
        const settled = await this.settle(docs, who.login, [
          ["DELETE FROM folder_documents WHERE folder_id = ?1", f.id],
          ["DELETE FROM folder_people WHERE folder_id = ?1", f.id],
          ["DELETE FROM folders WHERE id = ?1", f.id],
        ]);
        await this.news(f, docs);
        return settled;
      });
    });
  }

  /**
   * Puts a document that `who` may open in one of their folders (a name: a new one of their own, made once the move
   * may be), or takes it out (null). Into a shared folder: its owner or an editor of it, who may share the document by
   * what the document itself gives them. Out of one: its owner, or whoever may share the document; with `out`, out of
   * the shared folder it is in on whoever's list, and nothing else (a document's owner need not be one of the folder's
   * people). `from`: the folder it was in for them; `to`: the one it is in now. With `out`: the shared folder it left
   * (its role "none": it is not on their list), and the folder of their own that it stays in.
   */
  move(
    who: Who,
    doc: DocRow,
    to: Folder | string | null,
    out = false
  ): Effect.Effect<{ from: Folder | (Held & { role: "none" }) | null; to: Folder | null; settled: Settled[] }, NotAllowed> {
    return Effect.gen({ self: this }, function* () {
      const me = who.login.toLowerCase();
      const [all, has, at] = yield* Effect.promise(() =>
        Promise.all([this.list(me), this.foldersOf(doc.id), out ? this.sharedOf(doc.id) : null])
      );
      // Where it shows for them: the shared folder first (a folder of their own that has it too is not looked at).
      const mine = all.filter((f) => has.includes(f.id));
      const shown = mine.find((f) => f.people.length) ?? mine[0] ?? null;
      const leaves: Held[] = out ? (at ? [at] : []) : mine;
      const into = typeof to == "string" ? null : to;
      // (A name: their own folder of that name, there or made once the move may be.)
      const name = typeof to == "string" ? clean(to) : "";
      const stays = mine.find((f) => f.id != at?.id) ?? null;
      const from = out ? at && (all.find((f) => f.id == at.id) ?? { ...at, role: "none" as const }) : shown;
      if (out ? !at : !name && shown?.id == into?.id) return { from: out ? stays : shown, to: out ? stays : into, settled: [] };
      if ((name || into) && (doc.scratch || doc.owner == HOME_OWNER))
        return yield* new NotAllowed({
          message: doc.scratch
            ? `“${doc.title}” is a scratch document: save it, then put it in a folder.`
            : "The homepage goes in no folder.",
        });
      const no = yield* Effect.promise(() => unshared(this.dir, who, doc));
      const left = leaves.find((f) => f.people.length);
      if (left && left.owner != me && no)
        return yield* new NotAllowed({
          message: `Only the owner of the shared folder “${left.name}”, and someone who can share “${doc.title}”, can take it out.`,
        });
      if (into && into.role != "owner" && into.role != "editor")
        return yield* new NotAllowed({
          message: `You can ${into.role == "viewer" ? "view" : "comment in"} the folder “${into.name}”. Only its owner and its editors put documents in it.`,
        });
      // What the document itself gives them (what its shared folder gives goes when it leaves that folder): whether
      // they may share it by that, and whether they have it at all without the folder.
      const [own] =
        name || into
          ? yield* Effect.promise(() =>
              this.sql.all<{ shares: number; lent: number | null; archived: number | null }>(
                `SELECT ${SHARES("?2")} AS shares, p.folder IS NOT NULL AND p.own_role IS NULL AS lent, p.archived FROM documents x
                 LEFT JOIN permissions p ON p.doc_id = x.id AND p.login = ?2 WHERE x.id = ?1`,
                doc.id,
                me
              )
            )
          : [];
      if (own?.archived != null)
        return yield* new NotAllowed({ message: `“${doc.title}” is in your archive: restore it, then put it in a folder.` });
      if (own?.lent)
        return yield* new NotAllowed({
          message: `You have “${doc.title}” only through the shared folder it is in: it can't go in another folder.`,
        });
      if (into?.people.length && (no || !own?.shares))
        return yield* new NotAllowed({
          message: `${no ?? "You can share it only through the shared folder it is in."} So you can't put “${doc.title}” in a shared folder.`,
        });
      if (into?.people.length && (yield* Effect.promise(() => this.sharedOf(doc.id)))?.id != (left?.id ?? null))
        return yield* new NotAllowed({
          message: `“${doc.title}” is in another shared folder: a document is in one shared folder at most.`,
        });
      const dest = name ? yield* Effect.promise(() => this.ensure(me, name)) : into;
      return yield* Effect.promise(async () => {
        const settled = await this.settle([doc.id], me, [
          ...leaves.map((f): Statement => ["DELETE FROM folder_documents WHERE folder_id = ?1 AND doc_id = ?2", f.id, doc.id]),
          // (Two moves at once into two shared folders: settle keeps it in the first.)
          ...(dest
            ? [
                [
                  "INSERT INTO folder_documents (folder_id, doc_id, added_by) VALUES (?1, ?2, ?3) ON CONFLICT DO NOTHING",
                  dest.id,
                  doc.id,
                  me,
                ] satisfies Statement,
              ]
            : []),
        ]);
        // Its row has a new place, for them and for each folder's people.
        const told = [me, ...[...leaves, dest].flatMap((f) => (f ? [f.owner, ...f.people.map((p) => p.login)] : []))];
        await this.dir.publish([{ key: `doc:${doc.id}`, to: [...new Set(told)].filter(isPerson) }]);
        return { from, to: out ? stays : dest, settled };
      });
    });
  }

  /** The folders a document is in, each on its own people's lists. */
  private async foldersOf(doc: string): Promise<string[]> {
    return (await this.sql.all<{ folder_id: string }>("SELECT folder_id FROM folder_documents WHERE doc_id = ?1", doc)).map(
      (r) => r.folder_id
    );
  }

  /**
   * Shares a folder with someone by name (a username or an email, as a document's share: sharee.ts; `add`: an admin
   * lets them sign in first), with a role, or stops (null): its owner's to do. Every document in it must be the
   * owner's to share, and in no other shared folder: else it is refused, with the offer to take those out first
   * (`takeOut`); one that the owner can open no more (a share that ended) comes out unnamed. Someone it is no longer
   * shared with takes their own documents out with them.
   */
  share(
    who: Who,
    f: Folder,
    typed: unknown,
    role: Grant | null,
    o: { takeOut?: boolean; add?: boolean } = {}
  ): Effect.Effect<{ folder: Folder; settled: Settled[] }, NotAllowed | NotFound> {
    return Effect.gen({ self: this }, function* () {
      if (f.role != "owner")
        return yield* new NotAllowed({ message: `Only ${f.owner} can change who the folder “${f.name}” is shared with.` });
      if (role != null && !GRANTS.includes(role))
        return yield* new NotAllowed({ message: `"${role}" isn't a role: editor, commenter or viewer.` });
      const to = yield* sharee(this.dir, String(typed ?? ""), role != null, who, !!o.add);
      if (!isPerson(to))
        return yield* new NotAllowed({ message: "A folder is shared with people by name: a username or an email address." });
      // An address that waits is one person by any spelling (email-key.ts).
      const [same] = to.includes("@")
        ? yield* Effect.promise(() =>
            this.sql.all<{ login: string }>(
              `SELECT login FROM folder_people WHERE folder_id = ?1 AND ${emailKeySql("login")} = ?2`,
              f.id,
              emailKey(to)
            )
          )
        : [];
      const login = same?.login ?? to;
      if (login == f.owner) return yield* new NotAllowed({ message: "It's your folder already." });
      // The documents in it that can't be in a shared folder of theirs: not theirs to share (nor of who put them
      // there), or in another one.
      const out =
        role == null
          ? []
          : yield* Effect.promise(() =>
              this.sql.all<{ id: string; title: string; mine: number; open: number }>(
                `SELECT * FROM (SELECT x.id, x.title, ${SHARES("d.added_by, ?2")} AS mine, EXISTS (SELECT 1 FROM folder_documents e
                   JOIN folders f ON f.id = e.folder_id WHERE e.doc_id = x.id AND f.id != ?1 AND ${SHARED}) AS other,
                   EXISTS (SELECT 1 FROM permissions q WHERE q.doc_id = x.id AND (q.login = ?2
                     OR (q.login = '${LINK}' AND EXISTS (SELECT 1 FROM link_visits v WHERE v.doc_id = x.id AND v.login = ?2))
                     OR (q.login = '${ANYONE}' AND EXISTS (SELECT 1 FROM everyone_visits v WHERE v.doc_id = x.id AND v.login = ?2)))) AS open
                   FROM folder_documents d JOIN documents x ON x.id = d.doc_id WHERE d.folder_id = ?1) WHERE other OR NOT mine`,
                f.id,
                f.owner
              )
            );
      const named = out.filter((d) => d.open);
      if (named.length && !o.takeOut) {
        const said = (docs: typeof named, why: string) =>
          docs.length ? [`${andList(docs.map((d) => `“${d.title}”`))} ${docs.length == 1 ? "is" : "are"} ${why}`] : [];
        const not = named.filter((d) => !d.mine);
        return yield* new NotAllowed({
          message: `${[
            ...said(not, "not yours to share"),
            ...said(
              named.filter((d) => d.mine),
              "in another shared folder"
            ),
          ].join(", and ")}: take ${named.length == 1 ? "it" : "them"} out of “${f.name}” to share it.`,
          offer: named.length == 1 ? "Take it out of the folder" : "Take them out of the folder",
        });
      }
      return yield* Effect.promise(async () => {
        const docs = await this.docs(f.id);
        const settled = await this.settle(docs, who.login, [
          ...out.map((d): Statement => ["DELETE FROM folder_documents WHERE folder_id = ?1 AND doc_id = ?2", f.id, d.id]),
          role == null
            ? ["DELETE FROM folder_people WHERE folder_id = ?1 AND login = ?2", f.id, login]
            : [
                "INSERT INTO folder_people (folder_id, login, role) VALUES (?1, ?2, ?3) ON CONFLICT (folder_id, login) DO UPDATE SET role = ?3",
                f.id,
                login,
                role,
              ],
          ...(role == null ? [this.theirs(f.id, login)] : []),
        ]);
        const folder = (await this.find(who.login, f.id)) ?? f;
        await this.news(folder, docs, [login]);
        return { folder, settled };
      });
    });
  }

  /**
   * Takes out of a folder what goes with `login`, who is in it no more: the documents they own, and those of others
   * that they put there (the folder's owner's own stay).
   */
  private theirs(folder: string, login: string): Statement {
    return [
      `DELETE FROM folder_documents WHERE folder_id = ?1 AND doc_id IN (SELECT id FROM documents WHERE owner = ?2
         OR (folder_documents.added_by = ?2 AND owner != (SELECT owner FROM folders WHERE id = ?1)))`,
      folder,
      login,
    ];
  }

  /** `who` leaves a folder that someone shares with them: what it gave them goes, and their own documents come out of it. */
  leave(who: Who, f: Folder): Effect.Effect<Settled[], NotAllowed> {
    return Effect.gen({ self: this }, function* () {
      if (f.role == "owner") return yield* new NotAllowed({ message: `“${f.name}” is your own folder: delete it, or stop sharing it.` });
      const me = who.login.toLowerCase();
      return yield* Effect.promise(async () => {
        const docs = await this.docs(f.id);
        const settled = await this.settle(docs, me, [
          ["DELETE FROM folder_people WHERE folder_id = ?1 AND login = ?2", f.id, me],
          this.theirs(f.id, me),
        ]);
        await this.news(f, docs);
        return settled;
      });
    });
  }

  /**
   * The statements that take a document out of folders with it: every one (the document is deleted), or `login`'s own
   * (the document is no longer shared with them; a caller then settles it).
   */
  gone(doc: string, login?: string): Statement[] {
    return login == null
      ? [["DELETE FROM folder_documents WHERE doc_id = ?1", doc]]
      : [["DELETE FROM folder_documents WHERE doc_id = ?1 AND folder_id IN (SELECT id FROM folders WHERE owner = ?2)", doc, login]];
  }

  /**
   * Runs a change (`first`: its statements) and, in the same batch, writes what the shared folders give on each of
   * these documents as it is after it, and takes away what one gave before: see the top of this file. `by`: who made
   * the change. `quiet`: the caller tells the hosts and the lists itself.
   */
  async settle(ids: readonly string[], by: string, first: Statement[] = [], quiet = false): Promise<Settled[]> {
    if (!ids.length && !first.length) return [];
    const set = JSON.stringify([...new Set(ids)]);
    const read = () =>
      this.sql.all<PermissionRow & { doc_id: string; folder: string | null }>(
        `SELECT doc_id, login, role, folder, granted, granted_by, granted_via FROM permissions WHERE doc_id IN ${IDS}
           ORDER BY role = 'owner' DESC, login`,
        set
      );
    const before = await read();
    await this.sql.batch([
      ...first,
      ...SETTLE.map((sql): Statement => [sql, set]),
      [SETTLE_NEW, set, Date.now(), by.toLowerCase()],
      [SETTLE_ASKED, set],
    ]);
    const now = await read();
    const after = new Map(now.map((r) => [`${r.doc_id}\t${r.login}`, r]));
    const out = new Map<string, Settled>();
    const changed = (id: string, login: string, lost: boolean) => {
      const s = out.get(id) ?? { id, logins: [], lost: [] };
      out.set(id, s);
      s.logins.push(login);
      if (lost) s.lost.push(login);
    };
    for (const r of before) {
      const now = after.get(`${r.doc_id}\t${r.login}`);
      after.delete(`${r.doc_id}\t${r.login}`);
      if (!now || now.role != r.role || now.folder != r.folder) changed(r.doc_id, r.login, !now);
    }
    for (const r of after.values()) changed(r.doc_id, r.login, false);
    // The hosts and the lists hear, from what was just read (no read for each document: a large folder has many); the
    // hosts several at a time, so that someone a folder gives nothing any more is not let in for long.
    if (!quiet && out.size) {
      const of = (id: string) => now.filter((r) => r.doc_id == id);
      await Effect.runPromise(
        Effect.forEach(out.values(), (s) => Effect.promise(() => this.dir.tell(s.id, of(s.id).map(permissionOf))), {
          concurrency: 8,
          discard: true,
        })
      );
      await this.dir.publish(
        [...out.values()].map((s) => ({
          key: `doc:${s.id}`,
          to: [...new Set([...of(s.id).map((r) => r.login), ...s.lost])].filter(isPerson),
        }))
      );
    }
    return [...out.values()];
  }

  /** A document's owner turned whether its editors may share it: a shared folder may hold it no more. Its pages and lists hear. */
  async switched(doc: string, by: string, on: boolean): Promise<void> {
    const [s] = await this.settle([doc], by, [["UPDATE documents SET editors_share = ?2 WHERE id = ?1", doc, on ? 1 : 0]], true);
    await this.dir.told(doc, s?.lost);
  }

  /** What the shared folder a document is in gives on it; null: it is in none. */
  async part(doc: { id: string; owner: string }): Promise<FolderPart | null> {
    // (Asked together: a document is in one shared folder at most, so the rows a folder wrote are that one's.)
    const [f, rows] = await Promise.all([
      this.sharedOf(doc.id),
      this.sql.all<{ login: string; own_role: Grant | null }>(
        "SELECT login, own_role FROM permissions WHERE doc_id = ?1 AND folder IS NOT NULL",
        doc.id
      ),
    ]);
    return f && { ...f, people: givenBy(f, doc.owner), own: Object.fromEntries(rows.map((r) => [r.login, r.own_role])) };
  }

  /**
   * The shares that wait under an address (sharee.ts), a document's and a folder's, go to the account that just
   * signed in with it verified (`keys`: its addresses' keys, email-key.ts); one it has already stays (what a folder
   * alone gives them is no share of theirs: the waiting one takes its place, and settle gives the folder's again). A
   * folder of their own that waited under another address of theirs is theirs already. Their hosts and lists hear.
   */
  async claim(login: string, keys: string[]): Promise<void> {
    const of = (from: number) => `${emailKeySql("login")} IN (${keys.map((_, i) => `?${i + from}`).join(", ")})`;
    const [had, shares] = await Promise.all([
      this.sql.all<{ folder_id: string; doc_id: string | null }>(
        `SELECT p.folder_id, d.doc_id FROM folder_people p LEFT JOIN folder_documents d ON d.folder_id = p.folder_id WHERE ${of(1)}`,
        ...keys
      ),
      this.sql.all<{ doc_id: string }>(`SELECT doc_id FROM permissions WHERE ${of(1)}`, ...keys),
    ]);
    if (!had.length && !shares.length) return;
    const me = login.toLowerCase();
    const lent: Statement = [
      `DELETE FROM permissions WHERE login = ?1 AND folder IS NOT NULL AND own_role IS NULL
         AND doc_id IN (SELECT doc_id FROM permissions WHERE ${of(2)})`,
      me,
      ...keys,
    ];
    const moved = (table: string): Statement[] => [
      [`UPDATE OR IGNORE ${table} SET login = ?1 WHERE ${of(2)}`, me, ...keys],
      [`DELETE FROM ${table} WHERE ${of(1)}`, ...keys],
    ];
    await this.settle(
      [...shares, ...had].flatMap((r) => r.doc_id ?? []),
      me,
      [
        ...(shares.length ? [lent, ...moved("permissions")] : []),
        ...(had.length
          ? [
              ...moved("folder_people"),
              [
                "DELETE FROM folder_people WHERE login = ?1 AND folder_id IN (SELECT id FROM folders WHERE owner = ?1)",
                me,
              ] satisfies Statement,
            ]
          : []),
      ]
    );
    const ids = new Set(had.map((r) => r.folder_id));
    for (const f of await this.list(me)) if (ids.has(f.id)) await this.news(f);
  }
}
