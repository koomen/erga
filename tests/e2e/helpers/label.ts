// A control's hover label as a person sees it over what is under it (client/inline/tip.css): two pictures of the label's
// place, one with the pointer on the control and one without, and what they show.
import type { Page } from "playwright-core";
import { until } from "./fixtures";

type Rgb = [number, number, number];

const luminance = ([r, g, b]: Rgb) => {
  const lin = (v: number) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
};
const contrast = (a: Rgb, b: Rgb) => {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};

/** The pixels of the window's part `clip`, row by row. */
async function picture(page: Page, clip: { x: number; y: number; width: number; height: number }) {
  const png = (await page.screenshot({ clip })).toString("base64");
  const data = await page.evaluate(async (b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const bmp = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const g = new OffscreenCanvas(bmp.width, bmp.height).getContext("2d")!;
    g.drawImage(bmp, 0, 0);
    return Array.from(g.getImageData(0, 0, bmp.width, bmp.height).data);
  }, png);
  const px: Rgb[] = [];
  for (let i = 0; i < data.length; i += 4) px.push([data[i], data[i + 1], data[i + 2]]);
  return px;
}

/** The most common colour of `px`. */
function groundOf(px: Rgb[]): Rgb {
  const counts = new Map<string, number>();
  for (const p of px) counts.set(p.join(), (counts.get(p.join()) ?? 0) + 1);
  return [...counts]
    .sort((a, b) => b[1] - a[1])[0][0]
    .split(",")
    .map(Number) as Rgb;
}

/**
 * The label of `selector` as it shows under it, over the page: its place (centred under the control, 6px below, moved by
 * --tip-shift; 3px in from its edges: its corners and its shadow are not its ground), with the pointer on the control
 * and without. `under`: whether something shows in that place without it (text or a picture: its strongest contrast
 * with the ground there); `text`: its words' contrast with its own ground; `through`: the share of what is under it that
 * still shows through, as it was (0: none); `right`: its right side, in the window; `shift`: how far it moved to stay in its room; `tone`:
 * its ground's luminance (0 black, 1 white).
 */
export async function labelOver(page: Page, selector: string) {
  const el = page.locator(selector);
  const box = (await el.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await until(() => el.evaluate((e) => getComputedStyle(e, "::after").opacity == "1"), 2_000, `${selector}'s label`);
  const place = await el.evaluate((e) => {
    const r = e.getBoundingClientRect(),
      cs = getComputedStyle(e, "::after"),
      [w, h] = [parseFloat(cs.width), parseFloat(cs.height)],
      shift = parseFloat(e.style.getPropertyValue("--tip-shift")) || 0;
    return { x: r.left + r.width / 2 - w / 2 + shift, y: r.bottom + 6, w, h, shift };
  });
  const clip = { x: place.x + 3, y: place.y + 3, width: place.w - 6, height: place.h - 6 };
  const shown = await picture(page, clip);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height + 200);
  await until(() => el.evaluate((e) => getComputedStyle(e, "::after").opacity == "0"), 2_000, `${selector}'s label gone`);
  const bare = await picture(page, clip);
  const [ground, bareGround] = [groundOf(shown), groundOf(bare)];
  const beneath = bare.flatMap((p, i) => (contrast(p, bareGround) > 1.5 ? [i] : []));
  return {
    under: Math.max(...bare.map((p) => contrast(p, bareGround))),
    text: Math.max(...shown.map((p) => contrast(p, ground))),
    through: beneath.filter((i) => contrast(shown[i], bare[i]) < 1.5).length / Math.max(1, beneath.length),
    right: place.x + place.w,
    shift: place.shift,
    tone: luminance(ground),
  };
}
