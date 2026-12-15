// The Animation template: things on a stage that move between keys. A reader's page plays when it opens; a click on
// the stage pauses it; the playhead goes to a moment; and an agent's edit of a key changes the motion on the open page.
//
// With the pencil a person's hands are on it: a drag on the stage is the thing's start at 0 s and a key later, and a
// diamond in the timeline is dragged to another time; a move's bar has its ease, and is dragged, by its end or whole.
//
// T11, budget 5.5 s (tests/e2e/budget.ts; 4.5 s until 2026-12-15: eight steps by then, and a comment on a thing). The risk it covers: A new animation does not play, or loads Erga's text
// editor; a reader sees no controls at first, or cannot pause it or go to a moment; an agent's key does not reach the
// open page; a person's drag writes no key, or the wrong one; a key cannot be retimed or removed by hand; a move's
// ease cannot be chosen, or its start cannot be put later; a person cannot add a text and type in it, or a dropped
// picture is not on the stage; a thing cannot be sized or turned by hand, or by two fingers, or its path does not
// show; an unseen thing cannot be found, or a phone's timeline has no room.
import { expect, journey, servers, test, type Page } from "../helpers/fixtures";
import { dragTo as dragFiles, onDisk } from "../helpers/drops";
import { idOf, runTool } from "../helpers/tools";
import { clickAway, dragTo, editorReady, ergaScripts, expected, frameAt, inPage, newDoc, openTab, touch } from "./templates";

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
    // A reader sees the controls at first: they are not away in the page's first two seconds.
    await expect.poll(label).toBe("Pause");
    const first = await inPage<{ away: boolean; at: number }>(
      page,
      `({ away: document.querySelector(".anim-ctl").classList.contains("away"), at: performance.now() })`
    );
    expect(first.away ? first.at : Infinity).toBeGreaterThan(2000);
    await expect.poll(dotX).toBe(960);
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
    // An agent writes data-controls="hidden" on the stage: the controls are away at once, while it plays and the pointer
    // has not moved, and keep their look after the edit. The pointer's move brings them back, and the click pauses.
    const away = () => inPage<boolean>(page, `document.querySelector(".anim-ctl").classList.contains("away")`);
    const edits = [{ oldText: "data-loop>", newText: 'data-loop data-controls="hidden">' }];
    expect((await runTool(s.root, "edit", { document: id, path: "index.html", edits })).ok).toBe(true);
    await expect.poll(() => inPage<string>(page, `document.querySelector(".stage").dataset.controls`)).toBe("hidden");
    expect(await away()).toBe(true);
    expect(await inPage<string>(page, `getComputedStyle(document.querySelector(".anim-ctl")).position`)).toBe("fixed");
    await clickAway(page, 600, 150);
    await expect.poll(label).toBe("Play");
    expect(await away()).toBe(false);
    // The address keeps the moment that it stopped at, until it plays again.
    expect(await inPage<string>(page, "location.hash")).toMatch(/^#t=\d\.\d\d$/);
    // Space plays it again, and pauses it.
    await page.keyboard.press(" ");
    await expect.poll(label).toBe("Pause");
    expect(await inPage<string>(page, "location.hash")).toBe("");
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
    // The address has the new moment.
    expect(await inPage<string>(page, "location.hash")).toBe(`#t=${t.toFixed(2)}`);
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
    // An address that names a moment: the page is there, and stays.
    await inPage(page, `void (location.hash = "#t=1.2")`);
    await expect.poll(time).toBeCloseTo(1.2, 2);
    expect(await label()).toBe("Play");
  });
});

journey("the Animation template by hand: a drag at 0 s places the thing, a drag later adds a key, a diamond is retimed and deleted", () => {
  let page: Page, id: string;
  const UI = `document.querySelector(".anim-ed")?.shadowRoot`;
  /** The dot as the server has the page: its lines. */
  const dot = async () => {
    const html = await (await fetch(`${s.root}/d/${id}/doc/index.html`)).text();
    return html
      .slice(html.indexOf('<div class="thing round"'), html.indexOf("</main>"))
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
  };
  /** The middle of an element in the tab: of the page (a selector), or of the hands' own controls (in their shadow root). */
  const middle = async (selector: string, own = false) => {
    const r = await inPage<{ x: number; y: number }>(
      page,
      `(() => { const r = (${own ? UI : "document"}).querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`
    );
    const f = await frameAt(page);
    return { x: f.x + r.x, y: f.y + r.y };
  };
  /** The dot's line in the timeline, in the page: its left end, its middle line, its width. */
  const laneOf = () =>
    inPage<{ x: number; y: number; w: number }>(
      page,
      `(() => { const r = ${UI}.querySelector(".lane").getBoundingClientRect(); return { x: r.left, y: r.top + r.height / 2, w: r.width }; })()`
    );
  /** A click on such an element. */
  const press = async (selector: string, own = false) => {
    const at = await middle(selector, own),
      f = await frameAt(page);
    await clickAway(page, at.x - f.x, at.y - f.y);
  };
  const badge = () => inPage<string>(page, `(() => { const b = ${UI}.querySelector(".badge"); return b.hidden ? "" : b.textContent; })()`);

  test("with the pencil the timeline has the dot's row and its key; at 0 s a drag moves where the dot starts, with no key", async ({
    tab,
  }) => {
    page = tab.page;
    const made = await newDoc(s, "animation");
    id = await idOf(made.address);
    await openTab(tab, `${made.address}?edit`, { width: 1200, height: 800 }); // the journey's one page load
    await editorReady(page);
    await expect
      .poll(() =>
        inPage<string>(page, `[...${UI}.querySelectorAll(".row")].map((r) => r.textContent + ":" + r.querySelectorAll(".k").length).join()`)
      )
      .toBe("dotout:1");
    // The playhead to 0 s: a press at the start of the row's line.
    const lane = await laneOf();
    await clickAway(page, lane.x - 2, lane.y);
    const from = await middle("#dot");
    await dragTo(page, from, { x: from.x, y: from.y + 80 });
    await expect.poll(async () => (await dot())[0]).toMatch(/style="left: 160px; top: 4\d\dpx; width: 72px/);
    expect(await dot()).toHaveLength(3);
    expect(await badge()).toBe("");
  });

  test("at 1.5 s the badge says Add key, and a drag adds a key there with only what moved; on that key it says Edit; the path shows, and the box's corner and knob size and turn the dot there", async () => {
    const lane = await laneOf();
    await clickAway(page, lane.x + lane.w / 2, lane.y);
    await expect.poll(badge).toBe("Add key at 1.50 s");
    const from = await middle("#dot");
    await dragTo(page, from, { x: from.x, y: from.y - 60 });
    await expect.poll(async () => (await dot())[2]).toMatch(/^<span class="key" data-t="1.5" data-y="\d+"><\/span>$/);
    await expect.poll(badge).toBe("Edit key at 1.50 s");
    // The dot's path shows, from where it starts; the box's corner, dragged twice as far from the middle, is the key's
    // size, and its knob, a quarter turn round the middle, the key's turn.
    await expect
      .poll(() => inPage<string>(page, `${UI}.querySelector(".path polyline")?.getAttribute("points")?.split(" ")[0] ?? ""`))
      .toMatch(/^160\.0,4\d\d\.0$/);
    const corner = await middle('.erga-handle[data-handle="se"]', true),
      mid = await middle("#dot");
    await dragTo(page, corner, { x: 2 * corner.x - mid.x, y: 2 * corner.y - mid.y });
    await expect.poll(async () => (await dot())[2]).toMatch(/data-t="1.5" data-y="\d+" data-scale="(1\.9\d?|2|2\.0\d)"><\/span>$/);
    const knob = await middle(".turn", true);
    await dragTo(page, knob, { x: mid.x - (knob.y - mid.y), y: mid.y });
    await expect.poll(async () => (await dot())[2]).toMatch(/data-rotate="(89|90|91)"><\/span>$/);
    // ⌘⌥M, with no text selected: a new comment on the selected dot at this moment, in the page's words for it. Its
    // card shows them, and its thread keeps them, for an agent that is tagged in it.
    await page.keyboard.press("ControlOrMeta+Alt+m");
    await expect
      .poll(() => page.evaluate(() => document.querySelector("erga-comment-box")?.shadowRoot?.activeElement?.localName))
      .toBe("textarea");
    const about = () =>
      inPage<string>(page, `document.querySelector("erga-comments")?.shadowRoot?.querySelector(".about")?.textContent ?? ""`);
    expect(await about()).toBe("Selected: dot, at 1.50 s");
    await page.keyboard.type("Slower here");
    await page.keyboard.press("Enter");
    const threads = async () =>
      (await runTool<{ threads: { quote: string; anchor: unknown; comments: { text: string }[] }[] }>(s.root, "comments", { document: id }))
        .result!.threads;
    await expect.poll(threads).toEqual([
      expect.objectContaining({
        quote: "Selected: dot, at 1.50 s",
        anchor: null,
        comments: [expect.objectContaining({ text: "Slower here" })],
      }),
    ]);
    expect(await about()).toBe("Selected: dot, at 1.50 s");
    await page.keyboard.press("Escape");
  });

  test("a press on a move's bar opens the six eases; a bar dragged moves the move, with a rest before it from 0 s; its left end dragged later is a rest", async () => {
    const bar = await middle('.bar[data-t="0.8"]', true);
    await press('.bar[data-t="0.8"]', true);
    await expect
      .poll(() => inPage<string>(page, `[...${UI}.querySelectorAll(".erga-menu:not([hidden]) .erga-mi")].map((b) => b.textContent).join()`))
      .toBe("Linear,In,Out,In-out,Spring,Hold");
    await press('.erga-mi[data-ease="spring"]', true);
    await expect.poll(async () => (await dot())[1]).toBe('<span class="key" data-t="0.8" data-x="960" data-ease="spring"></span>');
    // Out is a move's own ease: the key says nothing of it.
    await press('.bar[data-t="0.8"]', true);
    await press('.erga-mi[data-ease="out"]', true);
    await expect.poll(async () => (await dot())[1]).toBe('<span class="key" data-t="0.8" data-x="960"></span>');
    // The move, 0.3 s later: until then the dot rests where it was (a key that repeats its place), and its key is later.
    const per = (await laneOf()).w / 3;
    await dragTo(page, bar, { x: bar.x + per * 0.3, y: bar.y });
    const times = async () =>
      (await dot())
        .slice(1, 3)
        .map((l) => /data-t="([\d.]+)"/.exec(l)?.[1])
        .join();
    await expect.poll(async () => (await dot())[1]).toBe('<span class="key" data-t="0.3" data-x="160"></span>');
    expect(await times()).toBe("0.3,1.1");
    // The second move's left end, 0.1 s later: the dot rests until then at the height that it had.
    const end = await middle('.bar[data-t="1.5"] .grip', true);
    await dragTo(page, end, { x: end.x + per * 0.1, y: end.y });
    await expect
      .poll(async () => (await dot())[3])
      .toMatch(/^<span class="key" data-t="1.2" data-y="4\d\d" data-scale="1" data-rotate="0"><\/span>$/);
    // The first move, 0.2 s earlier: the keys at its two ends.
    const first = await middle('.bar[data-t="1.1"]', true);
    await dragTo(page, first, { x: first.x - per * 0.2, y: first.y });
    await expect.poll(times).toBe("0.1,0.9");
  });

  test("a diamond dragged left is a key at an earlier time; Delete takes the selected key away, then the thing; the loop's button writes the stage", async () => {
    const key = await middle('.k[data-t="0.9"]', true);
    // 0.4 s earlier: that part of the line's 3 s.
    await dragTo(page, key, { x: key.x - ((await laneOf()).w * 0.4) / 3, y: key.y });
    await expect.poll(async () => (await dot())[2]).toBe('<span class="key" data-t="0.5" data-x="960"></span>');
    await page.keyboard.press("Delete");
    await expect.poll(dot).toHaveLength(5);
    expect((await dot())[2]).toMatch(/data-t="1.2"/);
    // With no key selected, Delete takes the thing; and the loop's button writes the stage's own loop.
    await page.keyboard.press("Delete");
    await expect.poll(dot).toHaveLength(0);
    await press(".anim-ctl button[aria-pressed]");
    await expect
      .poll(async () => (await (await fetch(`${s.root}/d/${id}/doc/index.html`)).text()).includes('data-duration="3">'))
      .toBe(true);
  });

  test("+ Text puts a text in the stage's middle, to type in at once; a dropped picture is an image where it was dropped; an unseen thing has an outline; a phone has one row, and two fingers scale a thing; two clicks on a text change its words; a page past a limit says so", async ({
    tab,
  }) => {
    const stage = async () => {
      const html = await (await fetch(`${s.root}/d/${id}/doc/index.html`)).text();
      return html.slice(html.indexOf("<main"), html.indexOf("</main>"));
    };
    await press('[data-act="text"]', true);
    await expect.poll(() => inPage<string>(page, `document.activeElement?.closest(".thing")?.id ?? ""`)).toBe("t1");
    await page.keyboard.type("Hello");
    await page.keyboard.press("Escape");
    await expect.poll(stage).toContain('<div class="thing text" id="t1" style="left: 640px; top: 360px">\n    <p>Hello</p>\n  </div>');
    // (The text does not move: the path of the dot, which is gone, is gone too.)
    expect(await inPage<string>(page, `getComputedStyle(${UI}.querySelector(".path")).display`)).toBe("none");
    // A picture of 200 by 150 px from the computer, dropped left of the stage's middle.
    const mid = await middle(".stage"),
      f = await frameAt(page);
    const over = await dragFiles(page, { x: mid.x - f.x - 150, y: mid.y - f.y }, [onDisk("moon.png")]);
    await over.drop();
    await expect
      .poll(stage)
      .toMatch(
        /<div class="thing image" id="i1" style="left: [34]\d\dpx; top: 3[56]\dpx; width: 200px">\n {4}<img src="images\/moon.png" alt="">/
      );
    // (It shows once its bytes are there. The browser says that it asked for them before.)
    await expect.poll(() => inPage<boolean>(page, `document.querySelector("#i1 img")?.naturalWidth > 0`)).toBe(true);
    expected(tab);
    // An agent makes the picture unseen: its outline shows where it is. In a phone's width the timeline is one row,
    // the selected text's.
    const rows = () => inPage<string>(page, `[...${UI}.querySelectorAll(".row")].map((r) => r.dataset.id).join()`);
    expect(await rows()).toBe("i1,t1");
    await runTool(s.root, "call_edit", { document: id, path: "index.html", edit: "change", input: { things: [{ id: "i1", opacity: 0 }] } });
    await expect.poll(() => inPage<number>(page, `${UI}.querySelectorAll(".ghost").length`)).toBe(1);
    const size = page.viewportSize()!;
    await page.setViewportSize({ width: 390, height: size.height });
    await expect.poll(rows).toBe("t1");
    // Two fingers there, one on the text, spread to twice as far apart: the text is twice as large.
    const hello = await middle("#t1");
    await touch(page, [hello, { x: hello.x - 40, y: hello.y }], 20);
    await expect.poll(stage).toMatch(/<p>Hello<\/p>\n {4}<span class="key" data-t="0\.5" data-scale="(1\.9\d|2|2\.0\d)"><\/span>/);
    await page.setViewportSize(size);
    // Two clicks on the text change its words; a text with no words left goes.
    const text = await middle("#t1"),
      f2 = await frameAt(page);
    await clickAway(page, text.x - f2.x, text.y - f2.y, 2);
    await expect.poll(() => inPage<string>(page, `document.activeElement?.closest(".thing")?.id ?? ""`)).toBe("t1");
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Escape");
    await expect.poll(stage).not.toContain('id="t1"');
    // An agent writes the page past a limit, in its source: the timeline says so.
    const edits = [{ oldText: 'data-duration="3"', newText: 'data-duration="90"' }];
    expect((await runTool(s.root, "edit", { document: id, path: "index.html", edits })).ok).toBe(true);
    await expect.poll(() => inPage<string>(page, `${UI}.querySelector(".warn")?.textContent ?? ""`)).toContain("90 s");
  });
});
