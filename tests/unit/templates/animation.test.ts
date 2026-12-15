// The animation template (templates/animation): its own edits (api.js) through Erga's planner, as an agent's
// call_edit makes them; and the keyframes its player makes of a thing's keys (templates/shared/animation/motion.js).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { applyChanges, changesOf } from "../../../contracts/page/ops";

const ROOT = join(import.meta.dir, "../../..");
type Api = { apply(html: string, edit: string, input: unknown): unknown };
const api: Api = (await import(`${ROOT}/templates/animation/api.js`)).default;
const { tracks, easing, over } = await import(`${ROOT}/templates/shared/animation/motion.js`);
const START = readFileSync(join(ROOT, "templates/animation/index.html"), "utf8");
const DOT = `<div class="thing round" id="dot" style="left: 160px; top: 360px; width: 72px; height: 72px; background: #ea5630">`;

/** An animation document: `run` makes an edit on it (the new stage, or what refused it). */
function animation() {
  let html = START;
  return {
    run(edit: string, input: unknown): string {
      const r = changesOf(html, edit, api.apply(html, edit, input));
      if ("refused" in r) return `REFUSED: ${r.refused}`;
      html = applyChanges(html, r.changes);
      return html.slice(html.indexOf("<main"), html.indexOf("</body>"));
    },
  };
}

describe("the animation template's edits", () => {
  test("the starter links nothing from another host", () => {
    expect(START).not.toMatch(/https?:\/\//);
  });

  test("add: a thing is an element with its keys inside it, in time's order; its style is the thing at 0 s", () => {
    const a = animation();
    const things = [
      {
        kind: "text",
        id: "title",
        x: 640,
        y: 200,
        text: "Hello & <b>",
        opacity: 0,
        keys: [
          { t: 1.4, opacity: 1, ease: "spring" },
          { t: 0.8, opacity: 0 },
        ],
      },
      { kind: "rect", x: 100, y: 100 },
      { kind: "image", x: 1040, y: 140, width: 180, src: "images/moon.png", alt: "The moon" },
    ];
    expect(a.run("add", { things })).toContain(
      `  </div>\n  <div class="thing text" id="title" style="left: 640px; top: 200px; opacity: 0">\n    <p>Hello &amp; &lt;b&gt;</p>\n    <span class="key" data-t="0.8" data-opacity="0"></span>\n    <span class="key" data-t="1.4" data-opacity="1" data-ease="spring"></span>\n  </div>\n  <div class="thing" id="r1" style="left: 100px; top: 100px; width: 120px; height: 120px; background: #3b7cf0"></div>\n  <div class="thing image" id="i1" style="left: 1040px; top: 140px; width: 180px">\n    <img src="images/moon.png" alt="The moon">\n  </div>\n</main>`
    );
    expect(a.run("add", { things: [{ kind: "ellipse", id: "dot", x: 1, y: 1 }] })).toBe('REFUSED: The stage has a thing "dot" already.');
    expect(a.run("add", { things: [{ kind: "rect", x: 1, y: 1, keys: [{ t: 0, x: 5 }] }] })).toContain(
      "the thing's own style is the thing at 0 s"
    );
    // A dropped image: its own size, half the stage wide at most, around the point; the second of two a little further.
    expect(a.run("add", { file: { src: "images/moon.png", width: 2000, height: 1000 }, x: 100, y: 200, index: 1 })).toContain(
      `  <div class="thing image" id="i2" style="left: 124px; top: 224px; width: 640px">\n    <img src="images/moon.png" alt="">\n  </div>`
    );
    expect(a.run("add", {})).toBe("REFUSED: add takes things, or a file.");
    // A value of null in a new thing's key is no value.
    expect(a.run("add", { things: [{ kind: "rect", x: 1, y: 1, keys: [{ t: 1, x: null, y: 2 }] }] })).toContain(
      '<span class="key" data-t="1" data-y="2"></span>'
    );
  });

  test("keys: a new key goes in time's order, more goes on the key at that time; a key is retimed and removed; a refusal says what is there", () => {
    const a = animation();
    const set = [
      { id: "dot", t: 0.4, y: 200 },
      { id: "dot", t: 0.8, y: 300, ease: "spring" },
      { id: "dot", t: 2, x: 100 },
    ];
    expect(a.run("keys", { set })).toContain(
      `${DOT}\n    <span class="key" data-t="0.4" data-y="200"></span>\n    <span class="key" data-t="0.8" data-x="960" data-y="300" data-ease="spring"></span>\n    <span class="key" data-t="2" data-x="100"></span>\n  </div>`
    );
    expect(
      a.run("keys", {
        move: [{ id: "dot", from: 0.8, to: 0.5 }],
        remove: [{ id: "dot", t: 2 }],
        set: [{ id: "dot", t: 0.4, y: null, opacity: 0.5 }],
      })
    ).toContain(
      `${DOT}\n    <span class="key" data-t="0.4" data-opacity="0.5"></span>\n    <span class="key" data-t="0.5" data-x="960" data-y="300" data-ease="spring"></span>\n  </div>`
    );
    // Two keys go later together, one to the time that the other leaves; a new key takes the time that is free then.
    expect(
      a.run("keys", {
        move: [
          { id: "dot", from: 0.4, to: 0.5 },
          { id: "dot", from: 0.5, to: 0.6 },
        ],
        set: [{ id: "dot", t: 0.4, x: 160 }],
      })
    ).toContain(
      `${DOT}\n    <span class="key" data-t="0.4" data-x="160"></span>\n    <span class="key" data-t="0.5" data-opacity="0.5"></span>\n    <span class="key" data-t="0.6" data-x="960" data-y="300" data-ease="spring"></span>\n  </div>`
    );
    expect(a.run("keys", { remove: [{ id: "dot", t: 0.7 }] })).toBe("REFUSED: dot has no key at 0.7 s: its keys are at 0.4, 0.5, 0.6.");
    expect(a.run("keys", { move: [{ id: "dot", from: 0.4, to: 0.5 }] })).toBe("REFUSED: dot has a key at 0.5 s already.");
    expect(a.run("keys", { set: [{ id: "sun", t: 1, x: 1 }] })).toBe('REFUSED: The stage has no thing "sun": it has dot.');
  });

  test("animate: a move pins the thing as it is at its start, and arrives; a ready-made entrance leaves each thing unseen from 0 s, one after another", () => {
    const a = animation();
    expect(a.run("animate", { moves: [{ id: "dot", at: 1.5, duration: 0.6, to: { y: 100, scale: 2 }, ease: "spring" }] })).toContain(
      `    <span class="key" data-t="0.8" data-x="960"></span>\n    <span class="key" data-t="1.5" data-y="360" data-scale="1"></span>\n    <span class="key" data-t="2.1" data-y="100" data-scale="2" data-ease="spring"></span>\n  </div>`
    );
    a.run("add", {
      things: [
        { kind: "rect", id: "one", x: 100, y: 500 },
        { kind: "rect", id: "two", x: 300, y: 500 },
      ],
    });
    expect(a.run("animate", { ids: ["one", "two"], preset: "slide-in-up", at: 0.4, stagger: 0.08 })).toContain(
      `  <div class="thing" id="one" style="left: 100px; top: 580px; width: 120px; height: 120px; background: #3b7cf0; opacity: 0">\n    <span class="key" data-t="0.4" data-y="580" data-opacity="0"></span>\n    <span class="key" data-t="0.9" data-y="500" data-opacity="1"></span>\n  </div>\n  <div class="thing" id="two" style="left: 300px; top: 580px; width: 120px; height: 120px; background: #3b7cf0; opacity: 0">\n    <span class="key" data-t="0.48" data-y="580" data-opacity="0"></span>\n    <span class="key" data-t="0.98" data-y="500" data-opacity="1"></span>\n  </div>`
    );
    // An exit starts as the thing is then, and changes nothing before.
    expect(a.run("animate", { ids: ["one"], preset: "pop-out", at: 2 })).toContain(
      `    <span class="key" data-t="2" data-scale="1" data-opacity="1"></span>\n    <span class="key" data-t="2.5" data-scale="0.6" data-opacity="0"></span>\n  </div>`
    );
    // A thing on its way to a key is not pinned before it: that would change the move it is in.
    expect(a.run("animate", { moves: [{ id: "one", at: 2.2, to: { scale: 2 } }] })).toBe(
      "REFUSED: one's scale is on its way to its key at 2.5 s: start at or after it, or remove that key first."
    );
    // Two moves of one thing in one call: the second starts from where the first arrives, whatever their order.
    const two = [
      { id: "two", at: 2, to: { y: 200 } },
      { id: "two", at: 1, to: { y: 100 } },
    ];
    expect(a.run("animate", { moves: two })).toContain(
      `    <span class="key" data-t="1" data-y="500"></span>\n    <span class="key" data-t="1.5" data-y="100"></span>\n    <span class="key" data-t="2" data-y="100"></span>\n    <span class="key" data-t="2.5" data-y="200"></span>\n  </div>`
    );
    // An entrance of a thing that has moved before changes nothing before its start: it is away from then, held.
    expect(a.run("animate", { ids: ["dot"], preset: "pop-in", at: 2.2 })).toContain(
      `${DOT}\n    <span class="key" data-t="0.8" data-x="960"></span>\n    <span class="key" data-t="1.5" data-y="360" data-scale="1"></span>\n    <span class="key" data-t="2.1" data-y="100" data-scale="2" data-ease="spring"></span>\n    <span class="key" data-t="2.2" data-scale="1.2" data-opacity="0" data-ease="hold"></span>\n    <span class="key" data-t="2.7" data-scale="2" data-opacity="1" data-ease="spring"></span>\n  </div>`
    );
    // A thing that is unseen already has no exit to make.
    expect(a.run("animate", { ids: ["one"], preset: "fade-out", at: 2.6 })).not.toContain('data-t="2.6"');
    expect(a.run("animate", { ids: ["one"], preset: "wobble" })).toStartWith(
      "REFUSED: The ready-made motions are fade-in, fade-out, slide-in-up,"
    );
  });

  test("change, set_stage and delete: the thing at every time, the stage, and a thing gone with its keys", () => {
    const a = animation();
    a.run("add", { things: [{ kind: "text", id: "title", x: 640, y: 200, text: "Hello" }] });
    expect(
      a.run("change", {
        things: [
          { id: "title", text: "Good morning", fill: "#123", x: 600, size: 64 },
          { id: "dot", fill: "red", rotate: 15 },
        ],
      })
    ).toContain(
      `  <div class="thing round" id="dot" style="left: 160px; top: 360px; width: 72px; height: 72px; background: red; rotate: 15deg">\n    <span class="key" data-t="0.8" data-x="960"></span>\n  </div>\n  <div class="thing text" id="title" style="left: 600px; top: 200px; font-size: 64px; color: #123">\n    <p>Good morning</p>\n  </div>`
    );
    expect(a.run("change", { things: [{ id: "dot", text: "x" }] })).toBe("REFUSED: dot is no text: only a text has words.");
    expect(a.run("set_stage", { width: 1080, height: 1080, duration: 5, loop: false, background: "#eef" })).toStartWith(
      '<main class="stage" style="--w: 1080px; --h: 1080px; background: #eef" data-duration="5">'
    );
    // A ; in a value's brackets or quotes is the value's own: the next edit keeps it whole.
    a.run("set_stage", { background: 'url("data:image/png;base64,AA")' });
    expect(a.run("set_stage", { duration: 4 })).toStartWith(
      `<main class="stage" style="--w: 1080px; --h: 1080px; background: url(&quot;data:image/png;base64,AA&quot;)" data-duration="4">`
    );
    a.run("set_stage", { background: "#eef", duration: 5 });
    // Past a limit an edit is refused: nothing is dropped.
    expect(a.run("set_stage", { width: 1921 })).toBe("REFUSED: A stage is 1920 by 1080 px at most.");
    expect(a.run("set_stage", { duration: 61 })).toBe("REFUSED: An animation is 60 s long at most.");
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ kind: "rect", x: i, y: 1 }));
    expect(a.run("add", { things: many(199) })).toBe("REFUSED: A stage holds 200 things at most: this would make 201.");
    const keys = Array.from({ length: 2000 }, (_, i) => ({ id: "dot", t: 1 + i / 50, x: i }));
    expect(a.run("keys", { set: keys })).toBe("REFUSED: An animation holds 2000 keys at most: this would make 2001.");
    // (A key that the same edit removes does not count.)
    expect(a.run("keys", { set: keys, remove: [{ id: "dot", t: 0.8 }] })).not.toContain("REFUSED");
    expect(a.run("delete", { ids: ["dot"] })).toStartWith(
      '<main class="stage" style="--w: 1080px; --h: 1080px; background: #eef" data-duration="5">\n  <div class="thing text" id="title"'
    );
  });
});

describe("an animation's keyframes", () => {
  test("each property goes between its own keys from the thing at 0 s, with the ease of the key it arrives at, and stays at its last key", () => {
    const base = { x: 160, y: 360, scale: 1, rotate: 0, opacity: 0 };
    const keys = [
      { t: 1.5, opacity: 1, ease: "spring" },
      { t: 0.75, x: 960, opacity: 0 },
      { t: 9, x: 0 }, // After the end: not played.
    ];
    expect(tracks(base, keys, 3)).toEqual({
      left: [
        { offset: 0, left: "160px", easing: easing("out") },
        { offset: 0.25, left: "960px", easing: "linear" },
        { offset: 1, left: "960px", easing: "linear" },
      ],
      opacity: [
        { offset: 0, opacity: "0", easing: easing("out") },
        { offset: 0.25, opacity: "0", easing: easing("spring") },
        { offset: 0.5, opacity: "1", easing: "linear" },
        { offset: 1, opacity: "1", easing: "linear" },
      ],
    });
    expect(easing("cubic-bezier(0.3, 0, 0, 1)")).toBe("cubic-bezier(0.3, 0, 0, 1)");
  });

  test("a page over a limit is said in words, at the numbers that the edits refuse; one at the limits says nothing", () => {
    expect(over({ width: 1920, height: 1080, duration: 60, things: 200, keys: 2000 })).toEqual([]);
    expect(over({ width: 1921, height: 720, duration: 61, things: 201, keys: 2001 })).toEqual([
      "a stage of 1921 by 720 px, of 1920 by 1080",
      "61 s, of 60",
      "201 things, of 200",
      "2001 keys, of 2000",
    ]);
  });
});
