// The Animation template: things on a stage that move between keys. A reader's page plays when it opens; a click on
// the stage pauses it; the playhead goes to a moment; and an agent's edit of a key changes the motion on the open page.
//
// T11, budget 2.5 s (tests/e2e/budget.ts). The risk it covers: A new animation does not play, or loads Erga's text
// editor; a reader cannot pause it or go to a moment; an agent's key does not reach the open page.
import { expect, journey, servers, test, type Page } from "../helpers/fixtures";
import { idOf, runTool } from "../helpers/tools";
import { clickAway, ergaScripts, inPage, newDoc, openTab } from "./templates";

const s = await servers.main();

journey("the Animation template: it plays on open, a reader pauses it and goes to a moment, an agent retimes a key", () => {
  let page: Page, id: string;
  /** Where the dot's centre is now, in the stage's px. */
  const dotX = () => inPage<number>(page, `parseFloat(getComputedStyle(document.getElementById("dot")).left)`);
  const time = () => inPage<number>(page, `window.ergaAnimation?.time`);
  const label = () => inPage<string>(page, `document.querySelector(".anim-ctl button")?.getAttribute("aria-label")`);

  test("a new animation is one dot that glides to its key, with the player's controls and no text editor", async ({ tab }) => {
    page = tab.page;
    const made = await newDoc(s, "animation");
    id = await idOf(made.address);
    await openTab(tab, made.address, { width: 1200, height: 800 }); // the journey's one page load
    await expect.poll(dotX).toBe(960);
    expect(await label()).toBe("Pause");
    expect((await ergaScripts(page)).text).toBe(false);
    // The stage fits the page's window, in its own shape (16 to 9), between Erga's bar and the controls.
    const fit = await inPage<{ w: number; h: number; top: number; bottom: number; high: number }>(
      page,
      `(() => { const r = document.querySelector(".stage").getBoundingClientRect(); return { w: r.width, h: r.height, top: r.top, bottom: r.bottom, high: innerHeight }; })()`
    );
    expect(fit.w / fit.h).toBeCloseTo(16 / 9, 2);
    expect(fit.h).toBeGreaterThan(fit.high / 2);
    expect(fit.top).toBeGreaterThan(40);
    expect(fit.bottom).toBeLessThan(fit.high - 60);
  });

  test("a click on the stage pauses it, and Space plays and pauses; a click on the playhead's line goes to that moment, with the dot on its way", async () => {
    await clickAway(page, 600, 150);
    await expect.poll(label).toBe("Play");
    // Space plays it again, and pauses it.
    await page.keyboard.press(" ");
    await expect.poll(label).toBe("Pause");
    await page.keyboard.press(" ");
    await expect.poll(label).toBe("Play");
    const range = await inPage<{ x: number; y: number }>(
      page,
      `(() => { const r = document.querySelector(".anim-ctl input").getBoundingClientRect(); return { x: r.left, y: r.top + r.height / 2 }; })()`
    );
    // Near the line's start: a moment before the dot's key at 0.8 s.
    await clickAway(page, range.x + 20, range.y);
    const t = await time();
    expect(t).toBeGreaterThan(0);
    expect(t).toBeLessThan(0.8);
    expect(await time()).toBe(t);
    const x = await dotX();
    expect(x).toBeGreaterThan(160);
    expect(x).toBeLessThan(960);
    expect(await inPage<string>(page, `document.querySelector(".anim-ctl output").textContent`)).toBe(`${t.toFixed(2)} s / 3.00 s`);
  });

  test("an agent retimes the key: the open page stays at its moment, and the dot is less far on a slower move", async () => {
    const before = await dotX();
    const t = await time();
    const called = await runTool(s.root, "call_edit", {
      document: id,
      path: "index.html",
      edit: "keys",
      input: { move: [{ id: "dot", from: 0.8, to: 2.5 }] },
    });
    expect(called.ok).toBe(true);
    await expect.poll(dotX).toBeLessThan(before);
    expect(await dotX()).toBeGreaterThan(160);
    expect(await time()).toBeCloseTo(t, 2);
    expect(await label()).toBe("Play");
  });
});
