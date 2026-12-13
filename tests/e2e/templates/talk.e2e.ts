// The Canvas Slides template: a talk of four stops on one canvas. The camera flies from stop to stop and shows them
// all in the overview; in the editor the strip adds a stop and changes the order, a drag moves a stop, and an agent's
// edit turns one, which the camera turns to meet. Each change is in the page's source, and undo takes it back. The
// same files run as a talk on a plain server, with no viewer.
import { expect, journey, servers, test, type Page } from "../helpers/fixtures";
import { pointerOnPage } from "../helpers/press";
import { idOf, runTool } from "../helpers/tools";
import {
  atStep,
  bar,
  clickOn,
  editorReady,
  ergaScripts,
  exportPdfCheck,
  frameAt,
  inPage,
  newDoc,
  openTab,
  rawKey,
  servedAsItIs,
} from "./templates";

const s = await servers.main();

type Talk = {
  over: boolean;
  hash: string;
  current: number;
  /** Each stop's box in the page's window. */
  boxes: number[][];
  /** The strip's chips: each stop's title, with a * on the current one. */
  chips: string[];
  /** The strip's lower edge, and the window's size. */
  strip: number;
  w: number;
  h: number;
  selected: string;
};

journey("the Canvas Slides template: a talk of four stops", () => {
  let page: Page, id: string;
  const TOOLS = `document.querySelector("talk-tools")?.shadowRoot`;
  /** The talk, as the page shows it. */
  const talk = () =>
    inPage<Talk | null>(
      page,
      `(() => { const st = document.querySelector(".stage"), all = [...document.querySelectorAll(".canvas > section.stop")], t = ${TOOLS};
        return { over: st.classList.contains("overview"), hash: location.hash, current: all.findIndex((e) => e.classList.contains("current")),
          boxes: all.map((e) => { const r = e.getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; }),
          chips: [...(t?.querySelectorAll(".chip") ?? [])].map((c) => c.querySelector("span").textContent + (c.getAttribute("aria-current") ? "*" : "")),
          strip: t?.querySelector(".strip")?.getBoundingClientRect().bottom ?? 0, w: innerWidth, h: innerHeight, selected: String(getSelection()) }; })()`
    );
  /** The camera rests on stop i: the stop is the current one, whole in the window under the strip, in the middle, large and level. */
  async function rests(i: number) {
    const t = await talk();
    if (!t?.boxes[i]) return false;
    const [x, y, w, h] = t.boxes[i];
    return (
      t.current == i &&
      !t.over &&
      Math.abs(x + w / 2 - t.w / 2) <= 2 &&
      y >= t.strip &&
      y + h <= t.h &&
      w > t.w / 2 &&
      Math.abs(w / h - 16 / 9) < 0.01
    );
  }
  /** The page's source, as the server has it: its stops' titles and styles, in order. */
  const stops = async () =>
    [
      ...(await (await fetch(`${s.root}/d/${id}/doc/index.html`)).text()).matchAll(
        /<section class="stop" style="([^"]*)">\s*<h[12]>([^<]*)</g
      ),
    ].map((m) => ({ title: m[2], style: m[1] }));
  const titles = async () => (await stops()).map((x) => x.title);
  /** Presses one of the strip's controls. */
  const press = (act: string) => inPage(page, `(${TOOLS}.querySelector('[data-act="${act}"]').click(), true)`);

  test("/new?template=canvas-slides makes a talk; in the editor the strip names its stops; forward flies the camera to stop 2; the overview shows all four, and back leaves it for the same stop", async ({
    tab,
  }) => {
    page = tab.page;
    const made = await newDoc(s, "canvas-slides");
    expect(made.status).toBe(302);
    id = await idOf(made.address);
    await openTab(tab, `${made.address}?edit`, { width: 1200, height: 800 }); // the journey's one page load
    await editorReady(page);
    // The page has an editor of its own and asks for Erga's text editor too (ergaEditor.register({ text: true })).
    expect(await ergaScripts(page)).toEqual({ room: true, text: true, inline: 1 });
    await atStep(page, 0, 4);
    await expect.poll(async () => (await talk())?.chips).toEqual(["Your big idea*", "First point", "A closer look", "Where it leads"]);
    await expect.poll(() => rests(0)).toBe(true);
    // One flight at its real speed: the camera is on stop 2 when it ends.
    await clickOn(page, ".next");
    await atStep(page, 1, 4);
    await expect.poll(() => rests(1)).toBe(true);
    // (From here with reduced motion, where a short fade stands for each flight.)
    await page.emulateMedia({ reducedMotion: "reduce" });
    await clickOn(page, ".over");
    await expect
      .poll(async () => {
        const t = await talk();
        return !!t?.over && t.hash == "#2@all" && t.boxes.every(([x, y, w, h]) => x >= 0 && y >= t.strip && x + w <= t.w && y + h <= t.h);
      })
      .toBe(true);
    expect(
      await inPage<string>(page, `document.querySelector("erga-steps").shadowRoot.querySelector(".over").getAttribute("aria-pressed")`)
    ).toBe("true");
    // Away from its stop, back goes to the stop, not to the one before it.
    await clickOn(page, ".back");
    await expect.poll(() => rests(1)).toBe(true);
    await atStep(page, 1, 4);
  });

  test("the strip adds a stop after this one, its title selected to type over; Move later changes the order in the source, and undo takes that back", async () => {
    await press("add");
    await expect.poll(titles).toEqual(["Your big idea", "First point", "New stop", "A closer look", "Where it leads"]);
    await atStep(page, 2, 5);
    await expect.poll(() => rests(2)).toBe(true);
    await expect.poll(async () => (await talk())?.selected).toBe("New stop");
    await page.keyboard.type("Fresh");
    await expect.poll(titles).toEqual(["Your big idea", "First point", "Fresh", "A closer look", "Where it leads"]);
    await expect.poll(async () => (await talk())?.chips[2]).toBe("Fresh*");
    await press("later");
    await expect.poll(titles).toEqual(["Your big idea", "First point", "A closer look", "Fresh", "Where it leads"]);
    await atStep(page, 3, 5);
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(titles).toEqual(["Your big idea", "First point", "Fresh", "A closer look", "Where it leads"]);
    await atStep(page, 2, 5);
  });

  test("a drag on a stop's frame moves the stop in the source; an agent turns it with place_stop, and the camera turns to meet it", async () => {
    await expect.poll(() => rests(2)).toBe(true);
    const [x, y, w] = (await talk())!.boxes[2],
      was = (await stops())[2].style,
      f = await frameAt(page),
      // (In the stop, off its text and off its corner.)
      from = { x: f.x + x + w - 40, y: f.y + y + 24 },
      at = (style: string) => [/left: (-?\d+)px/, /top: (-?\d+)px/].map((re) => Number(re.exec(style)![1]));
    await pointerOnPage(page, from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x + 60, from.y + 40, { steps: 4 });
    await page.mouse.up();
    const k = 960 / w;
    await expect
      .poll(async () => {
        const now = at((await stops())[2].style);
        return Math.abs(now[0] - at(was)[0] - 60 * k) <= 1 && Math.abs(now[1] - at(was)[1] - 40 * k) <= 1;
      })
      .toBe(true);
    // The stop is where the hand left it on the screen, and the camera with it.
    await expect.poll(async () => (await talk())!.boxes[2].slice(0, 2).map(Math.round)).toEqual([Math.round(x + 60), Math.round(y + 40)]);
    expect(
      (await runTool(s.root, "call_edit", { document: id, path: "index.html", edit: "place_stop", input: { stop: 3, rotate: 10 } })).ok
    ).toBe(true);
    await expect.poll(async () => (await stops())[2].style).toMatch(/; rotate: 10deg$/);
    await inPage(page, "(window.ergaSteps.go(2), true)");
    await expect.poll(() => rests(2)).toBe(true);
    expect((await bar(page)).at).toBe("3 / 5");
    // Canvas Slides PDF: locked 16:9 (960 × 540 pt), one page per stop (5 stops).
    const pdf = await exportPdfCheck(s, id);
    expect([pdf.status, pdf.contentType, pdf.header, pdf.eof, pdf.pages]).toEqual([200, "application/pdf", "%PDF-", true, 5]);
    expect(pdf.box!.map(Math.round)).toEqual([960, 540]);
  });
});

test("served as it is, with no viewer: the bar shows the stops; → goes to the next one; O shows them all, and the bar's overview button leaves that", async ({
  tab,
}) => {
  const page = tab.page,
    SITE = "https://site.example/";
  await servedAsItIs(page, s, SITE);
  await page.goto(`${SITE}canvas-slides/index.html`);
  const talk = () =>
    page.evaluate(() => ({
      at: document.querySelector("erga-steps")?.shadowRoot?.querySelector(".at")?.textContent ?? "",
      current: [...document.querySelectorAll(".stop")].findIndex((f) => f.classList.contains("current")),
      over: !!document.querySelector(".stage")?.classList.contains("overview"),
      hash: location.hash,
    }));
  await expect.poll(talk).toEqual({ at: "1 / 4", current: 0, over: false, hash: "#1" });
  await rawKey(page, "ArrowRight");
  await expect.poll(talk).toEqual({ at: "2 / 4", current: 1, over: false, hash: "#2" });
  await page.keyboard.press("o");
  await expect.poll(talk).toEqual({ at: "2 / 4", current: 1, over: true, hash: "#2@all" });
  await page.evaluate(() => document.querySelector("erga-steps")!.shadowRoot!.querySelector<HTMLElement>(".over")!.click());
  await expect.poll(talk).toEqual({ at: "2 / 4", current: 1, over: false, hash: "#2" });
});
