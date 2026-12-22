// A document's comments, in its Durable Object's SQLite: threads, each on a page and an anchor, and their comments.
// Never in the page's HTML or the room. Only the server writes rows (server/operations/comments.ts), and it sets who
// wrote each one: `by`, the person, and `via`, how, when an agent acted for them (shared/attribution.ts).
//
// A thread's page is a file, kept by the file's id (document/model/content.ts; the column `page`), never by its path:
// a page that is renamed or moved keeps its threads, and a new page at a path that another one left gets none of
// them. A caller names a page by its path, and an answer names it by its path now: `FileNames`, from the room, says
// which file that is. A thread whose file is gone is in no list; its rows stay. (A thread from before files had ids
// has its page's path there, which is that file's id.)
//
// An anchor is { start, end, quote }: start and end are Yjs relative positions (base64 in JSON, BLOBs here), the quote
// is the text selected. They are kept as given: what they name in the room is the anchors' code's.
//
// A thread is open, resolved (it disappears; reopen brings it back) or hidden (its text was deleted). Its rows stay.
//
// A suggestion is a thread with a replacement for its quote (`replace`, in a table of its own): words, which change
// nothing here. Someone who edits takes it in their own tab, as an edit of theirs (page-runtime/room/comments.ts).
//
// A comment's pictures are blobs (document/store/blobs.ts: the server stored their bytes before it asked): here, each
// one's sha-256, type and size, in their comment's order (`comment_images`). Only a picture of a comment that is here
// is this document's to show (op image: server/operations/comments.ts, commentImage); a deleted comment's go with it.
// A Durable Object's deleteAll drops these tables too, so each call makes them again if they're gone.

import { commentHandles } from "../../shared/comment-tags.ts";
import type * as Y from "yjs";
import { base64, fromBase64, randomToken } from "../../shared/bytes.ts";
import { anchorOfQuote, anchorToJSON } from "../../contracts/page/anchors.ts";
import { idAt, pathOf, type DocSet } from "../model/content.ts";

/** Which file a path names now, and where a file is now, as the room has them. */
export interface FileNames {
  idAt(path: string): string | undefined;
  pathOf(id: string): string | undefined;
}
/** A doc's files' names (the room's doc); with no doc, no file has one. */
export const fileNames = (doc: DocSet | null): FileNames => ({
  idAt: (path) => (doc ? idAt(doc, path) : undefined),
  pathOf: (id) => (doc ? pathOf(doc, id) : undefined),
});

/** A Durable Object's SQLite, as the tables need it (bun:sqlite stands in for the tests). */
export interface CommentSql {
  exec<T = Record<string, unknown>>(query: string, ...params: (string | number | null | ArrayBuffer)[]): T[];
  /** Runs `f` as one transaction: all of it, or none. */
  transaction<T>(f: () => T): T;
}

export interface Anchor {
  start: string;
  end: string;
  quote: string;
}

/** A picture of a comment: its bytes' sha-256 (`id`), their type and size. */
export interface Picture {
  id: string;
  type: string;
  size: number;
}

export interface Comment {
  id: string;
  by: string;
  via?: string;
  text: string;
  /** Its pictures, in their order (none: no key). */
  images?: Picture[];
  at: string;
  edited_at?: string;
  /** Only in the creator's copy of a reply they have yet to view. */
  unread?: true;
}

export interface Thread {
  id: string;
  /** Its page's path now ("": the page is gone). */
  page: string;
  quote: string;
  anchor: Anchor | null;
  state: "open" | "resolved" | "hidden";
  created_at: string;
  created_by: string;
  resolved_at?: string;
  resolved_by?: string;
  /** A suggestion: what would take the quote's place. */
  replace?: string;
  comments: Comment[];
}

/** Only the server can choose a recipient. A blank destination keeps Erga's normal routing. */
interface Recipient {
  target?: string;
}
/** Who acts: their login, and how (an agent's `via`). */
export interface Author extends Recipient {
  by: string;
  via?: string | null;
}

/** What a caller asks of the tables. The caller checked the person may comment; `own` limits a change to their own thread. */
export type CommentCall =
  | { op: "list"; page?: string | null; all?: boolean; by?: string }
  | { op: "seen"; thread: string; replies: string[]; by: string }
  | ({
      op: "add";
      page: string;
      anchor: Anchor | null;
      text: string;
      quote?: string;
      about?: string;
      replace?: string;
      images?: Picture[];
    } & Author)
  | ({ op: "reply"; thread: string; answerTo?: string; text: string; images?: Picture[] } & Author)
  /** A picture of a comment here, by its sha-256: its type and size, or null. */
  | { op: "image"; id: string }
  | { op: "resolve"; thread: string; by: string; own: boolean }
  | { op: "reopen"; thread: string; by: string; own: boolean }
  | ({ op: "edit"; comment: string; text: string; by: string; triggers?: string[] } & Recipient)
  | { op: "delete"; comment: string; by: string };

export type CommentAnswer =
  | { ok: true; threads: Thread[] }
  | { ok: true; thread: Thread | null; service?: string | null }
  /** An edit alone returns the text it replaced, read in the same transaction as the write. */
  | { ok: true; thread: Thread | null; before: string; service?: string | null }
  | { ok: true; image: Picture | null }
  | { ok: false; status: number; error: string };

interface ThreadRow {
  id: string;
  /** Its page's file id. */
  page: string;
  anchor_start: ArrayBuffer | Uint8Array | null;
  anchor_end: ArrayBuffer | Uint8Array | null;
  quote: string;
  hidden: number;
  resolved_at: number | null;
  resolved_by: string | null;
  created_at: number;
  created_by: string;
}
interface CommentRow {
  id: string;
  thread_id: string;
  by: string;
  via: string | null;
  text: string;
  at: number;
  edited_at: number | null;
}

const iso = (t: number) => new Date(t).toISOString();
const no = (status: number, error: string): CommentAnswer => ({ ok: false, status, error });
const bytes = (v: ArrayBuffer | Uint8Array) => (v instanceof Uint8Array ? v : new Uint8Array(v));
/** Bytes as SQLite takes a BLOB (a Durable Object's takes an ArrayBuffer). */
const blob = (s: string): ArrayBuffer => fromBase64(s).buffer;

/**
 * An add that names its text by a quote (an agent's: it has no positions), with the anchor the page's text gives it;
 * else why not, for the caller. `text`: the page's text in the room, null if there's no such page.
 */
export function placeQuote(call: CommentCall, text: Y.Text | null): CommentCall | CommentAnswer {
  if (call.op != "add" || call.quote == null) return call;
  if (!text) return no(404, `There's no page "${call.page}" in this document.`);
  const a = anchorOfQuote(text, call.quote);
  if ("error" in a) return no(a.error.startsWith("isn't") ? 404 : 409, `The quote "${call.quote.slice(0, 80)}" ${a.error}.`);
  const { quote: _, ...rest } = call;
  return { ...rest, anchor: anchorToJSON(a) };
}

export class CommentTables {
  constructor(private sql: CommentSql) {}

  run(call: CommentCall, files: FileNames, now = Date.now()): CommentAnswer {
    this.tables();
    return this.sql.transaction(() => this.step(call, files, now));
  }

  /**
   * Each thread's positions where `move` puts them (a migration's: document/store/storage.ts), by its page's id;
   * a position that `move` gives null for stays. In one transaction.
   */
  reanchor(move: (id: string, pos: Uint8Array) => Uint8Array | null): void {
    this.tables();
    this.sql.transaction(() => {
      const rows = this.sql.exec<{ id: string; page: string; anchor_start: ArrayBuffer; anchor_end: ArrayBuffer }>(
        "SELECT id, page, anchor_start, anchor_end FROM comment_threads WHERE anchor_start IS NOT NULL AND anchor_end IS NOT NULL ORDER BY page"
      );
      for (const r of rows) {
        const start = move(r.page, new Uint8Array(r.anchor_start)),
          end = move(r.page, new Uint8Array(r.anchor_end));
        if (start && end)
          this.sql.exec(
            "UPDATE comment_threads SET anchor_start = ?, anchor_end = ? WHERE id = ?",
            start.slice().buffer,
            end.slice().buffer,
            r.id
          );
      }
    });
  }

  private tables(): void {
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS comment_threads (id TEXT PRIMARY KEY, page TEXT NOT NULL, anchor_start BLOB, anchor_end BLOB, quote TEXT NOT NULL, hidden INTEGER NOT NULL DEFAULT 0, resolved_at INTEGER, resolved_by TEXT, created_at INTEGER NOT NULL, created_by TEXT NOT NULL)"
    );
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS comments (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, by TEXT NOT NULL, via TEXT, text TEXT NOT NULL, at INTEGER NOT NULL, edited_at INTEGER)"
    );
    this.sql.exec("CREATE TABLE IF NOT EXISTS comment_requests (comment_id TEXT PRIMARY KEY, destination TEXT NOT NULL, answer_id TEXT)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS comment_unread (comment_id TEXT PRIMARY KEY)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS comments_thread ON comments (thread_id, at)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS comment_suggestions (thread_id TEXT PRIMARY KEY, text TEXT NOT NULL)");
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS comment_images (comment_id TEXT NOT NULL, n INTEGER NOT NULL, hash TEXT NOT NULL, type TEXT NOT NULL, size INTEGER NOT NULL, PRIMARY KEY (comment_id, n))"
    );
    this.sql.exec("CREATE INDEX IF NOT EXISTS comment_images_hash ON comment_images (hash)");
  }

  private step(call: CommentCall, files: FileNames, now: number): CommentAnswer {
    const thread = (id: string) => {
      const r = this.row(id);
      return r ? this.threadOf(r, files, "by" in call ? call.by : undefined) : null;
    };
    switch (call.op) {
      case "list": {
        const file = call.page != null ? files.idAt(call.page) : null;
        if (file === undefined) return { ok: true, threads: [] };
        const rows = this.sql.exec<ThreadRow>(
          `SELECT * FROM comment_threads WHERE (?1 IS NULL OR page = ?1)${call.all ? "" : " AND resolved_at IS NULL AND hidden = 0"} ORDER BY created_at, rowid`,
          file
        );
        return { ok: true, threads: rows.map((r) => this.threadOf(r, files, call.by)).filter((t) => t.page) };
      }
      case "add": {
        const file = files.idAt(call.page);
        if (file == null) return no(404, `There's no page "${call.page}" in this document.`);
        let start: ArrayBuffer | null = null;
        let end: ArrayBuffer | null = null;
        if (call.anchor) {
          try {
            start = blob(call.anchor.start);
            end = blob(call.anchor.end);
          } catch {
            return no(400, "anchor's start and end are base64 (Y.encodeRelativePosition).");
          }
        }
        const id = `t${randomToken(6)}`;
        this.sql.exec(
          "INSERT INTO comment_threads (id, page, anchor_start, anchor_end, quote, hidden, created_at, created_by) VALUES (?, ?, ?, ?, ?, 0, ?, ?)",
          id,
          file,
          start,
          end,
          call.anchor?.quote ?? call.about ?? "",
          now,
          call.by
        );
        if (call.replace != null) this.sql.exec("INSERT INTO comment_suggestions (thread_id, text) VALUES (?, ?)", id, call.replace);
        const first = this.insert(id, call, call.text, now, call.images);
        return { ok: true, thread: thread(id), ...this.recipient(call, first, id) };
      }
      case "reply": {
        const t = this.row(call.thread);
        if (!t) return no(404, `There's no thread "${call.thread}".`);
        const id = this.insert(call.thread, call, call.text, now, call.images);
        if (call.via && call.answerTo)
          this.sql.exec(
            "UPDATE comment_requests SET answer_id=? WHERE comment_id=? AND comment_id IN (SELECT id FROM comments WHERE thread_id=? AND by=?)",
            id,
            call.answerTo,
            call.thread,
            call.by
          );
        if (call.by != t.created_by || call.via) this.sql.exec("INSERT INTO comment_unread VALUES (?)", id);
        return { ok: true, thread: thread(call.thread), ...this.recipient(call, id, call.thread) };
      }
      case "seen": {
        const t = this.row(call.thread);
        if (!t) return no(404, `There's no thread "${call.thread}".`);
        if (call.by != t.created_by) return no(403, "Only the thread creator can mark replies seen.");
        for (const id of call.replies)
          this.sql.exec("DELETE FROM comment_unread WHERE comment_id = (SELECT id FROM comments WHERE id = ? AND thread_id = ?)", id, t.id);
        return { ok: true, thread: thread(t.id) };
      }
      case "resolve":
      case "reopen": {
        const t = this.row(call.thread);
        if (!t) return no(404, `There's no thread "${call.thread}".`);
        if (call.own && t.created_by != call.by) return no(403, `You can ${call.op} only your own threads.`);
        if (call.op == "resolve")
          this.sql.exec(
            "UPDATE comment_threads SET resolved_at = ?, resolved_by = ? WHERE id = ? AND resolved_at IS NULL",
            now,
            call.by,
            t.id
          );
        else this.sql.exec("UPDATE comment_threads SET resolved_at = NULL, resolved_by = NULL WHERE id = ?", t.id);
        return { ok: true, thread: thread(t.id) };
      }
      case "edit":
      case "delete": {
        const c = this.sql.exec<CommentRow>("SELECT * FROM comments WHERE id = ?", call.comment)[0];
        if (!c) return no(404, `There's no comment "${call.comment}".`);
        if (c.by != call.by) return no(403, `You can ${call.op} only your own comments.`);
        if (call.op == "edit") {
          const prior = call.triggers && commentHandles(c.text);
          const already = call.triggers?.some((name) => prior?.has(name));
          this.sql.exec("UPDATE comments SET text = ?, edited_at = ? WHERE id = ?", call.text, now, c.id);
          return {
            ok: true,
            thread: thread(c.thread_id),
            before: c.text,
            ...(!c.via && !already ? this.recipient(call, c.id, c.thread_id) : {}),
          };
        }
        this.sql.exec("DELETE FROM comment_unread WHERE comment_id = ?", c.id);
        this.sql.exec("DELETE FROM comment_requests WHERE comment_id = ?", c.id);
        this.sql.exec("DELETE FROM comments WHERE id = ?", c.id);
        this.sql.exec("DELETE FROM comment_images WHERE comment_id = ?", c.id);
        // A thread with no comments left goes with its last one.
        const left = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM comments WHERE thread_id = ?", c.thread_id)[0].n;
        if (!left) {
          this.sql.exec("DELETE FROM comment_threads WHERE id = ?", c.thread_id);
          this.sql.exec("DELETE FROM comment_suggestions WHERE thread_id = ?", c.thread_id);
        }
        return { ok: true, thread: thread(c.thread_id) };
      }
      case "image": {
        const p = this.sql.exec<{ type: string; size: number }>(
          "SELECT i.type, i.size FROM comment_images i JOIN comments c ON c.id = i.comment_id WHERE i.hash = ? LIMIT 1",
          call.id
        )[0];
        return { ok: true, image: p ? { id: call.id, type: p.type, size: p.size } : null };
      }
    }
  }

  /** A tag asks once. Follow only an answer to this author's request, even on a busy thread. */
  private recipient(call: Extract<CommentCall, { op: "add" | "reply" | "edit" }>, id: string, thread: string): { service?: string | null } {
    if ("via" in call && call.via) return {};
    if (call.target !== undefined) {
      const saved = this.sql.exec<{ destination: string }>("SELECT destination FROM comment_requests WHERE comment_id = ?", id);
      if (saved.length) return { service: null };
      this.sql.exec("INSERT INTO comment_requests (comment_id,destination) VALUES (?, ?)", id, call.target);
      return call.target ? { service: call.target } : {};
    }
    if (call.op !== "reply") return {};
    const last = this.sql.exec<{ destination: string; answered: number }>(
      `SELECT r.destination,
      EXISTS(SELECT 1 FROM comments a WHERE a.id=r.answer_id) AS answered
      FROM comment_requests r JOIN comments c ON r.comment_id=c.id WHERE c.thread_id=? AND c.by=? ORDER BY r.rowid DESC LIMIT 1`,
      thread,
      call.by
    )[0];
    return last?.destination ? { service: last.answered ? last.destination : null } : {};
  }

  private insert(thread: string, who: Author, text: string, now: number, images: Picture[] = []): string {
    const id = `c${randomToken(6)}`;
    this.sql.exec(
      "INSERT INTO comments (id, thread_id, by, via, text, at) VALUES (?, ?, ?, ?, ?, ?)",
      id,
      thread,
      who.by,
      who.via ?? null,
      text,
      now
    );
    images.forEach((p, n) =>
      this.sql.exec("INSERT INTO comment_images (comment_id, n, hash, type, size) VALUES (?, ?, ?, ?, ?)", id, n, p.id, p.type, p.size)
    );
    return id;
  }

  private row(id: string): ThreadRow | undefined {
    return this.sql.exec<ThreadRow>("SELECT * FROM comment_threads WHERE id = ?", id)[0];
  }

  private threadOf(r: ThreadRow, files: FileNames, reader: string | undefined): Thread {
    const comments = this.sql.exec<CommentRow & { unread: number }>(
      "SELECT *, EXISTS (SELECT 1 FROM comment_unread WHERE comment_id = comments.id) AS unread FROM comments WHERE thread_id = ? ORDER BY at, rowid",
      r.id
    );
    const suggested = this.sql.exec<{ text: string }>("SELECT text FROM comment_suggestions WHERE thread_id = ?", r.id)[0];
    return {
      id: r.id,
      page: files.pathOf(r.page) ?? "",
      quote: r.quote,
      anchor:
        r.anchor_start && r.anchor_end ? { start: base64(bytes(r.anchor_start)), end: base64(bytes(r.anchor_end)), quote: r.quote } : null,
      state: r.resolved_at != null ? "resolved" : r.hidden ? "hidden" : "open",
      created_at: iso(r.created_at),
      created_by: r.created_by,
      ...(r.resolved_at != null ? { resolved_at: iso(r.resolved_at), resolved_by: r.resolved_by ?? "" } : {}),
      ...(suggested ? { replace: suggested.text } : {}),
      comments: comments.map((c) => {
        const images = this.sql.exec<{ hash: string; type: string; size: number }>(
          "SELECT hash, type, size FROM comment_images WHERE comment_id = ? ORDER BY n",
          c.id
        );
        return {
          id: c.id,
          by: c.by,
          ...(reader == r.created_by && c.unread ? { unread: true as const } : {}),
          ...(c.via ? { via: c.via } : {}),
          text: c.text,
          ...(images.length ? { images: images.map((p) => ({ id: p.hash, type: p.type, size: p.size })) } : {}),
          at: iso(c.at),
          ...(c.edited_at != null ? { edited_at: iso(c.edited_at) } : {}),
        };
      }),
    };
  }
}
