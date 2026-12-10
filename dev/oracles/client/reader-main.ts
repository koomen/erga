// Erga Oracle for Page-Runtime Reader Entrypoint (`page-runtime/reader/reader.ts`).

import { Arbitrary, Schema } from "effect";
import { isMac } from "../../../shared/browser/app-keys.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";
import {
  FakeReaderEl,
  type FakeStyleSheet,
  flushMicrotasks,
  loadReader,
  makeConfig,
  makeReaderEnv,
  settledErr,
  settledOr,
  withFakeTimers,
} from "./reader-main-env.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

const ReaderModeSchema = Schema.Struct({
  mode: Schema.Literals([
    "standalone-and-init-sync",
    "llm-shortcuts-and-held-keys",
    "zoom-pan-touch-and-room",
    "keep-placed-hash-and-history",
    "links-canvas-files-tools-drops",
  ]),
});

type ReaderMode = typeof ReaderModeSchema.Type;

defineOracle<ReaderMode>({
  id: "page-runtime.reader.main",
  owns: ["page-runtime/reader/reader.ts"],
  law: {
    id: "reader-frame-bridge-shortcuts-zoom-canvas-and-messages",
    statement:
      "reader() guards standalone/nested frames, exposes frozen window.erga and window.ergaLLM (with JSON validation, shell origin checks, and timeouts), routes viewer/editor shortcuts, zoom/pan/touch gestures, top-room/ergaInset, erga-keep placement, hash/history navigation, link clicks, background band/canvas extraction, image error placeholders, drop suppression, and shell messages (mode/files/patch/tools/sync/address/prefetch).",
    authority: "page-runtime/reader/reader.ts",
  },
  arbitrary: Arbitrary.schema(ReaderModeSchema),
  states: ["init-and-sync", "llm-and-keys", "zoom-and-room", "keep-and-history", "links-canvas-and-tools"],
  histories: {
    fixedSeeds: [0, 1],
    runs: 10,
    fixed: [
      { name: "standalone-and-init-sync", enters: ["init-and-sync"], history: { mode: "standalone-and-init-sync" } },
      { name: "llm-shortcuts-and-held-keys", enters: ["llm-and-keys"], history: { mode: "llm-shortcuts-and-held-keys" } },
      { name: "zoom-pan-touch-and-room", enters: ["zoom-and-room"], history: { mode: "zoom-pan-touch-and-room" } },
      { name: "keep-placed-hash-and-history", enters: ["keep-and-history"], history: { mode: "keep-placed-hash-and-history" } },
      { name: "links-canvas-files-tools-drops", enters: ["links-canvas-and-tools"], history: { mode: "links-canvas-files-tools-drops" } },
    ],
  },
  model: (h) => {
    switch (h.mode) {
      case "standalone-and-init-sync":
        return {
          standalonePosted: 0,
          nestedPosted: 0,
          ergaPage: "sub/my note.html",
          ergaAddressInitial: "https://app.example.com/ada/doc1",
          ergaAddressUpdated: "https://app.example.com/ada/renamed",
          wrongOriginAddressIgnored: true,
          navPath: "sub/my note.html",
          helloDeep: true,
          headTitle: "My Page",
          headIcon: "https://pages.example.com/d/icon.png",
          headUpdatedTitle: "Updated Title",
          syncResentHead: true,
          syncResentBand: true,
        };
      case "llm-shortcuts-and-held-keys":
        return {
          circularErr: "The ask isn't plain JSON.",
          answeredOk: true,
          askTimeoutErr: "Erga didn't answer.",
          statusTimeoutOn: false,
          printCount: 1,
          gotEditKey: true,
          gotQuickSearch: true,
          gotZoomIn: true,
          gotEditingActivity: true,
          gotTyped: "hello",
          gotFocusActivity: true,
          heldKeys: ["a"],
          heldAfterLetGo: ["a"],
        };
      case "zoom-pan-touch-and-room":
        return {
          vvPinchedClass: true,
          aimScrollCount: 1,
          pageZoomCalledWith: 1.5,
          pageZoomErrorCaught: 1,
          wheelPanAll: { dx: 16, dy: 32 },
          wheelWidthVerticalIgnored: true,
          touchPinchSent: true,
          touchPanSent: true,
          insetCalledWithTop: 48,
          seatEarlyThenFinal: [true, false],
        };
      case "keep-placed-hash-and-history":
        return {
          hidingStyleAdded: true,
          scrollSuppressedWhileKeeping: true,
          placedEventFired: true,
          placedKeepKey: "k42",
          pushStateHashMsg: { hash: "#sec1", push: true },
          navHashReplaced: true,
          shellHashNoEcho: true,
          pointerMouseSent: true,
          pointerTapSent: true,
          editPressSent: true,
        };
      case "links-canvas-files-tools-drops":
        return {
          extLinkGoTab: "new",
          pageLinkAssigned: true,
          editPageLinkOpen: "other.html",
          editFileLinkOpened: true,
          bandColor: "rgb(10, 20, 30)",
          canvasFilesCount: 1,
          canvasTiled: true,
          dropPrevented: true,
          dropEffect: "none",
          imgSheetHasSvg: true,
          imgSheetClearedOnLoad: true,
          modeLoadedScript: true,
          toolsQueuedAndDrained: 1,
          crossOriginFilesReload: "reload",
          crossOriginPatchReload: "reload",
          sameOriginPatchOk: "patched",
          prefetchAdded: true,
          printAndFocusCalled: true,
        };
    }
  },
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(h, observe) {
        const reader = await loadReader();
        if (h.mode === "standalone-and-init-sync") {
          const e1 = makeReaderEnv({ standalone: true });
          try {
            reader(makeConfig());
          } finally {
            e1.restore();
          }
          const e2 = makeReaderEnv({ nested: true });
          try {
            reader(makeConfig());
          } finally {
            e2.restore();
          }
          const env = makeReaderEnv({ pathname: "/d/doc1/sub/my%20note.html", navEntries: 3 });
          try {
            const cfg = makeConfig();
            reader(cfg);
            const ergaObj = env.win.erga as { address: string; page: string };
            const ergaPage = ergaObj.page;
            const ergaAddressInitial = ergaObj.address;

            // Update address via shell message; wrong origin ignored
            env.fireWin("message", {
              source: env.parent,
              origin: "https://evil.example.com",
              data: { type: "erga-address", address: "https://app.example.com/evil/x" },
            });
            const wrongOriginAddressIgnored = ergaObj.address === ergaAddressInitial;
            env.fireWin("message", {
              source: env.parent,
              origin: cfg.shell,
              data: { type: "erga-address", address: "https://app.example.com/ada/renamed" },
            });
            const ergaAddressUpdated = ergaObj.address;

            const navMsg = env.posted.find((p) => (p.msg as { type: string }).type === "erga-nav")?.msg as { path: string };
            const helloMsg = env.posted.find((p) => (p.msg as { type: string }).type === "erga-hello")?.msg as { deep: boolean };
            const headMsg1 = env.posted.find((p) => (p.msg as { type: string }).type === "erga-head")?.msg as {
              title: string;
              icon: string;
            };

            // Trigger head MutationObserver with changed title
            env.doc.title = "Updated Title";
            for (const mo of env.mutObservers) if (mo.target === env.head) mo.cb([]);
            const headMsgs = env.posted.filter((p) => (p.msg as { type: string }).type === "erga-head");
            const headUpdatedTitle = (headMsgs[headMsgs.length - 1]?.msg as { title?: string } | undefined)?.title ?? "";

            // erga-sync resends head and band
            env.posted.length = 0;
            env.fireWin("message", { source: env.parent, origin: cfg.shell, data: { type: "erga-sync" } });
            const syncResentHead = env.posted.some((p) => (p.msg as { type: string }).type === "erga-head");
            const syncResentBand = env.posted.some((p) => (p.msg as { type: string }).type === "erga-band");

            observe("reach", "init-and-sync");
            observe("out", {
              standalonePosted: e1.posted.length,
              nestedPosted: e2.posted.length,
              ergaPage,
              ergaAddressInitial,
              ergaAddressUpdated,
              wrongOriginAddressIgnored,
              navPath: navMsg?.path ?? "",
              helloDeep: helloMsg?.deep ?? false,
              headTitle: headMsg1?.title ?? "",
              headIcon: headMsg1?.icon ?? "",
              headUpdatedTitle,
              syncResentHead,
              syncResentBand,
            });
          } finally {
            env.restore();
          }
        } else if (h.mode === "llm-shortcuts-and-held-keys") {
          const env = makeReaderEnv({ search: "?erga-edit=1", carryFocus: true, mac: true });
          try {
            await withFakeTimers(async (timers) => {
              const cfg = makeConfig();
              reader(cfg);
              const llm = env.win.ergaLLM as {
                ask: (arg: unknown) => Promise<{ text: string }>;
                status: () => Promise<{ on: boolean }>;
              };

              // Circular JSON rejected immediately
              const cyc: Record<string, unknown> = {};
              cyc.self = cyc;
              const circularErr = await settledErr(llm.ask({ messages: [cyc] }));

              // Normal ask answered by shell
              const pOk = llm.ask({ messages: [{ role: "user", content: "hello" }] });
              const llmReq = env.posted.find((p) => (p.msg as { type: string }).type === "erga-llm")?.msg as { id: number };
              env.fireWin("message", {
                source: env.parent,
                origin: cfg.shell,
                data: { type: "erga-llm-answer", id: llmReq.id, answer: { ok: true, result: { text: "hi" } } },
              });
              const answeredOk = (await settledOr(pOk, { text: "" })).text === "hi";

              // Timeouts for ask (120_000) and status (10_000)
              const pAskTo = llm.ask({ messages: [{ role: "user", content: "slow" }] });
              timers.fireByDelay(120_000);
              const askTimeoutErr = await settledErr(pAskTo);

              const pStatTo = llm.status();
              timers.fireByDelay(10_000);
              const statusTimeoutOn = (await settledOr(pStatTo, { on: true })).on;

              // Held keys before letGo
              const rd = env.win.__ergaReader as { keys: { held: { key: string }[]; letGo: () => void } };
              env.fireWin("keydown", {
                key: "a",
                metaKey: false,
                ctrlKey: false,
                shiftKey: false,
                altKey: false,
                isComposing: false,
                preventDefault() {},
                stopPropagation() {},
              });
              const heldKeys = rd.keys.held.map((k) => k.key);
              rd.keys.letGo();
              env.fireWin("keydown", {
                key: "b",
                metaKey: false,
                ctrlKey: false,
                shiftKey: false,
                altKey: false,
                isComposing: false,
                preventDefault() {},
                stopPropagation() {},
              });
              const heldAfterLetGo = rd.keys.held.map((k) => k.key);

              // Shortcuts (Mac: metaKey)
              const mkKey = (k: string, mods: Record<string, boolean | undefined> = {}) => ({
                key: k,
                metaKey: false,
                ctrlKey: false,
                shiftKey: false,
                altKey: false,
                isComposing: false,
                defaultPrevented: false,
                preventDefault() {},
                stopPropagation() {},
                ...mods,
              });
              const mod = isMac ? { metaKey: true } : { ctrlKey: true };
              env.fireWin("keydown", mkKey("p", mod));
              env.fireWin("keydown", mkKey("e", { ...mod, shiftKey: true }));
              env.fireWin("keydown", mkKey("k", mod));
              env.fireWin("keydown", mkKey("=", mod));

              // Editing mode: activity + beforeinput + focus
              env.html.setAttribute("data-erga-editing", "");
              env.fireWin("keydown", { ...mkKey("z", mod), target: env.body });
              env.fireWin("beforeinput", { inputType: "insertText", data: "hello", target: env.body });
              env.fireWin("focus", {});

              const gotEditKey = env.posted.some((p) => (p.msg as { type: string }).type === "erga-edit-key");
              const gotQuickSearch = env.posted.some((p) => (p.msg as { type: string }).type === "erga-quick-search");
              const gotZoomIn = env.posted.some(
                (p) => (p.msg as { type: string; dir?: unknown }).type === "erga-zoom-key" && (p.msg as { dir?: unknown }).dir === 1
              );
              const gotEditingActivity = env.posted.some(
                (p) => (p.msg as { type: string; kind?: string }).type === "erga-activity" && (p.msg as { kind?: string }).kind === "key"
              );
              const gotTyped =
                (env.posted.find((p) => (p.msg as { type: string }).type === "erga-typed")?.msg as { text: string } | undefined)?.text ??
                "";
              const gotFocusActivity = env.posted.some(
                (p) => (p.msg as { type: string; kind?: string }).type === "erga-activity" && (p.msg as { kind?: string }).kind === "focus"
              );

              observe("reach", "llm-and-keys");
              observe("out", {
                circularErr,
                answeredOk,
                askTimeoutErr,
                statusTimeoutOn,
                printCount: env.getPrints(),
                gotEditKey,
                gotQuickSearch,
                gotZoomIn,
                gotEditingActivity,
                gotTyped,
                gotFocusActivity,
                heldKeys,
                heldAfterLetGo,
              });
            });
          } finally {
            env.restore();
          }
        } else if (h.mode === "zoom-pan-touch-and-room") {
          const env = makeReaderEnv({ readyState: "loading", scrollY: 100 });
          try {
            const cfg = makeConfig();
            let pageZoomCalledWith = 0;
            env.win.ergaZoom = (by: number) => {
              if (by < 0) throw new Error("zoom fail");
              pageZoomCalledWith = by;
            };
            let insetCalledWithTop = -1;
            env.win.ergaInset = (ins: { top: number }) => {
              insetCalledWithTop = ins.top;
            };

            reader(cfg);
            env.flushRafs();
            // erga-room before DOMContentLoaded
            env.fireWin("message", {
              source: env.parent,
              origin: cfg.shell,
              data: { type: "erga-room", px: 48, inset: { top: 48, right: 0, bottom: 0, left: 0 } },
            });
            env.flushRafs();
            env.doc.readyState = "complete";
            env.fireDoc("DOMContentLoaded");
            env.flushRafs();
            const seats = env.posted
              .filter((p) => (p.msg as { type: string }).type === "erga-seat")
              .map((p) => (p.msg as { early: boolean }).early);

            // erga-zoomed + erga-zoom-aim + resize keepAim
            env.fireWin("message", {
              source: env.parent,
              origin: cfg.shell,
              data: { type: "erga-zoomed", zoom: 2, keep: "all", pinched: true, lay: { h: 2 }, shows: { left: 0, right: 500 } },
            });
            const vvPinchedClass = env.html.classList.contains("erga-vv-pinched");
            env.fireWin("message", {
              source: env.parent,
              origin: cfg.shell,
              data: { type: "erga-zoom-aim", x: 50, y: 100, to: 120, w: 1000, top: false },
            });
            env.fireWin("resize");

            // erga-page-zoom ok + error
            env.fireWin("message", { source: env.parent, origin: cfg.shell, data: { type: "erga-page-zoom", by: 1.5 } });
            env.fireWin("message", { source: env.parent, origin: cfg.shell, data: { type: "erga-page-zoom", by: -1 } });

            // wheel pan (keep: "all", deltaMode: 1 -> *16)
            env.fireWin("wheel", {
              ctrlKey: false,
              defaultPrevented: false,
              deltaMode: 1,
              deltaX: 1,
              deltaY: 2,
              shiftKey: false,
              preventDefault() {},
            });
            const panAll = env.posted.find((p) => (p.msg as { type: string }).type === "erga-pan")?.msg as { dx: number; dy: number };

            // wheel keep: "width" vertical ignored
            env.fireWin("message", {
              source: env.parent,
              origin: cfg.shell,
              data: { type: "erga-zoomed", zoom: 2, keep: "width", pinched: false, lay: { h: 2 }, shows: { left: 0, right: 500 } },
            });
            const pansBefore = env.posted.filter((p) => (p.msg as { type: string }).type === "erga-pan").length;
            env.fireWin("wheel", {
              ctrlKey: false,
              defaultPrevented: false,
              deltaMode: 0,
              deltaX: 0,
              deltaY: 50,
              shiftKey: false,
              preventDefault() {},
            });
            const wheelWidthVerticalIgnored =
              env.posted.filter((p) => (p.msg as { type: string }).type === "erga-pan").length === pansBefore;

            // Touch pinch (remove ergaZoom so zoomsSaid becomes false) + touch 1-finger pan
            env.win.ergaZoom = undefined;
            env.fireWin("load");
            env.fireWin("touchstart", {
              touches: [
                { screenX: 0, screenY: 0, clientX: 0, clientY: 0 },
                { screenX: 100, screenY: 0, clientX: 100, clientY: 0 },
              ],
            });
            env.fireWin("touchmove", {
              defaultPrevented: false,
              preventDefault() {},
              touches: [
                { screenX: 0, screenY: 0, clientX: 0, clientY: 0 },
                { screenX: 150, screenY: 0, clientX: 150, clientY: 0 },
              ],
            });
            env.fireWin("touchend", { touches: [{ screenX: 100, screenY: 100 }] });
            env.fireWin("touchmove", {
              defaultPrevented: false,
              preventDefault() {},
              touches: [{ screenX: 80, screenY: 100 }],
            });
            env.fireWin("touchcancel");

            const touchPinchSent = env.posted.some((p) => (p.msg as { type: string }).type === "erga-zoom");
            const touchPanSent = env.posted.filter((p) => (p.msg as { type: string }).type === "erga-pan").length > pansBefore;

            observe("reach", "zoom-and-room");
            observe("out", {
              vvPinchedClass,
              aimScrollCount: env.scrollBys.length,
              pageZoomCalledWith,
              pageZoomErrorCaught: env.consoleErrors.length,
              wheelPanAll: { dx: panAll?.dx, dy: panAll?.dy },
              wheelWidthVerticalIgnored,
              touchPinchSent,
              touchPanSent,
              insetCalledWithTop,
              seatEarlyThenFinal: seats.slice(0, 2),
            });
          } finally {
            env.restore();
          }
        } else if (h.mode === "keep-placed-hash-and-history") {
          const env = makeReaderEnv({ search: "?erga-keep=k42", readyState: "loading", fcpAvailable: true });
          try {
            await withFakeTimers(async () => {
              const cfg = makeConfig();
              let placedEventFired = false;
              env.win.addEventListener = (
                (orig) => (t: string, fn: EventListener, o?: AddEventListenerOptions | boolean) =>
                  orig(t, fn, o)
              )(env.win.addEventListener as (t: string, fn: EventListener, o?: AddEventListenerOptions | boolean) => void);
              reader(cfg);
              (env.win.addEventListener as (t: string, fn: EventListener) => void)("ergaplaced", () => {
                placedEventFired = true;
              });
              const hidingStyleAdded = env.head.children.some((c) => c.textContent.includes("visibility: hidden"));
              env.setScrollY(50);
              env.fireWin("scroll");
              const scrollSuppressedWhileKeeping = !env.posted.some((p) => (p.msg as { type: string }).type === "erga-scroll");

              // Finish load + roomGiven -> triggers placed() -> FCP observer -> erga-placed
              env.doc.readyState = "complete";
              env.fireDoc("DOMContentLoaded");
              env.fireWin("message", {
                source: env.parent,
                origin: cfg.shell,
                data: { type: "erga-room", px: 40, inset: { top: 40, right: 0, bottom: 0, left: 0 } },
              });
              env.flushRafs();
              for (const po of env.perfObservers) po.cb({ getEntries: () => [], getEntriesByName: () => [{}] } as never);
              const placedMsg = env.posted.find((p) => (p.msg as { type: string }).type === "erga-placed")?.msg as { keep: string };

              // history.pushState same-doc hash -> replaceState + push=true -> erga-hash
              env.hist.pushState({ a: 1 }, "", "#sec1");
              env.flushRafs();
              const hashMsgs = env.posted.filter((p) => (p.msg as { type: string }).type === "erga-hash");
              const hashMsg = hashMsgs[hashMsgs.length - 1]?.msg as {
                hash: string;
                push: boolean;
              };

              // navigation navigate push hash -> preventDefault + location.replace
              let navPrevented = false;
              env.fireNav({
                navigationType: "push",
                hashChange: true,
                cancelable: true,
                destination: { url: "https://pages.example.com/d/doc1/sub/note.html#sec2" },
                preventDefault() {
                  navPrevented = true;
                },
              });

              // erga-hash from shell does not echo back
              const hashCountBefore = env.posted.filter((p) => (p.msg as { type: string }).type === "erga-hash").length;
              env.fireWin("message", { source: env.parent, origin: cfg.shell, data: { type: "erga-hash", hash: "#from-shell" } });
              env.flushRafs();
              const shellHashNoEcho = env.posted.filter((p) => (p.msg as { type: string }).type === "erga-hash").length === hashCountBefore;

              // pointermove (mouse) + pointerdown (touch tap + editing press)
              env.fireDoc("pointermove", { pointerType: "mouse", clientX: 12, clientY: 34 });
              env.flushRafs();
              env.html.setAttribute("data-erga-editing", "");
              env.fireWin("pointerdown", { pointerType: "touch", clientX: 5, clientY: 6 });

              const pointerMouseSent = env.posted.some(
                (p) => (p.msg as { type: string; tap?: boolean }).type === "erga-pointer" && !(p.msg as { tap?: boolean }).tap
              );
              const pointerTapSent = env.posted.some(
                (p) => (p.msg as { type: string; tap?: boolean }).type === "erga-pointer" && (p.msg as { tap?: boolean }).tap === true
              );
              const editPressSent = env.posted.some((p) => (p.msg as { type: string }).type === "erga-press");

              observe("reach", "keep-and-history");
              observe("out", {
                hidingStyleAdded,
                scrollSuppressedWhileKeeping,
                placedEventFired,
                placedKeepKey: placedMsg?.keep ?? "",
                pushStateHashMsg: { hash: hashMsg?.hash ?? "", push: hashMsg?.push ?? false },
                navHashReplaced: navPrevented && env.locReplaces.some((u) => u.endsWith("#sec2")),
                shellHashNoEcho,
                pointerMouseSent,
                pointerTapSent,
                editPressSent,
              });
            });
          } finally {
            env.restore();
          }
        } else {
          // links-canvas-files-tools-drops
          const env = makeReaderEnv({
            pathname: "/d/doc1/index.html",
            rootBg: "rgb(10, 20, 30)",
            rootImg: 'url("https://pages.example.com/d/doc1/bg.png")',
            rootSize: "50px 50px",
            rootRepeat: "repeat",
          });
          try {
            const cfg = makeConfig();
            reader(cfg);
            env.flushRafs();
            await flushMicrotasks(20);
            env.flushRafs();

            const bandMsg = env.posted.find((p) => (p.msg as { type: string }).type === "erga-band")?.msg as { color: string };
            const canvasMsg = env.posted.find((p) => (p.msg as { type: string }).type === "erga-canvas")?.msg as {
              canvas: { files: Blob[]; tile?: boolean };
            };

            // Link clicks: non-editing external & _top page link
            const extA = new FakeReaderEl("a");
            extA.setAttribute("href", "https://external.example.com/page");
            env.body.append(extA);
            env.fireDoc("click", { target: extA, button: 0, defaultPrevented: false, altKey: false, preventDefault() {} });
            const goExt = env.posted.find((p) => (p.msg as { type: string }).type === "erga-go")?.msg as { tab?: string };

            const topPageA = new FakeReaderEl("a");
            topPageA.setAttribute("href", "https://pages.example.com/d/doc1/other.html");
            topPageA.setAttribute("target", "_top");
            env.body.append(topPageA);
            env.fireDoc("click", { target: topPageA, button: 0, defaultPrevented: false, altKey: false, preventDefault() {} });

            // Editing link clicks: page link -> erga-open, file link -> window.open
            env.html.setAttribute("data-erga-editing", "");
            env.fireDoc("click", { target: topPageA, button: 0, defaultPrevented: false, altKey: false, preventDefault() {} });
            const openMsg = env.posted.find((p) => (p.msg as { type: string }).type === "erga-open")?.msg as { path: string };

            const pdfA = new FakeReaderEl("a");
            pdfA.setAttribute("href", "https://pages.example.com/d/doc1/files/doc.pdf");
            pdfA.isContentEditable = true;
            env.body.append(pdfA);
            const mod = isMac ? { metaKey: true } : { ctrlKey: true };
            env.fireDoc("click", { target: pdfA, button: 0, defaultPrevented: false, altKey: false, ...mod, preventDefault() {} });
            env.html.removeAttribute("data-erga-editing");

            // Drop suppression
            let dropPrevented = false;
            const dt = { types: ["Files"], dropEffect: "copy" };
            env.fireWin("dragover", {
              defaultPrevented: false,
              dataTransfer: dt,
              preventDefault() {
                dropPrevented = true;
              },
            });

            // Image error placeholder -> adoptedStyleSheets -> cleared on load
            const img = new FakeReaderEl("img");
            img.setAttribute("src", "images/pic.png");
            img.setAttribute("width", "120");
            img.setAttribute("height", "80");
            env.fireDoc("error", { target: img });
            const sheets = env.doc.adoptedStyleSheets as FakeStyleSheet[];
            const imgSheetHasSvg = (sheets[0]?.text ?? "").includes("width='120'");
            env.fireDoc("load", { target: img });
            const imgSheetClearedOnLoad = (sheets[0]?.text ?? "") === "";

            // Shell messages: prefetch, mode, print, focus, live tools, files, patch
            env.fireWin("message", { source: env.parent, origin: cfg.shell, data: { type: "erga-prefetch" } });
            const prefetchAdded = env.head.children.some((c) => c.localName === "link" && c.rel === "prefetch");

            env.fireWin("message", { source: env.parent, origin: cfg.shell, data: { type: "erga-mode", mode: "edit" } });
            const modeLoadedScript = env.head.children.some((c) => c.localName === "script" && c.src === "/erga/frame.js");

            env.fireWin("message", { source: env.parent, origin: cfg.shell, data: { type: "erga-print" } });
            env.fireWin("message", { source: env.parent, origin: cfg.shell, data: { type: "erga-focus" } });

            // erga-live queues until __ergaReader.tools registers
            env.fireWin("message", { source: env.parent, origin: cfg.shell, data: { type: "erga-live", id: 7, op: "view" } });
            const drained: unknown[] = [];
            (env.win.__ergaReader as { tools: (fn: (a: unknown) => void) => void }).tools((a) => drained.push(a));

            // erga-files & erga-patch cross-origin rejected with "reload"; same-origin patch succeeds
            env.fireWin("message", {
              source: env.parent,
              origin: cfg.shell,
              data: { type: "erga-files", id: 1, paths: ["a.css"], files: "https://evil.example.com/" },
            });
            env.fireWin("message", {
              source: env.parent,
              origin: cfg.shell,
              data: { type: "erga-patch", id: 2, page: "index.html", files: "https://evil.example.com/" },
            });
            env.fireWin("message", {
              source: env.parent,
              origin: cfg.shell,
              data: { type: "erga-patch", id: 3, page: "index.html", files: "https://pages.example.com/d/doc1/" },
            });
            await flushMicrotasks(30);

            const filesDone = env.posted.find(
              (p) => (p.msg as { type: string; id?: number }).type === "erga-files-done" && (p.msg as { id?: number }).id === 1
            )?.msg as { result: string };
            const patchBad = env.posted.find(
              (p) => (p.msg as { type: string; id?: number }).type === "erga-patch-done" && (p.msg as { id?: number }).id === 2
            )?.msg as { result: string };
            const patchOk = env.posted.find(
              (p) => (p.msg as { type: string; id?: number }).type === "erga-patch-done" && (p.msg as { id?: number }).id === 3
            )?.msg as { result: string };

            observe("reach", "links-canvas-and-tools");
            observe("out", {
              extLinkGoTab: goExt?.tab ?? "",
              pageLinkAssigned: env.locAssigns.some((u) => u.endsWith("/other.html")),
              editPageLinkOpen: openMsg?.path ?? "",
              editFileLinkOpened: env.windowOpens.some((u) => u.endsWith("/files/doc.pdf")),
              bandColor: bandMsg?.color ?? "",
              canvasFilesCount: canvasMsg?.canvas.files.length ?? 0,
              canvasTiled: canvasMsg?.canvas.tile ?? false,
              dropPrevented,
              dropEffect: dt.dropEffect,
              imgSheetHasSvg,
              imgSheetClearedOnLoad,
              modeLoadedScript,
              toolsQueuedAndDrained: drained.length,
              crossOriginFilesReload: filesDone?.result ?? "",
              crossOriginPatchReload: patchBad?.result ?? "",
              sameOriginPatchOk: patchOk?.result ?? "",
              prefetchAdded,
              printAndFocusCalled: env.getPrints() === 1 && env.getFocuses() === 1,
            });
          } finally {
            env.restore();
          }
        }
      },
    },
  ],
  check: (_h, trace, exp) =>
    differs("reader-frame-bridge-shortcuts-zoom-canvas-and-messages", "out", obsOf(trace, "out"), exp, "reader main diverged") ?? pass,
  calibrations: [
    {
      name: "wrong-origin-address-leak-caught",
      law: "reader-frame-bridge-shortcuts-zoom-canvas-and-messages",
      difference: "diverged",
      history: "standalone-and-init-sync",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out"
            ? { checkpoint: o.checkpoint, value: { ...(o.value as Record<string, unknown>), wrongOriginAddressIgnored: false } }
            : o
        ),
    },
  ],
  determinism: true,
});
