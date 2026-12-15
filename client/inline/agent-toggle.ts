// The agent's circle and panel (server/pages/agent.ts), after them: open as the person left it on this document, or on
// the pages outside a document (client/common/agent-panel.ts), but closed on a phone, before the page paints; then
// its button, the round one, Esc in the panel and ⌘J open and close it. On a phone, that is kept for the tab's reload
// alone (keepNarrow). It grows
// out of its circle and shrinks back into it (client/style.css, .agent).

import { keptWidth } from "../agent/layout";
import { keptLogo, keptName, showLogo, showName } from "../common/agent-logo";
import {
  keepNarrow,
  narrowOpen,
  pageDoc,
  paneZoom,
  panelVisit,
  restorePanel,
  savePanel,
  shouldAutoFocusAgent,
  type Drawn,
} from "../common/agent-panel";

declare global {
  interface Window {
    ergaAgent?: { show(open: boolean, opts?: { focus?: boolean; persist?: boolean }): void; open(): boolean };
    /** On a document's page: the editor's layout put on again, for the agent open or closed (server/pages/viewer.ts). */
    ergaLayoutEarly?: () => void;
  }
}

/**
 * The panel as the tab's last page left it, drawn before this page paints: its conversation, its model and its scroll
 * place (its end, or where the person had read back to), if it was this person's and this page's thread (the same
 * document, or no document on both). The agent's script then loads the conversation, and draws only what changed.
 */
function drawAsLeft(kept: Drawn | null, doc: string | null) {
  try {
    const agent = document.getElementById("agent")!;
    if (!kept || kept.person != agent.dataset.person || kept.doc != doc) return;
    const log = document.getElementById("agent-log")!,
      model = document.getElementById("agent-model")!;
    if (kept.thread) agent.dataset.thread = kept.thread;
    log.style.setProperty("--time-w", kept.times);
    log.innerHTML = kept.log;
    model.innerHTML = kept.model;
    // Read back there, it stays so, at that row (data-back: the place, for the agent's script, client/agent/agent-chat.ts,
    // as the copy's rows may yet wrap otherwise): else the agent's script follows the output.
    if (kept.bottom) log.removeAttribute("data-back");
    else log.dataset.back = JSON.stringify({ row: kept.row, off: kept.off });
    // Read back, "Jump to latest" shows from the first frame too.
    document.getElementById("agent-jump")!.hidden = kept.bottom;
    // (A copy that has no such row: at the end, the latest.)
    const place = () => {
      const row = kept.bottom || kept.row == null ? null : log.querySelector(`[data-row="${kept.row}"]`);
      log.scrollTop = row ? log.scrollTop + row.getBoundingClientRect().top - log.getBoundingClientRect().top + kept.off : log.scrollHeight;
    };
    place();
    // Someone who reads has the stylesheet from a script (client/inline/viewer-style.ts), which this script does not
    // wait for. Before it the log scrolls nowhere, and would stay at its first line: its place again when the
    // stylesheet gives the log its box, before the page paints.
    const scrolls = () => getComputedStyle(log).overflowY == "auto";
    if (!scrolls())
      new ResizeObserver((_, o) => {
        if (!scrolls()) return;
        o.disconnect();
        place();
      }).observe(log);
  } catch {
    /* a copy from an older page */
  }
}

export default function agentToggle(): void {
  const body = document.body,
    card = document.querySelector<HTMLElement>("#agent .agent-card")!,
    fab = document.getElementById("agent-fab")!;
  const narrow = matchMedia("(max-width: 759.98px)"),
    doc = pageDoc();
  const set = (open: boolean) => {
    body.classList.toggle("agent-open", open);
    card.inert = !open;
    fab.setAttribute("aria-expanded", String(open));
  };
  const show = (open: boolean, opts?: { focus?: boolean; persist?: boolean }) => {
    set(open);
    if (opts?.persist !== false) {
      if (narrow.matches) keepNarrow(open, doc);
      else savePanel({ open }, doc);
    }
    // The page and the bars slide over to make room, or back (the editor's layout keeps up by itself, once it runs).
    if (!narrow.matches) window.ergaLayoutEarly?.();
    if (open) window.dispatchEvent(new CustomEvent("erga:agent-shown", { detail: { focus: opts?.focus !== false } }));
    else fab.focus();
  };
  window.ergaAgent = { show, open: () => body.classList.contains("agent-open") };
  // Outside a document the panel is at the left, as wide as the person made it on any page (a document's page has its
  // side too, as its body starts: viewer-layout-early.ts). client/agent/layout.ts follows the window from here.
  if (!doc) document.documentElement.style.setProperty("--agent-w", keptWidth());
  // Its first state, with no motion (a page that opens with it open shows it open).
  body.classList.add("no-motion");
  const kept = restorePanel(doc);
  if (doc) panelVisit(doc);
  set(narrow.matches ? narrowOpen(doc) : kept.open);
  // Shown from now (server/pages/agent.ts sends it hidden), and drawn before the browser paints again: never empty,
  // where the tab's last page left a conversation. (Shown first: a hidden log keeps no scroll place.)
  const logo = keptLogo();
  if (logo) showLogo(logo);
  const name = keptName();
  if (name) showName(name);
  const agent = document.getElementById("agent")!;
  // (Its text size, kept for the person: client/agent/pane-zoom.ts.)
  agent.style.setProperty("--agent-zoom", String(paneZoom(agent.dataset.person ?? "")));
  agent.hidden = false;
  drawAsLeft(kept.drawn, doc);
  requestAnimationFrame(() => requestAnimationFrame(() => body.classList.remove("no-motion")));
  // Collapsed with the mouse, focus goes back to the circle with no ring (Chrome would draw one, as focus comes from the
  // box); with the keyboard (Esc, ⌘J, Enter on the button), the ring shows. Tabbing away and back shows it again.
  document.getElementById("agent-close")!.addEventListener("click", (e) => {
    fab.classList.toggle("by-pointer", e.detail > 0);
    show(false);
  });
  fab.addEventListener("blur", () => fab.classList.remove("by-pointer"));
  fab.addEventListener("click", () => show(true, { focus: shouldAutoFocusAgent("fab", matchMedia("(pointer: coarse)").matches) }));
  document.getElementById("agent")!.addEventListener("keydown", (e) => {
    if (e.key == "Escape" && !e.defaultPrevented && body.classList.contains("agent-open")) {
      e.preventDefault();
      show(false);
    }
  });
  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() == "j") {
      e.preventDefault();
      show(!body.classList.contains("agent-open"));
    }
  });
}
