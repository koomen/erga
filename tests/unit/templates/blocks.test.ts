// The page editor's block rules (templates/shared/text/api/blocks.ts), with no browser: Enter, Backspace at a block's start
// and Tab in each kind of block that isn't a list item. "|" is the caret, "[" and "]" a selection (helpers/page-keys.ts).
import { expect, test } from "bun:test";
import { ChangeSet, Text } from "@codemirror/state";
import * as M from "../../../shared/manuscript";
import { keys, parse, show, walk } from "../../helpers/page-keys";
import { clickBelow, leaveCode } from "../../../templates/shared/text/api/blocks";
import { textIn } from "../../../contracts/page/source";
import { safeLink } from "../../../templates/shared/text/api/format";
import * as C from "../../../contracts/page/clipboard";
import { slashItems } from "../../../templates/shared/text/ui/slash";

/** Each key in a place: the source, the keys, the source after them. */
const CASES: [string, string, string[], string][] = [
  ["Backspace at the start of a heading first in the page", '<h1 id="t">|Title</h1>', ["Backspace"], '<p id="t">|Title</p>'],
  ["Backspace twice at the start of a heading after a paragraph", "<p>A</p>\n<h2>|B</h2>", ["Backspace", "Backspace"], "<p>A|B</p>"],
  [
    "Backspace at the start of a list's first item after a paragraph",
    "<p>A</p>\n<ul>\n  <li>|One</li>\n</ul>",
    ["Backspace"],
    "<p>A</p>\n<p>|One</p>",
  ],
  [
    "Backspace at the start of a list's second item joins",
    "<ul>\n  <li>One</li>\n  <li>|Two</li>\n</ul>",
    ["Backspace"],
    "<ul>\n  <li>One|Two</li>\n</ul>",
  ],
  [
    "Backspace at the start of a list's first item, first in the page",
    "<ul>\n  <li>|One</li>\n  <li>Two</li>\n</ul>",
    ["Backspace"],
    "<p>|One</p>\n<ul>\n  <li>Two</li>\n</ul>",
  ],
  [
    "Backspace at the start of a quote's first paragraph",
    "<p>A</p>\n<blockquote>\n  <p>|B</p>\n  <p>C</p>\n</blockquote>",
    ["Backspace"],
    "<p>A</p>\n<p>|B</p>\n<blockquote>\n  <p>C</p>\n</blockquote>",
  ],
  [
    "Enter in an empty last line of a quote",
    "<blockquote>\n  <p>A</p>\n  <p>|<br></p>\n</blockquote>",
    ["Enter"],
    "<blockquote>\n  <p>A</p>\n</blockquote>\n  <p>|<br></p>",
  ],
  [
    "Enter in an empty middle line of a quote",
    "<blockquote>\n  <p>A</p>\n  <p>|<br></p>\n  <p>B</p>\n</blockquote>",
    ["Enter"],
    "<blockquote>\n  <p>A</p>\n</blockquote>\n  <p>|<br></p>\n<blockquote>\n  <p>B</p>\n</blockquote>",
  ],
  [
    "Enter at the end of a code block, typing, and Backspace back",
    "<pre><code>a|</code></pre>",
    ["Enter", "b", "Backspace", "Backspace"],
    "<pre><code>a|</code></pre>",
  ],
  [
    "Enter at the end of a code block holds the new line open",
    "<pre><code>a|</code></pre>",
    ["Enter", "Enter"],
    "<pre><code>a\n\n|<br></code></pre>",
  ],
  [
    "Enter at the end of a closed details' summary",
    "<details><summary>S|</summary><p>X</p></details>",
    ["Enter"],
    "<details><summary>S</summary><p>X</p></details>\n<p>|<br></p>",
  ],
  [
    "Enter in the middle of a summary",
    "<details><summary>S|T</summary></details>",
    ["Enter"],
    "<details><summary>S<br>|T</summary></details>",
  ],
  [
    "Tab and Shift+Tab in a paragraph with a style",
    '<p style="color: red">A|</p>',
    ["Tab", "Tab", "Shift+Tab"],
    '<p style="color: red; margin-left: 40px">A|</p>',
  ],
  [
    "Shift+Tab takes the last step and the style with it",
    '<h2 style="margin-left: 40px">A|</h2>',
    ["Shift+Tab", "Shift+Tab"],
    "<h2>A|</h2>",
  ],
  [
    "Tab over a selection indents each block in it",
    "<p>[A</p>\n<p>B]</p>",
    ["Tab"],
    '<p style="margin-left: 40px">[A</p>\n<p style="margin-left: 40px">B]</p>',
  ],
  // (Not a block rule, but the edit under each: a range replaced keeps the inline tags it opens or closes.)
  ["Typing over a selection that ends in bold", "<p>Bu[ild <em>co]ol</em></p>", ["x"], "<p>Bux|<em>ol</em></p>"],
  [
    "Typing over a selection from a paragraph into a widget's text",
    '<p>A[bc</p>\n<section>\n  <div><b id="n">0</b><span>cl]icks</span></div>\n</section>',
    ["x"],
    '<p>Ax|</p>\n<section>\n  <div><b id="n"></b><span>icks</span></div>\n</section>',
  ],
  // Cmd+B with no selection: the text typed next is bold, or not (a stored mark).
  ["Cmd+B, typing, Cmd+B, typing", "<p>A |</p>", ["Mod+b", "b", "c", "Mod+b", " d"], "<p>A <strong>bc</strong> d|</p>"],
  [
    "Cmd+B in the middle of bold text, then typing",
    "<p><strong>ab|cd</strong></p>",
    ["Mod+b", "x"],
    "<p><strong>ab</strong>x|<strong>cd</strong></p>",
  ],
  ["Cmd+B at the start of bold text, then typing", "<p>A <strong>|bc</strong></p>", ["Mod+b", "x"], "<p>A x|<strong>bc</strong></p>"],
  ["Cmd+B twice is no change", "<p>A|</p>", ["Mod+b", "Mod+b", "x"], "<p>Ax|</p>"],
  // Pete: with the caret at the end of bold text, Cmd+B ends the bold, and the text typed next is not bold: it goes
  // after the </strong>, not in it. Cmd+B again turns bold back on.
  [
    "Cmd+B at the end of bold text makes the text typed next plain; Cmd+B again, bold",
    "<ul>\n  <li>A <strong>new|</strong> editor</li>\n</ul>",
    ["Mod+b", " plain", "Mod+b", "B"],
    "<ul>\n  <li>A <strong>new</strong> plain<strong>B|</strong> editor</li>\n</ul>",
  ],
  // The cases below were browser tests that read only the source (git has them). The same keys, with no browser.
  [
    "Tab in a code block types two spaces",
    "<pre>code line one\n|code line two</pre>",
    ["Tab", "x"],
    "<pre>code line one\n  x|code line two</pre>",
  ],
  [
    "Enter at the start of a block leaves a blank block before it, held open by a <br>",
    "<dl>\n  <dd>|Where the leads go.</dd>\n</dl>",
    ["Enter"],
    "<dl>\n  <dd><br></dd>\n  <dd>|Where the leads go.</dd>\n</dl>",
  ],
  ["Typing in a <pre> lands after its entity", "<pre>const x = 1 &lt; 2;|</pre>", [" // ok"], "<pre>const x = 1 &lt; 2; // ok|</pre>"],
  [
    "Delete at the end of a heading joins the next block to it, and it stays a heading",
    '<h2 id="head">A heading|</h2>\n<p id="gamma">keeps its own type.</p>',
    ["Delete"],
    '<h2 id="head">A heading|keeps its own type.</h2>',
  ],
  [
    "Backspace at the start of a quote's only paragraph: the quote goes",
    '<p>A</p>\n<blockquote>\n  <p id="quoted">|B</p>\n</blockquote>',
    ["Backspace"],
    '<p>A</p>\n<p id="quoted">|B</p>',
  ],
  [
    "Backspace joins to a block that ends in a line break: on the same line, before the break",
    "<p>This ends in a line break<br></p>\n<p>|and the break goes on</p>",
    ["Backspace"],
    "<p>This ends in a line break|and the break goes on<br></p>",
  ],
  [
    "Backspace twice at a heading's start, one undo: a paragraph again",
    "<p>A</p>\n<h2>|B</h2>",
    ["Backspace", "Backspace", "Undo"],
    "<p>A</p>\n<p>|B</p>",
  ],
  [
    "Backspace twice at a heading's start, two undos: the start",
    "<p>A</p>\n<h2>|B</h2>",
    ["Backspace", "Backspace", "Undo", "Undo"],
    "<p>A</p>\n<h2>|B</h2>",
  ],
  [
    "Backspace twice at a list's first item, one undo: a paragraph again",
    "<p>A</p>\n<ul>\n  <li>|One</li>\n  <li>Two</li>\n</ul>",
    ["Backspace", "Backspace", "Undo"],
    "<p>A</p>\n<p>|One</p>\n<ul>\n  <li>Two</li>\n</ul>",
  ],
  [
    "Backspace twice at the start of a list's only item: the bullet goes, the list goes, then the join",
    "<p>Before.</p>\n<ul>\n  <li>|Only</li>\n</ul>\n<section>\n  <p>x</p>\n</section>",
    ["Backspace", "Backspace"],
    "<p>Before.|Only</p>\n<section>\n  <p>x</p>\n</section>",
  ],
  // Markdown as you type.
  [
    "Typed Markdown becomes styling and the marks go; an underscore inside a word isn't a shortcut",
    "<h1>Launch notes|</h1>",
    [" **big** and *small* and `x` done", " snake_case_name"],
    "<h1>Launch notes <strong>big</strong> and <em>small</em> and <code>x</code> done snake_case_name|</h1>",
  ],
  [
    "## at the start of a line makes a heading; Enter leaves it well-formed",
    "<p>|<br></p>",
    ["## Sub", "Enter"],
    "<h2>Sub</h2>\n<p>|<br></p>",
  ],
  ["- makes a list; Enter twice leaves it", "<p>|<br></p>", ["- item", "Enter", "Enter"], "<ul>\n  <li>item</li>\n</ul>\n<p>|<br></p>"],
  ["> makes a quote", "<p>|<br></p>", ["> quoted"], "<blockquote>\n  <p>quoted|</p>\n</blockquote>"],
  ["> makes a quote; two undos bring back the literal mark", "<p>|<br></p>", ["> quoted", "Undo", "Undo"], "<p>&gt;&nbsp;|</p>"],
  [
    "- [x] makes a ticked to-do item",
    "<p>|<br></p>",
    ["- [x] Done"],
    '<ul>\n  <li style="list-style: none"><input type="checkbox" checked> Done|</li>\n</ul>',
  ],
  ["~~text~~ strikes the text through", "<p>|<br></p>", ["a ~~old~~ b"], "<p>a <s>old</s> b|</p>"],
  [
    "**bold with *italic* inside** makes all of it bold",
    "<p>|<br></p>",
    ["**bold *it* x**"],
    "<p><strong>bold <em>it</em> x</strong>|</p>",
  ],
  [
    "[text](url) makes a link",
    "<p>|<br></p>",
    ["see [the site](https://example.com) ok"],
    '<p>see <a href="https://example.com">the site</a> ok|</p>',
  ],
  ["___ and Enter make a horizontal rule", "<p>|<br></p>", ["___", "Enter"], "<hr>\n<p>|<br></p>"],
  // More browser tests of one rule each (git has them), with the same keys.
  [
    "Cmd+I and Cmd+U with no selection style the text typed next, and end it again",
    '<p id="last">Last paragraph.|</p>',
    [" ", "Mod+i", "em", "Mod+i", "!", " ", "Mod+u", "u", "Mod+u", "!"],
    '<p id="last">Last paragraph. <em>em</em>! <u>u</u>!|</p>',
  ],
  [
    "Backspace at the start of a paragraph after a code block joins its text to the code's last line, inside the <code>",
    "<pre><code>let a = 1;</code></pre>\n<p>|After</p>",
    ["Backspace", "!"],
    "<pre><code>let a = 1;!|After</code></pre>",
  ],
  // A new document: an empty title over an empty first line.
  [
    "Enter at the end of a title over an empty paragraph goes into it",
    "<h1>Title|</h1>\n<p></p>",
    ["Enter", "a"],
    "<h1>Title</h1>\n<p>a|</p>",
  ],
  [
    "Enter at the end of a heading over a paragraph held open by a <br> goes into it",
    "<h2>Plan|</h2>\n<p><br></p>\n<p>After</p>",
    ["Enter"],
    "<h2>Plan</h2>\n<p>|<br></p>\n<p>After</p>",
  ],
  [
    "Enter at the end of a heading over a paragraph with text makes a paragraph",
    "<h1>Title|</h1>\n<p>Text</p>",
    ["Enter"],
    "<h1>Title</h1>\n<p>|<br></p>\n<p>Text</p>",
  ],
  [
    "Backspace in an empty title at the top of the page keeps the title",
    "<h1>|</h1>\n<p>A</p>",
    ["Backspace", "T"],
    "<h1>T|</h1>\n<p>A</p>",
  ],
  [
    "Backspace in an empty title over another title (Enter at the title's start made it) takes it away",
    "<h1>|<br></h1>\n<h1>Title</h1>\n<p>A</p>",
    ["Backspace"],
    "<h1>|Title</h1>\n<p>A</p>",
  ],
  [
    "Backspace in an empty heading lower in the page deletes it and puts the caret at the end of the block before",
    "<p>A</p>\n<h1>|<br></h1>",
    ["Backspace"],
    "<p>A|</p>",
  ],
  [
    "Cmd+Shift+X strikes the text typed next through, and ends it again",
    "<p>A|</p>",
    [" ", "Mod+Shift+x", "gone", "Mod+Shift+x", "!"],
    "<p>A <s>gone</s>!|</p>",
  ],
  // A table's cells, as in a word processor.
  [
    "Tab in a table's cell goes to the end of the next cell, and from a row's last cell to the next row",
    "<table><tr><th>A|</th><th>B</th></tr><tr><td>C</td><td>D</td></tr></table>",
    ["Tab", "1", "Tab", "2"],
    "<table><tr><th>A</th><th>B1</th></tr><tr><td>C2|</td><td>D</td></tr></table>",
  ],
  [
    "Shift+Tab in a table's cell goes to the cell before, and in the first cell it stays",
    "<table><tr><td>A</td><td>B|</td></tr></table>",
    ["Shift+Tab", "1", "Shift+Tab", "2"],
    "<table><tr><td>A12|</td><td>B</td></tr></table>",
  ],
  // A part of the page keeps its text apart (M.part): a figure, its caption, an element marked data-erga-apart. A
  // block that is a part by itself stays the one block it is (M.fixed), as a table's cell does.
  [
    "Enter in a figure's caption breaks the line: a figure keeps one caption",
    "<figure>\n  <figcaption>Where| the leads go.</figcaption>\n</figure>",
    ["Enter"],
    "<figure>\n  <figcaption>Where<br>| the leads go.</figcaption>\n</figure>",
  ],
  [
    "An empty paragraph after a figure goes at Backspace, and the caret is in the figure's last text",
    "<figure>\n  <figcaption>One</figcaption>\n</figure>\n<p>|<br></p>",
    ["Backspace", "!"],
    "<figure>\n  <figcaption>One!|</figcaption>\n</figure>",
  ],
  [
    "Two blocks of one figure join, as anywhere",
    "<figure>\n  <figcaption>One</figcaption>\n  <p>first</p>\n  <p>|second</p>\n</figure>",
    ["Backspace"],
    "<figure>\n  <figcaption>One</figcaption>\n  <p>first|second</p>\n</figure>",
  ],
  [
    "A selection from one figure into the next, deleted: the text between goes, and each caption stays",
    "<figure>\n  <figcaption>One</figcaption>\n  <p>fi[rst</p>\n</figure>\n<figure>\n  <figcaption>Two</figcaption>\n  <p>sec]ond</p>\n</figure>",
    ["Backspace"],
    "<figure>\n  <figcaption>One</figcaption>\n  <p>fi|</p>\n</figure>\n<figure>\n  <figcaption><br></figcaption>\n  <p>ond</p>\n</figure>",
  ],
  // An id is unique in the page: the element an edit adds loses an id (or a link's name) that the page has already.
  [
    "Enter inside a link with an id and a name: the second half of the link keeps its href, not its id or name",
    '<p id="linked">See <a id="link" name="link" href="#target">the |target block</a> above.</p>',
    ["Enter"],
    '<p id="linked">See <a id="link" name="link" href="#target">the </a></p>\n<p><a href="#target">|target block</a> above.</p>',
  ],
];

for (const [name, src, ks, after] of CASES)
  test(name, () => {
    const ed = keys(src);
    for (const k of ks) ed.key(k);
    expect(ed.text).toBe(after);
  });

test("a link's address is the web's, mail, a phone or a place here: never one that runs", () => {
  for (const ok of [
    "https://example.com/a",
    "http://example.com",
    "mailto:a@example.com",
    "tel:+15551234",
    "#part",
    "/docs/a.html",
    "notes.html",
    "../x?y=1",
  ])
    expect(safeLink(ok)).toBe(true);
  for (const no of [
    "javascript:alert(1)",
    " JavaScript:alert(1)",
    "java\tscript:alert(1)",
    "data:text/html,<script>1</script>",
    "vbscript:x",
    "file:///etc/passwd",
  ])
    expect(safeLink(no)).toBe(false);
});

test("lines pasted at a heading's end: the first is the heading's, the others are paragraphs under it", () => {
  const paste = (src: string, text: string) => keys(src).pasteIn(C.fromText(text)).text;
  // (A new document: the caret is in its empty title.)
  expect(paste("<h1>|</h1>\n<p></p>", "Plan\nFirst\nSecond")).toBe("<h1>Plan</h1>\n<p>First<br>Second|</p>");
  // (The last paragraph was a second heading.)
  expect(paste("<h1>|</h1>\n<p></p>", "Plan\n\nFirst\n\nSecond")).toBe("<h1>Plan</h1>\n<p>First</p>\n<p>Second|</p>");
  expect(paste("<h1>|</h1>\n<p></p>", "Plan\nFirst\n\nSecond")).toBe("<h1>Plan</h1>\n<p>First</p>\n<p>Second|</p>");
  // (One line: the empty first line under the title stays.)
  expect(paste("<h1>|</h1>\n<p></p>", "Plan")).toBe("<h1>Plan|</h1>\n<p></p>");
  expect(paste("<h2>Day |</h2>\n<p>x</p>", "one\ntwo")).toBe("<h2>Day one</h2>\n<p>two|</p>\n<p>x</p>");
  expect(paste("<h2>Day |</h2>", "one")).toBe("<h2>Day one|</h2>");
  // In the middle of a heading, and in a paragraph: as before.
  expect(paste("<h1>Ti|tle</h1>", "A\nB")).toBe("<h1>TiA<br>B|tle</h1>");
  expect(paste("<p>|</p>", "A\nB")).toBe("<p>A<br>B|</p>");
  // A block that is no text, pasted into the empty title of the page: it goes under the title, which stays.
  expect(paste("<h1>|</h1>\n<p></p>", "- one\n- two")).toBe("<h1></h1>\n<ul>\n  <li>one</li>\n  <li>two|</li>\n</ul>");
  expect(paste("<p>x</p>\n<h2>|</h2>", "- one")).toBe("<p>x</p>\n<ul>\n  <li>one|</li>\n</ul>");
});

test("one undo takes back each Tab", () => {
  const ed = keys("<p>A|</p>").key("Tab").key("Tab").key("Undo");
  expect(ed.text).toBe('<p style="margin-left: 40px">A|</p>');
});

// ---------------------------------------------------------------- joins
// Backspace at the start of any block joins it to the end of the block before, and Delete at the end of a block joins
// the next one to it: whatever the blocks are, however they nest, whatever lies between them in the source. The caret
// is at the join, and one undo for each key gives back the source and the caret. (The old join-cases browser test and
// its page, with no browser.) "{B}" is the caret for Backspace, "{D}" the caret for Delete.

/** [what, the two blocks, the source after the join, the key that joins (both when left out), how many presses of each join]. */
const JOINS: [string, string, string, ("Backspace" | "Delete")?, { Backspace: number; Delete: number }?][] = [
  [
    "a paragraph after a div",
    '<div id="divp-a">A div{D}</div>\n<p id="divp-b">{B}then a paragraph</p>',
    '<div id="divp-a">A div|then a paragraph</div>',
  ],
  [
    "a div after a paragraph",
    '<p id="pdiv-a">A paragraph{D}</p>\n<div id="pdiv-b">{B}then a div</div>',
    '<p id="pdiv-a">A paragraph|then a div</p>',
  ],
  [
    "the first block in a box",
    '<p id="intobox-a">Before the box{D}</p>\n<div class="box">\n  <p id="intobox-b">{B}First in the box</p>\n  <p>Second in the box</p>\n</div>',
    '<p id="intobox-a">Before the box|First in the box</p>\n<div class="box">\n  <p>Second in the box</p>\n</div>',
  ],
  [
    "a block after a box",
    '<div class="box">\n  <p>One in the box</p>\n  <p id="outofbox-a">Last in the box{D}</p>\n</div>\n<p id="outofbox-b">{B}After the box</p>',
    '<div class="box">\n  <p>One in the box</p>\n  <p id="outofbox-a">Last in the box|After the box</p>\n</div>',
  ],
  // (Backspace at a heading's start makes it a paragraph first: the second Backspace joins.)
  [
    "a section's heading",
    '<p id="section-a">Before the section{D}</p>\n<section>\n  <h3 id="section-b">{B}The section\'s heading</h3>\n  <p>The section\'s text</p>\n</section>',
    "<p id=\"section-a\">Before the section|The section's heading</p>\n<section>\n  <p>The section's text</p>\n</section>",
    undefined,
    { Backspace: 2, Delete: 1 },
  ],
  [
    "a quote's second paragraph",
    '<blockquote>\n  <p id="quote-a">A quote\'s first line{D}</p>\n  <p id="quote-b">{B}and its second</p>\n</blockquote>',
    '<blockquote>\n  <p id="quote-a">A quote\'s first line|and its second</p>\n</blockquote>',
  ],
  // An empty block before: it takes the text.
  [
    "a block after an empty block",
    '<p id="empty-a">{D}<br></p>\n<p id="empty-b">{B}After an empty block</p>',
    '<p id="empty-a">|After an empty block</p>',
  ],
  [
    "a block after one that ends in a link",
    '<p id="link-a">This ends in <a href="#here">a link{D}</a></p>\n<p id="link-b">{B}and the link goes on</p>',
    '<p id="link-a">This ends in <a href="#here">a link</a>|and the link goes on</p>',
  ],
  // (Backspace here is a case above: "Backspace joins to a block that ends in a line break".)
  [
    "a block after one that ends in a line break",
    '<p id="br-a">This ends in a line break{D}<br></p>\n<p id="br-b">{B}and the break goes on</p>',
    '<p id="br-a">This ends in a line break|and the break goes on<br></p>',
    "Delete",
  ],
  [
    "blocks with different styles",
    '<p id="style-a" style="color: #a33">A red paragraph{D}</p>\n<p id="style-b" class="big">{B}and a big one</p>',
    '<p id="style-a" style="color: #a33">A red paragraph|and a big one</p>',
  ],
  [
    "a block after a comment in the source",
    '<p id="comment-a">Before a comment{D}</p>\n<!-- a note in the source -->\n<p id="comment-b">{B}after the comment</p>',
    '<p id="comment-a">Before a comment|after the comment</p>\n<!-- a note in the source -->',
  ],
  [
    "a block that starts in bold",
    '<p id="bold-a">Before bold{D}</p>\n<p id="bold-b"><b>{B}Bold</b> at the start</p>',
    '<p id="bold-a">Before bold|<b>Bold</b> at the start</p>',
  ],
  [
    "a block that starts with a link",
    '<p id="anchor-a">Before a link{D}</p>\n<p id="anchor-b"><a href="#there">{B}A link</a> at the start</p>',
    '<p id="anchor-a">Before a link|<a href="#there">A link</a> at the start</p>',
  ],
  [
    "a block that starts in nested inline elements",
    '<p id="span-a">Before a span{D}</p>\n<p id="span-b"><span class="s"><em>{B}Deep</em></span> at the start</p>',
    '<p id="span-a">Before a span|<span class="s"><em>Deep</em></span> at the start</p>',
  ],
  [
    "the details after a summary",
    '<details open>\n  <summary id="summary-a">A summary{D}</summary>\n  <p id="summary-b">{B}and the details</p>\n</details>',
    '<details open>\n  <summary id="summary-a">A summary|and the details</summary>\n</details>',
  ],
  [
    "a paragraph after code",
    '<pre id="pre-a">some code{D}</pre>\n<p id="pre-b">{B}after the code</p>',
    '<pre id="pre-a">some code|after the code</pre>',
  ],
  // (Delete here is a case above: "Delete at the end of a heading joins the next block to it".)
  [
    "a paragraph into a heading, which stays a heading",
    '<h2 id="head">A heading{D}</h2>\n<p id="gamma">{B}keeps its own type.</p>',
    '<h2 id="head">A heading|keeps its own type.</h2>',
    "Backspace",
  ],
  // A rule between: the first key takes the rule away, the next joins.
  [
    "blocks with a rule between",
    '<p id="rule-a">Before a rule{D}</p>\n<hr>\n<p id="rule-b">{B}after the rule</p>',
    '<p id="rule-a">Before a rule|after the rule</p>',
    undefined,
    { Backspace: 2, Delete: 2 },
  ],
];

for (const [what, blocks, joined, only, presses = { Backspace: 1, Delete: 1 }] of JOINS)
  for (const [key, mine, other] of [
    ["Backspace", "{B}", "{D}"],
    ["Delete", "{D}", "{B}"],
  ] as const) {
    if (only && only != key) continue;
    test(`${key}: ${what} joins, the caret at the join, and one undo splits it again`, () => {
      const start = blocks.replace(other, "").replace(mine, "|");
      const ed = keys(start);
      for (let i = 0; i < presses[key]; i++) ed.key(key);
      expect(ed.text).toBe(joined);
      for (let i = 0; i < presses[key]; i++) ed.key("Undo");
      expect(ed.text).toBe(start);
    });
  }

test("a rule between: Backspace takes the rule away, and the caret stays at the block's start; one undo brings it back", () => {
  walk(
    '<p id="rule-a">Before a rule</p>\n<hr>\n<p id="rule-b">|after the rule</p>',
    [["Backspace"], '<p id="rule-a">Before a rule</p>\n<p id="rule-b">|after the rule</p>'],
    [["Undo"], '<p id="rule-a">Before a rule</p>\n<hr>\n<p id="rule-b">|after the rule</p>']
  );
});

// ---------------------------------------------------------------- empty blocks
// Backspace in an empty block takes the block away and puts the caret at the end of the block before; Delete there
// joins the next block to it. (The old backspace-empty browser test and its page.)
const EMPTIES = `<main>
  <header>
    <p class="kicker">Erga designs</p>
    <h1>Custom Edit Examples</h1>
    <p class="intro">Pages that offer edits beyond typing: adding, moving and deleting parts of the page with buttons.</p>
    <p class="intro"><br></p>
    <p class="intro"><br></p>
  </header>
  <section>
    <div class="note">A note in a div.</div>
    <ul>
      <li class="item">A list item.</li>
    </ul>
    <div class="view">
      <div class="view-head"><h3>Page</h3><p class="url">/owner/slug/page</p></div>
    </div>
  </section>
</main>`;

for (const [block, text] of [
  ["p.intro", "deleting parts of the page with buttons."],
  [".note", "A note in a div."],
  [".url", "/owner/slug/page"],
])
  test(`after ${block}: Enter makes an empty block, Backspace takes it away and the caret goes to the end of ${block}`, () => {
    const start = EMPTIES.replace(text, text + "|");
    const ed = keys(start).key("Enter");
    expect(ed.text).not.toBe(start);
    expect(ed.key("Backspace").text).toBe(start);
    // Typing goes in at the end of the block before.
    expect(ed.key("!").text).toBe(EMPTIES.replace(text, text + "!|"));
  });

test("Backspace in an empty block after an empty block takes one away, and Delete in an empty block joins the next block to it", () => {
  const EMPTY = '    <p class="intro"><br></p>\n';
  const one = EMPTIES.replace(EMPTY, ""),
    none = one.replace(EMPTY, "");
  const inEmpty = (src: string) => src.replace('<p class="intro"><br></p>\n  </header>', '<p class="intro">|<br></p>\n  </header>');
  const ed = keys(inEmpty(EMPTIES)).key("Backspace");
  expect(parse(ed.text).src).toBe(one);
  // A click in the one that stays, and Backspace again: the caret goes to the end of the text before.
  expect(ed.select(inEmpty(one)).key("Backspace").text).toBe(none.replace("buttons.", "buttons.|"));
  // Delete: the empty block takes the next block's text, and the list that held it goes.
  ed.select(none.replace("A note in a div.", "A note in a div.|")).key("Enter").key("Delete");
  expect(ed.text).toBe(
    none.replace('\n    <ul>\n      <li class="item">A list item.</li>\n    </ul>', '\n    <div class="note">|A list item.</div>')
  );
});

// ---------------------------------------------------------------- cases of more than one step
// (helpers/page-keys.ts, walk: keys and the source after them; a source alone is a click or the arrows.)

test("Enter twice keeps a blank paragraph, held open by a <br>; the paragraph typed into has none; Backspace into the blank one leaves none", () => {
  const page = (blocks: string) => `<h1>Launch notes</h1>\n${blocks}\n<p class="lede">Build <em>cool</em> things.</p>`;
  walk(
    '<h1>Launch notes|</h1>\n<p class="lede">Build <em>cool</em> things.</p>',
    [["Enter", "hello"], page("<p>hello|</p>")],
    [["Enter", "Enter", "world"], page("<p>hello</p>\n<p><br></p>\n<p>world|</p>")],
    page("<p>hello</p>\n<p><br></p>\n<p>|world</p>"),
    [["Backspace"], page("<p>hello</p>\n<p>|world</p>")]
  );
});

test("Enter at the start of a block with an id: the id stays with the text, and the blank block before has none", () => {
  walk(
    '<main>\n  <p id="target" class="lead">|A block with an id.</p>\n</main>',
    [["Enter"], '<main>\n  <p class="lead"><br></p>\n  <p id="target" class="lead">|A block with an id.</p>\n</main>'],
    [["X"], '<main>\n  <p class="lead"><br></p>\n  <p id="target" class="lead">X|A block with an id.</p>\n</main>']
  );
});

test("pasting into a new paragraph leaves no <br>", () => {
  const ed = keys('<p class="lede">Build things.|</p>').key("Enter");
  expect(ed.text).toBe('<p class="lede">Build things.</p>\n<p class="lede">|<br></p>');
  expect(ed.pasteText("pasted").text).toBe('<p class="lede">Build things.</p>\n<p class="lede">pasted|</p>');
});

test("an ampersand typed is escaped in the source, and reads as itself", () => {
  const ed = keys('<p class="lede">Build <em>cool|</em> things &amp; ship them.</p>').key(" & fun");
  expect(ed.text).toBe('<p class="lede">Build <em>cool &amp; fun|</em> things &amp; ship them.</p>');
  const src = parse(ed.text).src;
  expect(textIn(M.analyzeHtml(src).units, 0, src.length)).toBe("Build cool & fun things & ship them.");
});

// Pete's keys, with Delete: two line breaks, one letter on the new last line, then that letter deleted. Before, the
// deletion took the last line away with the letter.
test("Delete of the one letter on a last line after a line break leaves that line, and the caret on it", () => {
  walk(
    "<p>|<br></p>",
    [["The way we work.", "Shift+Enter", "Shift+Enter", "s"], "<p>The way we work.<br><br>s|</p>"],
    "<p>The way we work.<br><br>|s</p>",
    [["Delete"], "<p>The way we work.<br><br>|<br></p>"],
    [["X"], "<p>The way we work.<br><br>X|</p>"]
  );
});

test("one undo after Enter over a selection gives back the selected text", () => {
  walk(
    '<p id="last">Last paragra]ph.[</p>',
    [["Enter"], '<p id="last">Last paragra</p>\n<p>|<br></p>'],
    [["Undo"], '<p id="last">Last paragra]ph.[</p>']
  );
});

test("undo all the way back gives the start exactly; redo all the way gives the edits", () => {
  const start = '<p id="last">Last paragraph.|</p>';
  const first = '<p id="last">Last paragraph. More words</p>';
  const edited = '<p id="last">Last paragraph. More X|words</p>\n<p>new <strong>par</strong></p>';
  const ed = walk(
    start,
    [[" More words", "Enter", "new para"], `${first}\n<p>new para|</p>`],
    `${first}\n<p>new ]para[</p>`,
    [["Mod+b"], `${first}\n<p>new <strong>[para]</strong></p>`],
    `${first}\n<p>new <strong>para|</strong></p>`,
    [["Backspace"], `${first}\n<p>new <strong>par|</strong></p>`],
    '<p id="last">Last paragraph. More |words</p>\n<p>new <strong>par</strong></p>',
    [["X"], edited]
  );
  for (let i = 0; i < 30; i++) ed.key("Undo");
  expect(ed.text).toBe(start);
  for (let i = 0; i < 30; i++) ed.key("Redo");
  expect(ed.text).toBe(edited);
});

test("Cmd+B wraps the selection in <strong>, and again takes it off", () => {
  const list = (item: string) => `<ul>\n  <li>Faster builds</li>\n  <li>${item} <strong>new</strong> editor</li>\n</ul>`;
  walk(list("[A]"), [["Mod+b"], list("<strong>[A]</strong>")], [["Mod+b"], list("[A]")]);
});

test("Cmd+B on a bold and italic word takes the bold off and keeps the italic, as valid HTML, on part of a bold and italic stretch and on all of one", () => {
  walk(
    "<p>Hello ]brave world[</p>",
    [["Mod+b", "Mod+i"], "<p>Hello <strong><em>[brave world]</em></strong></p>"],
    "<p>Hello <strong><em>brave ]world[</em></strong></p>",
    [["Mod+b"], "<p>Hello <strong><em>brave </em></strong><em>[world]</em></p>"],
    "<p>Hello <strong><em>]brave[ </em></strong><em>world</em></p>",
    [["Mod+b"], "<p>Hello <em>[brave] </em><em>world</em></p>"]
  );
});

// ---------------------------------------------------------------- Markdown as you type, in more than one step

test("***text*** makes the text bold and italic; one undo gives back the typed marks", () => {
  walk("<p>|<br></p>", [["a ***both***"], "<p>a <strong><em>both</em></strong>|</p>"], [["Undo"], "<p>a ***both***|</p>"]);
});

test("an address typed with a space or Enter, or pasted, becomes a link; removed or pre-existing URLs never re-link", () => {
  const typed = '<p>see <a href="https://example.com">https://example.com</a> ok';
  const ed = walk("<p>|<br></p>", [["see https://example.com ok "], `${typed}&nbsp;|</p>`]);
  expect(ed.pasteText("https://erga.dev").text).toBe(`${typed} <a href="https://erga.dev">https://erga.dev</a>|</p>`);

  // Trailing punctuation stays outside <a>, and Enter / Shift+Enter auto-link newly typed URLs.
  walk(
    "<p>|<br></p>",
    [["Visit https://example.com. "], '<p>Visit <a href="https://example.com">https://example.com</a>.&nbsp;|</p>'],
    [
      ["www.erga.dev", "Enter"],
      '<p>Visit <a href="https://example.com">https://example.com</a>. <a href="https://www.erga.dev">www.erga.dev</a></p>\n<p>|<br></p>',
    ],
    [
      ["https://erga.dev/a", "Shift+Enter"],
      '<p>Visit <a href="https://example.com">https://example.com</a>. <a href="https://www.erga.dev">www.erga.dev</a></p>\n<p><a href="https://erga.dev/a">https://erga.dev/a</a><br>|<br></p>',
    ]
  );

  // Fixing a typo while typing a URL still auto-links on Space.
  walk("<p>|<br></p>", [
    ["https://exampel", "Backspace", "Backspace", "le.com "],
    '<p><a href="https://example.com">https://example.com</a>&nbsp;|</p>',
  ]);

  // Removing a hyperlink via setLink({ url: "" }) and typing Space or a suffix after it does NOT re-link.
  const rm = keys('<p>see <a href="https://erga.dev">https://erga.dev</a></p>'.replace("erga.dev</a>", "er|ga.dev</a>"));
  expect(rm.editor.setLink({ url: "" })).toBeNull();
  expect(rm.text).toBe("<p>see https://er|ga.dev</p>");
  rm.select("<p>see https://erga.dev|</p>").key(" ok ");
  expect(rm.text).toBe("<p>see https://erga.dev ok&nbsp;|</p>");

  const suffix = keys('<p><a href="https://erga.dev">https://er|ga.dev</a></p>');
  expect(suffix.editor.setLink({ url: "" })).toBeNull();
  suffix.select("<p>https://erga.dev|</p>").key("/docs ");
  expect(suffix.text).toBe("<p>https://erga.dev/docs&nbsp;|</p>");

  // Undoing auto-link (⌘Z), backspacing the space, and pressing Space again does NOT re-link.
  walk(
    "<p>|<br></p>",
    [["https://erga.dev "], '<p><a href="https://erga.dev">https://erga.dev</a>&nbsp;|</p>'],
    [["Undo"], "<p>https://erga.dev&nbsp;|</p>"],
    [["Backspace", " "], "<p>https://erga.dev&nbsp;|</p>"]
  );

  // Pre-existing plain-text URL in a document is NOT linked when text or Enter follows it.
  walk("<p>Mirror: https://example.com|</p>", [[" is up"], "<p>Mirror: https://example.com is up|</p>"]);
  walk("<p>Mirror: https://example.com|</p>", [["Enter"], "<p>Mirror: https://example.com</p>\n<p>|<br></p>"]);
});

test("``` and Enter make a code block, with the language as a class; undo gives back the typed marks", () => {
  walk(
    "<p>|<br></p>",
    [["```js", "Enter", "let a = 1"], '<pre><code class="language-js">let a = 1|</code></pre>'],
    [["Undo", "Undo"], "<p>```js|</p>"]
  );
});

test("--- or *** on its own line, then Enter, makes a horizontal rule; undo gives back the typed marks", () => {
  walk(
    "<p>|<br></p>",
    [["Above", "Enter", "---", "Enter", "Below", "Enter", "***", "Enter"], "<p>Above</p>\n<hr>\n<p>Below</p>\n<hr>\n<p>|<br></p>"],
    // One undo takes back the last rule only, and gives back its marks with the caret after them.
    [["Undo"], "<p>Above</p>\n<hr>\n<p>Below</p>\n<p>***|</p>"]
  );
});

for (const [marker, block] of [
  ["- ", "<ul>\n  <li><strong>item|</strong></li>\n</ul>"],
  ["# ", "<h1><strong>item|</strong></h1>"],
  ["[ ] ", '<ul>\n  <li style="list-style: none"><input type="checkbox"> <strong>item|</strong></li>\n</ul>'],
])
  test(`after bold text, Enter then "${marker}" makes the block and the text typed stays bold, as valid HTML`, () => {
    walk("<p>Hello ]more[</p>", [["Mod+b"], "<p>Hello <strong>[more]</strong></p>"], "<p>Hello <strong>more|</strong></p>", [
      ["Enter", `${marker}item`],
      `<p>Hello <strong>more</strong></p>\n${block}`,
    ]);
  });

// The marks worked only at a paragraph's start: after Shift+Enter, "- " stayed as text.
for (const [marker, block] of [
  ["- ", "<ul>\n  <li>Milk|</li>\n</ul>"],
  ["1. ", "<ol>\n  <li>Milk|</li>\n</ol>"],
  ["# ", "<h1>Milk|</h1>"],
  ["[ ] ", '<ul>\n  <li style="list-style: none"><input type="checkbox"> Milk|</li>\n</ul>'],
])
  test(`"${marker}" at the start of a paragraph's later line makes the block from that line; the lines before stay a paragraph`, () => {
    walk('<p class="a">|<br></p>', [["Groceries", "Shift+Enter", `${marker}Milk`], `<p class="a">Groceries</p>\n${block}`]);
  });

test('"- " at the start of a middle line takes the lines after it too; a blank line before it stays; one undo gives back the mark', () => {
  walk("<p>A<br><br>|B<br>C</p>", [["- "], "<p>A<br><br></p>\n<ul>\n  <li>|B<br>C</li>\n</ul>"], [["Undo"], "<p>A<br><br>- |B<br>C</p>"]);
  // A line break in a style is not a line of the paragraph's own: the mark stays text.
  walk("<p><em>A<br>|B</em></p>", [["- "], "<p><em>A<br>- |B</em></p>"]);
});

// ArrowDown on the last line of a code block that ends the page makes a paragraph after it: else there is no way out of
// the code block with keys. (The rule alone: that the caret is on the block's last line, the editor reads from the page.)
test("ArrowDown at the end of a code block that ends the page: a paragraph after it, and typing goes there", () => {
  const code = walk("<p>|<br></p>", [["```", "Enter", "code"], "<pre><code>code|</code></pre>"]);
  const src = parse(code.text).src;
  const units = M.analyzeHtml(src).units;
  const out = leaveCode(src, units, units[0])!;
  const at = out.selection.anchor;
  const after = show(
    ChangeSet.of(out.changes, src.length)
      .apply(Text.of(src.split("\n")))
      .toString(),
    { anchor: at, head: at }
  );
  expect(after).toBe("<pre><code>code</code></pre>\n<p>|<br></p>");
  expect(keys(after).key("After").text).toBe("<pre><code>code</code></pre>\n<p>After|</p>");
  // Only from a code block that ends the page: elsewhere the key is the browser's.
  const more = M.analyzeHtml(parse(after).src).units;
  expect(more.map((u) => leaveCode(parse(after).src, more, u))).toEqual([null, null]);
});

// The "/" menu (ui/slash.ts) shows the blocks whose names start with the letters typed; its choice makes the block.
test("/ makes a table of 3 by 3, a divider and a code block; Tab in a table's last cell adds a row", () => {
  const OPEN = '<table border="1" cellpadding="6" style="border-collapse: collapse; table-layout: fixed; width: 100%">';
  const cells = (tag: string, ...text: string[]) => `  <tr>${text.map((t) => `<${tag}>${t}</${tag}>`).join("")}</tr>\n`;
  const EMPTY = cells("td", "<br>", "<br>", "<br>");
  const ed = walk("<p>|<br></p>", [["/ta"], "<p>/ta|</p>"]);
  expect(ed.slashText()).toBe("ta");
  expect(slashItems("ta").map((i) => i.kind)).toEqual(["table"]);
  ed.slashBlock("table");
  // The caret is in the first cell.
  expect(ed.text).toBe(`${OPEN}\n${cells("th", "|<br>", "<br>", "<br>")}${EMPTY}${EMPTY}</table>\n<p><br></p>`);
  const head = `${OPEN}\n${cells("th", "Day", "<br>", "<br>")}${EMPTY}`;
  expect(ed.key("Day").text).toBe(`${OPEN}\n${cells("th", "Day|", "<br>", "<br>")}${EMPTY}${EMPTY}</table>\n<p><br></p>`);
  // Tab in the last cell: a new row, the caret in its first cell.
  ed.select(`${head}${cells("td", "<br>", "<br>", "|<br>")}</table>\n<p><br></p>`)
    .key("End")
    .key("Tab")
    .key("New");
  const table = `${head}${cells("td", "<br>", "<br>", "End")}${cells("td", "New|", "<br>", "<br>")}</table>`;
  expect(ed.text).toBe(`${table}\n<p><br></p>`);
  // Below the table: a divider, then a code block.
  ed.select(`${table.replace("|", "")}\n<p>|<br></p>`).key("/di");
  expect(slashItems(ed.slashText()!).map((i) => i.kind)).toEqual(["divider"]);
  ed.slashBlock("divider");
  expect(ed.text).toBe(`${table.replace("|", "")}\n<hr>\n<p>|<br></p>`);
  ed.key("/co");
  expect(slashItems(ed.slashText()!).map((i) => i.kind)).toEqual(["code"]);
  ed.slashBlock("code");
  expect(ed.key("let x = 1;").text).toBe(`${table.replace("|", "")}\n<hr>\n<pre><code>let x = 1;|</code></pre>`);
});

// ---------------------------------------------------------------- clicking below the document's last element

/** Runs `clickBelow` on `src` and returns the marked HTML (with `|`), whether any change was made, and its undo mode. */
function below(src: string, opts?: Parameters<typeof clickBelow>[3]) {
  const { tree, units } = M.analyzeHtml(src);
  const step = clickBelow(src, tree, units, opts);
  const next = step.changes.length
    ? ChangeSet.of(step.changes, src.length)
        .apply(Text.of(src.split("\n")))
        .toString()
    : src;
  const at = step.selection.anchor;
  return { text: show(next, { anchor: at, head: at }), changed: step.changes.length > 0, undo: step.undo };
}

test("clicking below a non-empty last element creates a new paragraph after it and places the caret in it", () => {
  expect(below("<body>\n  <h1>Title</h1>\n  <p>Last.</p>\n</body>")).toEqual({
    text: "<body>\n  <h1>Title</h1>\n  <p>Last.</p>\n  <p>|<br></p>\n</body>",
    changed: true,
    undo: "own",
  });
  // Inside flow wrappers (<main>, <section>), and skipping trailing <script>:
  expect(
    below(
      '<body>\n<main class="page">\n  <h1>Untitled</h1>\n  <section>\n    <p>Start writing here.</p>\n  </section>\n</main>\n<script></script>\n</body>'
    )
  ).toEqual({
    text: '<body>\n<main class="page">\n  <h1>Untitled</h1>\n  <section>\n    <p>Start writing here.</p>\n    <p>|<br></p>\n  </section>\n</main>\n<script></script>\n</body>',
    changed: true,
    undo: "own",
  });
  // After non-paragraph blocks (list, quote, code, rule, image paragraph, div unit, empty spacer div):
  expect(below("<ul>\n  <li>One</li>\n  <li><br></li>\n</ul>").text).toBe("<ul>\n  <li>One</li>\n  <li><br></li>\n</ul>\n<p>|<br></p>");
  expect(below("<blockquote>\n  <p>Quoted.</p>\n</blockquote>").text).toBe("<blockquote>\n  <p>Quoted.</p>\n</blockquote>\n<p>|<br></p>");
  expect(below("<pre><code>x = 1</code></pre>").text).toBe("<pre><code>x = 1</code></pre>\n<p>|<br></p>");
  expect(below("<p><br></p>\n<hr>").text).toBe("<p><br></p>\n<hr>\n<p>|<br></p>");
  expect(below('<p><img src="a.png"></p>').text).toBe('<p><img src="a.png"></p>\n<p>|<br></p>');
  expect(below("<div>Hello</div>").text).toBe("<div>Hello</div>\n<p>|<br></p>");
  expect(below('<div style="height: 300px"></div>').text).toBe('<div style="height: 300px"></div>\n<p>|<br></p>');
  // Does not descend into data-erga-noedit or containers rejected by canEnter (styled cards):
  expect(below("<div data-erga-noedit>\n  <p>Locked</p>\n</div>").text).toBe(
    "<div data-erga-noedit>\n  <p>Locked</p>\n</div>\n<p>|<br></p>"
  );
  expect(below('<section class="card">\n  <p>In card</p>\n</section>', { canEnter: () => false }).text).toBe(
    '<section class="card">\n  <p>In card</p>\n</section>\n<p>|<br></p>'
  );
  // Empty body (with or without a trailing script):
  expect(below("<body>\n</body>").text).toBe("<body>\n  <p>|<br></p>\n</body>");
  expect(below("<body>\n  <script></script>\n</body>").text).toBe("<body>\n  <p>|<br></p>\n  <script></script>\n</body>");
});

test("clicking below an existing empty paragraph places the caret in it without creating another", () => {
  for (const [src, want] of [
    ["<body>\n  <p>One</p>\n  <p><br></p>\n</body>", "<body>\n  <p>One</p>\n  <p>|<br></p>\n</body>"],
    ["<body>\n  <p></p>\n</body>", "<body>\n  <p>|</p>\n</body>"],
    ["<body>\n  <p>   </p>\n</body>", "<body>\n  <p>|   </p>\n</body>"],
    ["<body>\n  <p><strong><br></strong></p>\n</body>", "<body>\n  <p><strong>|<br></strong></p>\n</body>"],
    ["<body>\n  <div><br></div>\n</body>", "<body>\n  <div>|<br></div>\n</body>"],
  ]) {
    expect(below(src)).toEqual({ text: want, changed: false, undo: "type" });
  }
  // A locked empty paragraph is not reused: a new editable paragraph is created after it.
  expect(below("<p><br></p>", { editable: () => false })).toEqual({
    text: "<p><br></p>\n<p>|<br></p>",
    changed: true,
    undo: "own",
  });
});
