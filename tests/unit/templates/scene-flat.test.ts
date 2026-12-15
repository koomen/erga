// A 3D scene's plain picture, for a browser with no WebGL (templates/shared/scene/flat.js): where each object's box
// falls on the canvas from a camera, which faces show, and that what is nearer is painted later.
import { expect, test } from "bun:test";

type Shape = { id: string; color: string; shade: number; points?: number[][]; circle?: number[] };
type Flat = {
  faces(
    objects: unknown[],
    camera: unknown,
    width: number,
    height: number
  ): { shapes: Shape[]; names: { id: string; name: string; at: number[] }[] };
};
const { faces }: Flat = await import("../../../templates/shared/scene/flat.js" as string);

const box = (id: string, at: number[], size = [1, 1, 1], more = {}) => ({ id, kind: "box", name: id, at, size, color: "#2552cc", ...more });
const round = (p: number[]) => p.map((n) => Math.round(n));

test("a box straight ahead shows one face, as large as its distance makes it, with its name over it", () => {
  // A camera 5 m in front of a 1 m cube's middle, 90 degrees up and down, on a canvas 400 high: 1 m at 4.5 m is 400 / 9 px.
  const { shapes, names } = faces([box("a", [0, -0.5, 0])], { at: [0, 0, 5], look: [0, 0, 0], fov: 90 }, 600, 400);
  expect(shapes.map((s) => s.id)).toEqual(["a"]);
  expect(shapes[0].points?.map(round)).toEqual([
    [278, 222],
    [322, 222],
    [322, 178],
    [278, 178],
  ]);
  expect(names).toEqual([{ id: "a", name: "a", at: [300, 180] }]);
});

test("from above and beside, three faces show, the top the lightest; a nearer object is painted after a farther one", () => {
  const { shapes } = faces([box("near", [0, 0, 2]), box("far", [0, 0, -2])], { at: [3, 3, 6], look: [0, 0.5, 0], fov: 40 }, 600, 400);
  expect(shapes.map((s) => s.id)).toEqual(["far", "far", "far", "near", "near", "near"]);
  const near = shapes.filter((s) => s.id == "near");
  expect(Math.max(...near.map((s) => s.shade))).toBe(
    near.find((s) => Math.min(...s.points!.map((p) => p[1])) == Math.min(...near.flatMap((s) => s.points!.map((p) => p[1]))))!.shade
  );
});

test("a turned box turns its faces; a ball is a circle; a plane shows from below too; what is behind the camera is left out", () => {
  const cam = { at: [0, 0.5, 5], look: [0, 0.5, 0], fov: 40 };
  const straight = faces([box("a", [0, 0, 0])], cam, 600, 400).shapes,
    turned = faces([box("a", [0, 0, 0], [1, 1, 1], { turn: [0, 45, 0] })], cam, 600, 400).shapes;
  expect([straight.length, turned.length]).toEqual([1, 2]);
  const ball = faces([{ id: "b", kind: "ball", name: "b", at: [0, 0, 0], size: [1, 1, 1], color: "red" }], cam, 600, 400).shapes;
  expect(ball).toHaveLength(1);
  expect(round(ball[0].circle!)).toEqual([300, 200, 55]);
  const plane = { id: "p", kind: "plane", name: "p", at: [0, 2, 0], size: [2, 0, 2], color: "grey" };
  expect(faces([plane], cam, 600, 400).shapes).toHaveLength(1);
  expect(faces([box("behind", [0, 0, 9])], cam, 600, 400)).toEqual({ shapes: [], names: [] });
});

test("a turn's y is where the object faces, about the upright line: x and z tilt it first", () => {
  // A box 1 wide, 2 high and 4 deep, tipped by a quarter (x) and faced to the side (y): from the front, 2 wide and 4 high.
  const tipped = box("a", [0, -1, 0], [1, 2, 4], { turn: [90, 90, 0] });
  const all = faces([tipped], { at: [0, 0, 40], look: [0, 0, 0], fov: 40 }, 600, 400).shapes.flatMap((s) => s.points!);
  const span = (i: number) => Math.max(...all.map((p) => p[i])) - Math.min(...all.map((p) => p[i]));
  expect(Math.round((span(1) / span(0)) * 10) / 10).toBe(2);
});
