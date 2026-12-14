// talk/picture.js: a stop's small picture, for the steps' list (talk.js, window.ergaSteps.image).

/**
 * A small picture of a stop (`el`; `b`: its box on the canvas), drawn from the page: its ground, and each block of text
 * and image at its place and size, but those in `hide` (the builds that a step does not show yet).
 */
export function picture(el, b, { width, height }, hide = [], pictures = true) {
  if (!el) return null;
  const k = Math.min(width / b.w, height / b.h),
    c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(b.w * k));
  c.height = Math.max(1, Math.round(b.h * k));
  const g = c.getContext("2d");
  if (!g) return null;
  const ground = [el, document.body, document.documentElement]
    .map((e) => getComputedStyle(e).backgroundColor)
    .find((v) => !/^(transparent|rgba\(0, 0, 0, 0\))$/.test(v));
  g.fillStyle = ground ?? "#fff";
  g.fillRect(0, 0, c.width, c.height);
  /** An element's place in the stop, as it is laid out (the camera does not count). */
  const placeOf = (e) => {
    let x = 0,
      y = 0;
    for (let n = e; n && n != el; n = n.offsetParent) {
      x += n.offsetLeft;
      y += n.offsetTop;
    }
    return { x: x * k, y: y * k };
  };
  const hidden = (e) => hide.some((h) => h.contains(e));
  for (const img of pictures ? el.querySelectorAll("img") : []) {
    // (An image from another site would close the picture to the page: it stays out. One written in the page itself,
    // a data: address, is the page's own.)
    const from = new URL(img.currentSrc || img.src, location.href);
    if (hidden(img) || !img.complete || !img.naturalWidth || (from.protocol != "data:" && from.origin != location.origin)) continue;
    const p = placeOf(img);
    g.drawImage(img, p.x, p.y, img.offsetWidth * k, img.offsetHeight * k);
  }
  try {
    g.getImageData(0, 0, 1, 1);
  } catch {
    // (A browser that closes the picture for an image all the same: the picture has the words alone.)
    return picture(el, b, { width, height }, hide, false);
  }
  g.textBaseline = "top";
  for (const t of el.querySelectorAll("h1, h2, h3, h4, p, li")) {
    if (hidden(t)) continue;
    const cs = getComputedStyle(t),
      size = Number.parseFloat(cs.fontSize),
      line = (Number.parseFloat(cs.lineHeight) || size * 1.3) * k,
      p = placeOf(t),
      w = t.offsetWidth * k;
    g.font = `${cs.fontStyle} ${cs.fontWeight} ${size * k}px ${cs.fontFamily}`;
    g.fillStyle = cs.color;
    let row = "",
      y = p.y + (line - size * k) / 2;
    for (const word of (t.textContent ?? "").trim().split(/\s+/)) {
      const longer = row ? row + " " + word : word;
      if (row && g.measureText(longer).width > w) {
        g.fillText(row, p.x, y);
        y += line;
        row = word;
      } else row = longer;
    }
    if (row) g.fillText(row, p.x, y);
  }
  return c;
}
