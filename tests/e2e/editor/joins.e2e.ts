// Joins of blocks: Backspace at a block's start and Delete at a block's end, on two pages of blocks to join (join,
// join-cases). The page, the source and the caret agree after each join, and one undo splits it again.
//
// E8, budget 3 s (tests/e2e/budget.ts). The risk it covers: Backspace or Delete between two blocks joins the wrong
// text, loses keys typed right after it, or puts the caret elsewhere; undo does not split the blocks again. After keys,
// the page is not the page that its file renders, in elements, boxes or pixels (one seed; many: tests/e2e/live/keys.e2e.ts,
// by name).
// (Its own file on 2026-12-15 UTC, from typing.e2e.ts, which was over the cap on a file's size; its budget came from E1's.)
import { expect, journey, servers, test } from "../helpers/fixtures";
import { openEditor, type Editor } from "../helpers/editor";
import { keysOf, looksAsItsFile, pressKeys } from "./keys-helpers";
import { backspaceAt, burst, joins, moves, textNow } from "./typing-helpers";

const s = await servers.main();

journey("Backspace joins a block to the one before", () => {
  let ed: Editor;

  test("a paragraph into a paragraph: it joins, the page shows it, the caret is at the join, and one undo brings back both", async ({
    tab,
  }) => {
    ed = await openEditor(tab, s, "join");
    const original = await ed.source();
    const joined = `<p id="alpha">Press Backspace at the <em>start</em>|of a paragraph to join it.</p>\n    <h2`;
    const plain = joined.replace("|", "");
    await backspaceAt(ed, "#beta");
    const src = await ed.source();
    expect(src).toContain(plain);
    expect(src).not.toContain(`id="beta"`);
    await expect
      .poll(
        async () =>
          (await ed.count("#beta")) == 0 && (await ed.textOf("#alpha")) == "Press Backspace at the startof a paragraph to join it."
      )
      .toBe(true);
    expect((await ed.selection()).head).toBe(src.indexOf(plain) + joined.indexOf("|"));
    expect(await ed.caretIn("#alpha")).toBe(true);
    await ed.press("ControlOrMeta+z");
    await expect.poll(async () => (await ed.source()) == original && (await ed.count("#beta")) == 1).toBe(true);
  });

  // The keys sent right after the join were lost while the page drew it.
  test("a join that empties a list, then Backspace and typing at once: no key is lost", async () => {
    await ed.idle();
    await ed.clickEnd("#two");
    await ed.press("Home");
    await ed.press("Backspace");
    await ed.press("Home");
    // (The first Backspace takes the bullet off.)
    await ed.press("Backspace");
    await burst(ed, "Backspace", "+");
    await expect.poll(() => ed.source()).toContain(`<p id="gamma">keeps its own type.+Item oneItem two</p>`);
  });

  // The Editor oracle's central law in a browser (keys-helpers.ts): after the journey's keys and a seed's more, a
  // second tab makes the page anew of the file, and the two are the same in elements, boxes and pixels.
  test("after all these keys, and 14 more of a seed, the page is the page that its file renders: elements, boxes, pixels", async () => {
    await pressKeys(ed, keysOf(1, 14));
    await looksAsItsFile(ed, "joins-journey");
  });
});

journey("joins of blocks of every kind", () => {
  let ed: Editor;

  test("Backspace: a block that starts in nested inline elements joins, the caret at the join, and one undo splits it again", async ({
    tab,
  }) => {
    ed = await openEditor(tab, s, "join-cases");
    await joins(ed, "Before a span", "Deep at the start", "Backspace");
  });

  test("Tab adds a final row, Shift-Tab goes back, Escape skips the rest of the table without adding a row", async () => {
    const original = await textNow(ed);
    await ed.clickEnd("#table-a");
    await ed.press("Tab");
    expect(await ed.count("table tr")).toBe(2);
    await ed.press("Shift+Tab");
    expect(await ed.caretIn("#table-a")).toBe(true);
    await burst(ed, "Escape", "X");
    expect(await ed.textOf("#table-b")).toBe("XAfter the table");
    expect(await ed.count("table tr")).toBe(2);
    await ed.press("ControlOrMeta+z");
    await ed.press("ControlOrMeta+z");
    await expect.poll(() => textNow(ed)).toBe(original);
    await ed.clickEnd("#table-a");
    await ed.press("Escape");
    expect(await ed.caretIn("#table-b")).toBe(true);
    expect(await textNow(ed)).toBe(original);
  });

  test("with a widget between: Backspace puts the caret at the end of the block before, and Delete at the start of the next", async () => {
    await moves(ed, "Before a widget", "After the widget");
  });

  test("Delete: a paragraph after a div joins, the caret at the join, and one undo splits it again", async () => {
    await joins(ed, "A div", "then a paragraph", "Delete");
  });
});
