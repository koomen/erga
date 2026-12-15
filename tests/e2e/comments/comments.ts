// Helpers for the comments' journey (comments.e2e.ts): the comments' cards as the page shows them, the box over them
// that the window around the page draws, the document's comment table as a person reads it, a person's agent's
// conversation, and a selection made with the mouse.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Editor } from "../helpers/editor";
import { ROOT } from "../helpers/env";
import { expect } from "../helpers/fixtures";
import { runTool } from "../helpers/tools";

/** The address of the comments' script, which a page's editor loads after it takes keys (page-runtime/room/frame.ts): for a hold of it. */
export function commentsScript(): RegExp {
  const built = join(ROOT, ".build");
  const assets: string[] = JSON.parse(readFileSync(join(built, "manifest.json"), "utf8")).frame;
  const chunk = assets.find((file) => file.includes("chunk-") && readFileSync(join(built, file), "utf8").includes("mountComments"));
  if (!chunk) throw new Error("Missing the comments module in the frame build");
  return new RegExp(chunk);
}

/** A name that no other test (nor a repeat of this one) uses: for logins and titles. */
export const unique = (name: string) => `${name}${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`;

/** Signs in as someone by the dev sign-in (/auth/github?as=): their session cookie. */
export async function signIn(root: string, as: string): Promise<string> {
  const r = await fetch(`${root}/auth/github?as=${as}&next=/documents`, { redirect: "manual" });
  const cookie = r.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .find((c) => /^erga_\d+=/.test(c));
  if (!cookie) throw new Error(`signing in as ${as}: ${r.status}`);
  return cookie;
}

/** The threads' cards, one string for each card, as the page shows them. */
export const cards = (ed: Editor) =>
  ed.comments<string[]>(`[...C.querySelectorAll(".card.th")].map((c) => c.innerText.replace(/\\s+/g, " ").trim())`);

export interface Thread {
  id: string;
  quote: string;
  comments: { by: string; via?: string; text: string; edited_at?: string; images?: { id: string; type: string; size: number }[] }[];
}

/** A document's open threads, from its comment table, as its owner (DEV_LOGIN) reads them (the read op comments). */
export async function threadsOf(root: string, document: string): Promise<Thread[]> {
  const r = await runTool<{ threads: Thread[] }>(root, "comments", { document });
  if (!r.ok) throw new Error(`comments: ${r.error}`);
  return r.result!.threads;
}

/** A person's agent's thread for the document `doc` (DEV_LOGIN's, or the person's whose session `cookie` is): its items, in order. */
export async function conversation(root: string, doc: string, cookie?: string) {
  const r = await fetch(`${root}/api/agent/conversation?doc=${doc}`, cookie ? { headers: { Cookie: cookie } } : {});
  return ((await r.json()) as { log: { busy: boolean; items: { kind: string; status?: string; text?: string }[] } }).log;
}

/**
 * The comment box, as the window around the page draws it over the page (client/common/comment-box.ts): its label, its
 * text, what it tells a screen reader about itself (`hint`: the card's note, noteOf), whether it has the focus, and
 * where it is on the screen; null while none shows. `lines`: its height, its line's height, and how far from the line's
 * middle the box's middle and the send button's middle are (px).
 */
export const theBox = (ed: Editor) =>
  ed.eval<{
    label: string;
    value: string;
    hint: string | null;
    focused: boolean;
    rect: { left: number; top: number; width: number; height: number };
    lines: { box: number; line: number; boxMid: number; goMid: number };
  } | null>(`(() => {
    const R = document.querySelector("erga-comment-box")?.shadowRoot, box = R?.getElementById("box");
    if (!box || box.hidden) return null;
    const area = box.querySelector("textarea"), go = box.querySelector(".go");
    const s = getComputedStyle(area), lh = parseFloat(s.lineHeight);
    const b = box.getBoundingClientRect(), a = area.getBoundingClientRect(), g = go.getBoundingClientRect();
    const line = a.top + parseFloat(s.borderTopWidth) + parseFloat(s.paddingTop) + lh / 2;
    const hint = R.getElementById(area.getAttribute("aria-describedby"));
    return { label: area.placeholder, value: area.value, hint: hint.hidden ? null : hint.textContent, focused: R.activeElement == area,
      rect: { left: Math.round(b.left), top: Math.round(b.top), width: Math.round(b.width), height: Math.round(b.height) },
      lines: { box: Math.round(b.height), line: Math.round(lh), boxMid: Math.round(b.top + b.height / 2 - line), goMid: Math.round(g.top + g.height / 2 - line) } };
  })()`);

/**
 * The note about the tag in the open card (page-runtime/room/comments.ts): its words, and where it is: `under` the
 * box's border by this much (px; in the box: less than 0), and whether all of it is in the card. Null: no note shows.
 */
export const noteOf = (ed: Editor) =>
  ed.comments<{ says: string; under: number; inCard: boolean } | null>(`(() => {
    const card = C.querySelector(".card.th:not(.dim)"), note = card?.querySelector(".hint"), box = card?.querySelector(".reply");
    if (!note || !box || getComputedStyle(note).visibility != "visible") return null;
    const n = note.getBoundingClientRect(), b = box.getBoundingClientRect(), c = card.getBoundingClientRect();
    return { says: getComputedStyle(note, "::before").content.slice(1, -1), under: Math.round(n.top - b.bottom),
      inCard: n.height > 0 && n.left >= c.left && n.right <= c.right && n.bottom <= c.bottom };
  })()`);

/** One frame's picture of a thread's card, as the page painted it. */
export interface CardFrame {
  /** The frame's time (ms, the same clock in the page and in the window around it). */
  at: number;
  /** Its text, as `cards` gives it. */
  text: string;
  /** Its buttons: "edit resolve". */
  acts: string;
  /** What its place for the box shows under the window's box: the box's label, or an edit's text; null with no box. */
  box: string | null;
  top: number;
  height: number;
}

/**
 * Every frame that the page paints of the first thread's card, and every frame that
 * the window around it paints of its box, from now until `stop`: each read after the frame's scripts and its layout,
 * just before its paint (where a ResizeObserver's call comes: an element that changes its width in each frame calls
 * it). A frame like the one before it is left out. The first one is the picture as this starts, the last one the
 * picture as it stops. `up`: when the page first heard, since the start, that the window's box is over an edit's place.
 */
export async function frames(ed: Editor) {
  const watch = (root: string, read: string) => `(() => {
    const seen = [], tick = document.createElement("i");
    tick.style.cssText = "position:fixed;left:-9px;top:0;height:1px;width:1px;visibility:hidden";
    let last = "", at = 0, n = 0, on = true, first;
    const look = () => {
      const now = JSON.stringify(${read});
      if (now != last) seen.push({ at, ...JSON.parse((last = now)) });
      first();
    };
    const ro = new ResizeObserver(look);
    const frame = (t) => {
      if (!on) return;
      at = performance.timeOrigin + t;
      tick.style.width = (++n % 2) + 1 + "px";
      requestAnimationFrame(frame);
    };
    (${root}).append(tick);
    ro.observe(tick);
    requestAnimationFrame(frame);
    window.__frames = () => { look(); on = false; ro.disconnect(); tick.remove(); return seen; };
    // (Back once it has its first frame: the picture before what comes next.)
    return new Promise((r) => (first = r));
  })()`;
  await ed.comments(`(() => {
    window.__up = 0;
    if (window.__heard) return;
    window.__heard = true;
    addEventListener("message", (e) => {
      if (!window.__up && e.data?.type == "erga-comment-height" && String(e.data.card).startsWith("e:")) window.__up = performance.timeOrigin + performance.now();
    });
  })()`);
  await ed.comments(
    watch(
      "C",
      `(() => {
        const c = C.querySelector(".card.th"), t = c?.querySelector(".slot .text"), r = c?.getBoundingClientRect();
        return c ? { text: c.innerText.replace(/\\s+/g, " ").trim(), acts: [...c.querySelectorAll("[data-act]")].map((b) => b.dataset.act).join(" "),
          box: t ? JSON.parse(getComputedStyle(t, "::before").content) : null, top: Math.round(r.top), height: Math.round(r.height) } : { text: null };
      })()`
    )
  );
  await ed.eval(
    watch(
      "document.body",
      `(() => {
        const R = document.querySelector("erga-comment-box")?.shadowRoot, box = R?.getElementById("box"), area = box?.querySelector("textarea");
        return area && !box.hidden ? { label: area.placeholder, value: area.value } : { label: null };
      })()`
    )
  );
  return {
    async stop() {
      const card = (await ed.comments<(CardFrame & { text: string | null })[]>("window.__frames()"))!;
      const box = await ed.eval<{ at: number; label: string | null; value: string }[]>("window.__frames()");
      return { card: card.filter((f): f is CardFrame => f.text != null), box, up: (await ed.comments<number>("window.__up"))! };
    },
  };
}

/** Waits until the box with this label has the focus, as a person sees its caret before they type. */
export async function boxFocused(ed: Editor, label: string) {
  await expect
    .poll(async () => {
      const b = await theBox(ed);
      return b?.focused ? b.label : null;
    })
    .toBe(label);
}

/** A click on the open card (its corner: a long thread's lines scroll in it): the box with this label, in it, takes the focus. */
export async function clickBox(ed: Editor, label: string) {
  await expect.poll(async () => (await theBox(ed))?.label ?? null).toBe(label);
  const r = await ed.comments<{ x: number; y: number; z: number }>(`(() => {
    const r = C.querySelector(".card.th:not(.dim)").getBoundingClientRect();
    return { x: r.left + 8, y: r.top + 8, z: window.ergaFrame.zoom };
  })()`);
  const f = await ed.frameAt();
  await ed.click(f.x + r!.x * r!.z, f.y + r!.y * r!.z);
  await boxFocused(ed, label);
}

/** The open card's place for the box, on the screen (px in the tab, after the zoom). */
export async function slotOnScreen(ed: Editor) {
  const r = await ed.comments<{ left: number; top: number; width: number; height: number; z: number }>(`(() => {
    const r = C.querySelector(".slot").getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height, z: window.ergaFrame.zoom };
  })()`);
  const f = await ed.frameAt();
  return {
    left: Math.round(f.x + r!.left * r!.z),
    top: Math.round(f.y + r!.top * r!.z),
    width: Math.round(r!.width * r!.z),
    height: Math.round(r!.height * r!.z),
  };
}

/** The phone's own bars over its keyboard, px (Pete's iPhone, 2026-12-14: the address pill and the keyboard's bar). */
const BARS = 98,
  PAN = 100;

/**
 * A phone's keyboard over the tab, `keys` px high, as an iPhone has it: the window keeps its size, and only the part
 * in sight gets shorter (visualViewport) and pans; an element's rect is from the part in sight (Safari: WebKit bug
 * 257375), so every place read in the tab is one on the phone's screen; and the phone's bars lie over the last BARS px
 * above the keys.
 * `show`: the phone pans PAN px while the field with the keys is under its bars or near them (Pete's iPhone did, in
 * both his pictures of 2026-12-13), and back with none. `sees`: where the sheet's parts are on the screen, each 0 when
 * right: how far the box is from its place in the sheet (across, down); how much of it or of the card's note is under
 * the bars while it has the keys; how much of the note is not under the box; how much of the sheet is off the screen
 * or under the keys; how far its end is from where it belongs (the keys' top; with the keys in its box, as far over
 * that as the phone has panned); the room under the note that is too much with the keys in its box, or too little for
 * the agent's circle with the keys elsewhere; and 1 when the circle shows with the keys in the box, or not without.
 * `off`: the tab as it was.
 */
export async function phoneKeyboard(ed: Editor, keys: number) {
  await ed.eval(`(() => {
    const vv = visualViewport, rect = Element.prototype.getBoundingClientRect;
    let tall = innerHeight - ${keys}, pan = 0;
    Object.defineProperty(vv, "height", { get: () => tall, configurable: true });
    Object.defineProperty(vv, "offsetTop", { get: () => pan, configurable: true });
    Element.prototype.getBoundingClientRect = function () {
      const r = rect.call(this);
      return new DOMRect(r.x, r.y - pan, r.width, r.height);
    };
    const tell = () => ["resize", "scroll"].forEach((type) => vv.dispatchEvent(new Event(type)));
    window.__phone = { pan: (to) => { pan = to; tell(); }, off: () => {
      delete vv.height; delete vv.offsetTop; Element.prototype.getBoundingClientRect = rect; tell();
    } };
    tell();
  })()`);
  const sees = await ed.eval<number>("visualViewport.height");
  return {
    async show() {
      // (Until it has nothing more to pan: the sheet may still be on its way as it looks.)
      await expect
        .poll(async () => {
          const b = await theBox(ed),
            pan = await ed.eval<number>("visualViewport.offsetTop");
          const to = b?.focused && pan + b.rect.top + b.rect.height + 50 > sees - BARS ? PAN : 0;
          await ed.eval(`window.__phone.pan(${to})`);
          return to - pan;
        })
        .toBe(0);
    },
    async sees() {
      const box = await theBox(ed),
        b = box?.rect,
        slot = await slotOnScreen(ed);
      const r = await ed.comments<{ note: number; noteEnd: number; top: number; bottom: number; z: number }>(`(() => {
        const c = C.querySelector(".card.sheet"), r = c.getBoundingClientRect(), n = c.querySelector(".hint").getBoundingClientRect();
        return { note: n.top, noteEnd: n.bottom, top: r.top, bottom: r.bottom, z: window.ergaFrame.zoom };
      })()`);
      const y = (await ed.frameAt()).y,
        on = (v: number) => Math.round(y + v * r!.z);
      if (!b) return null;
      const end = on(r!.bottom) - on(r!.noteEnd);
      return {
        box: [b.left - slot.left, b.top - slot.top],
        bars: box!.focused ? Math.max(0, Math.max(b.top + b.height, on(r!.noteEnd)) - (sees - BARS)) : 0,
        note: Math.max(0, b.top + b.height - on(r!.note)),
        sheet: Math.max(0, -on(r!.top)) + Math.max(0, on(r!.bottom) - sees),
        gap: sees - on(r!.bottom) - (box!.focused ? await ed.eval<number>("visualViewport.offsetTop") : 0),
        // (The sheet's own 8 px and its edge; with the keys elsewhere, the circle's 72 px.)
        end: Math.max(0, box!.focused ? end - 10 : 72 - end),
        circle: Number(box!.focused == ((await ed.eval(`getComputedStyle(document.querySelector(".agent")).visibility`)) != "hidden")),
      };
    },
    off: () => ed.eval("window.__phone.off()"),
  };
}

/**
 * The open thread's scroll in its card: how far down it is, and whether its newest comment is whole in view. `ends`: at
 * each change of the cards between a call with `watch` "start" and one with "stop", before the page painted it, whether
 * the thread was at its end.
 */
export const scrollOf = (ed: Editor, watch?: "start" | "stop") =>
  ed.comments<{ top: number; newest: boolean; ends: boolean[] }>(`(() => {
    const open = () => C.querySelector(".card.th:not(.dim) .msgs");
    const atEnd = () => { const m = open(); if (m) window.ends.push(m.scrollTop + m.clientHeight >= m.scrollHeight - 2); };
    if (${!!watch}) window.endsWatch?.disconnect();
    if (${watch == "start"}) { window.ends = []; (window.endsWatch = new MutationObserver(atEnd)).observe(C, { childList: true, subtree: true }); }
    const m = open();
    if (!m) return null;
    const box = m.getBoundingClientRect(), last = [...m.querySelectorAll(".msg")].at(-1).getBoundingClientRect();
    return { top: m.scrollTop, newest: last.bottom <= box.bottom + 1 && last.top >= box.top, ends: window.ends ?? [] };
  })()`);

/** Selects characters [from, to) of an element's first text node with the mouse, as a reader does (no editor's keys). */
export async function selectText(ed: Editor, selector: string, from: number, to: number) {
  const at = await ed.frame<{ x1: number; x2: number; y: number }>(`(() => {
    const t = document.querySelector(${JSON.stringify(selector)}).firstChild, r = document.createRange();
    r.setStart(t, ${from}); r.setEnd(t, ${to});
    const b = r.getBoundingClientRect(); return { x1: b.left, x2: b.right, y: b.top + b.height / 2 };
  })()`);
  const f = await ed.frameAt();
  const mouse = ed.page.mouse;
  await mouse.move(f.x + at.x1, f.y + at.y);
  await mouse.down();
  await mouse.move(f.x + (at.x1 + at.x2) / 2, f.y + at.y, { steps: 4 });
  await mouse.move(f.x + at.x2, f.y + at.y, { steps: 4 });
  await mouse.up();
}

export interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

/**
 * Where things are on the screen (px in the tab, after the zoom): a thread's card (null when it shows no card), its
 * highlighted text, the page's text column (the page's <body>), and the part of the page's frame that shows (its place).
 */
export async function onScreen(ed: Editor, thread: string) {
  const inFrame = await ed.frame<{ z: number; card: Box | null; text: Box; column: Box }>(`(() => {
    const box = (r) => ({ left: r.left, right: r.right, top: r.top, bottom: r.bottom });
    const C = document.querySelector("erga-comments").shadowRoot;
    const card = C.querySelector('.card.th[data-thread="${thread}"]');
    const ranges = [...(CSS.highlights.get("erga-comment-on") ?? []), ...(CSS.highlights.get("erga-comment") ?? [])];
    const rects = ranges.flatMap((r) => [...r.getClientRects()]);
    const text = { left: Math.min(...rects.map((r) => r.left)), right: Math.max(...rects.map((r) => r.right)),
      top: Math.min(...rects.map((r) => r.top)), bottom: Math.max(...rects.map((r) => r.bottom)) };
    return { z: window.ergaFrame.zoom, card: card ? box(card.getBoundingClientRect()) : null, text, column: box(document.body.getBoundingClientRect()) };
  })()`);
  const shell = await ed.eval<{ x: number; y: number; left: number; right: number }>(`(() => {
    const f = document.getElementById("frame"), r = f.getBoundingClientRect();
    return { x: r.left, y: r.top, left: f.offsetLeft, right: f.offsetLeft + f.offsetWidth };
  })()`);
  const z = inFrame.z;
  const screen = (b: Omit<Box, "width" | "height">): Box => {
    const s = { left: shell.x + b.left * z, right: shell.x + b.right * z, top: shell.y + b.top * z, bottom: shell.y + b.bottom * z };
    return { ...s, width: Math.round(s.right - s.left), height: Math.round(s.bottom - s.top) };
  };
  return {
    card: inFrame.card && screen(inFrame.card),
    text: screen(inFrame.text),
    column: screen(inFrame.column),
    place: { left: shell.left, right: shell.right },
  };
}

/** The pictures of a card in these frames, each one time: what it showed, where, and how high. */
export const looks = (card: CardFrame[]) =>
  [...new Set(card.map(({ at: _, ...look }) => JSON.stringify(look)))].map((l) => JSON.parse(l) as Omit<CardFrame, "at">);

/** What the window's box held in each frame that showed it for an edit. */
export const held = (box: { label: string | null; value: string }[]) => [
  ...new Set(box.filter((b) => b.label == "Edit your comment").map((b) => b.value)),
];
