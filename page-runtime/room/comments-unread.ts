// A reply counts only while its body shows in the active card. Keep its own clock across redraws: the card's DOM
// is replaced on each reply, and several replies can cross the visible edge at different times.
import type { CommentsOptions } from "./comments";
import type { Thread } from "./comments-state";
import { ms } from "../../shared/browser/timescale";

type Read = { kind: "looking"; until: number } | { kind: "saving" | "seen" | "failed" };
type Event = { type: "view"; visible: string[]; now: number } | { type: "saved" | "failed"; ids: string[] };

export function step(before: ReadonlyMap<string, Read>, event: Event) {
  const state = new Map(before);
  const save: string[] = [];
  let next = Infinity;
  if (event.type == "view") {
    for (const [id, r] of before) if ((r.kind == "looking" || r.kind == "failed") && !event.visible.includes(id)) state.delete(id);
    for (const id of event.visible) {
      const r = before.get(id);
      if (r && r.kind != "looking") continue;
      const until = r?.until ?? event.now + ms(500);
      if (until <= event.now && save.length < 100) {
        state.set(id, { kind: "saving" });
        save.push(id);
      } else {
        state.set(id, { kind: "looking", until });
        next = Math.min(next, until);
      }
    }
  } else
    for (const id of event.ids) {
      // A late list or a reply's answer can still carry the old unread bit.
      // On refusal show the pulse again, but wait for another viewing before asking again.
      state.set(id, { kind: event.type == "saved" ? "seen" : "failed" });
    }
  return { state, save, next };
}

/** Half the message, or half the scroll pane for a message taller than it. The last 28px fade away above Reply. */
function visible(win: Window, card: HTMLElement, o: CommentsOptions) {
  const msgs = card.querySelector<HTMLElement>(".msgs")!;
  const area = msgs.getBoundingClientRect(),
    view = o.shows();
  const top = Math.max(0, view.top, area.top);
  const end = area.bottom - (card.querySelector<HTMLElement>(".more")!.hidden ? 0 : 28 / o.zoom());
  const bottom = Math.min(win.innerHeight, view.bottom, end);
  if (top >= bottom) return [];
  const ids = new Set<string>();
  for (const el of msgs.querySelectorAll<HTMLElement>("[data-unread]")) {
    if (el.classList.contains("pics") && !el.querySelector<HTMLImageElement>("img")?.naturalWidth) continue;
    const b = el.getBoundingClientRect();
    if (
      b.height &&
      b.right > view.left &&
      b.left < view.right &&
      Math.min(b.bottom, bottom) - Math.max(b.top, top) >= Math.min(b.height, end - area.top) / 2
    )
      ids.add(el.dataset.unread!);
  }
  return [...ids];
}

export function replyViews(win: Window, root: ShadowRoot, o: CommentsOptions, queue: () => void) {
  let state = new Map<string, Read>();
  let timer = 0;
  function view(card?: HTMLElement) {
    const thread = card?.dataset.thread;
    const ids = card && thread && !win.document.hidden && !root.getElementById("whole") ? visible(win, card, o) : [];
    if (!ids.length && !state.size) return;
    const { state: updated, save, next } = step(state, { type: "view", visible: ids, now: performance.now() });
    state = updated;
    win.clearTimeout(timer);
    timer = Number.isFinite(next) ? win.setTimeout(queue, next - performance.now()) : 0;
    if (!save.length) return;
    queue();
    const answer = (type: "saved" | "failed") => {
      state = step(state, { type, ids: save }).state;
      queue();
    };
    void o.call("comment", { action: "seen", thread, replies: save }).then(
      () => answer("saved"),
      () => answer("failed")
    );
  }
  const change = () => {
    if (win.document.hidden) view();
    else queue();
  };
  win.document.addEventListener("visibilitychange", change);
  const loads = new AbortController();
  root.addEventListener("load", queue, { capture: true, signal: loads.signal });
  return {
    view,
    unread: (t: Thread) =>
      t.comments.some((c) => {
        const kind = state.get(c.id)?.kind;
        return c.unread && kind != "saving" && kind != "seen";
      }),
    remove() {
      win.clearTimeout(timer);
      loads.abort();
      win.document.removeEventListener("visibilitychange", change);
    },
  };
}

// An extra layer of yellow over the existing highlight. Leave the two named ranges intact: the paper's own
// selection controls consult them too. Share one screen-only rule across the page and any paper's shadow root.
export function replyPulse(win: Window) {
  const w = win as Window & typeof globalThis;
  let sheet: CSSStyleSheet | null = null;
  const roots = new Set<Document | ShadowRoot>();
  let timer = 0;
  let motion: MediaQueryList | undefined;
  function tick() {
    w.clearTimeout(timer);
    if (w.document.hidden) return;
    const still = motion!.matches;
    // Over the normal 30% yellow this gives the pin's 34–65% pulse (74% for reduced motion).
    const alpha = still ? 0.63 : 0.28 - 0.22 * Math.cos((performance.now() * Math.PI) / 1200);
    (sheet!.cssRules[0] as CSSStyleRule).style.backgroundColor = `rgba(250,204,21,${alpha.toFixed(3)})`;
    // Changing a highlight rule restyles text across the page. Limit the 2.4s cycle to 30 updates.
    if (!still) timer = w.setTimeout(tick, 80);
  }
  return (ranges: Range[]) => {
    const wanted = new Set(ranges.map((r) => r.startContainer.getRootNode() as Document | ShadowRoot));
    for (const root of roots)
      if (!wanted.has(root)) {
        root.adoptedStyleSheets = root.adoptedStyleSheets.filter((s) => s !== sheet);
        roots.delete(root);
      }
    if (!ranges.length) {
      if (!motion) return;
      w.clearTimeout(timer);
      motion.removeEventListener("change", tick);
      w.document.removeEventListener("visibilitychange", tick);
      motion = undefined;
      return;
    }
    if (!sheet) {
      sheet = new w.CSSStyleSheet({ media: "screen" });
      sheet.replaceSync("::highlight(erga-comment-unread) {}");
    }
    for (const root of wanted)
      if (!roots.has(root)) {
        root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
        roots.add(root);
      }
    if (!motion) {
      motion = w.matchMedia("(prefers-reduced-motion: reduce)");
      motion.addEventListener("change", tick);
      w.document.addEventListener("visibilitychange", tick);
      tick();
    }
  };
}
