// How the daemon (bridge/core/daemon.ts) gives the pane's message (`prompt`, protocol.ts) to its agent, and the ids
// that one connection delivered (`Deliveries`): one id reaches the agent once. A retry of an id on its way, or taken,
// gets that delivery's own answer and sends nothing, however late the answer (ACP's comes at its turn's end); one
// that was refused, or failed, is forgotten, so the person's Try again sends it. A steer goes into the turn that runs
// now, or is refused (the pane shows it Not sent): a refusal never turns into a prompt that waits. A prompt with the
// id of a steer on its way waits for that steer: taken, it is that message; refused, the prompt goes. Only the last
// KEEP ids are kept.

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
    const kept = answer.then((r) => (this.apply({ on: "answered", id, n, ok: r.ok }), r));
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
  if (!conn.docId) conn.activeDocId = msg.doc;
  const steered = (r: Outcome): void =>
    void conn.client.send({ type: "steered", doc: msg.doc, id: msg.id ?? "", ok: r.ok, ...(r.ok ? {} : { reason: r.reason }) });
  // A prompt with the id of a delivery that was taken is that message: sent once. One that was refused (a steer on
  // its way when the prompt came): the server has the prompt as sent, so it goes now, once (a second copy that waited
  // too finds the first one's delivery, and waits for it).
  for (let before = conn.delivered.before(msg.id); before; before = conn.delivered.before(msg.id)) {
    const r = await before;
    if (msg.steer) return steered(r);
    if (r.ok) {
      if (!conn.busy) conn.client.sendEvent(conn.docId ?? conn.activeDocId, { t: "busy", busy: false });
      return;
    }
  }
  const id = msg.id;
  const steer = conn.handle.steer?.bind(conn.handle);
  // A steer goes into the turn that runs now, or is refused: never on as a prompt that waits for the turn's end.
  // (PersonAgents sends one only to an agent that said it steers, with its id; a malformed one is refused all the same.)
  if (msg.steer && !(steer && id && conn.busy))
    return steered({ ok: false, reason: conn.busy ? `${conn.label} can't take a message during its turn` : "no turn is running" });
  const mount = msg.doc ? io.mount(msg.doc) : undefined;
  const attachments = saveAttachmentsToDisk(conn.cwd, msg.files);
  const sendNotes = !conn.attached && !conn.sentInitialNotes;
  const text = conn.attached ? msg.text : buildPromptText(msg, mount, sendNotes);
  if (sendNotes && mount) conn.sentInitialNotes = true;
  // steer in this log has always meant the agent was busy when the prompt arrived (including plain prompts);
  // msg.steer controls immediate delivery.
  io.event(conn, { chars: msg.text.length, files: attachments.length, steer: conn.busy });
  if (msg.steer && steer && id) return steered(await conn.delivered.send(id, () => steer({ id, text, attachments })));
  const r = await conn.delivered.send(id, () =>
    conn.handle.prompt({ text, rawText: msg.text, attachments }).then(() => ({ ok: true }) as const)
  );
  if (!r.ok) io.log(`message to ${conn.id} failed: ${r.reason}`);
}
