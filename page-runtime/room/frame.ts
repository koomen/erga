// The editor in the page frame. The reader starts room.js in edit or standby mode. Collab owns the replica,
// Page owns the source and undo history. This frame connects both to the shell over its MessagePort.
// Pages with their own editor opt into text.js through ergaEditor.register({ text: true }). In standby
// the replica stays connected with no presence. In view mode it leaves the room too.
//
// Trap: in the frame, a `setTimeout` can wait for seconds in a tab that isn't in front. Code that must run soon after
// an edit here (the replica kept in IndexedDB, the page in the copy) runs at once, and joins what comes meanwhile.

import { EditorState, Transaction, type Extension, type SelectionRange } from "@codemirror/state";
import { history, historyField } from "./history";
import { bindUndoFeedback } from "./marks";
import { commenterPage, Page } from "./page";
import { fileComments } from "./comments-file";
import type { Controls, HeldInput, PageEditorConfig, Slash, TextEditor, TextRuntime, TypingAgent } from "../../contracts/page/editor";
import { signsDark } from "./drop";
import { pageAlerts } from "./alerts";
import { watchMoves } from "./moves";
import { listenAsEditor } from "./text-guard";
import { clampZoom, type Shows, type Zoomed } from "../../shared/browser/zoom";
import { elementOf } from "../../shared/browser/uploads";
import { Collab } from "./collab";
import { noteOnPage } from "../../shared/browser/look";
import type { Comments, CommentsOptions } from "./comments";
import { watchUnsaved } from "../../shared/browser/unsaved";
import { dropFilesOf } from "./drop-files";
import { mountPending } from "./pending";
import { apiCode, runPageEdit, warm } from "./page-edits";
import type { EditMode } from "../../contracts/page/mode";
import { step, type Editing, type FrameEvent, type State } from "./frame-state";
import { changesBetween } from "../../document/model/changes";
import { encodePath } from "../../document/model/pages";
import { authors, stamp, textAt, texts } from "../../document/model/content";
import { colorFor, type Author } from "../../shared/author";
import type { UploadsMessage } from "../../contracts/room/socket";
import { makeCommentBridge, makePortSocket } from "./port-socket";
import { mountMenus } from "./menus";
import { caretContext } from "./context";
import { GUARD_NOT_TEXT, sourceDigest } from "../../shared/page-html";
import { sleep } from "../../shared/time";
import { commentKey, isAppShortcut, isMac } from "../../shared/browser/app-keys";
import { isPageDoc } from "../../shared/browser/live-scope";
import { placeOf } from "../../shared/browser/link-target";
import { signInOffline } from "../../shared/browser/offline";
import { keepPageViaShell } from "./offline-page";
import { servedText } from "./served";
import { agentLabel } from "../../shared/attribution";
import { afterPause } from "./pause";
import { carried, carry, carrying, finishCarry, reloadProblem, type Carry } from "./carry";
import { insertPassage, recovery } from "./recovery";
import { pageTone } from "./tone";
import { fileHandle, filePathOf, type FileHandle } from "./file-handle";
import type {} from "../../contracts/page/reader";
import { watchStalls } from "../../shared/browser/stalls";

watchStalls("editor");

declare global {
  interface Window {
    ergaFrame?: unknown;
    __ergaFile?: (path: string, make?: boolean) => FileHandle | null;
    /** A new comment on an element's text, for the page's own script (page-runtime/inline/page-editing-api.ts, ergaEditor.comment). */
    __ergaComment?: (el: unknown) => void;
    __ergaTimescale?: number;
    /** Whether the page takes the text editor (page-runtime/inline/page-editing-api.ts): no editor of its own, or one that asks for it. */
    __ergaText?: () => boolean;
    /** The endings of the files that the page's own editor opens, and a change of them (the same file). */
    __ergaOpens?: () => string[];
    __ergaOpensSaid?: () => void;
    /** Whether a row of keys of the page's own shows over a phone's keyboard, and a change of it (the same file). */
    __ergaKeys?: () => boolean;
    __ergaKeysSaid?: () => void;
    /** The text file that the page draws and has its comments on, as it said (comments-file.ts). */
    __ergaComments?: () => unknown;
  }
}

/** What the editor's state needs: the lean undo/redo history (history.ts). */
performance.mark("erga:frame-js");
const docExtensions: Extension[] = [history()];

// (Only in a document's page on Erga: its first script is there, and says where the viewer is.)
if (!window.__ergaReader) throw new Error("Erga's room sync runs in a document's page on Erga");
const reader = window.__ergaReader.config;
/** The shell's origin (the app's): the only one this frame takes its word from. */
const SHELL = reader.shell;
const tell = (m: unknown) => window.parent?.postMessage(m, SHELL);
/** The document's files, under this origin (the token in the address opens them). */
const BASE = reader.prefix;
/** This page's own folder there: where its relative links and assets resolve. */
const HERE = location.pathname.slice(0, location.pathname.lastIndexOf("/") + 1);

/** The editor's one state (frame-state.ts): the viewer's last word, edit or standby with where the document is, in it. */
let state: State = { phase: "idle", run: 0 };
/** The viewer's last word, if it is edit or standby. */
const editing = (): Editing | null => ("mode" in state ? state.mode : null);
let collab: Collab | null = null;
/** The text editor's half (templates/shared/text/ui/text.ts), once a page that takes typing has started its editor. */
let textHalf: TextRuntime | null = null;
let bindPhrases: ((page: Page) => void) | undefined;
/** The page with its source, while it is edited; `editor`: its text editor, where the page takes typing. */
let page: Page | null = null;
let editor: TextEditor | null = null;
let drafts: ReturnType<typeof recovery> | null = null;
let controls: Controls | null = null;
let comments: Comments | null = null;
/** Tells the viewer's save mark of the edits that are not on the server yet (unsaved.ts). */
let unsaved: ReturnType<typeof watchUnsaved> | null = null;
/** The "/" menu of blocks (slash.ts). */
let slash: Slash | null = null;
/** The shell's word on comments (erga-comments: shown or hidden); the page's first script kept the last one. Shown by default. */
let commentsShown = (window.__ergaReader?.comments as { show?: unknown } | undefined)?.show !== false;
/** The editor's state as it stopped (undo history and all), for the way back in. */
let kept: EditorState | null = null;
/** The page went full screen under the running editor (the viewer's erga-full; the editor stops for it): back in, the text is left. */
let wasFull = false;
/** The editor's alerts, in the viewer's card. */
const alerts = pageAlerts(window, SHELL);
/** The files on their way, on their elements here (the viewer and the room say which). */
const pending = mountPending(window, {
  base: location.origin + BASE,
  act: (path, action) => window.parent?.postMessage({ type: "erga-upload-act", path, action }, SHELL),
});
/** Files dropped, pasted or picked for the page (drop-files.ts). */
const {
  drops,
  awaited,
  placed,
  refused: notDropped,
  drop: dropFiles,
} = dropFilesOf({
  alerts,
  pending,
  shell: SHELL,
  // (From this page's folder: a page in blog/ reaches images/ as ../images/.)
  up: "../".repeat(HERE.startsWith(BASE) ? HERE.slice(BASE.length).split("/").filter(Boolean).length : 0),
  ready: () => (state.phase == "editing" && editing() ? collab : null),
  page: () => page,
  editor: () => editor,
});
// (The viewer says which files are on their way, as they change; this editor, new on the page, asks one time.)
window.parent?.postMessage({ type: "erga-uploads-ask" }, SHELL);
/** What stops what the editor added to the page besides its own (its caret, its watches). */
let unwatch: (() => void)[] = [];
/** The level the shell draws the page at (zoom.ts): the frame scaled; the controls keep their own size. */
let zoom = 1;
/** The part of the page that shows on the screen (mode.ts): the comments stand in it. */
let shows: Shows = { left: 0, right: Infinity, top: 0, bottom: Infinity };
/** How much of the window's bottom the viewer's alerts take, in px: the controls' notes sit over them. */
let notes = 0;
function setNotes(px: unknown) {
  notes = typeof px == "number" && px > 0 ? px : 0;
  controls?.lift(notes);
}
/** How much of the window's bottom corners the viewer's own button takes, left and right, in px (mode.ts). */
let corners: [number, number] = [0, 0];
function setCorners(c: unknown) {
  const px = (n: unknown) => (typeof n == "number" && n > 0 && n < 400 ? n : 0);
  corners = Array.isArray(c) ? [px(c[0]), px(c[1])] : [0, 0];
  controls?.corners(...corners);
}

window.addEventListener("message", (e: MessageEvent) => {
  if (e.source != window.parent || e.origin != SHELL) return;
  if (e.data?.type == "erga-mode") setMode(e.data as EditMode);
  else if (e.data?.type == "erga-zoomed") setZoom(e.data as Zoomed);
  else if (e.data?.type === "erga-passage") {
    const { path, text } = e.data;
    const ok =
      state.phase === "editing" &&
      !state.mode.comment &&
      state.mode.path === path &&
      editor &&
      page &&
      !page.readOnly &&
      typeof text === "string" &&
      insertPassage(editor, text);
    e.ports[0]?.postMessage(!!ok);
  } else if (e.data?.type == "erga-leave") leave();
  else if (e.data?.type == "erga-reload-stop") send({ type: "reload-stopped" });
  // The key that follows a link, held with the focus in the viewer (input.ts hears the page's own keys).
  else if (e.data?.type == "erga-mod")
    document.documentElement.toggleAttribute("data-erga-mod", e.data.on === true && editing()?.mode == "edit");
  else if (e.data?.type == "erga-out") {
    signedOut = true;
    drafts?.clear();
    drafts = null;
    collab?.signedOut();
  } else if (e.data?.type == "erga-notes") setNotes(e.data.notes);
  else if (e.data?.type == "erga-corners") setCorners(e.data.corners);
  else if (e.data?.type == "erga-full") wasFull ||= e.data.on === true && !!page;
  else if (e.data?.type == "erga-uploads-of" && e.data.files) {
    const files = (e.data as UploadsMessage).files;
    for (const path of Object.keys(files)) awaited.add(path);
    pending.setOthers(files);
  } else if (e.data?.type == "erga-uploads" && Array.isArray(e.data.files)) {
    const files = e.data.files as Parameters<typeof pending.setOwn>[0];
    for (const f of files) awaited.add(f.path);
    for (const path of placed.keys()) if (!files.some((f) => f.path == path)) placed.delete(path);
    pending.setOwn(files);
    for (const path of Array.isArray(e.data.landed) ? (e.data.landed as string[]) : []) pending.arrived(path);
  } else if (e.data?.type == "erga-open-file" && typeof e.data.path == "string")
    // (A click in the file tree on a file that the page said it opens: contracts/page/opens.ts.)
    dispatchEvent(new CustomEvent("erga-open-file", { detail: { path: e.data.path } }));
  else if (e.data?.type == "erga-upload-remove" && typeof e.data.path == "string") {
    const me = editing()?.me;
    const path = e.data.path;
    placed.delete(path);
    // (A page that took the file itself shows it from its bytes: it reads the file again, which is not there, and
    // takes out what it put in for it: `cancelled` says that the file will not come.)
    dispatchEvent(new CustomEvent("erga-files-changed", { detail: { paths: [path], cancelled: [path] } }));
    if (collab && me) {
      const doc = collab.doc;
      doc.transact(() => {
        for (const [pg, text] of texts(doc)) {
          if (!/\.html?$/i.test(pg)) continue;
          const at = elementOf(text.toString(), "../".repeat(pg.split("/").length - 1) + encodePath(path));
          if (!at) continue;
          text.delete(at.from, at.to - at.from);
          stamp(text.doc!, me);
        }
      });
    }
  } else if (e.data?.type == "erga-comments") {
    commentsShown = e.data.show !== false;
    comments?.show(commentsShown);
  } else if (e.data?.type == "erga-comment-op-answer") commentBridge.receive(e.data);
  // The comment box, in the viewer (client/common/comment-box.ts): its height, what it sent, and the answer.
  else if (typeof e.data?.type == "string" && e.data.type.startsWith("erga-comment-")) comments?.fromShell(e.data);
});

/** The viewer says edit, standby or view. */
function setMode(m: EditMode) {
  if (m.mode == "view") return send({ type: "view" });
  if (m.timescale) window.__ergaTimescale = m.timescale;
  setNotes(m.notes);
  setCorners(m.corners);
  comments?.queue();
  send({ type: "told", mode: m });
}

/** The state takes the event, and this does what the step says (frame-state.ts), in the run the step leaves it in. */
function send(e: FrameEvent) {
  const next = step(state, e);
  state = next.state;
  const run = state.run;
  for (const effect of next.effects)
    if (effect == "start") void start(run);
    else if (effect == "join") join(run);
    else if (effect == "retry") retry(run);
    else if (effect == "edit") enter();
    else if (effect == "rest") rest();
    else if (effect == "flush") flush(run);
    else if (effect == "reload") reloadNow();
    else if (effect == "keep") keep(e.type === "reload-stopped" && !!e.storage);
    else stop();
  // (The note that the room didn't answer is for someone who waits for the editor.)
  if (editing()?.mode != "edit") {
    roomNote?.();
    roomNote = null;
  }
}

/** The viewer's word on the zoom (client/viewer/zoom.ts): the level, and the part of the page in sight. */
function setZoom(m: Zoomed) {
  const next = clampZoom(m.zoom);
  const s = m.shows;
  if (next == zoom && s.left == shows.left && s.right == shows.right && s.top == shows.top && s.bottom == shows.bottom) return;
  // (The page keeps its place itself, as its frame gets its new height: page-runtime/reader/reader.ts.)
  zoom = next;
  shows = m.shows;
  controls?.queue();
  comments?.queue();
  slash?.zoomed();
}

/**
 * Editing, the page zoomed in keeps its width (shared/browser/zoom.ts, Keep), and only part of it shows across: a caret
 * that a key moved out of sight there brings the page across to it (erga-pan, px on the screen), as it scrolls down to it.
 */
let keyed = false;
function caretAcross() {
  const sel = getSelection();
  // (A caret in a page's own editor, in a shadow root, has no place here: that editor brings the page across itself.)
  if (zoom <= 1 || !sel?.focusNode || document.activeElement?.shadowRoot) return;
  const at = document.createRange();
  try {
    at.setStart(sel.focusNode, sel.focusOffset);
  } catch {
    return;
  }
  const r =
    at.getClientRects()[0] ?? (sel.focusNode instanceof Element ? sel.focusNode : sel.focusNode.parentElement)?.getBoundingClientRect();
  if (!r) return;
  const room = 24,
    dx = r.left < shows.left + room ? r.left - room - shows.left : r.left > shows.right - room ? r.left + room - shows.right : 0;
  if (dx) window.parent.postMessage({ type: "erga-pan", dx: dx * zoom, dy: 0 }, SHELL);
}

// The word that loaded this script (the page's first script kept it).
const first = window.__ergaReader?.mode as EditMode | undefined;
if (first?.type == "erga-mode") queueMicrotask(() => setMode(first));
const zoomedFirst = window.__ergaReader?.zoomed as Zoomed | undefined;
if (zoomedFirst?.type == "erga-zoomed") queueMicrotask(() => setZoom(zoomedFirst));

const stateFrom = (json: unknown) => EditorState.fromJSON(json, { extensions: docExtensions }, { history: historyField });
/** A state as it's kept: text, selection and undo history. */
const stateJSON = (state: EditorState) => state.toJSON({ history: historyField });

// The page loaded again with the focus (its editor kept that: Carry.focus): the keys typed before its editor is up
// (it joins the room first) are held, and the editor applies them first, in order. The page's first script holds
// them (page-runtime/reader/reader.ts): it is up before this one, when the viewer gives the page the keys.
const early: HeldInput[] = window.__ergaReader.keys.held;
/** Lets go of the keys: the editor takes them, or it stops before it's up (then the page's own keys work again). */
const letGo = window.__ergaReader.keys.letGo;

/** An agent's edit plays as typing, behind its caret; anyone else's shows as it comes. */
const typingAgent = (a: Author | null): TypingAgent | null =>
  a?.kind == "agent" ? { name: a.name, color: a.color, ...(collab ? { label: collab.agentLabel(a, "writing") } : {}) } : null;

/** Whether this origin holds nothing but this document: then the replica and the page are kept in this browser. */
let own = false;
/** The viewer says that this browser is signed out: the room's socket tries no more (collab.ts, signedOut). */
let signedOut = false;

/** The page's own scripts have run: its modules run before DOMContentLoaded (which may be over when this script runs). */
const scriptsRan = () =>
  new Promise<void>((done) => {
    const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    if (document.readyState == "complete" || (nav?.domContentLoadedEventStart ?? 0) > 0) done();
    else document.addEventListener("DOMContentLoaded", () => done(), { once: true });
  });

/** Into the editor: once the page has loaded (its scripts have built what they build on load). */
async function start(run: number) {
  performance.mark("erga:init");
  // On a per-document origin, IndexedDB keeps Yjs replicas offline (signInOffline clears any sign-out mark without
  // registering a legacy offline SW), while HTML/file caching lives on the app origin.
  const offline = reader.worker ? signInOffline().then(() => true) : Promise.resolve(false);
  // The text editor's half, beside the page's load: once the page's scripts have run, one with an editor of its own
  // has said so (ergaEditor.register). Any other page takes the text editor.
  const half = scriptsRan().then(async () => {
    if (!textHalf && window.__ergaText?.() !== false) textHalf = (await import("../../templates/shared/text/ui/text")) as TextRuntime;
    if (textHalf && document.querySelector("script[data-copy]")) bindPhrases = (await import("./phrases")).bindPhrases;
  });
  if (document.readyState != "complete") await new Promise((r) => addEventListener("load", r, { once: true }));
  own = await offline;
  try {
    await half;
  } catch {
    return alerts.raise({
      key: "text-editor",
      kind: "error",
      source: "editor",
      title: "The text editor didn't load",
      detail: "Check the connection, and load the page again.",
    });
  }
  send({ type: "loaded", run });
}

/** Exposed on the page's window while joined (in both edit and standby modes) for e2e inspection. */
const frameHandle = {
  get page() {
    return page;
  },
  get collab() {
    return collab;
  },
  get zoom() {
    return zoom;
  },
  get reloading() {
    return state.phase == "reloading";
  },
};

/** The page's own replica, synced over the viewer shell's relayed MessagePort. */
function join(run: number) {
  const m = editing()!;
  if (own) pageCopy ??= keepPageViaShell(SHELL, m.path, () => collab?.current() ?? "");
  const relayPort = window.__ergaReader?.roomPort ?? null;
  // (With the start's answer, if the shell has it: the editor opens from the room's state before the socket is up.)
  const relay = relayPort ? makePortSocket(relayPort) : null;
  drafts = own && !m.comment && !signedOut ? recovery(m.doc, m.me.user) : null;
  const c = (collab = new Collab({
    ...(relay ? { createSocket: relay.create, start: relay.start } : {}),
    url: () => "ws://erga-relay.invalid/room",
    onEvent: (msg) => {
      if (msg.type == "comments") void comments?.refresh();
    },
    // (Standing by, the page is the viewer's to show: it loads each change itself, client/viewer/live.ts.)
    onRemote: (changes, author) => {
      if (!page) return;
      page.applyExternal(changes, typingAgent(author));
      if (page.stale) refreshSoon();
      queuePeers();
    },
    // Another file of the folder (a stylesheet, a script, an image) changed: skip files this page never loaded or
    // referenced; a used stylesheet's new rules go in place at once; for anything else used, the page reloads.
    // Not another page's text, which this page doesn't show. A file that was on its way (a drop, an agent's file) is
    // loaded in place by the elements that show it (pending.ts), and a page that fetched it hears of it.
    onFiles: (paths) => {
      if (!page) return;
      const came = paths.filter((p) => awaited.has(p));
      for (const p of came) pending.arrived(p);
      const changed = paths.filter((p) => !isPageDoc(p) && !awaited.has(p));
      if (!changed.length && !came.length) return;
      void (window.__ergaReader?.applyFiles?.(changed, undefined, came) ?? Promise.resolve("reload" as const)).then((result) => {
        if (result == "reload") refreshSoon();
        else if (result == "restyled") controls?.queue(), comments?.queue(), tone.queue();
      });
    },
    onPresence: () => queuePeers(),
    onStatus: () => {},
    // (Standing by, the page stays: it leaves the room, and the viewer's next word joins it afresh.)
    onStale: () => (editing()?.mode == "edit" ? location.reload() : send({ type: "view" })),
    // (Not a commenter's: their room has no file for editors only, and kept, it would go on lacking them once they may
    // edit. document/model/editors-only.ts)
    ...(own && !m.comment ? { keep: m.doc, fresh: carrying(m.path) } : {}),
    ...(drafts ? { onDraft: drafts.keep } : {}),
  }));
  if (signedOut) c.signedOut();
  // (No presence yet: the editor brings it as it goes on the page.)
  c.join(m.me, m.path, null);
  // A text file beside the page, for the page's own script (ergaEditor.file: file-handle.ts). None while the editor is
  // off the page (standby), as page-editing-api.ts says.
  window.__ergaFile = (path, make) => {
    const at = collab == c && editing()?.mode == "edit" ? filePathOf(m.path, path) : null;
    return at ? fileHandle(c.doc, () => editing()?.me ?? null, at, c, make) : null;
  };
  window.ergaFrame = frameHandle;
  void ready(c, run);
}

/** The first sync with the room. It keeps trying while the room doesn't answer (the socket connects again by itself). */
async function ready(c: Collab, run: number) {
  try {
    await c.ready();
    send({ type: "joined", run });
  } catch {
    send({ type: "failed", run });
  }
}

/** What says the room didn't answer yet, while the editor waits for it again. */
let roomNote: (() => void) | null = null;
function retry(run: number) {
  // (Standing by, nobody waits for it.)
  if (editing()?.mode == "edit")
    roomNote ??= noteOnPage(window, "The document's server didn't answer. Erga keeps trying: the editor opens once it does.");
  // (A second after: a page that isn't in the room yet fails at once.)
  const c = collab;
  setTimeout(() => {
    if (c && collab == c) void ready(c, run);
  }, 1000);
}

/** The editor on the page, from the room's text and what it carried over a reload. */
function enter() {
  roomNote?.();
  roomNote = null;
  const c = collab!;
  const back = carried(editing()?.path);
  if (back?.room) c.merge(back.room);
  // In the room for the others from now on, with this tab's mark (the viewer knows its own page's caret by it).
  c.present({ tab: editing()!.tab });
  // (A commenter's page is read-only always: mode.ts, `comment`.)
  const go = (served: string | null) => (edit(c, editing()!, back, served), page?.setReadOnly(!!editing()?.comment));
  if (back || kept || sourceDigest(c.current()) == reader.src) return go(null);
  // The page is made from the text before an edit the room has: from that text, as the shell served it.
  const run = state.run;
  void servedText(SHELL, location.pathname, reader.src).then((s) => run == state.run && state.phase == "editing" && !page && go(s));
}

/** This page in the browser's copy, made from the replica's text after each change (offline-page.ts), on an origin of its own. */
let pageCopy: ReturnType<typeof keepPageViaShell> | null = null;
/** After an edit, once the typing pauses: the page goes into the copy, and the controls take the page's tone again. */
const whenPaused = afterPause(() => {
  void pageCopy?.changed();
  tone.queue();
});

/** Start editing this replica, resuming the page's undo history when possible. */
function edit(c: Collab, m: Editing, back: Carry | null, served: string | null) {
  const text = c.current();
  // (A commenter makes no edits.)
  if (!m.comment)
    unsaved = watchUnsaved(window, {
      flushed: () => (collab == c ? c.flushed() : Promise.resolve(false)),
      key: m.path,
      mark: (at) => window.parent?.postMessage({ type: "erga-save", at }, SHELL),
    });
  // Bring the state from before reload or standby up to date with the room.
  let begin = EditorState.create({ doc: served ?? text, extensions: docExtensions }),
    view = back?.view ?? null;
  const from = back
    ? (() => {
        try {
          return stateFrom(back.state);
        } catch {
          return null;
        }
      })()
    : kept;
  kept = null;
  if (from) {
    const was = from.doc.toString();
    begin = from;
    if (was != text) {
      const tr = from.update({ changes: changesBetween(was, text), annotations: Transaction.addToHistory.of(false) });
      if (view) view = { pos: tr.changes.mapPos(view.pos, 1), top: view.top };
      begin = tr.state;
    }
  }
  let focus = !!back?.focus;
  void pageCopy?.changed();
  letGo();
  // A page may have registered its own editor since loading.
  const T = window.__ergaText?.() !== false ? textHalf : null;
  // The text takes keys before comments finish loading. The page already tracks the typed span
  // across other writers' changes. We only need to know whether its last local edit added text.
  let earlyTag = false;
  // A comment asked for before then (⌘⌥M, the bar's button), with this selection: it opens as they come. No key goes
  // into the selected text meanwhile (as with the box open: comments.ts, tellBox). The person's next change of the
  // selection, by a click or by typing, ends the ask.
  let earlyComment: SelectionRange | null = null;
  const comment = () => {
    if (comments) return comments.compose();
    page!.selectionNow(); // (The editor takes the browser's selection, which it may not have heard of yet.)
    earlyComment = page!.state.selection.main;
    if (!earlyComment.empty) (document.activeElement as HTMLElement | null)?.blur?.();
  };
  // The page's own control asks for a comment on one of its things (ergaEditor.comment: a deck's box, a board's frame):
  // the browser's selection goes on the element's text, and the comment is on that, as from ⌘⌥M.
  window.__ergaComment = (el) => {
    if (!(el instanceof Element)) return;
    getSelection()?.selectAllChildren(el);
    comment();
  };
  unwatch.push(() => (window.__ergaComment = undefined));
  // (A page with an editor of its own has no text editor to hear ⌘⌥M: the page's window does.)
  if (!T) {
    const key = (e: KeyboardEvent) => {
      if (!commentKey(e)) return;
      e.preventDefault();
      comment();
    };
    window.addEventListener("keydown", key);
    unwatch.push(() => window.removeEventListener("keydown", key));
  }
  const config: PageEditorConfig = {
    win: window,
    source: reader.src,
    state: begin,
    base: HERE,
    held: [...(back?.held ?? []), ...early.splice(0)],
    check: m.check,
    comment: !!m.comment,
    onReload: reload,
    view,
    onUpdate(u) {
      if (u.changes && !u.remote) {
        collab?.push(u.changes);
        unsaved?.edit();
        const inserted = commentsShown && u.changes.newLength > u.changes.length;
        if (!comments) earlyTag = inserted;
        else if (inserted) comments.typed();
      }
      if (earlyComment && !u.remote && !u.state.selection.main.eq(earlyComment)) earlyComment = null;
      if (u.docChanged && collab && page && collab.currentLength() != u.state.doc.length) {
        const cur = collab.current(),
          was = u.state.doc.toString();
        if (cur != was) page.applyExternal(changesBetween(was, cur));
      }
      if (u.changes) for (const d of drops) d.at = u.changes.mapPos(d.at, 1);
      // A file's element left the text while its bytes are on their way (Undo, a deletion): its upload stops.
      if (u.docChanged && placed.size) {
        const text = u.state.doc.toString();
        for (const [path, href] of placed)
          if (!text.includes(`"${href}"`)) {
            placed.delete(path);
            window.parent?.postMessage({ type: "erga-upload-act", path, action: "gone" }, SHELL);
          }
      }
      if (u.docChanged && !u.remote) tell({ type: "erga-activity", kind: "edit" });
      if (u.docChanged || u.selectionSet) {
        queueCursor();
        context.queue(u.state);
      }
      // A presentation's pictures of its steps are out of date once its text changes (templates/shared/steps).
      if (u.docChanged) {
        // (The page in the copy and the page's colours read the whole document: when the typing pauses, pause.ts.)
        whenPaused.ask();
        dispatchEvent(new Event("ergaedit"));
        const isUndoRedo = !u.remote && !!page?.lastUndoRedo;
        if (u.remote || isUndoRedo) dispatchEvent(new CustomEvent("erga-edited", { detail: { remote: !!u.remote, undo: isUndoRedo } }));
      }
      // (The editor takes the page as it's made: once it's this frame's.)
      if (u.rendered) {
        context.send(u.state);
        queueMicrotask(() => {
          if (!page) return;
          const on = page;
          // The typeface of Erga's controls (Erga Inter), while the editor runs: no reader's page has it.
          if (reader.editor?.fonts) {
            const l = Object.assign(document.createElement("link"), { rel: "stylesheet", href: location.origin + reader.editor.fonts });
            l.setAttribute("data-erga", "");
            (document.head || document.documentElement).append(l);
            unwatch.push(() => l.remove());
          }
          // A commenter has the comments alone: no caret, no style bar, and a "Comment" button at the selection.
          // (So has a page with an editor of its own: the caret and the bars are the text editor's.)
          if (!m.comment && T && editor) {
            if (drafts) unwatch.push(drafts.mount(editor, () => !!page && !page.readOnly && state.phase === "editing"));
            unwatch.push(T.drawCaret(window as Window & typeof globalThis, () => zoom, { watchMoves, listenAsEditor }));
            const made = T.mountControls(window, editor, {
              place: () => placeOf(window, reader),
              zoom: () => zoom,
              comment,
              writing: () => !!comments?.writing(),
            });
            controls = made;
            made.lift(notes);
            made.corners(...corners);
            unwatch.push(() => {
              made.remove();
              if (controls == made) controls = null;
            });
            void mountMenus(T, editor, {
              zoom: () => zoom,
              people: commentBridge.people,
              mentioned: (at) => comments?.mentioned(at.from, at.to),
              drop: dropFiles,
              live: () => page === on,
              unwatch,
              set: (menu) => ((slash = menu), tone.queue()),
            });
          }
          void import("./comments").then(({ mountComments }) => {
            if (page !== on) return;
            const box = (box: unknown) => tell({ type: "erga-comment-box", box });
            const own = fileComments(window.__ergaComments?.(), m.path, () => collab?.doc, commentOp, box);
            const drawn = mountComments(window, own?.page ?? (m.comment || !editor ? commenterPage(on) : editor), {
              text: () => collab?.pageText ?? null,
              person,
              me: m.me.user,
              call: commentOp,
              picture: commentBridge.picture,
              explain: (message) => (controls ? controls.explain(message) : sayOnPage(message)),
              zoom: () => zoom,
              shows: () => shows,
              shown: commentsShown,
              button: !!m.comment,
              box,
              ...(!own && !m.comment && editor ? { tags: on.core } : {}),
              ...own?.options,
            });
            comments = drawn;
            // The browser may have moved the caret before selectionchange reaches the editor.
            if (earlyTag && on.host.hasFocus() && on.readSelection()?.main.eq(on.state.selection.main)) drawn.typed();
            if (earlyComment) drawn.compose();
            tone.queue();
            unwatch.push(() => {
              drawn.remove();
              if (comments == drawn) comments = null;
            });
          });
          watchPage();
          tone.watch();
          queuePeers();
          performance.mark("erga:rendered");
          // Made afresh: the line the reader was on, where it was (the page's first script had it near there: erga-keep).
          if (view) {
            window.__ergaReader?.placed?.();
            page.restoreView(view);
            view = null;
          }
          // The page takes the focus it has (the viewer gives the frame the focus as it goes into the editor), with the
          // caret in its text: it had the focus as it loaded again, or has it now, for the keys held meanwhile.
          // (Not after full screen: the text is left, as after Escape, until a click on it. On touch devices, wait for
          // a tap on the text instead of popping the software keyboard and jumping scroll.)
          const coarse = matchMedia("(pointer: coarse)").matches;
          if (wasFull) editor?.leaveText();
          // (Not from a box of the page's own that the person went into meanwhile: its keys are its own.)
          else if (
            editor &&
            !m.comment &&
            (focus || (!coarse && document.hasFocus())) &&
            !document.activeElement?.closest(GUARD_NOT_TEXT)
          ) {
            editor.focus();
            // A page that loads again is out of sight until it has its view (page-runtime/reader/reader.ts), and the browser
            // gives no focus to what is out of sight: the text takes it as the page shows. Without it, text that comes
            // with no key (an input method, dictation) goes into the page past the editor.
            const shown = () => document.hasFocus() && editor?.focus();
            addEventListener("ergaplaced", shown, { once: true });
            unwatch.push(() => removeEventListener("ergaplaced", shown));
          }
          wasFull = false;
          // (The viewer stops its own reloads of the page: this shows each change in place. client/viewer/live.ts.)
          if (m.comment) window.parent.postMessage({ type: "erga-commenting" }, SHELL);
          // (The keys held meanwhile go in now, whether or not it has the focus yet.)
          editor?.handOver();
          focus = false;
        });
      }
      controls?.queue();
      comments?.queue();
      if (u.docChanged || u.selectionSet) slash?.update(!!u.changes && !u.remote);
    },
    onKey: (e) => {
      // The "/" menu's keys, while it is open.
      if (slash?.key(e)) return true;
      const mod = isMac ? e.metaKey : e.ctrlKey;
      // The link bar (⌘⇧K); Escape: the focus off the text, still in the page (its own keys work: a deck's arrows).
      if (mod && e.shiftKey && !e.altKey && e.key.toLowerCase() == "k") {
        controls?.openLink();
        return true;
      }
      // A comment on the selection (⌘⌥M; the Option key changes e.key: the key's code).
      if (commentKey(e)) {
        comment();
        return true;
      }
      if (e.key == "Escape" && !mod) {
        // (The link bar for the caret's link closes first: the caret stays in the link. Then an open comment.)
        if (controls?.menu) controls.closeMenu();
        else if (controls?.linking) controls.closeLink();
        else if (!comments?.cancel() && !editor?.leaveTable()) editor?.leaveText();
        return true;
      }
      // The viewer's own shortcuts: the page's first script passes them on (shared/browser/app-keys.ts).
      return isAppShortcut(e, isMac);
    },
    // A notice the agent can fix (a paragraph whose HTML is broken) is an alert, with the fix as its button: what is
    // wrong in a few words, then the rest. Any other says why, here.
    onNotice: (message, fix) => {
      if (m.comment) return;
      if (!fix) return controls ? controls.explain(message) : sayOnPage(message);
      const [, title, detail] = /^(.*?)(?:: |\. )(.+)$/s.exec(message) ?? [null, message.replace(/\.$/, ""), undefined];
      alerts.raise({ key: `notice:${message}`, kind: "error", source: "editor", title: title!, detail, fix });
    },
    // In the page: its change shows at once (page-edits.ts).
    pageEdit(html, edit, input) {
      const m = editing();
      const code = m && collab && apiCode(m.path, html, (p) => textAt(collab!.doc, p)?.toString());
      if (code == null)
        return Promise.resolve({
          error: 'the page names no API module of its own (<meta name="erga-api" content="api.js">) that the document has',
        });
      return runPageEdit(code, html, edit, input);
    },
    onDropFiles: (list, to) => void dropFiles(list, to),
    onDropRefused: notDropped,
  };
  page = new Page(config, T?.createTextEditor);
  editor = page.editor;
  if (editor && !m.comment) {
    bindUndoFeedback(page.core);
    bindPhrases?.(page);
  }
  if (served != null && served != text) page.applyExternal(changesBetween(served, text));
  // The page's own API, imported before the person's first edit asks for it.
  warm(apiCode(m.path, text, (p) => textAt(c.doc, p)?.toString()));
  window.ergaFrame = frameHandle;
  // (The viewer's note that the editor is loading goes: client/viewer/edit-boot.ts.)
  tell({ type: "erga-on", on: true });
  // The files that the page's own editor opens, as it says them now and when it says others.
  window.__ergaOpensSaid = () => tell({ type: "erga-opens", ends: window.__ergaOpens?.() ?? [] });
  window.__ergaOpensSaid();
  // Its own row of keys over a phone's keyboard, when it shows: the agent's button steps aside (client/styles/agent.css).
  window.__ergaKeysSaid = () => tell({ type: "erga-keys", on: window.__ergaKeys?.() ?? false });
  if (window.__ergaKeys?.()) window.__ergaKeysSaid();
}

/** A note on the page for a few seconds: where there are no controls to say it (a commenter's page). */
function sayOnPage(message: string) {
  setTimeout(noteOnPage(window, message), 5000);
}

/** Who a login is, for a comment: their name as a doc's tags have it (each editor introduces themself), and their colour. */
function person(login: string) {
  const known =
    collab && [...collab.doc.all()].flatMap(([, d]) => [...authors(d).values()]).find((a) => a.user == login && a.kind != "agent");
  return { name: known?.name ?? login, color: colorFor(login) };
}

/**
 * Narrow shell bridge for comment list/resolve/reopen (port-socket.ts -> client/common/comment-box.ts), so the frame
 * needs no edit key for comments. Comment writes (add, reply, edit) stay in the shell's comment box.
 */
const commentBridge = makeCommentBridge(SHELL);
/** The caret's context, for the shell (context.ts). */
const context = caretContext(
  tell,
  () => page?.state,
  () => editing()?.path
);
const commentOp = ((op, args) => commentBridge.call(op, args)) as CommentsOptions["call"];

/**
 * The page made again from its files, for a change it can't show in place (another file of the folder, a script).
 * While an agent works that waits for the end of its turn, so a half-built script never runs; the pill says so, and
 * offers to show it now (controls.ts).
 */
let refreshing = false;
function refreshSoon() {
  if (refreshing) return;
  refreshing = true;
  const now = () => {
    if (!refreshing) return;
    if (editor?.composing) {
      const current = page;
      document.addEventListener(
        "compositionend",
        () =>
          queueMicrotask(() => {
            if (page === current && state.phase === "editing") now();
          }),
        { once: true }
      );
      return;
    }
    refreshing = false;
    controls?.waiting(null);
    page?.render();
  };
  const go = () => {
    if (!refreshing) return;
    if (!page || !collab) {
      refreshing = false;
      return;
    }
    const c = collab;
    const currentPath = editing()?.path ?? "";
    const busy = c
      .others()
      .filter((p) => p.user.kind == "agent" && p.busy && (!p.cursor?.path || p.cursor.path == currentPath))
      .map((p) => agentLabel(p.user, null, false).label);
    if (busy.length) {
      controls?.waiting([...new Set(busy)], now);
      setTimeout(go, 300);
      return;
    }
    now();
  };
  go();
}

// Leaving the page (the tab reloads for a new release, or closes): what the editor holds goes with the tab, for the
// page that comes in its place.
addEventListener("pagehide", () => {
  if (leave() || !page || !collab || state.phase != "editing") return;
  carry({
    path: state.mode.path,
    state: stateJSON(page.state),
    view: scrollY > 0 ? page.topText() : null,
    room: collab.held(),
  });
});

/**
 * Loading again: the keys typed since it handed its state over go with it too. As this page goes, and before, when
 * the page that loads in its place is up and has the keys from then on (the viewer's erga-leave: this page still shows,
 * client/common/frame-swap.ts). False if it isn't loading again.
 */
function leave() {
  if (state.phase != "reloading") return false;
  // (One time: the page that comes takes what this one kept as its editor starts, and nothing after that.)
  if (leaving && editor) finishCarry(leaving, editor.held());
  leaving = null;
  return true;
}

/** Where the reader was in the text, for the page that loads in its place. */
let reloadView: { pos: number; top: number } | null = null;
/** Why the editor asked for the reload (logged if the reload-loop guard stops it). */
let reloadReason = "";
/** What this page handed over as it loads again, until it goes. */
let leaving: Carry | null = null;
function reload(view: { pos: number; top: number } | null, reason = "") {
  if (state.phase != "editing") return;
  reloadView = view;
  reloadReason = reason;
  send({ type: "reload" });
}

function flush(run: number) {
  // (After the change in hand: the render it asked for comes in the middle of it, before its selection and its push.)
  setTimeout(async () => {
    // It loads again once the room has its edits (else it would come made from the text before them, and load again).
    await Promise.race([collab?.flushed(), sleep(3000)]);
    // (Offline, the page comes from the browser's copy: made from this text. And the new page's editor opens from the
    // replica this browser keeps when the room is slow to answer: collab.ts, replica-state.ts.)
    await Promise.all([pageCopy?.now(), Promise.race([collab?.keepNow(), sleep(3000)])]);
    // (Out of the editor meanwhile: the page stays as it is.)
    send({ type: "flushed", run });
  });
}

function reloadNow() {
  const path = editing()!.path;
  if (page) {
    // Snapshot keys without draining them. A refused reload releases them back into this page.
    const next: Carry = {
      path,
      state: stateJSON(page.state),
      view: reloadView,
      held: editor?.held() ?? [],
      focus: !!editor && document.hasFocus(),
      ...(collab ? { room: collab.held() ?? undefined } : {}),
    };
    if (!carry(next)) return send({ type: "reload-stopped", storage: true });
    leaving = next;
  }
  // The viewer loads the page again, with its view kept (client/inline/viewer-frames.ts): this page shows until the
  // new one has the same view.
  window.parent.postMessage({ type: "erga-reload", ...(reloadReason ? { reason: reloadReason } : {}) }, SHELL);
}

/** Storage refused the snapshot or the viewer stopped a loop. */
function keep(storage: boolean) {
  refreshing = false;
  controls?.waiting(null);
  carried(editing()?.path);
  leaving = null;
  window.__ergaReader?.placed?.();
  page?.keepAsIs();
  reloadProblem(alerts, !!page?.readOnly, editor?.held() ?? [], storage);
  if (!storage) console.error(`page editor: stopped reloading ${editing()?.path ?? ""} (${reloadReason || "repeated reload"})`);
}

/**
 * Out of the editor: the editor stops (its state kept for the way back in); the page stays as it is. Its replica stays
 * in the room, where nobody sees it. Keys held for an editor that never came up go back to the page.
 */
function rest() {
  if (page) tell({ type: "erga-on", on: false });
  stopEditor();
  letGo();
  early.length = 0;
  collab?.absent();
}

/** Out of the editor and out of the room. */
function stop() {
  rest();
  collab?.close();
  collab = null;
  window.__ergaFile = undefined;
  window.ergaFrame = undefined;
}

/** The editor stops, its state kept for the way back in; the page stays as it is. */
function stopEditor() {
  refreshing = false;
  context.reset();
  if (page) {
    kept = page.state;
    // What the page shows now: this text, if the editor has shown all of it.
    reader.src = page.upToDate ? sourceDigest(page.state.doc.toString()) : "";
    page.stop();
  }
  for (const f of unwatch.splice(0)) f();
  commentBridge.stop();
  unsaved?.stop();
  unsaved = null;
  tone.stop();
  page = editor = null;
}

// This tab's caret, for everyone else, at most once a frame. It stays where you left it when you switch away, as a
// caret on paper would (but with another of your tabs in use since, that one's caret is shown instead).
let cursorQueued = false;
function queueCursor() {
  if (cursorQueued) return;
  cursorQueued = true;
  requestAnimationFrame(() => {
    cursorQueued = false;
    if (!page || !collab || editing()?.comment) return;
    const sel = page.state.selection.main;
    collab.setCursor(sel.anchor, sel.head);
  });
}

// Everyone else's caret on the page, with their name; an agent's, dashed, while it works. A person with several tabs
// open is shown by the one they used last, and your own other tabs not at all (Collab.shown).
let peersQueued = false;
function queuePeers() {
  if (peersQueued) return;
  peersQueued = true;
  requestAnimationFrame(() => {
    peersQueued = false;
    if (page && collab) page.setPeers(collab.peers());
  });
}

/** Follows what happens in the page that the controls follow: presses, the selection moving, scrolls. */
function watchPage() {
  const d = document,
    win = window as Window & typeof globalThis;
  const on = (target: Document | Window, type: string, f: (e: Event) => void, opts?: AddEventListenerOptions | boolean) => {
    target.addEventListener(type, f, opts);
    unwatch.push(() => target.removeEventListener(type, f, opts));
  };
  unwatch.push(
    listenAsEditor(
      d,
      "pointerdown",
      (e) => {
        collab?.activate();
        // A press on the editor's own controls (their shadow root's host) is not one on the page: it keeps the bar.
        if (!/^erga-(controls|comments)$/.test((e.target as Element | null)?.localName ?? "")) controls?.pressed();
      },
      true
    )
  );
  unwatch.push(listenAsEditor(d, "mouseup", () => (controls?.released(), comments?.queue()), true));
  // (A finger that scrolls or holds ends its press with no mouseup.)
  for (const type of ["pointerup", "pointercancel"]) unwatch.push(listenAsEditor(d, type, () => controls?.released(), true));
  // (Focusing or using this tab's page makes it the one its person is shown by: Collab.activate.)
  on(d, "keydown", () => collab?.activate(), true);
  on(win, "focus", () => (collab?.activate(), controls?.queue()), true);
  // (The focus went to the window around the page: its comment box, say. The style bar waits: controls.ts.)
  on(win, "blur", () => (controls?.queue(), context.send()));
  on(d, "scroll", () => (controls?.queue(), comments?.queue()), { passive: true });
  // The style bar follows selected text that moves another way: a scroll in an element, a pan of the page's own (moves.ts).
  unwatch.push(
    watchMoves(d, win, () => {
      if (page && d.getSelection()?.isCollapsed === false) controls?.queue();
    })
  );
  on(d, "selectionchange", () => (controls?.queue(), comments?.queue(), keyed && caretAcross(), context.queue()));
  // (A key moved it: the caret the editor puts as it starts, or a click's, moves nothing.)
  on(d, "keydown", () => ((keyed = true), win.setTimeout(() => (keyed = false), 300)), { capture: true });
  on(win, "resize", () => (controls?.queue(), comments?.queue()));
}

/** The page's tone (tone.ts): the editor's parts on the page take their dark look on a dark page. */
const tone = pageTone(window, (dark) => {
  controls?.dark(dark);
  drafts?.dark(dark);
  pending.dark(dark);
  signsDark(dark);
  slash?.dark(dark);
  comments?.dark(dark);
});
