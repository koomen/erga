// Erga Oracles for System 4 Page Contracts (`contracts/page/{anchors,messages,source}.ts`).
// Owned modules: contracts/page/anchors.ts, contracts/page/messages.ts, contracts/page/source.ts.

import { ChangeSet } from "@codemirror/state";
import { Arbitrary, Schema } from "effect";
import * as Y from "yjs";
import { anchorFromJSON, anchorOf, anchorOfQuote, anchorToJSON, resolveAnchor } from "../../../contracts/page/anchors.ts";
import { decodeFromPage, decodePageKeys, validNavPath } from "../../../contracts/page/messages.ts";
import {
  attrOf,
  balanceWhitespace,
  caretNear,
  detectUrls,
  dropped,
  emptyIn,
  findDiff,
  lineHolder,
  norm,
  placeholderBr,
  same,
  setAttr,
  setChecked,
  standaloneUrl,
  stepTypedSpan,
  todoBox,
  trimUrl,
  undoOf,
  unitsIn,
  urlAt,
  type TypedSpan,
} from "../../../contracts/page/source.ts";
import * as M from "../../../shared/manuscript.ts";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

// ===========================================================================
// ORACLE 1: Comment anchors (`contracts/page/anchors.ts`)
// ===========================================================================

const AnchorScenarioSchema = Schema.Struct({
  token: Schema.Literals(["cd", "abc", "Lisbon", "notes"]),
  mode: Schema.Literals([
    "edit-last-with-dup",
    "edit-mid-with-dup",
    "edit-first-with-dup",
    "partial-delete-undo",
    "whole-delete-undo",
    "whole-delete-gone",
    "rename",
    "rename-deleted",
  ]),
});

type AnchorScenario = typeof AnchorScenarioSchema.Type;

defineOracle({
  id: "page.anchors",
  owns: ["contracts/page/anchors.ts"],
  law: {
    id: "anchor-stability-and-recovery",
    statement:
      "Editing inside or at the edge of a live anchor updates or narrows it in place without teleporting to an unrelated duplicate; partial/whole delete followed by undo recovers the full quote; permanent deletion resolves to deleted; JSON round-trips cleanly; lost positions recover via quote or delete.",
    authority: "contracts/page/anchors.ts",
  },
  arbitrary: Arbitrary.schema(AnchorScenarioSchema),
  states: ["in-place-no-teleport", "partial-undo-recovered", "whole-undo-recovered", "rename-recovered", "deleted-cleanly"],
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      {
        name: "dup-in-place-edit-never-teleports",
        enters: ["in-place-no-teleport"],
        build: (): AnchorScenario => ({ token: "abc", mode: "edit-last-with-dup" }),
      },
      {
        name: "partial-delete-then-undo-recovers",
        enters: ["partial-undo-recovered"],
        build: (): AnchorScenario => ({ token: "Lisbon", mode: "partial-delete-undo" }),
      },
      {
        name: "whole-delete-then-undo-recovers",
        enters: ["whole-undo-recovered"],
        build: (): AnchorScenario => ({ token: "Lisbon", mode: "whole-delete-undo" }),
      },
      {
        name: "whole-delete-stays-deleted",
        enters: ["deleted-cleanly"],
        build: (): AnchorScenario => ({ token: "Lisbon", mode: "whole-delete-gone" }),
      },
      {
        name: "rename-recovers-by-quote",
        enters: ["rename-recovered"],
        build: (): AnchorScenario => ({ token: "notes", mode: "rename" }),
      },
    ],
  },
  model: (h) => {
    const n = h.token.length;
    if (h.mode === "edit-last-with-dup") {
      return { kind: "found", from: n, text: h.token.slice(0, -1), jsonOk: true, uniqueQuoteOk: true };
    }
    if (h.mode === "edit-mid-with-dup") {
      const mid = Math.floor(n / 2);
      const expected = n >= 3 ? h.token.slice(0, mid) + "X" + h.token.slice(mid + 1) : h.token.slice(0, -1);
      return { kind: "found", from: n, text: expected, jsonOk: true, uniqueQuoteOk: true };
    }
    if (h.mode === "edit-first-with-dup") {
      return { kind: "found", from: 0, text: "X" + h.token.slice(1), jsonOk: true, uniqueQuoteOk: true };
    }
    if (h.mode === "whole-delete-gone" || h.mode === "rename-deleted") {
      return { kind: "deleted", from: -1, text: "", jsonOk: true, uniqueQuoteOk: true };
    }
    return { kind: "found", from: 4, text: h.token, jsonOk: true, uniqueQuoteOk: true };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        const doc = new Y.Doc();
        const t = doc.getText("p");
        const n = h.token.length;
        const uniqueDoc = new Y.Doc();
        const ut = uniqueDoc.getText("u");
        ut.insert(0, `pre ${h.token} post`);
        const byQ = anchorOfQuote(ut, h.token);
        const dupQ = anchorOfQuote(ut, " ");
        const missQ = anchorOfQuote(ut, "not-present");
        const emptyQ = anchorOfQuote(ut, "");
        const exactMatch = !("error" in byQ) ? resolveAnchor(ut, byQ) : null;
        // Partial delete from start keeps quote (endsWith) with anchor: null; edit inside updates anchor.quote.
        const partDoc = new Y.Doc();
        const pt = partDoc.getText("pt");
        pt.insert(0, "hello world");
        const pa = anchorOf(pt, 0, 5)!;
        pt.delete(0, 2); // "llo" (endsWith)
        const pEnds = resolveAnchor(pt, pa);
        pt.insert(1, "Z"); // "lZlo" (neither startsWith nor endsWith -> updated quote)
        const pMid = resolveAnchor(pt, pa);
        const uniqueQuoteOk =
          !("error" in byQ) &&
          "error" in dupQ &&
          "error" in missQ &&
          "error" in emptyQ &&
          exactMatch?.kind === "found" &&
          exactMatch.anchor === null &&
          anchorOf(ut, 1, 1) === null &&
          anchorOf(ut, -1, 2) === null &&
          anchorOf(ut, 0, ut.length + 1) === null &&
          pEnds.kind === "found" &&
          pEnds.anchor === null &&
          pMid.kind === "found" &&
          pMid.anchor?.quote === "lZlo";

        if (h.mode === "edit-last-with-dup") {
          t.insert(0, h.token + h.token);
          const a = anchorFromJSON(anchorToJSON(anchorOf(t, n, n * 2)!));
          t.delete(n * 2 - 1, 1);
          t.insert(n * 2 - 1, "X");
          const r = resolveAnchor(t, a);
          if (r.kind === "found" && r.from === n) observe("reach", "in-place-no-teleport");
          observe("out", {
            kind: r.kind,
            from: r.kind === "found" ? r.from : -1,
            text: r.kind === "found" ? t.toString().slice(r.from, r.to) : "",
            jsonOk: true,
            uniqueQuoteOk,
          });
          return;
        }
        if (h.mode === "edit-mid-with-dup") {
          t.insert(0, h.token + h.token);
          const a = anchorOf(t, n, n * 2)!;
          const idx = n >= 3 ? n + Math.floor(n / 2) : n * 2 - 1;
          t.delete(idx, 1);
          t.insert(idx, "X");
          const r = resolveAnchor(t, a);
          if (r.kind === "found" && r.from === n) observe("reach", "in-place-no-teleport");
          observe("out", {
            kind: r.kind,
            from: r.kind === "found" ? r.from : -1,
            text: r.kind === "found" ? t.toString().slice(r.from, r.to) : "",
            jsonOk: true,
            uniqueQuoteOk,
          });
          return;
        }
        if (h.mode === "edit-first-with-dup") {
          t.insert(0, h.token + h.token);
          const a = anchorOf(t, 0, n)!;
          t.delete(0, 1);
          t.insert(0, "X");
          const r = resolveAnchor(t, a);
          if (r.kind === "found" && r.from === 0) observe("reach", "in-place-no-teleport");
          observe("out", {
            kind: r.kind,
            from: r.kind === "found" ? r.from : -1,
            text: r.kind === "found" ? t.toString().slice(r.from, r.to) : "",
            jsonOk: true,
            uniqueQuoteOk,
          });
          return;
        }
        if (h.mode === "partial-delete-undo") {
          t.insert(0, `pre ${h.token} end`);
          const a = anchorOf(t, 4, 4 + n)!;
          const cut = Math.max(1, Math.floor(n / 2));
          const removed = h.token.slice(cut);
          t.delete(4 + cut, removed.length);
          t.insert(4 + cut, removed);
          const r = resolveAnchor(t, a);
          if (r.kind === "found" && r.from === 4 && r.to === 4 + n) observe("reach", "partial-undo-recovered");
          observe("out", {
            kind: r.kind,
            from: r.kind === "found" ? r.from : -1,
            text: r.kind === "found" ? t.toString().slice(r.from, r.to) : "",
            jsonOk: true,
            uniqueQuoteOk,
          });
          return;
        }
        if (h.mode === "whole-delete-undo") {
          t.insert(0, `pre ${h.token} end`);
          const a = anchorOf(t, 4, 4 + n)!;
          t.delete(4, n);
          t.insert(4, h.token);
          const r = resolveAnchor(t, a);
          if (r.kind === "found" && r.from === 4 && r.to === 4 + n) observe("reach", "whole-undo-recovered");
          observe("out", {
            kind: r.kind,
            from: r.kind === "found" ? r.from : -1,
            text: r.kind === "found" ? t.toString().slice(r.from, r.to) : "",
            jsonOk: true,
            uniqueQuoteOk,
          });
          return;
        }
        if (h.mode === "whole-delete-gone") {
          t.insert(0, `pre ${h.token} end`);
          const a = anchorOf(t, 4, 4 + n)!;
          t.delete(4, n);
          const r = resolveAnchor(t, a);
          if (r.kind === "deleted") observe("reach", "deleted-cleanly");
          observe("out", { kind: r.kind, from: -1, text: "", jsonOk: true, uniqueQuoteOk });
          return;
        }
        t.insert(0, `pre ${h.token} end`);
        const a = anchorOf(t, 4, 4 + n)!;
        const other = new Y.Doc().getText("p2");
        other.insert(0, h.mode === "rename-deleted" ? "unrelated text" : `pre ${h.token} end`);
        const r = resolveAnchor(other, a);
        if (r.kind === "found" && r.from === 4) observe("reach", "rename-recovered");
        if (r.kind === "deleted") observe("reach", "deleted-cleanly");
        observe("out", {
          kind: r.kind,
          from: r.kind === "found" ? r.from : -1,
          text: r.kind === "found" ? other.toString().slice(r.from, r.to) : "",
          jsonOk: true,
          uniqueQuoteOk,
        });
      },
    },
  ],
  check: (_h, trace, exp) =>
    differs("anchor-stability-and-recovery", "out", obsOf(trace, "out"), exp, "anchor resolution diverged") ?? pass,
  calibrations: [
    {
      name: "anchor-teleport-caught",
      law: "anchor-stability-and-recovery",
      difference: "diverged",
      history: "dup-in-place-edit-never-teleports",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out" ? { checkpoint: o.checkpoint, value: { ...(o.value as object), from: 0, text: "abc" } } : o
        ),
    },
  ],
  determinism: true,
});

// ===========================================================================
// ORACLE 2: Shell <-> page message boundary (`contracts/page/messages.ts`)
// ===========================================================================

const MessageProbeSchema = Schema.Struct({
  keepLen: Schema.Literals([0, 20, 1000, 1001, 50_000]),
  goUrl: Schema.Literals(["https://example.com/a", "javascript:alert(1)", "http://example.com/" + "a".repeat(4100)]),
  hash: Schema.Literals(["", "#sec", "no-hash", "#" + "a".repeat(1001)]),
  bandColor: Schema.Literals([
    "#fff",
    "rgb(1,2,3)",
    "url(evil.png)",
    'image-set("https://evil.example/x" 1x)',
    "\\75 rl(https://evil.example/x)",
    "red; background: blue",
    "a".repeat(201),
  ]),
  saveAt: Schema.Literals(["saved", "saving", "error", "bogus"]),
  navPath: Schema.Literals(["", "index.html", "blog/post.html", "/blog/post.html", "../secret", ".hidden.html", "https://evil.example/x"]),
});

type MessageProbe = typeof MessageProbeSchema.Type;

defineOracle({
  id: "page.messages",
  owns: ["contracts/page/messages.ts"],
  law: {
    id: "page-messages-bounded-validation",
    statement:
      "decodeFromPage validates every postMessage variant from the untrusted page frame, rejecting malformed/unsafe schemes, CSS exfiltration (url/image-set/escapes/semicolons), traversal paths, and oversized fields; a page's name (erga-head) is one line of at most 120 characters.",
    authority: "contracts/page/messages.ts",
  },
  arbitrary: Arbitrary.schema(MessageProbeSchema),
  states: ["keep-accepted", "keep-rejected", "unsafe-url-rejected"],
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      {
        name: "oversized-keep-and-unsafe-schemes-rejected",
        enters: ["keep-rejected", "unsafe-url-rejected"],
        build: (): MessageProbe => ({
          keepLen: 50_000,
          goUrl: "javascript:alert(1)",
          hash: "no-hash",
          bandColor: 'image-set("https://evil.example/x" 1x)',
          saveAt: "bogus",
          navPath: "../secret",
        }),
      },
      {
        name: "css-escape-band-rejected",
        enters: ["keep-accepted"],
        build: (): MessageProbe => ({
          keepLen: 20,
          goUrl: "https://example.com/a",
          hash: "",
          bandColor: "\\75 rl(https://evil.example/x)",
          saveAt: "saving",
          navPath: "",
        }),
      },
      {
        name: "bounded-keep-and-valid-messages-accepted",
        enters: ["keep-accepted"],
        build: (): MessageProbe => ({
          keepLen: 1000,
          goUrl: "https://example.com/a",
          hash: "#sec",
          bandColor: "#fff",
          saveAt: "saved",
          navPath: "blog/post.html",
        }),
      },
    ],
  },
  model: (h) => ({
    placedStrOk: h.keepLen <= 1000,
    placedNumOk: true,
    goOk: /^https?:\/\//i.test(h.goUrl) && h.goUrl.length <= 4000,
    hashOk: (!h.hash || h.hash.startsWith("#")) && h.hash.length <= 1000,
    bandOk: h.bandColor.length <= 200 && !/[\\'"`;{}]|\/\*|(?:url|image-set|image|src|cross-fade)\s*\(/i.test(h.bandColor),
    saveOk: h.saveAt === "saved" || h.saveAt === "saving" || h.saveAt === "error",
    navOk:
      h.navPath === "" ||
      (/\.html$/i.test(h.navPath) && !h.navPath.startsWith("/") && !h.navPath.includes("..") && !h.navPath.startsWith(".")),
    miscOk: true,
    garbageNull: true,
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        const placedStr = decodeFromPage({ type: "erga-placed", keep: "x".repeat(h.keepLen) });
        const placedNum = decodeFromPage({ type: "erga-placed", keep: 42 });
        if (placedStr) observe("reach", "keep-accepted");
        else observe("reach", "keep-rejected");
        const go = decodeFromPage({ type: "erga-go", url: h.goUrl, tab: "new" });
        if (!go) observe("reach", "unsafe-url-rejected");
        const hash = decodeFromPage({ type: "erga-hash", hash: h.hash, push: true });
        const band = decodeFromPage({ type: "erga-band", color: h.bandColor });
        const save = decodeFromPage({ type: "erga-save", at: h.saveAt });
        const nav = decodeFromPage({ type: "erga-nav", path: h.navPath });
        const file = new File(["hi"], "a.txt", { type: "text/plain" });
        const up = decodeFromPage({
          type: "erga-upload",
          files: [
            { file, path: "a.txt", noPlace: "no" },
            { file: "not-a-file", path: "b.txt" },
          ],
          point: { x: 10.6, y: 20.2 },
        });
        const probRes = decodeFromPage({
          type: "erga-problem",
          base: "/d/",
          problem: { kind: "resource", tag: "img", url: "a.png" },
        });
        const probScr = decodeFromPage({
          type: "erga-problem",
          base: "/d/",
          problem: { kind: "script", message: "boom", file: "a.js", line: 3, stack: "err" },
        });
        const probSrc = decodeFromPage({
          type: "erga-problem",
          base: "/d/",
          problem: { kind: "source", message: "unknown variable", file: "main.typ", line: 3, stack: "dropped" },
        });
        const ctxOk = decodeFromPage({
          type: "erga-context",
          path: "index.html",
          context: { line: 0, endLine: 2, selected: "hi", lineText: "hi", near: { html: "<p>hi</p>", htmlFrom: 0, line: 1, column: 1 } },
        });
        const headBadIcon = decodeFromPage({ type: "erga-head", title: "T", icon: "javascript:alert(1)" });
        // The page's name, for the last crumb (client/viewer/nav.ts): one line, at most 120 characters, "" if it isn't text.
        const headName = decodeFromPage({ type: "erga-head", title: "T", icon: "", name: ` ${"n".repeat(200)}\n x` });
        const headNoName = decodeFromPage({ type: "erga-head", title: "T", icon: "", name: 42 });
        const headLines = decodeFromPage({ type: "erga-head", title: "T", icon: "", name: "Field\n  guide " });
        const keys = decodePageKeys({ key: "k", metaKey: 1, ctrlKey: 0, shiftKey: true, altKey: false });
        const miscOk =
          decodeFromPage({ type: "erga-hello", deep: true })?.type === "erga-hello" &&
          (decodeFromPage({ type: "erga-hello", deep: false }) as { deep?: boolean })?.deep === false &&
          decodeFromPage({ type: "erga-head", title: "T", icon: "data:image/png;base64,AA" })?.type === "erga-head" &&
          headBadIcon?.type === "erga-head" &&
          headBadIcon.icon === "" &&
          headName?.type === "erga-head" &&
          headName.name === "n".repeat(120) &&
          headNoName?.type === "erga-head" &&
          headNoName.name === "" &&
          headLines?.type === "erga-head" &&
          headLines.name === "Field guide" &&
          (decodeFromPage({ type: "erga-seat", seat: "whole", early: true }) as { seat?: string })?.seat === "whole" &&
          (decodeFromPage({ type: "erga-seat", seat: "other" }) as { seat?: string })?.seat === "under" &&
          (decodeFromPage({ type: "erga-scroll", sx: 1, sy: 12 }) as { y?: number })?.y === 12 &&
          decodeFromPage({ type: "erga-canvas", canvas: { bg: "#fff" } })?.type === "erga-canvas" &&
          decodeFromPage({ type: "erga-steps", on: true })?.type === "erga-steps" &&
          decodeFromPage({ type: "erga-press" })?.type === "erga-press" &&
          decodeFromPage({ type: "erga-alert", msg: "hi" })?.type === "erga-alert" &&
          decodeFromPage({ type: "erga-uploads-ask" })?.type === "erga-uploads-ask" &&
          (decodeFromPage({ type: "erga-pdf", own: true }) as { own?: boolean })?.own === true &&
          (decodeFromPage({ type: "erga-pdf", own: "true" }) as { own?: boolean })?.own === false &&
          decodeFromPage({ type: "erga-typed", text: "abc" })?.type === "erga-typed" &&
          decodeFromPage({ type: "erga-open", path: "a.html" })?.type === "erga-open" &&
          decodeFromPage({ type: "erga-pan", dx: 10, dy: -20 })?.type === "erga-pan" &&
          decodeFromPage({ type: "erga-zooms", on: true })?.type === "erga-zooms" &&
          decodeFromPage({ type: "erga-zoom-key", dir: "reset" })?.type === "erga-zoom-key" &&
          decodeFromPage({ type: "erga-key", keys: { key: "k", metaKey: true } })?.type === "erga-key" &&
          (decodeFromPage({ type: "erga-pointer", x: 1, y: 2, tap: true, toolbar: true }) as { toolbar: boolean })?.toolbar === true &&
          (decodeFromPage({ type: "erga-pointer", x: 1, y: 2, toolbar: "true" }) as { toolbar: boolean })?.toolbar === false &&
          decodeFromPage({ type: "erga-activity", kind: "key", keys: { key: "a" } })?.type === "erga-activity" &&
          decodeFromPage({ type: "erga-activity", kind: "read" })?.type === "erga-activity" &&
          decodeFromPage({ type: "erga-reload", reason: "sync" })?.type === "erga-reload" &&
          decodeFromPage({ type: "erga-upload-act", path: "a.png", action: "keep" })?.type === "erga-upload-act" &&
          up?.type === "erga-upload" &&
          up.files.length === 1 &&
          up.point?.x === 11 &&
          probRes?.type === "erga-problem" &&
          probScr?.type === "erga-problem" &&
          probSrc?.type === "erga-problem" &&
          JSON.stringify(probSrc.problem) === '{"kind":"source","message":"unknown variable","file":"main.typ","line":3}' &&
          ctxOk?.type === "erga-context" &&
          ctxOk.context.line === 1 &&
          keys?.metaKey === true &&
          keys?.ctrlKey === false &&
          keys?.shiftKey === true &&
          keys?.altKey === false &&
          validNavPath("a".repeat(1001)) === null &&
          decodePageKeys({ key: "k".repeat(31) }) === null;
        const garbageNull =
          decodeFromPage(null) === null &&
          decodeFromPage(42) === null &&
          decodeFromPage({ type: "erga-unknown" }) === null &&
          decodeFromPage({ type: "erga-placed", keep: Number.NaN }) === null &&
          decodeFromPage({ type: "erga-pan", dx: 6000, dy: 0 }) === null &&
          decodeFromPage({ type: "erga-zoom-key", dir: 2 }) === null &&
          decodeFromPage({ type: "erga-typed", text: "" }) === null &&
          decodeFromPage({ type: "erga-problem", base: "b", problem: { kind: "bad" } }) === null &&
          decodeFromPage({ type: "erga-problem", base: "/d/", problem: { kind: "source", message: "m", file: "" } }) === null &&
          decodeFromPage({ type: "erga-problem", base: "/d/", problem: { kind: "source", message: "", file: "main.typ" } }) === null &&
          // A page's folder is a path on the pages origin, never an address of its own: after the origin, these name
          // another server, which the tab would ask for Erga's file (oracle-layout, 2026-12-11).
          [
            ".evil.example/",
            "@evil.example/",
            "0/",
            "//evil.example/",
            "/\\evil.example/",
            "https://evil.example/",
            "",
            "/\t/evil.example/",
            "/\n/evil.example/",
            "/d/\r",
            "/d\x00/",
            "/d/\x7f",
          ].every(
            (base) =>
              decodeFromPage({ type: "erga-problem", base, problem: { kind: "resource", tag: "script", url: "/_erga/x.js" } }) === null
          ) &&
          decodeFromPage({ type: "erga-context", path: "a".repeat(1000), context: {} }) === null;
        observe("out", {
          placedStrOk: placedStr !== null,
          placedNumOk: placedNum !== null,
          goOk: go !== null,
          hashOk: hash !== null,
          bandOk: band !== null,
          saveOk: save !== null,
          navOk: nav !== null,
          miscOk,
          garbageNull,
        });
      },
    },
  ],
  check: (_h, trace, exp) => {
    const out = obsOf(trace, "out") as typeof exp;
    return differs("page-messages-bounded-validation", "out", out, exp, "decodeFromPage validation diverged") ?? pass;
  },
  calibrations: [
    {
      name: "unbounded-keep-caught",
      law: "page-messages-bounded-validation",
      difference: "diverged",
      history: "oversized-keep-and-unsafe-schemes-rejected",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "out" ? { checkpoint: o.checkpoint, value: { ...(o.value as object), placedStrOk: true } } : o)),
    },
  ],
  determinism: true,
});

// ===========================================================================
// ORACLE 3: Source helpers (`contracts/page/source.ts`)
// ===========================================================================

const SourceProbeSchema = Schema.Struct({
  ws: Schema.Literals(["a  b", "a   b", "a\u00a0  b", "a  \u00a0b", "  a  ", "\u00a0  ", "a\n  b", "plain"]),
  boxTag: Schema.Literals([
    '<input type="checkbox">',
    '<input type="checkbox" checked>',
    '<input type="checkbox" checked />',
    '<input type="checkbox" checked="checked">',
    '<input type="checkbox" data-checked="1">',
    '<input type="checkbox" title="is checked ok">',
  ]),
  url: Schema.Literals(["https://example.com", "https://example.com/docs(1)", "www.example.com/path", "mailto:ada@example.com"]),
  wrap: Schema.Literals(["quote", "parens", "period"]),
});

type SourceProbe = typeof SourceProbeSchema.Type;

defineOracle({
  id: "page.source",
  owns: ["contracts/page/source.ts"],
  law: {
    id: "source-whitespace-checkbox-attr-url",
    statement:
      "balanceWhitespace never leaves consecutive plain spaces on non-formatting lines and roundtrips under norm; setChecked and todoBox ignore 'checked' inside quoted attribute values and stay idempotent; attrOf/setAttr handle quoted, slash-separated, and self-closing tags; detectUrls/trimUrl/standaloneUrl handle punctuation and brackets; stepTypedSpan/findDiff/undoOf/caretNear behave accurately.",
    authority: "contracts/page/source.ts",
  },
  arbitrary: Arbitrary.schema(SourceProbeSchema),
  states: ["ws-nbsp-adjacent", "checkbox-idempotent", "url-quoted-stripped"],
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      {
        name: "nbsp-spaces-checked-idempotent-and-quoted-url",
        enters: ["ws-nbsp-adjacent", "checkbox-idempotent", "url-quoted-stripped"],
        build: (): SourceProbe => ({
          ws: "a\u00a0  b",
          boxTag: '<input type="checkbox" title="is checked ok">',
          url: "https://example.com/docs(1)",
          wrap: "quote",
        }),
      },
    ],
  },
  model: (h) => ({
    wsNormRoundtrip: true,
    wsNoDoublePlainSpace: true,
    checkedOnceCount: 1,
    checkedIdempotent: true,
    uncheckedCount: 0,
    uncheckedIdempotent: true,
    quotedTitleIntact: true,
    attrQuoteSafe: true,
    urlMatched: h.url,
    urlAtMatched: h.url,
    trimOk: true,
    todoAndBrOk: true,
    spanAfterType: { from: 0, to: 5 },
    spanTransitionsOk: true,
    helpersOk: true,
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        const balanced = balanceWhitespace(h.ws);
        const hasFormatWs = /[\t\n\r\f\v]/.test(h.ws);
        if (h.ws.includes("\u00a0")) observe("reach", "ws-nbsp-adjacent");
        const wsNormRoundtrip = norm(balanced) === norm(h.ws);
        const wsNoDoublePlainSpace = hasFormatWs || !balanced.includes("  ");

        const on1 = setChecked(h.boxTag, true);
        const on2 = setChecked(on1, true);
        const off1 = setChecked(on1, false);
        const off2 = setChecked(off1, false);
        // Count real checked attributes (outside quoted values)
        const stripQuotes = (s: string) => s.replace(/"[^"]*"|'[^']*'/g, '""');
        const checkedCount = (s: string) => stripQuotes(s).match(/\schecked(?=\s|=|\/?>)/gi)?.length ?? 0;
        const quotedTitleIntact =
          !h.boxTag.includes('title="is checked ok"') || (on1.includes('title="is checked ok"') && off1.includes('title="is checked ok"'));
        if (on1 === on2 && off1 === off2) observe("reach", "checkbox-idempotent");

        const open = '<a title="href=bad &amp; &quot;ok&quot;" href="https://example.com">';
        const attrQuoteSafe =
          attrOf(open, "href") === "https://example.com" &&
          attrOf(open, "title") === 'href=bad & "ok"' &&
          attrOf(open, "missing") === null &&
          setAttr(open, "href", "https://example.org") === '<a title="href=bad &amp; &quot;ok&quot;" href="https://example.org">' &&
          setAttr(open, "href", null) === '<a title="href=bad &amp; &quot;ok&quot;">' &&
          setAttr("<rect x=1/>", "x", "2") === '<rect x="2"/>' &&
          setAttr('<div/id="d"/class="a">', "class", null) === '<div/id="d">';

        const sentence = h.wrap === "quote" ? `see "${h.url}", ok` : h.wrap === "parens" ? `see (${h.url}), ok` : `see ${h.url}.`;
        const detected = detectUrls(sentence);
        const urlMatched = detected[0]?.text ?? null;
        if (h.wrap === "quote" && urlMatched === h.url) observe("reach", "url-quoted-stripped");
        const atIdx = sentence.indexOf(h.url);
        const urlAtMatched = urlAt(sentence, atIdx)?.text ?? null;
        const trimOk =
          trimUrl(`${h.url}"`) === h.url &&
          standaloneUrl(`  ${h.url}  `)?.url === h.url &&
          standaloneUrl("not a url") === null &&
          urlAt("xhttps://example.com", 1) === null;

        const todoSrc = `<ul><li><input type="checkbox" title="is checked ok"> buy</li></ul><p><br></p><p>hi<br><br></p><p>  </p>`;
        const units = M.analyzeHtml(todoSrc).units;
        const tb = todoBox(todoSrc, units[0]!);
        const todoAndBrOk =
          tb !== null &&
          tb.checked === false &&
          todoBox(todoSrc, units[1]!) === null &&
          placeholderBr(todoSrc, units[1]!) !== null &&
          placeholderBr(todoSrc, units[2]!) === null &&
          lineHolder(todoSrc, units[2]!) !== null &&
          emptyIn(todoSrc, units[3]!, units[3]!.contentFrom, units[3]!.contentTo) === true &&
          emptyIn(todoSrc, units[2]!, units[2]!.contentFrom, units[2]!.contentTo) === false;

        let span: TypedSpan = null;
        const c1 = ChangeSet.of({ from: 0, to: 0, insert: "hello" }, 0);
        span = stepTypedSpan(span, { kind: "insert", changes: c1 });
        const keptSel = stepTypedSpan(span, { kind: "select", empty: true, head: 3 });
        const dropSelNonEmpty = stepTypedSpan(span, { kind: "select", empty: false, head: 3 });
        const dropSelOut = stepTypedSpan(span, { kind: "select", empty: true, head: 9 });
        const movedExt = stepTypedSpan(span, { kind: "external", changes: ChangeSet.of({ from: 0, to: 0, insert: ">>" }, 5) });
        const overlapExt = stepTypedSpan(span, { kind: "external", changes: ChangeSet.of({ from: 2, to: 3, insert: "X" }, 5) });
        const afterDel = stepTypedSpan(span, { kind: "delete", changes: ChangeSet.of({ from: 4, to: 5, insert: "" }, 5) });
        const afterOutDel = stepTypedSpan({ from: 2, to: 4 }, { kind: "delete", changes: ChangeSet.of({ from: 0, to: 1, insert: "" }, 5) });
        const afterReset = stepTypedSpan(span, { kind: "reset" });
        const spanTransitionsOk =
          keptSel?.from === 0 &&
          keptSel?.to === 5 &&
          dropSelNonEmpty === null &&
          dropSelOut === null &&
          movedExt?.from === 2 &&
          movedExt?.to === 7 &&
          overlapExt === null &&
          afterDel?.to === 4 &&
          afterOutDel === null &&
          afterReset === null;

        const helpersOk =
          findDiff("abc", "abc", 0) === null &&
          findDiff("aaa", "aaaa", 1)?.from === 1 &&
          findDiff("aaaa", "aaa", 1)?.from === 1 &&
          same("a\u00a0b", "a b") &&
          unitsIn(units, units[1]!.contentFrom, units[2]!.contentTo).length === 2 &&
          dropped(
            [
              { from: 0, to: 3 },
              { from: 10, to: 15 },
            ],
            5
          ) === 3 &&
          undoOf("<p>a</p>", ChangeSet.of({ from: 3, to: 4, insert: "<b>a</b>" }, 8), "format") === "own" &&
          undoOf("<p>a</p>", ChangeSet.of({ from: 3, to: 4, insert: "<b>a</b>" }, 8), "input.type") === "type" &&
          caretNear(units, 0) !== null &&
          caretNear(units, units[1]!.contentFrom) === null;

        observe("out", {
          wsNormRoundtrip,
          wsNoDoublePlainSpace,
          checkedOnceCount: checkedCount(on1),
          checkedIdempotent: on1 === on2,
          uncheckedCount: checkedCount(off1),
          uncheckedIdempotent: off1 === off2,
          quotedTitleIntact,
          attrQuoteSafe,
          urlMatched,
          urlAtMatched,
          trimOk,
          todoAndBrOk,
          spanAfterType: span,
          spanTransitionsOk,
          helpersOk,
        });
      },
    },
  ],
  check: (_h, trace, exp) => {
    const out = obsOf(trace, "out") as typeof exp;
    if (!out.wsNoDoublePlainSpace) {
      return violation("source-whitespace-checkbox-attr-url", "ws", "balanceWhitespace left consecutive plain spaces", {
        actual: out,
        expected: "no '  '",
      });
    }
    return differs("source-whitespace-checkbox-attr-url", "out", out, exp, "source contract diverged") ?? pass;
  },
  calibrations: [
    {
      name: "double-space-leak-caught",
      law: "source-whitespace-checkbox-attr-url",
      difference: "consecutive plain spaces",
      history: "nbsp-spaces-checked-idempotent-and-quoted-url",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out" ? { checkpoint: o.checkpoint, value: { ...(o.value as object), wsNoDoublePlainSpace: false } } : o
        ),
    },
  ],
  determinism: true,
});
