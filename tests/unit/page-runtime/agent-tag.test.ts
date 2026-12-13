// "@agent" typed in a page's text (page-runtime/room/agent-tag.ts): what is a tag (shared/agent-tag.ts), where one is
// in the page's source with what its comment is on, which one the person just typed, how it goes out of the text, and
// where the comment of a tag alone on its line is from then on (its anchor: contracts/page/anchors.ts).

import { expect, test } from "bun:test";
import * as Y from "yjs";
import { anchorFromJSON, anchorOf, anchorToJSON, resolveAnchor } from "../../../contracts/page/anchors.ts";
import { lineName, tagOut, tagsOf, typedTag } from "../../../page-runtime/room/agent-tag.ts";
import { tagsIn } from "../../../shared/agent-tag.ts";
import { analyzeHtml } from "../../../shared/manuscript.ts";

test("an address or a longer name is no tag", () => {
  for (const text of ["mail a@agent.com", "a@agent", "@agents", "@agent-x", "@agent.example", "@erga do it", "/@agent"])
    expect(tagsIn(text)).toEqual([]);
  expect(tagsIn("@agent, (@Agent) and x @agent.")).toEqual([0, 9, 23]);
});

/** The tags of a page's source: each one's text there, what goes out with it, what its comment is on, and whether it is alone. */
const inPage = (src: string) =>
  analyzeHtml(src).units.flatMap((u) =>
    tagsOf(u, src).map((t) => [src.slice(t.at, t.end), src.slice(t.out, t.end), src.slice(t.on.from, t.on.to), t.alone])
  );

test("in a page's source: a tag with its paragraph's text, markup and all; none in code, in an address, or in text that can't be edited", () => {
  expect(inPage("<p> Fix <b>this</b> &amp; that @agent </p><p>Next</p>")).toEqual([
    ["@agent", " @agent", "Fix <b>this</b> &amp; that @agent", false],
  ]);
  expect(inPage("<ul><li>Milk</li><li>Eggs (@Agent) today</li></ul>")).toEqual([["@Agent", "@Agent", "Eggs (@Agent) today", false]]);
  // A <br> is a new line: the word before it is not the tag's.
  expect(inPage("<p>One<br>@agent</p>")).toEqual([["@agent", "@agent", "One<br>@agent", false]]);
  // Alone in its paragraph: its comment has no other text to be on, and is on the paragraph itself.
  expect(inPage("<p>Totals</p><p> @agent&nbsp;</p>")).toEqual([["@agent", " @agent", "<p> @agent&nbsp;</p>", true]]);
  expect(inPage('<ul><li>Milk</li><li class="x"><b>@agent</b></li></ul>')).toEqual([
    ["@agent", "@agent", '<li class="x"><b>@agent</b></li>', true],
  ]);
  for (const src of [
    "<pre>@agent run this</pre>",
    "<pre><code>x = 1 # @agent explain</code></pre>",
    "<p>Type <code>@agent help</code> to ask.</p>",
    "<p>Mail a@agent.com today</p>",
    "<p><span data-erga-noedit>@agent count</span></p>",
    // (Across two runs of the text: taking it out would break the markup between them.)
    "<p>See @ag<b>ent</b> here</p>",
  ])
    expect(inPage(src)).toEqual([]);
});

test("the typed tag: whole in the text the person is typing, with the caret at its end", () => {
  const src = "<p>Old @agent note, new @agent</p>",
    { units } = analyzeHtml(src);
  const at = (typed: { from: number; to: number } | null, head: number) => {
    const t = typedTag(units, src, typed, head);
    return t && [t.at, t.end];
  };
  // "new @agent" just typed, the caret after its "t".
  expect(at({ from: 20, to: 30 }, 30)).toEqual([24, 30]);
  // Its last letter typed onto letters that were there ("@agen"), a paste or an undo (no typing), the caret elsewhere,
  // and a tag that stood there before the typing: none.
  expect(at({ from: 29, to: 30 }, 30)).toBeNull();
  expect(at(null, 30)).toBeNull();
  expect(at({ from: 20, to: 30 }, 27)).toBeNull();
  expect(at({ from: 3, to: 6 }, 13)).toBeNull();
  expect(at({ from: 14, to: 19 }, 13)).toBeNull();
});

/** The tag typed last in `src` (all of it just typed), with the caret at its end. */
const typedIn = (src: string) => {
  const { units } = analyzeHtml(src),
    end = src.lastIndexOf("@agent") + 6;
  return { units, tag: typedTag(units, src, { from: 0, to: src.length }, end)! };
};

test("what the typed tag's thread says it is on: its paragraph's text without the tag, or its empty line by the text before it", () => {
  expect(typedIn("<p>Trip <b>costs</b> rise @agent</p>").tag.quote).toBe("Trip <b>costs</b> rise");
  // At the start of a line with text after it: the text that follows.
  expect(typedIn("<p>@agent Buy milk</p>").tag.quote).toBe("Buy milk");
  expect(typedIn("<p>Trip costs rise.</p>\n<p>@agent</p>").tag.quote).toBe('empty line after "Trip costs rise."');
  // (Past empty lines, and a line's text as the page shows it.)
  expect(typedIn("<h1>Plan &amp;\n  <i>costs</i></h1><p><br></p><ul><li>@agent</li></ul>").tag.quote).toBe(
    'empty line after "Plan & costs"'
  );
  expect(typedIn("<p>@agent</p><p>Later</p>").tag.quote).toBe("empty line at the start of the page");
  // A long line: its last words, whole.
  const long = analyzeHtml(`<p>${"word ".repeat(30)}the end.</p><p></p>`).units;
  expect(lineName(long, long[1])).toBe(`empty line after "…${"word ".repeat(10)}the end."`);
});

/** `src` after the change that takes its last tag out, with the space before it (null: no change). */
const without = (src: string) => {
  const { units, tag } = typedIn(src),
    c = tagOut(units, src, tag.out, tag.end);
  return c && src.slice(0, c.from) + c.insert + src.slice(c.to);
};

test("the tag goes out of the text: with the space before it, or after it at the line's start; alone, it leaves an empty line", () => {
  expect(without("<p>Trip costs rise @agent</p>")).toBe("<p>Trip costs rise</p>");
  expect(without("<p>Trip costs rise&nbsp;@agent today</p>")).toBe("<p>Trip costs rise today</p>");
  expect(without("<p>@agent Buy milk</p>")).toBe("<p>Buy milk</p>");
  expect(without("<p><b>@agent&nbsp;Buy</b> milk</p>")).toBe("<p><b>Buy</b> milk</p>");
  // Alone: the line keeps its height.
  expect(without("<p>@agent</p>")).toBe("<p><br></p>");
  expect(without("<ul><li> @agent</li></ul>")).toBe("<ul><li><br></li></ul>");
  // Text that is no longer the tag (the person changed it meanwhile): no change.
  const src = "<p>Costs @agenda</p>";
  expect(tagOut(analyzeHtml(src).units, src, 8, 15)).toBeNull();
});

/** A page in a room: a tag typed alone on the line between two others, its comment's anchor, and the tag taken out. */
function emptyLine() {
  const src = "<p>Trip costs rise.</p>\n<p>@agent</p>\n<p>Next</p>";
  const doc = new Y.Doc(),
    text = doc.getText("page");
  text.insert(0, src);
  const { units } = analyzeHtml(src),
    tag = typedTag(units, src, { from: 0, to: src.length }, src.indexOf("@agent") + 6)!;
  const anchor = { ...anchorOf(text, tag.on.from, tag.on.to)!, quote: tag.quote };
  const out = tagOut(units, src, tag.out, tag.end)!;
  text.delete(out.from, out.to - out.from);
  text.insert(out.from, out.insert);
  /** The anchor's text now, in `t` (this replica's, or another's); null: deleted. */
  const now = (t = text) => {
    const r = resolveAnchor(t, anchor);
    return r.kind == "found" ? t.toString().slice(r.from, r.to) : null;
  };
  return { doc, text, anchor, now, at: (s: string) => text.toString().indexOf(s) };
}

test("the comment of a tag alone on its line is on the line itself: empty, through text before and after it, with text typed on it, and for every replica", () => {
  const { doc, text, anchor, now, at } = emptyLine();
  expect(anchor.quote).toBe('empty line after "Trip costs rise."');
  expect(now()).toBe("<p><br></p>");
  // Text typed in the line before and the line after, and a new line on each side: still the empty line alone.
  text.insert(at(" rise"), " really");
  text.insert(at("Next"), "The ");
  text.insert(at("<p><br>"), "<p>Before</p>\n");
  text.insert(at("<p>The Next"), "<p>After</p>\n");
  expect(now()).toBe("<p><br></p>");
  // Text typed on the line (it takes the line's <br> out): the line with its text.
  text.delete(at("<br>"), 4);
  text.insert(at("<p></p>") + 3, "Hats");
  expect(now()).toBe("<p>Hats</p>");
  // The line's kind changed, each tag as a whole: still the line, from its new first tag to its text's end.
  text.delete(at("<p>Hats"), 3);
  text.insert(at("Hats"), "<h2>");
  text.delete(at("Hats") + 4, 4);
  text.insert(at("Hats") + 4, "</h2>");
  expect(now()).toBe("<h2>Hats");
  // After a reload, and for another person: the anchor as the server keeps it, in a replica of the room.
  const other = new Y.Doc();
  Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
  const kept = anchorFromJSON(JSON.parse(JSON.stringify(anchorToJSON(anchor))));
  const r = resolveAnchor(other.getText("page"), kept);
  expect(r.kind == "found" && other.getText("page").toString().slice(r.from, r.to)).toBe("<h2>Hats");
});

test("the empty line deleted: its comment's place is deleted, as a comment's whose text is deleted; the lines around it are not it", () => {
  const { text, now, at } = emptyLine();
  text.delete(at("<p><br></p>"), "<p><br></p>\n".length);
  expect(text.toString()).toBe("<p>Trip costs rise.</p>\n<p>Next</p>");
  expect(now()).toBeNull();
  // Another empty line made beside the place: not the comment's.
  text.insert(at("<p>Next"), "<p><br></p>\n");
  expect(now()).toBeNull();
});

test("the line after it joined to the empty line (its first tag stays): the comment is at the joined line's start", () => {
  const { text, now, at } = emptyLine();
  const from = at("<br>");
  text.delete(from, at("Next") - from);
  expect(text.toString()).toBe("<p>Trip costs rise.</p>\n<p>Next</p>");
  expect(now()).toBe("<p>");
});
