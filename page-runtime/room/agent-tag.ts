// "@agent" typed in the page's text, in the editor: keeps agent-tag-state.ts's state and does what its steps say.
// It hears each change and each move of the caret from the editor, reads the armed tag in the source, and gives its
// request to the window around the page (`o.send`: an anchor on the request's text, and its words), which sends it as
// the person's comment. Only that window can: this page's own scripts could say anything here.

import type * as Y from "yjs";
import * as M from "../../shared/manuscript";
import { ms } from "../../shared/browser/timescale";
import { anchorOf, anchorToJSON } from "../../contracts/page/anchors";
import type { PageUpdate } from "../../contracts/page/editor";
import { textIn } from "../../contracts/page/source";
import { TAG_LENGTH } from "../../shared/agent-tag";
import { initial, PAUSE_MS, step, tagsOf, type Effect, type Tag, type TagEvent } from "./agent-tag-state";
import { src, type EditorCore } from "./core";

export interface AgentTagOptions {
  /** The room's text of this page, which the request's anchor names; null before the room has it. */
  text: () => Y.Text | null;
  /** Gives request `id` to the window around the page. */
  send: (offer: { id: number; anchor: { start: string; end: string }; text: string }) => void;
  /** A tag's state changed: what shows it draws again. */
  changed: () => void;
}

export function watchAgentTags(ed: EditorCore, o: AgentTagOptions) {
  let state = initial;
  let timer = 0;

  const tagsAt = (pos: number): Tag[] => {
    const u = M.unitAt(ed.units, pos);
    return u ? tagsOf(u, src(ed)) : [];
  };
  /** The armed tag, as the source has it now. */
  const armed = () => (state.armed == null ? null : (tagsAt(state.armed).find((t) => t.at == state.armed) ?? null));

  /** Whether the caret is out of the armed tag's block, or has text between it and the tag's line or note. */
  function left(): boolean {
    const u = M.unitAt(ed.units, state.armed!),
      head = ed.state.selection.main.head,
      tag = armed();
    if (!u || M.unitAt(ed.units, head) != u) return true;
    if (!tag) return false;
    return head < tag.from ? !!textIn([u], head, tag.from) : head > tag.to && !!textIn([u], tag.to, head);
  }

  function send(e: TagEvent) {
    const next = step(state, e);
    state = next.state;
    for (const f of next.effects) run(f);
  }

  function run(f: Effect) {
    if (f.do == "pause") {
      clearTimeout(timer);
      timer = ed.win!.setTimeout(() => send({ type: "paused", n: f.n, tag: armed() }), ms(PAUSE_MS));
      return;
    }
    const text = o.text(),
      anchor = text && anchorOf(text, f.request.from, f.request.to);
    // (The room has no text yet: nothing went, and nothing waits.)
    if (anchor) {
      const { start, end } = anchorToJSON(anchor);
      o.send({ id: f.id, anchor: { start, end }, text: f.request.text });
    } else send({ type: "answered", id: f.id });
    o.changed();
  }

  const onUpdate = (u: PageUpdate) => {
    if (u.changes) {
      const span = ed.typedSpan;
      // The whole tags in what the person is typing: none in text that was pasted, or put back by an undo.
      const typed = u.remote
        ? null
        : span
          ? tagsAt(span.from)
              .filter((t) => t.at >= span.from && t.at + TAG_LENGTH <= span.to)
              .map((t) => t.at)
          : [];
      send({ type: "edit", changes: u.changes, typed });
    }
    if (state.armed != null && left()) send({ type: "left", tag: armed() });
  };
  ed.listeners.push(onUpdate);

  return {
    /** The window around the page answered request `id`. */
    answered(id: number) {
      send({ type: "answered", id });
      o.changed();
    },
    /** The tags whose requests are on their way: each one's "@" in the source. */
    sending: () => Object.values(state.sending),
    stop() {
      clearTimeout(timer);
      ed.listeners.splice(ed.listeners.indexOf(onUpdate), 1);
    },
  };
}

export type AgentTags = ReturnType<typeof watchAgentTags>;
