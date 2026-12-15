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

test("the starter has two rows of mocks in every size, and the board's ten edits", () => {
  expect(board(page)).toEqual(START);
  expect(api.edits.map((e) => e.name)).toEqual([
    "add_frame",
    "set_frame",
    "set_note",
    "move_frame",
    "duplicate_frame",
    "delete_frame",
    "add_row",
    "move_row",
    "duplicate_row",
    "delete_row",
  ]);
});

test("add_frame: at a row's end in the size of the frame before it, or after a frame, sized, named and with a mock given", () => {
  const end = made(page, "add_frame", { row: "r1" });
  expect(board(end)[0]).toEqual([...START[0], "f7 phone New screen"]);
  expect(end).toContain(
    `<figure class="frame phone" id="f7">\n      <figcaption>New screen</figcaption>\n      <div class="screen">\n        <p class="status" data-erga-noedit>`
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
    "REFUSED: A width is for a free frame (size free): a phone takes a height alone."
  );
  expect(made(page, "add_frame", { row: "r1", size: "watch" })).toBe("REFUSED: size is one of phone, tablet, laptop, free.");
});

test("add_frame refuses a mock that closes the frame's own tags, and one with an id that the page has, has two times, or that the board gives", () => {
  // (Whole inside the frame, so Erga's own check of new HTML takes them: the first leaves the screen, the second the frame.)
  for (const html of ["<p>One</p></div><div><p>Two</p>", '</div></figure><figure class="frame"><div>Two'])
    expect(made(page, "add_frame", { row: "r1", html })).toMatch(/^REFUSED: The mock's HTML has a tag that does not close/);
  expect(made(page, "add_frame", { row: "r1", html: '<p id="f3">One</p>' })).toBe(
    `REFUSED: The mock's id "f3" is another element's: an id is one element's.`
  );
  expect(made(page, "add_frame", { row: "r1", html: '<p id="a">One</p><p id="a">Two</p>' })).toMatch(/^REFUSED: The mock's id "a"/);
  // (The id that the new frame gets: the figure and an element in it had it.)
  expect(made(page, "add_frame", { row: "r1", html: '<p id="f7">One</p>' })).toMatch(/^REFUSED: The mock's id "f7" is of the kind/);
  // (A tag in an attribute's value, a void element and a comment are no open tags.)
  expect(
    board(made(page, "add_frame", { row: "r1", html: '<p title="a > b">One<br><img src="a.png"></p><!-- <div> -->' }))[0]
  ).toHaveLength(5);
});

test("set_frame: a dropped image (file) is the frame's whole mock, named by its file; not beside html, and not without a src", () => {
  const file = { src: "images/home.png", name: "home.png", width: 1170, height: 2532 };
  const shot = made(page, "set_frame", { frame: "f1", file });
  expect(shot.slice(shot.indexOf('id="f1"'), shot.indexOf('id="f2"'))).toMatch(
    /<figcaption>Welcome<\/figcaption>\s*<div class="screen">\s*<img class="shot" src="images\/home\.png" alt="home" width="1170" height="2532">\s*<\/div>\s*<\/figure>/
  );
  expect(made(page, "set_frame", { frame: "f1", file, html: "<p>Hi</p>" })).toBe(
    "REFUSED: Give file or html, not both: each is the whole mock."
  );
  expect(made(page, "set_frame", { frame: "f1", file: { name: "home.png" } })).toBe(
    "REFUSED: file.src is the image's address from the page."
  );
});

test("set_frame: a size's class, a height of its own, or a free size in the style; the frame's other classes and its words stay", () => {
  expect(board(made(page, "set_frame", { frame: "f1", size: "tablet" }))[0][1]).toBe("f1 tablet Welcome");
  expect(board(made(page, "set_frame", { frame: "f6", size: "laptop" }))[1][3]).toBe("f6 laptop Invite card");
  expect(board(made(page, "set_frame", { frame: "f2", width: 500, height: 320.4 }))[0][2]).toBe("f2 --w: 500px; --h: 320px Sign in");
  expect(board(made(page, "set_frame", { frame: "f6", width: 640 }))[1][3]).toBe("f6 --w: 640px; --h: 300px Invite card");
  // A width alone keeps the height: a phone made wider stays as high as a phone.
  expect(board(made(page, "set_frame", { frame: "f1", width: 500 }))[0][1]).toBe("f1 --w: 500px; --h: 844px Welcome");
  // A height alone keeps the size: a long phone screen. The size named again gives its own height back.
  const long = made(page, "set_frame", { frame: "f1", height: 1200 });
  expect(long).toContain('<figure class="frame phone" id="f1" style="--h: 1200px">');
  expect(made(long, "set_frame", { frame: "f1", width: 500 })).toContain('<figure class="frame" id="f1" style="--h: 1200px; --w: 500px">');
  expect(made(long, "set_frame", { frame: "f1", size: "phone" })).toContain('<figure class="frame phone" id="f1">');
  expect(made(long, "set_frame", { frame: "f1", height: 844 })).toContain('<figure class="frame phone" id="f1">');
  expect(made(page, "set_frame", { frame: "f1", size: "tablet", height: 900 })).toContain(
    '<figure class="frame tablet" id="f1" style="--h: 900px">'
  );
  // (The frame after a long phone is a phone of the usual height.)
  expect(board(made(long, "add_frame", { row: "r1", after: "f1" }))[0][2]).toBe("f7 phone New screen");
  const kept = page.replace('class="frame phone" id="f1"', 'class="frame phone mine" id="f1"');
  expect(made(kept, "set_frame", { frame: "f1", size: "laptop" })).toContain('<figure class="frame laptop mine" id="f1">');
  expect(made(page, "set_frame", { frame: "f1" })).toBe("REFUSED: Give what changes: size, width and height, dark, or html.");
  expect(made(page, "set_frame", { frame: "f1", width: 5 })).toBe("REFUSED: width and height are 80 to 4000 px.");
  expect(made(page, "set_frame", { frame: "f1", size: "tablet", width: 500 })).toMatch(/^REFUSED: A width is for a free frame/);
  expect(made(page, "set_frame", { frame: "f9", size: "phone" })).toMatch(/^REFUSED: There's no frame "f9": the frames are f1, f2/);
});

test("dark: set_frame makes a mock dark or light and keeps its other classes; add_frame makes a dark one; a frame with no mock is refused", () => {
  const mine = page.replace('id="f1">\n      <figcaption>Welcome</figcaption>\n      <div class="screen">', (m) =>
    m.replace('"screen"', '"screen wide"')
  );
  const dark = made(mine, "set_frame", { frame: "f1", dark: true });
  expect(dark).toContain('<figcaption>Welcome</figcaption>\n      <div class="screen wide dark">');
  // (With a size, in one edit; a light one again.)
  const light = made(dark, "set_frame", { frame: "f1", dark: false, size: "tablet" });
  expect(light).toContain('<figure class="frame tablet" id="f1">\n      <figcaption>Welcome</figcaption>\n      <div class="screen wide">');
  expect(made(page, "add_frame", { row: "r1", dark: true })).toContain(
    '<figcaption>New screen</figcaption>\n      <div class="screen dark">'
  );
  expect(made(page, "add_frame", { row: "r1", dark: true, html: "<p>One</p>" })).toContain('<div class="screen dark">\n        <p>One</p>');
  expect(made(page, "set_frame", { frame: "f1", dark: "yes" })).toBe("REFUSED: dark is true or false.");
  expect(made(page, "add_frame", { row: "r1", dark: 1 })).toBe("REFUSED: dark is true or false.");
  const bare = page.replace(/(id="f1">\s*<figcaption>Welcome<\/figcaption>\s*)<div class="screen">/, '$1<div class="page">');
  expect(made(bare, "set_frame", { frame: "f1", dark: true })).toBe("REFUSED: Frame f1 has no mock (a div.screen) to change.");
});

test("duplicate_frame and duplicate_row: the copy comes after, named as a copy, with ids of its own in what names them", () => {
  const linked = page.replace(
    '<p class="btn quiet" data-to="f2">I have an account</p>',
    '<p class="btn quiet" data-to="f2" id="go" aria-describedby="go note-2">I have an account</p><a href="#go">Go</a><i id="note-2"></i>'
  );
  expect(linked).not.toBe(page);
  const one = made(linked, "duplicate_frame", { frame: "f1" });
  expect(board(one)[0]).toEqual(["r1", "f1 phone Welcome", "f7 phone Welcome copy", "f2 phone Sign in", "f3 phone Your trip"]);
  // (The mock is the frame's; "note-2" is taken, so its copy is the next number that is free.)
  expect(one).toContain(
    '<p class="btn quiet" data-to="f2" id="go-2" aria-describedby="go-2 note-3">I have an account</p><a href="#go-2">Go</a><i id="note-3"></i>'
  );
  expect(one.split("Plan trips together").length).toBe(3);
  expect(one).toContain('data-last="f7 r2"');
  // After a frame of another row; a second copy of the same frame has ids of its own again.
  const two = made(one, "duplicate_frame", { frame: "f1", after: "f6" });
  expect(board(two)[1].at(-1)).toBe("f8 phone Welcome copy");
  expect([...two.matchAll(/ id="(go[^"]*)"/g)].map((m) => m[1])).toEqual(["go", "go-2", "go-3"]);
  // A row: its title says it is a copy, its frames keep their names and get the next numbers.
  const row = made(two, "duplicate_row", { row: "r1" });
  expect(board(row).map((r) => r.join(" | "))).toEqual([
    "r1 | f1 phone Welcome | f7 phone Welcome copy | f2 phone Sign in | f3 phone Your trip",
    "r3 | f9 phone Welcome | f10 phone Welcome copy | f11 phone Sign in | f12 phone Your trip",
    "r2 | f4 laptop Trips, desktop | f5 tablet Your trip, tablet | f6 --w: 480px; --h: 300px Invite card | f8 phone Welcome copy",
  ]);
  expect(row).toMatch(/<section class="row" id="r3">\s*<h2 data-erga-apart>[^<]+ copy<\/h2>/);
  expect(row).toContain('data-last="f12 r3"');
  const ids = [...row.matchAll(/ id="([^"]*)"/g)].map((m) => m[1]);
  expect(new Set(ids).size).toBe(ids.length);
  // A frame with no name gets none.
  const bare = page.replace("<figcaption>Welcome</figcaption>", "<figcaption><br></figcaption>");
  expect(made(bare, "duplicate_frame", { frame: "f1" }).split("<figcaption><br></figcaption>").length).toBe(3);
  expect(made(page, "duplicate_frame", { frame: "f9" })).toMatch(/^REFUSED: There's no frame "f9"/);
  expect(made(page, "duplicate_frame", { frame: "f1", after: "f9" })).toMatch(/^REFUSED: There's no frame "f9"/);
  expect(made(page, "duplicate_row", { row: "r9" })).toMatch(/^REFUSED: There's no row "r9"/);
});

test("move_row: a row moved to the board's start stays under the board's title; what it refuses", () => {
  const up = made(page, "move_row", { row: "r2" });
  expect(up.indexOf("</h1>")).toBeLessThan(up.indexOf('id="r2"'));
  expect(made(page, "move_row", { row: "r1", after: "r1" })).toBe("REFUSED: A row can't come after itself.");
  expect(made(page, "move_row", { row: "r1", after: "r9" })).toMatch(/^REFUSED: There's no row "r9"/);
  expect(made(made(page, "delete_row", { row: "r2" }), "move_row", { row: "r1" })).toBe(
    "REFUSED: The board has one row: there is no place to move it to."
  );
});

test("move_frame, delete_frame, add_row and delete_row: by id; a row stays with no frame, a board keeps a row; a figure in a comment is no frame", () => {
  expect(board(made(page, "move_frame", { frame: "f1", after: "f3" }))[0]).toEqual(["r1", START[0][2], START[0][3], START[0][1]]);
  expect(board(made(page, "move_frame", { frame: "f3" }))[0]).toEqual(["r1", START[0][3], START[0][1], START[0][2]]);
  expect(board(made(page, "move_frame", { frame: "f1" }))).toEqual(START);
  const moved = board(made(page, "move_frame", { frame: "f6", row: "r1", after: "f1" }));
  expect(moved.map((r) => r.length)).toEqual([5, 3]);
  expect(moved[0][2]).toBe(START[1][3]);
  // A row with no title has a start too.
  expect(board(made(page.replace("<h2 data-erga-apart>Onboarding</h2>", ""), "move_frame", { frame: "f3" }))[0]).toEqual([
    "r1",
    START[0][3],
    START[0][1],
    START[0][2],
  ]);
  expect(board(made(page, "delete_frame", { frame: "f2" }))[0]).toEqual(["r1", START[0][1], START[0][3]]);
  // A row's last frame goes, and the row stays, with its title: a frame is added to it, or moved into it.
  let none = page;
  for (const frame of ["f1", "f2", "f3"]) none = made(none, "delete_frame", { frame });
  expect(board(none)).toEqual([["r1"], START[1]]);
  expect(none).toContain('<section class="row" id="r1">\n    <h2 data-erga-apart>Onboarding</h2>\n  </section>');
  expect(board(made(none, "add_frame", { row: "r1" }))[0]).toEqual(["r1", "f7 phone New screen"]);
  expect(board(made(none, "move_frame", { frame: "f6", row: "r1" }))).toEqual([["r1", START[1][3]], START[1].slice(0, 3)]);
  const row = made(page, "add_row", { after: "r1", title: "Settings" });
  expect(board(row).map((r) => r.slice(0, 2))).toEqual([START[0].slice(0, 2), ["r3", "f7 phone New screen"], START[1].slice(0, 2)]);
  expect(row).toContain(`<section class="row" id="r3">\n    <h2 data-erga-apart>Settings</h2>`);
  expect(board(made(page, "delete_row", { row: "r1" }))).toEqual([START[1]]);
  expect(made(made(page, "delete_row", { row: "r1" }), "delete_row", { row: "r2" })).toBe("REFUSED: A board keeps at least one row.");
  const commented = page.replace("<main", '<!-- <section class="row" id="r8"><figure class="frame" id="f8"></figure></section> -->\n<main');
  expect(board(made(commented, "add_frame", { row: "r1" }))[1]).toEqual([...START[0], "f7 phone New screen"]);
  expect(made(page, "nope", {})).toBe('REFUSED: The board has no edit "nope".');
});

test("an id is given one time: a board with no data-last gets it, and an id that another element has is no new frame's", () => {
  // (The oracle holds the rest: dev/oracles/page/board-laws.ts.)
  const bare = page.replace(' data-last="f6 r2"', "");
  expect(made(bare, "delete_frame", { frame: "f6" })).toContain('<main class="board" data-last="f6 r2">');
  expect(board(made(page.replace("<h1>Trips</h1>", '<h1 id="f7">Trips</h1>'), "add_frame", { row: "r1" }))[0].at(-1)).toBe(
    "f8 phone New screen"
  );
});

test("only the board's own sections and figures are rows and frames; an id that two elements have names neither", () => {
  // A row and a frame written inside a mock are that mock's.
  const nested = page.replace(
    '<p class="btn quiet" data-to="f2">I have an account</p>',
    '<section class="row" id="r9"><figure class="frame" id="f9"><figcaption>Inner</figcaption></figure></section>'
  );
  expect(made(nested, "add_frame", { row: "r9" })).toBe(`REFUSED: There's no row "r9": the rows are r1, r2.`);
  expect(made(nested, "delete_frame", { frame: "f9" })).toMatch(
    /^REFUSED: There's no frame "f9": the frames are f1, f2, f3, f4, f5, f6\.$/
  );
  expect(made(nested, "add_frame", { row: "r1" })).toContain('<figure class="frame phone" id="f10">');
  const twice = page.replace('id="f5"', 'id="f4"');
  for (const [edit, input] of [
    ["set_frame", { frame: "f4", size: "phone" }],
    ["delete_frame", { frame: "f4" }],
    ["move_frame", { frame: "f4", row: "r1" }],
    ["move_frame", { frame: "f1", row: "r2", after: "f4" }],
    ["add_frame", { row: "r2", after: "f4" }],
  ] as const)
    expect(() => made(twice, edit, input)).toThrow(/"\[id="f4"\]", matches 2 elements of the source: name one/);
  expect(board(made(twice, "add_frame", { row: "r2" }))[1].at(-1)).toBe("f7 --w: 480px; --h: 300px New screen");
});

test("set_frame with html: the mock's lines stand in the frame's div.screen, which keeps its other classes and attributes", () => {
  const own = page.replace('<div class="screen dark">', '<div class="screen dark wide" style="--tint: #2563eb">');
  const out = made(own, "set_frame", { frame: "f6", dark: false, html: '<h2>Hi</h2>\n<ul class="list">\n  <li>One</li>\n</ul>' });
  expect(out).toContain(
    `<figcaption>Invite card</figcaption>\n      <div class="screen wide" style="--tint: #2563eb">\n        <h2>Hi</h2>\n        <ul class="list">\n          <li>One</li>\n        </ul>\n      </div>\n    </figure>`
  );
});

test("set_note: a note is written at the frame's end, a paragraph a line, apart from the mock's text; taken away, the source is as it was", () => {
  const one = made(page, "set_note", { frame: "f1", text: 'Why "this" & that?\n\n  Second <b>line</b>. ' });
  expect(one).toContain(
    `<p class="btn quiet" data-to="f2">I have an account</p>\n      </div>\n      <aside class="note" data-erga-apart>\n        <p>Why &quot;this&quot; &amp; that?</p>\n        <p>Second &lt;b&gt;line&lt;/b&gt;.</p>\n      </aside>\n    </figure>`
  );
  // (The oracle page.board has the rest: other words replace it, none take it away.) Taken away, the source is as before.
  expect(made(one, "set_note", { frame: "f1", text: " \n" })).toBe(page);
});
