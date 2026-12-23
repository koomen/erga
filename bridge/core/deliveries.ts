// How the daemon (bridge/core/daemon-agents.ts) gives the pane's message (`prompt`, protocol.ts) to its agent, and the ids
// that one connection delivered (`Deliveries`): one id reaches the agent once. A retry of an id on its way, or taken,
// gets that delivery's own answer and sends nothing. Keep uncertain receipts too. An id that was refused, or failed, is
// forgotten: Erga sends it again when the agent is free (agents/person/waiting.ts). A `steer` goes into the turn that
// runs, or starts one, or is refused as the agent works: the bridge never keeps it. Only the last KEEP ids are kept.

import { rmSync } from "node:fs";
import type { ToBridge } from "../../contracts/bridge/protocol.ts";
import type { Outcome } from "../drivers/stdio.ts";
import { buildPromptText, saveAttachmentsToDisk, type MountNoteInput } from "./daemon-io.ts";
import type { AgentConnection } from "./daemon-types.ts";

/** How many message ids a connection remembers. */
const KEEP = 256;

/** The ids a connection delivered, oldest first: each with its attempt `n`, on its way or taken. */
export type Sent = ReadonlyMap<string, number>;
export type DeliveryEvent =
  | { readonly on: "send"; readonly id: string; readonly n: number }
  | { readonly on: "answered"; readonly id: string; readonly n: number; readonly ok: boolean };
/** The id's answer is kept no longer: refused, failed, or too old. */
export type DeliveryEffect = { readonly do: "forget"; readonly id: string };

export function deliveryStep(s: Sent, ev: DeliveryEvent): [Sent, DeliveryEffect[]] {
  if (ev.on == "send") {
    const next = new Map(s).set(ev.id, ev.n);
    const fx: DeliveryEffect[] = [];
    for (const id of next.keys()) {
      if (next.size <= KEEP) break;
      next.delete(id);
      fx.push({ do: "forget", id });
    }
    return [next, fx];
  }
  // (Taken: kept as it is. An answer of an attempt that is no longer the id's, one that went out of the list and was
  // sent again: nothing.)
  if (ev.ok || s.get(ev.id) !== ev.n) return [s, []];
  const next = new Map(s);
  next.delete(ev.id);
  return [next, [{ do: "forget", id: ev.id }]];
}

/** Keeps `deliveryStep`'s state, and each kept id's answer. */
export class Deliveries {
  private state: Sent = new Map();
  private answers = new Map<string, Promise<Outcome>>();
  private n = 0;

  /** The answer of `id`'s delivery, on its way or taken; undefined if it was never sent, or was refused. */
  before(id: string | undefined): Promise<Outcome> | undefined {
    return id ? this.answers.get(id) : undefined;
  }

  /** Delivers once (`go`), and answers; a throw or a rejection is a refusal with its reason, never a stuck promise. */
  send(id: string | undefined, go: () => Promise<Outcome>): Promise<Outcome> {
    const answer = new Promise<Outcome>((done) => done(go())).catch(
      (e): Outcome => ({ ok: false, reason: e instanceof Error ? e.message : String(e) })
    );
    if (!id) return answer;
    const n = ++this.n;
    const kept = answer.then((r) => (this.apply({ on: "answered", id, n, ok: r.ok || !!r.unconfirmed }), r));
    this.apply({ on: "send", id, n });
    this.answers.set(id, kept);
    return kept;
  }

  private apply(ev: DeliveryEvent): void {
    const [next, effects] = deliveryStep(this.state, ev);
    this.state = next;
    for (const fx of effects) this.answers.delete(fx.id);
  }
}

type Prompt = Extract<ToBridge, { type: "prompt" }>;

/** What delivery needs of the daemon: the document's mount, its log of events, and its log. */
export interface DeliveryIO {
  mount(doc: string): MountNoteInput | undefined;
  event(conn: AgentConnection, facts: Record<string, string | number | boolean>): void;
  log(line: string): void;
}

/** Gives `msg` to the connection's agent once, and answers a steer with `steered`. */
export async function deliverPrompt(conn: AgentConnection, msg: Prompt, io: DeliveryIO): Promise<void> {
  const { id } = msg;
  const before = conn.delivered.before(id);
  const deliver = () => conn.delivered.before(id) ?? conn.delivered.send(id, () => give(conn, msg, io));
  let r = await deliver();
  // (Its turn ended as it refused the message, which starts the next.)
  while (!r.ok && r.busy && !conn.busy) r = await deliver();
  if (msg.steer) conn.client.send({ type: "steered", doc: msg.doc, id: id ?? "", ...r });
  if (!r.ok && !before) io.log(`message to ${conn.id} not taken: ${r.reason}`);
}

async function give(conn: AgentConnection, msg: Prompt, io: DeliveryIO): Promise<Outcome> {
  const { handle } = conn;
  const steers = msg.steer && conn.busy;
  if (steers && !handle.steer) return { ok: false, busy: true, reason: `${conn.label} works, and takes no message until its turn ends` };
  const mount = msg.doc ? io.mount(msg.doc) : undefined;
  const attachments = saveAttachmentsToDisk(conn.cwd, msg.files);
  const sendNotes = !conn.attached && !conn.sentInitialNotes;
  const text = conn.attached ? msg.text : buildPromptText(msg, mount, sendNotes);
  const taken = () => {
    if (sendNotes && mount) conn.sentInitialNotes = true;
    if (!conn.docId) conn.activeDocId = msg.doc;
  };
  // `steer` in this log says that the agent was busy when the message came.
  io.event(conn, { chars: msg.text.length, files: attachments.length, steer: conn.busy });
  if (steers && handle.steer) {
    const r = await handle.steer({ id: msg.id ?? "", text, attachments });
    if (!r.ok && !r.unconfirmed) {
      // (Its next try saves them again.)
      for (const { path } of attachments) if (path) rmSync(path, { force: true });
      return { ...r, busy: true };
    }
    taken();
    // (A document that the turn did not work for until now shows the agent at work.)
    const doc = conn.docId ?? conn.activeDocId;
    if (conn.busy != conn.client.working.includes(doc)) conn.client.sendEvent(doc, { t: "busy", busy: conn.busy });
    return r;
  }
  if (handle.closed) return { ok: false, reason: `${conn.label} is closed` };
  taken();
  handle
    .prompt({ text, rawText: msg.text, attachments })
    .catch((e) => io.log(`message to ${conn.id} failed: ${e instanceof Error ? e.message : e}`));
  return { ok: true };
}
