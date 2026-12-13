// A document's share link (server/migrations/0008_share_links.sql): /s/#<token>, 256 random bits that name neither
// its owner nor its title. Whoever opens it signed in holds the link from then, and with it the role of the document's
// permission under LINK, at the document's own address (Directory.decide), until its owner resets the link or turns it
// off, or an admin turns sharing by link off (Directory: the setting public_sharing). The token is kept as its
// SHA-256, which finds the document, and sealed under the server's key, which shows the owner the link again.
// Someone who isn't signed in holds nothing here: their browser keeps which link it opened (LinkHeld, in a cookie:
// server/documents/link-reader.ts), and `live` says whether that is the document's link now.
//
// Trap: a token goes in no path, query, log or error: a page sends it in a request's body (client/inline/open-link.ts).

import * as Effect from "effect/Effect";
import { randomToken, sha256Hex } from "../../shared/bytes.ts";
import { KeyBox } from "./api-keys.ts";
import type { Role } from "../../document/model/access.ts";
import { ANYONE, LINK, type Sql, type Statement } from "./model.ts";
import { NotAllowed } from "./users.ts";

/**
 * What a document's name is, if it is under /s, the share links' address (no account and no document has it:
 * RESERVED): the token of a link of this server (`origin`), with or without a query before its "#"; "" for anything
 * else there, which names no link: another server's, a token in the path, another case. Null: not under /s.
 */
export function linkToken(ref: string, origin?: string): string | null {
  const m = /^(?:(?:https?:)?\/\/([^/?#]+))?(\/s(?:\/[^?#]*)?)(?:\?[^#]*)?(?:#(.*))?$/i.exec(ref.trim());
  if (!m) return null;
  const [, host, path, token = ""] = m;
  if (host && origin && host.toLowerCase() != new URL(origin).host) return "";
  return path == "/s" || path == "/s/" ? token : "";
}

/** A link someone opened: its document and the link's SHA-256 (no token). A reset or a link turned off makes it stale. */
export interface LinkHeld {
  readonly doc: string;
  readonly hash: string;
}

export class Links {
  private box: KeyBox | null;

  /** `secret`: the deploy-time secret the tokens are sealed with (none: this server can't keep a link). */
  constructor(
    private sql: Sql,
    secret?: string | null
  ) {
    this.box = secret ? new KeyBox(secret, "erga-share-links") : null;
  }

  /** Document `id` has a link: the one it had, or with `fresh` a new one in its place, which nobody holds. */
  make(id: string, fresh: boolean): Effect.Effect<void, NotAllowed> {
    return Effect.gen({ self: this }, function* () {
      const box = this.box;
      if (!box)
        return yield* new NotAllowed({
          message: "This server has no SECRETS_KEY to keep a share link with: bun deploy/setup.ts makes it.",
        });
      if (!fresh && (yield* Effect.promise(() => this.has(id)))) return;
      const token = randomToken();
      const { iv, data } = yield* Effect.promise(() => box.seal(id, token));
      yield* Effect.promise(async () =>
        this.sql.batch([
          ...this.gone(id),
          ["INSERT INTO share_links (doc_id, hash, iv, data) VALUES (?1, ?2, ?3, ?4)", id, await sha256Hex(token), iv, data],
        ])
      );
    });
  }

  /**
   * The statements that take away what document `id`'s share under `login` left besides its permission: the link
   * (LINK, also the default) and who holds it; who opened it by the share with everyone (ANYONE); for a person, none.
   */
  gone(id: string, login = LINK): Statement[] {
    return login == LINK
      ? [
          ["DELETE FROM link_visits WHERE doc_id = ?1", id],
          ["DELETE FROM share_links WHERE doc_id = ?1", id],
        ]
      : login == ANYONE
        ? [["DELETE FROM everyone_visits WHERE doc_id = ?1", id]]
        : [];
  }

  /**
   * `login` opened document `id`, signed in: where it is shared with everyone on the server, it is on their list from
   * now, while that share stands (lists.ts), also once a share of their own is taken away.
   */
  async seen(id: string, login: string): Promise<void> {
    await this.sql.run(
      `INSERT OR IGNORE INTO everyone_visits (doc_id, login, opened)
       SELECT ?1, ?2, ?3 WHERE EXISTS (SELECT 1 FROM permissions WHERE doc_id = ?1 AND login = '${ANYONE}')`,
      id,
      login.toLowerCase(),
      Date.now()
    );
  }

  /**
   * The statements with which every link goes: they run in the one batch that writes the setting public_sharing, on
   * as well as off (Directory), so no failure leaves a link from before a switch, and none waits out an off.
   */
  noneLeft(): Statement[] {
    return [["DELETE FROM link_visits"], ["DELETE FROM share_links"]];
  }

  /** After noneLeft: the permission of each link that is gone goes too (it gave nothing). The documents that had one. */
  async unshared(): Promise<string[]> {
    const gone = "login = ?1 AND doc_id NOT IN (SELECT doc_id FROM share_links)";
    const had = await this.sql.all<{ doc_id: string }>(`SELECT doc_id FROM permissions WHERE ${gone}`, LINK);
    await this.sql.run(`DELETE FROM permissions WHERE ${gone}`, LINK);
    return had.map((r) => r.doc_id);
  }

  /** Document `id`'s token, for its owner's Share dialog (null: no link, or one sealed under another key). */
  async token(id: string): Promise<string | null> {
    const [r] = await this.sql.all<{ iv: string; data: string }>("SELECT iv, data FROM share_links WHERE doc_id = ?1", id);
    return r && this.box ? this.box.open(id, r) : null;
  }

  /** The link `token` opens, if it is some document's link now. No visit is written: whoever asks holds nothing. */
  async find(token: string): Promise<LinkHeld | null> {
    const hash = await sha256Hex(token);
    const [r] = await this.sql.all<{ doc_id: string }>("SELECT doc_id FROM share_links WHERE hash = ?1", hash);
    return r ? { doc: r.doc_id, hash } : null;
  }

  /** The role that `held` gives whoever holds it, if it is its document's link now (the permission under LINK); else null. */
  async live(held: LinkHeld): Promise<Role | null> {
    const [r] = await this.sql.all<{ role: Role }>(
      `SELECT p.role FROM share_links l JOIN permissions p ON p.doc_id = l.doc_id AND p.login = ?3
       WHERE l.doc_id = ?1 AND l.hash = ?2`,
      held.doc,
      held.hash,
      LINK
    );
    return r?.role ?? null;
  }

  /**
   * `login` opens a link (its token, or the link a browser opened signed out), and holds it from now: the document,
   * and whether they held it already. Null: no such link (never made, reset, or turned off). The visit is written
   * only while the link is there, in one statement: a reset at the same moment leaves no holder of the old link on the
   * new one.
   */
  async open(link: string | LinkHeld, login: string): Promise<{ id: string; held: boolean } | null> {
    const hash = typeof link == "string" ? await sha256Hex(link) : link.hash;
    const who = login.toLowerCase();
    const [r] = await this.sql.all<{ doc_id: string; held: number }>(
      `SELECT l.doc_id, (SELECT COUNT(*) FROM link_visits v WHERE v.doc_id = l.doc_id AND v.login = ?2) AS held
       FROM share_links l WHERE l.hash = ?1`,
      hash,
      who
    );
    if (!r || (typeof link != "string" && r.doc_id != link.doc)) return null;
    await this.sql.run(
      "INSERT OR IGNORE INTO link_visits (doc_id, login, opened) SELECT doc_id, ?2, ?3 FROM share_links WHERE hash = ?1",
      hash,
      who,
      Date.now()
    );
    return { id: r.doc_id, held: Number(r.held) > 0 };
  }

  /** Whether document `id` has a link now. */
  async has(id: string): Promise<boolean> {
    return (await this.sql.all("SELECT 1 FROM share_links WHERE doc_id = ?1", id)).length > 0;
  }

  /** Whether `login` holds document `id`'s link: they opened the one that is there now. */
  async holds(id: string, login: string): Promise<boolean> {
    return (await this.sql.all("SELECT 1 FROM link_visits WHERE doc_id = ?1 AND login = ?2", id, login.toLowerCase())).length > 0;
  }

  /** How many documents have a share link now (what the switch off would delete). */
  async count(): Promise<number> {
    return (await this.sql.all("SELECT doc_id FROM share_links")).length;
  }

  /** Who holds document `id`'s link. */
  async holders(id: string): Promise<string[]> {
    return (await this.sql.all<{ login: string }>("SELECT login FROM link_visits WHERE doc_id = ?1 ORDER BY login", id)).map(
      (r) => r.login
    );
  }
}
