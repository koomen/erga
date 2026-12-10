// Erga Oracle for Client Shell Main Boot & Wiring:
//   - client/shell/main.ts
// Imported by dev/oracles/client/client-editor-socket.oracle.test.ts.

import { resolve } from "node:path";
import { Arbitrary, Schema } from "effect";
import type { Hello } from "../../../contracts/http/document.ts";
import { isMac } from "../../../shared/browser/app-keys.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { BASE_NOW, type El, el, flush, makeSaveStateEl, makeStubGlobals, mountEnv } from "./admin-dom-harness.ts";
import { withShellUiLock } from "./shell-ui-and-alerts.ts";

let preloadedPagesMods = false;
async function preloadPagesMods(): Promise<void> {
  if (preloadedPagesMods) return;
  preloadedPagesMods = true;
  await Promise.all([import("../../../client/pages/pages-tree.ts"), import("../../../client/pages/settings.ts")]);
}

const MainCaseSchema = Schema.Struct({
  editing: Schema.Boolean,
  helloOk: Schema.Boolean,
});
type MainHistory = typeof MainCaseSchema.Type;

let mainRunSeq = 0;
let loadedBareMain = false;

function buildMainDom(doc: ReturnType<typeof mountEnv>["doc"], body: El, head: El, editing: boolean) {
  const addMeta = (name: string, content: string) => {
    const m = doc.createElement("meta");
    m.setAttribute("name", name);
    m.setAttribute("content", content);
    head.append(m);
    return m;
  };
  addMeta("erga-page", "index.html");
  addMeta("erga-address", "/ada/doc");
  addMeta("erga-pages", "https://pages.example.com/d/doc-1/files/");
  addMeta("erga-title", "My Doc");
  addMeta("erga-share", "1");
  addMeta("erga-account", JSON.stringify({ docs: "/documents", settings: "/settings", feedback: "/feedback", signOut: "/logout" }));

  if (editing) body.classList.add("erga-editing", "erga-editor-ready");

  const titleText = el("span", { id: "doc-title-text" });
  const titleBtn = el("button", { id: "doc-title", hidden: true }, [titleText]);
  const navBack = el("a", { id: "nav-back", className: "nav-back", hidden: true });
  const navBrand = el("a", { id: "nav-brand" });
  const navDocs = el("div", { id: "nav-documents" }, [navBrand, navBack, titleBtn]);

  const btnDocs = el("a", { id: "btn-documents" });
  const btnEdit = el("a", { id: "btn-edit" });
  const btnShare = el("button", { id: "btn-share" });
  const btnSettings = el("button", { id: "btn-settings" });
  const editGroup = el("div", { id: "edit-group" }, [btnShare, btnSettings]);
  const saveState = makeSaveStateEl();
  const peopleEl = el("div", { id: "people" });
  const meSlot = el("div", { id: "me" });
  const chromeTop = el("div", { className: "chrome-top chrome" }, [btnDocs, saveState, editGroup, btnEdit, peopleEl, meSlot]);

  const namingCard = el("div", { id: "naming", hidden: true }, [
    el("form", { id: "naming-form" }, [
      el("span", { id: "naming-prefix" }),
      el("input", { id: "naming-title" }),
      el("input", { id: "naming-slug" }),
      el("p", { id: "naming-status" }),
      el("button", { id: "naming-cancel", type: "button" }),
    ]),
  ]);
  const pagesCard = el("div", { id: "pages", hidden: true }, [el("div", { id: "pages-tree" })]);
  const sharingAnyone = el("select", { id: "sharing-anyone" });
  const sharingCard = el("div", { id: "sharing", hidden: true }, [
    el("div", { className: "sharing-anyone" }, [sharingAnyone]),
    el("div", { id: "sharing-list" }),
    el("form", { id: "sharing-add" }, [el("input", { name: "user" })]),
    el("p", { id: "sharing-status" }),
    el("button", { id: "sharing-copy", type: "button" }),
  ]);
  const accountCard = el("div", { id: "account", hidden: true }, [
    el("div", { id: "account-name" }),
    el("div", { id: "account-login" }),
    el("button", { id: "account-go" }),
    el("a", { id: "account-documents" }),
    el("a", { id: "account-settings" }),
    el("a", { id: "account-admin" }),
    el("a", { id: "account-feedback" }),
    el("a", { id: "account-out" }),
  ]);
  const agentEl = el("div", { id: "agent" }, [el("div", { className: "agent-head" })]);
  const toastEl = el("div", { id: "toast" });
  const welcomeEl = el("div", { id: "welcome", hidden: true });
  const alertsEl = el("div", { id: "alerts" });
  alertsEl.rect = { top: 600, left: 20, right: 420, bottom: 750, width: 400, height: 150 };

  body.append(navDocs, chromeTop, namingCard, pagesCard, sharingCard, accountCard, agentEl, toastEl, welcomeEl, alertsEl);
  return {
    titleBtn,
    navBack,
    btnDocs,
    navBrand,
    editGroup,
    namingCard,
    pagesCard,
    sharingCard,
    accountCard,
    toastEl,
    welcomeEl,
    alertsEl,
  };
}

class FakeEarlySocket {
  static OPEN = 1;
  readyState = 1;
  early: (string | ArrayBuffer)[];
  sent: unknown[] = [];
  closed = false;
  onopen?: () => void;
  onmessage?: (e: { data: string | ArrayBuffer }) => void;
  onclose?: (e: { code: number; reason?: string }) => void;
  onerror?: () => void;
  constructor(early: (string | ArrayBuffer)[] = []) {
    this.early = early;
  }
  send(data: unknown) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
    this.readyState = 3;
  }
}

defineOracle({
  id: "client.shell.main-boot-and-wiring",
  owns: ["client/shell/main.ts"],
  law: {
    id: "client-shell-main-boot-and-wiring-safety",
    statement:
      "main.ts aborts cleanly without mounting ergaPage when awaitHello returns null; on hello it mounts all shell subsystems, enforces openPage() path-traversal rejection while swapping known pages in place during editing, updates pagePath/history/ergaShowPage/alerts on swapPage and popstate, routes app shortcuts (⌘K quick search, ⌘S connected vs offline toast, ⌘J fromPage agent toggle, Escape closing priority respecting modal dialogs and active inputs), handles erga-zoom-level/erga-full/Files dragover guards, wires upload-aware onProblem suppression, sets up live release reload hooks (keep editor/shell, hold while files reading, flush pending title, signedOut propagation), and exposes window.ergaPage + calls ergaShell.ready().",
    authority: "client/shell/main.ts",
  },
  arbitrary: Arbitrary.schema(MainCaseSchema),
  histories: {
    fixedSeeds: [5103, 5104],
    runs: 6,
    fixed: [
      {
        name: "main-editing-hello-ok",
        enters: ["main:boot-editing", "main:nav-shortcuts", "main:live-wiring"],
        history: { editing: true, helloOk: true },
      },
      {
        name: "main-viewing-hello-ok",
        enters: ["main:boot-viewing"],
        history: { editing: false, helloOk: true },
      },
      {
        name: "main-hello-refused",
        enters: ["main:hello-null"],
        history: { editing: true, helloOk: false },
      },
    ],
  },
  states: ["main:boot-editing", "main:nav-shortcuts", "main:live-wiring", "main:boot-viewing", "main:hello-null"],
  model: () => ({ failed: [] as string[] }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: MainHistory, observe) => {
        const failed = await withShellUiLock(async () => {
          const bad: string[] = [];
          const check = (name: string, cond: boolean) => {
            if (!cond) bad.push(name);
            return cond;
          };

          let checkMissingCalled = false;
          const env = mountEnv({
            pathname: "/ada/doc",
            search: h.editing ? "?edit" : "",
            fetch: async (url) => {
              const s = String(url);
              if (s.includes("/api/doc")) {
                checkMissingCalled = true;
                return new Response("", { status: 404 });
              }
              if (s.includes("/api/tools/ls")) {
                return Response.json({
                  ok: true,
                  result: {
                    entries: [
                      { path: "index.html", type: "page", title: "Home" },
                      { path: "about.html", type: "page", title: "About" },
                    ],
                    canEdit: true,
                  },
                });
              }
              return Response.json({ ok: true, result: { shares: [], publicSharing: true } });
            },
          });

          const extraStubs = makeStubGlobals(["ergaWithEdit", "ergaFrames", "HTMLIFrameElement"]);
          extraStubs.set("ergaWithEdit", (at: string, edit: boolean) => (edit ? `${at}?edit` : at));
          extraStubs.set("HTMLIFrameElement", class FakeIFrame {});

          try {
            await preloadPagesMods();
            const perfMarks: string[] = [];
            (env.win.performance as { mark: (n: string) => void }).mark = (n: string) => perfMarks.push(n);
            (globalThis.performance as unknown as { mark: (n: string) => void }).mark = (n: string) => perfMarks.push(n);
            const dom = buildMainDom(env.doc, env.body, env.head, h.editing);
            env.rootEl.classList.add("page-dark");
            env.rootEl.style.cssText = "--bg:#111";
            env.body.classList.add("agent-open");
            const postedToFrame: unknown[] = [];
            const frameReplaced: string[] = [];
            const fakeFrame = Object.assign(env.doc.createElement("iframe"), {
              contentWindow: {
                postMessage: (m: unknown) => postedToFrame.push(m),
                focus: () => {
                  fakeFrame.focus();
                },
                location: {
                  replace: (u: string) => frameReplaced.push(u),
                },
              },
            });
            const framesSent: unknown[] = [];
            const framesApi = {
              frame: fakeFrame,
              from: () => false,
              scale: () => 1,
              send: (m: unknown) => framesSent.push(m),
            };
            env.win.ergaFrames = framesApi;
            extraStubs.set("ergaFrames", framesApi);
            const shownPages: string[] = [];
            env.win.ergaShowPage = (p: string) => shownPages.push(p);
            let shellReadyCalls = 0;
            env.win.ergaShell = {
              ready: () => {
                shellReadyCalls++;
              },
            };
            let quickSearchCalls = 0;
            env.win.ergaQuickSearch = () => {
              quickSearchCalls++;
            };
            let agentOpen = false;
            env.win.ergaAgent = {
              open: () => agentOpen,
              show: (v: boolean) => {
                agentOpen = v;
              },
            };
            let restoredFiles: unknown[] = [];
            let filesReading = false;
            env.win.ergaAgentPanel = {
              off: null,
              ask: () => {},
              files: {
                get reading() {
                  return filesReading;
                },
                files: [{ name: "note.txt" }],
                restore: (fs: unknown[]) => {
                  restoredFiles = fs;
                },
              },
            };
            let settingsOpen = false;
            env.win.ergaSettings = {
              mount: () => ({
                isOpen: () => settingsOpen,
                toggle: (v?: boolean) => {
                  settingsOpen = typeof v == "boolean" ? v : !settingsOpen;
                },
                escape: () => false,
                event: () => {},
              }),
            };

            // Live hooks capture
            const liveKeepers = new Map<string, () => unknown>();
            const liveFlushes: Array<() => unknown> = [];
            const liveHolds: Array<() => string | null> = [];
            const liveSignedOuts: Array<() => void> = [];
            const liveChecks: string[] = [];
            let liveActivities = 0;
            env.win.ergaLive = {
              connection: () => {},
              signedOut: (fn: () => void) => liveSignedOuts.push(fn),
              flush: (fn: () => unknown) => liveFlushes.push(fn),
              hold: (fn: () => string | null) => liveHolds.push(fn),
              keep: (k: string, fn: () => unknown) => liveKeepers.set(k, fn),
              check: (why: string) => liveChecks.push(why),
              activity: () => {
                liveActivities++;
              },
            };

            if (h.editing && h.helloOk) {
              sessionStorage.setItem(
                "erga:live:restore",
                JSON.stringify({
                  url: "/ada/doc?edit",
                  at: BASE_NOW,
                  keep: {
                    editor: { path: "index.html", pages: true, settings: true, files: [{ name: "kept.txt" }] },
                  },
                })
              );
            }

            const hello: Hello = {
              type: "hello",
              epoch: "ep-1",
              info: {
                docName: { id: "doc-1", title: "My Doc", slug: "doc", address: "/ada/doc", titleSet: true, slugSet: true },
                userId: "ada",
                user: "Ada",
                path: "index.html",
                maxFileMb: 10,
              } as Hello["info"],
              tree: {
                entries: [
                  { path: "index.html", type: "page", title: "Home" },
                  { path: "about.html", type: "page", title: "About" },
                ],
                canEdit: true,
                moved: [],
                pages: 2,
              },
            };

            const earlyWs = new FakeEarlySocket(h.helloOk ? [JSON.stringify(hello)] : []);
            env.win.ergaSocket = earlyWs;

            const mainPath = "../../../client/shell/main.ts";
            (globalThis as Record<string, unknown>).__ergaRestoreMemoUsed = true;
            // Trap: client/live/restore.ts keeps one memo for the process, and the first reader fixes it (person-agent.ts
            // reads it at its import, in the same batch). Out of Bun's module cache, it loads again with main.ts: this
            // run's main.ts reads this run's sessionStorage.
            delete require.cache[resolve(import.meta.dir, "../../../client/live/restore.ts")];
            if (!loadedBareMain) {
              loadedBareMain = true;
              await import(mainPath);
            } else {
              await import(`${mainPath}?run=${++mainRunSeq}`);
            }

            if (!h.helloOk) {
              // Close early socket with 4404 so ShellRoom rejects hello -> checkMissing returns true (404) -> main returns early!
              earlyWs.onclose?.({ code: 4404, reason: "gone" });
              await flush(40);
              const nullOk =
                check("checkMissingCalled", checkMissingCalled) &&
                check("noErgaPage", env.win.ergaPage === undefined) &&
                check("welcomeMissing", dom.welcomeEl.innerHTML.includes("Nothing to edit here."));
              if (nullOk) observe("reach", "main:hello-null");
              return bad;
            }

            await flush(40);

            const ergaPage = env.win.ergaPage as
              | {
                  page: { focus(): void };
                  room: { connected: boolean };
                  socket: { close(): void; connected: boolean };
                  agentContext(): string;
                  feedbackContext(): { file: string; page: string };
                  setEditing(on: boolean): void;
                  pagePath: string;
                }
              | undefined;

            const bootedOk =
              ergaPage != null &&
              ergaPage.pagePath == "index.html" &&
              shellReadyCalls >= 1 &&
              perfMarks.includes("erga:main") &&
              perfMarks.includes("erga:hello") &&
              perfMarks.includes("erga:frame-asked") &&
              dom.navBack.hidden === false &&
              dom.navBack.getAttribute("href") == "/documents" &&
              dom.btnDocs.getAttribute("href") == "/documents" &&
              dom.navBrand.getAttribute("href") == "/documents" &&
              ergaPage.agentContext().includes("index.html") &&
              ergaPage.feedbackContext().file == "index.html";

            if (!h.editing) {
              // Viewing mode: keep("shell") returns null, shortcuts are ignored, setEditing(true) enables editing!
              const shellKeptViewing = liveKeepers.get("shell")?.();
              const modKey = isMac ? { metaKey: true } : { ctrlKey: true };
              env.winEl.dispatch("keydown", { key: "k", ...modKey });
              const viewingBlockedShortcut = quickSearchCalls == 0;
              // Opening a page while viewing (via room open event) uses goTo without ?edit!
              earlyWs.onmessage?.({ data: JSON.stringify({ type: "open", path: "about.html" }) });
              const viewingOpenUrl = env.navCalls.find((c) => c.kind == "assign")?.url;
              ergaPage?.setEditing(true);
              ergaPage?.setEditing(false);
              // Trigger live signedOut cleanup
              for (const fn of liveSignedOuts) fn();
              const viewOk =
                check("bootedOk", bootedOk) &&
                check("shellKeptNullViewing", shellKeptViewing === null) &&
                check("viewingBlockedShortcut", viewingBlockedShortcut) &&
                check("viewingOpenNoEdit", viewingOpenUrl == "/ada/doc/about");
              if (viewOk) observe("reach", "main:boot-viewing");
              return bad;
            }

            // ============================================================ Editing mode checks
            const bootEditOk =
              check("bootedOk", bootedOk) &&
              check("frameFocusedOnEdit", fakeFrame.focused === true) &&
              check("backRestored", restoredFiles.length == 1);
            if (bootEditOk) observe("reach", "main:boot-editing");

            // Shortcuts: ⌘K -> ergaQuickSearch, ⌘S -> Saved toast, Escape closing order (account -> naming -> pages -> sharing -> hideChrome)!
            const modKey = isMac ? { metaKey: true, ctrlKey: false } : { metaKey: false, ctrlKey: true };
            env.winEl.dispatch("keydown", { key: "k", ...modKey, target: env.body });
            const cmdKOk = quickSearchCalls == 1;
            env.winEl.dispatch("keydown", { key: "s", ...modKey, target: env.body });
            const cmdSOk = dom.toastEl.textContent.includes("Saved:") || dom.toastEl.textContent.includes("Offline:");

            // Frame-originated messages (valid origin https://pages.example.com): key (⌘J toggles agent), zoom-level, erga-full, dragover Files guard!
            const fromFrame = (data: Record<string, unknown>) =>
              env.winEl.dispatch("message", {
                origin: "https://pages.example.com",
                source: fakeFrame.contentWindow as unknown as El,
                data,
              } as unknown as Record<string, unknown>);
            fromFrame({ type: "erga-key", keys: { key: "j", ...modKey, shiftKey: false, altKey: false } });
            const cmdJFromPageOk = Boolean(agentOpen);

            // Zoom toast & full-screen event & Files dragover guard
            env.winEl.dispatch("erga-zoom-level", { detail: { level: 1.25 } });
            const zoomToastOk = dom.toastEl.textContent == "Zoom 125%";
            env.winEl.dispatch("erga-full", { detail: { on: true } });
            env.winEl.dispatch("erga-full", { detail: { on: false } });
            const dragEv = env.winEl.dispatch("dragover", {
              dataTransfer: { types: ["Files"], setData() {}, dropEffect: "copy" },
            });
            const dragGuardOk = dragEv.defaultPrevented && dragEv.dataTransfer?.dropEffect == "none";

            // openPage path traversal security guard vs valid in-place swapPage & popstate!
            const navBeforeTraversal = env.navCalls.length;
            const shownBeforeTraversal = shownPages.length;
            fromFrame({ type: "erga-open", path: "../admin" });
            fromFrame({ type: "erga-open", path: "./secret" });
            fromFrame({ type: "erga-open", path: "" });
            await flush(20);
            const traversalBlocked = env.navCalls.length == navBeforeTraversal && shownPages.length == shownBeforeTraversal;

            // Valid page open -> swaps in place, updates ergaPage.pagePath, pushes history state, calls ergaShowPage!
            fromFrame({ type: "erga-open", path: "about.html" });
            await flush(30);
            const swappedInPlace =
              ergaPage?.pagePath == "about.html" &&
              shownPages.includes("about.html") &&
              env.historyCalls.some((c) => c.kind == "push" && (c.state as { ergaPage?: string })?.ergaPage == "about.html");

            // Folder path not in treeEntries -> goTo(addressOf("blog/")) with ?edit, deduped within 2000ms, then allowed after!
            const navBeforeFolder = env.navCalls.length;
            fromFrame({ type: "erga-open", path: "blog/" });
            fromFrame({ type: "erga-open", path: "blog/" }); // deduped!
            const folderNavOnce = env.navCalls.length == navBeforeFolder + 1 && env.navCalls.at(-1)?.url == "/ada/doc/blog?edit";
            await env.clock.advance(2100);
            fromFrame({ type: "erga-open", path: "blog/" }); // allowed after 2000ms!
            const folderNavAgain = env.navCalls.length == navBeforeFolder + 2;

            // Popstate back to index.html swaps back in place; unknown ergaPage triggers location.reload()!
            env.history.state = { ergaPage: "index.html" };
            env.winEl.dispatch("popstate");
            await flush(30);
            const popstateSwappedBack = ergaPage?.pagePath == "index.html";
            const reloadsBeforePop = env.reloadCalls.length;
            env.history.state = { ergaPage: "missing.html" };
            env.winEl.dispatch("popstate");
            const popstateUnknownReloaded = env.reloadCalls.length == reloadsBeforePop + 1;

            // Outside document mousedown closes open #sharing and #account!
            dom.sharingCard.hidden = false;
            dom.accountCard.hidden = false;
            env.body.bubble("mousedown");
            const mousedownClosedBoth = Boolean(dom.sharingCard.hidden) && Boolean(dom.accountCard.hidden);

            // Modal dialog blocks Escape from hiding chrome!
            const modalDlg = env.doc.createElement("dialog");
            env.body.append(modalDlg);
            modalDlg.showModal();
            const settingsRestored = Boolean(settingsOpen);
            settingsOpen = false;
            env.winEl.dispatch("keydown", { key: "Escape", target: env.body });
            const modalBlockedEsc = !env.body.classList.contains("chrome-hidden");
            modalDlg.close();
            modalDlg.remove();

            // Escape closes cards in priority order: account -> naming -> sharing -> hideChrome!
            dom.accountCard.hidden = false;
            env.winEl.dispatch("keydown", { key: "Escape", target: env.body });
            const escAccount = Boolean(dom.accountCard.hidden);
            dom.namingCard.hidden = false;
            env.winEl.dispatch("keydown", { key: "Escape", target: env.body });
            const escNaming = Boolean(dom.namingCard.hidden);
            dom.sharingCard.hidden = false;
            env.winEl.dispatch("keydown", { key: "Escape", target: env.body });
            const escSharing = Boolean(dom.sharingCard.hidden);
            env.winEl.dispatch("keydown", { key: "Escape", target: env.body });
            const escHidChrome = env.body.classList.contains("chrome-hidden");

            const navShortcutsOk =
              check("cmdKOk", cmdKOk) &&
              check("cmdSOk", cmdSOk) &&
              check("cmdJFromPageOk", cmdJFromPageOk) &&
              check("zoomToastOk", zoomToastOk) &&
              check("dragGuardOk", dragGuardOk) &&
              check("traversalBlocked", traversalBlocked) &&
              check("swappedInPlace", swappedInPlace) &&
              check("folderNav", folderNavOnce && folderNavAgain) &&
              check("popstateSwappedBack", popstateSwappedBack && popstateUnknownReloaded) &&
              check("mousedownClosedBoth", mousedownClosedBoth) &&
              check("escOrder", settingsRestored && modalBlockedEsc && escAccount && escNaming && escSharing && escHidChrome);
            if (navShortcutsOk) observe("reach", "main:nav-shortcuts");

            // Socket event after started updates title via shell.room.socketEvent!
            earlyWs.onmessage?.({
              data: JSON.stringify({
                type: "name",
                name: { id: "doc-1", title: "Live Renamed", slug: "doc", address: "/ada/doc", titleSet: true, slugSet: true },
              }),
            });
            const socketEventAfterStart = env.doc.getElementById("doc-title-text")?.textContent == "Live Renamed";

            // erga-save error shows NOT_SAVED title & detail in save-state card!
            fromFrame({ type: "erga-save", at: "error" });
            const saveCard = env.doc.getElementById("save-state")?.querySelector(".save-card");
            const savePs = saveCard?.querySelectorAll("p").map((p) => p.textContent) ?? [];
            const saveErrorCardOk = savePs[0] == "Edits not saved yet" && (savePs[1]?.includes("Erga can't reach the server") ?? false);

            // Frame callbacks: onActivity("key"|"edit"), onContext, onProblem (script + doc resource maybe 3s timer), onPress, onPointer, onKeepPage, onSteps, onHello, live keep/hold/flush/signedOut!
            fromFrame({ type: "erga-activity", kind: "key" });
            fromFrame({ type: "erga-activity", kind: "edit" });
            fromFrame({ type: "erga-pointer", x: 10, y: 10, tap: false });
            fromFrame({ type: "erga-press" });
            fromFrame({
              type: "erga-context",
              path: "index.html",
              context: {
                line: 3,
                endLine: 3,
                lineText: "Hello",
                near: { html: "<p>Hello</p>", htmlFrom: 1, line: 3, column: 1 },
              },
            });
            fromFrame({
              type: "erga-problem",
              base: "/d/doc-1/files/index.html",
              problem: { kind: "script", message: "Boom", file: "https://pages.example.com/d/doc-1/files/app.js", line: 5 },
            });
            fromFrame({
              type: "erga-problem",
              base: "/d/doc-1/files/index.html",
              problem: { kind: "resource", tag: "img", url: "https://pages.example.com/d/doc-1/files/images/missing.png" },
            });
            await env.clock.advance(3100);
            fromFrame({ type: "erga-steps", on: true });
            const stepsAndActivityOk =
              liveActivities >= 1 &&
              env.body.classList.contains("has-steps") &&
              (ergaPage?.agentContext().includes("caret is on line 3") ?? false) &&
              dom.alertsEl.querySelectorAll(".alert").length >= 1;
            fromFrame({ type: "erga-hello", deep: false });
            const helloClearedSteps = !env.body.classList.contains("has-steps");
            fromFrame({ type: "erga-keep-page", id: 7, path: "index.html", text: "<p>hi</p>" });
            await flush(30);
            const keepPageDone = framesSent.some(
              (m) => (m as { type?: string; id?: number }).type == "erga-keep-page-done" && (m as { id?: number }).id == 7
            );

            filesReading = true;
            const holdWhileReading = liveHolds.some((fn) => fn() == "files are being read");
            filesReading = false;
            const holdClear = liveHolds.every((fn) => fn() === null);
            const editorKept = liveKeepers.get("editor")?.() as { path?: string; files?: unknown[] } | undefined;
            const shellKept = liveKeepers.get("shell")?.() as
              | { width?: number; height?: number; html?: string[]; body?: string[]; style?: string; parts?: Record<string, string> }
              | null
              | undefined;
            const liveKeepOk =
              editorKept?.path == "index.html" &&
              (editorKept?.files?.length ?? 0) == 1 &&
              shellKept != null &&
              shellKept.width == 1024 &&
              shellKept.height == 768 &&
              (shellKept.html?.includes("page-dark") ?? false) &&
              (shellKept.body?.includes("agent-open") ?? false) &&
              shellKept.style == "--bg:#111" &&
              ["nav-documents", "people", "btn-documents", "btn-edit", "me"].every((id) => Boolean(shellKept.parts?.[id])) &&
              liveChecks.includes("the editor started");

            // Flush & signedOut cleanup
            for (const fn of liveFlushes) await fn();
            for (const fn of liveSignedOuts) fn();
            const liveWiringOk =
              check("socketEventAfterStart", socketEventAfterStart) &&
              check("saveErrorCardOk", saveErrorCardOk) &&
              check("stepsAndActivityOk", stepsAndActivityOk) &&
              check("helloClearedSteps", helloClearedSteps) &&
              check(
                "frameReplacedOnSwap",
                frameReplaced.some((u) => u.includes("about.html"))
              ) &&
              check("keepPageDone", keepPageDone) &&
              check("holdOk", holdWhileReading && holdClear) &&
              check("liveKeepOk", liveKeepOk);
            if (liveWiringOk) observe("reach", "main:live-wiring");

            return bad;
          } finally {
            env.restore();
            extraStubs.restore();
          }
        });
        observe("shellMain", { failed });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "shellMain")?.value;
    return differs("client-shell-main-boot-and-wiring-safety", "shellMain", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "open-page-traversal-accepted-caught",
      law: "client-shell-main-boot-and-wiring-safety",
      history: "main-editing-hello-ok",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "shellMain" ? { ...o, value: { failed: ["traversalBlocked"] } } : o)),
    },
  ],
});
