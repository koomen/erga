// The Canvas template: a white canvas for block diagrams and images. A person draws boxes, pulls arrows out of them
// and moves them by hand; a dropped image lands where the pointer is; an agent makes the same edits; a reader moves
// only the camera. And the same page runs on a plain server, with a pencil of its own.
//
// T2, budget 4.5 s (tests/e2e/budget.ts). The risk it covers: A canvas loses a box, an arrow or a move made by hand or
// by an agent; a dropped image lands away from the pointer; a reader gets the tools, or cannot move the camera; the
// canvas does not run on a plain server; the canvas loads Erga's text editor.
import { dragTo, onDisk } from "../helpers/drops";
import { expect, journey, servers, test, type Page } from "../helpers/fixtures";
import { pointerOnPage } from "../helpers/press";
import { idOf, runTool } from "../helpers/tools";
import { stillAfter, type Input } from "../viewer/frames";
import {
  clickAway,
  editorReady,
  ergaScripts,
  expected,
  exportPdfCheck,
  frameAt,
  inPage,
  linkJourney,
  near,
  newDoc,
  openTab,
  pictures,
  servedAsItIs,
  sign,
  wheelOnTools,
} from "./templates";

const s = await servers.main();

/** The darkest pixel in a part of the tab's picture: its red, green and blue added (0: black; 765: white). */
async function darkest(page: Page, clip: { x: number; y: number; width: number; height: number }) {
  const png = (await page.screenshot({ clip })).toString("base64");
  return page.evaluate(async (png) => {
    const img = new Image();
    img.src = `data:image/png;base64,${png}`;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = img.width;
    c.height = img.height;
    const g = c.getContext("2d")!;
    g.drawImage(img, 0, 0);
    const d = g.getImageData(0, 0, c.width, c.height).data;
    let least = 765;
    for (let i = 0; i < d.length; i += 4) least = Math.min(least, d[i] + d[i + 1] + d[i + 2]);
    return least;
  }, png);
}

/** A drag in a page, from a point of the tab to another: the pointer is on the page first, where it is in a frame. */
async function dragOn(page: Page, from: number[], to: number[], framed = true) {
  if (framed) await pointerOnPage(page, from[0], from[1]);
  else await page.mouse.move(from[0], from[1]);
  await page.mouse.down();
  await page.mouse.move(to[0], to[1], { steps: 6 });
  await page.mouse.up();
}

journey("the Canvas template: a diagram by hand, a dropped image, an agent's edit, and a reader's view", () => {
  let page: Page, address: string, id: string;
  /** The canvas's own controls, in its shadow root. */
  const UI = `document.querySelector(".canvas-ui")?.shadowRoot`;
  /** The things of the canvas as the server has the page: one line each. */
  const things = async () =>
    (await (await fetch(`${s.root}/d/${id}/doc/index.html`)).text())
      .split("\n")
      .filter((l) => /^ {2}<(div|p|img) /.test(l))
      .map((l) => l.trim());
  /** A thing's box in the page's window. */
  const box = (thing: string) =>
    inPage<{ x: number; y: number; w: number; h: number }>(
      page,
      `(() => { const r = document.getElementById(${JSON.stringify(thing)}).getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; })()`
    );
  /** The camera: where the canvas's corner shows, and its zoom. */
  const camera = () =>
    inPage<{ x: number; y: number; zoom: number }>(
      page,
      `(() => { const m = new DOMMatrix(getComputedStyle(document.querySelector(".canvas")).transform); return { x: Math.round(m.e), y: Math.round(m.f), zoom: +m.a.toFixed(3) }; })()`
    );
  /** A drag in the page, from a point of its window to another. */
  async function drag(from: number[], to: number[]) {
    const f = await frameAt(page);
    await dragOn(page, [f.x + from[0], f.y + from[1]], [f.x + to[0], f.y + to[1]]);
  }

  test("a new canvas is empty, with seven tools; R and a drag draw a box that takes its name; a drag from its dot makes a joined box in line with it; ⌘Z takes a move back", async ({
    tab,
  }) => {
    page = tab.page;
    const made = await newDoc(s, "canvas");
    address = made.address;
    id = await idOf(address);
    expect(await things()).toEqual([]);
    await openTab(tab, `${address}?edit`, { width: 1200, height: 800 }); // the journey's one page load
    await editorReady(page);
    // The page has an editor of its own, and says so (ergaEditor.register): Erga loads room sync, never its text editor.
    expect(await ergaScripts(page)).toEqual({ room: true, text: false, inline: 1 });
    await expect.poll(() => inPage<number>(page, `${UI}?.querySelectorAll(".ed:not([hidden]) .tools button").length`)).toBe(7);
    await wheelOnTools(page, ".canvas-ui .tools button");
    // Erga's pencil is the canvas's: it draws none of its own.
    expect(await inPage<boolean>(page, `!${UI}.querySelector(".own")`)).toBe(true);
    await clickAway(page, 900, 600);
    await page.keyboard.press("r");
    await drag([400, 250], [550, 314]);
    await expect.poll(() => inPage<boolean>(page, `!!document.querySelector(".box [contenteditable]")`)).toBe(true);
    await page.keyboard.type("API");
    await page.keyboard.press("Enter");
    await expect
      .poll(async () => (await things())[0])
      .toMatch(/^<div class="box" id="b1" style="left: \d+px; top: \d+px; width: 150px; height: 64px"><p>API<\/p><\/div>$/);
    // The selected box has four handles, each with its middle on a corner of the box, and a dot beside each side.
    const b1 = await box("b1");
    await expect.poll(() => inPage<number>(page, `${UI}.querySelectorAll(".erga-handle").length`)).toBe(4);
    const corners = await inPage<number[][]>(
      page,
      `[...${UI}.querySelectorAll(".erga-handle")].map((h) => { const r = h.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })`
    );
    expect(
      near(
        corners.flat(),
        [
          [b1.x, b1.y],
          [b1.x + b1.w, b1.y],
          [b1.x + b1.w, b1.y + b1.h],
          [b1.x, b1.y + b1.h],
        ].flat()
      )
    ).toBe(true);
    // The dot on its right, pulled out and let go 3 px off its level: a new box in line with it, and an arrow.
    await drag([b1.x + b1.w + 16, b1.y + b1.h / 2], [b1.x + b1.w + 250, b1.y + b1.h / 2 + 3]);
    await expect.poll(() => inPage<boolean>(page, `!!document.querySelector("#b2 [contenteditable]")`)).toBe(true);
    await page.keyboard.type("Worker");
    await page.keyboard.press("Enter");
    await expect
      .poll(async () => (await things()).slice(1))
      .toEqual([
        expect.stringMatching(
          /^<div class="box" id="b2" style="left: \d+px; top: \d+px; width: 150px; height: 64px"><p>Worker<\/p><\/div>$/
        ),
        `<p class="arrow" id="a1" data-from="b1" data-to="b2"></p>`,
      ]);
    const b2 = await box("b2");
    expect(b2.y).toBe(b1.y);
    // The page draws the arrow's line, which the source does not hold. A person sees it: between the two boxes the
    // picture has the line's dark ink. (Was a bug: the line was under the page's body, whose ground covered it.)
    await expect.poll(() => inPage<number>(page, `document.querySelectorAll(".canvas-arrows g").length`)).toBe(1);
    const f = await frameAt(page);
    const between = { x: Math.round(f.x + (b1.x + b1.w + b2.x) / 2) - 2, y: Math.round(f.y + b1.y + b1.h / 2) - 4, width: 4, height: 8 };
    await expect.poll(() => darkest(page, between)).toBeLessThan(400);
    expect(await darkest(page, { ...between, y: between.y - 60 })).toBeGreaterThan(600);
    // A move is one edit, and one step of the canvas's undo.
    const before = await things();
    await drag([b2.x + 75, b2.y + 32], [b2.x + 135, b2.y + 172]);
    await expect.poll(things).not.toEqual(before);
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(things).toEqual(before);
  });

  test("an image dragged over the canvas shows where it will be, at the canvas's zoom; dropped, it is a thing there; an agent's edit adds a box and an arrow, which the page draws", async ({
    tab,
  }) => {
    const at = { x: 500, y: 560 };
    const over = await dragTo(page, at, [onDisk("spot.png")]);
    const shown = await sign(page);
    expect(shown.map((x) => x.part)).toEqual(["ghost", "chip Imageon the canvas, at 100%"]);
    await over.drop();
    await expect
      .poll(async () => (await things()).find((l) => l.startsWith("<img")))
      .toMatch(/^<img id="i1" src="images\/spot\.png" alt="spot" width="200" height="150" style="left: \d+px; top: \d+px; width: 200px">$/);
    // Its middle is where the pointer was.
    await expect.poll(async () => (await pictures(page))[0]?.loaded, { timeout: 10_000 }).toBe(true);
    expect(near((await pictures(page))[0].box, [at.x - 100, at.y - 75, 200, 150])).toBe(true);
    // An agent makes the same edits as the tools (the page's own API): a box, and an arrow to it that names two ids.
    const called = await runTool(s.root, "call_edit", {
      document: id,
      path: "index.html",
      edit: "add",
      input: {
        things: [
          { kind: "box", x: 40, y: 40, text: "Queue" },
          { kind: "arrow", from: "b2", to: "b3", text: "jobs" },
        ],
      },
    });
    expect(called.ok).toBe(true);
    await expect
      .poll(async () => (await things()).slice(-2))
      .toEqual([
        `<div class="box" id="b3" style="left: 40px; top: 40px; width: 150px; height: 64px"><p>Queue</p></div>`,
        `<p class="arrow" id="a2" data-from="b2" data-to="b3">jobs</p>`,
      ]);
    await expect.poll(() => inPage<number>(page, `document.querySelectorAll(".canvas-arrows g").length`)).toBe(2);
    expected(tab);
  });

  test("a reader gets the canvas with no tools: a drag on a box moves the camera, not the box; Erga's zoom key zooms the camera, and the view rests in the address", async ({
    tab,
  }) => {
    await openTab(tab, address);
    await expect.poll(() => inPage<number>(page, `document.querySelectorAll(".canvas-arrows g").length`)).toBe(2);
    expect(await inPage<boolean>(page, `!${UI}.querySelector(".tools, .own") && !document.querySelector(".canvas-grid")`)).toBe(true);
    // (The first view has come to rest: the image has its size, and Erga has said what its bars cover.)
    await expect
      .poll(
        async () =>
          (await pictures(page))[0]?.loaded &&
          (await inPage<string>(page, `getComputedStyle(document.documentElement).getPropertyValue("--erga-inset-top")`)) != ""
      )
      .toBe(true);
    const source = await things();
    const [was, b1] = [await camera(), await box("b1")];
    await drag([b1.x + 75, b1.y + 32], [b1.x + 155, b1.y + 72]);
    await expect.poll(camera).toEqual({ x: was.x + 80, y: was.y + 40, zoom: was.zoom });
    // A pinch is the canvas's own: the point under the fingers stays there, and when they stop, nothing on the screen
    // changes (the stillness law: tests/e2e/viewer/frames.ts).
    const at = { x: 700, y: 450 },
      // (The surface's point there: px of the surface, from the camera's own matrix and the frame's place in the tab. At
      // 100% the camera is drawn at whole px, so the point is known to half a px each way.)
      under = async () => {
        const f = await page.evaluate(() => document.getElementById("frame")!.getBoundingClientRect().toJSON());
        const m = await inPage<number[]>(
          page,
          `(({ a, e, f }) => [a, e, f])(new DOMMatrix(getComputedStyle(document.querySelector(".canvas")).transform))`
        );
        return [(at.x - f.left - m[1]) / m[0], (at.y - f.top - m[2]) / m[0]];
      };
    for (const history of [[{ pinch: -4, at }], [{ pinch: 4, steps: 3, at }]] satisfies Input[][]) {
      const [zoom, before] = [(await camera()).zoom, await under()];
      expect(await stillAfter(page, history), JSON.stringify(history)).toEqual({ pixels: 0, places: [] });
      expect((await camera()).zoom).not.toBe(zoom);
      const after = await under();
      expect(Math.hypot(after[0] - before[0], after[1] - before[1]), JSON.stringify({ before, after })).toBeLessThan(1);
    }
    const pinched = (await camera()).zoom;
    await page.keyboard.press("ControlOrMeta+Equal");
    await expect.poll(async () => (await camera()).zoom).toBeGreaterThan(pinched);
    await expect.poll(() => inPage<string>(page, "location.hash")).toMatch(/^#@-?\d+,-?\d+,[\d.]+$/);
    expect(await things()).toEqual(source);
    // A level kept for this document from before its page zoomed itself: Erga drops it when the page says so, and the
    // next load is drawn at 100% from its first frame, with no jump at the page's load.
    const key = await page.evaluate(
      () =>
        `erga:zoom:v2:${document.querySelector<HTMLMetaElement>('meta[name="erga-doc"]')!.content}:${document.querySelector<HTMLMetaElement>('meta[name="erga-page"]')?.content || "index.html"}`
    );
    await page.evaluate((key) => localStorage.setItem(key, "1.5"), key);
    await page.reload();
    await expect.poll(() => page.evaluate((key) => localStorage.getItem(key), key)).toBe(null);
    await page.addInitScript(() => {
      if (window != window.top) return;
      const w = window as Window & { zooms?: string[] };
      w.zooms = [];
      new MutationObserver(() => w.zooms!.push(document.documentElement.style.getPropertyValue("--erga-zoom"))).observe(document, {
        subtree: true,
        attributeFilter: ["style"],
      });
    });
    await page.reload();
    await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains("erga-page-zooms"))).toBe(true);
    expect(await page.evaluate(() => (window as Window & { zooms?: string[] }).zooms!.filter(Boolean))).toEqual([]);
    // Canvas PDF: landscape sheet with diagram fitted, .canvas-ui hidden, and beforeprint/afterprint camera round-trip.
    const pdf = await exportPdfCheck(s, id);
    expect([pdf.status, pdf.contentType, pdf.header, pdf.eof]).toEqual([200, "application/pdf", "%PDF-", true]);
    expect(pdf.pages).toBe(1);
    expect(pdf.bytes.byteLength).toBeGreaterThan(4000);
    expect(pdf.box![0]).toBeGreaterThan(pdf.box![1]);
    const screenCam = await camera();
    await inPage(page, `dispatchEvent(new Event("beforeprint")), true`);
    const printCam = await camera();
    expect(printCam).not.toEqual(screenCam);
    expect(printCam.zoom).toBeLessThanOrEqual(1);
    await inPage(page, `dispatchEvent(new Event("afterprint")), true`);
    expect(await camera()).toEqual(screenCam);
    await page.emulateMedia({ media: "print" });
    expect(await inPage<string>(page, `getComputedStyle(document.querySelector(".canvas-ui")).display`)).toBe("none");
    await page.emulateMedia({ media: "screen" });
  });
});

journey("the canvas template served as it is, on a plain server", () => {
  const SITE = "https://site.example/";

  test("an empty canvas with a pencil of its own; a box drawn there is the browser's to keep, and a reload shows it", async ({ tab }) => {
    const page = tab.page;
    await servedAsItIs(page, s, SITE);
    await page.goto(`${SITE}canvas/index.html`);
    const UI = `document.querySelector(".canvas-ui")?.shadowRoot`;
    const has = (selector: string) => page.evaluate(`!!${UI}?.querySelector(${JSON.stringify(selector)})`);
    // No Erga on the page: the canvas's own pencil, on for a page that is empty as written, and its tools.
    await expect.poll(() => has('.own [data-do="edit"][aria-pressed="true"]')).toBe(true);
    await expect.poll(() => has(".ed:not([hidden]) .tools")).toBe(true);
    // Erga's look comes from the server's folder erga: the controls' glass, and the canvas's typeface.
    await expect
      .poll(() =>
        page.evaluate(
          `getComputedStyle(${UI}.querySelector(".tools")).backdropFilter + " " + getComputedStyle(document.documentElement).getPropertyValue("--erga-caret").trim()`
        )
      )
      .toBe("blur(7px) saturate(1.8) #3b7cf0");
    await page.keyboard.press("r");
    await dragOn(page, [400, 250], [550, 314], false);
    await expect.poll(() => page.evaluate(() => !!document.querySelector(".box [contenteditable]"))).toBe(true);
    await page.keyboard.type("Plain");
    await page.keyboard.press("Enter");
    const drawn = () => page.evaluate(() => [...document.querySelectorAll(".canvas > .box")].map((b) => `${b.id} ${b.textContent}`));
    await expect.poll(drawn).toEqual(["b1 Plain"]);
    await expect
      .poll(() =>
        page.evaluate(() => [...document.fonts].some((f) => f.family.replace(/["']/g, "") == "Instrument Sans" && f.status == "loaded"))
      )
      .toBe(true);
    await page.reload();
    await expect.poll(drawn).toEqual(["b1 Plain"]);
    // With the pencil off it is a reader's page: no tools.
    await page.evaluate(`${UI}.querySelector('.own [data-do="edit"]').click()`);
    await expect.poll(() => has(".tools")).toBe(false);
  });
});

linkJourney(
  s,
  "canvas",
  '<div class="canvas"></div>',
  (link) => `<div class="canvas"><div class="box" id="b1" style="left:40px;top:40px;width:200px;height:90px"><p>${link}</p></div></div>`,
  ".canvas-ui .erga-handle"
);
