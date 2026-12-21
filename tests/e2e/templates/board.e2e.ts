// The Design Board template: UI mocks in frames (phone, tablet, laptop, a free size), in rows that the page lays out
// itself. A person types in a mock as in any page; the + at a row's end adds a frame, and the frames after a resized
// one make room, with the same gaps and none over another. A frame is an object too: a click on its ground selects it
// (an outline, handles, its bar under it), and then the keys are the board's: a copy, a move, a Delete that a note
// undoes. A frame's name, its mock and the titles are parts: Enter in a name goes on to the mock, and a drag selects
// no words of two frames. A mock that is longer than its frame is cut: the board says so, scrolls nothing, and fits
// the frame to it. An agent gives a frame a whole mock, built from the page's kit, a note under its mock, which a
// person types in, and arrows that the page draws from a button to the frame it names; it reads what a frame cuts. A
// frame's id in the address opens the board on that frame. Shift+1 and Shift+2 show the whole board and the selected
// frame, a double click fits a frame, and the names stay readable from far. A
// row's menu moves it. Loaded again on a phone, the words are there, the board opens on its first frame, and a drag
// moves the camera. Present shows the frames one at a time over all of the screen, with Erga's steps.
//
// T8, budget 8 s (tests/e2e/budget.ts). The risk it covers: A design board's mocks overlap, or keep no even gaps after
// a frame is added or resized; words typed in a mock are lost at a reload; the board does not get Erga's text editor
// beside its own tools; Enter in a frame's name makes a second name; the frame's bar covers its name; a drag selects
// words of two frames; a mock longer than its frame is cut without a word, Fit height moves the caret, a Delete stands
// under the pointer for the next frame, or leaves a caret in it, or a key in the cut part scrolls the page from under
// the tools; a click on a frame's ground does not select it, or leaves a caret; a handle does not resize it, shows no
// size, or keeps no shape with Shift; Escape does not leave a drag; the bar has a control for what is an agent's edit
// (a size by name or number, a dark mock), or a finger's dock has no move left and right; ⌘D, ⌘C and ⌘V, an arrow or Backspace types in a mock, or does not copy, move or delete the selected frame; a
// drag does not move it to the mark; Undo in the note does not bring a deleted frame back; Shift and the wheel moves
// the board down, not sideways; a whole mock that an agent gives a frame does not show, or its sheet and switch from
// the page's kit are not drawn; an image dropped on a frame is not its mock, or does not fill it; an arrow does not lead from the element that names a frame to that frame's mock; an
// agent's note is not under its frame's mock, Backspace at its start joins it with the mock's words, or words typed in
// it are lost; an agent reads another number than the bar's for what a frame cuts; a link to a frame does not go to it,
// or the board does not open on it; Shift+1 or Shift+2 moves no camera; a double click fits no
// frame; from far a row's title or a frame's name is too small to read, or a frame's name or handles cover the frames;
// the middle button over words moves no board, or places a caret; with the board out of sight nothing leads back to it; a frame added from far stays too small to name; a
// row's menu does not move it; a row with no frame is gone or takes no frame; with a
// finger for a pointer the bar is no dock of 44 px targets, the caret goes under Erga's strip of keys or under the dock, or a
// caret in a cut part moves the board away; on a phone it does not open on a frame, or a drag does not move it;
// Present shows no frame alone, has no steps, or a press on a button that names a frame does not go to it.
import { dragTo, onDisk } from "../helpers/drops";
import { expect, goto, journey, servers, settle, test, type Page } from "../helpers/fixtures";
import { clickInPage, pointerOnPage } from "../helpers/press";
import { idOf, runTool, textOf } from "../helpers/tools";
import {
  clickTextEnd,
  editorReady,
  ergaScripts,
  expected,
  exportPdfCheck,
  frameAt,
  inPage,
  linkJourney,
  newDoc,
  openTab,
  sign,
} from "./templates";

const s = await servers.main();

type Box = { id: string; x: number; y: number; w: number; h: number };

journey("the Design Board template: mocks to type in, laid out by the page", () => {
  let page: Page, address: string, id: string;
  /** The page's source, as the server has it. */
  const source = async () => (await fetch(`${s.root}/d/${id}/doc/index.html`)).text();
  /** Each row's frames, by id, as the source has them. */
  const rows = async () =>
    (await source())
      .split(/<section class="row"/)
      .slice(1)
      .map((r) => [...r.matchAll(/<figure class="([^"]*)" id="(f\d+)"/g)].map((m) => `${m[2]} ${m[1].replace(/^frame ?/, "") || "free"}`));
  /** Each frame's mock (its div.screen) in the page's window, by row. */
  const screens = () =>
    inPage<Box[][]>(
      page,
      `[...document.querySelectorAll(".board > .row")].map((r) => [...r.querySelectorAll(":scope > .frame")].map((f) => {
        const b = f.querySelector(".screen").getBoundingClientRect(); return { id: f.id, x: b.left, y: b.top, w: b.width, h: b.height }; }))`
    );
  /** The frames of each row stand side by side, top-aligned, with one gap between each two; the rows stack, none over another. */
  const laidOut = (all: Box[][]) => {
    const gaps = all.flatMap((r) => r.slice(1).map((b, i) => Math.round(b.x - (r[i].x + r[i].w))));
    const top = all.every((r) => r.every((b) => Math.abs(b.y - r[0].y) < 1));
    const stacked = all.slice(1).every((r, i) => r[0].y > Math.max(...all[i].map((b) => b.y + b.h)));
    return top && stacked && gaps.every((g) => g > 0 && Math.abs(g - gaps[0]) <= 1);
  };

  /** The camera is at rest: the first frame is at the same place two frames apart. */
  const rest = () =>
    inPage<boolean>(
      page,
      `new Promise((done) => { const at = () => document.querySelector("#f1 .screen").getBoundingClientRect().left; const a = at(); requestAnimationFrame(() => requestAnimationFrame(() => done(at() == a))); })`
    );

  const tools = () => page.frameLocator("#frame").locator("board-tools");
  /** What the selected frame's bar does, by its buttons. */
  const acts = () =>
    tools()
      .locator(".bar [data-act]")
      .evaluateAll((bs) => bs.map((b) => (b as HTMLElement).dataset.act));
  /** An agent's edit of the board. */
  const edit = (name: string, input: object) => runTool(s.root, "call_edit", { document: id, path: "index.html", edit: name, input });
  /** The frame that the bar is for; "" with no frame selected. */
  const chosen = async () => ((await tools().locator(".bar").isHidden()) ? "" : await tools().locator(".bar").getAttribute("data-frame"));
  /** A point of a frame's ground, in the window: of its mock, with no words under it. */
  const groundOf = async (frame: string) => {
    const at = await inPage<{ x: number; y: number }>(
      page,
      `(() => { const s = document.querySelector("#${frame} > .screen"), r = s.getBoundingClientRect();
        for (let y = r.bottom - 8; y > r.top; y -= 8) for (let x = r.left + 8; x < r.right; x += 8) {
          const t = document.elementFromPoint(x, y);
          if (t && s.contains(t) && !t.closest("h1, h2, h3, p, li, figcaption")) return { x, y };
        } })()`
    );
    const f = await frameAt(page);
    return { x: f.x + at.x, y: f.y + at.y };
  };
  type Point = { x: number; y: number };
  /** A press at a point of the window; with `to`, a drag there, and `held` looks before the release. */
  const press = async (at: Point, to?: Point, held?: () => Promise<void>, button: "left" | "middle" = "left") => {
    await pointerOnPage(page, at.x, at.y);
    await page.mouse.down({ button });
    if (to) await page.mouse.move(to.x, to.y, { steps: 4 });
    await held?.();
    await page.mouse.up({ button });
  };
  const clickGround = async (frame: string) => press(await groundOf(frame));
  /** Control and the wheel at the window's middle, `times`: the camera goes farther. */
  const farther = async (times = 1) => {
    const f = await frameAt(page);
    await pointerOnPage(page, f.x + 600, f.y + 400);
    await page.keyboard.down("Control");
    for (let i = 0; i < times; i++) await page.mouse.wheel(0, 100);
    await page.keyboard.up("Control");
  };

  test("/new?template=design-board makes a board of six mocks in two rows; the editor opens on the first row whole, with the frames side by side and the text editor in the page", async ({
    tab,
  }) => {
    page = tab.page;
    const made = await newDoc(s, "design-board");
    expect(made.status).toBe(302);
    address = made.address;
    id = await idOf(address);
    expect(await rows()).toEqual([
      ["f1 phone", "f2 phone", "f3 phone"],
      ["f4 laptop", "f5 tablet", "f6 free"],
    ]);
    await openTab(tab, `${address}?edit`, { width: 1200, height: 800 });
    await editorReady(page);
    // The board has tools of its own, and asks for Erga's text editor too (ergaEditor.register({ text: true })).
    expect(await ergaScripts(page)).toEqual({ room: true, text: true, inline: 1 });
    await expect
      .poll(async () => {
        const all = await screens(),
          w = await inPage<number>(page, "innerWidth");
        return laidOut(all) && all[0].every((b) => b.x >= 0 && b.x + b.w <= w && b.y >= 0 && b.y + b.h <= 800);
      })
      .toBe(true);
    const all = await screens();
    // A phone's mock is 390 by 844 at any zoom; a laptop's 1440 by 900.
    expect(Math.round((all[0][0].h / all[0][0].w) * 390)).toBe(844);
    expect(Math.round((all[1][0].w / all[0][0].w) * 390)).toBe(1440);
  });

  test("a click in a mock's heading puts the caret there, and the words typed are in the source", async () => {
    await clickTextEnd(page, "#f2 h1", 1);
    await page.keyboard.type(", Sam");
    await expect.poll(source).toContain("<h1>Welcome back, Sam</h1>");
  });

  test("the sample's arrows lead from a button's side to the mock of the frame it names; an agent's arrow from f3 back to f1 shows, and its note stands under f3's mock; Backspace at the note's start joins it with no words of the mock, and the words typed there are in the source", async () => {
    /** Each arrow: the frames it joins, whether it starts at its element's side (by its path, and on the screen), and at its middle, and how far it ends from the side of the frame's mock, in px of the board. */
    const arrows = () =>
      inPage<unknown[]>(
        page,
        `(() => { const b = document.querySelector(".board"), o = b.getBoundingClientRect(), k = b.offsetWidth / o.width,
            at = (el) => { const r = el.getBoundingClientRect(); return { l: (r.left - o.left) * k, r: (r.right - o.left) * k, m: ((r.top + r.bottom) / 2 - o.top) * k }; };
          return [...document.querySelector("board-tools").shadowRoot.querySelectorAll(".links path[data-from]")].map((p) => {
            const n = p.getAttribute("d").match(/-?[\\d.]+/g).map(Number), from = at(document.querySelector("#" + p.dataset.from + " [data-to=" + p.dataset.to + "]")),
              to = at(document.querySelector("#" + p.dataset.to + " > .screen")), fwd = to.l >= from.l;
            return [p.dataset.from + " " + p.dataset.to, Math.abs(n[0] - (fwd ? from.r : from.l)) <= 1 && Math.abs(fwd ? at(p).l - from.r : at(p).r - from.l) <= 1, Math.abs(n[1] - from.m) <= 1, Math.round((n.at(-2) - (fwd ? to.l : to.r)) / 2) * 2]; }); })()`
      );
    const SAMPLE = [
      ["f1 f2", true, true, -8],
      ["f2 f3", true, true, -8],
    ];
    await expect.poll(arrows).toEqual(SAMPLE);
    const note = await runTool(s.root, "call_edit", {
      document: id,
      path: "index.html",
      edit: "set_note",
      input: { frame: "f3", text: "Who sees the ideas?" },
    });
    const arrow = await runTool(s.root, "edit", {
      document: id,
      path: "index.html",
      edits: [
        {
          oldText: '<span class="on">Trip</span><span>Ideas</span>',
          newText: '<span class="on">Trip</span><span data-to="f1">Ideas</span>',
        },
        { oldText: "<b>June 12 – 19</b>", newText: '<b data-to="f3">June 12 – 19</b>' },
        { oldText: "<span>Share</span>", newText: '<span data-to="f99">Share</span>' },
      ],
    });
    expect([note.ok, arrow.ok]).toEqual([true, true]);
    // (Back to a frame before it: from the element's near side to the mock's far side. No arrow leads to the frame it
    // is in, or to a frame that is not there.)
    await expect.poll(arrows).toEqual([...SAMPLE, ["f3 f1", true, true, 8]]);
    // The note is under its frame's mock, 16 px of the board from it. A click in it, Home, Backspace, and three keys.
    await expect
      .poll(() =>
        inPage<number>(
          page,
          `((n, m) => n ? Math.round((n.getBoundingClientRect().top - m.getBoundingClientRect().bottom) * m.offsetWidth / m.getBoundingClientRect().width) : -1)(document.querySelector("#f3 > .note"), document.querySelector("#f3 > .screen"))`
        )
      )
      .toBe(16);
    await clickTextEnd(page, "#f3 > .note p", 1);
    await page.keyboard.press("Home");
    await page.keyboard.press("Backspace");
    await page.keyboard.type("Q: ");
    await expect
      .poll(source)
      .toMatch(
        /<span>Friends<\/span><\/p>\s*<\/div>\s*<aside class="note" data-erga-apart>\s*<p>Q: Who sees the ideas\?<\/p>\s*<\/aside>\s*<\/figure>/
      );
    // The frame with the caret has its bar under its note, not over the words typed.
    await expect.poll(chosen).toBe("f3");
    await expect
      .poll(
        async () =>
          (await tools().locator(".bar").boundingBox())!.y >=
          ((b) => b!.y + b!.height)(await page.frameLocator("#frame").locator("#f3 > .note").boundingBox())
      )
      .toBe(true);
  });

  test("a click on f2's ground selects it: no caret, an outline, three handles and its bar, of Duplicate and More alone; the drag of its end makes a short phone, Escape leaves a drag, and the drag of its corner shows its size, keeps its shape with Shift, and resizes it in steps of 10 px: f3 after it moves along, with the same gaps; an agent's edit makes it a long phone", async () => {
    await clickGround("f2");
    await expect.poll(chosen).toBe("f2");
    expect(await tools().locator(".out").count()).toBe(1);
    expect(
      await tools()
        .locator(".erga-handle")
        .evaluateAll((hs) => hs.map((h) => (h as HTMLElement).dataset.handle))
    ).toEqual(["e", "s", "se"]);
    expect(await inPage<number>(page, "getSelection().rangeCount")).toBe(0);
    // (A size by name or number and a dark mock are an agent's edits: the person has no control for them.)
    expect(await acts()).toEqual(["dup", "more"]);
    /** f2's figure tag in the source: its size. */
    const f2 = async () =>
      (await source())
        .match(/<figure (class="[^"]*") id="f2"( style="[^"]*")?>/)
        ?.slice(1)
        .join("");
    /**
     * The middle of a handle of f2, once its mock has the size that the source says and the tools have drawn it so,
     * and not again in the next two frames (they draw a frame after the page shows an edit, and again when the rows
     * make room: a press before then is on a handle that goes).
     */
    const handle = async (name: string, w: number, h: number) => {
      await expect
        .poll(() =>
          inPage<boolean>(
            page,
            `new Promise((done) => { const at = () => document.querySelector("board-tools").shadowRoot.querySelector('.erga-handle[data-handle="se"]'),
              el = at(), g = el?.getBoundingClientRect(), m = document.querySelector("#f2 > .screen"), s = m.getBoundingClientRect();
              if (!(g && m.offsetWidth == ${w} && m.offsetHeight == ${h} && Math.abs(g.left + g.width / 2 - s.right) < g.width && Math.abs(g.top + g.height / 2 - s.bottom) < g.height)) return done(false);
              requestAnimationFrame(() => requestAnimationFrame(() => done(at() == el))); })`
          )
        )
        .toBe(true);
      const b = (await tools().locator(`.erga-handle[data-handle="${name}"]`).boundingBox())!;
      return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
    };
    const tip = () => tools().locator(".tip").textContent();
    const was = (await screens())[0];
    expect(laidOut([was])).toBe(true);
    // (The drags are in px of the board, at the camera's zoom, and stay in the window: f2's end is near the window's.)
    const zoom = was[1].w / 390;
    const end = await handle("s", 390, 844);
    await press(end, { x: end.x, y: end.y - 50 * zoom }, async () => {
      await expect.poll(tip).toBe("390 × 790");
    });
    await expect.poll(f2).toBe('class="frame phone" style="--h: 790px"');
    const corner = await handle("se", 390, 790);
    await press(corner, { x: corner.x + 200 * zoom, y: corner.y - 100 * zoom }, async () => {
      await expect.poll(tip).toBe("590 × 690");
      await page.keyboard.press("Escape");
      expect(await tools().locator(".tip").count()).toBe(0);
    });
    const to = { x: corner.x + 100 * zoom, y: corner.y + 50 * zoom };
    await press(corner, to, async () => {
      await expect.poll(tip).toBe("490 × 840");
      await page.keyboard.down("Shift");
      await page.mouse.move(to.x, to.y + 1);
      // (390 by 790 is 490 by 993, in steps of 10.)
      await expect.poll(tip).toBe("490 × 990");
      await page.keyboard.up("Shift");
      await page.mouse.move(to.x, to.y);
      await expect.poll(tip).toBe("490 × 840");
    });
    // (The drag that Escape left changed nothing.)
    await expect.poll(f2).toBe('class="frame" style="--h: 840px; --w: 490px"');
    await expect
      .poll(async () => {
        const now = (await screens())[0];
        return laidOut([now]) && Math.round(now[2].x - was[2].x) == Math.round(100 * zoom);
      })
      .toBe(true);
    // (For the steps after this one: a long phone again, by an agent's edit.)
    expect((await edit("set_frame", { frame: "f2", size: "phone", height: 900 })).ok).toBe(true);
    await expect.poll(f2).toBe('class="frame phone" style="--h: 900px"');
    await handle("se", 390, 900);
  });

  test("the keys are the board's while a frame is selected: ⌘D copies it beside it, named a copy; a drag of its ground moves it to the mark between two frames, and an arrow moves it back; ⌘V puts a copy of the frame that ⌘C took after the selected one; Backspace deletes it, and the note's Undo brings it back; nothing is typed", async () => {
    // (The whole board: the row is longer than the window by now.)
    await inPage(page, "window.ergaZoom(0)");
    await expect.poll(rest).toBe(true);
    await clickGround("f1");
    await expect.poll(chosen).toBe("f1");
    await page.keyboard.press("ControlOrMeta+c");
    await page.keyboard.press("ControlOrMeta+d");
    await expect.poll(async () => (await rows())[0]).toEqual(["f1 phone", "f7 phone", "f2 phone", "f3 phone"]);
    expect(await source()).toMatch(/id="f7">\s*<figcaption>Welcome copy<\/figcaption>/);
    await expect.poll(chosen).toBe("f7");
    await expect.poll(rest).toBe(true);
    // The drag: from the copy's ground to the gap after f2.
    const from = await groundOf("f7"),
      f = await frameAt(page),
      [, , f2, f3] = (await screens())[0],
      gap = f.x + (f2.x + f2.w + f3.x) / 2;
    await press(from, { x: gap, y: from.y }, async () => {
      const mark = (await tools().locator(".mark").boundingBox())!;
      expect(Math.abs(mark.x + mark.width / 2 - gap)).toBeLessThan(2);
    });
    await expect.poll(async () => (await rows())[0]).toEqual(["f1 phone", "f2 phone", "f7 phone", "f3 phone"]);
    await page.keyboard.press("ArrowLeft");
    await expect.poll(async () => (await rows())[0]).toEqual(["f1 phone", "f7 phone", "f2 phone", "f3 phone"]);
    // (The copy is of f1, the frame that ⌘C took: one of f7 is "Welcome copy copy".)
    await page.keyboard.press("ControlOrMeta+v");
    const pasted = ["f1 phone", "f7 phone", "f8 phone", "f2 phone", "f3 phone"];
    await expect.poll(async () => (await rows())[0]).toEqual(pasted);
    expect(await source()).toMatch(/id="f8">\s*<figcaption>Welcome copy<\/figcaption>/);
    await expect.poll(chosen).toBe("f8");
    await page.keyboard.press("Backspace");
    await expect.poll(async () => (await rows())[0]).toEqual(pasted.filter((f) => f != "f8 phone"));
    await expect.poll(() => tools().locator(".toast span").first().textContent()).toBe("Deleted “Welcome copy”");
    await expect.poll(chosen).toBe("");
    await clickInPage(page, tools().locator('.toast [data-act="undo"]'));
    await expect.poll(async () => (await rows())[0]).toEqual(pasted);
    expect(await tools().locator(".toast").isHidden()).toBe(true);
    // (No key went into a mock: the focus stayed off the text. The page's text is the editor's for a frame after Undo:
    // read at once, it failed two runs of five.)
    expect(await source()).toContain("<h1>Plan trips together</h1>");
    await expect.poll(() => inPage<boolean>(page, "document.body.isContentEditable")).toBe(false);
  });

  test("Shift and the wheel moves the board sideways", async () => {
    // (Windows and Linux give the wheel's own turn with the key, not a turn sideways: the board moved down.)
    const at = async () => (await screens())[0][0];
    const f = await frameAt(page),
      was = await at();
    await pointerOnPage(page, f.x + 600, f.y + 700);
    await page.keyboard.down("Shift");
    await page.mouse.wheel(0, 40);
    await page.keyboard.up("Shift");
    await expect.poll(async () => [Math.round((await at()).x - was.x), Math.round((await at()).y - was.y)]).toEqual([-40, 0]);
  });

  test("at the whole board a row's title is 15 px on the screen, a frame's name 13 px; farther, under 20%, the names and the handles go, and two clicks on a mock's words fit its frame; Shift+1 shows the whole board; Shift+2 fits the selected frame; a double click on a frame's ground fits it, on its words not, and a drag's click is no first click; the middle button's drag over words moves the board and places no caret; with the board out of sight, Back to board shows it whole", async () => {
    // (No move takes time: each is there at once.)
    await page.emulateMedia({ reducedMotion: "reduce" });
    /**
     * The zoom, the font's size on the screen of the first row's title and of f2's name (0: it does
     * not show), whether the selected frame's handles show, whether the row's menu stands at its title's end, and
     * whether every mock is in the window.
     */
    const view = () =>
      inPage<{ zoom: number; title: number; name: number; handles: boolean; menu: boolean; all: boolean }>(
        page,
        `(() => { const t = document.querySelector("board-tools").shadowRoot, c = document.querySelector("#f2 > figcaption"), h = document.querySelector("#r1 > h2"),
            px = (el, line) => Math.round(el.getBoundingClientRect().height / line * 10) / 10, zoom = +document.querySelector(".board").style.transform.match(/scale\\(([\\d.]+)\\)/)[1];
          return { zoom, menu: Math.abs(t.querySelector('.rowmore[data-rowmenu="r1"]').getBoundingClientRect().left - h.getBoundingClientRect().right - 16 * zoom) <= 1.5,
            title: px(h, 1.2), name: getComputedStyle(c).visibility == "visible" ? px(c, 1.4) : 0,
            handles: !!t.querySelector(".erga-handle")?.getClientRects().length,
            all: [...document.querySelectorAll(".frame > .screen")].every((m) => ((b) => b.left >= 0 && b.top >= 0 && b.right <= innerWidth && b.bottom <= innerHeight)(m.getBoundingClientRect())) }; })()`
      );
    /** A frame's mock: whether it is whole in the window, and its middle across. */
    const mock = async (frame: string) => {
      const b = (await screens()).flat().find((b) => b.id == frame)!;
      return { whole: b.x >= 0 && b.y >= 0 && b.x + b.w <= 1200 && b.y + b.h <= 800, mid: Math.round(b.x + b.w / 2) };
    };
    await clickGround("f2");
    await expect.poll(chosen).toBe("f2");
    // (The whole board, since the last test.)
    const far = await view();
    expect(far.zoom).toBeLessThan(0.3);
    expect(far).toEqual({ ...far, title: 15, name: 13, handles: true, menu: true, all: true });
    // Farther, under 20%: the frames' names go, and the handles.
    await farther();
    await expect.poll(async () => (await view()).zoom).toBeLessThan(0.2);
    const least = await view();
    expect(least).toEqual({ ...least, title: 15, name: 0, handles: false, menu: true });
    // From far two clicks on a mock's words fit its frame as well: they are too small to read.
    const small = (await page.frameLocator("#frame").locator("#f2 h1").boundingBox())!,
      tiny = { x: small.x + small.width / 2, y: small.y + small.height / 2 };
    await press(tiny);
    await press(tiny);
    await expect.poll(async () => (await mock("f2")).whole && (await view()).zoom > 0.5).toBe(true);
    await clickGround("f2");
    await page.keyboard.press("Shift+Digit1");
    await expect.poll(async () => (await view()).zoom).toBe(far.zoom);
    await page.keyboard.press("Shift+Digit2");
    await expect.poll(async () => (await mock("f2")).whole && (await view()).zoom > 0.5).toBe(true);
    const near = await view(),
      mid = (await mock("f2")).mid;
    expect(near.zoom).toBeLessThan(0.65);
    expect([near.name, near.handles]).toEqual([13, true]);
    // (The frame it fits stands where the last one stood: in the middle.)
    // (A click on f2 and one on f3 are two clicks, far apart: f3 is chosen, and the board stays.)
    const ground = await groundOf("f3");
    await clickGround("f2");
    await press(ground);
    await expect.poll(chosen).toBe("f3");
    await rest();
    expect((await mock("f2")).mid).toBe(mid);
    await press(ground);
    await expect.poll(() => mock("f3")).toEqual({ whole: true, mid });
    // (The click selected the frame under it before the fit moved the frames.)
    await rest();
    expect(await chosen()).toBe("f3");
    // The middle button over the heading's words.
    const at = async () => (await screens()).flat().find((b) => b.id == "f3")!,
      from = await at(),
      words = (await page.frameLocator("#frame").locator("#f3 h1").boundingBox())!;
    const on = { x: words.x + words.width / 2, y: words.y + words.height / 2 };
    await press(on, { x: on.x - 60, y: on.y + 30 }, undefined, "middle");
    await expect.poll(async () => [Math.round((await at()).x - from.x), Math.round((await at()).y - from.y)]).toEqual([-60, 30]);
    expect(await inPage<number>(page, "getSelection().rangeCount")).toBe(0);
    // Two clicks on the words are the text's: the caret is in them, and the board stays.
    const word = { x: on.x - 60, y: on.y + 30 };
    await press(word);
    await press(word);
    await expect.poll(() => inPage<boolean>(page, `!!getSelection().anchorNode?.parentElement?.closest("#f3 h1")`)).toBe(true);
    await rest();
    expect(Math.round((await at()).x - from.x)).toBe(-60);
    // The click that ends a drag is no first click of two: the board stays where the drag left it.
    const beside = await groundOf("f2");
    await press(beside, { x: beside.x + 10, y: beside.y });
    await press({ x: beside.x + 10, y: beside.y });
    await expect.poll(chosen).toBe("f2");
    await rest();
    expect(Math.round((await at()).x - from.x)).toBe(-50);
    // Far from the board (a link to a place with nothing on it), a button shows the way back: the whole board, as it was.
    const back = tools().locator(".back");
    expect(await back.isHidden()).toBe(true);
    await inPage(page, `location.hash = "#@99999,99999,1"`);
    await expect.poll(() => back.isVisible()).toBe(true);
    await clickInPage(page, back);
    await expect.poll(async () => (await view()).zoom).toBe(far.zoom);
    expect([(await view()).all, await back.isHidden()]).toEqual([true, true]);
    await page.emulateMedia({ reducedMotion: "no-preference" });
  });

  test("an agent gives f8 a whole mock from the page's kit, and the page shows it: a switch that is on, and a sheet at the mock's end, as wide as the mock; an image dropped on f8 takes the mock's place, from edge to edge; the error of its first load, told again to a new frame of the page, is no new error", async ({
    tab,
  }) => {
    const html = `<ul class="list">\n  <li>Reminders <input class="toggle" type="checkbox" checked></li>\n</ul>\n<div class="sheet">\n  <h2>Sign out?</h2>\n</div>`;
    const r = await runTool(s.root, "call_edit", { document: id, path: "index.html", edit: "set_frame", input: { frame: "f8", html } });
    expect(r.ok).toBe(true);
    await expect
      .poll(source)
      .toMatch(/id="f8">\s*<figcaption>Welcome copy<\/figcaption>\s*<div class="screen">\s*<ul class="list">\s*<li>Reminders </);
    // (Places in px of the board: the sheet's end and sides are the mock's.)
    await expect
      .poll(() =>
        inPage<unknown>(
          page,
          `(() => { const m = document.querySelector("#f8 > .screen"), sheet = m.querySelector(".sheet"), t = m.querySelector(".toggle");
            if (!sheet || !t) return null;
            const a = m.getBoundingClientRect(), b = sheet.getBoundingClientRect(), k = m.offsetWidth / a.width;
            return [Math.round((b.bottom - a.bottom) * k), Math.round((b.left - a.left) * k), Math.round((b.right - a.right) * k), t.checked, t.offsetWidth, m.innerText.replace(/\\s+/g, " ").trim()]; })()`
        )
      )
      .toEqual([0, 0, 0, true, 46, "Reminders Sign out?"]);
    // A screenshot dragged over the frame says where it goes; dropped, it is the frame's mock, as wide as the frame.
    const f8 = (await screens())[0][2];
    const over = await dragTo(page, { x: f8.x + f8.w / 2, y: f8.y + f8.h / 2 }, [onDisk("shot.png")]);
    expect((await sign(page)).map((x) => x.part)).toEqual(["into", "ghost", "chip Imagein place of this mock"]);
    await over.drop();
    await expect
      .poll(source)
      .toMatch(
        /id="f8">\s*<figcaption>Welcome copy<\/figcaption>\s*<div class="screen">\s*<img class="shot" src="images\/shot\.png" alt="shot" width="200" height="150">\s*<\/div>/
      );
    await expect
      .poll(() =>
        inPage<number[] | null>(
          page,
          `(() => { const m = document.querySelector("#f8 > .screen"), i = m.querySelector("img.shot");
            if (!i?.naturalWidth) return null;
            const a = m.getBoundingClientRect(), b = i.getBoundingClientRect(), k = m.offsetWidth / a.width;
            return [Math.round((b.left - a.left) * k), Math.round((b.top - a.top) * k), Math.round(b.width * k), Math.round(b.height * k)]; })()`
        )
      )
      .toEqual([0, 0, 390, 293]);
    expected(tab);
    // A second frame of the page's origin: Chrome tells it the errors it kept of that origin, and none is an error
    // again. (A reader's load was told the 404 of the image's first load: "the page had errors", in 3 gates' runs.)
    await page.evaluate(() => {
      const f = document.body.appendChild(document.createElement("iframe"));
      f.src = (document.getElementById("frame") as HTMLIFrameElement).src.replace(/[^/]*$/, "images/shot.png");
      f.id = "again";
    });
    await expect.poll(() => page.frames().some((f) => f.url().endsWith("images/shot.png"))).toBe(true);
    await page
      .frames()
      .find((f) => f.url().endsWith("images/shot.png"))!
      .evaluate(() => 0);
    expect(tab.errors).toEqual([]);
    await page.evaluate(() => document.getElementById("again")!.remove());
  });

  test("the + at the first row's end adds a phone frame after the third, its name selected to type over, and the camera shows it", async () => {
    await clickInPage(page, tools().locator('.add[data-row="r1"]'));
    await expect.poll(rows).toEqual([
      ["f1 phone", "f7 phone", "f8 phone", "f2 phone", "f3 phone", "f9 phone"],
      ["f4 laptop", "f5 tablet", "f6 free"],
    ]);
    await expect.poll(() => inPage<string>(page, "String(getSelection())")).toBe("New screen");
    await page.keyboard.type("Profile");
    // Enter in the name goes on to the mock's first line: the frame keeps one name. (It made a second figcaption.)
    await page.keyboard.press("Enter");
    await page.keyboard.type("!");
    await expect
      .poll(source)
      .toMatch(/<figure class="frame phone" id="f9">\s*<figcaption>Profile<\/figcaption>\s*<div class="screen">[^]*?<h1>New screen!<\/h1>/);
    await expect.poll(async () => laidOut(await screens()) && (await screens())[0].length == 6).toBe(true);
    // The camera shows the new frame whole.
    const w = await inPage<number>(page, "innerWidth");
    await expect.poll(async () => (await screens())[0].map((b) => b.x >= 0 && b.x + b.w <= w)[5]).toBe(true);
  });

  test("the bar of the frame with the caret stands under its mock, clear of its name; a drag from one frame's words into the next selects words of the first only", async () => {
    await expect.poll(chosen).toBe("f9");
    // (The camera went to the new frame: a place measured on its way is not the frame's.)
    await expect.poll(rest).toBe(true);
    const [bar, name, mock] = await Promise.all(
      [
        tools().locator(".bar"),
        page.frameLocator("#frame").locator("#f9 > figcaption"),
        page.frameLocator("#frame").locator("#f9 > .screen"),
      ].map((l) => l.boundingBox())
    );
    expect(bar!.y).toBeGreaterThanOrEqual(mock!.y + mock!.height);
    expect(bar!.y).toBeGreaterThan(name!.y + name!.height);
    // (It took the words of every frame between, and a key then emptied them.)
    const [a, b] = await Promise.all(["#f3 h1", "#f9 h1"].map((sel) => page.frameLocator("#frame").locator(sel).boundingBox()));
    await press({ x: a!.x + 1, y: a!.y + a!.height / 2 }, { x: b!.x + b!.width / 2, y: b!.y + b!.height / 2 });
    await expect.poll(() => inPage<string>(page, "String(getSelection())")).toMatch(/^Lisbon with friends[^]*Friends$/);
  });

  test("an agent makes f3 300 px high: its bar says how much of its mock is cut, and a word typed in the cut part scrolls nothing; from another frame, Fit height at f3's end makes it as high as its mock, and the caret stays; Delete is under More, by the frame's name, and leaves no frame selected and no caret", async () => {
    const r = await runTool(s.root, "call_edit", {
      document: id,
      path: "index.html",
      edit: "set_frame",
      input: { frame: "f3", height: 300 },
    });
    expect(r.ok).toBe(true);
    // (The caret went under the frame's end, the page scrolled to it, and the tools stood away from their frames.)
    await clickTextEnd(page, "#f3 h1", 1);
    await expect.poll(() => tools().locator(".bar .cutline span").textContent()).toMatch(/^\d+ px hidden$/);
    // An agent reads the same number, with the frame's note and its arrow (eval_in_page: the page's HTML has no such number).
    const read = await runTool(s.root, "eval_in_page", { document: id, expression: `return board.frames().find((f) => f.id == "f3")` });
    expect(JSON.parse(textOf(read.result).split("\n\n")[0])).toEqual({
      id: "f3",
      row: "r1",
      name: "Your trip",
      width: 390,
      height: 300,
      hidden: parseInt((await tools().locator(".bar .cutline span").textContent())!),
      note: "Q: Who sees the ideas?",
      arrows: [
        { to: "f3", from: "June 12 – 19", drawn: false },
        { to: "f99", from: "Share", drawn: false },
        { to: "f1", from: "Ideas", drawn: true },
      ],
    });
    // (Ideas is in the cut part of the mock now: its arrow leaves the mock at its end.)
    expect(
      await inPage<number>(
        page,
        `(() => { const b = document.querySelector(".board"), o = b.getBoundingClientRect(), m = document.querySelector("#f3 > .screen").getBoundingClientRect();
          return Math.abs(Math.round(Number(document.querySelector("board-tools").shadowRoot.querySelector('.links path[data-from="f3"]').getAttribute("d").match(/-?[\\d.]+/g)[1]) - (m.bottom - o.top) * b.offsetWidth / o.width)); })()`
      )
    ).toBe(0);
    for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowDown");
    await page.keyboard.type("x");
    await expect.poll(source).toMatch(/<li><b>S[au][tn]<\/b> · [^<]*x[^<]*<\/li>/);
    expect(await inPage<number>(page, "scrollY + document.documentElement.scrollTop + document.body.scrollTop")).toBe(0);
    await clickTextEnd(page, "#f9 h1", 1);
    const cut = tools().locator('[data-cut="f3"]');
    await expect.poll(() => cut.textContent()).toMatch(/^\d+ px hiddenFit height$/);
    await clickInPage(page, cut.locator("button"));
    // (A phone still, with a height of its own.)
    await expect
      .poll(async () => Number((await source()).match(/<figure class="frame phone" id="f3" style="--h: (\d+)px">/)?.[1]))
      .toBeGreaterThan(300);
    await expect.poll(() => cut.count()).toBe(0);
    // (The caret went to the text after the changed tag, f3's name, with the name selected: the next key typed over it.)
    await page.keyboard.type("y");
    await expect.poll(source).toContain("<h1>New screen!y</h1>");
    // Delete, under More: no button of the next frame comes under the pointer, and no caret goes into it. (A Delete
    // stood on each frame's bar: a second press deleted a second frame.)
    await clickTextEnd(page, "#f3 h1", 1);
    await expect.poll(chosen).toBe("f3");
    await clickInPage(page, tools().locator('.bar [data-act="more"]'));
    const del = tools().locator('.erga-menu [data-act="del"]');
    expect(await del.textContent()).toBe("Delete “Your trip”");
    await clickInPage(page, del);
    await expect.poll(source).not.toContain('id="f3"');
    await expect.poll(chosen).toBe("");
    expect(await inPage<number>(page, "getSelection().rangeCount")).toBe(0);
  });

  test("a row's menu moves it up, and down again; a row whose frames are gone stays, and its + adds its first frame; with a finger for a pointer the bar is a dock at the window's end with targets of 44 px and a move left and right, a caret that Erga's strip of keys or the dock would cover moves the board, and one in the cut part of a mock moves nothing", async () => {
    for (const frame of ["f4", "f5", "f6"]) expect((await edit("delete_frame", { frame })).ok).toBe(true);
    await expect.poll(async () => (await rows())[1]).toEqual([]);
    // (The whole board, to have the row in the window.)
    await inPage(page, "window.ergaZoom(0)");
    await expect.poll(rest).toBe(true);
    const order = async () => [...(await source()).matchAll(/<section class="row" id="(r\d+)"/g)].map((m) => m[1]);
    for (const [act, want] of [
      ["row-up", ["r2", "r1"]],
      ["row-down", ["r1", "r2"]],
    ] as const) {
      await clickInPage(page, tools().locator('.rowmore[data-rowmenu="r2"]'));
      await clickInPage(page, tools().locator(`.erga-menu [data-act="${act}"]`));
      await expect.poll(order).toEqual([...want]);
      await expect.poll(rest).toBe(true);
    }
    // (From so far that no frame's name shows: the camera comes to the new frame, as close as shows its name.)
    const zoom = () => inPage<number>(page, `+document.querySelector(".board").style.transform.match(/scale\\(([\\d.]+)\\)/)[1]`);
    await farther(2);
    await expect.poll(zoom).toBeLessThan(0.2);
    await clickInPage(page, tools().locator('.add[data-row="r2"]'));
    await expect.poll(async () => (await rows())[1]).toEqual(["f10 phone"]);
    await expect.poll(zoom).toBe(0.2);
    await expect.poll(rest).toBe(true);
    expect(await inPage<string>(page, `getComputedStyle(document.querySelector("#f10 > figcaption")).visibility`)).toBe("visible");
    // (The page's frame is a process of its own: the finger is set there.)
    const cdp = await page.context().newCDPSession(page.frames().find((f) => f != page.mainFrame() && /[?&]erga-edit/.test(f.url()))!);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    await clickTextEnd(page, "#f10 h1", 1);
    const strip = () =>
      inPage<number>(
        page,
        `((d) => (d.hidden ? -1 : d.getBoundingClientRect().top))(document.querySelector("erga-controls").shadowRoot.getElementById("dock"))`
      );
    const line = (of = "#f10 h1") => inPage<number>(page, `document.querySelector("${of}").getBoundingClientRect().bottom`);
    const camera = () => inPage<string>(page, `document.querySelector(".board").style.transform`);
    await expect.poll(strip).toBeGreaterThan(0);
    // The bar is a dock: over the strip, in the window's middle, each button a finger wide.
    const dock = await inPage<{ end: number; mid: number; least: number }>(
      page,
      `(() => { const t = document.querySelector("board-tools").shadowRoot, b = t.querySelector(".bar").getBoundingClientRect();
        return { end: b.bottom, mid: Math.round(b.left + b.width / 2 - innerWidth / 2),
          least: Math.min(...[...t.querySelectorAll(".bar button")].map((x) => Math.min(x.offsetWidth, x.offsetHeight))) }; })()`
    );
    expect([Math.abs(dock.mid) <= 1, dock.least]).toEqual([true, 44]);
    expect(await acts()).toEqual(["dup", "left", "right", "more"]);
    expect(dock.end).toBeLessThan(await strip());
    // The wheel moves the board until the caret's line is under the strip; the next key brings it over the strip, and
    // over the dock. (The dock covered the line that a person typed in.)
    const dockTop = () =>
      inPage<number>(page, `document.querySelector("board-tools").shadowRoot.querySelector(".bar").getBoundingClientRect().top`);
    /** The wheel moves the board until a line is `by` px under the strip's start (less than 0: over it). */
    const wheel = async (by: number, of?: string) => {
      const fb = (await page.locator("#frame").boundingBox())!;
      await pointerOnPage(page, fb.x + fb.width / 2, fb.y + fb.height / 2);
      await page.mouse.wheel(0, (await line(of)) - (await strip()) - by);
      await expect.poll(async () => (await line(of)) > (await strip())).toBe(by > 0);
    };
    const under = (of?: string) => wheel(30, of);
    await under();
    await page.keyboard.type("a");
    await expect.poll(async () => (await line()) < (await dockTop())).toBe(true);
    expect(await inPage<number>(page, "scrollY + document.documentElement.scrollTop + document.body.scrollTop")).toBe(0);
    // (In the cut part no move shows the caret: the frame would leave the window.)
    // (The frame ends 6 px over the line's end: the line shows, and is cut.)
    const height = await inPage<number>(
      page,
      `((s, l) => Math.round((l.getBoundingClientRect().bottom - s.getBoundingClientRect().top) / (s.getBoundingClientRect().height / s.offsetHeight)) - 6)(document.querySelector("#f10 .screen"), document.querySelector("#f10 h1"))`
    );
    expect((await edit("set_frame", { frame: "f10", height })).ok).toBe(true);
    await expect.poll(() => tools().locator(".bar .cutline span").textContent()).toMatch(/^\d+ px hidden$/);
    await under();
    const was = await camera();
    await page.keyboard.type("b");
    await expect.poll(source).toContain("<h1>New screenab</h1>");
    // (Erga draws its strip, and asks for the move, a frame after the key.)
    await expect.poll(rest).toBe(true);
    expect(await camera()).toBe(was);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false });
  });

  test("loaded again on a phone, dark, as a reader: the typed words are there; the board opens on its first frame, whole and large; a drag moves the camera; the ground is dark; a link to a frame goes to it, and opens the board on it; Present shows that frame alone over all of the screen, with a step of Erga's for each frame: the arrow keys step, a press on f1's button that names f2 goes to f2, and Escape leaves", async () => {
    await page.emulateMedia({ colorScheme: "dark" });
    await page.setViewportSize({ width: 390, height: 844 });
    await goto(page, address);
    await settle(page);
    await expect.poll(() => inPage<string>(page, `document.querySelector("#f2 h1")?.textContent`)).toBe("Welcome back, Sam");
    expect(await inPage<string>(page, `document.querySelector("#f9 figcaption").textContent`)).toBe("Profile");
    const f1 = () =>
      inPage<{ x: number; w: number; y: number; h: number } | null>(
        page,
        `(() => { const b = document.querySelector("#f1 .screen")?.getBoundingClientRect(); return b && { x: b.left, w: b.width, y: b.top, h: b.height }; })()`
      );
    await expect
      .poll(async () => {
        const b = await f1();
        return !!b && b.x >= 0 && b.x + b.w <= 390 && b.y >= 0 && b.y + b.h <= 844 && b.w > 390 * 0.6;
      })
      .toBe(true);
    await expect.poll(rest).toBe(true);
    const was = (await f1())!;
    const f = await frameAt(page);
    await press({ x: f.x + 200, y: f.y + 500 }, { x: f.x + 120, y: f.y + 440 });
    await expect.poll(async () => Math.round((await f1())!.x - was.x)).toBe(-80);
    // The ground (erga.css's dark tokens) is dark; the mocks keep their own light ground.
    const ground = await inPage<string>(page, "getComputedStyle(document.documentElement).backgroundColor");
    // (rgb(…) in 0 to 255, or color(srgb …) in 0 to 1.)
    const k = ground.startsWith("color(") ? 255 : 1,
      [r, g, b] = ground.match(/[\d.]+/g)!.map((n) => Number(n) * k);
    expect(r + g + b).toBeLessThan(200);
    // Design Board PDF: landscape, one page per mock frame (4 frames by now), board-tools hidden in print.
    const pdf = await exportPdfCheck(s, id);
    expect([pdf.status, pdf.contentType, pdf.header, pdf.eof]).toEqual([200, "application/pdf", "%PDF-", true]);
    expect(pdf.pages).toBeGreaterThanOrEqual(4);
    expect(pdf.box![0]).toBeGreaterThan(pdf.box![1]);
    await page.emulateMedia({ media: "print" });
    expect(await inPage<string>(page, `getComputedStyle(document.querySelector("board-tools")).display`)).toBe("none");
    await page.emulateMedia({ media: "screen" });
    // A link to a frame, followed in the open page: the camera goes to the frame, whole. Opened anew, the board opens
    // on it. A reader sees the arrows.
    const whole = (frame: string) =>
      inPage<boolean>(
        page,
        `(() => { const b = document.querySelector("#${frame} .screen")?.getBoundingClientRect();
          return !!b && b.left >= 0 && b.right <= innerWidth && b.top >= 0 && b.bottom <= innerHeight && b.width > innerWidth * 0.6 &&
            document.querySelector("board-tools").shadowRoot.querySelector('.links path[data-from="f1"][data-to="f2"]')?.getBoundingClientRect().height > 0; })()`
      );
    // (No move takes time.)
    await page.emulateMedia({ reducedMotion: "reduce" });
    await goto(page, `${address}#f9`);
    await expect.poll(() => whole("f9")).toBe(true);
    await page.goto("about:blank");
    await goto(page, `${address}#f2`);
    await settle(page);
    await expect.poll(() => whole("f2")).toBe(true);
    // Present: Erga's full screen, with the frame in the window's middle alone, and a step of Erga's for each frame.
    const ids = (await rows()).flat().map((f) => f.split(" ")[0]),
      step = (frame: string) => [`${ids.indexOf(frame) + 1} / ${ids.length}`, frame];
    /** Where Erga's steps say the board is ("" with no steps), and the frames that show. */
    const shown = () =>
      inPage<string[]>(
        page,
        `[document.querySelector("erga-steps")?.shadowRoot.querySelector(".bar:not([hidden]) .at")?.textContent ?? "",
          [...document.querySelectorAll(".frame")].filter((f) => getComputedStyle(f).visibility == "visible").map((f) => f.id).join(" ")]`
      );
    const present = tools().locator(".present");
    await clickInPage(page, present);
    await expect.poll(shown).toEqual(step("f2"));
    expect([await page.evaluate(() => document.documentElement.classList.contains("erga-full")), await present.isHidden()]).toEqual([
      true,
      true,
    ]);
    // The arrow keys step, back to f1; a press on its button that names f2 goes to f2.
    await page.keyboard.press("ArrowLeft");
    await expect.poll(shown).toEqual(step(ids[ids.indexOf("f2") - 1]));
    for (let i = ids.indexOf("f2") - 1; i > 0; i--) await page.keyboard.press("ArrowLeft");
    await expect.poll(shown).toEqual(step("f1"));
    await clickInPage(page, page.frameLocator("#frame").locator('#f1 [data-to="f2"]'));
    await expect.poll(shown).toEqual(step("f2"));
    await page.keyboard.press("Escape");
    await expect.poll(async () => [...(await shown()), await present.isVisible()]).toEqual(["", ids.join(" "), true]);
    // (The board stays at the frame it showed.)
    await expect.poll(() => whole("f2")).toBe(true);
  });
});

linkJourney(s, "design-board", "<h1>Plan trips together</h1>", (link) => `<h1 data-erga-noedit>${link}</h1>`, "board-tools .bar:visible");
