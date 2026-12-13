// The admin area as one cached module (built by client/build.ts to admin.js):
// the sidebar, Connect an agent, single-page navigation between admin pages, and
// each section's controller. Because every section shares this one module,
// client/common/pressed.ts registers its window listeners once and
// client/common/live-rows.ts shares one /api/news socket across all sections and
// navigations.
//
// The server still makes every admin page whole, so each has its own address: a
// deep link, a reload and a new tab open it as before, and back and forward go
// between the pages without a load. A page is fetched as the server makes it;
// its title, breadcrumb, the sidebar's mark and <main> are taken into this one,
// and its section mounts in place. A section's script that keeps something
// running (a live list, a timer, a listener on document) stops it when the page
// goes, with window.ergaView: view.signal aborts, and view.onLeave(fn) runs fn.
// ergaAdmin.reload() shows the page again, as it is now on the server. Anything
// that isn't an admin page of the layout (a redirect to sign in, an error,
// another kind of answer) opens as a whole page instead.
//
// Every admin page has the same stylesheet (admin.css, client/styles/admin.css)
// and no style of its own. A page of another build names another admin.css: it
// opens whole, with that build's look.

import { mountConnectDialog } from "../common/connect-dialog";
import times from "../inline/times";
import adminAccess from "./access";
import adminAgents from "./agents";
import adminAnalytics from "./analytics";
import adminAuth from "./auth";
import adminChanges from "./changes";
import adminDeploy from "./deploy";
import adminFeedback from "./feedback";
import adminSettings from "./settings";
import adminSidebar from "./sidebar";
import adminTemplates from "./templates";
import adminUsers from "./users";

interface View {
  signal: AbortSignal;
  onLeave(fn: () => void): void;
  leave(): void;
}
declare global {
  interface Window {
    ergaView: View;
    ergaAdmin?: { go(url: string, opts?: { replace?: boolean }): Promise<void>; reload(): Promise<void> };
  }
}

const main = document.getElementById("admin-panes")!;
const isAdmin = (u: URL) => u.origin == location.origin && (u.pathname == "/admin" || u.pathname.startsWith("/admin/"));
const here = () => location.pathname + location.search;

/** A fresh view, for the page about to be shown; the last one's is left. */
function newView(): View {
  const c = new AbortController(),
    fns: (() => void)[] = [];
  return {
    signal: c.signal,
    onLeave: (fn) => {
      if (c.signal.aborted) fn();
      else fns.push(fn);
    },
    leave: () => {
      c.abort();
      for (const fn of fns.splice(0))
        try {
          fn();
        } catch (e) {
          console.error(e);
        }
    },
  };
}

/** Wires the admin section currently inside `el` under the active `window.ergaView`. */
function mountSection(el: HTMLElement): void {
  const section = el.dataset.section;
  if (section != "deploy") times();
  if (section == "analytics") adminAnalytics();
  else if (section == "auth") {
    adminAuth();
    adminSettings();
  } else if (section == "access") {
    adminAccess();
    adminSettings();
    adminUsers({ me: el.dataset.me ?? "" });
  } else if (section == "documents") {
    adminSettings();
    adminTemplates();
  } else if (section == "agents") {
    adminAgents();
    adminSettings();
  } else if (section == "feedback") {
    adminSettings();
    adminFeedback();
  } else if (section == "deploy") adminDeploy();
  else if (section == "changes") adminChanges();
}

// Each entry keeps where its page was scrolled to, for back and forward (written as it scrolls, at most every 300 ms).
if ("scrollRestoration" in history) history.scrollRestoration = "manual";
let scrollTimer = 0;
const keepScroll = () => {
  clearTimeout(scrollTimer);
  scrollTimer = 0;
  history.replaceState({ ...(history.state ?? {}), ergaScroll: scrollY }, "");
};
addEventListener(
  "scroll",
  () => {
    scrollTimer ||= window.setTimeout(keepScroll, 300);
  },
  { passive: true }
);

let shown = here(),
  loading: AbortController | null = null;

/** Show the admin page at url in <main>; a whole load if it isn't one. */
async function go(url: string, opts: { push?: boolean; replace?: boolean; scroll?: number; keep?: boolean } = {}) {
  const to = new URL(url, location.href);
  loading?.abort();
  const ac = (loading = new AbortController());
  document.documentElement.classList.add("admin-loading");
  const whole = () => {
    if (opts.push === false) location.reload();
    else location.assign(to.href);
  };
  try {
    const r = await fetch(to.href, { signal: ac.signal, headers: { Accept: "text/html" }, credentials: "same-origin" });
    const final = new URL(r.url || to.href);
    if (!r.ok || !isAdmin(final) || !(r.headers.get("Content-Type") ?? "").includes("text/html")) return whole();
    const doc = new DOMParser().parseFromString(await r.text(), "text/html");
    const next = doc.getElementById("admin-panes");
    if (!next || sheet(doc) != sheet(document)) return whole();
    if (ac.signal.aborted) return;
    final.hash = to.hash;
    if (opts.push !== false) {
      keepScroll();
      if (opts.replace || final.href == location.href) history.replaceState(history.state, "", final.href);
      else history.pushState(null, "", final.href);
    } else if (final.pathname + final.search != here()) history.replaceState(history.state, "", final.href);
    swap(doc, next);
    shown = here();
    const top = opts.scroll ?? (opts.keep ? scrollY : 0);
    const target = !opts.keep && to.hash ? document.getElementById(decodeURIComponent(to.hash.slice(1))) : null;
    if (target) target.scrollIntoView();
    else scrollTo(0, top);
  } catch (e) {
    if ((e as Error).name != "AbortError") whole();
  } finally {
    if (loading == ac) {
      loading = null;
      document.documentElement.classList.remove("admin-loading");
    }
  }
}

/** The address of a page's admin stylesheet (admin.css, by its hash). */
const sheet = (d: Document) => d.getElementById("erga-admin-style")?.getAttribute("href") ?? null;

/** The new page's parts into this one: its title, breadcrumb, sidebar mark and <main>, then mounts its section. */
function swap(doc: Document, next: HTMLElement) {
  window.ergaView.leave();
  window.ergaView = newView();
  document.title = doc.title;
  // Which code the page now shown carries: live.js asks the server about this one from now on.
  const build = document.querySelector('meta[name="erga-build"]'),
    nextBuild = doc.querySelector('meta[name="erga-build"]');
  if (build && nextBuild) build.setAttribute("content", nextBuild.getAttribute("content") ?? "");
  const crumb = document.querySelector(".erga-crumbs .erga-here"),
    nextCrumb = doc.querySelector(".erga-crumbs .erga-here");
  if (crumb && nextCrumb) crumb.replaceChildren(...[...nextCrumb.childNodes].map((n) => n.cloneNode(true)));
  const marked = doc.querySelector('.admin-side a[aria-current="page"]')?.getAttribute("href");
  for (const a of document.querySelectorAll(".admin-side a")) {
    if (a.getAttribute("href") == marked) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  // The focus was in the page that goes: it goes to the page's heading, so a keyboard or a screen reader is in the new page.
  const focused = main.contains(document.activeElement);
  main.className = next.className;
  main.dataset.section = next.dataset.section ?? "";
  main.dataset.me = next.dataset.me ?? "";
  main.replaceChildren(...[...next.childNodes].map((n) => document.importNode(n, true)));
  mountSection(main);
  if (focused && crumb instanceof HTMLElement) {
    crumb.tabIndex = -1;
    crumb.focus({ preventScroll: true });
  }
  window.dispatchEvent(new Event("erga:admin-view"));
}

// A link to an admin page: shown here, unless it opens elsewhere or only moves within the page.
document.addEventListener("click", (e) => {
  if (e.defaultPrevented || e.button != 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const a = (e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
  if (!a || (a.target && a.target != "_self") || a.hasAttribute("download") || a.dataset.reload != null) return;
  const to = new URL(a.href, location.href);
  if (!isAdmin(to)) return;
  if (to.pathname + to.search == here() && to.hash) return;
  e.preventDefault();
  go(to.href);
});

// Back and forward: the page of that entry, where it was scrolled to. A change of hash alone stays with the page.
addEventListener("popstate", (e) => {
  clearTimeout(scrollTimer);
  scrollTimer = 0;
  if (here() == shown) return;
  go(location.href, { push: false, scroll: ((e as PopStateEvent).state as { ergaScroll?: number } | null)?.ergaScroll ?? 0, keep: true });
});
addEventListener("pagehide", keepScroll);

window.ergaAdmin = {
  go: (url, opts = {}) => go(url, { replace: opts.replace }),
  reload: () => go(location.href, { replace: true, keep: true }),
};

// Mount persistent shell controls once, then the initial section.
adminSidebar();
const shareButton = document.getElementById("btn-share");
const adminAccount = document.querySelector<HTMLElement>(".erga-account");
if (shareButton)
  mountConnectDialog({
    button: shareButton,
    root: document,
    address: () => location.pathname,
    tokens: true,
    pastedTokens: adminAccount?.dataset.ergaPastedTokens != "0",
    ...(adminAccount?.dataset.ergaBridgeInstall ? { bridgeInstall: adminAccount.dataset.ergaBridgeInstall } : {}),
    admin: true,
  });
window.ergaView = newView();
mountSection(main);
