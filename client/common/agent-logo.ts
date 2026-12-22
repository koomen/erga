// Custom logo and display name for the sidebar agent pane when backed by an external agent service.
// Cached in localStorage so client/inline/agent-toggle.ts draws the service's logo and labels before first paint,
// avoiding any flash of Erga's default mark across page navigations.

const LOGO_KEY = "erga:agent-logo";
const NAME_KEY = "erga:agent-name";

/** The custom agent name this browser saw last, or null (Erga's built-in agent). */
export function keptName(): string | null {
  try {
    return localStorage.getItem(NAME_KEY);
  } catch {
    return null;
  }
}

function labelButton(fab: HTMLElement, name: string | null) {
  fab.setAttribute("aria-label", `Open ${name ?? "the agent"} (⌘J)`);
  fab.setAttribute("title", `${name ?? "Agent"}  ⌘J`);
}

/** Updates button tooltip, aria-labels, and composer placeholder for `name` (null: Erga's default). */
export function showName(name: string | null): void {
  const fab = document.getElementById("agent-fab");
  if (fab) labelButton(fab, name);
  const input = document.getElementById("agent-input");
  input?.setAttribute("placeholder", `Ask ${name ?? "the agent"}…`);
  input?.setAttribute("aria-label", `Message ${name ?? "the agent"}`);
  const aside = document.getElementById("agent");
  aside?.setAttribute("aria-label", name ?? "Agent");
  try {
    if (name) localStorage.setItem(NAME_KEY, name);
    else localStorage.removeItem(NAME_KEY);
  } catch {
    /* private window */
  }
}

/** The custom logo URL this browser saw last, or null (Erga's mark). */
export function keptLogo(): string | null {
  try {
    return localStorage.getItem(LOGO_KEY);
  } catch {
    return null;
  }
}

/** Shows `src` on the round agent button (null: Erga's mark) and caches it for the next page. */
export function showLogo(src: string | null): void {
  const fab = document.getElementById("agent-fab");
  if (!fab) return;
  const mark = fab.querySelector<SVGElement>(".erga-mark");
  let img = fab.querySelector<HTMLImageElement>("img.agent-logo");
  if (src) {
    if (!img) {
      img = document.createElement("img");
      img.className = "agent-logo";
      img.alt = "";
      fab.prepend(img);
    }
    if (img.getAttribute("src") != src) img.src = src;
  } else img?.remove();
  if (mark) mark.style.display = src ? "none" : "";
  try {
    if (src) localStorage.setItem(LOGO_KEY, src);
    else localStorage.removeItem(LOGO_KEY);
  } catch {
    /* private window */
  }
}
