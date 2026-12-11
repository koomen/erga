// The page's head (shared/page-head.ts), told to the viewer (erga-head: client/viewer/nav.ts): its title and icon, for the
// viewer's tab, once it's parsed and each time it changes (an edit, or the page's script). And its name, for the last
// crumb: as the tree names it (document/model/pages.ts, titleOf), its first h1, else its <title> (not a blank page's
// "Untitled"), else its first heading of any level.

const text = (el: Element | null) => (el?.textContent ?? "").replace(/\s+/g, " ").trim();

function nameOf(): string {
  const title = document.title.trim();
  return (
    text(document.querySelector("body h1")) ||
    (title.toLowerCase() == "untitled" ? "" : title) ||
    text(document.querySelector("body :is(h2, h3, h4, h5, h6)"))
  );
}

/** Tells the head once the page is parsed, and as it changes. `say`: tells it if it changed; `again`: tells it anyway. */
export function watchPageHead(tell: (m: unknown) => void): { say: () => void; again: () => void } {
  let said = "";
  const say = () => {
    const icon = document.querySelector<HTMLLinkElement>('head link[rel~="icon" i]');
    const head = { title: document.title.trim(), icon: icon ? icon.href : "", name: nameOf().slice(0, 120) };
    if (JSON.stringify(head) == said) return;
    said = JSON.stringify(head);
    tell({ type: "erga-head", ...head });
  };
  const watch = () => {
    say();
    new MutationObserver(say).observe(document.head || document.documentElement, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });
    // (The name's heading is in the body: its words, and headings added or taken away.)
    if (document.body) new MutationObserver(say).observe(document.body, { subtree: true, childList: true, characterData: true });
  };
  if (document.readyState == "loading") document.addEventListener("DOMContentLoaded", watch, { once: true });
  else watch();
  return {
    say,
    again: () => {
      said = "";
      say();
    },
  };
}
