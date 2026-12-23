// The agent conversation as the editor shows it, shared by the host (which
// keeps the transcript, so a reload picks it back up) and the shell (which
// renders it). The agent loop (agents/run.ts) folds its run into these small events,
// sends each one to its user's tabs over their event WebSocket, and both
// apply them with `reduce`. Tool calls an external agent makes through the
// API (`via: "external"`) land in the same transcript. A transcript is private to one person and one document: their
// tabs all show it, collaborators never see it.
//
// Each item has the time at which the server first had it (`at`, ms): the server puts it on the event (`stamp`),
// before `reduce`, for both kinds of agent (agents/run.ts, agents/person/sessions.ts). A thread from before the times
// has none: its lines show no time, and the lines of its work say the steps alone.
//
// A message sent while the agent works may wait (`Waiting`). It stays below the work until the agent has read it: what
// the agent does meanwhile goes above it. Its `read` puts it in its place; so does the turn's end, if the agent had it.
//
// What the panel shows of the agent's work (`role`, `stretches`, `stretchLine`): a call or a thought is a step. The
// steps between two lines that stay (a message, an error, a call the person must see or answer) are a stretch. While
// the agent is in a stretch, each of its steps has a line. When it ended, the steps fold behind one line, "Worked
// for 7m 14s · 9 steps", which the person can open (client/agent/agent-chat.ts).

import type { FileRef } from "../../shared/attach";

/** A tool call's state; "asking": it waits for the person's Approve (`detail` says what it would do, `call` is the call). */
export type ToolStatus = "running" | "asking" | "done" | "error";

/** A tool call as the model made it: the tool's name, and its arguments (its `op` among them). */
export interface ToolCall {
  tool: string;
  args: Record<string, unknown>;
}

/** One choice button on a permission card (e.g. Allow once, Always allow, Allow all this session, Deny). */
export interface AskChoice {
  readonly id: string;
  readonly label: string;
  readonly kind?: "allow" | "always" | "deny";
}

/** When the server first had an item (ms); none in a thread from before the times. */
interface Timed {
  at?: number;
}

/**
 * A call's times, beside `at`: `end`, when it ended; `asked`, since when it waits for the person's answer; `waited`,
 * how long it waited in all (ms). The wait is the person's time, not the agent's work.
 */
interface CallTimes extends Timed {
  end?: number;
  asked?: number;
  waited?: number;
}

/**
 * What a message of the person's waits for, below the agent's work:
 * - turn: the agent can't take it now. Erga keeps it, and sends it when the turn (or the call) ends, or the agent is back;
 * - sent: the agent was given it, and has not said that it has it;
 * - step: the agent has it, and reads it when the step under way ends.
 */
export type Waiting = "turn" | "sent" | "step";

export type LogItem =
  /**
   * `files`: what was attached, as the log shows it; `id`: the sending tab's own id for it (client/agent/sends.ts);
   * `waiting`: the agent has not read it yet.
   */
  | ({ kind: "user"; text: string; files?: FileRef[]; id?: string; waiting?: Waiting } & Timed)
  | ({ kind: "assistant"; text: string } & Timed)
  | ({ kind: "thinking"; text: string } & Timed)
  | ({
      kind: "tool";
      id: string;
      name: string;
      path: string | null;
      status: ToolStatus;
      detail?: string;
      call?: ToolCall;
      choices?: readonly AskChoice[];
      image?: string;
      via?: "external";
    } & CallTimes)
  | ({ kind: "error"; text: string } & Timed);

export type LogEvent =
  | ({ t: "user"; text: string; files?: FileRef[]; id?: string; waiting?: Waiting } & Timed)
  /** What the message `id` waits for now. */
  | { t: "waits"; id: string; waiting: Waiting }
  /** The agent has read the message `id`, which waited, and those that waited before it. */
  | { t: "read"; id: string }
  | ({ t: "text"; delta: string } & Timed)
  | ({ t: "thinking"; delta: string } & Timed)
  | ({
      t: "tool";
      id: string;
      name: string;
      path: string | null;
      status: ToolStatus;
      detail?: string;
      call?: ToolCall;
      choices?: readonly AskChoice[];
      image?: string;
      via?: "external";
    } & Timed)
  | ({ t: "error"; text: string } & Timed)
  | { t: "busy"; busy: boolean }
  /** How many of the agent's changes "Undo the agent's change" can take back. */
  | { t: "undoable"; count: number; redo: number }
  | { t: "reset" };

export interface Log {
  items: LogItem[];
  busy: boolean;
  undoable: number;
}

/** A connected agent names its thread. The embedded agent reuses its name on reset, so check the
 * beginning of an existing conversation too. A second failed message can follow the first one's retry. */
export function sameConversation(
  target: { thread: string; choice: string | null; first: number | null },
  thread: string | undefined,
  choice: string | null | undefined,
  log: Log
): boolean {
  return target.thread == thread && target.choice === choice && (target.first == null || target.first === log.items[0]?.at);
}

type UserItem = Extract<LogItem, { kind: "user" }>;
export const waits = (item: LogItem | undefined): item is UserItem => item?.kind == "user" && !!item.waiting;
/** Where the agent's next line goes: the log's end, or before the messages that wait there. */
export function endOf({ items }: Pick<Log, "items">): number {
  let end = items.length;
  while (waits(items[end - 1])) end--;
  return end;
}

export const emptyLog = (): Log => ({ items: [], busy: false, undoable: 0 });

/**
 * Why a turn that just ended left no reply, in one short sentence (a comment's thread shows it: page-runtime/room/comments.ts):
 * it stopped on an error, it waits for the person's answer to a call, or it just ended.
 */
export function turnEnded(log: Log): string {
  // A message that the turn never read comes after the turn's last line, though it is older: the turn is above it.
  let last = log.items.length - 1;
  while (log.items[last]?.kind == "user") last--;
  const unread = (log.items[last]?.at ?? 0) > (log.items[last + 1]?.at ?? Infinity);
  const items = unread ? log.items.slice(0, last + 1) : log.items;
  const turn = items.slice(items.map((i) => i.kind).lastIndexOf("user") + 1);
  const error = turn.filter((i) => i.kind == "error").at(-1);
  if (error) return `It stopped: ${error.text.trim().replace(/\.$/, "")}.`;
  if (turn.some((i) => i.kind == "tool" && i.status == "asking")) return "It waits for your answer in your agent panel.";
  return "Its turn ended with no reply here.";
}

/**
 * What item `i` is in the panel. A "line" stays: a message, an error, and a call that the person must see or answer
 * (one that waits for them; one that failed, until a later call on the same file works). A "step" is the agent's
 * work: any other call, and a thought. A thought with no text is "none".
 */
export function role(log: Log, i: number): "line" | "step" | "none" {
  const item = log.items[i];
  if (item.kind == "thinking") return item.text.trim() ? "step" : "none";
  if (item.kind != "tool" || item.status == "asking") return "line";
  if (item.status != "error") return "step";
  const past =
    item.path != null &&
    log.items
      .slice(i + 1)
      .some((x) => x.kind == "tool" && x.status == "done" && x.path == item.path && (x.name == item.name || x.name == "write"));
  return past ? "step" : "line";
}

/** A thought's one line while it runs: its last line with text. */
export const lastLine = (text: string): string => text.trimEnd().split("\n").at(-1)!.trim();

/** The steps between two lines that stay: the items from `from` up to `to`. */
export interface Stretch {
  from: number;
  to: number;
  /** How many steps, and how many of them are calls. */
  steps: number;
  calls: number;
  /** The agent is in it: each step has a line, and the stretch has none. */
  live: boolean;
  /**
   * How long it took (ms): from its first step to the line after it, less the time its calls waited for the person.
   * With no line after it, or the person's next message there, to its last step's end. Null while it is live, and
   * in a thread with no times.
   */
  ms: number | null;
}

/**
 * Computes every item's role in one O(N) reverse pass (identical to calling `role(log, i)` for every `i`, without
 * O(N²) forward scans when failed tool calls are present).
 */
export function planRoles(log: Log): ("line" | "step" | "none")[] {
  const items = log.items;
  const out = new Array<"line" | "step" | "none">(items.length);
  const doneByPath = new Map<string | null, Set<string>>();
  const writeByPath = new Set<string | null>();
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.kind == "thinking") {
      out[i] = item.text.trim() ? "step" : "none";
    } else if (item.kind != "tool" || item.status == "asking") {
      out[i] = "line";
    } else if (item.status == "error") {
      const seen = item.path != null ? doneByPath.get(item.path) : undefined;
      out[i] = item.path != null && (writeByPath.has(item.path) || seen?.has(item.name)) ? "step" : "line";
    } else {
      out[i] = "step";
      if (item.status == "done") {
        if (item.name == "write") writeByPath.add(item.path);
        let s = doneByPath.get(item.path);
        if (!s) {
          s = new Set();
          doneByPath.set(item.path, s);
        }
        s.add(item.name);
      }
    }
  }
  return out;
}

export function stretches(log: Log, precomputed?: readonly ("line" | "step" | "none")[]): Stretch[] {
  const roles = precomputed ?? planRoles(log);
  const out: Stretch[] = [];
  let cur: Stretch | null = null;
  const close = (next: LogItem | undefined) => {
    if (!cur) return;
    let first: number | undefined;
    let last = Number.NaN;
    let waited = 0;
    for (let j = cur.from; j < cur.to; j++) {
      if (roles[j] == "none") continue;
      const x = log.items[j];
      if (first === undefined) first = x.at;
      const t = (x.kind == "tool" ? x.end : undefined) ?? x.at;
      if (t != null && (Number.isNaN(last) || t > last)) last = t;
      if (x.kind == "tool" && x.waited) waited += x.waited;
    }
    const end = (next && next.kind != "user" ? next.at : undefined) ?? (Number.isNaN(last) ? undefined : last);
    cur.live = !next && log.busy;
    cur.ms = cur.live || first == null || end == null ? null : Math.max(0, end - first - waited);
    out.push(cur);
    cur = null;
  };
  for (let i = 0; i < log.items.length; i++) {
    const item = log.items[i];
    const r = roles[i];
    if (r == "line") {
      if (!waits(item)) close(item);
      continue;
    }
    if (r == "none") continue;
    cur ??= { from: i, to: i, steps: 0, calls: 0, live: false, ms: null };
    cur.to = i + 1;
    cur.steps++;
    if (item.kind == "tool") cur.calls++;
  }
  close(undefined);
  return out;
}

/** Thinking with no call leaves a line when it took longer than this (ms). */
export const THOUGHT_MIN = 5000;

/** A length of time as a line says it: "42s", "7m 14s", "1h 4m"; less than a second is "1s". */
export function span(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/**
 * The line of a stretch, or null for none: a stretch that runs has none (its steps show), and thinking with no call
 * has one only when it took more than THOUGHT_MIN. With no times, the steps alone.
 */
export function stretchLine(s: Stretch): string | null {
  if (s.live) return null;
  if (!s.calls) return s.ms != null && s.ms > THOUGHT_MIN ? `Thought for ${span(s.ms)}` : null;
  const steps = `${s.steps} ${s.steps == 1 ? "step" : "steps"}`;
  return s.ms == null ? steps : `Worked for ${span(s.ms)} · ${steps}`;
}

/** The start of the local day of a time (ms). */
const dayOf = (at: number): number => new Date(at).setHours(0, 0, 0, 0);

/**
 * The items that start a day, each with its day: for a thread with a line from before today, the first item of each
 * day. A thread that is all from today (or has no times) names no day.
 */
export function dayStarts(log: Log, now: number, precomputed?: readonly ("line" | "step" | "none")[]): { i: number; day: number }[] {
  const roles = precomputed ?? planRoles(log);
  const out: { i: number; day: number }[] = [];
  for (let i = 0; i < log.items.length; i++) {
    const item = log.items[i];
    if (item.at == null || roles[i] == "none") continue;
    const day = dayOf(item.at);
    if (day != out.at(-1)?.day) out.push({ i, day });
  }
  return out.some((d) => d.day != dayOf(now)) ? out : [];
}

/** A day's name: "Today", "Yesterday", or its date in the browser's form ("Mon, Nov 30"), with the year when it is another. */
export function dayName(day: number, now: number, locale?: string): string {
  const today = new Date(dayOf(now));
  if (day == today.getTime()) return "Today";
  if (day == new Date(today).setDate(today.getDate() - 1)) return "Yesterday";
  const year = new Date(day).getFullYear() == today.getFullYear() ? {} : ({ year: "numeric" } as const);
  return new Date(day).toLocaleDateString(locale, { weekday: "short", month: "short", day: "numeric", ...year });
}

/**
 * Whether the transcript's last line shows by itself that the agent works: an answer or thinking (they come word by
 * word), a call that runs, a call that waits for the person. If not, a turn under way has nothing to show for it: the
 * person's message alone (before the model's first word), a call that ended (before its next), an error that the run
 * got past. The panel says "Working…" then (client/agent/agent-chat.ts).
 */
export function showsWork(log: Log): boolean {
  let i = endOf(log) - 1;
  while (i >= 0 && role(log, i) == "none") i--;
  const last = log.items[i];
  if (!last) return false;
  return (
    last.kind == "assistant" || last.kind == "thinking" || (last.kind == "tool" && (last.status == "running" || last.status == "asking"))
  );
}

/** An argument's text on the card may be this long, on this many lines: the rest shows on a click. */
const CUT = { chars: 160, lines: 4 };
/** Characters that draw nothing, or that change the order of the text around them: the card writes each as its code. */
const UNSEEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;

/** What the card of a call that waits shows: all text, from the model, for the page to escape. */
export interface Asked {
  /** The tool's sentence for the call; null when it has none, or only the tool's own name. */
  says: string | null;
  /** The tool, and the operation of it that the call names. */
  head: string;
  /** Each other argument, in the call's order; `cut`: the start of a long text, which shows before a click. */
  args: { key: string; text: string; cut: string | null }[];
}

/**
 * The card of a call that waits for the person's Approve: the tool's sentence, and the call itself, whole. The
 * sentence is the server's words about the arguments; the arguments are what runs. A string shows as it is, any other
 * value as JSON.
 */
export function asked(item: { name: string; detail?: string; call?: ToolCall }): Asked {
  const { tool, args } = item.call ?? { tool: item.name, args: {} };
  const op = typeof args.op == "string" && args.op ? args.op : null;
  const seen = (s: string) => s.replace(UNSEEN, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  const says = seen(item.detail?.trim() ?? "");
  const own = [tool, op, item.name].some((n) => n?.toLowerCase() == says.toLowerCase());
  return {
    says: says && !own ? says : null,
    head: seen(op ? `${tool} ${op}` : tool),
    args: Object.entries(args)
      .filter(([key]) => !(op && key == "op"))
      .map(([key, value]) => {
        const text = seen(typeof value == "string" && value ? value : (JSON.stringify(value) ?? "undefined"));
        const start = text.split("\n").slice(0, CUT.lines).join("\n").slice(0, CUT.chars);
        return { key: seen(key), text, cut: start.length < text.length ? start : null };
      }),
  };
}

/**
 * The event with the time now, where it makes a line or changes a call: the server calls it before `reduce`, and
 * sends the tabs what it gives. More text of an answer or a thought that is there already gets no time.
 */
export function stamp(log: Log, ev: LogEvent, now = Date.now()): LogEvent {
  if (ev.t == "user" || ev.t == "error" || ev.t == "tool") return { ...ev, at: now };
  const last = log.items[endOf(log) - 1]?.kind;
  if ((ev.t == "text" && last != "assistant") || (ev.t == "thinking" && last != "thinking")) return { ...ev, at: now };
  return ev;
}

const timed = (at: number | undefined): Timed => (at == null ? {} : { at });

/** A call's times after an event: it keeps when it came; its wait for the person ends when its state is another. */
function callTimes(old: Extract<LogItem, { kind: "tool" }> | undefined, ev: Extract<LogEvent, { t: "tool" }>): CallTimes {
  const asked = ev.status != "asking" ? undefined : old?.status == "asking" ? old.asked : ev.at;
  const waited =
    (old?.waited ?? 0) + (old?.status == "asking" && ev.status != "asking" && old.asked != null && ev.at != null ? ev.at - old.asked : 0);
  return {
    ...timed(old ? old.at : ev.at),
    ...(ev.at != null && (ev.status == "done" || ev.status == "error") ? { end: ev.at } : {}),
    ...(asked == null ? {} : { asked }),
    ...(waited ? { waited } : {}),
  };
}

/** Applies one event in place; returns the index of the item it touched, or -1. */
export function reduce(log: Log, ev: LogEvent): number {
  const items = log.items;
  const end = endOf(log);
  const last = items[end - 1];
  const add = (item: LogItem, at = end) => {
    items.splice(at, 0, item);
    return at;
  };
  switch (ev.t) {
    case "user":
      return add(
        {
          kind: "user",
          text: ev.text,
          ...(ev.files?.length ? { files: ev.files } : {}),
          ...(ev.id ? { id: ev.id } : {}),
          ...(ev.waiting ? { waiting: ev.waiting } : {}),
          ...timed(ev.at),
        },
        ev.waiting ? items.length : end
      );
    case "waits": {
      const i = items.findIndex((x) => waits(x) && x.id == ev.id);
      if (i >= 0) (items[i] as UserItem).waiting = ev.waiting;
      return i;
    }
    case "read": {
      const i = items.findIndex((x) => waits(x) && x.id == ev.id);
      if (i < 0) return -1;
      for (const item of items.slice(end, i + 1)) if (waits(item)) delete item.waiting;
      return end;
    }
    case "text":
      if (last?.kind == "assistant") {
        last.text += ev.delta;
        return end - 1;
      }
      return add({ kind: "assistant", text: ev.delta, ...timed(ev.at) });
    case "thinking":
      if (last?.kind == "thinking") {
        last.text += ev.delta;
        return end - 1;
      }
      return add({ kind: "thinking", text: ev.delta, ...timed(ev.at) });
    case "tool": {
      const i = items.findIndex((x) => x.kind == "tool" && x.id == ev.id);
      const old = i >= 0 ? (items[i] as Extract<LogItem, { kind: "tool" }>) : undefined;
      const item: LogItem = {
        kind: "tool",
        id: ev.id,
        name: ev.name,
        path: ev.path,
        status: ev.status,
        ...(ev.detail !== undefined ? { detail: ev.detail } : {}),
        ...(ev.call !== undefined ? { call: ev.call } : {}),
        ...(ev.status == "asking" && ev.choices?.length ? { choices: ev.choices } : {}),
        ...(ev.image !== undefined ? { image: ev.image } : {}),
        ...(ev.via !== undefined ? { via: ev.via } : {}),
        ...callTimes(old, ev),
      };
      if (i >= 0) {
        items[i] = item;
        return i;
      }
      return add(item);
    }
    case "error":
      return add({ kind: "error", text: ev.text, ...timed(ev.at) });
    case "busy":
      log.busy = ev.busy;
      if (ev.busy || end == items.length) return -1;
      for (const item of items.slice(end)) if (waits(item) && item.waiting == "step") delete item.waiting;
      return end;
    case "undoable":
      log.undoable = ev.count;
      return -1;
    case "reset":
      items.length = 0;
      log.busy = false;
      return -1;
  }
}
