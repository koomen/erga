// A reply's Markdown as the agent's panel draws it (shared/browser/markdown.ts): each construct's elements, what stays
// as written, which addresses become links, that no text of a reply becomes HTML, and a reply that streams.

import { expect, test } from "bun:test";
import { address, commentMarkdown, markdown } from "../../../shared/browser/markdown.ts";
import { cpuRatio } from "../../helpers/cpu.ts";

const md = (src: string, streaming = false) => markdown(src, streaming).join("");
const link = (href: string, text: string) => `<a href="${href}" target="_blank" rel="noopener noreferrer">${text}</a>`;

test("headings of each level, with the #s that may close one; a # with no space or no text is no heading", () => {
  expect(markdown("# One\n## Two ##\n### Three\n#### Four\n##### Five\n###### Six")).toEqual([
    "<h1>One</h1>",
    "<h2>Two</h2>",
    "<h3>Three</h3>",
    "<h4>Four</h4>",
    "<h5>Five</h5>",
    "<h6>Six</h6>",
  ]);
  expect(md("### 1. `demo.js` and **more**")).toBe("<h3>1. <code>demo.js</code> and <strong>more</strong></h3>");
  expect(md("#tag and C#\n####### seven\n#")).toBe("<p>#tag and C#<br>####### seven</p>");
});

test("a rule from ---, *** or ___; under a line of text it is a rule too, never a heading", () => {
  expect(markdown("---\n***\n_ _ _\n--")).toEqual(["<hr>", "<hr>", "<hr>", "<p>--</p>"]);
  expect(markdown("Title\n---\ntext")).toEqual(["<p>Title</p>", "<hr>", "<p>text</p>"]);
});

test("lists: bullets, numbers with their start, lists inside lists, tasks, an item's own paragraph and code", () => {
  expect(md("- a\n* b\n+ c")).toBe("<ul><li>a</li><li>b</li><li>c</li></ul>");
  expect(md("3. a\n4. b")).toBe('<ol start="3"><li>a</li><li>b</li></ol>');
  expect(md("- a\n  - b\n    1. c\n  - d\n- e")).toBe("<ul><li>a<ul><li>b<ol><li>c</li></ol></li><li>d</li></ul></li><li>e</li></ul>");
  expect(md("- [ ] todo\n- [x] done\n- [X] done\n- [link]")).toBe(
    '<ul><li class="task">todo</li><li class="task done">done</li><li class="task done">done</li><li>[link]</li></ul>'
  );
  expect(md("1. a\n\n   more\n\n   ```\n   x = 1\n   ```\n\n2. b")).toBe(
    "<ol><li>a<p>more</p><pre><code>x = 1</code></pre></li><li>b</li></ol>"
  );
  // Numbers after bullets are a list of their own.
  expect(markdown("- a\n1. b")).toEqual(["<ul><li>a</li></ul>", "<ol><li>b</li></ol>"]);
});

test("a table: its header, its columns' sides, a bar in code or after a backslash; a row with no line of dashes is text", () => {
  expect(md("| File | Lines | Notes |\n|:--|--:|:-:|\n| `a|b` | 12 | x \\| y |\n| c |")).toBe(
    '<div class="table"><table><thead><tr><th>File</th><th class="r">Lines</th><th class="c">Notes</th></tr></thead>' +
      '<tbody><tr><td><code>a|b</code></td><td class="r">12</td><td class="c">x | y</td></tr>' +
      '<tr><td>c</td><td class="r"></td><td class="c"></td></tr></tbody></table></div>'
  );
  expect(md("a | b\n--|--\n1 | 2")).toBe(
    '<div class="table"><table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table></div>'
  );
  expect(md("| a | b |\n| 1 | 2 |")).toBe("<p>| a | b |<br>| 1 | 2 |</p>");
});

test("a quote, with blocks inside it; a quote in a quote", () => {
  expect(md("> one\n> - item\n>\n> > deep\n\nafter")).toBe(
    "<blockquote><p>one</p><ul><li>item</li></ul><blockquote><p>deep</p></blockquote></blockquote><p>after</p>"
  );
});

test("a code block keeps its text as written, to its closing fence or to the end", () => {
  expect(md("```ts\nconst a = `<b>` + **x**;\n\n# no heading\n```\nafter")).toBe(
    "<pre><code>const a = `&lt;b&gt;` + **x**;\n\n# no heading</code></pre><p>after</p>"
  );
  expect(md("~~~\n```\nx\n~~~")).toBe("<pre><code>```\nx</code></pre>");
  expect(md("````\n```\nx\n````")).toBe("<pre><code>```\nx</code></pre>");
  expect(md("```\nnever closed")).toBe("<pre><code>never closed</code></pre>");
  expect(md("```not a fence``` here")).toBe("<p><code>not a fence</code> here</p>");
});

test("marks in a line: code, bold, italic, both, struck; a backslash keeps a mark as text; a line break stays", () => {
  expect(md("**bold** __bold__ *it* _it_ ***both*** ~~gone~~ `code` ``a ` b``")).toBe(
    "<p><strong>bold</strong> <strong>bold</strong> <em>it</em> <em>it</em> <em><strong>both</strong></em> <del>gone</del> <code>code</code> <code>a ` b</code></p>"
  );
  expect(md("**bold with *italic* and `code` in it**")).toBe(
    "<p><strong>bold with <em>italic</em> and <code>code</code> in it</strong></p>"
  );
  expect(md("\\*not\\* \\# \\[x\\] `*code*`")).toBe("<p>*not* # [x] <code>*code*</code></p>");
  expect(md("one\ntwo<br>three<BR/>four")).toBe("<p>one<br>two<br>three<br>four</p>");
});

test("a * or _ that is no mark stays as written: snake_case, 2*3*4, a * with spaces, a glob, a mark never closed", () => {
  for (const text of [
    "snake_case and my_long_name",
    "2*3*4",
    "5 * 3 * 2",
    "*.ts and *.js",
    "a ** b",
    "**open",
    "a ~tilde~ b",
    "x_",
    "_y z",
  ])
    expect(md(text)).toBe(`<p>${text}</p>`);
});

test("links: a web address and a page of this Erga are links, in a new tab; a bare address too", () => {
  expect(md('[site](https://example.com/a?b=1&c=2 "title")')).toBe(`<p>${link("https://example.com/a?b=1&amp;c=2", "site")}</p>`);
  expect(md("[**doc**](/ada/notes) [mail](mailto:ada@example.com)")).toBe(
    `<p>${link("/ada/notes", "<strong>doc</strong>")} ${link("mailto:ada@example.com", "mail")}</p>`
  );
  expect(md("See https://example.com/a_(b). And <https://example.com>, (http://example.com/x)")).toBe(
    `<p>See ${link("https://example.com/a_(b)", "https://example.com/a_(b)")}. And ${link("https://example.com", "https://example.com")}, (${link("http://example.com/x", "http://example.com/x")})</p>`
  );
  // An image is its link: the panel loads nothing that a reply names.
  expect(md("![chart](https://example.com/c.png)")).toBe(`<p>${link("https://example.com/c.png", "chart")}</p>`);
});

test("a file's address is not a link: its label shows in the code style, with the path and the lines as its tooltip", () => {
  expect(md("[projects/demo.js](file:///Users/ada/projects/my%20app/demo.js#L10-L24)")).toBe(
    '<p><code class="ref" title="/Users/ada/projects/my app/demo.js, lines 10–24">projects/demo.js</code></p>'
  );
  expect(md("[`a.ts`](file:///tmp/a.ts#L7) [b](src/b.ts) [c](./c.ts)")).toBe(
    '<p><code class="ref" title="/tmp/a.ts, line 7">a.ts</code> <code class="ref" title="src/b.ts">b</code> <code class="ref" title="./c.ts">c</code></p>'
  );
});

test("no other address is a link: its label shows as text", () => {
  const bad = [
    "javascript:alert(1)",
    "JavaScript:alert(1)",
    " javascript:alert(1)",
    "java\tscript:alert(1)",
    "java\nscript:alert(1)",
    "\u0001javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:x",
    "blob:https://example.com/1",
    "//evil.example.com/x",
    "/\\evil.example.com",
    "/\t/evil.example.com",
    "\\\\evil.example.com",
    "#top",
    "",
  ];
  for (const url of bad) {
    expect(address(url).kind, url).toBe("none");
    expect(md(`[label](${url})`), url).toBe("<p>label</p>");
  }
  expect(md("<javascript:alert(1)> [x](<javascript:alert(1)>)")).toBe("<p>&lt;javascript:alert(1)&gt; x</p>");
});

test("a reply's HTML is text, in every place a reply's text goes; no attribute comes from the reply but an address and a tooltip", () => {
  const evil = `<img src=x onerror=alert(1)>"'&`;
  const safe = "&lt;img src=x onerror=alert(1)&gt;&quot;&#39;&amp;";
  expect(md(evil)).toBe(`<p>${safe}</p>`);
  expect(md(`# ${evil}`)).toBe(`<h1>${safe}</h1>`);
  expect(md(`- ${evil}\n> ${evil}`)).toBe(`<ul><li>${safe}</li></ul><blockquote><p>${safe}</p></blockquote>`);
  expect(md(`\`${evil}\`\n\`\`\`${evil}\n${evil}\n\`\`\``)).toBe(`<p><code>${safe}</code></p><pre><code>${safe}</code></pre>`);
  expect(md(`| ${evil} |\n|---|\n| ${evil} |`)).toBe(
    `<div class="table"><table><thead><tr><th>${safe}</th></tr></thead><tbody><tr><td>${safe}</td></tr></tbody></table></div>`
  );
  // In an address and in a tooltip, a quote can not end the attribute.
  expect(md(`[a](https://example.com/"onmouseover="alert(1)) [b](file:///x"onmouseover="alert(1))`)).toBe(
    `<p>${link("https://example.com/&quot;onmouseover=&quot;alert(1)", "a")} <code class="ref" title="/x&quot;onmouseover=&quot;alert(1)">b</code></p>`
  );
  expect(md(`[${evil}](https://example.com) [${evil}](a.ts)`)).toBe(
    `<p>${link("https://example.com", safe)} <code class="ref" title="a.ts">${safe}</code></p>`
  );
  // Every element that any of this wrote is one of the renderer's own.
  const all = [evil, `# ${evil}`, `[${evil}](javascript:${evil})`, `<script>${evil}</script>`, `<a href="javascript:alert(1)">x</a>`]
    .map((s) => md(s))
    .join("");
  expect([...new Set([...all.matchAll(/<([a-z0-9]+)/g)].map((m) => m[1]))].sort()).toEqual(["h1", "p"]);
});

test("as a reply streams, a mark still open shows closed, and the start of a mark waits for its text", () => {
  const s = (src: string) => md(src, true);
  expect(s("Some **bo")).toBe("<p>Some <strong>bo</strong></p>");
  expect(s("Some **bold*")).toBe("<p>Some <strong>bold</strong></p>");
  expect(s("Some *it and `co")).toBe("<p>Some <em>it and <code>co</code></em></p>");
  expect(s("a `")).toBe("<p>a </p>");
  expect(s("~~gone")).toBe("<p><del>gone</del></p>");
  // A link shows its label while its address comes; a file's label is in the code style from the start.
  expect(s("See [the site](https://exam")).toBe("<p>See <a>the site</a></p>");
  expect(s("See [a page](/ada")).toBe("<p>See <a>a page</a></p>");
  expect(s("See [demo.js](file:///Users/a")).toBe('<p>See <code class="ref">demo.js</code></p>');
  expect(s("See [demo.js](")).toBe("<p>See demo.js</p>");
  expect(s("See [x](javascript:al")).toBe("<p>See x</p>");
  // A line that is only the start of a mark is not drawn yet.
  for (const start of ["#", "###", "-", "- ", "1", "1.", ">", "> -", "|", "`", "``", "--", "**", "  - "])
    expect(s(`Text.\n\n${start}`), start).toBe("<p>Text.</p>");
  expect(s("Text.\n\n### T")).toBe("<p>Text.</p><h3>T</h3>");
  expect(s("Text.\n\n---")).toBe("<p>Text.</p><hr>");
  // The whole reply shows all of it as written.
  expect(md("Text.\n\n-")).toBe("<p>Text.</p><ul><li></li></ul>");
  expect(md("2 * 3 *")).toBe("<p>2 * 3 *</p>");
  expect(s("2 * 3 *")).toBe("<p>2 * 3</p>");
});

test("as a reply streams, a code block and a table are a code block and a table from their first line", () => {
  const s = (src: string) => md(src, true);
  expect(s("```ts")).toBe("<pre><code></code></pre>");
  expect(s("```ts\nconst a = **1")).toBe("<pre><code>const a = **1</code></pre>");
  // The first characters of the closing fence do not show in the code.
  expect(s("```ts\nx\n``")).toBe("<pre><code>x</code></pre>");
  expect(s("```ts\nx\n```")).toBe("<pre><code>x</code></pre>");
  expect(s("| File | Li")).toBe('<div class="table"><table><thead><tr><th>File</th><th>Li</th></tr></thead><tbody></tbody></table></div>');
  expect(s("| File | Lines |\n|--")).toBe(
    '<div class="table"><table><thead><tr><th>File</th><th>Lines</th></tr></thead><tbody></tbody></table></div>'
  );
  expect(s("| File | Lines |\n|---|--:|\n| a.ts | **1")).toBe(
    '<div class="table"><table><thead><tr><th>File</th><th class="r">Lines</th></tr></thead><tbody><tr><td>a.ts</td><td class="r"><strong>1</strong></td></tr></tbody></table></div>'
  );
});

test("as a reply streams, the blocks before its last one do not change: the panel draws only the last again", () => {
  const reply = [
    "### Plan",
    "",
    "Some **bold** text with a [link](https://example.com) and `code`.",
    "",
    "- one",
    "  - [x] two",
    "",
    "---",
    "",
    "| a | b |",
    "|---|--:|",
    "| 1 | 2 |",
    "",
    "> quote",
    "",
    "```ts",
    "const x = 1;",
    "```",
    "",
    "[demo.js](file:///tmp/demo.js#L1-L2) end.",
  ].join("\n");
  const whole = markdown(reply);
  let before: string[] = [];
  for (let n = 1; n <= reply.length; n++) {
    const now = markdown(reply.slice(0, n), true);
    // A block never goes away for one that came before it, and all but the last two are the whole reply's.
    expect(now.length, reply.slice(0, n)).toBeGreaterThanOrEqual(before.length - 1);
    expect(now.slice(0, -2), reply.slice(0, n)).toEqual(whole.slice(0, Math.max(0, now.length - 2)));
    // No mark shows half-arrived.
    expect(now.join("").replace(/<pre>[\s\S]*?<\/pre>/g, ""), reply.slice(0, n)).not.toMatch(/\*\*|###|\]\(|```|\|/);
    before = now;
  }
  expect(markdown(reply, true)).toEqual(whole);
});

test("marks and blocks nest only so deep, and a long line of marks is drawn in little time", () => {
  const deep = ">".repeat(5000) + " deep";
  const streamStars = "*a ".repeat(5000);
  const brackets = "[".repeat(20000);
  const stars = "*a ".repeat(20000);
  const ticks = "`a ".repeat(20000);
  expect(md(deep)).toContain("deep");
  expect(md(streamStars, true)).toContain("<em>");
  expect(md(brackets)).toBe(`<p>${brackets}</p>`);
  expect(md(stars)).toBe(`<p>${stars.trim()}</p>`);
  expect(md(ticks).startsWith("<p><code>a</code>")).toBe(true);
  const cost = cpuRatio(() => {
    md(deep);
    md(streamStars, true);
    md(brackets);
    md(stars);
    md(ticks);
  });
  expect(cost.ratio, `${cost.cpuMs.toFixed(1)} ms vs base ${cost.baseMs.toFixed(1)} ms`).toBeLessThan(20);
});

test("comments mark mentions in prose, keeping code and link addresses literal", () => {
  const src = "**@[ada]**\r\n- @agent see [notes](https://example.com/@agent)\n- `@[ada]` and [no](javascript:bad)\n\n```\n@agent <b>\n```";
  expect(commentMarkdown(src)).toBe(
    '<p><strong><span class="mention" title="Person">@ada</span></strong></p>' +
      '<ul><li><span class="mention" title="Agent">@agent</span> see ' +
      link("https://example.com/@agent", "notes") +
      "</li><li><code>@[ada]</code> and no</li></ul><pre><code>@agent &lt;b&gt;</code></pre>"
  );
  expect(commentMarkdown("_@agent_")).toBe("<p><em>@agent</em></p>");
  expect(commentMarkdown(">")).toBe("&gt;");
});
