// The Canvas Slides template: a talk of five stops on one canvas, each a sheet of paper on a dotted ground. The camera
// flies from stop to stop and shows them all in the overview; in the editor the strip starts the talk blank, adds a
// stop and changes the order, the selected stop's bar gives it a layout and a tone, copies it, zooms in on a part of
// it and deletes it, a drag moves a stop, or an image of it, the image's bar gives it a shape, an image dropped on
// it takes its place, an agent's edit turns one by its id, which the camera turns to meet, and a stop
// with more text than it holds is split. Each change is in the page's source, and undo takes it
// back, with the talk on the stop that it changed: also on a phone, where a finger that types has the text tools' row
// and the stop to itself, and a reader's finger steps or moves across a stop brought closer. A person who may comment
// selects a stop's text. The same files run as a talk on a plain server,
// with no viewer: there Tidy lays the stops in rows, a skipped stop is no step of a reader's talk, a pill brings
// the stop back after a drag on the ground, and a line that says data-build comes at a step of its own.
//
// T5, budget 8.5 s (tests/e2e/budget.ts). The risk it covers: A talk on a canvas does not move its camera to a stop, or
// leaves it away from one; the strip, the stop's bar, a drag or an agent's edit changes the wrong stop, or the source
// keeps no trace of it; a layout or a tone changes the stop's words, the bar's menus take no keys or stay open over
// another stop, or neither Alt+← nor a finger's button moves a stop; undo does nothing after a drag; a drag on an image
// moves its stop, or moves nothing in the page's own editor on a plain server, its bar lies on it, its corner does not
// size it, or sizes it past the edit's least width, a press off it keeps it selected, or Delete does not take the image
// out; the image's bar gives it no shape, or a shape takes it from its layout's place, an image dropped on an image
// lands beside it, or Zoom in makes no stop in the stop; the talk's keys pressed in the viewer do not reach it; a stop
// with more text than it holds says nothing, to a person or to an agent that asks the page, or a split leaves it too
// full; on a phone, where no text has the caret
// yet, undo of a stop's tone takes the talk to the first stop; there the steps' bar lies under the text tools' row
// while a finger types, a phone on its side leaves the stop less room than the strip, or one finger on a stop that two
// brought closer goes to the next stop; a person who may comment cannot select a stop's text; Start blank leaves more
// than one empty stop, or undo does not bring the example back; the ground's dots leave the canvas, a move has no
// arrowhead, a zoom-in shows the words of the stop around it, or a palette does not colour the paper; Tidy leaves the
// stops where they are, a skipped stop is a step of a reader's talk, on its path or in sight, or the pill does not
// bring the stop back; a build shows before its step, or the editor hides one; the talk does not get Erga's text editor beside its own.
import { selectText } from "../comments/comments";
import { dragTo as dragFiles, onDisk } from "../helpers/drops";
import { editor } from "../helpers/editor";
import { agentClosed, expect, goto, journey, servers, settle, test, type Page } from "../helpers/fixtures";
import { pointerOnPage } from "../helpers/press";
import { idOf, runTool } from "../helpers/tools";
import {
  atStep,
  bar,
  clickAway,
  clickOn,
  editorReady,
  ergaScripts,
  expected,
  exportPdfCheck,
  frameAt,
  inPage,
  near,
  newDoc,
  openTab,
  pageFrame,
  rawKey,
  servedAsItIs,
  sign,
  touch,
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
  /** Where the caret is: its stop's id and its block's tag ("s2 h2"), "" in no stop. */
  caret: string;
};

/**
 * A drag from one point of the tab to another: on a chip of the strip, on a stop off its text, on an image. `framed`:
 * the talk is in Erga's frame, which has the pointer first.
 */
async function dragTo(page: Page, from: { x: number; y: number }, to: { x: number; y: number }, framed = true) {
  if (framed) await pointerOnPage(page, from.x, from.y);
  else await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await page.mouse.up();
}

journey("the Canvas Slides template: a talk of five stops", () => {
  let page: Page, id: string, address: string;
  const TOOLS = `document.querySelector("talk-tools")?.shadowRoot`;
  /** The talk, as the page shows it. */
  const talk = () =>
    inPage<Talk | null>(
      page,
      `(() => { const st = document.querySelector(".stage"), all = [...document.querySelectorAll(".canvas > section.stop")], t = ${TOOLS};
        return { over: st.classList.contains("overview"), hash: location.hash, current: all.findIndex((e) => e.classList.contains("current")),
          boxes: all.map((e) => { const r = e.getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; }),
          chips: [...(t?.querySelectorAll(".chip") ?? [])].map((c) => c.querySelector("span").textContent + (c.getAttribute("aria-current") ? "*" : "")),
          strip: t?.querySelector(".strip")?.getBoundingClientRect().bottom ?? 0, w: innerWidth, h: innerHeight, caret: ((n) => n ? n.closest(".stop").id + " " + n.localName : "")(document.hasFocus() && ((a) => a && (a.nodeType == 1 ? a : a.parentElement))(getSelection().anchorNode)?.closest(".stop > *")) }; })()`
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
        /<section class="stop[^"]*"[^>]*? style="([^"]*)"[^>]*>\s*(?:<p class="kicker">[^<]*<\/p>\s*)?<h[12]>([^<]*)</g
      ),
    ].map((m) => ({ title: m[2], style: m[1] }));
  const titles = async () => (await stops()).map((x) => x.title);
  const EXAMPLE = ["Where the fare goes", "$3.00", "Three parts of a fare", "Maintenance", "Open a third depot"];
  /** Presses one of the strip's controls with the mouse: the page has the keys after it. */
  const press = async (act: string) => {
    const r = await inPage<{ x: number; y: number }>(
      page,
      `(() => { const r = ${TOOLS}.querySelector('[data-act="${act}"]').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`
    );
    await clickAway(page, r.x, r.y);
  };
  /** Opens one of the bar's menus and presses one of its items. */
  const pick = async (menu: string, item: string) => {
    await press(menu);
    const r = await inPage<{ x: number; y: number }>(
      page,
      `(() => { const r = ${TOOLS}.querySelector('.erga-mi[data-id="${item}"]').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`
    );
    await clickAway(page, r.x, r.y);
  };

  test("/new?template=canvas-slides makes a talk; in the editor the strip names its stops; forward flies the camera to stop 2; End and O pressed in the viewer go to the last stop and show all five, and back leaves that for the same stop", async ({
    tab,
  }) => {
    page = tab.page;
    const made = await newDoc(s, "canvas-slides");
    expect(made.status).toBe(302);
    address = made.address;
    id = await idOf(address);
    await openTab(tab, `${made.address}?edit`, { width: 1200, height: 800 }); // the journey's one page load
    await editorReady(page);
    // The page has an editor of its own and asks for Erga's text editor too (ergaEditor.register({ text: true })).
    expect(await ergaScripts(page)).toEqual({ room: true, text: true, inline: 1 });
    await atStep(page, 0, 5);
    await expect.poll(async () => (await talk())?.chips).toEqual(EXAMPLE.map((t, i) => (i ? t : `${t}*`)));
    await expect.poll(() => rests(0)).toBe(true);
    // One flight at its real speed: the camera is on stop 2 when it ends.
    await clickOn(page, ".next");
    await atStep(page, 1, 5);
    await expect.poll(() => rests(1)).toBe(true);
    // (From here with reduced motion, where a short fade stands for each flight.)
    await page.emulateMedia({ reducedMotion: "reduce" });
    // The talk's keys pressed in the viewer go to the page: Shift+Space is back (with the focus on nothing of the
    // viewer's: a button would take the Space); End, with the focus on a button. (The address names a stop by its id.)
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press("Shift+Space");
    await atStep(page, 0, 5);
    await page.getByRole("button", { name: "Full screen" }).focus();
    await rawKey(page, "End");
    await atStep(page, 4, 5);
    await page.keyboard.press("o");
    await expect
      .poll(async () => {
        const t = await talk();
        return !!t?.over && t.hash == "#s5@all" && t.boxes.every(([x, y, w, h]) => x >= 0 && y >= t.strip && x + w <= t.w && y + h <= t.h);
      })
      .toBe(true);
    await expect
      .poll(() =>
        inPage<string>(page, `document.querySelector("erga-steps").shadowRoot.querySelector(".over").getAttribute("aria-pressed")`)
      )
      .toBe("true");
    // Away from its stop, back goes to the stop, not to the one before it.
    await clickOn(page, ".back");
    await expect.poll(() => rests(4)).toBe(true);
    await atStep(page, 4, 5);
  });

  test("Start blank leaves one empty stop with its prompts, and undo brings the example back; the strip adds a stop after this one, on no other stop, its empty title ready to type in; a drag on its chip changes the order in the source and the address keeps the stop's id; the stop's bar gives it a layout by mouse and a tone by keys; ⌘D copies it with its look, and the bar's delete takes the copy away; Alt+← and a finger's ‹ move it; Zoom in makes a stop in it, a quarter as wide, its title ready to type in", async () => {
    /** The strip's Start blank, and what the current stop's empty heading says. */
    const blank = () =>
      inPage<string>(
        page,
        `(${TOOLS}.querySelector('[data-act="blank"]') ? "offered" : "none") + " " + getComputedStyle(document.querySelector(".stop.current > :is(h1, h2)"), "::before").content`
      );
    expect(await blank()).toBe("offered none");
    await press("blank");
    await expect.poll(titles).toEqual([""]);
    await expect.poll(async () => (await talk())?.caret).toBe("s1 h1");
    expect(await blank()).toBe('none "Title"');
    // (The talk's one stop is neither deleted nor skipped.)
    expect(await inPage<string>(page, `[...${TOOLS}.querySelectorAll(".bar [data-act]:disabled")].map((b) => b.dataset.act).join()`)).toBe(
      "skip,delete"
    );
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(titles).toEqual(EXAMPLE);
    await expect.poll(blank).toBe("offered none");
    await inPage(page, "(window.ergaSteps.go(4), true)");
    await expect.poll(() => rests(4)).toBe(true);
    await press("add");
    await expect.poll(titles).toEqual([...EXAMPLE, ""]);
    await atStep(page, 5, 6);
    await expect.poll(() => rests(5)).toBe(true);
    const t = (await talk())!,
      [x, y, w, h] = t.boxes[5];
    expect(t.boxes.slice(0, 5).every(([a, b, c, d]) => a + c <= x || x + w <= a || b + d <= y || y + h <= b)).toBe(true);
    await expect.poll(async () => (await talk())?.caret).toBe("s6 h2");
    await page.keyboard.type("Fresh");
    await expect.poll(titles).toEqual([...EXAMPLE, "Fresh"]);
    await expect.poll(async () => (await talk())?.chips[5]).toBe("Fresh*");
    // A drag on the stop's chip, to the left half of the chip before it, moves the stop one place earlier.
    const chip = (i: number) =>
      inPage<{ x: number; y: number; w: number }>(
        page,
        `(() => { const r = ${TOOLS}.querySelectorAll(".chip")[${i}].getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width }; })()`
      );
    const f = await frameAt(page),
      from = await chip(5),
      to = await chip(4);
    await dragTo(page, { x: f.x + from.x, y: f.y + from.y }, { x: f.x + to.x - to.w / 4, y: f.y + to.y });
    await expect.poll(titles).toEqual([...EXAMPLE.slice(0, 4), "Fresh", EXAMPLE[4]]);
    await atStep(page, 4, 6);
    expect((await talk())!.hash).toBe("#s6");
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(titles).toEqual([...EXAMPLE, "Fresh"]);
    await atStep(page, 5, 6);
    /** A stop's look in the source: its classes and its tone. */
    const look = async (stop: string) => {
      const tag =
        new RegExp(`<section [^>]*id="${stop}"[^>]*>`).exec(await (await fetch(`${s.root}/d/${id}/doc/index.html`)).text())?.[0] ?? "";
      return `${/ class="([^"]*)"/.exec(tag)?.[1]} ${/ data-tone="([^"]*)"/.exec(tag)?.[1] ?? "paper"}`;
    };
    // (A menu is of one stop: it closes when the talk goes to another.)
    await press("layout");
    const menu = () => inPage<boolean>(page, `!${TOOLS}.querySelector(".erga-menu").hidden`);
    await expect.poll(menu).toBe(true);
    await inPage(page, "(window.ergaSteps.go(4), true)");
    await expect.poll(menu).toBe(false);
    await inPage(page, "(window.ergaSteps.go(5), true)");
    await expect.poll(() => rests(5)).toBe(true);
    await pick("layout", "quote");
    await expect.poll(() => look("s6")).toBe("stop quote paper");
    // The bar with keys. The Layout button has them after its menu: → goes to Tone, Enter opens its menu with the keys
    // in it, Escape closes it and gives the keys back to Tone; then Enter, ↓ to Ink and Enter.
    /** The control of the tools that has the keys (" open": with the bar's menu), and the current stop in the page: its look and its place. */
    const keys = () =>
      inPage<string>(
        page,
        `((a, cur) => (a?.dataset.id ?? a?.dataset.act ?? "") + (${TOOLS}.querySelector(".erga-menu").hidden ? "" : " open") + " | " + cur.className + " " + (cur.dataset.tone ?? "paper") + " " + [...cur.parentNode.querySelectorAll(":scope > section.stop")].indexOf(cur))(${TOOLS}.activeElement, document.querySelector(".stop.current"))`
      );
    await expect.poll(keys).toBe("layout | stop quote current paper 5");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Enter");
    await expect.poll(keys).toBe("paper open | stop quote current paper 5");
    await page.keyboard.press("Escape");
    await expect.poll(keys).toBe("tone | stop quote current paper 5");
    await page.keyboard.press("Enter");
    for (const _ of "123") await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect.poll(() => look("s6")).toBe("stop quote ink");
    // With Alt, ← and → move the stop in the talk's order, and the keys stay where they are. (Each key waits for
    // the page to show the edit before it, with the keys back on the bar: Erga puts the caret in the stop first.)
    await expect.poll(keys).toBe("tone | stop quote current ink 5");
    await page.keyboard.press("Alt+ArrowLeft");
    await expect.poll(titles).toEqual([...EXAMPLE.slice(0, 4), "Fresh", EXAMPLE[4]]);
    await expect.poll(keys).toBe("tone | stop quote current ink 4");
    await page.keyboard.press("Alt+ArrowRight");
    await expect.poll(titles).toEqual([...EXAMPLE, "Fresh"]);
    await atStep(page, 5, 6);
    await page.keyboard.press("ControlOrMeta+d");
    await expect.poll(titles).toEqual([...EXAMPLE, "Fresh", "Fresh"]);
    await atStep(page, 6, 7);
    await expect.poll(() => rests(6)).toBe(true);
    expect(await look("s7")).toBe("stop quote ink");
    // (The caret is at the end of the copy's title: a typed word adds to it.)
    await page.keyboard.type("er");
    await expect.poll(titles).toEqual([...EXAMPLE, "Fresh", "Fresher"]);
    await press("delete");
    await expect.poll(titles).toEqual([...EXAMPLE, "Fresh"]);
    await atStep(page, 5, 6);
    // For a finger the strip has ‹ and ›, which it has not for a mouse: ‹ moves the stop one place earlier.
    const shown = () => inPage<boolean>(page, `!!${TOOLS}.querySelector('[data-act="earlier"]').offsetParent`);
    expect(await shown()).toBe(false);
    const cdp = await page.context().newCDPSession(pageFrame(page)!);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
    await expect.poll(shown).toBe(true);
    await press("earlier");
    await expect.poll(titles).toEqual([...EXAMPLE.slice(0, 4), "Fresh", EXAMPLE[4]]);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false });
    await cdp.detach();
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(titles).toEqual([...EXAMPLE, "Fresh"]);
    await atStep(page, 5, 6);
    // Zoom in makes a stop in this one, a quarter as wide, in its lower right corner: the talk goes there, and its
    // empty title takes the keys. Undo takes it away.
    const [zx, zy, zw] = /left: (-?\d+)px; top: (-?\d+)px; width: (\d+)px/
      .exec((await stops())[5].style)!
      .slice(1)
      .map(Number);
    /** A zoom-in on stop 6, in the source: its style. */
    const zoomIn = async (name: string) =>
      new RegExp(`<section class="stop" id="${name}" data-in="s6" style="([^"]*)">`).exec(
        await (await fetch(`${s.root}/d/${id}/doc/index.html`)).text()
      )?.[1];
    await press("zoom");
    await atStep(page, 6, 7);
    await expect
      .poll(() => zoomIn("s7"))
      .toBe(`left: ${Math.round(zx + zw * 0.7)}px; top: ${Math.round(zy + (zw * 0.7 * 9) / 16)}px; width: ${Math.round(zw / 4)}px`);
    await expect.poll(async () => (await talk())!.caret).toBe("s7 h2");
    // A second one lies in the next corner, not on the first, and comes after it.
    await inPage(page, "(window.ergaSteps.go(5), true)");
    await expect.poll(() => rests(5)).toBe(true);
    await press("zoom");
    await atStep(page, 7, 8);
    await expect
      .poll(() => zoomIn("s8"))
      .toBe(`left: ${Math.round(zx + zw * 0.05)}px; top: ${Math.round(zy + (zw * 0.7 * 9) / 16)}px; width: ${Math.round(zw / 4)}px`);
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(async () => (await titles()).length).toBe(7);
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(titles).toEqual([...EXAMPLE, "Fresh"]);
    await atStep(page, 5, 6);
  });

  test("a drag on a stop's frame moves the stop in the source, and undo takes it back; an agent's image in the stop is its own: a press selects it, a drag moves it and not the stop, Delete takes it out, Round makes it a circle, and an image dropped on it takes its place; back then goes to the stop before; an agent turns the stop, and the camera turns to meet it; a stop with more text than it holds shows Split, which makes a new stop of the rest, and Too long where no line can go; the same edit picks a palette", async ({
    tab,
  }) => {
    await expect.poll(() => rests(5)).toBe(true);
    // (Out of the title's text: the page has no caret.)
    await page.keyboard.press("Escape");
    const [x, y, w] = (await talk())!.boxes[5],
      was = (await stops())[5].style,
      f = await frameAt(page),
      // (In the stop, off its text and off its corner.)
      from = { x: f.x + x + w - 40, y: f.y + y + 24 },
      at = (style: string) => [/left: (-?\d+)px/, /top: (-?\d+)px/].map((re) => Number(re.exec(style)![1]));
    await dragTo(page, from, { x: from.x + 60, y: from.y + 40 });
    const k = 960 / w;
    const moved = async () => {
      const now = at((await stops())[5].style);
      return Math.abs(now[0] - at(was)[0] - 60 * k) <= 1 && Math.abs(now[1] - at(was)[1] - 40 * k) <= 1;
    };
    await expect.poll(moved).toBe(true);
    // The stop is where the hand left it on the screen, and the camera with it.
    await expect
      .poll(async () => {
        const [nx, ny] = (await talk())!.boxes[5];
        return Math.abs(nx - x - 60) <= 1 && Math.abs(ny - y - 40) <= 1;
      })
      .toBe(true);
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(async () => (await stops())[5].style).toBe(was);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await expect.poll(moved).toBe(true);
    // An agent puts an image in the stop, over its upper edge. A press on it selects it, and the bar is the image's:
    // under it, where over it there is no room. A drag moves the image a tenth of the stop to the left and down, and
    // the stop stays; a drag on its corner makes it a tenth of the stop wider, where it is; a press on the stop off the
    // image lets it go, and so does Esc; Delete takes it out, and undo brings it back.
    const image = async () =>
      /<img [^>]*style="[^"]*left: ([\d.]+)%; top: (-?[\d.]+)%; width: ([\d.]+)%/
        .exec(await (await fetch(`${s.root}/d/${id}/doc/index.html`)).text())
        ?.slice(1)
        .map(Number) ?? null;
    const file = {
      src: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
      name: "Dot",
      width: 400,
      height: 300,
    };
    expect(
      (
        await runTool(s.root, "call_edit", {
          document: id,
          path: "index.html",
          edit: "add_image",
          input: { stop: "s6", x: 60, y: -12, width: 20, file },
        })
      ).ok
    ).toBe(true);
    const mid = () =>
      inPage<{ x: number; y: number } | null>(
        page,
        `((r) => r?.width ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null)(document.querySelector("#s6 > img")?.getBoundingClientRect())`
      );
    await expect.poll(mid).not.toBeNull();
    const p = (await mid())!,
      size = (await talk())!.boxes[5][2],
      controls = () => inPage<string>(page, `[...${TOOLS}.querySelectorAll(".bar [data-act]")].map((b) => b.dataset.act).join()`);
    await clickAway(page, p.x, p.y);
    await expect.poll(controls).toBe("shape,item-delete");
    expect(
      await inPage<boolean>(
        page,
        `${TOOLS}.querySelector(".bar").getBoundingClientRect().top >= document.querySelector("#s6 > img").getBoundingClientRect().bottom`
      )
    ).toBe(true);
    await dragTo(page, { x: f.x + p.x, y: f.y + p.y }, { x: f.x + p.x - size / 10, y: f.y + p.y + (size * 9) / 160 });
    await expect.poll(async () => near((await image()) ?? [], [50, -2, 20])).toBe(true);
    expect(await moved()).toBe(true);
    const corner = () =>
      inPage<{ x: number; y: number }>(
        page,
        `((r) => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 }))(${TOOLS}.querySelector('.erga-handle[data-handle="se"]').getBoundingClientRect())`
      );
    let c = await corner();
    await dragTo(page, { x: f.x + c.x, y: f.y + c.y }, { x: f.x + c.x + size / 10, y: f.y + c.y + size / 10 });
    await expect.poll(async () => near((await image()) ?? [], [50, -2, 30])).toBe(true);
    // (The corner, dragged in past the image's other side: the image keeps the least width of the edit, 1%.)
    c = await corner();
    await dragTo(page, { x: f.x + c.x, y: f.y + c.y }, { x: f.x + c.x - size / 2, y: f.y + c.y - size / 2 });
    await expect.poll(async () => near((await image()) ?? [], [50, -2, 1])).toBe(true);
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(async () => near((await image()) ?? [], [50, -2, 30])).toBe(true);
    await expect.poll(controls).toBe("shape,item-delete");
    const q = (await mid())!;
    await clickAway(page, q.x, q.y + size / 3);
    await expect.poll(controls).toBe("layout,tone,dup,zoom,skip,delete");
    await clickAway(page, q.x, q.y);
    await expect.poll(controls).toBe("shape,item-delete");
    await page.keyboard.press("Escape");
    await expect.poll(controls).toBe("layout,tone,dup,zoom,skip,delete");
    await clickAway(page, q.x, q.y);
    await expect.poll(controls).toBe("shape,item-delete");
    await page.keyboard.press("Delete");
    await expect.poll(image).toBeNull();
    await expect.poll(controls).toBe("layout,tone,dup,zoom,skip,delete");
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(async () => near((await image()) ?? [], [50, -2, 30])).toBe(true);
    // The image's bar has its shape: Round makes it a circle, where it is. Two images dragged over it would be two
    // more images of the stop; one shows that it takes the image's place, and dropped, it is there, in that place
    // and shape: the page shows the new file, 200 px wide and 150 high, as a circle.
    const shows = () =>
      inPage<string>(
        page,
        `((i) => ((r) => [i.getAttribute("src").slice(0, 11), Math.round((r.width / r.height) * 100), getComputedStyle(i).borderRadius, i.naturalWidth].join(" "))(i.getBoundingClientRect()))(document.querySelector("#s6 > img"))`
      );
    await clickAway(page, q.x, q.y);
    expect(await shows()).toBe("data:image/ 100 6px 1");
    await pick("shape", "round");
    await expect.poll(shows).toBe("data:image/ 100 50% 1");
    // (The menu ticks the image's shape. A second press on its button closes it.)
    await press("shape");
    await expect
      .poll(() => inPage<string>(page, `${TOOLS}.querySelector(".erga-menu:not([hidden]) .erga-mi:has(svg)")?.dataset.id ?? ""`))
      .toBe("round");
    await press("shape");
    const two = await dragFiles(page, q, [onDisk("one.png"), onDisk("two.png")]);
    expect((await sign(page)).at(-1)?.part).toBe("chip 2 imagesin the stop “Fresh”");
    await two.cancel();
    const over = await dragFiles(page, q, [onDisk("spot.png")]);
    const shown = await sign(page),
      box = await inPage<number[]>(
        page,
        `((r) => [r.left, r.top, r.width, r.height])(document.querySelector("#s6 > img").getBoundingClientRect())`
      );
    expect(shown.map((x) => x.part)).toEqual(["into", "ghost", "chip Imagein place of this image"]);
    expect(near(shown[1].box, box!)).toBe(true);
    await over.drop();
    await expect.poll(shows, { timeout: 10_000 }).toBe("images/spot 100 50% 200");
    expect(/<img [^>]*>/.exec(await (await fetch(`${s.root}/d/${id}/doc/index.html`)).text())?.[0]).toMatch(
      /^<img src="images\/spot\.png" width="200" height="150" alt="spot\.png" style=/
    );
    expect(near((await image()) ?? [], [50, -2, 30])).toBe(true);
    expected(tab);
    // The camera is still on the stop that the hand moved: back goes to the stop before it.
    await clickOn(page, ".back");
    await atStep(page, 4, 6);
    expect(
      (await runTool(s.root, "call_edit", { document: id, path: "index.html", edit: "place_stop", input: { stop: "s6", rotate: 10 } })).ok
    ).toBe(true);
    await expect.poll(async () => (await stops())[5].style).toMatch(/; rotate: 10deg$/);
    await inPage(page, "(window.ergaSteps.go(5), true)");
    await expect.poll(() => rests(5)).toBe(true);
    expect((await bar(page)).at).toBe("6 / 6");
    // (A turned stop takes no zoom-in from its bar.)
    await expect
      .poll(() => inPage<string>(page, `[...${TOOLS}.querySelectorAll(".bar [data-act]:disabled")].map((b) => b.dataset.act).join()`))
      .toBe("zoom");
    // An agent writes twelve lines into stop 5: its text is smaller, and still more than it holds. Split makes a stop
    // after it of the lines with no room, under the same heading. The same edit picks the palette "sand": stop 5's
    // paper, which has the tone "accent", takes that palette's accent. And it makes stop 1's one line too long for its
    // stop: that has nothing to split, and its mark only says so.
    const paper = () => inPage<string>(page, `getComputedStyle(document.querySelector("#s5"), "::after").backgroundColor`);
    expect(await paper()).not.toBe("rgb(180, 83, 42)");
    const lines = Array.from({ length: 12 }, (_, i) => `<p>Line ${i + 1}.</p>`).join("");
    expect(
      (
        await runTool(s.root, "edit", {
          document: id,
          path: "index.html",
          edits: [
            { oldText: '<html lang="en">', newText: '<html lang="en" data-palette="sand">' },
            { oldText: "<p>It adds 20¢ to a ride for two years. Then it pays for itself.</p>", newText: lines },
            { oldText: "What one bus ride pays for, and what to fix first.", newText: "word ".repeat(400) },
          ],
        })
      ).ok
    ).toBe(true);
    /** The marks on the stops that hold too much: each one's word, "off" where it does nothing; and stop 4's text size. */
    const marks = () =>
      inPage<string>(
        page,
        `[...${TOOLS}.querySelectorAll(".over")].map((b) => b.textContent + (b.disabled ? " off" : "")).join() + " fit " + document.querySelector("#s5").dataset.fit`
      );
    await expect.poll(marks).toBe("Too long off,Split fit 2");
    expect(await paper()).toBe("rgb(180, 83, 42)");
    // An agent has no eyes on the stops: the page tells it the two that hold too much (its manual's talkOverflow, which
    // it asks by eval_in_page), and for stop 5 the block where split_stop cuts it: the mark's.
    const cut = +(await inPage<string>(page, `${TOOLS}.querySelector(".over[data-from]").dataset.from`));
    expect([cut > 2, await inPage<unknown>(page, "talkOverflow()")]).toEqual([
      true,
      [
        { stop: 1, id: "s1" },
        { stop: 5, id: "s5", from: cut },
      ],
    ]);
    await inPage(page, `(${TOOLS}.querySelector(".over[data-from]").click(), true)`);
    await expect.poll(titles).toEqual([...EXAMPLE, EXAMPLE[4], "Fresh"]);
    await atStep(page, 5, 7);
    await expect.poll(marks).toBe("Too long off fit 2");
    const src = await (await fetch(`${s.root}/d/${id}/doc/index.html`)).text();
    expect(Array.from({ length: 12 }, (_, i) => src.split(`<p>Line ${i + 1}.</p>`).length - 1)).toEqual(Array(12).fill(1));
    // Canvas Slides PDF: locked 16:9 (960 × 540 pt), one page per stop (7 stops).
    const pdf = await exportPdfCheck(s, id);
    expect([pdf.status, pdf.contentType, pdf.header, pdf.eof, pdf.pages]).toEqual([200, "application/pdf", "%PDF-", true, 7]);
    expect(pdf.box!.map(Math.round)).toEqual([960, 540]);
  });

  test("on a phone the text has no caret until a tap on it: undo of a stop's tone leaves the talk on that stop; while a finger types the steps' bar is out of the text tools' way, and on the phone's side the strip gives the stop its room; a reader's finger steps, and moves across a stop that two fingers brought closer; a person who may comment selects a stop's text", async () => {
    const desk = page,
      phone = await page
        .context()
        .browser()!
        .newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    try {
      page = await phone.newPage();
      await agentClosed(page);
      // (The talk opens at stop 3: Erga's caret is in stop 1, unseen.)
      await goto(page, `${address}?edit#s3`);
      await editorReady(page);
      await expect.poll(async () => (await rests(2)) && (await talk())!.chips.length).toBe(7);
      const tone = () => inPage<string>(page, `document.querySelector("#s3").dataset.tone ?? ""`);
      await pick("tone", "ink");
      await expect.poll(tone).toBe("ink");
      await page.keyboard.press("ControlOrMeta+z");
      await expect.poll(tone).toBe("");
      await settle(page);
      // (And the caret is in that stop's text: the next key types where the camera is.)
      expect(((t) => [t.current, t.caret])((await talk())!)).toEqual([2, "s3 h2"]);

      // A tap on the stop's title: Erga's row of text tools has the window's lower edge. The steps' bar is out of
      // its way (a tap meant for Overview hit Undo there), and the stop rests over the row, under the strip.
      const lay = () =>
        inPage<{ row: number; steps: boolean; strip: boolean; stop: number[] }>(
          page,
          `(() => { const d = document.querySelector("erga-controls")?.shadowRoot.querySelector("#dock"), r = document.querySelector("#s3").getBoundingClientRect(), shown = (e) => !!e.getClientRects().length;
            return { row: d && shown(d) ? d.getBoundingClientRect().top : 0, steps: shown(document.querySelector("erga-steps").shadowRoot.querySelector(".bar")), strip: shown(${TOOLS}.querySelector(".strip")), stop: [r.top, r.bottom, r.height].map(Math.round) }; })()`
        );
      const f = await frameAt(page),
        title = (await talk())!.boxes[2];
      await page.touchscreen.tap(f.x + title[0] + title[2] / 2, f.y + title[1] + title[3] * 0.2);
      await expect.poll(async () => ((l) => l.row > 0 && !l.steps && l.strip && l.stop[1] < l.row)(await lay())).toBe(true);
      // The phone on its side: with little room over the row, the strip and the stop's bar give theirs to the stop
      // (it was 138 px high).
      await page.setViewportSize({ width: 844, height: 390 });
      await expect
        .poll(async () => ((l) => l.row > 0 && !l.steps && !l.strip && l.stop[2] > 200 && l.stop[1] < l.row)(await lay()))
        .toBe(true);
      // The row's own button hides the keyboard: the row goes, and the strip and the steps' bar are back.
      const done = await inPage<{ x: number; y: number }>(
        page,
        `(() => { const r = document.querySelector("erga-controls").shadowRoot.querySelector('#dock [data-act="done"]').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`
      );
      await page.touchscreen.tap(f.x + done.x, f.y + done.y);
      await expect.poll(async () => ((l) => !l.row && l.steps && l.strip)(await lay())).toBe(true);

      // The pencil off, the phone upright again: a reader's page. One finger across the stop goes to the next one.
      // Two fingers bring that one closer; one finger then moves across it, and the talk stays on it (it went on).
      await page.setViewportSize({ width: 390, height: 844 });
      await page.locator(".erga-edit-button").click();
      await expect
        .poll(
          async () => !(await inPage<boolean>(page, `document.querySelector(".stage").classList.contains("editing")`)) && (await rests(2))
        )
        .toBe(true);
      const g = await frameAt(page),
        mid = ((b) => ({ x: g.x + b[0] + b[2] / 2, y: g.y + b[1] + b[3] / 2 }))((await talk())!.boxes[2]);
      const swipe = () => touch(page, [{ x: mid.x + 60, y: mid.y }], -140);
      await swipe();
      await expect.poll(() => rests(3)).toBe(true);
      await touch(
        page,
        [
          { x: mid.x - 30, y: mid.y },
          { x: mid.x + 30, y: mid.y },
        ],
        -90
      );
      await expect.poll(async () => (await talk())!.boxes[3][2]).toBeGreaterThan(1000);
      const before = (await talk())!.boxes[3][0];
      await swipe();
      await expect.poll(async () => ((t) => [t.current, Math.round(t.boxes[3][0] - before)])((await talk())!)).toEqual([3, -140]);
    } finally {
      page = desk;
      await phone.close();
    }

    // A person who may comment and not edit: a drag of the mouse over a word of a stop selects it, and Erga offers
    // Comment there (the talk let no reader select its text). (A page of its own: the talk's image has no file here.)
    const ada = `ada${Date.now().toString(36)}`;
    expect((await runTool(s.root, "share_document", { document: id, login: ada, role: "commenter" })).ok).toBe(true);
    page = await desk.context().newPage();
    try {
      await agentClosed(page);
      await goto(page, `${address}?user=${ada}`);
      await expect.poll(() => page.evaluate(() => document.body.classList.contains("erga-commenting"))).toBe(true);
      await expect.poll(() => rests(0)).toBe(true);
      await selectText(editor(page, { address, dir: "", file: "" }), "#s1 h1", 0, 5);
      await expect
        .poll(() =>
          inPage<unknown[]>(
            page,
            `[String(getSelection()), document.querySelector("erga-comments").shadowRoot.querySelector("#cbtn").hidden]`
          )
        )
        .toEqual(["Where", false]);
      // (The drag was the selection's alone: the camera stayed on the stop.)
      expect(await rests(0)).toBe(true);
    } finally {
      await page.close();
      page = desk;
    }
  });
});

test("served as it is, with no viewer: the bar shows the stops; → goes to the next one, and the ground's dots keep to the canvas; a build has a step of its own; an arrowed line joins each stop to the next; O shows them all, the bar's overview button leaves that; an address with a stop's id goes to it, and the stop that holds a zoom-in clears its words; in the page's own editor a drag on the canvas's image moves it, a shape leaves an image where its layout puts it, Tidy rows the stops, a skipped stop is no step", async ({
  tab,
}) => {
  const page = tab.page,
    SITE = "https://site.example/";
  // (The talk as an agent could write it: with an image on its canvas, over a corner of the first stop.)
  const image = `<img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==" alt="" style="position: absolute; left: 20px; top: 20px; width: 96px; height: auto">`;
  // (And stop 3 has the layout Split, with an image where the layout puts it: with no place of its own. The last
  // lines of stops 1 and 5 are builds.)
  await servedAsItIs(page, s, SITE, (html) =>
    html
      .replace(/<p>(?=What one|It adds)/g, "<p data-build>")
      .replace("  </div>\n</main>", `    ${image}\n  </div>\n</main>`)
      .replace('<section class="stop" id="s3"', '<section class="stop split" id="s3"')
      .replace(
        '    </section>\n    <section class="stop" id="s4"',
        `      ${image.replace(/ style="[^"]*"/, "")}\n    </section>\n    <section class="stop" id="s4"`
      )
  );
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(`${SITE}canvas-slides/index.html`);
  const talk = () =>
    page.evaluate(() => ({
      at: document.querySelector("erga-steps")?.shadowRoot?.querySelector(".at")?.textContent ?? "",
      current: [...document.querySelectorAll(".stop")].findIndex((f) => f.classList.contains("current")),
      over: !!document.querySelector(".stage")?.classList.contains("overview"),
      hash: location.hash,
    }));
  /** Whether the build of stop 1, and that of stop 5, shows (v or h), and its class. */
  const built = () =>
    page.evaluate(() =>
      [...document.querySelectorAll("[data-build]")].map((b) => getComputedStyle(b).visibility[0] + (b.getAttribute("class") ?? "-")).join()
    );
  const step = async (key: string, at: string, hash: string, shows: string) => {
    await (key == "ArrowRight" ? rawKey(page, key) : page.keyboard.press(key));
    await expect.poll(async () => [await talk(), await built()]).toEqual([{ at, current: 0, over: false, hash }, shows]);
  };
  // A build is a step: the bar counts 1.1 and 1.2 of the 5 stops, and the address names it. Space shows the build,
  // Page Up hides it and leaves no class, and the bar's → shows it again.
  await step("Home", "1.1 / 5", "#s1", "h-,h-");
  await step(" ", "1.2 / 5", "#s1.2", "vbuilt,h-");
  await step("PageUp", "1.1 / 5", "#s1", "h-,h-");
  await step("ArrowRight", "1.2 / 5", "#s1.2", "vbuilt,h-");
  // (The list's picture of step 1.1 has no build in it: step 1.2's is another.)
  const drawn = (i: number): Promise<string> => page.evaluate(`ergaSteps.image(${i}, { width: 320, height: 180 }).toDataURL()`);
  const whole = await drawn(1);
  expect(await drawn(0)).not.toBe(whole);
  // (An agent's question, which stops hold too much text, has its answer with no editor on the page: none here.)
  expect(await page.evaluate(() => (window as unknown as { talkOverflow(): Promise<unknown[]> }).talkOverflow())).toEqual([]);
  await rawKey(page, "ArrowRight");
  await expect.poll(talk).toEqual({ at: "2 / 5", current: 1, over: false, hash: "#s2" });
  /** How far apart the ground's dots are on the canvas, and how far stop 1's corner (the canvas's 0, 0) is from one, in px of the canvas. */
  const ground = () =>
    page.evaluate(() => {
      const stage = document.querySelector<HTMLElement>(".stage")!,
        g = (n: string) => Number.parseFloat(getComputedStyle(stage).getPropertyValue(`--ground-${n}`)),
        r = document.querySelector("#s1")!.getBoundingClientRect(),
        zoom = r.width / 960,
        off = (at: number, start: number) => Math.round(((((at - start) % g("step")) + g("step")) % g("step")) / zoom) % 40;
      return [Math.round(g("step") / zoom), off(r.left, g("x") - stage.clientWidth / 2), off(r.top, g("y") - stage.clientHeight / 2)];
    });
  // (The camera is at stop 2 first: at stop 1 the dots are right wherever they start.)
  await expect.poll(() => page.evaluate(() => document.elementFromPoint(innerWidth / 2, innerHeight / 2)?.closest(".stop")?.id)).toBe("s2");
  await expect.poll(ground).toEqual([40, 0, 0]);
  // One line for each move, but the move into the zoom-in, which is inside its stop: each ends in the page's arrowhead.
  expect(
    await page.evaluate(() =>
      [...document.querySelectorAll(".path > path")].map((p) => getComputedStyle(p).markerEnd.replace(/^.*#|["')]+$/g, ""))
    )
  ).toEqual(["path-end", "path-end", "path-end"]);
  await page.keyboard.press("o");
  await expect.poll(talk).toEqual({ at: "2 / 5", current: 1, over: true, hash: "#s2@all" });
  // (The overview shows every build.)
  expect(await built()).toBe("vbuilt,v-");
  await expect.poll(ground).toEqual([40, 0, 0]);
  await page.evaluate(() => document.querySelector("erga-steps")!.shadowRoot!.querySelector<HTMLElement>(".over")!.click());
  await expect.poll(talk).toEqual({ at: "2 / 5", current: 1, over: false, hash: "#s2" });
  // An address that names a stop by its id goes to it. Stop 4 is a zoom-in of stop 3, whose words then give way.
  await page.evaluate(() => void (location.hash = "#s4"));
  await expect.poll(talk).toEqual({ at: "4 / 5", current: 3, over: false, hash: "#s4" });
  expect(
    await page.evaluate(() =>
      [...document.querySelectorAll(".stop.host")].map((e) => `${e.id} ${getComputedStyle(e.querySelector("h2")!).opacity}`)
    )
  ).toEqual(["s3 0"]);
  // The page's own editor (?edit), with no Erga: a drag on the canvas's image moves it a tenth of the stop's width to
  // the right, 96 px of the canvas, by the talk's own edit made on the page.
  await page.goto(`${SITE}canvas-slides/index.html?edit#s1`);
  const pic = () =>
    page.evaluate(() => {
      const img = document.querySelector<HTMLElement>(".canvas > img")!,
        r = img.getBoundingClientRect(),
        on = !!document.querySelector("talk-tools")?.shadowRoot?.querySelector(".strip:not([hidden])");
      return {
        x: r.left + r.width / 2,
        y: r.top + r.height / 2,
        left: Number.parseFloat(img.style.left),
        on,
      };
    });
  await expect.poll(async () => (await pic()).on).toBe(true);
  await expect.poll(() => page.evaluate(() => document.querySelector("#s1")!.getBoundingClientRect().width > innerWidth / 2)).toBe(true);
  const from = await pic(),
    wide = await page.evaluate(() => document.querySelector("#s1")!.getBoundingClientRect().width);
  await dragTo(page, from, { x: from.x + wide / 10, y: from.y }, false);
  await expect.poll(async () => Math.abs((await pic()).left - 116) <= 1).toBe(true);
  // Tidy lays the stops in rows of two, where the talk is, and the zoom-in goes with its stop. Then the bar's eye
  // skips stop 3: it and its zoom-in are pale, their chips too, and the path goes from stop 2 to stop 5. The eye again
  // takes that back, and stop 2 is skipped in its place.
  const press = (control: string) =>
    page.evaluate((c) => document.querySelector("talk-tools")!.shadowRoot!.querySelector<HTMLElement>(c)!.click(), control);
  const places = () =>
    page.evaluate(() => [...document.querySelectorAll<HTMLElement>(".stop")].map((e) => `${e.style.left} ${e.style.top}`).join());
  await page.keyboard.press("Escape");
  await press('[data-act="tidy"]');
  await expect.poll(places).toBe("0px -300px,1200px -300px,0px 480px,680px 770px,1200px 480px");
  const out = () =>
    page.evaluate(() => ({
      stops: [...document.querySelectorAll(".stop.out")].map(
        (e) => `${e.id} ${e.className.includes("skip")} ${getComputedStyle(e).opacity}`
      ),
      chips: [...document.querySelector("talk-tools")!.shadowRoot!.querySelectorAll(".chip.out b")].map((b) => b.textContent).join(),
      lines: document.querySelectorAll(".path > path").length,
    }));
  const skip = async (id: string) => {
    await page.evaluate((to) => void (location.hash = to), `#${id}`);
    await expect.poll(() => page.evaluate(() => document.querySelector(".stop.current")?.id)).toBe(id);
    await press('.bar [data-act="skip"]');
  };
  await skip("s3");
  // (The editor shows every build and marks none; its steps are the stops, and stop 1's picture has its build.)
  expect([await page.evaluate("ergaSteps.count()"), await built(), await drawn(0)]).toEqual([5, "v-,v-", whole]);
  await expect.poll(out).toEqual({ stops: ["s3 true 0.4", "s4 false 0.4"], chips: "3,4", lines: 2 });
  await press('.bar [data-act="skip"]');
  await expect.poll(out).toEqual({ stops: [], chips: "", lines: 3 });
  // Stop 3's image is where its layout puts it, as high as wide. Wide from the image's bar makes it 16 to 9, and it
  // stays there: the source has the shape, and no place.
  const laid = () =>
    page.evaluate(() => {
      const i = document.querySelector<HTMLElement>("#s3 > img")!,
        r = i.getBoundingClientRect(),
        of = document.querySelector("#s3")!.getBoundingClientRect();
      return `${Math.round(((r.left - of.left) / of.width) * 100)} ${Math.round((r.width / of.width) * 100)} ${Math.round((r.height / r.width) * 100)} ${i.getAttribute("style")}`;
    });
  expect(await laid()).toBe("54 38 100 null");
  const corner = await page.evaluate(() =>
    ((r) => ({ x: r.left + 8, y: r.top + 8 }))(document.querySelector("#s3 > img")!.getBoundingClientRect())
  );
  await dragTo(page, corner, corner, false);
  await press('.bar [data-act="shape"]');
  await press('.erga-mi[data-id="wide"]');
  await expect.poll(laid).toBe("54 38 56 aspect-ratio: 16 / 9; object-fit: cover");
  await skip("s2");
  await expect.poll(out).toEqual({ stops: ["s2 true 0.4"], chips: "2", lines: 2 });
  // With the editor left, the talk has four steps, and stop 2 does not show: the talk is at the next one, Page Up
  // goes back over stop 2, and → twice comes to the third step. A drag on the ground takes the camera away; the pill
  // names the step and brings it back.
  await press('[data-act="done"]');
  await expect.poll(talk).toEqual({ at: "2 / 4", current: 2, over: false, hash: "#s3" });
  expect(
    await page.evaluate(() => [...document.querySelectorAll(".stop")].filter((e) => !e.getClientRects().length).map((e) => e.id))
  ).toEqual(["s2"]);
  // (Back to a stop is to all of it: its last step.)
  await page.keyboard.press("PageUp");
  await expect.poll(talk).toEqual({ at: "1.2 / 4", current: 0, over: false, hash: "#s1.2" });
  await rawKey(page, "ArrowRight");
  await expect.poll(talk).toEqual({ at: "2 / 4", current: 2, over: false, hash: "#s3" });
  await rawKey(page, "ArrowRight");
  await expect.poll(talk).toEqual({ at: "3 / 4", current: 3, over: false, hash: "#s4" });
  const pill = () =>
    page.evaluate(() =>
      ((b) => (b.hidden ? "" : b.shadowRoot!.querySelector("button")!.textContent))(document.querySelector<HTMLElement>("talk-back")!)
    );
  expect(await pill()).toBe("");
  await dragTo(page, { x: 40, y: 300 }, { x: 160, y: 380 }, false);
  await expect.poll(pill).toBe("Back to stop 3");
  await page.evaluate(() => document.querySelector("talk-back")!.shadowRoot!.querySelector("button")!.click());
  await expect.poll(async () => `${await pill()} ${(await talk()).hash}`).toBe(" #s4");
  // An address opens at the step that it names: stop 5 with its build, and then without it.
  for (const [hash, shows] of [
    ["#s5.2", "vbuilt,vbuilt"],
    ["#s5", "vbuilt,h-"],
  ]) {
    await page.evaluate((to) => void (location.hash = to), hash);
    await expect.poll(async () => `${(await talk()).hash} ${await built()}`).toBe(`${hash} ${shows}`);
  }
});
