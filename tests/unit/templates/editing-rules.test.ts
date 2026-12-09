// The page editor's editing rules (templates/shared/text/api/rules.ts), with no browser and no editor: each key is the pure
// function from the HTML, the selection and the intent to the change, the selection after it and its undo step. "|" is
// the caret, "[" and "]" the anchor and head of a selection (helpers/page-keys.ts, show and parse).
import { describe, expect, test } from "bun:test";
import { ChangeSet, Text } from "@codemirror/state";
import * as M from "../../../shared/manuscript";
import { blockRange, joinBlocks, rules, type Intent, type Page, type Step } from "../../../templates/shared/text/api/rules";
import { caretNear } from "../../../contracts/page/source";
import type { Change } from "../../../templates/shared/text/api/lists";
import { keys, parse } from "../../helpers/page-keys";

/** A page with every block editable; as on a page, a block of another parse is none of its blocks. */
const pageOf = (src: string): Page => {
  const units = M.analyzeHtml(src).units;
  return { src, units, decode: M.basicDecoder, editable: (u) => units.includes(u), open: () => false };
};

const apply = (src: string, changes: Change[]) =>
  ChangeSet.of(changes, src.length)
    .apply(Text.of(src.split("\n")))
    .toString();

/** The key on a marked source (`intent` can read the caret): the marked source after it, and its undo step. */
function key(marked: string, intent: Intent | ((caret: number) => Intent)): { text: string; undo: Step["undo"] } | "stay" | null {
  const { src, anchor, head } = parse(marked);
  const step = rules(pageOf(src), { anchor, head }, typeof intent == "function" ? intent(head) : intent);
  if (!step || step == "stay") return step;
  return { text: show(apply(src, step.changes), step.selection.anchor, step.selection.head ?? step.selection.anchor), undo: step.undo };
}

function show(src: string, anchor: number, head: number): string {
  if (anchor == head) return src.slice(0, anchor) + "|" + src.slice(anchor);
  const [a, b] = [
    [anchor, "["],
    [head, "]"],
  ].sort((x, y) => (x[0] as number) - (y[0] as number)) as [number, string][];
  return src.slice(0, a[0]) + a[1] + src.slice(a[0], b[0]) + b[1] + src.slice(b[0]);
}

const type =
  (text: string) =>
  (at: number): Intent => ({ kind: "type", from: at, to: at, text, userEvent: "input.type" });

describe("the keys", () => {
  test("a typed letter is a splice in its run, and joins the typing before it in undo", () => {
    expect(key("<p>Hel|o</p>", type("l"))).toEqual({ text: "<p>Hell|o</p>", undo: "type" });
  });

  test("Backspace at a paragraph's start joins it to the one before: only the tags between their texts go", () => {
    expect(key("<p>One</p>\n<p>|Two</p>", { kind: "delete", forward: false })).toEqual({ text: "<p>One|Two</p>", undo: "own" });
  });

  // Pete's bug: Enter in a list, Cmd+B, a letter, Backspace left <li><strong></strong></li>, and no Backspace took the bullet.
  test.each([
    ["in the empty tag", "<li><strong>|</strong></li>"],
    ["after it", "<li><strong></strong>|</li>"],
    ["before it", "<li>|<strong></strong></li>"],
  ])("Backspace in an item that holds only an empty inline tag, the caret %s: the item goes, with its tag", (_, item) => {
    const list = (last: string) => `<ul>\n  <li><strong>One.</strong> Two.</li>\n  ${last}</ul>`;
    expect(key(list(`${item}\n`), { kind: "delete", forward: false })).toEqual({
      text: "<ul>\n  <li><strong>One.</strong> Two.|</li>\n</ul>",
      undo: "own",
    });
  });

  test("Backspace on a block's last bold letter removes the emptied tag and keeps a placeholder <br>, and the next one joins the block before", () => {
    const back = { kind: "delete", forward: false } as const;
    const one = key("<p>One</p>\n<p><strong>x|</strong></p>", back);
    expect(one).toEqual({ text: "<p>One</p>\n<p>|<br></p>", undo: "own" });
    expect(key((one as { text: string }).text, back)).toEqual({ text: "<p>One|</p>", undo: "own" });
  });

  test("Delete in a block that holds only an empty inline tag joins the next block to it", () => {
    expect(key("<p><em>|</em></p>\n<p>Two</p>", { kind: "delete", forward: true })).toEqual({
      text: "<p><em></em>|Two</p>",
      undo: "own",
    });
  });

  test("Delete at a paragraph's end joins the next", () => {
    expect(key("<p>One|</p>\n<p>Two</p>", { kind: "delete", forward: true })).toEqual({ text: "<p>One|Two</p>", undo: "own" });
  });

  test("Enter splits a paragraph, a step of its own", () => {
    expect(key("<p>On|e</p>", { kind: "enter", shift: false })).toEqual({ text: "<p>On</p>\n<p>|e</p>", undo: "own" });
  });

  test("Enter over a selection across two paragraphs: the delete and the split are one step", () => {
    expect(key("<p>O[ne</p>\n<p>Tw]o</p>", { kind: "enter", shift: false })).toEqual({ text: "<p>O</p>\n<p>|o</p>", undo: "own" });
  });

  test("Enter over a selection to the end of a block: an empty block after it", () => {
    expect(key("<p>O]ne</p>\n<p>Two[</p>", { kind: "enter", shift: false })).toEqual({ text: "<p>O</p>\n<p>|<br></p>", undo: "own" });
  });

  test("Shift+Enter is a line break", () => {
    expect(key("<p>On|e</p>", { kind: "enter", shift: true })).toEqual({ text: "<p>On<br>|e</p>", undo: "own" });
  });

  test("Tab in a list item nests it, with tags only", () => {
    expect(key("<ul>\n  <li>One</li>\n  <li>T|wo</li>\n</ul>", { kind: "indent", out: false })).toEqual({
      text: "<ul>\n  <li>One\n    <ul>\n      <li>T|wo</li>\n    </ul>\n  </li>\n</ul>",
      undo: "own",
    });
  });

  test("Shift+Tab in a code block is taken, and changes nothing", () => {
    expect(key("<pre>a|b</pre>", { kind: "indent", out: true })).toBe("stay");
  });

  test("a paste of two paragraphs splits the block at the caret", () => {
    const blocks = [
      { tag: "p", html: "A", text: "A", md: "A" },
      { tag: "p", html: "B", text: "B", md: "B" },
    ];
    expect(key("<p>x|y</p>", { kind: "paste", blocks } as Intent)).toEqual({ text: "<p>xA</p>\n<p>B|y</p>", undo: "own" });
  });

  test("a locked block takes no key", () => {
    const { src, anchor } = parse("<p>On|e</p>");
    expect(rules({ ...pageOf(src), editable: () => false }, { anchor, head: anchor }, { kind: "delete", forward: false })).toBeNull();
  });

  test("text typed into an empty block takes the place of its <br>", () => {
    expect(key("<p>|<br></p>", type("a"))).toEqual({ text: "<p>a|</p>", undo: "type" });
  });

  // Where no join can be, the key moves the caret to the other block, and the source stays as it was. "{B}" is the
  // caret before Backspace, "{D}" the caret before Delete: each key puts the caret where the other starts. (Browser
  // tests before: the old join-cases browser test and its page.)
  test.each([
    ["after a table", '<table>\n  <tr><td id="table-a">A cell{D}</td></tr>\n</table>\n<p id="table-b">{B}After the table</p>'],
    [
      "with a locked block between",
      '<p id="noedit-a">Before a locked block{D}</p>\n<div data-erga-noedit><p>Locked text</p></div>\n<p id="noedit-b">{B}After the locked block</p>',
    ],
    [
      "with a picture between",
      '<p id="pic-a">Before a picture{D}</p>\n<svg width="40" height="20"><rect width="40" height="20" fill="#7fb6e0"/></svg>\n<p id="pic-b">{B}After the picture</p>',
    ],
  ])("%s: Backspace puts the caret at the end of the block before, and Delete at the start of the next", (_, blocks) => {
    const [atB, atD] = ["{B}", "{D}"].map((mine) => blocks.replace(mine, "|").replace(/\{[BD]\}/, ""));
    expect(key(atB, { kind: "delete", forward: false })).toMatchObject({ text: atD });
    expect(key(atD, { kind: "delete", forward: true })).toMatchObject({ text: atB });
  });
});

// The same rules through the editor's own handlers (helpers/page-keys.ts): a paste, a cut, and typing over the selection
// a triple-click makes. (Browser tests before; they made the clipboard's events by hand, as this does.)
describe("through the editor's handlers", () => {
  test("text pasted over a selection replaces it; a URL pasted over selected text links it", () => {
    expect(keys('<p class="lede">[Bui]ld <em>cool</em> things</p>').pasteText("not a url").text).toBe(
      '<p class="lede">not a url|ld <em>cool</em> things</p>'
    );
    expect(keys("<h1>[Launch] notes</h1>").pasteText(" https://example.com/a?b=1&c=2 ").text).toBe(
      '<h1><a href="https://example.com/a?b=1&amp;c=2">[Launch]</a> notes</h1>'
    );
  });

  // Pete's report: typing over a block a triple-click selected changed the next block too. (A triple-click selects to
  // the start of the next block's text.)
  test("a triple-clicked heading and list item, typed over, keep the block after them", () => {
    expect(keys('<h1>[Title here</h1>\n<p id="first">]First paragraph.</p>').key("To").text).toBe(
      '<h1>To|</h1>\n<p id="first">First paragraph.</p>'
    );
    expect(keys("<ul>\n  <li>[Apple</li>\n  <li>]Banana</li>\n</ul>").key("Pe").text).toBe(
      "<ul>\n  <li>Pe|</li>\n  <li>Banana</li>\n</ul>"
    );
  });

  test("on a slide, a triple-clicked title, typed over, keeps the slide's text below it", () => {
    const slide = (title: string, text: string) => `<section class="slide current"><h1>${title}</h1><p>${text}</p></section>`;
    expect(keys(slide("[First slide", "]The arrows move between slides.")).key("Hi").text).toBe(
      slide("Hi|", "The arrows move between slides.")
    );
  });

  // An id is unique in the page: a paste adds none that the page has already.
  const IDS =
    '<p id="target" class="lead">A block with an id.</p>\n<p id="linked">See <a id="link" name="link" href="#target">the target block</a> above.</p>\n<p class="other">Another block.</p>';

  test("a paste of a copied block with an id: the original keeps its id, and the paste adds no id", () => {
    const pasted = IDS.replace("Another block.", 'Another block.See <a href="#target">the target block</a> above.|');
    // What a copy of the block puts on the clipboard has no id (the copy reads the page: ui/clipboard-read.ts). A block
    // that comes with the page's id and name all the same loses them here.
    for (const link of ['<a href="#target">', '<a id="link" name="link" href="#target">']) {
      const block = { tag: "p" as const, html: `See ${link}the target block</a> above.`, text: "See the target block above.", md: "" };
      expect(keys(IDS.replace("Another block.", "Another block.|")).pasteIn([block]).text).toBe(pasted);
    }
  });

  test("cut and paste of text in a block with an id: the block keeps its id, and the paste adds none", () => {
    const cut = IDS.replace("the target block", "");
    const ed = keys(IDS.replace("the target block", "[the target block]")).cutOut();
    expect(ed.text).toBe(cut.replace('href="#target">', 'href="#target">|'));
    ed.select(cut.replace("Another block.", "Another block.|")).pasteText("the target block");
    expect(ed.text).toBe(cut.replace("Another block.", "Another block.the target block|"));
  });

  // Pete's bug: typing, Enter, Shift+Enter, and paste at the end of <a> inserted inside <a> or reopened <a>.
  test("at the end of an anchor, typing, Enter, Shift+Enter, paste, and stored styles land after </a>", () => {
    const A = '<a href="http://example.com/">anchor</a>';
    const atEnd = '<a href="http://example.com/">anchor|</a>';
    expect(keys(`<p>${atEnd}</p>`).key("new.").text).toBe(`<p>${A}new.|</p>`);
    expect(keys(`<p>${atEnd}</p>`).key("Enter").key("next").text).toBe(`<p>${A}</p>\n<p>next|</p>`);
    expect(keys(`<p>${atEnd}</p>`).key("Shift+Enter").key("line 2").text).toBe(`<p>${A}<br>line 2|</p>`);
    expect(keys(`<p>${atEnd}</p>`).key("Mod+b").key("bold").text).toBe(`<p>${A}<strong>bold|</strong></p>`);
    expect(keys(`<p>${atEnd}</p>`).pasteText("https://other.example/").text).toBe(
      `<p>${A}<a href="https://other.example/">https://other.example/</a>|</p>`
    );
    expect(keys(`<p>${atEnd}</p>`).pasteIn([{ tag: "p", html: "<strong>bold</strong>", text: "bold", md: "**bold**" }]).text).toBe(
      `<p>${A}<strong>bold</strong>|</p>`
    );
    // Strictly inside <a> still edits the link; Backspace at the end still deletes its last char.
    expect(keys('<p><a href="http://example.com/">an|chor</a></p>').key("X").text).toBe(
      '<p><a href="http://example.com/">anX|chor</a></p>'
    );
    expect(keys(`<p>${atEnd}</p>`).key("Backspace").text).toBe('<p><a href="http://example.com/">ancho|</a></p>');
    // Direct Layer 1 rules (used by edits.ts insert_text / split).
    expect(key(`<p>${atEnd}</p>`, type("new"))).toEqual({ text: `<p>${A}new|</p>`, undo: "type" });
    expect(key(`<p>${atEnd}</p>`, { kind: "enter", shift: false })).toEqual({ text: `<p>${A}</p>\n<p>|<br></p>`, undo: "own" });
    expect(key(`<p>${atEnd}</p>`, { kind: "enter", shift: true })).toEqual({ text: `<p>${A}<br>|<br></p>`, undo: "own" });
  });

  // Pete's bug: Backspace wouldn't cross inline tag boundaries (after </code>, after </a>, between tags, or in empty tags).
  test("Backspace and Delete cross inline tag boundaries and prune emptied formatting tags", () => {
    // Markdown inline code at end of block -> Backspace crosses </code>, deletes through to empty, removes <code>.
    const code = keys("<p>Run `foo|</p>").key("`");
    expect(code.text).toBe("<p>Run <code>foo</code>|</p>");
    expect(code.key("Backspace").text).toBe("<p>Run <code>fo|</code></p>");
    expect(code.key("Backspace").key("Backspace").text).toBe("<p>Run&nbsp;|</p>");
    expect(code.key("Backspace").text).toBe("<p>Run|</p>");
    // Undo brings back the space and the inline code tag cleanly.
    expect(code.key("Undo").key("Undo").text).toBe("<p>Run <code>f|</code></p>");

    // Typing after a link and backspacing back into the hyperlink crosses </a> and prunes <a> when empty.
    const link = keys('<p>See <a href="https://example.com">hi|</a></p>').key("x").key("Backspace");
    expect(link.text).toBe('<p>See <a href="https://example.com">hi</a>|</p>');
    expect(link.key("Backspace").text).toBe('<p>See <a href="https://example.com">h|</a></p>');
    expect(link.key("Backspace").text).toBe("<p>See&nbsp;|</p>");
    expect(link.key("Backspace").text).toBe("<p>See|</p>");

    // Adjacent inline tags: Backspace crosses </code> backward, Delete crosses <strong> forward.
    expect(keys("<p><code>a</code>|<strong>b</strong></p>").key("Backspace").key("Delete").text).toBe("<p>|<br></p>");
    // Forward Delete before a leading inline tag crosses <code>.
    expect(keys("<p>|<code>foo</code></p>").key("Delete").text).toBe("<p><code>|oo</code></p>");
    // Nested inline formatting tags prune all emptied layers; outer tag with remaining text stays.
    expect(keys("<p>Hi <strong><em>x|</em></strong></p>").key("Backspace").text).toBe("<p>Hi&nbsp;|</p>");
    expect(keys("<p>Hi <strong>a <em>x|</em></strong></p>").key("Backspace").text).toBe("<p>Hi <strong>a&nbsp;|</strong></p>");
    // Inline code on a line after <br> preserves the line-holding <br>.
    expect(keys("<p>one<br><code>x|</code></p>").key("Backspace").text).toBe("<p>one<br>|<br></p>");
    // Pre-existing empty inline tag at caret is dropped cleanly on Backspace or Delete.
    expect(keys("<p>Run <code>|</code> ok</p>").key("Backspace").text).toBe("<p>Run| ok</p>");
    expect(keys("<p>Run <code>|</code> ok</p>").key("Delete").text).toBe("<p>Run |ok</p>");
    expect(keys("<p>Run <em>ab</em><code>|</code></p>").key("Backspace").text).toBe("<p>Run <em>a|</em></p>");
    // Selection delete (and word delete) prunes emptied tags; typing over a selection keeps the tag.
    expect(keys("<p>Run <code>[foo]</code></p>").key("Backspace").text).toBe("<p>Run&nbsp;|</p>");
    expect(keys("<p>He[llo <code>foo]</code> ok</p>").key("Backspace").text).toBe("<p>He| ok</p>");
    expect(keys("<p>Run <code>[foo]</code></p>").key("bar").text).toBe("<p>Run <code>bar|</code></p>");
    // Entities and multi-code-unit emoji inside inline tags.
    expect(keys("<p><code>&lt;</code>|</p>").key("Backspace").text).toBe("<p>|<br></p>");
    expect(keys("<p><code>🚀</code>|</p>").key("Backspace").text).toBe("<p>|<br></p>");
    // Code blocks (<pre><code>) and elements with id/name are never pruned.
    expect(keys("<pre><code>x|</code></pre>").key("Backspace").text).toBe("<pre><code>|<br></code></pre>");
    expect(keys('<p><b id="n">0|</b></p>').key("Backspace").text).toBe('<p><b id="n">|<br></b></p>');
  });

  // Pete's bug: typing a space at the end of a line (e.g. before a nested list or indented closing tag) collapsed invisibly.
  test("spaces that HTML would collapse insert &nbsp; and revert to normal space once text follows", () => {
    const nested = (text: string) => `<ul>\n  <li>${text}\n    <ul>\n      <li>Child</li>\n    </ul>\n  </li>\n</ul>`;
    // Nested list item: single space -> &nbsp;, typing next word -> plain space, undo restores exact source.
    const ed = keys(nested("Parent|"));
    expect(ed.key(" ").text).toBe(nested("Parent&nbsp;|"));
    expect(ed.key("now").text).toBe(nested("Parent now|"));
    expect(ed.key("Undo").text).toBe(nested("Parent|"));
    expect(ed.key("Redo").text).toBe(nested("Parent now|"));

    // Multiple spaces at line edge alternate " " and &nbsp;, keeping every space visible.
    expect(keys(nested("Parent|")).key(" ").key(" ").text).toBe(nested("Parent &nbsp;|"));
    expect(keys(nested("Parent|")).key(" ").key(" ").key(" ").text).toBe(nested("Parent &nbsp;&nbsp;|"));
    expect(keys(nested("Parent|")).key(" ").key(" ").key(" ").key("x").text).toBe(nested("Parent &nbsp; x|"));
    expect(keys(nested("Parent|")).key(" ").key(" ").key("x").text).toBe(nested("Parent &nbsp;x|"));

    // Pretty-printed paragraph, before <br>, start of line, empty block, and mid-line spaces.
    expect(keys("<p>\n  Hello|\n</p>").key(" ").text).toBe("<p>\n  Hello&nbsp;|\n</p>");
    expect(keys("<p>\n  Hello|\n</p>").key(" ").key("world").text).toBe("<p>\n  Hello world|\n</p>");
    expect(keys("<p>Line 1|<br>Line 2</p>").key(" ").text).toBe("<p>Line 1&nbsp;|<br>Line 2</p>");
    expect(keys("<p>Line 1|<br>Line 2</p>").key(" ").key("a").text).toBe("<p>Line 1 a|<br>Line 2</p>");
    expect(keys("<p>|Hello</p>").key(" ").text).toBe("<p>&nbsp;|Hello</p>");
    expect(keys("<p>|&nbsp;Hello</p>").key("x").text).toBe("<p>x| Hello</p>");
    expect(keys("<p>|<br></p>").key(" ").text).toBe("<p>&nbsp;|</p>");
    expect(keys("<p>|<br></p>").key(" ").key("hi").text).toBe("<p>&nbsp;hi|</p>");
    expect(keys("<p>Hello|world</p>").key(" ").text).toBe("<p>Hello |world</p>");
    expect(keys("<p>Hello |world</p>").key(" ").text).toBe("<p>Hello &nbsp;|world</p>");
    expect(keys("<p>Hello| world</p>").key(" ").text).toBe("<p>Hello&nbsp;| world</p>");

    // Stored bold and anchor end: trailing &nbsp; reverts cleanly to plain space when styled or sibling text follows.
    expect(keys("<p>Last|</p>").key(" ").key("Mod+b").key("bold").text).toBe("<p>Last <strong>bold|</strong></p>");
    expect(keys('<p><a href="https://example.com">link|</a></p>').key(" ").text).toBe(
      '<p><a href="https://example.com">link</a>&nbsp;|</p>'
    );
    expect(keys('<p><a href="https://example.com">link|</a></p>').key(" ").key("ok").text).toBe(
      '<p><a href="https://example.com">link</a> ok|</p>'
    );

    // Backspace exposing a trailing space promotes it to &nbsp;; another Backspace deletes it; to-do checkbox space stays plain.
    expect(keys(nested("Parent w|")).key("Backspace").text).toBe(nested("Parent&nbsp;|"));
    expect(keys(nested("Parent w|")).key("Backspace").key("Backspace").text).toBe(nested("Parent|"));
    expect(keys('<ul>\n  <li style="list-style: none"><input type="checkbox"> x|</li>\n</ul>').key("Backspace").text).toBe(
      '<ul>\n  <li style="list-style: none"><input type="checkbox"> |</li>\n</ul>'
    );

    // Code blocks (<pre>) are untouched.
    expect(keys("<pre><code>fn|</code></pre>").key(" ").text).toBe("<pre><code>fn |</code></pre>");
  });
});

describe("the three shared answers", () => {
  test("a range stops at a block's edge: a triple-click's selection holds none of the next block", () => {
    const src = "<p>One</p>\n<p>Two</p>";
    const units = M.analyzeHtml(src).units;
    expect(blockRange(units, src.indexOf("One"), src.indexOf("Two"))).toEqual({ from: src.indexOf("One"), to: src.indexOf("One") + 3 });
    // A delete from a caret stays in its block.
    expect(blockRange(units, src.indexOf("ne"), src.indexOf("wo"), src.indexOf("ne"))).toEqual({
      from: src.indexOf("ne"),
      to: src.indexOf("One") + 3,
    });
  });

  test("two blocks join: an item and a paragraph after the list", () => {
    const src = "<ul>\n  <li>One</li>\n</ul>\n<p>Two</p>";
    const units = M.analyzeHtml(src).units;
    const join = joinBlocks(src, units[0], units[1], units[1].contentFrom)!;
    expect(apply(src, join)).toBe("<ul>\n  <li>OneTwo</li>\n</ul>");
    expect(join.at as number).toBe(src.indexOf("One") + 3);
  });

  test("a caret outside the text goes to the end of the block before it, else the start of the next", () => {
    const src = "<p>One</p>\n<ul><li>Two</li></ul>";
    const units = M.analyzeHtml(src).units;
    expect(caretNear(units, src.indexOf("\n"))).toBe(src.indexOf("One") + 3);
    expect(caretNear(units, 0)).toBe(src.indexOf("One"));
    expect(caretNear(units, src.indexOf("Two") + 1)).toBeNull();
  });
});
