// The Canvas Slides template: a talk of five stops on one canvas, each a sheet of paper on a dotted ground. The camera
// flies from stop to stop and shows them all in the overview; in the editor the strip starts the talk blank, adds a
// stop and changes the order, the selected stop's bar copies it, zooms in on a part of
// it and deletes it, an agent's edit gives it a layout and a tone, and an image a shape (no control does), a drag moves a stop, or an image of it, an image dropped on
// it takes its place, an agent's edit turns one by its id, which the camera turns to meet, and a stop
// with more text than it holds is split. Each change is in the page's source, and undo takes it
// back, with the talk on the stop that it changed. On a phone a finger that types has the text tools' row
// and the stop to itself, and a reader's finger steps or moves across a stop brought closer. A person who may comment
// selects a stop's text. (The same files on a plain server, with no viewer: talk-plain.e2e.ts.)
//
// T5, budget 7 s (tests/e2e/budget.ts). The risk it covers: A talk on a canvas does not move its camera to a stop, or
// leaves it away from one; the strip, the stop's bar, a drag or an agent's edit changes the wrong stop, or the source
// keeps no trace of it; the editor still has a control for a stop's look, for rows or to skip a stop, an agent's layout or tone does
// not show, or neither Alt+← nor a finger's button moves a stop; undo does nothing after a drag; a drag on an image
// moves its stop, its bar lies on it, its corner does not
// size it, or sizes it past the edit's least width, a press off it keeps it selected, or Delete does not take the image
// out; an agent's shape does not show, an image dropped on an image lands beside it, or Zoom in makes no stop in the stop; the talk's keys pressed in the viewer do not reach it; a stop
// with more text than it holds says nothing, to a person or to an agent that asks the page, or a split leaves it too
// full; on a phone, where no text has the caret yet, undo of a stop's move takes the talk to the first stop; there
// the steps' bar lies under the text tools' row
// while a finger types, a phone on its side leaves the stop less room than the strip, or one finger on a stop that two
// brought closer goes to the next stop, a tap at the page's edge does not step, or a phone with no full screen
// cannot put the talk over Erga's bars, or a talk that loads again as a plain page stays over them; a person who may
// comment cannot select a stop's text; Start blank leaves more
// than one empty stop, or undo does not bring the example back; a palette does not colour the paper; the talk does
// not get Erga's text editor beside its own.
import { selectText } from "../comments/comments";
import { dragTo as dragFiles, onDisk } from "../helpers/drops";
import { editor } from "../helpers/editor";
import { agentClosed, expect, goto, journey, servers, settle, test, type Page } from "../helpers/fixtures";
import { pressOn } from "../helpers/press";
import { idOf, runTool } from "../helpers/tools";
import {
  atStep,
  bar,
  clickAway,
  clickOn,
  controlShown,
  dragTo,
  editorReady,
  ergaScripts,
  expected,
  exportPdfCheck,
  fills,
  frameAt,
  inPage,
  near,
  newDoc,
  openTab,
  pageFrame,
  rawKey,
  sign,
  touch,
  wheelOnTools,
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
  /** One of the talk's edits, as an agent makes it: a look has no control in the editor. */
  const asAgent = async (edit: string, input: object) =>
    expect((await runTool(s.root, "call_edit", { document: id, path: "index.html", edit, input })).ok).toBe(true);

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
    await expect.poll(() => inPage(page, `document.querySelector(".canvas").style.willChange`)).toBe("");
    // The list above the presentation bar keeps its own scroll.
    await clickOn(page, ".toggle");
    const list = page.frameLocator("#frame").locator("erga-steps ol");
    await list.hover();
    const top = () => list.evaluate((el) => el.scrollTop);
    const start = await top();
    await page.mouse.wheel(0, start ? -50 : 50);
    await expect.poll(top).not.toBe(start);
    await clickOn(page, ".toggle");
    await wheelOnTools(page, "talk-tools .bar button");
    // (The page's style has the flight's time: the path's line and the stop's words move with it.)
    expect(await inPage<string>(page, `document.querySelector(".stage").style.getPropertyValue("--flight")`)).toMatch(/^\d+ms$/);
    // (From here with reduced motion, where a short fade stands for each flight.)
    await page.emulateMedia({ reducedMotion: "reduce" });
    // Even with the camera back in place, the hand left it there. Back first returns to the same stop.
    await clickOn(page, ".back");
    await atStep(page, 1, 5);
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

  test("Start blank leaves one empty stop with its prompts, and undo brings the example back; the strip adds a stop after this one, on no other stop, its empty title ready to type in; a drag on its chip changes the order in the source and the address keeps the stop's id; no control gives a look, rows or a skip: an agent's edit does; ⌘D copies it with its look, and the bar's delete takes the copy away; Alt+← and a finger's ‹ move it; Zoom in makes a stop in it, a quarter as wide, its title ready to type in", async () => {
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
    // (The talk's one stop is not deleted.)
    expect(await inPage<string>(page, `[...${TOOLS}.querySelectorAll(".bar [data-act]:disabled")].map((b) => b.dataset.act).join()`)).toBe(
      "delete"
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
    // The strip and the stop's bar have no control for a look, for rows or to skip a stop: an agent's edit gives
    // the stop its layout and its tone, and the page shows them.
    expect(
      await inPage<string>(page, `[...${TOOLS}.querySelectorAll(".strip [data-act], .bar [data-act]")].map((b) => b.dataset.act).join()`)
    ).toBe("earlier,later,add,dup,zoom,delete");
    await asAgent("style_stop", { stop: "s6", layout: "quote", tone: "ink" });
    await expect.poll(() => look("s6")).toBe("stop quote ink");
    /** The control of the tools that has the keys, and the current stop in the page: its look and its place. */
    const keys = () =>
      inPage<string>(
        page,
        `((a, cur) => (a?.getAttribute("aria-current") ? "chip" : (a?.dataset.act ?? "")) + " | " + cur.className + " " + (cur.dataset.tone ?? "paper") + " " + [...cur.parentNode.querySelectorAll(":scope > section.stop")].indexOf(cur))(${TOOLS}.activeElement, document.querySelector(".stop.current"))`
      );
    // With Alt, ← and → move the stop in the talk's order, and the keys stay on its chip. (Each key waits for
    // the page to show the edit before it, with the keys back on the chip: Erga puts the caret in the stop first.)
    await inPage(page, `(${TOOLS}.querySelector('.chip[aria-current="true"]').focus(), true)`);
    await expect.poll(keys).toBe("chip | stop quote current ink 5");
    await page.keyboard.press("Alt+ArrowLeft");
    await expect.poll(titles).toEqual([...EXAMPLE.slice(0, 4), "Fresh", EXAMPLE[4]]);
    await expect.poll(keys).toBe("chip | stop quote current ink 4");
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
    // (The stop's bar goes with the stop: the camera is on it before the press. A press before the camera's cut and
    // a click after it missed the button, on a busy machine.)
    await expect.poll(() => rests(5)).toBe(true);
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

  test("a drag on a stop's frame moves the stop in the source, and undo takes it back; an agent's image in the stop is its own: a press selects it, a drag moves it and not the stop, Delete takes it out, an agent makes it round, and an image dropped on it takes its place; back then goes to the stop before; an agent turns the stop, and the camera turns to meet it; a stop with more text than it holds shows Split, which makes a new stop of the rest, and Too long where no line can go; the same edit picks a palette", async ({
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
    await expect.poll(controls).toBe("item-delete");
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
    await expect.poll(controls).toBe("item-delete");
    const q = (await mid())!;
    await clickAway(page, q.x, q.y + size / 3);
    await expect.poll(controls).toBe("dup,zoom,delete");
    await clickAway(page, q.x, q.y);
    await expect.poll(controls).toBe("item-delete");
    await page.keyboard.press("Escape");
    await expect.poll(controls).toBe("dup,zoom,delete");
    await clickAway(page, q.x, q.y);
    await expect.poll(controls).toBe("item-delete");
    await page.keyboard.press("Delete");
    await expect.poll(image).toBeNull();
    await expect.poll(controls).toBe("dup,zoom,delete");
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(async () => near((await image()) ?? [], [50, -2, 30])).toBe(true);
    // An agent's edit gives the image its shape: Round makes it a circle, where it is. Two images dragged over it would be two
    // more images of the stop; one shows that it takes the image's place, and dropped, it is there, in that place
    // and shape: the page shows the new file, 200 px wide and 150 high, as a circle.
    const shows = () =>
      inPage<string>(
        page,
        `((i) => ((r) => [i.getAttribute("src").slice(0, 11), Math.round((r.width / r.height) * 100), getComputedStyle(i).borderRadius, i.naturalWidth].join(" "))(i.getBoundingClientRect()))(document.querySelector("#s6 > img"))`
      );
    await clickAway(page, q.x, q.y);
    expect(await shows()).toBe("data:image/ 100 6px 1");
    await asAgent("place_item", { stop: "s6", item: 1, shape: "round" });
    await expect.poll(shows).toBe("data:image/ 100 50% 1");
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

  test("on a phone the text has no caret until a tap on it: while a finger types the steps' bar is out of the text tools' way, and on the phone's side the strip gives the stop its room; a reader's finger steps, and moves across a stop that two fingers brought closer; a person who may comment selects a stop's text, and opens the speaker's window; a talk that loads as a plain page is not left over Erga's bars", async () => {
    const desk = page;
    // A person who may comment and not edit: a drag of the mouse over a word of a stop selects it, and Erga offers
    // Comment there (the talk let no reader select its text). (A page of its own: the talk's image has no file here.)
    const ada = `ada${Date.now().toString(36)}`;
    expect((await runTool(s.root, "share_document", { document: id, login: ada, role: "commenter" })).ok).toBe(true);
    // (And an agent writes the speaker's notes into stop 1: its last child.)
    const source = await (await fetch(`${s.root}/d/${id}/doc/index.html`)).text(),
      end = source.slice(source.indexOf("</section>") - 40, source.indexOf("</section>") + 10);
    expect(
      (
        await runTool(s.root, "edit", {
          document: id,
          path: "index.html",
          edits: [
            {
              oldText: end,
              newText: end.replace("</section>", '  <aside class="notes"><p>Open with the fare.</p></aside>\n    </section>'),
            },
          ],
        })
      ).ok
    ).toBe(true);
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
      // The steps' bar opens the speaker's window: Erga's viewer again, where the talk has a column with the stop's
      // notes, which the talk itself never shows, and the next step's picture. A step there is a step here too.
      expect(await inPage<number>(page, `document.querySelector("#s1 aside.notes").getClientRects().length`)).toBe(0);
      expect(await controlShown(page, ".speak")).toBe(true);
      const of = Number((await bar(page)).at.split(" / ")[1]),
        [speaker] = await Promise.all([page.waitForEvent("popup"), clickOn(page, ".speak")]);
      try {
        const side = () =>
          inPage<string>(
            speaker,
            `((r) => r.querySelector(".notes").textContent + " | " + r.querySelector(".next > canvas, .next > img").tagName + " | " + document.querySelector("erga-steps").shadowRoot.querySelector(".speak").hidden)(document.querySelector("talk-speaker").shadowRoot)`
          );
        await expect.poll(side).toBe("Open with the fare. | CANVAS | true");
        await clickOn(speaker, ".next");
        await atStep(page, 1, of);
        await expect.poll(side).toBe("This stop has no notes. | CANVAS | true");
        // And a step here is one there; that window, loaded again (an edit does that), is still the speaker's.
        await clickOn(page, ".next");
        await atStep(speaker, 2, of);
        await speaker.reload();
        await expect.poll(side).toBe("This stop has no notes. | CANVAS | true");
        await atStep(speaker, 2, of);
      } finally {
        await speaker.close();
      }
    } finally {
      await page.close();
      page = desk;
    }

    const phone = await desk
      .context()
      .browser()!
      .newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    try {
      page = await phone.newPage();
      await agentClosed(page);
      // (A short fade stands for each flight here too. And this phone's browser has no full screen, as an iPhone's.)
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.addInitScript(() => {
        for (const k of ["fullscreenEnabled", "webkitFullscreenEnabled"])
          Object.defineProperty(Document.prototype, k, { get: () => false });
      });
      // (The talk opens at stop 3: Erga's caret is in stop 1, unseen.)
      await goto(page, `${address}?edit#s3`);
      await editorReady(page);
      await expect.poll(async () => (await rests(2)) && (await talk())!.chips.length).toBe(7);
      // The strip has more stops than fit. A horizontal wheel there scrolls it alone.
      const strip = page.frameLocator("#frame").locator("talk-tools .strip .row");
      const left = () => strip.evaluate((r) => r.scrollLeft);
      const startLeft = await left();
      await strip.hover();
      await page.mouse.wheel(startLeft ? -40 : 40, 0);
      await expect.poll(left).not.toBe(startLeft);
      expect(await rests(2)).toBe(true);
      // ‹ moves stop 3 a place earlier, and undo takes that back: the talk stays on the stop (the caret that undo
      // brings is in stop 1), and the caret comes to it: the next key types where the camera is.
      const order = await titles();
      await press("earlier");
      await expect.poll(async () => (await titles())[1]).toBe(order[2]);
      await page.keyboard.press("ControlOrMeta+z");
      await expect.poll(titles).toEqual(order);
      await settle(page);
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
        title = await inPage<{ x: number; y: number }>(
          page,
          `((r) => ({ x: r.left + r.width / 4, y: r.top + r.height / 2 }))(document.querySelector("#s3 h2").getBoundingClientRect())`
        );
      await page.touchscreen.tap(f.x + title.x, f.y + title.y);
      await expect.poll(async () => ((l) => l.row > 0 && !l.steps && l.strip && l.stop[1] < l.row)(await lay())).toBe(true);
      expect((await talk())!.caret).toBe("s3 h2");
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
      // (In the editor a finger's tap at the page's edge is not a step.)
      await page.touchscreen.tap(f.x + 836, f.y + 200);
      expect((await talk())!.current).toBe(2);

      // The pencil off, the phone upright again: a reader's page. One finger across the stop goes to the next one.
      // Two fingers bring that one closer; one finger then moves across it, and the talk stays on it (it went on).
      await page.setViewportSize({ width: 390, height: 844 });
      await pressOn(page, ".erga-edit-button");
      await expect
        .poll(
          async () => !(await inPage<boolean>(page, `document.querySelector(".stage").classList.contains("editing")`)) && (await rests(2))
        )
        .toBe(true);
      // (A phone has no second window for the speaker: its bar has no button for one.)
      expect(await controlShown(page, ".speak")).toBe(false);
      const g = await frameAt(page),
        mid = ((b) => ({ x: g.x + b[0] + b[2] / 2, y: g.y + b[1] + b[3] / 2 }))((await talk())!.boxes[2]);
      // A finger's tap at the page's left edge steps back, and at its right edge steps; one on the stop does not.
      // (At the edge it is on the ground: a tap on another stop would go to that one.)
      const edge = async (x: number) => {
        const b = (await talk())!.boxes,
          y = [150, 250, 350, 450, 550, 650].find((y) => !b.some(([l, t, w, h]) => x >= l && x <= l + w && y >= t && y <= t + h))!;
        await page.touchscreen.tap(g.x + x, g.y + y);
      };
      await page.touchscreen.tap(mid.x, mid.y);
      await edge(10);
      await expect.poll(() => rests(1)).toBe(true);
      await edge(380);
      await expect.poll(() => rests(2)).toBe(true);
      // With no full screen of the browser's, More's Full screen still puts the talk over Erga's bars: the steps' bar
      // has the way out.
      const present = async () => {
        await pressOn(page, ".erga-more-button");
        await pressOn(page, '#more-menu [data-of="btn-full"]');
      };
      await present();
      await expect.poll(() => fills(page)).toBe(true);
      await clickOn(page, ".exit");
      await expect.poll(async () => !(await fills(page)) && (await rests(2))).toBe(true);
      // (In the overview a tap at the edge is no step.)
      await page.keyboard.press("o");
      await expect.poll(async () => ((t) => t.over && t.boxes[2][2] < 200)((await talk())!)).toBe(true);
      await edge(380);
      expect(((t) => [t.over, t.current])((await talk())!)).toEqual([true, 2]);
      await page.keyboard.press("o");
      await expect.poll(() => rests(2)).toBe(true);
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
      // Over Erga's bars again, and an agent makes the page a plain one: it loads with no steps' bar, so no way out
      // of its own, and Erga's bars are back.
      await present();
      await expect.poll(() => fills(page)).toBe(true);
      const scripts = '<script type="module" src="/erga/steps.js"></script>\n<script type="module" src="/erga/talk/talk.js"></script>\n';
      expect((await runTool(s.root, "edit", { document: id, path: "index.html", edits: [{ oldText: scripts, newText: "" }] })).ok).toBe(
        true
      );
      await expect.poll(() => fills(page)).toBe(false);
    } finally {
      page = desk;
      await phone.close();
    }
  });
});
