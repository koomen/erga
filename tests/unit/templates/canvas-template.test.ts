// The canvas template (templates/canvas): its own edits (api.js) through Erga's planner, as the editor's calls and
// an agent's call_edit make them; and the shared geometry its editor moves boxes with (templates/shared/place.js).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { applyChanges, changesOf } from "../../../contracts/page/ops";

const ROOT = join(import.meta.dir, "../../..");
type Api = { edits: { name: string }[]; apply(html: string, edit: string, input: unknown): unknown };
const api: Api = (await import(`${ROOT}/templates/canvas/api.js`)).default;
const START = readFileSync(join(ROOT, "templates/canvas/index.html"), "utf8");

/** A canvas document: `run` makes an edit on it (the new body, or what refused it). */
function canvas() {
  let html = START;
  return {
    run(edit: string, input: unknown): string {
      const r = changesOf(html, edit, api.apply(html, edit, input));
      if ("refused" in r) return `REFUSED: ${r.refused}`;
      html = applyChanges(html, r.changes);
      return html.slice(html.indexOf("<body>"));
    },
  };
}

describe("the canvas template's edits", () => {
  test("the starter is an empty canvas that links Erga's shared parts by /erga/, and nothing from another host", () => {
    expect(START).toContain('<div class="canvas"></div>');
    expect(START).toContain('<link rel="stylesheet" href="/erga/erga.css">');
    expect(START).toContain('<script type="module" src="/erga/canvas/canvas.js"></script>');
    expect(START).not.toMatch(/https?:\/\//);
    expect(api.edits.map((e) => e.name)).toEqual(["add", "change", "delete", "add_image"]);
  });

  test("add: boxes, an arrow between them, a text and an image, each on a line of its own with an id", () => {
    const c = canvas();
    expect(
      c.run("add", {
        things: [
          { kind: "box", x: 40, y: 40, text: "API" },
          { kind: "box", x: 280, y: 40, text: "Worker" },
          { kind: "arrow", from: "b1", to: "b2", text: "jobs" },
        ],
      })
    ).toContain(
      `<div class="canvas">\n  <div class="box" id="b1" style="left: 40px; top: 40px; width: 150px; height: 64px"><p>API</p></div>\n  <div class="box" id="b2" style="left: 280px; top: 40px; width: 150px; height: 64px"><p>Worker</p></div>\n  <p class="arrow" id="a1" data-from="b1" data-to="b2">jobs</p>\n</div>`
    );
    expect(
      c.run("add", {
        things: [
          { kind: "text", x: 40, y: 160, text: "Two\nlines & <b>" },
          { kind: "image", x: 40, y: 220, src: "images/a b.png", alt: 'the "photo"' },
        ],
      })
    ).toContain(
      `<p class="text" id="t1" style="left: 40px; top: 160px">Two<br>lines &amp; &lt;b&gt;</p>\n  <img id="i1" src="images/a b.png" alt="the &quot;photo&quot;" style="left: 40px; top: 220px; width: 320px">\n</div>`
    );
    // An id that is taken gets another, and the arrows of the same call follow it. A thing as HTML goes where it says.
    expect(
      c.run("add", {
        things: [
          { kind: "box", id: "b1", x: 600, y: 40 },
          { kind: "arrow", from: "b2", to: "b1" },
        ],
      })
    ).toMatch(/<div class="box" id="b3" style="left: 600px[^\n]*\n {2}<p class="arrow" id="a2" data-from="b2" data-to="b3"><\/p>/);
    expect(c.run("add", { things: [{ html: '<p class="text" id="t9" style="left: 1px; top: 2px">under</p>', before: "b1" }] })).toContain(
      `class="canvas">\n  <p class="text" id="t9" style="left: 1px; top: 2px">under</p>\n  <div class="box" id="b1"`
    );
  });

  test("change: place, size, text, class and an arrow's ends; a style's other parts stay", () => {
    const c = canvas();
    c.run("add", {
      things: [
        { kind: "box", x: 40, y: 40, text: "API" },
        { kind: "box", x: 280, y: 40, text: "Worker" },
        { kind: "arrow", from: "b1", to: "b2", text: "jobs" },
      ],
    });
    const out = c.run("change", {
      things: [
        { id: "b1", x: 60, y: 80, class: "store wide" },
        { id: "b2", width: 200, height: 90, text: "Worker 2" },
        { id: "a1", text: "", to: "500,300", class: "dashed" },
      ],
    });
    expect(out).toContain(`<div class="box store wide" id="b1" style="left: 60px; top: 80px; width: 150px; height: 64px"><p>API</p>`);
    expect(out).toContain(`id="b2" style="left: 280px; top: 40px; width: 200px; height: 90px"><p>Worker 2</p>`);
    expect(out).toContain(`<p class="arrow dashed" id="a1" data-from="b1" data-to="500,300"></p>`);
    expect(c.run("change", { things: [{ id: "b1", class: "" }] })).toContain(`<div class="box" id="b1"`);
  });

  test("delete takes a thing and the arrows that join it; the last one leaves the canvas empty", () => {
    const c = canvas();
    c.run("add", {
      things: [
        { kind: "box", x: 40, y: 40 },
        { kind: "box", x: 280, y: 40 },
        { kind: "arrow", from: "b1", to: "b2" },
      ],
    });
    const out = c.run("delete", { ids: ["b2"] });
    expect(out).toContain('id="b1"');
    expect(out).not.toMatch(/id="b2"|data-to="b2"/);
    expect(c.run("delete", { ids: ["b1"] })).toMatch(/<div class="canvas">\s*<\/div>/);
  });

  test("add_image: a dropped image at a point, or around a middle at its own size; several step down and right", () => {
    const c = canvas();
    const file = { src: "images/p.png", name: "p.png", width: 640, height: 480 };
    expect(c.run("add_image", { x: 400, y: 220, width: 100, index: 1, file })).toContain(
      `<img id="i1" src="images/p.png" alt="p" width="640" height="480" style="left: 424px; top: 244px; width: 100px">`
    );
    expect(
      c.run("add_image", { cx: 500, cy: 400, max: 320, file: { src: "images/big.png", name: "big.png", width: 1200, height: 800 } })
    ).toContain(`<img id="i2" src="images/big.png" alt="big" width="1200" height="800" style="left: 340px; top: 293px; width: 320px">`);
    // (An image with no size of its own: 3 to 2.)
    expect(c.run("add_image", { cx: 500, cy: 400, file: { src: "images/s.svg", name: "s.svg", width: 0, height: 0 } })).toContain(
      `<img id="i3" src="images/s.svg" alt="s" style="left: 340px; top: 293px; width: 320px">`
    );
  });

  test("what an edit refuses, in words; and it leaves its input as it is", () => {
    const c = canvas();
    c.run("add", {
      things: [
        { kind: "box", x: 1, y: 2 },
        { kind: "box", x: 300, y: 2 },
        { kind: "arrow", from: "b1", to: "b2" },
        { kind: "image", x: 1, y: 200, src: "a.png" },
      ],
    });
    expect(c.run("nothing", {})).toBe('REFUSED: The canvas has no edit "nothing": it has add, change, delete and add_image.');
    expect(c.run("change", { things: [{ id: "nope", x: 1 }] })).toContain('The canvas has no thing "nope"');
    expect(c.run("change", { things: [{ id: "i1", text: "x" }] })).toContain("Only a box, a text or an arrow has text");
    expect(c.run("change", { things: [{ id: "a1", from: "b2", to: "b2" }] })).toContain("An arrow joins two different things");
    // An arrow joins things, never an arrow: not one of the page, nor one of the same call.
    expect(c.run("add", { things: [{ kind: "arrow", from: "b1", to: "zz" }] })).toContain("the canvas has no thing");
    expect(c.run("add", { things: [{ kind: "arrow", from: "a1", to: "b2" }] })).toContain("the canvas has no thing");
    expect(
      c.run("add", {
        things: [
          { kind: "arrow", id: "a1", from: "b1", to: "b2" },
          { kind: "arrow", from: "b1", to: "a1" },
        ],
      })
    ).toContain("the canvas has no thing");
    expect(c.run("add", { things: [{ html: '<p title="a > b" class="text" id="b2" style="left: 1px; top: 2px">x</p>' }] })).toContain(
      'The page has a thing with the id "b2" already'
    );
    const input = { things: [{ kind: "box", id: "b1", x: 1, y: 1 }], name: {} };
    api.apply(START, "add", input);
    expect(input).toEqual({ things: [{ kind: "box", id: "b1", x: 1, y: 1 }], name: {} });
  });
});

describe("place.js: a box falls into line with the others", () => {
  type Box = { x: number; y: number; w: number; h: number };
  type Out = { rect: Box; guides: object[] };
  type Place = {
    bounds(r: Box[]): Box | null;
    away(pts: number[][], p: { x: number; y: number }): number;
    snapMove(
      others: Box[],
      from: Box,
      dx: number,
      dy: number,
      reach: number | { x: number; y: number }
    ): { dx: number; dy: number; guides: object[] };
    stretch(others: Box[], fixed: { x: number; y: number }, to: { x: number; y: number }, o?: object): Out;
    resize(others: Box[], from: Box, handle: string, dx: number, dy: number, o?: object): Out;
    handlePoints(r: Box, handles?: string[]): { handle: string; x: number; y: number }[];
  };
  const other = { x: 300, y: 100, w: 100, h: 60 };
  const box = { x: 100, y: 100, w: 100, h: 60 };
  let place: Place;
  test("a move: an edge goes to an edge and a middle to a middle, within reach, with a guide from one box to the other", async () => {
    place = (await import(`${ROOT}/templates/shared/place.js`)) as Place;
    // 4 px off the other's top: pulled level. Its left edge is far from every line of the other: free.
    expect(place.snapMove([other], box, 37, 4, 6)).toEqual({ dx: 37, dy: 0, guides: [{ y: 100, x1: 137, x2: 400 }] });
    // The middle (150 + 197 = 347) goes to the other's middle (350): 3 px more.
    expect(place.snapMove([other], box, 197, 40, 6).dx).toBe(200);
    // Out of reach, and with no reach (Alt): the move as the hand made it.
    expect(place.snapMove([other], box, 37, 9, 6)).toEqual({ dx: 37, dy: 9, guides: [] });
    expect(place.snapMove([other], box, 37, 4, 0)).toEqual({ dx: 37, dy: 4, guides: [] });
    // A reach for each direction (a slide's percent of its width and of its height).
    expect(place.snapMove([other], box, 196, 4, { x: 6, y: 0 })).toMatchObject({ dx: 200, dy: 4 });
  });

  test("a resize: a corner keeps its opposite corner, a side its opposite side; never under the least size; an image keeps its shape", () => {
    expect(place.resize([], box, "se", 50, 20).rect).toEqual({ x: 100, y: 100, w: 150, h: 80 });
    expect(place.resize([], box, "nw", -50, -20).rect).toEqual({ x: 50, y: 80, w: 150, h: 80 });
    expect(place.resize([], box, "nw", 500, 500).rect).toEqual({ x: 176, y: 136, w: 24, h: 24 });
    expect(place.resize([], box, "e", 50, 999).rect).toEqual({ x: 100, y: 100, w: 150, h: 60 });
    expect(place.resize([], box, "w", 500, 0, { min: 40 }).rect).toEqual({ x: 160, y: 100, w: 40, h: 60 });
    expect(place.resize([], box, "n", 0, -40).rect).toEqual({ x: 100, y: 60, w: 100, h: 100 });
    expect(place.resize([], box, "se", 100, 0, { ratio: 100 / 60 }).rect).toEqual({ x: 100, y: 100, w: 200, h: 120 });
    // The edge that moves goes to the other's edge, with a guide.
    expect(place.resize([other], box, "e", 97, 0, { reach: 6 })).toEqual({
      rect: { x: 100, y: 100, w: 200, h: 60 },
      guides: [{ x: 300, y1: 100, y2: 160 }],
    });
  });

  test("the handles sit on the outline: the corners, and the middles of the sides", () => {
    expect(place.handlePoints(box)).toEqual([
      { handle: "nw", x: 100, y: 100 },
      { handle: "ne", x: 200, y: 100 },
      { handle: "se", x: 200, y: 160 },
      { handle: "sw", x: 100, y: 160 },
    ]);
    expect(place.handlePoints(box, ["e", "s"])).toEqual([
      { handle: "e", x: 200, y: 130 },
      { handle: "s", x: 150, y: 160 },
    ]);
    expect(place.bounds([box, other])).toEqual({ x: 100, y: 100, w: 300, h: 60 });
    expect(place.bounds([])).toBeNull();
    // A point 5 px beside a line with a bend.
    expect(
      place.away(
        [
          [0, 0],
          [100, 0],
          [100, 100],
        ],
        { x: 105, y: 50 }
      )
    ).toBe(5);
  });
});
