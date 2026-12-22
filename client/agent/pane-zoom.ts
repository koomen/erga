// The agent panel's text size: its level in the panel's head (#agent-zoom, server/pages/agent.ts), in the look of the
// document's zoom (client/viewer/zoom.ts), opens a menu of the levels. The level scales the conversation and the
// message box (--agent-zoom, client/styles/agent.css), not the panel. Kept for the person on this browser
// (client/common/agent-panel.ts, paneZoom), and put on before the first paint (client/inline/agent-toggle.ts).

import { keepPaneZoom, paneZoom } from "../common/agent-panel";

const pct = (l: number) => `${Math.round(l * 100)}%`;

export function mountPaneZoom(agent: HTMLElement): void {
  const button = document.getElementById("agent-zoom"),
    menu = document.getElementById("agent-zoom-menu");
  if (!button || !menu) return;
  const person = agent.dataset.person ?? "";
  const items = () => [...menu.querySelectorAll<HTMLElement>("[data-level]")];
  const show = (level: number) => {
    agent.style.setProperty("--agent-zoom", String(level));
    button.textContent = pct(level);
    button.setAttribute("aria-label", `Text size ${pct(level)}`);
    for (const it of items()) it.setAttribute("aria-checked", String(Number(it.dataset.level) == level));
  };
  const open = (on: boolean) => {
    menu.hidden = !on;
    button.setAttribute("aria-expanded", String(on));
    if (on) menu.style.left = Math.max(6, Math.min(button.offsetLeft, agent.clientWidth - menu.offsetWidth - 6)) + "px";
    if (on) menu.querySelector<HTMLElement>('[aria-checked="true"]')?.focus({ preventScroll: true });
  };
  show(paneZoom(person));
  button.addEventListener("click", () => open(!!menu.hidden));
  button.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      open(true);
    }
  });
  menu.addEventListener("click", (e) => {
    const it = (e.target as Element).closest<HTMLElement>("[data-level]");
    if (!it) return;
    const level = Number(it.dataset.level);
    keepPaneZoom(person, level);
    show(level);
    open(false);
    button.focus();
  });
  // As the agent's menu (agent-picker.ts): Escape closes the menu, not the panel; the arrows move in it.
  menu.addEventListener("keydown", (e) => {
    if (e.key == "Escape") {
      e.preventDefault();
      e.stopPropagation();
      open(false);
      return button.focus();
    }
    if (e.key == "Tab") return open(false);
    const all = items(),
      at = all.indexOf(document.activeElement as HTMLElement),
      next = e.key == "ArrowDown" ? all[(at + 1) % all.length] : e.key == "ArrowUp" ? all[(at - 1 + all.length) % all.length] : null;
    if (!next) return;
    e.preventDefault();
    next.focus();
  });
  // A press or a focus anywhere else closes it.
  for (const type of ["pointerdown", "focusin"] as const)
    document.addEventListener(
      type,
      (e) => {
        const path = e.composedPath();
        if (!menu.hidden && !path.includes(menu) && !path.includes(button)) open(false);
      },
      true
    );
}
