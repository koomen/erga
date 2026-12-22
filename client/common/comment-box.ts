// The box a person types a comment in. The window around the document's page draws it (the editor's shell, and a
// commenter's viewer), over the page's frame, where the page's open card has its place for it (page-runtime/room/comments.ts).
// It is on this origin, so the page's scripts can't read it, type in it or send it. Its comment goes with the person's
// session (runTool), never with the page's edit key: it is always the person's own words, and their @agent runs at once
// (server/operations/comments.ts). The page asks for a box by its card, never with text; an edit's text comes from the
// server. The page hears what was sent and the answer (with what an @agent did), and its card shows them; and the end of
// each turn of the person's agent, so a thread that waits for its reply never waits for good.
//
// The state is comment-box-state.ts; this draws it and does what its steps say. Everything from the page is checked:
// the page itself could have sent it.
//
// Trap: in Firefox, once the keys have gone from this box to the page's frame, the box still counts as focused (no
// blur comes), and its focus() alone does nothing: ✎ after a reply left the keys in the page, and they changed its
// text. The window's focus before the box's, in that state only, takes them out of the frame. (No test: the suite
// has no Firefox, and deploy/verify's Firefox checks the gate and that documents open.)
//
// Trap: Safari gives an element's place (getBoundingClientRect) from the part of the window in sight, and puts a fixed
// element from the window's own corner. A phone's keyboard moves the first from the second (visualViewport.offsetTop),
// so a box placed by the frame's rect alone stood that far over its card. Every place here is from the host's corner.
//
// A picture dropped or pasted on a new comment's or a reply's box shows in it, and goes with its comment
// (server/operations/comments.ts: `images`). The page's card shows a comment's pictures: it asks this window for each
// one's bytes (op image), which come with the person's session (GET /api/comment-images/<document>/<id>).
//
// While the box has the keys, <html> has the class erga-commenting: the frame's end then stays where the keyboard's
// top was (viewer-band.css), however the phone pans to show the box. A frame that followed the pan went back under
// the phone's bars each time, with the box.

import { decodeFromPage, drawnFile } from "../../contracts/page/messages";
import { messageHTML } from "../../shared/browser/mentions";
import { BOX } from "../../shared/browser/comment-look";
import { LOOK } from "../../shared/browser/look";
import { hintOf, initial, startOf, step, wordsIn, type Ask, type BoxEvent, type Effect, type Pic } from "./comment-box-state";
import { base64 } from "../../shared/bytes";
import { COMMENT_IMAGE_MAX as IMAGE_MAX, IMAGE_TYPES } from "../../shared/attach";
import * as mentions from "../../shared/browser/mention-state";
import { commentHandle, asUser, runTool } from "./tools";

/** Where the page's card has its place for the box: px of the page's window. */
interface Place {
  x: number;
  y: number;
  w: number;
}

const STYLE = `
:host { all: initial; position: fixed; inset: 0; pointer-events: none; }
${LOOK}
${BOX}
/* Over the page's own drawing of the box (look.ts, BOX): only what the person types, and what they can press, shows. */
.reply { position: absolute; pointer-events: auto; background: transparent; border-color: transparent; }
.reply[hidden] { display: none; }
.reply.any .draft { background: var(--bg); }
.reply:not(.has) .go { background: transparent; color: transparent; }
.reply.has .go { background: var(--caret); color: #fff; }
.reply.sent .acts { visibility: hidden; }
/* (The card draws the hint, under the box: here it is the box's description for a screen reader.) */
.hint { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
textarea { position: relative; outline: none; resize: none; background: transparent; height: 24px; }
textarea::placeholder { color: transparent; }
.marks { position: absolute; inset: 0; height: 100%; overflow: hidden; pointer-events: none; color: transparent; }
.marks .mention { background: color-mix(in srgb, var(--caret) 18%, transparent); border-radius: 5px; }
button:focus-visible { outline: 2px solid var(--caret); outline-offset: 1px; }
.field { position: relative; }
.pics { display: flex; flex-wrap: wrap; gap: 6px; padding: 4px 0 2px; }
.pics[hidden] { display: none; }
.pic { position: relative; width: 48px; height: 48px; border-radius: 6px; overflow: hidden; border: 1px solid var(--rule); }
.pic img { width: 100%; height: 100%; object-fit: cover; display: block; }
.pic button { position: absolute; top: 2px; right: 2px; width: 16px; height: 16px; padding: 0; border: 0; border-radius: 50%;
  background: rgba(0, 0, 0, 0.6); color: #fff; font: 12px/16px var(--font); cursor: pointer; }
.reply.drop { border-color: var(--caret); }
.menu { position: absolute; left: -1px; right: -1px; box-sizing: border-box; padding: 4px; overflow-y: auto; overscroll-behavior: contain;
  background: var(--bg); border: 1px solid var(--panel-border); border-radius: 9px; box-shadow: var(--shadow); }
.menu [role=option] { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 0 9px; min-height: 36px;
  cursor: pointer; border-radius: 6px; user-select: none; line-height: 18px; overflow-wrap: anywhere; }
.menu [aria-selected=true] { background: color-mix(in srgb, var(--caret) 14%, transparent); color: var(--link); }
.menu [role=option]:hover { color: var(--link); }
.menu small { color: var(--soft); font-size: 12px; flex: none; }
@media (pointer: coarse) { .menu [role=option] { min-height: 44px; } }
`;

const LABEL = { add: "Comment", reply: "Reply", edit: "Edit your comment" } as const;
/** A comment's pictures' types (the server reads each one's from its bytes). */
const TYPES = Object.values(IMAGE_TYPES);

const str = (v: unknown, max: number) => (typeof v == "string" && v.length <= max ? v : null);
const num = (v: unknown): v is number => typeof v == "number" && Number.isFinite(v) && Math.abs(v) < 1e6;

/** The page's word for a box, if it is one: a card, what it is for, and where. */
const NONE = { ask: null, place: null, dark: false, focus: false, sheet: false };
function askOf(m: Record<string, unknown>): { ask: Ask | null; place: Place | null; dark: boolean; focus: boolean; sheet: boolean } | null {
  const b = m.box as Record<string, unknown> | null;
  if (b === null) return NONE;
  if (typeof b != "object") return null;
  const at = b.place as Record<string, unknown> | undefined;
  if (!at || !num(at.x) || !num(at.y) || !num(at.w) || at.w <= 0) return null;
  const place = { x: at.x, y: at.y, w: Math.min(at.w, 2000) };
  const a = b.anchor as Record<string, unknown> | undefined;
  const id = (k: string) => str(b[k], 100);
  let ask: Ask | null = null;
  if (b.act == "add" && b.card === "" && a && str(a.start, 1000) && str(a.end, 1000) && str(a.quote, 10_000) != null)
    ask = {
      card: "",
      act: "add",
      anchor: { start: a.start as string, end: a.end as string, quote: a.quote as string },
      ...(b.tag === true ? { tag: true as const } : {}),
      // (A text file that the page draws itself, and has its comments on: the server refuses one the document lacks.)
      ...(drawnFile(b.page) ? { page: b.page as string } : {}),
    };
  // (On a thing with no text: no anchor, and the page's words for the thing.)
  else if (b.act == "add" && b.card === "" && b.anchor === null && str(b.about, 200))
    ask = { card: "", act: "add", anchor: null, about: b.about as string };
  else if (b.act == "reply" && id("thread") && b.card === b.thread) ask = { card: id("thread")!, act: "reply", thread: id("thread")! };
  else if (b.act == "edit" && id("comment") && b.card === `e:${b.comment}`)
    ask = { card: b.card as string, act: "edit", comment: id("comment")! };
  return ask && { ask, place, dark: b.dark === true, focus: b.focus === true, sheet: b.sheet === true };
}

/**
 * The box over the page's frame, for document `doc` (its id) and the page the frame shows (`page`: its path). `on`:
 * whether the page may have one now (it is in the editor, or a commenter's). `heard`: the frame's messages that came
 * before it (the shell loads it at the page's first ask: client/shell/main.ts).
 */
export function mountCommentBox(doc: string, page: () => string, on: () => boolean = () => true, heard: MessageEvent[] = []) {
  const handle = commentHandle();
  const host = document.createElement("erga-comment-box");
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `<style>${STYLE}</style><div class="c" id="c"><div class="reply" id="box" hidden>
    <div class="draft">
      <div class="pics" role="list" aria-label="Pictures" hidden></div>
      <div class="field"><div class="marks" aria-hidden="true"></div>
      <textarea rows="1" aria-autocomplete="list" aria-controls="mentions" aria-describedby="hint" autocomplete="off" data-1p-ignore data-lpignore="true" data-bwignore></textarea></div>
    </div>
    <button type="button" class="go" aria-label="Send (Enter)" title="Send  Enter"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V6M6.5 11.5 12 6l5.5 5.5"/></svg></button>
    <p class="hint" id="hint"></p>
    <div class="acts"><button type="button" class="act cancel" title="Cancel  Esc">Cancel</button><button type="button" class="act save" title="Save  Enter">Save</button></div>
    <div class="menu" role="listbox" aria-label="Mentions" id="mentions" hidden></div>
  </div></div>`;
  const look = root.getElementById("c")!,
    box = root.getElementById("box")!,
    menu = root.getElementById("mentions")!,
    hint = root.getElementById("hint")!,
    marks = box.querySelector<HTMLElement>(".marks")!,
    strip = box.querySelector<HTMLElement>(".pics")!,
    area = box.querySelector("textarea")!;

  // Only the backgrounds show through the textarea. The native control keeps the caret, selection and spelling.
  area.addEventListener("scroll", () => {
    marks.scrollTop = area.scrollTop;
  });

  let state = initial;
  /** The pictures the box shows, and those on their way with a comment: each has an address of this window's. */
  let shown: Pic[] = [];
  const sending = new Set<Pic>();
  let place: Place | null = null;
  /** The box's card is a sheet (a phone): the box and its note are the sheet's end. */
  let sheet = false;
  /** The height last told to the page, and whether the box had the focus. */
  let told = "";
  /** Each comment's text, as the server last gave it to this window: an edit's box opens with it. */
  const texts = new Map<string, string>();
  const keep = (threads: readonly { comments: readonly { id: string; text: string }[] }[]) => {
    for (const t of threads) for (const c of t.comments) texts.set(c.id, c.text);
  };

  let list = mentions.initial;

  function suggest(event: mentions.Event) {
    const { state: next, effect } = mentions.step(list, event);
    if (next === list) return;
    list = next;
    const options = list.kind == "open" ? list.options : [];
    menu.hidden = !options.length;
    // Append the people when they arrive. Keep an agent row under a finger that's already tapping it.
    if (event.type != "move" && event.type != "loaded") menu.replaceChildren();
    for (let i = menu.children.length; i < options.length; i++) {
      const { login, role } = options[i];
      const row = document.createElement("div"),
        label = document.createElement("small");
      row.id = "mention-" + i;
      row.setAttribute("role", "option");
      label.textContent = mentions.ROLE[role];
      row.append("@" + login, label);
      row.onclick = () => suggest({ type: "pick", index: i });
      menu.append(row);
    }
    const selected = list.kind == "open" ? (menu.children[list.index] as HTMLElement) : null;
    if (selected) {
      for (const row of menu.children) row.setAttribute("aria-selected", String(row == selected));
      area.setAttribute("aria-activedescendant", selected.id);
      const y = selected.offsetTop;
      if (y < menu.scrollTop) menu.scrollTop = y;
      else if (y + selected.offsetHeight > menu.scrollTop + menu.clientHeight)
        menu.scrollTop = y + selected.offsetHeight - menu.clientHeight;
    } else area.removeAttribute("aria-activedescendant");
    if (effect?.do == "read") {
      runTool("mention_people", { document: doc }).then(
        (r) => suggest({ type: "loaded", request: effect.request, people: r.people }),
        () => suggest({ type: "loaded", request: effect.request, people: [] })
      );
    } else if (effect?.do == "insert") {
      area.setRangeText(effect.text + mentions.spaced(area.value.charAt(effect.end)), effect.start, effect.end, "end");
      area.focus();
      grow();
    }
  }

  function closeList() {
    if (list.kind == "open") suggest({ type: "close" });
  }

  function send(e: BoxEvent) {
    const next = step(state, e),
      was = state.ask?.card;
    state = next.state;
    // (Another card's box: the page hears its height again.)
    if (state.ask?.card != was) told = "";
    if (!state.ask || state.busy.includes(state.ask.card)) closeList();
    // (Shown before its effects: a box out of sight takes no focus, and has no height.)
    box.hidden = !state.ask || !place;
    for (const f of next.effects) run(f);
    draw();
  }

  const tell = (m: unknown) => ergaFrames.send(m);

  function run(f: Effect) {
    if (f.do == "fill") {
      closeList();
      // (A box emptied as its text goes: its card moves it, so its caret waits for its new place.)
      if (area.value && !f.text) area.style.caretColor = "transparent";
      area.value = f.text;
      grow();
    } else if (f.do == "focus") {
      // (The Trap above.)
      if (root.activeElement != area && area.matches(":focus")) window.focus();
      area.focus();
      area.setSelectionRange(area.value.length, area.value.length);
    } else if (f.do == "page") {
      if (root.activeElement == area) ergaFrames.frame.focus();
    } else if (f.do == "tell") tell(f.message);
    else if (f.do == "pics") {
      // A picture that leaves the box, and goes with no comment, gives its address back (one on its way: at its answer).
      for (const p of shown) if (!f.pics.includes(p) && !sending.has(p)) URL.revokeObjectURL(p.url);
      shown = f.pics;
      strip.replaceChildren(
        ...f.pics.map((p, i) => {
          const el = document.createElement("div"),
            img = document.createElement("img"),
            x = document.createElement("button");
          el.className = "pic";
          el.setAttribute("role", "listitem");
          img.src = p.url;
          img.alt = "Picture " + (i + 1);
          x.type = "button";
          x.textContent = "×";
          x.setAttribute("aria-label", "Remove picture " + (i + 1));
          x.onclick = () => send({ type: "detach", index: i });
          el.append(img, x);
          return el;
        })
      );
      strip.hidden = !f.pics.length;
      grow();
    } else {
      const { ask, text, pics = [] } = f;
      for (const p of pics) sending.add(p);
      /** Answered: the pictures are the server's, and their addresses go; refused: they are the box's again. */
      const sent = (ok: boolean) => {
        for (const p of pics) {
          sending.delete(p);
          if (ok) URL.revokeObjectURL(p.url);
        }
      };
      const args =
        ask.act == "add"
          ? { action: "add" as const, page: ask.page ?? page(), ...(ask.anchor ? { anchor: ask.anchor } : { about: ask.about }), text }
          : ask.act == "reply"
            ? { action: "reply" as const, thread: ask.thread, text }
            : { action: "edit" as const, comment: ask.comment, text };
      Promise.all(pics.map(async (p) => ({ base64: base64(new Uint8Array(await p.file.arrayBuffer())) })))
        .then((images) => runTool("comment", { document: doc, ...args, ...(images.length ? { images } : {}) }))
        .then(
          async (r) => {
            sent(true);
            if (r.thread) keep([r.thread]);
            const task = r.service,
              thread = r.thread;
            const agent =
              task && thread
                ? await import("../agent/comment-service")
                    .then((m) => m.askService(doc, thread.id, task))
                    .catch(() => ({ reason: "check your agent connection" }))
                : r.agent;
            send({
              type: "answered",
              card: ask.card,
              action: ask.act,
              thread: r.thread ?? null,
              ...(agent ? { agent } : {}),
              busy: !!window.ergaAgentPanel?.busy,
            });
          },
          (err: Error) => {
            sent(false);
            send({ type: "failed", card: ask.card, action: ask.act, message: err.message, text, pics });
            // (Its box is gone, or another's: the pictures it doesn't show again are let go.)
            for (const p of pics) if (!shown.includes(p)) URL.revokeObjectURL(p.url);
          }
        );
    }
  }

  function grow() {
    area.style.height = "";
    area.style.height = Math.min(160, area.scrollHeight) + "px";
    marks.innerHTML = area.value.includes("@") ? messageHTML(area.value, true, handle) + "\n" : "";
    marks.scrollTop = area.scrollTop;
    box.classList.toggle("has", !!area.value.trim() || !strip.hidden);
    box.classList.toggle("any", !!area.value || !strip.hidden);
  }

  /**
   * The part of the window the frame's page shows in, px from the host's corner (the host covers the window; the trap
   * above): the frame's corner (`x`, `y`), of its place what the frame covers, and the window's size.
   */
  function frameView() {
    const f = ergaFrames.frame,
      r = f.getBoundingClientRect(),
      o = host.getBoundingClientRect(),
      x = r.left - o.left,
      y = r.top - o.top;
    return {
      x,
      y,
      left: Math.max(x, f.offsetLeft),
      right: Math.min(r.right - o.left, f.offsetLeft + f.offsetWidth),
      top: y,
      bottom: r.bottom - o.top,
      wide: o.width,
      tall: o.height,
    };
  }

  let looping = false;
  /**
   * The box where its place is on the screen, each frame while it is open (`frame`: in one, before its paint): the page
   * and the frame move under it.
   */
  function draw(frame = false) {
    const ask = state.ask;
    box.hidden = !ask || !place;
    // (The trap above: the frame's end stays put while the box has the keys. In a sheet, the agent's circle is not
    // under the box and its note then: agent.css.)
    const keys = !box.hidden && root.activeElement == area;
    document.documentElement.classList.toggle("erga-commenting", keys);
    document.documentElement.classList.toggle("erga-commenting-sheet", keys && sheet);
    if (!ask || !place) return;
    area.placeholder = LABEL[ask.act];
    const says = hintOf(ask, handle);
    hint.textContent = says;
    hint.hidden = !says;
    area.setAttribute("aria-label", LABEL[ask.act]);
    // An edit's text can't change while it is on its way (it stays in its box until the page shows it).
    const sent = ask.act == "edit" && state.busy.includes(ask.card);
    area.readOnly = sent;
    box.classList.toggle("edit", ask.act == "edit");
    box.classList.toggle("sent", sent);
    const v = frameView(),
      z = ergaFrames.scale();
    const left = v.x + place.x * z,
      top = v.y + place.y * z;
    Object.assign(box.style, { left: left + "px", top: top + "px", width: place.w * z + "px" });
    // Only over the frame's place: never over the window's bars, the agent's panel, or a page that is hidden.
    host.style.clipPath = `inset(${v.top}px ${v.wide - v.right}px ${v.tall - v.bottom}px ${v.left}px)`;
    host.style.visibility = ergaFrames.frame.checkVisibility({ visibilityProperty: true }) ? "" : "hidden";
    if (marks.hasChildNodes()) marks.style.width = area.clientWidth + "px";
    const h = box.offsetHeight;
    if (!menu.hidden) {
      // The comment sheet on a phone sits just above the keyboard. Open into the larger visible space.
      const vv = window.visualViewport;
      const above = top - Math.max(v.top, vv?.offsetTop ?? 0) - 5;
      const below = Math.min(v.bottom, vv ? vv.offsetTop + vv.height : v.tall) - top - h - 5;
      menu.style.top = below >= above ? "calc(100% + 5px)" : "";
      menu.style.bottom = below < above ? "calc(100% + 5px)" : "";
      menu.style.maxHeight = Math.max(0, Math.min(230, Math.max(above, below))) + "px";
    }
    // The page draws the box's frame: as high as this, and in the caret's colour while the box has the keys. (Until
    // it hears this, an edit's card shows the text itself: so the first word goes in the frame that paints the box.)
    // And whether the box holds words that are not sent, never which: the page asks before a press there loses them.
    const focus = root.activeElement == area,
      words = wordsIn(state, area.value),
      now = `${h} ${focus} ${words}`;
    if (now != told && (frame || told)) {
      told = now;
      tell({ type: "erga-comment-height", card: ask.card, height: h, focus, words });
    }
    if (!looping) {
      looping = true;
      requestAnimationFrame(() => {
        looping = false;
        draw(true);
      });
    }
  }

  const hear = (e: MessageEvent) => {
    if (!ergaFrames.from(e)) return;
    const m = decodeFromPage(e.data);
    if (!m) return;
    // A page that came in the frame: the box of the one before closes.
    if (m.type == "erga-hello" || m.type == "erga-nav") {
      place = null;
      send({ type: "asked", ask: null, focus: false, text: null });
      return;
    }
    // Narrow comments shell bridge: lets the frame mark replies seen, list, resolve and reopen threads on this document's current page (or
    // on a text file that the page draws: drawnFile), and list the editors to mention with "@" in its text (the server
    // gives them only to a person who may comment)
    // using the shell's session, with no edit key in the frame (add/reply/edit stay strictly in this shadow-DOM box).
    if (m.type == "erga-comment-op") {
      if (!on()) {
        tell({ type: "erga-comment-op-answer", id: m.id, ok: false, error: "Comments are not open." });
        return;
      }
      // (A picture's bytes: a Blob, which the page shows from an address of its own.)
      if (m.op == "image") {
        void fetch(asUser(`/api/comment-images/${encodeURIComponent(doc)}/${m.image}`))
          .then(async (r) => {
            if (!r.ok)
              throw new Error(((await r.json().catch(() => null)) as { error?: string } | null)?.error ?? "The picture didn't load.");
            tell({ type: "erga-comment-op-answer", id: m.id, ok: true, result: await r.blob() });
          })
          .catch((err: Error) => tell({ type: "erga-comment-op-answer", id: m.id, ok: false, error: err.message }));
        return;
      }
      const req =
        m.op == "people"
          ? runTool("mention_people", { document: doc })
          : m.op == "list"
            ? runTool("comments", { document: doc, page: m.page ?? page() })
            : runTool("comment", { document: doc, action: m.op, thread: m.thread, ...(m.op == "seen" ? { replies: m.replies } : {}) });
      void req.then(
        (result) => {
          if ("threads" in result) keep(result.threads);
          else if ("thread" in result && result.thread) keep([result.thread]);
          tell({ type: "erga-comment-op-answer", id: m.id, ok: true, result });
        },
        (err: Error) => tell({ type: "erga-comment-op-answer", id: m.id, ok: false, error: err.message })
      );
      return;
    }
    if (m.type != "erga-comment-box") return;
    const a = on() ? askOf(m.raw) : NONE;
    if (!a) return;
    const text = a.ask?.act == "edit" ? texts.get(a.ask.comment) : undefined;
    // (An edit of a comment that this window never gave the page: not the page's to ask for. A page has a comment,
    // and so its ✎, only from an answer that went through keep.)
    if (a.ask?.act == "edit" && text == null) return;
    place = a.place;
    sheet = a.sheet;
    area.style.caretColor = "";
    look.classList.toggle("dark", a.dark);
    // (Over the frame: a load of the page again puts a new frame in its place.)
    if (a.ask?.card != state.ask?.card && host.previousElementSibling != ergaFrames.frame) ergaFrames.frame.after(host);
    send({ type: "asked", ask: a.ask, focus: a.focus, text: text ?? null });
  };
  addEventListener("message", hear);

  // The person's agent ended a turn (its panel says so: client/agent/person-agent.ts): a thread that waits for its
  // reply, and has none, says why (page-runtime/room/comments-state.ts).
  addEventListener("erga:agent-turn-end", (e) => {
    if (on()) send({ type: "ended", why: String((e as CustomEvent).detail) });
  });

  // Its keys are its own: Enter sends, Shift+Enter is a new line, Esc closes it (as the card's × does, and an edit's
  // Cancel). (The window's shortcuts hear theirs first, at the window, as they come down.)
  root.addEventListener("keydown", (e) => {
    const k = e as KeyboardEvent;
    k.stopPropagation();
    if (k.isComposing) return;
    if (list.kind == "open" && (list.options.length || !list.people) && !k.shiftKey && !k.ctrlKey && !k.metaKey && !k.altKey) {
      if (k.key == "Escape") {
        k.preventDefault();
        closeList();
        return;
      }
      if (!menu.hidden && (k.key == "ArrowDown" || k.key == "ArrowUp")) {
        k.preventDefault();
        suggest({ type: "move", by: k.key == "ArrowDown" ? 1 : -1 });
        return;
      }
      if (k.key == "Tab" || k.key == "Enter") {
        k.preventDefault();
        suggest({ type: "pick", index: list.index });
        return;
      }
    }
    if (k.key == "Enter" && !k.shiftKey) {
      k.preventDefault();
      send({ type: "send", text: area.value });
    } else if (k.key == "Escape") {
      k.preventDefault();
      send({ type: "cancel", text: area.value });
    }
  });
  area.addEventListener("input", (e) => {
    grow();
    if ((e as InputEvent).isComposing || area.selectionStart != area.selectionEnd) closeList();
    else suggest({ type: "input", text: area.value, end: area.selectionStart, handle });
  });
  // (The space a person types after "@agent" in the page's text: the box that the tag started has it already.)
  area.addEventListener("beforeinput", (e) => {
    const start = state.ask && startOf(state.ask);
    if (start && e.data == " " && area.value == start && area.selectionStart == start.length) e.preventDefault();
  });
  // Pictures dropped or pasted on a new comment's or a reply's box go with its comment (only images; each up to IMAGE_MAX).
  const attach = (files: File[]) => {
    const ok = files.filter((f) => TYPES.includes(f.type) && f.size <= IMAGE_MAX),
      no = files.filter((f) => !ok.includes(f));
    // (A box whose comment is on its way takes none: no address is made for them.)
    if (!files.length || !state.ask || state.busy.includes(state.ask.card)) return;
    send({
      type: "attach",
      pics: ok.map((file) => ({ file, url: URL.createObjectURL(file) }) satisfies Pic),
      ...(no.length
        ? {
            refused: `${no.map((f) => `“${f.name}”`).join(", ")}: a comment's picture is a PNG, JPEG, GIF or WebP, up to ${IMAGE_MAX / 1024 / 1024} MB.`,
          }
        : {}),
    });
  };
  const takes = (e: DragEvent) => !!state.ask && state.ask.act != "edit" && !!e.dataTransfer?.types.includes("Files");
  box.addEventListener("dragover", (e) => {
    if (!takes(e)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer!.dropEffect = "copy";
    box.classList.add("drop");
  });
  box.addEventListener("dragleave", () => box.classList.remove("drop"));
  box.addEventListener("drop", (e) => {
    box.classList.remove("drop");
    if (!takes(e)) return;
    e.preventDefault();
    e.stopPropagation();
    attach([...e.dataTransfer!.files]);
  });
  area.addEventListener("paste", (e) => {
    const files = [...(e.clipboardData?.files ?? [])];
    if (!files.length || !state.ask || state.ask.act == "edit") return;
    e.preventDefault();
    attach(files);
  });
  area.addEventListener("blur", closeList);
  area.addEventListener("selectionchange", () => {
    if (list.kind == "open" && (area.selectionStart != list.end || area.selectionEnd != list.end)) closeList();
  });
  for (const b of box.querySelectorAll(".go, .save")) b.addEventListener("click", () => send({ type: "send", text: area.value }));
  box.querySelector(".cancel")!.addEventListener("click", () => send({ type: "cancel", text: area.value }));
  box.addEventListener("mousedown", (e) => {
    if (e.target != area) e.preventDefault();
  });
  // (A click on the box's own edge: its text takes the keys, as a click in the text does.)
  box.addEventListener("click", (e) => {
    if (!(e.target as Element).closest("button, .menu")) area.focus();
  });

  ergaFrames.frame.after(host);
  for (const e of heard) hear(e);
}
