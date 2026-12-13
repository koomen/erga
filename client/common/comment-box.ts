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

import { decodeFromPage } from "../../contracts/page/messages";
import { messageHTML } from "../../shared/browser/mentions";
import { LOOK } from "../../shared/browser/look";
import { hintOf, initial, step, type Ask, type BoxEvent, type Effect } from "./comment-box-state";
import * as mentions from "./mention-state";
import { runTool } from "./tools";

/** Where the page's card has its place for the box: px of the page's window. */
interface Place {
  x: number;
  y: number;
  w: number;
}

const STYLE = `
:host { all: initial; position: fixed; inset: 0; pointer-events: none; }
${LOOK}
.reply { position: absolute; display: flex; flex-wrap: wrap; align-items: flex-end; gap: 0 6px; box-sizing: border-box; pointer-events: auto; background: var(--bg);
  border: 1px solid var(--rule); border-radius: 9px; padding: 5px 5px 5px 10px; }
.menu { position: absolute; left: -1px; right: -1px; box-sizing: border-box; padding: 4px; overflow-y: auto; overscroll-behavior: contain;
  background: var(--bg); border: 1px solid var(--panel-border); border-radius: 9px; box-shadow: var(--shadow); }
.menu [role=option] { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 0 9px; min-height: 36px;
  cursor: pointer; border-radius: 6px; user-select: none; line-height: 18px; overflow-wrap: anywhere; }
.menu [aria-selected=true] { background: color-mix(in srgb, var(--caret) 14%, transparent); color: var(--link); }
.menu [role=option]:hover { color: var(--link); }
.menu small { color: var(--soft); font-size: 12px; flex: none; }
@media (pointer: coarse) { .menu [role=option] { min-height: 44px; } }
.reply[hidden] { display: none; }
/* How a comment reaches the agent, under what the person types. */
.hint { flex: 0 0 100%; margin: 2px 0 1px; color: var(--soft); font: 12px/16px var(--font); }
.reply:focus-within { border-color: var(--caret); }
.reply.busy { opacity: 0.6; }
.draft { position: relative; flex: 1; min-width: 0; }
textarea, .marks { display: block; width: 100%; border: 0; outline: none; resize: none; background: transparent; color: var(--fg); font: 13px/18px var(--font);
  box-sizing: border-box; padding: 3px 0; margin: 0; height: 24px; max-height: 160px; }
.marks { position: absolute; inset: 0; height: 100%; overflow: hidden; pointer-events: none; color: transparent;
  white-space: pre-wrap; overflow-wrap: break-word; }
.marks .mention { background: color-mix(in srgb, var(--caret) 18%, transparent); border-radius: 5px; }
textarea { position: relative; }
textarea::placeholder { color: var(--chrome); }
button { border: 0; padding: 0; font: inherit; cursor: pointer; display: grid; place-items: center; flex: none; }
button:focus-visible { outline: 2px solid var(--caret); outline-offset: 1px; }
.go { width: 24px; height: 24px; border-radius: 6px; background: var(--rule); color: var(--soft); }
.reply.has .go { background: var(--caret); color: #fff; }
svg { width: 14px; height: 14px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
@media (pointer: coarse) { textarea, .marks { font-size: 16px; line-height: 22px; padding: 1px 0; } }
`;

const LABEL = { add: "Comment", reply: "Reply", edit: "Edit your comment" } as const;

const str = (v: unknown, max: number) => (typeof v == "string" && v.length <= max ? v : null);
const num = (v: unknown): v is number => typeof v == "number" && Number.isFinite(v) && Math.abs(v) < 1e6;

/** The page's word for a box, if it is one: a card, what it is for, and where. */
function askOf(m: Record<string, unknown>): { ask: Ask | null; place: Place | null; dark: boolean; focus: boolean } | null {
  const b = m.box as Record<string, unknown> | null;
  if (b === null) return { ask: null, place: null, dark: false, focus: false };
  if (typeof b != "object") return null;
  const at = b.place as Record<string, unknown> | undefined;
  if (!at || !num(at.x) || !num(at.y) || !num(at.w) || at.w <= 0) return null;
  const place = { x: at.x, y: at.y, w: Math.min(at.w, 2000) };
  const a = b.anchor as Record<string, unknown> | undefined;
  const id = (k: string) => str(b[k], 100);
  let ask: Ask | null = null;
  if (b.act == "add" && b.card === "" && a && str(a.start, 1000) && str(a.end, 1000) && str(a.quote, 10_000) != null)
    ask = { card: "", act: "add", anchor: { start: a.start as string, end: a.end as string, quote: a.quote as string } };
  else if (b.act == "reply" && id("thread") && b.card === b.thread) ask = { card: id("thread")!, act: "reply", thread: id("thread")! };
  else if (b.act == "edit" && id("comment") && b.card === `e:${b.comment}`)
    ask = { card: b.card as string, act: "edit", comment: id("comment")! };
  return ask && { ask, place, dark: b.dark === true, focus: b.focus === true };
}

/**
 * The box over the page's frame, for document `doc` (its id) and the page the frame shows (`page`: its path). `on`:
 * whether the page may have one now (it is in the editor, or a commenter's).
 */
export function mountCommentBox(doc: string, page: () => string, on: () => boolean = () => true) {
  const host = document.createElement("erga-comment-box");
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `<style>${STYLE}</style><div class="c" id="c"><div class="reply" id="box" hidden>
    <div class="draft">
      <div class="marks" aria-hidden="true"></div>
      <textarea rows="1" aria-autocomplete="list" aria-controls="mentions" autocomplete="off" data-1p-ignore data-lpignore="true" data-bwignore></textarea>
    </div>
    <button type="button" class="go" aria-label="Send (Enter)" title="Send  Enter"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V6M6.5 11.5 12 6l5.5 5.5"/></svg></button>
    <p class="hint" id="hint"></p>
    <div class="menu" role="listbox" aria-label="Mentions" id="mentions" hidden></div>
  </div></div>`;
  const look = root.getElementById("c")!,
    box = root.getElementById("box")!,
    menu = root.getElementById("mentions")!,
    hint = root.getElementById("hint")!,
    marks = box.querySelector<HTMLElement>(".marks")!,
    area = box.querySelector("textarea")!;

  // Only the backgrounds show through the textarea. The native control keeps the caret, selection and spelling.
  area.addEventListener("scroll", () => {
    marks.scrollTop = area.scrollTop;
  });

  let state = initial;
  let place: Place | null = null;
  /** The height last told to the page. */
  let told = 0;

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
      label.textContent = { agent: "Agent", owner: "Owner", editor: "Editor" }[role];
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
      const space = /[\s.,!?;:)]/.test(area.value.charAt(effect.end)) ? "" : " ";
      area.setRangeText(effect.text + space, effect.start, effect.end, "end");
      area.focus();
      grow();
    }
  }

  function closeList() {
    if (list.kind == "open") suggest({ type: "close" });
  }

  function send(e: BoxEvent) {
    const next = step(state, e);
    state = next.state;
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
      area.value = f.text;
      grow();
    } else if (f.do == "focus") {
      area.focus();
      area.setSelectionRange(area.value.length, area.value.length);
    } else if (f.do == "page") {
      if (root.activeElement == area) ergaFrames.frame.focus();
    } else if (f.do == "tell") tell(f.message);
    else if (f.do == "read") {
      runTool("comments", { document: doc, page: page() }).then(
        (r) => {
          const c = r.threads.flatMap((t) => t.comments).find((x) => x.id == f.comment);
          if (c) send({ type: "loaded", card: f.card, text: c.text });
          else tell({ type: "erga-comment-failed", card: f.card, action: "edit", message: "The comment is gone." });
        },
        (err: Error) => tell({ type: "erga-comment-failed", card: f.card, action: "edit", message: err.message })
      );
    } else {
      const { ask, text } = f;
      const args =
        ask.act == "add"
          ? { action: "add" as const, page: page(), anchor: ask.anchor, text }
          : ask.act == "reply"
            ? { action: "reply" as const, thread: ask.thread, text }
            : { action: "edit" as const, comment: ask.comment, text };
      const posted = ask.act == "edit" ? undefined : window.ergaAgentPanel?.onComment;
      runTool("comment", { document: doc, ...args }).then(
        (r) => {
          posted?.(text, r);
          send({
            type: "answered",
            card: ask.card,
            action: ask.act,
            thread: r.thread ?? null,
            ...(r.agent ? { agent: r.agent } : {}),
            busy: !!window.ergaAgentPanel?.busy,
          });
        },
        (err: Error) => send({ type: "failed", card: ask.card, action: ask.act, message: err.message, text })
      );
    }
  }

  function grow() {
    area.style.height = "";
    area.style.height = Math.min(160, area.scrollHeight) + "px";
    marks.innerHTML = area.value.includes("@") ? messageHTML(area.value, true) + "\n" : "";
    marks.scrollTop = area.scrollTop;
    box.classList.toggle("has", !!area.value.trim());
  }

  /** The part of the window the frame's page shows in: its place, and of that what the frame covers. */
  function frameView() {
    const f = ergaFrames.frame,
      r = f.getBoundingClientRect();
    return {
      r,
      left: Math.max(r.left, f.offsetLeft),
      right: Math.min(r.right, f.offsetLeft + f.offsetWidth),
      top: r.top,
      bottom: r.bottom,
    };
  }

  let looping = false;
  /** The box where its place is on the screen, each frame while it is open: the page and the frame move under it. */
  function draw() {
    const ask = state.ask;
    box.hidden = !ask || !place;
    if (!ask || !place) return;
    area.placeholder = LABEL[ask.act];
    const says = hintOf(ask);
    hint.textContent = says;
    hint.hidden = !says;
    area.setAttribute("aria-label", LABEL[ask.act]);
    const busy = state.busy.includes(ask.card) || (ask.act == "edit" && state.was == null);
    area.readOnly = busy;
    box.classList.toggle("busy", busy);
    const v = frameView(),
      z = ergaFrames.scale();
    const left = v.r.left + place.x * z,
      top = v.r.top + place.y * z;
    Object.assign(box.style, { left: left + "px", top: top + "px", width: place.w * z + "px" });
    // Only over the frame's place: never over the window's bars, the agent's panel, or a page that is hidden.
    host.style.clipPath = `inset(${v.top}px ${innerWidth - v.right}px ${innerHeight - v.bottom}px ${v.left}px)`;
    host.style.visibility = ergaFrames.frame.checkVisibility({ visibilityProperty: true }) ? "" : "hidden";
    if (marks.hasChildNodes()) marks.style.width = area.clientWidth + "px";
    const h = box.offsetHeight;
    if (!menu.hidden) {
      // The comment sheet on a phone sits just above the keyboard. Open into the larger visible space.
      const vv = window.visualViewport;
      const above = top - Math.max(v.top, vv?.offsetTop ?? 0) - 5;
      const below = Math.min(v.bottom, vv ? vv.offsetTop + vv.height : innerHeight) - top - h - 5;
      menu.style.top = below >= above ? "calc(100% + 5px)" : "";
      menu.style.bottom = below < above ? "calc(100% + 5px)" : "";
      menu.style.maxHeight = Math.max(0, Math.min(230, Math.max(above, below))) + "px";
    }
    if (h != told) {
      told = h;
      tell({ type: "erga-comment-height", card: ask.card, height: h });
    }
    if (!looping) {
      looping = true;
      requestAnimationFrame(() => {
        looping = false;
        draw();
      });
    }
  }

  addEventListener("message", (e) => {
    if (!ergaFrames.from(e)) return;
    const m = decodeFromPage(e.data);
    if (!m) return;
    // A page that came in the frame: the box of the one before closes.
    if (m.type == "erga-hello" || m.type == "erga-nav") {
      place = null;
      send({ type: "asked", ask: null, focus: false });
      return;
    }
    // Narrow comments shell bridge: lets the frame list, resolve, and reopen threads on this document's current page
    // using the shell's session, with no edit key in the frame (add/reply/edit stay strictly in this shadow-DOM box).
    if (m.type == "erga-comment-op") {
      if (!on()) {
        tell({ type: "erga-comment-op-answer", id: m.id, ok: false, error: "Comments are not open." });
        return;
      }
      const req =
        m.op == "list"
          ? runTool("comments", { document: doc, page: page() })
          : runTool("comment", { document: doc, action: m.op, thread: m.thread });
      void req.then(
        (result) => tell({ type: "erga-comment-op-answer", id: m.id, ok: true, result }),
        (err: Error) => tell({ type: "erga-comment-op-answer", id: m.id, ok: false, error: err.message })
      );
      return;
    }
    if (m.type != "erga-comment-box") return;
    const a = on() ? askOf(m.raw) : { ask: null, place: null, dark: false, focus: false };
    if (!a) return;
    place = a.place;
    look.classList.toggle("dark", a.dark);
    if (a.ask?.card != state.ask?.card) {
      told = 0;
      // (Over the frame: a load of the page again puts a new frame in its place.)
      if (host.previousElementSibling != ergaFrames.frame) ergaFrames.frame.after(host);
    }
    send({ type: "asked", ask: a.ask, focus: a.focus });
  });

  // The person's agent ended a turn (its panel says so: client/agent/person-agent.ts): a thread that waits for its
  // reply, and has none, says why (page-runtime/room/comments-state.ts).
  addEventListener("erga:agent-turn-end", (e) => {
    if (on()) send({ type: "ended", why: String((e as CustomEvent).detail) });
  });

  // Its keys are its own: Enter sends, Shift+Enter is a new line, Esc closes it. (The window's shortcuts hear theirs
  // first, at the window, as they come down.)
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
      send({ type: "cancel" });
    }
  });
  area.addEventListener("input", (e) => {
    grow();
    if ((e as InputEvent).isComposing || area.selectionStart != area.selectionEnd) closeList();
    else suggest({ type: "input", text: area.value, end: area.selectionStart });
  });
  area.addEventListener("blur", closeList);
  area.addEventListener("selectionchange", () => {
    if (list.kind == "open" && (area.selectionStart != list.end || area.selectionEnd != list.end)) closeList();
  });
  box.querySelector("button")!.addEventListener("click", () => send({ type: "send", text: area.value }));
  box.addEventListener("mousedown", (e) => {
    if (e.target != area) e.preventDefault();
  });

  ergaFrames.frame.after(host);
}
