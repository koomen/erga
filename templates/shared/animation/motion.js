// motion.js: an animation's keys as Web Animations keyframes. No DOM: the player (player.js) reads the page and plays
// what this file makes. A thing has five properties that move (x, y, scale, rotate, opacity). Each goes between its
// own keys: from the thing at 0 s (its style) to its first key, then from key to key, and it stays at its last one.
// The ease of a move is on the key it arrives at.

export const PROPS = ["x", "y", "scale", "rotate", "opacity"];
/** The CSS property that each one animates, and its unit. x and y are the thing's centre: left and top. */
const CSS_OF = { x: ["left", "px"], y: ["top", "px"], scale: ["scale", ""], rotate: ["rotate", "deg"], opacity: ["opacity", ""] };

/**
 * What of a page is over an animation's limits, in words. (The page's edits refuse to go past them, templates/animation/
 * api.js with the same numbers; a page that was written past them plays as it is, and its editor says this.)
 */
export const over = ({ width, height, duration, things, keys }) =>
  [
    (width > 1920 || height > 1080) && `a stage of ${width} by ${height} px, of 1920 by 1080`,
    duration > 60 && `${duration} s, of 60`,
    things > 200 && `${things} things, of 200`,
    keys > 2000 && `${keys} keys, of 2000`,
  ].filter(Boolean);

/** A thing at 0 s, from its own style: what its first move starts from. */
export const baseOf = (s) => ({
  x: Number.parseFloat(s.left) || 0,
  y: Number.parseFloat(s.top) || 0,
  scale: s.scale == "" ? 1 : Number(s.scale),
  rotate: Number.parseFloat(s.rotate) || 0,
  opacity: s.opacity == "" ? 1 : Number(s.opacity),
});

/** A spring as a CSS linear() curve: a little too far, then settled, in the move's own length. */
function spring() {
  const points = 24,
    damp = 5,
    turn = 8.66;
  const at = (t) => 1 - Math.exp(-damp * t) * (Math.cos(turn * t) + (damp / turn) * Math.sin(turn * t));
  const ys = Array.from({ length: points + 1 }, (_, i) => (i == points ? 1 : Math.round(at(i / points) * 1000) / 1000));
  return `linear(${ys.join(", ")})`;
}
const EASE = {
  linear: "linear",
  in: "cubic-bezier(0.55, 0, 1, 0.45)",
  out: "cubic-bezier(0.22, 1, 0.36, 1)",
  "in-out": "cubic-bezier(0.65, 0, 0.35, 1)",
  spring: spring(),
  hold: "steps(1, end)",
};
/** A key's ease as a CSS easing: one of the six names (none: out), or a CSS easing as written. */
export const easing = (name) => EASE[name || "out"] ?? name;

/**
 * The keyframes of each property that has a key, by CSS property: { left: [{ offset, left, easing }, …], … }.
 * `base` is the thing at 0 s ({ x, y, scale, rotate, opacity }), `keys` its keys ({ t, x?, …, ease? }) in any order,
 * `duration` the animation's length in seconds. A key after the end is not played.
 */
export function tracks(base, keys, duration) {
  const sorted = keys.filter((k) => k.t > 0 && k.t <= duration).sort((a, b) => a.t - b.t);
  const out = {};
  for (const p of PROPS) {
    const mine = sorted.filter((k) => typeof k[p] == "number");
    if (!mine.length) continue;
    const [css, unit] = CSS_OF[p];
    const frames = [{ offset: 0, [css]: base[p] + unit, easing: easing(mine[0].ease) }];
    mine.forEach((k, i) =>
      frames.push({ offset: k.t / duration, [css]: k[p] + unit, easing: mine[i + 1] ? easing(mine[i + 1].ease) : "linear" })
    );
    const last = frames[frames.length - 1];
    if (last.offset < 1) frames.push({ ...last, offset: 1 });
    out[css] = frames;
  }
  return out;
}
