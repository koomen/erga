// The comments on the page, in the editor: erga/text's own drawing of the document's comment table. Highlights are CSS
// highlights over the text (erga-comment, erga-comment-on: render.ts), never written into the page. The cards, the
// new comment's box and the "Resolved · Undo" pill draw in a shadow root of their own on the page's <html>, in the
// controls' look (controls.ts), and their events stay theirs. They keep their size on the screen at every zoom, and
// stand by the room that shows (all measures on the screen, after the zoom): with room beside the text's column, in a
// rail there, each beside its text; with less, a click on a highlight opens its thread under its text; on a phone
// (a narrow place), in a sheet at the bottom of the part that shows, and the page scrolls its text over the sheet. The
// sheet ends with its box and the note under it while the box has the keys (comments-look.ts).
// In the rail, the card in use (the new comment's, or the open thread's) stands at its text, and the others make room
// over and under it (comments-place.ts); the page scrolls its text into view as it opens, and has room to scroll to
// the lowest card's end. Every card has its thread's ✓, and ✎ on each of the person's own comments.
// A card is at most 60% of the place high (a sheet: half of it): a long thread scrolls in it, and its box for a reply
// stays at its bottom. It shows its newest comment, until its person scrolls up in it: then it keeps their place, until
// they send a comment in it, or it closes, or its card goes.
//
// The box a person types in is not here: a script of the page could read it, type in it and send it as the person.
// The window around the page has it (client/common/comment-box.ts) over the open card's place for it (.slot), and sends
// its comment with the person's session. This asks for it (`o.box`: the card, what it is for, and where, never text),
// and hears what was sent and the answer (`fromShell`).
//
// A step shows whole in one frame, in its place. The window's box comes a frame after its card, and goes a frame after
// it, so the card draws the box itself (look.ts, BOX: its frame, its label, its buttons, and an edit's text), and the
// window draws only what the person types and presses, over that: the card never has an empty place, and a box
// never stands alone. A comment shows as sent at once, as it will be when the server answers, with its buttons. An
// edit's box is around its text, where the text was, and its card is as high as before.
//
// "@agent" typed in the page's text (agent-tag.ts, the editor's page alone) starts a new comment on its paragraph,
// whose box starts with the tag, and whose highlight leaves the tag out. Sent, the typed tag goes out of the text; not
// sent, the text stays as typed.
// A thread whose place has no text (the empty line that such a tag left) has a mark at its line's start, which opens it.
//
// A comment's pictures: comments-pics.ts.
// The state and what moves it are comments-state.ts. This draws it, and does what its steps say: the edit op comment
// (through `o.call`: resolve and reopen), the undo's timer, the focus.

import type * as Y from "yjs";
import { MARK } from "../../shared/logo/logo";
import { agentByline, VIA, type AgentNote } from "../../shared/attribution";
import { esc } from "../../shared/html";
import { aboutOf, anchorFromJSON, anchorOf, anchorToJSON, resolveAnchor, type Anchor, type AnchorJSON } from "../../contracts/page/anchors";
import {
  agentOf,
  boxOf,
  editKey,
  initial,
  step,
  type Action,
  type Box,
  type Comment,
  type CommentEvent,
  type Effect,
  type Thread,
} from "./comments-state";
import { messageHTML } from "../../shared/browser/mentions";
import { KEPT } from "../../shared/browser/look";
import type { Shows } from "../../shared/browser/zoom";
import { ms } from "../../shared/browser/timescale";
import { TOP_ROOM } from "../../shared/browser/top-room";
import { TAG_HINT } from "../../shared/agent-tag";
import { tagOut, typedTag } from "./agent-tag";
import { dispatch } from "./change";
import { commentPictures } from "./comments-pics";
import { ICON, RAIL, STYLE, svg, UNDER } from "./comments-look";
import { EDGE, place } from "./comments-place";
import { acceptAt, suggestHTML } from "./comments-suggest";
import { src, type EditorCore } from "./core";
import { watchMoves } from "./moves";

/** What the comments ask of the editor on the page. */
export interface CommentsPage {
  selectionNow(): { from: number; to: number };
  /** DOM ranges over the page's text of source [from, to). */
  textRanges(from: number, to: number): Range[];
  /** The first block of source [from, to): its element, and where its text starts. */
  lineAt(from: number, to: number): { el: Element; rect: DOMRect } | null;
  focus(): void;
}

/** A person, as a comment shows them. */
export interface Person {
  name: string;
  color: string;
}

export interface CommentsOptions {
  /** The room's text of this page, which the anchors name; null before the room has it. */
  text: () => Y.Text | null;
  /** The person a login is. */
  person: (login: string) => Person;
  /** This tab's person's login. */
  me: string;
  /** The edit op comment, and the read op comments, on this page: the answer's result, or throws with the reason. */
  call: (op: "comment" | "comments", args: Record<string, unknown>) => Promise<{ thread?: Thread | null; threads?: Thread[] }>;
  explain: (message: string) => void;
  zoom: () => number;
  /** The part of the page that shows on the screen (mode.ts). */
  shows: () => Shows;
  shown: boolean;
  /** A "Comment" button at the page's selection: where the editor's style bar, which has one, isn't (a commenter's page). */
  button?: boolean;
  /** A comment's picture's bytes, by id (comment-box.ts); none: no pictures show. */
  picture?: (id: string) => Promise<Blob>;
  /** Asks the window around the page for the box (comment-box.ts), or none (null). */
  box: (box: unknown) => void;
  /** The editor's page: "@agent" typed in its text starts a comment that tags the person's agent. */
  tags?: EditorCore;
  /**
   * Puts `insert` over the page's text [from, to), as an edit of the person's own; false while they do not edit.
   * (`(0, 0, "")` changes nothing, and so only asks.) Only a page on a text file has it (comments-file.ts): there a
   * suggestion has Accept.
   */
  replace?: (from: number, to: number, insert: string) => boolean;
}

/** How long "Resolved · Undo" stays. */
const UNDO_MS = 6000;
/** Under this width of the page's place on the screen (px), a thread opens in the sheet. */
const NARROW = 720;
/** A card's largest height: this fraction of the window's. */
const TALL = 0.6;
/** The mark of a thread on a line with no text: its width, px of the page. */
const PIN = 7;

/** The line under a new comment's or a reply's box; `gap`: its room alone, in a card with an edit open. */
const hint = (gap = "") => `<p class="hint${gap}" data-l="${TAG_HINT}"></p>`;

/**
 * When, as short as the card has room for: "now", "5 min", "2 h", "yesterday", "3 d", then the date. Not timeAgo
 * (shared/time.ts): its "5 minutes ago" is too long for the card's first line, beside the name and the buttons.
 */
export function shortTime(at: string, now = Date.now()): string {
  const s = (now - Date.parse(at)) / 1000;
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  if (s < 86400) return `${Math.floor(s / 3600)} h`;
  if (s < 2 * 86400) return "yesterday";
  if (s < 30 * 86400) return `${Math.floor(s / 86400)} d`;
  return new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** Where an anchor is on the page (placeOf). */
interface Place {
  raw: Range[];
  ranges: Range[];
  rects: DOMRect[];
  el: Element | null;
  line: boolean;
}
/** A thread with no anchor: on the page as a whole. */
const NOWHERE: Place = { raw: [], ranges: [], rects: [], el: null, line: false };

/** The element that owns `r`'s start (an element itself, or a text node's parent). */
const rangeElement = (r: Range): Element | null =>
  r.startContainer.nodeType == 1 ? (r.startContainer as Element) : r.startContainer.parentElement;

/** Whether `el` is inside a collapsed `<details>` (any descendant outside its first `<summary>`). */
function inClosedDetails(el: Element): boolean {
  for (let cur: Element | null = el; cur; cur = cur.parentElement) {
    const p: Element | null = cur.parentElement;
    if (p?.localName == "details" && !p.hasAttribute("open")) {
      const first: Element | undefined = Array.from(p.children).find((c) => c.localName == "summary");
      if (cur != first) return true;
    }
  }
  return false;
}

/**
 * Whether `el`'s own text content is visible on the page. Covers `[hidden]`, `hidden="until-found"`, `display: none`
 * (inline, CSS, ancestor), collapsed `<details>` (keeping its `<summary>` visible), closed `<dialog>` / `[popover]`,
 * `visibility: hidden` / `collapse` (respecting a `visibility: visible` override), `content-visibility: hidden`,
 * `opacity: 0`, `display: contents` (visible and hidden), and detached nodes.
 */
function isContentVisible(el: Element, win: Window): boolean {
  if (!el.isConnected) return false;
  const cs = win.getComputedStyle(el);
  if (cs.visibility == "hidden" || cs.visibility == "collapse" || cs.contentVisibility == "hidden") return false;
  if (typeof el.checkVisibility == "function") {
    if (cs.display != "contents") return el.checkVisibility({ opacityProperty: true });
    if (inClosedDetails(el)) return false;
    let box: Element | null = el.parentElement;
    while (box && win.getComputedStyle(box).display == "contents") box = box.parentElement;
    if (!box || win.getComputedStyle(box).contentVisibility == "hidden") return false;
    return box.checkVisibility({ opacityProperty: true });
  }
  if (inClosedDetails(el)) return false;
  for (let cur: Element | null = el; cur; cur = cur.parentElement) {
    if (cur.hasAttribute("hidden")) return false;
    if (cur.localName == "dialog" && !cur.hasAttribute("open")) return false;
    const s = cur == el ? cs : win.getComputedStyle(cur);
    if (s.display == "none" || s.contentVisibility == "hidden" || parseFloat(s.opacity) === 0) return false;
  }
  return true;
}

/** Non-zero client rects of `r`, or [] when `r`'s anchor element is hidden. */
function visibleRects(r: Range, win: Window): DOMRect[] {
  const el = rangeElement(r);
  if (!el) return [];
  const rects = [...r.getClientRects()].filter((b) => b.width > 0 || b.height > 0);
  return rects.length && isContentVisible(el, win) ? rects : [];
}

/** The comments on the page in `win`. */
export function mountComments(win: Window, page: CommentsPage, o: CommentsOptions) {
  const doc = win.document;
  const host = doc.createElement("erga-comments");
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `<style>${STYLE}</style><div class="c" id="c"><div class="card pill" id="pill" role="status" hidden>
<span>Resolved</span><button type="button" class="u" id="undo">Undo</button></div>
<button type="button" class="card cbtn" id="cbtn" hidden>${svg(ICON.comment)}Comment</button></div>`;
  doc.documentElement.append(host);
  for (const type of KEPT) root.addEventListener(type, (e) => e.stopPropagation());
  const box = root.getElementById("c")!,
    pill = root.getElementById("pill")!,
    cbtn = root.getElementById("cbtn")!;
  // Room for the page to scroll to the lowest card's end: in the root only while a card shows there (as the marks' place).
  const room = doc.createElement("div");
  room.id = "room";
  // The marks' place: in the root only while a mark shows (a zoom step styles each of the root's elements again).
  const pins = doc.createElement("div");
  pins.id = "pins";
  const registry = ((win as Window & typeof globalThis).CSS as unknown as { highlights?: Map<string, unknown> }).highlights;
  const Highlight = (win as Window & { Highlight?: new (...r: Range[]) => unknown }).Highlight;

  let state = initial(o.shown);
  let gone = false;
  const timers = new Set<number>();
  /** The cards on the page, by thread ("" for the new comment's), with what each was drawn from. */
  const cards = new Map<string, { el: HTMLElement; drawn: string }>();
  const pics = commentPictures(win, root, o.picture, () => queue());
  /** The cards in whose thread the person scrolled up, with where to: these keep that place (settle()). */
  const up = new WeakMap<HTMLElement, number>();
  /** Each thread's anchor, decoded once. */
  const anchors = new WeakMap<object, Anchor | null>();

  function send(e: CommentEvent) {
    if (gone) return;
    const next = step(state, e),
      was = state.editing;
    state = next.state;
    // (An edit's box opens with the keys: ✎ opened it, or its text came back refused.)
    if (state.editing && state.editing != was) boxFocus = true;
    for (const f of next.effects) run(f);
    queue();
  }

  /**
   * A step the person takes on the page, or the sending of an edit. A box that it closes, or gives to another card, goes
   * at once: its card goes in the next frame, and the window around the page hears of it before, so no box stays
   * behind its card.
   */
  function press(e: CommentEvent) {
    send(e);
    if (boxOpen && (state.shown ? boxOf(state) : null)?.card != said.asked) tellBox(null);
  }

  function run(f: Effect) {
    if (f.do == "focus") page.focus();
    else if (f.do == "refresh") void refresh();
    else if (f.do == "explain") o.explain(f.message);
    else if (f.do == "untag") untag(f.tag);
    else if (f.do == "caret") caretAfter(f.after);
    else if (f.do == "timer") {
      const t = win.setTimeout(() => {
        timers.delete(t);
        send({ type: "expired", n: f.n });
      }, ms(UNDO_MS));
      timers.add(t);
    } else
      o.call("comment", { action: f.action, thread: f.thread.id }).then(
        (r) => send({ type: "answered", action: f.action, thread: r.thread ?? null }),
        (err: Error) => send({ type: "failed", action: f.action, message: err.message, thread: f.thread })
      );
  }

  // ------------------------------------------------------------ the box, in the window around the page

  /**
   * The card whose box the window around the page was asked for last (`asked`), and what the window said of it since:
   * that it is there (`up`), how high, and whether it has the keys.
   */
  let said: { asked: string | null; up: boolean; height: number; focus: boolean } = { asked: null, up: false, height: 0, focus: false };
  /** What the window was told last; whether a box is actually open; and whether the box takes focus with the next word. */
  let boxTold = "";
  let boxOpen = false;
  let boxFocus = false;
  function tellBox(word: (Box & { place: unknown; dark: boolean; sheet: boolean }) | null) {
    boxOpen = !!word;
    if (said.asked != (word?.card ?? null)) said = { asked: word?.card ?? null, up: false, height: 0, focus: false };
    const json = JSON.stringify(word);
    if (json == boxTold && !(word && boxFocus)) return;
    boxTold = json;
    o.box(word && boxFocus ? { ...word, focus: true } : word);
    if (word && boxFocus) {
      boxFocus = false;
      // The keys are the box's from now on: none goes into the page's text before the box has the focus. (The editor
      // keeps its selection, for the way back.)
      (doc.activeElement as HTMLElement | null)?.blur?.();
    }
  }
  /** The open card's place for its box (.slot), if the card shows. */
  const slotOf = (b: Box | null) =>
    b && cards.get(b.act == "edit" ? state.editing!.thread : b.card)?.el.querySelector<HTMLElement>(".slot");
  /** The box's place in the open card, where it is now (px of the page's window): the window draws its box there. */
  function askBox() {
    const b = state.shown ? boxOf(state) : null;
    const slot = slotOf(b),
      r = slot?.getBoundingClientRect();
    if (!r?.width) boxFocus = false;
    const dark = box.classList.contains("dark");
    tellBox(b && r?.width ? { ...b, place: { x: r.left, y: r.top, w: r.width }, dark, sheet: !!slot!.closest(".sheet") } : null);
  }
  /**
   * The box in its card, as the window's box over it is: as high, and in the caret's colour while that has the keys.
   * An edit's text shows in it until the window's box has the text.
   */
  function drawBox() {
    const b = state.shown ? boxOf(state) : null;
    const slot = slotOf(b),
      up = !!b && said.up && said.asked == b.card;
    if (!slot) return;
    slot.style.height = up ? said.height + "px" : "";
    const look = slot.children[0]!.classList;
    look.toggle("focus", up && said.focus);
    look.toggle("was", look.contains("edit") && !up);
  }

  /** What the window around the page says of its box (frame.ts hears it from there, and only from there). */
  function fromShell(m: Record<string, unknown>) {
    if (m.type == "erga-comment-turn" && typeof m.why == "string") return send({ type: "ended", why: m.why.slice(0, 300) });
    const card = typeof m.card == "string" ? m.card : null,
      action = m.action as Action;
    if (card == null) return;
    if (m.type == "erga-comment-height" && typeof m.height == "number" && m.height > 0 && m.height < 400) {
      // (Of the box asked for last: a word of one before it is late.)
      if (card != said.asked) return;
      said = { asked: card, up: true, height: Math.round(m.height), focus: m.focus === true };
      send({ type: "words", on: m.words === true });
    } else if (m.type == "erga-comment-sent" && typeof m.text == "string") {
      // The person's own comment shows at its thread's end.
      const el = cards.get(card)?.el;
      if (el) up.delete(el);
      // (An edit's box goes with it: the window's is still over its place, with the text.)
      press({ type: "sent", card, text: m.text });
    } else if (m.type == "erga-comment-cancel") {
      // (Esc in the box, with words in it that are not sent: its card asks first. The window's word of them is the
      // newest: a box emptied in the frame before Esc has none.)
      if (card == said.asked) send({ type: "words", on: m.words === true });
      press({ type: "cancel" });
    } else if (m.type == "erga-comment-answered" && ["add", "reply", "edit"].includes(action)) {
      const agent = m.agent as AgentNote | undefined;
      send({
        type: "answered",
        action,
        thread: (m.thread as Thread | null) ?? null,
        card,
        ...(agent && ("working" in agent || typeof (agent as { reason?: unknown }).reason == "string") ? { agent } : {}),
      });
    } else if (m.type == "erga-comment-failed" && typeof m.message == "string" && ["add", "reply", "edit"].includes(action))
      send({ type: "failed", action, message: m.message, card });
  }

  /** The server's open threads again: after a change the document told of, and at the start. */
  async function refresh() {
    try {
      const r = await o.call("comments", {});
      send({ type: "listed", threads: r.threads ?? [] });
    } catch {
      /* the next change tells again */
    }
  }

  // ------------------------------------------------------------ where each thread's text is

  function anchorOfThread(t: Thread): Anchor | null {
    if (!anchors.has(t)) {
      let a: Anchor | null = null;
      try {
        a = t.anchor ? anchorFromJSON(t.anchor) : null;
      } catch {
        /* a position that isn't base64: no place */
      }
      anchors.set(t, a);
    }
    return anchors.get(t)!;
  }

  /**
   * Where an anchor is on the page now: its text's ranges (`raw`), those that show, with their rects, and the element
   * that its card stands beside. A place with no text (`line`: an empty line) has one rect, where its text would start.
   * No rects: its text is deleted or hidden.
   */
  function placeOf(a: Anchor): Place {
    const text = o.text(),
      at = text && resolveAnchor(text, a),
      found = at && at.kind == "found" ? at : null;
    const raw = found ? page.textRanges(found.from, found.to) : [];
    const ranges: Range[] = [];
    const rects: DOMRect[] = [];
    for (const r of raw) {
      const rs = visibleRects(r, win);
      if (rs.length) {
        ranges.push(r);
        rects.push(...rs);
      }
    }
    const line = found && !raw.length ? page.lineAt(found.from, found.to) : null;
    if (line && line.rect.height > 0 && isContentVisible(line.el, win)) return { raw, ranges, rects: [line.rect], el: line.el, line: true };
    return { raw, ranges, rects, el: ranges[0] ? rangeElement(ranges[0]) : null, line: false };
  }

  /** Nearest element around `el` that ResizeObserver observes (skips non-replaced inline / display:contents wrappers). */
  function observableBox(el: Element): Element | null {
    for (let cur: Element | null = el; cur && cur != doc.documentElement; cur = cur.parentElement) {
      const d = win.getComputedStyle(cur).display;
      if (d != "inline" && d != "contents") return cur;
    }
    return doc.body;
  }

  const hasWork = () => state.shown && (state.threads.length > 0 || !!state.draft || !!o.button);
  const onLayout = () => {
    if (hasWork()) queue();
  };
  const ours = (n: Node | null) => !!n && n.nodeType == 1 && (n as Element).localName.startsWith("erga-");
  const gwin = win as Window & typeof globalThis;
  const unwatchMoves = watchMoves(doc, gwin, onLayout);
  const mo =
    typeof gwin.MutationObserver == "function"
      ? new gwin.MutationObserver((records) => {
          if (!hasWork()) return;
          const hit = records.some((r) => {
            if (ours(r.target)) return false;
            if (r.type == "characterData") return r.target.parentElement?.localName == "style";
            return [...r.addedNodes, ...r.removedNodes].some((n) => !ours(n));
          });
          if (hit) queue();
        })
      : null;
  mo?.observe(doc, { childList: true, subtree: true, characterData: true });
  const observed = new Set<Element>();
  const ro = typeof gwin.ResizeObserver == "function" ? new gwin.ResizeObserver(onLayout) : null;
  function syncObserved(wantEls: Set<Element>) {
    if (!ro) return;
    for (const el of observed)
      if (!wantEls.has(el)) {
        ro.unobserve(el);
        observed.delete(el);
      }
    for (const el of wantEls)
      if (!observed.has(el)) {
        ro.observe(el);
        observed.add(el);
      }
  }
  for (const type of ["toggle", "change", "input"]) doc.addEventListener(type, onLayout, true);
  for (const type of ["ergastep", "ergaplaced"]) win.addEventListener(type, onLayout);

  // ------------------------------------------------------------ drawing

  let queued = false;
  function queue() {
    if (queued || gone) return;
    queued = true;
    win.requestAnimationFrame(() => {
      queued = false;
      draw();
    });
  }

  /** The thread whose text the page last scrolled over the sheet (a phone). */
  let lifted: string | null = null;
  /** The open card stands under its text (no rail, no sheet): where the style bar of a selection there would be. */
  let under = false;

  /**
   * The right edge of the text's column, px of the page: the outermost element around the text that leaves room at
   * the window's sides (more than 16 px at each); else the text's own element.
   */
  function columnRight(first: Element): number {
    let col: Element | null = first;
    for (let el: Element | null = first; el && el != doc.documentElement; el = el.parentElement) {
      if (el.getBoundingClientRect().width >= win.innerWidth - 32) break;
      col = el;
    }
    return col?.getBoundingClientRect().right ?? 0;
  }

  function draw() {
    if (gone) return;
    const z = o.zoom();
    host.style.zoom = String(1 / z);
    const view = viewOf(z),
      tall = win.innerHeight * z;
    const narrow = win.innerWidth < NARROW;
    // The threads that show, each with its visible ranges on the page (a thread with no anchor: on the page as a whole).
    const wantObserved = new Set<Element>();
    const where = (a: Anchor) => {
      const p = placeOf(a);
      for (const el of [...p.raw.map(rangeElement), p.el]) {
        const boxEl = el && observableBox(el);
        if (boxEl) wantObserved.add(boxEl);
      }
      return p;
    };
    const placed = state.shown
      ? state.threads.flatMap((t) => {
          const a = anchorOfThread(t);
          if (!a) return [{ t, ...NOWHERE }];
          const p = where(a);
          return p.rects.length ? [{ t, ...p }] : [];
        })
      : [];
    const draft = !state.draft ? null : state.draft.anchor ? where(anchorFromJSON(state.draft.anchor)) : NOWHERE;
    syncObserved(wantObserved);
    paint(
      placed.filter((p) => p.t.id != state.active).flatMap((p) => p.ranges),
      [...(placed.find((p) => p.t.id == state.active)?.ranges ?? []), ...(draft ? (untagged() ?? draft.ranges) : [])]
    );
    // The rail: beside the widest column of the threads' texts, where the room that shows there takes a card.
    const column = Math.max(...[...placed, ...(draft ? [draft] : [])].flatMap((p) => (p.el ? [columnRight(p.el) * z] : [])));
    const railLeft = Number.isFinite(column) ? column + RAIL.gap : view.right - RAIL.width - RAIL.after;
    const rail = !narrow && view.right - railLeft >= RAIL.width + RAIL.after;

    const want = new Set<string>();
    const shown: { el: HTMLElement; id: string; rects: DOMRect[] }[] = [];
    for (const { t, rects } of placed) {
      const on = t.id == state.active;
      if (!rail && !on) continue;
      want.add(t.id);
      // A thread that closes forgets where its person scrolled to.
      const had = cards.get(t.id)?.el;
      if (had && !on && !had.classList.contains("dim")) up.delete(had);
      const editing = state.editing?.thread == t.id ? state.editing : null;
      const drawn = [t.comments, on, state.sending, state.errors, editing, state.asked[t.id], on && !!state.asking, accepts(t)];
      const el = card(t.id, JSON.stringify(drawn) + pics.loaded(), () => threadHTML(t, on));
      el.classList.toggle("dim", !on);
      el.classList.toggle("sheet", narrow);
      el.classList.toggle("under", !rail && !narrow);
      shown.push({ el, id: t.id, rects });
    }
    // The new comment's card stands where its thread's card will: sent, it is in its place already.
    if (draft && (draft.rects.length || !state.draft?.anchor) && (!narrow || !state.active)) {
      want.add("");
      const el = card("", JSON.stringify([state.sending[""], state.errors[""], !!state.asking]), draftHTML);
      el.classList.toggle("sheet", narrow);
      el.classList.toggle("under", !rail && !narrow);
      shown.push({ el, id: "", rects: draft.rects });
    }
    // The marks of the threads on a line with no text, and of a new comment there.
    const marks = [...placed.map((p) => ({ ...p, id: p.t.id })), ...(draft ? [{ ...draft, id: "" }] : [])].filter((p) => p.line);
    const html = marks
      .map(({ id, rects: [r] }) => {
        const at = `left:${r.left * z}px;top:${r.top * z}px;width:${PIN * z}px;height:${r.height * z}px`;
        return `<button type="button" class="pin${!id || id == state.active ? " on" : ""}" data-thread="${esc(id)}" aria-label="Comment on this line" style="${at}"></button>`;
      })
      .join("");
    if (pins.innerHTML != html) pins.innerHTML = html;
    if (!html) pins.remove();
    else if (!pins.isConnected) box.append(pins);
    for (const [id, c] of cards)
      if (!want.has(id)) {
        c.el.remove();
        cards.delete(id);
      }
    // A card is at most 60% of the place high; then a sheet (a phone) takes half of it (sheet()).
    for (const c of cards.values()) c.el.style.maxHeight = Math.round(tall * TALL) + "px";
    drawBox();
    // The card in use: the new comment's, else the open thread's.
    const open = want.has("") ? "" : state.active;
    if (open == null) lifted = null;
    under = !rail && !narrow && open != null && want.has(open);
    // Room to scroll under the page's end, as high as an open thread's sheet: its text can come over the sheet.
    const sheetOn = narrow && shown.length ? shown[0].el : null;
    /** Where the lowest card ends (the rail's, or the one under its text), px from the top of the part that shows. */
    let end = -Infinity;
    if (sheetOn) sheet(sheetOn, view, tall);
    host.style.display = sheetOn ? "block" : "";
    host.style.height = sheetOn ? sheetOn.offsetHeight + "px" : "";
    if (narrow)
      for (const { el, id, rects } of shown) {
        sheet(el, view, tall);
        // Its text over the sheet: the page scrolls, once each time the thread opens.
        const first = rects[0],
          last = rects.at(-1);
        if (id != open || lifted == id || !first || !last) continue;
        lifted = id;
        // (Down until its last line is over the sheet, but never past its first line's top.)
        const by =
          first.top < 0 ? first.top * z - 8 : Math.min(last.bottom * z - (tall - view.under - el.offsetHeight - 8), first.top * z - 8);
        if (by > 0 || first.top < 0) win.scrollBy(0, by / z);
      }
    else if (rail && shown.length) {
      // Each card beside its text; the one in use at its text, and the others over and under it (comments-place.ts).
      // No card over the page's top: a thread with no text stands there. (With no card, nothing here reads the
      // page's layout: a zoom step on a page with no comments costs no more for them.)
      const floor = EDGE - win.scrollY * z;
      const spots = shown.map(({ el, rects: [line] }) => ({
        top: line ? line.top * z : floor,
        bottom: line ? line.bottom * z : floor,
        height: el.offsetHeight,
      }));
      const used = shown.findIndex((c) => c.id == open);
      const stand = place(spots, used, tall, floor);
      // (A card at rest stands on the page, so it scrolls with its text, never a frame after it: comments-look.ts, .dim.)
      shown.forEach(({ el }, i) => {
        const by = el.classList.contains("dim") ? z : 0;
        Object.assign(el.style, {
          top: stand.tops[i] + win.scrollY * by + "px",
          left: railLeft + win.scrollX * by + "px",
          width: "",
          bottom: "",
        });
      });
      end = stand.end;
      // Its text into view, once each time it opens: a card that stood far from its text goes to it, and stays in sight.
      const line = lifted == open ? null : shown[used]?.rects[0];
      const by = !line ? 0 : line.top * z < TOP_ROOM ? (line.top * z - TOP_ROOM) / z : Math.max(0, line.bottom * z - (tall - EDGE)) / z;
      if (by) win.scrollBy(0, by);
      lifted = open;
    } else
      for (const { el, rects } of shown) {
        // Under the last line of its text, or over its first line when the place has no room below it.
        const first = rects[0],
          last = rects.at(-1);
        el.style.width = el.style.bottom = "";
        el.style.left = Math.max(view.left + 8, Math.min(view.right - UNDER - 8, (last?.left ?? 0) * z)) + "px";
        const h = el.offsetHeight,
          under = (last?.bottom ?? 0) * z + 8,
          over = (first?.top ?? 0) * z - 8 - h;
        const top = under + h > tall - 8 && over >= 8 ? over : under;
        el.style.top = top + "px";
        end = Math.max(end, top + h);
      }
    // Room to scroll to the lowest card's end, when the page ends before it. (As far down the page as the card ends.)
    if (!Number.isFinite(end)) room.remove();
    else {
      room.style.top = end + EDGE + win.scrollY * z - 1 + "px";
      if (!room.isConnected) box.append(room);
    }
    settle();
    askBox();
    pill.hidden = !state.resolved;
    if (o.button) placeButton(z, view);
  }

  /**
   * The part of the page that shows, across, in the cards' px: the screen's (the host is drawn at 1 / z). No more than
   * the page's own window. `under`: how much of the window's bottom is out of sight (a page drawn smaller than 100%).
   */
  function viewOf(z: number) {
    const s = o.shows(),
      left = Math.max(0, s.left),
      right = Math.min(win.innerWidth, s.right),
      under = Math.max(0, win.innerHeight - s.bottom) * z;
    return right > left ? { left: left * z, right: right * z, under } : { left: 0, right: win.innerWidth * z, under };
  }

  /** A card as the sheet: across the part of the page that shows, at its bottom, at most half of its height. */
  function sheet(el: HTMLElement, view: { left: number; right: number; under: number }, tall: number) {
    Object.assign(el.style, {
      left: view.left + "px",
      width: view.right - view.left + "px",
      top: "",
      bottom: view.under + "px",
      maxHeight: Math.floor((tall - view.under) / 2) + "px",
    });
  }

  /**
   * The text of a new comment that a typed tag started, as its highlight shows it: without the tag, which goes as the
   * comment is sent. Null: no tag started it.
   */
  function untagged(): Range[] | null {
    const text = o.text(),
      d = state.draft!,
      a = text && d.anchor && resolveAnchor(text, anchorFromJSON(d.anchor)),
      t = text && d.tag && resolveAnchor(text, anchorFromJSON(d.tag));
    if (!a || a.kind != "found" || !t || t.kind != "found") return null;
    return [...page.textRanges(a.from, t.from), ...page.textRanges(t.to, a.to)].filter((r) => visibleRects(r, win).length);
  }

  /** The "Comment" button under the end of the page's selection, while it has visible text and no comment is being written. */
  function placeButton(z: number, view: { left: number; right: number }) {
    const { from, to } = state.draft ? { from: 0, to: 0 } : page.selectionNow();
    const rects = from < to ? page.textRanges(from, to).flatMap((r) => visibleRects(r, win)) : [];
    const r = rects.at(-1);
    cbtn.hidden = !r;
    if (!r) return;
    cbtn.style.left = Math.max(view.left + 8, Math.min(view.right - cbtn.offsetWidth - 8, r.right * z - cbtn.offsetWidth)) + "px";
    cbtn.style.top = r.bottom * z + 8 + "px";
  }

  /** Whether a thread shows its end. */
  const atEnd = (msgs: HTMLElement) => msgs.scrollTop + msgs.clientHeight >= msgs.scrollHeight - 2;

  /** The fade over a thread's last line, while more of it is below. */
  function fade(el: Element) {
    const msgs = el.querySelector<HTMLElement>(".msgs"),
      more = el.querySelector<HTMLElement>(".more");
    if (msgs && more) more.hidden = atEnd(msgs);
  }

  /**
   * Each thread's place in its card's scroll, once the card has its size: where its person scrolled up to, else its
   * end, with its newest comment. In the draw that makes or changes the card: the page never paints another place.
   */
  function settle() {
    for (const { el } of cards.values()) {
      const msgs = el.querySelector<HTMLElement>(".msgs"),
        to = up.get(el);
      if (msgs && msgs.scrollTop != to) msgs.scrollTop = to ?? msgs.scrollHeight;
      // (The question over an edit's box, in a thread longer than its card: in sight.)
      msgs?.querySelector(".ask")?.scrollIntoView({ block: "nearest" });
      fade(el);
    }
  }

  function paint(dim: Range[], on: Range[]) {
    if (!registry || !Highlight) return;
    for (const [name, ranges] of [
      ["erga-comment", dim],
      ["erga-comment-on", on],
    ] as const)
      if (ranges.length) registry.set(name, new Highlight(...ranges));
      else registry.delete(name);
  }

  /** The card for `id`, made again when what it shows (`drawn`) changed (its thread's place in its scroll: settle()). */
  function card(id: string, drawn: string, html: () => string): HTMLElement {
    const had = cards.get(id);
    if (had?.drawn == drawn) return had.el;
    const el = had?.el ?? doc.createElement("div");
    el.className = `card th${id ? "" : " new"}`;
    el.dataset.thread = id;
    el.innerHTML = `<div class="grab" aria-hidden="true"></div>${html()}`;
    if (!had) box.append(el);
    cards.set(id, { el, drawn });
    return el;
  }

  /**
   * A comment's first line: who (the person, or an agent and whose it is: agentByline), when (as it shows), "· edited" (`edited`: when), ✎ to edit it
   * (`edit`: the comment's id), and ✓ to resolve its thread (on its first comment, on every card).
   */
  function whoHTML(
    login: string,
    via: string | undefined,
    when: string | null,
    resolve: boolean,
    more: { edited?: string; edit?: string } = {}
  ): string {
    const p = o.person(login),
      agent = agentByline(p.name, via),
      initial = esc([...(agent?.name ?? p.name)][0]?.toUpperCase() ?? "?");
    return `<p class="who">${
      agent
        ? `<span class="a ag">${agent.mark ? MARK : initial}</span><span class="nm">${esc(agent.name)} <span class="via">${esc(agent.whose)}</span>`
        : `<span class="a" style="background:${esc(p.color)}">${initial}</span><span class="nm">${esc(p.name)}`
    }</span>${when ? `<span class="t">${esc(when)}</span>` : ""}${
      more.edited ? `<span class="t" title="Edited ${esc(new Date(more.edited).toLocaleString())}">· edited</span>` : ""
    }${resolve || more.edit != null ? '<span class="sp"></span>' : ""}${
      more.edit != null
        ? `<button type="button" class="rs" data-act="edit" data-comment="${esc(more.edit)}" aria-label="Edit your comment" title="Edit">${svg(ICON.pen)}</button>`
        : ""
    }${
      resolve ? `<button type="button" class="rs" data-act="resolve" aria-label="Resolve" title="Resolve">${svg(ICON.check)}</button>` : ""
    }</p>`;
  }
  /**
   * A card's place for the box, with the box as it looks (the window around the page draws what the person types, over
   * it), and the reason the server refused its text over it. `text`: an edit's comment's, which shows in it until the
   * window's box has it.
   */
  const slotHTML = (card: string, label: string, text?: string) => {
    const error = state.errors[card],
      edit = text == null ? "" : " edit";
    // (Words in the box that are not sent, and a press that would lose them: the person's answer first.)
    const ask = state.asking
      ? `<p class="ask${edit}" role="alert"><span>Discard what you wrote?</span><button type="button" data-act="keep">Keep</button><button type="button" data-act="discard">Discard</button></p>`
      : "";
    return `${error ? `<p class="err${edit}" role="alert">${esc(error)}</p>` : ""}${ask}<div class="slot${edit}"><div class="reply${edit && `${edit} was`}" aria-hidden="true"><div class="draft"><div class="text" data-ph="${label}"${text == null ? "" : ` data-text="${esc(text)}"`}></div></div>${
      edit
        ? '<div class="acts"><span class="act" data-l="Cancel"></span><span class="act save" data-l="Save"></span></div>'
        : `<span class="go">${svg(ICON.up)}</span>`
    }</div></div>${edit ? "" : hint()}`;
  };
  /** The comment a card sent, on its way: as it will show, with its ✎ (and its thread's ✓, on a new comment). */
  const sentHTML = (card: string, resolve: boolean) =>
    card in state.sending
      ? whoHTML(o.me, undefined, shortTime(new Date().toISOString()), resolve, { edit: "" }) +
        `<p class="msg">${messageHTML(state.sending[card])}</p>`
      : "";
  /** One comment: as it is (an edit on its way: as edited), with ✎ on one's own (not an agent's); or its edit's box. */
  function commentHTML(c: Comment, first: boolean) {
    const key = editKey(c.id),
      edited = key in state.sending ? new Date().toISOString() : c.edited_at,
      who = (edit: boolean) =>
        whoHTML(c.by, c.via, shortTime(c.at), first, {
          ...(edited ? { edited } : {}),
          ...(edit && c.by == o.me && !c.via ? { edit: c.id } : {}),
        });
    if (state.editing?.comment == c.id) return who(false) + slotHTML(key, "Edit your comment", c.text);
    const text = state.sending[key] ?? c.text;
    return who(true) + (text || !c.images?.length ? `<p class="msg">${messageHTML(text)}</p>` : "") + pics.html(c.images);
  }
  /**
   * The person's agent, asked by them in this thread: "Agent is typing…" while it works (whichever agent of theirs
   * it is: the line names none, and no person), or why there is no reply.
   */
  const agentHTML = (t: Thread) => {
    const a = agentOf(state, t);
    if (!a) return "";
    if (a.reason == null) return `<p class="msg typing" role="status">Agent is typing…</p>`;
    return whoHTML(o.me, VIA.agent, null, false) + `<p class="msg why">${esc(a.reason)}</p>`;
  };
  /** What a thread with no text is on, in its page's words (a selected shape). */
  const aboutHTML = (about: string | undefined) => (about ? `<p class="about">${esc(about)}</p>` : "");
  /** Whether a thread is a suggestion that this person can take here: the page puts text, and they edit. */
  const accepts = (t: Thread) => t.replace != null && !!o.replace?.(0, 0, "");
  /** Accept: the suggestion over the thread's words, if they are still what was quoted; then the thread is resolved. */
  function accept(id: string) {
    const t = state.threads.find((x) => x.id == id);
    if (!t || t.replace == null) return;
    const at = acceptAt(o.text(), anchorOfThread(t), t.quote);
    if (!at) return o.explain("The text has changed since this was suggested, so it was not replaced.");
    if (o.replace?.(at.from, at.to, t.replace)) press({ type: "resolve", id });
    else o.explain("Only someone who edits can accept this.");
  }
  const threadHTML = (t: Thread, on: boolean) =>
    `<div class="msgs">${aboutHTML(t.anchor ? "" : t.quote)}${suggestHTML(t.replace, accepts(t))}${t.comments.map((c, i) => commentHTML(c, i == 0)).join("") + sentHTML(t.id, false) + agentHTML(t)}</div><div class="more" hidden></div>` +
    (!on ? "" : state.editing?.thread != t.id ? slotHTML(t.id, "Reply") : hint(" gap"));
  /** The new comment's card: who writes it, and its box; sent, as the thread that it will be. */
  const draftHTML = () =>
    `<div class="msgs">${aboutHTML(state.draft?.about)}${sentHTML("", true) || whoHTML(o.me, undefined, null, false)}</div><div class="more" hidden></div>` +
    slotHTML("", "" in state.sending ? "Reply" : "Comment");

  // ------------------------------------------------------------ their events

  const threadOf = (el: Element) => (el.closest("[data-thread]") as HTMLElement | null)?.dataset.thread;
  box.addEventListener("mousedown", (e) => e.preventDefault());
  box.addEventListener("click", (e) => {
    const target = e.target as Element;
    if (target.closest("#undo")) return send({ type: "undo" });
    if (target.closest("#cbtn")) return compose();
    const id = threadOf(target);
    const act = (target.closest("button") as HTMLButtonElement | null)?.dataset.act;
    if (act == "resolve" && id != null) return press({ type: "resolve", id });
    if (act == "accept" && id != null) return accept(id);
    if (act == "pic") return pics.open((target.closest("button") as HTMLElement).dataset.pic ?? null);
    if (act == "keep" || act == "discard") {
      // (The keys back to the box that is open then: the one kept, or the one that the press opens.)
      boxFocus = true;
      return press({ type: act });
    }
    if (act == "edit" && id != null)
      return press({ type: "edit", thread: id, comment: (target.closest("button") as HTMLElement).dataset.comment! });
    if (id && id != state.active) press({ type: "activate", id });
    // A click on a card: the box takes the focus.
    if (target.closest(".card.th")) {
      boxFocus = true;
      queue();
    }
  });
  root.addEventListener(
    "scroll",
    (e) => {
      const msgs = e.target as HTMLElement,
        card = msgs.closest?.<HTMLElement>(".card");
      if (!card) return;
      fade(card);
      // The person's place in the thread: its end, or where they scrolled up to.
      if (!msgs.classList.contains("msgs")) return;
      if (atEnd(msgs)) up.delete(card);
      else up.set(card, msgs.scrollTop);
    },
    true
  );
  // A click on a visible highlight opens its thread; a click elsewhere on the page closes the one open. (Read from the
  // click's place: the highlights are no elements.)
  const onClick = (e: MouseEvent) => {
    if ((e.target as Element | null)?.localName == "erga-comments" || !state.shown) return;
    const hit = state.threads.find((t) => {
      const a = anchorOfThread(t);
      return a && placeOf(a).rects.some((b) => e.clientX >= b.left && e.clientX <= b.right && e.clientY >= b.top && e.clientY <= b.bottom);
    });
    if (hit) press({ type: "activate", id: hit.id });
    else if (state.active || "" in state.sending || state.draft?.tag) press({ type: "activate", id: null });
  };
  doc.addEventListener("click", onClick, true);

  /** The page's own words for what a new comment is on, with no text selected (window.ergaAbout: a selected shape). */
  function pageAbout(): string {
    const hook = (win as Window & { ergaAbout?: unknown }).ergaAbout;
    try {
      return typeof hook == "function" ? aboutOf(hook()) : "";
    } catch (e) {
      (win as Window & typeof globalThis).console.error("window.ergaAbout threw:", e);
      return "";
    }
  }

  /** The Comment button, or ⌘⌥M: a new comment on the selection. Or a typed tag's (`of`), on its paragraph. */
  function compose(of?: { anchor: Anchor; tag: AnchorJSON }) {
    const text = o.text(),
      { from, to } = page.selectionNow();
    const a = of ? of.anchor : text && anchorOf(text, from, to);
    // (No text selected: the page may say what is, in its own words. The comment is on that.)
    const about = of || a ? "" : pageAbout();
    const was = state.draft;
    if (about) press({ type: "compose", anchor: null, about });
    else if (a && placeOf(a).rects.length) press({ type: "compose", anchor: anchorToJSON(a), ...(of ? { tag: of.tag } : {}) });
    else return of ? undefined : o.explain("Select the text to comment on, then press Comment.");
    // (The comment just sent keeps its card until it has come: no keys go to its box for a reply meanwhile.)
    if (state.draft == was) return;
    boxFocus = true;
    // (At once: the next key typed goes into its box, not the page.)
    draw();
  }

  /** "@agent" typed in the text: a new comment on what the tag is on, whose box starts with the tag. */
  function tagged(tag: NonNullable<ReturnType<typeof typedTag>>) {
    const text = o.text(),
      a = text && anchorOf(text, tag.on.from, tag.on.to),
      out = text && anchorOf(text, tag.out, tag.end);
    if (a && out) compose({ anchor: { ...a, quote: tag.quote }, tag: anchorToJSON(out) });
  }
  /** The typed tag of the comment just sent goes out of the text, if it is still there. */
  function untag(tag: AnchorJSON) {
    const text = o.text(),
      ed = o.tags!,
      at = text && resolveAnchor(text, anchorFromJSON(tag));
    const changes = at && at.kind == "found" && tagOut(ed.units, src(ed), at.from, at.to);
    if (changes) dispatch(ed, { changes, userEvent: "delete" });
  }
  /** The caret after a sent comment's text, when that text is still the page's selection (the editor's page only). */
  function caretAfter(a: AnchorJSON) {
    const text = o.text(),
      ed = o.tags,
      at = text && resolveAnchor(text, anchorFromJSON(a)),
      sel = page.selectionNow();
    if (ed && at && at.kind == "found" && sel.from == at.from && sel.to == at.to)
      dispatch(ed, { selection: { anchor: at.to }, userEvent: "select" });
  }
  /** The editor just inserted text here, possibly before this module loaded. */
  function typed() {
    const ed = o.tags;
    if (!ed || !state.shown) return;
    const tag = typedTag(ed.units, src(ed), ed.typedSpan, ed.state.selection.main.head);
    // (After the change is whole: the card draws, and the keys go to its box.)
    if (tag) void Promise.resolve().then(() => tagged(tag));
  }

  void refresh();

  return {
    queue,
    refresh,
    compose,
    typed,
    fromShell,
    /** A box is open and has the keys (the page has no focus), or its card is where the style bar would be: the bar waits. */
    writing: () => boxOpen && (under || !doc.hasFocus()),
    /** The page's colours: the cards take their dark look on a dark page. */
    dark(on: boolean) {
      box.classList.toggle("dark", on);
    },
    /** The shell's word: comments shown or hidden. */
    show(on: boolean) {
      press({ type: "show", on });
    },
    /** Esc on the page: the new comment or the open thread closes. Whether one was open. */
    cancel(): boolean {
      const open = (!!state.draft && cards.has("")) || (!!state.active && cards.has(state.active));
      if (!open) return false;
      press({ type: "cancel" });
      return true;
    },
    remove() {
      gone = true;
      for (const t of timers) win.clearTimeout(t);
      pics.remove();
      doc.removeEventListener("click", onClick, true);
      for (const type of ["toggle", "change", "input"]) doc.removeEventListener(type, onLayout, true);
      for (const type of ["ergastep", "ergaplaced"]) win.removeEventListener(type, onLayout);
      unwatchMoves();
      mo?.disconnect();
      ro?.disconnect();
      observed.clear();
      paint([], []);
      o.box(null);
      host.remove();
    },
  };
}

export type Comments = ReturnType<typeof mountComments>;
