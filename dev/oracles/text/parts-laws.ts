// Erga Oracle for the parts of a page (`shared/manuscript.ts`: part, fixed, gap; `templates/shared/text/api/{rules,blocks}.ts`).
// Law: on a page of parts (a design board: figures with a caption and a mock, titles marked data-erga-apart), no key
// at a caret joins the text of two parts, takes a part away or makes a second one: the parts stay as many, in their
// order, each of its kind, only the caret's own part changes its text, and the caret stays in it. Its failure loses a person's work: a
// frame's name gone into the mock before it, a row's title gone with one Backspace.
import { Arbitrary, Schema } from "effect";
import { applyChanges } from "../../../contracts/page/ops.ts";
import * as M from "../../../shared/manuscript.ts";
import type { Change } from "../../../templates/shared/text/api/lists.ts";
import { rules, type Intent, type Page } from "../../../templates/shared/text/api/rules.ts";
import { defineOracle, differs, pass, violation } from "../index.ts";
import { toyHtmlWellFormed } from "./toy.ts";

const LAW = "TEXT.PARTS_STAY_APART";

/** A small board: two rows of figures, each with a caption and a mock, under titles that stay; and text after it. */
const BOARD = `<main class="board">
  <h1 data-erga-apart>Board</h1>
  <section class="row">
    <h2 data-erga-apart>Row one</h2>
    <figure class="frame">
      <figcaption>Welcome</figcaption>
      <div class="screen">
        <h1>Plan</h1>
        <p>Dates</p>
        <p>Go</p>
      </div>
    </figure>
    <figure class="frame">
      <figcaption>Sign in</figcaption>
      <div class="screen">
        <p>Email</p>
        <ul>
          <li>One</li>
          <li>Two</li>
        </ul>
      </div>
    </figure>
  </section>
  <section class="row">
    <h2 data-erga-apart>Row two</h2>
    <figure class="frame">
      <figcaption>Trip</figcaption>
      <div class="screen">
        <p>Lisbon</p>
      </div>
    </figure>
  </section>
</main>
<p>After the board</p>`;

const KeySchema = Schema.Literals(["Backspace", "Delete", "Enter", "ShiftEnter", "type", "paste"]);
const StepSchema = Schema.Struct({
  /** The block with the caret: this one of the page's blocks, counted round. */
  unit: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 31 })),
  where: Schema.Literals(["start", "end", "mid"]),
  key: KeySchema,
});
const HistorySchema = Schema.Struct({ steps: Schema.Array(StepSchema).check(Schema.isMinLength(1), Schema.isMaxLength(10)) });
type History = typeof HistorySchema.Type;
type Step = History["steps"][number];

/** The source after an edit's changes. */
const applied = (src: string, changes: readonly Change[]): string =>
  applyChanges(
    src,
    changes.map((c) => ({ from: c.from, to: c.to ?? c.from, insert: c.insert ?? "" }))
  );
const pageOf = (src: string): Page => ({
  src,
  units: M.analyzeHtml(src).units,
  decode: M.basicDecoder,
  editable: () => true,
  open: () => false,
});
const PASTE = [
  { tag: "p", html: "A", text: "A" },
  { tag: "p", html: "B", text: "B" },
];
function intentOf(key: Step["key"], pos: number): Intent {
  if (key == "Backspace" || key == "Delete") return { kind: "delete", forward: key == "Delete" };
  if (key == "Enter" || key == "ShiftEnter") return { kind: "enter", shift: key == "ShiftEnter" };
  if (key == "type") return { kind: "type", from: pos, to: pos, text: "x", userEvent: "input.type" };
  return { kind: "paste", blocks: PASTE } as Intent;
}

/** The page's parts in order, each with its kind and the text of its blocks; "flow" is the text of no part. */
function partsOf(src: string): { kind: string; text: string }[] {
  const units = M.analyzeHtml(src).units,
    seen = new Map<M.ElementNode | null, { kind: string; text: string; from: number }>();
  for (const u of units) {
    const el = M.part(src, u);
    if (!seen.has(el))
      seen.set(el, {
        kind: el ? (el.tag == "figure" || el.tag == "figcaption" ? el.tag : `title ${el.tag}`) : "flow",
        text: "",
        from: el?.from ?? -1,
      });
    seen.get(el)!.text += `${u.runs.map((r) => r.text).join("")}\n`;
  }
  return [...seen.values()].sort((a, b) => a.from - b.from).map(({ kind, text }) => ({ kind, text }));
}
/** Which of the page's parts holds the caret. */
function partAt(src: string, pos: number): number {
  const units = M.analyzeHtml(src).units,
    u = M.unitAt(units, pos),
    el = u ? M.part(src, u) : null,
    froms = [...new Set(units.map((x) => M.part(src, x)?.from ?? -1))].sort((a, b) => a - b);
  return froms.indexOf(el?.from ?? -1);
}

interface Seen {
  wellFormed: boolean;
  /** Each part's kind, in order, after every key. */
  kinds: string[][];
  /** After each key: the parts other than the caret's (before the key, and where the caret went) whose text changed. */
  changed: number[][];
  /** The keys after which the caret was in another part. */
  crossed: string[];
  detail: unknown;
}

defineOracle<History, History, { kinds: string[] }>({
  id: "text.parts",
  owns: ["shared/manuscript.ts", "templates/shared/text/api/rules.ts", "templates/shared/text/api/blocks.ts"],
  law: {
    id: LAW,
    statement:
      "On a page of parts (figures with a caption and a mock, titles marked data-erga-apart), Backspace, Delete, Enter, a typed letter and a paste of two paragraphs at any caret leave the parts as many, in their order and each of its kind, change the text of the caret's part only, keep the caret in its part, and leave well-formed HTML.",
    authority: "shared/manuscript.ts, templates/shared/text/api/rules.ts, templates/shared/text/api/blocks.ts",
  },
  arbitrary: Arbitrary.schema(HistorySchema),
  states: ["kept-apart", "joined-in-part", "fixed-emptied", "fixed-line"],
  histories: {
    fixedSeeds: [0, 1, 2],
    runs: 60,
    constructed: [
      {
        name: "backspace-at-a-caption's-start-and-a-mock's",
        enters: ["kept-apart"],
        build: () => ({
          steps: [
            { unit: 6, where: "start", key: "Backspace" },
            { unit: 3, where: "start", key: "Backspace" },
            { unit: 5, where: "end", key: "Delete" },
            { unit: 1, where: "start", key: "Backspace" },
            { unit: 0, where: "end", key: "Delete" },
          ],
        }),
      },
      {
        name: "two-paragraphs-of-a-mock-join",
        enters: ["joined-in-part"],
        build: () => ({ steps: [{ unit: 5, where: "start", key: "Backspace" }] }),
      },
      {
        name: "a-row's-title-emptied-stays",
        enters: ["fixed-emptied", "kept-apart"],
        build: () => ({
          steps: [..."Row one"]
            .map(() => ({ unit: 1, where: "end", key: "Backspace" }) as Step)
            .concat([
              { unit: 1, where: "start", key: "Backspace" },
              { unit: 1, where: "start", key: "Delete" },
            ]),
        }),
      },
      {
        name: "enter-and-a-paste-in-a-caption-and-a-title",
        enters: ["fixed-line"],
        build: () => ({
          steps: [
            { unit: 2, where: "mid", key: "Enter" },
            { unit: 1, where: "end", key: "Enter" },
            { unit: 2, where: "start", key: "paste" },
            { unit: 0, where: "mid", key: "paste" },
          ],
        }),
      },
    ],
  },
  model: () => ({ kinds: partsOf(BOARD).map((p) => p.kind) }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive(h, observe) {
        let src = BOARD;
        const seen: Seen = { wellFormed: true, kinds: [], changed: [], crossed: [], detail: null };
        for (const step of h.steps) {
          const page = pageOf(src),
            u = page.units[step.unit % page.units.length],
            from = M.textStart(u),
            to = M.textEnd(u),
            // (The middle of its first text: a place in the text, never in a tag.)
            run = u.runs.find((r) => r.editable && r.text.length > 1),
            pos = step.where == "start" || (step.where == "mid" && !run) ? from : step.where == "end" ? to : run!.from + 1,
            was = partsOf(src),
            at = partAt(src, pos),
            fixed = M.fixed(src, u),
            blank = !u.runs.some((r) => r.text);
          let res: ReturnType<typeof rules> = null;
          try {
            res = rules(page, { anchor: pos, head: pos }, intentOf(step.key, pos));
          } catch (e) {
            seen.wellFormed = false;
            seen.detail = { step, threw: String(e) };
            break;
          }
          const edge = (step.key == "Backspace" && pos == from) || (step.key == "Delete" && pos == to);
          if (edge && fixed && blank) observe("reach", "fixed-emptied");
          if (!res || res === "stay") {
            // (A key at a part's edge that does nothing: the caret stays in its part.)
            if (edge && !res) observe("reach", "kept-apart");
            continue;
          }
          const next = applied(src, res.changes),
            now = partsOf(next),
            to2 = partAt(next, res.selection.anchor);
          // (The caret goes to no other part: a key held down would go on there. But from an empty block that the key
          // took away, as anywhere.)
          if (to2 != at && !(blank && !fixed)) seen.crossed.push(`${step.key} at block ${step.unit}`);
          seen.wellFormed &&= toyHtmlWellFormed(next).ok;
          seen.kinds.push(now.map((p) => p.kind));
          // (Parts as many as before: each one's text is compared with its own. Else every part counts as changed.)
          const changed =
            now.length == was.length ? was.flatMap((p, i) => (p.text != now[i].text && i != at ? [i] : [])) : was.map((_, i) => i);
          seen.changed.push(changed);
          if (changed.length || now.length != was.length) seen.detail ??= { step, before: src, after: next };
          if (edge && page.units.length > M.analyzeHtml(next).units.length && changed.length == 0) observe("reach", "joined-in-part");
          if ((step.key == "Enter" || step.key == "paste") && fixed && /<br>/.test(next) && !/<br>/.test(src))
            observe("reach", "fixed-line");
          src = next;
        }
        observe("out", seen);
      },
    },
  ],
  check(_h, trace, expected) {
    const out = trace.find((o) => o.checkpoint === "out")?.value as Seen | undefined;
    if (!out) return violation(LAW, "out", "missing observation");
    return (
      differs(LAW, "well-formed", out.wellFormed, true, `a key left HTML that is not well-formed: ${JSON.stringify(out.detail)}`) ??
      differs(
        LAW,
        "parts",
        out.kinds.filter((k) => k.join() != expected.kinds.join()),
        [],
        `a key took a part away, made one, or changed one's kind: ${JSON.stringify(out.detail)}`
      ) ??
      differs(
        LAW,
        "texts",
        out.changed.filter((c) => c.length),
        [],
        `a key changed the text of a part that the caret was not in: ${JSON.stringify(out.detail)}`
      ) ??
      differs(LAW, "caret", out.crossed, [], "a key put the caret in another part") ??
      pass
    );
  },
});
