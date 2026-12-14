// A page's scopes (templates/shared/text/api/scope.ts): a deck's boxes, each a text of its own. A key that leaves its
// box, or reaches into another, loses a person's work where they cannot see it: Backspace at a box's start joined it to
// the box before, which may be on a slide that does not show. One law, against a toy: the box alone is the page. The
// rules run on a page that holds nothing but the box's own content, and the real code, on the whole deck, makes that
// same change in that box and no other, as the same undo step; where the box alone has no change (or the key is Tab on
// a paragraph, or the selection ends in another box), the editor takes the key and the deck does not change ("stay").
// A key that the rules do not take on the whole page is not taken ("pass"): the editor leaves such a key to the
// browser, so a "stay" that became a "pass" would let the browser's own Delete work across two boxes. Text in no box
// has the rules' own step, unless it changes a box or leaves the caret in one (Backspace in an empty paragraph after
// a slide stays). The HTML stays well-formed.
//
// Survivors: 12 faults in scope.ts, each with no effect that a key can show.
// - `within`, from outside every box: `>=` for `>` and `<=` for `<`. No key's change ends where a box starts.
// - `within`: `return undefined` for `return false`.
// - `within`, the caret: the anchor read twice, and no `p >= lo`. No step of the rules leaves its head outside a box
//   that holds its anchor, or its caret before a box that holds its changes.
// - `scoped`, the caret's box: `home = b ? of(b) : null`. It differs from the code where the range's start is in a
//   box and its end is not: the step then changes that box from outside every box, and stays as well.
// - `scoped`, the caret's box with the range's start in no text: `null` for `b ? of(b) : null`. From there the rules
//   take only Tab, whose step changes the end's box from outside every box, and stays as well.
// - `scoped`, the range in two boxes: `b &&` for `a && b &&`. With the start in no text, the box is the end's own.
// - `scoped`, a box's own Backspace: without `kind == "delete"`, `from == to`, `a` or `editable(a)`. No other key at a
//   caret, and no range in one box, leaves its box; the rules take no key from an end in no text or in a locked block.
import { ChangeSet, Text } from "@codemirror/state";
import { Arbitrary, Schema } from "effect";
import type { Block } from "../../../contracts/page/clipboard.ts";
import * as M from "../../../shared/manuscript.ts";
import { itemOf } from "../../../templates/shared/text/api/lists.ts";
import { rules, type Intent, type Page, type Step } from "../../../templates/shared/text/api/rules.ts";
import { scoped, type ScopeOf } from "../../../templates/shared/text/api/scope.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { toyHtmlWellFormed } from "./toy.ts";

const apply = (src: string, step: Step) =>
  ChangeSet.of(step.changes, src.length)
    .apply(Text.of(src.split("\n")))
    .toString();
const pageOf = (src: string): Page => ({
  src,
  units: M.analyzeHtml(src).units,
  decode: M.basicDecoder,
  editable: () => true,
  open: () => false,
});

/** A box, as a deck names it (body > section > *): the element around a block that is directly in a slide. */
const boxOf: ScopeOf = (u) => {
  for (let n: M.ElementNode | null = u.node; n; n = n.parent) if (n.parent?.tag == "section") return n;
  return null;
};
/** The page's boxes, in order, and what is between them. */
function parts(src: string): { boxes: string[]; between: string[] } {
  const boxes: string[] = [],
    between: string[] = [];
  let at = 0;
  const walk = (n: M.ElementNode) => {
    for (const c of n.children) {
      if (c.kind != "element") continue;
      if (n.tag == "section") {
        between.push(src.slice(at, c.from));
        boxes.push(src.slice(c.from, c.to));
        at = c.to;
      } else walk(c);
    }
  };
  walk(M.parseHtml(src));
  between.push(src.slice(at));
  return { boxes, between };
}

const ActionSchema = Schema.Struct({
  kind: Schema.Literals([
    "type",
    "back",
    "fwd",
    "cut",
    "enter",
    "shift-enter",
    "tab",
    "shift-tab",
    "paste-inline",
    "paste-blocks",
    "paste-list",
    // (Text put in a range that is not the selection: a keyboard that mends a word away from the caret.)
    "retype",
  ]),
  unit: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 7 })),
  // ("span-far": to the block after the next. "to-gap", "from-gap": one end is between two blocks, in no text; "gap":
  // a caret there.)
  at: Schema.Literals(["start", "mid", "end", "span-one", "span-two", "span-far", "to-gap", "from-gap", "gap"]),
});
type Action = typeof ActionSchema.Type;
const HistorySchema = Schema.Struct({
  deck: Schema.Literals(["title-and-list", "many-blocks", "loose-text"]),
  actions: Schema.Array(ActionSchema).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
});
type History = typeof HistorySchema.Type;

const DECKS: Record<History["deck"], string> = {
  "title-and-list":
    '<body>\n<section class="slide">\n  <div class="box title"><h1>Title</h1></div>\n  <div class="box body"><p>Sub</p></div>\n</section>\n<section class="slide">\n  <div class="box heading"><h2>Head</h2></div>\n  <div class="box body">\n    <ul>\n      <li>First</li>\n      <li>Second</li>\n    </ul>\n  </div>\n</section>\n</body>',
  "many-blocks":
    '<body>\n<section class="slide">\n  <div class="box body"><p>One</p><p>Two <b>bold</b></p></div>\n  <img class="box" src="a.png">\n  <div class="box body"><blockquote><p>Quote</p></blockquote><pre><code>code</code></pre><p><br></p></div>\n  <div class="box body"><p><br></p></div>\n</section>\n</body>',
  // (Text that is in no box, boxes that are themselves the block, and a slide between two texts in no box.)
  "loose-text":
    '<body>\n<p>Before</p>\n<section class="slide">\n  <h2 class="box">Head</h2>\n  <ul class="box"><li>Item</li><li><br></li></ul>\n  <div class="box"><h2>Title</h2><p>Body</p></div>\n</section>\n<p>After</p>\n<section class="slide">\n  <h2 class="box">Last</h2>\n</section>\n<p>End</p>\n</body>',
};

const intentOf = (a: Action, from: number, to: number): Intent => {
  switch (a.kind) {
    case "type":
    case "retype":
      return { kind: "type", from, to, text: "x", userEvent: "input.type" };
    case "cut":
      return { kind: "type", from, to, text: "", userEvent: "delete" };
    case "back":
      return { kind: "delete", forward: false };
    case "fwd":
      return { kind: "delete", forward: true };
    case "enter":
      return { kind: "enter", shift: false };
    case "shift-enter":
      return { kind: "enter", shift: true };
    case "tab":
      return { kind: "indent", out: false };
    case "shift-tab":
      return { kind: "indent", out: true };
    case "paste-inline":
      return { kind: "paste", blocks: [{ tag: "p", html: "<em>pasted</em>", text: "pasted" }] };
    case "paste-blocks": {
      const blocks: Block[] = [
        { tag: "p", html: "First", text: "First" },
        { tag: "h2", html: "Mid", text: "Mid" },
      ];
      return { kind: "paste", blocks };
    }
    case "paste-list":
      return { kind: "paste", blocks: [{ tag: "ul", items: [{ html: "L1", text: "L1", lists: [] }] }] };
  }
};

/** The action's selection on a page: two source offsets, in order. */
function selectionOf(page: Page, a: Action): [number, number] {
  const u = page.units[a.unit % page.units.length]!,
    next = page.units[Math.min(page.units.length - 1, u.id + 1)]!;
  const mid = (v: M.Unit) => {
    const r = v.runs.find((r) => r.editable && r.text.length > 1);
    return r ? M.runPos(r, 1) : M.textStart(v);
  };
  if (a.at == "start") return [M.textStart(u), M.textStart(u)];
  if (a.at == "end") return [M.textEnd(u), M.textEnd(u)];
  if (a.at == "span-one") return [M.textStart(u), M.textEnd(u)];
  if (a.at == "span-two") return [mid(u), mid(next)];
  if (a.at == "span-far") return [mid(u), mid(page.units[Math.min(page.units.length - 1, u.id + 2)]!)];
  if (a.at == "to-gap") return [mid(u), u.node.to];
  if (a.at == "gap") return [u.node.to, u.node.to];
  if (a.at == "from-gap") return [u.node.from, mid(u)];
  return [mid(u), mid(u)];
}
/** The editor's selection at the action: the range itself, but for "retype" a caret at the start of the page's text. */
function caretOf(page: Page, a: Action, from: number, to: number): { anchor: number; head: number } {
  const first = M.textStart(page.units[0]!);
  return a.kind == "retype" ? { anchor: first, head: first } : { anchor: from, head: to };
}

/** One step of the walk: the page after the action, its caret and its undo step. "stay": the editor takes the key, and
 * the page does not change. "pass": the editor does not take the key. */
type Made = { src: string; caret: number; undo: string };
type After = Made | "stay" | "pass";
const done = (src: string, step: Step | "stay" | null): After =>
  !step
    ? "pass"
    : step == "stay"
      ? "stay"
      : { src: apply(src, step), caret: step.selection.head ?? step.selection.anchor, undo: step.undo };

/** The toy: the box alone is the page. Its change is the deck's change, in that box. */
function toy(src: string, a: Action): After {
  const page = pageOf(src),
    [from, to] = selectionOf(page, a);
  // (An end between two blocks is in no text: the box is the other end's.)
  const ua = M.unitAt(page.units, from),
    ub = M.unitAt(page.units, to),
    home = ua ? boxOf(ua) : ub ? boxOf(ub) : null;
  if (ua && ub && boxOf(ub) != home) return "stay";
  if (
    (a.kind == "tab" || a.kind == "shift-tab") &&
    home &&
    !(ua && ub && page.units.slice(ua.id, ub.id + 1).every((u) => u.tag == "pre" || itemOf(u)))
  )
    return "stay";
  // A key that the rules do not take on the whole page, or take with no change, is the same on a page with boxes.
  const whole = done(src, rules(page, caretOf(page, a, from, to), intentOf(a, from, to)));
  if (typeof whole == "string") return whole;
  // In no box: the rules' own step, unless it reaches a box: changes one, or leaves the caret in one.
  if (!home) {
    const at = M.unitAt(pageOf(whole.src).units, whole.caret);
    return parts(whole.src).boxes.join("\0") == parts(src).boxes.join("\0") && !(at && boxOf(at)) ? whole : "stay";
  }
  // The box's content, alone in a body. (A box that is itself the block is alone with its own tags: a change to them
  // is a change to the box, which stays.)
  const own = home.from == (ua ?? ub)!.node.from || home.tag == "ul",
    [lo, hi] = own ? [home.from, home.to] : [home.openTo, home.closeFrom];
  const alone = "<body>" + src.slice(lo, hi) + "</body>",
    shift = lo - 6;
  const step = rules(pageOf(alone), { anchor: from - shift, head: to - shift }, intentOf(a, from - shift, to - shift));
  if (!step || step == "stay") return "stay";
  if (own && step.changes.some((c) => c.from < home.openTo - shift || (c.to ?? c.from) > home.closeFrom - shift)) return "stay";
  const out = done(alone, step) as Made;
  const caret = out.caret + shift;
  if (own && (caret < home.openTo || caret > out.src.length - 7 - (home.to - home.closeFrom) + shift)) return "stay";
  return { src: src.slice(0, lo) + out.src.slice(6, -7) + src.slice(hi), caret, undo: out.undo };
}

/** What a walk shows: each step's page, caret and undo step, "stay" or "pass" where the page does not change, or an
 * error's words. */
type Seen = ((Made & { wellFormed: string }) | string)[];
function walk(plan: History, key: (src: string, a: Action) => After): Seen {
  let src = DECKS[plan.deck];
  const steps: Seen = [];
  for (const a of plan.actions) {
    let out: After;
    try {
      out = key(src, a);
    } catch (err) {
      steps.push(`${a.kind}/${a.at}: ${String(err)}`);
      break;
    }
    if (typeof out == "string") {
      steps.push(out);
      continue;
    }
    const wf = toyHtmlWellFormed(out.src);
    // (A new line's indent is its place's: the box alone has none. The walk compares the pages without it.)
    const flat = (t: string) => t.replace(/\n[ \t]*/g, "\n");
    steps.push({
      src: flat(out.src),
      caret: flat(out.src.slice(0, out.caret)).length,
      undo: out.undo,
      wellFormed: wf.ok ? "" : wf.reason,
    });
    src = out.src;
  }
  return steps;
}

defineOracle<History, History, Seen>({
  id: "text.scope-box-is-the-page",
  owns: ["templates/shared/text/api/scope.ts"],
  law: {
    id: "TEXT.SCOPE_BOX_IS_THE_PAGE",
    statement:
      "On a page with scopes (a deck's boxes), every key changes the caret's box as the rules change a page that holds only that box's content, and changes nothing else: no other box, nothing between boxes, and the caret stays in its box. A key with no change on the box alone, Tab on a paragraph, and a selection that ends in another box change nothing, and the editor takes the key; it leaves a key to the browser only where the rules do on the whole page. A key in text that is in no box changes no box, and leaves the caret in none. The HTML stays well-formed.",
    authority: "templates/shared/text/api/scope.ts",
  },
  arbitrary: Arbitrary.schema(HistorySchema),
  histories: {
    fixedSeeds: [0, 1, 2],
    runs: 60,
    constructed: [
      {
        name: "backspace-at-a-box-start-and-delete-at-its-end",
        enters: ["edge", "list"],
        build: () => ({
          deck: "title-and-list",
          actions: [
            { kind: "back", unit: 1, at: "start" },
            { kind: "fwd", unit: 0, at: "end" },
            { kind: "back", unit: 2, at: "start" },
            { kind: "back", unit: 3, at: "start" },
            { kind: "back", unit: 3, at: "start" },
            { kind: "fwd", unit: 4, at: "end" },
          ],
        }),
      },
      {
        name: "a-selection-across-two-boxes",
        enters: ["across"],
        build: () => ({
          deck: "title-and-list",
          actions: [
            { kind: "type", unit: 0, at: "span-two" },
            { kind: "cut", unit: 1, at: "span-two" },
            { kind: "back", unit: 2, at: "span-two" },
            { kind: "paste-blocks", unit: 0, at: "span-two" },
            { kind: "enter", unit: 0, at: "span-two" },
          ],
        }),
      },
      {
        name: "keys-inside-a-box",
        enters: ["inside", "paste", "tab"],
        build: () => ({
          deck: "many-blocks",
          actions: [
            { kind: "back", unit: 1, at: "start" },
            { kind: "enter", unit: 0, at: "mid" },
            { kind: "type", unit: 0, at: "span-two" },
            { kind: "paste-blocks", unit: 0, at: "end" },
            { kind: "paste-list", unit: 1, at: "mid" },
            { kind: "tab", unit: 0, at: "start" },
            { kind: "paste-inline", unit: 2, at: "span-one" },
          ],
        }),
      },
      {
        name: "tab-in-a-list-and-in-a-paragraph",
        enters: ["tab", "list"],
        build: () => ({
          deck: "title-and-list",
          actions: [
            { kind: "tab", unit: 4, at: "start" },
            { kind: "shift-tab", unit: 4, at: "start" },
            { kind: "tab", unit: 1, at: "mid" },
            { kind: "shift-tab", unit: 0, at: "mid" },
            { kind: "tab", unit: 3, at: "span-two" },
          ],
        }),
      },
      {
        name: "a-box-that-is-the-block-and-text-in-no-box",
        enters: ["edge", "loose", "list"],
        build: () => ({
          deck: "loose-text",
          actions: [
            { kind: "back", unit: 1, at: "start" },
            { kind: "enter", unit: 1, at: "mid" },
            { kind: "fwd", unit: 0, at: "end" },
            { kind: "back", unit: 6, at: "start" },
            { kind: "type", unit: 0, at: "mid" },
            { kind: "back", unit: 2, at: "start" },
            { kind: "enter", unit: 3, at: "start" },
            { kind: "cut", unit: 5, at: "span-two" },
            { kind: "back", unit: 4, at: "start" },
            { kind: "type", unit: 1, at: "mid" },
          ],
        }),
      },
      {
        // (Backspace in an empty heading that starts a box: on the whole page it joins the box before; alone it is
        // a paragraph, a step of its own.)
        name: "an-empty-heading-at-a-box-start",
        enters: ["edge", "list"],
        build: () => ({
          deck: "title-and-list",
          actions: [
            { kind: "cut", unit: 2, at: "span-one" },
            { kind: "back", unit: 2, at: "start" },
          ],
        }),
      },
      {
        name: "an-end-between-two-blocks-and-a-code-block",
        enters: ["gap", "tab", "retype"],
        build: () => ({
          deck: "many-blocks",
          actions: [
            { kind: "tab", unit: 0, at: "to-gap" },
            { kind: "tab", unit: 1, at: "from-gap" },
            { kind: "tab", unit: 0, at: "gap" },
            { kind: "type", unit: 0, at: "to-gap" },
            { kind: "tab", unit: 3, at: "mid" },
            { kind: "shift-tab", unit: 3, at: "mid" },
            { kind: "retype", unit: 2, at: "mid" },
            { kind: "retype", unit: 1, at: "span-two" },
          ],
        }),
      },
      {
        name: "text-in-no-box-beside-a-box",
        enters: ["gap", "edge", "loose", "tab", "across"],
        build: () => ({
          deck: "loose-text",
          actions: [
            // (Backspace at the start of the text after a slide, whose last box is before it. In the history above
            // an Enter comes first, and block 6 is another.)
            { kind: "back", unit: 6, at: "start" },
            { kind: "type", unit: 7, at: "span-two" },
            // (From the text before a slide to the text after it: the slide stays.)
            { kind: "cut", unit: 6, at: "span-far" },
            { kind: "tab", unit: 0, at: "to-gap" },
          ],
        }),
      },
      {
        // (An empty paragraph beside a slide stays: Backspace or Delete there would leave the caret in a box.)
        name: "an-empty-paragraph-in-no-box-beside-a-box",
        enters: ["edge", "loose"],
        build: () => ({
          deck: "loose-text",
          actions: [
            { kind: "back", unit: 6, at: "span-one" },
            { kind: "back", unit: 6, at: "start" },
            { kind: "cut", unit: 0, at: "span-one" },
            { kind: "fwd", unit: 0, at: "start" },
          ],
        }),
      },
    ],
  },
  states: ["edge", "across", "inside", "paste", "tab", "list", "loose", "gap", "retype"],
  reached: (plan) => {
    const r = new Set<string>();
    if (plan.actions.some((a) => (a.kind == "back" && a.at == "start") || (a.kind == "fwd" && a.at == "end"))) r.add("edge");
    if (plan.actions.some((a) => a.at == "span-two" || a.at == "span-far")) r.add("across");
    if (plan.actions.some((a) => a.kind == "type" || a.kind == "enter")) r.add("inside");
    if (plan.actions.some((a) => a.kind.startsWith("paste"))) r.add("paste");
    if (plan.actions.some((a) => a.kind == "tab" || a.kind == "shift-tab")) r.add("tab");
    if (plan.deck != "many-blocks") r.add("list");
    if (plan.deck == "loose-text") r.add("loose");
    if (plan.actions.some((a) => a.at.endsWith("gap"))) r.add("gap");
    if (plan.actions.some((a) => a.kind == "retype")) r.add("retype");
    return r;
  },
  model: (plan) => walk(plan, toy),
  targets: [
    {
      name: "real",
      kind: "real",
      drive(plan, observe) {
        observe(
          "steps",
          walk(plan, (src, a) => {
            const page = pageOf(src),
              [from, to] = selectionOf(page, a);
            return done(src, scoped(page, boxOf, caretOf(page, a, from, to), intentOf(a, from, to)));
          })
        );
      },
    },
  ],
  check(_plan, trace, expected) {
    const steps = trace.find((o) => o.checkpoint == "steps")?.value as Seen;
    const bad = steps.find((s) => (typeof s == "string" ? s != "stay" && s != "pass" : s.wellFormed));
    return differs("TEXT.SCOPE_BOX_IS_THE_PAGE", "steps", bad ?? steps, bad ? "no error, and well-formed HTML" : expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-a-box-that-joined-the-one-before",
      law: "TEXT.SCOPE_BOX_IS_THE_PAGE",
      history: "backspace-at-a-box-start-and-delete-at-its-end",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint == "steps"
            ? {
                ...o,
                value: [
                  {
                    src: DECKS["title-and-list"].replace('</h1></div>\n  <div class="box body"><p>', ""),
                    caret: 60,
                    undo: "own",
                    wellFormed: "",
                  },
                ],
              }
            : o
        );
      },
    },
  ],
  determinism: true,
});
