// A page's scopes (templates/shared/text/api/scope.ts): the keys' rules on a page whose script names parts that no
// key leaves (a deck's boxes), with no browser. "|" is the caret, "[" and "]" a selection (helpers/page-keys.ts).
import { expect, test } from "bun:test";
import { ChangeSet, Text } from "@codemirror/state";
import * as M from "../../../shared/manuscript";
import { rules, type Intent, type Page } from "../../../templates/shared/text/api/rules";
import { scoped, type ScopeOf } from "../../../templates/shared/text/api/scope";
import { parse } from "../../helpers/page-keys";

const pageOf = (src: string): Page => ({
  src,
  units: M.analyzeHtml(src).units,
  decode: M.basicDecoder,
  editable: () => true,
  open: () => false,
});
/** A scope: the nearest element around a block with the class "box". */
const boxOf =
  (src: string): ScopeOf =>
  (u) => {
    for (let n: M.ElementNode | null = u.node; n; n = n.parent) if (/\bclass="box"/.test(src.slice(n.from, n.openTo))) return n;
    return null;
  };

/** The key on a marked source: the marked source after it, "stay", or null. */
function key(marked: string, intent: Intent | ((at: number) => Intent), scopes = true): string | null {
  const { src, anchor, head } = parse(marked);
  const it = typeof intent == "function" ? intent(Math.min(anchor, head)) : intent;
  const step = scopes ? scoped(pageOf(src), boxOf(src), { anchor, head }, it) : rules(pageOf(src), { anchor, head }, it);
  if (!step || step == "stay") return step;
  const out = ChangeSet.of(step.changes, src.length)
    .apply(Text.of(src.split("\n")))
    .toString();
  const at = step.selection.anchor;
  return out.slice(0, at) + "|" + out.slice(at);
}
const back: Intent = { kind: "delete", forward: false },
  del: Intent = { kind: "delete", forward: true };
const deck = (a: string, b: string) => `<section><div class="box">${a}</div>\n<div class="box">${b}</div></section>`;

test("Backspace at the start of a box, and Delete at its end, change nothing: the box before and the one after stay as they are", () => {
  // (Without scopes the page is one text: the second box's paragraph joins the first box's heading, and its box goes.)
  expect(key(deck("<h2>Title</h2>", "<p>|Body</p>"), back, false)).toBe(`<section><div class="box"><h2>Title|Body</h2></div></section>`);
  expect(key(deck("<h2>Title</h2>", "<p>|Body</p>"), back)).toBe("stay");
  expect(key(deck("<h2>Title|</h2>", "<p>Body</p>"), del)).toBe("stay");
  // An empty paragraph that is all of a box stays, with the caret in it.
  expect(key(deck("<h2>Title</h2>", "<p>|<br></p>"), back)).toBe("stay");
  expect(key(deck("<h2>Title|<br></h2>", "<p>Body</p>"), del)).toBe("stay");
});

test("Backspace at the start of a box still does what the block does there: a list's first item, a quote and a heading become a paragraph", () => {
  expect(key(deck("<h2>Title</h2>", "<ul><li>|One</li><li>Two</li></ul>"), back)).toBe(
    deck("<h2>Title</h2>", "<p>|One</p>\n<ul><li>Two</li></ul>")
  );
  expect(key(deck("<h2>Title</h2>", "<ul><li>|<br></li></ul>"), back)).toBe(deck("<h2>Title</h2>", "<p>|<br></p>"));
  expect(key(deck("<p>One</p>", "<h2>|Title</h2>"), back)).toBe(deck("<p>One</p>", "<p>|Title</p>"));
});

test("inside a box the keys are the rules': two of its paragraphs join, and Enter splits one", () => {
  expect(key(deck("<h2>Title</h2>", "<p>One</p><p>|Two</p>"), back)).toBe(deck("<h2>Title</h2>", "<p>One|Two</p>"));
  expect(key(deck("<h2>Ti|tle</h2>", "<p>Body</p>"), { kind: "enter", shift: false })).toBe(
    deck("<h2>Ti</h2>\n<h2>|tle</h2>", "<p>Body</p>")
  );
});

test("a selection from one box into another is not typed over, deleted or pasted on", () => {
  const across = deck("<h2>Ti[tle</h2>", "<p>Bo]dy</p>");
  expect(key(across, back)).toBe("stay");
  expect(key(across, { kind: "enter", shift: false })).toBe("stay");
  expect(key(across, { kind: "paste", blocks: [{ tag: "p", html: "X", text: "X" }] })).toBe("stay");
  const { src, anchor, head } = parse(across);
  expect(
    scoped(pageOf(src), boxOf(src), { anchor, head }, { kind: "type", from: anchor, to: head, text: "x", userEvent: "input.type" })
  ).toBe("stay");
});

test("Tab gives no paragraph of a box a margin; it moves a list's item", () => {
  expect(key(deck("<h2>Ti|tle</h2>", "<p>Body</p>"), { kind: "indent", out: false })).toBe("stay");
  expect(key(deck("<h2>Title</h2>", "<ul><li>One</li><li>|Two</li></ul>"), { kind: "indent", out: false })).toContain(
    "<li>One<ul><li>|Two</li></ul></li>"
  );
});

test("text outside every box: its keys never change a box", () => {
  const page = `<p>Before</p>\n<div class="box"><p>In</p></div>\n<p>|After</p>`;
  expect(key(page, back)).toBe("stay");
  expect(key(`<p>One</p>\n<p>|Two</p>\n<div class="box"><p>In</p></div>`, back)).toBe(`<p>One|Two</p>\n<div class="box"><p>In</p></div>`);
});
