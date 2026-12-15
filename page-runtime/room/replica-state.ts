// Where a replica's first state comes from (collab.ts): one value, and one pure step from it. Three things can bring
// it: the start's answer (GET /api/start: the hello and the room's whole state), the socket's first sync, and, when the
// room can't be reached, what this browser kept (kept.ts). collab.ts keeps the value and does what each step says.
//
//   starting --started, with the state--> room
//   starting --started, with nothing--> empty --synced--> room
//   starting | empty --the socket failed, and this browser kept the replica--> kept --synced--> room
//   empty (kept, fresh) --the room is open but hasn't answered for SLOW_MS--> kept --synced--> room
//   starting --synced--> starting, synced --started--> room

export type Replica =
  /** The start's answer isn't in. `synced`: the socket's sync brought the room's state already. `failed`: the socket failed meanwhile. */
  | { at: "starting"; synced: boolean; failed: boolean }
  /** The start brought nothing: the socket's sync must bring the state. `kept`: this browser kept the replica. */
  | { at: "empty"; kept: boolean; failed: boolean }
  /** It holds the room's state, with what this browser kept in it. */
  | { at: "room" }
  /** It holds what this browser kept: the room can't be reached yet. */
  | { at: "kept" };

export type ReplicaEvent =
  /**
   * The start answered (`got`: with the hello and the state), and what this browser kept is read (`kept`: there is
   * one). `connecting`: the socket isn't open now. `fresh`: the page this one loads in place of kept it a moment ago,
   * as it left, on the room's current history: it may open before the room answers, and its edits go at the sync.
   */
  | { type: "started"; got: boolean; kept: boolean; connecting: boolean; fresh: boolean }
  /** The socket failed, and opens again later. */
  | { type: "failed" }
  /** SLOW_MS went by in `empty` with no answer from the room (it can be busy for many seconds, its socket open). */
  | { type: "slow" }
  /** The room answered this tab's first sync on a socket. */
  | { type: "synced" };

export type ReplicaDo =
  /** What this browser kept goes into the room's state: as it is, if it's of the same history; else as edits. */
  | "merge"
  /** The start's hello is the document's first. */
  | "greet"
  /** The replica opens from what this browser kept. */
  | "openKept"
  /** The first state is in: the editor can start. */
  | "ready"
  /** Ask the room what changed (once it has a state, on each socket). */
  | "ask"
  /** Wait SLOW_MS for the room, then say "slow". */
  | "wait";

/**
 * How long a replica that this browser kept waits for a room that doesn't answer before it opens from what was kept: a
 * page that loads again (for a change it can't show in place) takes no key until its editor is up, and a busy room (a
 * long version cut: 18 s live, 2026-12-15) froze the tab for as long.
 */
export const SLOW_MS = 1500;

export const STARTING: Replica = { at: "starting", synced: false, failed: false };

/** Whether the replica holds a state (the room's, or what this browser kept). */
export const holdsState = (r: Replica) => r.at == "room" || r.at == "kept" || (r.at == "starting" && r.synced);

export function replicaStep(r: Replica, e: ReplicaEvent): { state: Replica; effects: ReplicaDo[] } {
  const same = { state: r, effects: [] };
  switch (e.type) {
    case "started": {
      if (r.at != "starting") return same;
      const merge: ReplicaDo[] = e.kept ? ["merge"] : [];
      if (e.got) return { state: { at: "room" }, effects: [...merge, "greet", ...(r.synced ? [] : (["ready"] as const)), "ask"] };
      if (r.synced) return { state: { at: "room" }, effects: [...merge, "ask"] };
      // Nothing from the room, and the socket failed: the replica opens from what this browser kept.
      if (r.failed && e.kept && e.connecting) return { state: { at: "kept" }, effects: ["openKept", "ready"] };
      return { state: { at: "empty", kept: e.kept, failed: r.failed }, effects: e.kept && e.fresh ? ["ask", "wait"] : ["ask"] };
    }
    case "failed":
      if (r.at == "starting") return r.synced ? same : { state: { ...r, failed: true }, effects: [] };
      if (r.at != "empty") return same;
      return r.kept ? { state: { at: "kept" }, effects: ["openKept", "ready"] } : { state: { ...r, failed: true }, effects: [] };
    case "slow":
      return r.at == "empty" && r.kept ? { state: { at: "kept" }, effects: ["openKept", "ready"] } : same;
    case "synced":
      if (r.at == "starting") return r.synced ? same : { state: { ...r, synced: true }, effects: ["ready"] };
      if (r.at == "empty") return { state: { at: "room" }, effects: [...(r.kept ? (["merge"] as const) : []), "ready"] };
      return r.at == "kept" ? { state: { at: "room" }, effects: [] } : same;
  }
}
