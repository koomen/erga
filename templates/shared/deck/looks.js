// deck/looks.js: the deck editor's menu of layouts (deck/editor.js), as items of a menu (controls.js, openMenu).
// Each item has a small drawing: a layout's boxes in the deck's own colours. The layouts are the deck's edits' own
// (api.js: LAYOUTS). The deck's theme has no menu: an agent sets it (set_theme).

import { esc } from "../local.js";
import { LAYOUTS } from "./api.js";

/**
 * A layout drawn small: its boxes as bars (a title's thick, a text's as lines), in the colours `c` (a slide's computed
 * style, or null). `on`: it has the mark. The colours are the page's words (its styles), so they are escaped.
 */
export function drawing(name, c, on) {
  const v = (p, or) => esc(c?.getPropertyValue(p).trim() || or),
    bars = LAYOUTS[name].boxes
      .map((b) => {
        // (Text in the middle: a shorter bar, in the middle of its box.)
        const mid = b.align == "center",
          w = mid ? b.w * 0.6 : b.w * (b.role == "body" ? 0.9 : 0.7);
        return `<b class="${b.role}" style="left:${mid ? b.x + (b.w - w) / 2 : b.x}%;top:${b.y}%;width:${w}%"></b>`;
      })
      .join("");
  return (
    `<i class="lay ${name}${on ? " on" : ""}" style="--p:${v("--paper", "#fff")};--k:${v("--ink", "#202124")};--m:${v("--muted", "#80868b")};--a:${v("--accent", "#2563eb")}">` +
    bars +
    (name == "picture" ? '<b class="pic"></b>' : "") +
    "</i>"
  );
}

/**
 * The menu of layouts. `i`: the slide that gets one (from 0), whose layout has the mark; null: a new slide gets it,
 * after the slide that shows.
 */
export const layoutItems = (i, slide, colours = slide ? getComputedStyle(slide) : null) =>
  Object.keys(LAYOUTS).map((k) => ({
    label: LAYOUTS[k].name,
    act: "layout-" + k,
    data: i == null ? {} : { i },
    html: drawing(k, colours, i != null && slide?.dataset.layout == k),
  }));
