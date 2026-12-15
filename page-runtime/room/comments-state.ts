// The comments' one state on the page (comments.ts draws it and does its IO): the page's open threads, whether they're
// shown, the thread in use, the new comment being written, and the thread just resolved, which Undo reopens for a few
// seconds. Each call's answer and the undo's timer come back as events.
//
// The box a person types in is not the page's: the window around it draws it (client/common/comment-box.ts), where
// the open card has its place (boxOf), sends the comment with the person's session, and tells this page what it sent
// and the answer. So `sent`, `answered` and `failed` of add, reply and edit come from there.
//
//   listed: the server's open threads (after each change the document tells of: frame.ts)
//   compose --sent--> on its way --answered--> the new thread, in use
//   sent: the text shows in its card at once, as the comment it will be (comments.ts), and the answer changes nothing
//   that shows. A new comment's: the page has the keys again, with the caret after the comment's text (caret), so the
//   next key takes none of it (Pete's Backspace took the text that was still selected, and its comment). On an
//   error, the reason shows over its box, which has the text again (a card's key: its thread's id, "" for the new
//   comment's, editKey for an edit's). A new comment on its way keeps its card open: Esc, a click
//   elsewhere, a click on another thread and ✎ on another comment are done when it has come (`after`); no next new
//   comment before that.
//   A press after one that waits takes its place: the person is elsewhere by then.
//   on its way --listed, with the comment--> as its thread has it: a comment never shows twice (the document tells of
//   it before its call's answer comes, which waits for the agent that an @agent in it asks)
//   ✎ or ✓ on a comment on its way: done when its thread has it, at its answer or at the list with it (`after`)
//   edit (✎, one's own comment) --> its box in its place --sent--> as edited, at once --answered--> the same
//                                                   --cancel--> as it was         --failed--> its box again
//   answered with @agent: the thread shows the person's agent at work, or why it didn't start, until its reply comes;
//   ended (the agent's turn) --> (the threads read again) --listed--> no reply in the thread: why, in its place
//   compose with a tag ("@agent" typed in the page's text: agent-tag.ts): the box starts with the tag (boxOf);
//   --sent--> the typed tag goes out of the text (untag); --cancel, or a click elsewhere--> the text stays as typed
//   resolve --> gone, with "Resolved · Undo" --undo--> (reopen) --answered--> back
//                                            --expired--> the pill goes
//   words in the open box, not sent (`words`: the window says that it has some, never which): a box that is emptied
//   stays open, as any box does. A press that would close it, or give its place to another card's (Esc, a click on
//   another thread, ✎ elsewhere, a new comment on other text), asks first (`asking`: the card shows Discard and Keep);
//   --discard--> the press is done; --keep, or Esc again--> the box as it was. A click elsewhere leaves it open.

import type { AgentNote } from "../../shared/attribution";
import type { AnchorJSON } from "../../contracts/page/anchors";

/** A comment, as the server sends it (document/api/comments.ts). */
export interface Comment {
  id: string;
  by: string;
  via?: string;
  text: string;
  /** Its pictures (their ids: their bytes' sha-256). */
  images?: { id: string; type: string; size: number }[];
  at: string;
  /** When it was last edited. */
  edited_at?: string;
}

/** An open thread, as the server sends it. */
export interface Thread {
  id: string;
  quote: string;
  anchor: AnchorJSON | null;
  created_by: string;
  /** A suggestion: what would take the quote's place. */
  replace?: string;
  comments: Comment[];
}

export interface State {
  threads: Thread[];
  /** The shell's word (erga-comments): highlights and cards shown. */
  shown: boolean;
  /** The thread in use: its highlight stronger, its card with Reply. */
  active: string | null;
  /**
   * The new comment being written, on this text. `tag`: "@agent" typed in the text started it; where that is, to take
   * out when the comment goes. No anchor: on a thing of the page's with no text, in the page's words for it (`about`).
   */
  draft: { anchor: AnchorJSON | null; about?: string; tag?: AnchorJSON } | null;
  /** The comment open for editing, in its thread. */
  editing: { thread: string; comment: string } | null;
  /** The text each card sent, until the server answers: it shows in the card as its comment. (An edit's key: "e:" and its comment.) */
  sending: Record<string, string>;
  /**
   * ✎ or ✓ pressed on the comment that this card sent, before its answer: done when its thread has it. For the new
   * comment's card also "open": Esc or a click elsewhere (null), or a click on another thread (its id).
   */
  after: { card: string; act: "edit" | "resolve" } | { card: ""; act: "open"; id: string | null; edit: string | null } | null;
  /** Each card's text the server refused, with its reason: the text is back in its box. */
  errors: Record<string, string>;
  /** The open box has words of the person's that are not sent (an edit's: other words than its comment's). */
  words: boolean;
  /** The press that would lose those words: it waits for the person's Discard or Keep. */
  asking: Press | null;
  /** The thread just resolved, while Undo can reopen it; `n` counts resolves, for the timer's end. */
  resolved: { thread: Thread; n: number } | null;
  /** Monotonic resolve counter so stale timers from undone or failed resolves never match a newer resolve. */
  resolveSeq: number;
  /**
   * Each thread whose agent this tab's person asked (@agent): their comment; why there is no reply (it didn't start, or
   * its turn ended); and, while the threads are read again after the turn's end, why that would be.
   */
  asked: Record<string, { after: string; reason?: string; ending?: string }>;
}

/** The box the open card asks the window around the page for: a new comment's (`tag`: it starts with "@agent"), an edit's, or a reply's. */
export type Box =
  | { card: ""; act: "add"; anchor: AnchorJSON | null; about?: string; tag?: true }
  | { card: string; act: "edit"; comment: string }
  | { card: string; act: "reply"; thread: string };

export type Action = "add" | "reply" | "edit" | "resolve" | "reopen";

/** A press that closes the open box, or gives its place to another card's. */
export type Press = Extract<CommentEvent, { type: "compose" | "cancel" | "edit" | "activate" }>;

export type CommentEvent =
  | { type: "listed"; threads: Thread[] }
  | { type: "show"; on: boolean }
  /** The Comment button, or ⌘⌥M, on a selection; or "@agent" typed in the text (`tag`: as the draft's). */
  | { type: "compose"; anchor: AnchorJSON | null; about?: string; tag?: AnchorJSON }
  /** Esc: the new comment closes, or the thread in use. */
  | { type: "cancel" }
  /** The window around the page: the open box has words that are not sent, or none. */
  | { type: "words"; on: boolean }
  /** The person's answer to `asking`. */
  | { type: "discard" }
  | { type: "keep" }
  /** The box sent this card's text (the window around the page sends it, with the person's session). */
  | { type: "sent"; card: string; text: string }
  /** ✎ on one's own comment; `comment` "": the one that `thread`'s card ("": the new comment's) sent, on its way. */
  | { type: "edit"; thread: string; comment: string }
  | { type: "activate"; id: string | null }
  /** ✓ on a thread; `id` "": the new comment's, on its way. */
  | { type: "resolve"; id: string }
  | { type: "undo" }
  | { type: "expired"; n: number }
  /** A call's answer; `card`: the card whose text it sent; `agent`: what an @agent in it did. */
  | { type: "answered"; action: Action; thread: Thread | null; card?: string; agent?: AgentNote }
  /** The person's agent ended its turn (`why`: a sentence for a thread that has no reply from it). */
  | { type: "ended"; why: string }
  /** A call that failed: `card`, the card whose text it sent (add, reply); `thread`, the thread it changed (resolve, reopen). */
  | { type: "failed"; action: Action; message: string; card?: string; thread?: Thread };

export type Effect =
  | { do: "call"; action: "resolve" | "reopen"; thread: Thread }
  /** The undo's few seconds; their end is `expired` with this n. */
  | { do: "timer"; n: number }
  | { do: "explain"; message: string }
  /** The focus back to the page's text. */
  | { do: "focus" }
  /** The typed "@agent" that started the comment just sent goes out of the text. */
  | { do: "untag"; tag: AnchorJSON }
  /** The page's caret goes after the text of the comment just sent: the next key takes none of it. */
  | { do: "caret"; after: AnchorJSON }
  /** The server's threads again (a reply may have come just before the turn's end). */
  | { do: "refresh" };

export const initial = (shown = true): State => ({
  threads: [],
  shown,
  active: null,
  draft: null,
  editing: null,
  sending: {},
  after: null,
  errors: {},
  words: false,
  asking: null,
  resolved: null,
  resolveSeq: 0,
  asked: {},
});

/** The key of an edit's text in `sending` and `errors`. */
export const editKey = (comment: string) => `e:${comment}`;

/** The box the open card has: the comment being edited, else the new comment, else a reply to the thread in use. */
export function boxOf(s: State): Box | null {
  if (s.editing) return { card: editKey(s.editing.comment), act: "edit", comment: s.editing.comment };
  if (s.draft) {
    const { anchor, about, tag } = s.draft;
    return { card: "", act: "add", anchor, ...(about ? { about } : {}), ...(tag ? { tag: true as const } : {}) };
  }
  if (s.active) return { card: s.active, act: "reply", thread: s.active };
  return null;
}

/** What a thread shows of the agent its person asked: at work, or why it didn't start; null once it replied, or unasked. */
export function agentOf(s: State, t: Thread): { reason?: string } | null {
  const a = s.asked[t.id];
  const at = a ? t.comments.findIndex((c) => c.id == a.after) : -1;
  if (!a || (at >= 0 && t.comments.slice(at + 1).some((c) => c.via))) return null;
  return a.reason == null ? {} : { reason: a.reason };
}

/** `r` without `key`. */
const without = <T>(r: Record<string, T>, key: string) => {
  const { [key]: _, ...rest } = r;
  return rest;
};

/** Puts a thread in the list, in place of the one with its id. */
const upsert = (threads: Thread[], t: Thread) =>
  threads.some((x) => x.id == t.id) ? threads.map((x) => (x.id == t.id ? t : x)) : [...threads, t];

/** `s.asked` after a comment with @agent in `thread`: the comment just written, last in it, is what the agent answers. */
function askedIn(s: State, thread: Thread, agent: AgentNote | undefined): State["asked"] {
  const mine = agent && thread.comments.at(-1);
  if (!mine) return s.asked;
  return { ...s.asked, [thread.id]: { after: mine.id, ...("reason" in agent ? { reason: `It didn't start: ${agent.reason}.` } : {}) } };
}

/** ✎ or ✓ that was pressed on a comment on its way (`after`): done, now that `thread` has it as `comment`. */
function pressed(s: State, after: NonNullable<State["after"]>, thread: string, comment: string | undefined) {
  if (after.act == "open")
    return step(s, after.id && after.edit ? { type: "edit", thread: after.id, comment: after.edit } : { type: "activate", id: after.id });
  if (after.act == "resolve") return step(s, { type: "resolve", id: thread });
  return comment ? step(s, { type: "edit", thread, comment }) : { state: s, effects: [] };
}

/** The person's presses: one takes the place of a press that waits for a comment on its way (`after`). */
const PRESSES = ["compose", "cancel", "edit", "activate", "resolve"];

const done = (state: State, effects: Effect[] = []) => ({ state, effects });
const box = (s: State) => JSON.stringify(boxOf(s));

export function step(was: State, e: CommentEvent): { state: State; effects: Effect[] } {
  const r = guarded(was, e),
    now = boxOf(r.state);
  // The words were the box's that was open: another box has none yet. (A new comment's box is its thread's, as it is.)
  const its = boxOf(was)?.card === "" && now?.act == "reply" && !was.threads.some((t) => t.id == now.thread);
  return its || box(r.state) == box(was) || !(r.state.words || r.state.asking)
    ? r
    : done({ ...r.state, words: false, asking: null }, r.effects);
}

/** A step, or the question before it: a press that would lose the words in the open box waits for the person's answer. */
function guarded(was: State, e: CommentEvent): { state: State; effects: Effect[] } {
  if (e.type == "words") return done(!boxOf(was) || was.words == e.on ? was : { ...was, words: e.on, asking: e.on ? was.asking : null });
  if (e.type == "keep") return done(was.asking ? { ...was, asking: null } : was);
  if (e.type == "discard") return was.asking ? move({ ...was, words: false, asking: null }, was.asking) : done(was);
  const r = move(was, e);
  if (!was.words || !(e.type == "compose" || e.type == "cancel" || e.type == "edit" || e.type == "activate") || box(r.state) == box(was))
    return r;
  // (Esc again keeps the words. A click elsewhere is no press on the box: it stays open.)
  if (was.asking && e.type == "cancel") return done({ ...was, asking: null });
  return done(e.type == "activate" && e.id == null ? was : { ...was, asking: e });
}

function move(was: State, e: Exclude<CommentEvent, { type: "words" | "keep" | "discard" }>): { state: State; effects: Effect[] } {
  const s = was.after && PRESSES.includes(e.type) ? { ...was, after: null } : was;
  switch (e.type) {
    case "listed": {
      // (The thread just resolved stays out, though the server's list came before its resolve.)
      const threads = e.threads.filter((t) => t.id != s.resolved?.thread.id);
      const has = (id: string | undefined) => threads.some((t) => t.id == id);
      // A comment on its way that a thread has now, and had not: its card shows it as the thread has it, one time.
      const came = (t: Thread, text: string) => {
        const old = s.threads.find((x) => x.id == t.id)?.comments ?? [];
        return t.comments.find((c) => !c.via && c.text == text && !old.some((o) => o.id == c.id));
      };
      const added = s.draft && "" in s.sending ? threads.find((t) => !s.threads.some((x) => x.id == t.id) && came(t, s.sending[""])) : null;
      const sending = Object.fromEntries(
        Object.entries(s.sending).filter(([card, text]) => (card ? !threads.some((t) => t.id == card && came(t, text)) : !added))
      );
      const next = {
        ...s,
        threads,
        sending,
        draft: added ? null : s.draft,
        active: added ? added.id : has(s.active ?? undefined) ? s.active : null,
        editing: has(s.editing?.thread) ? s.editing : null,
      };
      // (An agent that replied, or a thread that went: no more to show of it. A turn that ended with none: why.)
      const asked = Object.fromEntries(
        Object.entries(s.asked)
          .filter(([id]) => threads.some((t) => t.id == id && agentOf(next, t)))
          .map(([id, { ending, ...a }]) => [id, ending && a.reason == null ? { ...a, reason: ending } : a])
      );
      // ✎ or ✓ pressed on a comment on its way, which its thread has now: done. (The page has the focus since it went.)
      const after = s.after && !(s.after.card in sending) ? s.after : null;
      const its = after && (after.card ? threads.find((t) => t.id == after.card) : added);
      if (!after || !its) return done({ ...next, asked });
      return pressed({ ...next, asked, after: null }, after, its.id, came(its, s.sending[after.card])?.id);
    }
    case "show":
      return done({ ...s, shown: e.on, active: e.on ? s.active : null });
    case "compose":
      // (A new comment on its way keeps its card: no next one before it has come.)
      if (s.draft && "" in s.sending) return done(s);
      return done({
        ...s,
        draft: { anchor: e.anchor, ...(e.about ? { about: e.about } : {}), ...(e.tag ? { tag: e.tag } : {}) },
        errors: without(s.errors, ""),
        active: null,
        editing: null,
      });
    case "cancel":
      if (s.editing) return done({ ...s, editing: null, errors: without(s.errors, editKey(s.editing.comment)) });
      if (s.draft && "" in s.sending) return done({ ...s, after: { card: "", act: "open", id: null, edit: null } });
      if (s.draft) return done({ ...s, draft: null, errors: without(s.errors, "") }, [{ do: "focus" }]);
      if (s.active) return done({ ...s, active: null }, [{ do: "focus" }]);
      return done(s);
    case "sent": {
      const text = e.text.trim();
      if (!text || e.card in s.sending) return done(s);
      const errors = without(s.errors, e.card);
      const sending = { ...s.sending, [e.card]: text };
      if (e.card.startsWith("e:")) {
        if (!s.editing || editKey(s.editing.comment) != e.card) return done(s);
        // (Its comment shows as edited, and its thread has its box for a reply again.)
        return done({ ...s, editing: null, sending, errors });
      }
      if (!e.card && !s.draft) return done(s);
      // (A new comment: the focus back to the page's text, as its text goes; and the tag that started it, out of the
      // text. One on a selection: the caret after it.)
      const d = s.draft;
      const first: Effect[] = !d ? [] : d.tag ? [{ do: "untag", tag: d.tag }] : d.anchor ? [{ do: "caret", after: d.anchor }] : [];
      return done({ ...s, sending, errors, words: false, asking: null }, e.card ? [] : [...first, { do: "focus" }]);
    }
    case "edit": {
      if (!e.comment) return done(e.thread in s.sending ? { ...s, after: { card: e.thread, act: "edit" } } : s);
      const c = s.threads.find((t) => t.id == e.thread)?.comments.find((x) => x.id == e.comment);
      if (!c) return done(s);
      // (A new comment on its way keeps its card: this one's box opens when it has come.)
      if (s.draft && "" in s.sending) return done({ ...s, after: { card: "", act: "open", id: e.thread, edit: c.id } });
      if (editKey(c.id) in s.sending) return done({ ...s, after: { card: editKey(c.id), act: "edit" } });
      return done({ ...s, active: e.thread, draft: null, editing: { thread: e.thread, comment: c.id } });
    }
    case "activate":
      if (s.draft && "" in s.sending) return done({ ...s, after: { card: "", act: "open", id: e.id, edit: null } });
      // (A click elsewhere leaves a new comment's box open, but closes the one that a typed tag started.)
      return done({
        ...s,
        active: e.id,
        draft: e.id || s.draft?.tag ? null : s.draft,
        editing: s.editing?.thread == e.id ? s.editing : null,
      });
    case "resolve": {
      if (!e.id) return done("" in s.sending ? { ...s, after: { card: "", act: "resolve" } } : s);
      const thread = s.threads.find((t) => t.id == e.id);
      if (!thread) return done(s);
      const n = s.resolveSeq + 1;
      return done(
        {
          ...s,
          threads: s.threads.filter((t) => t.id != e.id),
          active: s.active == e.id ? null : s.active,
          editing: s.editing?.thread == e.id ? null : s.editing,
          resolved: { thread, n },
          resolveSeq: n,
        },
        [{ do: "call", action: "resolve", thread }, { do: "timer", n }, { do: "focus" }]
      );
    }
    case "undo": {
      if (!s.resolved) return done(s);
      const { thread } = s.resolved;
      return done({ ...s, threads: upsert(s.threads, thread), resolved: null }, [{ do: "call", action: "reopen", thread }]);
    }
    case "expired":
      return done(s.resolved?.n == e.n ? { ...s, resolved: null } : s);
    case "answered": {
      if (e.action == "resolve" || !e.thread) return done(s);
      // The comment just written: the last in the thread, as the answer has it.
      const last = e.thread.comments.at(-1);
      const asked = askedIn(s, e.thread, e.agent);
      // The list brought the comment before this answer (listed): the thread here is as new, or newer, and what its
      // card sends now, or a draft that is open, is another comment's.
      const here = (e.action == "add" || e.action == "reply") && !!last;
      if (here && s.threads.some((t) => t.id == e.thread!.id && t.comments.some((c) => c.id == last.id))) return done({ ...s, asked });
      const threads = upsert(s.threads, e.thread);
      const card = e.action == "add" ? "" : e.action == "reply" ? (e.card ?? e.thread.id) : e.card;
      if (card == null || e.action == "reopen") return done({ ...s, threads });
      const next = {
        ...s,
        threads,
        editing: s.editing && editKey(s.editing.comment) == card ? null : s.editing,
        sending: without(s.sending, card),
        after: s.after?.card == card ? null : s.after,
      };
      const state =
        e.action == "add" ? { ...next, asked, draft: null, active: e.thread.id } : e.action == "reply" ? { ...next, asked } : next;
      // ✎ or ✓ pressed before the answer: on the comment that the card sent (last in its thread; an edit's: its own).
      return s.after?.card == card ? pressed(state, s.after, e.thread.id, e.action == "edit" ? card.slice(2) : last?.id) : done(state);
    }
    case "ended": {
      const waiting = Object.entries(s.asked).filter(([, a]) => a.reason == null);
      if (!waiting.length) return done(s);
      const asked = { ...s.asked, ...Object.fromEntries(waiting.map(([id, a]) => [id, { ...a, ending: e.why }])) };
      return done({ ...s, asked }, [{ do: "refresh" }]);
    }
    case "failed": {
      const explain: Effect = { do: "explain", message: e.message };
      // A comment, a reply or an edit: the reason shows over its box, which has its text again. An edit's box opens
      // again, unless the person writes elsewhere by now: then the page says the reason, and ✎ has the box with it.
      if ((e.action == "add" || e.action == "reply" || e.action == "edit") && e.card != null) {
        const comment = e.action == "edit" ? e.card.slice(2) : null;
        const thread = comment && s.threads.find((t) => t.comments.some((c) => c.id == comment))?.id;
        const open = !!thread && !s.draft && !s.editing && !s.words && (s.active == null || s.active == thread);
        return done(
          {
            ...s,
            ...(open ? { active: thread, editing: { thread, comment: comment! } } : {}),
            sending: without(s.sending, e.card),
            after: s.after?.card == e.card ? null : s.after,
            errors: { ...s.errors, [e.card]: e.message },
          },
          e.action == "edit" && !open ? [explain] : []
        );
      }
      // A resolve that didn't happen: the thread comes back. A reopen that didn't: it goes again.
      if (e.action == "resolve" && e.thread)
        return done({ ...s, threads: upsert(s.threads, e.thread), resolved: s.resolved?.thread.id == e.thread.id ? null : s.resolved }, [
          explain,
        ]);
      if (e.action == "reopen" && e.thread) return done({ ...s, threads: s.threads.filter((t) => t.id != e.thread!.id) }, [explain]);
      return done(s, [explain]);
    }
  }
}
