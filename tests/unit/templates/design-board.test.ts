// The Design Board template's own edits (templates/design-board/api.js): each answer, made one change to the page's
// source as Erga makes it (contracts/page/ops.ts). The board's tools and agents call these; the page lays out what they
// leave, so no edit gives a place.
import { readFileSync } from "node:fs";
import { expect, test } from "bun:test";
import { applyChanges, planPageOps } from "../../../contracts/page/ops";

type Api = { edits: { name: string }[]; apply(html: string, edit: string, input: unknown): unknown };
const api: Api = (await import("../../../templates/design-board/api.js" as string)).default;
const page = readFileSync(new URL("../../../templates/design-board/index.html", import.meta.url), "utf8");

/** The page after an edit; or the edit's refusal. */
function made(html: string, edit: string, input: unknown): string {
  const answer = api.apply(html, edit, input) as { refused?: string };
  if (!Array.isArray(answer)) return `REFUSED: ${answer.refused}`;
  const plan = planPageOps(html, answer as never);
  if ("error" in plan) throw new Error(plan.error);
  return applyChanges(html, plan.changes);
}
/** Each row: its id, then each frame's id, its size (or its own --w and --h) and its name. */
const board = (html: string) =>
  html
    .split(/<section class="row" id="/)
    .slice(1)
    .map((r) => [
      r.slice(0, r.indexOf('"')),
      ...[...r.matchAll(/<figure class="frame ?([^"]*)" id="(f\d+)"(?: style="([^"]*)")?>\s*<figcaption>([^<]*)</g)].map(
        (m) => `${m[2]} ${m[1] || m[3]} ${m[4]}`
      ),
    ]);
const START = [
  ["r1", "f1 phone Welcome", "f2 phone Sign in", "f3 phone Your trip"],
  ["r2", "f4 laptop Trips, desktop", "f5 tablet Your trip, tablet", "f6 --w: 480px; --h: 300px Invite card"],
];

test("the starter has two rows of mocks in every size, and the board's six edits", () => {
  expect(board(page)).toEqual(START);
  expect(api.edits.map((e) => e.name)).toEqual(["add_frame", "set_frame", "move_frame", "delete_frame", "add_row", "delete_row"]);
});

test("add_frame: at a row's end in the size of the frame before it, or after a frame, sized, named and with a mock given", () => {
  const end = made(page, "add_frame", { row: "r1" });
  expect(board(end)[0]).toEqual([...START[0], "f7 phone New screen"]);
  expect(end).toContain(
    `<figure class="frame phone" id="f7">\n      <figcaption>New screen</figcaption>\n      <div class="screen">\n        <p class="status">`
  );
  // (After a free frame: a free frame of its size.)
  expect(board(made(page, "add_frame", { row: "r2" }))[1].at(-1)).toBe("f7 --w: 480px; --h: 300px New screen");
  const after = made(page, "add_frame", {
    row: "r2",
    after: "f4",
    size: "free",
    width: 600,
    height: 400,
    label: 'A <b> & "you"',
    html: "<h1>Hi</h1>",
  });
  expect(board(after)[1]).toEqual(["r2", START[1][1], "f7 --w: 600px; --h: 400px A &lt;b&gt; &amp; &quot;you&quot;", ...START[1].slice(2)]);
  expect(after).toContain(`<div class="screen">\n        <h1>Hi</h1>\n      </div>`);
  expect(made(page, "add_frame", { row: "r9" })).toBe(`REFUSED: There's no row "r9": the rows are r1, r2.`);
  expect(made(page, "add_frame", { row: "r1", after: "f4" })).toBe(`REFUSED: Row r1 has no frame "f4".`);
  expect(made(page, "add_frame", { row: "r1", size: "phone", width: 300 })).toBe(
    "REFUSED: width and height are for a free frame (size free)."
  );
  expect(made(page, "add_frame", { row: "r1", size: "watch" })).toBe("REFUSED: size is one of phone, tablet, laptop, free.");
});

test("set_frame: a size's class, or a free size in the style; the frame's other classes and its words stay", () => {
  expect(board(made(page, "set_frame", { frame: "f1", size: "tablet" }))[0][1]).toBe("f1 tablet Welcome");
  expect(board(made(page, "set_frame", { frame: "f6", size: "laptop" }))[1][3]).toBe("f6 laptop Invite card");
  expect(board(made(page, "set_frame", { frame: "f2", width: 500, height: 320.4 }))[0][2]).toBe("f2 --w: 500px; --h: 320px Sign in");
  expect(board(made(page, "set_frame", { frame: "f6", width: 640 }))[1][3]).toBe("f6 --w: 640px; --h: 300px Invite card");
  const kept = page.replace('class="frame phone" id="f1"', 'class="frame phone mine" id="f1"');
  expect(made(kept, "set_frame", { frame: "f1", size: "laptop" })).toContain('<figure class="frame laptop mine" id="f1">');
  expect(made(page, "set_frame", { frame: "f1" })).toBe("REFUSED: Give what changes: size, or width and height.");
  expect(made(page, "set_frame", { frame: "f1", width: 5 })).toBe("REFUSED: width and height are 80 to 4000 px.");
  expect(made(page, "set_frame", { frame: "f9", size: "phone" })).toMatch(/^REFUSED: There's no frame "f9": the frames are f1, f2/);
});

test("move_frame, delete_frame, add_row and delete_row: by id; a row keeps a frame, a board a row; a figure in a comment is no frame", () => {
  expect(board(made(page, "move_frame", { frame: "f1", after: "f3" }))[0]).toEqual(["r1", START[0][2], START[0][3], START[0][1]]);
  expect(board(made(page, "move_frame", { frame: "f3" }))[0]).toEqual(["r1", START[0][3], START[0][1], START[0][2]]);
  const moved = board(made(page, "move_frame", { frame: "f6", row: "r1", after: "f1" }));
  expect(moved.map((r) => r.length)).toEqual([5, 3]);
  expect(moved[0][2]).toBe(START[1][3]);
  expect(board(made(page, "delete_frame", { frame: "f2" }))[0]).toEqual(["r1", START[0][1], START[0][3]]);
  const one = made(made(page, "delete_frame", { frame: "f2" }), "delete_frame", { frame: "f3" });
  expect(made(one, "delete_frame", { frame: "f1" })).toMatch(/^REFUSED: f1 is its row's only frame/);
  const row = made(page, "add_row", { after: "r1", title: "Settings" });
  expect(board(row).map((r) => r.slice(0, 2))).toEqual([START[0].slice(0, 2), ["r3", "f7 phone New screen"], START[1].slice(0, 2)]);
  expect(row).toContain(`<section class="row" id="r3">\n    <h2>Settings</h2>`);
  expect(board(made(page, "delete_row", { row: "r1" }))).toEqual([START[1]]);
  expect(made(made(page, "delete_row", { row: "r1" }), "delete_row", { row: "r2" })).toBe("REFUSED: A board keeps at least one row.");
  const commented = page.replace("<main", '<!-- <section class="row" id="r8"><figure class="frame" id="f8"></figure></section> -->\n<main');
  expect(board(made(commented, "add_frame", { row: "r1" }))[1]).toEqual([...START[0], "f7 phone New screen"]);
  expect(made(page, "nope", {})).toBe('REFUSED: The board has no edit "nope".');
});
