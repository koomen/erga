// The format bar, the link bar, Markdown shortcuts and the slash menu: each changes the text it is for, and no other.
// One page, typed from empty: a bold word, Markdown in a line, the bar's type menu, a link (its bar, its ends, its text), a link made with
// the bar, the clear key, Markdown blocks, the slash menu, the shortcuts' dialog. Then the same page as a reader has it:
// where its links open. And a page with a demo before a heading: a click in the gap between them types a plain
// paragraph there, and ⌘⌥0 makes a block text (2026-12-15: budget 9.5 s to 11 s for that page's load and its steps).
// And a long page with demos: "## ", "### " and ⌘⌥0-3 keep the caret on its line, every frame, and the demos after it
// in the page (2026-12-16: budget 11 s to 14.5 s, that page's load and its 5 half-second watches: 3.2 s measured).
//
// E5, budget 14.5 s (tests/e2e/budget.ts). The risk it covers: The format bar, the link bar, a Markdown shortcut or the
// slash menu changes the wrong text.
import { expect, journey, servers, test } from "../helpers/fixtures";
import { F, openEditor, openEmpty, type Editor } from "../helpers/editor";
import { clickOn, pointerOnPage } from "../helpers/press";
import { play } from "../viewer/frames";
import { watchFrames } from "../helpers/frames";
import { boxFocused, theBox } from "../comments/comments";

const s = await servers.main();

/** Types text with real key presses, a key for each character ("\n" is Enter). */
const keys = async (ed: Editor, text: string) => {
  for (const ch of text) await ed.press(ch == " " ? "Space" : ch == "\n" ? "Enter" : ch);
};
/** In the editor's own controls on the page (C: their shadow root). */
const bar = <T>(ed: Editor, expr: string) => ed.controls<T>(expr) as Promise<T>;
const linkBar = (ed: Editor) =>
  bar<boolean>(ed, `!C.getElementById("fmt").hidden && !C.getElementById("link").hidden && !C.querySelector(".fmt.morphing")`);
const styleBar = (ed: Editor) =>
  bar<boolean>(ed, `!C.getElementById("fmt").hidden && !C.getElementById("style").hidden && !C.querySelector(".fmt.morphing")`);
const field = (ed: Editor, id: string) => bar<string>(ed, `C.getElementById(${JSON.stringify(id)}).value`);
const press = (ed: Editor, sel: string) => bar(ed, `C.querySelector(${JSON.stringify(sel)}).click()`);
type Box = { left: number; top: number; right: number; bottom: number };
const BOX = `(r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom })`;
/** Where the bar is, on the page. */
const barBox = (ed: Editor) => bar<Box>(ed, `(${BOX})(C.getElementById("fmt").getBoundingClientRect())`);
/** Where an element is, on the page. */
const boxOf = (ed: Editor, sel: string) => ed.frame<Box>(`(${BOX})(${F}.querySelector(${JSON.stringify(sel)}).getBoundingClientRect())`);
/** A point in the tab just inside the right edge of an element's text: a click there puts the caret at its end. */
const endOf = async (ed: Editor, sel: string) => {
  const [b, f] = [await boxOf(ed, sel), await ed.frameAt()];
  return { x: f.x + b.right - 1, y: f.y + (b.top + b.bottom) / 2 };
};
/** The slash menu's items as it shows them, the chosen one in brackets; null while it is closed. */
const menu = (ed: Editor) =>
  ed.frame<string[] | null>(
    `(() => { const m = ${F}.querySelector("erga-slash")?.shadowRoot?.getElementById("menu"); return m && !m.hidden ? [...m.querySelectorAll("li")].map((li) => (li.classList.contains("on") ? "[" + li.firstChild.textContent + "]" : li.firstChild.textContent)) : null; })()`
  );
/** The "@" list's rows as it shows them ("@login Role"), the chosen one in brackets; null while it is closed. */
const people = (ed: Editor) =>
  ed.frame<string[] | null>(
    `(() => { const m = ${F}.querySelector("erga-slash")?.shadowRoot?.getElementById("mentions"); return m && !m.hidden ? [...m.querySelectorAll("li")].map((li) => (li.classList.contains("on") ? "[" + li.firstChild.textContent + "]" : li.firstChild.textContent) + " " + li.lastChild.textContent) : null; })()`
  );
const ALL = ["Heading", "List", "To-do", "Quote", "Code", "Table", "Image", "Divider"];
/** The third line, "see the site ok", and its link. */
const SEE = "p:nth-of-type(3)";
const A = `${SEE} a`;
const LINK = `<a href="https://example.com">`;
/** Another Erga address, for a link that opens in this tab. */
const away = () => new URL("/documents?went=1", s.root).href;

journey("the format bar, the link bar, Markdown and the slash menu", () => {
  let ed: Editor;

  // The bar opened above the first line, under the bars that float over the page: the click on Bold went to them.
  test("a word dragged across on the page's first line is bold after a mouse click on the bar's Bold, header folded", async ({ tab }) => {
    ed = await openEmpty(tab); // the journey's one page load in the editor
    await ed.type("Hello brave world");
    const a = await ed.charAt("p", 6),
      b = await ed.charAt("p", 10);
    await ed.drag(a.x, a.y, b.x + 6, b.y);
    await expect.poll(() => styleBar(ed)).toBe(true);
    // The header folds into the avatar; the style bar is the editor's own and stays up and usable.
    const header = () => ed.page.getAttribute("body", "data-header");
    await clickOn(ed.page, ".erga-bar-r .erga-grip");
    await expect.poll(header).toBe("minimized");
    expect(await styleBar(ed)).toBe(true);
    await expect.poll(() => bar<string>(ed, 'getComputedStyle(C.getElementById("fmt")).opacity')).toBe("1");
    await ed.clickIn("erga-controls", "#fmt [data-style=strong]");
    await expect.poll(() => ed.source()).toContain("<p>Hello <strong>brave</strong> world</p>");
    await ed.shows("Hello [brave] world");
    await clickOn(ed.page, ".erga-bar-r .erga-grip");
    await expect.poll(header).toBe("expanded");
  });

  test("⌘B across the end of a bold word bolds the rest as valid HTML; the bar shows bold, and its italic works", async () => {
    // From inside <strong>brave</strong> into the plain text after it.
    const f = await ed.frameAt();
    const r = await ed.frame<{ a: number; b: number; y: number }>(
      `(() => { const st = ${F}.querySelector("p strong").firstChild, t = st.parentNode.nextSibling; const rg = ${F}.createRange(); rg.setStart(st, 1); rg.setEnd(t, 4); const rs = rg.getClientRects(); return { a: rs[0].left + 1, b: rs[rs.length - 1].right - 1, y: rs[0].top + rs[0].height / 2 }; })()`
    );
    await ed.drag(f.x + r.a, f.y + r.y, f.x + r.b, f.y + r.y);
    await expect.poll(() => styleBar(ed)).toBe(true);
    await ed.press("ControlOrMeta+b");
    await expect.poll(() => ed.source()).toContain("<p>Hello <strong>brave</strong> <strong>wor</strong>ld</p>");
    await expect.poll(() => bar<string>(ed, `C.querySelector("#fmt [data-style=strong]").getAttribute("aria-pressed")`)).toBe("true");
    await press(ed, "#fmt [data-style=em]");
    await expect.poll(async () => (await ed.source()).match(/<p>Hello[\s\S]*?<\/p>/)?.[0] ?? "").toMatch(/<em>/);
  });

  test("**bold**, *italic* and `code` lose their marks; a word with underscores stays text", async () => {
    await ed.press("End");
    await keys(ed, "\na **b** *i* `c` snake_case_name");
    await ed.shows(`
      Hello brave world

      a b i c snake_case_name|
    `);
    await expect
      .poll(() =>
        ed.frame(`[...${F}.querySelectorAll("p + p :is(strong, em, code)")].map((e) => e.tagName + ":" + e.textContent).join(" ")`)
      )
      .toBe("STRONG:b EM:i CODE:c");
    // Backspace crosses </code> and </a> boundaries at line end and removes the emptied inline tags.
    await keys(ed, " `ok`");
    await expect.poll(() => ed.source()).toContain("snake_case_name <code>ok</code></p>");
    for (let i = 0; i < 3; i++) await ed.press("Backspace");
    await expect.poll(() => ed.source()).toContain("snake_case_name</p>");
    await keys(ed, " [hi](https://example.com)");
    await expect.poll(() => ed.source()).toContain(`snake_case_name ${LINK}hi</a></p>`);
    await ed.press("Backspace");
    await expect.poll(() => ed.source()).toContain(`snake_case_name ${LINK}h</a></p>`);
    await ed.press("Backspace");
    await ed.press("Backspace");
    await expect.poll(() => ed.source()).toContain("snake_case_name</p>");
  });

  test("the bar's type menu: Heading 2 by the mouse, a numbered list by the keys, Escape; each undo gives a type back", async () => {
    const LINE = "a <strong>b</strong> <em>i</em> <code>c</code> snake_case_name";
    const type = () => bar<string>(ed, `C.getElementById("type").getAttribute("aria-label")`);
    const open = () => bar<boolean>(ed, `!C.getElementById("types").hidden`);
    await ed.selectChars("p:nth-of-type(2)", 1);
    await expect.poll(type).toBe("Text type: Text");
    await ed.clickIn("erga-controls", "#type");
    await ed.clickIn("erga-controls", "#types [data-type=h2]");
    await expect.poll(() => ed.source()).toContain(`<h2>${LINE}</h2>`);
    expect(await ed.textOf("h2")).toBe("a b i c snake_case_name");
    await expect.poll(type).toBe("Text type: Heading 2");
    // The menu opens with the focus on the type that is on: three steps down, the numbered list.
    await ed.clickIn("erga-controls", "#type");
    await expect.poll(() => bar<string>(ed, `C.activeElement?.dataset.type`)).toBe("h2");
    for (const key of ["ArrowDown", "ArrowDown", "ArrowDown", "Enter"]) await ed.press(key);
    await expect.poll(() => ed.source()).toMatch(new RegExp(`<ol>\\s*<li>${LINE}</li>\\s*</ol>`));
    await expect.poll(type).toBe("Text type: Numbered list");
    // Escape closes the menu and changes nothing: the keys are the text's again.
    await ed.clickIn("erga-controls", "#type");
    await expect.poll(open).toBe(true);
    await ed.press("Escape");
    await expect.poll(open).toBe(false);
    await ed.press("ControlOrMeta+z");
    await expect.poll(() => ed.source()).toContain(`<h2>${LINE}</h2>`);
    await ed.press("ControlOrMeta+z");
    await expect.poll(() => ed.source()).toContain(`<p>${LINE}</p>`);
    expect(await ed.count("h2, ol")).toBe(0);
    await ed.press("End");
  });

  // The link bar is taller than the style bar. Near the page's top it opened above its link, over the top bar and the
  // document's title. Here the link is on the third line: the style bar has room above this line, the link bar has not.
  test("a link near the top of the page: its bar opens below it, clear of the top bar", async () => {
    await keys(ed, "\nsee [the site](https://example.com) ok");
    await expect.poll(() => ed.source()).toContain(`<p>see ${LINK}the site</a> ok</p>`);
    // Was a bug (Pete's, 2026-12-11): the pointer resting on a link shows its tooltip; a pinch there zoomed the page and
    // left the tooltip where it was on the screen. It stays under its link, 6 px below it.
    const under = async () => {
      const k = await ed.page.evaluate(() => (window as unknown as { ergaFrames: { scale(): number } }).ergaFrames.scale());
      const [t, a] = (await ed.frame<number[][]>(
        `[${F}.querySelector("erga-controls").shadowRoot.getElementById("tip"), ${F}.querySelector(${JSON.stringify(A)})].map((e) => (({ left, top, bottom }) => [left, top, bottom, e.hidden ? 1 : 0])(e.getBoundingClientRect()))`
      ))!;
      return t[3] ? "hidden" : `${Math.round((t[0] - a[0]) * k)} ${Math.round((t[1] - a[2]) * k)} ${k > 1.3 ? "zoomed" : "100%"}`;
    };
    const on = await ed.charAt(A, 2);
    await ed.page.mouse.move(on.x, on.y);
    await expect.poll(under).toBe("0 6 100%");
    await play(ed.page, [{ pinch: -10, steps: 5, at: on }]);
    await expect.poll(under).toMatch(/^-?[0-2] [4-8] zoomed$/);
    await ed.press("ControlOrMeta+Digit0");
    await expect.poll(under).toBe("hidden");
    const line = await boxOf(ed, SEE);
    await ed.selectChars(SEE, 3);
    await expect.poll(() => styleBar(ed)).toBe(true);
    expect((await barBox(ed)).bottom, "the style bar is above this line").toBeLessThanOrEqual(line.top);
    const at = await ed.charAt(A, 2);
    await ed.click(at.x, at.y);
    await expect.poll(() => linkBar(ed)).toBe(true);
    const box = await barBox(ed);
    expect(box.top, "the link bar is below its link").toBeGreaterThanOrEqual((await boxOf(ed, A)).bottom);
    // The bar is the page's (in its frame), the top bar the tab's: both in the tab's coordinates.
    const covered = await ed.eval<string[]>(
      `(() => { const p = document.getElementById("frame").getBoundingClientRect(), b = ${JSON.stringify(box)}; const f = { left: p.left + b.left, top: p.top + b.top, right: p.left + b.right, bottom: p.top + b.bottom }; return [".chrome-nav", ".chrome-top"].filter((s) => { const t = document.querySelector(s).getBoundingClientRect(); return f.top < t.bottom && f.bottom > t.top && f.left < t.right && f.right > t.left; }); })()`
    );
    expect(covered).toEqual([]);
  });

  // The bar showed with the caret at a link's start or end, where typing may not go into the link.
  test("the link bar shows for a caret inside a link, not at its start or its end, by click or by arrows", async () => {
    // "see <a>the site</a> ok": the link's first character, and a point inside it.
    const [first, inside, end] = [await ed.charAt(A, 0), await ed.charAt(A, 2), await endOf(ed, A)];
    await ed.click(inside.x, inside.y);
    await expect.poll(() => linkBar(ed)).toBe(true);
    // A click at its start: the caret after "see ", where the link starts.
    await ed.click(first.x - 1, first.y);
    await expect.poll(() => linkBar(ed)).toBe(false);
    await ed.press("ArrowRight");
    await expect.poll(() => linkBar(ed)).toBe(true);
    await ed.press("ArrowLeft");
    await expect.poll(() => linkBar(ed)).toBe(false);
    // A click at its end, after "e".
    await ed.click(inside.x, inside.y);
    await expect.poll(() => linkBar(ed)).toBe(true);
    await ed.click(end.x, end.y);
    await expect.poll(() => linkBar(ed)).toBe(false);
    await ed.press("ArrowLeft");
    await expect.poll(() => linkBar(ed)).toBe(true);
    await ed.press("ArrowRight");
    await expect.poll(() => linkBar(ed)).toBe(false);
    // Typing at the end exits the link after </a>: no bar.
    await ed.type("s");
    await expect.poll(() => ed.source()).toContain(`>the site</a>s ok`);
    expect(await linkBar(ed)).toBe(false);
    await ed.press("Backspace");
    await expect.poll(() => ed.source()).toContain(`>the site</a> ok`);
  });

  test("a click in a link puts the caret there and shows the link bar, without following the link; typing, Enter and Shift+Enter at its end exit it", async () => {
    const url = ed.page.url();
    const at = await ed.charAt(A, 2);
    await ed.click(at.x, at.y);
    await expect.poll(() => linkBar(ed)).toBe(true);
    expect(await field(ed, "link-url")).toBe("https://example.com");
    expect(await field(ed, "link-text")).toBe("the site");
    expect(ed.page.url()).toBe(url);
    // The focus stayed in the page: typing goes into the link, and the bar follows it.
    await ed.type("X");
    await expect.poll(() => ed.source()).toContain(`${LINK}thXe site</a>`);
    await expect.poll(() => field(ed, "link-text")).toBe("thXe site");
    // At its end: letters, Shift+Enter, and Enter all land outside </a>.
    for (let i = 0; i < 6; i++) await ed.press("ArrowRight");
    await ed.type("s");
    await expect.poll(() => ed.source()).toContain(`>thXe site</a>s ok`);
    await ed.press("Backspace");
    await ed.press("Shift+Enter");
    await ed.type("L2");
    await expect.poll(() => ed.source()).toContain(`>thXe site</a><br>L2 ok`);
    await ed.press("ControlOrMeta+z");
    await ed.press("ControlOrMeta+z");
    await expect.poll(() => ed.source()).toContain(`>thXe site</a> ok`);
    await ed.type(" ok");
    await expect.poll(() => ed.source()).toContain(`>thXe site</a> ok ok`);
    // At its start.
    const start = await ed.charAt(A, 0);
    await ed.click(start.x - 1, start.y);
    await ed.type("Z");
    await expect.poll(() => ed.source()).toContain(`see ${LINK}ZthXe site</a>`);
  });

  test("the link bar changes a link's text; Esc closes it until a click in the link; it removes the link, and undo brings it back", async () => {
    const at = await ed.charAt(A, 2);
    await ed.click(at.x, at.y);
    await expect.poll(() => linkBar(ed)).toBe(true);
    await bar(ed, `C.getElementById("link-text").focus()`);
    await ed.press("ControlOrMeta+a");
    await ed.type("the example");
    await ed.press("Enter");
    await expect.poll(() => ed.source()).toContain(`see ${LINK}the example</a> ok ok`);
    // Esc closes the link bar while the caret stays in the link; a click there opens it again.
    const again = await ed.charAt(A, 3);
    await ed.click(again.x, again.y);
    await expect.poll(() => linkBar(ed)).toBe(true);
    await ed.press("Escape");
    await expect.poll(() => bar<boolean>(ed, `C.getElementById("fmt").hidden`)).toBe(true);
    await ed.click(again.x, again.y);
    await expect.poll(() => linkBar(ed)).toBe(true);
    await press(ed, "#fmt [data-link=remove]");
    await expect.poll(() => ed.source()).toContain("<p>see the example ok ok</p>");
    await ed.press("ControlOrMeta+z");
    await expect.poll(() => ed.source()).toContain(`<p>see ${LINK}the example</a> ok ok</p>`);
  });

  test("a click in the page while the link bar is open applies it to its own selection, not where the click goes; Esc applies nothing", async () => {
    // "see", on the link's own line: the link bar opens below the line, and leaves the other link free for the click.
    await ed.selectChars(SEE, 3);
    await expect.poll(() => styleBar(ed)).toBe(true);
    await press(ed, "#fmt [data-act=link]");
    await expect.poll(() => linkBar(ed)).toBe(true);
    await ed.type("example.com/a");
    await ed.press("Escape");
    await expect.poll(() => styleBar(ed)).toBe(true);
    await press(ed, "#fmt [data-act=link]");
    await expect.poll(() => linkBar(ed)).toBe(true);
    await ed.type("example.com/b");
    // A click in the other link: the new link is on "see", and the other link stays as it was.
    const at = await ed.charAt(`${SEE} a[href$=".com"]`, 2);
    await ed.click(at.x, at.y);
    await expect.poll(() => ed.source()).toContain(`<p><a href="https://example.com/b">see</a> ${LINK}the example</a> ok ok</p>`);
    expect(await ed.source()).not.toContain("example.com/a");
  });

  test("⌘\\ takes every style off the selection (bold, italic, code, links), as one undo step", async () => {
    const original = await ed.source();
    // The first three lines.
    const [from, to] = [await ed.charAt("p", 0), await endOf(ed, `${SEE} a + a`)];
    await ed.drag(from.x - 1, from.y, to.x + 30, to.y);
    await ed.press("ControlOrMeta+\\");
    await expect
      .poll(() => ed.source())
      .toContain("<p>Hello brave world</p>\n<p>a b i c snake_case_name</p>\n<p>see the example ok ok</p>");
    await ed.press("ControlOrMeta+z");
    await expect.poll(() => ed.source()).toBe(original);
  });

  test("⌘⇧7 numbers the current paragraph, ⌘⇧8 switches a selection to bullets and back to text, one Undo each", async () => {
    const original = await ed.source();
    await ed.clickEnd("p");
    await ed.press("ControlOrMeta+Shift+Digit7");
    await expect.poll(() => ed.count("ol > li")).toBe(1);
    expect(await ed.textOf("ol > li")).toBe("Hello brave world");
    const numbered = await ed.source();
    const a = await ed.charAt("li", 1),
      b = await ed.charAt("p", 1);
    await ed.drag(a.x, a.y, b.x, b.y);
    await ed.press("ControlOrMeta+Shift+Digit8");
    await expect.poll(() => ed.count("ul > li")).toBe(2);
    expect(await ed.count("ol")).toBe(0);
    expect(await ed.textOf("ul > li:last-child")).toBe("a b i c snake_case_name");
    const bullets = await ed.source();
    // A layout where Shift+8 produces "+". The physical key still toggles the list and must not zoom the page.
    await ed.rawKey({ key: "+", code: "Digit8", windowsVirtualKeyCode: 56 }, ["ControlOrMeta", "Shift"]);
    await expect.poll(() => ed.count("p")).toBe(3);
    for (const before of [bullets, numbered, original]) {
      await ed.press("ControlOrMeta+z");
      await expect.poll(() => ed.source()).toBe(before);
    }
    expect(await ed.page.locator("#btn-zoom").textContent()).toBe("100%");
  });

  test("#, - and 1. with a space make a heading and lists; undo gives back the typed marks", async () => {
    await ed.clickEnd(SEE);
    await keys(ed, "\n## Plan\n- Milk\nEggs\n\n1. One\nTwo");
    const top = `
      Hello brave world

      a b i c snake_case_name

      see the example ok ok

      ## Plan

      • Milk
      • Eggs

      1. One
      2. Two`;
    await ed.shows(`${top}|`);
    await keys(ed, "\n\n* ");
    await ed.shows(`${top}\n\n      • |`);
    await ed.press("ControlOrMeta+z");
    await ed.shows(`${top}\n\n      * |`);
  });

  test("/ opens the menu; the arrows and Enter choose; letters filter; Esc leaves the / as text; no menu in a sentence", async () => {
    // The line has "* " from the step before: the menu is for an empty line.
    await ed.press("Backspace");
    await ed.press("Backspace");
    await ed.type("/");
    await expect.poll(() => menu(ed)).toEqual(["[Heading]", ...ALL.slice(1)]);
    await ed.press("ArrowDown");
    await expect.poll(() => menu(ed)).toEqual(["Heading", "[List]", ...ALL.slice(2)]);
    await ed.press("Enter");
    await expect.poll(() => menu(ed)).toBeNull();
    await keys(ed, "[Tea](https://example.com)\nCoffee");
    await expect.poll(() => ed.source()).toMatch(/<ul>\s*<li><a href="https:\/\/example\.com">Tea<\/a><\/li>\s*<li>Coffee<\/li>\s*<\/ul>/);
    for (let i = 0; i < 4; i++) await ed.press("ControlOrMeta+z");
    await ed.type("Tea");
    await expect.poll(() => ed.source()).toMatch(/<ul>\s*<li>Tea<\/li>\s*<\/ul>/);

    // A new paragraph after the list (Enter two times), then a heading by its letters.
    await ed.press("Enter");
    await ed.press("Enter");
    await ed.type("/he");
    await expect.poll(() => menu(ed)).toEqual(["[Heading]"]);
    await ed.press("Enter");
    await ed.type("Next");
    await expect.poll(() => ed.source()).toContain("<h2>Next</h2>");

    // Esc: the menu closes, the "/" stays, and more letters do not open it again.
    await ed.press("Enter");
    await ed.type("/");
    await expect.poll(async () => (await menu(ed))?.length).toBe(8);
    // Through a pinch at the caret, the menu stays at the caret: its left edge at the caret's, 6 px under the line or over it.
    const gap = async () => {
      const k = await ed.page.evaluate(() => (window as unknown as { ergaFrames: { scale(): number } }).ergaFrames.scale());
      const [m, c] = (await ed.frame<number[][]>(
        `[${F}.querySelector("erga-slash").shadowRoot.getElementById("menu").getBoundingClientRect(), ${F}.getSelection().getRangeAt(0).getBoundingClientRect()].map((r) => [r.left, r.top, r.bottom])`
      ))!;
      const d = (v: number) => Math.round(v * k);
      return { k, across: d(m[0] - c[0]), under: d(m[1] - c[2]), over: d(c[1] - m[2]) };
    };
    const near = (g: { across: number; under: number; over: number }) =>
      Math.abs(g.across) <= 2 && (Math.abs(g.under - 6) <= 2 || Math.abs(g.over - 6) <= 2);
    expect(near(await gap()), JSON.stringify(await gap())).toBe(true);
    const caret = await ed.frame<number[]>(`(({ left, top }) => [left, top])(${F}.getSelection().getRangeAt(0).getBoundingClientRect())`),
      f = await ed.frameAt();
    await play(ed.page, [{ pinch: -10, steps: 5, at: { x: f.x + caret![0] + 4, y: f.y + caret![1] + 4 } }]);
    await expect.poll(async () => (await gap()).k).toBeGreaterThan(1.3);
    await expect.poll(async () => near(await gap()) || JSON.stringify(await gap())).toBe(true);
    await ed.press("ControlOrMeta+Digit0");
    await expect.poll(async () => (await gap()).k).toBe(1);
    await ed.press("Escape");
    await expect.poll(() => menu(ed)).toBeNull();
    await ed.clickEnd("body > p:last-child");
    await ed.type("x");
    expect(await menu(ed)).toBeNull();
    await expect.poll(() => ed.source()).toContain("<p>/x</p>");
    // In a sentence: never.
    await ed.type(" and /");
    expect(await menu(ed)).toBeNull();
    await expect.poll(() => ed.source()).toContain("<p>/x and /</p>");
  });

  test("the link button turns the style bar into the link bar; Enter links the selection, opening in this tab; × goes back; a click on the new link doesn't follow it", async () => {
    const url = ed.page.url();
    await ed.selectChars("h2", 4);
    await expect.poll(() => styleBar(ed)).toBe(true);
    await press(ed, "#fmt [data-act=link]");
    await expect.poll(() => linkBar(ed)).toBe(true);
    expect(await bar<string>(ed, "C.activeElement?.id")).toBe("link-url");
    expect(await field(ed, "link-text")).toBe("Plan");
    // An address that runs code is refused, and the bar stays open on it, to correct it. (It closed: the next keys
    // went to the text, and took the selected word's place.)
    await ed.type("javascript:alert(1)");
    await ed.press("Enter");
    await expect
      .poll(() => bar<string>(ed, `C.getElementById("note").hidden ? "" : C.getElementById("note").textContent`))
      .toMatch(/^Only web, email and phone addresses/);
    expect([await linkBar(ed), await bar<string>(ed, "C.activeElement?.id"), await field(ed, "link-url")]).toEqual([
      true,
      "link-url",
      "javascript:alert(1)",
    ]);
    await ed.type(away());
    await press(ed, "#fmt [data-link=tab]");
    await ed.press("Enter");
    const made = `<h2><a href="${away()}" target="_self">Plan</a></h2>`;
    await expect.poll(() => ed.source()).toContain(made);
    await expect.poll(() => styleBar(ed)).toBe(true);
    // The link bar again, for the link that's there now; × goes back to the style bar and changes nothing.
    await press(ed, "#fmt [data-act=link]");
    await expect.poll(() => linkBar(ed)).toBe(true);
    expect(await field(ed, "link-url")).toBe(away());
    expect(await bar<string>(ed, `C.querySelector("#fmt [data-link=tab]").getAttribute("aria-checked")`)).toBe("false");
    await press(ed, "#fmt [data-link=close]");
    await expect.poll(() => styleBar(ed)).toBe(true);
    expect(await ed.source()).toContain(made);
    // A click on the new link: the caret and the link bar, and the editor stays (the steps after this one need it).
    const at = await ed.charAt("h2 a", 2);
    await ed.click(at.x, at.y);
    await expect.poll(() => linkBar(ed)).toBe(true);
    expect(await ed.caretIn("h2 a")).toBe(true);
    expect(ed.page.url()).toBe(url);
    expect(await bar<string>(ed, `C.querySelector("#fmt [data-link=tab] .label").textContent`)).toBe("Opens in this tab");
  });

  test('⌘K, "short" and Enter open the shortcuts in a dialog, with the Markdown, the comment and the editor\'s key; Esc closes it, the caret back in the text; ⌘/ opens it too; no bar has a button for it', async () => {
    const page = ed.page;
    const open = () => ed.eval<boolean>(`!!document.querySelector("#erga-shortcuts:modal")`);
    expect(await open()).toBe(false);
    expect(await ed.eval<number>(`document.querySelectorAll("#btn-help, .chrome-top [aria-label*=hortcuts]").length`)).toBe(0);
    await page.keyboard.press("ControlOrMeta+k");
    const picked = () =>
      ed.eval<string | null>(
        `document.activeElement?.matches(".erga-qs-input") ? document.querySelector(".erga-qs-item[aria-selected=true] b")?.textContent ?? null : null`
      );
    await expect.poll(picked).not.toBeNull();
    await page.keyboard.type("short");
    await expect.poll(picked).toBe("Keyboard shortcuts");
    await page.keyboard.press("Enter");
    await expect.poll(open).toBe(true);
    // The focus is in it, and the page behind it takes no key.
    expect(await ed.eval<boolean>(`document.getElementById("erga-shortcuts").contains(document.activeElement)`)).toBe(true);
    const rows = await ed.eval<string[]>(
      `[...document.querySelectorAll("#erga-shortcuts dt")].map((d) => d.textContent + ": " + d.nextElementSibling.textContent.replace(/\\s+/g, " ").trim())`
    );
    // A Mac's keys; another system shows its own names for them (client/common/shortcuts-dialog.ts).
    const keys = (row: string) =>
      process.platform == "darwin" ? row : row.replace(/⌘/g, "Ctrl").replace(/⌥/g, "Alt").replace(/⇧/g, "Shift");
    const mac = [
      "Bold: ⌘B",
      "Italic: ⌘I",
      "Code: ⌘E",
      "Link: ⌘⇧K",
      "Clear formatting: ⌘\\",
      "Text: ⌘⌥0",
      "Heading 1, 2, 3: ⌘⌥1 to 3",
      "Numbered list: ⌘⇧7",
      "Bulleted list: ⌘⇧8",
      "Comment: ⌘⌥M",
      "Insert a block: /",
      "Heading: # to ######",
      "List: - or 1.",
      "To-do: [ ]",
      "Quote: >",
      "Code block: ``` Enter",
      "Divider: --- Enter",
      "Indent a list item: Tab / ⇧Tab",
      "New paragraph: Enter",
      "Line break: ⇧Enter",
      "Undo / redo: ⌘Z / ⌘⇧Z",
      "Leave text: Esc",
      "Open or close the editor: ⌘⇧E",
      "Agent: ⌘J",
      "Go to a document or page: ⌘K",
      "Zoom: ⌘+ ⌘− ⌘0",
      "Print: ⌘P",
      "This list: ⌘/",
    ];
    expect(rows).toEqual(mac.map(keys));
    // Esc closes it, and the caret is in the text again; ⌘/ opens it and closes it; its ✕ closes it too.
    await page.keyboard.press("Escape");
    await expect.poll(open).toBe(false);
    await expect.poll(() => ed.caretIn("h2 a")).toBe(true);
    await page.keyboard.press("ControlOrMeta+/");
    await expect.poll(open).toBe(true);
    await page.keyboard.press("ControlOrMeta+/");
    await expect.poll(open).toBe(false);
    await page.keyboard.press("ControlOrMeta+/");
    await expect.poll(open).toBe(true);
    await clickOn(page, "#erga-shortcuts .close");
    await expect.poll(open).toBe(false);
    await expect.poll(() => ed.caretIn("h2 a")).toBe(true);
  });

  test("newly typed or pasted URLs auto-link, and removing a link does not re-link when text follows it", async () => {
    await ed.clickEnd("body > p:last-child");
    await ed.press("Enter");
    await keys(ed, "https://example.com. ");
    await expect.poll(() => ed.source()).toContain('<p><a href="https://example.com">https://example.com</a>.&nbsp;</p>');
    const at = await ed.charAt("body > p:last-child a", 8);
    await ed.click(at.x, at.y);
    await expect.poll(() => linkBar(ed)).toBe(true);
    await press(ed, "#fmt [data-link=remove]");
    await expect.poll(() => ed.source()).toContain("<p>https://example.com.&nbsp;</p>");
    // Move to end, remove the dot/space, and type a new space + text: must NOT re-link.
    await ed.clickEnd("body > p:last-child");
    await ed.press("Backspace");
    await ed.press("Backspace");
    await keys(ed, " ok");
    await expect.poll(() => ed.source()).toContain("<p>https://example.com ok</p>");
    // Pasting text containing a URL auto-links it (undo restores link count for the reader step).
    await ed.frame(
      `(() => { const dt = new DataTransfer(); dt.setData("text/plain", " See www.example.com."); ${F}.activeElement.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true })); })()`
    );
    await expect.poll(() => ed.source()).toContain('<a href="https://www.example.com">www.example.com</a>.');
    await ed.press("ControlOrMeta+z");
    await expect.poll(() => ed.source()).toContain("<p>https://example.com ok</p>");
  });

  test("at a phone's width, @ and letters in the text open the comment box's list at the caret, in sight; a pick opens the comment box on the mention, which holds it", async ({
    tab,
  }) => {
    const wide = tab.page.viewportSize()!;
    await tab.page.setViewportSize({ width: 390, height: 760 });
    /** The words that the page highlights for its comments. */
    const lit = () =>
      ed.frame<string[]>(`["erga-comment", "erga-comment-on"].flatMap((n) => [...(CSS.highlights.get(n) ?? [])].map(String))`);
    await ed.clickEnd("body > p:last-child");
    await ed.press("Enter");
    await ed.type("Ask @");
    await expect.poll(() => people(ed)).toEqual(["[@agent] Agent", "@tester Owner"]);
    await ed.type("ag");
    await expect.poll(() => people(ed)).toEqual(["[@agent] Agent"]);
    // In the window's part in sight.
    const room = await ed.frame<{ top: number; bottom: number; floor: number }>(`(() => {
      const r = ${F}.querySelector("erga-slash").shadowRoot.getElementById("mentions").getBoundingClientRect(),
        dock = ${F}.querySelector("erga-controls")?.shadowRoot?.getElementById("dock");
      return { top: r.top, bottom: r.bottom, floor: Math.min(visualViewport.offsetTop + visualViewport.height, dock && !dock.hidden ? dock.getBoundingClientRect().top : Infinity) };
    })()`);
    expect(room!.top).toBeGreaterThanOrEqual(0);
    expect(room!.bottom).toBeLessThanOrEqual(room!.floor);
    // Picked: the mention in the text, and a new comment on it alone, whose box has the keys and starts with it.
    await ed.press("Enter");
    await expect.poll(() => people(ed)).toBeNull();
    await boxFocused(ed, "Comment");
    expect((await theBox(ed))!.value).toBe("@agent ");
    await expect.poll(lit).toEqual(["@agent"]);
    // Esc: the box closes, and the text keeps the mention, the caret after it.
    await ed.press("Escape");
    await expect.poll(() => theBox(ed)).toBeNull();
    await ed.type("x @te");
    await expect.poll(() => people(ed)).toEqual(["[@tester] Owner"]);
    // A person picked: the same, with their mention.
    await ed.press("Enter");
    await boxFocused(ed, "Comment");
    expect((await theBox(ed))!.value).toBe("@[tester] ");
    await ed.press("Escape");
    await expect.poll(() => ed.source()).toContain("<p>Ask @agent x @[tester]");
    await tab.page.setViewportSize(wide);
  });

  test("for readers, a link that leaves the document opens a new tab; the one set to open in this tab takes the tab", async () => {
    const page = ed.page;
    /** In the document's page, as a reader has it (the tab's own frames). */
    const inPage = async <T>(expr: string) =>
      (
        await Promise.all(
          page
            .frames()
            .filter((f) => f.parentFrame() == page.mainFrame())
            .map((f) => f.evaluate(expr).catch(() => null))
        )
      ).find((v) => v != null) as T | undefined;
    // (The links go to example.com: the test answers for it, so that no request leaves this machine.)
    await page
      .context()
      .route("https://example.com/**", (route) => route.fulfill({ contentType: "text/html", body: "<title>Example</title>" }));
    await page.goto(ed.address); // the page as a reader has it: the journey's second page load
    await expect.poll(() => inPage<number>(`document.querySelectorAll("a").length || null`)).toBe(3);
    // The "@agent" picked in the editor was saved: it is there after the load.
    expect(await inPage<string>(`document.body.textContent`)).toContain("Ask @agent x");
    const popup = page.context().waitForEvent("page");
    await inPage(`(document.querySelector("p a").click(), 1)`);
    const other = await popup;
    await expect.poll(() => other.url()).toContain("example.com");
    await other.close();
    // In this tab: a reader's click (a real one) on the heading's link, to another Erga address, takes the whole tab, not
    // the page's frame.
    const box = await page.evaluate(() => {
      const r = document.getElementById("frame")!.getBoundingClientRect();
      return { x: r.left, y: r.top };
    });
    const r = (await inPage<{ x: number; y: number }>(
      `(() => { const b = document.querySelector("h2 a").getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`
    ))!;
    await pointerOnPage(page, box.x + r.x, box.y + r.y);
    await page.mouse.click(box.x + r.x, box.y + r.y);
    await expect.poll(() => page.url()).toContain("went=1");
  });
});

// Pete's bug (2026-12-15): a click below a demo (data-erga-noedit) put the caret at the start of the heading after it,
// and the text went into the heading. The click is a plain paragraph's caret in the gap (space.ts), which adds nothing
// to the file until a key types.
journey("a paragraph in the gap after a demo, and the key for text", () => {
  let ed: Editor;
  const FILE = `data-erga-noedit>A demo</div>\n  <h2 id="next">Next section</h2>`;
  const inGap = async () => {
    const [d, n, f] = [await boxOf(ed, "#demo"), await boxOf(ed, "#next"), await ed.frameAt()];
    await ed.click(f.x + d.left + 40, f.y + (d.bottom + n.top) / 2);
  };

  test("a click between a demo and a heading, then typing: a new paragraph between them, the heading as it was", async ({ tab }) => {
    ed = await openEditor(tab, s, "gap");
    const top = async () => (await boxOf(ed, "#next")).top;
    const was = await top();
    // A paragraph's line on this page (#intro has one).
    const line = await ed.frame<number>(`${F}.querySelector("#intro").getBoundingClientRect().height`);
    const height = (sel: string) => ed.frame<number>(`${F}.querySelector("${sel}")?.getBoundingClientRect().height ?? 0`);
    await inGap();
    // Pete (2026-12-15): at the click, before a key, the heading makes room for the paragraph's line, the caret is an
    // empty paragraph's (not the heading's), and the file has nothing new.
    await expect.poll(async () => (await top()) - was).toBeGreaterThan(line);
    expect((await top()) - was, "about a paragraph's line and its margin").toBeLessThan(line * 2.5);
    const gap = await height("erga-gap");
    expect(await ed.source()).toContain(FILE);
    await ed.press("Backspace");
    expect(await ed.source(), "a click and Backspace in the gap change nothing").toContain(FILE);
    await expect.poll(top).toBe(was);
    // A click on the gap's line keeps it; Enter puts the empty paragraph there, its caret as high as the gap's was.
    await inGap();
    const [g, f] = [await boxOf(ed, "p[data-erga=gap]"), await ed.frameAt()];
    await ed.click(f.x + g.left + 40, f.y + (g.top + g.bottom) / 2);
    await ed.press("Enter");
    await expect.poll(() => height("erga-caret")).toBeGreaterThan(0);
    expect(Math.abs((await height("erga-caret")) - gap), "the gap caret is an empty paragraph's").toBeLessThan(1);
    await keys(ed, "Plain words");
    await expect
      .poll(() => ed.source())
      .toContain(`data-erga-noedit>A demo</div>\n  <p>Plain words</p>\n  <h2 id="next">Next section</h2>`);
  });

  test("in the padding above a heading after a figure, ⌘⌥1 makes the gap's line a heading 1; below the last demo, a paragraph", async () => {
    await ed.frame(`${F}.querySelector("#padded").scrollIntoView({ block: "center" })`);
    const [p, f] = [await boxOf(ed, "#padded"), await ed.frameAt()];
    await ed.click(f.x + p.left + 40, f.y + p.top + 6);
    await ed.press("ControlOrMeta+Alt+1");
    await keys(ed, "Big");
    await expect.poll(() => ed.source()).toContain(`</figure>\n  <h1>Big</h1>\n  <h3 id="padded"`);
    await ed.frame(`${F}.querySelector("#end-demo").scrollIntoView({ block: "start" })`);
    const e = await boxOf(ed, "#end-demo");
    await ed.click(f.x + e.left + 40, f.y + e.bottom + 30);
    await keys(ed, "End");
    await expect.poll(() => ed.source()).toContain(`Another demo</div>\n  <p>End</p>`);
  });

  test("⌘⌥0 (Ctrl+Alt+0) makes the heading text, ⌘⌥2 a heading again", async () => {
    await ed.clickEnd("#next");
    await ed.press("ControlOrMeta+Alt+0");
    await expect.poll(() => ed.source()).toContain(`<p id="next">Next section</p>`);
    await ed.press("ControlOrMeta+Alt+2");
    await expect.poll(() => ed.source()).toContain(`<h2 id="next">Next section</h2>`);
  });
});

// Pete's bug (2026-12-15): "## " or "### " made the caret jump on a page with demos. The paragraph's new tag left its old
// node in place while the page put the new one in, and each block after it, every demo too, was taken out of the page
// and put back (mirror.ts, place): a demo lost its own scroll, and a page's script that watches its nodes heard each
// one go. Now only the line changes, and the page scrolls by what its new margin adds: the caret stays on its line.
journey("a heading made by Markdown or a key keeps the caret's line and the demos after it", () => {
  /** The drawn caret's middle, on every frame from the key until 500 ms after; and each block taken out and put back. */
  const watch = async (ed: Editor, key: string) => {
    await ed.frame(`(() => {
      const moved = (window.__moved = []);
      window.__mo?.disconnect();
      // (A node taken out and put back is in the page again when this hears of it.)
      window.__mo = new MutationObserver((ms) => ms.forEach((m) => m.removedNodes.forEach((n) => n.isConnected && n.id && moved.push(n.id))));
      window.__mo.observe(${F}.querySelector("main"), { childList: true });
    })()`);
    await ed.frame(
      watchFrames(
        `${F}.documentElement`,
        `(({ top, height }) => ({ y: height ? top + height / 2 : null }))(${F}.querySelector("erga-caret").getBoundingClientRect())`
      )
    );
    await ed.press(key);
    return ed.frame<{ ys: number[]; moved: string[] }>(`new Promise((done) => {
      const t0 = performance.now(), frame = () => {
        if (performance.now() - t0 < 500) return requestAnimationFrame(frame);
        window.__mo.disconnect();
        done({ ys: window.__frames().map((f) => f.y).filter((y) => y != null), moved: window.__moved });
      };
      requestAnimationFrame(frame);
    })`);
  };
  /** The caret on `sel`'s line (at its start, or on a new empty line after it), that line `at` of the way down the window. */
  const lineAt = async (ed: Editor, sel: string, at: number, empty: boolean) => {
    await ed.clickEnd(sel);
    await ed.press(empty ? "Enter" : "Home");
    await ed.frame(`scrollBy(0, ${F}.querySelector("erga-caret").getBoundingClientRect().top - innerHeight * ${at})`);
    await drawnAt(ed, at);
  };
  const drawnAt = (ed: Editor, at: number) =>
    expect
      .poll(() => ed.frame<number>(`Math.abs(${F}.querySelector("erga-caret").getBoundingClientRect().top / innerHeight - ${at})`))
      .toBeLessThan(0.1);

  test("near the top, in the middle and near the bottom, on a line with text and an empty one: the caret moves under 2 px on every frame", async ({
    tab,
  }) => {
    const ed = await openEditor(tab, s, "heading-demo");
    for (const [sel, at, empty, steps] of [
      [
        "#p11",
        0.15,
        false,
        [
          ["##", "Space", "h2"],
          ["", "ControlOrMeta+Alt+Digit0", "p"],
        ],
      ],
      [
        "#p18",
        0.5,
        true,
        [
          ["###", "Space", "h3"],
          ["", "ControlOrMeta+Alt+Digit2", "h2"],
        ],
      ],
      ["#p30", 0.85, false, [["##", "Space", "h2"]]],
    ] as const) {
      await lineAt(ed, sel, at, empty);
      for (const [typed, key, tag] of steps) {
        await keys(ed, typed);
        const seen = await watch(ed, key);
        const where = `${key} on ${empty ? "an empty line after " : ""}${sel}, ${at * 100}% down`;
        expect(
          await ed.frame<string>(
            `(({ focusNode: n }) => (n.nodeType == 1 ? n : n.parentElement).closest("h2, h3, p").localName)(${F}.getSelection())`
          ),
          where
        ).toBe(tag);
        expect(seen.ys.length, `${where}: frames with the caret`).toBeGreaterThan(0);
        expect(Math.max(...seen.ys) - Math.min(...seen.ys), `${where}: the caret's most movement, px`).toBeLessThanOrEqual(2);
        expect(seen.moved, `${where}: blocks taken out and put back`).toEqual([]);
      }
    }
  });
});
