// Links, read as Erga addresses (shared/browser/link-target.ts). To another of the document's pages: in this frame,
// even when the link names it by its Erga address or says "_top". Out of the document: a new tab, unless the link
// names its own target; "_self" takes the whole tab for an address of this Erga (another site: a new tab, always). A ⌘-, Ctrl- or Shift-click, or the middle button: a new tab, at
// a page's public address (never the token's). The viewer opens new tabs and the whole tab, on the reader's click.
// Editing, a link in the text being edited isn't followed, nor a place in the page (#id), but with ⌘ (Ctrl): in this
// tab then, as a click in the viewer (with Shift too: a new tab). Another of the document's pages opens in the
// editor, as the viewer goes there (erga-open).

import { followMod } from "../../shared/browser/app-keys";
import { editClick, linkTarget, placeOf } from "../../shared/browser/link-target";
import type { ReaderConfig } from "../../shared/page-html";

/** Follows the link that a click is on, if it is Erga's to follow. `editing`: the page is edited, or its editor starts. */
export function followLinks(C: ReaderConfig, tell: (m: unknown) => void, editing: () => boolean): (e: MouseEvent) => void {
  return (e) => {
    if (e.defaultPrevented || e.altKey || e.button != (e.type == "auxclick" ? 1 : 0)) return;
    const target = e.target as Element | null;
    const a = target && target.closest ? target.closest<HTMLAnchorElement>("a[href]") : null;
    const p = placeOf(window, C);
    if (!a || !p || a.hasAttribute("download")) return;
    let url: URL;
    try {
      url = new URL(a.href);
    } catch {
      return;
    }
    const to = linkTarget(url, p);
    const mod = followMod(e);
    const t = (a.getAttribute("target") || "").toLowerCase(),
      here = !t || t == "_self" || t == "_top" || t == "_parent";
    // Editing: shared/browser/link-target.ts (editClick) says what each click does. Also while the editor is still
    // starting on this page (erga-mode arrived, before data-erga-editing attaches): route through erga-open so the
    // switch happens in place instead of creating a native frame navigation.
    if (editing()) {
      const does = editClick(to, {
        mod,
        shift: e.shiftKey,
        aux: e.type == "auxclick",
        text: a.isContentEditable,
        target: t,
        own: a.getAttribute("href")!.charAt(0) == "#",
        mailto: /^mailto:/i.test(url.protocol),
      });
      if (!does) return;
      e.preventDefault();
      const out = to.kind == "page" ? to.public : to.kind == "erga" || to.kind == "out" ? to.url : null;
      if (does == "file") window.open(url.href, "_blank", "noopener,noreferrer");
      else if (does == "page" && to.kind == "page") {
        // A place in this page: the frame goes there itself (the viewer's swap is for another page).
        if (mod && url.hash && new URL(to.frame).pathname == location.pathname) {
          if (location.hash == url.hash) document.getElementById(decodeURIComponent(url.hash.slice(1)))?.scrollIntoView();
          else location.hash = url.hash;
        } else tell({ type: "erga-open", path: to.path || "index.html" });
      } else if (does != "stay" && out) tell({ type: "erga-go", url: out, tab: does == "tab" ? "new" : undefined });
      return;
    }
    if (to.kind == "none" || to.kind == "file") return;
    const tab = e.type == "auxclick" || e.metaKey || e.ctrlKey || e.shiftKey || t == "_blank";
    if (to.kind == "page" && !tab) {
      if (!here || (url.href == to.frame && t != "_top" && t != "_parent")) return;
      e.preventDefault();
      location.assign(to.frame);
      return;
    }
    const go = to.kind == "page" ? to.public : to.url;
    if (!go || (!tab && !here && t)) return;
    e.preventDefault();
    tell({ type: "erga-go", url: go, tab: tab || !t ? "new" : undefined });
  };
}
