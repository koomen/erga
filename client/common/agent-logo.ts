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
  const voice = fab.classList.contains("voice-on");
  const watch = fab.classList.contains("watch-on");
  const status = voice && watch ? "Voice Mode and Watch Mode are on" : voice ? "Voice Mode is on" : watch ? "Watch Mode is on" : "";
  fab.setAttribute("aria-label", `Open ${name ?? "the agent"} (${status || "⌘J"})`);
  fab.setAttribute("title", [name ?? "Agent", status, "⌘J"].filter(Boolean).join("  "));
}

/** A badge outside the glass so the circle never clips it. The two controls own their own mode states. */
export function modeMarker(mode: "voice" | "watch", icon: string) {
  const fab = document.getElementById("agent-fab")!;
  const badge = document.createElement("span");
  badge.className = "agent-fab-" + mode;
  badge.setAttribute("aria-hidden", "true");
  badge.innerHTML = icon;
  document.getElementById("agent")!.append(badge);
  return (on: boolean, active: boolean) => {
    if (badge.dataset.active != String(active)) badge.dataset.active = String(active);
    if (badge.dataset.on == String(on)) return;
    badge.dataset.on = String(on);
    fab.classList.toggle(mode + "-on", on);
    labelButton(fab, keptName());
  };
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
