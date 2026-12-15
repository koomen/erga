// talk/flight.js: the talk's geometry (talk.js): the camera's path from one place to another (fly), and the dotted
// path's lines from stop to stop. Pure.

import { turn } from "../stage.js";

/**
 * The path from camera a to camera b: van Wijk and Nuij's smooth zoom and pan, which pulls back a little on a long
 * move so that the pan stays slow on the screen (`vw`: the view's width in px; `RHO`: how far it pulls back, 0 not at
 * all). S is the path's length.
 */
export function glide(a, b, vw, RHO) {
  const w0 = vw / a.s,
    w1 = vw / b.s,
    dx = b.x - a.x,
    dy = b.y - a.y,
    d = Math.hypot(dx, dy),
    r2 = RHO * RHO;
  if (d < 1) {
    const S = Math.abs(Math.log(w1 / w0)) / RHO;
    return { S, at: (t) => ({ x: a.x + dx * t, y: a.y + dy * t, s: a.s * (b.s / a.s) ** t }) };
  }
  const b0 = (w1 * w1 - w0 * w0 + r2 * r2 * d * d) / (2 * w0 * r2 * d),
    b1 = (w1 * w1 - w0 * w0 - r2 * r2 * d * d) / (2 * w1 * r2 * d);
  // (ln(√(b² + 1) − b) is −asinh(b): written so, it keeps its digits where a small stop is far from a large one.)
  const r0 = -Math.asinh(b0),
    r1 = -Math.asinh(b1),
    S = (r1 - r0) / RHO;
  return {
    S,
    at: (t) => {
      const r = RHO * t * S + r0,
        u = (w0 / (r2 * d)) * (Math.cosh(r0) * Math.tanh(r) - Math.sinh(r0));
      return { x: a.x + u * dx, y: a.y + u * dy, s: (vw * Math.cosh(r)) / (w0 * Math.cosh(r0)) };
    },
  };
}

/** The middle of a box. */
export const middle = (b) => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });

/** The dotted path from each stop's edge to the next one's, in their order: one line for each (none into a zoom-in: it is inside its stop). */
export function pathD(boxes) {
  /** Where the line from a's middle towards (x, y) leaves a, and a little further; null if (x, y) is inside a. */
  const edge = (a, x, y) => {
    const m = middle(a),
      d = turn(x - m.x, y - m.y, -a.r),
      t = Math.min(a.w / 2 / Math.max(1e-6, Math.abs(d.x)), a.h / 2 / Math.max(1e-6, Math.abs(d.y)));
    if (t >= 1) return null;
    const k = Math.min(1, t + 34 / Math.hypot(x - m.x, y - m.y));
    return [m.x + (x - m.x) * k, m.y + (y - m.y) * k];
  };
  const f = (n) => n.toFixed(1);
  const d = [];
  for (let i = 0; i < boxes.length - 1; i++) {
    const a = boxes[i],
      b = boxes[i + 1],
      from = edge(a, middle(b).x, middle(b).y),
      to = edge(b, middle(a).x, middle(a).y);
    if (!from || !to) continue;
    const dx = to[0] - from[0],
      dy = to[1] - from[1],
      bend = 0.14;
    d.push([
      i + 1,
      `M${f(from[0])} ${f(from[1])}C${f(from[0] + dx / 3 - dy * bend)} ${f(from[1] + dy / 3 + dx * bend)} ${f(to[0] - dx / 3 - dy * bend)} ${f(to[1] - dy / 3 + dx * bend)} ${f(to[0])} ${f(to[1])}`,
    ]);
  }
  return d;
}
