// Document-only find bar on a document's page (client/viewer/viewer.ts), viewing and editing alike.
// Opens from More's Find too (window.ergaFind), where there is no keyboard. Catches Cmd/Ctrl+F whether focus is in the document, the top bars, or the agent pane, and searches only
// inside the document frame (including open comment cards). A second Cmd/Ctrl+F while the bar is already open
// does not preventDefault, falling through to the browser's native find bar.

import { decodeFromPage } from "../../contracts/page/messages";
import { isMac } from "../../shared/browser/app-keys";
import {
  findAnnouncement,
  findCounter,
  findStep,
  INITIAL_FIND,
  isFindKey,
  isFindNextKey,
  normalizeSelection,
  type FindEffect,
  type FindEvent,
  type FindState,
} from "../../shared/browser/find";

const UP_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m18 15-6-6-6 6"/></svg>`;
const DOWN_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>`;
const CLOSE_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>`;

/** Mounts the floating document find bar and its keyboard/message wiring on a document viewer page. */
export function mountFind(): void {
  let state: FindState = INITIAL_FIND;
  let bar: HTMLDivElement | null = null;
  let input: HTMLInputElement | null = null;
  let countEl: HTMLSpanElement | null = null;
  let liveEl: HTMLSpanElement | null = null;
  let handoffFresh = false;
  let forwarded = 0;

  function ensureBar(): HTMLDivElement {
    if (bar) return bar;
    const el = document.createElement("div");
    el.id = "erga-find";
    el.className = "erga-find";
    el.setAttribute("role", "search");
    el.setAttribute("aria-label", "Find in document");
    el.hidden = true;
    el.innerHTML =
      `<input id="erga-find-input" class="erga-find-input" type="search" aria-label="Find in document" placeholder="Find in document" autocomplete="off" data-1p-ignore data-lpignore="true" data-bwignore spellcheck="false">` +
      `<span id="erga-find-count" class="erga-find-count" aria-hidden="true"></span>` +
      `<span id="erga-find-live" class="erga-sr-only" role="status" aria-live="polite" aria-atomic="true"></span>` +
      `<button type="button" id="erga-find-prev" class="erga-find-btn" aria-label="Previous match" title="Previous match (Shift+Enter)">${UP_SVG}</button>` +
      `<button type="button" id="erga-find-next" class="erga-find-btn" aria-label="Next match" title="Next match (Enter)">${DOWN_SVG}</button>` +
      `<button type="button" id="erga-find-close" class="erga-find-btn" aria-label="Close find" title="Close (Esc)">${CLOSE_SVG}</button>`;
    document.body.append(el);
    bar = el;
    input = el.querySelector<HTMLInputElement>("#erga-find-input")!;
    countEl = el.querySelector<HTMLSpanElement>("#erga-find-count")!;
    liveEl = el.querySelector<HTMLSpanElement>("#erga-find-live")!;

    input.addEventListener("input", () => {
      handoffFresh = false;
      send({ type: "query", query: input!.value });
    });
    el.addEventListener("keydown", (e) => {
      if (e.isComposing) return;
      if (e.key == "Enter" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        send({ type: "step", dir: e.shiftKey ? -1 : 1 });
      } else if (e.key == "Escape") {
        e.preventDefault();
        e.stopPropagation();
        send({ type: "close", returnFocus: true });
      }
    });
    el.querySelector("#erga-find-prev")!.addEventListener("click", () => send({ type: "step", dir: -1 }));
    el.querySelector("#erga-find-next")!.addEventListener("click", () => send({ type: "step", dir: 1 }));
    el.querySelector("#erga-find-close")!.addEventListener("click", () => send({ type: "close", returnFocus: true }));
    return el;
  }

  function render() {
    if (!bar && !state.open) return;
    const el = ensureBar();
    el.hidden = !state.open;
    if (input && input.value != state.query) input.value = state.query;
    const counter = findCounter(state.query, state.total, state.index);
    if (countEl) {
      countEl.textContent = counter;
      countEl.classList.toggle("empty", !!state.query && state.total == 0);
    }
    if (liveEl) {
      const next = state.open ? findAnnouncement(state.query, state.total, state.index) : "";
      if (liveEl.textContent != next) liveEl.textContent = next;
    }
  }

  function run(effect: FindEffect) {
    switch (effect.do) {
      case "focus-input":
        ensureBar();
        handoffFresh = true;
        forwarded = 0;
        input?.focus();
        input?.select();
        return;
      case "search":
        ergaFrames.send({ type: "erga-find", query: effect.query, index: effect.index });
        return;
      case "step":
        ergaFrames.send({ type: "erga-find-step", dir: effect.dir });
        return;
      case "clear":
        ergaFrames.send({ type: "erga-find-close" });
        return;
      case "focus-doc":
        ergaFrames.frame.focus();
        ergaFrames.send({ type: "erga-focus" });
        return;
    }
  }

  function send(event: FindEvent) {
    const next = findStep(state, event);
    state = next.state;
    render();
    for (const effect of next.effects) run(effect);
  }

  function shellSelection(): string {
    const active = document.activeElement;
    if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
      if (active.id == "erga-find-input") return "";
      const s = active.selectionStart ?? 0,
        e = active.selectionEnd ?? 0;
      return e > s ? normalizeSelection(active.value.slice(s, e)) : "";
    }
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return "";
    return normalizeSelection(String(sel));
  }

  window.addEventListener(
    "keydown",
    (e) => {
      if (e.isComposing) return;
      if (isFindKey(e, isMac)) {
        // Second Cmd/Ctrl+F while Erga's find bar is already open falls through to the browser's native find bar.
        if (state.open) return;
        e.preventDefault();
        e.stopPropagation();
        send({ type: "open", selection: shellSelection() });
        return;
      }
      if (!state.open) return;
      const dir = isFindNextKey(e, isMac);
      if (dir) {
        e.preventDefault();
        e.stopPropagation();
        send({ type: "step", dir });
        return;
      }
      if (e.key == "Escape" && (e.target as Element | null)?.closest?.("#erga-find")) {
        e.preventDefault();
        e.stopPropagation();
        send({ type: "close", returnFocus: true });
      }
    },
    true
  );

  // More's Find (client/common/more.ts): the way in with no keyboard.
  window.ergaFind = () => send({ type: "open", selection: "" });

  window.addEventListener("message", (e) => {
    if (!ergaFrames.from(e)) return;
    const m = decodeFromPage(e.data);
    if (!m) return;
    if (m.type == "erga-find-open") send({ type: "open", selection: m.selection });
    else if (m.type == "erga-find-type" && state.open && input) {
      const s = input.selectionStart ?? input.value.length,
        end = input.selectionEnd ?? input.value.length;
      if (handoffFresh) {
        const next = input.value.slice(0, s) + m.text + input.value.slice(end);
        input.value = next;
        forwarded = s + m.text.length;
        handoffFresh = false;
        input.setSelectionRange(forwarded, forwarded);
        send({ type: "query", query: next });
      } else {
        // Forwarded keystrokes left the document frame before the find input gained focus, so they precede direct typing.
        const pos = Math.min(forwarded, input.value.length);
        const next = input.value.slice(0, pos) + m.text + input.value.slice(pos);
        input.value = next;
        forwarded = pos + m.text.length;
        input.setSelectionRange(s + m.text.length, end + m.text.length);
        send({ type: "query", query: next });
      }
    } else if (m.type == "erga-find-step") send({ type: "step", dir: m.dir });
    else if (m.type == "erga-find-state") send({ type: "matches", query: m.query, total: m.total, index: m.index });
    else if (m.type == "erga-hello") send({ type: "frame-loaded" });
  });
}
