// The comment box's one state, in the window around the document's page (comment-box.ts draws it and does its IO).
// The page's open card asks for the box (page-runtime/room/comments-state.ts, boxOf): a new comment's, a reply's or an
// edit's, never with text. The person types in it here, where the page's scripts can't reach, and Enter sends it with
// the person's session. A new comment that "@agent" typed in the page's text started (`tag`) opens with the tag, and
// no other word: the person writes the rest, and sends it or doesn't. The page hears what was sent and the answer, and shows them in its card.
//
//   asked (another card) --> open, empty; an edit's: with its comment's text, which the window has from the server
//   (`text`: comment-box.ts keeps what each list and answer brought, and the page has every comment from there), so
//   no edit's box is ever open without its text
//   send --> (call) the page told "sent"; a comment's or a reply's box empties, and the card shows the comment at once
//        (a new comment's: the focus goes back to the page; a reply's box keeps it, for the next one)
//        --answered--> the page told; a new comment's box is its thread's box for a reply from then on (or from the
//        page's word for that box, when the page has the thread first), with what the person typed in it since; --failed--> the page told the reason, and the text goes back into its box
//   an edit sent: its text stays in its box until the page, which shows it as the comment, asks for another box
//   an edit sent unchanged: it closes, as it was (the page told "cancel"); refused, its box opens again with its text
//   cancel (Esc) --> closed, the page told, the focus back to the page; with words that are not sent in it (wordsIn),
//        the page is told alone: its card asks the person first (Discard, or Keep), and the page closes the box then.
//        The page hears that the box has such words, never which (comment-box.ts), so no press there loses them either.
//   ended (the person's agent's turn) --> the page told; while a comment is on its way, after its answer
//   attach (pictures dropped or pasted on a new comment's or a reply's box) --> they show in the box, and go with its
//        comment (at most IMAGES_MAX); with pictures, a comment may have no words. Refused files: the page told why.

import { tagHint } from "../../shared/agent-tag";
import type { AgentNote } from "../../shared/attribution";
import { COMMENT_IMAGES_MAX as IMAGES_MAX } from "../../shared/attach";

/** A picture in the box: its bytes, and their address in this window, for its thumbnail. */
export interface Pic {
  file: Blob;
  url: string;
}

/** What a new comment's box opens with: the mention that started it (its anchor's quote: "@agent", "@[login]") and a space; else nothing. */
export const startOf = (ask: Ask): string => (ask.act == "add" && ask.tag && ask.anchor ? ask.anchor.quote + " " : "");

/** The page's word for a box (the page's own, checked: comment-box.ts). */
export type Ask =
  | { card: ""; act: "add"; anchor: { start: string; end: string; quote: string } | null; about?: string; tag?: true; page?: string }
  | { card: string; act: "edit"; comment: string }
  | { card: string; act: "reply"; thread: string };

export type Action = Ask["act"];

export interface State {
  /** The box open now, for this card. */
  ask: Ask | null;
  /** An edit's box: the text it opened with (null: another box). */
  was: string | null;
  /** The cards whose text is on its way to the server. */
  busy: string[];
  /**
   * The last edit sent: its text, and the text its box opened with. Its card shows the text without a box until the
   * answer; refused, the box opens again with it.
   */
  held: { card: string; text: string; was: string } | null;
  /** The end of the agent's turn, heard while a comment was on its way: the page hears it after the answer. */
  ended: string | null;
  /** The pictures in the open box, which go with its comment. */
  pics: Pic[];
}

export type BoxEvent =
  /** `text`: an edit's comment's text. */
  | { type: "asked"; ask: Ask | null; focus: boolean; text: string | null }
  | { type: "send"; text: string }
  /** `text`: what the box holds. */
  | { type: "cancel"; text: string }
  /** `busy`: the person's agent is at work again, at the answer (a turn's end before it was another turn's). */
  | { type: "answered"; card: string; action: Action; thread: unknown; agent?: AgentNote; busy?: boolean }
  /** The person's agent ended a turn; `why`: what a thread that has no reply from it says. */
  | { type: "ended"; why: string }
  | { type: "failed"; card: string; action: Action; message: string; text: string; pics?: Pic[] }
  /** Pictures dropped or pasted on the box; `refused`: why some files are not. */
  | { type: "attach"; pics: Pic[]; refused?: string }
  | { type: "detach"; index: number };

/** What the page hears (frame.ts gives it to comments.ts). */
export type ToPage =
  | { type: "erga-comment-sent"; card: string; text: string }
  | { type: "erga-comment-answered"; card: string; action: Action; thread: unknown; agent?: AgentNote }
  | { type: "erga-comment-failed"; card: string; action: Action; message: string }
  /** `words`: the box stays open with them, and the page asks the person first. */
  | { type: "erga-comment-cancel"; card: string; words?: true }
  | { type: "erga-comment-turn"; why: string };

export type Effect =
  /** The box's text now. */
  | { do: "fill"; text: string }
  | { do: "focus" }
  /** The focus, if the box has it, back to the page. */
  | { do: "page" }
  /** `pics`: the pictures that go with it (none: no key). */
  | { do: "call"; ask: Ask; text: string; pics?: Pic[] }
  /** The box's pictures now. */
  | { do: "pics"; pics: Pic[] }
  | { do: "tell"; message: ToPage };

export const initial: State = { ask: null, was: null, busy: [], held: null, ended: null, pics: [] };

/** The pictures go: an effect only when the box had some. */
const unpic = (s: State): Effect[] => (s.pics.length ? [{ do: "pics", pics: [] }] : []);

/** The line at the bottom of a new comment's or a reply's box: how its words reach the agent. Edits have no hint. */
export const hintOf = (ask: Ask, handle?: string): string | null => (ask.act != "edit" ? tagHint(handle) : null);

/**
 * Whether the box holds words of the person's that are not sent: any in a new comment's or a reply's (more than the
 * tag that it opened with), and in an edit's other words than its comment's (an edit on its way holds what it sent).
 * An emptied box holds none.
 */
export function wordsIn(s: State, text: string): boolean {
  const ask = s.ask,
    words = text.trim();
  if (ask && ask.act != "edit" && s.pics.length) return true;
  if (!ask || !words) return false;
  if (ask.act == "edit") return !s.busy.includes(ask.card) && words != s.was;
  return words != startOf(ask).trim();
}

export function step(s: State, e: BoxEvent): { state: State; effects: Effect[] } {
  const done = (state: State, effects: Effect[] = []) => ({ state, effects });
  switch (e.type) {
    case "asked": {
      const same = !!e.ask && JSON.stringify(e.ask) == JSON.stringify(s.ask);
      if (same) return done(s, e.focus ? [{ do: "focus" }] : []);
      if (!e.ask) return done({ ...s, ask: null, was: null, pics: [] }, [{ do: "page" }, ...unpic(s)]);
      // The new comment's thread, which the page has before the answer (the document told of it): its box, the same one.
      if (s.ask?.card == "" && s.busy.includes("") && e.ask.act == "reply")
        return done({ ...s, ask: e.ask }, e.focus ? [{ do: "focus" }] : []);
      const held = s.held?.card == e.ask.card && !s.busy.includes(e.ask.card) ? s.held : null;
      if (held)
        return done({ ...s, ask: e.ask, was: held.was, held: null }, [{ do: "fill", text: held.text }, { do: e.focus ? "focus" : "page" }]);
      const text = e.ask.act == "edit" ? e.text : null,
        start = startOf(e.ask);
      return done({ ...s, ask: e.ask, was: text, pics: [] }, [
        { do: "fill", text: text ?? start },
        { do: e.focus ? "focus" : "page" },
        ...unpic(s),
      ]);
    }
    case "send": {
      const text = e.text.trim(),
        ask = s.ask,
        pics = ask?.act == "edit" ? [] : s.pics;
      if (!ask || (!text && !pics.length) || s.busy.includes(ask.card)) return done(s);
      if (ask.act == "edit" && text == s.was)
        return done({ ...s, ask: null, was: null }, [
          { do: "tell", message: { type: "erga-comment-cancel", card: ask.card } },
          { do: "page" },
        ]);
      return done(
        { ...s, busy: [...s.busy, ask.card], held: ask.act == "edit" ? { card: ask.card, text, was: s.was! } : s.held, pics: [] },
        [
          { do: "tell", message: { type: "erga-comment-sent", card: ask.card, text } },
          ...(ask.act == "edit" ? [] : [{ do: "fill", text: "" } as const]),
          // (The call first: it holds the pictures as the box lets them go, so their thumbnails' addresses stay.)
          { do: "call", ask, text, ...(pics.length ? { pics } : {}) },
          ...unpic(s),
          ...(ask.act == "add" ? [{ do: "page" } as const] : []),
        ]
      );
    }
    case "cancel":
      if (!s.ask || (s.ask.act == "edit" && s.busy.includes(s.ask.card))) return done(s);
      if (wordsIn(s, e.text)) return done(s, [{ do: "tell", message: { type: "erga-comment-cancel", card: s.ask.card, words: true } }]);
      return done({ ...s, ask: null, was: null, pics: [] }, [
        { do: "tell", message: { type: "erga-comment-cancel", card: s.ask.card } },
        { do: "page" },
        ...unpic(s),
      ]);
    case "answered": {
      const { type: _, busy: atWork, ...rest } = e;
      const busy = s.busy.filter((c) => c != e.card);
      // A turn that ended while this was on its way: it may have been this comment's, and quick. After the answer.
      const ended = busy.length ? s.ended : null;
      const turn: Effect[] =
        s.ended != null && !busy.length && !atWork ? [{ do: "tell", message: { type: "erga-comment-turn", why: s.ended } }] : [];
      // The new comment's box: its thread's, for a reply, as the page asks next (the same box: what is in it stays).
      const id = (e.thread as { id?: unknown } | null)?.id;
      const ask: Ask | null =
        e.action == "add" && s.ask?.card == "" && typeof id == "string" ? { card: id, act: "reply", thread: id } : s.ask;
      return done({ ...s, ask, busy, ended, held: s.held?.card == e.card ? null : s.held }, [
        { do: "tell", message: { type: "erga-comment-answered", ...rest } },
        ...turn,
      ]);
    }
    case "ended":
      if (s.busy.length) return done({ ...s, ended: e.why });
      return done(s, [{ do: "tell", message: { type: "erga-comment-turn", why: e.why } }]);
    case "failed": {
      const here = s.ask?.card == e.card && e.action != "edit",
        pics = here && e.pics?.length ? [...e.pics, ...s.pics].slice(0, IMAGES_MAX) : s.pics;
      const back: Effect[] = here ? [{ do: "fill", text: e.text }, ...(pics != s.pics ? [{ do: "pics", pics } as const] : [])] : [];
      return done({ ...s, busy: s.busy.filter((c) => c != e.card), ended: s.busy.length > 1 ? s.ended : null, pics }, [
        { do: "tell", message: { type: "erga-comment-failed", card: e.card, action: e.action, message: e.message } },
        ...back,
      ]);
    }
    case "attach": {
      const ask = s.ask;
      if (!ask || ask.act == "edit" || s.busy.includes(ask.card)) return done(s);
      const pics = [...s.pics, ...e.pics].slice(0, IMAGES_MAX),
        over = s.pics.length + e.pics.length > IMAGES_MAX ? `A comment has at most ${IMAGES_MAX} pictures.` : null,
        why = [e.refused, over].filter(Boolean).join(" ");
      return done({ ...s, pics }, [
        ...(pics.length != s.pics.length ? [{ do: "pics", pics } as const] : []),
        ...(why ? [{ do: "tell", message: { type: "erga-comment-failed", card: ask.card, action: ask.act, message: why } } as const] : []),
        { do: "focus" },
      ]);
    }
    case "detach": {
      const pics = s.pics.filter((_, i) => i != e.index);
      return pics.length == s.pics.length ? done(s) : done({ ...s, pics }, [{ do: "pics", pics }, { do: "focus" }]);
    }
  }
}
