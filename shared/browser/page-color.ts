// The same cutoffs for text on dark glass and the extra tint on nearly white glass.
export const DARK = 0.45,
  WHITE = 0.95;

/** No background, or zero alpha in computed rgba(…) or modern CSS (… / 0). */
export function clearColor(color: string) {
  return !color || color == "transparent" || /^(?:rgba\(.*,|.*\/)\s*0\)$/.test(color);
}

let pixel: OffscreenCanvasRenderingContext2D | null;

/** rgb() already gives bytes. Let the browser convert other spaces (including color-mix's color(srgb …)) to sRGB. */
export function brightness(color: string): number | undefined {
  if (clearColor(color)) return;
  let rgb: number[] | Uint8ClampedArray;
  if (/^rgba?\(/.test(color)) {
    rgb = color.match(/[\d.]+/g)?.map(Number) ?? [];
    if (rgb.length < 3) return;
  } else {
    if (!globalThis.OffscreenCanvas) return;
    pixel ??= new OffscreenCanvas(1, 1).getContext("2d", { willReadFrequently: true });
    if (!pixel) return;
    pixel.reset();
    pixel.fillStyle = color;
    pixel.fillRect(0, 0, 1, 1);
    rgb = pixel.getImageData(0, 0, 1, 1).data;
  }
  return (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255;
}
