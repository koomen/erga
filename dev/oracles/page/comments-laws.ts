// Erga Oracle for the page's comments (`page-runtime/room/comments-state.ts`): the state machine against its toy
// (dual real <-> toy differential), with the laws that hold a person's words. Imported by dev/oracles/page/runtime-laws.ts.

import { Arbitrary, Schema } from "effect";
import {
  agentOf as realCommentsAgentOf,
  boxOf as realCommentsBoxOf,
  initial as realCommentsInitial,
  step as realCommentsStep,
  type CommentEvent,
  type Thread,
} from "../../../page-runtime/room/comments-state.ts";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";
import { toyCommentsAgentOf, toyCommentsBoxOf, toyCommentsInitial, toyCommentsStep } from "./toy.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

const ANCHOR = { start: "AQ==", end: "Ag==", quote: "hi" };
/** A mention in the text: a typed tag's comment is on it. */
const TAG_ANCHOR = { start: "Aw==", end: "BA==", quote: "@agent" };
const makeThread = (id: string, ...texts: string[]): Thread => ({
  id,
  quote: "hi",
  anchor: ANCHOR,
  created_by: "ada",
  comments: texts.map((text, i) => ({
    id: `${id}c${i}`,
    by: "ada",
    ...(text.startsWith("bot:") ? { via: "agent" } : {}),
    text,
    at: "2026-01-01T00:00:00Z",
  })),
});

const CommentOpSchema = Schema.Union([
  Schema.Struct({ type: Schema.Literal("listed"), ids: Schema.Literals(["none", "t1", "t1t2", "t1bot", "t1hi", "t1t3hi"]) }),
  Schema.Struct({ type: Schema.Literal("show"), on: Schema.Boolean }),
  Schema.Struct({ type: Schema.Literal("compose") }),
  Schema.Struct({ type: Schema.Literal("cancel") }),
  Schema.Struct({ type: Schema.Literal("words"), on: Schema.Boolean }),
  Schema.Struct({ type: Schema.Literals(["discard", "keep"]) }),
  Schema.Struct({
    type: Schema.Literal("sent"),
    card: Schema.Literals(["", "t1", "e:t1c0", "e:t2c0"]),
    text: Schema.Literals([" ", "hi", "v2"]),
  }),
  Schema.Struct({
    type: Schema.Literal("edit"),
    thread: Schema.Literals(["t1", "t2", ""]),
    comment: Schema.Literals(["t1c0", "t2c0", ""]),
  }),
  Schema.Struct({ type: Schema.Literal("activate"), id: Schema.Literals(["none", "t1", "t2"]) }),
  Schema.Struct({ type: Schema.Literal("resolve"), id: Schema.Literals(["t1", "t2", ""]) }),
  Schema.Struct({ type: Schema.Literal("undo") }),
  Schema.Struct({ type: Schema.Literal("expired"), n: Schema.Literals([1, 2, 3]) }),
  Schema.Struct({
    type: Schema.Literal("answered"),
    action: Schema.Literals(["add", "reply", "edit", "resolve", "reopen"]),
    tid: Schema.Literals(["t1", "t2"]),
    card: Schema.Literals(["", "t1", "e:t1c0", "e:t2c0"]),
    agent: Schema.Literals(["none", "working", "refused"]),
  }),
  /** "@agent" typed in the text (or a mention picked): a compose on the mention, which stays in the text. */
  Schema.Struct({ type: Schema.Literal("typed") }),
  /** ⌘⌥M with no text selected, on a page that names what is (window.ergaAbout): a compose with no anchor. */
  Schema.Struct({ type: Schema.Literal("about") }),
  Schema.Struct({ type: Schema.Literal("ended"), why: Schema.Literals(["no reply"]) }),
  Schema.Struct({
    type: Schema.Literal("failed"),
    action: Schema.Literals(["add", "reply", "edit", "resolve", "reopen"]),
    tid: Schema.Literals(["t1", "t2"]),
    card: Schema.Literals(["", "t1", "e:t1c0"]),
  }),
]);

const CommentsHistorySchema = Schema.Struct({
  shown: Schema.Boolean,
  ops: Schema.Array(CommentOpSchema).check(Schema.isMinLength(1), Schema.isMaxLength(12)),
});

type CommentsHistory = typeof CommentsHistorySchema.Type;

function resolveCommentsHistory(h: CommentsHistory): { shown: boolean; events: readonly CommentEvent[] } {
  const events: CommentEvent[] = h.ops.map((op) => {
    switch (op.type) {
      case "listed":
        return {
          type: "listed",
          threads:
            op.ids === "none"
              ? []
              : op.ids === "t1"
                ? [makeThread("t1", "a")]
                : op.ids === "t1t2"
                  ? [makeThread("t1", "a"), makeThread("t2", "b")]
                  : op.ids === "t1hi"
                    ? [makeThread("t1", "a", "hi")]
                    : op.ids === "t1t3hi"
                      ? [makeThread("t1", "a"), makeThread("t3", "hi")]
                      : [makeThread("t1", "a", "bot:ok")],
        };
      case "compose":
        return { type: "compose", anchor: ANCHOR };
      case "activate":
        return { type: "activate", id: op.id === "none" ? null : op.id };
      case "answered":
        return {
          type: "answered",
          action: op.action,
          thread: makeThread(op.tid, "a", "new"),
          card: op.card,
          ...(op.agent === "working" ? { agent: { working: true } } : op.agent === "refused" ? { agent: { reason: "no key" } } : {}),
        };
      case "typed":
        return { type: "compose", anchor: TAG_ANCHOR, tag: true };
      case "about":
        return { type: "compose", anchor: null, about: "Selected: dot, at 1.50 s" };
      case "failed":
        return {
          type: "failed",
          action: op.action,
          message: "No.",
          card: op.card,
          thread: makeThread(op.tid, "a"),
        };
      default:
        return op;
    }
  });
  return { shown: h.shown, events };
}

function driveComments(
  plan: { shown: boolean; events: readonly CommentEvent[] },
  observe: (checkpoint: string, value: unknown) => void,
  initFn: typeof realCommentsInitial,
  stepFn: typeof realCommentsStep,
  boxFn: typeof realCommentsBoxOf,
  agentFn: typeof realCommentsAgentOf
): void {
  let s = initFn(plan.shown);
  const steps = plan.events.map((e) => {
    const prev = s;
    const r = stepFn(s, e);
    s = r.state;
    const box = boxFn(s);
    const agents = Object.fromEntries(s.threads.map((t) => [t.id, agentFn(s, t)]));
    if (e.type === "compose" && prev.editing && box?.act === "add") observe("reach", "compose-clears-editing");
    if (e.type === "expired" && prev.resolved && s.resolved) observe("reach", "stale-timer-ignored");
    if (e.type === "answered" && e.action === "edit" && prev.editing && s.editing) observe("reach", "stale-edit-answer-kept");
    if (e.type === "ended" && r.effects.some((x) => x.do === "refresh")) observe("reach", "agent-turn-ended");
    if (e.type === "sent" && !e.card && prev.draft?.tag && "" in s.sending && !r.effects.some((x) => x.do === "caret"))
      observe("reach", "typed-tag-stays-when-sent");
    if (e.type === "sent" && r.effects.some((x) => x.do === "caret")) observe("reach", "caret-after-the-sent-selection");
    if (e.type === "sent" && !e.card && prev.draft && !prev.draft.anchor && "" in s.sending && !r.effects.some((x) => x.do === "caret"))
      observe("reach", "comment-on-a-thing-moves-no-caret");
    if (
      e.type === "sent" &&
      e.card &&
      !e.card.startsWith("e:") &&
      prev.draft &&
      !prev.draft.tag &&
      e.card in s.sending &&
      !r.effects.length
    )
      observe("reach", "reply-sent-under-a-draft-moves-no-caret");
    if ((e.type === "cancel" || e.type === "activate") && prev.draft?.tag !== undefined && !s.draft)
      observe("reach", "typed-tag-stays-when-not-sent");
    if (e.type === "undo" && r.effects.some((x) => x.do === "call" && x.action === "reopen")) observe("reach", "resolve-undone");
    if (e.type === "sent" && prev.editing && !s.editing && boxFn(s)?.act === "reply") observe("reach", "edit-shows-at-once");
    if (e.type === "failed" && !prev.editing && s.editing) observe("reach", "refused-edit-reopens");
    if (e.type === "answered" && prev.after?.act === "edit" && !s.after && s.editing) observe("reach", "edit-pressed-on-its-way");
    if (e.type === "answered" && prev.after?.act === "resolve" && s.resolved?.thread.id === e.thread?.id)
      observe("reach", "resolve-pressed-on-its-way");
    if ((e.type === "cancel" || e.type === "activate") && prev.draft && "" in prev.sending && s.draft && s.after?.act === "open")
      observe("reach", "sent-card-stays");
    if ((e.type === "answered" || e.type === "listed") && prev.after?.act === "open" && !s.after && !s.draft && s.active === prev.after.id)
      observe("reach", "closed-when-it-came");
    if (e.type === "compose" && prev.draft && "" in prev.sending && s.draft === prev.draft && s.sending === prev.sending)
      observe("reach", "no-next-comment-yet");
    if (e.type === "failed" && e.action === "edit" && prev.draft && s.draft === prev.draft && r.effects.some((x) => x.do === "explain"))
      observe("reach", "refused-edit-leaves-the-draft");
    if (prev.after?.act === "open" && prev.after.edit && s.editing?.comment === prev.after.edit && !s.draft && !("" in s.sending))
      observe("reach", "edit-elsewhere-when-it-came");
    if (e.type === "listed" && Object.keys(prev.sending).some((card) => !(card in s.sending))) observe("reach", "sent-comment-listed");
    if (e.type === "answered" && (e.action === "add" ? !!prev.draft && !!s.draft : e.action === "reply" && (e.card ?? "") in s.sending))
      observe("reach", "late-answer-kept-the-next");
    if (e.type === "listed" && prev.after && !s.after && (s.editing || s.resolved)) observe("reach", "pressed-done-at-the-list");
    if (prev.after && !s.after && ["compose", "cancel", "edit", "activate", "resolve"].includes(e.type))
      observe("reach", `wait-ended-by-${e.type}`);
    const onItsWay = Object.keys(prev.sending);
    if (e.type === "listed" && onItsWay.length > 0 && onItsWay.every((card) => card in s.sending) && (!prev.draft || s.draft)) {
      observe("reach", "list-without-the-comment-keeps-it-on-its-way");
      if (prev.after && s.after) observe("reach", "list-without-the-comment-keeps-the-wait");
    }
    if (e.type === "listed" && prev.editing && !prev.after)
      observe("reach", s.editing ? "edit-open-through-a-list" : "edit-closed-with-its-thread");
    if (e.type === "activate" && prev.draft && prev.draft.tag === undefined && !("" in prev.sending))
      observe("reach", s.draft ? "click-away-keeps-the-draft" : "thread-opened-closes-the-draft");
    if (e.type === "activate" && prev.editing)
      observe("reach", s.editing ? "its-own-thread-keeps-the-edit" : "another-thread-closes-the-edit");
    if (e.type === "resolve" && prev.editing && s.editing && s.active === prev.active) observe("reach", "resolve-elsewhere-keeps-the-edit");
    if (e.type === "answered" && prev.after && s.after === prev.after) observe("reach", "wait-through-another-answer");
    const sameBox = JSON.stringify(boxFn(prev)) === JSON.stringify(box);
    if (e.type === "words" && !e.on && prev.words && box && sameBox) observe("reach", "emptied-box-stays-open");
    if (prev.words && !prev.asking && s.asking) observe("reach", `asks-before-${s.asking.type}`);
    if (e.type === "discard" && prev.asking && !sameBox) observe("reach", "discard-does-the-press");
    if ((e.type === "keep" || e.type === "cancel") && prev.asking && !s.asking && s.words && sameBox) observe("reach", `kept-by-${e.type}`);
    if (e.type === "activate" && e.id === null && prev.words && s.words && sameBox && (box?.act !== "add" || box.tag))
      observe("reach", `click-away-leaves-words-in-${box?.act === "add" ? "a-tag-box" : box?.act === "edit" ? "an-edit" : "a-reply"}`);
    if (e.type === "sent" && prev.words && !s.words && e.card in s.sending) observe("reach", "sent-box-has-no-words");
    if (prev.words && s.words && boxFn(prev)?.card === "" && box?.act === "reply") observe("reach", "words-go-with-the-new-thread");
    if (e.type === "failed" && e.action === "edit" && prev.words && s.words && !s.editing)
      observe("reach", "refused-edit-leaves-the-words");
    return { state: s, effects: r.effects, box, agents };
  });
  observe("steps", steps);
}

defineOracle({
  id: "page.comments-state",
  owns: ["page-runtime/room/comments-state.ts"],
  law: {
    id: "comments-state-machine",
    statement:
      "comments-state maintains exact thread/draft/editing/sending/asked state, monotonic resolve timers across undo/failed, compose clearing editing so boxOf opens add, edit answers closing editing only for the matching edit card, a sent comment that the server's list brings no longer on its way (it never shows twice), and its late answer leaving the next comment of its card alone. A comment sent shows at once: an edit sent closes its box (refused, it opens again, unless the person writes elsewhere by then: their text stays, and the page says the reason), a new comment on its way keeps its card (Esc, a click elsewhere or on another thread, and ✎ on another comment, are done when it has come; no next new comment before that), and ✎ or ✓ pressed on a comment on its way is done when its thread has it, at its answer or at the list that brings it, unless a newer press took its place: each of the person's presses does, and a list or another card's answer that does not bring the comment leaves it on its way with its waiting press. A new comment on a thing with no text (no anchor, in its page's words for the thing) moves no caret as it is sent. A click elsewhere keeps the box of a new comment that the person opened, and a click on a thread closes it. An open edit stays through a click on its own thread, ✓ on another thread and a list that has its thread; a click on another thread, or a list without its thread, closes it. A new comment that a mention put in the page's text started (\"@agent\" typed, or one picked from the \"@\" list) is on that mention and asks for a box that starts with it; sent or not (Esc, or a click elsewhere, which closes this draft alone), the text is left as typed. A new comment on a selection, sent, puts the page's caret after its text one time, before the page has the keys again (the next key takes none of the text, so the comment stays); a reply, an edit and a comment that a tag started move no caret. Words in the open box that are not sent (the window around the page says that it has some) are never lost to a press: a box that is emptied stays open; Esc, a click on another thread, ✎ elsewhere and a new comment on other text wait for the person's answer, Discard (the press is done) or Keep (Esc again keeps too); a click elsewhere leaves the box open, a typed tag's too; a box that sent its words has none, words typed in a new comment's box since it went stay with its thread's box, and a refused edit leaves a reply's words in their box.",
    authority: "page-runtime/room/comments-state.ts",
  },
  arbitrary: Arbitrary.schema(CommentsHistorySchema),
  resolve: resolveCommentsHistory,
  states: [
    "compose-clears-editing",
    "stale-timer-ignored",
    "stale-edit-answer-kept",
    "agent-turn-ended",
    "resolve-undone",
    "edit-shows-at-once",
    "refused-edit-reopens",
    "edit-pressed-on-its-way",
    "resolve-pressed-on-its-way",
    "sent-card-stays",
    "no-next-comment-yet",
    "refused-edit-leaves-the-draft",
    "closed-when-it-came",
    "edit-elsewhere-when-it-came",
    "sent-comment-listed",
    "late-answer-kept-the-next",
    "pressed-done-at-the-list",
    "wait-ended-by-compose",
    "wait-ended-by-cancel",
    "wait-ended-by-edit",
    "wait-ended-by-activate",
    "wait-ended-by-resolve",
    "list-without-the-comment-keeps-it-on-its-way",
    "list-without-the-comment-keeps-the-wait",
    "edit-open-through-a-list",
    "edit-closed-with-its-thread",
    "click-away-keeps-the-draft",
    "thread-opened-closes-the-draft",
    "its-own-thread-keeps-the-edit",
    "another-thread-closes-the-edit",
    "resolve-elsewhere-keeps-the-edit",
    "wait-through-another-answer",
    "typed-tag-stays-when-sent",
    "typed-tag-stays-when-not-sent",
    "caret-after-the-sent-selection",
    "reply-sent-under-a-draft-moves-no-caret",
    "comment-on-a-thing-moves-no-caret",
    "emptied-box-stays-open",
    "asks-before-compose",
    "asks-before-cancel",
    "asks-before-edit",
    "asks-before-activate",
    "discard-does-the-press",
    "kept-by-keep",
    "kept-by-cancel",
    "click-away-leaves-words-in-a-tag-box",
    "click-away-leaves-words-in-an-edit",
    "click-away-leaves-words-in-a-reply",
    "sent-box-has-no-words",
    "words-go-with-the-new-thread",
    "refused-edit-leaves-the-words",
  ],
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      {
        name: "stale-timer-compose-and-stale-edit-answer",
        enters: ["compose-clears-editing", "stale-timer-ignored", "stale-edit-answer-kept", "resolve-undone"],
        build: (): CommentsHistory => ({
          shown: true,
          ops: [
            { type: "listed", ids: "t1t2" },
            { type: "resolve", id: "t1" },
            { type: "undo" },
            { type: "resolve", id: "t2" },
            { type: "expired", n: 1 },
            { type: "failed", action: "resolve", tid: "t2", card: "" },
            { type: "failed", action: "reopen", tid: "t2", card: "" },
            { type: "listed", ids: "t1t2" },
            { type: "edit", thread: "t1", comment: "t1c0" },
            { type: "cancel" },
            { type: "edit", thread: "t1", comment: "t1c0" },
            { type: "compose" },
            { type: "edit", thread: "t1", comment: "t1c0" },
            { type: "sent", card: "e:t1c0", text: "v2" },
            { type: "cancel" },
            { type: "activate", id: "t2" },
            { type: "edit", thread: "t2", comment: "t2c0" },
            { type: "answered", action: "edit", tid: "t1", card: "e:t1c0", agent: "none" },
            { type: "resolve", id: "t2" },
            { type: "expired", n: 3 },
          ],
        }),
      },
      {
        name: "sent-shows-at-once-and-waits-for-its-answer",
        enters: [
          "caret-after-the-sent-selection",
          "edit-shows-at-once",
          "refused-edit-reopens",
          "edit-pressed-on-its-way",
          "resolve-pressed-on-its-way",
          "sent-card-stays",
          "no-next-comment-yet",
        ],
        build: (): CommentsHistory => ({
          shown: true,
          ops: [
            { type: "listed", ids: "t1t2" },
            { type: "edit", thread: "t1", comment: "t1c0" },
            { type: "sent", card: "e:t1c0", text: "v2" },
            { type: "failed", action: "edit", tid: "t1", card: "e:t1c0" },
            { type: "sent", card: "e:t1c0", text: "v2" },
            { type: "edit", thread: "t1", comment: "t1c0" },
            { type: "answered", action: "edit", tid: "t1", card: "e:t1c0", agent: "none" },
            { type: "compose" },
            { type: "sent", card: "", text: "hi" },
            { type: "cancel" },
            { type: "activate", id: "t1" },
            { type: "compose" },
            { type: "resolve", id: "" },
            { type: "answered", action: "add", tid: "t2", card: "", agent: "none" },
          ],
        }),
      },
      {
        name: "elsewhere-by-then",
        enters: ["refused-edit-leaves-the-draft", "wait-ended-by-activate"],
        build: (): CommentsHistory => ({
          shown: true,
          ops: [
            { type: "listed", ids: "t1t2" },
            // An edit on its way, a new comment begun, the edit refused: the new comment's card stays.
            { type: "edit", thread: "t1", comment: "t1c0" },
            { type: "sent", card: "e:t1c0", text: "v2" },
            { type: "compose" },
            { type: "failed", action: "edit", tid: "t1", card: "e:t1c0" },
            { type: "cancel" },
            // ✎ on a reply on its way, then a click on another thread: the reply's answer leaves the person there.
            { type: "activate", id: "t1" },
            { type: "sent", card: "t1", text: "hi" },
            { type: "edit", thread: "t1", comment: "" },
            { type: "activate", id: "t2" },
            { type: "answered", action: "reply", tid: "t1", card: "t1", agent: "none" },
          ],
        }),
      },
      {
        name: "closed-on-its-way",
        enters: ["closed-when-it-came"],
        build: (): CommentsHistory => ({
          shown: true,
          ops: [
            { type: "listed", ids: "t1" },
            { type: "compose" },
            { type: "sent", card: "", text: "hi" },
            // Esc, or a click elsewhere: its card closes when the comment has come.
            { type: "cancel" },
            { type: "answered", action: "add", tid: "t2", card: "", agent: "none" },
            { type: "compose" },
            { type: "sent", card: "", text: "hi" },
            // A click on another thread: that one opens then, here at the list that brings the comment.
            { type: "activate", id: "t1" },
            { type: "listed", ids: "t1t3hi" },
          ],
        }),
      },
      {
        name: "edit-elsewhere-on-its-way",
        enters: ["edit-elsewhere-when-it-came"],
        build: (): CommentsHistory => ({
          shown: true,
          ops: [
            { type: "listed", ids: "t1" },
            { type: "compose" },
            { type: "sent", card: "", text: "hi" },
            // ✎ on a comment of another thread: its box opens when the new comment has come, here at its answer.
            { type: "edit", thread: "t1", comment: "t1c0" },
            { type: "answered", action: "add", tid: "t2", card: "", agent: "none" },
          ],
        }),
      },
      {
        name: "each-newer-press-ends-a-wait",
        enters: ["wait-ended-by-cancel", "wait-ended-by-edit", "wait-ended-by-resolve", "wait-ended-by-compose"],
        build: (): CommentsHistory => ({
          shown: true,
          ops: [
            { type: "listed", ids: "t1t2" },
            { type: "activate", id: "t1" },
            { type: "sent", card: "t1", text: "hi" },
            // ✎ on the reply on its way waits. Esc, ✎ on another comment, ✓ on another thread, a new comment: each ends
            // the wait, and the reply's answer opens no box.
            { type: "edit", thread: "t1", comment: "" },
            { type: "cancel" },
            { type: "edit", thread: "t1", comment: "" },
            { type: "edit", thread: "t2", comment: "t2c0" },
            { type: "edit", thread: "t1", comment: "" },
            { type: "resolve", id: "t2" },
            { type: "edit", thread: "t1", comment: "" },
            { type: "compose" },
            { type: "answered", action: "reply", tid: "t1", card: "t1", agent: "none" },
          ],
        }),
      },
      {
        name: "lists-without-the-reply",
        enters: ["list-without-the-comment-keeps-it-on-its-way", "list-without-the-comment-keeps-the-wait"],
        build: (): CommentsHistory => ({
          shown: true,
          ops: [
            { type: "listed", ids: "t1hi" },
            { type: "activate", id: "t1" },
            // A reply with the words of a comment that its thread has already, and ✎ on it.
            { type: "sent", card: "t1", text: "hi" },
            { type: "edit", thread: "t1", comment: "" },
            // The same list again: the older comment is not the reply. A list with those words in another thread: not
            // it either. The reply stays on its way, and its ✎ waits, until its answer.
            { type: "listed", ids: "t1hi" },
            { type: "listed", ids: "t1t3hi" },
            { type: "answered", action: "reply", tid: "t1", card: "t1", agent: "none" },
          ],
        }),
      },
      {
        name: "lists-without-the-new-comment",
        enters: ["list-without-the-comment-keeps-it-on-its-way"],
        build: (): CommentsHistory => ({
          shown: true,
          ops: [
            { type: "listed", ids: "t1" },
            { type: "compose" },
            { type: "sent", card: "", text: "hi" },
            // Its words as a reply in a thread that was here, then a new thread with other words: neither is the new
            // comment's thread, and its card stays.
            { type: "listed", ids: "t1hi" },
            { type: "listed", ids: "t1t2" },
          ],
        }),
      },
      {
        name: "an-edit-open-at-a-list",
        enters: ["edit-open-through-a-list", "edit-closed-with-its-thread"],
        build: (): CommentsHistory => ({
          shown: true,
          ops: [
            { type: "listed", ids: "t1t2" },
            { type: "edit", thread: "t2", comment: "t2c0" },
            // The list with its thread: the box stays open. The list without it: closed.
            { type: "listed", ids: "t1t2" },
            { type: "listed", ids: "t1" },
          ],
        }),
      },
      {
        name: "clicks-with-a-draft-or-an-edit-open",
        enters: [
          "click-away-keeps-the-draft",
          "thread-opened-closes-the-draft",
          "its-own-thread-keeps-the-edit",
          "another-thread-closes-the-edit",
          "resolve-elsewhere-keeps-the-edit",
        ],
        build: (): CommentsHistory => ({
          shown: true,
          ops: [
            { type: "listed", ids: "t1t2" },
            // A new comment being written: a click elsewhere keeps it, a click on a thread closes it.
            { type: "compose" },
            { type: "activate", id: "none" },
            { type: "activate", id: "t1" },
            // An edit open: a click on its own thread, and ✓ on another, keep it; a click on another thread closes it.
            { type: "edit", thread: "t1", comment: "t1c0" },
            { type: "activate", id: "t1" },
            { type: "resolve", id: "t2" },
            { type: "undo" },
            { type: "activate", id: "t2" },
          ],
        }),
      },
      {
        name: "a-wait-through-another-cards-answer",
        enters: ["wait-through-another-answer"],
        build: (): CommentsHistory => ({
          shown: true,
          ops: [
            { type: "listed", ids: "t1" },
            { type: "activate", id: "t1" },
            { type: "sent", card: "t1", text: "hi" },
            { type: "edit", thread: "t1", comment: "" },
            // Another card's answer (an edit's, late): the ✎ on the reply still waits for the reply's own.
            { type: "answered", action: "edit", tid: "t1", card: "e:t1c0", agent: "none" },
          ],
        }),
      },
      {
        name: "pressed-on-its-way-and-listed-before-its-answer",
        enters: ["pressed-done-at-the-list"],
        build: (): CommentsHistory => ({
          shown: true,
          ops: [
            { type: "listed", ids: "t1" },
            { type: "activate", id: "t1" },
            { type: "sent", card: "t1", text: "hi" },
            // ✎ on the reply on its way: its box opens when the list brings it.
            { type: "edit", thread: "t1", comment: "" },
            { type: "listed", ids: "t1hi" },
            { type: "cancel" },
            { type: "compose" },
            { type: "sent", card: "", text: "hi" },
            // ✓ on the new comment on its way: its thread goes when the list brings it.
            { type: "resolve", id: "" },
            { type: "listed", ids: "t1t3hi" },
          ],
        }),
      },
      {
        name: "agent-asked-ended-and-replied",
        enters: ["agent-turn-ended"],
        build: (): CommentsHistory => ({
          shown: true,
          ops: [
            { type: "listed", ids: "t1" },
            { type: "answered", action: "reply", tid: "t1", card: "t1", agent: "working" },
            { type: "ended", why: "no reply" },
            { type: "listed", ids: "t1" },
            { type: "listed", ids: "t1bot" },
          ],
        }),
      },
      {
        name: "sent-comment-listed-before-its-answer",
        enters: ["sent-comment-listed", "late-answer-kept-the-next"],
        build: (): CommentsHistory => ({
          shown: true,
          ops: [
            { type: "listed", ids: "t1" },
            { type: "activate", id: "t1" },
            { type: "sent", card: "t1", text: "hi" },
            { type: "listed", ids: "t1hi" },
            // A second reply, sent before the first one's answer: the answer leaves it on its way.
            { type: "sent", card: "t1", text: "v2" },
            { type: "answered", action: "reply", tid: "t1", card: "t1", agent: "working" },
            { type: "compose" },
            { type: "sent", card: "", text: "hi" },
            { type: "listed", ids: "t1t3hi" },
            // A new comment's box, open before the answer of one that the list has: it stays open.
            { type: "listed", ids: "t1hi" },
            { type: "compose" },
            { type: "answered", action: "add", tid: "t1", card: "", agent: "none" },
          ],
        }),
      },
      {
        name: "comment-on-a-thing",
        enters: ["comment-on-a-thing-moves-no-caret"],
        build: (): CommentsHistory => ({
          shown: true,
          ops: [{ type: "about" }, { type: "sent", card: "", text: "hi" }],
        }),
      },
      {
        name: "tag-typed-in-the-text",
        enters: ["typed-tag-stays-when-sent", "typed-tag-stays-when-not-sent", "reply-sent-under-a-draft-moves-no-caret"],
        build: (): CommentsHistory => ({
          shown: true,
          ops: [
            { type: "listed", ids: "t1" },
            { type: "activate", id: "t1" },
            { type: "typed" },
            { type: "cancel" },
            { type: "typed" },
            { type: "activate", id: "none" },
            { type: "compose" },
            // (A reply's words that were on their way as the new comment's box opened: the caret is not theirs to move.)
            { type: "sent", card: "t1", text: "v2" },
            { type: "activate", id: "none" },
            { type: "typed" },
            { type: "sent", card: "", text: "hi" },
            { type: "answered", action: "add", tid: "t2", card: "", agent: "working" },
            { type: "typed" },
            { type: "sent", card: "", text: "v2" },
            { type: "sent", card: "", text: "v2" },
          ],
        }),
      },
      {
        name: "words-not-sent",
        enters: [
          "emptied-box-stays-open",
          "asks-before-compose",
          "asks-before-cancel",
          "asks-before-edit",
          "asks-before-activate",
          "discard-does-the-press",
          "kept-by-keep",
          "kept-by-cancel",
          "click-away-leaves-words-in-a-tag-box",
          "click-away-leaves-words-in-an-edit",
          "click-away-leaves-words-in-a-reply",
        ],
        build: (): CommentsHistory => ({
          shown: true,
          ops: [
            { type: "listed", ids: "t1t2" },
            // A new comment's box, typed in and emptied again: open as before. Esc then closes it with no question.
            { type: "compose" },
            { type: "words", on: true },
            { type: "words", on: false },
            { type: "cancel" },
            // With words: Esc asks, Esc again keeps them; a click elsewhere leaves the box; a click on a thread asks,
            // and Keep keeps; ✎ elsewhere asks, and Discard opens that edit.
            { type: "compose" },
            { type: "words", on: true },
            { type: "cancel" },
            { type: "cancel" },
            { type: "activate", id: "none" },
            { type: "activate", id: "t1" },
            { type: "keep" },
            { type: "edit", thread: "t1", comment: "t1c0" },
            { type: "discard" },
            // An edit with other words: a click elsewhere and one on its own thread keep it, a new comment asks, and
            // Discard starts it.
            { type: "words", on: true },
            { type: "activate", id: "none" },
            { type: "activate", id: "t1" },
            { type: "compose" },
            { type: "discard" },
            { type: "cancel" },
            // A reply with words: a click elsewhere leaves it, a click on another thread asks; the words gone, the question goes too, and the click
            // after it opens that thread. A tag's box with words stays through a click elsewhere, and Esc asks.
            { type: "activate", id: "t1" },
            { type: "words", on: true },
            { type: "activate", id: "none" },
            { type: "activate", id: "t2" },
            { type: "words", on: false },
            { type: "activate", id: "t2" },
            { type: "typed" },
            { type: "words", on: true },
            { type: "activate", id: "none" },
            { type: "cancel" },
            { type: "discard" },
          ],
        }),
      },
      {
        name: "words-through-a-send",
        enters: ["sent-box-has-no-words", "words-go-with-the-new-thread", "refused-edit-leaves-the-words"],
        build: (): CommentsHistory => ({
          shown: true,
          ops: [
            { type: "listed", ids: "t1" },
            // A new comment sent: its box is empty. Words typed in it since go with it to its thread, at the answer.
            { type: "compose" },
            { type: "words", on: true },
            { type: "sent", card: "", text: "hi" },
            { type: "words", on: true },
            { type: "answered", action: "add", tid: "t2", card: "", agent: "none" },
            { type: "cancel" },
            { type: "discard" },
            // An edit on its way, a reply begun in its thread, the edit refused: the reply's words stay in their box.
            { type: "edit", thread: "t1", comment: "t1c0" },
            { type: "sent", card: "e:t1c0", text: "v2" },
            { type: "words", on: true },
            { type: "failed", action: "edit", tid: "t1", card: "e:t1c0" },
          ],
        }),
      },
    ],
  },
  model: (plan) => {
    let s = toyCommentsInitial(plan.shown);
    return plan.events.map((e) => {
      const r = toyCommentsStep(s, e);
      s = r.state;
      return {
        state: s,
        effects: r.effects,
        box: toyCommentsBoxOf(s),
        agents: Object.fromEntries(s.threads.map((t) => [t.id, toyCommentsAgentOf(s, t)])),
      };
    });
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (p, observe) => driveComments(p, observe, realCommentsInitial, realCommentsStep, realCommentsBoxOf, realCommentsAgentOf),
    },
    {
      name: "toy",
      kind: "toy",
      drive: (p, observe) => driveComments(p, observe, toyCommentsInitial, toyCommentsStep, toyCommentsBoxOf, toyCommentsAgentOf),
    },
  ],
  check: (plan, trace, exp) => {
    const steps = obsOf(trace, "steps") as typeof exp;
    let lastTimer = 0;
    for (let i = 0; i < steps.length; i++) {
      // The server's list brought a comment in person that a card still shows as on its way: the comment shows twice.
      if (plan.events[i]!.type === "listed") {
        const { threads, sending, draft } = steps[i]!.state;
        const before = i ? steps[i - 1]!.state.threads : [];
        const had = new Set(before.flatMap((t) => t.comments.map((c) => c.id)));
        const twice = threads.find((t) => {
          const text = before.some((x) => x.id === t.id) ? sending[t.id] : draft ? sending[""] : undefined;
          return text !== undefined && t.comments.some((c) => !c.via && c.text === text && !had.has(c.id));
        });
        if (twice)
          return violation("comments-state-machine", `steps[${i}]`, "a sent comment that the list brought still showed as on its way", {
            actual: sending,
            expected: `no text of thread ${twice.id}'s new comment`,
          });
      }
      for (const ef of steps[i]!.effects) {
        if (ef.do === "timer") {
          if (ef.n <= lastTimer) {
            return violation("comments-state-machine", `steps[${i}]`, "resolve timer n was not strictly monotonic", {
              actual: ef.n,
              expected: `> ${lastTimer}`,
            });
          }
          lastTimer = ef.n;
        }
      }
      // Words that are not sent go only with the person's Discard, or as they are sent: no press of theirs closes
      // their box or gives its place to another, and a box that is emptied stays open.
      const before = i ? steps[i - 1]! : null;
      const moved = !!before && JSON.stringify(before.box) !== JSON.stringify(steps[i]!.box);
      const press = ["compose", "cancel", "edit", "activate", "words", "keep"].includes(plan.events[i]!.type);
      if (before && moved && press && (before.state.words || plan.events[i]!.type === "words"))
        return violation(
          "comments-state-machine",
          `steps[${i}]`,
          "a box with words that were not sent, or one just emptied, closed or changed",
          {
            actual: steps[i]!.box,
            expected: before.box,
          }
        );
      if (steps[i]!.state.editing && steps[i]!.state.draft) {
        return violation("comments-state-machine", `steps[${i}]`, "both editing and draft were active simultaneously", {
          actual: steps[i]!.state,
          expected: "mutually exclusive",
        });
      }
    }
    return differs("comments-state-machine", "steps", steps, exp, "comments-state diverged from model") ?? pass;
  },
  calibrations: [
    {
      name: "non-monotonic-timer-caught",
      law: "comments-state-machine",
      difference: "strictly monotonic",
      history: "stale-timer-compose-and-stale-edit-answer",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "steps"
            ? {
                checkpoint: o.checkpoint,
                value: (o.value as { effects: { do: string; n?: number }[] }[]).map((r, i) =>
                  i === 3 ? { ...r, effects: r.effects.map((e) => (e.do === "timer" ? { ...e, n: 1 } : e)) } : r
                ),
              }
            : o
        ),
    },
  ],
  determinism: true,
  differential: {
    against: ["real", "toy"],
    project: (trace) => obsOf(trace, "steps"),
  },
});
