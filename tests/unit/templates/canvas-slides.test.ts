// The Canvas Slides template's own edits (templates/canvas-slides/api.js): each answer, made one change to the page's
// source as Erga makes it (contracts/page/ops.ts). The talk's strip, its drags and agents all call these.
import { readFileSync } from "node:fs";
import { expect, test } from "bun:test";
import { applyChanges, planPageOps } from "../../../contracts/page/ops";

type Api = { edits: { name: string }[]; apply(html: string, edit: string, input: unknown): unknown };
const api: Api = (await import("../../../templates/canvas-slides/api.js" as string)).default;
const page = readFileSync(new URL("../../../templates/canvas-slides/index.html", import.meta.url), "utf8");

/** The page after an edit; or the edit's refusal. */
function made(html: string, edit: string, input: unknown): string {
  const answer = api.apply(html, edit, input) as { refused?: string };
  if (!Array.isArray(answer)) return `REFUSED: ${answer.refused}`;
  const plan = planPageOps(html, answer as never);
  if ("error" in plan) throw new Error(plan.error);
  return applyChanges(html, plan.changes);
}
/** The page's stops, in order: each one's title, then its id, the stop it is in, and its style. */
const stops = (html: string) =>
  [...html.matchAll(/<section class="stop"([^>]*)>\s*<h[12]>([^<]*)</g)].map((m) => {
    const at = (name: string) => new RegExp(` ${name}="([^"]*)"`).exec(m[1])?.[1];
    return `${m[2]} #${at("id") ?? ""}${at("data-in") ? ` in ${at("data-in")}` : ""} {${at("style")}}`;
  });
const START = [
  "Your big idea #s1 {left: 0px; top: 0px; width: 960px}",
  "First point #s2 {left: 1500px; top: -260px; width: 960px}",
  "A closer look #s3 in s2 {left: 2182px; top: 101px; width: 230px}",
  "Where it leads #s4 {left: 900px; top: 900px; width: 960px}",
];

test("the starter has four stops, each with its id, one a zoom-in of stop 2, and the talk's six edits", () => {
  expect(stops(page)).toEqual(START);
  expect(api.edits.map((e) => e.name)).toEqual(["add_stop", "delete_stop", "move_stop", "place_stop", "split_stop", "add_image"]);
});

test("add_stop: after a stop, with the next free id, empty for the editor's prompts; in a free place, on no other stop, nearest the stop after", () => {
  const after = made(page, "add_stop", { after: "s4" });
  expect(stops(after)).toEqual([...START, " #s5 {left: 2160px; top: 900px; width: 960px}"]);
  expect(after).toContain(
    `    </section>\n    <section class="stop" id="s5" style="left: 2160px; top: 900px; width: 960px">\n      <h2></h2>\n      <p></p>\n    </section>\n  </div>`
  );
  // (Beside stop 1, stop 2 leaves no room on the right and stop 4 none below: above it, which is nearer stop 2 than its left.)
  expect(stops(made(page, "add_stop", { after: 1 }))[1]).toBe(" #s5 {left: 0px; top: -780px; width: 960px}");
  // A stop that a hand made small is in the way like any other: with one above stop 1, the new stop goes elsewhere
  // (it lay on the small stop, and the two then moved as one).
  const small = made(page, "place_stop", { stop: "s4", x: 0, y: -620, width: 320 });
  expect(stops(made(small, "add_stop", { after: "s1" }))[1]).toBe(" #s5 {left: 1260px; top: 780px; width: 960px}");
  const first = made(page, "add_stop", { after: 0, title: 'A <b> & "you"', text: "Line", x: 10.4, y: 20, width: 500 });
  expect(stops(first)[0]).toBe("A &lt;b&gt; &amp; &quot;you&quot; #s5 in s1 {left: 10px; top: 20px; width: 500px}");
  expect(made(page, "add_stop", { after: 9 })).toBe(
    "REFUSED: after is a stop (its id, or its number), or 0 for the start. There's no stop 9: the talk has stops 1 to 4."
  );
  expect(made(page, "add_stop", { after: 1, x: 5 })).toMatch(/^REFUSED: Give x and y together/);
  expect(made(page, "add_stop", { after: 1, width: 5 })).toBe("REFUSED: width is 40 to 20000 px.");
});

test("an edit names a stop by its id, wherever the stop is in the order; a section that is no stop, or a section in a stop, changes nothing of that", () => {
  const moved = made(page, "move_stop", { stop: "s4", to: 1 });
  expect(stops(moved)).toEqual([START[3], START[0], START[1], START[2]]);
  expect(stops(made(moved, "delete_stop", { stop: "s1" }))).toEqual([START[3], START[1], START[2]]);
  // (The strip deleted stop 1 for stop 2 here: it counted every <section> of the canvas.)
  const other = page
    .replace("<svg", '<section class="note"><p>A note</p></section>\n    <svg')
    .replace("<p>End on what happens next.</p>", '<section class="stop"><p>Not one</p></section>\n      <p>End on what happens next.</p>');
  expect(stops(made(other, "delete_stop", { stop: 2 }))).toEqual([START[0], START[3]]);
  expect(stops(made(other, "place_stop", { stop: "s4", x: 7 }))[3]).toBe("Where it leads #s4 {left: 7px; top: 900px; width: 960px}");
  expect(made(page, "delete_stop", { stop: "s9" })).toBe(`REFUSED: There's no stop "s9": the talk's stops are s1, s2, s3, s4.`);
  expect(made(page, "delete_stop", { stop: 0 })).toBe("REFUSED: There's no stop 0: the talk has stops 1 to 4.");
  expect(made(page, "nope", {})).toBe('REFUSED: The talk has no edit "nope".');
});

test("a stop with no id, or with another stop's, is named by its number; an edit that places it gives it an id; a canvas with a tag left open is refused", () => {
  const bare = page.replace(/ id="s\d"/g, "").replace(' data-in="s2"', "");
  expect(stops(made(bare, "move_stop", { stop: 2, to: 1 })).map((s) => s.split(" #")[0])).toEqual([
    "First point",
    "Your big idea",
    "A closer look",
    "Where it leads",
  ]);
  // (The zoom-in is placed in stop 2: both get an id, and it names the stop it is in.)
  expect(stops(made(bare, "place_stop", { stop: 3, x: 2190 })).slice(1, 3)).toEqual([
    "First point #s1 {left: 1500px; top: -260px; width: 960px}",
    "A closer look #s2 in s1 {left: 2190px; top: 101px; width: 230px}",
  ]);
  const twice = page.replace('id="s4"', 'id="s2"');
  expect(made(twice, "delete_stop", { stop: "s2" })).toBe('REFUSED: Two stops have the id "s2". Name the stop by its number, 1 to 4.');
  expect(stops(made(twice, "place_stop", { stop: 4, x: 950 }))[3]).toBe("Where it leads #s4 {left: 950px; top: 900px; width: 960px}");
  const open = page.replace("<h2>First point</h2>", "<h2>First point");
  expect(made(open, "delete_stop", { stop: 1 })).toMatch(/^REFUSED: The page has no canvas that this can read/);
  expect(made(page.replace('class="canvas"', 'class="board"'), "add_stop", { after: 0 })).toMatch(/^REFUSED: The page has no canvas/);
});

test("delete_stop takes the stop's zoom-ins with it; a talk keeps one stop; move_stop changes the order alone", () => {
  expect(stops(made(page, "delete_stop", { stop: "s2" }))).toEqual([START[0], START[3]]);
  expect(stops(made(page, "delete_stop", { stop: "s3" }))).toEqual([START[0], START[1], START[3]]);
  const one = page.replace(/    <section class="stop" id="s2"[\s\S]*<\/section>\n(?=  <\/div>)/, "");
  expect(stops(one)).toEqual([START[0]]);
  expect(made(one, "delete_stop", { stop: 1 })).toBe("REFUSED: A talk keeps at least one stop.");
  // (A stop and the zoom-in in it are the whole talk: the stop stays.)
  const two = made(made(page, "delete_stop", { stop: "s1" }), "delete_stop", { stop: "s4" });
  expect(made(two, "delete_stop", { stop: "s2" })).toBe("REFUSED: A talk keeps at least one stop.");
  expect(stops(made(page, "move_stop", { stop: 1, to: 3 }))).toEqual([START[1], START[2], START[0], START[3]]);
  expect(made(page, "move_stop", { stop: "s2", to: 2 })).toBe("REFUSED: Stop 2 is at place 2 already.");
  expect(made(page, "move_stop", { stop: "s2", to: 5 })).toBe("REFUSED: to is the stop's number after the move, 1 to 4.");
  const commented = page.replace("<svg", '<!-- <section class="stop" style="left: 1px"> -->\n    <svg');
  expect(stops(made(commented, "move_stop", { stop: 1, to: 2 }))).toEqual([START[1], START[0], START[2], START[3]]);
});

test("place_stop: its left, top, width and turn; the zoom-ins that name it keep their place in it, and no other stop moves", () => {
  expect(stops(made(page, "place_stop", { stop: "s2", x: 1600, y: -160 }))).toEqual([
    START[0],
    "First point #s2 {left: 1600px; top: -160px; width: 960px}",
    "A closer look #s3 in s2 {left: 2282px; top: 201px; width: 230px}",
    START[3],
  ]);
  expect(stops(made(page, "place_stop", { stop: "s2", width: 480 })).slice(1, 3)).toEqual([
    "First point #s2 {left: 1500px; top: -260px; width: 480px}",
    "A closer look #s3 in s2 {left: 1841px; top: -79px; width: 115px}",
  ]);
  expect(stops(made(page, "place_stop", { stop: "s2", rotate: 90 })).slice(1, 3)).toEqual([
    "First point #s2 {left: 1500px; top: -260px; width: 960px; rotate: 90deg}",
    "A closer look #s3 in s2 {left: 1709px; top: 262px; width: 230px; rotate: 90deg}",
  ]);
  // A small stop that only lies on stop 1 is not in it: stop 1 moves alone. Placed there itself, it is in it, and goes with it.
  const lies = page.replace(
    'id="s4" style="left: 900px; top: 900px; width: 960px"',
    'id="s4" style="left: 100px; top: 100px; width: 300px"'
  );
  expect(stops(made(lies, "place_stop", { stop: "s1", x: 50 }))[3]).toBe("Where it leads #s4 {left: 100px; top: 100px; width: 300px}");
  const placed = made(page, "place_stop", { stop: "s4", x: 100, y: 100, width: 300 });
  expect(stops(placed)[3]).toBe("Where it leads #s4 in s1 {left: 100px; top: 100px; width: 300px}");
  expect(stops(made(placed, "place_stop", { stop: "s1", x: 50 }))[3]).toBe(
    "Where it leads #s4 in s1 {left: 150px; top: 100px; width: 300px}"
  );
  // Out of the stop it was in: it is in none.
  expect(stops(made(page, "place_stop", { stop: "s3", x: 5000 }))[2]).toBe("A closer look #s3 {left: 5000px; top: 101px; width: 230px}");
  // (A turn of 0 takes the rotate out: the style is the starter's again.)
  expect(stops(made(made(page, "place_stop", { stop: 4, rotate: 12.34 }), "place_stop", { stop: 4, rotate: 0 }))).toEqual(START);
  expect(made(page, "place_stop", { stop: 2 })).toBe("REFUSED: Give what changes: x, y, width or rotate.");
  expect(made(page, "place_stop", { stop: 2, x: "a" })).toMatch(/^REFUSED: x, y and width are numbers of px/);
  // The other declarations of a style stay whole: a ";" in a data: address ends nothing.
  const odd = page.replace(
    'style="left: 1500px; top: -260px; width: 960px"',
    "style='background: url(\"data:image/png;base64,AA;BB\") ; LEFT:1500px;top:-260px;width:960px;rotate:5deg;color:red'"
  );
  expect(made(odd, "place_stop", { stop: 2, x: 7 })).toContain(
    `<section class="stop" id="s2" style="background: url(&quot;data:image/png;base64,AA;BB&quot;); LEFT: 7px; top: -260px; width: 960px; rotate: 5deg; color: red">`
  );
});

test("split_stop: the blocks from one on go to a new stop after it, under a copy of its heading; its images stay", () => {
  const long = page.replace(
    "<p>Say it plainly. One idea for each stop.</p>",
    '<p>Say it <b>plainly</b>.</p>\n      <img src="images/a.png" alt="">\n      <ul>\n        <li>One</li>\n      </ul>\n      <p>Last</p>'
  );
  const split = made(long, "split_stop", { stop: "s2", from: 4 });
  expect(split).toContain(
    `    <section class="stop" id="s2" style="left: 1500px; top: -260px; width: 960px">\n      <h2>First point</h2>\n      <p>Say it <b>plainly</b>.</p>\n      <img src="images/a.png" alt="">\n    </section>\n    <section class="stop" id="s5" style="left: 2760px; top: -260px; width: 960px">\n      <h2>First point</h2>\n      <ul>\n        <li>One</li>\n      </ul>\n      <p>Last</p>\n    </section>\n    <section class="stop" id="s3" data-in="s2"`
  );
  expect(made(long, "split_stop", { stop: "s2", from: 1 })).toMatch(/^REFUSED: from is the first block that goes to the new stop, 2 to 5/);
  expect(made(long, "split_stop", { stop: "s2", from: 6 })).toMatch(/^REFUSED: from is the first block/);
});

test("add_image: in a stop in % of the stop, which it scales with; on the canvas in px", () => {
  const file = { src: "images/a.png", name: 'A "cat"', width: 800, height: 600 };
  expect(made(page, "add_image", { stop: "s2", x: 10, y: 20, file })).toContain(
    `      <p>Say it plainly. One idea for each stop.</p>\n      <img src="images/a.png" width="800" height="600" alt="A &quot;cat&quot;" style="position: absolute; left: 10%; top: 20%; width: 25%; height: auto; border-radius: 6px">\n    </section>`
  );
  expect(made(page, "add_image", { stop: 0, x: 100, y: 200, file: { src: "images/a.png" }, index: 2 })).toContain(
    `    <img src="images/a.png" alt="" style="position: absolute; left: 148px; top: 248px; width: 480px; height: auto; border-radius: 6px">\n  </div>`
  );
  expect(made(page, "add_image", { stop: 5, x: 0, y: 0, file })).toBe(
    "REFUSED: stop is a stop (its id, or its number), or 0 for the canvas. There's no stop 5: the talk has stops 1 to 4."
  );
  expect(made(page, "add_image", { stop: 1, x: 0, y: 0 })).toBe("REFUSED: file.src is the image's address from the page.");
});
