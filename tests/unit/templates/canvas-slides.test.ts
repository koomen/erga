// The Canvas Slides template's own edits (templates/shared/talk/api.js): each answer, made one change to the page's
// source as Erga makes it (contracts/page/ops.ts). The talk's strip, its drags and agents all call these. Here: the
// source that an edit writes, the place a new stop takes, and what a refusal says. Which stops an edit changes is the
// oracle's law (dev/oracles/page/talk-edits-laws.ts).
import { readFileSync } from "node:fs";
import { expect, test } from "bun:test";
import { applyChanges, planPageOps } from "../../../contracts/page/ops";
import { describePageApi } from "../../../document/api/page-api";
import { testSandbox } from "../../helpers/sandbox";

type Api = { edits: { name: string }[]; apply(html: string, edit: string, input: unknown): unknown };
const api: Api = (await import("../../../templates/shared/talk/api.js" as string)).default;
const starter = readFileSync(new URL("../../../templates/canvas-slides/index.html", import.meta.url), "utf8");
/** A talk of four stops, one a zoom-in of stop 2. */
const page = `<main class="stage">
  <div class="canvas">
    <svg class="path" aria-hidden="true"></svg>
    <section class="stop" id="s1" style="left: 0px; top: 0px; width: 960px">
      <h1>Your big idea</h1>
      <p>One line that says why it matters.</p>
    </section>
    <section class="stop" id="s2" style="left: 1500px; top: -260px; width: 960px">
      <h2>First point</h2>
      <p>Say it plainly. One idea for each stop.</p>
    </section>
    <section class="stop" id="s3" data-in="s2" style="left: 2182px; top: 101px; width: 230px">
      <h2>A closer look</h2>
      <p>A small stop is a zoom-in.</p>
    </section>
    <section class="stop" id="s4" style="left: 900px; top: 900px; width: 960px">
      <h2>Where it leads</h2>
      <p>End on what happens next.</p>
    </section>
  </div>
</main>
`;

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

test("the starter is an example of five stops, each with its id, one a zoom-in of stop 3; its canvas says how many stops and letters it has; its api.js gives Erga's talk edits, which import nothing", async () => {
  const sections = [...starter.matchAll(/<section class="stop[^"]*" id="(s\d)"( data-in="s3")?[^>]*>([\s\S]*?)<\/section>/g)];
  expect(sections.map((m) => m[1] + (m[2] ?? ""))).toEqual(["s1", "s2", "s3", 's4 data-in="s3"', "s5"]);
  // (As the editor counts them, to offer Start blank only while the talk is the example: edit.js.)
  const letters = sections.reduce((n, m) => n + m[3].replace(/<[^>]+>|\s/g, "").length, 0);
  expect(starter).toContain(`<div class="canvas" data-example="5 ${letters}">`);
  // (The sandbox gives a page's module only the modules it names: /erga/talk/api.js.)
  const own = await describePageApi(testSandbox, readFileSync(new URL("../../../templates/canvas-slides/api.js", import.meta.url), "utf8"));
  expect(readFileSync(new URL("../../../templates/shared/talk/api.js", import.meta.url), "utf8")).not.toMatch(/^\s*import\b/m);
  expect(own.edits.map((e) => e.name)).toEqual([
    "add_stop",
    "delete_stop",
    "move_stop",
    "place_stop",
    "split_stop",
    "duplicate_stop",
    "style_stop",
    "tidy_stops",
    "start_blank",
    "add_image",
    "place_item",
    "replace_item",
    "delete_item",
  ]);
});

// (Which free place a new stop takes, with stops in the way: the oracle's histories, dev/oracles/page/talk-edits-steps.ts.)
test("add_stop: after a stop, with the next free id, empty for the editor's prompts, in a free place; at the start with its words and its place", () => {
  const after = made(page, "add_stop", { after: "s4" });
  expect(stops(after)).toEqual([...START, " #s5 {left: 2160px; top: 900px; width: 960px}"]);
  expect(after).toContain(
    `    </section>\n    <section class="stop" id="s5" style="left: 2160px; top: 900px; width: 960px">\n      <h2></h2>\n      <p></p>\n    </section>\n  </div>`
  );
  const first = made(page, "add_stop", { after: 0, title: 'A <b> & "you"', text: "Line", x: 10.4, y: 20, width: 500 });
  expect(stops(first)[0]).toBe("A &lt;b&gt; &amp; &quot;you&quot; #s5 in s1 {left: 10px; top: 20px; width: 500px}");
  expect(made(page, "add_stop", { after: 9 })).toBe(
    "REFUSED: after is a stop (its id, or its number), or 0 for the start. There's no stop 9: the talk has stops 1 to 4."
  );
  expect(made(page, "add_stop", { after: 1, x: 5 })).toMatch(/^REFUSED: Give x and y together/);
  expect(made(page, "add_stop", { after: 1, width: 5 })).toBe("REFUSED: width is 40 to 20000 px.");
});

test("each refusal says what to do", () => {
  expect(made(page, "delete_stop", { stop: "s9" })).toBe(`REFUSED: There's no stop "s9": the talk's stops are s1, s2, s3, s4.`);
  expect(made(page, "delete_stop", { stop: 0 })).toBe("REFUSED: There's no stop 0: the talk has stops 1 to 4.");
  expect(made(page, "nope", {})).toBe('REFUSED: The talk has no edit "nope".');
  const twice = page.replace('id="s4"', 'id="s2"');
  expect(made(twice, "delete_stop", { stop: "s2" })).toBe('REFUSED: Two stops have the id "s2". Name the stop by its number, 1 to 4.');
  const open = page.replace("<h2>First point</h2>", "<h2>First point");
  expect(made(open, "delete_stop", { stop: 1 })).toBe(
    'REFUSED: The page has no canvas that this can read: one <div class="canvas"> with the stops in it, each tag closed.'
  );
  const one = page.replace(/    <section class="stop" id="s2"[\s\S]*<\/section>\n(?=  <\/div>)/, "");
  expect(made(one, "delete_stop", { stop: 1 })).toBe("REFUSED: A talk keeps at least one stop.");
  expect(made(page, "move_stop", { stop: "s2", to: 2 })).toBe("REFUSED: Stop 2 is at place 2 already.");
  expect(made(page, "move_stop", { stop: "s2", to: 5 })).toBe("REFUSED: to is the stop's number after the move, 1 to 4.");
  expect(made(page, "place_stop", { stop: 2 })).toBe("REFUSED: Give what changes: x, y, width or rotate.");
  expect(made(page, "place_stop", { stop: 2, x: "a" })).toBe("REFUSED: x, y and width are numbers of px; rotate is a number of degrees.");
});

test("place_stop keeps the rest of the stop's style, and a turn of 0 takes the rotate out", () => {
  expect(stops(made(made(page, "place_stop", { stop: 4, rotate: 12.34 }), "place_stop", { stop: 4, rotate: 0 }))).toEqual(START);
  // (A ";" in a data: address ends nothing.)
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

// (These three have no control in the editor: a person asks an agent, which makes them.)
test("an agent's look edits: style_stop writes the layout, the tone and the skip, tidy_stops the rows with a zoom-in beside its stop, place_item the shape", () => {
  const tags = (html: string) => [...html.matchAll(/<(?:section|img) [^>]*>/g)].map((m) => m[0]);
  const styled = made(page, "style_stop", { stop: "s2", layout: "quote", tone: "ink", skip: true });
  expect(tags(styled)[1]).toBe('<section class="stop quote skip" id="s2" style="left: 1500px; top: -260px; width: 960px" data-tone="ink">');
  expect(tags(made(styled, "style_stop", { stop: 2, layout: "text", tone: "open", skip: false }))[1]).toBe(
    '<section class="stop open" id="s2" style="left: 1500px; top: -260px; width: 960px">'
  );
  expect(made(page, "style_stop", { stop: 2 })).toBe("REFUSED: Give what changes: layout, tone or skip.");
  const two = made(made(page, "style_stop", { stop: "s1", skip: true }), "style_stop", { stop: "s4", skip: true });
  expect(made(two, "style_stop", { stop: "s2", skip: true })).toBe("REFUSED: A talk keeps at least one stop that it does not skip.");
  const rows = made(page, "tidy_stops", {});
  expect(stops(rows)).toEqual([
    "Your big idea #s1 {left: 0px; top: -260px; width: 960px}",
    "First point #s2 {left: 1200px; top: -260px; width: 960px}",
    "A closer look #s3 in s2 {left: 1882px; top: 101px; width: 230px}",
    "Where it leads #s4 {left: 0px; top: 520px; width: 960px}",
  ]);
  expect(made(rows, "tidy_stops", {})).toBe("REFUSED: The stops are in rows already.");
  const image = page.replace("<p>Say it plainly. One idea for each stop.</p>", '<p>Say it.</p>\n      <img src="images/a.png" alt="">');
  const wide = made(image, "place_item", { stop: "s2", item: 1, shape: "wide" });
  expect(wide).toContain('<img src="images/a.png" alt="" style="aspect-ratio: 16 / 9; object-fit: cover">');
  expect(made(wide, "place_item", { stop: "s2", item: 1, shape: "round" })).toContain(
    '<img src="images/a.png" alt="" style="aspect-ratio: 1; object-fit: cover; border-radius: 50%">'
  );
  expect(made(image, "place_item", { stop: "s2", item: 1, shape: "oval" })).toBe(
    "REFUSED: shape is one of: whole, square, wide, tall, round."
  );
});
