// The person's connected bridges as their object keeps them (sessions.ts): each bridge's row with its socket's id
// (bridge_sessions), the panel's picks and the agents kept while disconnected (bridge_state), and the ones the person
// disconnected (bridge_dismissed). After the object wakes from hibernation, `loadBridges` reads them back against the
// sockets still open: a bridge whose socket closed meanwhile is disconnected (bridge.ts), and its row goes.

import { bridgeIdOf, isLocalChoice } from "../../contracts/bridge/protocol.ts";
import type { ChatSql } from "../chat-store.ts";
import { bridgeStep, type BridgeState, type ConnectedBridge, type DisconnectedBridge } from "./bridge.ts";
import type { BridgeSocketEntry } from "./sockets.ts";

export interface LoadedBridges {
  /** The bridges whose sockets are still open, each with its socket. */
  readonly socks: readonly { readonly login: string; readonly id: string; readonly entry: BridgeSocketEntry }[];
  readonly origins: ReadonlyMap<string, string>;
  readonly states: ReadonlyMap<string, BridgeState>;
}

/** The bridges kept in `sql`, against the sockets open now (`live`, by socket id); the rows of closed ones go. */
export function loadBridges(sql: ChatSql, live: ReadonlyMap<string, BridgeSocketEntry>): LoadedBridges {
  const now = Date.now();
  const rows = sql.exec<{ sock_id: string; login: string; bridge_id: string; origin: string; bridge: string }>(
    "SELECT sock_id, login, bridge_id, origin, bridge FROM bridge_sessions"
  );
  const socks: { login: string; id: string; entry: BridgeSocketEntry }[] = [];
  const origins = new Map<string, string>();
  const byLogin = new Map<string, ConnectedBridge[]>();
  const droppedByLogin = new Map<string, ConnectedBridge[]>();
  const stale: string[] = [];
  for (const r of rows) {
    let parsed: ConnectedBridge;
    try {
      parsed = JSON.parse(r.bridge) as ConnectedBridge;
    } catch {
      stale.push(r.sock_id);
      continue;
    }
    const entry = live.get(r.sock_id);
    if (!entry) {
      stale.push(r.sock_id);
      const dropped = droppedByLogin.get(r.login);
      if (dropped) dropped.push(parsed);
      else droppedByLogin.set(r.login, [parsed]);
      continue;
    }
    socks.push({ login: r.login, id: r.bridge_id, entry });
    if (r.origin) origins.set(r.login, r.origin);
    else if (entry.info.origin) origins.set(r.login, entry.info.origin);
    const list = byLogin.get(r.login);
    if (list) list.push(parsed);
    else byLogin.set(r.login, [parsed]);
  }
  const stateRows = sql.exec<{ login: string; picks: string; disconnected: string }>("SELECT login, picks, disconnected FROM bridge_state");
  const savedByLogin = new Map<string, { picks: Record<string, string>; disconnected: Record<string, DisconnectedBridge> }>();
  for (const r of stateRows) {
    try {
      savedByLogin.set(r.login, {
        picks: JSON.parse(r.picks) as Record<string, string>,
        disconnected: JSON.parse(r.disconnected) as Record<string, DisconnectedBridge>,
      });
    } catch {
      /* ignore corrupt row */
    }
  }
  const dismissedByLogin = new Map<string, string[]>();
  for (const r of sql.exec<{ login: string; bridge_id: string }>("SELECT login, bridge_id FROM bridge_dismissed ORDER BY rowid"))
    dismissedByLogin.set(r.login, [...(dismissedByLogin.get(r.login) ?? []), r.bridge_id]);
  const logins = new Set([...byLogin.keys(), ...droppedByLogin.keys(), ...savedByLogin.keys(), ...dismissedByLogin.keys()]);
  const states = new Map<string, BridgeState>();
  const dirtyState: Array<[string, BridgeState]> = [];
  for (const login of logins) {
    const liveBridges = byLogin.get(login) ?? [];
    const liveIds = new Set(liveBridges.map((b) => b.id));
    const dropped = (droppedByLogin.get(login) ?? []).filter((b) => !liveIds.has(b.id));
    const saved = savedByLogin.get(login);
    let state: BridgeState = {
      bridges: [...liveBridges, ...dropped],
      picks: saved?.picks ?? {},
      disconnected: saved?.disconnected ?? {},
      dismissed: dismissedByLogin.get(login) ?? [],
    };
    let changed = false;
    for (const b of dropped) {
      state = bridgeStep(state, { on: "disconnect", id: b.id, now }).state;
      changed = true;
    }
    const picks: Record<string, string> = {};
    for (const [k, v] of Object.entries(state.picks)) {
      const bid = isLocalChoice(v) ? bridgeIdOf(v) : null;
      if (bid && !liveIds.has(bid) && state.disconnected[k]?.id != bid) changed = true;
      else picks[k] = v;
    }
    if (changed) {
      state = { ...state, picks };
      dirtyState.push([login, state]);
    }
    states.set(login, state);
  }
  if (stale.length || dirtyState.length) {
    sql.transaction(() => {
      for (const id of stale) sql.exec("DELETE FROM bridge_sessions WHERE sock_id = ?", id);
      for (const [login, state] of dirtyState) writeBridgeMeta(sql, login, state);
    });
  }
  return { socks, origins, states };
}

function writeBridgeMeta(sql: ChatSql, login: string, state: BridgeState): void {
  if (Object.keys(state.picks).length || Object.keys(state.disconnected).length) {
    sql.exec(
      "INSERT OR REPLACE INTO bridge_state (login, picks, disconnected) VALUES (?, ?, ?)",
      login,
      JSON.stringify(state.picks),
      JSON.stringify(state.disconnected)
    );
  } else {
    sql.exec("DELETE FROM bridge_state WHERE login = ?", login);
  }
  sql.exec("DELETE FROM bridge_dismissed WHERE login = ?", login);
  for (const id of state.dismissed) sql.exec("INSERT INTO bridge_dismissed (login, bridge_id) VALUES (?, ?)", login, id);
}

/** Keeps `login`'s bridges: each one with an open socket (`sockOf`), and the panel's picks, kept and dismissed agents. */
export function saveBridges(
  sql: ChatSql,
  login: string,
  state: BridgeState,
  sockOf: (id: string) => { readonly sockId: string; readonly origin: string } | null
): void {
  sql.transaction(() => {
    sql.exec("DELETE FROM bridge_sessions WHERE login = ?", login);
    for (const b of state.bridges) {
      const sock = sockOf(b.id);
      if (!sock) continue;
      sql.exec(
        "INSERT INTO bridge_sessions (sock_id, login, bridge_id, origin, bridge) VALUES (?, ?, ?, ?, ?)",
        sock.sockId,
        login,
        b.id,
        sock.origin,
        JSON.stringify(b)
      );
    }
    writeBridgeMeta(sql, login, state);
  });
}
