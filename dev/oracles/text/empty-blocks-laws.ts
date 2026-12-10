// Erga Oracles for Empty-Block Editing Rules (`templates/shared/text/api/{rules,blocks,lists}.ts`).
// Law: emptying any editable block leaves an empty block of the same kind held open by a placeholder <br> with the
// caret inside it; a second Backspace deletes removable empty blocks (and moves the caret to the previous block);
// Delete at the end of a block deletes a following empty block (and Delete in an empty block before a non-joinable
// boundary deletes it); all edits produce well-formed HTML that round-trips stably through re-analysis.
import { ChangeSet } from "@codemirror/state";
import { Arbitrary, Schema } from "effect";
import { placeholderBr } from "../../../contracts/page/source.ts";
import * as M from "../../../shared/manuscript.ts";
import type { Change } from "../../../templates/shared/text/api/lists.ts";
import { rules, type Intent, type Page } from "../../../templates/shared/text/api/rules.ts";
import { defineOracle, differs, pass, violation } from "../index.ts";
import { toyHtmlWellFormed } from "./toy.ts";

function applyChanges(src: string, changes: readonly Change[]): string {
  const cs = ChangeSet.of(changes, src.length);
  let out = "";
  let pos = 0;
  cs.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    out += src.slice(pos, fromA) + inserted.toString();
    pos = toA;
  });
  return out + src.slice(pos);
}

function makePage(src: string): Page {
  return { src, units: M.analyzeHtml(src).units, decode: M.basicDecoder, editable: () => true, open: () => false };
}

function run(src: string, anchor: number, head: number, intent: Intent): { html: string; anchor: number } | "stay" | null {
  const res = rules(makePage(src), { anchor, head }, intent);
  if (!res || res === "stay") return res;
  return { html: applyChanges(src, res.changes), anchor: res.selection.anchor };
}

const BlockKindSchema = Schema.Literals([
  "p",
  "h2",
  "h3",
  "li",
  "li-first",
  "li-nested-head",
  "td",
  "th",
  "pre-code",
  "blockquote-p",
  "div-card-title",
  "div-inner-span",
  "div-span-beside-btn",
  "span-standalone",
  "p-bold",
  "p-id-bold",
  "p-after-table",
  "p-after-img",
  "p-after-svg",
  "p-after-noedit",
  "p-after-blank",
]);
type BlockKind = typeof BlockKindSchema.Type;

const EmptyMethodSchema = Schema.Literals(["select-backspace", "select-delete", "triple-click", "last-char-back", "last-char-fwd"]);
type EmptyMethod = typeof EmptyMethodSchema.Type;

const EmptyBlockHistorySchema = Schema.Struct({
  kind: BlockKindSchema,
  method: EmptyMethodSchema,
  retype: Schema.Literals(["Hi", "x"]),
});
type EmptyBlockHistory = typeof EmptyBlockHistorySchema.Type;

interface BlockFixture {
  readonly html: string;
  /** Index of the target unit in `M.analyzeHtml(html).units`. */
  readonly targetId: number;
  /** Expected tag of the target unit after emptying. */
  readonly tag: string;
  /** Inner wrapper tag that must survive emptying (e.g. `code`, `span`, `b`). */
  readonly keepInner?: string;
  /** Whether a second Backspace deletes the emptied block (false for table cells). */
  readonly removable: boolean;
  /** Unit id of the previous unit where caret should land after second Backspace (if removable). */
  readonly prevId: number;
}

const FIXTURES: Record<BlockKind, BlockFixture> = {
  p: { html: "<p>Prev</p>\n<p>Body</p>\n<p>Next</p>", targetId: 1, tag: "p", removable: true, prevId: 0 },
  h2: { html: "<p>Prev</p>\n<h2>Heading</h2>\n<p>Next</p>", targetId: 1, tag: "h2", removable: true, prevId: 0 },
  h3: { html: "<p>Prev</p>\n<h3>Sub</h3>\n<p>Next</p>", targetId: 1, tag: "h3", removable: true, prevId: 0 },
  li: { html: "<ul>\n  <li>One</li>\n  <li>Two</li>\n</ul>\n<p>Next</p>", targetId: 1, tag: "li", removable: true, prevId: 0 },
  "li-first": { html: "<p>Prev</p>\n<ul>\n  <li>Only</li>\n</ul>\n<p>Next</p>", targetId: 1, tag: "li", removable: true, prevId: 0 },
  "li-nested-head": {
    html: "<ul>\n  <li>One</li>\n  <li>Head\n    <ul>\n      <li>Child</li>\n    </ul>\n  </li>\n</ul>",
    targetId: 1,
    tag: "li",
    removable: true,
    prevId: 0,
  },
  td: {
    html: "<table><tr><td>A</td><td>Cell</td></tr></table>\n<p>Next</p>",
    targetId: 1,
    tag: "td",
    removable: false,
    prevId: 0,
  },
  th: {
    html: "<table><tr><th>A</th><th>Head</th></tr></table>\n<p>Next</p>",
    targetId: 1,
    tag: "th",
    removable: false,
    prevId: 0,
  },
  "pre-code": {
    html: "<p>Prev</p>\n<pre><code>code</code></pre>\n<p>Next</p>",
    targetId: 1,
    tag: "pre",
    keepInner: "code",
    removable: true,
    prevId: 0,
  },
  "blockquote-p": {
    html: "<p>Prev</p>\n<blockquote>\n  <p>Quote</p>\n</blockquote>\n<p>Next</p>",
    targetId: 1,
    tag: "p",
    removable: true,
    prevId: 0,
  },
  "div-card-title": {
    html: '<div class="card"><div class="lead">Prev</div>\n<div class="card-title">Title</div>\n<p>Next</p></div>',
    targetId: 1,
    tag: "div",
    removable: true,
    prevId: 0,
  },
  "div-inner-span": {
    html: '<div class="card"><p>Prev</p>\n<div class="row"><span class="title">Title</span></div>\n<p>Next</p></div>',
    targetId: 1,
    tag: "div",
    keepInner: "span",
    removable: true,
    prevId: 0,
  },
  "div-span-beside-btn": {
    html: '<div class="card"><p>Prev</p>\n<div class="row"><span class="badge">Tag</span><button>Go</button></div>\n<p>Next</p></div>',
    targetId: 1,
    tag: "div",
    keepInner: "span",
    removable: false,
    prevId: 0,
  },
  "span-standalone": {
    html: '<div class="card"><div class="lead">Prev</div>\n<span class="badge">Beta</span>\n<p>Next</p></div>',
    targetId: 1,
    tag: "span",
    removable: true,
    prevId: 0,
  },
  "p-bold": {
    html: "<p>Prev</p>\n<p><strong>Bold</strong></p>\n<p>Next</p>",
    targetId: 1,
    tag: "p",
    removable: true,
    prevId: 0,
  },
  "p-id-bold": {
    html: '<p>Prev</p>\n<p><b id="n">Bold</b></p>\n<p>Next</p>',
    targetId: 1,
    tag: "p",
    keepInner: "b",
    removable: true,
    prevId: 0,
  },
  "p-after-table": {
    html: "<table><tr><td>Cell</td></tr></table>\n<p>After</p>\n<p>Next</p>",
    targetId: 1,
    tag: "p",
    removable: true,
    prevId: 0,
  },
  "p-after-img": {
    html: '<p>Prev</p>\n<img src="x.png">\n<p>After</p>\n<p>Next</p>',
    targetId: 1,
    tag: "p",
    removable: true,
    prevId: 0,
  },
  "p-after-svg": {
    html: '<p>Prev</p>\n<svg width="20" height="20"><rect width="20" height="20"/></svg>\n<p>After</p>\n<p>Next</p>',
    targetId: 1,
    tag: "p",
    removable: true,
    prevId: 0,
  },
  "p-after-noedit": {
    html: "<p>Prev</p>\n<div data-erga-noedit><p>Locked</p></div>\n<p>After</p>\n<p>Next</p>",
    targetId: 1,
    tag: "p",
    removable: true,
    prevId: 0,
  },
  "p-after-blank": {
    html: "<p><br></p>\n<p>Second</p>\n<p>Next</p>",
    targetId: 1,
    tag: "p",
    removable: true,
    prevId: 0,
  },
};

function emptyTarget(html: string, targetId: number, method: EmptyMethod): { html: string; anchor: number } | null {
  const units = M.analyzeHtml(html).units;
  const u = units[targetId]!;
  const start = M.textStart(u);
  const end = M.textEnd(u);
  if (method === "select-backspace") {
    const r = run(html, start, end, { kind: "delete", forward: false });
    return r && r !== "stay" ? r : null;
  }
  if (method === "select-delete") {
    const r = run(html, start, end, { kind: "delete", forward: true });
    return r && r !== "stay" ? r : null;
  }
  if (method === "triple-click") {
    const next = units[targetId + 1];
    if (!next) return null;
    const r = run(html, start, M.textStart(next), { kind: "delete", forward: false });
    return r && r !== "stay" ? r : null;
  }
  // Delete char-by-char down to 1 char, then delete last char via Backspace or Delete.
  let cur = html;
  let pos = method === "last-char-back" ? end : start;
  for (let guard = 0; guard < 20; guard++) {
    const cu = M.analyzeHtml(cur).units[targetId]!;
    const txt = cu.runs
      .filter((r) => r.editable)
      .map((r) => r.text)
      .join("")
      .trim();
    if (!txt) break;
    const r = run(cur, pos, pos, { kind: "delete", forward: method === "last-char-fwd" });
    if (!r || r === "stay") return null;
    cur = r.html;
    pos = r.anchor;
  }
  return { html: cur, anchor: pos };
}

interface EmptyObservation {
  readonly wellFormed: boolean;
  readonly keptUnitCount: boolean;
  readonly keptTag: boolean;
  readonly keptInner: boolean;
  readonly hasPlaceholderBr: boolean;
  readonly caretAtBr: boolean;
  readonly stableOnReparse: boolean;
  readonly retypeRestoresText: boolean;
  readonly retypeDropsBr: boolean;
  readonly secondBackspaceOk: boolean;
  readonly secondBackspaceCaretOk: boolean;
  readonly detail?: Record<string, unknown>;
}

defineOracle<EmptyBlockHistory, EmptyBlockHistory, { ok: true }>({
  id: "text.empty-blocks",
  owns: ["templates/shared/text/api/rules.ts", "templates/shared/text/api/blocks.ts", "templates/shared/text/api/lists.ts"],
  law: {
    id: "TEXT.EMPTY_BLOCKS_PRESERVED_AND_DELETABLE",
    statement:
      "Emptying any block kind via select+Backspace/Delete, triple-click+Backspace, or deleting its last character leaves an empty block of the same kind with a placeholder <br> and the caret before <br>, survives re-parsing and immediate re-typing, and deletes on a second Backspace (except table cells, which stay intact and move the caret).",
    authority: "templates/shared/text/api/rules.ts, templates/shared/text/api/blocks.ts, templates/shared/text/api/lists.ts",
  },
  arbitrary: Arbitrary.schema(EmptyBlockHistorySchema),
  states: [
    "emptied-p",
    "emptied-heading",
    "emptied-list",
    "emptied-table-cell",
    "emptied-code",
    "emptied-blockquote",
    "emptied-div-span",
    "emptied-nonjoinable",
  ],
  histories: {
    fixedSeeds: [0, 1],
    runs: 50,
    constructed: [
      {
        name: "heading-select-backspace",
        enters: ["emptied-heading"],
        build: () => ({ kind: "h2", method: "select-backspace", retype: "Hi" }),
      },
      {
        name: "paragraph-last-char-back",
        enters: ["emptied-p"],
        build: () => ({ kind: "p", method: "last-char-back", retype: "Hi" }),
      },
      {
        name: "list-first-last-char-fwd",
        enters: ["emptied-list"],
        build: () => ({ kind: "li-first", method: "last-char-fwd", retype: "x" }),
      },
      {
        name: "table-cell-select-delete",
        enters: ["emptied-table-cell"],
        build: () => ({ kind: "td", method: "select-delete", retype: "Hi" }),
      },
      {
        name: "code-triple-click",
        enters: ["emptied-code"],
        build: () => ({ kind: "pre-code", method: "triple-click", retype: "x" }),
      },
      {
        name: "blockquote-select-backspace",
        enters: ["emptied-blockquote"],
        build: () => ({ kind: "blockquote-p", method: "select-backspace", retype: "Hi" }),
      },
      {
        name: "div-span-triple-click",
        enters: ["emptied-div-span"],
        build: () => ({ kind: "div-inner-span", method: "triple-click", retype: "Hi" }),
      },
      {
        name: "after-table-select-backspace",
        enters: ["emptied-nonjoinable"],
        build: () => ({ kind: "p-after-table", method: "select-backspace", retype: "Hi" }),
      },
    ],
  },
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive(h, observe) {
        const fx = FIXTURES[h.kind];
        const beforeUnits = M.analyzeHtml(fx.html).units;
        const emptied = emptyTarget(fx.html, fx.targetId, h.method);
        if (!emptied) {
          observe("out", {
            wellFormed: false,
            keptUnitCount: false,
            keptTag: false,
            keptInner: false,
            hasPlaceholderBr: false,
            caretAtBr: false,
            stableOnReparse: false,
            retypeRestoresText: false,
            retypeDropsBr: false,
            secondBackspaceOk: false,
            secondBackspaceCaretOk: false,
            detail: { step: "emptyTarget returned null", kind: h.kind, method: h.method },
          } satisfies EmptyObservation);
          return;
        }
        const afterUnits = M.analyzeHtml(emptied.html).units;
        const target = afterUnits[fx.targetId];
        const br = target ? placeholderBr(emptied.html, target) : null;
        const keptUnitCount = afterUnits.length === beforeUnits.length;
        const keptTag = !!target && target.tag === fx.tag;
        const targetSlice = target ? emptied.html.slice(target.contentFrom, target.contentTo) : "";
        const keptInner = !fx.keepInner || new RegExp(`<${fx.keepInner}\\b`, "i").test(targetSlice);
        const hasPlaceholderBr = !!br;
        const caretAtBr = !!br && emptied.anchor === br.from;

        // Re-parse stability: saved HTML parses to the exact same unit & placeholder <br>.
        const reparsed = M.analyzeHtml(emptied.html).units[fx.targetId];
        const reparsedBr = reparsed ? placeholderBr(emptied.html, reparsed) : null;
        const stableOnReparse =
          !!reparsed && reparsed.tag === fx.tag && !!reparsedBr && !!br && reparsedBr.from === br.from && reparsedBr.to === br.to;

        // Immediate typing drops placeholder <br> and writes into the same block.
        const typed = run(emptied.html, emptied.anchor, emptied.anchor, {
          kind: "type",
          from: emptied.anchor,
          to: emptied.anchor,
          text: h.retype,
          userEvent: "input.type",
        });
        let retypeRestoresText = false;
        let retypeDropsBr = false;
        if (typed && typed !== "stay") {
          const tu = M.analyzeHtml(typed.html).units[fx.targetId];
          retypeRestoresText =
            !!tu &&
            tu.tag === fx.tag &&
            tu.runs
              .filter((r) => r.editable)
              .map((r) => r.text)
              .join("")
              .trim() === h.retype;
          retypeDropsBr = !!tu && !placeholderBr(typed.html, tu);
        }

        // Second Backspace: deletes removable empty block and places caret at end of prev (or br.from if prev is blank).
        const second = run(emptied.html, emptied.anchor, emptied.anchor, { kind: "delete", forward: false });
        let secondBackspaceOk = false;
        let secondBackspaceCaretOk = false;
        let wellFormed = toyHtmlWellFormed(emptied.html).ok;
        if (second && second !== "stay") {
          wellFormed = wellFormed && toyHtmlWellFormed(second.html).ok;
          const u2 = M.analyzeHtml(second.html).units;
          const prevAfter = u2[fx.prevId];
          if (fx.removable) {
            secondBackspaceOk = u2.length === beforeUnits.length - 1;
            const prevBr = prevAfter ? placeholderBr(second.html, prevAfter) : null;
            const wantPos = prevBr ? prevBr.from : prevAfter ? M.textEnd(prevAfter) : -1;
            secondBackspaceCaretOk = !!prevAfter && second.anchor === wantPos;
          } else {
            // Table cells stay intact; caret moves to previous cell's end.
            secondBackspaceOk = u2.length === beforeUnits.length && second.html === emptied.html;
            secondBackspaceCaretOk = !!prevAfter && second.anchor === M.textEnd(prevAfter);
          }
        }

        if (h.kind === "p" || h.kind === "p-bold" || h.kind === "p-id-bold" || h.kind === "p-after-blank") observe("reach", "emptied-p");
        else if (h.kind === "h2" || h.kind === "h3") observe("reach", "emptied-heading");
        else if (h.kind.startsWith("li")) observe("reach", "emptied-list");
        else if (h.kind === "td" || h.kind === "th") observe("reach", "emptied-table-cell");
        else if (h.kind === "pre-code") observe("reach", "emptied-code");
        else if (h.kind === "blockquote-p") observe("reach", "emptied-blockquote");
        else if (h.kind.startsWith("div") || h.kind.startsWith("span")) observe("reach", "emptied-div-span");
        else observe("reach", "emptied-nonjoinable");

        observe("out", {
          wellFormed,
          keptUnitCount,
          keptTag,
          keptInner,
          hasPlaceholderBr,
          caretAtBr,
          stableOnReparse,
          retypeRestoresText,
          retypeDropsBr,
          secondBackspaceOk,
          secondBackspaceCaretOk,
          detail: {
            kind: h.kind,
            method: h.method,
            emptiedHtml: emptied.html,
            emptiedAnchor: emptied.anchor,
            secondHtml: second && second !== "stay" ? second.html : second,
            secondAnchor: second && second !== "stay" ? second.anchor : null,
          },
        } satisfies EmptyObservation);
      },
    },
  ],
  check(_h, trace) {
    const out = trace.find((o) => o.checkpoint === "out")?.value as EmptyObservation | undefined;
    if (!out) return violation("TEXT.EMPTY_BLOCKS_PRESERVED_AND_DELETABLE", "out", "missing observation");
    const want = {
      wellFormed: true,
      keptUnitCount: true,
      keptTag: true,
      keptInner: true,
      hasPlaceholderBr: true,
      caretAtBr: true,
      stableOnReparse: true,
      retypeRestoresText: true,
      retypeDropsBr: true,
      secondBackspaceOk: true,
      secondBackspaceCaretOk: true,
    };
    const actual = {
      wellFormed: out.wellFormed,
      keptUnitCount: out.keptUnitCount,
      keptTag: out.keptTag,
      keptInner: out.keptInner,
      hasPlaceholderBr: out.hasPlaceholderBr,
      caretAtBr: out.caretAtBr,
      stableOnReparse: out.stableOnReparse,
      retypeRestoresText: out.retypeRestoresText,
      retypeDropsBr: out.retypeDropsBr,
      secondBackspaceOk: out.secondBackspaceOk,
      secondBackspaceCaretOk: out.secondBackspaceCaretOk,
    };
    const bad = differs("TEXT.EMPTY_BLOCKS_PRESERVED_AND_DELETABLE", "out", actual, want);
    return bad ?? pass;
  },
  calibrations: [
    {
      name: "rejects-collapsed-empty-block",
      law: "TEXT.EMPTY_BLOCKS_PRESERVED_AND_DELETABLE",
      history: "heading-select-backspace",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "out" ? { ...o, value: { ...(o.value as EmptyObservation), hasPlaceholderBr: false } } : o)),
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 2: Special Empty-Block Edge Contracts (forward Delete, cross-block,
// untodo, <br>/<pre> line-holder, Enter in empty heading/summary, sole <p> in <td>)
// ============================================================================

defineOracle<Record<string, never>, Record<string, never>, { ok: true }>({
  id: "text.empty-blocks-edges",
  owns: ["templates/shared/text/api/rules.ts", "templates/shared/text/api/blocks.ts", "templates/shared/text/api/lists.ts"],
  law: {
    id: "TEXT.EMPTY_BLOCKS_EDGE_CONTRACTS",
    statement:
      "Forward Delete at end of a block deletes a following empty block; forward Delete inside an empty block before a non-joinable boundary deletes the empty block; cross-block deletes keep placeholder <br> in emptied blocks and cells; untodo on an empty to-do item leaves <li><br></li>; deleting a lineHolder pair in an otherwise-empty <p>/<pre> leaves one placeholder <br>; Enter in an empty heading/summary makes a <p><br></p> without doubling <br>; sole <p> inside <td> stays intact.",
    authority: "templates/shared/text/api/rules.ts, templates/shared/text/api/blocks.ts, templates/shared/text/api/lists.ts",
  },
  arbitrary: Arbitrary.schema(Schema.Struct({})),
  histories: {
    fixedSeeds: [0],
    runs: 1,
    constructed: [{ name: "all-edges", enters: [], build: () => ({}) }],
  },
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive(_h, observe) {
        // 1. Forward Delete at end of previous block deletes following empty heading/paragraph.
        const fwdDelEmptyH2 = run("<p>Prev</p>\n<h2><br></h2>\n<p>Next</p>", 7, 7, { kind: "delete", forward: true });
        const fwdDelAfterPrevOk =
          !!fwdDelEmptyH2 && fwdDelEmptyH2 !== "stay" && fwdDelEmptyH2.html === "<p>Prev</p>\n<p>Next</p>" && fwdDelEmptyH2.anchor === 7;

        // 2. Forward Delete inside an empty block before a table deletes the empty block and puts caret at cell start.
        const fwdDelBeforeTable = run("<p><br></p>\n<table><tr><td>Cell</td></tr></table>", 3, 3, { kind: "delete", forward: true });
        const fwdDelBeforeTableOk =
          !!fwdDelBeforeTable &&
          fwdDelBeforeTable !== "stay" &&
          fwdDelBeforeTable.html === "<table><tr><td>Cell</td></tr></table>" &&
          fwdDelBeforeTable.anchor === "<table><tr><td>".length;

        // 3. Cross-block joinable delete emptying the whole list keeps <li><br></li>.
        const listAll = "<p>A</p>\n<ul>\n  <li>One</li>\n  <li>Two</li>\n</ul>\n<p>B</p>";
        const listRes = run(listAll, listAll.indexOf("One"), listAll.indexOf("Two") + 3, { kind: "delete", forward: false });
        const crossJoinableOk =
          !!listRes &&
          listRes !== "stay" &&
          listRes.html === "<p>A</p>\n<ul>\n  <li><br></li>\n</ul>\n<p>B</p>" &&
          listRes.anchor === listRes.html.indexOf("<br>");

        // 4. Cross-block non-joinable delete across table cells keeps <br> in every emptied cell.
        const tblSrc = "<table><tr><td>A</td><td>B</td><td>C</td></tr></table>";
        const tblRes = run(tblSrc, tblSrc.indexOf("A"), tblSrc.indexOf("C") + 1, { kind: "delete", forward: false });
        const crossTableOk =
          !!tblRes &&
          tblRes !== "stay" &&
          tblRes.html === "<table><tr><td><br></td><td><br></td><td><br></td></tr></table>" &&
          tblRes.anchor === tblRes.html.indexOf("<br>");

        // 5. untodo on an empty to-do item leaves <li><br></li>, and next Backspace deletes the empty <li>.
        const todoSrc = '<ul>\n  <li>One</li>\n  <li style="list-style: none"><input type="checkbox"> </li>\n</ul>';
        const todoPos = todoSrc.indexOf("</li>\n</ul>");
        const untodoRes = run(todoSrc, todoPos, todoPos, { kind: "delete", forward: false });
        const untodo2 =
          untodoRes && untodoRes !== "stay"
            ? run(untodoRes.html, untodoRes.anchor, untodoRes.anchor, { kind: "delete", forward: false })
            : null;
        const untodoOk =
          !!untodoRes &&
          untodoRes !== "stay" &&
          untodoRes.html === "<ul>\n  <li>One</li>\n  <li><br></li>\n</ul>" &&
          untodoRes.anchor === untodoRes.html.indexOf("<br>") &&
          !!untodo2 &&
          untodo2 !== "stay" &&
          untodo2.html === "<ul>\n  <li>One</li>\n</ul>";

        // 6. Backspace on <p><br>|<br></p> and <pre><code>\n|<br></code></pre> keeps one <br>.
        const dblBr = run("<p><br><br></p>", 7, 7, { kind: "delete", forward: false });
        const preNl = run("<pre><code>\n<br></code></pre>", 12, 12, { kind: "delete", forward: false });
        const holdersOk =
          !!dblBr &&
          dblBr !== "stay" &&
          dblBr.html === "<p><br></p>" &&
          dblBr.anchor === 3 &&
          !!preNl &&
          preNl !== "stay" &&
          preNl.html === "<pre><code><br></code></pre>" &&
          preNl.anchor === 11;

        // 7. Enter in empty <h2>|<br></h2> produces <h2><br></h2>\n<p><br></p>; Enter in empty <summary>|<br></summary> adds <p><br></p>;
        //    Enter in mid-<summary> inserts <br> rather than breaking out.
        const h2Enter = run("<h2><br></h2>", 4, 4, { kind: "enter", shift: false });
        const sumEnter = run("<details><summary><br></summary></details>", 18, 18, { kind: "enter", shift: false });
        const sumMid = run("<details><summary>AB</summary></details>", 19, 19, { kind: "enter", shift: false });
        const enterEmptyOk =
          !!h2Enter &&
          h2Enter !== "stay" &&
          h2Enter.html === "<h2><br></h2>\n<p><br></p>" &&
          h2Enter.anchor === h2Enter.html.lastIndexOf("<br>") &&
          !!sumEnter &&
          sumEnter !== "stay" &&
          sumEnter.html === "<details><summary><br></summary></details>\n<p><br></p>" &&
          !!sumMid &&
          sumMid !== "stay" &&
          sumMid.html === "<details><summary>A<br>B</summary></details>";

        // 8. Sole <p><br></p> inside <td> stays intact on Backspace (moves caret to prev cell); second <p><br></p> inside <td> deletes.
        const tdP = "<table><tr><td>A</td><td><p><br></p></td></tr></table>";
        const tdPRes = run(tdP, tdP.indexOf("<br>"), tdP.indexOf("<br>"), { kind: "delete", forward: false });
        const tdTwoP = "<table><tr><td><p>A</p><p><br></p></td></tr></table>";
        const tdTwoPRes = run(tdTwoP, tdTwoP.indexOf("<br>"), tdTwoP.indexOf("<br>"), { kind: "delete", forward: false });
        const soleTdPOk =
          !!tdPRes &&
          tdPRes !== "stay" &&
          tdPRes.html === tdP &&
          tdPRes.anchor === tdP.indexOf("A") + 1 &&
          !!tdTwoPRes &&
          tdTwoPRes !== "stay" &&
          tdTwoPRes.html === "<table><tr><td><p>A</p></td></tr></table>";

        // 9. holdsEmpty & placeholderBr boundaries:
        //    - partial delete in div-with-button does NOT insert <br>
        //    - deleting text before <img> in <div> does NOT insert <br>
        //    - no-op replace (from == to, text "") does NOT insert <br>
        //    - <p>a<br></p> and <p><br><img src="x"></p> are NOT placeholderBr
        const rowPart = '<div class="row"><span>Tag</span><button>Go</button></div>';
        const rowPartRes = run(rowPart, rowPart.indexOf("g"), rowPart.indexOf("g") + 1, { kind: "delete", forward: false });
        const divImg = '<div>Hi<img src="x.png"></div>';
        const divImgRes = run(divImg, 5, 7, { kind: "delete", forward: false });
        const noopRep = run("<p>Hi</p>", 3, 3, { kind: "type", from: 3, to: 3, text: "", userEvent: "delete" });
        const brWithText = M.analyzeHtml("<p>a<br></p>").units[0]!;
        const brWithImg = M.analyzeHtml('<p><br><img src="x.png"></p>').units[0]!;
        const holdsEmptyBoundsOk =
          !!rowPartRes &&
          rowPartRes !== "stay" &&
          rowPartRes.html === '<div class="row"><span>Ta</span><button>Go</button></div>' &&
          !!divImgRes &&
          divImgRes !== "stay" &&
          divImgRes.html === '<div><img src="x.png"></div>' &&
          !!noopRep &&
          noopRep !== "stay" &&
          noopRep.html === "<p>Hi</p>" &&
          placeholderBr("<p>a<br></p>", brWithText) === null &&
          placeholderBr('<p><br><img src="x.png"></p>', brWithImg) === null;

        // 10. removeBlankBlock indent & blank-target boundaries:
        //     - empty wrapper <div><p><br></p></div> after blank <td><br></td> climbs & moves caret to <td>'s br.from
        //     - indented <p><br></p> before <table> inside <section> preserves <table>'s indentation
        const wrapAfterBlankTd = "<table><tr><td><br></td></tr></table>\n<section><p><br></p></section>";
        const wrapRes = run(wrapAfterBlankTd, wrapAfterBlankTd.lastIndexOf("<br>"), wrapAfterBlankTd.lastIndexOf("<br>"), {
          kind: "delete",
          forward: false,
        });
        const indBeforeTbl = "<section>\n  <p><br></p>\n  <table><tr><td>Cell</td></tr></table>\n</section>";
        const indRes = run(indBeforeTbl, indBeforeTbl.indexOf("<br>"), indBeforeTbl.indexOf("<br>"), { kind: "delete", forward: true });
        const removeBlankBoundsOk =
          !!wrapRes &&
          wrapRes !== "stay" &&
          wrapRes.html === "<table><tr><td><br></td></tr></table>" &&
          wrapRes.anchor === "<table><tr><td>".length &&
          !!indRes &&
          indRes !== "stay" &&
          indRes.html === "<section>\n  <table><tr><td>Cell</td></tr></table>\n</section>" &&
          indRes.anchor === indRes.html.indexOf("Cell");

        observe("checks", {
          fwdDelAfterPrevOk,
          fwdDelBeforeTableOk,
          crossJoinableOk,
          crossTableOk,
          untodoOk,
          holdersOk,
          enterEmptyOk,
          soleTdPOk,
          holdsEmptyBoundsOk,
          removeBlankBoundsOk,
        });
      },
    },
  ],
  check(_h, trace) {
    return (
      differs("TEXT.EMPTY_BLOCKS_EDGE_CONTRACTS", "checks", trace.find((o) => o.checkpoint === "checks")?.value, {
        fwdDelAfterPrevOk: true,
        fwdDelBeforeTableOk: true,
        crossJoinableOk: true,
        crossTableOk: true,
        untodoOk: true,
        holdersOk: true,
        enterEmptyOk: true,
        soleTdPOk: true,
        holdsEmptyBoundsOk: true,
        removeBlankBoundsOk: true,
      }) ?? pass
    );
  },
  calibrations: [
    {
      name: "rejects-broken-edge-contract",
      law: "TEXT.EMPTY_BLOCKS_EDGE_CONTRACTS",
      history: "all-edges",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "checks" ? { ...o, value: { ...(o.value as Record<string, unknown>), untodoOk: false } } : o)),
    },
  ],
  determinism: true,
});
