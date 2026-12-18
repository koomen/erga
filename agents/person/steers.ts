// One steer per bridge, document and message id. A refusal or a failure before sending permits Try again.
// Losing contact after sending leaves delivery unconfirmed. A late receipt records the message once.
// ACP can take until the turn ends, so an unanswered request waits after the pane's timeout while the
// bridge stays connected. Keep at most MAX_UNCONFIRMED such requests. A dropped bridge or an explicit
// answer leaves a shorter window of LATE_MS for a late receipt. See bridge/core/deliveries.ts for deduplication.
//
// `steerStep` decides; `Steers` keeps the state, each steer's callbacks and timers, and sends.

import type { Log, LogEvent } from "../../contracts/http/agent-log.ts";
import type { ChatSql } from "../chat-store.ts";

export type SteerAnswer = { readonly ok: boolean; readonly reason?: string; readonly unconfirmed?: true };

/** How long a steer waits for its bridge's answer before the pane hears it is unconfirmed (under client/agent/person-agent.ts's 30 s). */
const STEER_WAIT_MS = 20_000;
/** How long a refused steer, or one of a bridge that dropped, may still come back taken (its late answer). */
const LATE_MS = 60_000;
/** How many unconfirmed steers wait, untimed, for their bridges' late answers (past a long ACP turn's end); the oldest goes first. */
const MAX_UNCONFIRMED = 32;

/** Each key's steer `n`: waiting for its answer; unconfirmed, open to a late `ok` or refusal; refused, open to a late `ok`. */
export type SteersState = ReadonlyMap<string, { readonly n: number; readonly at: "waiting" | "unconfirmed" | "late" }>;

export type SteerEvent =
  /** Steer `n` of message `key` (a bridge's key and the message's id). */
  | { readonly on: "steer"; readonly key: string; readonly n: number }
  | { readonly on: "answer"; readonly key: string; readonly answer: SteerAnswer }
  /** Steer `n` couldn't be sent, its wait ran out, or its late time did. */
  | { readonly on: "unsent" | "timeout" | "expired"; readonly key: string; readonly n: number }
  | { readonly on: "drop"; readonly bridge: string };

export type SteerEffect =
  | { readonly do: "send" | "wait"; readonly key: string; readonly n: number }
  /** Steer `n` has its answer for the pane; it stays open to a late `ok`. */
  | { readonly do: "settle"; readonly n: number; readonly answer: SteerAnswer }
  /** Steer `n`'s late time, LATE_MS, starts. */
  | { readonly do: "expire"; readonly key: string; readonly n: number }
  /** Steer `n`, unconfirmed, waits with no timer. */
  | { readonly do: "hold"; readonly n: number }
  /** The agent has steer `n`'s message; steer `n` is done with. */
  | { readonly do: "taken"; readonly n: number }
  /** The agent refused unconfirmed steer `n` late; steer `n` is done with. */
  | { readonly do: "refused"; readonly n: number; readonly reason: string }
  | { readonly do: "forget"; readonly n: number };

export function steerStep(s: SteersState, ev: SteerEvent, maxUnconfirmed = MAX_UNCONFIRMED): [SteersState, SteerEffect[]] {
  const next = new Map(s);
  const settleLate = (key: string, n: number, answer: SteerAnswer): SteerEffect[] => {
    next.set(key, { n, at: answer.unconfirmed ? "unconfirmed" : "late" });
    return [
      { do: "settle", n, answer },
      { do: "expire", key, n },
    ];
  };
  switch (ev.on) {
    case "steer": {
      const old = s.get(ev.key);
      next.set(ev.key, { n: ev.n, at: "waiting" });
      const fx: SteerEffect[] = [];
      if (old?.at == "waiting") fx.push({ do: "settle", n: old.n, answer: { ok: false, reason: "steered again", unconfirmed: true } });
      if (old) fx.push({ do: "forget", n: old.n });
      return [next, [...fx, { do: "wait", key: ev.key, n: ev.n }, { do: "send", key: ev.key, n: ev.n }]];
    }
    case "answer": {
      const cur = s.get(ev.key);
      if (!cur) return [s, []];
      if (ev.answer.unconfirmed && cur.at != "waiting") return [s, []];
      if (cur.at == "waiting" && !ev.answer.ok) return [next, settleLate(ev.key, cur.n, ev.answer)];
      next.delete(ev.key);
      if (cur.at == "waiting")
        return [
          next,
          [
            { do: "settle", n: cur.n, answer: ev.answer },
            { do: "taken", n: cur.n },
          ],
        ];
      if (ev.answer.ok) return [next, [{ do: "taken", n: cur.n }]];
      if (cur.at == "unconfirmed") return [next, [{ do: "refused", n: cur.n, reason: ev.answer.reason ?? "the agent refused it" }]];
      return [next, [{ do: "forget", n: cur.n }]];
    }
    case "unsent":
    case "timeout": {
      const cur = s.get(ev.key);
      if (cur?.n !== ev.n || cur.at != "waiting") return [s, []];
      if (ev.on == "unsent") return [next, settleLate(ev.key, ev.n, { ok: false, reason: "the agent is disconnected" })];
      // (The bridge answers when its agent does, or the bridge drops; else a newer unconfirmed steer, past
      // MAX_UNCONFIRMED, ends the wait. Kept last, so the first unconfirmed in the map is the oldest.)
      next.delete(ev.key);
      const pruned: SteerEffect[] = [];
      let count = [...next.values()].filter((v) => v.at == "unconfirmed").length;
      for (const [key, cur] of next) {
        if (count < maxUnconfirmed) break;
        if (cur.at != "unconfirmed") continue;
        next.delete(key);
        pruned.push({ do: "forget", n: cur.n });
        count--;
      }
      next.set(ev.key, { n: ev.n, at: "unconfirmed" });
      return [
        next,
        [
          ...pruned,
          { do: "settle", n: ev.n, answer: { ok: false, unconfirmed: true, reason: "the agent hasn't confirmed it yet" } },
          { do: "hold", n: ev.n },
        ],
      ];
    }
    case "expired": {
      const cur = s.get(ev.key);
      if (cur?.n !== ev.n || cur.at == "waiting") return [s, []];
      next.delete(ev.key);
      return [next, [{ do: "forget", n: ev.n }]];
    }
    case "drop": {
      const fx: SteerEffect[] = [];
      for (const [key, cur] of s) {
        if (!key.startsWith(`${ev.bridge}\n`)) continue;
        if (cur.at == "waiting") fx.push(...settleLate(key, cur.n, { ok: false, reason: "the agent disconnected", unconfirmed: true }));
        else fx.push({ do: "expire", key, n: cur.n });
      }
      return [next, fx];
    }
  }
}

// Save the cursor in a streaming answer as well as the item number. A later delta extends that
// same item, so an accepted message may have to split it. n breaks ties even in the same millisecond.
export interface PaneMessage {
  login: string;
  doc: string | null;
  bridge: string;
  tid: string;
  user: Extract<LogEvent, { t: "user" }>;
}
export interface Place extends PaneMessage {
  pos: number;
  offset?: number;
}
export const receiptId = (doc: string | null, id: string) => JSON.stringify([doc, id]);

/** One steer's own: its sending, its answer's promise, `taken`, `refused`, and its timer. */
interface Owned {
  readonly send: () => boolean;
  readonly done: (answer: SteerAnswer) => void;
  readonly taken: () => void;
  readonly refused: (reason: string) => void;
  timer?: ReturnType<typeof setTimeout>;
  place?: Place;
  saved?: boolean;
}

export class Steers {
  private state: SteersState = new Map();
  private owned = new Map<number, Owned>();
  private n = 0;
  constructor(
    private readonly waitMs = STEER_WAIT_MS,
    private readonly lateMs = LATE_MS,
    private readonly maxUnconfirmed = MAX_UNCONFIRMED,
    private readonly store?: { sql: ChatSql; settle: (message: Place, reason?: string) => void }
  ) {
    store?.sql.exec(
      "CREATE TABLE IF NOT EXISTS bridge_steers (n INTEGER PRIMARY KEY, key TEXT NOT NULL, place TEXT NOT NULL, state TEXT NOT NULL, expires INTEGER)"
    );
  }

  // A waiting request keeps the object awake. After the HTTP reply the socket can hibernate.
  restore(live: ReadonlyMap<string, unknown>): void {
    if (!this.store) return;
    const { sql } = this.store;
    const now = Date.now();
    sql.exec("DELETE FROM bridge_steers WHERE expires <= ?", now);
    const state = new Map(this.state);
    this.state = state;
    for (const row of sql.exec<{ n: number; key: string; place: string; state: "late" | "unconfirmed"; expires: number | null }>(
      "SELECT * FROM bridge_steers ORDER BY n"
    )) {
      const { n, key } = row;
      const place = JSON.parse(row.place) as Place;
      const bridge = key.slice(0, key.lastIndexOf("\n"));
      this.n = Math.max(n, this.n);
      state.set(key, { n, at: row.state });
      const own: Owned = { place, saved: true, send: () => false, done: () => {}, ...this.callbacks(place) };
      this.owned.set(n, own);
      if (row.expires !== null || !live.has(bridge)) this.expire(own, key, n, row.expires ?? now + this.lateMs);
    }
  }

  private callbacks(place: Place) {
    return { taken: () => this.store!.settle(place), refused: (reason: string) => this.store!.settle(place, reason) };
  }

  send(bridge: string, message: PaneMessage, log: Log, send: () => boolean) {
    const last = log.items.at(-1);
    const place: Place = {
      ...message,
      pos: log.items.length,
      offset: last?.kind === "assistant" || last?.kind === "thinking" ? last.text.length : undefined,
    };
    const { taken, refused } = this.callbacks(place);
    return this.wait(bridge, receiptId(message.doc, message.user.id!), send, taken, refused, place);
  }

  /** Insert the receipt at its original cursor. Advance the other cursors that follow it. */
  insert(log: Log, place: Place): boolean {
    const pos = Math.min(log.items.length, place.pos);
    const left = log.items[pos - 1];
    const split =
      place.offset !== undefined && (left?.kind === "assistant" || left?.kind === "thinking") && left.text.length > place.offset;
    const { t, ...user } = place.user;
    const right = split ? [{ ...left, text: left.text.slice(place.offset), at: user.at }] : [];
    if (split) left.text = left.text.slice(0, place.offset);
    log.items.splice(pos, 0, { kind: t, ...user }, ...right);
    let after = false;
    for (const [n, own] of this.owned) {
      const p = own.place;
      if (p === place) {
        after = true;
        continue;
      }
      if (!p || p.login !== place.login || p.doc !== place.doc || p.bridge !== place.bridge || p.tid !== place.tid) continue;
      if (p.pos < pos) continue;
      if (p.pos === pos) {
        if (!after) continue;
        if (split && p.offset !== place.offset) {
          p.pos += 2;
          p.offset = (p.offset ?? 0) - place.offset!;
        } else {
          p.pos++;
          p.offset = undefined;
        }
      } else p.pos += 1 + right.length;
      if (own.saved) this.store!.sql.exec("UPDATE bridge_steers SET place=? WHERE n=?", JSON.stringify(p), n);
    }
    return pos + 1 < log.items.length;
  }

  private expire(own: Owned, key: string, n: number, deadline: number) {
    own.timer = setTimeout(() => this.apply({ on: "expired", key, n }), Math.max(0, deadline - Date.now()));
    this.save(own, key, n, deadline);
  }
  private save(own: Owned, key: string, n: number, deadline: number | null) {
    if (!own.place) return;
    this.store!.sql.exec(
      "INSERT OR REPLACE INTO bridge_steers (n,key,place,state,expires) VALUES (?,?,?,?,?)",
      n,
      key,
      JSON.stringify(own.place),
      this.state.get(key)!.at,
      deadline
    );
    own.saved = true;
  }

  /**
   * Sends the steer (`send`: false if the bridge is gone) and waits for its answer; `taken` runs once the agent has it,
   * `refused` if the agent refuses it after its answer said unconfirmed.
   */
  wait(
    bridge: string,
    id: string,
    send: () => boolean,
    taken: () => void,
    refused: (reason: string) => void,
    place?: Place
  ): Promise<SteerAnswer> {
    const n = ++this.n;
    return new Promise((done) => {
      this.owned.set(n, { send, done, taken, refused, place });
      this.apply({ on: "steer", key: `${bridge}\n${id}`, n });
    });
  }

  /** The bridge's answer for message `id`. */
  answer(bridge: string, id: string, answer: SteerAnswer): void {
    this.apply({ on: "answer", key: `${bridge}\n${id}`, answer });
  }

  /** A dropped bridge cannot say whether its agent took the message. */
  drop(bridge: string): void {
    this.apply({ on: "drop", bridge });
  }

  private apply(ev: SteerEvent): void {
    const [next, effects] = steerStep(this.state, ev, this.maxUnconfirmed);
    this.state = next;
    for (const fx of effects) {
      const own = this.owned.get(fx.n);
      if (!own) continue;
      if (fx.do == "send") {
        if (!own.send()) this.apply({ on: "unsent", key: fx.key, n: fx.n });
        continue;
      }
      if (fx.do == "settle") {
        own.done(fx.answer);
        continue;
      }
      clearTimeout(own.timer);
      if (fx.do == "wait") own.timer = setTimeout(() => this.apply({ on: "timeout", key: fx.key, n: fx.n }), this.waitMs);
      else if (fx.do == "expire") this.expire(own, fx.key, fx.n, Date.now() + this.lateMs);
      else if (fx.do == "hold" && ev.on === "timeout") {
        own.timer = undefined;
        this.save(own, ev.key, fx.n, null);
      } else {
        if (fx.do == "taken") own.taken();
        else if (fx.do == "refused") own.refused(fx.reason);
        if (own.saved) this.store!.sql.exec("DELETE FROM bridge_steers WHERE n=?", fx.n);
        this.owned.delete(fx.n);
      }
    }
  }
}
