// Every frame a page paints, as a script reads it: after the frame's scripts and its layout, just before its paint
// (where a ResizeObserver's call comes: an element that changes its width in each frame calls it).

/**
 * A script for the page (`root`: where its tick goes) that reads `read` on every frame from now, a frame like the one
 * before it left out, each with when it was (`at`). It waits for its first frame; `window.__frames()` stops it and
 * gives them all.
 */
export const watchFrames = (root: string, read: string) => `(() => {
  const seen = [], tick = document.createElement("i");
  tick.style.cssText = "position:fixed;left:-9px;top:0;height:1px;width:1px;visibility:hidden";
  let last = "", at = 0, n = 0, on = true, first;
  const look = () => {
    const now = JSON.stringify(${read});
    if (now != last) seen.push({ at, ...JSON.parse((last = now)) });
    first();
  };
  const ro = new ResizeObserver(look);
  const frame = (t) => {
    if (!on) return;
    at = performance.timeOrigin + t;
    tick.style.width = (++n % 2) + 1 + "px";
    requestAnimationFrame(frame);
  };
  (${root}).append(tick);
  ro.observe(tick);
  requestAnimationFrame(frame);
  window.__frames = () => { look(); on = false; ro.disconnect(); tick.remove(); return seen; };
  // (Back once it has its first frame: the picture before what comes next.)
  return new Promise((r) => (first = r));
})()`;
