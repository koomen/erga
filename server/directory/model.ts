// The directory's words: a document's row and its address's parts, who asks (Who) and what they may do, a
// permission, and the shapes of an owner and an id. Directory (directory.ts) keeps them in the database.

import type { Role } from "../../document/model/access.ts";
import { randomString } from "../../shared/bytes.ts";
import { ADDRESSES } from "../../shared/reserved-names.ts";

/** What SQL a platform gives the directory (D1, bun:sqlite). Parameters are `?1`, `?2`... */
export interface Sql {
  all<T = Record<string, unknown>>(sql: string, ...params: Param[]): Promise<T[]>;
  run(sql: string, ...params: Param[]): Promise<void>;
  /** Runs the statements in order, all or nothing. */
  batch(statements: Statement[]): Promise<void>;
}
export type Param = string | number | null;
export type Statement = [sql: string, ...params: Param[]];

export interface DocRow {
  id: string;
  /** The owner's login, lowercase. */
  owner: string;
  slug: string;
  title: string;
  /** Someone set the title: it no longer follows the page's first heading. */
  titleSet: boolean;
  /** Someone set the slug: it no longer follows the title. */
  slugSet: boolean;
  created: number;
  /** When a file last changed; null if never. */
  modified: number | null;
  /** When it goes if nobody edits it; null once someone has. A scratch one goes then, edited or not. */
  expires: number | null;
  /** A scratch document: off its owner's list, and deleted at `expires` until someone saves it. */
  scratch: boolean;
  /** How many pages it has, as its object last counted; null if not counted yet. */
  pages: number | null;
  /** Whether its editors may share it: the owner's switch (mayShare). */
  editorsShare: boolean;
  /** The built-in starter template id this document was created or cloned from; null for older or custom uploads. */
  starterTemplate: string | null;
  /** Its page's own icon, for the list: a file of the document (its path), or a small picture (a data: address); null: none. */
  icon: string | null;
}

/** A document or project an admin's search finds (Directory.search). */
export interface DocFound {
  id: string;
  title: string;
  /** The owner's login. */
  owner: string;
  /** Its canonical address, "/<owner>/<slug>". */
  address: string;
}

/** A role that can be given to someone (a document's owner is who made it, and stays so). */
export const GRANTS = ["editor", "commenter", "viewer"] as const;
export type Grant = (typeof GRANTS)[number];
export type Action = "open" | "comment" | "edit" | "rename" | "delete";
export const RANK: Record<Role, number> = { viewer: 1, commenter: 2, editor: 3, owner: 4 };
// "comment": see, add and reply to comments, and resolve one's own threads. The least role that may: a commenter,
// between viewer and editor. Viewers see no comments.
const ALLOWS: Record<Action, Role> = {
  open: "viewer",
  comment: "commenter",
  edit: "editor",
  rename: "editor",
  delete: "owner",
};
/** Whether a role (from `Directory.access`) allows an action: what `may` decides, for a caller that already has the role. */
export const roleMay = (role: Role | null, action: Action): boolean => role != null && RANK[role] >= RANK[ALLOWS[action]];
/**
 * Whether someone may share a document, by their role on it (`role`: Directory.access): its owner; and, while the
 * owner lets editors, someone whose own permission (`own`) is the editor's. Never by everyone's permission or the share
 * link's: taking one of those away takes away all it gave, which it would not if its people had shared the document on.
 */
export const mayShare = (doc: { editorsShare: boolean } | null, role: Role | null, own: Role | null): boolean =>
  role == "owner" || (role == "editor" && own == "editor" && !!doc?.editorsShare);
/**
 * Who has a document, as a row of someone's list says it to them (Lists.list). `people`: the owner first, then by
 * login, never the person themself: everyone with a permission by name for who may share the document (mayShare);
 * for anyone else its owner alone, so nobody learns from their list who else a document is shared with. `everyone`:
 * the role of everyone who can sign in, while that share counts; `link`: the share link's, while users may share by
 * link; `signedOut`: the link opens it, to view, also for people who are not signed in (the admins' switch).
 * `sharers`: who may change who has it (mayShare): this person ("you"); else its owner alone, or its owner and the
 * editors it is shared with by name (noShare says the same to anyone with a role on it).
 */
export interface Shares {
  people: { login: string; role: Role }[];
  everyone: Role | null;
  link: Role | null;
  signedOut: boolean;
  sharers: "you" | "owner" | "editors";
}
/** What someone who may not share a document is told. */
export const noShare = (doc: { editorsShare: boolean } | null): string =>
  doc?.editorsShare
    ? "Only the owner, and an editor this document is shared with by name, can share it."
    : "Only the owner can share this document.";
/** Someone asking to do something: a login (lowercase). */
export interface Who {
  login: string;
  /** Comes with admin power: a browser session, or an admin token. Set by the app. */
  admin?: boolean;
  /** A document token's document: they may touch this one document, and no other. */
  onlyDoc?: string;
  /** How they act, when not in person: through one of their agents. Recorded beside their login. */
  via?: string;
  /** The acting agent's grant id, when acting with a token. Recorded beside `via` in history and changelogs. */
  grant?: string;
}
/**
 * The login a permission for everyone on this server is under: whoever is signed in. It counts only while not
 * everyone may sign in (Directory.org: a group, a list of people or single sign-on decides), so on a server that lets
 * anyone sign in it gives nothing. Nobody reads by it signed out.
 */
export const ANYONE = "*";
/**
 * The login a document's share link is under (links.ts): the permission's role is theirs who opened the link signed in,
 * while the server lets users share by link. No person's login has a "/" (people.ts, LOGIN).
 */
export const LINK = "/s";
/**
 * A share's login as the server reads it, however it was typed: no space around it, lowercase, no "@" before it. The
 * question an agent's person is asked (share_document's `asks`) and the share itself read it by this one function.
 */
export const shareLogin = (typed: unknown): string =>
  String(typed ?? "")
    .trim()
    .toLowerCase()
    .replace(/^@/, "");
/** Whether a permission's login is a person's (a username, or an address that waits), not anyone's or the share link's. */
export const isPerson = (login: string) => login != ANYONE && login != LINK;
/** What a share link answers while the server doesn't let users share by link (/admin/access). */
export const NO_LINK_SHARING =
  "Link sharing is off on this server: a document has no share link. Share it with people by their login. An admin can turn link sharing on, on the Access page.";
/** What a share with everyone answers on a server where anyone may sign in. */
export const NO_ORGANIZATION =
  "This server lets anyone sign in, so a document can't be shared with everyone on it. Share it with people by their login, or by its share link.";

/** A row some open pages show changed: its key ("doc:<id>"), and who may see it ("admins": every admin). server/news/ carries it. */
export interface News {
  key: string;
  to: readonly string[] | "admins";
}

/** One person's (or everyone's who can sign in, "*"; or the share link's, "/s") permission on a document. */
export interface Permission {
  login: string;
  role: Role;
  granted: number;
  grantedBy: string | null;
  /** How `grantedBy` shared it, when not in person: "their agent", "a shared agent (label)". */
  grantedVia?: string | null;
}

/** A permission's row, and the permission that it is. */
export type PermissionRow = { login: string; role: Role; granted: number; granted_by: string | null; granted_via: string | null };
export const permissionOf = (r: PermissionRow): Permission => ({
  login: r.login,
  role: r.role,
  granted: Number(r.granted),
  grantedBy: r.granted_by,
  ...(r.granted_via ? { grantedVia: r.granted_via } : {}),
});

/**
 * Words that can't be slugs: the first path segments of the app's own pages (server/documents/routes.ts, server/app.ts),
 * so an address never reads as one of those, and the words kept for addresses (shared/reserved-names.ts, ADDRESSES).
 * No account's username is one of them either: the same file has those, and more.
 */
export const RESERVED = new Set<string>([
  ...ADDRESSES,
  "admin",
  "api",
  "auth",
  "bridge",
  "d",
  "documents",
  "new",
  "s",
  "scratch",
  "setup",
  "tokens",
]);

/** A new document's row. Its slug starts from `slug` (else its title), with -2, -3... if that's taken; `slugSet` fixes it there. */
export interface NewDoc {
  id: string;
  owner: string;
  title: string;
  slug?: string;
  titleSet?: boolean;
  slugSet?: boolean;
  created: number;
  modified?: number | null;
  expires?: number | null;
  scratch?: boolean;
  /** A role for everyone on this server, from the start (local development's documents on disk). */
  everyone?: Grant;
  /** How many pages it starts with; left for its object to count as it opens, if not given. */
  pages?: number;
  /** The built-in starter template id this document was created or cloned from; null when unknown/custom. */
  starterTemplate?: string | null;
  /** Its page's own icon, as it starts (DocRow.icon). */
  icon?: string | null;
}

/** Where a request's document is: enough to reach its host (named by its id) and decide who may. None of it ever changes. */
export interface Route {
  id: string;
  owner: string;
}

/** The shape of an owner (a GitHub login) and of a document's id (8 lowercase letters and digits). */
export const OWNER = /^[A-Za-z0-9-]{1,39}$/,
  ID = /^[a-z0-9]{8}$/;
/** Whether a segment could be an id. */
export const idShaped = (s: string) => ID.test(s);
export const ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
/** A new document's id: 8 characters of ALPHABET. */
export const newDocId = () => randomString(8, ALPHABET);

/** A document's row as the database has it. */
export interface Row {
  id: string;
  owner: string;
  slug: string;
  title: string;
  title_set: number;
  slug_set: number;
  created: number;
  modified: number | null;
  expires: number | null;
  scratch?: number;
  pages?: number | null;
  editors_share?: number;
  starter_template?: string | null;
  icon?: string | null;
}
export const fromRow = (r: Row): DocRow => ({
  id: r.id,
  owner: r.owner,
  slug: r.slug,
  title: r.title,
  titleSet: !!r.title_set,
  slugSet: !!r.slug_set,
  created: Number(r.created),
  modified: r.modified == null ? null : Number(r.modified),
  expires: r.expires == null ? null : Number(r.expires),
  scratch: !!r.scratch,
  pages: r.pages == null ? null : Number(r.pages),
  editorsShare: r.editors_share != 0,
  starterTemplate: r.starter_template ?? null,
  icon: r.icon ?? null,
});

export const TITLE_MAX = 200;
/** A title as it is kept: one line, cut to TITLE_MAX (`max`: a folder's name), and without the half of an emoji that the cut went through. */
export const clip = (s: string, max = TITLE_MAX) =>
  s
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max)
    .replace(/\p{Cs}/gu, "");
