// Erga Oracle: the reader's place goes on through a page that loads again before it was made
// (page-runtime/room/render.ts, requestReload; page-runtime/room/frame.ts hands the place in as the editor's `view`).
// It holds the fix of a bug: down a text page, a person typed a letter the room never got, and the tab went
// (pagehide carries the place). The next page, made from the room's text without the letter, must load again
// (source-mismatch) before it is made, so it never showed the place; it handed on none, and the page after it opened
// at the top. The reader's own keep (page-runtime/reader/reader.ts) has nothing for it either: the tab's new load has
// no erga-keep, so its page starts with no kept view. Now a page not made yet hands on the place it was given (within
// its text), whatever its window's scroll says; a page given none hands on none.
//
// Survivors (render.ts lines 77-114, requestReload and render's start: 30 faults, 20 caught, 7 survive, 3 on lines
// no history here reaches; the rest of render.ts is ../composition/composition-editor-file-sync.oracle.test.ts's):
//   - A made page down its window says its place from its own text (topText) or, inside a change, from the place
//     held before it (`b`): both need a real page, which this law doesn't make (5).
//   - `given ?` taken out: a missing place throws inside the try, and the catch hands on none, as before (1).
//   - render's `rendering = true` taken out: requestReload sets it again at once (1).
//
// The real editor core (core.ts, createCore), render and requestReload, on a window with only a scroll: no page is
// made here (a "made" one is at its window's top, which says its place without its text).

import { EditorState } from "@codemirror/state";
import { Arbitrary, Schema } from "effect";
import { createCore } from "../../../page-runtime/room/core.ts";
import { render, requestReload } from "../../../page-runtime/room/render.ts";
import { sourceDigest } from "../../../shared/page-html.ts";
import { defineOracle, differs, pass } from "../index.ts";

const PlaceSchema = Schema.NullOr(
  Schema.Struct({
    pos: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 60 })),
    top: Schema.Int.check(Schema.isBetween({ minimum: -40, maximum: 200 })),
  })
);
const PageSchema = Schema.Struct({
  /** The room's text the page is made from (its length). */
  length: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 60 })),
  /** Where its window is scrolled (an unmade page's: whatever the first script did). */
  scrollY: Schema.Literals([0, 70]),
  /** A page in a test with no window (headless) never loads again. */
  headless: Schema.Boolean,
  /** Made already, at the window's top (its own window says the place: none), or not made yet. */
  made: Schema.Boolean,
  /** The editor renders the page (render: made, or from another text, it loads again), or asks for the load itself. */
  how: Schema.Literals(["render", "reload"]),
  /** Served from the editor's own text: render takes it as it is (made here, it loads no more). */
  same: Schema.Boolean,
});
const HistorySchema = Schema.Struct({
  given: PlaceSchema,
  pages: Schema.Array(PageSchema).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
});
type History = typeof HistorySchema.Type;
type Place = typeof PlaceSchema.Type;

type Asked = { view: Place; reason: string; rendering: boolean } | "taken" | "none";

/**
 * What each page asks: the place it hands on and why (and that it is busy loading again meanwhile); or that render
 * took the page from its own text; or that it asks nothing and stays idle (a headless page). The chain stops there.
 */
function model(h: History): Asked[] {
  const out: Asked[] = [];
  let place = h.given;
  for (const p of h.pages) {
    if (p.headless) {
      out.push("none");
      break;
    }
    if (p.same && !p.made && p.how == "render") {
      out.push("taken");
      break;
    }
    place = p.made ? null : place ? { pos: Math.min(place.pos, p.length), top: place.top } : null;
    const reason = p.how == "reload" ? "asked" : p.made ? "render" : "source-mismatch";
    out.push({ view: place, reason, rendering: true });
  }
  return out;
}

defineOracle<History>({
  id: "page.reload-place",
  owns: ["page-runtime/room/render.ts"],
  law: {
    id: "page-unmade-reload-hands-on-the-place",
    statement:
      "A page that must load again before it was made hands on the reader's place it was given, within its own text, whatever its window's scroll; given none, it hands on none; a headless page asks nothing.",
    authority: "page-runtime/room/render.ts",
  },
  arbitrary: Arbitrary.schema(HistorySchema),
  states: ["place-through-two-reloads", "no-place-stays-none"],
  histories: {
    fixedSeeds: [61, 62],
    runs: 40,
    fixed: [
      {
        name: "the-tab-goes-down-the-page-and-the-page-after-the-next-keeps-the-place",
        enters: ["place-through-two-reloads"],
        history: {
          given: { pos: 30, top: -10 },
          pages: [
            { length: 40, scrollY: 0, headless: false, made: false, how: "render", same: false },
            { length: 41, scrollY: 0, headless: false, made: false, how: "render", same: false },
          ],
        },
      },
      {
        name: "a-page-scrolled-by-its-script-but-given-no-place-hands-on-none",
        enters: ["no-place-stays-none"],
        history: { given: null, pages: [{ length: 40, scrollY: 70, headless: false, made: false, how: "render", same: false }] },
      },
      {
        name: "a-shorter-text-keeps-the-place-within-it",
        enters: ["place-through-two-reloads"],
        history: {
          given: { pos: 50, top: 12 },
          pages: [
            { length: 20, scrollY: 70, headless: false, made: false, how: "reload", same: false },
            { length: 60, scrollY: 0, headless: false, made: false, how: "render", same: false },
          ],
        },
      },
      {
        name: "a-made-page-at-the-top-hands-on-none",
        enters: [],
        history: {
          given: { pos: 30, top: -10 },
          pages: [
            { length: 40, scrollY: 0, headless: false, made: true, how: "render", same: false },
            { length: 40, scrollY: 0, headless: false, made: false, how: "render", same: false },
          ],
        },
      },
      {
        name: "a-page-from-its-own-text-is-taken-not-loaded-again",
        enters: [],
        history: {
          given: { pos: 3, top: 0 },
          pages: [{ length: 40, scrollY: 0, headless: false, made: false, how: "render", same: true }],
        },
      },
      {
        name: "a-headless-page-asks-nothing",
        enters: [],
        history: {
          given: { pos: 3, top: 0 },
          pages: [
            { length: 40, scrollY: 0, headless: true, made: false, how: "render", same: false },
            { length: 40, scrollY: 0, headless: false, made: false, how: "render", same: false },
          ],
        },
      },
    ],
  },
  model,
  reached: (h) => {
    const s = new Set<string>();
    const m = model(h);
    if (m.length >= 2 && m.every((x) => typeof x == "object" && x.view != null)) s.add("place-through-two-reloads");
    if (h.given == null && h.pages.some((p) => p.scrollY > 0 && !p.headless)) s.add("no-place-stays-none");
    return s;
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const asked: Asked[] = [];
        let place: Place = h.given;
        for (const p of h.pages) {
          let got = "none" as Asked;
          const ed = createCore(
            {
              // (A made page here is at its window's top: where it is down the page needs the real page.)
              win: { scrollY: p.made ? 0 : p.scrollY } as unknown as Window,
              headless: p.headless,
              // (Else not the digest of any text: the page was made from another one, and loads again.)
              source: p.same ? sourceDigest("x".repeat(p.length)) : "another text",
              state: EditorState.create({ doc: "x".repeat(p.length) }),
              view: place,
              onReload: (view, reason) => (got = { view, reason: reason ?? "", rendering: false }),
            },
            null
          );
          if (p.made) ed.doc = {} as Document;
          if (p.how == "reload") requestReload(ed, "asked");
          else
            try {
              render(ed);
            } catch {
              // (Taking the page needs a real one: the window here has no document.)
            }
          if (typeof got == "object") got = { ...got, rendering: ed.rendering };
          else if (p.headless && ed.rendering) got = { view: null, reason: "busy though headless", rendering: true };
          else if (!p.headless) got = "taken";
          asked.push(got);
          if (got == "none" || got == "taken") break;
          place = got.view;
        }
        observe("asked", asked);
      },
    },
  ],
  check: (_h, trace, expected) => differs("asked", "asked", trace.find((t) => t.checkpoint == "asked")?.value, expected) ?? pass,
});
