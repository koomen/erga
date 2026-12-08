// Tracks open document rooms per person/grant in PersonAgent SQLite so revocation immediately evicts live room sockets.

import type { ChatSql } from "../chat-store.ts";

export class OpenRooms {
  constructor(private sql: ChatSql) {
    sql.exec(
      "CREATE TABLE IF NOT EXISTS open_rooms (login TEXT NOT NULL, doc_id TEXT NOT NULL, grant_id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (login, doc_id, grant_id))"
    );
  }

  track(login: string, docId: string, grantId: string | null): void {
    this.sql.exec(
      "INSERT OR REPLACE INTO open_rooms (login, doc_id, grant_id, at) VALUES (?, ?, ?, ?)",
      login.toLowerCase(),
      docId,
      grantId ?? "",
      Date.now()
    );
  }

  untrack(login: string, docId: string, grantId: string | null): void {
    this.sql.exec("DELETE FROM open_rooms WHERE login = ? AND doc_id = ? AND grant_id = ?", login.toLowerCase(), docId, grantId ?? "");
  }

  list(login: string, grantId?: string): string[] {
    const who = login.toLowerCase();
    const rows =
      grantId == null
        ? this.sql.exec<{ doc_id: string }>("SELECT DISTINCT doc_id FROM open_rooms WHERE login = ?", who)
        : this.sql.exec<{ doc_id: string }>("SELECT DISTINCT doc_id FROM open_rooms WHERE login = ? AND grant_id = ?", who, grantId);
    return rows.map((r) => r.doc_id);
  }

  clear(login: string, docIds: readonly string[], grantId?: string): void {
    if (!docIds.length) return;
    const who = login.toLowerCase();
    this.sql.transaction(() => {
      for (const docId of docIds) {
        if (grantId == null) this.sql.exec("DELETE FROM open_rooms WHERE login = ? AND doc_id = ?", who, docId);
        else this.sql.exec("DELETE FROM open_rooms WHERE login = ? AND doc_id = ? AND grant_id = ?", who, docId, grantId);
      }
    });
  }
}
