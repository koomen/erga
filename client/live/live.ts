// Open pages across a redeploy, the page's side. The Worker adds this script
// to every page of the site's own: the editor,
// Documents, the admin pages, settings. A document's own frame never gets it.
//
// A redeploy (or a restart of the dev server) drops every live connection:
// each script reconnects by itself and reads again what it shows
// and tells this
// one (live-client.ts: `connection`). If a connection stays down for a while,
// a small "Reconnecting…" note shows in a corner, and nothing else does.
//
// Then, the page's code. The server knows its release: the address of each
// of the editor's files, named by its content's hash (client/build.ts), at
// GET /api/release; and each
// page the Worker makes says which inline code it carries (its meta
// erga-build, a digest of its inline scripts: server/live.ts), which a GET of
// the page with X-Erga-Check: build answers in a header, without the page.
// This page asks after a connection comes back, after a request fails as a
// server going away fails, when the tab is hidden or shown again, and every
// minute, hidden or not. A click on Sign in pauses these checks and automatic reloads across tabs
// until a signed-in page loads or a minute passes. If none of the files it uses changed (it has each at
// the address the server names now), nothing happens. If only style.css did, the page takes
// the new one in place. Otherwise it reloads itself, but only when you are
// away: the tab hidden, or no input for 10 minutes. A release the page's code
// can't work with any more (the server's WIRE is another, or the page's
// requests or files fail) doesn't wait for that. Either way, at a safe moment:
// not while you type, compose, drag or hold the mouse button, once what it
// holds is on the server (each script's `flush`), and at once if the tab is
// hidden. The reloaded page says "Erga was updated" for a few seconds. Before
// it reloads it keeps what it shows:
// the scroll of the page and of every panel (but one that keeps its own place,
// [data-live-skip], as the agent's log does), the form fields,
// the focus and the caret in them, and what each script keeps for itself
// (`keep`: the editor's caret and view, the open task on the board, the files
// attached to the agent's next message). The reloaded page puts it all back.
// A page that keeps reloading (two versions answering at once, while a
// deploy rolls out) waits longer each time. A script whose page couldn't load
// one of the editor's files (in the document's frame: client/shell/main.ts)
// says so (`missed`): the page asks at once, and again later, and reloads if
// the server answers with another release. On the page's own release, a while
// after (MISS_MS: a release that rolls out may have its old version answer a
// request for the new one's file), it asks for the file again: when it comes
// now, the page reloads at a quiet moment, as for a release (a page whose
// script didn't load never runs it). A file of Erga's is no problem of the
// page's: nothing shows. Offline nothing answers, and the page stays as it is.
// The page in the frame may say so too, and its word is no proof (a
// document's own script can say it of any file): the tab asks for the file
// itself (`pageMissed`), and only a file it doesn't find is a miss.

import { retried } from "../common/module-retry";
import { RESTORE_KEY, restored, type Saved } from "./restore";
import type { ConnectionState, Live } from "./client";
import { pauseRefreshes, signingIn, signInLink } from "./sign-in";
import {
  CHECK_START,
  checkStep,
  addMiss,
  askAgain,
  isStrong,
  MISS_MS,
  type Misses,
  REFUSED,
  MIN_GAP_MS,
  reloadStep,
  type CheckEvent,
  type CheckState,
  type ReloadEvent,
  type ReloadState,
} from "./release-state";
import { ms } from "../../shared/browser/timescale";
import { ASSET_PREFIX, stemOf, WIRE } from "../../shared/assets";

declare global {
  /** The editor's files a page uses that its elements don't name, by name ("frame.js": the address it loaded): the viewer's, once editing. */
  interface Window {
    ergaBuilt?: Record<string, string>;
  }
}

const KEYS = { last: "erga:live:reloads", updated: "erga:live:updated" };
const now = () => Date.now();
const NOTE_AFTER_MS = 4000;
const QUIET_MS = 2500;
const UPDATED_MS = 6000;

interface PageState {
  scroll: [string, number, number][];
  fields: [string, string | boolean][];
  details: [string, boolean][];
  focus?: { key: string; start?: number | null; end?: number | null };
}

/** Mounts the live release/session/state runtime on the current page. */
export function mountLive(restore: () => Saved | null = restored): void {
  /**
   * The address the server made this page for. Its build is that address's: the pencil changes the address (?edit), not
   * the page. A document's page says it (server/documents/view.ts): the tab can load it at another address, from the
   * browser's copy of before the pencil (client/inline/offline-sw.ts).
   */
  const MADE_FOR = document.querySelector<HTMLMetaElement>('meta[name="erga-build"]')?.dataset.for ?? location.pathname + location.search;
  const nativeFetch = window.fetch.bind(window);
  // A new signed-in page ends the pause for the other tabs. Each still checks its own session.
  if (navigator.onLine && document.querySelector('[data-erga-account="in"]')) {
    // The browser handled /documents itself. Resume the worker before asking for its first copy.
    const list = location.pathname == "/documents";
    if (list || signingIn()) pauseRefreshes(0);
    if (list) navigator.serviceWorker?.controller?.postMessage({ type: "erga-keep", page: location.href });
  }
  const session = {
    get(k: string) {
      try {
        return sessionStorage.getItem(k);
      } catch {
        return null;
      }
    },
    set(k: string, v: string) {
      try {
        sessionStorage.setItem(k, v);
        return true;
      } catch {
        return false;
      }
    },
  };

  // ------------------------------------------------------------------ what the page tells us

  const keepers = new Map<string, { save: () => unknown; everyReload: boolean | (() => boolean) }>();
  const holds: (() => string | null)[] = [];
  const flushes: (() => Promise<boolean>)[] = [];
  let lastActivity = now(),
    pointerHeld = false,
    composing = false;
  const connections = new Map<string, { state: ConnectionState; since: number; wasUp: boolean; note?: string | null }>();

  const api: Live = {
    keep(name, save, opts) {
      keepers.set(name, { save, everyReload: opts?.everyReload ?? false });
    },
    hold(why) {
      holds.push(why);
    },
    flush(fn) {
      flushes.push(fn);
    },
    activity() {
      lastActivity = now();
    },
    connection(name, state, note) {
      if (state == null) {
        connections.delete(name);
        showNote();
        return;
      }
      const c = connections.get(name);
      if (c && c.state == state) return;
      // A connection first heard of as down was up before (only a page that connected reports a loss).
      connections.set(name, { state, since: now(), wasUp: c ? c.state == "up" : state != "up", note });
      // Back after being down: the server may be a new one. (The first connection is no news.)
      if (state == "up" && c && c.state == "down") {
        check("reconnected");
        recheckSoon();
      }
      showNote();
    },
    check: (why) => check(why),
    missed(why, url) {
      console.info(`erga: ${why}: is the server on another release?`);
      const had = misses;
      misses = addMiss(misses, url, now());
      check("a request failed");
      // (A miss heard before, or one past the list's end, sets no more timers.)
      if (misses != had) for (const t of [MISS_MS, 60_000]) window.setTimeout(() => check("later"), ms(t));
    },
    pageMissed(why, url) {
      // (Only an answer that the file isn't there is a miss. No answer is no word of it: a page can wait until the
      // browser is offline to say a present file didn't load (oracle-layout, 2026-12-11).)
      void answer(url).then((status) => (status == 404 || status == 410 ? api.missed(why, url) : check("a request failed")));
    },
    signedOut(fn) {
      if (out) fn();
      else outHeard.push(fn);
    },
  };

  // ------------------------------------------------------------------ signed out

  // The server answers 401 to this page's own request, made as the person the page was made for: they are signed out
  // (a sign-out on another device ends every session; a session ends after 30 days). Before, each loop of the page asked
  // on, every few seconds, for as long as the tab was open. Now each stops (Live.signedOut), and the note says "Sign in".
  let out = false;
  const outHeard: (() => void)[] = [];
  function signedOut() {
    if (out) return;
    out = true;
    for (const fn of outHeard.splice(0))
      try {
        fn();
      } catch (e) {
        console.error(e);
      }
    showNote();
  }
  /** A request of this page's own, as the person it was made for: with their cookie, and no token. */
  function asMe(input: RequestInfo | URL, init?: RequestInit): boolean {
    const req = input instanceof Request ? input : null;
    const headers = new Headers(init?.headers ?? req?.headers);
    return (
      new URL(req ? req.url : String(input), location.href).origin == location.origin &&
      !headers.has("authorization") &&
      (init?.credentials ?? req?.credentials) != "omit" &&
      !!document.querySelector('[data-erga-account="in"]')
    );
  }

  for (const type of ["keydown", "input", "pointerdown", "wheel", "touchmove"])
    addEventListener(
      type,
      () => {
        lastActivity = now();
      },
      { capture: true, passive: true }
    );
  addEventListener(
    "pointerdown",
    () => {
      pointerHeld = true;
    },
    true
  );
  for (const type of ["pointerup", "pointercancel", "blur"])
    addEventListener(
      type,
      () => {
        pointerHeld = false;
      },
      true
    );
  addEventListener(
    "compositionstart",
    () => {
      composing = true;
    },
    true
  );
  addEventListener(
    "compositionend",
    () => {
      composing = false;
      lastActivity = now();
    },
    true
  );

  // ------------------------------------------------------------------ the note

  // One quiet line at the foot of the window while a connection is down: after a few seconds (a restart passes unseen), at once when
  // the browser itself says it's offline. A connection that is gone (its document was deleted) says so at once, and stays. It says what the connection asked it to (the editor's room: that the edits sync
  // later), and goes when every connection is back. In the editor's colours where the page has them (client/style.css,
  // client/styles/editor.css).
  const unsent = () => !!window.ergaAgentPanel?.unsent;
  let warning = false;
  let note: HTMLElement | null = null,
    updated: HTMLElement | null = null,
    noteTimer = 0;
  /** The status line at the bottom of the page. */
  function pill(): HTMLElement {
    const el = document.createElement("div");
    el.className = "erga-live-note";
    el.setAttribute("role", "status");
    el.style.cssText =
      "position:fixed;left:50%;transform:translateX(-50%);bottom:max(12px,env(safe-area-inset-bottom));z-index:2147483646;white-space:nowrap;" +
      "font:500 12px/1.2 'Erga Inter',ui-sans-serif,system-ui,sans-serif;color:var(--soft,#6b6b73);background:var(--panel-bg,rgba(255,255,255,.92));" +
      "padding:6px 10px;border-radius:999px;box-shadow:0 0 0 1px var(--panel-border,rgba(0,0,0,.06)),0 2px 8px rgba(0,0,0,.08);pointer-events:none";
    document.body.append(el);
    return el;
  }
  function showNote() {
    clearTimeout(noteTimer);
    const gone = [...connections.values()].filter((c) => c.state == "gone");
    // (A connection with the note null says nothing while it's down: the editor's room, whose own note tells of edits not saved.)
    const down = gone.length ? gone : [...connections.values()].filter((c) => c.state == "down" && c.wasUp && c.note !== null);
    if (!out && !warning && !down.length) {
      note?.remove();
      note = null;
      return;
    }
    const left = !out && !warning && navigator.onLine && !gone.length ? Math.min(...down.map((c) => c.since)) + NOTE_AFTER_MS - now() : 0;
    if (left > 0) {
      // (None down for long enough: the note goes, with the words of a connection that may be back by now.)
      note?.remove();
      note = null;
      noteTimer = window.setTimeout(showNote, left);
      return;
    }
    if (!note) {
      updated?.remove();
      note = pill();
    }
    // The release check can meet the sign-in gate first. Keep editing and the live connections intact.
    if (out || warning) {
      const keepOpen = !out || unsent();
      if (!keepOpen && note.querySelector('a[href^="/auth/sign-in"]')) return;
      const link = signInLink(keepOpen);
      link.style.cssText = "color:var(--fg-strong,#1c1c1f);font-weight:600";
      if (out) note.setAttribute("role", "alert");
      note.style.pointerEvents = "auto";
      note.replaceChildren(out ? "You are signed out. " : "Sign-in needed. Keep this tab open. ", link);
      return;
    }
    note.textContent = down.find((c) => c.note)?.note ?? "Reconnecting…";
  }
  for (const type of ["online", "offline"]) addEventListener(type, () => showNote());

  // After a release's reload: one quiet line that says why the page loaded again, for a few seconds. A tab that
  // reloaded while hidden says it once the person comes back to it.
  if (session.get(KEYS.updated)) {
    session.set(KEYS.updated, "");
    const show = () => {
      if (document.visibilityState == "hidden") return document.addEventListener("visibilitychange", show, { once: true });
      if (note) return;
      updated = pill();
      updated.textContent = "Erga was updated";
      setTimeout(() => updated?.remove(), ms(UPDATED_MS));
    };
    if (document.body) show();
    else addEventListener("DOMContentLoaded", show, { once: true });
  }

  // ------------------------------------------------------------------ is this page current?

  /**
   * The editor's files this page uses, as it has them: their addresses, by their stems ("/_erga/main.js": the same for every
   * build of a file). Its scripts and stylesheets, and the editor's page and frame once it's open (window.ergaBuilt).
   */
  function inUse(): Map<string, string> {
    const out = new Map<string, string>();
    const add = (u: string | null | undefined) => {
      try {
        const path = u ? new URL(u, location.href).pathname : "";
        if (path.startsWith(ASSET_PREFIX)) out.set(stemOf(path), path);
      } catch {
        /* not an address */
      }
    };
    for (const s of document.querySelectorAll<HTMLScriptElement>("script[src]")) add(s.getAttribute("src"));
    for (const l of document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')) add(l.getAttribute("href"));
    for (const u of Object.values(window.ergaBuilt ?? {})) add(u);
    return out;
  }

  // Asks the server about this page's code: at most every few seconds; asked again meanwhile, once more after
  // (release-state.ts, checkStep).
  let checking: CheckState = CHECK_START,
    checkTimer = 0;
  function checkGo(e: CheckEvent): void {
    const next = checkStep(checking, e, ms(MIN_GAP_MS));
    checking = next.state;
    for (const f of next.effects) {
      if (f.do == "wait") {
        clearTimeout(checkTimer);
        checkTimer = window.setTimeout(() => checkGo({ type: "timer", now: now() }), f.ms);
      } else
        run(f.why).then(
          () => checkGo({ type: "done", now: now() }),
          () => checkGo({ type: "failed" })
        );
    }
  }
  const check = (why: string) => checkGo({ type: "ask", why, now: now() });

  /** While a deploy rolls out, the first answer may come from the old version: ask again a little later. */
  let recheck: number[] = [];
  function recheckSoon() {
    for (const t of recheck) clearTimeout(t);
    recheck = [10_000, 60_000].map((ms) => window.setTimeout(() => check("later"), ms));
  }

  /** The editor's files that didn't load, by address: when each first didn't (release-state.ts). */
  let misses: Misses = new Map();

  /** Whether a file of Erga's that didn't load comes now (asked past the browser's copies). */
  const answer = (url: string) =>
    signingIn()
      ? Promise.resolve(null)
      : nativeFetch(url, { cache: "reload", credentials: "omit" }).then(
          (r) => r.status,
          () => null
        );
  const comes = (url: string) => answer(url).then((status) => status != null && status >= 200 && status < 300);

  /** The server's release when this page last asked (a deploy's version; the dev server's start). */
  let release: string | null = null;

  async function run(why: string): Promise<void> {
    if (signingIn()) return;
    const r = await nativeFetch("/api/release", { cache: "no-store", credentials: "same-origin", redirect: "manual" });
    // An expired session can redirect even on an API route. Neither answer is a restarting server.
    if (r.status == 401 || r.type == "opaqueredirect") {
      if (asMe("/api/release") && !warning) {
        warning = true;
        showNote();
      }
      return;
    }
    if (!r.ok) throw new Error(`release: ${r.status}`);
    const { files, version, wire } = (await r.json()) as { files: Record<string, string>; version?: string; wire: number };
    if (signingIn()) return;
    if (warning) {
      warning = false;
      showNote();
    }
    const changed: string[] = [];
    const have = inUse();
    for (const [n, url] of Object.entries(files)) {
      const mine = have.get(stemOf(url));
      if (mine && mine != url) changed.push(n);
    }
    // The page's own inline code: the same page, as the server makes it now. Asked only when the server is another release
    // than last time, or when something went wrong (a request failed, a connection broke), not as it loads (the server
    // just made it) nor every minute (that would make the page again and again for nothing).
    const mine = document.querySelector<HTMLMetaElement>('meta[name="erga-build"]')?.content;
    const another = release != null && version != release;
    if (mine && why != "loaded" && (another || isStrong(why))) {
      const p = await nativeFetch(MADE_FOR, {
        headers: { "X-Erga-Check": "build" },
        cache: "no-store",
        credentials: "same-origin",
        redirect: "manual",
      });
      const theirs = p.headers.get("x-erga-build");
      if (p.status >= 500) throw new Error(`page: ${p.status}`);
      if (theirs && theirs != mine) changed.push("page");
    }
    release = version ?? null;
    // On this page's own release, a while after the misses: their files again. All come, the page loads again to run
    // them (one that doesn't come is truly missing: loading again would not bring it).
    // (Each asked a while after its own miss; the page goes once every one has come.)
    const again = askAgain(misses, now(), ms(MISS_MS));
    if (changed.every((n) => n == "style.css") && again.length) {
      if ((await Promise.all(again.map(comes))).every(Boolean) && again.length == misses.size) {
        // (A page with a miss is broken: it loads again at the next quiet moment, as for a release it can't talk to.
        // Nothing else: a new stylesheet in place would only change the look of a page about to go.)
        console.info("erga: an editor file that didn't load comes now: this page reloads at the next quiet moment");
        reloadGo({ type: "stale", delay: loopDelay(), urgent: true, ...away() });
        return;
      }
    }
    if (!changed.length) return;
    if (changed.every((n) => n == "style.css")) {
      restyle(files["style.css"]);
      return;
    }
    // The page's code can no longer work with the server's (another WIRE; an API refused its call; one of its files
    // didn't load, also when a later look finds the release): it reloads at the next quiet moment. Else it waits until
    // the person is away: a server gone for a moment (a deploy's restart) is no reason to take the page from them.
    const urgent = wire != WIRE || why == REFUSED || misses.size > 0;
    console.info(
      `erga: a new release (${changed.join(", ")}): this page reloads ${urgent ? "at the next quiet moment" : "when the tab is hidden or idle"}`
    );
    reloadGo({ type: "stale", delay: loopDelay(), urgent, ...away() });
  }

  /** Only the stylesheet changed: the new one (at `url`) in place, the old one gone once it's in. */
  function restyle(url: string) {
    for (const old of document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')) {
      const u = new URL(old.href, location.href);
      if (u.origin != location.origin || stemOf(u.pathname) != stemOf(url) || u.pathname == url) continue;
      const fresh = old.cloneNode() as HTMLLinkElement;
      fresh.href = url;
      fresh.onload = () => old.remove();
      old.after(fresh);
    }
  }

  // ------------------------------------------------------------------ reloading, at a safe moment

  function blocker(): string | null {
    if (signingIn()) return "signing in";
    // A pending pane row can hold the tab's only copy of an attachment, even while signing in elsewhere.
    if (unsent()) return "unsent agent messages";
    if (document.visibilityState == "hidden") return null;
    if (composing) return "composing";
    if (pointerHeld) return "pointer";
    if (now() - lastActivity < ms(QUIET_MS)) return "active";
    for (const h of holds) {
      try {
        const why = h();
        if (why) return why;
      } catch {
        /* a broken hold doesn't hold */
      }
    }
    return null;
  }

  /** A page that reloaded for a release a moment ago and is stale again waits: 0 s, 20 s, 40 s, 80 s... up to 10 minutes. */
  function loopDelay(): number {
    let past: number[] = [];
    try {
      past = (JSON.parse(session.get(KEYS.last) || "[]") as number[]).filter((t) => now() - t < 15 * 60_000);
    } catch {
      /* none */
    }
    return past.length ? Math.min(600_000, 10_000 * 2 ** past.length) - (now() - past[past.length - 1]) : 0;
  }

  // The reload, at a safe moment (release-state.ts, reloadStep).
  let reloading: ReloadState = "current",
    reloadTimer = 0;
  function reloadGo(e: ReloadEvent): void {
    const next = reloadStep(reloading, e);
    reloading = next.state;
    for (const f of next.effects) {
      if (f.do == "wait") {
        clearTimeout(reloadTimer);
        reloadTimer = window.setTimeout(() => reloadGo({ type: "timer", blocked: !!blocker() }), f.ms);
      } else if (f.do == "look") {
        clearTimeout(reloadTimer);
        reloadTimer = window.setTimeout(look, ms(f.ms));
      } else if (f.do == "whenIdle") {
        const idle = () => reloadGo({ type: "idle", blocked: !!blocker() });
        if (document.visibilityState == "hidden" || !("requestIdleCallback" in window)) idle();
        else requestIdleCallback(idle, { timeout: 1000 });
      } else if (f.do == "flush") {
        // (And the server answers: offline, a reload would get the browser's copy of the page from before the release,
        // and the new page would load again on reconnect. navigator.onLine can say online while the network is down.
        // Any answer of the server's own counts, a 401 too (a sign-in that lapsed: the reload lands on the sign-in);
        // a 5xx is none. The browser's own fetch: the page's would sign it out, or ask again, for this one's answer.)
        const answers = () =>
          nativeFetch("/api/release", { cache: "no-store", headers: { "X-Erga-Check": "reach" } }).then((r) => r.status < 500);
        void Promise.all(
          [...flushes, answers].map((fn) =>
            Promise.race([fn().catch(() => false), new Promise<boolean>((r) => setTimeout(() => r(false), 10_000))])
          )
        ).then((flushed) => reloadGo({ type: "flushed", ok: !flushed.includes(false), blocked: !!blocker() }));
      } else reload();
    }
  }
  // (The tests' timescale shortens the 10 minutes, as it does the looks: shared/browser/timescale.ts.)
  const away = () => ({ hidden: document.visibilityState == "hidden", idle: (now() - lastActivity) / ms(1) });
  const look = () => reloadGo({ type: "look", ...away() });

  function reload() {
    checkGo({ type: "reloading" });
    keepAll([...keepers.keys()], false);
    let past: number[] = [];
    try {
      past = JSON.parse(session.get(KEYS.last) || "[]");
    } catch {
      /* none */
    }
    session.set(KEYS.last, JSON.stringify([...past.slice(-5), now()]));
    session.set(KEYS.updated, "1");
    location.reload();
  }

  /** Keeps what the page shows and what the keepers named keep, for the reloaded page; `hand`: a reload by hand. */
  function keepAll(names: string[], hand: boolean) {
    const keep: Record<string, unknown> = {};
    for (const name of names) {
      try {
        keep[name] = keepers.get(name)!.save();
      } catch (e) {
        console.error(e);
      }
    }
    const saved: Saved = { url: location.pathname + location.search, at: now(), page: savePage(), keep, ...(hand ? { hand } : {}) };
    if (session.set(RESTORE_KEY, JSON.stringify(saved))) return;
    // Too much to keep (files attached to a draft, say): keep the rest; else the page's own state alone.
    for (const [name, v] of Object.entries(keep)) if (JSON.stringify(v ?? null).length > 200_000) delete keep[name];
    if (!session.set(RESTORE_KEY, JSON.stringify(saved))) session.set(RESTORE_KEY, JSON.stringify({ ...saved, keep: {} }));
  }

  // A reload by hand, or the page left any other way: what the keepers that asked keep (everyReload), in case it's a reload.
  // (Not on the way out of a reload for a release, which kept everything already.)
  addEventListener("pagehide", () => {
    const names = [...keepers]
      .filter(([, k]) => (typeof k.everyReload == "function" ? k.everyReload() : k.everyReload))
      .map(([name]) => name);
    if (reloading != "reloading" && names.length) keepAll(names, true);
  });

  // ------------------------------------------------------------------ the page's own state

  /** An element's address in the page: its id, else its parent's address and its place there. */
  function keyOf(el: Element): string | null {
    const parts: string[] = [];
    for (let e: Element | null = el; e && e != document.documentElement; e = e.parentElement) {
      if (e.id && document.querySelectorAll(`#${CSS.escape(e.id)}`).length == 1) {
        parts.unshift(`#${CSS.escape(e.id)}`);
        return parts.join(">");
      }
      const p = e.parentElement;
      if (!p) return null;
      parts.unshift(`${e.tagName.toLowerCase()}:nth-child(${[...p.children].indexOf(e) + 1})`);
    }
    return parts.length ? `:root>${parts.join(">")}` : null;
  }
  const find = (key: string) => {
    try {
      return document.querySelector(key);
    } catch {
      return null;
    }
  };
  const isField = (el: Element): el is HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement =>
    el instanceof HTMLTextAreaElement ||
    el instanceof HTMLSelectElement ||
    (el instanceof HTMLInputElement && !["password", "file", "hidden", "submit", "button", "reset", "image"].includes(el.type));
  const valueOf = (el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement): string | boolean =>
    el instanceof HTMLInputElement && (el.type == "checkbox" || el.type == "radio") ? el.checked : el.value;
  const isDefault = (el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement): boolean =>
    el instanceof HTMLSelectElement
      ? [...el.options].every((o) => o.selected == o.defaultSelected)
      : el instanceof HTMLInputElement && (el.type == "checkbox" || el.type == "radio")
        ? el.checked == el.defaultChecked
        : el.value == el.defaultValue;

  function savePage(): PageState {
    const s: PageState = { scroll: [], fields: [], details: [] };
    if (scrollX || scrollY) s.scroll.push(["", scrollX, scrollY]);
    for (const el of document.body.querySelectorAll("*")) {
      // (Not a panel that keeps its own place, [data-live-skip]: the agent's log opens at its newest, client/agent.)
      if ((el.scrollTop || el.scrollLeft) && el.scrollHeight > el.clientHeight - 1 && !el.closest("[data-live-skip]")) {
        const k = keyOf(el);
        if (k) s.scroll.push([k, el.scrollLeft, el.scrollTop]);
      }
      if (isField(el) && !isDefault(el) && !el.closest("[data-live-skip]")) {
        const k = keyOf(el);
        if (k) s.fields.push([k, valueOf(el)]);
      }
      if (el instanceof HTMLDetailsElement) {
        const k = keyOf(el);
        if (k) s.details.push([k, el.open]);
      }
    }
    const a = document.activeElement;
    if (a && a != document.body && a.tagName != "IFRAME") {
      const k = keyOf(a);
      if (k)
        s.focus = {
          key: k,
          ...(a instanceof HTMLInputElement || a instanceof HTMLTextAreaElement
            ? (() => {
                try {
                  return { start: a.selectionStart, end: a.selectionEnd };
                } catch {
                  return {};
                }
              })()
            : {}),
        };
    }
    return s;
  }

  /**
   * Puts the page's state back as the page comes up: each part as soon as its element is there (a list read from the server
   * may take a moment), for up to 8 seconds, and never over what the person has done since (a field typed in, a scroll).
   */
  function restorePage(s: PageState) {
    const scrolls = new Map(s.scroll.map(([k, x, y]) => [k, [x, y] as const]));
    const fields = new Map(s.fields),
      details = new Map(s.details);
    let focus = s.focus,
      touched = false;
    const until = now() + 8000;
    for (const type of ["keydown", "pointerdown", "wheel", "touchmove"])
      addEventListener(
        type,
        () => {
          touched = true;
        },
        { capture: true, once: true, passive: true }
      );
    const step = () => {
      const last = now() >= until;
      for (const [k, v] of fields) {
        const el = find(k);
        if (!el || !isField(el)) continue;
        fields.delete(k);
        if (!isDefault(el) && valueOf(el) != v) continue;
        if (typeof v == "boolean" && el instanceof HTMLInputElement) el.checked = v;
        else if (typeof v == "string") el.value = v;
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }
      for (const [k, open] of details) {
        const el = find(k);
        if (el instanceof HTMLDetailsElement) {
          el.open = open;
          details.delete(k);
        }
      }
      if (!touched)
        for (const [k, [x, y]] of scrolls) {
          const el = k ? find(k) : document.scrollingElement;
          if (!el) continue;
          // Only once there's room to scroll that far, down and across (its content may still be loading), or at the end.
          if ((el.scrollHeight - el.clientHeight + 1 < y || el.scrollWidth - el.clientWidth + 1 < x) && !last) continue;
          if (k) {
            el.scrollLeft = x;
            el.scrollTop = y;
          } else scrollTo(x, y);
          // (Done once it is there across too: a panel may have the room and take no scroll yet.)
          if ((Math.abs(el.scrollTop - y) <= 2 && Math.abs(el.scrollLeft - x) <= 2) || last) scrolls.delete(k);
        }
      if (focus && !touched) {
        const el = find(focus.key) as HTMLElement | null;
        if (el && el.offsetParent !== null) {
          el.focus({ preventScroll: true });
          if ((el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) && focus.start != null)
            try {
              el.setSelectionRange(focus.start, focus.end ?? focus.start);
            } catch {
              /* not a text field */
            }
          if (document.activeElement == el) focus = undefined;
        }
      }
      if (!last && (fields.size || details.size || (scrolls.size && !touched) || (focus && !touched))) setTimeout(step, 100);
    };
    if (document.readyState == "loading") addEventListener("DOMContentLoaded", step, { once: true });
    else step();
  }

  const back = restore();
  if (back?.page) restorePage(back.page as PageState);

  // ------------------------------------------------------------------ when to ask

  // A request that fails as a server going away fails (no answer, a gateway's error): ask. An API that this page's
  // code calls the old way (400), or that's no longer there (404, once it says so again a while after): ask, and a
  // release found is urgent (REFUSED). (A server that starts again may answer its API 404 for a moment: then the release
  // waits for the person, as for any other: restart404.)
  let confirming = false;
  function refused(url: string, method: string) {
    check("a request failed");
    if (confirming) return;
    confirming = true;
    // (Asked again by the page itself, so an API truly gone is found also when the person does nothing more: the call
    // itself if it was a GET, which asks for nothing to change; else the release, which every Erga server answers.)
    const again = method == "GET" || method == "HEAD" ? url : "/api/release";
    window.setTimeout(() => {
      if (signingIn()) return void (confirming = false);
      void nativeFetch(again, { cache: "no-store", credentials: "same-origin" })
        .then(
          (r) => r.status == 404 && check(REFUSED),
          () => check("a request failed")
        )
        .finally(() => (confirming = false));
    }, ms(MISS_MS));
  }
  window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    try {
      const r = await nativeFetch(input, init);
      // An ordinary pane send owns its 401 and checks the original account on return.
      const url = typeof input == "string" ? input : input instanceof URL ? input.href : input.url;
      if (r.status == 401 && asMe(input, init)) {
        if (unsent() && /^\/api\/agent(?:\/|$)/.test(new URL(url, location.href).pathname)) {
          warning = true;
          showNote();
        } else if (new Headers(init?.headers).get("X-Erga-Check") != "pane") signedOut();
      }
      const api = /\/api\//.test(url);
      if (r.status == 400 && api) check(REFUSED);
      else if (r.status == 404 && api) refused(url, (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase());
      else if (r.status >= 500) check("a request failed");
      return r;
    } catch (e) {
      if ((e as Error).name != "AbortError" && (e as Error).name != "TimeoutError") check("a request failed");
      throw e;
    }
  }) as typeof fetch;
  // As the tab is hidden, and every minute, hidden or shown: a release found while the person is away reloads the page
  // then, unseen, so it is ready when they come back. Before, a hidden tab never asked, and the person's return found
  // the release and reloaded the page in front of them, blank for as long as a large document takes to open (Pete's,
  // 2026-12-15). And when it is shown again after a while (a check while hidden may have failed).
  let hiddenAt = 0;
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState == "hidden") {
      hiddenAt = now();
      look();
      check("hidden");
      return;
    }
    if (now() - hiddenAt > 30_000) check("shown");
  });
  // (Every minute: one small answer, the files' builds and the release; the page itself only when the release changed.)
  const POLL_MS = (window as { __ergaLivePoll?: number }).__ergaLivePoll ?? 60_000;
  addEventListener("focus", () => {
    if (warning && !out) check("shown");
  });
  setInterval(() => check("every minute"), POLL_MS);
  // The first look: the builds of the files this page uses, before any redeploy could change them.
  check("loaded");

  // The page's calls from before this loaded (live-client.ts), now that all of this is set up: a connection that went down
  // and came back meanwhile rechecks (recheck, above), which wasn't there yet when they ran mid-way.
  window.ergaLive = api;
  // (It runs: a later failure to load it starts with the first wait again, client/inline/own-files.ts.)
  retried("live");
  for (const fn of window.ergaLiveQueue?.splice(0) ?? [])
    try {
      fn(api);
    } catch (e) {
      console.error(e);
    }
  window.ergaLiveQueue = {
    push: (fn: (l: Live) => void) => {
      try {
        fn(api);
      } catch (e) {
        console.error(e);
      }
      return 0;
    },
  } as unknown as ((l: Live) => void)[];
}

if (typeof document != "undefined") mountLive();
