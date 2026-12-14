// talk/flight.js: the camera's path from one place to another (talk.js, fly). Pure.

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
