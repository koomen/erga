// The viewer owns the bars throughout editing. The document and its text tools live in another window.
import { decodeFromPage } from "../../contracts/page/messages";
import { start, step, view, type HeaderEvent } from "./header-state";

const avatar = ".me-slot :is(.erga-account-btn, .avatar.me)";
const bars = ".erga-crumbs, .erga-view-buttons";

export function mountHeader() {
  const body = document.body,
    button = document.getElementById("btn-minimize")!;
  const bar = button.closest<HTMLElement>(".erga-view-buttons")!;
  const arrow = bar.querySelector<HTMLButtonElement>(".erga-account-arrow")!;
  const parts = document.querySelectorAll<HTMLElement>(".erga-crumbs, .erga-view-buttons > :is(.quick,.people,.save-state)");
  const key = bar.dataset.headerKey;
  let state = start(body.dataset.header == "minimized"),
    timer = 0;
  const tell = () => ergaFrames.send({ type: "erga-header", minimized: state.mode == "minimized" });
  function paint(initial = false) {
    const v = view(state),
      closed = v.mode == "minimized";
    if (initial || body.dataset.header != v.mode) {
      body.dataset.header = v.mode;
      for (const part of parts) part.inert = closed;
      for (const el of bar.querySelectorAll(avatar)) {
        if (closed) el.setAttribute("aria-description", "Show header");
        else el.removeAttribute("aria-description");
      }
      button.dataset.tip = v.mode == "expanded" ? "Minimize" : "Keep open";
      button.setAttribute("aria-label", button.dataset.tip);
      tell();
    }
    body.toggleAttribute("data-translucent", v.tone == "translucent");
    if (arrow.hidden == v.arrow) arrow.hidden = !v.arrow;
    if (v.wait && !timer)
      timer = window.setTimeout(() => {
        timer = 0;
        send("timeout");
      }, 260);
    if (!v.wait && timer) {
      clearTimeout(timer);
      timer = 0;
    }
  }
  function send(e: HeaderEvent) {
    if (state.mode == "touch" && (e == "tap" || e == "outside")) bar.querySelector<HTMLElement>(".me-slot [aria-expanded=true]")?.click();
    state = step(state, e);
    paint();
  }
  paint(true);
  const face = () =>
    bar.querySelector<HTMLElement>(body.matches(".erga-editing.erga-editor-ready") ? "#me .avatar.me" : ".erga-account-btn")!;
  button.addEventListener("click", (e) => {
    send("toggle");
    if (!e.detail && state.mode == "minimized") face().focus({ preventScroll: true });
    if (key)
      try {
        if (state.mode == "expanded") localStorage.removeItem(key);
        else localStorage.setItem(key, "minimized");
      } catch {}
  });
  arrow.addEventListener("click", () => face().click());
  // fastClick fires a MouseEvent for a tap, so take the kind of pointer from the press.
  let touch = false;
  window.addEventListener(
    "pointerdown",
    (e) => {
      touch = e.pointerType != "mouse";
      if (touch && (e.target as Element).closest(bars)) send("near");
      if (!(e.target as Element).closest(bars + ", #account, #pages, #sharing, #doc-settings, #erga-tree, #zoom-menu")) send("outside");
    },
    true
  );
  bar.addEventListener(
    "click",
    (e) => {
      if (!(e.target as Element).closest(avatar)) return;
      if (state.mode == "minimized" || (state.mode == "touch" && e.detail && touch)) {
        e.preventDefault();
        e.stopPropagation();
        if (!e.detail) {
          send("hover");
          send("far");
          button.focus({ preventScroll: true });
        } else send("tap");
      }
    },
    true
  );
  // A menu extending beyond the bar also holds it open. Mouse focus left behind after a click does not.
  function focus() {
    const held =
      !!document.activeElement?.matches(":is(.erga-crumbs,.erga-view-buttons) :focus-visible") ||
      !!document.querySelector(':is(.erga-crumbs,.erga-view-buttons) [aria-expanded="true"]');
    if (state.focus != held) send(held ? "focus" : "blur");
  }
  document.addEventListener("focusin", focus);
  document.addEventListener("focusout", () => queueMicrotask(focus));
  const menus = new MutationObserver(focus);
  for (const el of document.querySelectorAll(bars)) menus.observe(el, { subtree: true, attributeFilter: ["aria-expanded"] });
  function pointer(y: number) {
    const near = y <= bar.offsetTop + bar.offsetHeight + 48;
    if (state.near != near) send(near ? "near" : "far");
  }
  document.addEventListener(
    "pointermove",
    (e) => {
      if (e.pointerType != "mouse") return;
      // Returning from a cross-origin frame to the same element may deliver only a move, without pointerover.
      if (state.mode == "minimized" && (e.target as Element).closest(avatar)) send("hover");
      else pointer(e.clientY);
    },
    { passive: true }
  );
  // A finger leaving the glass ends every tap. Keep the bars solid until the next press on the page.
  document.documentElement.addEventListener("pointerleave", (e) => {
    if (e.pointerType == "mouse") send("far");
  });
  window.addEventListener("erga-typing", () => {
    const typing = body.classList.contains("chrome-hidden");
    if (typing != state.typing) send(typing ? "type" : "wake");
  });
  window.addEventListener("message", (e) => {
    if (!ergaFrames.from(e)) return;
    const m = decodeFromPage(e.data);
    if (m?.type == "erga-hello") tell();
    if (m?.type == "erga-scroll") {
      const down = m.y > 0;
      if (state.down != down) send(down ? "down" : "top");
    }
    if (m?.type == "erga-pointer") {
      if (m.toolbar) {
        if (!state.near) send("near");
      } else if (m.tap) send("outside");
      else pointer(ergaFrames.frame.getBoundingClientRect().top + m.y * ergaFrames.scale());
    }
  });
}
