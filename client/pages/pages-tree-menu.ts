// DOM helpers and the floating menu of a document's pages tree (client/pages/pages-tree.ts).

import { STYLE } from "./pages-tree-style";

type DomNode = globalThis.Node;

export function injectStyle() {
  if (document.getElementById("erga-tree-style")) return;
  const s = document.createElement("style");
  s.id = "erga-tree-style";
  s.textContent = STYLE;
  document.head.append(s);
}

export const el = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...kids: (DomNode | string)[]) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k == "dataset") Object.assign(e.dataset, v);
    else if (k.startsWith("aria-") || k == "role" || k == "style") e.setAttribute(k, String(v));
    else (e as any)[k] = v;
  }
  e.append(...kids);
  return e;
};

export const svg = (html: string) => {
  const t = document.createElement("template");
  t.innerHTML = html;
  return t.content.firstElementChild!;
};

/** An item of the menu; `note`: a quiet word at its right end; `on`: a check there (the one that is chosen now). */
export type MenuItem =
  | { label: string; icon?: string; run: () => void; danger?: boolean; depth?: number; note?: string; on?: boolean }
  | "-"
  | { head: string };
const CHECK = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5.5 12.5 4 4 9-9.5"/></svg>`;

export interface TreeMenu {
  isOpen(): boolean;
  isAnchor(el: HTMLElement): boolean;
  open(anchor: HTMLElement, items: MenuItem[]): void;
  close(refocus?: boolean): void;
  destroy(): void;
}

const VARS = ["--bg", "--fg", "--fg-strong", "--soft", "--chrome", "--chrome-hover", "--rule", "--caret", "--panel-border", "--font-text"];

/** The tree's floating menu, hung off document.body so a scrolling card never clips it. */
export function createTreeMenu(root: HTMLElement, onClosed: () => void): TreeMenu {
  let menu: HTMLElement | null = null;
  let menuButton: HTMLElement | null = null;

  function close(refocus = false) {
    if (!menu) return;
    menu.remove();
    menu = null;
    onClosed();
    menuButton?.setAttribute("aria-expanded", "false");
    menuButton?.closest(".et-row")?.classList.remove("menu-open");
    // (A menu of a tree's row: the row; of another button, the documents list's Move: the button.)
    const back = menuButton?.closest<HTMLElement>(".et-row") ?? menuButton;
    menuButton = null;
    if (refocus && back?.isConnected) back.focus();
  }

  function open(anchor: HTMLElement, items: MenuItem[]) {
    close();
    const m = el("div", { className: "et-menu", role: "menu" });
    // It hangs off the page's body (the card it's in may clip it), in the tree's own colours.
    const cs = getComputedStyle(root);
    for (const v of VARS) {
      const val = cs.getPropertyValue(v);
      if (val) m.style.setProperty(v, val);
    }
    for (const it of items) {
      if (it == "-") {
        m.append(el("hr"));
        continue;
      }
      if ("head" in it) {
        m.append(el("p", { className: "et-menu-head" }, it.head));
        continue;
      }
      const b = el(
        "button",
        {
          type: "button",
          role: "menuitem",
          tabIndex: -1,
          className: it.danger ? "danger" : "",
          ...(it.depth ? { style: `--depth: ${it.depth}` } : {}),
        },
        ...(it.icon ? [svg(it.icon)] : []),
        el("span", {}, it.label),
        ...(it.on ? [el("span", { className: "et-on" }, svg(CHECK))] : it.note ? [el("small", {}, it.note)] : [])
      );
      if (it.on) b.setAttribute("aria-current", "true");
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        const run = it.run;
        close();
        run();
      });
      m.append(b);
    }
    document.body.append(m);
    menu = m;
    menuButton = anchor;
    anchor.setAttribute("aria-expanded", "true");
    anchor.closest(".et-row")?.classList.add("menu-open");
    const a = anchor.getBoundingClientRect(),
      w = m.offsetWidth,
      h = m.offsetHeight;
    const left = Math.max(12, Math.min(a.right - w, innerWidth - w - 12));
    const top = a.bottom + 4 + h > innerHeight - 12 ? Math.max(12, a.top - 4 - h) : a.bottom + 4;
    m.style.left = `${left}px`;
    m.style.top = `${top}px`;
    m.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    m.addEventListener("keydown", (e) => {
      const list = [...m.querySelectorAll<HTMLElement>('[role="menuitem"]')];
      const i = list.indexOf(document.activeElement as HTMLElement);
      if (e.key == "ArrowDown") {
        e.preventDefault();
        list[(i + 1) % list.length]?.focus();
      } else if (e.key == "ArrowUp") {
        e.preventDefault();
        list[(i - 1 + list.length) % list.length]?.focus();
      } else if (e.key == "Home") {
        e.preventDefault();
        list[0]?.focus();
      } else if (e.key == "End") {
        e.preventDefault();
        list.at(-1)?.focus();
      } else if (e.key == "Escape" || e.key == "Tab") {
        e.preventDefault();
        e.stopPropagation();
        close(true);
      }
    });
  }

  const outside = (e: PointerEvent) => {
    if (menu && !menu.contains(e.target as DomNode) && !menuButton?.contains(e.target as DomNode)) close();
  };
  document.addEventListener("pointerdown", outside, true);
  const onScroll = (e: Event) => {
    if (menu && !menu.contains(e.target as DomNode)) close();
  };
  window.addEventListener("scroll", onScroll, true);
  const onClose = () => close();
  window.addEventListener("resize", onClose);
  window.addEventListener("blur", onClose);

  return {
    isOpen: () => !!menu,
    isAnchor: (a) => menuButton == a,
    open,
    close,
    destroy() {
      close();
      document.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("blur", onClose);
    },
  };
}
