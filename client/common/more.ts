// More (⋯, server/pages/bars.ts) on a document's page: the title stays readable. On a phone or under a finger, where
// the trail would not show whole beside every button (quick.ts measures it, and folds the bar: .erga-fold), the less
// used buttons go into More's menu, and More shows in their place. (With a mouse on a wider window nothing folds.)
// With a finger for a pointer More always shows, for Find: a phone has no ⌘F.
// Each row of the menu is the folded button's own: a tap on it presses that button, and what it opens opens under More
// (anchorOf).

/** The buttons that fold into More, in the bar's order. The pencil and your avatar stay. (bars.css hides the same ones
 * while the bar is folded: change both.) */
const FOLDS = ".erga-full-button, .erga-export-button, #btn-settings, #btn-share, .erga-agent-share, .erga-documents-button";

const FIND_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="5.5"/><path d="m15 15 4.5 4.5"/></svg>`;

/** Where a menu or card of `button` opens: under it, or under More while it is folded there. */
export function anchorOf(button: HTMLElement): HTMLElement {
  if (button.getBoundingClientRect().width) return button;
  return (button.getRootNode() as Document | ShadowRoot).querySelector<HTMLElement>(".erga-more-button") ?? button;
}

export function mountMore(root: Document | ShadowRoot, bar: HTMLElement) {
  const more = bar.querySelector<HTMLElement>(".erga-more-button");
  if (!more) return;
  const menu = document.createElement("div");
  menu.className = "erga-new-menu more-menu";
  menu.id = "more-menu";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", "More");
  menu.hidden = true;
  (root instanceof Document ? root.body : root).append(menu);
  const rows = () => [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')];

  /** The folded buttons that the bar would show unfolded: the editor's while someone edits, Full screen where it can. */
  function folded(): HTMLElement[] {
    if (!bar.classList.contains("erga-fold")) return [];
    bar.classList.remove("erga-fold");
    const shown = [...bar.querySelectorAll<HTMLElement>(FOLDS)].filter(
      (b) => b.getBoundingClientRect().width > 0 && b.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    );
    bar.classList.add("erga-fold");
    return shown;
  }
  function row(label: string, icon: string, act: () => void) {
    const b = document.createElement("button");
    b.type = "button";
    b.setAttribute("role", "menuitem");
    b.innerHTML = `${icon}<span></span>`;
    b.querySelector("span")!.textContent = label;
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      show(false);
      act();
    });
    return b;
  }
  function show(open: boolean, focus = false) {
    if (open == !menu.hidden) return;
    more!.setAttribute("aria-expanded", String(open));
    if (!open) {
      menu.hidden = true;
      return;
    }
    const find = window.ergaFind;
    menu.replaceChildren(
      ...(find ? [row("Find in document", FIND_ICON, find)] : []),
      ...folded().map((b) => {
        const r = row(b.getAttribute("aria-label") ?? "", b.querySelector("svg")?.outerHTML ?? "", () => b.click());
        r.dataset.of = b.id;
        return r;
      })
    );
    menu.hidden = false;
    const r = more!.getBoundingClientRect();
    menu.style.left = `${Math.max(12, Math.min(innerWidth - menu.offsetWidth - 12, r.right - menu.offsetWidth))}px`;
    menu.style.top = `${r.bottom + 8}px`;
    if (focus) rows()[0]?.focus({ preventScroll: true });
  }
  more.addEventListener("click", (e) => {
    e.stopPropagation();
    show(menu.hidden === true, !e.detail);
  });
  document.addEventListener(
    "pointerdown",
    (e) => {
      const path = e.composedPath();
      if (!menu.hidden && !path.includes(menu) && !path.includes(more)) show(false);
    },
    true
  );
  // (A press in the document's frame blurs this window.)
  window.addEventListener("blur", () => show(false));
  window.addEventListener(
    "keydown",
    (e) => {
      if (menu.hidden) return;
      if (e.key == "Escape") {
        show(false);
        more.focus();
      } else if (e.key == "ArrowDown" || e.key == "ArrowUp") {
        const all = rows(),
          at = all.indexOf(document.activeElement as HTMLElement),
          d = e.key == "ArrowDown" ? 1 : all.length - 1;
        all[at < 0 ? (d == 1 ? 0 : all.length - 1) : (at + d) % all.length]?.focus();
      } else return;
      e.preventDefault();
      e.stopImmediatePropagation();
    },
    true
  );
}
