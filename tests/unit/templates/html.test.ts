// What the templates' own edits read and write in a page's HTML as text (templates/shared/html.js).

import { expect, test } from "bun:test";
// @ts-expect-error plain JavaScript, with no types
import { attrOf, elementsOnly, esc, styled, unesc, withAttr } from "../../../templates/shared/html.js";

test("an attribute is found by its name, never in another one's value; set in its place or last; taken off", () => {
  const open = `<img alt='a class="x"' CLASS=big data-on src="a.png"/>`;
  expect(["class", "alt", "data-on", "id"].map((n) => attrOf(open, n))).toEqual(["big", 'a class="x"', "", null]);
  expect(withAttr(open, "class", 'a"b')).toBe(`<img alt='a class="x"' class="a&quot;b" data-on src="a.png"/>`);
  expect(withAttr(withAttr(open, "id", "i1"), "class", null)).toBe(`<img alt='a class="x"' data-on src="a.png" id="i1"/>`);
});

test("a style's declaration is set in its place or last, or taken out; a data: address and a page's own property stay as they are", () => {
  const style = `background: url("data:image/png;base64,AA"); LEFT: 1px; --Tone: red; width: 9px; width: 9cqw`;
  expect(styled(style, { left: "2px", top: "3px" })).toBe(
    `background: url("data:image/png;base64,AA"); left: 2px; --Tone: red; width: 9px; width: 9cqw; top: 3px`
  );
  expect(styled(style, { width: null, "--Tone": null, background: "none" })).toBe("background: none; left: 1px");
});

test("text goes to HTML and back; what holds no elements is blanked in its place", () => {
  expect(unesc(esc(`<a b="1">&amp;</a>`))).toBe(`<a b="1">&amp;</a>`);
  expect(unesc("&#39;&#x27;&apos;&amp;lt;&none;")).toBe("'''&lt;&none;");
  expect(elementsOnly("a<!--<p>-->b<style><b></style>c<!-- <i>")).toBe(`a${" ".repeat(10)}b${" ".repeat(18)}c${" ".repeat(8)}`);
});
