// Oracle for link targets, live scoping and page problems (`shared.browser.link-scope-problems`):
//   - shared/browser/link-target.ts
//   - shared/browser/live-scope.ts
//   - shared/browser/page-problems.ts
//
// Survivors: 78 of the 83 faults that gaps.ts plants in page-problems.ts are caught.
//   - `new URL(pagesUrl, location.href)` as new URL(pagesUrl) (1): the server always writes the files' address whole
//     (server/documents/pages-origin.ts), and a whole address reads the same with or without the page's.
//   - `if (!rawUrl || /srcdoc/.test(rawUrl)) return ""` (2): without it an empty address resolves to the document's
//     folder and about:srcdoc to another origin: "" both times.
//   - `root.origin + base` (1): the tool plants a fault only in a sum of numbers, never in the joining of two texts.
//   - `if (!path || !line)` as true (1): the stack is then read also when nothing is missing, and changes nothing.

import { Arbitrary, Schema } from "effect";
import type { Place } from "../../../contracts/page/reader.ts";
import { editClick, linkTarget, placeOf, publicHref, type EditClick, type LinkTarget } from "../../../shared/browser/link-target.ts";
import {
  diffDigests,
  extractDocPath,
  isPageDoc,
  isStaticResourceInitiator,
  normalizePagePath,
  parseSrcset,
  scopeViewPaths,
  usedChangedPaths,
} from "../../../shared/browser/live-scope.ts";
import { docRelativePath, normalizePageProblem, releaseFile } from "../../../shared/browser/page-problems.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

// ============================================================================
// Oracle 3: Link Targets, Live Scope & Page Problems (`link-target.ts`, `live-scope.ts`, `page-problems.ts`)
// ============================================================================

const EditClickCaseSchema = Schema.Struct({
  kind: Schema.Literals(["page", "file", "erga", "out", "none"]),
  mod: Schema.Boolean,
  shift: Schema.Boolean,
  aux: Schema.Boolean,
  text: Schema.Boolean,
  target: Schema.Literals(["", "_blank", "_self", "_top", "_parent", "custom"]),
  own: Schema.Boolean,
  mailto: Schema.Boolean,
});
type EditClickCase = typeof EditClickCaseSchema.Type;

function makeTarget(kind: EditClickCase["kind"]): LinkTarget {
  if (kind === "page")
    return { kind: "page", path: "about", frame: "https://pages.example.com/tok/about", public: "https://app.example.com/alice/doc/about" };
  if (kind === "file") return { kind: "file" };
  if (kind === "erga") return { kind: "erga", url: "https://app.example.com/documents" };
  if (kind === "out") return { kind: "out", url: "https://other.example.com/" };
  return { kind: "none" };
}

function modelEditClick(c: EditClickCase): "page" | "here" | "tab" | "file" | "stay" | null {
  if (c.text && !c.mod && !c.aux) return null;
  if (c.kind === "file" || c.kind === "none") return c.text ? (c.kind === "file" || c.mailto ? "file" : "stay") : null;
  const t = c.target;
  const tab = c.aux || (c.mod ? c.shift : c.shift || t === "_blank");
  if (!tab && !c.mod && ((t && t !== "_self" && t !== "_top" && t !== "_parent") || c.own)) return null;
  if (c.kind === "page") return tab ? "tab" : "page";
  return tab || c.kind === "out" || (!c.mod && !t) ? "tab" : "here";
}

defineOracle({
  id: "shared.browser.link-scope-problems",
  owns: ["shared/browser/link-target.ts", "shared/browser/live-scope.ts", "shared/browser/page-problems.ts"],
  law: {
    id: "SHARED.BROWSER_LINK_TARGET_LIVE_SCOPE_PROBLEMS",
    statement:
      "placeOf/linkTarget/editClick/publicHref classify document pages vs files vs Erga vs external URLs and strip private erga-* frame params and document tokens; live-scope functions decide page patching vs CSS restyle vs dataPaths vs reload; normalizePageProblem maps doc-relative paths/stacks and drops opaque/own-script noise.",
    authority: "shared/browser/link-target.ts & shared/browser/live-scope.ts & shared/browser/page-problems.ts",
  },
  arbitrary: Arbitrary.schema(EditClickCaseSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    fixed: [
      {
        name: "edit-click-page-in-text",
        enters: ["act-page"],
        history: { kind: "page", mod: true, shift: false, aux: false, text: true, target: "", own: false, mailto: false },
      },
      {
        name: "edit-click-erga-here",
        enters: ["act-here"],
        history: { kind: "erga", mod: true, shift: false, aux: false, text: false, target: "", own: false, mailto: false },
      },
      {
        name: "edit-click-file-and-stay",
        enters: ["act-stay"],
        history: { kind: "none", mod: true, shift: false, aux: false, text: true, target: "", own: false, mailto: false },
      },
      {
        name: "edit-click-external-tab",
        enters: ["act-tab"],
        history: { kind: "out", mod: true, shift: false, aux: false, text: true, target: "", own: false, mailto: false },
      },
      {
        name: "edit-click-mailto-file",
        enters: ["act-file"],
        history: { kind: "none", mod: true, shift: false, aux: false, text: true, target: "", own: false, mailto: true },
      },
      {
        name: "edit-click-plain-text-null",
        enters: ["act-null"],
        history: { kind: "page", mod: false, shift: false, aux: false, text: true, target: "", own: false, mailto: false },
      },
      {
        name: "edit-click-file-in-text",
        enters: ["act-file"],
        history: { kind: "file", mod: true, shift: false, aux: false, text: true, target: "", own: false, mailto: false },
      },
      {
        name: "edit-click-custom-target-null",
        enters: ["act-null"],
        history: { kind: "page", mod: false, shift: false, aux: false, text: false, target: "custom", own: false, mailto: false },
      },
      {
        name: "edit-click-own-hash-null",
        enters: ["act-null"],
        history: { kind: "page", mod: false, shift: false, aux: false, text: false, target: "", own: true, mailto: false },
      },
    ],
  },
  states: ["act-page", "act-here", "act-tab", "act-file", "act-stay", "act-null"],
  reached(c: EditClickCase) {
    const out = modelEditClick(c);
    return new Set([`act-${out ?? "null"}`]);
  },
  model(c: EditClickCase) {
    return {
      editClickOut: modelEditClick(c),
      linkChecks: {
        placeMissingCfg: null,
        placeWrongPrefix: null,
        placeRoot: {
          origin: "https://pages.example.com",
          prefix: "/_d/tok/",
          page: "index.html",
          shell: "https://app.example.com",
          address: "https://app.example.com/alice/doc",
        },
        placeSubpage: "about.html",
        placeFolder: "blog/index.html",
        placeBadPct: "index.html",
        targetMailto: { kind: "none" },
        targetPageWithCleanTail: {
          kind: "page",
          path: "about",
          frame: "https://pages.example.com/_d/tok/about?erga-edit=1&k=2#sec",
          public: "https://app.example.com/alice/doc/about?k=2#sec",
        },
        targetPageNoAddr: {
          kind: "page",
          path: "about",
          frame: "https://pages.example.com/_d/tok/about",
          public: null,
        },
        targetAssetFile: { kind: "file" },
        targetBadPctFile: { kind: "file" },
        targetExternal: { kind: "out", url: "https://other.example.com/x" },
        targetShellHomePage: {
          kind: "page",
          path: "notes.html",
          frame: "https://pages.example.com/_d/tok/notes.html#top",
          public: "https://app.example.com/alice/doc/notes#top",
        },
        targetShellOther: { kind: "erga", url: "https://app.example.com/documents?q=1" },
        targetPagesRootRelativeErga: { kind: "erga", url: "https://app.example.com/settings" },
        hrefEmpty: null,
        hrefBadUrl: null,
        hrefNoPlaceHash: "#top",
        hrefNoPlaceAbs: "https://pages.example.com/_d/tok/about",
        hrefPagePublic: "https://app.example.com/alice/doc/about?k=2#sec",
        hrefPageNoAddrSameHash: "#sec",
        hrefPageNoAddrOther: null,
        hrefFileHidden: null,
        hrefErga: "https://app.example.com/settings",
        hrefOut: "https://other.example.com/z",
        hrefMailto: "mailto:ada@example.com",
        hrefHashNone: "#only",
      },
      scopeChecks: {
        isPageHtml: true,
        isPageMd: true,
        isPageCss: false,
        normNull: "index.html",
        normSlashes: "sub/a.html",
        initFetch: false,
        initXhr: false,
        initBeacon: false,
        initScript: true,
        initNull: true,
        diffNull: null,
        diffChanges: ["added.js", "changed.css", "removed.png"],
        scopeNull: { action: "reload" },
        scopePatch: { action: "patch", assets: ["a.css"] },
        scopeSkipOtherPage: { action: "skip" },
        scopeCheckAssets: { action: "check", paths: ["a.css", "b.js"] },
        extractOk: "sub/my file.css",
        extractWrongOrigin: null,
        extractWrongPrefix: null,
        extractRootEmpty: null,
        extractBadUrl: null,
        srcset: ["a.png", "b.png"],
        usedSkipEmpty: { action: "skip" },
        usedSkipData: { action: "skip", dataPaths: ["data.json"] },
        usedRestyleOnly: { action: "restyle", paths: ["a.css"] },
        usedRestyleWithData: { action: "restyle", paths: ["a.css"], dataPaths: ["data.json"] },
        usedReloadJs: { action: "reload" },
        usedOverflowReload: { action: "reload" },
      },
      problemChecks: {
        relEmpty: "",
        relSrcdoc: "",
        relExternal: "",
        relOutsidePath: "",
        relDecoded: "js/my app.js",
        relBadUrl: "",
        resLink: {
          kind: "resource",
          path: "styles/main.css",
          line: 0,
          message: 'Failed to load stylesheet "styles/main.css"',
          page: "index.html",
        },
        resScriptExternal: {
          kind: "resource",
          path: "",
          line: 0,
          message: 'Failed to load script "https://cdn.example.com/a.js"',
          page: "index.html",
        },
        resImg: 'Failed to load image "pic.png"',
        resOther: 'Failed to load file "font.woff2"',
        // (Pete's, 2026-12-10: a <link rel=modulepreload> of a script was "a stylesheet", and Erga's own release files
        // were the page's problem at once. A link names a script, a stylesheet or an image by its file; a file of Erga's
        // release is on the page's origin, or the library that imports it.)
        resPreload: 'Failed to load script "js/app.js"',
        resIcon: 'Failed to load image "icon.svg"',
        releaseFiles: [true, true, true, false, false, false, false],
        // (Pete's, 2026-12-11: a chunk of the frame's didn't load as a release rolled out, and it was the page's problem,
        // with "Fix with agent". A file of Erga's release is never the page's: Erga recovers it, Live.missed.)
        resRelease: null,
        resSharedPartKept: 'Failed to load stylesheet "/erga/look.css"',
        resOtherOriginKept: 'Failed to load script "https://cdn.example.com/_erga/frame-1a2b.js"',
        resNotALibraryKept: 'Failed to load script "/xrga/room.js"',
        resNoTypeByTag: [
          'Failed to load file "clip.js"',
          'Failed to load file "poster.png"',
          'Failed to load stylesheet "theme"',
          'Failed to load image "LOGO.PNG"',
          'Failed to load stylesheet "http://[::1"',
        ],
        // (What a page says of a file that it typesets: that file's problem at its line; a file outside the document: none.)
        sourceOwn: { kind: "script", path: "paper/main.typ", line: 3, message: "unknown variable: foo", page: "paper/index.html" },
        sourceForeign: null,
        scriptOpaqueDropped: null,
        scriptOpaqueWithFileKept: true,
        scriptResizeDropped: null,
        scriptOwnPrefixDropped: null,
        scriptOwnStackDropped: null,
        scriptFromStack: {
          kind: "script",
          path: "app.js",
          line: 42,
          message: "TypeError: boom",
          page: "index.html",
        },
        scriptFallbackPage: {
          kind: "script",
          path: "about.html",
          line: 0,
          message: "Error: inline",
          page: "about.html",
        },
        scriptNoStack: { kind: "script", path: "index.html", line: 0, message: "Error: late", page: "index.html" },
        scriptFileAndLine: { kind: "script", path: "a.js", line: 12, message: "Error: both", page: "index.html" },
        scriptLineOnly: { kind: "script", path: "app.js", line: 5, message: "Error: line", page: "index.html" },
        scriptFileOnly: { kind: "script", path: "a.js", line: 33, message: "Error: file", page: "index.html" },
      },
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive(c: EditClickCase, observe) {
        const editClickOut = editClick(makeTarget(c.kind), c as EditClick);

        const fakeWin = (pathname: string) => ({ location: { origin: "https://pages.example.com", pathname } }) as unknown as Window;
        const cfg = { shell: "https://app.example.com", prefix: "/_d/tok/", address: "https://app.example.com/alice/doc" };
        const placeRoot = placeOf(fakeWin("/_d/tok/"), cfg);
        const placeNoAddr: Place = { ...placeRoot!, address: null };
        const fakeAnchor = (href: string | null, baseURI = "https://pages.example.com/_d/tok/index.html") =>
          ({ getAttribute: (k: string) => (k === "href" ? href : null), ownerDocument: { baseURI } }) as unknown as Element;

        const linkChecks = {
          placeMissingCfg: placeOf(fakeWin("/_d/tok/"), undefined),
          placeWrongPrefix: placeOf(fakeWin("/other/"), cfg),
          placeRoot,
          placeSubpage: placeOf(fakeWin("/_d/tok/about"), cfg)?.page ?? null,
          placeFolder: placeOf(fakeWin("/_d/tok/blog/"), cfg)?.page ?? null,
          placeBadPct: placeOf(fakeWin("/_d/tok/%E0%A4%A"), cfg)?.page ?? null,
          targetMailto: linkTarget(new URL("mailto:ada@example.com"), placeRoot!),
          targetPageWithCleanTail: linkTarget(new URL("https://pages.example.com/_d/tok/about?erga-edit=1&k=2#sec"), placeRoot!),
          targetPageNoAddr: linkTarget(new URL("https://pages.example.com/_d/tok/about"), placeNoAddr),
          targetAssetFile: linkTarget(new URL("https://pages.example.com/_d/tok/img.png"), placeRoot!),
          targetBadPctFile: linkTarget(new URL("https://pages.example.com/_d/tok/%E0%A4%A"), placeRoot!),
          targetExternal: linkTarget(new URL("https://other.example.com/x"), placeRoot!),
          targetShellHomePage: linkTarget(new URL("https://app.example.com/alice/doc/notes.html#top"), placeRoot!),
          targetShellOther: linkTarget(new URL("https://app.example.com/documents?q=1"), placeRoot!),
          targetPagesRootRelativeErga: linkTarget(new URL("https://pages.example.com/settings"), placeRoot!),
          hrefEmpty: publicHref(fakeAnchor("  "), placeRoot),
          hrefBadUrl: publicHref(fakeAnchor("http://[::1"), placeRoot),
          hrefNoPlaceHash: publicHref(fakeAnchor("#top"), null),
          hrefNoPlaceAbs: publicHref(fakeAnchor("about"), null),
          hrefPagePublic: publicHref(fakeAnchor("about?erga-keep=1&k=2#sec"), placeRoot),
          hrefPageNoAddrSameHash: publicHref(fakeAnchor("index.html#sec"), placeNoAddr),
          hrefPageNoAddrOther: publicHref(fakeAnchor("other.html#sec"), placeNoAddr),
          hrefFileHidden: publicHref(fakeAnchor("img.png"), placeRoot),
          hrefErga: publicHref(fakeAnchor("/settings"), placeRoot),
          hrefOut: publicHref(fakeAnchor("https://other.example.com/z"), placeRoot),
          hrefMailto: publicHref(fakeAnchor("mailto:ada@example.com"), placeRoot),
          hrefHashNone: publicHref(fakeAnchor("#only", "about:blank"), placeRoot),
        };

        const scopeChecks = {
          isPageHtml: isPageDoc("sub/index.HTML"),
          isPageMd: isPageDoc("notes.md"),
          isPageCss: isPageDoc("app.css"),
          normNull: normalizePagePath(null),
          normSlashes: normalizePagePath("///sub/a.html"),
          initFetch: isStaticResourceInitiator("fetch"),
          initXhr: isStaticResourceInitiator("XMLHttpRequest"),
          initBeacon: isStaticResourceInitiator("beacon"),
          initScript: isStaticResourceInitiator("script"),
          initNull: isStaticResourceInitiator(null),
          diffNull: diffDigests(null, { a: "1" }),
          diffChanges: diffDigests(
            { same: "1", "changed.css": "1", "removed.png": "1" },
            { same: "1", "added.js": "2", "changed.css": "2" }
          ),
          scopeNull: scopeViewPaths("index.html", null),
          scopePatch: scopeViewPaths("/index.html", ["index.html", "a.css", "other.html"]),
          scopeSkipOtherPage: scopeViewPaths("index.html", ["other.html", "readme.md"]),
          scopeCheckAssets: scopeViewPaths("index.html", ["a.css", "b.js"]),
          extractOk: extractDocPath(
            "sub/my%20file.css",
            "https://pages.example.com",
            "/_d/tok/",
            "https://pages.example.com/_d/tok/index.html"
          ),
          extractWrongOrigin: extractDocPath(
            "https://other.example.com/_d/tok/a.css",
            "https://pages.example.com",
            "/_d/tok/",
            "https://pages.example.com/_d/tok/"
          ),
          extractWrongPrefix: extractDocPath("/other/a.css", "https://pages.example.com", "/_d/tok/", "https://pages.example.com/_d/tok/"),
          extractRootEmpty: extractDocPath("/_d/tok/", "https://pages.example.com", "/_d/tok/", "https://pages.example.com/_d/tok/"),
          extractBadUrl: extractDocPath("http://[::1", "https://pages.example.com", "/_d/tok/", "https://pages.example.com/_d/tok/"),
          srcset: parseSrcset(" a.png 1x, , b.png 2x "),
          usedSkipEmpty: usedChangedPaths(["x.css"], new Set(["a.css"]), false),
          usedSkipData: usedChangedPaths(["data.json"], new Set(["a.css"]), false, new Set(["data.json"])),
          usedRestyleOnly: usedChangedPaths(["a.css"], new Set(["a.css"]), false),
          usedRestyleWithData: usedChangedPaths(["a.css", "data.json"], new Set(["a.css"]), false, new Set(["data.json"])),
          usedReloadJs: usedChangedPaths(["a.css", "app.js"], new Set(["a.css", "app.js"]), false),
          usedOverflowReload: usedChangedPaths(["app.js"], new Set(), true),
        };

        const pagesUrl = "https://pages.example.com/_d/tok/";
        const base = "/_d/tok/";
        const own = "https://pages.example.com/_erga/";
        const problemChecks = {
          relEmpty: docRelativePath("", base, pagesUrl),
          relSrcdoc: docRelativePath("about:srcdoc", base, pagesUrl),
          relExternal: docRelativePath("https://cdn.example.com/a.js", base, pagesUrl),
          relOutsidePath: docRelativePath("https://pages.example.com/other/a.js", base, pagesUrl),
          relDecoded: docRelativePath("js/my%20app.js", base, pagesUrl),
          relBadUrl: docRelativePath("http://[::1", base, pagesUrl),
          resLink: normalizePageProblem({ kind: "resource", tag: "link", url: "styles/main.css" }, base, pagesUrl, "index.html", own),
          resScriptExternal: normalizePageProblem(
            { kind: "resource", tag: "script", url: "https://cdn.example.com/a.js" },
            base,
            pagesUrl,
            "index.html",
            own
          ),
          resImg: normalizePageProblem({ kind: "resource", tag: "img", url: "pic.png" }, base, pagesUrl, "index.html", own)?.message ?? "",
          resOther:
            normalizePageProblem({ kind: "resource", tag: "audio", url: "font.woff2" }, base, pagesUrl, "index.html", own)?.message ?? "",
          resPreload:
            normalizePageProblem({ kind: "resource", tag: "link", url: "js/app.js" }, base, pagesUrl, "index.html", own)?.message ?? "",
          resIcon:
            normalizePageProblem({ kind: "resource", tag: "link", url: "icon.svg" }, base, pagesUrl, "index.html", own)?.message ?? "",
          // (Which files are Erga's release: the callers hold their problem back until the server answers, Live.missed.)
          releaseFiles: [
            "/_erga/frame-3a2njn1k.js",
            "https://pages.example.com/_erga/chunk-14207ejs.js",
            "/erga/room.js",
            "/erga/look.css",
            "https://cdn.example.com/_erga/frame-1a2b.js",
            "/xrga/room.js",
            "http://[::1",
          ].map((url) => releaseFile(url, "https://pages.example.com", base) != null),
          resRelease: normalizePageProblem(
            { kind: "resource", tag: "link", url: "/_erga/frame-3a2njn1k.js" },
            base,
            pagesUrl,
            "index.html",
            own
          ),
          resSharedPartKept:
            normalizePageProblem({ kind: "resource", tag: "link", url: "/erga/look.css" }, base, pagesUrl, "index.html", own)?.message ??
            "",
          resNotALibraryKept:
            normalizePageProblem({ kind: "resource", tag: "link", url: "/xrga/room.js" }, base, pagesUrl, "index.html", own)?.message ?? "",
          resNoTypeByTag: [
            ["audio", "clip.js"],
            ["video", "poster.png"],
            ["link", "theme"],
            ["link", "LOGO.PNG"],
            ["link", "http://[::1"],
          ].map(([tag, url]) => normalizePageProblem({ kind: "resource", tag, url }, base, pagesUrl, "index.html", own)?.message ?? ""),
          resOtherOriginKept:
            normalizePageProblem(
              { kind: "resource", tag: "link", url: "https://cdn.example.com/_erga/frame-1a2b.js" },
              base,
              pagesUrl,
              "index.html",
              own
            )?.message ?? "",
          sourceOwn: normalizePageProblem(
            { kind: "source", message: "unknown variable: foo", file: "https://pages.example.com/_d/tok/paper/main.typ", line: 3 },
            `${base}paper/`,
            pagesUrl,
            "paper/index.html",
            own
          ),
          sourceForeign: normalizePageProblem(
            { kind: "source", message: "unknown variable: foo", file: "https://other.example/main.typ", line: 3 },
            base,
            pagesUrl,
            "index.html",
            own
          ),
          scriptOpaqueDropped: normalizePageProblem(
            { kind: "script", message: "Script error.", file: "", line: 0, stack: "" },
            base,
            pagesUrl,
            "index.html",
            own
          ),
          scriptOpaqueWithFileKept:
            normalizePageProblem(
              { kind: "script", message: "Script error.", file: "https://pages.example.com/_d/tok/a.js", line: 1, stack: "" },
              base,
              pagesUrl,
              "index.html",
              own
            ) !== null,
          scriptResizeDropped: normalizePageProblem(
            { kind: "script", message: "ResizeObserver loop completed with undelivered notifications.", file: "", line: 0, stack: "" },
            base,
            pagesUrl,
            "index.html",
            own
          ),
          scriptOwnPrefixDropped: normalizePageProblem(
            { kind: "script", message: "TypeError: x", file: `${own}frame.js`, line: 10, stack: "" },
            base,
            pagesUrl,
            "index.html",
            own
          ),
          scriptOwnStackDropped: normalizePageProblem(
            { kind: "script", message: "TypeError: x", file: "", line: 0, stack: `Error\n at ${own}tools.js:12:3` },
            base,
            pagesUrl,
            "index.html",
            own
          ),
          scriptFromStack: normalizePageProblem(
            {
              kind: "script",
              message: "TypeError: boom",
              file: "",
              line: 0,
              // Frames that are not a line of a file of this document: another site's (also at the same path), this
              // site's outside the document, the document's folder itself, a line 0.
              stack: [
                "TypeError: boom",
                " at https://cdn.example.com/libs/vendor/lib.js:9:1",
                " at https://cdn.example.com/_d/tok/evil.js:3:1",
                " at https://pages.example.com/other/x.js:5:5",
                " at https://pages.example.com/_d/tok/:7:1",
                " at https://pages.example.com/_d/tok/zero.js:0:5",
                " at https://pages.example.com/_d/tok/app.js:42:7",
              ].join("\n"),
            },
            base,
            pagesUrl,
            "index.html",
            own
          ),
          scriptFallbackPage: normalizePageProblem(
            { kind: "script", message: "Error: inline", file: "about:srcdoc", line: 0, stack: "" },
            base,
            pagesUrl,
            "about.html",
            own
          ),
          // The error's own file and line are kept; the stack gives only what is missing of the two.
          scriptNoStack: normalizePageProblem(
            { kind: "script", message: "Error: late", file: "", line: 0 },
            base,
            pagesUrl,
            "index.html",
            own
          ),
          scriptFileAndLine: normalizePageProblem(
            { kind: "script", message: "Error: both", file: `${pagesUrl}a.js`, line: 12, stack: ` at ${pagesUrl}b.js:99:1` },
            base,
            pagesUrl,
            "index.html",
            own
          ),
          scriptLineOnly: normalizePageProblem(
            { kind: "script", message: "Error: line", file: "", line: 5, stack: ` at ${pagesUrl}app.js:42:7` },
            base,
            pagesUrl,
            "index.html",
            own
          ),
          scriptFileOnly: normalizePageProblem(
            { kind: "script", message: "Error: file", file: `${pagesUrl}a.js`, line: 0, stack: ` at ${pagesUrl}b.js:33:1` },
            base,
            pagesUrl,
            "index.html",
            own
          ),
        };

        observe("nav", { editClickOut, linkChecks, scopeChecks, problemChecks });
      },
    },
  ],
  check(_c, trace, expected) {
    return differs("SHARED.BROWSER_LINK_TARGET_LIVE_SCOPE_PROBLEMS", "nav", obsOf(trace, "nav"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-leaked-document-file-href",
      law: "SHARED.BROWSER_LINK_TARGET_LIVE_SCOPE_PROBLEMS",
      history: "edit-click-page-in-text",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "nav"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  linkChecks: {
                    ...((o.value as Record<string, unknown>).linkChecks as Record<string, unknown>),
                    hrefFileHidden: "https://pages.example.com/_d/tok/img.png",
                  },
                },
              }
            : o
        );
      },
    },
  ],
  determinism: true,
});
