// A 3D scene's plain picture, for a browser that has no WebGL (Erga's own, which takes an agent's pictures, is one):
// each object as the box it fills, in its colour, seen from the camera's place. scene.js paints what this answers on a
// 2D canvas. It is a sketch of where things are and how large, not of how they look: no finish, no shadow, no model's
// own shape (a ball is a circle).
//
// faces() is pure: it reads objects and a camera, and answers shapes to paint, the farthest first. It imports no file.

const rad = (deg) => (deg * Math.PI) / 180;
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a) => {
  const l = Math.hypot(...a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
/** A point turned about the origin by x, y and z degrees, as the scene turns an object (z first, then x, then y). */
function turned([x, y, z], [rx, ry, rz]) {
  let c = Math.cos(rad(rz)),
    s = Math.sin(rad(rz));
  [x, y] = [x * c - y * s, x * s + y * c];
  c = Math.cos(rad(rx));
  s = Math.sin(rad(rx));
  [y, z] = [y * c - z * s, y * s + z * c];
  c = Math.cos(rad(ry));
  s = Math.sin(rad(ry));
  [x, z] = [x * c + z * s, -x * s + z * c];
  return [x, y, z];
}
/** A box's six faces, each four corners (by their signs), with the way it faces. */
const SIDES = [
  [
    [0, 1, 0],
    [
      [-1, 1, -1],
      [-1, 1, 1],
      [1, 1, 1],
      [1, 1, -1],
    ],
  ],
  [
    [0, -1, 0],
    [
      [-1, -1, -1],
      [1, -1, -1],
      [1, -1, 1],
      [-1, -1, 1],
    ],
  ],
  [
    [1, 0, 0],
    [
      [1, -1, -1],
      [1, 1, -1],
      [1, 1, 1],
      [1, -1, 1],
    ],
  ],
  [
    [-1, 0, 0],
    [
      [-1, -1, -1],
      [-1, -1, 1],
      [-1, 1, 1],
      [-1, 1, -1],
    ],
  ],
  [
    [0, 0, 1],
    [
      [-1, -1, 1],
      [1, -1, 1],
      [1, 1, 1],
      [-1, 1, 1],
    ],
  ],
  [
    [0, 0, -1],
    [
      [-1, -1, -1],
      [-1, 1, -1],
      [1, 1, -1],
      [1, -1, -1],
    ],
  ],
];
/** Where the light comes from: over the camera's left shoulder. */
const LIGHT = unit([-0.5, 1, 0.6]);

/**
 * What to paint for `objects` (each { id, kind, name, at, size, turn, color }: at its bottom centre, size the box it
 * fills, turn in degrees) from `camera` ({ at, look, fov: degrees, up and down }) on a canvas of `width` by `height`:
 * the farthest first, each { id, color, shade (0 dark to 1), points (a face's corners in px) } or, for a ball,
 * { id, color, shade, circle: [x, y, r] }; and each object's name with the point over it ({ id, name, at: [x, y] }).
 * What is behind the camera is left out.
 */
export function faces(objects, camera, width, height) {
  const fwd = unit(sub(camera.look, camera.at)),
    right = unit(cross(fwd, [0, 1, 0])),
    up = cross(right, fwd),
    f = height / 2 / Math.tan(rad(camera.fov) / 2);
  /** A point of the scene on the canvas: [x, y, how far in front of the camera]. */
  const seen = (p) => {
    const d = sub(p, camera.at),
      z = dot(d, fwd);
    return [width / 2 + (dot(d, right) / z) * f, height / 2 - (dot(d, up) / z) * f, z];
  };
  const out = [],
    names = [];
  for (const o of objects) {
    const [w, h, d] = o.size ?? [1, 1, 1],
      turn = o.turn ?? [0, 0, 0],
      mid = [o.at[0], o.at[1] + h / 2, o.at[2]];
    const top = seen([mid[0], mid[1] + h / 2, mid[2]]);
    if (top[2] > 0.05) names.push({ id: o.id, name: o.name, at: [top[0], top[1]] });
    if (o.kind == "ball") {
      const c = seen(mid);
      if (c[2] > 0.05)
        out.push({ id: o.id, color: o.color, shade: 0.85, circle: [c[0], c[1], (Math.max(w, h, d) / 2 / c[2]) * f], far: c[2] });
      continue;
    }
    for (const [normal, corners] of SIDES) {
      const n = turned(normal, turn),
        pts = corners.map(([x, y, z]) => {
          const p = turned([(x * w) / 2, (y * h) / 2, (z * d) / 2], turn);
          return [mid[0] + p[0], mid[1] + p[1], mid[2] + p[2]];
        });
      const centre = pts.reduce((a, p) => [a[0] + p[0] / 4, a[1] + p[1] / 4, a[2] + p[2] / 4], [0, 0, 0]);
      // (A face that looks away from the camera is not painted; a plane, which has no height, shows both of its sides.)
      if (h > 0 && dot(n, sub(centre, camera.at)) >= 0) continue;
      if (h == 0 && normal[1] != 1) continue;
      const on = pts.map(seen);
      if (on.some((p) => p[2] <= 0.05)) continue;
      out.push({
        id: o.id,
        color: o.color,
        shade: 0.55 + 0.45 * Math.max(0, dot(n, LIGHT)),
        points: on.map(([x, y]) => [x, y]),
        far: Math.hypot(...sub(centre, camera.at)),
      });
    }
  }
  out.sort((a, b) => b.far - a.far);
  return { shapes: out.map(({ far: _far, ...s }) => s), names };
}
