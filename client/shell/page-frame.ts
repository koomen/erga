// The document's page, in the viewer's one frame on its own origin: the viewer's one word to the editor in it (edit or
// standby, or view: contracts/page/mode.ts), and what the page's first script (page-runtime/reader/reader.ts, Erga's)
// tells the viewer while editing: the viewer's shortcuts pressed in the page, a press on it, a link to another of the document's pages, the page's
// problems. The editor itself asks for one thing: the page loaded again (erga-reload), which the viewer does with the
// page's view kept (viewer-frames.ts). It says how far its edits are saved (erga-save: shared/browser/save-mark.ts). And it
// raises its alerts (shared/browser/alerts.ts), and hears their buttons; it
// hands over the files a person dropped on the page (erga-upload), and hears each one's state (erga-uploads).
// Everything that comes from the page is checked: the page itself could have sent it.
//
// Trap: a frame can navigate to another page of the document on its own (e.g. a link clicked before the editor
// attached, a page script, or frame Back/Forward). `erga-nav` arrives before `erga-hello` and must sync `pagePath`
// before `erga-hello` calls `say()`; otherwise `erga-mode` names the previous page and the frame loops on sourceDigest
// mismatch against `meta[name="erga-page"]`.

import type { EditMode } from "../../contracts/page/mode";
import { decodeFromPage, type PageContext, type PageUploadFile, type ToPage } from "../../contracts/page/messages";
import { claims } from "../../contracts/page/opens";
import type { Word } from "./editor-state";
import { activityDoes, initial as initialReload, type ReloadEvent, step as stepReload } from "./reload-state";
import { live } from "../live/client";
import { followMod, type Keys } from "../../shared/browser/app-keys";
import type { Pressed } from "../../shared/feedback-context";
import type { RawProblem } from "./problems";
import { readMessage, type AlertAct, type Event as AlertEvent } from "../../shared/browser/alerts";
import type { At } from "../../shared/browser/save-mark";
import type { PageFile } from "../../shared/browser/uploads";
import type { Pending } from "../../contracts/room/socket";

/** What the keys of the page's alerts start with here: the page can't name one of the viewer's own. */
const PAGE_KEY = "page/";

/** What "edit" says, but the notes, the corners and the tests' settings, which this adds. */
export type EditWord = Omit<Exclude<EditMode, { mode: "view" }>, "type" | "mode" | "notes" | "corners" | "timescale" | "check">;

export interface PageFrameConfig {
  /** The frame now: a load of the page again puts a new one in its place (client/inline/viewer-frames.ts). */
  frame: () => HTMLIFrameElement;
  /** The frame's origin: messages from anywhere else are ignored. */
  origin: string;
  /** The address of the document's files there (with the token that opens them): another of its pages is at its path under it. */
  files: string;
  /** What the page was told last (editor-state.ts decides it): it's told again when it loads again. */
  told: () => Word;
  /** What "edit" says now: where the document is, who this tab is, the page and this tab's mark. */
  edit: () => EditWord;
  /** The viewer shows the page that the editor is on (viewing, a link goes to another: client/viewer/nav.ts). */
  here: () => boolean;
  onKey: (keys: Keys) => void;
  /** A press on the page. */
  onPress: () => void;
  /** The pointer moved over the page, in the viewer's coordinates. */
  onPointer: (x: number, y: number) => void;
  /** What the person did in the page asks of the shell's chrome (activityDoes); a release's hold is this file's own. */
  onActivity: (chrome: "key" | "hide") => void;
  /** The page editor's latest caret/selection context, for the agent and feedback. */
  onContext: (path: string, context: PageContext) => void;
  /** A key pressed in the page, or text typed there with no key (not in a field of the page's own): for a feedback's context. */
  onPressed: (key: Pressed) => void;
  /** A link on the page to another of the document's pages was followed (its path in the document). */
  onOpen: (path: string) => void;
  /**
   * The page's own row of keys is over a phone's keyboard, as its editor said, or is not: off with a new page, with
   * the pencil, and with the frame.
   */
  onKeys: (on: boolean) => void;
  /** The frame itself navigated to another of the document's pages (erga-nav): true if the editor's current page changed. */
  onNav: (path: string) => boolean;
  /** The frame kept asking to reload in a loop and was stopped (reload-state.ts). */
  onReloadLoop: (reason: string) => void;
  /** A problem the page reported (`base`: the page's folder on its origin, for the names of its files). */
  onProblem: (problem: RawProblem, base: string) => void;
  /** The editor in the page says how far its edits are: on the server, on their way, or not saved (shared/browser/unsaved.ts). */
  onSave: (at: At) => void;
  /** The editor in the page raised an alert, changed it or ended it. */
  onAlert: (event: Extract<AlertEvent, { t: "raise" | "row" | "end" }>) => void;
  /** The editor in the page has files for the document, each at a path it chose; `point`: where in the page's window they were dropped. */
  onUpload: (files: PageUploadFile[], point?: { x: number; y: number }) => void;
  /** A button on a file in the page (cancel, remove, retry, raise). */
  onUploadAct: (path: string, action: string) => void;
  /** The editor in the page needs to know which files are on their way: it is new there and asks, or it was told to edit. */
  onUploadsAsk: () => void;
  /** A page came into the frame: this one again, or another. */
  onLoad: () => void;
  /** The page shows its steps bar (a presentation), at the bottom centre. */
  onSteps: (on: boolean) => void;
  /** Parent-fetch relay mode: receives port1 of the MessageChannel transferred to the frame editor for Yjs sync. */
  onRoomPort?: (port: MessagePort) => void;
  /** Parent-fetch offline snapshot: the frame asks the shell to cache the edited page text on the app origin. */
  onKeepPage?: (id: number, path: string, text: string) => void;
}

export function mountPageFrame(c: PageFrameConfig) {
  /** In the editor: the page in the frame runs the editor. */
  const active = () => c.told().mode == "edit";
  /** The endings of the files that the page in the frame opens in its own editor, as it said (contracts/page/opens.ts). */
  let opens: string[] = [];
  /** How much of the window's bottom the alerts take, in px. */
  let notes = 0;
  /** How much of the window's bottom corners the agent's button takes, left and right, in px. */
  let corners: [number, number] = [0, 0];
  /** This browser is signed out: each page that comes is told (its editor's socket tries no more: page-runtime/room/frame.ts). */
  let out = false;
  /** Guard against an editor frame asking for erga-reload in a loop (reload-state.ts). */
  let reloads = initialReload;
  function reloadDo(e: ReloadEvent, reason = "") {
    const next = stepReload(reloads, e);
    reloads = next.state;
    for (const effect of next.effects)
      if (effect == "reload") window.ergaFrames.reload("?erga-edit");
      else if (effect == "stop") {
        const tries = reloads.phase == "stopped" ? reloads.tries : 0;
        console.error(`page editor: stopped reload loop on ${c.edit().path} after ${tries} reloads${reason ? ` (${reason})` : ""}`);
        c.onReloadLoop(reason);
        post({ type: "erga-reload-stop" });
      } else post({ type: "erga-reload-stop" });
  }
  /** Whether the current frame document has already been handed its Yjs relay MessagePort. */
  let roomPortSent = false;
  let roomPortByNav = false;

  const post = (m: ToPage, transfer?: Transferable[]): boolean => {
    // Prefer ergaFrames.send so messages never fire into about:blank or the public parent-fetch loader before the
    // real document page has spoken (which would drain SocketRoom.earlyBinary into a discarded MessagePort).
    if (window.ergaFrames) return window.ergaFrames.send(m, transfer);
    const frame = c.frame();
    try {
      void frame.contentWindow?.location.href;
      return false;
    } catch {
      if (!frame.contentWindow) return false;
      if (transfer?.length) frame.contentWindow.postMessage(m, c.origin, transfer);
      else frame.contentWindow.postMessage(m, c.origin);
      return true;
    }
  };

  /** Tells the page what it was told last: edit or standby (with what it needs), or view. */
  function say(): void {
    const told = c.told();
    if (told.mode != "edit") c.onKeys(false);
    if (told.mode == "view") {
      roomPortSent = false;
      roomPortByNav = false;
      post({ type: "erga-mode", mode: "view" } satisfies EditMode);
      return;
    }
    // (Standby is for the editor's page: another page that the viewer shows has no editor to wait.)
    if (told.mode == "standby" && !c.here()) return;
    const { __ergaTimescale: timescale, __ergaCheck: check } = globalThis as { __ergaTimescale?: number; __ergaCheck?: boolean };
    const ch = c.onRoomPort && !roomPortSent ? new MessageChannel() : null;
    const sent = post(
      {
        type: "erga-mode",
        mode: told.mode,
        ...c.edit(),
        notes,
        corners,
        ...(timescale ? { timescale } : {}),
        ...(check ? { check } : {}),
      } satisfies EditMode,
      ch ? [ch.port2] : undefined
    );
    if (ch) {
      if (sent) {
        c.onRoomPort!(ch.port1);
        roomPortSent = true;
      } else {
        ch.port1.close();
        ch.port2.close();
      }
    }
    // (An editor that started before the viewer was ready asked in vain: frame.ts.)
    if (sent && active()) c.onUploadsAsk();
  }

  // The key that follows a link (⌘, or Ctrl), held or let go with the focus out of the page: the page's editor hears
  // only its own keys, so the viewer tells it (templates/shared/text/ui/input.ts shows the links as ones to click). A window that
  // loses the focus, or a hidden tab, never hears the key go up: let go, then.
  const ac = new AbortController();
  const { signal } = ac;
  let mod = false;
  const setMod = (on: boolean) => {
    if (on != mod && (active() || !on)) post({ type: "erga-mod", on: (mod = on) });
  };
  const modKey = (e: KeyboardEvent) => setMod(followMod(e));
  window.addEventListener("keydown", modKey, { capture: true, signal });
  window.addEventListener("keyup", modKey, { capture: true, signal });
  window.addEventListener("blur", () => setMod(false), { signal });
  document.addEventListener("visibilitychange", () => setMod(false), { signal });

  const onMessage = (e: MessageEvent) => {
    const frame = c.frame();
    if (e.source != frame.contentWindow || e.origin != c.origin) return;
    const m = decodeFromPage(e.data);
    if (!m) return;
    // A page in the frame (again: it loaded again, or went to another page): the editor in it, if in the editor.
    if (m.type == "erga-hello") {
      if (!roomPortByNav) roomPortSent = false;
      roomPortByNav = false;
      opens = [];
      c.onKeys(false);
      c.onLoad();
      // (A frame with the focus: the page that came in it has it, for its editor: client/inline/viewer-frames.ts.)
      if (active()) say();
      if (out) post({ type: "erga-out" });
      return;
    }
    if (m.type == "erga-problem") {
      c.onProblem(m.problem, m.base);
      return;
    }
    if (m.type == "erga-steps") {
      c.onSteps(m.on);
      return;
    }
    if (m.type == "erga-keep-page") {
      c.onKeepPage?.(m.id, m.path, m.text);
      return;
    }
    // The page as the frame got it, for its editor: from the text before an edit that the room has (page-runtime/room/served.ts).
    if (m.type == "erga-served") {
      post({ type: "erga-served-text", id: m.id, text: window.ergaFrames?.served?.(m.path) ?? null });
      return;
    }
    // The page that came says which of the document's pages it is (before its hello; nav.ts has already updated
    // meta[name="erga-page"]). Sync the editor's current page while editing; out of the editor, rejoin standby if here.
    if (m.type == "erga-nav") {
      roomPortSent = false;
      roomPortByNav = false;
      if (c.onNav(m.path)) reloads = stepReload(reloads, { type: "reset" }).state;
      if (c.told().mode == "standby") {
        say();
        roomPortByNav = roomPortSent;
      }
      return;
    }
    // (Also from an editor that stops, out of the editor: its edits no longer count for the mark.)
    if (m.type == "erga-save") {
      c.onSave(m.at as At);
      return;
    }
    if (!active()) return;
    switch (m.type) {
      // The page's editor asks for the page made again from its files (page-runtime/room/frame.ts, reloadNow): with its view kept,
      // bounded by reload-state.ts so no mismatch can reload the frame forever.
      // (A reload for a new version of its files, "render", is no retry: reload-state.ts counts those apart.)
      case "erga-reload":
        reloadDo({ type: "reload", now: Date.now(), news: m.reason == "render" }, m.reason);
        return;
      case "erga-key":
        c.onKey(m.keys);
        return;
      case "erga-press":
        c.onPress();
        return;
      case "erga-alert": {
        const event = readMessage(m.raw, PAGE_KEY);
        if (event) c.onAlert(event);
        return;
      }
      case "erga-upload":
        c.onUpload(m.files, m.point);
        return;
      case "erga-uploads-ask":
        c.onUploadsAsk();
        return;
      case "erga-upload-act":
        c.onUploadAct(m.path, m.action);
        return;
      case "erga-pointer": {
        if (m.tap) return;
        const r = frame.getBoundingClientRect(),
          zoom = window.ergaFrames.scale();
        c.onPointer(r.left + m.x * zoom, r.top + m.y * zoom);
        return;
      }
      // A key or an edit with no key (dictation) holds a release's reload of the tab (client/live/live.ts): the shell
      // can't hear the frame's keys. (The dictation fix: client.shell.page-frame-boundary holds this line.)
      case "erga-activity": {
        const does = activityDoes(m.kind);
        if (does.holds) live((l) => l.activity());
        if (does.holds) reloads = stepReload(reloads, { type: "activity" }).state;
        if (does.chrome) c.onActivity(does.chrome);
        if (m.keys) c.onPressed(m.keys);
        return;
      }
      case "erga-context":
        c.onContext(m.path, m.context);
        return;
      case "erga-typed":
        c.onPressed({ text: m.text });
        return;
      case "erga-open":
        c.onOpen(m.path);
        return;
      case "erga-opens":
        opens = m.ends;
        return;
      case "erga-keys":
        c.onKeys(m.on);
        return;
    }
  };
  window.addEventListener("message", onMessage, { signal });

  return {
    /**
     * Tells the page what it was told last, as it changed. Edit: the page in the frame loads the editor
     * (page-runtime/reader/reader.ts) and receives a MessagePort relaying Yjs sync over the shell's socket. Standby:
     * the editor in the page stops (the page stays as it is, and the editor keeps its state and its replica), or loads
     * and joins the room ahead. View: it leaves the room too.
     */
    say,
    /**
     * Another of the document's pages, in place of this one (the viewer went to it without a reload): the frame goes to
     * it (its address under the document's files, in place of this one's: no new entry in the tab's history), whose
     * editor starts afresh there.
     */
    load(path: string) {
      reloads = stepReload(reloads, { type: "reset" }).state;
      c.frame().contentWindow?.location.replace(c.files + path.split("/").map(encodeURIComponent).join("/"));
    },
    focus() {
      c.frame().focus();
    },
    signedOut() {
      out = true;
      post({ type: "erga-out" });
    },
    /** The alerts take `px` of the window's bottom: the editor in the page keeps its own notes over them. */
    setNotes(px: number) {
      if (px == notes) return;
      notes = px;
      if (active()) post({ type: "erga-notes", notes });
    },
    /** The agent's button takes `left` or `right` px of a bottom corner: the editor's row of tools on a phone keeps clear. */
    setCorners(left: number, right: number) {
      if (left == corners[0] && right == corners[1]) return;
      corners = [left, right];
      if (active()) post({ type: "erga-corners", corners });
    },
    /** A button of one of the page's alerts (or that the person closed it), to the editor in the page; false: not the page's. */
    act(key: string, action: string, row?: string): boolean {
      if (!key.startsWith(PAGE_KEY)) return false;
      post({ type: "erga-alert-act", key: key.slice(PAGE_KEY.length), action, ...(row ? { row } : {}) } satisfies AlertAct);
      return true;
    },
    /**
     * The files on their way from this tab, for their elements on the page (`file`: its bytes, the first time), and
     * those that arrived since it was told last.
     */
    uploads(files: (PageFile & { file?: File })[], landed: string[]) {
      if (active()) post({ type: "erga-uploads", files, landed });
    },
    /** The files on their way from anyone, as the room says (the page's own socket doesn't hear it). */
    uploadsOf(files: Record<string, Pending>) {
      if (active()) post({ type: "erga-uploads-of", files });
    },
    /**
     * The file tree's click on the document's file `path`, while `page` is in the frame with its editor: the way to
     * open the file there, when the page said that it opens such files of its own folder; else null.
     */
    takes(page: string, path: string): (() => void) | null {
      return active() && claims(page, opens, path) ? () => post({ type: "erga-open-file", path }) : null;
    },
    /** Asks the page editor to remove a cancelled upload's element from the document's HTML files. */
    removeUpload(path: string) {
      post({ type: "erga-upload-remove", path });
    },
    /** Removes the frame's global window and document listeners. */
    dispose() {
      ac.abort();
      c.onKeys(false);
    },
  };
}

export type PageFrame = ReturnType<typeof mountPageFrame>;
