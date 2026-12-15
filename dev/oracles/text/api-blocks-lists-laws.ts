// Erga Oracles for Text Editor Core API (Part 1): lists, blocks, and block-type.
import { ChangeSet, EditorSelection } from "@codemirror/state";
import { Arbitrary, Schema } from "effect";
import { BLOCK_TYPES } from "../../../contracts/page/source.ts";
import * as M from "../../../shared/manuscript.ts";
import { blocksIn, blockType, setBlockType, typeOf } from "../../../templates/shared/text/api/block-type.ts";
import {
  backspaceBlock,
  clickBelow,
  documentEnd,
  enterBlock,
  INDENT,
  indentBlocks,
  leaveCode,
  retag,
} from "../../../templates/shared/text/api/blocks.ts";
import {
  carryLists,
  compatibleLists,
  dropBlankItem,
  elements,
  enterItem,
  indentItems,
  itemOf,
  itemSplit,
  listNeighbors,
  untodo,
  unwrapItemP,
  type Change,
} from "../../../templates/shared/text/api/lists.ts";
import type { Page } from "../../../templates/shared/text/api/rules.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { toyExtractListItems, toyHtmlWellFormed, toyListIndent, toyRenderList, type ToyListItem } from "./toy.ts";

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

function makePage(src: string, opts?: { lockedTag?: string; openSummary?: boolean }): Page {
  const { units } = M.analyzeHtml(src);
  return {
    src,
    units,
    decode: M.basicDecoder,
    editable: (u) => !opts?.lockedTag || u.tag !== opts.lockedTag,
    open: () => opts?.openSummary ?? false,
  };
}

// ============================================================================
// Oracle 1: List Indent/Outdent Tree Differential & List Edits (`lists.ts`)
// ============================================================================

const ListStepSchema = Schema.Struct({
  fromIdx: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 })),
  toIdx: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 })),
  out: Schema.Boolean,
});

const ListHistorySchema = Schema.Struct({
  kind: Schema.Literals(["ul", "ol"]),
  count: Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 5 })),
  steps: Schema.Array(ListStepSchema).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
});
type ListHistory = typeof ListHistorySchema.Type;

function initItems(plan: ListHistory): ToyListItem[] {
  return Array.from({ length: plan.count }, (_, i) => ({
    text: `Item${i + 1}`,
    depth: 0,
    kind: plan.kind,
  }));
}

function runToyList(plan: ListHistory) {
  let items = initItems(plan);
  const snapshots: { moved: boolean; items: ToyListItem[] }[] = [];
  for (const s of plan.steps) {
    const p1 = s.fromIdx % items.length;
    const p2 = s.toIdx % items.length;
    const a = Math.min(p1, p2);
    const b = Math.max(p1, p2);
    const next = toyListIndent(items, a, b, s.out);
    if (next === "stay") {
      snapshots.push({ moved: false, items: items.map((x) => ({ ...x })) });
    } else {
      items = next;
      snapshots.push({ moved: true, items: items.map((x) => ({ ...x })) });
    }
  }
  return snapshots;
}

function listReaches(plan: ListHistory): Set<string> {
  const r = new Set<string>();
  const snaps = runToyList(plan);
  let maxDepth = 0;
  let sawIndent = false;
  let sawOutdent = false;
  let sawStay = false;
  for (let i = 0; i < snaps.length; i++) {
    const s = snaps[i]!;
    if (!s.moved) sawStay = true;
    else if (plan.steps[i]!.out) sawOutdent = true;
    else sawIndent = true;
    for (const it of s.items) if (it.depth > maxDepth) maxDepth = it.depth;
  }
  if (sawIndent) r.add("indent");
  if (sawOutdent) r.add("outdent");
  if (sawStay) r.add("stay");
  if (maxDepth >= 2) r.add("depth-2");
  return r;
}

defineOracle<ListHistory, ListHistory, ReturnType<typeof runToyList>>({
  id: "text.lists-indent-and-ops",
  owns: ["templates/shared/text/api/lists.ts"],
  law: {
    id: "TEXT.LIST_TREE_CONSERVATION",
    statement:
      "indentItems matches the independent list-tree model across arbitrary Tab/Shift+Tab sequences, preserving item order, text, well-formed HTML, and caret bounds; enterItem, itemSplit, untodo, dropBlankItem, carryLists, compatibleLists, listNeighbors, and unwrapItemP satisfy their exact structural contracts.",
    authority: "templates/shared/text/api/lists.ts",
  },
  arbitrary: Arbitrary.schema(ListHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      {
        name: "indent-depth2-outdent-and-stay",
        enters: ["indent", "outdent", "stay", "depth-2"],
        build: () => ({
          kind: "ul",
          count: 4,
          steps: [
            { fromIdx: 0, toIdx: 0, out: false },
            { fromIdx: 1, toIdx: 1, out: false },
            { fromIdx: 2, toIdx: 2, out: false },
            { fromIdx: 2, toIdx: 2, out: false },
            { fromIdx: 1, toIdx: 2, out: true },
            { fromIdx: 2, toIdx: 2, out: true },
          ],
        }),
      },
      {
        name: "outdent-merges-trailing-siblings-into-existing-nested-list",
        enters: ["indent", "outdent", "stay", "depth-2"],
        build: () => ({
          kind: "ul",
          count: 5,
          steps: [
            { fromIdx: 1, toIdx: 4, out: false },
            { fromIdx: 2, toIdx: 2, out: false },
            { fromIdx: 1, toIdx: 1, out: true },
            { fromIdx: 2, toIdx: 3, out: false },
          ],
        }),
      },
    ],
  },
  states: ["indent", "outdent", "stay", "depth-2"],
  reached: listReaches,
  model: runToyList,
  targets: [
    {
      name: "real",
      kind: "real",
      drive(plan, observe) {
        let html = toyRenderList(initItems(plan));
        const snapshots: { moved: boolean; items: ToyListItem[] }[] = [];
        let wellFormed = true;
        let caretOk = true;
        for (const s of plan.steps) {
          const units = M.analyzeHtml(html).units;
          const p1 = s.fromIdx % units.length;
          const p2 = s.toIdx % units.length;
          const a = Math.min(p1, p2);
          const b = Math.max(p1, p2);
          const sel = EditorSelection.range(M.textStart(units[a]!), M.textEnd(units[b]!));
          const res = indentItems(html, units, sel, s.out, () => true);
          if (res === "stay" || res === null) {
            snapshots.push({ moved: false, items: toyExtractListItems(html) });
          } else {
            html = applyChanges(html, res.changes);
            if (!toyHtmlWellFormed(html).ok) wellFormed = false;
            if (res.selection.anchor < 0 || res.selection.anchor > html.length) caretOk = false;
            snapshots.push({ moved: true, items: toyExtractListItems(html) });
          }
        }
        observe("snapshots", snapshots);

        // Exact assertions on all exported list operations
        let helpersOk = wellFormed && caretOk;

        // 1. enterItem exact outcomes: single, first, middle (ol start=3), last, nested, todo-start, headOf-mid, <p>-mid
        const runEnter = (src: string, unitIdx: number, posFn: (u: M.Unit) => number) => {
          const u = M.analyzeHtml(src).units;
          const ed = enterItem(src, u, u[unitIdx]!, posFn(u[unitIdx]!));
          return ed ? { html: applyChanges(src, ed.changes), anchor: ed.selection.anchor } : null;
        };
        const eSingle = runEnter("<ul>\n  <li><br></li>\n</ul>", 0, (u) => u.contentFrom);
        const eFirst = runEnter("<ul>\n  <li><br></li>\n  <li>B</li>\n</ul>", 0, (u) => u.contentFrom);
        const eMidOl = runEnter("<ol>\n  <li>A</li>\n  <li><br></li>\n  <li>C</li>\n</ol>", 1, (u) => u.contentFrom);
        const eLast = runEnter("<ul>\n  <li>A</li>\n  <li><br></li>\n</ul>", 1, (u) => u.contentFrom);
        const eNested = runEnter("<ul>\n  <li>A\n    <ul>\n      <li><br></li>\n    </ul>\n  </li>\n</ul>", 1, (u) => u.contentFrom);
        const eTodoStart = runEnter('<ul>\n  <li style="list-style: none"><input type="checkbox"> Task</li>\n</ul>', 0, (u) =>
          M.textStart(u)
        );
        const eHeadMid = runEnter(
          "<ul>\n  <li>Hello\n    <ul>\n      <li>Sub</li>\n    </ul>\n  </li>\n</ul>",
          0,
          (u) => u.contentFrom + 2
        );
        const eParaMid = runEnter(
          "<ul>\n  <li><p>Hello</p>\n    <ul>\n      <li>Sub</li>\n    </ul>\n  </li>\n</ul>",
          0,
          (u) => u.contentFrom + 2
        );
        const ePlain = runEnter("<ul><li>Plain</li></ul>", 0, (u) => u.contentFrom + 2);
        if (
          eSingle?.html !== "<p><br></p>" ||
          eFirst?.html !== "<p><br></p>\n<ul>\n  <li>B</li>\n</ul>" ||
          !eMidOl?.html.includes('<ol start="2">') ||
          !eMidOl?.html.includes("<p><br></p>") ||
          eLast?.html !== "<ul>\n  <li>A</li>\n</ul>\n<p><br></p>" ||
          eNested?.html !== "<ul>\n  <li>A</li>\n  <li><br></li>\n</ul>" ||
          !eTodoStart?.html.includes('<input type="checkbox"> </li>') ||
          !eHeadMid?.html.includes("<li>He</li>") ||
          !eHeadMid?.html.includes("<li>llo") ||
          !eParaMid?.html.includes("<li>He</li>") ||
          !eParaMid?.html.includes("<li><p>llo</p>") ||
          ePlain !== null
        ) {
          helpersOk = false;
        }

        // 2. untodo
        const todoSrc = '<ul><li style="list-style: none"><input type="checkbox"> Buy milk</li></ul>';
        const todoU = M.analyzeHtml(todoSrc).units[0]!;
        const ut = untodo(todoSrc, todoU, M.textStart(todoU));
        if (!ut || applyChanges(todoSrc, ut.changes) !== "<ul><li>Buy milk</li></ul>" || untodo(todoSrc, todoU, todoU.contentTo) !== null) {
          helpersOk = false;
        }

        // 3. dropBlankItem
        const blankSrc = "<ul>\n  <li><br></li>\n  <li>Keep</li>\n</ul>";
        const bu = M.analyzeHtml(blankSrc).units;
        const db = dropBlankItem(blankSrc, bu[0]!, bu[1]!);
        if (!db || applyChanges(blankSrc, [db]) !== "<ul>\n  <li>Keep</li>\n</ul>") helpersOk = false;

        // 4. carryLists: first item lifts, second into plain prev, second into prev with same-kind list & different-kind list
        const carryFirst = "<p>P</p><ul>\n  <li>First\n    <ul>\n      <li>Sub</li>\n    </ul>\n  </li>\n  <li>Second</li>\n</ul>";
        const cfU = M.analyzeHtml(carryFirst).units;
        const cf = carryLists(carryFirst, cfU[0]!, cfU[1]!);
        const carryPrevPlain = "<ul>\n  <li>One</li>\n  <li>Two\n    <ul>\n      <li>Sub</li>\n    </ul>\n  </li>\n</ul>";
        const cpU = M.analyzeHtml(carryPrevPlain).units;
        const cp = carryLists(carryPrevPlain, cpU[0]!, cpU[1]!);
        const carryPrevSame =
          "<ul>\n  <li>One\n    <ul>\n      <li>A</li>\n    </ul>\n  </li>\n  <li>Two\n    <ul>\n      <li>B</li>\n    </ul>\n    <ol>\n      <li>C</li>\n    </ol>\n  </li>\n</ul>";
        const csU = M.analyzeHtml(carryPrevSame).units;
        const cs = carryLists(carryPrevSame, csU[1]!, csU[2]!);
        if (!cf || cf.changes.length !== 1 || !cp || !cp.after.includes("<ul>") || !cs || cs.changes.length !== 2 || cfU.length !== 4) {
          helpersOk = false;
        }

        // 5. itemSplit (both <p> item and headOf nested-list item) + unwrapItemP
        const pLiSrc = "<ul><li><p>Top</p><ul><li>Sub</li></ul></li></ul>";
        const pLiUnits = M.analyzeHtml(pLiSrc).units;
        const spP = itemSplit(pLiSrc, pLiUnits[0]!);
        const headLiSrc = "<ul><li>Top<ul><li>Sub</li></ul></li></ul>";
        const spHead = itemSplit(headLiSrc, M.analyzeHtml(headLiSrc).units[0]!);
        const plainLi = "<ul><li>Plain</li></ul>";
        if (
          !spP ||
          spP.close !== "</li>" ||
          spP.to !== null ||
          !spP.drop ||
          !spHead ||
          spHead.close !== "</li>" ||
          spHead.to !== null ||
          spHead.drop !== null ||
          itemSplit(plainLi, M.analyzeHtml(plainLi).units[0]!) !== null
        ) {
          helpersOk = false;
        }
        const pTree = M.parseHtml(pLiSrc);
        const liEl = elements(elements(pTree)[0]!)[0]!;
        const [pEl, subUl] = elements(liEl);
        const unwrapped = unwrapItemP(pLiSrc, pEl!, new Set([subUl!]));
        if (!unwrapped || unwrapped.open.from !== pEl!.from || unwrapped.closeTo !== liEl.closeFrom) helpersOk = false;

        // 6. compatibleLists & listNeighbors & itemOf(null) & indentItems outside list (returns null)
        const twoLists = '<ol start="1" id="a"><li>A</li></ol><p>x</p><ol start="5"><li>B</li></ol><ol class="c"><li>C</li></ol>';
        const tTree = M.parseHtml(twoLists);
        const [l1, midP, l2, l3] = elements(tTree);
        const nb = listNeighbors(twoLists, midP!, "ol");
        const pOnly = "<p>not a list</p>";
        const pOnlyU = M.analyzeHtml(pOnly).units;
        if (
          !compatibleLists(twoLists, l1!, l2!) ||
          compatibleLists(twoLists, l1!, l3!) ||
          nb.prev !== l1 ||
          nb.next !== l2 ||
          itemOf(null) !== null ||
          indentItems(pOnly, pOnlyU, EditorSelection.cursor(pOnlyU[0]!.contentFrom), false, () => true) !== null
        ) {
          helpersOk = false;
        }

        // 7. Flat single-line list stays single-line, and outdent unwraps <p> inside parent <li>
        const flatSrc = "<ul><li>A</li><li>B</li></ul>";
        const flatU = M.analyzeHtml(flatSrc).units;
        const flatIn = indentItems(flatSrc, flatU, EditorSelection.cursor(flatU[1]!.contentFrom), false, () => true);
        const unwrapSrc = "<ul>\n  <li><p>A</p>\n    <ul>\n      <li>B</li>\n    </ul>\n  </li>\n</ul>";
        const unwrapU = M.analyzeHtml(unwrapSrc).units;
        const unwrapOut = indentItems(unwrapSrc, unwrapU, EditorSelection.cursor(unwrapU[1]!.contentFrom), true, () => true);
        if (
          !flatIn ||
          flatIn === "stay" ||
          applyChanges(flatSrc, flatIn.changes).includes("\n") ||
          !unwrapOut ||
          unwrapOut === "stay" ||
          applyChanges(unwrapSrc, unwrapOut.changes).includes("<p>")
        ) {
          helpersOk = false;
        }

        observe("helpersOk", helpersOk);
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        observe("snapshots", runToyList(plan));
        observe("helpersOk", true);
      },
    },
  ],
  check(_plan, trace, expected) {
    const byKey = new Map(trace.map((o) => [o.checkpoint, o.value]));
    return (
      differs("TEXT.LIST_TREE_CONSERVATION", "snapshots", byKey.get("snapshots"), expected) ??
      differs("TEXT.LIST_TREE_CONSERVATION", "helpersOk", byKey.get("helpersOk"), true) ??
      pass
    );
  },
  differential: { against: ["real", "toy"] },
  calibrations: [
    {
      name: "rejects-corrupted-list-depth",
      law: "TEXT.LIST_TREE_CONSERVATION",
      history: "indent-depth2-outdent-and-stay",
      corrupt(trace) {
        return trace.map((o) => (o.checkpoint === "snapshots" ? { ...o, value: [] } : o));
      },
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 2: Block Operations (`templates/shared/text/api/blocks.ts`)
// ============================================================================

const BlocksPlanSchema = Schema.Struct({
  headingLevel: Schema.Literals(["h1", "h2", "h3", "h4", "h5", "h6"]),
  indentSteps: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4 })),
  summaryOpen: Schema.Boolean,
  quoteCount: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 })),
});
type BlocksPlan = typeof BlocksPlanSchema.Type;

defineOracle<BlocksPlan, BlocksPlan, { ok: true }>({
  id: "text.blocks-rules",
  owns: ["templates/shared/text/api/blocks.ts"],
  law: {
    id: "TEXT.BLOCKS_SAFE_TRANSFORMS",
    statement:
      "retag handles both closed and unclosed elements cleanly, unquote splits blockquotes without duplicating id, backspaceBlock/enterBlock/leaveCode/clickBelow produce exact expected HTML and caret anchors, documentEnd walks flow containers, and indentBlocks round-trips Tab/Shift+Tab.",
    authority: "templates/shared/text/api/blocks.ts",
  },
  arbitrary: Arbitrary.schema(BlocksPlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    constructed: [
      {
        name: "unclosed-heading-and-quote-split-id",
        enters: ["quote-split", "summary-open"],
        build: () => ({ headingLevel: "h2", indentSteps: 2, summaryOpen: true, quoteCount: 3 }),
      },
    ],
  },
  states: ["quote-split", "summary-open"],
  reached: (plan) => {
    const r = new Set<string>();
    if (plan.quoteCount === 3) r.add("quote-split");
    if (plan.summaryOpen) r.add("summary-open");
    return r;
  },
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive(plan, observe) {
        // 1. retag on closed and unclosed headings; backspaceBlock leaves a heading to the join (rules.ts), which at the
        // page's top does nothing (Pete's decision, 2026-12-15)
        let unclosedOk = true;
        try {
          const eofSrc = `<${plan.headingLevel}>Hello`;
          const eofU = M.analyzeHtml(eofSrc).units[0]!;
          if (backspaceBlock(eofSrc, eofU, M.textStart(eofU)) !== null) unclosedOk = false;
          if (applyChanges(eofSrc, retag(eofSrc, eofU.node, "p")) !== "<p>Hello") unclosedOk = false;

          const impSrc = `<${plan.headingLevel}>One<h1>Two</h1>`;
          const impU = M.analyzeHtml(impSrc).units[0]!;
          if (applyChanges(impSrc, retag(impSrc, impU.node, "p")) !== "<p>One<h1>Two</h1>") unclosedOk = false;

          const closedSrc = `<${plan.headingLevel} class="x">Title</${plan.headingLevel}>`;
          const closedU = M.analyzeHtml(closedSrc).units[0]!;
          const rt = applyChanges(closedSrc, retag(closedSrc, closedU.node, "p"));
          if (rt !== '<p class="x">Title</p>') unclosedOk = false;
        } catch {
          unclosedOk = false;
        }

        // 2. unquote: single, first, middle (id non-duplication), last + backspaceBlock on quote first vs second
        const ps = Array.from({ length: plan.quoteCount }, (_, i) =>
          i === Math.floor(plan.quoteCount / 2) ? "<p><br></p>" : `<p>P${i}</p>`
        );
        const qSrc = `<blockquote id="q1">\n  ${ps.join("\n  ")}\n</blockquote>`;
        const qUnits = M.analyzeHtml(qSrc).units;
        const emptyQ = qUnits[Math.floor(plan.quoteCount / 2)]!;
        const qEd = enterBlock(qSrc, emptyQ, emptyQ.contentFrom, false);
        let quoteOk = false;
        if (qEd) {
          const qNext = applyChanges(qSrc, qEd.changes);
          const idMatches = qNext.match(/\bid="q1"/g) ?? [];
          const expectedQuoteCount = plan.quoteCount === 1 ? 0 : plan.quoteCount === 2 ? 1 : 2;
          const actualQuoteCount = (qNext.match(/<blockquote\b/g) ?? []).length;
          quoteOk = toyHtmlWellFormed(qNext).ok && idMatches.length <= 1 && actualQuoteCount === expectedQuoteCount;
        }
        const qFirstSrc = "<blockquote>\n  <p>First</p>\n  <p>Second</p>\n</blockquote>";
        const qFirstU = M.analyzeHtml(qFirstSrc).units;
        const qBs0 = backspaceBlock(qFirstSrc, qFirstU[0]!, M.textStart(qFirstU[0]!));
        const qBs1 = backspaceBlock(qFirstSrc, qFirstU[1]!, M.textStart(qFirstU[1]!));
        const qLastSrc = "<blockquote>\n  <p>A</p>\n  <p><br></p>\n</blockquote>";
        const qLastU = M.analyzeHtml(qLastSrc).units;
        const qLastEd = enterBlock(qLastSrc, qLastU[1]!, qLastU[1]!.contentFrom, false);
        if (
          !qBs0 ||
          !applyChanges(qFirstSrc, qBs0.changes).startsWith("<p>First</p>\n<blockquote>") ||
          qBs1 !== null ||
          !qLastEd ||
          !applyChanges(qLastSrc, qLastEd.changes).endsWith("</blockquote>\n  <p><br></p>")
        ) {
          quoteOk = false;
        }

        // 3. backspaceBlock on top-level first li (single & multi), second li (null), nested li (null)
        const li1 = "<ul>\n  <li>Only</li>\n</ul>";
        const li1U = M.analyzeHtml(li1).units[0]!;
        const li1Ed = backspaceBlock(li1, li1U, M.textStart(li1U));
        const li2 = "<ul>\n  <li>First</li>\n  <li>Second</li>\n</ul>";
        const li2U = M.analyzeHtml(li2).units;
        const li2Ed = backspaceBlock(li2, li2U[0]!, M.textStart(li2U[0]!));
        const liNested = "<ul><li>A<ul><li>B</li></ul></li></ul>";
        const liNestedU = M.analyzeHtml(liNested).units;
        const listBsOk =
          !!li1Ed &&
          applyChanges(li1, li1Ed.changes) === "<p>Only</p>" &&
          !!li2Ed &&
          applyChanges(li2, li2Ed.changes) === "<p>First</p>\n<ul>\n  <li>Second</li>\n</ul>" &&
          backspaceBlock(li2, li2U[1]!, M.textStart(li2U[1]!)) === null &&
          backspaceBlock(liNested, liNestedU[1]!, M.textStart(liNestedU[1]!)) === null;

        // 4. enterBlock on <pre> and <summary> + leaveCode
        const preSrc = "<pre><code>abc</code></pre>";
        const preU = M.analyzeHtml(preSrc).units[0]!;
        const preEnd = enterBlock(preSrc, preU, M.textEnd(preU), false);
        const preMid = enterBlock(preSrc, preU, M.textStart(preU) + 1, false);
        const lc = leaveCode(preSrc, [preU], preU);
        const lcNotLast = leaveCode(preSrc + "<p>after</p>", M.analyzeHtml(preSrc + "<p>after</p>").units, preU);
        const detSrc = "<details><summary>Sum</summary><p>Body</p></details>";
        const detU = M.analyzeHtml(detSrc).units[0]!;
        const sumEnd = enterBlock(detSrc, detU, M.textEnd(detU), plan.summaryOpen);
        const sumMid = enterBlock(detSrc, detU, M.textStart(detU) + 1, plan.summaryOpen);
        const codeSumOk =
          !!preEnd &&
          applyChanges(preSrc, preEnd.changes) === "<pre><code>abc\n<br></code></pre>" &&
          !!preMid &&
          applyChanges(preSrc, preMid.changes) === "<pre><code>a\nbc</code></pre>" &&
          !!lc &&
          applyChanges(preSrc, lc.changes) === "<pre><code>abc</code></pre>\n<p><br></p>" &&
          lcNotLast === null &&
          !!sumEnd &&
          (plan.summaryOpen
            ? applyChanges(detSrc, sumEnd.changes) === "<details><summary>Sum</summary>\n<p><br></p><p>Body</p></details>"
            : applyChanges(detSrc, sumEnd.changes) === "<details><summary>Sum</summary><p>Body</p></details>\n<p><br></p>") &&
          !!sumMid &&
          applyChanges(detSrc, sumMid.changes) === "<details><summary>S<br>um</summary><p>Body</p></details>";

        // 5. documentEnd & clickBelow
        const mainDoc = "<body>\n  <main>\n    <p>Hello</p>\n  </main>\n  <script>1</script>\n</body>";
        const ma = M.analyzeHtml(mainDoc);
        const endEnter = documentEnd(mainDoc, ma.tree, ma.units);
        const endStop = documentEnd(mainDoc, ma.tree, ma.units, () => false);
        const cbEmptyP = "<body>\n  <p><br></p>\n</body>";
        const cba = M.analyzeHtml(cbEmptyP);
        const reuse = clickBelow(cbEmptyP, cba.tree, cba.units);
        const cbEmptyBody = "<body>\n  <script>1</script>\n</body>";
        const cbba = M.analyzeHtml(cbEmptyBody);
        const inEmptyBody = clickBelow(cbEmptyBody, cbba.tree, cbba.units);
        const cbTrail = "<body><p>A</p>loose</body>";
        const cbta = M.analyzeHtml(cbTrail);
        const afterTrail = clickBelow(cbTrail, cbta.tree, cbta.units);
        const clickBelowOk =
          endEnter.container.tag === "main" &&
          endEnter.last?.tag === "p" &&
          endStop.container.tag === "body" &&
          endStop.last?.tag === "main" &&
          reuse.changes.length === 0 &&
          reuse.undo === "type" &&
          applyChanges(cbEmptyBody, inEmptyBody.changes).includes("<p><br></p>\n  <script>") &&
          applyChanges(cbTrail, afterTrail.changes) === "<body><p>A</p>loose\n<p><br></p></body>";

        // 6. indentBlocks: Tab / Shift+Tab round-trip, no-op at 0px, null on non-indentable
        let indentSrc = '<p style="color: red">Hello</p>';
        const origIndent = indentSrc;
        const zeroOut = indentBlocks(indentSrc, M.analyzeHtml(indentSrc).units, 23, 28, true);
        const nonIndent = indentBlocks("<td>x</td>", M.analyzeHtml("<td>x</td>").units, 4, 5, false);
        let indentOk = Array.isArray(zeroOut) && zeroOut.length === 0 && nonIndent === null;
        for (let i = 0; i < plan.indentSteps; i++) {
          const u = M.analyzeHtml(indentSrc).units;
          const ch = indentBlocks(indentSrc, u, u[0]!.contentFrom, u[0]!.contentTo, false);
          if (!ch?.length) indentOk = false;
          else indentSrc = applyChanges(indentSrc, ch);
        }
        if (!indentSrc.includes(`margin-left: ${plan.indentSteps * INDENT}px`)) indentOk = false;
        for (let i = 0; i < plan.indentSteps; i++) {
          const u = M.analyzeHtml(indentSrc).units;
          const ch = indentBlocks(indentSrc, u, u[0]!.contentFrom, u[0]!.contentTo, true);
          if (!ch?.length) indentOk = false;
          else indentSrc = applyChanges(indentSrc, ch);
        }
        if (indentSrc !== origIndent) indentOk = false;

        observe("checks", { unclosedOk, quoteOk, listBsOk, codeSumOk, clickBelowOk, indentOk });
      },
    },
  ],
  check(_plan, trace) {
    return (
      differs("TEXT.BLOCKS_SAFE_TRANSFORMS", "checks", trace.find((o) => o.checkpoint === "checks")?.value, {
        unclosedOk: true,
        quoteOk: true,
        listBsOk: true,
        codeSumOk: true,
        clickBelowOk: true,
        indentOk: true,
      }) ?? pass
    );
  },
  calibrations: [
    {
      name: "rejects-unclosed-retag-corruption",
      law: "TEXT.BLOCKS_SAFE_TRANSFORMS",
      history: "unclosed-heading-and-quote-split-id",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "checks" ? { ...o, value: { ...(o.value as Record<string, unknown>), unclosedOk: false } } : o
        );
      },
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 3: Block Type Conversions (`templates/shared/text/api/block-type.ts`)
// ============================================================================

const BlockTypePlanSchema = Schema.Struct({
  seq: Schema.Array(Schema.Literals([...BLOCK_TYPES])).check(Schema.isMinLength(2), Schema.isMaxLength(5)),
  multiBlock: Schema.Boolean,
  partialList: Schema.Boolean,
});
type BlockTypePlan = typeof BlockTypePlanSchema.Type;

function visibleWords(html: string): string {
  return M.analyzeHtml(html)
    .units.map((u) => u.runs.map((r) => r.text).join(" "))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

defineOracle<BlockTypePlan, BlockTypePlan, { ok: true }>({
  id: "text.block-type-transitions",
  owns: ["templates/shared/text/api/block-type.ts"],
  law: {
    id: "TEXT.BLOCK_TYPE_CLOSURE_AND_PRESERVATION",
    statement:
      "Every sequence of setBlockType transitions across all 12 BlockTypes preserves visible text and well-formed HTML, converges to the target type, is idempotent, merges adjacent plain lists/quotes while preserving attributed ones, and rejects untyped/nested-stuck blocks.",
    authority: "templates/shared/text/api/block-type.ts",
  },
  arbitrary: Arbitrary.schema(BlockTypePlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      {
        name: "full-cycle-p-h2-ul-todo-ol-quote-code-p",
        enters: ["multi-block", "partial-list", "code-roundtrip"],
        build: () => ({ seq: ["h2", "ul", "todo", "ol", "code"], multiBlock: true, partialList: true }),
      },
    ],
  },
  states: ["multi-block", "partial-list", "code-roundtrip"],
  reached: (plan) => {
    const r = new Set<string>();
    if (plan.multiBlock) r.add("multi-block");
    if (plan.partialList) r.add("partial-list");
    if (plan.seq.includes("code")) r.add("code-roundtrip");
    return r;
  },
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive(plan, observe) {
        let html = plan.multiBlock ? "<body>\n  <p>Alpha</p>\n  <p>Beta</p>\n</body>" : "<body>\n  <p>Alpha</p>\n</body>";
        const origWords = visibleWords(html);
        let wellFormed = true;
        let textPreserved = true;
        let typeConverged = true;
        let idempotent = true;

        for (const target of plan.seq) {
          const page = makePage(html);
          const selected = blocksIn(page.units, page.units[0]!.contentFrom, page.units.at(-1)!.contentTo);
          const res = setBlockType(page, selected, target);
          if ("why" in res) {
            typeConverged = false;
            break;
          }
          html = applyChanges(html, res.changes);
          if (!toyHtmlWellFormed(html).ok) wellFormed = false;
          if (visibleWords(html) !== origWords) textPreserved = false;

          const nextPage = makePage(html);
          const actualType = typeOf(nextPage, nextPage.units);
          if (actualType !== target) typeConverged = false;
          for (const u of nextPage.units) {
            if (blockType(html, u) !== target) typeConverged = false;
          }
          const again = setBlockType(nextPage, nextPage.units, target);
          if ("why" in again || again.changes.length !== 0) idempotent = false;
        }

        let edgeOk = true;
        if (plan.partialList) {
          const listHtml = "<ul>\n  <li>One</li>\n  <li>Two</li>\n  <li>Three</li>\n</ul>";
          const p = makePage(listHtml);
          const midRes = setBlockType(p, [p.units[1]!], "p");
          const olRes = setBlockType(p, [p.units[1]!], "ol");
          const firstRes = setBlockType(p, [p.units[0]!], "h2");
          if (
            !("changes" in midRes) ||
            applyChanges(listHtml, midRes.changes) !== "<ul>\n  <li>One</li>\n</ul>\n<p>Two</p>\n<ul>\n  <li>Three</li>\n</ul>" ||
            !("changes" in olRes) ||
            applyChanges(listHtml, olRes.changes) !==
              "<ul>\n  <li>One</li>\n</ul>\n<ol>\n  <li>Two</li>\n</ol>\n<ul>\n  <li>Three</li>\n</ul>" ||
            !("changes" in firstRes) ||
            applyChanges(listHtml, firstRes.changes) !== "<h2>One</h2>\n<ul>\n  <li>Two</li>\n  <li>Three</li>\n</ul>"
          ) {
            edgeOk = false;
          }

          // Adjacent list join vs attributed list non-join
          const joinHtml = "<ul>\n  <li>A</li>\n</ul>\n<p>B</p>\n<ul>\n  <li>C</li>\n</ul>";
          const jp = makePage(joinHtml);
          const jRes = setBlockType(jp, [jp.units[1]!], "ul");
          const attrJoinHtml = '<ul class="x">\n  <li>A</li>\n</ul>\n<p>B</p>';
          const ajp = makePage(attrJoinHtml);
          const ajRes = setBlockType(ajp, [ajp.units[1]!], "ul");
          if (
            !("changes" in jRes) ||
            applyChanges(joinHtml, jRes.changes) !== "<ul>\n  <li>A</li>\n  <li>B</li>\n  <li>C</li>\n</ul>" ||
            !("changes" in ajRes) ||
            (applyChanges(attrJoinHtml, ajRes.changes).match(/<ul\b/g) ?? []).length !== 2
          ) {
            edgeOk = false;
          }

          // Nested item stuck refusal, table cell refusal, mixed typeOf, locked block skip
          const nested = "<ul>\n  <li>One\n    <ul>\n      <li>Deep</li>\n    </ul>\n  </li>\n</ul>";
          const np = makePage(nested);
          const stuck = setBlockType(np, [np.units[1]!], "p");
          const unItemNested = setBlockType(np, [np.units[0]!], "p");
          const tbl = "<table><tr><td>Cell</td></tr></table>";
          const tp = makePage(tbl);
          const refused = setBlockType(tp, tp.units, "h2");
          const mixedPage = makePage("<h2>A</h2><p>B</p>");
          const lockedPage = makePage("<h2>A</h2><p>B</p>", { lockedTag: "h2" });
          const lockedRes = setBlockType(lockedPage, lockedPage.units, "h3");
          if (
            !("why" in stuck) ||
            !("changes" in unItemNested) ||
            !applyChanges(nested, unItemNested.changes).startsWith("<p>One</p>") ||
            !("why" in refused) ||
            typeOf(mixedPage, mixedPage.units) !== "mixed" ||
            typeOf(tp, tp.units) !== null ||
            typeOf(lockedPage, lockedPage.units) !== "p" ||
            !("changes" in lockedRes) ||
            applyChanges(lockedPage.src, lockedRes.changes) !== "<h2>A</h2><h3>B</h3>"
          ) {
            edgeOk = false;
          }
        }

        observe("checks", { wellFormed, textPreserved, typeConverged, idempotent, edgeOk });
      },
    },
  ],
  check(_plan, trace) {
    return (
      differs("TEXT.BLOCK_TYPE_CLOSURE_AND_PRESERVATION", "checks", trace.find((o) => o.checkpoint === "checks")?.value, {
        wellFormed: true,
        textPreserved: true,
        typeConverged: true,
        idempotent: true,
        edgeOk: true,
      }) ?? pass
    );
  },
  calibrations: [
    {
      name: "rejects-lost-text-in-block-conversion",
      law: "TEXT.BLOCK_TYPE_CLOSURE_AND_PRESERVATION",
      history: "full-cycle-p-h2-ul-todo-ol-quote-code-p",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "checks" ? { ...o, value: { ...(o.value as Record<string, unknown>), textPreserved: false } } : o
        );
      },
    },
  ],
  determinism: true,
});
