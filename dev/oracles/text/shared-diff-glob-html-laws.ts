// Erga Oracles for Shared Pure Logic (Part 1): diff, glob, html, text-edits, source-select.
import { Arbitrary, Schema } from "effect";
import { diffLists, diffWords, hunks, unifiedPatch } from "../../../shared/diff.ts";
import { globToRegExp } from "../../../shared/glob.ts";
import {
  dateTag,
  decodeEntities,
  esc,
  escapeAttr,
  escapeHtmlText,
  escapeRe,
  jsonInScript,
  rewriteCss,
  rewriteSrcset,
} from "../../../shared/html.ts";
import { cssRulesInSource, findInSource, parseSelector, selectInSource } from "../../../shared/source-select.ts";
import { aimEdits, applySpans, readLines, type TextEdit } from "../../../shared/text-edits.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { cpuRatio } from "../../../tests/helpers/cpu.ts";
import { toyApplyUnifiedPatch, toyEditDistance, toyGlobMatch, toyReconstructParts } from "./toy.ts";

// ============================================================================
// Oracle 1: Myers Diff, Word Diff & Unified Patch (`shared/diff.ts`)
// ============================================================================

const LineTokenSchema = Schema.Literals(["a", "b", "c", "d", "e", "x y", "  ", ""]);
const DiffHistorySchema = Schema.Struct({
  aLines: Schema.Array(LineTokenSchema).check(Schema.isMaxLength(14)),
  bLines: Schema.Array(LineTokenSchema).check(Schema.isMaxLength(14)),
  aTrailNl: Schema.Boolean,
  bTrailNl: Schema.Boolean,
  context: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 })),
  maxEdits: Schema.Literals([0, 2, 6, 50]),
  wordA: Schema.Literals(["", "the quick fox", "the  quack\r\nfox!", "hello 🌍 world", "a_1 + b_2 = 3", "café\tnaïve\nline"]),
  wordB: Schema.Literals(["", "the quack  fox", "the quick\nfox?", "hello 🚀 world!", "a_1 - b_2 = 4", "café naive\r\nline"]),
});
type DiffHistory = typeof DiffHistorySchema.Type;

function buildText(lines: readonly string[], trailNl: boolean): string {
  if (!lines.length) return "";
  return lines.join("\n") + (trailNl ? "\n" : "");
}

function diffReaches(plan: DiffHistory): Set<string> {
  const r = new Set<string>();
  const dist = toyEditDistance(plan.aLines, plan.bLines);
  if (dist === 0) r.add("equal-lists");
  if (dist > plan.maxEdits) r.add("exceeds-maxEdits");
  if (plan.aLines.length > 0 && plan.bLines.length > 0 && plan.aTrailNl !== plan.bTrailNl) r.add("no-newline-mismatch");
  if (plan.aLines.length === 0 || plan.bLines.length === 0) r.add("empty-side");
  if (dist > 0 && plan.aLines.length >= 6 && plan.context <= 1) r.add("multi-hunk-candidate");
  return r;
}

defineOracle<DiffHistory, DiffHistory, { minDist: number; exceeded: boolean }>({
  id: "shared.diff-roundtrip",
  owns: ["shared/diff.ts"],
  law: {
    id: "SHARED.DIFF_OPTIMAL_ROUNDTRIP",
    statement:
      "diffLists finds the exact minimum edit distance (matching O(NM) DP), preserves removed-before-added ordering, respects maxEdits and custom equality, diffWords tokenizes losslessly (including Unicode/CRLF), and hunks/unifiedPatch apply cleanly back to the exact target text with exact context merging.",
    authority: "shared/diff.ts & Myers 1986",
  },
  arbitrary: Arbitrary.schema(DiffHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      {
        name: "empty-mismatch-maxEdits-and-multi-hunk",
        enters: ["exceeds-maxEdits", "no-newline-mismatch", "multi-hunk-candidate"],
        build: () => ({
          aLines: ["a", "b", "c", "d", "e", "a", "b", "c", "d", "e"],
          bLines: ["x y", "b", "c", "d", "e", "a", "b", "c", "d", ""],
          aTrailNl: true,
          bTrailNl: false,
          context: 1,
          maxEdits: 2,
          wordA: "hello 🌍 world",
          wordB: "hello 🚀 world!",
        }),
      },
      {
        name: "equal-empty-sides",
        enters: ["equal-lists", "empty-side"],
        build: () => ({
          aLines: [],
          bLines: [],
          aTrailNl: false,
          bTrailNl: false,
          context: 3,
          maxEdits: 0,
          wordA: "",
          wordB: "",
        }),
      },
    ],
  },
  states: ["equal-lists", "exceeds-maxEdits", "no-newline-mismatch", "empty-side", "multi-hunk-candidate"],
  reached: diffReaches,
  model: (plan) => {
    const minDist = toyEditDistance(plan.aLines, plan.bLines);
    return { minDist, exceeded: minDist > plan.maxEdits };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive(plan, observe) {
        const parts = diffLists(plan.aLines, plan.bLines);
        if (!parts) throw new Error("unbounded diffLists returned undefined");
        const rec = toyReconstructParts(parts);
        observe("listDiff", {
          leftMatches: JSON.stringify(rec.left) === JSON.stringify(plan.aLines),
          rightMatches: JSON.stringify(rec.right) === JSON.stringify(plan.bLines),
          edits: rec.edits,
          orderOk: rec.orderOk,
        });

        const bounded = diffLists(plan.aLines, plan.bLines, { maxEdits: plan.maxEdits });
        observe("bounded", { defined: bounded !== undefined });

        const ciParts = diffLists([" A", "b"], ["a", "c"], { equal: (x, y) => x.trim().toLowerCase() === y.trim().toLowerCase() });
        if (!ciParts) throw new Error("custom equal diffLists returned undefined");
        const ciRec = toyReconstructParts(ciParts);
        observe("customEq", { edits: ciRec.edits, keptFirst: ciParts[0]?.value[0] === " A" });

        const wp = diffWords(plan.wordA, plan.wordB);
        if (!wp) throw new Error("diffWords returned undefined");
        const wLeft = wp
          .filter((p) => !p.added)
          .map((p) => p.value)
          .join("");
        const wRight = wp
          .filter((p) => !p.removed)
          .map((p) => p.value)
          .join("");
        observe("wordDiff", { leftOk: wLeft === plan.wordA, rightOk: wRight === plan.wordB });

        const textA = buildText(plan.aLines, plan.aTrailNl);
        const textB = buildText(plan.bLines, plan.bTrailNl);
        const patch = unifiedPatch("a/f.txt", "b/f.txt", textA, textB, plan.context);
        const applied = toyApplyUnifiedPatch(textA, patch);
        // Exact context-merging boundary: gap === 2*context merges into 1 hunk; gap === 2*context + 1 splits into 2 hunks.
        const mergeH = hunks("X\n1\n2\nY\n", "A\n1\n2\nB\n", 1);
        const splitH = hunks("X\n1\n2\n3\nY\n", "A\n1\n2\n3\nB\n", 1);
        const smallH = hunks("a\nb\nc\n", "a\nB\nc\n", 1);
        const fallbackAdd = hunks("", "a\n", 1, 0);
        const fallbackDel = hunks("a\n", "", 1, 0);
        const hunkLawsOk =
          mergeH.length === 1 &&
          splitH.length === 2 &&
          smallH.length === 1 &&
          JSON.stringify(smallH[0]!.lines) === JSON.stringify([" a", "-b", "+B", " c"]) &&
          fallbackAdd.length === 1 &&
          JSON.stringify(fallbackAdd[0]!.lines) === JSON.stringify(["+a"]) &&
          fallbackDel.length === 1 &&
          JSON.stringify(fallbackDel[0]!.lines) === JSON.stringify(["-a"]);
        observe("patch", {
          ok: applied.ok,
          matches: applied.ok && applied.text === textB,
          hunkLawsOk,
        });
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        const minDist = toyEditDistance(plan.aLines, plan.bLines);
        observe("listDiff", { leftMatches: true, rightMatches: true, edits: minDist, orderOk: true });
        observe("bounded", { defined: minDist <= plan.maxEdits });
        observe("customEq", { edits: 2, keptFirst: true });
        observe("wordDiff", { leftOk: true, rightOk: true });
        observe("patch", { ok: true, matches: true, hunkLawsOk: true });
      },
    },
  ],
  check(_plan, trace, expected) {
    const byKey = new Map(trace.map((o) => [o.checkpoint, o.value]));
    return (
      differs("SHARED.DIFF_OPTIMAL_ROUNDTRIP", "listDiff", byKey.get("listDiff"), {
        leftMatches: true,
        rightMatches: true,
        edits: expected.minDist,
        orderOk: true,
      }) ??
      differs("SHARED.DIFF_OPTIMAL_ROUNDTRIP", "bounded", byKey.get("bounded"), { defined: !expected.exceeded }) ??
      differs("SHARED.DIFF_OPTIMAL_ROUNDTRIP", "customEq", byKey.get("customEq"), { edits: 2, keptFirst: true }) ??
      differs("SHARED.DIFF_OPTIMAL_ROUNDTRIP", "wordDiff", byKey.get("wordDiff"), { leftOk: true, rightOk: true }) ??
      differs("SHARED.DIFF_OPTIMAL_ROUNDTRIP", "patch", byKey.get("patch"), { ok: true, matches: true, hunkLawsOk: true }) ??
      pass
    );
  },
  differential: { against: ["real", "toy"] },
  calibrations: [
    {
      name: "rejects-non-minimal-edit-distance",
      law: "SHARED.DIFF_OPTIMAL_ROUNDTRIP",
      history: "empty-mismatch-maxEdits-and-multi-hunk",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "listDiff" ? { ...o, value: { ...(o.value as Record<string, unknown>), edits: 999 } } : o
        );
      },
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 2: Glob Matcher & ReDoS Resistance (`shared/glob.ts`)
// ============================================================================

const GlobPartSchema = Schema.Literals([
  "*",
  "**",
  "**/",
  "?",
  ".",
  "a",
  "b",
  "c.ts",
  "x+y",
  "[z]",
  "(1)",
  "{ts,js,md}",
  "{unclosed",
  "/",
  "",
]);
const PathPartSchema = Schema.Literals([
  "a",
  "b",
  "c.ts",
  "c.js",
  "x+y",
  "[z]",
  "(1)",
  "ts",
  "md",
  "{unclosed",
  "{uncloseda",
  "dir",
  "sub",
]);

const GlobHistorySchema = Schema.Struct({
  globParts: Schema.Array(GlobPartSchema).check(Schema.isMinLength(1), Schema.isMaxLength(5)),
  paths: Schema.Array(Schema.Array(PathPartSchema).check(Schema.isMinLength(1), Schema.isMaxLength(4))).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(8)
  ),
  leadingSlash: Schema.Boolean,
  redosProbe: Schema.Boolean,
});
type GlobHistory = typeof GlobHistorySchema.Type;

function globOf(plan: GlobHistory): string {
  return (plan.leadingSlash ? "/" : "") + plan.globParts.join("");
}

function pathsOf(plan: GlobHistory): string[] {
  return plan.paths.map((segs) => (plan.leadingSlash ? "/" : "") + segs.join("/"));
}

function globReaches(plan: GlobHistory): Set<string> {
  const g = globOf(plan);
  const r = new Set<string>();
  if (g.includes("**/")) r.add("globstar-slash");
  if (g.includes("{") && g.includes("}")) r.add("brace-alt");
  if (g.includes("{") && !g.includes("}")) r.add("unclosed-brace");
  if (/[+[\]().]/.test(g)) r.add("regex-metachar");
  if (!g.includes("/")) r.add("basename-depth");
  if (plan.redosProbe) r.add("redos-probe");
  return r;
}

defineOracle<GlobHistory, GlobHistory, { matches: boolean[]; extraOk: boolean }>({
  id: "shared.glob-dp-differential",
  owns: ["shared/glob.ts"],
  law: {
    id: "SHARED.GLOB_EXACT_AND_LINEAR",
    statement:
      "globToRegExp matches the exact same paths as an independent O(|glob|*|path|) DP matcher (handling *, ?, **, **/, {a,b}, unclosed {, regex metachars, and slash anchoring) and resists catastrophic ReDoS backtracking on repeated **/**/... patterns.",
    authority: "shared/glob.ts",
  },
  arbitrary: Arbitrary.schema(GlobHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      {
        name: "globstar-braces-metachars-and-redos",
        enters: ["globstar-slash", "brace-alt", "regex-metachar", "redos-probe"],
        build: () => ({
          globParts: ["**/", "*", ".", "{ts,js,md}"],
          paths: [["c.ts"], ["dir", "sub", "c.js"], ["dir", "x+y"], ["a", "b", "c.ts"]],
          leadingSlash: false,
          redosProbe: true,
        }),
      },
      {
        name: "unclosed-brace-and-basename",
        enters: ["unclosed-brace", "basename-depth"],
        build: () => ({
          globParts: ["{unclosed", "?"],
          paths: [
            ["{unclosed", "a"],
            ["dir", "{uncloseda"],
          ],
          leadingSlash: false,
          redosProbe: false,
        }),
      },
    ],
  },
  states: ["globstar-slash", "brace-alt", "unclosed-brace", "regex-metachar", "basename-depth", "redos-probe"],
  reached: globReaches,
  model: (plan) => {
    const g = globOf(plan);
    return { matches: pathsOf(plan).map((p) => toyGlobMatch(g, p)), extraOk: true };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive(plan, observe) {
        const g = globOf(plan);
        const re = globToRegExp(g);
        observe(
          "matches",
          pathsOf(plan).map((p) => re.test(p))
        );
        // Slash-anchoring, bare trailing `**/**`, `**/*`, `**/**/**` collapse, and ReDoS check
        let extraOk =
          globToRegExp("a/b").test("a/b") &&
          !globToRegExp("a/b").test("x/a/b") &&
          globToRegExp("b").test("x/a/b") &&
          globToRegExp("**/**").test("x") &&
          globToRegExp("**/**").test("a/b") &&
          globToRegExp("**/**/x").test("x") &&
          globToRegExp("**/**/x").test("a/x") &&
          !globToRegExp("**/**/x").test("a/y") &&
          globToRegExp("**/*").test("a") &&
          globToRegExp("**/*").test("x/a") &&
          !globToRegExp("**/*x").test("a/y") &&
          globToRegExp("**/***").test("z") &&
          globToRegExp("******b").test("x/y/b") &&
          !globToRegExp("******b").test("x/y/c");
        if (plan.redosProbe) {
          const evil = globToRegExp("**/**/**/**/**/**/**/**/**/**/**/nope.ts");
          const input = `${"a/".repeat(20)}other.js`;
          const collapsed = evil.source === globToRegExp("**/nope.ts").source;
          if (!collapsed || evil.test(input) || cpuRatio(() => evil.test(input)).ratio >= 5) extraOk = false;
        }
        observe("extraOk", extraOk);
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        const g = globOf(plan);
        observe(
          "matches",
          pathsOf(plan).map((p) => toyGlobMatch(g, p))
        );
        observe("extraOk", true);
      },
    },
  ],
  check(_plan, trace, expected) {
    const byKey = new Map(trace.map((o) => [o.checkpoint, o.value]));
    return (
      differs("SHARED.GLOB_EXACT_AND_LINEAR", "matches", byKey.get("matches"), expected.matches) ??
      differs("SHARED.GLOB_EXACT_AND_LINEAR", "extraOk", byKey.get("extraOk"), true, "globToRegExp failed anchoring/collapse/ReDoS law") ??
      pass
    );
  },
  differential: { against: ["real", "toy"] },
  calibrations: [
    {
      name: "rejects-wrong-glob-match",
      law: "SHARED.GLOB_EXACT_AND_LINEAR",
      history: "globstar-braces-metachars-and-redos",
      corrupt(trace) {
        return trace.map((o) => (o.checkpoint === "matches" ? { ...o, value: [false] } : o));
      },
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 3: HTML Escaping, Entity Decoding, jsonInScript & dateTag (`shared/html.ts`)
// ============================================================================

const HtmlSampleSchema = Schema.Struct({
  text: Schema.Literals([
    "",
    "plain",
    `<a href="x" title='y'>Tom & Jerry</a>`,
    `</script><script>alert(1)</script>`,
    `"'&<>`,
    `a.b*(c)[d]\\$^|?+{}`,
    `emoji 🚀 &amp; &#x1F600;`,
  ]),
  cls: Schema.Literals(["", "day", 'x" onclick="alert(1)', "a<b>c&d"]),
  ts: Schema.Literals([0, Date.UTC(2026, 9, 26, 23, 30), Date.UTC(2000, 0, 1, 0, 0)]),
  entityStr: Schema.Literals([
    "&amp;&lt;&gt;&quot;&apos;&nbsp;",
    "&#65;&#x42;&#x1f600;&#x10ffff;",
    "&#x110000;&#99999999;&unknown;",
    "&AMP;&LT;",
  ]),
});
type HtmlSample = typeof HtmlSampleSchema.Type;

defineOracle<HtmlSample, HtmlSample, { ok: true }>({
  id: "shared.html-escaping",
  owns: ["shared/html.ts"],
  law: {
    id: "SHARED.HTML_SAFE_ROUNDTRIP",
    statement:
      "esc/escapeHtmlText/escapeAttr escape their exact character sets and round-trip through decodeEntities, decodeEntities decodes decimal/hex up to 0x10ffff and leaves unknown/out-of-range references intact, escapeRe matches only the exact literal, jsonInScript contains no '<' and round-trips through JSON.parse, dateTag escapes its class attribute, and rewriteCss/rewriteSrcset rewrite matched URLs while preserving quotes, descriptors, and unmatched entries.",
    authority: "shared/html.ts",
  },
  arbitrary: Arbitrary.schema(HtmlSampleSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    constructed: [
      {
        name: "xss-script-and-datetag-class-injection",
        enters: ["xss-cls", "script-breakout", "oob-entity"],
        build: () => ({
          text: "</script><script>alert(1)</script>",
          cls: 'x" onclick="alert(1)',
          ts: Date.UTC(2026, 9, 26, 23, 30),
          entityStr: "&#x110000;&#99999999;&unknown;",
        }),
      },
    ],
  },
  states: ["xss-cls", "script-breakout", "oob-entity"],
  reached: (plan) => {
    const r = new Set<string>();
    if (plan.cls.includes('"') || plan.cls.includes("<")) r.add("xss-cls");
    if (plan.text.includes("</script>")) r.add("script-breakout");
    if (plan.entityStr.includes("110000")) r.add("oob-entity");
    return r;
  },
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive(plan, observe) {
        const eAll = esc(plan.text);
        const eTxt = escapeHtmlText(plan.text);
        const eAttr = escapeAttr(plan.text);
        const escSafe = !/[<>"']/.test(eAll) && !/&(?!(?:amp|lt|gt|quot|#39);)/.test(eAll);
        const txtSafe = !/[<>]/.test(eTxt) && decodeEntities(eTxt) === plan.text;
        const attrSafe = !/[<>"]/.test(eAttr) && decodeEntities(eAttr) === plan.text;
        const allRt = decodeEntities(eAll) === plan.text;

        const dec = decodeEntities(plan.entityStr);
        const entOk =
          decodeEntities("&#65;&#x42;&#x10ffff;") === "AB\u{10ffff}" &&
          decodeEntities("&#x110000;&#99999999;&unknown;") === "&#x110000;&#99999999;&unknown;" &&
          decodeEntities("&nbsp;&AMP;&apos;&quot;") === ` &'"` &&
          (!plan.entityStr.includes("&#x110000;") || dec.includes("&#x110000;"));

        const reExact = new RegExp(`^${escapeRe(plan.text)}$`);
        const reOk = reExact.test(plan.text) && !reExact.test(plan.text + "Z");

        const js = jsonInScript({ t: plan.text, n: plan.ts });
        const jsOk = !js.includes("<") && JSON.stringify(JSON.parse(js)) === JSON.stringify({ t: plan.text, n: plan.ts });
        const jsUndefOk = jsonInScript(undefined) === "null";

        const tag = dateTag(plan.ts, plan.cls);
        const iso = new Date(plan.ts).toISOString();
        const expectedCls = plan.cls ? ` class="${escapeAttr(plan.cls)}"` : "";
        const dateOk = tag === `<time${expectedCls} datetime="${iso}">${iso.slice(0, 10)}</time>`;

        const mapUrl = (u: string) => (u.startsWith("/erga/") ? `./${u.slice(1)}` : null);
        const cssIn = `@import "/erga/a.css"; @import 'https://x.test/b.css'; body{background:url(/erga/f.woff2),url('/erga/g.png'),url("keep.png")}`;
        const cssOk =
          rewriteCss(cssIn, mapUrl) ===
          `@import "./erga/a.css"; @import 'https://x.test/b.css'; body{background:url(./erga/f.woff2),url('./erga/g.png'),url("keep.png")}`;
        const srcsetOk =
          rewriteSrcset("/erga/a.png 1x, /keep/b.png 2x, /erga/c.png", mapUrl) === "./erga/a.png 1x, /keep/b.png 2x, ./erga/c.png" &&
          rewriteSrcset("keep.png 1x", mapUrl) === "keep.png 1x";

        observe("checks", { escSafe, txtSafe, attrSafe, allRt, entOk, reOk, jsOk, jsUndefOk, dateOk, cssOk, srcsetOk });
      },
    },
  ],
  check(_plan, trace) {
    const checks = trace.find((o) => o.checkpoint === "checks")?.value as Record<string, boolean> | undefined;
    return (
      differs("SHARED.HTML_SAFE_ROUNDTRIP", "checks", checks, {
        escSafe: true,
        txtSafe: true,
        attrSafe: true,
        allRt: true,
        entOk: true,
        reOk: true,
        jsOk: true,
        jsUndefOk: true,
        dateOk: true,
        cssOk: true,
        srcsetOk: true,
      }) ?? pass
    );
  },
  calibrations: [
    {
      name: "rejects-unescaped-dateTag-class",
      law: "SHARED.HTML_SAFE_ROUNDTRIP",
      history: "xss-script-and-datetag-class-injection",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "checks" ? { ...o, value: { ...(o.value as Record<string, unknown>), dateOk: false } } : o
        );
      },
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 4: Aimed Text Edits, ApplySpans & Paginated ReadLines (`shared/text-edits.ts`)
// ============================================================================

const EditScenarioSchema = Schema.Struct({
  kind: Schema.Literals([
    "unique",
    "replaceAll",
    "loose",
    "ambiguous",
    "notFound",
    "overlap",
    "emptyEdit",
    "noEdits",
    "selector",
    "selectorConflict",
    "unicode",
  ]),
  lineCount: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 12 })),
  offset: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 14 })),
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 6 })),
  maxChars: Schema.Int.check(Schema.isBetween({ minimum: 5, maximum: 80 })),
});
type EditScenario = typeof EditScenarioSchema.Type;

function runEditScenario(s: EditScenario) {
  switch (s.kind) {
    case "unique": {
      const doc = "alpha beta gamma";
      const r = aimEdits(
        doc,
        [
          { oldText: "alpha", newText: "A" },
          { oldText: "gamma", newText: "G" },
        ],
        "a.txt"
      );
      // Reverse order & adjacent touching spans (from == prev.to) must sort and apply cleanly
      const adj = aimEdits(
        "abcd",
        [
          { oldText: "cd", newText: "CD" },
          { oldText: "ab", newText: "AB" },
        ],
        "a.txt"
      );
      return (
        "spans" in r &&
        r.loose.length === 0 &&
        applySpans(doc, r.spans) === "A beta G" &&
        "spans" in adj &&
        applySpans("abcd", adj.spans) === "ABCD"
      );
    }
    case "replaceAll": {
      const doc = "x + x + x";
      const r = aimEdits(doc, [{ oldText: "x", newText: "yy", replaceAll: true }], "a.txt");
      return "spans" in r && r.spans.length === 3 && applySpans(doc, r.spans) === "yy + yy + yy";
    }
    case "loose": {
      const doc = "  foo\t\tbar\nbaz";
      const r = aimEdits(doc, [{ oldText: " foo bar ", newText: "REPLACED\n" }], "a.txt");
      const tight = aimEdits("  foo  bar\nbaz", [{ oldText: "foo bar", newText: "X" }], "a.txt");
      const wsOnly = aimEdits("abc", [{ oldText: "   ", newText: "x" }], "a.txt");
      return (
        "spans" in r &&
        r.loose.length === 1 &&
        applySpans(doc, r.spans) === "REPLACED\nbaz" &&
        "spans" in tight &&
        applySpans("  foo  bar\nbaz", tight.spans) === "  X\nbaz" &&
        "reason" in wsOnly &&
        wsOnly.reason === "notFound"
      );
    }
    case "ambiguous": {
      const r = aimEdits("foo bar foo", [{ oldText: "foo", newText: "z" }], "a.txt");
      const r2 = aimEdits(
        "ab",
        [
          { oldText: "a", newText: "A" },
          { oldText: "b", newText: "B" },
        ],
        "a.txt"
      );
      const r3 = aimEdits(
        "aa",
        [
          { oldText: "a", newText: "x" },
          { oldText: "a", newText: "y" },
        ],
        "a.txt"
      );
      return (
        "reason" in r && r.reason === "ambiguous" && r.label === "oldText" && "spans" in r2 && "reason" in r3 && r3.label === "edits[0]"
      );
    }
    case "notFound": {
      const r = aimEdits("hello", [{ oldText: "missing", newText: "z" }], "a.txt");
      const selMiss = aimEdits("<p>a</p>", [{ selector: "h1", newText: "x" }], "p.html");
      const cssMiss = aimEdits("<style>a{}</style>", [{ cssRule: ".nope", newText: "x" }], "p.html");
      return (
        "reason" in r &&
        r.reason === "notFound" &&
        r.message.includes("a.txt") &&
        "reason" in selMiss &&
        selMiss.reason === "selector" &&
        selMiss.label === "selector" &&
        "reason" in cssMiss &&
        cssMiss.reason === "selector" &&
        cssMiss.label === "cssRule"
      );
    }
    case "overlap": {
      const edits: TextEdit[] = [
        { oldText: "abcd", newText: "X" },
        { oldText: "cdef", newText: "Y" },
      ];
      const r = aimEdits("abcdef", edits, "a.txt");
      return "reason" in r && r.reason === "overlap" && r.label === "edits" && r.message.includes("overlap");
    }
    case "emptyEdit": {
      const r = aimEdits("abc", [{ oldText: "", newText: "x" }], "a.txt");
      const r2 = aimEdits(
        "abc",
        [
          { oldText: "a", newText: "A" },
          { oldText: "", newText: "x" },
        ],
        "a.txt"
      );
      return "reason" in r && r.reason === "emptyEdit" && r.label === "oldText" && "reason" in r2 && r2.label === "edits[1]";
    }
    case "noEdits": {
      const r = aimEdits("abc", [], "a.txt");
      return "reason" in r && r.reason === "noEdits" && r.label === "edits" && r.message === "no edits given";
    }
    case "selector": {
      const html = "<section><p id='one'>old</p><p>keep</p></section>";
      const r = aimEdits(html, [{ selector: "#one", newText: "<p id='one'>new</p>" }], "p.html");
      return "spans" in r && applySpans(html, r.spans) === "<section><p id='one'>new</p><p>keep</p></section>";
    }
    case "selectorConflict": {
      const r = aimEdits("<p>a</p>", [{ oldText: "a", selector: "p", newText: "b" }], "p.html");
      const r2 = aimEdits(
        "<p>a</p>",
        [
          { oldText: "a", newText: "A" },
          { oldText: "a", cssRule: "p", newText: "b" },
        ],
        "p.html"
      );
      return "reason" in r && r.reason === "selector" && r.label === "selector" && "reason" in r2 && r2.label === "edits[1]";
    }
    case "unicode": {
      const doc = "hi 🌍 — café 🚀 end";
      const r = aimEdits(
        doc,
        [
          { oldText: "🌍", newText: "🌎" },
          { oldText: "🚀", newText: "✨" },
        ],
        "u.txt"
      );
      return "spans" in r && applySpans(doc, r.spans) === "hi 🌎 — café ✨ end";
    }
  }
}

defineOracle<EditScenario, EditScenario, { ok: true }>({
  id: "shared.text-edits-and-readLines",
  owns: ["shared/text-edits.ts"],
  law: {
    id: "SHARED.TEXT_EDITS_SOUND",
    statement:
      "aimEdits produces sorted disjoint spans (or typed refusal reasons with exact labels for noEdits/emptyEdit/notFound/ambiguous/overlap/selector), applySpans replaces exact offsets cleanly, and readLines paginates every line completely respecting exact maxChars boundaries.",
    authority: "shared/text-edits.ts",
  },
  arbitrary: Arbitrary.schema(EditScenarioSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      {
        name: "overlap-and-pagination",
        enters: ["overlap", "paginated"],
        build: () => ({ kind: "overlap", lineCount: 10, offset: 1, limit: 3, maxChars: 25 }),
      },
      {
        name: "loose-and-unicode",
        enters: ["loose", "past-end"],
        build: () => ({ kind: "loose", lineCount: 4, offset: 10, limit: 2, maxChars: 20 }),
      },
    ],
  },
  states: ["overlap", "loose", "paginated", "past-end"],
  reached: (plan) => {
    const r = new Set<string>();
    if (plan.kind === "overlap") r.add("overlap");
    if (plan.kind === "loose") r.add("loose");
    if (plan.offset <= plan.lineCount && plan.limit < plan.lineCount) r.add("paginated");
    if (plan.offset > plan.lineCount) r.add("past-end");
    return r;
  },
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive(plan, observe) {
        const scenarioOk = runEditScenario(plan);
        const allKindsOk = (
          [
            "unique",
            "replaceAll",
            "loose",
            "ambiguous",
            "notFound",
            "overlap",
            "emptyEdit",
            "noEdits",
            "selector",
            "selectorConflict",
            "unicode",
          ] as const
        ).every((k) => runEditScenario({ ...plan, kind: k }));

        const lines = Array.from({ length: plan.lineCount }, (_, i) => `L${i + 1}:${"x".repeat((i * 3) % 11)}`);
        const full = lines.join("\n");
        const collected: string[] = [];
        let cursor = 1;
        let guard = 0;
        let paginationOk = true;
        while (guard++ < plan.lineCount + 2) {
          const chunk = readLines(full, cursor, plan.limit, plan.maxChars);
          const footer = /\n\n\[Showing lines (\d+)-(\d+) of (\d+)\. Use offset=(\d+) to continue\.\]$/.exec(chunk);
          if (footer) {
            const body = chunk.slice(0, footer.index);
            collected.push(body);
            const nextOffset = Number(footer[4]);
            if (nextOffset <= cursor || Number(footer[3]) !== lines.length) {
              paginationOk = false;
              break;
            }
            cursor = nextOffset;
          } else {
            collected.push(chunk);
            break;
          }
        }
        if (collected.join("\n") !== full) paginationOk = false;
        const single = readLines(full, plan.offset, plan.limit, plan.maxChars);
        if (plan.offset > lines.length && single !== "") paginationOk = false;
        // Exact maxChars boundary: "aaa\nbbb" has length 7 -> maxChars=7 fits both, maxChars=6 fits only line 1
        if (readLines("aaa\nbbb\nccc", 1, 10, 7) !== "aaa\nbbb\n\n[Showing lines 1-2 of 3. Use offset=3 to continue.]") {
          paginationOk = false;
        }
        if (readLines("aaa\nbbb\nccc", 1, 10, 6) !== "aaa\n\n[Showing lines 1-1 of 3. Use offset=2 to continue.]") {
          paginationOk = false;
        }

        observe("ok", scenarioOk && allKindsOk && paginationOk);
      },
    },
  ],
  check(_plan, trace) {
    return differs("SHARED.TEXT_EDITS_SOUND", "ok", trace.find((o) => o.checkpoint === "ok")?.value, true) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-broken-edit-check",
      law: "SHARED.TEXT_EDITS_SOUND",
      history: "overlap-and-pagination",
      corrupt(trace) {
        return trace.map((o) => (o.checkpoint === "ok" ? { ...o, value: false } : o));
      },
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 5: Source Selector & CSS Rule Finder (`shared/source-select.ts`)
// ============================================================================

const SelectorCaseSchema = Schema.Struct({
  nthExpr: Schema.Literals(["1", "2", "odd", "even", "2n+1", "2n", "-n+2", "3n-1", "0n+2", "n"]),
  attrOp: Schema.Literals(["=", "~=", "^=", "$=", "*=", "|="]),
  combinator: Schema.Literals([" ", ">", "+", "~"]),
});
type SelectorCase = typeof SelectorCaseSchema.Type;

const EXPECTED_NTH_COUNTS: Record<SelectorCase["nthExpr"], number> = {
  "1": 1,
  "2": 1,
  odd: 2,
  even: 1,
  "2n+1": 2,
  "2n": 1,
  "-n+2": 2,
  "3n-1": 1,
  "0n+2": 1,
  n: 3,
};

const SAMPLE_HTML = `<!doctype html>
<html><head><style>
@import "base.css";
/* lead */ .card > p { color: red; content: "a\\"b}"; }
@media (max-width: 600px) { .card > p { color: blue; } }
.only { margin: 0; }
</style></head>
<body>
<div class="card main a.b" id="root1" data-lang="en-US" data-tags="alpha beta" data-empty="">
  <h2 class="title" data-q='sq' data-u=uq>Head</h2>
  <p data-k="PreMidSuf">P1</p>
  <p data-k="other" class="hi">P2</p>
  <span class="only-span">S1</span>
  <p data-k="PreEnd">P3</p>
</div>
<svg><rect width=10 height=20/></svg>
</body></html>`;

defineOracle<SelectorCase, SelectorCase, { ok: true }>({
  id: "shared.source-select",
  owns: ["shared/source-select.ts"],
  law: {
    id: "SHARED.SOURCE_SELECT_SPEC",
    statement:
      'parseSelector/selectInSource/cssRulesInSource/findInSource implement CSS compound/combinator/attribute/nth selectors accurately, reject trailing combinators and invalid syntax with specific diagnostics, honor multiple #ids and case-insensitive [attr=val i], reject [attr~=""] empty matches, strip trailing / on self-closing unquoted attrs, and locate CSS rules inside comments/strings/@media/.css files.',
    authority: "shared/source-select.ts & CSS Selectors Level 4",
  },
  arbitrary: Arbitrary.schema(SelectorCaseSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 25,
    constructed: [
      {
        name: "adversarial-selector-edge-cases",
        enters: ["nth-negative", "attr-tilde", "combinator-sibling"],
        build: () => ({ nthExpr: "-n+2", attrOp: "~=", combinator: "~" }),
      },
    ],
  },
  states: ["nth-negative", "attr-tilde", "combinator-sibling"],
  reached: (plan) => {
    const r = new Set<string>();
    if (plan.nthExpr.startsWith("-")) r.add("nth-negative");
    if (plan.attrOp === "~=") r.add("attr-tilde");
    if (plan.combinator === "~" || plan.combinator === "+") r.add("combinator-sibling");
    return r;
  },
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive(plan, observe) {
        const sErr = (sel: string) => parseSelector(sel);
        const invalidRejected =
          typeof sErr("div >") === "string" &&
          (sErr("div >") as string).includes('ends with ">"') &&
          typeof sErr("div + ") === "string" &&
          typeof sErr("div ~") === "string" &&
          (sErr("") as string).includes("it is empty") &&
          (sErr("div, p") as string).includes("it is a list") &&
          (sErr("p::after") as string).includes("::after") &&
          (sErr("p:hover") as string).includes(":hover") &&
          (sErr("p:hover(1)") as string).includes(":hover(1)") &&
          (sErr("p:first-child(1)") as string).includes(":first-child(1)") &&
          (sErr("p:nth-child(bad)") as string).includes(":nth-child(bad)") &&
          (sErr("#") as string).includes("has no name") &&
          (sErr(".") as string).includes("has no name") &&
          (sErr("[bad") as string).includes("doesn't parse") &&
          (sErr("!div") as string).includes("where an element should be named") &&
          (sErr("div!p") as string).includes('it has "!"');

        const multiIdOk =
          (selectInSource(SAMPLE_HTML, "#other#root1") as unknown[]).length === 0 &&
          (selectInSource(SAMPLE_HTML, "#root1#root1") as unknown[]).length === 1 &&
          (selectInSource(SAMPLE_HTML, "*") as unknown[]).length > 8 &&
          (selectInSource(SAMPLE_HTML, ".a\\.b") as unknown[]).length === 1 &&
          (selectInSource(SAMPLE_HTML, "[data-q='sq'][data-u=uq][data-q]") as unknown[]).length === 1;

        const ciAttrOk =
          (selectInSource(SAMPLE_HTML, '[data-k="premidsuf" i]') as unknown[]).length === 1 &&
          (selectInSource(SAMPLE_HTML, '[data-k="premidsuf"]') as unknown[]).length === 0;

        const emptyTildeOk =
          (selectInSource(SAMPLE_HTML, '[data-empty~=""]') as unknown[]).length === 0 &&
          (selectInSource(SAMPLE_HTML, '[data-tags~="beta"]') as unknown[]).length === 1;

        const selfCloseAttrOk = (selectInSource(SAMPLE_HTML, 'rect[height="20"]') as unknown[]).length === 1;

        const opChecks: Record<SelectorCase["attrOp"], boolean> = {
          "=": (selectInSource(SAMPLE_HTML, '[data-lang="en-US"]') as unknown[]).length === 1,
          "~=": (selectInSource(SAMPLE_HTML, '[data-tags~="alpha"]') as unknown[]).length === 1,
          "^=": (selectInSource(SAMPLE_HTML, '[data-k^="Pre"]') as unknown[]).length === 2,
          "$=": (selectInSource(SAMPLE_HTML, '[data-k$="End"]') as unknown[]).length === 1,
          "*=": (selectInSource(SAMPLE_HTML, '[data-k*="Mid"]') as unknown[]).length === 1,
          "|=": (selectInSource(SAMPLE_HTML, '[data-lang|="en"]') as unknown[]).length === 1,
        };
        const combChecks: Record<SelectorCase["combinator"], boolean> = {
          " ": (selectInSource(SAMPLE_HTML, "body p") as unknown[]).length === 3,
          ">": (selectInSource(SAMPLE_HTML, "#root1 > p") as unknown[]).length === 3,
          "+": (selectInSource(SAMPLE_HTML, "h2 + p") as unknown[]).length === 1,
          "~": (selectInSource(SAMPLE_HTML, "h2 ~ p") as unknown[]).length === 3,
        };
        const pseudoOk =
          (selectInSource(SAMPLE_HTML, "#root1 > :first-child") as unknown[]).length === 1 &&
          (selectInSource(SAMPLE_HTML, "#root1 > :last-child") as unknown[]).length === 1 &&
          (selectInSource(SAMPLE_HTML, "#root1 > :nth-child(2)") as unknown[]).length === 1 &&
          (selectInSource(SAMPLE_HTML, "span:only-of-type") as unknown[]).length === 1 &&
          (selectInSource(SAMPLE_HTML, "svg > rect:only-child") as unknown[]).length === 1 &&
          (selectInSource(SAMPLE_HTML, "p:first-of-type") as unknown[]).length === 1 &&
          (selectInSource(SAMPLE_HTML, "p:last-of-type") as unknown[]).length === 1;

        const nthMatches = selectInSource(SAMPLE_HTML, `p:nth-of-type(${plan.nthExpr})`);
        const nthOk = Array.isArray(nthMatches) && nthMatches.length === EXPECTED_NTH_COUNTS[plan.nthExpr];

        const cssMulti = cssRulesInSource(SAMPLE_HTML, "index.html", ".card > p");
        const cssOne = findInSource(SAMPLE_HTML, "index.html", { cssRule: ".only" });
        const cssMedia = findInSource(SAMPLE_HTML, "index.html", { cssRule: "@media (max-width:600px)" });
        const cssFileRule = findInSource("/* c */\n@import 'x';\n.a { x: 1 }\n.b { y: 2 }\n", "a.css", { cssRule: ".b" });
        const cssFileSel = findInSource("a { color: red; }\n", "a.css", { selector: "a" });
        const cssBoth = findInSource(SAMPLE_HTML, "index.html", { selector: "h2", cssRule: ".only" });
        const cssNeither = findInSource(SAMPLE_HTML, "index.html", {});
        const zeroEl = findInSource(SAMPLE_HTML, "index.html", { selector: "article" });
        const manyEl = findInSource("<div>" + "<p>x</p>".repeat(12) + "</div>", "a.html", { selector: "p" });
        const multiRuleErr = findInSource(SAMPLE_HTML, "index.html", { cssRule: ".card > p" });
        const zeroRuleErr = findInSource(SAMPLE_HTML, "index.html", { cssRule: ".missing" });
        const elFound = findInSource(SAMPLE_HTML, "index.html", { selector: "#root1" });
        const cssOk =
          cssMulti.length === 2 &&
          cssMulti[1]?.within === "@media (max-width: 600px)" &&
          typeof cssOne === "object" &&
          SAMPLE_HTML.slice(cssOne.from, cssOne.to) === ".only { margin: 0; }" &&
          cssOne.lines[0] === 6 &&
          cssOne.lines[1] === 6 &&
          typeof cssMedia === "object" &&
          typeof cssFileRule === "object" &&
          cssFileRule.lines[0] === 4 &&
          typeof cssFileSel === "string" &&
          cssFileSel.includes("stylesheet") &&
          typeof cssBoth === "string" &&
          cssBoth.includes("Name one part") &&
          typeof cssNeither === "string" &&
          cssNeither.includes("Name one part") &&
          typeof zeroEl === "string" &&
          zeroEl.includes("matches 0 elements") &&
          typeof manyEl === "string" &&
          manyEl.includes(", ...") &&
          typeof multiRuleErr === "string" &&
          multiRuleErr.includes("2 times") &&
          typeof zeroRuleErr === "string" &&
          zeroRuleErr.includes("not in index.html") &&
          typeof elFound === "object" &&
          elFound.lines[0] < elFound.lines[1];

        observe("checks", {
          invalidRejected,
          multiIdOk,
          ciAttrOk,
          emptyTildeOk,
          selfCloseAttrOk,
          opOk: opChecks[plan.attrOp],
          combOk: combChecks[plan.combinator],
          pseudoOk,
          nthOk,
          cssOk,
        });
      },
    },
  ],
  check(_plan, trace) {
    return (
      differs("SHARED.SOURCE_SELECT_SPEC", "checks", trace.find((o) => o.checkpoint === "checks")?.value, {
        invalidRejected: true,
        multiIdOk: true,
        ciAttrOk: true,
        emptyTildeOk: true,
        selfCloseAttrOk: true,
        opOk: true,
        combOk: true,
        pseudoOk: true,
        nthOk: true,
        cssOk: true,
      }) ?? pass
    );
  },
  calibrations: [
    {
      name: "rejects-broken-selector-check",
      law: "SHARED.SOURCE_SELECT_SPEC",
      history: "adversarial-selector-edge-cases",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "checks" ? { ...o, value: { ...(o.value as Record<string, unknown>), multiIdOk: false } } : o
        );
      },
    },
  ],
  determinism: true,
});
