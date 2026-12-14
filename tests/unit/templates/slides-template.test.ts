// The Slides template's own edits (templates/shared/deck/api.js, which the template's api.js imports): each answers operations that Erga's planner makes into
// one change to the deck's source (contracts/page/ops.ts), or refuses, saying why. Run on the template's own page. And
// the deck editor's rules for a box under a hand (templates/shared/deck/hands.js).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { describePageApi } from "../../../document/api/page-api";
import { applyChanges, changesOf } from "../../../contracts/page/ops";
import {
  fitSize,
  linesOf,
  flowTop,
  freeSpot,
  isLong,
  isOver,
  moveBox,
  panTo,
  resizeBox,
  slidePlace,
  snapLines,
  sortAt,
  under,
  zoomed,
  // @ts-expect-error: the deck editor's module is plain JavaScript, as every Erga gives it out.
} from "../../../templates/shared/deck/hands.js";
// @ts-expect-error: the template's module is plain JavaScript, as a document has it.
import api, { THEMES, themeStyle } from "../../../templates/shared/deck/api.js";
// @ts-expect-error: the deck editor's module is plain JavaScript, as every Erga gives it out.
import { sameWords } from "../../../templates/shared/deck/clip.js";
// @ts-expect-error: the deck editor's module is plain JavaScript, as every Erga gives it out.
import { drawing } from "../../../templates/shared/deck/looks.js";
import { testSandbox } from "../../helpers/sandbox";

const DIR = join(import.meta.dir, "../../../templates/slides");
const starter = readFileSync(join(DIR, "index.html"), "utf8");

/** One edit on `html`: the new source, or "REFUSED: why". */
function edit(html: string, name: string, input: unknown): string {
  const plan = changesOf(html, name, api.apply(html, name, input));
  return "refused" in plan ? `REFUSED: ${plan.refused}` : applyChanges(html, plan.changes);
}
/** Several edits, one after another. */
const edits = (html: string, list: [string, unknown][]) => list.reduce((h, [name, input]) => edit(h, name, input), html);
/** The deck's slides, and a slide's boxes' open tags, as written but for their ids (a test below is about those). */
const slides = (html: string) =>
  (html.slice(html.indexOf("<body>")).match(/<section class="slide"[^>]*>[\s\S]*?<\/section>/g) ?? []).map((s) =>
    s.replace(/ id="(slide|box)-\w+"/g, "")
  );
const boxes = (slide = "") => slide.match(/<(div|img) class="box[^>]*>/g) ?? [];
/** The ids of the deck's slides, and of each slide's boxes, in order. */
const idsOf = (html: string) =>
  (html.slice(html.indexOf("<body>")).match(/<section class="slide"[^>]*>[\s\S]*?<\/section>/g) ?? []).map((s) =>
    [...s.matchAll(/<(?:section|div|img) class="(?:slide|box)[^>]* id="([^"]+)"/g)].map((m) => m[1])
  );

describe("the Slides template's edits", () => {
  test("the starter is one slide with a title and a subtitle to type", () => {
    const s = slides(starter);
    expect(s.length).toBe(1);
    expect(boxes(s[0])).toEqual([
      `<div class="box title" data-hint="Title" style="left: 6%; top: 32%; width: 88%; text-align: center">`,
      `<div class="box body" data-hint="Subtitle" style="left: 6%; top: 52%; width: 88%; text-align: center">`,
    ]);
    expect((s[0] ?? "").replace(/<[^>]+>/g, "").trim()).toBe("");
  });

  test("the sandbox describes the edits, each with a schema", async () => {
    const d = await describePageApi(testSandbox, readFileSync(join(DIR, "api.js"), "utf8"));
    expect(d.name).toBe("slides");
    expect(d.edits.map((e) => e.name)).toEqual([
      "add_slide",
      "duplicate_slide",
      "delete_slide",
      "set_layout",
      "set_theme",
      "move_slide",
      "add_box",
      "set_box",
      "duplicate_box",
      "order_box",
      "move_box",
      "align_boxes",
      "delete_box",
      "split_box",
      "add_image",
    ]);
  });

  test("a box goes over or under the others, to another slide, or its copy does; each keeps its place, and its id or a new one", () => {
    const html = edits(starter, [
      ["add_box", { slide: 1, text: "Third" }],
      ["add_slide", { after: 1, layout: "blank" }],
    ]);
    const [title, sub, third] = idsOf(html)[0].slice(1),
      two = idsOf(html)[1][0];
    const order = (h: string) => idsOf(h).map((s) => s.slice(1));
    // The last box is on top: to the back, to the front, to a number.
    expect(order(edit(html, "order_box", { box: third, to: "back" }))).toEqual([[third, title, sub], []]);
    expect(order(edit(html, "order_box", { box: title, to: "front" }))).toEqual([[sub, third, title], []]);
    expect(order(edit(html, "order_box", { slide: 1, box: 1, to: 2 }))).toEqual([[sub, title, third], []]);
    expect(order(edit(html, "order_box", { slide: 1, box: 3, to: 2 }))).toEqual([[title, third, sub], []]);
    expect(edit(html, "order_box", { box: third, to: "front" })).toBe("REFUSED: Box 3 of slide 1 is there already.");
    expect(edit(html, "order_box", { box: third, to: 4 })).toBe(
      'REFUSED: Slide 1 has boxes 1 to 3: "to" is one of those numbers (1 is at the back), "front" or "back".'
    );
    // To another slide: the same box (its id, its place, its words), there the last one.
    const moved = edit(html, "move_box", { box: sub, onto: two });
    expect(order(moved)).toEqual([[title, third], [sub]]);
    expect(boxes(slides(moved)[1])).toEqual([boxes(slides(html)[0])[1]]);
    expect(edit(html, "move_box", { box: sub, onto: 1 })).toBe(
      "REFUSED: Box 2 is on slide 1 already: order_box changes its order there, set_box its place."
    );
    expect(edit(html, "move_box", { box: sub, onto: 3 })).toBe("REFUSED: There's no slide 3: the deck has slides 1 to 2.");
    // A copy on another slide: at the same place, with an id of its own. On its own slide it is a little lower, as before.
    const copied = edit(html, "duplicate_box", { box: sub, onto: 2 });
    expect(order(copied)[0]).toEqual([title, sub, third]);
    expect(order(copied)[1]).toHaveLength(1);
    expect(order(copied)[1]).not.toContain(sub);
    const noId = (box = "") => box.replace(/ id="[^"]+"/, "");
    expect(noId(boxes(slides(copied)[1])[0])).toBe(noId(boxes(slides(html)[0])[1]));
    expect(edit(html, "duplicate_box", { box: sub, onto: 1 })).toBe(edit(html, "duplicate_box", { box: sub }));
  });

  test("boxes line up on an edge or on their middle, or with even room between them; what cannot line up says why", () => {
    const html = edits(starter, [
      ["add_slide", { after: 1, layout: "blank" }],
      ["add_box", { slide: 2, text: "A", x: 10, y: 20, w: 20 }],
      ["add_box", { slide: 2, text: "B", x: 35, y: 30, w: 30 }],
      ["add_box", { slide: 2, text: "C", x: 80, y: 60, w: 10 }],
    ]);
    const [a, b, c] = idsOf(html)[1].slice(1);
    /** Each box's left and top on slide 2, in percent, after the edit (or why it was refused). */
    const places = (to: string, which: unknown[] = [a, b, c], slide?: number) => {
      const out = edit(html, "align_boxes", { boxes: which, to, ...(slide ? { slide } : {}) });
      if (out.startsWith("REFUSED")) return out;
      return boxes(slides(out)[1]).map((open) => [/left: ([-\d.]+)%/.exec(open)![1], /top: ([-\d.]+)%/.exec(open)![1]].map(Number));
    };
    // (The boxes take 10 to 90 of the slide's width; their tops are at 20, 30 and 60.)
    expect(places("left")).toEqual([
      [10, 20],
      [10, 30],
      [10, 60],
    ]);
    expect(places("right")).toEqual([
      [70, 20],
      [60, 30],
      [80, 60],
    ]);
    expect(places("center")).toEqual([
      [40, 20],
      [35, 30],
      [45, 60],
    ]);
    expect(places("top")).toEqual([
      [10, 20],
      [35, 20],
      [80, 20],
    ]);
    // The same gap between them (10), and the same distance from top to top (20), in the room they took.
    expect(places("columns", [c, b, a])).toEqual([
      [10, 20],
      [40, 30],
      [80, 60],
    ]);
    expect(places("rows", [c, a, b])).toEqual([
      [10, 20],
      [35, 40],
      [80, 60],
    ]);
    // By number, on the slide that is named; two of the three leave the third where it is.
    expect(places("left", [2, 3], 2)).toEqual([
      [10, 20],
      [35, 30],
      [35, 60],
    ]);
    // A box's width, its words and its other styles are as they were.
    expect(edit(html, "align_boxes", { boxes: [a, b], to: "top" }).replace(/top: 30%/, "top: 20%")).toBe(
      html.replace(/top: 30%/, "top: 20%")
    );
    expect(places("left", [a])).toBe("REFUSED: boxes is two or more boxes of one slide: their numbers there, or their ids.");
    expect(places("left", [a, a])).toBe("REFUSED: Box 1 of slide 2 is named twice: each box one time.");
    expect(places("bottom")).toBe("REFUSED: Boxes line up to one of left, center, right, top, columns, rows.");
    expect(places("left", [1, 2])).toBe("REFUSED: A box by its number needs slide: the slide's number or its id.");
    expect(places("left", [1, 4], 2)).toBe("REFUSED: There's no box 4 on slide 2: it has boxes 1 to 3.");
    expect(places("left", [a, idsOf(html)[0][1]])).toBe(
      "REFUSED: align_boxes lines up the boxes of one slide: these are on slides 2 and 1."
    );
    expect(places("left", [a, "box-none"])).toBe(
      "REFUSED: No box has the id \"box-none\": the page's HTML has each box's id, or give the slide's and the box's numbers."
    );
    expect(places("columns", [a, c])).toBe("REFUSED: The boxes of slide 2 are lined up like that already.");
    // Boxes that overlap have no room for a gap: they are not piled up.
    expect(edit(html.replace("width: 20%", "width: 60%"), "align_boxes", { boxes: [a, b, c], to: "columns" })).toBe(
      "REFUSED: The boxes are wider together than the room they take on slide 2: set_box makes one narrower, or moves one out."
    );
    // A place that is not in percent is not one that this edit reads.
    const px = html.replace("left: 35%", "left: 120px");
    expect(edit(px, "align_boxes", { boxes: [a, b], to: "left" })).toBe(
      "REFUSED: Box 2 of slide 2 has no left and width in percent in its style: set_box gives it a place (x, y, w)."
    );
    expect(edit(px, "align_boxes", { boxes: [a, b], to: "top" })).not.toMatch(/^REFUSED/);
  });

  test("slides: add, duplicate, move, delete", () => {
    let html = edit(starter, "add_slide", { after: 1, title: "Plan <1>", text: "Fri\nSat" });
    expect(slides(html).length).toBe(2);
    expect(slides(html)[1]).toContain(
      `<div class="box heading" data-hint="Title" style="left: 6%; top: 10%; width: 88%"><h2>Plan &lt;1&gt;</h2></div>`
    );
    expect(slides(html)[1]).toContain(`<p>Fri</p><p>Sat</p>`);
    html = edit(html, "add_slide", { after: 0, layout: "blank" });
    expect(boxes(slides(html)[0])).toEqual([]);
    html = edit(html, "duplicate_slide", { slide: 3 });
    expect(slides(html).length).toBe(4);
    expect(slides(html)[3]).toBe(slides(html)[2]);
    html = edit(html, "move_slide", { slide: 1, to: 4 });
    expect(boxes(slides(html)[3])).toEqual([]);
    html = edit(html, "move_slide", { slide: 4, to: 2 });
    expect(boxes(slides(html)[1])).toEqual([]);
    html = edits(html, [
      ["delete_slide", { slide: 2 }],
      ["delete_slide", { slide: 3 }],
      ["delete_slide", { slide: 2 }],
    ]);
    expect(slides(html)).toEqual(slides(starter));
    expect(edit(html, "delete_slide", { slide: 1 })).toBe("REFUSED: A deck keeps at least one slide.");
    expect(edit(html, "move_slide", { slide: 1, to: 2 })).toMatch(/^REFUSED: There's no slide 2/);
  });

  test("a layout: a new slide has its boxes, and a slide that gets another keeps its words", () => {
    let html = edit(starter, "add_slide", { after: 1, layout: "two", title: "Plan", text: "Left" });
    expect(slides(html)[1]).toStartWith(`<section class="slide" data-layout="two">`);
    expect(boxes(slides(html)[1])).toEqual([
      `<div class="box heading" data-hint="Title" style="left: 6%; top: 10%; width: 88%">`,
      `<div class="box body" data-hint="Text" style="left: 6%; top: 30%; width: 42%">`,
      `<div class="box body" data-hint="Text" style="left: 52%; top: 30%; width: 42%">`,
    ]);
    const ids = idsOf(html)[1];
    // A quote: the heading and the first text go to its places, the empty column goes. The boxes are the same ones.
    html = edit(html, "set_layout", { slide: 2, layout: "quote" });
    expect(slides(html)[1]).toStartWith(`<section class="slide" data-layout="quote">`);
    expect(boxes(slides(html)[1])).toEqual([
      `<div class="box heading" data-hint="A quote" style="left: 12%; top: 24%; width: 76%">`,
      `<div class="box body" data-hint="Who said it" style="left: 12%; top: 66%; width: 76%">`,
    ]);
    expect(slides(html)[1]).toContain("<h2>Plan</h2>");
    expect(idsOf(html)[1]).toEqual(ids.slice(0, 3));
    // A statement: the heading is its title (its first line an h1), in the middle; the text has words, so it stays where it is.
    html = edit(html, "set_layout", { slide: 2, layout: "statement" });
    expect(slides(html)[1]).toContain(
      `<div class="box title" data-hint="One big idea" style="left: 8%; top: 34%; width: 84%; text-align: center"><h1>Plan</h1></div>`
    );
    expect(slides(html)[1]).toContain(`style="left: 12%; top: 66%; width: 76%"><p>Left</p></div>`);
    // Two columns again: the second column is a new box, the slide's last.
    html = edit(html, "set_layout", { slide: 2, layout: "two" });
    expect(boxes(slides(html)[1])).toEqual([
      `<div class="box heading" data-hint="Title" style="left: 6%; top: 10%; width: 88%">`,
      `<div class="box body" data-hint="Text" style="left: 6%; top: 30%; width: 42%">`,
      `<div class="box body" data-hint="Text" style="left: 52%; top: 30%; width: 42%">`,
    ]);
    // A heading under the slide's text takes the heading's place, and the text the text's.
    let low = edit(starter, "add_slide", { after: 1, layout: "blank" });
    low = edit(low, "add_box", { slide: 2, text: "Under" });
    low = edit(edit(low, "add_box", { slide: 2, role: "heading", text: "Over" }), "set_layout", { slide: 2, layout: "content" });
    expect(slides(low)[1]).toMatch(
      /top: 30%; width: 88%" data-hint="Text"><p>Under<\/p><\/div>\s*<div class="box heading" style="left: 6%; top: 10%; width: 88%" data-hint="Title"><h2>Over<\/h2>/
    );
    // The starter's empty subtitle has no place in a statement: it goes. A picture stays in any layout.
    expect(boxes(slides(edit(starter, "set_layout", { slide: 1, layout: "statement" }))[0])).toEqual([
      `<div class="box title" data-hint="One big idea" style="left: 8%; top: 34%; width: 84%; text-align: center">`,
    ]);
    const pic = edit(starter, "add_image", { slide: 1, file: { src: "images/a.png", width: 400, height: 300 } });
    expect(boxes(slides(edit(pic, "set_layout", { slide: 1, layout: "blank" }))[0])).toEqual([boxes(slides(pic)[0])[2]]);
    expect(edit(starter, "set_layout", { slide: 1, layout: "title" })).toBe("REFUSED: Slide 1 has that layout already.");
    // Words that the layout has no box for: refused, not left out.
    expect(edit(starter, "add_slide", { after: 1, layout: "blank", title: "Lost" })).toBe(
      "REFUSED: The layout blank has no box for a title: leave title out, then add_box."
    );
    expect(edit(starter, "add_slide", { after: 1, layout: "statement", title: "Kept", text: "Lost" })).toBe(
      "REFUSED: The layout statement has no box for text: leave text out, then add_box."
    );
    for (const [name, input] of [
      ["set_layout", { slide: 1, layout: "grid" }],
      ["add_slide", { after: 1, layout: "grid" }],
    ] as const)
      expect(edit(starter, name, input)).toBe(
        "REFUSED: A slide's layout is one of title, section, content, two, picture, quote, statement, blank."
      );
  });

  test("the menu's drawing of a layout escapes the page's colours; the deck's edits import nothing (the sandbox gives a page's module only the modules it names)", () => {
    const html = drawing("content", { getPropertyValue: () => '"><img src=x>' }, false);
    expect(html).toStartWith('<i class="lay content" style="--p:&quot;&gt;&lt;img src=x&gt;;');
    expect(html).not.toContain("<img");
    expect(readFileSync(join(DIR, "../shared/deck/api.js"), "utf8")).not.toMatch(/^\s*import\b/m);
  });

  test('a theme is the six properties of the page\'s <style id="theme">, which its other styles use', () => {
    expect(starter).toContain(themeStyle(THEMES.erga));
    for (const v of ["paper", "ink", "muted", "accent", "display", "text"]) expect(starter).toContain(`var(--${v})`);
    const html = edit(starter, "set_theme", { theme: "studio" });
    expect(html).toBe(starter.replace(themeStyle(THEMES.erga), themeStyle(THEMES.studio)));
    expect(html).toContain(".slide { --paper: #17181c; --ink: #f1f0ec; --muted: #9c9ca6; --accent: #f2b84b; --display:");
    expect(edit(html, "set_theme", { theme: "studio" })).toBe("REFUSED: The deck has the theme studio already.");
    expect(edit(html, "set_theme", { theme: "neon" })).toBe("REFUSED: A deck's theme is one of erga, paper, studio, blueprint, signal.");
    expect(edit(html.replace(' id="theme"', ""), "set_theme", { theme: "erga" })).toStartWith(
      `REFUSED: This deck's page has no <style id="theme">`
    );
  });

  test("boxes: add, place, style, duplicate, delete", () => {
    let html = edit(starter, "add_box", { slide: 1, text: "Notes & more", x: 10, y: 70, w: 30 });
    expect(boxes(slides(html)[0])[2]).toBe(`<div class="box body" style="left: 10%; top: 70%; width: 30%">`);
    expect(html).toContain("<p>Notes &amp; more</p>");
    html = edit(html, "set_box", { slide: 1, box: 1, x: 12.34, y: 10, w: 50, role: "heading", align: "left" });
    expect(boxes(slides(html)[0])[0]).toBe(
      `<div class="box heading" data-hint="Title" style="left: 12.3%; top: 10%; width: 50%; text-align: left">`
    );
    // Only what changes, and the rest of the style stays.
    html = edit(html, "set_box", { slide: 1, box: 2, align: "right" });
    expect(boxes(slides(html)[0])[1]).toContain(`style="left: 6%; top: 52%; width: 88%; text-align: right"`);
    expect(edit(html, "set_box", { slide: 1, box: 2, align: "right" })).toMatch(/^REFUSED: Box 2 of slide 1 is like that already/);
    html = edit(html, "duplicate_box", { slide: 1, box: 3 });
    expect(boxes(slides(html)[0])[3]).toBe(`<div class="box body" style="left: 13%; top: 75%; width: 30%">`);
    html = edits(html, [
      ["delete_box", { slide: 1, box: 4 }],
      ["delete_box", { slide: 1, box: 3 }],
    ]);
    expect(boxes(slides(html)[0]).length).toBe(2);
    expect(edit(html, "delete_box", { slide: 1, box: 3 })).toMatch(/^REFUSED: There's no box 3 on slide 1/);
    expect(edit(html, "set_box", { slide: 1, box: 1, x: "left" })).toMatch(/^REFUSED: x, y and w are numbers/);
    expect(edit(html, "nothing", {})).toBe(`REFUSED: The deck has no edit "nothing".`);
  });

  test("a title's first line is an h1 and a heading's an h2: the deck is named after its first title", () => {
    const html = edits(starter, [
      ["add_slide", { after: 1, layout: "title", title: "Trip", text: "Three days" }],
      ["add_box", { slide: 2, role: "heading", text: "Plan\nFri" }],
    ]);
    expect(slides(html)[1]).toContain(`text-align: center"><h1>Trip</h1></div>`);
    expect(slides(html)[1]).toContain(`<p>Three days</p>`);
    expect(slides(html)[1]).toContain(`<div class="box heading" style="left: 35%; top: 44%; width: 30%"><h2>Plan</h2><p>Fri</p></div>`);
    // A change of the text style changes the first line's element with it, and keeps its words.
    const title = edit(html, "set_box", { slide: 2, box: 3, role: "title" });
    expect(slides(title)[1]).toContain(`<div class="box title" style="left: 35%; top: 44%; width: 30%"><h1>Plan</h1><p>Fri</p></div>`);
    const body = edit(title, "set_box", { slide: 2, box: 1, role: "body" });
    expect(slides(body)[1]).toContain(
      `<div class="box body" data-hint="Title" style="left: 6%; top: 32%; width: 88%; text-align: center"><p>Trip</p></div>`
    );
    // (A list stays a list.)
    const list = html.replace("<p>Three days</p>", "<ul><li>Three days</li></ul>");
    expect(slides(edit(list, "set_box", { slide: 2, box: 2, role: "heading" }))[1]).toContain(
      `<div class="box heading" data-hint="Subtitle"`
    );
    expect(slides(edit(list, "set_box", { slide: 2, box: 2, role: "heading" }))[1]).toContain(`<ul><li>Three days</li></ul>`);
  });

  test("a box with no place given never covers one that is there; a place far off the slide comes back to its edge", () => {
    let html = edits(starter, [
      ["add_box", { slide: 1, text: "a" }],
      ["add_box", { slide: 1, text: "b" }],
      ["add_box", { slide: 1, text: "c" }],
    ]);
    expect(boxes(slides(html)[0]).slice(2)).toEqual([
      `<div class="box body" style="left: 35%; top: 44%; width: 30%">`,
      `<div class="box body" style="left: 37.5%; top: 48.5%; width: 30%">`,
      `<div class="box body" style="left: 40%; top: 53%; width: 30%">`,
    ]);
    html = edit(html, "set_box", { slide: 1, box: 3, x: -500, y: 9999 });
    expect(boxes(slides(html)[0])[2]).toBe(`<div class="box body" style="left: -26%; top: 96%; width: 30%">`);
    html = edit(html, "set_box", { slide: 1, box: 3, x: 500, y: -9999, w: 50 });
    expect(boxes(slides(html)[0])[2]).toBe(`<div class="box body" style="left: 96%; top: -50%; width: 50%">`);
    expect(edit(starter, "add_box", { slide: 1, x: -500, y: 500 })).toContain(`style="left: -26%; top: 96%; width: 30%"`);
  });

  test("an image is a box, and is found again with text boxes around it", () => {
    let html = edit(starter, "add_image", {
      slide: 1,
      file: { src: "images/a b.png", name: "A b.png", width: 800, height: 400 },
      x: 20,
      y: 60,
    });
    expect(boxes(slides(html)[0])[2]).toBe(
      `<img class="box" src="images/a b.png" width="800" height="400" alt="A b" style="left: 20%; top: 60%; width: 34%">`
    );
    // (Erga says which of several files dropped at once it is: each sits a little further down and right.)
    expect(edit(starter, "add_image", { slide: 1, file: { src: "images/b.png" }, x: 20, y: 60, index: 2 })).toContain(
      `style="left: 25%; top: 69%; width: 34%"`
    );
    html = edit(html, "add_box", { slide: 1, text: "After" });
    html = edit(html, "set_box", { slide: 1, box: 3, w: 20 });
    expect(boxes(slides(html)[0])[2]).toContain(`style="left: 20%; top: 60%; width: 20%"`);
    html = edit(html, "delete_box", { slide: 1, box: 3 });
    expect(boxes(slides(html)[0]).map((b) => b.slice(0, 4))).toEqual(["<div", "<div", "<div"]);
  });

  test("a slide and a box that an edit makes have an id of their own, and every edit takes the id in place of the number", () => {
    expect(idsOf(starter)).toEqual([["slide-1", "box-1", "box-2"]]);
    let html = edits(starter, [
      ["add_slide", { after: "slide-1", title: "Plan" }],
      ["duplicate_slide", { slide: "slide-1" }],
      ["add_box", { slide: "slide-1", text: "Note" }],
      ["duplicate_box", { box: "box-2" }],
      ["add_image", { slide: "slide-1", file: { src: "images/a.png" } }],
    ]);
    const ids = idsOf(html);
    expect(ids.map((s) => s.length)).toEqual([6, 3, 3]);
    expect(new Set(ids.flat()).size).toBe(12);
    expect(ids.flat().every((id) => /^(slide|box)-[a-z0-9]+$/.test(id))).toBe(true);
    // A new id is never one that the page has. (This page has the id that its own text gives a new slide first: the
    // number in its comment was found by a search.)
    const taken = `<!doctype html>\n<html>\n<body>\n<section class="slide" id="slide-a1b2">\n</section>\n</body>\n</html>\n<!--4444265-->`;
    expect(idsOf(edit(taken, "add_slide", { after: 1, layout: "blank" }))).toEqual([["slide-a1b2"], ["slide-f30d"]]);
    // The id is the same box after the slides move; its number is not.
    const [copy, note] = [ids[1][0], ids[0][3]];
    html = edits(html, [
      ["move_slide", { slide: "slide-1", to: 3 }],
      ["set_box", { box: note, w: 40 }],
      ["delete_slide", { slide: copy }],
      ["delete_box", { box: "box-1" }],
    ]);
    expect(idsOf(html)).toEqual([ids[2], ids[0].slice(0, 1).concat(ids[0].slice(2))]);
    expect(boxes(slides(html)[1])[1]).toContain("width: 40%");
    expect(edit(html, "set_box", { box: "box-9", w: 40 })).toBe(
      `REFUSED: No box has the id "box-9": the page's HTML has each box's id, or give the slide's and the box's numbers.`
    );
    expect(edit(html, "delete_slide", { slide: "nine" })).toBe(
      `REFUSED: No slide has the id "nine": the page's HTML has each slide's id, or give its number (1 to 2).`
    );
    // An id written twice names no one box.
    expect(edit(html.replace(note, "box-2"), "delete_box", { box: "box-2" })).toMatch(
      /^REFUSED: 2 boxes have the id "box-2": give the slide's and the box's numbers/
    );
  });

  test("a box's tone and fill are the theme's colours in its style; ink and none take them away; a picture takes a fill and no tone", () => {
    const style = (html: string, k: number) => /style="([^"]*)"/.exec(boxes(slides(html)[0]!)[k]!)![1];
    let html = edit(starter, "set_box", { slide: 1, box: 2, tone: "muted" });
    expect(style(html, 1)).toBe("left: 6%; top: 52%; width: 88%; text-align: center; color: var(--muted)");
    // A fill: its background, with round corners and room around the text. The tone stays, and may change with it.
    html = edit(html, "set_box", { slide: 1, box: 2, fill: "accent", tone: "paper" });
    expect(style(html, 1)).toBe(
      "left: 6%; top: 52%; width: 88%; text-align: center; color: var(--paper); background: var(--accent); border-radius: 1.2cqw; padding: 1.6cqw 2cqw"
    );
    html = edit(html, "set_box", { slide: 1, box: 2, fill: "tint" });
    expect(style(html, 1)).toContain("color: var(--paper); background: color-mix(in srgb, var(--accent) 12%, var(--paper)); border-radius");
    // none and ink: the slide's own again, with nothing left in the style.
    html = edit(html, "set_box", { slide: 1, box: 2, fill: "none", tone: "ink", x: 8 });
    expect(style(html, 1)).toBe("left: 8%; top: 52%; width: 88%; text-align: center");
    expect(edit(html, "set_box", { slide: 1, box: 2, tone: "red" })).toBe("REFUSED: A box's tone is one of ink, muted, accent, paper.");
    expect(edit(html, "set_box", { slide: 1, box: 2, fill: "#f00" })).toBe("REFUSED: A box's fill is one of none, tint, accent, ink.");
    html = edit(html, "add_image", { slide: 1, file: { src: "images/a.png" } });
    expect(edit(html, "set_box", { slide: 1, box: 3, tone: "accent" })).toMatch(/^REFUSED: Box 3 of slide 1 is a picture/);
    expect(style(edit(html, "set_box", { slide: 1, box: 3, fill: "ink" }), 2)).toContain("background: var(--ink); border-radius: 1.2cqw");
  });

  test("a whole box or a whole slide from its HTML, as a paste gives it: new ids; the box at its place, or beside the box that is there", () => {
    const box = `<div class="box body" id="box-old1" style="left: 6%; top: 52%; width: 40%; color: red"><p>Copy <b>me</b></p></div>`;
    // (The starter's second box is at 6, 52: the copy goes a little lower and to the right.)
    let html = edit(starter, "add_box", { slide: 1, html: box });
    expect(html).toMatch(
      /<div class="box body" id="box-(?!old1)\w{4}" style="left: 8\.5%; top: 56\.5%; width: 40%; color: red"><p>Copy <b>me<\/b><\/p><\/div>\s*<\/section>/
    );
    // Where no box is, it keeps its place; and it goes to a place that is given, a box there or not.
    html = edit(html, "add_box", { slide: 1, html: box.replace("top: 52%", "top: 70%") });
    expect(boxes(slides(html)[0]!).at(-1)).toContain(`style="left: 6%; top: 70%; width: 40%; color: red"`);
    html = edit(html, "add_box", { slide: 1, html: box, x: 6, y: 52 });
    expect(boxes(slides(html)[0]!).at(-1)).toContain(`style="left: 6%; top: 52%; width: 40%; color: red"`);
    // (A strip of it stays on the slide, by its own width.)
    html = edit(html, "add_box", { slide: 1, html: box, x: -30, y: 10 });
    expect(boxes(slides(html)[0]!).at(-1)).toContain(`style="left: -30%; top: 10%; width: 40%; color: red"`);
    expect(boxes(slides(edit(html, "add_box", { slide: 1, html: box, x: -60 }))[0]!).at(-1)).toContain(`style="left: -36%; top: 52%`);
    // A box with no place in its style gets one, as a new text box does: the middle, 30 wide.
    expect(
      boxes(slides(edit(starter, "add_box", { slide: 1, html: `<div class="box body" style="color: red"><p>Bare</p></div>` }))[0]!).at(-1)
    ).toContain(`style="color: red; left: 35%; top: 44%; width: 30%"`);
    // A picture is a box as the others are.
    const pic = `<img class="box" id="box-old3" src="images/a.png" alt="" style="left: 10%; top: 10%; width: 30%">`;
    expect(edit(starter, "add_box", { slide: 1, html: pic })).toMatch(
      /<img class="box" id="box-(?!old3)\w{4}" src="images\/a\.png" alt="" style="left: 10%; top: 10%; width: 30%">\s*<\/section>/
    );
    const no = /^REFUSED: html is the whole box and nothing else, one element with class box/;
    expect(edit(starter, "add_box", { slide: 1, html: "<p>Words</p>" })).toMatch(no);
    expect(edit(starter, "add_box", { slide: 1, html: box + box })).toMatch(no);
    expect(edit(starter, "add_box", { slide: 1, html: "Words " + box })).toMatch(no);
    expect(edit(starter, "add_box", { slide: 1, html: box, text: "More" })).toMatch(no);

    const slide = `<section class="slide" data-layout="title" id="slide-old1">\n  <style>.x { color: red }</style>\n  <div class="box title" id="box-old2" style="left: 6%; top: 30%; width: 88%"><h1>Thanks</h1></div>\n</section>`;
    html = edit(starter, "add_slide", { after: 1, html: slide });
    expect(slides(html).length).toBe(slides(starter).length + 1);
    expect(html).toMatch(
      /<\/section>\s*<section class="slide" data-layout="title" id="slide-(?!old1)\w{4}">\n {2}<style>.x \{ color: red \}<\/style>\n {2}<div class="box title" id="box-(?!old2)\w{4}" style="left: 6%; top: 30%; width: 88%"><h1>Thanks<\/h1><\/div>\n<\/section>\s*<\/body>/
    );
    const none = /^REFUSED: html is the whole slide and nothing else/;
    expect(edit(starter, "add_slide", { after: 1, html: box })).toMatch(none);
    expect(edit(starter, "add_slide", { after: 1, html: slide + slide })).toMatch(none);
    expect(edit(starter, "add_slide", { after: 1, html: slide, title: "Why" })).toMatch(none);
    expect(edit(starter, "add_slide", { after: 9, html: slide })).toMatch(/^REFUSED: after is a slide's number/);
  });

  test("a paste is the deck's copy while the clipboard has the copy's words, with a browser's own ends of lines, or none", () => {
    expect(sameWords("Launch plan\r\n\r\nFor the team", "Launch plan\n\nFor the team")).toBe(true);
    expect(sameWords("", "Launch plan")).toBe(true);
  });

  test("an edit refuses what it would pass over: a key it does not take, and a text style for a picture", () => {
    expect(edit(starter, "set_box", { slide: 1, box: 1, h: 20 })).toBe(
      "REFUSED: set_box takes slide, box, x, y, w, role, align, size, tone, fill: not h. A box's height fits its content."
    );
    const html = edit(starter, "add_image", { slide: 1, file: { src: "images/a.png" } });
    expect(edit(html, "set_box", { slide: 1, box: 3, role: "title" })).toBe(
      "REFUSED: Box 3 of slide 1 is a picture (<img>): it has no text to style. set_box moves it (x, y), sets its width (w) and its fill."
    );
    expect(edit(html, "set_box", { slide: 1, box: 3, x: 10 })).toContain(`style="left: 10%;`);
  });

  test("a <style> in a slide counts as the page counts it, and is no box; a tag left open ends where a browser ends it", () => {
    const html = starter.replace(/(<section class="slide"[^>]*>)/, "$1\n  <style>.slide { color: red }</style>");
    // (Box 2 was the box after the one meant, and box 1 the style: Fable's review.)
    expect(boxes(slides(edit(html, "set_box", { slide: 1, box: 2, w: 50 }))[0])[0]).toContain("width: 50%");
    expect(edit(html, "delete_box", { slide: 1, box: 1 })).toBe("REFUSED: Element 1 of slide 1 is a <style>, not a box.");
    expect(edit(html, "delete_box", { slide: 1, box: 3 })).not.toContain("Subtitle");
    const open = starter.replace("<h1></h1>", "<p>One<p>Two");
    const next = edit(open, "add_slide", { after: 1 });
    expect(slides(next).length).toBe(2);
    expect(boxes(slides(edit(next, "set_box", { slide: 2, box: 2, w: 50 }))[1])[1]).toContain("width: 50%");
  });

  test("a box's text gets a size of its own, and its style's size again; its end goes to a copy of its slide", () => {
    let html = edit(starter, "set_box", { box: "box-2", size: 2.256 });
    expect(boxes(slides(html)[0])[1]).toContain("text-align: center; font-size: 2.26cqw");
    html = edit(html, "set_box", { box: "box-2", size: 0 });
    expect(slides(html)).toEqual(slides(starter));
    expect(edit(html, "set_box", { box: "box-2", size: "big" })).toBe("REFUSED: size is a number: hundredths of the slide's width.");
    // The lines after the first two go to a copy of the slide, after it: a paragraph, and a numbered list that counts on.
    const full = starter.replace("<p></p>", "<p>One</p>\n<ol><li>Two</li><li>Three</li><li>Four</li></ol><p>Five</p>");
    html = edit(full, "split_box", { slide: 1, box: 2, keep: 3 });
    expect(slides(html).map((s) => s.replace(/^[^]*Subtitle"[^>]*>|<\/div>\s*<\/section>$/g, "").replace(/\n\s*/g, "\n"))).toEqual([
      "<p>One</p>\n<ol><li>Two</li><li>Three</li></ol>",
      `<ol start="3"><li>Four</li></ol><p>Five</p>`,
    ]);
    expect(new Set(idsOf(html).flat()).size).toBe(6);
    expect(slides(edit(full, "split_box", { box: "box-2", keep: 1 }))[1]).toContain(
      `<ol><li>Two</li><li>Three</li><li>Four</li></ol><p>Five</p>`
    );
    expect(edit(full, "split_box", { slide: 1, box: 2, keep: 5 })).toBe("REFUSED: keep is how many of its 5 lines stay: 1 to 4.");
    // (A <style> in the box is no line of it.)
    expect(edit(full.replace("<p>One</p>", "<style>p {}</style><p>One</p>"), "split_box", { slide: 1, box: 2, keep: 5 })).toBe(
      "REFUSED: keep is how many of its 5 lines stay: 1 to 4."
    );
    expect(edit(full, "split_box", { slide: 1, box: 1, keep: 1 })).toBe(
      "REFUSED: Box 1 of slide 1 has one line: there is nothing to split."
    );
  });

  test("comments and what is outside the slides don't count", () => {
    const html = starter
      .replace("</section>", `  <!-- <div class="box"></div> -->\n</section>`)
      .replace("<body>", `<body>\n<!-- <section class="slide"></section> -->`);
    const next = edit(html, "add_box", { slide: 1, text: "x" });
    expect(boxes(slides(next)[1]).length).toBe(4);
    expect(edit(next, "delete_box", { slide: 1, box: 4 })).toMatch(/^REFUSED: There's no box 4/);
    expect(edit(html, "delete_slide", { slide: 2 })).toMatch(/^REFUSED: There's no slide 2/);
  });
  test("the <body> tag is found past the words <body> in a comment or a style", () => {
    const html = starter.replace("<style>", "<!-- the slides are in <body> -->\n<style>\n  /* each slide is a section in <body> */");
    expect(slides(edit(html, "add_slide", { after: 1 })).length).toBe(2);
  });

  test("a box lines up left by its own style, whatever the page's rules say", () => {
    const html = edit(starter, "set_box", { slide: 1, box: 1, align: "left" });
    expect(boxes(slides(html)[0])[0]).toContain("text-align: left");
    expect(edit(html, "set_box", { slide: 1, box: 1, align: "left" })).toMatch(/^REFUSED: Box 1 of slide 1 is like that already/);
  });

  test("a tall image keeps the width it is given, and a narrow default", () => {
    const tall = { src: "images/t.png", name: "t.png", width: 100, height: 1200 };
    expect(edit(starter, "add_image", { slide: 1, file: tall, w: 2.8 })).toContain("width: 2.8%");
    expect(edit(starter, "add_image", { slide: 1, file: tall })).toContain("width: 2.8%");
    expect(edit(starter, "add_image", { slide: 1, file: { ...tall, width: 10, height: 12000 } })).toContain("width: 2%");
  });
});

describe("a box of a slide under a hand", () => {
  const MARGIN = { x: 6, y: 10 };
  const other = { x: 60, y: 50, w: 20, h: 10 };
  const lines = snapLines(MARGIN, [other]);
  const box = { x: 10, y: 20, w: 30, h: 10 };

  test("a move falls into line with the margins, the slide's middle and the other boxes; a held key lets it go free", () => {
    // Its left edge to the left margin, its top to the top margin.
    expect(moveBox(box, -3.5, -9.2, lines, 16 / 9)).toEqual({ x: 6, y: 10, guides: { v: 6, h: 10 } });
    // Its middle to the slide's middle; its top to the other box's top.
    expect(moveBox(box, 24.6, 29, lines, 16 / 9)).toEqual({ x: 35, y: 50, guides: { v: 50, h: 50 } });
    // Its right edge to the other box's left edge.
    expect(moveBox(box, 19.5, 5, lines, 16 / 9)).toEqual({ x: 30, y: 25, guides: { v: 60, h: null } });
    expect(moveBox(box, -3.5, -9.2, lines, 16 / 9, true)).toEqual({ x: 6.5, y: 10.8, guides: { v: null, h: null } });
    // Too far from each line: where the hand put it.
    expect(moveBox(box, 3, 4, lines, 16 / 9)).toEqual({ x: 13, y: 24, guides: { v: null, h: null } });
  });

  test("a box never leaves the slide whole: a strip of it stays in reach", () => {
    expect(moveBox(box, -500, -500, lines, 16 / 9)).toMatchObject({ x: -26, y: -6 });
    expect(moveBox(box, 500, 500, lines, 16 / 9)).toMatchObject({ x: 96, y: 96 });
  });

  test("a width from one side: the other side stays; it goes to a line, to the narrowest, and to the slide's width", () => {
    expect(resizeBox(box, "e", 19.4, lines)).toEqual({ x: 10, w: 50, guides: { v: 60, h: null } });
    expect(resizeBox(box, "e", 54.5, lines)).toEqual({ x: 10, w: 84, guides: { v: 94, h: null } });
    expect(resizeBox(box, "e", -100, lines)).toEqual({ x: 10, w: 8, guides: { v: null, h: null } });
    expect(resizeBox(box, "e", 500, lines)).toEqual({ x: 10, w: 100, guides: { v: null, h: null } });
    expect(resizeBox(box, "w", -4.4, lines)).toEqual({ x: 6, w: 34, guides: { v: 6, h: null } });
    expect(resizeBox(box, "w", 100, lines)).toEqual({ x: 32, w: 8, guides: { v: null, h: null } });
    expect(resizeBox(box, "w", -500, lines)).toEqual({ x: -60, w: 100, guides: { v: null, h: null } });
    // A picture that is narrower than the narrowest already may stay so.
    expect(resizeBox({ ...box, w: 3 }, "e", -10, lines)).toMatchObject({ w: 3 });
    expect(resizeBox(box, "e", 19.4, lines, true)).toEqual({ x: 10, w: 49.4, guides: { v: null, h: null } });
  });

  test("a new box goes in the middle at the first free height, else a little lower and to the right; a box over the edge says so", () => {
    expect(freeSpot(30, [])).toEqual({ x: 35, y: 44 });
    expect(
      freeSpot(30, [
        { x: 6, y: 32, w: 88, h: 14 },
        { x: 6, y: 52, w: 88, h: 12 },
      ])
    ).toEqual({ x: 35, y: 74 });
    const full = [44, 62, 74, 20, 84].map((y) => ({ x: 35, y, w: 30, h: 8 }));
    expect(freeSpot(30, full)).toEqual({ x: 37.5, y: 48.5 });
    expect([isOver(box), isOver({ ...box, x: 71 }), isOver({ ...box, y: -1 }), isOver({ ...box, x: 70.2 })]).toEqual([
      false,
      true,
      true,
      false,
    ]);
  });

  test("text too long for its place: it is over the bottom alone; Fit finds the largest size that fits, down to six tenths", () => {
    expect([isLong({ x: 6, y: 30, w: 88, h: 80 }), isLong({ x: 6, y: 30, w: 98, h: 80 }), isLong({ x: 6, y: 30, w: 88, h: 60 })]).toEqual([
      true,
      false,
      false,
    ]);
    // (A box whose height is 20 times its text's size: it fits in 50 at 2.5 and under.)
    expect(fitSize(2.8, (s: number) => s * 20 <= 50)).toBe(2.49);
    expect(fitSize(2.8, (s: number) => s * 20 <= 30)).toBeNull();
    expect(fitSize(2.8, () => true)).toBe(2.79);
  });

  test("a box's lines, for Split and for an agent's question: each paragraph, each item of a list, no style or script", () => {
    const el = (tagName: string, ...children: object[]) => ({ tagName, children });
    const box = el("DIV", el("H2"), el("STYLE"), el("UL", el("LI"), el("LI")), el("P"), el("OL", el("LI")), el("SCRIPT"));
    expect(linesOf(box).map((l: { tagName: string }) => l.tagName)).toEqual(["H2", "LI", "LI", "P", "LI"]);
  });

  test("the boxes under a box that grows keep their distance from it, and come back as it shrinks, never above where they were", () => {
    const title = { x: 6, y: 32, w: 88, h: 14 },
      others = [
        { x: 6, y: 52, w: 88, h: 8 },
        { x: 6, y: 10, w: 88, h: 8 },
        { x: 96, y: 70, w: 3, h: 8 },
        { x: 40, y: 80, w: 30, h: 8 },
      ];
    const below = under(title, others);
    expect(below).toEqual([
      { i: 0, home: 52, gap: 6 },
      { i: 3, home: 80, gap: 34 },
    ]);
    // A second line (the title ends at 60): both go down by it. One line again: back. Empty: no higher than they were.
    expect(below.map((b: object) => flowTop(60, b))).toEqual([66, 94]);
    expect(below.map((b: object) => flowTop(46, b))).toEqual([52, 80]);
    expect(below.map((b: object) => flowTop(40, b))).toEqual([52, 80]);
  });

  test("a phone's zoomed slide follows the caret: as far as it needs while a person types, to the middle after a tap", () => {
    const geo = { w: 390, h: 219 };
    const zoom = { s: 1.5, x: -20, y: 0 };
    // The caret is in sight: nothing moves.
    panTo(zoom, geo, { x: 150, top: 40, bottom: 60 });
    expect(zoom).toEqual({ s: 1.5, x: -20, y: 0 });
    // Typed past the right edge: just far enough to show it.
    panTo(zoom, geo, { x: 262, top: 40, bottom: 60 });
    expect(zoom.x).toBeCloseTo(-31);
    // A tap in the outer quarter: the caret goes to the middle of the width, and the slide still covers its window.
    panTo(zoom, geo, { x: 255, top: 40, bottom: 60 }, true);
    expect(zoom.x).toBeCloseTo(-187.5);
    panTo(zoom, geo, { x: 389, top: 40, bottom: 160 }, true);
    expect([Math.round(zoom.x), Math.round(zoom.y)]).toEqual([-195, -31]);
  });

  test("a person's zoom of the slide keeps the point under the fingers, moves with them, and the slide covers its window from 1 to 8 times", () => {
    const geo = { w: 400, h: 225 },
      whole = { s: 1, x: 0, y: 0 };
    // Twice closer around a point: the point stays where it is.
    const at = { x: 300, y: 100 },
      two = zoomed(whole, geo, 2, at);
    expect(two).toEqual({ s: 2, x: -300, y: -100 });
    expect([(at.x - two.x) / two.s, (at.y - two.y) / two.s]).toEqual([300, 100]);
    // Moved: as far as asked, and no further than the slide's edge.
    expect(zoomed(two, geo, 1, at, 50, -20)).toEqual({ s: 2, x: -250, y: -120 });
    expect(zoomed(two, geo, 1, at, 900, -900)).toEqual({ s: 2, x: 0, y: -225 });
    // Never past 8 times, never smaller than its window; 0 is the whole slide again.
    expect(zoomed(two, geo, 100, { x: 0, y: 0 }).s).toBe(8);
    expect(zoomed(two, geo, 0.1, at)).toEqual(whole);
    expect(zoomed(two, geo, 0, at)).toEqual(whole);
  });

  test("a small slide dragged in the list lands at the nearest place, and the ones it passes ease aside to their neighbour's place", () => {
    // A desktop's column.
    const col = [50, 150, 250, 350].map((y) => ({ x: 90, y }));
    const ys = (r: { to: number; shifts: { x: number; y: number }[] }) => [r.to, r.shifts.map((p) => p.y)];
    expect(ys(sortAt(col, 0, 0, 40))).toEqual([0, [0, 0, 0, 0]]);
    expect(ys(sortAt(col, 0, 0, 210))).toEqual([2, [0, -100, -100, 0]]);
    expect(ys(sortAt(col, 0, 0, 900))).toEqual([3, [0, -100, -100, -100]]);
    expect(ys(sortAt(col, 2, 0, -120))).toEqual([1, [0, 100, 0, 0]]);
    expect(ys(sortAt(col, 3, 0, -900))).toEqual([0, [100, 100, 100, 0]]);
    // A phone's list, two wide: the first one dragged to the second row's right place; each one it passes goes to the place before it.
    const grid = [
      { x: 90, y: 50 },
      { x: 280, y: 50 },
      { x: 90, y: 160 },
      { x: 280, y: 160 },
    ];
    expect(sortAt(grid, 0, 180, 100)).toEqual({
      to: 3,
      shifts: [
        { x: 0, y: 0 },
        { x: -190, y: 0 },
        { x: 190, y: -110 },
        { x: -190, y: 0 },
      ],
    });
  });

  test("the slide's place in the window: beside the list on a desktop, over a row of tools on a phone, between the list and a column of tools on a phone on its side", () => {
    expect(slidePlace(1280, 800, 58)).toEqual({ phone: false, side: false, film: 188, rows: 1, x: 196, y: 100, w: 1056, h: 594 });
    // (A small window has a narrower list.)
    expect(slidePlace(800, 600, 8)).toMatchObject({ phone: false, side: false, film: 152 });
    expect(slidePlace(390, 844, 8)).toMatchObject({ phone: true, side: false, film: 0, x: 0, y: 8, w: 390 });
    // (Upright with the keyboard up, the window is lower than wide: the layout stays.)
    expect(slidePlace(390, 300, 8)).toMatchObject({ phone: true, side: false, y: 8 });
    // On its side: the slide takes the height (here the width between the list and one column of tools ends it first).
    expect(slidePlace(844, 390, 8)).toMatchObject({ phone: true, side: true, film: 132, rows: 8, x: 136, w: 646 });
    // A lower window: five tools high, so a second column, and the slide as high as the window lets it.
    const low = slidePlace(844, 250, 8);
    expect(low).toMatchObject({ phone: true, side: true, rows: 5, y: 12, h: 230 });
    expect(low.x + low.w).toBeLessThanOrEqual(844 - 2 * 44 - 18);
    // A phone, typing, with Erga's own bar and the keyboard over the window's last 387 px: the slide is as wide as
    // the window where the room over the bar lets it, else as high as that room; no tool of the deck is beside it.
    expect(slidePlace(390, 700, 8, 387)).toMatchObject({ phone: true, x: 0, y: 8, w: 390 });
    const tight = slidePlace(390, 500, 8, 387);
    expect(tight.h).toBe(97);
    expect(tight.y + tight.h).toBeLessThanOrEqual(500 - 387 - 8);
    const typing = slidePlace(844, 390, 8, 250);
    expect(typing).toMatchObject({ phone: true, side: true, y: 12, h: 120 });
    expect(typing.x + typing.w / 2).toBe((136 + 836) / 2);
    // (A desktop has no such bar.)
    expect(slidePlace(1280, 800, 58, 300)).toEqual(slidePlace(1280, 800, 58));
  });
});
