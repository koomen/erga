// A document's room, for the sync journeys (trimmed from the old multiplayer suite):
//
//   roomOf(address)   what the server stores and serves for the document's files, and its room's address
//   Person            a person with no browser (a Replica, tests/e2e/helpers/room.ts), whom the others see in the room
//   crowd()           the people of one test: join() makes each one, leave() closes them all at the test's end
//   secondPage        the document in another page of the test's browser, for a second person (in the editor at once,
//                     or by the viewer and the pencil)
//   watchSockets, goOffline, withoutOffline   the connection goes, as a lost one does, and its own errors
//
// Trap: a Person's edit is on its own replica at once, and in the room a moment later. A check of the room, of a tab
// or of another Person waits for it (until, converged).

import type { Page } from "playwright-core";
import type { Author } from "../../../shared/author";
import { editor, TIMESCALE, type Editor } from "../helpers/editor";
import { agentClosed, errorsOf, until, type Tab } from "../helpers/fixtures";
import { Replica, roomUrl } from "../helpers/room";
import { pressOn } from "../helpers/press";

export interface Room {
  /** The document's address (no ?edit): its API is under it. */
  base: string;
  /** The room's WebSocket address. */
  socket: string;
  /** What storage holds for a file, and its etag; null when it has no such file. */
  stored(path?: string): Promise<{ text: string; etag: string } | null>;
  /** What the server serves for a file to the page: the room's latest text. */
  served(path?: string): Promise<string | null>;
  /** An edit that arrives as a whole file (an upload), made from the stored version `ifMatch`. */
  push(text: string, ifMatch: string, path?: string): Promise<Response>;
}

const enc = (path: string) => path.split("/").map(encodeURIComponent).join("/");

export function roomOf(address: string): Room {
  return {
    base: address,
    socket: roomUrl(address),
    async stored(path = "index.html") {
      const r = await fetch(`${address}/api/stored/${enc(path)}`);
      if (r.status == 404) return null;
      if (!r.ok) throw new Error(`stored ${path}: ${r.status}`);
      return { text: await r.text(), etag: (r.headers.get("etag") ?? "").replace(/"/g, "") };
    },
    async served(path = "index.html") {
      const r = await fetch(`${address}/doc/${enc(path)}`);
      return r.ok ? r.text() : null;
    },
    push: (text, ifMatch, path = "index.html") =>
      fetch(`${address}/api/stored/${enc(path)}`, { method: "PUT", body: text, headers: { "If-Match": `"${ifMatch}"` } }),
  };
}

/** A person of the sync journeys: shown to the others in the room, as a tab's person is. */
export class Person extends Replica {
  constructor(room: Room, name: string) {
    super(room.socket, name);
    this.present();
  }

  /** Inserts before the first `anchor` in the text. */
  insertBefore(anchor: string, s: string) {
    const i = this.str().indexOf(anchor);
    if (i < 0) throw new Error(`${this.name}: "${anchor}" is not in the text`);
    this.insert(i, s);
  }

  /** The names of the other people in the room, as this person's awareness has them. */
  others(): string[] {
    return [...this.socket.awareness.getStates()]
      .filter(([c, s]) => c != this.ydoc.clientID && s.user)
      .map(([, s]) => (s.user as Author).name);
  }

  /** Goes off the network. Its edits stay on its replica until it comes back. */
  offline() {
    this.socket.disconnect();
  }
  /** Comes back, in the background. */
  online() {
    this.socket.connect();
  }
  /** Waits until this person's text holds `s`: an edit of another person has arrived. */
  has(s: string, ms = 5000): Promise<void> {
    return new Promise((done, fail) => {
      const check = () => {
        if (!this.str().includes(s)) return;
        clearTimeout(limit);
        stop();
        done();
      };
      const limit = setTimeout(() => {
        stop();
        fail(new Error(`${this.name} did not get "${s}" within ${ms} ms`));
      }, ms);
      const stop = this.ydoc.onUpdate(check);
      check();
    });
  }
}

/** The people with no browser of one test. */
export function crowd() {
  const all: Person[] = [];
  return {
    /** A person joins the room: with the room's text, and its name on its edits, as a tab's. */
    join(room: Room, name: string): Promise<Person> {
      const p = new Person(room, name);
      all.push(p);
      return p.joined();
    },
    /** Everyone leaves (at the end of a test, also one that failed). */
    leave() {
      for (const p of all.splice(0)) p.leave();
    },
  };
}

/** Waits until all the people hold the same text, and returns it. */
export async function converged(ps: Person[], ms = 5000): Promise<string> {
  await until(
    () => ps.every((p) => p.str() == ps[0].str()),
    ms,
    "the people have the same text",
    () => ps.map((p) => ({ who: p.name, connected: p.connected, length: p.str().length }))
  );
  return ps[0].str();
}

/** Seeded random numbers (mulberry32): a failure names its seed, and ERGA_SEED=n plays the same run again. */
export function random(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return Object.assign(next, {
    int: (n: number) => Math.floor(next() * n),
    pick: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)],
  });
}
export const SEED = Number(process.env.ERGA_SEED) || Date.now() % 1_000_000;

/**
 * The document of `first` in another page of the same browser, in the editor, as `user` (none: the same person in a
 * second tab). Its errors count as the test's. The page closes with the test's browser. `before` gets the page before
 * it loads anything.
 */
export async function secondPage(
  tab: Tab,
  first: Editor,
  user?: string,
  how: "editor" | "pencil" = "editor",
  before?: (page: Page) => Promise<unknown>
): Promise<Editor> {
  const page = await tab.page.context().newPage();
  await before?.(page);
  errorsOf(page, tab.errors);
  const size = tab.page.viewportSize();
  if (size) await page.setViewportSize(size);
  // As openEditor's page: fast timers, the check that the page shows its HTML, and the agent pane closed.
  await agentClosed(page);
  await page.addInitScript((timescale) => {
    if (window.top != window) return;
    (window as any).__ergaTimescale = timescale;
    (window as any).__ergaCheck = true;
  }, TIMESCALE);
  const who = user ? `?user=${encodeURIComponent(user)}` : "";
  await page.goto(`${first.address}${how == "pencil" ? who : `${who}${who ? "&" : "?"}edit`}`);
  const ed = editor(page, { address: first.address, dir: first.dir, file: first.file });
  if (how == "pencil") {
    // In by the viewer and the pencil, as a person: the pointer on the pencil starts the editor, and the click shows it.
    // The browser's copy of the tab's page is the viewer's then (shared/browser/offline.ts), and the tab is at ?edit.
    await page.locator(".erga-edit-button").hover();
    await until(() => page.evaluate(() => document.body.classList.contains("erga-editor-ready")), 10_000, "the editor, out of sight");
    const kept = (edit: string) =>
      page.evaluate(
        (key) => caches.match(key, { cacheName: "erga-offline-v1" }).then((r) => !!r),
        `${first.address}${who || "?"}${who ? "&" : ""}${edit}erga-page=`
      );
    await until(() => kept(""), 10_000, "the viewer's page in the browser's copy");
    await pressOn(page, ".erga-edit-button");
    await ed.loaded();
    if (await kept("edit=&")) throw new Error("the browser's copy has the page at ?edit: the pencil made no such copy before");
  } else await ed.loaded();
  await ed.frame(`${ed.F}.fonts.ready.then(() => true)`);
  return ed;
}

/** The names on the other people's carets on a person's page, "|"-joined. */
export const peerNames = (ed: Editor) =>
  ed.frame<string>(`[...${ed.F}.querySelectorAll("erga-peer-name")].map((e) => e.textContent).join("|")`);
/** Whether another person's caret on the page sits in the element. */
export const peerCaretIn = (ed: Editor, selector: string) =>
  ed.frame<boolean>(
    `(() => { const w = ${ed.W}, r = ${ed.F}.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [...${ed.F}.querySelectorAll("erga-peer")].some((c) => { const y = parseFloat(c.style.top) - w.scrollY; return y >= r.top - 2 && y < r.bottom; }); })()`
  );

/** Every socket a page of the tab opens, in each frame: to close them as a lost connection does. (tests/e2e/look.ts has the same, for its step offline.) */
export const watchSockets = (page: Page) =>
  page.addInitScript(() => {
    const sockets: WebSocket[] = ((window as any).__sockets = []);
    const Native = window.WebSocket;
    window.WebSocket = class extends Native {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        sockets.push(this);
      }
    } as typeof WebSocket;
  });

/** The connection goes: the browser offline, and every open socket closed (in the tab and the page's frame). */
export async function goOffline(ed: Editor) {
  await ed.page.context().setOffline(true);
  // (Until none opens again: a socket that reconnects in the moment before the browser is offline gets closed too.)
  await until(
    async () => {
      for (const f of ed.page.frames()) await f.evaluate(`(window.__sockets ?? []).forEach((s) => s.close())`).catch(() => {});
      return !(await ed.eval<boolean>(`ergaPage.room.connected`));
    },
    10_000,
    "the tab's socket closed"
  );
}

/**
 * Takes the connection's own errors out, offline (a request or a socket that fails): the tab keeps any other. And the
 * refused worker's script (the step that registers a document's file): the browser reports it a second time at
 * times, late, now that the page's frame has a process of its own.
 */
export function withoutOffline(tab: Tab) {
  const left = tab.errors.filter(
    (e) =>
      !/^console\.error: (Failed to load resource|WebSocket connection to '[^']*' failed)\b.*net::ERR_(INTERNET_DISCONNECTED|FAILED)\b/.test(
        e
      ) && !/^console\.error: Failed to load resource: the server responded with a status of 403\b/.test(e)
  );
  tab.errors.splice(0, tab.errors.length, ...left);
}
