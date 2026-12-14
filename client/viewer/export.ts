// The document's Export menu (#btn-export -> #export-menu, server/pages/viewer.ts): Print or save as PDF (Download as
// PDF, where the page makes its own: window.ergaPdf, which the page says with erga-pdf) and Download as ZIP, available
// to every reader (viewers and editors alike, viewing and editing). Folded into More on a narrow bar, it opens under More.

import { decodeFromPage } from "../../contracts/page/messages";
import { isMac } from "../../shared/browser/app-keys";
import { anchorOf } from "../common/more";

export function mountExport(): void {
  const button = document.getElementById("btn-export");
  const menu = document.getElementById("export-menu");
  if (!button || !menu) return;

  const key = menu.querySelector<HTMLElement>(".ex-key");
  if (key) key.textContent = isMac ? "⌘P" : "Ctrl+P";
  const pdf = menu.querySelector<HTMLElement>('[data-export="pdf"]');
  window.addEventListener("message", (e) => {
    const m = ergaFrames.from(e) ? decodeFromPage(e.data) : null;
    if (m?.type != "erga-pdf" || !pdf) return;
    pdf.querySelector("b")!.textContent = m.own ? "Download as PDF" : "Print or save as PDF";
    pdf.querySelector("span")!.textContent = m.own
      ? "This document's own PDF"
      : "Opens the print dialog for this page, without Erga's bars";
  });

  let open = false;
  const items = () => [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')];

  function setOpen(next: boolean, focus = false): void {
    if (open == next) return;
    open = next;
    button!.setAttribute("aria-expanded", String(next));
    menu!.hidden = !next;
    if (!next) return;
    const r = anchorOf(button!).getBoundingClientRect();
    const w = menu!.offsetWidth;
    menu!.style.left = `${Math.max(12, Math.min(window.innerWidth - w - 12, r.right - w))}px`;
    menu!.style.top = `${r.bottom + 8}px`;
    if (focus) items()[0]?.focus({ preventScroll: true });
    // (A page may make its own PDF only once it has started: asked again each time.)
    ergaFrames.send({ type: "erga-pdf-ask" });
  }

  button.addEventListener("click", (e) => {
    e.stopPropagation();
    setOpen(!open, !e.detail);
  });

  menu.addEventListener("click", (e) => {
    const item = (e.target as Element).closest<HTMLElement>("[data-export]");
    if (!item) return;
    const act = item.dataset.export;
    setOpen(false);
    if (act == "pdf") ergaFrames.send({ type: "erga-print" });
  });

  document.addEventListener(
    "pointerdown",
    (e) => {
      if (!open) return;
      const path = e.composedPath();
      if (!path.includes(menu) && !path.includes(button)) setOpen(false);
    },
    true
  );

  // Clicking into the document's cross-origin frame blurs this window: close the menu cleanly.
  window.addEventListener("blur", () => {
    if (open) setOpen(false);
  });

  window.addEventListener(
    "keydown",
    (e) => {
      if (!open) return;
      if (e.key == "Escape") {
        setOpen(false);
        button.focus();
      } else if (e.key == "ArrowDown" || e.key == "ArrowUp") {
        const all = items();
        const at = all.indexOf(document.activeElement as HTMLElement);
        const next = at < 0 ? (e.key == "ArrowDown" ? 0 : all.length - 1) : (at + (e.key == "ArrowDown" ? 1 : all.length - 1)) % all.length;
        all[next]?.focus();
      } else return;
      e.preventDefault();
      e.stopImmediatePropagation();
    },
    true
  );
}
