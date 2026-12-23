// Quartermaster returns numbered rows, not the sender's idempotency key. A loaded prefix has
// service ids. The tail after it belongs to this tab until history catches up. Compare turns
// only beyond that prefix, in order, never search the whole log for a message with the same text.
import type { LogItem } from "../../contracts/http/agent-log";
import type { AgentServiceThreadState } from "./service-adapter";

type Snapshot = { state: AgentServiceThreadState; generation: number; version: number; checked: boolean };
export type Reading = { at: "ready" } | { at: "sending"; count: number; waiting: Snapshot | null };

export type HistoryEvent = { t: "post" } | { t: "settled" } | { t: "read"; snapshot: Snapshot };

// A history read can already include a POST whose answer is still on the way. Keep showing
// the pending bubble until we know which local turns to join to that history.
export function historyStep(s: Reading, ev: HistoryEvent): { next: Reading; show?: Snapshot } {
  if (ev.t == "post") return { next: s.at == "ready" ? { at: "sending", count: 1, waiting: null } : { ...s, count: s.count + 1 } };
  if (ev.t == "read") return s.at == "ready" ? { next: s, show: ev.snapshot } : { next: { ...s, waiting: ev.snapshot } };
  if (s.at == "ready") return { next: s };
  return s.count > 1 ? { next: { ...s, count: s.count - 1 } } : { next: { at: "ready" }, show: s.waiting ?? undefined };
}

const sequence = (id: string | undefined) => Number(id?.slice("history:".length));
export const localMessage = (m: LogItem) => m.kind == "user" && !!m.id && !m.id.startsWith("history:");
const turns = (items: LogItem[]) => items.flatMap((m, i) => (m.kind == "user" ? [{ i, text: m.text, id: m.id }] : []));
const answers = (items: LogItem[]) => items.flatMap((m) => (m.kind == "assistant" && m.text.trim() ? [m.text.trim()] : []));

// Keep the part before the service's 30-turn window too. A shorter, older answer cannot
// move a known boundary backwards. The returned array is independent of the two inputs.
export function joinHistory(current: LogItem[], incoming: LogItem[]): LogItem[] {
  if (!incoming.length) return current.slice();
  const first = current.findIndex(localMessage);
  const tail = first < 0 ? [] : current.slice(first);
  const past = first < 0 ? current : current.slice(0, first);
  const previous = turns(past);
  const fresh = turns(incoming);
  const last = previous.at(-1)?.id;
  const boundary = last ? fresh.findIndex((m) => m.id === last) : -1;
  if (last && boundary < 0 && (!fresh.length || sequence(fresh[0].id) <= sequence(last))) return current.slice();
  // A read may see only the question of a turn whose answer is already on screen.
  if (boundary === fresh.length - 1 && boundary >= 0 && past.length - previous[previous.length - 1].i > incoming.length - fresh[boundary].i)
    return current.slice();
  const start = previous.find((m) => m.id && m.id === fresh[0]?.id)?.i ?? (last && boundary < 0 ? past.length : 0);
  const prefix = past.slice(0, start);
  if (!tail.length) return prefix.concat(incoming);
  const mine = turns(tail);
  // Match each local turn once, in sequence, allowing another tab's turns in between.
  let matched = 0;
  for (let k = boundary + 1; k < fresh.length && matched < mine.length; k++) {
    const a = mine[matched],
      b = fresh[k];
    if (a.text !== b.text) continue;
    const mineSaid = answers(tail.slice(a.i, mine[matched + 1]?.i));
    const said = mineSaid.at(-1);
    const got = answers(incoming.slice(b.i, fresh[k + 1]?.i)).at(-1);
    // (The service keeps the text between two calls apart. The stream gave it as one.)
    if (!said || (got && (got.startsWith(said) || said.endsWith(got)))) matched++;
    // The question is in history, but its reply is still incomplete.
    else if (k === fresh.length - 1 && (!got || mineSaid.some((t) => t.startsWith(got))))
      return prefix.concat(incoming.slice(0, b.i), tail.slice(a.i));
  }
  return prefix.concat(incoming, tail.slice(mine[matched]?.i ?? tail.length));
}
