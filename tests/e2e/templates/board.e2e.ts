// The Design Board template: UI mocks in frames (phone, tablet, laptop, a free size), in rows that the page lays out
// itself. A person types in a mock as in any page; the + at a row's end adds a frame, and the frames after a resized
// one make room, with the same gaps and none over another. A frame's name, its mock and the titles are parts: Enter in
// a name goes on to the mock, a drag selects no words of two frames, and the frame's bar stands under it, clear of
// its name. A mock that is longer than its frame is cut: the board says so, scrolls nothing, and fits the frame to
// it. Loaded again on a phone, the words are there, the board opens on its first frame, and a drag moves the camera.
import { expect, goto, journey, servers, settle, test, type Page } from "../helpers/fixtures";
import { clickInPage, pointerOnPage } from "../helpers/press";
import { idOf, runTool } from "../helpers/tools";
import { clickTextEnd, editorReady, ergaScripts, exportPdfCheck, frameAt, inPage, newDoc, openTab } from "./templates";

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

  test("an agent makes f2 a free size, and the drag of its corner resizes it in steps of 10 px; f3 after it moves along, with the same gaps", async () => {
    const r = await runTool(s.root, "call_edit", {
      document: id,
      path: "index.html",
      edit: "set_frame",
      input: { frame: "f2", width: 400, height: 400 },
    });
    expect(r.ok).toBe(true);
    await expect.poll(async () => (await rows())[0][1]).toBe("f2 free");
    const g = page.frameLocator("#frame").locator('board-tools .grip[data-frame="f2"]');
    // (Once the tools are drawn: the corner is where it was a frame before. Watched in the page, frame by frame.)
    expect(
      await inPage<boolean>(
        page,
        `new Promise((done) => { let last = "", n = 0; const look = () => {
          const r = document.querySelector("board-tools").shadowRoot.querySelector('.grip[data-frame="f2"]')?.getBoundingClientRect(),
            at = r ? r.left + "," + r.top : "";
          if (at && at == last && r.top > 0) return done(true);
          last = at;
          if (++n > 120) return done(false);
          requestAnimationFrame(look);
        }; look(); })`
      )
    ).toBe(true);
    const was = (await screens())[0];
    expect(laidOut([was])).toBe(true);
    // (The drag is 100 by 50 px of the board, at the camera's zoom.)
    const zoom = was[1].w / 400,
      b = (await g.boundingBox())!;
    await pointerOnPage(page, b.x + b.width / 2, b.y + b.height / 2);
    await page.mouse.down();
    await page.mouse.move(b.x + b.width / 2 + 100 * zoom, b.y + b.height / 2 + 50 * zoom, { steps: 5 });
    await page.mouse.up();
    await expect.poll(async () => (await source()).match(/id="f2" style="([^"]*)"/)?.[1]).toBe("--w: 500px; --h: 450px");
    await expect
      .poll(async () => {
        const now = (await screens())[0];
        return laidOut([now]) && Math.round(now[2].x - was[2].x) == Math.round(100 * zoom);
      })
      .toBe(true);
    // The tools draw the new layout a frame later, each control again (a click before then would miss): the corner at
    // f2's new corner says they have.
    await expect
      .poll(() =>
        inPage<boolean>(
          page,
          `(() => { const g = document.querySelector("board-tools").shadowRoot.querySelector('.grip[data-frame="f2"]')?.getBoundingClientRect(),
            s = document.querySelector("#f2 > .screen").getBoundingClientRect();
            return !!g && Math.abs(g.left + g.width / 2 - s.right) < g.width && Math.abs(g.top + g.height / 2 - s.bottom) < g.height; })()`
        )
      )
      .toBe(true);
  });

  test("the + at the first row's end adds a phone frame after the third, its name selected to type over, and the camera shows it", async () => {
    await clickInPage(page, page.frameLocator("#frame").locator('board-tools [data-row="r1"]'));
    await expect.poll(rows).toEqual([
      ["f1 phone", "f2 free", "f3 phone", "f7 phone"],
      ["f4 laptop", "f5 tablet", "f6 free"],
    ]);
    await expect.poll(() => inPage<string>(page, "String(getSelection())")).toBe("New screen");
    await page.keyboard.type("Profile");
    // Enter in the name goes on to the mock's first line: the frame keeps one name. (It made a second figcaption.)
    await page.keyboard.press("Enter");
    await page.keyboard.type("!");
    await expect
      .poll(source)
      .toMatch(/<figure class="frame phone" id="f7">\s*<figcaption>Profile<\/figcaption>\s*<div class="screen">[^]*?<h1>New screen!<\/h1>/);
    await expect.poll(async () => laidOut(await screens()) && (await screens())[0].length == 4).toBe(true);
    // The camera shows the new frame whole.
    const w = await inPage<number>(page, "innerWidth");
    await expect.poll(async () => (await screens())[0].map((b) => b.x >= 0 && b.x + b.w <= w)[3]).toBe(true);
  });

  test("the bar of the frame with the caret stands under its mock, clear of its name; a drag from one frame's words into the next selects words of the first only", async () => {
    const tools = page.frameLocator("#frame").locator("board-tools");
    await expect.poll(() => tools.locator(".bar").getAttribute("data-frame")).toBe("f7");
    // (The camera went to the new frame: a place measured on its way is not the frame's.)
    await expect.poll(rest).toBe(true);
    const [bar, name, mock] = await Promise.all(
      [
        tools.locator(".bar"),
        page.frameLocator("#frame").locator("#f7 > figcaption"),
        page.frameLocator("#frame").locator("#f7 > .screen"),
      ].map((l) => l.boundingBox())
    );
    expect(bar!.y).toBeGreaterThanOrEqual(mock!.y + mock!.height);
    expect(bar!.y).toBeGreaterThan(name!.y + name!.height);
    // (It took the words of every frame between, and a key then emptied them.)
    const [a, b] = await Promise.all(["#f3 h1", "#f7 h1"].map((sel) => page.frameLocator("#frame").locator(sel).boundingBox()));
    await pointerOnPage(page, a!.x + 4, a!.y + a!.height / 2);
    await page.mouse.down();
    await page.mouse.move(b!.x + b!.width / 2, b!.y + b!.height / 2, { steps: 4 });
    await page.mouse.up();
    await expect.poll(() => inPage<string>(page, "String(getSelection())")).toMatch(/^Lisbon with friends[^]*fado night\.$/);
  });

  test("an agent makes f3 300 px high: its bar says how much of its mock is cut, and a word typed in the cut part scrolls nothing; from another frame, Fit height at f3's end makes it as high as its mock, and the caret stays; after Delete no bar shows for the frame that takes its place", async () => {
    const r = await runTool(s.root, "call_edit", {
      document: id,
      path: "index.html",
      edit: "set_frame",
      input: { frame: "f3", height: 300 },
    });
    expect(r.ok).toBe(true);
    const tools = page.frameLocator("#frame").locator("board-tools");
    // (The caret went under the frame's end, the page scrolled to it, and the tools stood away from their frames.)
    await clickTextEnd(page, "#f3 h1", 1);
    await expect.poll(() => tools.locator(".bar span").textContent()).toMatch(/^\d+ px hidden$/);
    for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowDown");
    await page.keyboard.type("x");
    await expect.poll(source).toMatch(/<li><b>S[au][tn]<\/b> · [^<]*x[^<]*<\/li>/);
    expect(await inPage<number>(page, "scrollY + document.documentElement.scrollTop + document.body.scrollTop")).toBe(0);
    await clickTextEnd(page, "#f7 h1", 1);
    const cut = tools.locator('[data-cut="f3"]');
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
    // Delete in f3's bar: the next frame comes under the pointer with the caret in it, and its bar waits for a press of
    // its own. (Its Delete stood where the pointer was: a second press deleted a second frame.)
    await clickTextEnd(page, "#f3 h1", 1);
    await expect.poll(() => tools.locator(".bar").getAttribute("data-frame")).toBe("f3");
    await clickInPage(page, tools.locator(".bar .del"));
    await expect.poll(source).not.toContain('id="f3"');
    await expect.poll(() => inPage<boolean>(page, `!!getSelection().focusNode?.parentElement?.closest("figure.frame")`)).toBe(true);
    expect(await tools.locator(".bar").isHidden()).toBe(true);
  });

  test("a row whose frames are gone stays, and its + adds its first frame; with a finger for a pointer, a caret that Erga's strip of keys would cover moves the board, and one in the cut part of a mock moves nothing", async () => {
    const edit = (name: string, input: object) => runTool(s.root, "call_edit", { document: id, path: "index.html", edit: name, input });
    for (const frame of ["f4", "f5", "f6"]) expect((await edit("delete_frame", { frame })).ok).toBe(true);
    await expect.poll(async () => (await rows())[1]).toEqual([]);
    const tools = page.frameLocator("#frame").locator("board-tools");
    // (The whole board, to have the row in the window.)
    await inPage(page, "window.ergaZoom(0)");
    await expect.poll(rest).toBe(true);
    await clickInPage(page, tools.locator('.add[data-row="r2"]'));
    await expect.poll(async () => (await rows())[1]).toEqual(["f8 phone"]);
    await expect.poll(rest).toBe(true);
    // (The page's frame is a process of its own: the finger is set there.)
    const cdp = await page.context().newCDPSession(page.frames().find((f) => f != page.mainFrame() && /[?&]erga-edit/.test(f.url()))!);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    await clickTextEnd(page, "#f8 h1", 1);
    const strip = () =>
      inPage<number>(
        page,
        `((d) => (d.hidden ? -1 : d.getBoundingClientRect().top))(document.querySelector("erga-controls").shadowRoot.getElementById("dock"))`
      );
    const line = () => inPage<number>(page, `document.querySelector("#f8 h1").getBoundingClientRect().bottom`);
    const camera = () => inPage<string>(page, `document.querySelector(".board").style.transform`);
    await expect.poll(strip).toBeGreaterThan(0);
    // The wheel moves the board until the caret's line is under the strip; the next key brings it over.
    const under = async () => {
      const fb = (await page.locator("#frame").boundingBox())!;
      await pointerOnPage(page, fb.x + fb.width / 2, fb.y + fb.height / 2);
      await page.mouse.wheel(0, (await line()) - (await strip()) - 30);
      await expect.poll(async () => (await line()) > (await strip())).toBe(true);
    };
    await under();
    await page.keyboard.type("a");
    await expect.poll(async () => (await line()) < (await strip())).toBe(true);
    expect(await inPage<number>(page, "scrollY + document.documentElement.scrollTop + document.body.scrollTop")).toBe(0);
    // (In the cut part no move shows the caret: the frame would leave the window.)
    // (The frame ends 6 px over the line's end: the line shows, and is cut.)
    const height = await inPage<number>(
      page,
      `((s, l) => Math.round((l.getBoundingClientRect().bottom - s.getBoundingClientRect().top) / (s.getBoundingClientRect().height / s.offsetHeight)) - 6)(document.querySelector("#f8 .screen"), document.querySelector("#f8 h1"))`
    );
    expect((await edit("set_frame", { frame: "f8", height })).ok).toBe(true);
    await expect.poll(() => tools.locator(".bar span").textContent()).toMatch(/^\d+ px hidden$/);
    await under();
    const was = await camera();
    await page.keyboard.type("b");
    await expect.poll(source).toContain("<h1>New screenab</h1>");
    // (Erga draws its strip, and asks for the move, a frame after the key.)
    await expect.poll(rest).toBe(true);
    expect(await camera()).toBe(was);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false });
  });

  test("loaded again on a phone, dark, as a reader: the typed words are there; the board opens on its first frame, whole and large; a drag moves the camera; the ground is dark", async () => {
    await page.emulateMedia({ colorScheme: "dark" });
    await page.setViewportSize({ width: 390, height: 844 });
    await goto(page, address);
    await settle(page);
    await expect.poll(() => inPage<string>(page, `document.querySelector("#f2 h1")?.textContent`)).toBe("Welcome back, Sam");
    expect(await inPage<string>(page, `document.querySelector("#f7 figcaption").textContent`)).toBe("Profile");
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
    await pointerOnPage(page, f.x + 200, f.y + 500);
    await page.mouse.down();
    await page.mouse.move(f.x + 120, f.y + 440, { steps: 4 });
    await page.mouse.up();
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
  });
});
