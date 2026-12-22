// Which of the document's pages the editor holds, and going to another one: in place while editing, else to its address.
//
// Another of the document's pages, opened while editing (the pages card, a link on the page, your agent's open_page),
// opens in place: the room holds every page already, so the frame goes to the new page (page-frame.ts, load), whose
// editor starts from its text. The frame's address changes in place (no entry in the tab's
// history: Back would go through it first). The controls, the agent's pane and its conversation, and the cards stay as they are. The
// address changes as it would have (a new entry in the history), and Back and Forward go between the pages the same way.
// Anything else (viewing, a page the room hasn't got yet, a folder's address) is a page load.

import { isPage, pageUrl, resolvePage } from "../../document/model/pages";
import { pageForNav } from "./reload-state";
import { $, BASE, type Shell } from "./shell";

/** (Before the shell's other parts: `shell` has the document and its files; who this tab is and the editor come before the first call.) */
export function mountPages(shell: Shell) {
  let started = false;
  // Which of the document's pages the editor holds: the one the viewer shows (the meta erga-page, which
  // client/viewer/nav.ts owns), else the document's own. Another page opened in place while editing changes it (swapTo).
  let pagePath = document.querySelector<HTMLMetaElement>('meta[name="erga-page"]')?.content || shell.info.path;
  /** A page's address (the editor's, while editing), given its path in the document; the root page's for null. */
  const addressOf = (path: string | null) => {
    const doc = shell.docName?.address ?? document.querySelector<HTMLMetaElement>('meta[name="erga-address"]')?.content ?? "";
    // A path that isn't a page file ("blog/", a folder) is an address as it is: the app finds its page.
    const at =
      path == null
        ? doc
        : isPage(path)
          ? pageUrl(doc, path)
          : `${doc}/${path
              .replace(/^\/+|\/+$/g, "")
              .split("/")
              .map(encodeURIComponent)
              .join("/")}`;
    return (
      at.replace(/\/$/, "") +
      (shell.as ? shell.as + (shell.editor.state.editing ? "&edit" : "") : shell.editor.state.editing ? "?edit" : "")
    );
  };
  /**
   * Goes to an address, once: the tree (after its own move or delete), the "tree" event and the catch-up on
   * reconnecting (stillHere) may all ask for the same one at once, and a second navigation would cut the first short.
   */
  let goingTo: string | null = null;
  const goTo = (url: string, replace = false) => {
    if (goingTo == url) return;
    goingTo = url;
    // Following this page to where it moved (or went), with the tree open: it stays open there.
    if (replace && !$("pages").hidden) {
      try {
        sessionStorage.setItem("erga:pages-open", BASE);
      } catch {
        /* private mode */
      }
    }
    // (A navigation that doesn't unload this page, only its hash changing, can be asked for again later.)
    setTimeout(() => {
      if (goingTo == url) goingTo = null;
    }, 2000);
    if (replace) location.replace(url);
    else location.assign(url);
  };
  /**
   * Goes to another of the document's pages: in place while editing (swapPage), else to its address. Only a path inside
   * the document: the page's own script can ask (the frame's "open"), and "../.." would take this tab elsewhere on this site.
   */
  const openPage = (path: string) => {
    if (
      !path
        .replace(/\/$/, "")
        .split("/")
        .every((s) => s && s != "." && s != "..")
    )
      return;
    const resolved =
      resolvePage((p) => shell.treeEntries.some((e) => e.path == p && e.type == "page"), path, shell.info.path)?.file ?? path;
    if (!swapPage(resolved)) goTo(addressOf(path));
  };
  let swaps: Promise<void> = Promise.resolve();
  /** Opens `path` in place, if it can (else false: the caller loads its address). `push`: a new entry in the history. */
  function swapPage(path: string, push = true): boolean {
    if (
      !started ||
      !shell.editor.state.editing ||
      !shell.docName?.address ||
      !shell.treeEntries.some((e) => e.path == path && e.type == "page")
    )
      return false;
    swaps = swaps
      .then(() => swapTo(path, push))
      .catch((e) => {
        console.error(e);
        location.assign(addressOf(path));
      });
    return true;
  }
  /** Updates the editor's current page and its chrome when switching pages (in-place swap or native frame nav). */
  function syncPage(path: string): boolean {
    if (path == pagePath) return false;
    pagePath = path;
    shell.latestContext = null;
    // What was said of the last page was of it alone.
    shell.problemHold.clear();
    shell.alerts.left();
    shell.naming.togglePages(false);
    shell.people.presenceChanged();
    shell.naming.tree()?.setCurrent(path);
    if (shell.docName?.address) shell.naming.viewHref(shell.docName.address);
    return true;
  }
  function swapTo(path: string, push: boolean) {
    if (!syncPage(path)) return;
    shell.page.load(path);
    // The new page has the focus for its editor, unless the agent's box has it.
    if (!$("agent").contains(document.activeElement)) shell.page.focus();
    // A new entry in the history, then the page shown (client/viewer/nav.ts: the address and the entry follow).
    if (push) window.history.pushState({ ...window.history.state, ergaPage: path }, "", addressOf(path));
    window.ergaShowPage(path);
  }

  return {
    /** The page that the editor holds. */
    get path() {
      return pagePath;
    },
    addressOf,
    goTo,
    openPage,
    swapPage,
    /** The frame went to `path` by itself: whether the editor follows it there. */
    went(path: string) {
      const next = pageForNav(shell.editor.state.editing, pagePath, path, shell.info.path);
      return next.changed && syncPage(next.path);
    },
    /** The shell is ready: pages open in place from now on, and Back and Forward go between them. */
    start() {
      started = true;
      // Each entry in the history says which page it is (the pencil's and the viewer's say it as they're made:
      // client/viewer/edit-boot.ts, client/viewer/nav.ts). Viewing, the viewer follows Back and Forward alone.
      if (typeof window.history.state?.ergaPage != "string")
        window.history.replaceState({ ...window.history.state, ergaPage: pagePath }, "");
      addEventListener("popstate", () => {
        if (!shell.editor.state.editing) return;
        const to = window.history.state?.ergaPage;
        if (typeof to == "string") {
          if (to != pagePath && !swapPage(to, false)) location.reload();
          return;
        }
        // An entry that doesn't say (made before this page loaded): this page, unless its address is another's.
        if (shell.docName?.address && location.pathname != "/" && location.pathname != pageUrl(shell.docName.address, pagePath))
          location.reload();
      });
    },
  };
}
