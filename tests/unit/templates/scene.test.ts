// The 3D Scene template's own edits (templates/scene/api.js): each answer, made one change to the page's source as
// Erga makes it (contracts/page/ops.ts). Agents call these; the page draws what they leave.
import { readFileSync } from "node:fs";
import { expect, test } from "bun:test";
import { applyChanges, planPageOps } from "../../../contracts/page/ops";

type Api = { edits: { name: string }[]; apply(html: string, edit: string, input: unknown): unknown };
const api: Api = (await import("../../../templates/scene/api.js" as string)).default;
const page = readFileSync(new URL("../../../templates/scene/index.html", import.meta.url), "utf8");

/** The page after an edit; or the edit's refusal. */
function made(html: string, edit: string, input: unknown): string {
  const answer = api.apply(html, edit, input) as { refused?: string };
  if (!Array.isArray(answer)) return `REFUSED: ${answer.refused}`;
  const plan = planPageOps(html, answer as never);
  if ("error" in plan) throw new Error(plan.error);
  return applyChanges(html, plan.changes);
}
/** The scene's objects, each as its <li> has it; and the scene's own open tag. */
const objects = (html: string) => [...html.matchAll(/^\s*(<li\b.*<\/li>)$/gm)].map((m) => m[1]);
const scene = (html: string) => /<ul class="scene"[^>]*>/.exec(html)?.[0];
const START = objects(page);
const NONE = "the objects are base, piece, sun, v1.";

test("the starter is a block on a base with a sun and a view, and the scene has six edits", () => {
  expect(START).toEqual([
    `<li id="base" class="cylinder matte" data-size="2.6 0.2 2.6" style="--color: #fffaf0">Base</li>`,
    `<li id="piece" class="box glossy" data-at="0 0.2 0" data-size="1 1.4 0.6" data-move="spin 8s" style="--color: #2552cc">Piece</li>`,
    `<li id="sun" class="light sun" data-at="-3 5 2" data-power="2">Sun</li>`,
    `<li id="v1" class="view" data-at="3 2 4" data-look="0 0.8 0">Front</li>`,
  ]);
  expect(api.edits.map((e) => e.name)).toEqual(["add", "change", "delete", "duplicate", "add_model", "set_scene"]);
});

test("add: a whole scene in one call, each object on the ground, on another or beside it; ids are given one time", () => {
  const after = made(page, "add", {
    objects: [
      { id: "table", kind: "cylinder", size: [2, 0.8, 2], at: [0, 0, -3], color: "#8a5a3c", name: 'A "table" & <more>' },
      { kind: "ball", on: "table", size: [0.4, 0.4, 0.4], finish: "glass" },
      { kind: "cone", beside: "table", move: "spin 6s" },
      { kind: "lamp", at: [0, 3, -3], power: 5 },
      { kind: "view", name: "Top" },
    ],
  });
  expect(objects(after).slice(START.length)).toEqual([
    `<li id="table" class="cylinder matte" data-at="0 0 -3" data-size="2 0.8 2" style="--color: #8a5a3c">A &quot;table&quot; &amp; &lt;more&gt;</li>`,
    `<li id="o1" class="ball glass" data-at="0 0.8 -3" data-size="0.4 0.4 0.4">Ball</li>`,
    `<li id="o2" class="cone matte" data-at="1.7 0 -3" data-size="1 1 1" data-move="spin 6s">Cone</li>`,
    `<li id="o3" class="light lamp" data-at="0 3 -3" data-power="5">Lamp</li>`,
    `<li id="o4" class="view" data-at="4 3 6" data-look="0 0.5 0">Top</li>`,
  ]);
  expect(scene(after)).toBe(`<ul class="scene" data-light="studio" data-ground="shadow" data-last="o4">`);
  // (A deleted object's number is not given again; nor is a number that a person gave by hand.)
  const again = made(made(after, "delete", { ids: ["o4", "o3"] }), "add", { objects: [{}] });
  expect(objects(again).at(-1)).toBe(`<li id="o5" class="box matte" data-at="0 0 0" data-size="1 1 1">Box</li>`);
  expect(objects(made(made(page, "add", { objects: [{ id: "o1" }] }), "add", { objects: [{}] })).at(-1)).toContain(`<li id="o2" `);
  expect(objects(made(page, "add", { objects: [{ id: "o1" }, {}] })).at(-1)).toContain(`<li id="o2" `);
  expect(made(page, "add", { objects: [{ id: "a" }, { id: "a" }] })).toBe(`REFUSED: The page has an element "a" already.`);
  // (The base has no data-at: it stands at the ground's middle.)
  expect(objects(made(page, "add", { objects: [{ on: "base" }] })).at(-1)).toContain(`data-at="0 0.2 0"`);
  expect(made(page, "add", { objects: [{ id: "piece" }] })).toBe(`REFUSED: The page has an element "piece" already.`);
  expect(made(page, "add", { objects: [{ on: "sky" }] })).toBe(`REFUSED: There's no object "sky": ${NONE}`);
  expect(made(page, "add", { objects: [{ on: "v1" }] })).toBe(`REFUSED: "v1" is a view: nothing stands on or beside it.`);
  expect(made(page, "add", { objects: [{ kind: "sun", color: "red" }] })).toBe(`REFUSED: color is for a shape: "sun" is a sun.`);
  expect(made(page, "add", { objects: [{ size: [1, 0, 1] }] })).toBe("REFUSED: size is over 0 (a plane's height may be 0).");
});

test("change: only the fields given, in each object's own <li>, for one object or several; delete; refusals name the objects", () => {
  const after = made(page, "change", {
    id: "piece",
    at: [1, 0, 2],
    turn: [0, 45, 0],
    color: "#b8892b",
    finish: "metal",
    move: "",
    name: "Brass",
  });
  expect(objects(after)[1]).toBe(
    `<li id="piece" class="box metal" data-at="1 0 2" data-size="1 1.4 0.6" style="--color: #b8892b" data-turn="0 45 0">Brass</li>`
  );
  expect([objects(after)[0], ...objects(after).slice(2)]).toEqual([START[0], ...START.slice(2)]);
  const both = objects(made(page, "change", { ids: ["base", "piece"], color: "teal" }));
  expect(both[0]).toBe(`<li id="base" class="cylinder matte" data-size="2.6 0.2 2.6" style="--color: teal">Base</li>`);
  expect(both[1]).toContain(`data-move="spin 8s" style="--color: teal">Piece</li>`);
  // (A look of the page's own, a class beside the finish, stays when the finish changes.)
  const velvet = page.replace(`class="box glossy"`, `class="box glossy velvet"`);
  expect(objects(made(velvet, "change", { id: "piece", finish: "matte" }))[1]).toContain(`class="box matte velvet"`);
  expect(objects(made(page, "change", { id: "v1", at: [0, 9, 0.1], look: [0, 0, 0] }))[3]).toBe(
    `<li id="v1" class="view" data-at="0 9 0.1" data-look="0 0 0">Front</li>`
  );
  expect(made(page, "change", { id: "v1", size: [1, 1, 1] })).toBe(`REFUSED: size is for a shape or a model: "v1" is a view.`);
  expect(made(page, "change", { id: "piece", at: [1, 2000, 0] })).toBe("REFUSED: at is three numbers, each -1000 to 1000.");
  expect(made(page, "change", { id: "piece", on: "piece" })).toBe(`REFUSED: "piece" can't stand on or beside itself.`);
  expect(made(page, "change", { color: "teal" })).toBe("REFUSED: Give id, or ids.");
  expect(objects(made(page, "delete", { ids: ["piece", "v1"] }))).toEqual([START[0], START[2]]);
  expect(made(page, "delete", { ids: ["piece", "nope"] })).toBe(`REFUSED: There's no object "nope": ${NONE}`);
});

test("duplicate: a copy beside the object, with its look and motion and an id of its own", () => {
  const after = made(page, "duplicate", { id: "piece" });
  expect(objects(after)).toEqual([
    START[0],
    START[1],
    `<li id="o1" class="box glossy" data-at="1.2 0.2 0" data-size="1 1.4 0.6" data-move="spin 8s" style="--color: #2552cc">Piece</li>`,
    ...START.slice(2),
  ]);
  expect(scene(after)).toContain(`data-last="o1"`);
  // (The base has no data-at: the copy gets one. A copy of a copy takes the next number.)
  expect(objects(made(after, "duplicate", { id: "base" }))[1]).toBe(
    `<li id="o2" class="cylinder matte" data-size="2.6 0.2 2.6" style="--color: #fffaf0" data-at="2.8 0 0">Base</li>`
  );
  expect(made(page, "duplicate", { id: "nope" })).toBe(`REFUSED: There's no object "nope": ${NONE}`);
});

test("add_model: a .glb of the document, with its own shape unless a size is given, or in an object's place; set_scene", () => {
  const after = made(page, "add_model", { src: "files/chair.glb", beside: "base", clip: "Rock" });
  expect(objects(after).at(-1)).toBe(`<li id="o1" class="model" data-at="2 0 0" data-clip="Rock" data-src="files/chair.glb">chair</li>`);
  // (Nothing stands on a model whose size only the page knows.)
  expect(made(after, "add", { objects: [{ on: "o1" }] })).toBe(
    `REFUSED: "o1" is a model with no size of its own: give it a size first (ergaScene.info() has the size it shows at).`
  );
  // In the block's place: its id, name, place and size.
  expect(objects(made(page, "add_model", { src: "files/vase.glb", replace: "piece" }))).toEqual([
    START[0],
    `<li id="piece" class="model" data-at="0 0.2 0" data-size="1 1.4 0.6" data-src="files/vase.glb">Piece</li>`,
    ...START.slice(2),
  ]);
  expect(made(page, "add_model", { src: "files/vase.glb", replace: "v1" })).toBe(
    `REFUSED: "v1" is a view: a model takes the place of a shape or a model.`
  );
  expect(made(page, "add_model", { src: "../other/robot.glb" })).toBe(
    "REFUSED: src is the path of a .glb file of the document, from the page: files/robot.glb."
  );
  // A step up written with %, which a browser reads as "..", a path from the site's top, a backslash, a broken %.
  for (const src of [
    "files/%2e%2e/%2E%2e/other/x.glb",
    "files/..%2fx.glb",
    "%2fother/x.glb",
    "files/%5cx.glb",
    "files/%zz.glb",
    "files/robot.gltf",
  ])
    expect(made(page, "add_model", { src })).toMatch(/^REFUSED: src is the path of a \.glb file/);
  // A file that a person dropped has its address as Erga gives it: a space in its name, two dots in it.
  expect(objects(made(page, "add_model", { at: [1, 0, 2], src: "files/My%20chair..v2.glb", name: "My chair" })).at(-1)).toBe(
    `<li id="o1" class="model" data-at="1 0 2" data-src="files/My%20chair..v2.glb">My chair</li>`
  );
  expect(made(page, "add_model", { src: "files/robot.glb", color: "red" })).toBe(`REFUSED: color is for a shape: "model" is a model.`);
  const set = made(page, "set_scene", { light: "night", ground: "grid", background: "#15171c" });
  expect(scene(set)).toBe(`<ul class="scene" data-light="night" data-ground="grid" data-background="#15171c">`);
  expect(scene(made(set, "set_scene", { background: "" }))).toBe(`<ul class="scene" data-light="night" data-ground="grid">`);
  expect(made(page, "set_scene", {})).toBe("REFUSED: Give light, ground or background.");
});
