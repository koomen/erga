// The page editor's shell: the controls around the document's page while editing, and its one word to the editor in
// the page (edit, standby, or view: page-frame.ts). The editor is the page's own (page-runtime/room/frame.ts): it
// relays Yjs sync and awareness over a MessagePort handed to it by the shell's socket (?events=1&shell=1&relay=1&comments=1).
// The shell also hears who's here (presence), the pages and the name, and your agent's events (your agent runs in its
// own object; its conversation is yours alone, and its edits arrive through the room like anyone's).
//
// This file loads the document and wires the shell's parts (client/shell/), which share one object (shell.ts).

import { ShellRoom, type EarlySocket, type SocketEvent } from "./shell-room";
import { watchUnsaved } from "../../shared/browser/unsaved";
import { mountPageFrame } from "./page-frame";
import { describeProblem, ergaFileMissed } from "./problems";
import { mountProblemHold } from "./problem-hold";
import { normalizePageProblem } from "../../shared/browser/page-problems";
import { colorFor, type Author } from "../../shared/author";
import { importMissed, live } from "../live/client";
import { decodeFromPage } from "../../contracts/page/messages";
import { restoredFor } from "../live/restore";
import { fastClick } from "../common/fast-click";
import { commentHandle, asUser } from "../common/tools";
import { encodeStart, wholeStart } from "../../contracts/room/socket";
import { mountLayout } from "../agent/layout";
import { BASE, $, type Shell } from "./shell";
import { mountEditor } from "./editor";
import { type EditorKept, keepEditor } from "./kept";
import { mountNaming } from "./naming";
import { mountPages } from "./pages";
import { appShortcut, hearShortcuts } from "./shortcuts";
import { mountRoom } from "./room";
import { mountPeople } from "./people";
import { barEdge } from "../common/quick";
import { mountChrome } from "./chrome";
import { mountSharing } from "./sharing";
import { mountToast } from "./toast";
import { mountAlerts } from "./alerts";
import { mountSaveMark, type At } from "../../shared/browser/save-mark";
import { mountUploads } from "./uploads";
import { ms } from "../../shared/browser/timescale";
import { mountPageRequests } from "./page-requests";
import { awaitHello } from "./opening";
import { feedbackContext, keyPressed, messageContext } from "./agent-context";
import { keepOffline, keepParentFetchPage, rememberOrigin } from "../../shared/browser/offline";
import { watchStalls } from "../../shared/browser/stalls";

watchStalls("shell", () => {
  const log = document.getElementById("agent-log");
  return log
    ? `the agent's log: ${log.children.length} rows, ${log.getElementsByTagName("*").length} elements, ${log.scrollHeight} px tall, ${log.clientWidth} px wide`
    : "";
});

declare global {
  interface Window {
    ergaPage?: unknown;
    ergaShell?: { ready(): void; ended(): void };
    /** The shell's socket, opened as the page parsed (client/inline/viewer-editing-head.ts, ergaConnect). */
    ergaSocket?: EarlySocket;
    /** The editor's start's first answer, asked for as the page parsed (the same script): the hello and the room's state, or its first part. */
    ergaStart?: Promise<ArrayBuffer | null>;
  }
}
/** What the save mark's card says of edits that the server does not have (shared/browser/unsaved.ts). */
const NOT_SAVED = {
  title: "Edits not saved yet",
  detail:
    "Erga can't reach the server. Your edits are safe in this browser: Erga tries again by itself, and saves them when the connection is back.",
};
/** And of a new title (the shell's own edit of the room: naming.ts). */
const TITLE_NOT_SAVED = {
  title: "Title not saved yet",
  detail:
    "Erga can't reach the server. The new title is safe in this browser: Erga tries again by itself, and saves it when the connection is back.",
};

(async () => {
  // The start, step by step, as performance marks (erga:main, erga:hello, erga:synced, erga:frame-asked; the frame's
  // erga:frame-js, erga:init, erga:rendered): DevTools' Performance panel and a script can read where the time went.
  performance.mark("erga:main");

  /** The parts of the shell, and what they share: filled in below, as each is ready. */
  const shell = {
    docSettings: null,
    docName: null,
  } as Partial<Shell> as Shell;
  /** Editing (shell.editor: once it's mounted). */
  const editing = () => shell.editor.state.editing;

  // ---------------------------------------------------------------- load

  // Who this tab is: whoever's signed in. In local development a tab can be
  // someone else, ?user=Ada (only the dev server honours it), so every
  // request it makes says so. Tabs that are the same person share an agent
  // and its conversation.
  const as = asUser("");
  // What this page kept of itself before it reloaded for a new release, if it did.
  const back = restoredFor<EditorKept>("editor");

  // The shell's lightweight JSON-only socket (shell-room.ts), open since the page began (viewer-editing-head.ts):
  // hello, this person's events, and JSON presence. Presence, connection news and events before the shell is set up are
  // picked up once it is (`started`).
  let started = false;
  const pending: SocketEvent[] = [];
  const early = window.ergaSocket;
  window.ergaSocket = undefined;
  // The start's first answer, asked for as the page parsed, and the rest of a large document's (POST /api/start).
  const start = window.ergaStart?.then((first) =>
    first
      ? wholeStart(new Uint8Array(first), async (next) => {
          // (For the page the start was for: viewer-editing-head.ts.)
          const page = document.querySelector<HTMLMetaElement>('meta[name="erga-page"]')?.content;
          const at = asUser("/api/start" + (page ? "?page=" + encodeURIComponent(page) : ""));
          const r = await fetch(BASE + at, { method: "POST", body: next as Uint8Array<ArrayBuffer> });
          if (!r.ok) throw new Error(`the start's next answer: ${r.status}`);
          return new Uint8Array(await r.arrayBuffer());
        }).then(
          ({ hello, parts }) => encodeStart(hello, ...parts).buffer,
          () => null
        )
      : null
  );
  window.ergaStart = undefined;
  // Checked only if the socket is refused: whether the host says there's no such document (404).
  const checkMissing = () =>
    fetch(`${BASE}/api/doc${as}`).then(
      (r) => r.status == 404,
      () => false
    );
  const socket = new ShellRoom({
    url: () =>
      `${location.protocol == "https:" ? "wss:" : "ws:"}//${location.host}${asUser(`${BASE}/api/room?events=1&shell=1&relay=1&comments=1`)}`,
    early,
    start,
    // (Kept in this browser, as this person: the shell opens from its cached hello with no connection.)
    keep: `${BASE}${as}`,
    onEvent: (msg) => {
      if (started) shell.room.socketEvent(msg);
      else pending.push(msg);
    },
    onPresence: () => {
      if (started) shell.people.presenceChanged();
    },
    onStatus: (status) => {
      if (started) shell.room.connectionChanged(status);
      // (Flush any offline title rename once the room reconnects.)
      if (started && status == "up") void shell.naming.flushTitle();
    },
  });
  // However long the room takes (opening.ts): a slow document isn't a missing one.
  const first = await awaitHello(socket.hello, checkMissing);
  if (!first) return;
  shell.info = first.info;
  shell.treeEntries = first.tree.entries;
  shell.latestContext = null;
  performance.mark("erga:hello");
  // This page, its files, and the cached hello, kept in this browser for a reload with no connection (shared/browser/offline.ts).
  void keepOffline(location.href);
  socket.persist();

  const pages = mountPages(shell);
  Object.defineProperty(shell, "pagePath", { get: () => pages.path });

  // The host attributes your edits and your agent to who you are, so the tab takes that.
  const info = shell.info;
  const me: Author = {
    user: info.userId,
    name: info.user,
    color: colorFor(info.userId),
    kind: "person",
    ...(info.avatar ? { avatar: info.avatar } : {}),
  };
  // Your documents to go back to, as whoever this tab is.
  ($("btn-documents") as HTMLAnchorElement).href = `/documents${as}`;
  // Keep Settings and Share out of reach until both the resize and the fade finish. On a quick
  // reversal, cancelling the first transition can start another one, even after the bar is full size.
  const editGroup = $("edit-group"),
    body = document.body;
  const syncGroup = () => {
    const open = body.matches(".erga-editing.erga-editor-ready:not(.erga-closing)");
    // With reduced motion or on a restored page there is no transition to wait for.
    const settled = open && !editGroup.getAnimations().length;
    editGroup.inert = !settled;
    editGroup.classList.toggle("settled", settled);
  };
  for (const type of ["transitionend", "transitioncancel"] as const)
    editGroup.addEventListener(type, (e) => {
      if (e.target == editGroup) syncGroup();
    });
  new MutationObserver(syncGroup).observe(body, { attributes: true, attributeFilter: ["class"] });
  syncGroup();
  // The title in the breadcrumbs takes the room left of the controls (client/common/quick.ts: the bar's room).
  let navRaf = 0;
  const navRoom = () => {
    if (navRaf) return;
    navRaf = requestAnimationFrame(() => {
      navRaf = 0;
      const title = $("doc-title"),
        top = document.querySelector<HTMLElement>(".chrome-top");
      if (!top || title.hidden) return;
      title.style.setProperty("--room", `${Math.max(0, barEdge(top, $("people")) - title.getBoundingClientRect().left - 8)}px`);
    });
  };
  const phone = matchMedia("(max-width: 759.98px)");
  phone.addEventListener("change", navRoom);
  new ResizeObserver(navRoom).observe(document.querySelector(".chrome-top")!);
  new ResizeObserver(navRoom).observe($("people"));
  new ResizeObserver(navRoom).observe($("nav-documents"));
  addEventListener("resize", navRoom);
  $("nav-documents").addEventListener("transitionend", navRoom);
  /** The host's endpoints, as this person. */
  const api = (path: string) => `${BASE}${path}${as}`;

  if (!info.docName) document.title = document.documentElement.dataset.pageTitle || shell.pagePath;

  const tab = Math.random().toString(36).slice(2, 10);
  Object.assign(shell, {
    socket,
    me,
    as,
    api,
    docId: BASE.replace(/^\/d\//, ""),
    addressOf: pages.addressOf,
    goTo: pages.goTo,
    openPage: pages.openPage,
    swapPage: pages.swapPage,
  });
  // (Asked each time: a load of the page again puts a new frame in its place, client/inline/viewer-frames.ts.)
  Object.defineProperty(shell, "frame", { get: () => window.ergaFrames.frame });
  // Editing, as the viewer says (client/viewer/edit-boot.ts: it tells setEditing from now on), and full screen.
  shell.editor = mountEditor(
    shell,
    document.body.classList.contains("erga-editing"),
    document.documentElement.classList.contains("erga-full")
  );
  shell.naming = mountNaming(shell);
  shell.room = mountRoom(shell);
  shell.people = mountPeople(shell);
  shell.chrome = mountChrome(shell);
  shell.sharing = mountSharing(shell);
  shell.toast = mountToast();
  shell.alerts = mountAlerts(shell);
  shell.problemHold = mountProblemHold((alert) => shell.alerts.raise(alert));
  // The save mark: each copy says how far its edits are (shared/browser/unsaved.ts), under a key of its own.
  // The mark is the gray check only when the server has them all.
  shell.save = mountSaveMark($("save-state"));
  const edits =
    (key: string, why = NOT_SAVED) =>
    (at: At) =>
      shell.save.set(key, at, why);
  // Pending title renames (naming.ts): while the server doesn't have one, the mark says so in words of its own.
  shell.unsaved = watchUnsaved(window, { flushed: () => shell.naming.flushTitle(), key: BASE, mark: edits("shell", TITLE_NOT_SAVED) });
  if (shell.naming.hasPending()) {
    shell.unsaved.edit();
    if (socket.connected) void shell.naming.flushTitle();
  }
  shell.uploads = mountUploads(shell);
  // Signed out (client/live/live.ts): the room's sockets, this one and the page's own, try no more.
  live((l) =>
    l.signedOut(() => {
      socket.signedOut();
      shell.naming.signedOut();
      page.signedOut();
    })
  );

  // ---------------------------------------------------------------- the page editor

  // The page editor runs in the page, in the frame, on the document's own origin: under the address the app gave
  // this page (with the token that opens the document's files there).
  const pagesUrl = document.querySelector<HTMLMetaElement>('meta[name="erga-pages"]')?.content ?? "";
  const pagesOrigin = new URL(pagesUrl, location.href).origin;
  const page = (shell.page = mountPageFrame({
    frame: () => window.ergaFrames.frame,
    origin: pagesOrigin,
    files: pagesUrl,
    told: () => shell.editor.state.told,
    edit: () => ({
      doc: `${location.origin}${BASE}`,
      me,
      path: shell.pagePath,
      handle: commentHandle(),
      tab,
    }),
    onRoomPort: (port: MessagePort) => socket.attachRoomPort(port),
    onKeepPage: (id: number, path: string, text: string) => {
      void keepParentFetchPage(shell.docId, path, text, as).finally(() => {
        window.ergaFrames.send({ type: "erga-keep-page-done", id });
      });
    },
    here: () => (document.querySelector<HTMLMetaElement>('meta[name="erga-page"]')?.content || shell.info.path) == shell.pagePath,
    onKey: (keys) => {
      appShortcut(shell, keys, true);
    },
    // The page's own problem, as an alert: once in a view of the page, until someone asks the agent to fix it (if it's
    // still broken after, it says so again). Also reports runtime problems to the host for agent attribution, and
    // holds back transient popups right after an agent's save (problem-hold.ts).
    onProblem: (raw, base) => {
      const show = () => {
        const p = describeProblem(raw, base, pagesOrigin);
        const ownPrefix = new URL(".", import.meta.url).href;
        // (A problem that the page says itself, in a file that it typesets, has no words here: the document hears it.)
        const norm = p || raw.kind == "source" ? normalizePageProblem(raw, base, pagesUrl, shell.pagePath, ownPrefix) : null;
        if (norm) socket.sendProblem(norm);
        if (!p) return;
        const paths = [norm?.path, shell.pagePath].filter((x): x is string => !!x);
        const say = () => shell.problemHold.enqueue(p.key, paths, { ...p, kind: "error", source: "page", once: true, life: "page" });
        // A file of the document that the page couldn't load may be on its way (an upload): then it is no problem. One
        // the document doesn't have at all may be an upload whose element came before its record: a moment tells.
        const files = new URL(pagesUrl, location.href);
        const url = raw.kind == "resource" && URL.canParse(raw.url, pagesOrigin + base) ? new URL(raw.url, pagesOrigin + base) : null;
        if (!url || url.origin != files.origin || !url.pathname.startsWith(files.pathname)) return say();
        const path = decodeURIComponent(url.pathname.slice(files.pathname.length));
        const comes = shell.uploads.awaits(path);
        if (comes == "no") say();
        else if (comes == "maybe") window.setTimeout(() => shell.uploads.awaits(path) == "maybe" && say(), ms(3000));
      };
      if (!ergaFileMissed(raw, base, pagesOrigin)) show();
    },
    onSave: edits("page"),
    onAlert: (event) => shell.alerts.fromPage(event),
    onUpload: (files, point) => shell.uploads.add(files, point),
    onUploadAct: (path, action) => shell.uploads.act(path, action),
    onUploadsAsk: () => shell.uploads.asked(),
    onLoad: () => {
      shell.problemHold.clear();
      shell.alerts.loaded();
      // (The page's editor is new: it says its edits' state again.)
      shell.save.set("page", "saved");
      document.body.classList.remove("has-steps");
    },
    onSteps: (on) => document.body.classList.toggle("has-steps", on),
    onPointer: (x, y) => {
      shell.chrome.pointerMoved(new MouseEvent("mousemove", { clientX: x, clientY: y }));
      shell.save.left();
    },
    // A press on the page: as one anywhere else in the shell would.
    onPress: () => {
      // (Also a card that's waiting for what it shows, to open.)
      shell.chrome.closeCards();
      shell.people.stackPeople();
      shell.save.close();
    },
    onPressed: keyPressed,
    onContext: (path, context) => {
      shell.latestContext = { path, context };
    },
    onActivity: (chrome) => (chrome == "key" ? shell.chrome.keyPressed() : shell.chrome.hideChrome()),
    onOpen: pages.openPage,
    // (client/styles/agent.css: no round agent button for that time.)
    onKeys: (on) => document.documentElement.classList.toggle("erga-page-keys", on),
    onNav: pages.went,
    onReloadLoop: () =>
      shell.alerts.raise(
        {
          key: "reload-loop",
          kind: "error",
          source: "editor",
          life: "page",
          title: "This page stopped reloading",
          detail: "The editor kept asking to reload this page, so Erga kept it as it is. Reload the tab to try again.",
          actions: [{ id: "reload", label: "Reload tab", primary: true }],
        },
        (action) => {
          if (action == "reload") location.reload();
        }
      ),
  }));
  // The comment box, over the page, while it is in the editor: the page's comments ask for it. Its script loads at
  // their first ask, so it isn't among the scripts before the editor takes typing (tests/e2e/shell/release.e2e.ts),
  // and it hears the frame's messages from that ask on.
  const heard: MessageEvent[] = [];
  const ask = (e: MessageEvent) => {
    if (!ergaFrames.from(e)) return;
    const t = decodeFromPage(e.data)?.type;
    if (!heard.length && t != "erga-comment-box" && t != "erga-comment-op") return;
    if (heard.push(e) > 1) return;
    void import("../common/comment-box").then(
      ({ mountCommentBox }) => {
        removeEventListener("message", ask);
        mountCommentBox(
          shell.docId,
          () => shell.pagePath,
          () => editing(),
          heard
        );
      },
      (err) => {
        // (A new release: the page asks the server, and reloads: live.ts. Else the next ask loads it again.)
        heard.length = 0;
        importMissed("the comment box's script didn't load", err);
      }
    );
  };
  addEventListener("message", ask);
  rememberOrigin(pagesOrigin);
  const coarse = () => matchMedia("(pointer: coarse)").matches;
  // The page's editor starts, if it should (client/shell/editor.ts).
  shell.editor.send({ type: "sync" });
  if (editing() && !coarse()) {
    // The page has the focus, for its editor (nothing else in the tab has it yet).
    if (!document.activeElement || document.activeElement == document.body) page.focus();
  }
  performance.mark("erga:frame-asked");
  // A file dropped on the shell around the page (not the agent's panel, which takes it) never opens in its place.
  for (const type of ["dragover", "drop"] as const)
    window.addEventListener(type, (e) => {
      if (!e.defaultPrevented && e.dataTransfer?.types.includes("Files")) {
        e.preventDefault();
        e.dataTransfer.dropEffect = "none";
      }
    });

  // ---------------------------------------------------------------- zoom

  // The document's zoom is the viewer's (client/viewer/zoom.ts), viewing and editing alike: a key's change of the
  // level shows in the toast.
  addEventListener("erga-zoom-level", (e) =>
    shell.toast.flash(`Zoom ${Math.round((e as CustomEvent<{ level: number }>).detail.level * 100)}%`)
  );

  shell.requests = mountPageRequests(shell);
  // Your agent (server/pages/agent.ts: the page has it, viewing and editing) sits around the page where its own script
  // puts it (client/agent/layout.ts; mounted here too, for a page without that script): the editor hears of its corners.
  mountLayout($("agent"), true).corners(page.setCorners);

  // ---------------------------------------------------------------- wiring

  hearShortcuts(shell);

  // Full screen (client/viewer/full.ts) is for showing the page, not editing it: the editor in it stops, so the
  // page's own keys work (a deck's arrows); it starts again after.
  addEventListener("erga-full", (e) => shell.editor.send({ type: "full", on: (e as CustomEvent<{ on: boolean }>).detail.on }));

  for (const b of document.querySelectorAll(".chrome button")) b.addEventListener("mousedown", (e) => e.preventDefault());
  // The controls act as the press starts (client/common/fast-click.ts): the top bar's, the title, the agent's open and
  // close. The agent's undo and reset keep their click. (The account corner's button, in the same bar, has its own:
  // client/inline/account-menu.ts. Two would click it twice on one press, and its menu would open and close.)
  fastClick(document, `.chrome-top button:not(.erga-account-btn,.erga-grip), #doc-title, #agent-fab, #agent-close`);
  document.addEventListener("mousedown", (e) => {
    const at = e.target as Node;
    if (!$("sharing").hidden && !$("sharing").contains(at) && !$("btn-share").contains(at)) shell.sharing.toggleSharing(false);
    if (!$("account").hidden && !$("account").contains(at) && !shell.people.accountBtn?.contains(at)) shell.people.toggleAccount(false);
  });

  // Out of the editor and back in, without leaving the page: the
  // controls go out of sight, with anything open among them, and come back as they were. Your agent stays as it is:
  // it's the page's, viewing and editing alike (server/pages/agent.ts).
  function setEditing(on: boolean) {
    // The editor in the page starts or stops (on the way out the page stays as it was).
    shell.editor.send({ type: "editing", on });
    if (on) {
      if (!coarse()) page.focus();
      return;
    }
    shell.chrome.closeCards();
    shell.chrome.showChrome();
  }
  if (!editing()) setEditing(false);

  keepEditor(shell, back);

  pages.start();
  started = true;
  shell.people.presenceChanged();
  shell.room.connectionChanged(socket.status);
  // What came on the socket while the shell was being set up (its hello, the agent's state), in order.
  for (const m of pending.splice(0)) shell.room.socketEvent(m);
  window.ergaPage = {
    page,
    room: shell.room,
    socket,
    agentContext: () => messageContext(shell),
    feedbackContext: () => feedbackContext(shell),
    setEditing,
    get pagePath() {
      return shell.pagePath;
    },
  };
  window.ergaShell?.ready();
})();
