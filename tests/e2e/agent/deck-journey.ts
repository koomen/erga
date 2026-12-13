// A deck under keys: a key stays in its box, the box under a title that grows, text over the slide's edge and Split,
// and the deck's Undo and Redo; then its layouts and themes. Steps of the deck's journey in tests/e2e/agent/tools.e2e.ts.
import { F, type Editor } from "../helpers/editor";
import { expect } from "../helpers/fixtures";
import { deckPress } from "./samples";

export async function runDeckKeysChecks(ed: Editor): Promise<void> {
  const shown = () => ed.frame<boolean[]>(`[...${F}.querySelectorAll("section.slide")].map((s) => s.getClientRects().length > 0)`);
  const press = (selector: string) => deckPress(ed, selector);
  const root = `${F}.querySelector("deck-editor").shadowRoot`;
  const can = () => ed.frame<boolean[]>(`["undo", "redo"].map((a) => !${root}.querySelector('.deckbar [data-act="' + a + '"]').disabled)`);
  const caretBox = () =>
    ed.frame<string | null>(
      `((n) => (n && (n.nodeType == 1 ? n : n.parentElement).closest(".box")?.classList[1]) ?? null)(${F}.getSelection().focusNode)`
    );
  /** The first slide's second box in the source: its left and its top, in percent. */
  const place = async () =>
    /<div class="box body"[^>]* style="left: ([\d.]+)%; top: ([\d.]+)%/
      .exec(await ed.source())!
      .slice(1)
      .map(Number);
  await expect.poll(shown).toEqual([true, false]);
  // The bug: after Home in a box, Tab came back to the same box. And the arrows stay in a box: up from its first line,
  // with Shift or without, the selection is still in it.
  await ed.clickEnd("h2");
  await ed.press("Home");
  await ed.press("Tab");
  await expect.poll(caretBox).toBe("body");
  await ed.press("ArrowUp");
  await ed.press("Shift+ArrowUp");
  await expect
    .poll(async () => [await caretBox(), await ed.frame<boolean>(`String(${F}.getSelection()).includes("Launch")`)])
    .toEqual(["body", false]);
  // A drag from the middle of that box's text up into the title: the selection ends at the box's edge.
  const middle = async (selector: string) => {
    const f = await ed.frameAt(),
      r = await ed.frame<{ x: number; y: number }>(
        `((r) => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 }))(${F}.querySelector(${JSON.stringify(selector)}).getBoundingClientRect())`
      );
    return [f.x + r.x, f.y + r.y] as const;
  };
  await ed.drag(...(await middle(".box.body p")), ...(await middle("section.slide .box > *")));
  await expect.poll(() => ed.frame<string>(`String(${F}.getSelection())`)).toMatch(/^For \w+$/);
  // A second line in the title: the box under it goes down with it, in the deck when the typing there ends (Tab),
  // and the caret stays in the box it went to. The deck's Undo takes that move back first, then the line.
  await ed.clickEnd("h2");
  await ed.type("\nDay");
  await ed.press("Tab");
  await expect.poll(async () => (await place())[1]).toBeGreaterThan(52);
  await ed.type("!");
  await expect.poll(() => ed.source()).toContain("<p>For the team!</p>");
  await press('.deckbar [data-act="undo"]');
  await press('.deckbar [data-act="undo"]');
  await expect.poll(async () => [(await place())[1], /<p>Day<\/p>/.test(await ed.source())]).toEqual([52, true]);
  await press('.deckbar [data-act="undo"]');
  await press('.deckbar [data-act="undo"]');
  await expect.poll(() => ed.source()).not.toContain("Day");
  // Text too long for its place (a second line, in a box that is low): the box and its small slide keep a mark. Split
  // moves the line that is over the edge to a copy of the slide, after it; one Undo brings it back.
  await ed.clickEnd(".box.body p");
  await ed.type("\nMore");
  await ed.frame(`${F}.defaultView.ergaEditor.call("set_box", { slide: 1, box: 2, y: 89 }).then(() => true)`);
  await expect.poll(() => ed.frame<boolean[]>(`[".fr.long", ".thumb.over"].map((s) => !!${root}.querySelector(s))`)).toEqual([true, true]);
  // Fit makes the text smaller, to a size of its own that ends on the slide: no mark is left. Undo: the mark is back.
  await press('.fr.long [data-act="fit"]');
  const fitted = /<div class="box body"[^>]*font-size: [\d.]+cqw/;
  await expect.poll(() => ed.source()).toMatch(fitted);
  await expect.poll(() => ed.frame<boolean>(`!${root}.querySelector(".fr.long")`)).toBe(true);
  await press('.deckbar [data-act="undo"]');
  await expect.poll(() => ed.source()).not.toMatch(fitted);
  await press('.fr.long [data-act="split"]');
  await expect
    .poll(() => ed.source())
    .toMatch(
      /<p>For the team<\/p><\/div>\s*<\/section>\s*<section class="slide" id="slide-\w+">[^]*?<p>More<\/p><\/div>\s*<\/section>\s*<section class="slide">/
    );
  await press('.deckbar [data-act="undo"]');
  await expect.poll(() => ed.source()).toMatch(/<p>For the team<\/p>\s*<p>More<\/p>/);
  expect(await ed.count("section.slide")).toBe(2);
  // Undo shows the slide that it changes: from the second slide, Undo of the box's move shows the first.
  await press('.thumb[data-i="1"] .pick');
  await expect.poll(shown).toEqual([false, true]);
  await press('.deckbar [data-act="undo"]');
  await expect.poll(shown).toEqual([true, false]);
  // A run of arrows on a selected box is one step: one Undo puts the box back, and one Redo moves it as far again.
  await ed.clickEnd(".box.body p");
  await ed.press("Escape");
  for (let i = 0; i < 3; i++) await ed.press("ArrowRight");
  await press('.deckbar [data-act="undo"]');
  await expect.poll(async () => (await place())[0]).toBe(6);
  await press('.deckbar [data-act="redo"]');
  await expect.poll(async () => (await place())[0]).toBe(7.5);
  // Undo, until no step is left: the deck is as it was opened, Undo is off and Redo is on; a typed letter turns Redo off.
  for (let i = 0; i < 40 && (await can())[0]; i++) await press('.deckbar [data-act="undo"]');
  await expect.poll(can).toEqual([false, true]);
  expect(await ed.source()).toContain(
    `<h1>Launch plan</h1></div>\n    <div class="box body" data-hint="Subtitle" style="left: 6%; top: 52%; width: 88%; text-align: center"><p>For the team</p></div>`
  );
  await ed.clickEnd("h1");
  await ed.type("!");
  await expect.poll(can).toEqual([true, false]);
}

/** The deck's looks: a layout for a new slide, another for a slide that has words, a theme; Undo takes each back. */
export async function runDeckLooksChecks(ed: Editor): Promise<void> {
  const press = (selector: string) => deckPress(ed, selector);
  const paper = () => ed.frame<string>(`getComputedStyle(${F}.querySelector("section.slide")).backgroundColor`);
  /** The open menu's rows of a kind ("layout", "theme") that have a mark: the slide's layout, the deck's theme. */
  const marks = (kind: string, mark: string) =>
    ed.frame<string[]>(
      `[...${F}.querySelector("deck-editor").shadowRoot.querySelectorAll('.menu [data-act^="${kind}-"]')].filter((b) => b.querySelector("${mark}")).map((b) => b.dataset.act.slice(${kind.length + 1}))`
    );
  // A slide with nothing on it says how to start, over the slide, to the one who edits; with a box on it, it says nothing.
  const hint = () =>
    ed.frame<string | null>(
      `((b) => (b.hidden ? null : b.textContent))(${F}.querySelector("deck-editor").shadowRoot.querySelector(".blank"))`
    );
  await press('.deckbar [data-act="layouts"]');
  await press('.menu [data-act="layout-blank"]');
  await expect.poll(hint).toBe("Double-click for text, or drop an image");
  await press('.deckbar [data-act="undo"]');
  await expect.poll(async () => [await ed.count("section.slide"), await hint()]).toEqual([2, null]);
  // The first small slide dragged under the second: it lands there, and one Undo puts it back.
  const first = () => ed.frame<string>(`${F}.querySelector("section.slide .box").className`);
  const thumb = async (i: number) => {
    const f = await ed.frameAt(),
      r = await ed.frame<{ x: number; y: number }>(
        `((r) => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 }))(${F}.querySelector("deck-editor").shadowRoot.querySelectorAll(".thumb .pick")[${i}].getBoundingClientRect())`
      );
    return [f.x + r.x, f.y + r.y] as const;
  };
  const [x, y] = await thumb(0),
    [, y2] = await thumb(1);
  await ed.drag(x, y, x, y2 + 30);
  await expect.poll(first).toBe("box heading");
  await press('.deckbar [data-act="undo"]');
  await expect.poll(first).toBe("box title");
  // The arrow beside Slide: the layouts, drawn. Two columns is a new slide after this one, shown, with its three boxes.
  await press('.deckbar [data-act="layouts"]');
  await press('.menu [data-act="layout-two"]');
  await ed.type("Both");
  await expect
    .poll(() => ed.source())
    .toMatch(
      /<section class="slide" data-layout="two" id="slide-\w+">\s*<div class="box heading"[^>]*><h2>Both<\/h2><\/div>(\s*<div class="box body"[^>]*><p><\/p><\/div>){2}\s*<\/section>/
    );
  // The slide's own menu, Layout…, with a mark on the slide's layout: Big statement keeps the words, as its one title, and the empty boxes go.
  await press('.thumb[data-i="1"] .more');
  await press('.menu [data-act="slide-layout"]');
  await expect.poll(() => marks("layout", ".lay.on")).toEqual(["two"]);
  await press('.menu [data-act="layout-statement"]');
  await expect
    .poll(() => ed.source())
    .toMatch(
      /<section class="slide" data-layout="statement" id="slide-\w+">\s*<div class="box title"[^>]*text-align: center"><h1>Both<\/h1><\/div>\s*<\/section>/
    );
  // A theme (the menu has a check on the deck's): the page's <style id="theme"> has its six properties, and the slides are drawn in them.
  await press('.deckbar [data-act="theme"]');
  await expect.poll(() => marks("theme", "svg")).toEqual(["erga"]);
  await press('.menu [data-act="theme-studio"]');
  await expect
    .poll(async () => [/--paper: #17181c; --ink: #f1f0ec;/.test(await ed.source()), await paper()])
    .toEqual([true, "rgb(23, 24, 28)"]);
  // Undo: the theme first, then the layout, the word and the slide.
  await press('.deckbar [data-act="undo"]');
  await expect.poll(async () => [await paper(), /data-layout="statement"/.test(await ed.source())]).toEqual(["rgb(253, 252, 249)", true]);
  for (let i = 0; i < 6 && (await ed.count("section.slide")) > 2; i++) {
    const was = await ed.source();
    await press('.deckbar [data-act="undo"]');
    await expect.poll(() => ed.source()).not.toBe(was);
  }
  expect(await ed.source()).not.toMatch(/<section[^>]* data-layout/);
}

/**
 * A deck whose own edits have no set_layout and no set_theme, as one made before them: its bar has no arrow of
 * layouts and no Theme, and a slide's menu no Layout…. (`write`: an agent's edit of the deck's api.js.)
 */
export async function runOldDeckChecks(ed: Editor, write: (oldText: string, newText: string) => Promise<unknown>): Promise<void> {
  await write("export default deck;", "export default { ...deck, edits: deck.edits.filter((e) => !/^set_(layout|theme)$/.test(e.name)) };");
  await ed.page.reload();
  await ed.loaded();
  const acts = (where: string) =>
    ed.frame<string[]>(
      `[...${F}.querySelector("deck-editor").shadowRoot.querySelectorAll('${where} [data-act]')].filter((b) => b.getClientRects().length).map((b) => b.dataset.act)`
    );
  await expect.poll(() => acts(".deckbar")).toEqual(["add-slide", "add-text", "undo", "redo", "present"]);
  await deckPress(ed, ".thumb.cur .more");
  await expect.poll(() => acts(".menu")).toContain("slide-dup");
  expect(await acts(".menu")).not.toContain("slide-layout");
}
