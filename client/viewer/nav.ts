// Which of the document's pages is shown, for everyone on a document's page (server/pages/viewer.ts): the frame says
// when the page in it goes to another of the document's pages (a link followed: server/pages/reader.ts), and the
// address bar follows, without a reload: /<owner>/<slug>/<page>, ?edit kept while editing. ergaPageAddress() is the
// page's address now. And a link that leaves the document, and the document's address, which the frame's copy needs.
//
// Trap: a link in the frame opens another page with no reload, so the page shown is the meta `erga-page`, not the
// address the frame opened with. Code that loads the frame again takes the address from `ergaFrames.src()`, never a
// copy made at load.

import { decodeFromPage } from "../../contracts/page/messages";
import { live } from "../live/client";
import { activityDoes } from "../shell/reload-state";
import { pageAddress, viewerTitle } from "../../document/model/pages";

/** The document's page `path` as the address names it: "" for the document's own, a folder for its index. */
const suffix = (file: string) => {
  let s = file.replace(/\.html$/i, "");
  s = s == "index" ? "" : s.replace(/\/index$/, "");
  return s ? "/" + s.split("/").map(encodeURIComponent).join("/") : "";
};

/**
 * The last crumb for the page `path` of the document, named `name` (its head's, reader.ts: "" when it has none): none
 * on the document's own page; else its name, or else its file's (a folder's for its index), as its address says it.
 */
export function subCrumb(path: string, name: string): string | null {
  const at = pageAddress(path);
  return at ? name || at.slice(at.lastIndexOf("/") + 1) : null;
}

const meta = (name: string) => document.querySelector<HTMLMetaElement>('meta[name="' + name + '"]');

/** The first response, a rename and a later frame head all use the same rule for the tab. */
function showTabTitle() {
  const doc = meta("erga-title");
  if (doc)
    document.title = viewerTitle(
      meta("erga-page")?.content ?? "",
      { title: document.documentElement.dataset.pageTitle },
      doc.content,
      doc.dataset.set == "true"
    );
}

export function showDocumentTitle(name: { title: string; titleSet: boolean }) {
  const doc = meta("erga-title");
  if (!doc) return;
  doc.content = name.title;
  doc.dataset.set = String(name.titleSet);
  showTabTitle();
  const crumb = document.querySelector<HTMLElement>(".erga-crumbs .erga-here:not(.erga-sub)");
  if (crumb?.firstElementChild) {
    crumb.firstElementChild.textContent = name.title;
    if (crumb.matches(".erga-tree-btn"))
      crumb.setAttribute("aria-label", name.title + (pageAddress(meta("erga-page")?.content ?? "") ? "" : ": its pages"));
  }
}

export function mountNav(iconBase?: string): void {
  // The last crumb (server/pages/bars.ts, subCrumb): the page shown, when it isn't the document's own, by the name its
  // head says (erga-head). Until the head of a page just opened says it, the crumb stays as it was: the frame still
  // shows the last page until then. The document's pages open from the last crumb (client/viewer/tree.ts): on another
  // of its pages, the document's crumb is a link to its own page, and its caret goes.
  const nav = document.querySelector<HTMLElement>(".erga-crumbs"),
    sub = nav?.querySelector<HTMLElement>(".erga-sub"),
    subSep = nav?.querySelector<HTMLElement>(".erga-sub-sep");
  const showSub = (name: string | null) => {
    if (!nav || !sub || !subSep) return;
    const label = name == null ? null : subCrumb(meta("erga-page")?.content ?? "", name);
    sub.hidden = subSep.hidden = label == null;
    nav.classList.toggle("erga-in-page", label != null);
    // (The document's own crumb is where you are only on its own page.)
    for (const here of nav.querySelectorAll(".erga-here:not(.erga-sub), #doc-title")) {
      if (label == null) here.setAttribute("aria-current", "page");
      else here.removeAttribute("aria-current");
      if (!here.matches(".erga-tree-btn, #doc-title")) continue;
      if (label == null) here.removeAttribute("role");
      else here.setAttribute("role", "link");
      here.setAttribute("aria-label", here.textContent + (label == null ? ": its pages" : ""));
      // (The editor's title says it itself: client/shell/naming.ts.)
      if (here.id) continue;
      if (label == null) here.setAttribute("aria-expanded", "false");
      else here.removeAttribute("aria-expanded");
    }
    if (label == null) return;
    sub.firstElementChild!.textContent = label;
    if (sub.matches(".erga-tree-btn")) sub.setAttribute("aria-label", `${label}: the document's pages`);
    sub.toggleAttribute("data-long", label.length > 6);
  };
  // The document's title, on another of its pages, goes to its own page; the editor's title does the same
  // (client/shell/naming.ts).
  nav?.addEventListener(
    "click",
    (e) => {
      const title = (e.target as Element).closest?.(".erga-here:not(.erga-sub)");
      if (!title || !nav.classList.contains("erga-in-page") || document.body.classList.contains("erga-editing")) return;
      e.preventDefault();
      e.stopPropagation();
      location.assign(meta("erga-address")!.content + location.search);
    },
    true
  );
  const tellAddress = () => {
    const addr = meta("erga-address")?.content;
    if (addr) ergaFrames.send({ type: "erga-address", address: location.origin + addr });
  };
  window.ergaPageAddress = () => meta("erga-address")!.content + (meta("erga-page") ? suffix(meta("erga-page")!.content) : "");
  // The page shown has one owner, the meta erga-page; the rest follows it here: the address, its entry in the history
  // (ergaPage: which page the entry is for, client/viewer/edit-boot.ts and client/shell/pages.ts read it), and the
  // pencil's link. The editor, opening another page in place, says so here too (client/shell/pages.ts, swapTo).
  window.ergaShowPage = (path) => {
    let m = meta("erga-page");
    if (!m) {
      m = document.head.appendChild(document.createElement("meta"));
      m.name = "erga-page";
      m.content = "";
    }
    if (m.content == path || (!path && !suffix(m.content))) return;
    m.content = path;
    if (!suffix(path)) showSub(null);
    const here = ergaPageAddress();
    history.replaceState({ ...history.state, ergaPage: path || undefined }, "", here + location.search + location.hash);
    document.querySelector(".erga-view-buttons a[aria-pressed]")?.setAttribute("href", ergaWithEdit(here, true));
  };
  // The page's head (reader.ts): the tab follows viewerTitle; its icon is
  // the page's, else Erga's (the one the page came with).
  const erga = document.querySelector<HTMLLinkElement>('link[rel="icon"]')?.cloneNode() as HTMLLinkElement | undefined;
  // Back: the tab's hash changed by itself (typed in the address bar, Back, a link to it), so the page goes there.
  addEventListener("hashchange", () => ergaFrames.send({ type: "erga-hash", hash: location.hash }));
  // The page's script says it is up (reader.ts): it learns the document's public address, for the links in a copy.
  // (Now too, in case the page said hello before this module loaded.)
  tellAddress();
  addEventListener("message", (e) => {
    if (!ergaFrames.from(e)) return;
    const m = decodeFromPage(e.data);
    if (!m) return;
    switch (m.type) {
      case "erga-nav":
        ergaShowPage(m.path);
        return;
      case "erga-head": {
        document.documentElement.dataset.pageTitle = m.title;
        showTabTitle();
        showSub(m.name);
        const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
        if (m.icon) {
          if (link) {
            // Document-relative favicons go through same-origin /d/<id>/doc/ (or public path), never cross-site pages origin.
            const pages = meta("erga-pages")?.content;
            const href = iconBase && pages && m.icon.startsWith(pages) ? iconBase + m.icon.slice(pages.length) : m.icon;
            link.removeAttribute("type");
            link.href = href;
          }
        } else if (link && erga) link.replaceWith(erga.cloneNode());
        return;
      }
      case "erga-hash": {
        if (m.hash == location.hash) return;
        // As the page changed it: a new place is a new entry (page-places.ts), so Back goes to the page's last place.
        const url = location.pathname + location.search + m.hash;
        if (m.push) history.pushState(history.state, "", url);
        else history.replaceState(history.state, "", url);
        return;
      }
      case "erga-hello":
        tellAddress();
        return;
      // (What the person does in the page holds a release as the editor's does: activityDoes, client/live/live.ts.)
      case "erga-activity":
        if (activityDoes(m.kind).holds) live((l) => l.activity());
        return;
      case "erga-go": {
        // A link that leaves the document (page-links.ts): an address outside Erga always gets a new tab.
        const activation = (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation;
        if (activation?.isActive === false) return;
        if (m.tab == "new" || new URL(m.url).origin != location.origin) window.open(m.url, "_blank", "noopener,noreferrer");
        else location.assign(m.url);
        return;
      }
    }
  });
}
