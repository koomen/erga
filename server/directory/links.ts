// A document's share link (server/migrations/0008_share_links.sql): /s/#<token>, 256 random bits that name neither
// its owner nor its title. Whoever opens it signed in holds the link from then, and with it the role of the document's
// permission under LINK, at the document's own address (Directory.decide), until its owner resets the link or turns it
// off, or an admin turns sharing by link off (Directory: the setting public_sharing). The token is kept as its
// SHA-256, which finds the document, and sealed under the server's key, which shows the owner the link again.
//
// Trap: a token goes in no path, query, log or error: a page sends it in a request's body (client/inline/open-link.ts).

import { randomToken, sha256Hex } from "../../shared/bytes.ts";
import { KeyBox } from "./api-keys.ts";
import { LINK, type Sql, type Statement } from "./model.ts";
import { NotAllowed } from "./users.ts";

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
  async make(id: string, fresh: boolean): Promise<void> {
    if (!this.box)
      throw new NotAllowed({ message: "This server has no SECRETS_KEY to keep a share link with: bun deploy/setup.ts makes it." });
    if (!fresh && (await this.sql.all("SELECT 1 FROM share_links WHERE doc_id = ?1", id)).length) return;
    const token = randomToken();
    const { iv, data } = await this.box.seal(id, token);
    await this.sql.batch([
      ...this.gone(id),
      ["INSERT INTO share_links (doc_id, hash, iv, data) VALUES (?1, ?2, ?3, ?4)", id, await sha256Hex(token), iv, data],
    ]);
  }

  /** The statements that take document `id`'s link away, and from its holders what it gave them. */
  gone(id: string): Statement[] {
    return [
      ["DELETE FROM link_visits WHERE doc_id = ?1", id],
      ["DELETE FROM share_links WHERE doc_id = ?1", id],
    ];
  }

  /** Every link goes, with its permission: the documents that had one. */
  async allGone(): Promise<string[]> {
    const had = await this.sql.all<{ doc_id: string }>("SELECT doc_id FROM share_links");
    await this.sql.batch([["DELETE FROM permissions WHERE login = ?1", LINK], ["DELETE FROM link_visits"], ["DELETE FROM share_links"]]);
    return had.map((r) => r.doc_id);
  }

  /** Document `id`'s token, for its owner's Share dialog (null: no link, or one sealed under another key). */
  async token(id: string): Promise<string | null> {
    const [r] = await this.sql.all<{ iv: string; data: string }>("SELECT iv, data FROM share_links WHERE doc_id = ?1", id);
    return r && this.box ? this.box.open(id, r) : null;
  }

  /**
   * `login` opens the link `token`, and holds it from now: the document, and whether they held it already. Null: no
   * such link (never made, reset, or turned off). The visit is written only while the link is there, in one statement:
   * a reset at the same moment leaves no holder of the old link on the new one.
   */
  async open(token: string, login: string): Promise<{ id: string; held: boolean } | null> {
    const hash = await sha256Hex(token);
    const who = login.toLowerCase();
    const [r] = await this.sql.all<{ doc_id: string; held: number }>(
      `SELECT l.doc_id, (SELECT COUNT(*) FROM link_visits v WHERE v.doc_id = l.doc_id AND v.login = ?2) AS held
       FROM share_links l WHERE l.hash = ?1`,
      hash,
      who
    );
    if (!r) return null;
    await this.sql.run(
      "INSERT OR IGNORE INTO link_visits (doc_id, login, opened) SELECT doc_id, ?2, ?3 FROM share_links WHERE hash = ?1",
      hash,
      who,
      Date.now()
    );
    return { id: r.doc_id, held: Number(r.held) > 0 };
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
