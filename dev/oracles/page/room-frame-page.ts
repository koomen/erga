// The page and the room that the room frame's oracle (room-frame.ts) runs `page-runtime/room/frame.ts` in: a window on
// the small DOM of input-sim.ts, made from the page's own HTML as the pages origin serves it, with the viewer as its
// parent, the room at the other end of the port, and a person at the keys. No law is defined here.

import * as Y from "yjs";
import type { Hello } from "../../../contracts/http/document.ts";
import type { EditMode } from "../../../contracts/page/mode.ts";
import { encodeStart } from "../../../contracts/room/socket.ts";
import {
  Awareness,
  Decoder,
  Encoder,
  MSG_AWARENESS,
  MSG_SYNC,
  SYNC_STEP2,
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
  readSyncMessage,
  roomMessage,
  writeUpdate,
} from "../../../contracts/room/yjs.ts";
import { DocSet, roomInfo, putText, textAt } from "../../../document/model/content.ts";
import type { Author } from "../../../shared/author.ts";
import { sourceDigest } from "../../../shared/page-html.ts";
// (Loaded here, ahead of the page: frame.ts imports the text editor's half as the page starts, and waits for it.)
import { menus } from "../../../templates/shared/text/ui/text.ts";
import { flushMicrotasks, type withFakeTimers } from "./room-timers.ts";
import { browserInput, SimDocument, type SimElement, type SimEvent, type SimNode, type SimWindow } from "./input-sim.ts";

export const SHELL = "https://app.example.com";
/** The page: in a folder of the document, so its files and its links are not the ones at the document's top. */
export const PAGE = "notes/index.html";
export const CARRY = `erga:carry:/d/doc1/${PAGE}`;

export const ADA: Author = { user: "ada", name: "Ada", kind: "person", color: "#2563eb" };
export const BOT: Author = { user: "ada", name: "Ada, via their agent", kind: "agent", color: "#9333ea", via: "their agent" };

function toBuf(b: Uint8Array): ArrayBuffer {
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
}

export function makeServerDoc(epoch: string, pageFiles: Record<string, string>): DocSet {
  const doc = new DocSet();
  doc.transact(() => {
    roomInfo(doc).set("epoch", epoch);
    for (const [k, v] of Object.entries(pageFiles)) {
      const t = new Y.Text();
      t.insert(0, v);
      putText(doc, k, t);
    }
  });
  return doc;
}

export const encodeStep2 = (doc: DocSet) =>
  toBuf(
    roomMessage(MSG_SYNC, (e) => {
      e.writeUint(SYNC_STEP2);
      e.writeBytes(Y.encodeStateAsUpdate(doc.tree));
    })
  );
const encodeUpd = (upd: Uint8Array) => toBuf(roomMessage(MSG_SYNC, (e) => writeUpdate(e, upd)));
export const encodeAw = (aw: Awareness, clients: number[]) =>
  toBuf(roomMessage(MSG_AWARENESS, (e) => e.writeBytes(encodeAwarenessUpdate(aw, clients))));

export class FakePort {
  onmessage: ((e: { data: unknown }) => void) | null = null;
  sent: unknown[] = [];
  postMessage(msg: unknown) {
    this.sent.push(msg);
  }
  deliver(data: unknown) {
    this.onmessage?.({ data });
  }
  /** The room's side: the edits the page sent go into the room's document, its presence into `aw`; the port's words are answered. */
  take(room: DocSet, aw?: Awareness): string[] {
    const words: string[] = [];
    for (const m of this.sent.splice(0)) {
      if (!(m instanceof ArrayBuffer)) {
        words.push((m as { type: string }).type);
        continue;
      }
      const d = new Decoder(new Uint8Array(m));
      const kind = d.readUint();
      if (kind === MSG_SYNC) readSyncMessage(d, new Encoder(), room.tree, this);
      else if (kind === MSG_AWARENESS && aw) applyAwarenessUpdate(aw, d.readBytes(), this);
    }
    return words;
  }
}

export const textOf = (room: DocSet, path = PAGE) => textAt(room, path)!.toString();

/** The room's answer on the port: its start, then the first sync. */
export function answer(port: FakePort, room: DocSet, epoch: string) {
  port.deliver({ type: "start", bytes: toBuf(encodeStart({ type: "hello", epoch } as Hello, ["", Y.encodeStateAsUpdate(room.tree)])) });
  port.deliver({ type: "open" });
  port.deliver(encodeStep2(room));
}

/** A change that someone else made in the room, sent to the page. */
export function remote(port: FakePort, room: DocSet, change: () => void) {
  const before = Y.encodeStateVector(room.tree);
  room.transact(change);
  port.deliver(encodeUpd(Y.encodeStateAsUpdate(room.tree, before)));
}

export type Mode = Partial<EditMode & { mode: "edit" | "standby" }>;

export function makeEditMode(overrides: Mode = {}): EditMode {
  return {
    type: "erga-mode",
    mode: "edit",
    doc: "d1",
    path: PAGE,
    me: ADA,
    tab: "t1",
    notes: 12,
    corners: [10, 20],
    ...overrides,
  } as EditMode;
}

/** What frame.ts shows of itself on the page's window while it is in the room (window.ergaFrame). */
export type Handle = {
  page: {
    state: { doc: { toString(): string }; selection: { main: { head: number; anchor: number } } };
    readOnly: boolean;
    render(): void;
    undo(): boolean;
    redo(): boolean;
    domAtPos(pos: number): { node: SimNode; offset: number } | null;
    readSelection(): { main: { head: number; anchor: number } } | null;
  } | null;
  collab: { current(): string; doc: DocSet } | null;
  zoom: number;
  reloading: boolean;
};

type Key = { shift?: boolean; alt?: boolean; ctrl?: boolean; meta?: boolean; code?: string };

export interface FrameHarness {
  win: SimWindow & Record<string, any>;
  doc: SimDocument;
  html: SimElement;
  parent: { postMessage: (msg: unknown, origin: string) => void };
  posted: { msg: unknown; origin: string }[];
  storage: Map<string, string>;
  /** The keys that the page's first script holds for the editor. */
  held: unknown[];
  events: { type: string; detail?: unknown }[];
  reloads: number;
  placedCalls: number;
  /** How often the first script's held keys were let go, and the files it was asked to apply. */
  letGo: number;
  applied: string[][];
  readyState: string;
  /** The file inputs that the page made and clicked: the browser's file picker is open on each. */
  pickers: SimElement[];
  /** Where the browser's own hit test puts a caret for a point (a drop): the test says. */
  caretPoint: { node: SimNode; offset: number } | null;
  /** How far the page was scrolled, each time (window.scrollBy). */
  scrolls: number[];
  /** The device has a finger and no mouse (the media query "(pointer: coarse)"). */
  touch: boolean;
  /** When the page's own scripts had run (the navigation's DOMContentLoaded), in ms; 0: they have not yet. */
  scriptsRanAt: number;
  /** No layout here: the blocks of the page's body are 30 px high, one under the other, and the window's scroll moves them. */
  layout(): void;
  fireWin(type: string, ev?: Record<string, unknown>): void;
  fireDoc(type: string, ev?: Record<string, unknown>): SimEvent;
  /** An event at an element, on its way through the page as the browser sends it: a listener of the page's may stop it. */
  fireAt(el: SimElement, type: string, ev?: Record<string, unknown>): void;
  sendShell(data: unknown): void;
  /** A frame passes: what waits for the next one runs (and what those ask for, a few frames on). */
  flushRafs(): void;
  /** The port of the room for the next "edit" or "standby", with the keys held before the editor is up. */
  resetRun(port: FakePort, held?: unknown[]): void;
  /** What the page told the viewer, of one type. */
  told(type: string): Record<string, any>[];
  frame(): Handle | undefined;
  /** The text as the editor has it. */
  shown(): string | undefined;
  /** The caret goes to a place in the text (a click there). */
  caret(pos: number, to?: number): void;
  /** A click on the text at a place: the caret is there. */
  click(pos: number): void;
  /** A key pressed with the focus in the text: the editor's, else what the browser does with it. */
  key(key: string, mods?: Key): SimEvent;
  /** Letters typed, one key each. */
  type(text: string): void;
  /** An element of the editor's own parts on the page, in its shadow tree (`erga-controls`, `erga-comments`, ...). */
  part(host: string, id?: string): SimElement | null;
  install(): () => void;
}

/** A window for one page, made from the page's HTML: frame.ts is loaded in it afresh (loadFrame). `text`: the page takes the text editor. */
export function makeHarness(pageHtml: string, o: { text?: boolean } = {}): FrameHarness {
  const doc = new SimDocument(pageHtml);
  const win = doc.defaultView as SimWindow & Record<string, any>;
  const html = doc.documentElement;
  const posted: { msg: unknown; origin: string }[] = [];
  const storage = new Map<string, string>();
  let rafs: (() => void)[] = [];
  const events: { type: string; detail?: unknown }[] = [];
  /** The waits that start again each time they end (setInterval), each with its wait of now. */
  const repeats = new Map<number, ReturnType<typeof setTimeout>>();
  const parent = {
    postMessage(msg: unknown, origin: string) {
      posted.push({ msg, origin });
    },
  };
  const reader = { shell: SHELL, prefix: "/d/doc1/", src: sourceDigest(pageHtml), editor: { fonts: "/erga/fonts.css" } };
  /** An event at the window that is not the page's own doing. */
  const heard = (ev: object) => Object.getPrototypeOf(win).dispatchEvent.call(win, ev);
  const mods = (m: Key = {}) => ({ shiftKey: !!m.shift, altKey: !!m.alt, ctrlKey: !!m.ctrl, metaKey: !!m.meta, code: m.code ?? "" });
  const harness: FrameHarness = {
    win,
    doc,
    html,
    parent,
    posted,
    storage,
    held: [],
    events,
    reloads: 0,
    placedCalls: 0,
    letGo: 0,
    applied: [],
    readyState: "complete",
    pickers: [],
    caretPoint: null,
    scrolls: [],
    touch: false,
    scriptsRanAt: 10,
    layout() {
      let top = -win.scrollY;
      for (const el of doc.body.children) {
        el.rect = { left: 0, top, right: 400, bottom: top + 30, width: 400, height: 30, x: 0, y: top, toJSON: () => ({}) };
        top += 30;
      }
    },
    fireWin(type, ev = {}) {
      heard({ type, ...ev });
    },
    fireDoc(type, ev = {}) {
      return doc.dispatch({ type, target: doc.body, cancelable: true, ...ev });
    },
    fireAt(el, type, ev = {}) {
      el.dispatchEvent({ type, bubbles: true, cancelable: true, preventDefault() {}, stopPropagation() {}, ...ev } as unknown as Event);
    },
    sendShell(data) {
      heard({ type: "message", source: parent, origin: SHELL, data });
    },
    flushRafs() {
      for (let i = 0; i < 6 && rafs.length > 0; i++) {
        const now = rafs;
        rafs = [];
        for (const fn of now) fn();
      }
    },
    resetRun(port, held = [{ key: "a" }, { key: "b" }]) {
      posted.length = 0;
      rafs = [];
      events.length = 0;
      harness.letGo = 0;
      win.__ergaReader.roomPort = port;
      harness.held.splice(0, Infinity, ...held);
    },
    told: (type) => posted.map((p) => p.msg as Record<string, any>).filter((m) => m.type === type),
    frame: () => win.ergaFrame as Handle | undefined,
    shown: () => harness.frame()?.page?.state.doc.toString(),
    caret(pos, to = pos) {
      const page = harness.frame()!.page!;
      const a = page.domAtPos(pos)!,
        b = page.domAtPos(to)!;
      doc.getSelection().setBaseAndExtent(a.node, a.offset, b.node, b.offset);
      harness.fireDoc("selectionchange", { cancelable: false });
    },
    click(pos) {
      const target = harness.frame()!.page!.domAtPos(pos)!.node.parentElement;
      harness.fireDoc("mousedown", { target, button: 0, detail: 1 });
      harness.caret(pos);
      harness.fireDoc("mouseup", { target, button: 0 });
      harness.fireDoc("click", { target, button: 0 });
    },
    key(key, m) {
      const down = harness.fireDoc("keydown", { key, ...mods(m) });
      if (!down.defaultPrevented && !m?.meta && !m?.ctrl) {
        const input =
          key == "Enter" ? "insertParagraph" : key == "Backspace" ? "deleteContentBackward" : [...key].length == 1 ? "insertText" : null;
        if (input) browserInput(doc, { inputType: input, data: input == "insertText" ? key : null });
      }
      harness.fireDoc("keyup", { key, ...mods(m) });
      return down;
    },
    type(text) {
      for (const ch of text) harness.key(ch);
    },
    part(host, id) {
      const root = html.children.find((c) => c.localName == host)?.shadowRoot;
      return !root ? null : id ? root.getElementById(id) : root;
    },
    install() {
      // (The window's own properties are the page's globals, as they are now; the timers stay the history's own.)
      const names = [...Object.keys(win).filter((k) => k != "setTimeout" && k != "clearTimeout"), "window"];
      const g = globalThis as Record<string, unknown>;
      const saved = names.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
      for (const k of names)
        Object.defineProperty(globalThis, k, {
          configurable: true,
          get: () => (k == "window" ? win : win[k]),
          set: (v) => {
            win[k] = v;
          },
        });
      return () => {
        for (const [k, d] of saved) {
          if (d) Object.defineProperty(globalThis, k, d);
          else delete g[k];
        }
      };
    },
  };

  Object.defineProperty(doc, "readyState", { get: () => harness.readyState });
  Object.assign(doc, {
    hidden: false,
    visibilityState: "visible",
    adoptedStyleSheets: [],
    caretRangeFromPoint: () => {
      if (!harness.caretPoint) return null;
      const r = doc.createRange();
      r.setStart(harness.caretPoint.node, harness.caretPoint.offset);
      r.setEnd(harness.caretPoint.node, harness.caretPoint.offset);
      return r;
    },
  });
  // (A range of text is in its element's box.)
  const createRange = doc.createRange.bind(doc);
  doc.createRange = () => {
    const r = createRange();
    r.getClientRects = () => {
      const n = r.startContainer;
      const b = (n.nodeType == 1 ? (n as SimElement) : n.parentElement!).getBoundingClientRect();
      return [
        { left: b.left, top: b.top, right: b.left + 8, bottom: b.top + 16, width: 8, height: 16, x: b.left, y: b.top, toJSON: () => ({}) },
      ];
    };
    return r;
  };
  // (A file input that the page clicks opens the browser's picker: the person's choice comes as its "change".)
  const createElement = doc.createElement.bind(doc);
  doc.createElement = (tag: string) => {
    const el = createElement(tag);
    if (tag == "input") el.addEventListener("click", () => harness.pickers.push(el));
    return el;
  };
  // (Its methods are the page's globals too: bound, they are the window's when the page calls them bare.)
  for (const k of ["addEventListener", "removeEventListener", "getSelection", "getComputedStyle", "scrollTo", "focus"])
    win[k] = win[k].bind(win);
  Object.assign(win, {
    parent,
    document: doc,
    location: {
      origin: "https://pages.example.com",
      pathname: `/d/doc1/${PAGE}`,
      search: "",
      hash: "",
      href: `https://pages.example.com/d/doc1/${PAGE}`,
      reload() {
        harness.reloads++;
      },
    },
    performance: {
      mark() {},
      getEntriesByType: (type: string) => (type == "navigation" ? [{ domContentLoadedEventStart: harness.scriptsRanAt }] : []),
    },
    createImageBitmap: async () => ({ width: 320, height: 200, close() {} }),
    matchMedia: (query: string) => ({
      get matches() {
        return query == "(pointer: coarse)" && harness.touch;
      },
      addEventListener() {},
      removeEventListener() {},
    }),
    requestAnimationFrame: (fn: () => void) => rafs.push(fn),
    cancelAnimationFrame: () => {},
    scrollBy: (_x: number, y: number) => harness.scrolls.push(y),
    console,
    sessionStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    },
    setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    setInterval: (fn: () => void, ms: number) => {
      const id = repeats.size + 1;
      const again = () =>
        repeats.set(
          id,
          setTimeout(() => {
            again();
            fn();
          }, ms)
        );
      again();
      return id;
    },
    clearInterval: (id: number) => {
      clearTimeout(repeats.get(id));
      repeats.set(id, undefined as never);
    },
    // (The tests' own setting of the page's waits: frame.ts sets it on the window, shared/browser/timescale.ts reads it.)
    __ergaTimescale: undefined as number | undefined,
    dispatchEvent: (ev: Event) => {
      events.push({ type: ev.type, detail: (ev as CustomEvent).detail });
      return heard(ev);
    },
    __ergaText: () => !!o.text,
    __ergaReader: {
      config: reader,
      keys: {
        held: harness.held,
        letGo() {
          harness.letGo++;
        },
      },
      roomPort: null as unknown,
      // (With the files that were on their way and came: each marked so.)
      applyFiles: async (paths: string[], _files?: string, came: string[] = []) => {
        harness.applied.push([...paths, ...came.map((p) => `came ${p}`)]);
        return "restyled";
      },
      placed: () => {
        harness.placedCalls++;
      },
    },
  });
  return harness;
}

/** Waits for what comes with a task of its own (a module that loads), not with the microtasks: until `ok`. */
export async function until(ok: () => boolean) {
  for (let i = 0; i < 2000 && !ok(); i++) await new Promise<void>((r) => setImmediate(r));
}

let loads = 0;
/** frame.ts afresh in the window that is installed (a query makes it a new module): each history is a page of its own. */
export async function loadFrame() {
  const path = "../../../page-runtime/room/frame.ts";
  await import(`${path}?frame=${++loads}`);
}

export type Timers = Parameters<Parameters<typeof withFakeTimers>[0]>[0];

/**
 * One history's world: a page in its window, the viewer's words to it, the room at the other end of its port, and the
 * time, which passes only when the history says so (`elapse`). `next` is the page that loads in this one's place.
 */
export async function makeStage(timers: Timers, pageHtml: string, o: { text?: boolean } = {}) {
  let clock = 1_700_000_000_000;
  const realNow = Date.now;
  Date.now = () => clock;
  let harness = makeHarness(pageHtml, o);
  let restore = harness.install();
  /** The page's presence, as the room has it from what the page sent. */
  const aw = new Awareness(new Y.Doc());
  const stage = {
    get harness() {
      return harness;
    },
    aw,
    /** Time passes: every wait of up to `ms` ends. */
    async elapse(ms: number) {
      clock += ms;
      for (const e of timers.pending()) if (e.delay <= ms) (e.fired = true), e.fn();
      await flushMicrotasks(30);
    },
    say: (m: unknown) => harness.sendShell(m),
    /** The viewer's word. */
    async word(mode: Mode | "view") {
      harness.sendShell(mode === "view" ? { type: "erga-mode", mode } : makeEditMode(mode));
      await flushMicrotasks(24);
    },
    /** The viewer's word (edit, if no other), and the room's answer on a new port, once the page is at it. */
    async boot(room: DocSet, epoch: string, mode: Mode = {}, held: unknown[] = []) {
      const port = new FakePort();
      harness.resetRun(port, held);
      await stage.word(mode);
      await until(() => !!port.onmessage);
      answer(port, room, epoch);
      await flushMicrotasks(40);
      harness.flushRafs();
      // The "/" menu's script comes after the editor's (TextRuntime.menus): it is in once its load is, and the frame
      // has mounted the menu a few turns later.
      if (harness.win.__ergaText()) await menus().then(() => flushMicrotasks(40));
      return port;
    },
    /** What the page sent goes to the room; the port's words are returned. */
    async sync(port: FakePort, room: DocSet) {
      await flushMicrotasks(20);
      return port.take(room, aw);
    },
    presence: () => [...aw.getStates().values()].find((s) => s.tab) ?? null,
    /** A file dropped on the page at a point. */
    dropOn(name: string, type: string, at: { x: number; y: number } = { x: 20, y: 30 }) {
      return harness.fireDoc("drop", {
        dataTransfer: { types: ["Files"], files: [new File(["x"], name, { type })], items: [{ kind: "file", type }] },
        clientX: at.x,
        clientY: at.y,
      });
    },
    /** The page that loads in this one's place, in a window of its own, with what the tab kept: frame.ts afresh in it. */
    async next(html: string, text = o.text, prepare?: (win: FrameHarness["win"]) => void) {
      const kept = harness.storage;
      restore();
      harness = makeHarness(html, { text });
      for (const [k, v] of kept) harness.storage.set(k, v);
      prepare?.(harness.win);
      restore = harness.install();
      await loadFrame();
    },
    close() {
      restore();
      Date.now = realNow;
    },
  };
  return stage;
}
