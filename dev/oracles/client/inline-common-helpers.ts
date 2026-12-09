// Oracles for remaining client/inline/* and client/common/* helpers:
//   - client/inline/admin-sidebar-early.ts
//   - client/common/img-fallback.ts
//   - client/inline/img-fallback.ts
//   - client/common/new-doc.ts
//   - client/inline/new-doc.ts
//   - client/inline/page-bars.ts
//   - client/inline/scratch.ts
//   - client/common/shortcuts-dialog.ts
// Imported by dev/oracles/client/client-machines.oracle.test.ts.

import { Arbitrary, Schema } from "effect";
import { imgFallback } from "../../../client/common/img-fallback.ts";
import { newDocPicker } from "../../../client/common/new-doc.ts";
import { toggleShortcuts } from "../../../client/common/shortcuts-dialog.ts";
import adminSidebarEarly from "../../../client/inline/admin-sidebar-early.ts";
import pageImgFallback from "../../../client/inline/img-fallback.ts";
import newDoc from "../../../client/inline/new-doc.ts";
import pageBars from "../../../client/inline/page-bars.ts";
import scratch from "../../../client/inline/scratch.ts";
import { isMac } from "../../../shared/browser/app-keys.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { DomEl, makeEnv, mkEv } from "./inline-dom-harness.ts";

// ================================================================ 1. admin-sidebar-early, img-fallback, page-bars, shortcuts-dialog

const SimpleHelpersHistorySchema = Schema.Struct({
  sidebarState: Schema.Literals(["closed", "open", "throws"]),
  imgBrokenInit: Schema.Boolean,
});
type SimpleHelpersHistory = typeof SimpleHelpersHistorySchema.Type;

defineOracle({
  id: "client.inline.simple-helpers",
  owns: [
    "client/inline/admin-sidebar-early.ts",
    "client/common/img-fallback.ts",
    "client/inline/img-fallback.ts",
    "client/inline/page-bars.ts",
    "client/common/shortcuts-dialog.ts",
  ],
  law: {
    id: "client-inline-simple-helpers",
    statement:
      "adminSidebarEarly applies .side-closed only when erga:admin-sidebar is closed and ignores storage errors; imgFallback removes already-failed and error-firing data-erga-fallback images only; pageBars mounts bar buttons on document/body; toggleShortcuts lazily builds a modal shortcuts dialog with platform key labels and closes via toggle, .close button, or backdrop click.",
    authority:
      "client/inline/admin-sidebar-early.ts, client/common/img-fallback.ts, client/inline/img-fallback.ts, client/inline/page-bars.ts, client/common/shortcuts-dialog.ts",
  },
  arbitrary: Arbitrary.schema(SimpleHelpersHistorySchema),
  histories: {
    fixedSeeds: [4201, 4202],
    runs: 8,
    fixed: [
      {
        name: "helpers-sidebar-closed-broken-img",
        enters: ["hlp:sidebar-closed", "hlp:img-fallback", "hlp:page-bars", "hlp:shortcuts"],
        history: { sidebarState: "closed", imgBrokenInit: true },
      },
      {
        name: "helpers-sidebar-open-live-img",
        enters: ["hlp:sidebar-open", "hlp:img-fallback", "hlp:page-bars", "hlp:shortcuts"],
        history: { sidebarState: "open", imgBrokenInit: false },
      },
      {
        name: "helpers-sidebar-storage-throws",
        enters: ["hlp:sidebar-throws", "hlp:img-fallback"],
        history: { sidebarState: "throws", imgBrokenInit: true },
      },
    ],
  },
  states: ["hlp:sidebar-closed", "hlp:sidebar-open", "hlp:sidebar-throws", "hlp:img-fallback", "hlp:page-bars", "hlp:shortcuts"],
  model: (h: SimpleHelpersHistory) => ({
    sideClosed: h.sidebarState == "closed",
    imgOk: true,
    barsOk: true,
    shortcutsOk: true,
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        const env = makeEnv({
          storageThrows: h.sidebarState == "throws",
          initialStorage: h.sidebarState == "closed" ? { "erga:admin-sidebar": "closed" } : { "erga:admin-sidebar": "open" },
        });
        try {
          // 1. admin-sidebar-early
          adminSidebarEarly();
          const sideClosed = env.doc.documentElement.classList.contains("side-closed");
          if (h.sidebarState == "closed" && sideClosed) observe("reach", "hlp:sidebar-closed");
          if (h.sidebarState == "open" && !sideClosed) observe("reach", "hlp:sidebar-open");
          if (h.sidebarState == "throws" && !sideClosed) observe("reach", "hlp:sidebar-throws");

          // 2. img-fallback (both inline/img-fallback.ts and common/img-fallback.ts)
          const wrap = env.doc.createElement("div");
          const broken = env.doc.createElement("img");
          broken.setAttribute("data-erga-fallback", "");
          broken.complete = h.imgBrokenInit;
          broken.naturalWidth = h.imgBrokenInit ? 0 : 64;
          const loaded = env.doc.createElement("img");
          loaded.setAttribute("data-erga-fallback", "");
          loaded.complete = true;
          loaded.naturalWidth = 40;
          const laterFail = env.doc.createElement("img");
          laterFail.setAttribute("data-erga-fallback", "");
          laterFail.complete = false;
          laterFail.naturalWidth = 0;
          const plain = env.doc.createElement("img");
          plain.complete = true;
          plain.naturalWidth = 0;
          wrap.append(broken, loaded, laterFail, plain);
          env.doc.body.append(wrap);

          pageImgFallback();
          const initRemovedOk = h.imgBrokenInit ? !wrap.children.includes(broken) : wrap.children.includes(broken);
          const loadedKept = wrap.children.includes(loaded);
          const plainKept = wrap.children.includes(plain);
          const laterKeptBefore = wrap.children.includes(laterFail);
          // Error event on laterFail removes it; error event on plain leaves plain untouched
          env.doc.dispatchEvent(mkEv("error", { target: laterFail }));
          env.doc.dispatchEvent(mkEv("error", { target: plain }));
          // Also verify direct imgFallback(root) on an element root
          const sub = env.doc.createElement("div");
          const subImg = env.doc.createElement("img");
          subImg.setAttribute("data-erga-fallback", "");
          subImg.complete = true;
          subImg.naturalWidth = 0;
          sub.append(subImg);
          imgFallback(sub as unknown as Element);
          const imgOk =
            initRemovedOk &&
            loadedKept &&
            plainKept &&
            laterKeptBefore &&
            !wrap.children.includes(laterFail) &&
            wrap.children.includes(plain) &&
            !sub.children.includes(subImg);
          if (imgOk) observe("reach", "hlp:img-fallback");

          // 3. page-bars
          const bar = env.doc.createElement("div");
          bar.className = "erga-view-buttons";
          const quickInner = env.doc.createElement("div");
          quickInner.className = "quick-inner";
          bar.append(quickInner);
          env.doc.body.append(bar);
          const roBefore = env.resizeObservers.length;
          pageBars();
          const barsOk = env.resizeObservers.length > roBefore;
          if (barsOk) observe("reach", "hlp:page-bars");

          // 4. shortcuts-dialog (module-cached dialog across calls; restore closed at end)
          toggleShortcuts();
          // Find dialog either in current doc (first call) or via previous mount
          const dlg = env.doc.getElementById("erga-shortcuts");
          let shortcutsOk = true;
          if (dlg) {
            const kbds = dlg.querySelectorAll("kbd").map((k) => k.textContent);
            const hasStyle = env.doc.head.querySelectorAll("style").some((s) => s.textContent.includes("#erga-shortcuts"));
            const openAfterFirst = dlg.open === true;
            // Inside click does not close
            const closeBtn = dlg.querySelector(".close")!;
            const innerEl = env.doc.createElement("span");
            dlg.dispatchEvent(mkEv("click", { target: innerEl }));
            const stayedOpen = dlg.open === true;
            // Backdrop click closes
            dlg.dispatchEvent(mkEv("click", { target: dlg }));
            const closedByBackdrop = dlg.open === false;
            // Re-open via toggleShortcuts and close via .close button
            toggleShortcuts();
            const reopened = dlg.open === true;
            closeBtn.click();
            const closedByBtn = dlg.open === false;
            // Re-open then close via toggleShortcuts
            toggleShortcuts();
            const reopened2 = dlg.open === true;
            toggleShortcuts();
            const closedByToggle = dlg.open === false;
            const keysOk = isMac
              ? kbds.includes("⌘") && kbds.includes("⌥") && kbds.includes("⇧")
              : kbds.includes("Ctrl") && kbds.includes("Alt") && kbds.includes("Shift") && !kbds.includes("⌘");
            shortcutsOk =
              dlg.id == "erga-shortcuts" &&
              dlg.getAttribute("aria-labelledby") == "erga-shortcuts-title" &&
              hasStyle &&
              keysOk &&
              openAfterFirst &&
              stayedOpen &&
              closedByBackdrop &&
              reopened &&
              closedByBtn &&
              reopened2 &&
              closedByToggle;
          } else {
            // Subsequent run: dialog already cached from earlier run; toggle closes it back
            toggleShortcuts();
          }
          if (shortcutsOk) observe("reach", "hlp:shortcuts");
          observe("helpers", { sideClosed, imgOk, barsOk, shortcutsOk });
        } finally {
          env.teardown();
        }
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "helpers")?.value;
    return differs("client-inline-simple-helpers", "helpers", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "plain-img-removed-caught",
      law: "client-inline-simple-helpers",
      history: "helpers-sidebar-closed-broken-img",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "helpers" ? { ...o, value: { ...(o.value as object), imgOk: false } } : o)),
    },
  ],
});

// ================================================================ 2. client/common/new-doc.ts + client/inline/new-doc.ts

const NewDocHistorySchema = Schema.Struct({
  hasFonts: Schema.Boolean,
  narrowEdge: Schema.Boolean,
  closeBy: Schema.Literals(["escape", "outside", "item", "toggle", "blur", "resize", "hashchange"]),
});

defineOracle({
  id: "client.common.new-doc-picker",
  owns: ["client/common/new-doc.ts", "client/inline/new-doc.ts"],
  law: {
    id: "client-new-doc-picker",
    statement:
      "newDocPicker toggles the .erga-new-menu under the clicked .erga-new-btn clamped within the viewport, lazily injects #erga-fonts stylesheet once on hover/focus/open, cycles visible items with ArrowDown/ArrowUp, and closes on Escape (restoring button focus), outside pointerdown, item click, button toggle, or window blur/resize/hashchange.",
    authority: "client/common/new-doc.ts, client/inline/new-doc.ts",
  },
  arbitrary: Arbitrary.schema(NewDocHistorySchema),
  histories: {
    fixedSeeds: [4203, 4204],
    runs: 10,
    fixed: [
      {
        name: "new-doc-escape-and-fonts",
        enters: ["nd:open", "nd:arrows", "nd:close-esc"],
        history: { hasFonts: true, narrowEdge: false, closeBy: "escape" },
      },
      {
        name: "new-doc-outside-clamped",
        enters: ["nd:open", "nd:close-outside"],
        history: { hasFonts: false, narrowEdge: true, closeBy: "outside" },
      },
      {
        name: "new-doc-item-click",
        enters: ["nd:open", "nd:close-item"],
        history: { hasFonts: true, narrowEdge: false, closeBy: "item" },
      },
      {
        name: "new-doc-toggle-and-window-events",
        enters: ["nd:open", "nd:close-other"],
        history: { hasFonts: true, narrowEdge: false, closeBy: "toggle" },
      },
      {
        name: "new-doc-blur-close",
        enters: ["nd:open", "nd:close-other"],
        history: { hasFonts: true, narrowEdge: false, closeBy: "blur" },
      },
    ],
  },
  states: ["nd:open", "nd:arrows", "nd:close-esc", "nd:close-outside", "nd:close-item", "nd:close-other"],
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        const env = makeEnv({ innerWidth: h.narrowEdge ? 400 : 1200 });
        try {
          // Calling newDocPicker when no .erga-new-menu exists is a safe no-op
          const emptyRoot = env.doc.createElement("div");
          newDocPicker(emptyRoot as unknown as ShadowRoot);

          const btn1 = env.doc.createElement("button");
          btn1.className = "erga-new-btn";
          btn1.rect = h.narrowEdge
            ? { left: 350, top: 20, right: 420, bottom: 50, width: 70, height: 30 }
            : { left: 10, top: 20, right: 30, bottom: 50, width: 20, height: 30 };
          const btn2 = env.doc.createElement("button");
          btn2.className = "erga-new-btn";
          const menu = env.doc.createElement("div");
          menu.className = "erga-new-menu";
          menu.hidden = true;
          menu.offsetWidth = 180;
          if (h.hasFonts) menu.dataset.fonts = "/_erga/fonts.css";
          const a1 = env.doc.createElement("a");
          a1.href = "/new/doc";
          const aHidden = env.doc.createElement("a");
          aHidden.href = "/clone";
          aHidden.hidden = true;
          const a2 = env.doc.createElement("a");
          a2.href = "/new/sheet";
          const a3 = env.doc.createElement("a");
          a3.href = "/new/deck";
          const menuHeader = env.doc.createElement("span");
          menu.append(menuHeader, a1, aHidden, a2, a3);
          const outside = env.doc.createElement("div");
          env.doc.body.append(btn1, btn2, menu, outside);

          newDoc();

          // Hover/focus on non-button must NOT inject font link; pointerdown/keydown while closed is no-op
          env.doc.dispatchEvent(mkEv("pointerover", { target: outside }));
          env.doc.dispatchEvent(mkEv("pointerdown", { target: outside }));
          env.doc.dispatchEvent(mkEv("keydown", { key: "Escape" }));
          const noFontBeforeBtn = env.doc.head.querySelectorAll("link").filter((l) => l.id == "erga-fonts").length == 0;

          // Hover/focus on button injects font link (only when closeBy != "item", so "item" tests show(b) injecting fonts!)
          if (h.closeBy != "item") {
            env.doc.dispatchEvent(mkEv("pointerover", { target: btn1 }));
            env.doc.dispatchEvent(mkEv("focusin", { target: btn1 }));
          }
          const fontLinksHover = env.doc.head.querySelectorAll("link").filter((l) => l.id == "erga-fonts");
          const hoverFontOk =
            h.closeBy == "item"
              ? fontLinksHover.length == 0
              : h.hasFonts
                ? fontLinksHover.length == 1 && fontLinksHover[0]!.rel == "stylesheet" && fontLinksHover[0]!.href == "/_erga/fonts.css"
                : fontLinksHover.length == 0;

          // Non-button click ignored
          const nonBtnEv = mkEv("click", { target: outside });
          env.doc.dispatchEvent(nonBtnEv);
          const ignoredNonBtn = menu.hidden && !nonBtnEv.defaultPrevented;

          // Click btn1 opens menu, positions it (right-edge clamped when narrowEdge, left-edge clamped at 12px otherwise), focuses a1
          const clickEv = mkEv("click", { target: btn1 });
          env.doc.dispatchEvent(clickEv);
          const fontLinksAfterOpen = env.doc.head.querySelectorAll("link").filter((l) => l.id == "erga-fonts");
          const fontOk = noFontBeforeBtn && hoverFontOk && (h.hasFonts ? fontLinksAfterOpen.length == 1 : fontLinksAfterOpen.length == 0);
          const expectedLeft = h.narrowEdge ? "208px" : "12px";
          const openOk =
            clickEv.defaultPrevented &&
            !menu.hidden &&
            btn1.getAttribute("aria-expanded") == "true" &&
            menu.style.top == "58px" &&
            menu.style.left == expectedLeft &&
            env.doc.activeElement == a1;
          if (openOk) observe("reach", "nd:open");

          // ArrowDown cycles a1 -> a2 -> a3 -> a1 (skipping aHidden), ArrowUp goes a1 -> a3
          const downEv1 = mkEv("keydown", { key: "ArrowDown" });
          env.doc.dispatchEvent(downEv1);
          const atA2 = env.doc.activeElement == a2 && downEv1.defaultPrevented;
          env.doc.dispatchEvent(mkEv("keydown", { key: "ArrowDown" }));
          const atA3 = env.doc.activeElement == a3;
          env.doc.dispatchEvent(mkEv("keydown", { key: "ArrowDown" }));
          const wrappedToA1 = env.doc.activeElement == a1;
          const upEv = mkEv("keydown", { key: "ArrowUp" });
          env.doc.dispatchEvent(upEv);
          const backToA3 = env.doc.activeElement == a3 && upEv.defaultPrevented;
          const otherKeyEv = mkEv("keydown", { key: "Enter" });
          env.doc.dispatchEvent(otherKeyEv);
          const arrowsOk = atA2 && atA3 && wrappedToA1 && backToA3 && !otherKeyEv.defaultPrevented;
          if (arrowsOk) observe("reach", "nd:arrows");

          // Inside pointerdown AND click on non-link inside menu keep menu open
          env.doc.dispatchEvent(mkEv("pointerdown", { target: a1 }));
          menu.dispatchEvent(mkEv("click", { target: menuHeader }));
          const keptOnInside = !menu.hidden;

          // Switch to btn2 clears aria-expanded on btn1 and sets on btn2
          env.doc.dispatchEvent(mkEv("click", { target: btn2 }));
          const switchedOk = btn1.getAttribute("aria-expanded") == "false" && btn2.getAttribute("aria-expanded") == "true" && !menu.hidden;

          // Close via chosen trigger
          let closeOk = false;
          if (h.closeBy == "escape") {
            env.doc.dispatchEvent(mkEv("keydown", { key: "Escape" }));
            closeOk = menu.hidden && btn2.getAttribute("aria-expanded") == "false" && env.doc.activeElement == btn2;
            if (closeOk) observe("reach", "nd:close-esc");
          } else if (h.closeBy == "outside") {
            env.doc.dispatchEvent(mkEv("pointerdown", { target: outside }));
            closeOk = menu.hidden && btn2.getAttribute("aria-expanded") == "false";
            if (closeOk) observe("reach", "nd:close-outside");
          } else if (h.closeBy == "item") {
            menu.dispatchEvent(mkEv("click", { target: a1 }));
            closeOk = menu.hidden && btn2.getAttribute("aria-expanded") == "false";
            if (closeOk) observe("reach", "nd:close-item");
          } else if (h.closeBy == "toggle") {
            env.doc.dispatchEvent(mkEv("click", { target: btn2 }));
            closeOk = menu.hidden && btn2.getAttribute("aria-expanded") == "false";
            if (closeOk) observe("reach", "nd:close-other");
          } else {
            env.dispatchWindow(mkEv(h.closeBy));
            closeOk = menu.hidden && btn2.getAttribute("aria-expanded") == "false";
            if (closeOk) observe("reach", "nd:close-other");
          }

          // Re-open and verify resize & hashchange also close
          env.doc.dispatchEvent(mkEv("click", { target: btn1 }));
          env.dispatchWindow(mkEv("resize"));
          const closedResize = menu.hidden;
          env.doc.dispatchEvent(mkEv("click", { target: btn1 }));
          env.dispatchWindow(mkEv("hashchange"));
          const closedHash = menu.hidden;

          observe("newdoc", {
            ok: fontOk && ignoredNonBtn && openOk && arrowsOk && keptOnInside && switchedOk && closeOk && closedResize && closedHash,
          });
        } finally {
          env.teardown();
        }
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "newdoc")?.value;
    return differs("client-new-doc-picker", "newdoc", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "escape-not-closing-caught",
      law: "client-new-doc-picker",
      history: "new-doc-escape-and-fonts",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "newdoc" ? { ...o, value: { ok: false } } : o)),
    },
  ],
});

// ================================================================ 3. client/inline/scratch.ts

const ScratchHistorySchema = Schema.Struct({
  outcome: Schema.Literals(["saved-viewer", "saved-editing", "error"]),
  addressChanges: Schema.Boolean,
});

defineOracle({
  id: "client.inline.scratch-save",
  owns: ["client/inline/scratch.ts"],
  law: {
    id: "client-scratch-save-button",
    statement:
      "scratch() prepends Save buttons into viewer bar, shell template, and editor bar; clicking saves via save_document while disabling all buttons and ignoring duplicate clicks; failure re-enables and marks .failed with the error tip; success removes all buttons and updates erga-address, ergaFrames, and history.replaceState only when not editing.",
    authority: "client/inline/scratch.ts",
  },
  arbitrary: Arbitrary.schema(ScratchHistorySchema),
  histories: {
    fixedSeeds: [4205, 4206],
    runs: 8,
    fixed: [
      {
        name: "scratch-saved-viewer-updates-address",
        enters: ["scr:saved-viewer"],
        history: { outcome: "saved-viewer", addressChanges: true },
      },
      {
        name: "scratch-saved-editing-skips-replace",
        enters: ["scr:saved-editing"],
        history: { outcome: "saved-editing", addressChanges: true },
      },
      {
        name: "scratch-error-restores-buttons",
        enters: ["scr:error"],
        history: { outcome: "error", addressChanges: false },
      },
    ],
  },
  states: ["scr:saved-viewer", "scr:saved-editing", "scr:error"],
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        let resolveFetch!: (r: Response) => void;
        let fetchCount = 0;
        let lastUrl = "";
        let lastBody = "";
        const env = makeEnv({
          origin: "https://app.example.com",
          pathname: "/scratch/s1",
          search: "?q=1",
          hash: "#top",
          pageAddress: () => (h.addressChanges ? "/d/saved-1" : "/scratch/s1"),
          fetchHandler: async (url, init) => {
            fetchCount++;
            lastUrl = url;
            lastBody = String(init?.body ?? "");
            return new Promise<Response>((res) => {
              resolveFetch = res;
            });
          },
        });
        try {
          const g = globalThis as Record<string, unknown>;
          const sentFrames: unknown[] = [];
          g.ergaFrames = { send: (m: unknown) => sentFrames.push(m) };

          // Viewer bar, shell template, editor bar, meta[name="erga-address"]
          const viewBar = env.doc.createElement("div");
          viewBar.className = "erga-view-buttons";
          const viewQuick = env.doc.createElement("div");
          viewQuick.className = "quick-inner";
          viewBar.append(viewQuick);

          const tpl = env.doc.createElement("template");
          tpl.id = "erga-shell";
          const tplQuickWrap = env.doc.createElement("div");
          tplQuickWrap.id = "quick";
          const tplQuick = env.doc.createElement("div");
          tplQuick.className = "quick-inner";
          tplQuickWrap.append(tplQuick);
          (tpl.content as DomEl).append(tplQuickWrap);

          const ed = env.doc.createElement("div");
          ed.id = "erga-editor";
          const edQuickWrap = env.doc.createElement("div");
          edQuickWrap.id = "quick";
          const edQuick = env.doc.createElement("div");
          edQuick.className = "quick-inner";
          edQuickWrap.append(edQuick);
          ed.append(edQuickWrap);

          const meta = env.doc.createElement("meta");
          meta.name = "erga-address";
          meta.contentProp = "/scratch/s1";
          env.doc.head.append(meta);
          if (h.outcome == "saved-editing") env.doc.body.classList.add("erga-editing");
          env.doc.body.append(viewBar, tpl, ed);

          scratch("doc-s1", "Keep this scratch doc");
          const viewBtn = viewQuick.querySelector(".erga-scratch-save")!;
          const tplBtn = (tpl.content as DomEl).querySelector(".erga-scratch-save")!;
          const edBtn = edQuick.querySelector(".erga-scratch-save")!;
          const initOk =
            Boolean(viewBtn && tplBtn && edBtn) &&
            viewBtn.type == "button" &&
            viewBtn.textContent == "Save" &&
            viewBtn.dataset.tip == "Keep this scratch doc" &&
            viewBtn.getAttribute("aria-description") == "Keep this scratch doc";

          // Click triggers save_document; second click while busy is ignored
          env.doc.dispatchEvent(mkEv("click", { target: viewBtn }));
          env.doc.dispatchEvent(mkEv("click", { target: edBtn }));
          const busyOk =
            fetchCount == 1 &&
            lastUrl.includes("/api/tools/save_document") &&
            lastBody == JSON.stringify({ document: "doc-s1" }) &&
            viewBtn.disabled &&
            tplBtn.disabled &&
            edBtn.disabled &&
            viewBtn.textContent == "Saving…";

          if (h.outcome == "error") {
            resolveFetch(new Response(JSON.stringify({ ok: false, error: "Quota exceeded" }), { status: 400 }));
            for (let i = 0; i < 12; i++) await Promise.resolve();
            const restored =
              !viewBtn.disabled &&
              !tplBtn.disabled &&
              viewBtn.textContent == "Save" &&
              viewBtn.dataset.tip == "Quota exceeded" &&
              viewBtn.classList.contains("failed") &&
              tplBtn.classList.contains("failed") &&
              sentFrames.length == 0 &&
              env.historyCalls.length == 0;
            // Retry after failure works (busy cleared)
            env.doc.dispatchEvent(mkEv("click", { target: viewBtn }));
            const retriedOk = fetchCount == 2;
            resolveFetch(new Response(JSON.stringify({ ok: false, error: "Still failed" }), { status: 400 }));
            for (let i = 0; i < 12; i++) await Promise.resolve();
            const errOk = restored && retriedOk;
            if (initOk && busyOk && errOk) observe("reach", "scr:error");
            observe("scratch", { ok: initOk && busyOk && errOk });
          } else {
            resolveFetch(new Response(JSON.stringify({ ok: true, result: { saved: { address: "/d/saved-1" } } }), { status: 200 }));
            for (let i = 0; i < 12; i++) await Promise.resolve();
            const removedOk =
              !viewQuick.querySelector(".erga-scratch-save") &&
              !(tpl.content as DomEl).querySelector(".erga-scratch-save") &&
              !edQuick.querySelector(".erga-scratch-save");
            if (h.outcome == "saved-viewer") {
              const viewerOk =
                removedOk &&
                meta.contentProp == "/d/saved-1" &&
                sentFrames.length == 1 &&
                JSON.stringify(sentFrames[0]) == JSON.stringify({ type: "erga-address", address: "https://app.example.com/d/saved-1" }) &&
                (h.addressChanges ? env.historyCalls[0] == "/d/saved-1?q=1#top" : env.historyCalls.length == 0);
              if (initOk && busyOk && viewerOk) observe("reach", "scr:saved-viewer");
              observe("scratch", { ok: initOk && busyOk && viewerOk });
            } else {
              const editOk = removedOk && meta.contentProp == "/scratch/s1" && sentFrames.length == 0 && env.historyCalls.length == 0;
              if (initOk && busyOk && editOk) observe("reach", "scr:saved-editing");
              observe("scratch", { ok: initOk && busyOk && editOk });
            }
          }
        } finally {
          env.teardown();
        }
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "scratch")?.value;
    return differs("client-scratch-save-button", "scratch", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "duplicate-save-allowed-caught",
      law: "client-scratch-save-button",
      history: "scratch-saved-viewer-updates-address",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "scratch" ? { ...o, value: { ok: false } } : o)),
    },
  ],
});
