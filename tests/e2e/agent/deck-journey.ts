// A deck under keys: a key stays in its box, the box under a title that grows, text over the slide's edge and Split,
// and the deck's Undo and Redo. A step of the deck's journey in tests/e2e/agent/tools.e2e.ts.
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
