// "@agent" typed in a page's text: the person asks their agent with the tag's line, or with the note it opens
// (shared/agent-tag.ts). The one state of it in the editor (agent-tag.ts keeps it and does its IO).
//
//   typed (the tag, whole, in the text being typed: never pasted text, an undo, or someone else's) --> armed
//   armed --paused (no key for PAUSE_MS) or left (the caret out of its line or note)--> sent, with its request
//         nothing but the tag there yet: a pause waits for more, and leaving it lets it go
//   sent: never armed again, though the typing goes on around it
//
// The window around the page sends the request as the person's comment on its text (client/shell/agent-tag.ts), so
// the agent's reply and its state are the thread's (comments-state.ts, tagOf).

import { MapMode, type ChangeSet } from "@codemirror/state";
import * as M from "../../shared/manuscript";
import { tagScope, tagsIn } from "../../shared/agent-tag";

/** How long the typing rests before an armed tag goes. */
export const PAUSE_MS = 2000;

/** A tag in a page's source: its "@", what it stands in (its line or note), and its request there (null: nothing to ask). */
export interface Tag {
  at: number;
  from: number;
  to: number;
  request: { from: number; to: number; text: string } | null;
}

/** Text an agent's tag never counts in. */
const CODE = new Set(["pre", "code", "kbd", "samp"]);

/** Whether `pos` of `node` is in code. */
function inCode(node: M.ElementNode, pos: number): boolean {
  for (const c of node.children) if (c.kind == "element" && c.from <= pos && pos < c.to) return CODE.has(c.tag) || inCode(c, pos);
  return false;
}

/** The tags in a block of the page's source: none in code, or in text that can't be edited. */
export function tagsOf(u: M.Unit, src: string): Tag[] {
  for (let n: M.ElementNode | null = u.node; n; n = n.parent) if (CODE.has(n.tag)) return [];
  // The block's text as the page shows it (a <br> between two of its runs is a new line), and where each run starts in it.
  let text = "";
  const starts: number[] = [];
  u.runs.forEach((r, i) => {
    if (i && /<br\b/i.test(src.slice(u.runs[i - 1].to, r.from))) text += "\n";
    starts.push(text.length);
    text += r.text;
  });
  /** The run that has character `k` of the text, and the source position of it. */
  const run = (k: number) => {
    let i = starts.length - 1;
    while (i > 0 && starts[i] > k) i--;
    return i;
  };
  const pos = (k: number, i = run(k)) => M.runPos(u.runs[i], k - starts[i]);
  return tagsIn(text).flatMap((k) => {
    const r = u.runs[run(k)];
    if (!r.editable || inCode(u.node, r.from)) return [];
    const { from, to, request: q } = tagScope(text, k);
    // (An end is after its last character, in that character's run.)
    const end = (e: number) => pos(e, run(e - 1));
    const request = q && { from: pos(q.from), to: end(q.to), text: text.slice(q.from, q.to).replace(/\u00a0/g, " ") };
    return [{ at: pos(k), from: pos(from), to: end(to), request }];
  });
}

export interface State {
  /** The tag the person typed (its "@" in the source) that waits for the typing to rest, or for the caret to leave it. */
  armed: number | null;
  /** The number of the pause that counts: an older one's end is nothing. */
  pause: number;
  /** Each request on its way, by its id: its tag. */
  sending: Record<number, number>;
  /** The tags that went, in this tab: none goes again. */
  sent: number[];
  /** The newest id given. */
  ids: number;
}

export type TagEvent =
  /** The source changed. `typed`: the whole tags in the text the person is typing (source.ts, TypedSpan); null: the change is from elsewhere. */
  | { type: "edit"; changes: ChangeSet; typed: number[] | null }
  /** Pause `n` ended; `tag`: the armed tag as it is now (null: it is no tag any more). */
  | { type: "paused"; n: number; tag: Tag | null }
  /** The caret is out of the armed tag's line or note. */
  | { type: "left"; tag: Tag | null }
  /** The window around the page answered request `id`. */
  | { type: "answered"; id: number };

export type Effect = { do: "pause"; n: number } | { do: "send"; id: number; request: NonNullable<Tag["request"]> };

export const initial: State = { armed: null, pause: 0, sending: {}, sent: [], ids: 0 };

export function step(s: State, e: TagEvent): { state: State; effects: Effect[] } {
  const done = (state: State, effects: Effect[] = []) => ({ state, effects });
  /** The armed tag goes, with its request. */
  const send = (request: NonNullable<Tag["request"]>) => {
    const id = s.ids + 1;
    return done({ ...s, armed: null, ids: id, sending: { ...s.sending, [id]: s.armed! }, sent: [...s.sent, s.armed!] }, [
      { do: "send", id, request },
    ]);
  };
  switch (e.type) {
    case "edit": {
      // (Text put in at a tag goes before it.)
      const at = (pos: number) => e.changes.mapPos(pos, 1);
      // (A sent tag whose text went is no tag: one typed in its place is new.)
      const sent = s.sent.flatMap((pos) => (e.changes.mapPos(pos, 1, MapMode.TrackAfter) == null ? [] : [at(pos)]));
      const next = {
        ...s,
        sent,
        sending: Object.fromEntries(Object.entries(s.sending).map(([id, pos]) => [id, at(pos)])),
        armed: e.typed?.filter((t) => !sent.includes(t)).at(-1) ?? (s.armed == null ? null : at(s.armed)),
      };
      // The person's own change: the pause starts again.
      if (!e.typed || next.armed == null) return done(next);
      return done({ ...next, pause: s.pause + 1 }, [{ do: "pause", n: s.pause + 1 }]);
    }
    case "paused":
      if (s.armed == null || e.n != s.pause || !e.tag?.request) return done(s);
      return send(e.tag.request);
    case "left":
      if (s.armed == null) return done(s);
      return e.tag?.request ? send(e.tag.request) : done({ ...s, armed: null });
    case "answered": {
      const { [e.id]: _, ...sending } = s.sending;
      return done({ ...s, sending });
    }
  }
}
