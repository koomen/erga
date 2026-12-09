// Module oracle for client/viewer/ (nav.ts, band.ts, plus ./viewer-full-find.ts for full.ts & find.ts):
//   - client.viewer.nav: same-origin favicon rewrite, erga-go userActivation & noopener, page/hash history sync
//   - client.viewer.band: CSS url() allowlist sanitizer, Blob image/* validation & URL revocation, tile/edge canvas, room/seat/band

import { Arbitrary, Schema } from "effect";
import { mountBand } from "../../../client/viewer/band.ts";
import { mountNav } from "../../../client/viewer/nav.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { createViewerEnv, makeEvent } from "./viewer-dom-harness.ts";
import "./viewer-full-find.ts";
import "./viewer-live-edit.ts";
import "./viewer-zoom-boot.ts";

// ================================================================ 1. client/viewer/nav.ts

const NavHistorySchema = Schema.Struct({
  hasInitialPageMeta: Schema.Boolean,
  hasIconBase: Schema.Boolean,
  navTarget: Schema.Literals(["", "index.html", "guide/intro.html", "sub/index.html", "my page/a b.html"]),
  headTitle: Schema.Literals(["Untitled", "My Slide Deck", ""]),
  iconKind: Schema.Literals(["none", "pages-same-origin", "external"]),
  hashPush: Schema.Boolean,
  goKind: Schema.Literals(["same-origin", "same-origin-new-tab", "cross-origin", "blocked-no-activation"]),
  untrustedAttempt: Schema.Boolean,
});
type NavHistory = typeof NavHistorySchema.Type;

defineOracle({
  id: "client.viewer.nav",
  owns: ["client/viewer/nav.ts"],
  law: {
    id: "viewer-nav-protocol",
    statement:
      "mountNav syncs erga-page/address/history/pencil href, rewrites same-origin document favicons through iconBase and restores Erga's icon on empty icon, pushes or replaces hashes, and guards erga-go by userActivation and noopener,noreferrer for cross-origin or new tabs.",
    authority: "client/viewer/nav.ts",
  },
  arbitrary: Arbitrary.schema(NavHistorySchema),
  histories: {
    fixedSeeds: [3301, 3302],
    runs: 25,
    fixed: [
      {
        name: "nav-rewrite-favicon-cross-origin-go",
        enters: ["nav:favicon-rewritten", "nav:go-new-tab"],
        history: {
          hasInitialPageMeta: false,
          hasIconBase: true,
          navTarget: "my page/a b.html",
          headTitle: "My Slide Deck",
          iconKind: "pages-same-origin",
          hashPush: true,
          goKind: "cross-origin",
          untrustedAttempt: true,
        },
      },
      {
        name: "nav-untitled-restore-icon-same-origin-assign",
        enters: ["nav:icon-restored", "nav:go-assign"],
        history: {
          hasInitialPageMeta: true,
          hasIconBase: true,
          navTarget: "sub/index.html",
          headTitle: "Untitled",
          iconKind: "none",
          hashPush: false,
          goKind: "same-origin",
          untrustedAttempt: false,
        },
      },
      {
        name: "nav-blocked-no-activation-external-icon",
        enters: ["nav:go-blocked"],
        history: {
          hasInitialPageMeta: true,
          hasIconBase: false,
          navTarget: "",
          headTitle: "",
          iconKind: "pages-same-origin",
          hashPush: false,
          goKind: "blocked-no-activation",
          untrustedAttempt: true,
        },
      },
      {
        name: "nav-same-origin-explicit-new-tab",
        enters: ["nav:go-new-tab"],
        history: {
          hasInitialPageMeta: true,
          hasIconBase: true,
          navTarget: "guide/intro.html",
          headTitle: "My Slide Deck",
          iconKind: "external",
          hashPush: true,
          goKind: "same-origin-new-tab",
          untrustedAttempt: false,
        },
      },
    ],
  },
  states: ["nav:favicon-rewritten", "nav:icon-restored", "nav:go-new-tab", "nav:go-assign", "nav:go-blocked"],
  model: (h: NavHistory) => {
    const suffix = (f: string) => {
      let s = f.replace(/\.html$/i, "");
      s = s == "index" ? "" : s.replace(/\/index$/, "");
      return s ? "/" + s.split("/").map(encodeURIComponent).join("/") : "";
    };
    const initPage = h.hasInitialPageMeta ? "index.html" : "";
    const noOpNav = initPage == h.navTarget || (!h.navTarget && !suffix(initPage));
    const expectedPath = noOpNav ? "/ada/doc" : `/ada/doc${suffix(h.navTarget)}`;
    const expectedTitle = h.headTitle && h.headTitle.toLowerCase() != "untitled" ? h.headTitle : "Doc Meta Title";
    const expectedIconHref =
      h.iconKind == "pages-same-origin"
        ? h.hasIconBase
          ? "/d/doc1/doc/img/fav.png"
          : "https://doc1.pages.example/img/fav.png"
        : h.iconKind == "external"
          ? "https://cdn.example.net/fav.ico"
          : "/erga-default.svg";
    return {
      initialAddressSent: "https://erga.example.com/ada/doc",
      helloAddressSent: true,
      hashChangeMsg: { type: "erga-hash", hash: "#from-browser" },
      pageAddressBeforeNav: "/ada/doc",
      pageAddressAfterNav: expectedPath,
      navReplacedHistory: !noOpNav,
      navHistoryPageState: noOpNav ? null : h.navTarget || null,
      pencilHrefUpdated: noOpNav ? "/ada/doc?edit" : `${expectedPath}?edit`,
      docTitle: expectedTitle,
      pageTitleData: h.headTitle.toLowerCase() == "untitled" ? "" : h.headTitle,
      iconHref: expectedIconHref,
      iconHasType: h.iconKind == "none",
      hashOp: h.hashPush ? "push" : "replace",
      hashSkippedDuplicate: true,
      goOpened:
        h.goKind == "cross-origin"
          ? [{ url: "https://other.example.org/x", target: "_blank", features: "noopener,noreferrer" }]
          : h.goKind == "same-origin-new-tab"
            ? [{ url: "https://erga.example.com/bob/note", target: "_blank", features: "noopener,noreferrer" }]
            : [],
      goAssigned: h.goKind == "same-origin" ? ["https://erga.example.com/bob/note"] : [],
      untrustedIgnored: true,
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        const env = createViewerEnv({
          origin: "https://erga.example.com",
          pathname: "/ada/doc",
          search: "?edit",
          hash: "#top",
          address: "/ada/doc",
          page: h.hasInitialPageMeta ? "index.html" : undefined,
          title: "Doc Meta Title",
          pagesOrigin: "https://doc1.pages.example/",
          userActive: h.goKind != "blocked-no-activation",
        });
        try {
          const icon = env.doc.createElement("link");
          icon.rel = "icon";
          icon.type = "image/svg+xml";
          icon.href = "/erga-default.svg";
          env.doc.head.appendChild(icon);

          const viewBtns = env.doc.createElement("div");
          viewBtns.className = "erga-view-buttons";
          const pencil = env.doc.createElement("a");
          pencil.setAttribute("aria-pressed", "true");
          pencil.href = "/ada/doc?edit";
          viewBtns.appendChild(pencil);
          env.doc.body.appendChild(viewBtns);

          mountNav(h.hasIconBase ? "/d/doc1/doc/" : undefined);

          const initialAddr = (env.sent[0]?.msg as { type: string; address: string } | undefined)?.address;
          const pageAddressBeforeNav = (window as unknown as { ergaPageAddress(): string }).ergaPageAddress();

          // Invalid & untrusted messages must be ignored completely
          env.dispatchPageMessage({ type: "erga-unknown" }, true);
          if (h.untrustedAttempt) {
            env.dispatchPageMessage({ type: "erga-go", url: "https://evil.example/hijack" }, false);
            env.dispatchPageMessage({ type: "erga-nav", path: "hijack.html" }, false);
            env.dispatchPageMessage({ type: "erga-head", title: "Hijacked", icon: "https://evil.example/x.ico" }, false);
          }

          // erga-hello resends address
          env.sent.length = 0;
          env.dispatchPageMessage({ type: "erga-hello", deep: false });
          const helloMsg = env.sent[0]?.msg as { type: string; address: string } | undefined;
          const helloAddressSent =
            env.sent.length == 1 && helloMsg?.type == "erga-address" && helloMsg.address == "https://erga.example.com/ada/doc";

          // hashchange forwards hash
          env.sent.length = 0;
          env.locationObj.hash = "#from-browser";
          env.dispatchWindow(makeEvent("hashchange"));
          const hashChangeMsg = env.sent[0]?.msg as { type: string; hash: string } | undefined;

          // erga-nav
          env.historyOps.length = 0;
          env.dispatchPageMessage({ type: "erga-nav", path: h.navTarget });
          const navReplacedHistory = env.historyOps.length == 1 && env.historyOps[0]!.op == "replace";
          const navHistoryPageState = navReplacedHistory ? ((env.historyOps[0]!.state as { ergaPage?: string }).ergaPage ?? null) : null;
          const pageAddressAfterNav = (window as unknown as { ergaPageAddress(): string }).ergaPageAddress();

          // erga-head: set custom icon first if testing restore to Erga icon
          if (h.iconKind == "none") {
            env.dispatchPageMessage({ type: "erga-head", title: "Temp", icon: "https://cdn.example.net/temp.ico" });
          }
          const iconUrl =
            h.iconKind == "pages-same-origin"
              ? "https://doc1.pages.example/img/fav.png"
              : h.iconKind == "external"
                ? "https://cdn.example.net/fav.ico"
                : "";
          env.dispatchPageMessage({ type: "erga-head", title: h.headTitle, icon: iconUrl });
          const curLink = env.doc.querySelector('link[rel="icon"]');
          if (h.iconKind == "pages-same-origin" && h.hasIconBase && curLink?.href == "/d/doc1/doc/img/fav.png")
            observe("reach", "nav:favicon-rewritten");
          if (h.iconKind == "none" && curLink?.href == "/erga-default.svg") observe("reach", "nav:icon-restored");

          // erga-hash (changed + duplicate skipped)
          env.historyOps.length = 0;
          env.dispatchPageMessage({ type: "erga-hash", hash: "#sec-2", push: h.hashPush });
          const hashOp = env.historyOps[0]?.op;
          env.dispatchPageMessage({ type: "erga-hash", hash: "#sec-2", push: true });
          const hashSkippedDuplicate = env.historyOps.length == 1;

          // erga-go
          if (h.goKind == "cross-origin") {
            env.dispatchPageMessage({ type: "erga-go", url: "https://other.example.org/x" });
          } else if (h.goKind == "same-origin-new-tab") {
            env.dispatchPageMessage({ type: "erga-go", url: "https://erga.example.com/bob/note", tab: "new" });
          } else {
            env.dispatchPageMessage({ type: "erga-go", url: "https://erga.example.com/bob/note" });
          }
          if (env.opened.length) observe("reach", "nav:go-new-tab");
          else if (env.assigned.length) observe("reach", "nav:go-assign");
          else observe("reach", "nav:go-blocked");

          observe("nav", {
            initialAddressSent: initialAddr,
            helloAddressSent,
            hashChangeMsg,
            pageAddressBeforeNav,
            pageAddressAfterNav,
            navReplacedHistory,
            navHistoryPageState,
            pencilHrefUpdated: pencil.getAttribute("href") ?? "",
            docTitle: env.doc.title,
            pageTitleData: env.doc.documentElement.dataset.pageTitle ?? "",
            iconHref: curLink?.href ?? "",
            iconHasType: Boolean(curLink?.hasAttribute("type")),
            hashOp,
            hashSkippedDuplicate,
            goOpened: env.opened,
            goAssigned: env.assigned,
            untrustedIgnored: env.doc.title != "Hijacked" && !env.opened.some((o) => o.url.includes("evil.example")),
          });
        } finally {
          env.teardown();
        }
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "nav")?.value;
    return differs("viewer-nav-protocol", "nav", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "missing-noopener-on-external-go-caught",
      law: "viewer-nav-protocol",
      history: "nav-rewrite-favicon-cross-origin-go",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "nav"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  goOpened: [{ url: "https://other.example.org/x", target: "_blank", features: "" }],
                },
              }
            : o
        ),
    },
  ],
});

// ================================================================ 2. client/viewer/band.ts

const CanvasCaseSchema = Schema.Literals([
  "gradient-tile",
  "gradient-edges-fixed",
  "blob-image-ok",
  "blob-non-image-none",
  "attack-external-url",
  "attack-backslash-escape",
  "attack-unknown-fn",
  "attack-comment-split-paren",
  "attack-css-unsupported",
  "clear-null",
]);
type CanvasCase = typeof CanvasCaseSchema.Type;

const BandHistorySchema = Schema.Struct({
  canvasCase: CanvasCaseSchema,
  seat: Schema.Literals(["under", "below", "whole"]),
  earlySeatBlocked: Schema.Boolean,
  frameScale: Schema.Literals([1, 2]),
  storageThrows: Schema.Boolean,
});
type BandHistory = typeof BandHistorySchema.Type;

function isAttackCanvas(c: CanvasCase): boolean {
  return (
    c == "attack-external-url" ||
    c == "attack-backslash-escape" ||
    c == "attack-unknown-fn" ||
    c == "attack-comment-split-paren" ||
    c == "attack-css-unsupported"
  );
}

defineOracle({
  id: "client.viewer.band",
  owns: ["client/viewer/band.ts"],
  law: {
    id: "viewer-band-canvas-sanitizer",
    statement:
      "mountBand rejects external URLs, CSS escapes, non-allowlisted functions, and non-image blobs in canvas backgrounds, revokes prior blob URLs, renders exact tile vs 5-edge layers, caches gradient-only canvases, and syncs room insets, seat classes, scroll transforms, and band color.",
    authority: "client/viewer/band.ts",
  },
  arbitrary: Arbitrary.schema(BandHistorySchema),
  histories: {
    fixedSeeds: [3303, 3304],
    runs: 25,
    fixed: [
      {
        name: "band-gradient-tile-below",
        enters: ["canvas:painted", "canvas:tiled"],
        history: { canvasCase: "gradient-tile", seat: "below", earlySeatBlocked: false, frameScale: 2, storageThrows: false },
      },
      {
        name: "band-gradient-edges-fixed-whole",
        enters: ["canvas:painted", "canvas:edges"],
        history: { canvasCase: "gradient-edges-fixed", seat: "whole", earlySeatBlocked: true, frameScale: 1, storageThrows: false },
      },
      {
        name: "band-blob-image-and-revoke",
        enters: ["canvas:painted", "canvas:blob-used"],
        history: { canvasCase: "blob-image-ok", seat: "under", earlySeatBlocked: false, frameScale: 1, storageThrows: false },
      },
      {
        name: "band-blob-non-image-becomes-none",
        enters: ["canvas:painted"],
        history: { canvasCase: "blob-non-image-none", seat: "under", earlySeatBlocked: false, frameScale: 1, storageThrows: false },
      },
      {
        name: "band-attack-external-url-blocked",
        enters: ["canvas:blocked"],
        history: { canvasCase: "attack-external-url", seat: "below", earlySeatBlocked: false, frameScale: 1, storageThrows: false },
      },
      {
        name: "band-attack-backslash-blocked",
        enters: ["canvas:blocked"],
        history: { canvasCase: "attack-backslash-escape", seat: "under", earlySeatBlocked: false, frameScale: 1, storageThrows: false },
      },
      {
        name: "band-attack-unknown-fn-blocked",
        enters: ["canvas:blocked"],
        history: { canvasCase: "attack-unknown-fn", seat: "under", earlySeatBlocked: false, frameScale: 1, storageThrows: false },
      },
      {
        name: "band-attack-comment-split-blocked",
        enters: ["canvas:blocked"],
        history: { canvasCase: "attack-comment-split-paren", seat: "under", earlySeatBlocked: false, frameScale: 1, storageThrows: false },
      },
      {
        name: "band-attack-css-unsupported-blocked",
        enters: ["canvas:blocked"],
        history: { canvasCase: "attack-css-unsupported", seat: "under", earlySeatBlocked: false, frameScale: 1, storageThrows: true },
      },
      {
        name: "band-clear-null",
        enters: ["canvas:cleared"],
        history: { canvasCase: "clear-null", seat: "whole", earlySeatBlocked: false, frameScale: 1, storageThrows: false },
      },
    ],
  },
  states: ["canvas:painted", "canvas:tiled", "canvas:edges", "canvas:blob-used", "canvas:blocked", "canvas:cleared"],
  model: (h: BandHistory) => {
    const blockedOrClear = isAttackCanvas(h.canvasCase) || h.canvasCase == "clear-null";
    const childCount = blockedOrClear ? 0 : h.canvasCase == "gradient-tile" ? 1 : 6;
    const isBlobImg = h.canvasCase == "blob-image-ok";
    const isNonImgBlob = h.canvasCase == "blob-non-image-none";
    const isFixed = h.canvasCase == "gradient-edges-fixed";
    const expectedScale = blockedOrClear ? 1 : h.frameScale;
    const expectedTransform = blockedOrClear
      ? ""
      : isFixed
        ? expectedScale == 1
          ? ""
          : ` scale(${expectedScale})`
        : expectedScale == 1
          ? "translate(-10px, -20px)"
          : `translate(${-10 * expectedScale}px, ${-20 * expectedScale}px) scale(${expectedScale})`;
    const seatClass = h.earlySeatBlocked ? "erga-fills" : h.seat == "below" ? "erga-fills" : h.seat == "whole" ? "erga-whole" : "";
    const seatStored = h.storageThrows || h.earlySeatBlocked ? null : h.seat == "under" ? null : h.seat;
    const cachedCanvas = !h.storageThrows && !isBlobImg && !isNonImgBlob && h.canvasCase != "clear-null";
    const expectedBgImg =
      h.canvasCase == "gradient-tile"
        ? "repeating-linear-gradient(rgb(1,2,3), oklch(0.5 0.1 10))"
        : h.canvasCase == "gradient-edges-fixed"
          ? "radial-gradient(red, blue)"
          : h.canvasCase == "blob-image-ok"
            ? 'url("blob:https://erga.example.com/1")'
            : h.canvasCase == "blob-non-image-none"
              ? "none"
              : "";
    return {
      restoredFromStorage: !h.storageThrows,
      originOk: true,
      childCount,
      layoutGeometryOk: true,
      renderedBgImage: expectedBgImg,
      blobCreated: isBlobImg ? 1 : 0,
      blobRevokedAfterClear: isBlobImg ? 1 : 0,
      transformAfterScroll: expectedTransform,
      cachedCanvasPresent: cachedCanvas,
      seatClass,
      seatStored,
      roomSentInsetTop: Math.round((56 / h.frameScale) * 100) / 100,
      roomDedupedAndResizeSent: true,
      bandPaintedAndUnwaited: true,
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        const key = "erga:canvas:v1:d-band";
        const seatKey = "erga:seat:v1:d-band";
        const env = createViewerEnv({
          docId: "d-band",
          frameScale: h.frameScale,
          storageThrows: h.storageThrows,
          initialStorage: {
            [key]: JSON.stringify({
              image: "linear-gradient(red, blue)",
              color: "rgb(1,2,3)",
              size: "cover",
              position: "0 0",
              repeat: "no-repeat",
              x: 0,
              y: 0,
              w: 100,
              h: 100,
              tile: true,
            }),
          },
        });
        try {
          env.computedPadding = { left: "10px", right: "20px" };
          env.cssRejects.add("background-image:linear-gradient(invalid)");
          env.doc.documentElement.classList.add("erga-band-wait");
          if (h.earlySeatBlocked) env.doc.documentElement.classList.add("erga-fills");

          const room = env.doc.createElement("div");
          room.className = "erga-canvas";
          const sheet = env.doc.createElement("div");
          room.appendChild(sheet);
          env.doc.body.appendChild(room);

          mountBand();
          const restoredFromStorage = sheet.children.length == 1;

          // Room dedup on unchanged mutation, resend on erga-hello, and update on resize
          const firstRoom = env.sent.find((s) => (s.msg as { type: string }).type == "erga-room")?.msg as {
            type: string;
            px: number;
            inset: { top: number; left: number; right: number };
          };
          const countBefore = env.sent.length;
          env.triggerMutation();
          const countAfterSame = env.sent.length;
          env.dispatchPageMessage({ type: "erga-hello", deep: false });
          const countAfterHello = env.sent.length;
          env.computedPadding = { left: "24px", right: "20px" };
          env.dispatchWindow(makeEvent("resize"));
          const roomDedupedAndResizeSent =
            countAfterSame == countBefore && countAfterHello == countBefore + 1 && env.sent.length == countAfterHello + 1;

          // Seat message (+ storage update)
          env.dispatchPageMessage({ type: "erga-seat", seat: h.seat, early: h.earlySeatBlocked });
          const seatClass = env.doc.documentElement.classList.contains("erga-fills")
            ? "erga-fills"
            : env.doc.documentElement.classList.contains("erga-whole")
              ? "erga-whole"
              : "";
          const seatStored = h.storageThrows ? null : (env.storage.get(seatKey) ?? null);

          // Scroll BEFORE sending canvas so blocked/clear cases MUST call scrolled() to clear stale transform!
          env.dispatchPageMessage({ type: "erga-scroll", y: 20, sx: 10, sy: 20 });

          // Build canvas payload
          let payload: Record<string, unknown> | null = null;
          if (h.canvasCase == "gradient-tile") {
            payload = {
              image: "repeating-linear-gradient(rgb(1,2,3), oklch(0.5 0.1 10))",
              color: "#fff",
              size: "auto",
              position: "0 0",
              repeat: "repeat",
              x: 4,
              y: 8,
              w: 200,
              h: 100,
              tile: true,
              fixed: false,
            };
          } else if (h.canvasCase == "gradient-edges-fixed") {
            payload = {
              image: "radial-gradient(red, blue)",
              color: "#000",
              size: "cover",
              position: "center",
              repeat: "no-repeat",
              x: Number.NaN,
              y: 10,
              w: 300,
              h: 200,
              tile: false,
              fixed: true,
            };
          } else if (h.canvasCase == "blob-image-ok") {
            payload = {
              image: 'url("erga-file:0")',
              color: "#111",
              size: "cover",
              position: "0 0",
              repeat: "no-repeat",
              x: 5,
              y: 6,
              w: 0,
              h: 0,
              tile: false,
              fixed: false,
              files: [new Blob(["png"], { type: "image/png" })],
            };
          } else if (h.canvasCase == "blob-non-image-none") {
            payload = {
              image: 'url("erga-file:0")',
              color: "#111",
              size: "cover",
              position: "0 0",
              repeat: "no-repeat",
              x: 0,
              y: 0,
              w: 100,
              h: 100,
              tile: false,
              fixed: false,
              files: [new Blob(["<script>"], { type: "text/html" })],
            };
          } else if (h.canvasCase == "attack-external-url") {
            payload = { image: 'url("https://evil.example/leak.png")', x: 0, y: 0, w: 100, h: 100 };
          } else if (h.canvasCase == "attack-backslash-escape") {
            payload = { image: 'ur\\6c("https://evil.example/leak.png")', x: 0, y: 0, w: 100, h: 100 };
          } else if (h.canvasCase == "attack-unknown-fn") {
            payload = { image: "var(--evil)", x: 0, y: 0, w: 100, h: 100 };
          } else if (h.canvasCase == "attack-comment-split-paren") {
            payload = { image: 'linear-gradient/*x*/("https://evil.example/a")', x: 0, y: 0, w: 100, h: 100 };
          } else if (h.canvasCase == "attack-css-unsupported") {
            payload = { image: "linear-gradient(invalid)", x: 0, y: 0, w: 100, h: 100 };
          }

          env.dispatchPageMessage({ type: "erga-canvas", canvas: payload });
          const childCount = sheet.children.length;
          const transformAfterScroll = sheet.style.transform;
          const first = sheet.children[0];
          const renderedBgImage = first?.style.backgroundImage ?? "";

          // Verify exact geometry & style of painted tile vs 5-edge layers
          let layoutGeometryOk = true;
          if (h.canvasCase == "gradient-tile" && first) {
            layoutGeometryOk =
              first.tagName == "I" &&
              first.style.left == "4px" &&
              first.style.top == "8px" &&
              first.style.width == "200px" &&
              first.style.height == "100px" &&
              first.style.padding == "4000px" &&
              first.style.margin == "-4000px" &&
              first.style.backgroundColor == "#fff" &&
              first.style.backgroundSize == "auto" &&
              first.style.backgroundPosition == "0 0" &&
              first.style.backgroundRepeat == "repeat";
          } else if (h.canvasCase == "gradient-edges-fixed" && first) {
            const edges = sheet.children.slice(1);
            // x=NaN -> 0px, y=10, w=300, h=200
            layoutGeometryOk =
              first.tagName == "I" &&
              first.style.left == "0px" &&
              first.style.top == "10px" &&
              first.style.width == "300px" &&
              first.style.height == "200px" &&
              first.style.paddingBottom == "4000px" &&
              edges.length == 5 &&
              edges.every((b) => b.tagName == "B" && b.children[0]?.tagName == "I") &&
              // top edge: [NaN->0, 9, 300, 1, 0, "50% 100%", "scaleY(4000)"]
              edges[0]!.style.left == "0px" &&
              edges[0]!.style.top == "9px" &&
              edges[0]!.style.width == "300px" &&
              edges[0]!.style.height == "1px" &&
              edges[0]!.style.transformOrigin == "50% 100%" &&
              edges[0]!.style.transform == "scaleY(4000)" &&
              edges[0]!.children[0]!.style.left == "0px" &&
              // left edge: [NaN->0, 10, 1, 200, 0, "100% 50%", "scaleX(4000)"]
              edges[1]!.style.top == "10px" &&
              edges[1]!.style.width == "1px" &&
              edges[1]!.style.height == "200px" &&
              edges[1]!.style.transformOrigin == "100% 50%" &&
              edges[1]!.style.transform == "scaleX(4000)" &&
              // right edge: [NaN->0, 10, 1, 200, -299, "0 50%", "scaleX(4000)"]
              edges[2]!.style.transformOrigin == "0 50%" &&
              edges[2]!.style.transform == "scaleX(4000)" &&
              edges[2]!.children[0]!.style.left == "-299px" &&
              // top-left corner: [NaN->0, 9, 1, 1, 0, "100% 100%", "scale(4000)"]
              edges[3]!.style.top == "9px" &&
              edges[3]!.style.transformOrigin == "100% 100%" &&
              edges[3]!.style.transform == "scale(4000)" &&
              // top-right corner: [NaN->0, 9, 1, 1, -299, "0 100%", "scale(4000)"]
              edges[4]!.style.top == "9px" &&
              edges[4]!.style.transformOrigin == "0 100%" &&
              edges[4]!.style.transform == "scale(4000)" &&
              edges[4]!.children[0]!.style.left == "-299px";
          } else if (h.canvasCase == "blob-image-ok" && first) {
            const edges = sheet.children.slice(1);
            // x=5, y=6, w=0->1, h=0->1: check exact finite coords x-1=4, x+w=6, y-1=5!
            layoutGeometryOk =
              first.style.left == "5px" &&
              first.style.top == "6px" &&
              first.style.width == "1px" &&
              first.style.height == "1px" &&
              edges[0]!.style.left == "5px" &&
              edges[0]!.style.top == "5px" &&
              edges[1]!.style.left == "4px" &&
              edges[1]!.style.top == "6px" &&
              edges[2]!.style.left == "6px" &&
              edges[3]!.style.left == "4px" &&
              edges[3]!.style.top == "5px" &&
              edges[4]!.style.left == "6px" &&
              edges[4]!.style.top == "5px";
          }

          const cachedCanvasPresent = !h.storageThrows && env.storage.has(key);
          const blobCreated = env.createdUrls.length;

          if (childCount > 0) {
            observe("reach", "canvas:painted");
            if (childCount == 1) observe("reach", "canvas:tiled");
            else observe("reach", "canvas:edges");
            if (blobCreated > 0) observe("reach", "canvas:blob-used");
          } else if (h.canvasCase == "clear-null") {
            observe("reach", "canvas:cleared");
          } else {
            observe("reach", "canvas:blocked");
          }

          // Sending null clears previous blob URLs cleanly
          if (blobCreated > 0) env.dispatchPageMessage({ type: "erga-canvas", canvas: null });
          const blobRevokedAfterClear = env.revokedUrls.length;

          // erga-band + rAF removes erga-band-wait (and untrusted/unknown messages ignored)
          env.dispatchPageMessage({ type: "erga-unknown" }, true);
          env.dispatchPageMessage({ type: "erga-band", color: "red" }, false);
          env.dispatchPageMessage({ type: "erga-band", color: "#112233" });
          const stillWaitingBeforeRaf = env.doc.documentElement.classList.contains("erga-band-wait");
          env.flushRaf();
          const bandPaintedAndUnwaited =
            stillWaitingBeforeRaf &&
            !env.doc.documentElement.classList.contains("erga-band-wait") &&
            env.bandCalls.length == 1 &&
            env.bandCalls[0]?.id == "d-band" &&
            env.bandCalls[0]?.color == "#112233";

          observe("band", {
            restoredFromStorage,
            originOk: sheet.style.transformOrigin == "0 0",
            childCount,
            layoutGeometryOk,
            renderedBgImage,
            blobCreated,
            blobRevokedAfterClear,
            transformAfterScroll,
            cachedCanvasPresent,
            seatClass,
            seatStored,
            roomSentInsetTop: firstRoom?.inset.top ?? -1,
            roomDedupedAndResizeSent,
            bandPaintedAndUnwaited,
          });
        } finally {
          env.teardown();
        }
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "band")?.value;
    return differs("viewer-band-canvas-sanitizer", "band", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "external-url-canvas-bypass-caught",
      law: "viewer-band-canvas-sanitizer",
      history: "band-attack-external-url-blocked",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint == "band" ? { ...o, value: { ...(o.value as Record<string, unknown>), childCount: 1 } } : o)),
    },
  ],
});
