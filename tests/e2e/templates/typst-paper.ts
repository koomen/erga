// The Typst journeys' hands and eyes on a paper in Erga's editor (typst.e2e.ts): what they evaluate in the paper's own
// root, where the tab draws one of its elements, and the document's zoom.
import { expect, type Page } from "../helpers/fixtures";
import { clickInPage, pointerOnPage } from "../helpers/press";
import { inPage } from "./templates";

/** `at()`: the journey's tab, as it is now. */
export function paperIn(at: () => Page) {
  /** Evaluates in the paper's own root, `r` (templates/shared/typeset.js: a shadow root on the page's element). */
  const paper = <T>(expr: string) =>
    inPage<T>(at(), `(() => { const r = document.querySelector("[data-typeset]")?.shadowRoot; return r ? (${expr}) : null; })()`);
  /** The page is typeset: the engine's picture is there, not the plain text that shows while the engine loads. */
  const typeset = () =>
    expect
      .poll(() => paper<boolean>(`!!r.querySelector(".master svg") && !r.querySelector(".paper.plain")`), { timeout: 20_000 })
      .toBe(true);
  /** Clicks one of the paper's elements (the locator reaches into its shadow root). */
  const click = (selector: string, n = 0) => clickInPage(at(), at().frameLocator("#frame").locator(`[data-typeset] ${selector}`).nth(n));
  const bar = () => paper<string>(`r.querySelector(".bar").textContent`);
  /**
   * How the paper is laid out: its window's width, the engine's picture (its size in points), the layout's kind, and
   * how far under its window's top the paper begins (px of the page: under what Erga's bars cover).
   */
  const laidOut = () =>
    paper<{ window: number; picture: string; wide: boolean; top: number }>(
      `({ window: innerWidth, picture: r.querySelector(".master svg").getAttribute("viewBox"), wide: r.querySelector(".ts").classList.contains("wide"), top: Math.round(r.querySelector(".paper").getBoundingClientRect().top + scrollY) })`
    );
  /**
   * One of the paper's elements as the tab draws it, in px of the screen: its box in the page, at the scale and the
   * place that the viewer draws the page's frame at (the document's zoom).
   */
  const onScreen = async (selector: string, n = 0) => {
    const f = await at().evaluate(() => {
      const el = document.getElementById("frame")!,
        r = el.getBoundingClientRect();
      return { x: r.left, y: r.top, k: r.width / el.offsetWidth };
    });
    const r = await paper<{ x: number; y: number; w: number; h: number }>(
      `(() => { const q = (${n < 0 ? selector : `r.querySelectorAll(${JSON.stringify(selector)})[${n}]`}).getBoundingClientRect(); return { x: q.left, y: q.top, w: q.width, h: q.height }; })()`
    );
    return { x: f.x + r.x * f.k, y: f.y + r.y * f.k, width: r.w * f.k, height: r.h * f.k };
  };
  /** Its middle across, its width and its bottom. */
  const drawn = async (selector: string) => {
    const b = await onScreen(selector);
    return { middle: Math.round(b.x + b.width / 2), width: Math.round(b.width), bottom: Math.round(b.y + b.height) };
  };
  /** A click in the middle of one of the paper's elements, where the tab draws it (`n` < 0: of what the code `selector` gives). */
  const clickDrawn = async (selector: string, n = 0) => {
    const b = await onScreen(selector, n);
    await pointerOnPage(at(), b.x + b.width / 2, b.y + b.height / 2);
    await at().mouse.click(b.x + b.width / 2, b.y + b.height / 2);
  };
  /** The level in Erga's bar (on a narrow window: the pill in the corner), or null at 100%. */
  const level = () =>
    at().evaluate(() => {
      const b = [document.getElementById("btn-zoom"), document.getElementById("zoom-pill")].find((b) => b?.checkVisibility());
      return b ? b.textContent!.trim() : null;
    });
  const zoomKey = (key: "Equal" | "Minus" | "Digit0") => at().keyboard.press(`ControlOrMeta+${key}`);
  /** Erga's box for a comment (the window's own) has the keys. */
  const commentBox = () =>
    expect
      .poll(() => at().evaluate(() => document.querySelector("erga-comment-box")?.shadowRoot?.activeElement?.localName))
      .toBe("textarea");
  return { paper, typeset, click, bar, laidOut, onScreen, drawn, clickDrawn, level, zoomKey, commentBox };
}
