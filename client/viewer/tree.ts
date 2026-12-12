// A document's tree in the viewer, for someone signed in (server/pages/viewer.ts): the last crumb opens the card below it
// (the document's on its own page, else the page's: server/pages/bars.ts), with the
// same tree as the editor's crumb and Documents show (client/pages/pages-tree.ts, loaded as pages-tree.js once the page
// is idle, and read then, so a click opens it whole on the next frame). Pages open in the viewer, files as themselves in a new
// tab. A click outside, or Escape, closes it. The tree's last answer is kept for the tab (the key Documents and the
// editor use), so it shows at once and is read again behind.

import { runTool } from "../common/tools";
import type { mountTree as mountPagesTree, TreeHandle } from "../pages/pages-tree";

type Initial = Parameters<typeof mountPagesTree>[1]["initial"];

export function mountTree(script: string, id: string, base: string, query: string): void {
  // (The title is in a meta, not an argument: it follows the first heading, and the page's build is its scripts.)
  const titleMeta = document.querySelector<HTMLMetaElement>('meta[name="erga-title"]');
  const buttons = [...document.querySelectorAll<HTMLButtonElement>(".erga-tree-btn")];
  const card = document.getElementById("erga-tree");
  if (!buttons.length || !card) return;
  // The crumb it opens from: the page's, on another of the document's pages (client/viewer/nav.ts), else the document's.
  const button = () => buttons.find((b) => b.matches(".erga-sub") == !!b.closest(".erga-in-page")) ?? buttons[0];
  const key = "erga:docs-tree:" + id;
  let tree: TreeHandle | null = null;
  if (titleMeta) new MutationObserver(() => tree?.setRootTitle(titleMeta.content)).observe(titleMeta, { attributeFilter: ["content"] });
  // The tree's script, and its answer kept for the tab (key): both read once the page is idle, the answer again
  // behind as the pointer or focus comes to the crumb. A click mounts the tree from them, whole, in its own task.
  let scriptIn = false;
  let loading: Promise<void> | null = null;
  const load = () =>
    (loading ??= import(script).then(
      () => {
        scriptIn = true;
      },
      () => {
        loading = null;
        throw new Error("Couldn't load the pages: check your connection and try again.");
      }
    ));
  let readAt = 0;
  const read = () => {
    if (tree || Date.now() - readAt < 2000) return;
    readAt = Date.now();
    runTool("ls", { document: id })
      .then((a) => {
        if (a?.entries) sessionStorage.setItem(key, JSON.stringify({ entries: a.entries, canEdit: !!a.canEdit }));
      })
      .catch(() => {
        readAt = 0;
      });
  };
  function mount() {
    const t = window.ergaTree!;
    const title = titleMeta?.content ?? "";
    let initial: Initial = null;
    try {
      initial = JSON.parse(sessionStorage.getItem(key) || "null");
    } catch {}
    card!.replaceChildren();
    tree = t.mountTree(card!, {
      id,
      base,
      editing: false,
      query,
      rootTitle: title,
      label: "Pages of " + title,
      initial,
      onChange: (a) => {
        try {
          sessionStorage.setItem(key, JSON.stringify({ entries: a.entries, canEdit: a.canEdit }));
        } catch {}
        tree?.setCurrent(t.pageAt(a.entries, base, window.ergaPageAddress()));
      },
    });
    return tree;
  }
  function toggle(open: boolean) {
    if (open == !card!.hidden) return;
    card!.hidden = !open;
    for (const b of buttons) if (b.hasAttribute("aria-expanded")) b.setAttribute("aria-expanded", String(open && b == button()));
    if (!open) {
      tree?.closeMenu();
      return;
    }
    if (tree) {
      tree.refresh();
      tree.focus();
      return;
    }
    if (scriptIn) {
      mount().focus();
      return;
    }
    card!.replaceChildren(Object.assign(document.createElement("p"), { className: "erga-tree-wait", textContent: "Loading pages…" }));
    load().then(
      () => {
        if (!card!.hidden) mount().focus();
      },
      (e: Error) =>
        card!.replaceChildren(Object.assign(document.createElement("p"), { className: "erga-tree-wait", textContent: e.message }))
    );
  }
  // Preload after the document finishes loading (never competing with initial frame load, matching edit-boot.ts),
  // and skip while in ?edit mode where the viewer crumb is hidden and the editor's own tree populates the same cache key.
  const warm = () => {
    if (document.body.classList.contains("erga-editing")) return;
    load().catch(() => {});
    read();
  };
  const idle = () => (window.requestIdleCallback ?? setTimeout)(warm);
  if (document.readyState == "complete") idle();
  else addEventListener("load", idle, { once: true });
  for (const b of buttons) {
    for (const type of ["pointerenter", "focus"])
      b.addEventListener(type, () => {
        load().catch(() => {});
        read();
      });
    // (Editing, the page's crumb opens the editor's pages: client/shell/naming.ts.)
    b.addEventListener("click", () => {
      if (!document.body.classList.contains("erga-editing")) toggle(card.hidden !== false);
    });
  }
  document.addEventListener("pointerdown", (e) => {
    const t = e.target as Element;
    if (!card.hidden && !card.contains(t) && !button().contains(t) && !t.closest?.(".et-menu")) toggle(false);
  });
  // A click in the page's frame never reaches this document: the window losing the focus to it says so.
  addEventListener("blur", () =>
    setTimeout(() => {
      if (document.activeElement?.id == "frame") toggle(false);
    })
  );
  card.addEventListener("keydown", (e) => {
    if (e.key == "Escape" && !e.defaultPrevented) {
      e.preventDefault();
      toggle(false);
      button().focus();
    }
  });
}
