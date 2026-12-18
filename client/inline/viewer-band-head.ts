// The band's colour on a document's page (server/pages/viewer.ts), set before it paints: ergaBand(id, colour) sets it
// and remembers it for document `id`, ergaBand(id) sets the one remembered, and where the frame was; and the controls'
// tone to suit. It answers the tone.

import { brightness, DARK, WHITE } from "../../shared/browser/page-color";

export default function viewerBandHead(): void {
  // (`given`: whether a colour was passed at all, as ergaBand(id) remembers nothing.)
  window.ergaBand = (id: string, ...given: [color?: string]) => {
    let color = given[0];
    const key = "erga:band:v1:" + id,
      root = document.documentElement;
    let tone = "";
    try {
      if (color === undefined) {
        const b = JSON.parse(localStorage.getItem(key) || "null");
        color = b && typeof b.bg == "string" ? (b.bg as string) : "";
        // And the page's seat last time (its frame below the band, or over the whole window: client/viewer/band.ts).
        const seat = localStorage.getItem("erga:seat:v1:" + id);
        root.classList.toggle("erga-fills", seat == "below");
        root.classList.toggle("erga-whole", seat == "whole");
      }
    } catch {
      color = "";
    }
    if (color && !(window.CSS && CSS.supports("color", color))) color = "";
    const lum = brightness(color!);
    // (A white or near-white page: the glass is tinted, as the editor's: client/inline/bars.css.)
    let white = false;
    if (lum !== undefined) {
      tone = lum < DARK ? "page-dark" : "page-light";
      white = lum > WHITE;
    }
    if (color) root.style.setProperty("--band", color);
    else root.style.removeProperty("--band");
    root.classList.toggle("page-dark", tone == "page-dark");
    root.classList.toggle("page-light", tone == "page-light");
    root.classList.toggle("page-white", white);
    if (given.length)
      try {
        localStorage.setItem(key, JSON.stringify({ bg: color, tone }));
      } catch {}
    return tone;
  };
}
