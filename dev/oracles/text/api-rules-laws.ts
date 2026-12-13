// Erga Oracles for Text Editor Core API (Part 2): editing rules (`templates/shared/text/api/rules.ts`).
import { ChangeSet } from "@codemirror/state";
import { Arbitrary, Schema } from "effect";
import type { Block } from "../../../contracts/page/clipboard.ts";
import * as M from "../../../shared/manuscript.ts";
import type { Change } from "../../../templates/shared/text/api/lists.ts";
import {
  blockRange,
  editableAt,
  inlineAt,
  joinBlocks,
  placeholderDrops,
  replace,
  rules,
  type Intent,
  type Page,
} from "../../../templates/shared/text/api/rules.ts";
import { defineOracle, differs, pass } from "../index.ts";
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

function plainText(src: string): string {
  return M.analyzeHtml(src)
    .units.map((u) => u.runs.map((r) => r.text).join(""))
    .join("\n");
}

// ============================================================================
// Oracle 1: Multi-Step Editing Rules Fuzz + Behavioral Postconditions
// ============================================================================

const RuleActionSchema = Schema.Struct({
  kind: Schema.Literals([
    "type",
    "delete-back",
    "delete-fwd",
    "delete-range",
    "enter",
    "shift-enter",
    "tab",
    "shift-tab",
    "paste-inline",
    "paste-blocks",
    "paste-list",
  ]),
  unitPick: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 })),
  posKind: Schema.Literals(["start", "mid", "end", "span-one", "span-two"]),
  text: Schema.Literals(["x", " hi ", "a & b <c>", ""]),
});

const RulesHistorySchema = Schema.Struct({
  docKind: Schema.Literals(["rich-article", "todo-and-list", "quote-and-code", "table-and-hr"]),
  actions: Schema.Array(RuleActionSchema).check(Schema.isMinLength(2), Schema.isMaxLength(8)),
});
type RulesHistory = typeof RulesHistorySchema.Type;

const RULES_DOCS: Record<RulesHistory["docKind"], string> = {
  "rich-article": "<body>\n  <h1>Title</h1>\n  <p>Hello <strong>bold</strong> world</p>\n  <p>Second <em>para</em></p>\n</body>",
  "todo-and-list":
    '<body>\n  <ul>\n    <li style="list-style: none"><input type="checkbox"> Task one</li>\n    <li>Item two</li>\n    <li>Item three</li>\n  </ul>\n</body>',
  "quote-and-code":
    "<body>\n  <blockquote>\n    <p>Quoted</p>\n    <p><br></p>\n  </blockquote>\n  <pre><code>line1\nline2</code></pre>\n</body>",
  "table-and-hr": "<body>\n  <p>Before</p>\n  <hr>\n  <p>After</p>\n  <table><tr><td>Cell</td></tr></table>\n</body>",
};

defineOracle<RulesHistory, RulesHistory, { ok: true }>({
  id: "text.editing-rules-session",
  owns: ["templates/shared/text/api/rules.ts"],
  law: {
    id: "TEXT.RULES_WELL_FORMED_AND_EFFECTIVE",
    statement:
      "Every sequence of editing intents (typing, deleting, Enter, Shift+Enter, Tab/Shift+Tab, pasting inline/blocks/lists) on well-formed HTML yields valid non-overlapping ChangeSets, well-formed HTML, in-bounds carets, and observable behavioral effects (typing inserts text, pasting inserts content, Shift+Enter inserts <br>).",
    authority: "templates/shared/text/api/rules.ts",
  },
  arbitrary: Arbitrary.schema(RulesHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      {
        name: "mixed-rich-editing-session",
        enters: ["rich-article", "cross-block-delete", "paste-list"],
        build: () => ({
          docKind: "rich-article",
          actions: [
            { kind: "type", unitPick: 1, posKind: "mid", text: "a & b <c>" },
            { kind: "enter", unitPick: 1, posKind: "mid", text: "" },
            { kind: "shift-enter", unitPick: 2, posKind: "end", text: "" },
            { kind: "delete-back", unitPick: 2, posKind: "end", text: "" },
            { kind: "delete-range", unitPick: 1, posKind: "span-two", text: "" },
            { kind: "tab", unitPick: 1, posKind: "start", text: "" },
            { kind: "shift-tab", unitPick: 1, posKind: "start", text: "" },
            { kind: "paste-list", unitPick: 1, posKind: "end", text: "" },
          ],
        }),
      },
      {
        name: "table-hr-and-quote-session",
        enters: ["table-and-hr", "delete-forward"],
        build: () => ({
          docKind: "table-and-hr",
          actions: [
            { kind: "delete-fwd", unitPick: 0, posKind: "end", text: "" },
            { kind: "delete-back", unitPick: 1, posKind: "start", text: "" },
            { kind: "paste-blocks", unitPick: 0, posKind: "mid", text: "" },
          ],
        }),
      },
      {
        name: "paste-list-into-nested-head-item",
        enters: ["cross-block-delete", "paste-list"],
        build: () => ({
          docKind: "todo-and-list",
          actions: [
            { kind: "tab", unitPick: 2, posKind: "start", text: "" },
            { kind: "paste-list", unitPick: 0, posKind: "span-two", text: "" },
          ],
        }),
      },
      {
        name: "cross-block-delete-from-trailing-indent",
        enters: ["cross-block-delete", "delete-forward", "paste-list"],
        build: () => ({
          docKind: "quote-and-code",
          actions: [
            { kind: "delete-back", unitPick: 1, posKind: "start", text: "" },
            { kind: "paste-list", unitPick: 0, posKind: "span-one", text: "" },
            { kind: "tab", unitPick: 1, posKind: "end", text: "" },
            { kind: "delete-fwd", unitPick: 0, posKind: "span-two", text: "" },
          ],
        }),
      },
      {
        name: "shift-enter-after-tab-in-todo-list",
        enters: ["cross-block-delete"],
        build: () => ({
          docKind: "todo-and-list",
          actions: [
            { kind: "tab", unitPick: 5, posKind: "span-one", text: "x" },
            { kind: "delete-range", unitPick: 5, posKind: "span-one", text: " hi " },
            { kind: "tab", unitPick: 4, posKind: "start", text: "" },
            { kind: "shift-enter", unitPick: 4, posKind: "span-two", text: " hi " },
          ],
        }),
      },
      {
        name: "paste-inline-over-nested-list-head",
        enters: ["table-and-hr", "paste-list"],
        build: () => ({
          docKind: "table-and-hr",
          actions: [
            { kind: "paste-list", unitPick: 0, posKind: "mid", text: "" },
            { kind: "tab", unitPick: 2, posKind: "end", text: "a & b <c>" },
            { kind: "paste-inline", unitPick: 1, posKind: "span-one", text: " hi " },
          ],
        }),
      },
    ],
  },
  states: ["rich-article", "table-and-hr", "cross-block-delete", "paste-list", "delete-forward"],
  reached: (plan) => {
    const r = new Set<string>();
    if (plan.docKind === "rich-article") r.add("rich-article");
    if (plan.docKind === "table-and-hr") r.add("table-and-hr");
    if (plan.actions.some((a) => a.posKind === "span-two")) r.add("cross-block-delete");
    if (plan.actions.some((a) => a.kind === "paste-list")) r.add("paste-list");
    if (plan.actions.some((a) => a.kind === "delete-fwd")) r.add("delete-forward");
    return r;
  },
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive(plan, observe) {
        let src = RULES_DOCS[plan.docKind];
        let wellFormed = true;
        let caretBounded = true;
        let effective = true;
        let noCrash = true;
        let firstFail = "";

        const unitCaret = (u: M.Unit, where: "start" | "mid" | "end"): number => {
          const editable = u.runs.filter((r) => r.editable && r.text.length > 0);
          if (!editable.length) return u.contentFrom;
          if (where === "start") return M.textStart(u);
          if (where === "end") return M.textEnd(u);
          const r = editable[Math.floor(editable.length / 2)]!;
          return M.runPos(r, Math.floor(r.text.length / 2));
        };

        for (const act of plan.actions) {
          const page = makePage(src);
          if (!page.units.length) break;
          const u = page.units[act.unitPick % page.units.length]!;
          const nextU = page.units[Math.min(page.units.length - 1, u.id + 1)]!;
          const s = unitCaret(u, "start");
          const e = unitCaret(u, "end");
          const mid = unitCaret(u, "mid");

          let anchor = mid;
          let head = mid;
          if (act.posKind === "start") anchor = head = s;
          else if (act.posKind === "end") anchor = head = e;
          else if (act.posKind === "span-one") {
            anchor = s;
            head = e;
          } else if (act.posKind === "span-two") {
            anchor = mid;
            head = unitCaret(nextU, "mid");
          }
          if (anchor > head) [anchor, head] = [head, anchor];

          let intent: Intent;
          switch (act.kind) {
            case "type":
              intent = { kind: "type", from: anchor, to: head, text: act.text, userEvent: "input.type" };
              break;
            case "delete-back":
              intent = { kind: "delete", forward: false };
              break;
            case "delete-fwd":
              intent = { kind: "delete", forward: true };
              break;
            case "delete-range":
              intent = { kind: "type", from: anchor, to: head, text: "", userEvent: "delete" };
              break;
            case "enter":
              intent = { kind: "enter", shift: false };
              break;
            case "shift-enter":
              intent = { kind: "enter", shift: true };
              break;
            case "tab":
              intent = { kind: "indent", out: false };
              break;
            case "shift-tab":
              intent = { kind: "indent", out: true };
              break;
            case "paste-inline":
              intent = { kind: "paste", blocks: [{ tag: "p", html: "<em>pasted</em>", text: "pasted" }] };
              break;
            case "paste-blocks": {
              const blocks: Block[] = [
                { tag: "p", html: "First", text: "First" },
                { tag: "h2", html: "Mid", text: "Mid" },
                { tag: "p", html: "Last", text: "Last" },
              ];
              intent = { kind: "paste", blocks };
              break;
            }
            case "paste-list": {
              const blocks: Block[] = [
                {
                  tag: "ul",
                  items: [
                    { html: "L1", text: "L1", lists: [] },
                    { html: "L2", text: "L2", lists: [] },
                  ],
                },
              ];
              intent = { kind: "paste", blocks };
              break;
            }
          }

          try {
            const step = rules(page, { anchor, head }, intent);
            if (act.kind === "type" && act.text.trim() && (!step || step === "stay")) {
              effective = false;
              firstFail = `type returned null/stay`;
              break;
            }
            if (act.kind === "paste-inline" && (!step || step === "stay")) {
              effective = false;
              firstFail = `paste-inline returned null/stay`;
              break;
            }
            if (step && step !== "stay") {
              const nextSrc = applyChanges(src, step.changes);
              const wf = toyHtmlWellFormed(nextSrc);
              if (!wf.ok) {
                wellFormed = false;
                firstFail = `${act.kind}/${act.posKind}: ${wf.reason} -> ${nextSrc}`;
                break;
              }
              const selHead = step.selection.head ?? step.selection.anchor;
              if (step.selection.anchor < 0 || step.selection.anchor > nextSrc.length || selHead < 0 || selHead > nextSrc.length) {
                caretBounded = false;
                firstFail = `${act.kind}/${act.posKind}: caret out of bounds ${step.selection.anchor}/${selHead} vs ${nextSrc.length}`;
                break;
              }
              if (act.kind === "type" && act.text.trim() && !plainText(nextSrc).includes(act.text.trim())) {
                effective = false;
                firstFail = `typed text "${act.text.trim()}" missing in ${nextSrc}`;
                break;
              }
              if (act.kind === "paste-inline" && !plainText(nextSrc).includes("pasted")) {
                effective = false;
                firstFail = `pasted text missing in ${nextSrc}`;
                break;
              }
              if (act.kind === "paste-list" && (!plainText(nextSrc).includes("L1") || !plainText(nextSrc).includes("L2"))) {
                effective = false;
                firstFail = `pasted list missing in ${nextSrc}`;
                break;
              }
              if (act.kind === "shift-enter" && anchor === head && u.tag !== "pre" && !nextSrc.includes("<br>")) {
                effective = false;
                firstFail = `shift-enter produced no <br> in ${nextSrc}`;
                break;
              }
              src = nextSrc;
            }
          } catch (err) {
            noCrash = false;
            firstFail = `${act.kind}/${act.posKind}: ${String(err)}`;
            break;
          }
        }

        observe("checks", { wellFormed, caretBounded, effective, noCrash, firstFail });
      },
    },
  ],
  check(_plan, trace) {
    return (
      differs("TEXT.RULES_WELL_FORMED_AND_EFFECTIVE", "checks", trace.find((o) => o.checkpoint === "checks")?.value, {
        wellFormed: true,
        caretBounded: true,
        effective: true,
        noCrash: true,
        firstFail: "",
      }) ?? pass
    );
  },
  calibrations: [
    {
      name: "rejects-malformed-rule-output",
      law: "TEXT.RULES_WELL_FORMED_AND_EFFECTIVE",
      history: "mixed-rich-editing-session",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "checks" ? { ...o, value: { ...(o.value as Record<string, unknown>), wellFormed: false } } : o
        );
      },
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 2: Exact Editing Rules Branch Contracts (`templates/shared/text/api/rules.ts`)
// ============================================================================

const ContractCaseSchema = Schema.Struct({
  subset: Schema.Literals(["replace", "delete", "join", "enter-indent", "paste"]),
});
type ContractCase = typeof ContractCaseSchema.Type;

function runRule(src: string, anchor: number, head: number, intent: Intent, opts?: { lockedTag?: string }) {
  const page = makePage(src, opts);
  const res = rules(page, { anchor, head }, intent);
  if (!res || res === "stay") return res;
  return {
    html: applyChanges(src, res.changes),
    anchor: res.selection.anchor,
    head: res.selection.head ?? res.selection.anchor,
    undo: res.undo,
  };
}

defineOracle<ContractCase, ContractCase, { ok: true }>({
  id: "text.rules-exact-contracts",
  owns: ["templates/shared/text/api/rules.ts"],
  law: {
    id: "TEXT.RULES_EXACT_CONTRACTS",
    statement:
      "replace, deleteKey, joinBlocks, enter, indent, paste, blockRange, editableAt, placeholderDrops, and inlineAt produce exact expected HTML and caret positions across single-block, cross-block, inline-pruning, line-holder, hr-list-merge, table-boundary, code-tab, and paste-list-merge branches; Enter in an empty block changes nothing of that block (the new block comes after it), so a comment on its line stays there.",
    authority: "templates/shared/text/api/rules.ts",
  },
  arbitrary: Arbitrary.schema(ContractCaseSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 25,
    constructed: [
      { name: "all-contracts", enters: ["replace", "delete", "join", "enter-indent", "paste"], build: () => ({ subset: "replace" }) },
    ],
  },
  states: ["replace", "delete", "join", "enter-indent", "paste"],
  reached: () => new Set(["replace", "delete", "join", "enter-indent", "paste"]),
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive(_plan, observe) {
        // 1. replace: cross-inline cut, pruneEmptyInline, holdsLine, placeholder drop, cross-block join & non-joinable across table/hr
        const cutSrc = "<p>Build <em>cool</em></p>";
        const cutRes = runRule(cutSrc, 5, 15, { kind: "type", from: 5, to: 15, text: "x", userEvent: "input.type" });
        const pruneSrc = "<p>a <strong>b</strong> c</p>";
        const pruneRes = runRule(pruneSrc, 13, 14, { kind: "type", from: 13, to: 14, text: "", userEvent: "delete" });
        const holdSrc = "<p>a<br>b</p>";
        const holdRes = runRule(holdSrc, 8, 9, { kind: "type", from: 8, to: 9, text: "", userEvent: "delete" });
        const phSrc = "<p><br></p>";
        const phRes = runRule(phSrc, 3, 3, { kind: "type", from: 3, to: 3, text: "Hi", userEvent: "input.type" });
        const crossAdj = "<h2>A</h2>\n<p>B</p>";
        const crossAdjRes = runRule(crossAdj, 5, 15, { kind: "type", from: 5, to: 15, text: "", userEvent: "delete" });
        const crossNonAdj = "<p>A</p><p>Mid</p><hr><p>B</p>";
        const crossNonAdjRes = runRule(crossNonAdj, 3, 26, { kind: "type", from: 3, to: 26, text: "X", userEvent: "input.type" });
        const tripleSrc = "<p><em>One</em></p>\n<p>Two</p>";
        const tripleClick = replace(makePage(tripleSrc), tripleSrc.indexOf("One"), tripleSrc.indexOf("Two"), "Z", "input.type");
        const partialToNextStart = replace(makePage("<p>One</p>\n<p>Two</p>"), 4, 14, "Z", "input.type");
        const trailSrc = "<ul><li>One\n  <ul><li></li></ul></li></ul>";
        const trailingIndentShiftEnter = runRule(trailSrc, trailSrc.indexOf("\n") + 1, trailSrc.indexOf("</li>"), {
          kind: "enter",
          shift: true,
        });
        const headSrc = "<ul><li>ab\n  <ul><li>c</li></ul></li></ul>";
        const headDelAll = runRule(headSrc, headSrc.indexOf("ab"), headSrc.indexOf("ab") + 2, {
          kind: "type",
          from: headSrc.indexOf("ab"),
          to: headSrc.indexOf("ab") + 2,
          text: "",
          userEvent: "delete",
        });
        const headDelFirst = runRule(headSrc, headSrc.indexOf("a"), headSrc.indexOf("b"), {
          kind: "type",
          from: headSrc.indexOf("a"),
          to: headSrc.indexOf("b"),
          text: "",
          userEvent: "delete",
        });
        const headDelLast = runRule(headSrc, headSrc.indexOf("b"), headSrc.indexOf("b") + 1, {
          kind: "type",
          from: headSrc.indexOf("b"),
          to: headSrc.indexOf("b") + 1,
          text: "",
          userEvent: "delete",
        });
        const headPaste = runRule(headSrc, headSrc.indexOf("ab"), headSrc.indexOf("ab") + 2, {
          kind: "paste",
          blocks: [{ tag: "p", html: "<em>pasted</em>", text: "pasted" }],
        });
        const plainDelAll = runRule("<p>ab</p>", 3, 5, { kind: "type", from: 3, to: 5, text: "", userEvent: "delete" });
        const headTableSrc = "<ul><li>L1\n  <ul><li>L2</li></ul></li></ul><table><tr><td>Cell</td></tr></table>";
        const headTableDel = runRule(headTableSrc, headTableSrc.indexOf("L1"), headTableSrc.indexOf("ell"), {
          kind: "type",
          from: headTableSrc.indexOf("L1"),
          to: headTableSrc.indexOf("ell"),
          text: "",
          userEvent: "delete",
        });
        const plainTableSrc = "<p>A</p><table><tr><td>Cell</td></tr></table>";
        const plainTableDel = runRule(plainTableSrc, 3, plainTableSrc.indexOf("ell"), {
          kind: "type",
          from: 3,
          to: plainTableSrc.indexOf("ell"),
          text: "",
          userEvent: "delete",
        });
        const lockedNull = replace(makePage("<h2>A</h2>", { lockedTag: "h2" }), 4, 5, "x", "input.type");
        const replaceOk =
          !!cutRes &&
          cutRes !== "stay" &&
          cutRes.html === "<p>Bux<em>ol</em></p>" &&
          !!pruneRes &&
          pruneRes !== "stay" &&
          pruneRes.html === "<p>a  c</p>" &&
          !!holdRes &&
          holdRes !== "stay" &&
          holdRes.html === "<p>a<br><br></p>" &&
          !!phRes &&
          phRes !== "stay" &&
          phRes.html === "<p>Hi</p>" &&
          !!crossAdjRes &&
          crossAdjRes !== "stay" &&
          crossAdjRes.html === "<h2>A</h2>" &&
          !!crossNonAdjRes &&
          crossNonAdjRes !== "stay" &&
          crossNonAdjRes.html === "<p>X</p><p><br></p>" &&
          !!tripleClick &&
          applyChanges(tripleSrc, tripleClick.changes) === "<p>Z</p>\n<p>Two</p>" &&
          !!partialToNextStart &&
          applyChanges("<p>One</p>\n<p>Two</p>", partialToNextStart.changes) === "<p>OZ</p>\n<p>Two</p>" &&
          !!trailingIndentShiftEnter &&
          trailingIndentShiftEnter !== "stay" &&
          trailingIndentShiftEnter.html === "<ul><li>One<br><br>\n  <ul><li></li></ul></li></ul>" &&
          !!headDelAll &&
          headDelAll !== "stay" &&
          headDelAll.html === "<ul><li><br>\n  <ul><li>c</li></ul></li></ul>" &&
          !!headDelFirst &&
          headDelFirst !== "stay" &&
          headDelFirst.html === "<ul><li>b\n  <ul><li>c</li></ul></li></ul>" &&
          !!headDelLast &&
          headDelLast !== "stay" &&
          headDelLast.html === "<ul><li>a\n  <ul><li>c</li></ul></li></ul>" &&
          !!headPaste &&
          headPaste !== "stay" &&
          headPaste.html === "<ul><li><em>pasted</em>\n  <ul><li>c</li></ul></li></ul>" &&
          !!plainDelAll &&
          plainDelAll !== "stay" &&
          plainDelAll.html === "<p><br></p>" &&
          !!headTableDel &&
          headTableDel !== "stay" &&
          headTableDel.html === "<ul><li><br></li></ul><table><tr><td>ell</td></tr></table>" &&
          !!plainTableDel &&
          plainTableDel !== "stay" &&
          plainTableDel.html === "<p><br></p><table><tr><td>ell</td></tr></table>" &&
          lockedNull === null;

        // 2. delete: backward/forward grapheme, <br> + lineHolder double-br, empty h1 at top, untodo, emptyInlineAt, pre holder
        const brHoldSrc = "<p>a<br><br></p>";
        const brHoldBack = runRule(brHoldSrc, 8, 8, { kind: "delete", forward: false });
        const singleBr = "<p>a<br>b</p>";
        const singleBrBack = runRule(singleBr, 8, 8, { kind: "delete", forward: false });
        const topH1 = "<h1><br></h1><p>Body</p>";
        const topH1Back = runRule(topH1, 4, 4, { kind: "delete", forward: false });
        const twoH1 = "<h1><br></h1><h1>Real</h1>";
        const twoH1Back = runRule(twoH1, 4, 4, { kind: "delete", forward: false });
        const preHold = "<pre>a\n<br></pre>";
        const preHoldBack = runRule(preHold, 7, 7, { kind: "delete", forward: false });
        const emptyInline = "<p>a<em></em>b</p>";
        const emptyInlineFwd = runRule(emptyInline, 13, 13, { kind: "delete", forward: true });
        const headOneSrc = "<ul><li>a\n  <ul><li>b</li></ul></li></ul>";
        const headOneBack = runRule(headOneSrc, headOneSrc.indexOf("a") + 1, headOneSrc.indexOf("a") + 1, {
          kind: "delete",
          forward: false,
        });
        const plainOneBack = runRule("<p>a</p>", 4, 4, { kind: "delete", forward: false });
        const brLineBack = runRule("<p>a<br>b</p>", 9, 9, { kind: "delete", forward: false });
        const deleteOk =
          !!brHoldBack &&
          brHoldBack !== "stay" &&
          brHoldBack.html === "<p>a</p>" &&
          !!singleBrBack &&
          singleBrBack !== "stay" &&
          singleBrBack.html === "<p>ab</p>" &&
          topH1Back === null &&
          !!twoH1Back &&
          twoH1Back !== "stay" &&
          twoH1Back.html === "<h1>Real</h1>" &&
          !!preHoldBack &&
          preHoldBack !== "stay" &&
          preHoldBack.html === "<pre>a</pre>" &&
          !!emptyInlineFwd &&
          emptyInlineFwd !== "stay" &&
          emptyInlineFwd.html === "<p>a</p>" &&
          !!headOneBack &&
          headOneBack !== "stay" &&
          headOneBack.html === "<ul><li><br>\n  <ul><li>b</li></ul></li></ul>" &&
          !!plainOneBack &&
          plainOneBack !== "stay" &&
          plainOneBack.html === "<p><br></p>" &&
          !!brLineBack &&
          brLineBack !== "stay" &&
          brLineBack.html === "<p>a<br><br></p>";

        // 3. joinBlocks: hr between compatible lists merges lists, hr between paragraphs drops hr, table blocks stay apart (caret moves), carryLists + unwrapItemP
        const hrLists = "<ul>\n  <li>A</li>\n</ul>\n<hr>\n<ul>\n  <li>B</li>\n</ul>";
        const hlU = M.analyzeHtml(hrLists).units;
        const hlJoin = joinBlocks(hrLists, hlU[0]!, hlU[1]!, hlU[1]!.contentFrom);
        const hrPara = "<p>A</p>\n<hr>\n<p>B</p>";
        const hpU = M.analyzeHtml(hrPara).units;
        const hpJoin = joinBlocks(hrPara, hpU[0]!, hpU[1]!, hpU[1]!.contentFrom);
        const tblJoin = runRule("<p>A</p><table><tr><td>B</td></tr></table>", 4, 4, { kind: "delete", forward: true });
        const unwrapJoinSrc = "<ul>\n  <li><p>A</p>\n    <ul>\n      <li>B</li>\n    </ul>\n  </li>\n</ul>";
        const ujU = M.analyzeHtml(unwrapJoinSrc).units;
        const ujJoin = joinBlocks(unwrapJoinSrc, ujU[0]!, ujU[1]!, ujU[1]!.contentFrom);
        const joinOk =
          !!hlJoin &&
          applyChanges(hrLists, hlJoin) === "<ul>\n  <li>A</li>\n  <li>B</li>\n</ul>" &&
          !!hpJoin &&
          applyChanges(hrPara, hpJoin) === "<p>A</p>\n<p>B</p>" &&
          !!tblJoin &&
          tblJoin !== "stay" &&
          tblJoin.html === "<p>A</p><table><tr><td>B</td></tr></table>" &&
          !!ujJoin &&
          applyChanges(unwrapJoinSrc, ujJoin) === "<ul>\n  <li>AB</li>\n</ul>";

        // 4. enter & indent: heading end -> <p><br></p>, heading end over empty <p> moves caret, start of block -> blank before, empty block -> blank after, Shift+Enter end -> <br><br>, <pre> Tab 2-spaces vs \t
        const h1End = runRule("<h1>Title</h1>", 9, 9, { kind: "enter", shift: false });
        const h1OverEmpty = runRule("<h1>Title</h1>\n<p><br></p>", 9, 9, { kind: "enter", shift: false });
        const pStart = runRule("<p>Hello</p>", 3, 3, { kind: "enter", shift: false });
        // (An empty block stays where it is, with what is on its line, a comment: the blank block goes after it.)
        const pEmpty = rules(makePage("<p>A</p>\n  <p><br></p>"), { anchor: 14, head: 14 }, { kind: "enter", shift: false });
        const pSlash = rules(makePage("<p><br/></p>"), { anchor: 3, head: 3 }, { kind: "enter", shift: false });
        // (Its <br> in a style's tags: the caret keeps the style, in its block; the blank block goes before, as before text.)
        const pStyled = rules(makePage("<p><b><br></b></p>"), { anchor: 6, head: 6 }, { kind: "enter", shift: false });
        const sEnterEnd = runRule("<p>Hello</p>", 8, 8, { kind: "enter", shift: true });
        const preTabSpace = runRule("<pre>a</pre>", 5, 5, { kind: "indent", out: false });
        const preTabTab = runRule("<pre>\ta</pre>", 6, 6, { kind: "indent", out: false });
        const preShiftTab = runRule("<pre>a</pre>", 5, 5, { kind: "indent", out: true });
        const enterIndentOk =
          !!h1End &&
          h1End !== "stay" &&
          h1End.html === "<h1>Title</h1>\n<p><br></p>" &&
          !!h1OverEmpty &&
          h1OverEmpty !== "stay" &&
          h1OverEmpty.html === "<h1>Title</h1>\n<p><br></p>" &&
          h1OverEmpty.anchor === 18 &&
          !!pStart &&
          pStart !== "stay" &&
          pStart.html === "<p><br></p>\n<p>Hello</p>" &&
          !!pEmpty &&
          pEmpty !== "stay" &&
          JSON.stringify([pEmpty.changes, pEmpty.selection.anchor]) === JSON.stringify([[{ from: 22, insert: "\n  <p><br></p>" }], 28]) &&
          !!pSlash &&
          pSlash !== "stay" &&
          JSON.stringify([pSlash.changes, pSlash.selection.anchor]) === JSON.stringify([[{ from: 12, insert: "\n<p><br></p>" }], 16]) &&
          !!pStyled &&
          pStyled !== "stay" &&
          JSON.stringify([pStyled.changes, pStyled.selection.anchor]) === JSON.stringify([[{ from: 0, insert: "<p><br></p>\n" }], 18]) &&
          !!sEnterEnd &&
          sEnterEnd !== "stay" &&
          sEnterEnd.html === "<p>Hello<br><br></p>" &&
          !!preTabSpace &&
          preTabSpace !== "stay" &&
          preTabSpace.html === "<pre>  a</pre>" &&
          !!preTabTab &&
          preTabTab !== "stay" &&
          preTabTab.html === "<pre>\t\ta</pre>" &&
          preShiftTab === "stay";

        // 5. paste: inline link inside <a> stripped, paste list merging into neighboring <ul>s, heading multi-line firstLine split, table cell flatHtml
        const inLink = runRule('<p><a href="x">hi</a></p>', 16, 16, {
          kind: "paste",
          blocks: [{ tag: "p", html: '<a href="y">yo</a>', text: "yo" }],
        });
        const mergeListSrc = "<ul>\n  <li>A</li>\n</ul>\n<p><br></p>\n<ul>\n  <li>C</li>\n</ul>";
        const mergeList = runRule(mergeListSrc, 27, 27, {
          kind: "paste",
          blocks: [{ tag: "ul", items: [{ html: "B", text: "B", lists: [] }] }],
        });
        const h1Paste = runRule("<h1>Hi</h1>\n<p><br></p>", 6, 6, {
          kind: "paste",
          blocks: [{ tag: "p", html: "One<br>Two", text: "One\nTwo" }],
        });
        const tdPaste = runRule("<table><tr><td>A</td></tr></table>", 16, 16, {
          kind: "paste",
          blocks: [
            { tag: "p", html: "X", text: "X" },
            { tag: "p", html: "Y", text: "Y" },
          ],
        });
        // Direct helper checks: blockRange (with caret & triple-click), editableAt (button non-editable), inlineAt, placeholderDrops
        const btnDoc = "<p>A <button>Go</button> B</p>";
        const btnU = M.analyzeHtml(btnDoc).units[0]!;
        const br2 = blockRange(M.analyzeHtml("<p>One</p><p>Two</p>").units, 3, 16, 4);
        const phDropKeepOne = placeholderDrops("<p><br></p><p><br></p>", M.analyzeHtml("<p><br></p><p><br></p>").units, 0, 0, false);
        const pasteOk =
          !!inLink &&
          inLink !== "stay" &&
          inLink.html === '<p><a href="x">hyoi</a></p>' &&
          !!mergeList &&
          mergeList !== "stay" &&
          mergeList.html === "<ul>\n  <li>A</li>\n  <li>B</li>\n  <li>C</li>\n</ul>" &&
          !!h1Paste &&
          h1Paste !== "stay" &&
          h1Paste.html === "<h1>HiOne</h1>\n<p>Two</p>" &&
          !!tdPaste &&
          tdPaste !== "stay" &&
          tdPaste.html === "<table><tr><td>AX<br>Y</td></tr></table>" &&
          !editableAt(btnU, btnU.runs[1]!.from) &&
          editableAt(btnU, btnU.runs[0]!.from) &&
          br2.to === 6 &&
          inlineAt(M.analyzeHtml("<p><b><i>x</i></b></p>").units[0]!, 9).length === 2 &&
          phDropKeepOne.length === 1;

        observe("checks", { replaceOk, deleteOk, joinOk, enterIndentOk, pasteOk });
      },
    },
  ],
  check(_plan, trace) {
    return (
      differs("TEXT.RULES_EXACT_CONTRACTS", "checks", trace.find((o) => o.checkpoint === "checks")?.value, {
        replaceOk: true,
        deleteOk: true,
        joinOk: true,
        enterIndentOk: true,
        pasteOk: true,
      }) ?? pass
    );
  },
  calibrations: [
    {
      name: "rejects-broken-rules-contract",
      law: "TEXT.RULES_EXACT_CONTRACTS",
      history: "all-contracts",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "checks" ? { ...o, value: { ...(o.value as Record<string, unknown>), joinOk: false } } : o
        );
      },
    },
  ],
  determinism: true,
});
