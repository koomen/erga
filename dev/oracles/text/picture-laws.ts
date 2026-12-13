// A picture's description (templates/shared/text/api/picture.ts): its box writes into the page's HTML, so a wrong
// change breaks the picture's tag or the text around it (a person's work), and the box's states decide when the
// field's text is saved. Two laws: the description's change against a toy that builds the tag from its attributes,
// and the box's states against a toy table.
//
// Survivors: none known.
import { ChangeSet, Text } from "@codemirror/state";
import { Arbitrary, Schema } from "effect";
import { attrOf } from "../../../contracts/page/source.ts";
import * as M from "../../../shared/manuscript.ts";
import {
  describe,
  descriptionOf,
  step,
  type PictureBox,
  type PictureEffect,
  type PictureEvent,
} from "../../../templates/shared/text/api/picture.ts";
import { defineOracle, differs, pass } from "../index.ts";

const apply = (src: string, changes: { from: number; to?: number; insert?: string }[]) =>
  ChangeSet.of(changes, src.length)
    .apply(Text.of(src.split("\n")))
    .toString();

/** Letters a description may have: the ones HTML escapes, spaces of each kind, and plain ones. */
const Letter = Schema.Literals(["a", "B", " ", "  ", "\t", "\n", '"', "'", "&", "<", ">", "é", "=", "/"]);
const DescribePlanSchema = Schema.Struct({
  old: Schema.Array(Letter).check(Schema.isMaxLength(6)),
  /** How the tag has its alt: none, in double quotes, in single quotes. */
  quote: Schema.Literals(["none", "double", "single"]),
  /** The alt's place in the tag: before the src, or last. */
  first: Schema.Boolean,
  selfClosing: Schema.Boolean,
  typed: Schema.Array(Letter).check(Schema.isMaxLength(8)),
});
type DescribePlan = typeof DescribePlanSchema.Type;

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escSingle = (s: string) => s.replace(/&/g, "&amp;").replace(/'/g, "&#39;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/** The toy's page: a picture between two lines of text, its tag built from the plan's attributes. */
function toyPage(plan: DescribePlan) {
  const old = plan.old.join("");
  const alt = plan.quote == "none" ? "" : plan.quote == "double" ? ` alt="${esc(old)}"` : ` alt='${escSingle(old)}'`;
  const src = ` src="a b.png" width="20"`;
  const tag = `<img${plan.first ? alt + src : src + alt}${plan.selfClosing ? " />" : ">"}`;
  return { before: "<p>One <em>two</em> ", tag, after: " three</p>\n<p>Four</p>", old: plan.quote == "none" ? "" : old };
}

defineOracle<DescribePlan, DescribePlan, { alt: string; changed: boolean }>({
  id: "text.picture-description",
  owns: ["templates/shared/text/api/picture.ts"],
  law: {
    id: "TEXT.PICTURE_DESCRIPTION_CHANGES_ONLY_ITS_ALT",
    statement:
      "describe gives the picture the typed text (its spaces one, its ends gone) as its alt, read back the same, with at most one change inside its tag: the text around it, its src and its other attributes stay byte for byte; empty text or the description it has changes nothing, and describing again with the same text changes nothing.",
    authority: "templates/shared/text/api/picture.ts",
  },
  arbitrary: Arbitrary.schema(DescribePlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 200,
    constructed: [
      {
        name: "quotes-and-markup",
        enters: ["changed", "single-quoted"],
        build: () => ({ old: ["'", "a"], quote: "single", first: true, selfClosing: true, typed: [" ", '"', "<", "&", "a", " "] }),
      },
      {
        name: "blank",
        enters: ["kept"],
        build: () => ({ old: ["a"], quote: "double", first: false, selfClosing: false, typed: [" ", "\t"] }),
      },
    ],
  },
  states: ["changed", "kept", "single-quoted"],
  reached: (plan, _trace, expected) => {
    const r = new Set<string>([expected.changed ? "changed" : "kept"]);
    if (plan.quote == "single") r.add("single-quoted");
    return r;
  },
  model: (plan) => {
    const typed = plan.typed.join("").replace(/\s+/g, " ").trim();
    const old = toyPage(plan).old;
    return { alt: typed || old, changed: !!typed && typed != old };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive(plan, observe) {
        const p = toyPage(plan);
        const page = p.before + p.tag + p.after;
        const img = (src: string) =>
          M.analyzeHtml(src).units[0]!.node.children.find((c): c is M.ElementNode => c.kind == "element" && c.tag == "img")!;
        const changes = describe(page, img(page), plan.typed.join(""));
        const next = apply(page, changes);
        const tagFrom = p.before.length;
        const nextImg = img(next);
        const nextTag = next.slice(nextImg.from, nextImg.openTo);
        observe("out", {
          alt: descriptionOf(next, nextImg),
          changes: changes.length,
          inTag: changes.every((c) => c.from >= tagFrom && (c.to ?? c.from) <= tagFrom + p.tag.length),
          around: next.slice(0, nextImg.from) == p.before && next.slice(nextImg.openTo) == p.after,
          src: attrOf(nextTag, "src"),
          width: attrOf(nextTag, "width"),
          again: describe(next, nextImg, plan.typed.join("")).length,
        });
      },
    },
  ],
  check(_plan, trace, expected) {
    const out = trace.find((o) => o.checkpoint == "out")?.value as Record<string, unknown>;
    return (
      differs("TEXT.PICTURE_DESCRIPTION_CHANGES_ONLY_ITS_ALT", "out", out, {
        alt: expected.alt,
        changes: expected.changed ? 1 : 0,
        inTag: true,
        around: true,
        src: "a b.png",
        width: "20",
        again: 0,
      }) ?? pass
    );
  },
});

// ----------------------------------------------------------------- the box's states

const EventSchema = Schema.Literals(["pick-a", "pick-b", "edit", "save", "cancel", "leave", "press", "gone"]);
const BoxPlanSchema = Schema.Struct({ events: Schema.Array(EventSchema).check(Schema.isMinLength(1), Schema.isMaxLength(10)) });
type BoxPlan = typeof BoxPlanSchema.Type;
type Seen = { at: string; pic: string | null; saved: string | null; focus: string | null };

/** The toy: a table of what each event does in each state. "save:x" saves the field of picture x. */
function toyBox(events: readonly string[]): Seen[] {
  let at = "off",
    pic: string | null = null;
  return events.map((e) => {
    let saved: string | null = null,
      focus: string | null = null;
    if (e.startsWith("pick")) {
      if (at == "editing") saved = pic;
      [at, pic, focus] = ["picked", e.slice(5), "button"];
    } else if (e == "edit" && at == "picked") [at, focus] = ["editing", "field"];
    else if ((e == "save" || e == "cancel") && at == "editing") {
      if (e == "save") saved = pic;
      [at, focus] = ["picked", "button"];
    } else if (e == "leave" && at != "off") [at, pic, focus] = ["off", null, "text"];
    else if (e == "press" || e == "gone") {
      if (e == "press" && at == "editing") saved = pic;
      [at, pic] = ["off", null];
    }
    return { at, pic, saved, focus };
  });
}

defineOracle<BoxPlan, BoxPlan, Seen[]>({
  id: "text.picture-box",
  owns: ["templates/shared/text/api/picture.ts"],
  law: {
    id: "TEXT.PICTURE_BOX_SAVES_ONLY_ITS_FIELD",
    statement:
      "The box on a picture follows the toy's table: a save effect comes only from the field (Save, a press elsewhere, a pick of a picture while it is open) and names the picture the field was for; Cancel and Esc save nothing; the keys go back to the text only from an open box.",
    authority: "templates/shared/text/api/picture.ts",
  },
  arbitrary: Arbitrary.schema(BoxPlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 200,
    constructed: [
      {
        name: "save-and-cancel",
        enters: ["saved", "left"],
        build: () => ({ events: ["pick-a", "edit", "save", "edit", "cancel", "leave"] }),
      },
      { name: "pick-while-open", enters: ["saved"], build: () => ({ events: ["pick-a", "edit", "pick-b", "edit", "press"] }) },
    ],
  },
  states: ["saved", "left"],
  reached: (_plan, _trace, expected) => {
    const r = new Set<string>();
    if (expected.some((s) => s.saved)) r.add("saved");
    if (expected.some((s) => s.focus == "text")) r.add("left");
    return r;
  },
  model: (plan) => toyBox(plan.events),
  targets: [
    {
      name: "real",
      kind: "real",
      drive(plan, observe) {
        let box: PictureBox<string> = { at: "off" };
        const seen: Seen[] = [];
        for (const name of plan.events) {
          const e = (name.startsWith("pick") ? { type: "pick", pic: name.slice(5) } : { type: name }) as PictureEvent<string>;
          const was: PictureBox<string> = box;
          const r: { state: PictureBox<string>; effects: PictureEffect[] } = step(was, e);
          box = r.state;
          const focus = r.effects.find((f) => f.startsWith("focus"));
          seen.push({
            at: box.at,
            pic: box.at == "off" ? null : box.pic,
            saved: r.effects.includes("save") && was.at == "editing" ? was.pic : r.effects.includes("save") ? "?" : null,
            focus: focus ? focus.slice(6) : null,
          });
        }
        observe("out", seen);
      },
    },
  ],
  check(_plan, trace, expected) {
    return differs("TEXT.PICTURE_BOX_SAVES_ONLY_ITS_FIELD", "out", trace.find((o) => o.checkpoint == "out")?.value, expected) ?? pass;
  },
});
