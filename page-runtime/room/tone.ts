// The page's tone, for the look of the editor's parts on it (dark on a dark page): its background, its root's, or its
// body's when the root has none, as the browser would. Read when asked (after a change applied to the page, after a
// render), when a stylesheet loads, and when the system or the page switches themes (class, style or data-theme on
// <html> or <body>), at most once a task.

import { brightness, clearColor, DARK } from "../../shared/browser/page-color";

/** Tells `tell` whether the page in `win` is dark, while it is watched. */
export function pageTone(win: Window, tell: (dark: boolean) => void) {
  const d = win.document,
    observer = new MutationObserver(queue);
  let watched = false,
    queued = false;
  function sync() {
    if (!watched) return;
    let cs = win.getComputedStyle(d.documentElement);
    if (cs.backgroundImage == "none" && clearColor(cs.backgroundColor) && d.body) cs = win.getComputedStyle(d.body);
    tell((brightness(cs.backgroundColor) ?? 1) < DARK);
  }
  function queue() {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      sync();
    });
  }
  win.matchMedia?.("(prefers-color-scheme: dark)").addEventListener("change", queue);
  // (A stylesheet's load event doesn't bubble: heard on its way down.)
  d.addEventListener(
    "load",
    (e) => {
      if ((e.target as Element).localName == "link") queue();
    },
    true
  );
  return {
    /** Reads the tone again, soon. */
    queue,
    /** Watches the page from now on, and reads its tone at once. */
    watch() {
      watched = true;
      observer.disconnect();
      for (const el of [d.documentElement, d.body]) {
        if (el) observer.observe(el, { attributes: true, attributeFilter: ["class", "style", "data-theme"] });
      }
      sync();
    },
    /** The page is no longer watched. */
    stop() {
      watched = false;
      observer.disconnect();
    },
  };
}
