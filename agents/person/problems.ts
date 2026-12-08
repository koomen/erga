// Routes and queues attributed page problems inside PersonAgent (one DO per user):
// live bridges bound to the document receive `{ type: "problem" }` directly over /api/agent/bridge;
// otherwise problems queue in SQLite (`pending_problems`) for the grant's next MCP / API tool call.

import type { ToBridge } from "../../contracts/bridge/protocol.ts";
import type { DeliveredProblem, PendingProblem } from "../../shared/problem-hold.ts";
import type { ChatSql } from "../chat-store.ts";
import { activeBridge, type BridgeState } from "./bridge.ts";

const PROBLEM_TTL_MS = 60 * 60_000;
const MAX_PENDING_PER_GRANT = 20;

interface ProblemRow {
  doc_id: string;
  doc_address: string | null;
  path: string;
  line: number;
  col: number | null;
  message: string;
  source: string;
  saved_at: number;
}

export class PersonProblems {
  private notifiedBridges = new Set<string>();

  constructor(private sql: ChatSql) {
    sql.exec(
      "CREATE TABLE IF NOT EXISTS pending_problems (login TEXT NOT NULL, grant_id TEXT NOT NULL, doc_id TEXT NOT NULL, doc_address TEXT, path TEXT NOT NULL, line INTEGER NOT NULL, col INTEGER, message TEXT NOT NULL, source TEXT NOT NULL, saved_at INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (login, grant_id, doc_id, path, line, message))"
    );
  }

  /** Delivers a problem to matching live bridge session(s) bound to `problem.docId`, else queues for MCP/API. */
  report(
    login: string,
    problem: DeliveredProblem,
    bState: BridgeState,
    sendBridge: (login: string, bridgeId: string, msg: ToBridge) => boolean
  ): { deliveredToBridge: boolean } {
    const who = login.toLowerCase();
    const msg: ToBridge = {
      type: "problem",
      doc: problem.docId,
      ...(problem.docAddress !== undefined ? { docAddress: problem.docAddress } : {}),
      path: problem.path,
      line: problem.line,
      ...(problem.column != null ? { column: problem.column } : {}),
      message: problem.message,
      source: problem.source,
      savedAt: problem.savedAt,
    };

    const matching = bState.bridges.filter(
      (b) => b.grantId == problem.grant && (b.docs.includes(problem.docId) || b.onlyDoc == problem.docId)
    );
    const active = activeBridge(bState, problem.docId);
    const targets = active && matching.some((b) => b.id == active.id) ? [active] : matching;
    let delivered = false;
    for (const b of targets) {
      if (sendBridge(who, b.id, msg)) {
        delivered = true;
        this.notifiedBridges.add(`${who}\n${b.id}\n${problem.docId}`);
      }
    }
    if (delivered) return { deliveredToBridge: true };

    const now = Date.now();
    this.sql.transaction(() => {
      this.sql.exec("DELETE FROM pending_problems WHERE created_at < ?", now - PROBLEM_TTL_MS);
      this.sql.exec(
        "INSERT OR REPLACE INTO pending_problems (login, grant_id, doc_id, doc_address, path, line, col, message, source, saved_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        who,
        problem.grant,
        problem.docId,
        problem.docAddress ?? null,
        problem.path,
        problem.line,
        problem.column ?? null,
        problem.message,
        problem.source,
        problem.savedAt,
        now
      );
      // Keep only the newest MAX_PENDING_PER_GRANT entries per grant.
      this.sql.exec(
        "DELETE FROM pending_problems WHERE login = ? AND grant_id = ? AND rowid NOT IN (SELECT rowid FROM pending_problems WHERE login = ? AND grant_id = ? ORDER BY created_at DESC LIMIT ?)",
        who,
        problem.grant,
        who,
        problem.grant,
        MAX_PENDING_PER_GRANT
      );
    });
    return { deliveredToBridge: false };
  }

  /** Removes queued problems for `paths` on `docId` and tells matching connected bridges to clear them. */
  clear(
    login: string,
    docId: string,
    paths: readonly string[],
    grantId: string | undefined,
    bState: BridgeState,
    sendBridge: (login: string, bridgeId: string, msg: ToBridge) => boolean
  ): void {
    if (!paths.length) return;
    const who = login.toLowerCase();
    this.sql.transaction(() => {
      for (const path of paths) {
        if (grantId) {
          this.sql.exec(
            "DELETE FROM pending_problems WHERE login = ? AND grant_id = ? AND doc_id = ? AND path = ?",
            who,
            grantId,
            docId,
            path
          );
        } else {
          this.sql.exec("DELETE FROM pending_problems WHERE login = ? AND doc_id = ? AND path = ?", who, docId, path);
        }
      }
    });
    const msg: ToBridge = { type: "problems_clear", doc: docId, paths: [...paths] };
    for (const b of bState.bridges) {
      if (grantId && b.grantId != grantId) continue;
      const k = `${who}\n${b.id}\n${docId}`;
      if (this.notifiedBridges.delete(k) && (b.docs.includes(docId) || b.onlyDoc == docId)) sendBridge(who, b.id, msg);
    }
  }

  /** Atomically drains pending problems queued for `(login, grantId)` (oldest first). */
  take(login: string, grantId: string): PendingProblem[] {
    if (!grantId) return [];
    const who = login.toLowerCase();
    const cutoff = Date.now() - PROBLEM_TTL_MS;
    let rows: ProblemRow[] = [];
    this.sql.transaction(() => {
      rows = this.sql.exec<ProblemRow>(
        "SELECT doc_id, doc_address, path, line, col, message, source, saved_at FROM pending_problems WHERE login = ? AND grant_id = ? AND created_at >= ? ORDER BY created_at ASC",
        who,
        grantId,
        cutoff
      );
      if (rows.length) {
        this.sql.exec("DELETE FROM pending_problems WHERE login = ? AND grant_id = ?", who, grantId);
      }
    });
    return rows.map((r) => ({
      docId: r.doc_id,
      ...(r.doc_address != null ? { docAddress: r.doc_address } : {}),
      path: r.path,
      line: r.line,
      ...(r.col != null ? { column: r.col } : {}),
      message: r.message,
      source: r.source == "syntax" ? "syntax" : "runtime",
      savedAt: r.saved_at,
    }));
  }
}
