// Agent conversations in a Durable Object's SQLite (agents/checkpoint.ts
// says what a conversation holds). Each conversation has a scope: the
// person's object (worker/objects/person-agent.ts) keeps one for each
// thread of their agent (agents/person/sessions.ts: "thread:<doc>:<login>"
// for a document, "you:<login>" for the rest of Erga). A checkpoint writes only what changed: the new
// messages, the transcript items from the first that changed, and the
// state. A SQLite value is at most 2 MB, so long ones (a screenshot) go in
// parts.

import type { LogItem } from "../contracts/http/agent-log";
import type { ChatMessage, ChatSave, ChatState, ChatStore, StoredChat } from "./checkpoint";

/** A Durable Object's SQLite, as the tables need it (bun:sqlite stands in for the tests). */
export interface ChatSql {
  exec<T = Record<string, unknown>>(query: string, ...params: (string | number | null)[]): T[];
  /** Runs `f` as one transaction: all of it, or none. */
  transaction<T>(f: () => T): T;
}

/** The longest part of a value (characters): a value is at most 2 MB. */
const PART = 512 * 1024;
export const parts = (body: string): string[] =>
  Array.from({ length: Math.ceil(body.length / PART) }, (_, p) => body.slice(p * PART, (p + 1) * PART));
/** How long a run may go without a checkpoint before its object wakes it again (ms); and when to give it up. */
export const STALE_MS = 20_000;
export const GIVE_UP_MS = 30 * 60_000;

export class ChatTables {
  constructor(private sql: ChatSql) {
    sql.exec(
      `CREATE TABLE IF NOT EXISTS chat_parts (scope TEXT NOT NULL, kind TEXT NOT NULL, seq INTEGER NOT NULL, part INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY (scope, kind, seq, part))`
    );
    sql.exec(`CREATE TABLE IF NOT EXISTS chats (scope TEXT PRIMARY KEY, running INTEGER NOT NULL, at INTEGER NOT NULL)`);
  }

  load(scope: string): StoredChat | null {
    const rows = this.sql.exec<{ kind: string; seq: number; part: number; body: string }>(
      "SELECT kind, seq, part, body FROM chat_parts WHERE scope = ? ORDER BY kind, seq, part",
      scope
    );
    if (!rows.length) return null;
    const whole = new Map<string, string>();
    for (const r of rows) whole.set(`${r.kind}:${r.seq}`, (whole.get(`${r.kind}:${r.seq}`) ?? "") + r.body);
    const list = <T>(kind: string): T[] => {
      const out: T[] = [];
      for (let i = 0; whole.has(`${kind}:${i}`); i++) out.push(JSON.parse(whole.get(`${kind}:${i}`)!) as T);
      return out;
    };
    const state = whole.get("s:0");
    if (!state) return null;
    return { messages: list<ChatMessage>("m"), log: list<LogItem>("l"), state: JSON.parse(state) as ChatState };
  }

  save(scope: string, c: ChatSave): void {
    this.sql.transaction(() => {
      this.put(scope, "m", c.messages.from, c.messages.items);
      this.put(scope, "l", c.log.from, c.log.items);
      this.put(scope, "s", 0, [c.state]);
      this.sql.exec(
        "INSERT OR REPLACE INTO chats (scope, running, at) VALUES (?, ?, ?)",
        scope,
        c.state.running || c.state.queued.length ? 1 : 0,
        c.state.at
      );
    });
  }

  /** The states of the conversations whose scope is `prefix`, a colon, and more. */
  states(prefix: string): ChatState[] {
    return this.sql
      .exec<{ body: string }>(
        // (The character after the colon is the semicolon.)
        "SELECT group_concat(body, '') AS body FROM (SELECT scope, body FROM chat_parts WHERE kind = 's' AND scope > ? AND scope < ? ORDER BY scope, part) GROUP BY scope",
        `${prefix}:`,
        `${prefix};`
      )
      .map((r) => JSON.parse(r.body) as ChatState);
  }

  clear(scope: string): void {
    this.sql.transaction(() => {
      this.sql.exec("DELETE FROM chat_parts WHERE scope = ?", scope);
      this.sql.exec("DELETE FROM chats WHERE scope = ?", scope);
    });
  }

  /** The conversations whose run was going at their last checkpoint, with their state. */
  running(): { scope: string; at: number; state: ChatState }[] {
    return this.sql.exec<{ scope: string; at: number }>("SELECT scope, at FROM chats WHERE running = 1").flatMap((r) => {
      const state = this.load(r.scope)?.state;
      return state ? [{ scope: r.scope, at: r.at, state }] : [];
    });
  }

  /**
   * A run given up (nothing woke it for too long): it shows as stopped. The messages that waited go into the
   * conversation, unanswered.
   */
  stop(scope: string): void {
    const s = this.load(scope);
    if (!s) return;
    this.save(scope, {
      messages: { from: s.messages.length, items: s.state.queued },
      log: { from: s.log.length, items: [] },
      state: { ...s.state, running: false, queued: [], calls: {}, at: Date.now() },
    });
  }

  /** Items `from` on, each in its parts; whatever was there from `from` on goes. */
  private put(scope: string, kind: string, from: number, items: unknown[]): void {
    this.sql.exec("DELETE FROM chat_parts WHERE scope = ? AND kind = ? AND seq >= ?", scope, kind, from);
    items.forEach((item, i) => {
      for (const [p, body] of parts(JSON.stringify(item)).entries())
        this.sql.exec("INSERT INTO chat_parts (scope, kind, seq, part, body) VALUES (?, ?, ?, ?, ?)", scope, kind, from + i, p, body);
    });
  }
}

/** One conversation of the tables, as a session's store. */
export function tableStore(tables: ChatTables, scope: string, saved?: (running: boolean) => void): ChatStore {
  return {
    load: async () => tables.load(scope),
    save: async (c) => {
      tables.save(scope, c);
      saved?.(c.state.running || c.state.queued.length > 0);
    },
    clear: async () => tables.clear(scope),
  };
}

/**
 * What an object's alarm does with the runs that were going: wakes each one
 * with no checkpoint for STALE_MS (a restart cut it off, or it's in a long
 * step: waking a run that goes on does nothing), gives up on one quiet for
 * GIVE_UP_MS. Answers whether to look again (some still run).
 */
export async function wakeRuns(
  tables: ChatTables,
  wake: (scope: string, state: ChatState) => Promise<unknown>,
  now = Date.now()
): Promise<boolean> {
  let more = false;
  for (const r of tables.running()) {
    if (now - r.at > GIVE_UP_MS) {
      tables.stop(r.scope);
      continue;
    }
    more = true;
    if (now - r.at > STALE_MS)
      await wake(r.scope, r.state).catch((e: unknown) =>
        console.log(`couldn't wake the agent's run ${r.scope}: ${e instanceof Error ? e.message : e}`)
      );
  }
  return more;
}
