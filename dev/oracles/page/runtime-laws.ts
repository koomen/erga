// Erga Oracles for System 4 Page Runtime (`page-runtime/room/`):
//   - page-runtime/room/comments-state.ts (dual real <-> toy differential)
//   - page-runtime/room/history.ts (dual real <-> toy differential)
//   - page-runtime/room/file-handle.ts
//   - page-runtime/room/frame-state.ts & page-runtime/room/keeper-state.ts

import { Arbitrary, Schema } from "effect";
import * as Y from "yjs";
import { authors, putText, textAt } from "../../../document/model/content.ts";
import {
  agentOf as realCommentsAgentOf,
  boxOf as realCommentsBoxOf,
  initial as realCommentsInitial,
  step as realCommentsStep,
  type CommentEvent,
  type Thread,
} from "../../../page-runtime/room/comments-state.ts";
import { fileHandle, filePathOf } from "../../../page-runtime/room/file-handle.ts";
import {
  step as frameStep,
  type Editing as FrameEditing,
  type FrameEvent,
  type State as FrameState,
} from "../../../page-runtime/room/frame-state.ts";
import { keepStep, type Keeping } from "../../../page-runtime/room/keeper-state.ts";
import type { Author } from "../../../shared/author.ts";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";
import { toyCommentsAgentOf, toyCommentsBoxOf, toyCommentsInitial, toyCommentsStep } from "./toy.ts";
import "./room-helpers.ts";
import "./room-uploads-edits.ts";
import "./room-drop.ts";
import "./room-marks.ts";
import "./room-frame.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

// ===========================================================================
// ORACLE 1: Page comments state machine (`page-runtime/room/comments-state.ts`)
// ===========================================================================

const ANCHOR = { start: "AQ==", end: "Ag==", quote: "hi" };
const TAG = { start: "Aw==", end: "BA==", quote: "@agent" };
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
  /** "@agent" typed in the text: a compose with its tag, to take out of the text or to leave there. */
  Schema.Struct({ type: Schema.Literal("typed"), tag: Schema.Literals(["out", "stays"]) }),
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
        return { type: "compose", anchor: ANCHOR, tag: op.tag === "out" ? TAG : null };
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
    if (e.type === "sent" && box?.act === "add" && box.tag && r.effects.some((x) => x.do === "untag"))
      observe("reach", "typed-tag-out-when-sent");
    if (
      (e.type === "cancel" || e.type === "activate") &&
      prev.draft?.tag !== undefined &&
      !s.draft &&
      !r.effects.some((x) => x.do === "untag")
    )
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
      "comments-state maintains exact thread/draft/editing/sending/asked state, monotonic resolve timers across undo/failed, compose clearing editing so boxOf opens add, edit answers closing editing only for the matching edit card, a sent comment that the server's list brings no longer on its way (it never shows twice), and its late answer leaving the next comment of its card alone. A comment sent shows at once: an edit sent closes its box (refused, it opens again, unless the person writes elsewhere by then: their text stays, and the page says the reason), a new comment on its way keeps its card (Esc, a click elsewhere or on another thread, and ✎ on another comment, are done when it has come; no next new comment before that), and ✎ or ✓ pressed on a comment on its way is done when its thread has it, at its answer or at the list that brings it, unless a newer press took its place: each of the person's presses does, and a list or another card's answer that does not bring the comment leaves it on its way with its waiting press. A click elsewhere keeps the box of a new comment that the person opened, and a click on a thread closes it. An open edit stays through a click on its own thread, ✓ on another thread and a list that has its thread; a click on another thread, or a list without its thread, closes it. A new comment that \"@agent\" typed in the page's text started asks for a box that starts with the tag; sent, the typed tag goes out of the text one time (a tag alone in its paragraph stays), and not sent (Esc, or a click elsewhere, which closes this draft alone), the text is left as typed.",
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
    "typed-tag-out-when-sent",
    "typed-tag-stays-when-not-sent",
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
        name: "tag-typed-in-the-text",
        enters: ["typed-tag-out-when-sent", "typed-tag-stays-when-not-sent"],
        build: (): CommentsHistory => ({
          shown: true,
          ops: [
            { type: "listed", ids: "t1" },
            { type: "activate", id: "t1" },
            { type: "typed", tag: "out" },
            { type: "cancel" },
            { type: "typed", tag: "out" },
            { type: "activate", id: "none" },
            { type: "compose" },
            { type: "activate", id: "none" },
            { type: "typed", tag: "stays" },
            { type: "sent", card: "", text: "hi" },
            { type: "answered", action: "add", tid: "t2", card: "", agent: "working" },
            { type: "typed", tag: "out" },
            { type: "sent", card: "", text: "v2" },
            { type: "sent", card: "", text: "v2" },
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

// ===========================================================================
// ORACLE 4: Page file handles & safe path resolution (`page-runtime/room/file-handle.ts`)
// ===========================================================================

const FilePathProbeSchema = Schema.Struct({
  page: Schema.Literals(["index.html", "notes/a.html", "a/b/c.html"]),
  raw: Schema.Literals([
    "main.typ",
    "./data/a%20b.csv?x=1#y",
    "../main.tex",
    "/main.tex",
    "%2e%2e/secret.txt",
    "/%2e%2e/etc/passwd",
    "%2E%2E/out.txt",
    "sub/%2e%2e/%2e%2e/secret.txt",
    "..%5csecret.txt",
    "https://example.com/a.typ",
    "//example.com/a.typ",
    "",
    "/",
  ]),
  from: Schema.Literals([-5, 0, 2, 100]),
  to: Schema.Literals([0, 3, 5, 200]),
  insert: Schema.Literals(["", "X", "Paper"]),
});

type FilePathProbe = typeof FilePathProbeSchema.Type;

defineOracle({
  id: "page.file-handle",
  owns: ["page-runtime/room/file-handle.ts"],
  law: {
    id: "file-handle-safe-paths-and-edits",
    statement:
      "filePathOf rejects schemes, empty paths, and literal or percent-encoded/backslash '..' escapes above document root; fileHandle clamps replace bounds, stamps delete-only edits, suppresses self-echo, and delivers remote deltas or undefined on whole-file reset.",
    authority: "page-runtime/room/file-handle.ts",
  },
  arbitrary: Arbitrary.schema(FilePathProbeSchema),
  states: ["path-accepted", "path-traversal-rejected", "replace-clamped"],
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      {
        name: "percent-encoded-traversal-blocked",
        enters: ["path-traversal-rejected", "replace-clamped"],
        build: (): FilePathProbe => ({ page: "index.html", raw: "%2e%2e/secret.txt", from: 100, to: 5, insert: "X" }),
      },
      {
        name: "relative-query-decoded",
        enters: ["path-accepted", "replace-clamped"],
        build: (): FilePathProbe => ({ page: "notes/a.html", raw: "../main.tex", from: 2, to: 5, insert: "" }),
      },
    ],
  },
  model: (h) => {
    const resolveModel = (page: string, raw: string): string | null => {
      if (!raw || /^[a-z][a-z0-9+.-]*:|^\/\//i.test(raw)) return null;
      const out = raw.startsWith("/") ? [] : page.split("/").slice(0, -1);
      for (const seg of raw.split(/[?#]/)[0]!.split("/")) {
        let dec = seg;
        try {
          dec = decodeURIComponent(seg);
        } catch {}
        for (const p of dec.split(/[\\/]/)) {
          if (!p || p === ".") continue;
          if (p === "..") {
            if (!out.length) return null;
            out.pop();
          } else out.push(p);
        }
      }
      return out.join("/") || null;
    };
    const init = "= Title";
    const a = Math.max(0, Math.min(h.from, init.length));
    const b = Math.max(a, Math.min(h.to, init.length));
    const after = init.slice(0, a) + h.insert + init.slice(b);
    return {
      resolved: resolveModel(h.page, h.raw),
      after,
      stamped: b > a && !h.insert,
      missingHandle: true,
      selfEcho: 0,
      remoteDelta: [{ from: 0, to: 0, insert: "!" }],
      resetChangesUndefined: true,
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        const resolved = filePathOf(h.page, h.raw);
        if (resolved === null) observe("reach", "path-traversal-rejected");
        else observe("reach", "path-accepted");
        const doc = new Y.Doc();
        const me = { user: "ada", name: "Ada" } as Author;
        putText(doc, "main.typ", new Y.Text("= Title"));
        const missingHandle = fileHandle(doc, () => me, "missing.typ") === null;
        const handle = fileHandle(doc, () => me, "main.typ")!;
        let selfEcho = 0;
        const deltas: unknown[] = [];
        const stop = handle.subscribe((_txt, ch) => {
          deltas.push(ch);
        });
        handle.replace(h.from, h.to, h.insert);
        selfEcho = deltas.length;
        observe("reach", "replace-clamped");
        const after = handle.text;
        const stamped = authors(doc).get(String(doc.clientID))?.user === "ada";
        doc.transact(() => textAt(doc, "main.typ")!.insert(0, "!"), "remote");
        putText(doc, "main.typ", new Y.Text("reset"));
        stop();
        observe("out", {
          resolved,
          after,
          stamped,
          missingHandle,
          selfEcho,
          remoteDelta: deltas[0],
          resetChangesUndefined: deltas[1] === undefined,
        });
      },
    },
  ],
  check: (_h, trace, exp) => {
    const out = obsOf(trace, "out") as typeof exp;
    if (out.resolved !== null && out.resolved.split(/[\\/]/).includes("..")) {
      return violation("file-handle-safe-paths-and-edits", "resolved", "filePathOf returned '..' segment", {
        actual: out.resolved,
        expected: null,
      });
    }
    return differs("file-handle-safe-paths-and-edits", "out", out, exp, "file-handle diverged") ?? pass;
  },
  calibrations: [
    {
      name: "dotdot-escape-caught",
      law: "file-handle-safe-paths-and-edits",
      difference: "'..' segment",
      history: "percent-encoded-traversal-blocked",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out" ? { checkpoint: o.checkpoint, value: { ...(o.value as object), resolved: "../secret.txt" } } : o
        ),
    },
  ],
  determinism: true,
});

// ===========================================================================
// ORACLE 5: Frame & Keeper state machines (`frame-state.ts`, `keeper-state.ts`)
// ===========================================================================

const FrameAndKeeperSchema = Schema.Struct({
  frameOps: Schema.Array(
    Schema.Union([
      Schema.Struct({ type: Schema.Literal("told"), mode: Schema.Literals(["edit", "standby"]), key: Schema.Literals(["k1", "k2"]) }),
      Schema.Struct({ type: Schema.Literal("view") }),
      Schema.Struct({ type: Schema.Literal("loaded"), runOffset: Schema.Literals([-1, 0, 1]) }),
      Schema.Struct({ type: Schema.Literal("joined"), runOffset: Schema.Literals([-1, 0, 1]) }),
      Schema.Struct({ type: Schema.Literal("failed"), runOffset: Schema.Literals([-1, 0]) }),
      Schema.Struct({ type: Schema.Literal("reload") }),
      Schema.Struct({ type: Schema.Literal("reload-stopped") }),
      Schema.Struct({ type: Schema.Literal("flushed"), runOffset: Schema.Literals([-1, 0]) }),
    ])
  ).check(Schema.isMinLength(1), Schema.isMaxLength(12)),
  keeperOps: Schema.Array(Schema.Struct({ found: Schema.Literals(["none", "e1", "e2"]), base: Schema.Boolean })).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(8)
  ),
});

type FrameAndKeeperHistory = typeof FrameAndKeeperSchema.Type;

const mkMode = (mode: "edit" | "standby", key: string): FrameEditing =>
  ({ mode, key, room: "/r", page: "index.html", me: { user: "ada", name: "Ada" } }) as unknown as FrameEditing;

defineOracle({
  id: "page.frame-and-keeper-state",
  owns: ["page-runtime/room/frame-state.ts", "page-runtime/room/keeper-state.ts"],
  law: {
    id: "frame-run-isolation-and-keeper-epoch",
    statement:
      "frame-state ignores stale-run waits, cancels reload on reload-stopped/standby/view, and increments run on each fresh start; keeper-state clears foreign epochs on first write and permanently refuses once epoch changes.",
    authority: "page-runtime/room/frame-state.ts, page-runtime/room/keeper-state.ts",
  },
  arbitrary: Arbitrary.schema(FrameAndKeeperSchema),
  states: ["frame-editing", "frame-reloading", "frame-stale-ignored", "keeper-keeping", "keeper-refused"],
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      {
        name: "stale-run-ignored-and-keeper-epoch-refusal",
        enters: ["frame-editing", "frame-reloading", "frame-stale-ignored", "keeper-keeping", "keeper-refused"],
        build: (): FrameAndKeeperHistory => ({
          frameOps: [
            { type: "told", mode: "edit", key: "k1" },
            { type: "loaded", runOffset: -1 },
            { type: "loaded", runOffset: 0 },
            { type: "joined", runOffset: 0 },
            { type: "reload" },
            { type: "reload-stopped" },
            { type: "reload" },
            { type: "flushed", runOffset: 0 },
            { type: "view" },
          ],
          keeperOps: [
            { found: "e2", base: false },
            { found: "e1", base: true },
            { found: "e2", base: false },
            { found: "e1", base: false },
          ],
        }),
      },
    ],
  },
  model: (h) => {
    let fs: FrameState = { phase: "idle", run: 0 };
    const fTrace = h.frameOps.map((op) => {
      const ev: FrameEvent =
        op.type === "told"
          ? { type: "told", mode: mkMode(op.mode, op.key) }
          : "runOffset" in op
            ? { type: op.type, run: fs.run + op.runOffset }
            : op;
      let effects: string[] = [];
      if (ev.type === "view") {
        fs = { phase: "stopped", run: fs.run };
        effects = ["stop"];
      } else if (ev.type === "told") {
        if (!("mode" in fs)) {
          fs = { phase: "starting", run: fs.run + 1, mode: ev.mode };
          effects = ["start"];
        } else if (fs.phase === "standby" && ev.mode.mode === "edit") {
          fs = { ...fs, phase: "editing", mode: ev.mode };
          effects = ["edit"];
        } else if ((fs.phase === "editing" || fs.phase === "reloading") && ev.mode.mode !== "edit") {
          fs = { ...fs, phase: "standby", mode: ev.mode };
          effects = ["rest"];
        } else {
          fs = { ...fs, mode: ev.mode };
        }
      } else if (ev.type === "reload") {
        if (fs.phase === "editing") {
          fs = { ...fs, phase: "reloading" };
          effects = ["flush"];
        }
      } else if (ev.type === "reload-stopped") {
        if (fs.phase === "reloading") {
          fs = { ...fs, phase: "editing" };
          effects = ["keep"];
        }
      } else if (ev.run === fs.run) {
        if (ev.type === "loaded" && fs.phase === "starting") {
          fs = { ...fs, phase: "joining" };
          effects = ["join"];
        } else if (ev.type === "joined" && fs.phase === "joining") {
          fs = { ...fs, phase: fs.mode.mode === "edit" ? "editing" : "standby" };
          effects = fs.phase === "editing" ? ["edit"] : [];
        } else if (ev.type === "failed" && fs.phase === "joining") {
          effects = ["retry"];
        } else if (ev.type === "flushed" && fs.phase === "reloading") {
          effects = ["reload"];
        }
      }
      return { phase: fs.phase, run: fs.run, effects };
    });
    let ks: Keeping = "fresh";
    const kTrace = h.keeperOps.map((op) => {
      const found = op.found === "none" ? null : op.found;
      if (ks === "refused") return { state: ks, effects: [] as string[] };
      if (ks === "fresh") {
        ks = "keeping";
        return { state: ks, effects: found === "e1" ? ["record", "add"] : ["clear", "record", "add"] };
      }
      if (found !== "e1") {
        ks = "refused";
        return { state: ks, effects: [] as string[] };
      }
      return { state: ks, effects: op.base ? ["record", "add"] : ["add"] };
    });
    return { fTrace, kTrace };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        let fs: FrameState = { phase: "idle", run: 0 };
        const fTrace = h.frameOps.map((op) => {
          const ev: FrameEvent =
            op.type === "told"
              ? { type: "told", mode: mkMode(op.mode, op.key) }
              : "runOffset" in op
                ? { type: op.type, run: fs.run + op.runOffset }
                : op;
          if ("run" in ev && ev.run !== fs.run) observe("reach", "frame-stale-ignored");
          const r = frameStep(fs, ev);
          fs = r.state;
          if (fs.phase === "editing") observe("reach", "frame-editing");
          if (fs.phase === "reloading") observe("reach", "frame-reloading");
          return { phase: fs.phase, run: fs.run, effects: r.effects };
        });
        let ks: Keeping = "fresh";
        const kTrace = h.keeperOps.map((op) => {
          const r = keepStep(ks, "e1", op.found === "none" ? null : op.found, op.base);
          ks = r.state;
          if (ks === "keeping") observe("reach", "keeper-keeping");
          if (ks === "refused") observe("reach", "keeper-refused");
          return r;
        });
        observe("out", { fTrace, kTrace });
      },
    },
  ],
  check: (_h, trace, exp) =>
    differs("frame-run-isolation-and-keeper-epoch", "out", obsOf(trace, "out"), exp, "frame/keeper diverged") ?? pass,
  calibrations: [
    {
      name: "keeper-write-after-refused-caught",
      law: "frame-run-isolation-and-keeper-epoch",
      difference: "diverged",
      history: "stale-run-ignored-and-keeper-epoch-refusal",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as { fTrace: unknown; kTrace: { effects: string[] }[] }),
                  kTrace: (o.value as { kTrace: { effects: string[] }[] }).kTrace.map((k, i) => (i === 3 ? { ...k, effects: ["add"] } : k)),
                },
              }
            : o
        ),
    },
  ],
  determinism: true,
});
