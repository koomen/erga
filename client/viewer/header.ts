// The viewer owns the bars throughout editing. The document and its text tools live in another window.
import { decodeFromPage } from "../../contracts/page/messages";
import { start, step, view, type HeaderEvent } from "./header-state";

const avatar = ".me-slot :is(.erga-account-btn, .avatar.me)";
const bars = ".erga-crumbs, .erga-view-buttons";

export function mountHeader() {
  const body = document.body,
    bar = document.querySelector<HTMLElement>(".erga-view-buttons")!,
    phone = matchMedia("(max-width: 759.98px)"),
    left = document.querySelector<HTMLButtonElement>(".erga-bar-l .erga-grip"),
    right = bar.querySelector<HTMLButtonElement>(".erga-grip")!,
    hint = right.title,
    arrow = bar.querySelector<HTMLButtonElement>(".erga-account-arrow")!,
    quick = bar.querySelector<HTMLElement>(".quick")!;
  const parts = document.querySelectorAll<HTMLElement>(".erga-crumbs, .erga-view-buttons > :is(.people,.save-state)");
  const key = bar.dataset.headerKey;
  let state = start(body.dataset.header == "minimized"),
    timer = 0;
  const tell = () => ergaFrames.send({ type: "erga-header", minimized: view(state).folded });
  // Size the real hit area once. Move the glass and the grip from the previous edge with
  // transforms so the avatar stays put and the breadcrumbs don't reflow on each frame.
  let glass: Animation | undefined;
  function slide(from: number, folding: boolean) {
    const to = bar.getBoundingClientRect().width;
    if (!to || from == to) return;
    const css = getComputedStyle(bar);
    const timing = { duration: parseFloat(css.getPropertyValue("--fold-ms")), easing: css.getPropertyValue("--fold-ease") };
    bar.classList.add("folding");
    glass?.cancel();
    glass = bar.animate([{ transform: `scaleX(${from / to})` }, { transform: "none" }], { ...timing, pseudoElement: "::before" });
    glass.onfinish = (e) => {
      if (e.target != glass) return;
      bar.classList.remove("folding");
      glass = undefined;
    };
    if (right.offsetWidth) {
      // On the first fold the dots arrive after the buttons have cleared their place.
      const fade =
        phone.matches && folding
          ? [
              { opacity: 0, offset: 0 },
              { opacity: 0, offset: 0.8 },
            ]
          : [];
      right.animate([{ transform: `translateX(${to - from}px)`, offset: 0 }, ...fade, { transform: "none", opacity: 1 }], timing);
    }
  }
  function paint(initial = false) {
    const v = view(state),
      closed = v.mode == "minimized";
    if (initial || body.dataset.header != v.mode) {
      const motion = !initial && !matchMedia("(prefers-reduced-motion: reduce)").matches;
      const scale = glass ? new DOMMatrixReadOnly(getComputedStyle(bar, "::before").transform).a : 1;
      const from = motion ? bar.getBoundingClientRect().width * scale : 0;
      const folding = body.dataset.header == "expanded";
      body.dataset.header = v.mode;
      for (const part of parts) part.inert = v.folded;
      quick.inert = closed;
      right.ariaLabel = v.folded ? "Expand header" : "Collapse header";
      right.title = phone.matches ? hint : right.ariaLabel;
      if (from) slide(from, folding);
      for (const el of bar.querySelectorAll(avatar)) {
        if (closed && phone.matches) el.setAttribute("aria-description", "Show quick actions");
        else el.removeAttribute("aria-description");
      }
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
    const next = step(state, e);
    if (next == state) return;
    const folded = view(state).folded;
    state = next;
    paint();
    if (key && folded != view(state).folded)
      try {
        if (folded) localStorage.removeItem(key);
        else localStorage.setItem(key, "minimized");
      } catch {}
  }
  paint(true);
  phone.onchange = () => {
    if (view(state).mode == "revealed") send("outside");
    paint(true);
    focus();
  };
  const face = () =>
    bar.querySelector<HTMLElement>(body.matches(".erga-editing.erga-editor-ready") ? "#me .avatar.me" : ".erga-account-btn")!;
  // Phone grips disappear at the drag threshold. Capture on the body to keep the release
  // off the page underneath and allow only one toggle per press, even across the frame.
  let drag: PointerEvent | null = null;
  for (const grip of [left, right]) {
    grip?.addEventListener("pointerdown", (e) => {
      if (!e.isPrimary || e.button != 0) return;
      e.preventDefault();
      if (!phone.matches || drag) return;
      // The cross-origin frame can swallow even captured moves. mountSelect clears this on release, cancel or blur.
      body.classList.add("shell-selecting");
      body.setPointerCapture(e.pointerId);
      drag = e;
    });
    grip?.addEventListener("click", (e) => {
      if (phone.matches && e.detail) return;
      send("toggle");
      if (phone.matches) (view(state).folded ? right : left)?.focus({ preventScroll: true });
    });
  }
  const release = () => (drag = null);
  body.addEventListener("lostpointercapture", (e) => {
    if (drag?.pointerId == e.pointerId) release();
  });
  window.addEventListener("blur", release);
  arrow.addEventListener("click", () => face().click());
  // fastClick fires a MouseEvent for a tap, so take the kind of pointer from the press.
  let touch = false;
  window.addEventListener(
    "pointerdown",
    (e) => {
      touch = e.pointerType != "mouse";
      if (touch && (e.target as Element).closest(bars)) send("near");
      if (
        !(e.target as Element).closest(
          bars + ", #account, #pages, #sharing, #doc-settings, #erga-tree, #zoom-menu, #export-menu, #more-menu"
        )
      )
        send("outside");
    },
    true
  );
  bar.addEventListener(
    "click",
    (e) => {
      if (!phone.matches || !(e.target as Element).closest(avatar)) return;
      if (state.mode == "minimized" || (state.mode == "touch" && e.detail && touch)) {
        e.preventDefault();
        e.stopPropagation();
        if (!e.detail) {
          send("hover");
          send("far");
          right.focus({ preventScroll: true });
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
  function pointer(y: number, overBar = false) {
    const near = state.mode == "hover" ? overBar : y <= bar.offsetTop + bar.offsetHeight + 48;
    if (state.near != near) send(near ? "near" : "far");
  }
  document.addEventListener(
    "pointermove",
    (e) => {
      if (drag?.pointerId == e.pointerId) {
        const x = e.clientX - drag.clientX;
        if (Math.abs(x) > Math.abs(e.clientY - drag.clientY)) {
          const before = state;
          send({ drag: x });
          if (state != before) drag = null;
        }
        return;
      }
      if (e.pointerType != "mouse" || e.buttons) return;
      // Leave the grip under a pointer aiming straight for it. The rest of the pill peeks.
      const target = e.target as Element;
      const over = bar.contains(target);
      if (phone.matches && state.mode == "minimized" && over && !right.contains(target)) send("hover");
      else pointer(e.clientY, over);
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
