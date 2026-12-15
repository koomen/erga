// A new deck from the Slides template (templates/slides, and its editor at /erga/deck/): it opens with one empty
// slide; in the editor a person types in its boxes, adds a slide, presents over all of the window, and steps; the list
// of slides follows; and an image dropped on a slide is a box there.
//
// T3, budget 4.5 s (tests/e2e/budget.ts). The risk it covers: A new deck does not open in its editor with boxes to type
// in; a slide cannot be added; the editor that the pencil turns on does not take Erga's zoom for the slide; Present
// does not take the window, does not come back, or leaves the zoom with the editor that is away; the list of slides
// shows old words; an image dropped on a slide lands away from the pointer, or its corner does not size it in its
// shape; the deck does not get Erga's text editor beside its own; a phone has no way to add a picture; a reader has
// no Present.
import { dragTo, onDisk } from "../helpers/drops";
import { expect, journey, servers, test, type Page } from "../helpers/fixtures";
import { idOf } from "../helpers/tools";
import { play, stillAfter } from "../viewer/frames";
import {
  atStep,
  bar,
  clickAway,
  clickOn,
  clickTextEnd,
  controlShown,
  dragTo as dragBy,
  editorReady,
  ergaScripts,
  escape,
  expected,
  exportPdfCheck,
  fills,
  frameAt,
  full,
  inPage,
  newDoc,
  openTab,
  near,
  pictures,
  pressControl,
  pressDeck,
  rawKey,
  sign,
  touch,
} from "./templates";
import { pressOn } from "../helpers/press";

const s = await servers.main();

journey("the Slides template: a new deck", () => {
  let page: Page;
  /** The slides that show, each with its box in the window. */
  const showing = () =>
    inPage<{ w: number; h: number; x: number; y: number }[] | null>(
      page,
      `[...document.querySelectorAll("body > .slide")].filter((e) => e.getClientRects().length).map((e) => { const r = e.getBoundingClientRect(); return { w: r.width, h: r.height, x: r.left, y: r.top }; })`
    );
  const close = (a: number, b: number) => Math.abs(a - b) <= 1.5;
  /** One 16:9 slide shown, as large as the frame allows, in the middle. */
  async function fits() {
    const v = await showing(),
      [vw, vh] = (await inPage<number[]>(page, "[innerWidth, innerHeight]")) ?? [0, 0];
    if (v?.length != 1) return false;
    const s = v[0];
    return (
      close(s.w / s.h, 16 / 9) &&
      (close(s.w, vw) || close(s.h, vh)) &&
      s.w <= vw + 1 &&
      s.h <= vh + 1 &&
      close(s.x, (vw - s.w) / 2) &&
      close(s.y, (vh - s.h) / 2)
    );
  }
  /** The text of the first element in the page that matches `selector`. */
  const textOf = (selector: string) =>
    inPage<string | null>(page, `document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`);
  /** A click in the middle of the first element in the page that matches `selector`. */
  async function clickIn(selector: string) {
    const r = await inPage<{ x: number; y: number }>(
      page,
      `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`
    );
    await clickAway(page, r.x, r.y);
  }
  /** The list open, each slide drawn small in it, with these titles. */
  async function listShown(labels: string[]) {
    if (!(await bar(page)).open) await clickOn(page, ".toggle");
    await expect
      .poll(async () => {
        const b = await bar(page);
        return b.open && b.items.length == labels.length && b.items.every((i) => i.img.startsWith("blob:") && i.drawn > 0);
      })
      .toBe(true);
    const b = await bar(page);
    // (No line between the slides: none of them has parts.)
    expect(b.items.map((i) => [i.label, i.first])).toEqual(labels.map((l) => [l, false]));
    return b;
  }

  test("/new?template=slides makes a document; viewing at 1200 × 800, its one empty slide fits, and the controls say 1 / 1", async ({
    tab,
  }) => {
    page = tab.page;
    const made = await newDoc(s, "slides");
    expect(made.status).toBe(302);
    await openTab(tab, made.address, { width: 1200, height: 800 });
    await expect.poll(async () => (await bar(page)).shown).toBe(true);
    await atStep(page, 0, 1);
    await expect.poll(fits).toBe(true);
    // A reader gets no editor: the deck's own tools load when the pencil goes on.
    expect(await inPage<boolean>(page, `!document.querySelector("deck-editor")`)).toBe(true);
    // The list's picture of the slide is as wide as the list shows it. (WebKit draws what is in a larger picture at
    // the picture's own size: the list showed the slide's top left corner alone.)
    await clickOn(page, ".toggle");
    await expect.poll(async () => (await bar(page)).items.map((i) => i.drawn > 0 && i.drawn == i.wide)).toEqual([true]);
    await clickOn(page, ".toggle");
    // A reader presents from the bar under the slide: Present shows the slide alone over all of the window, with the
    // deck's own bar; Escape comes back to the steps' bar, with the page where it was.
    const place = () =>
      page.evaluate(() =>
        (({ left, top, width, height }) => [left, top, width, height])(document.getElementById("frame")!.getBoundingClientRect())
      );
    const was = await place();
    await pressControl(page, ".present");
    await expect.poll(() => full(page)).toBe("page");
    expect([
      await fills(page),
      await inPage<string | null>(
        page,
        `document.querySelector("deck-view").shadowRoot.querySelector(".pres:not([hidden]) .at")?.textContent ?? null`
      ),
    ]).toEqual([true, "1 / 1"]);
    await escape(page);
    // (The page is back in its place under Erga's bars: the next test measures from it.)
    await expect.poll(async () => [await full(page), (await bar(page)).shown, await place()]).toEqual(["", true, was]);
  });

  test("viewing, ⌘+ draws the slide larger in the same window; on a side where the slide is smaller than its window it stays in the middle, and where it is larger the wheel moves it to the slide's edge and no further; each time the input stops, nothing on the screen changes; ⌘0 puts it back", async () => {
    /** The slide and its place in the tab, [left, top, right, bottom] px, and the page's window's width. */
    const where = async () => {
      const v = (await showing())![0];
      const at = await page.evaluate(
        ([x, y, w, h]) => {
          const f = document.getElementById("frame")!.getBoundingClientRect(),
            st = document.documentElement.style,
            css = (n: string) => parseFloat(st.getPropertyValue(n)) || 0,
            k = css("--erga-zoom") || 1,
            l = f.left - css("--erga-x"),
            t = f.top - css("--erga-y");
          return {
            k,
            place: [l, t, l + f.width / k, t + f.height / k],
            slide: [f.left + x * k, f.top + y * k, f.left + (x + w) * k, f.top + (y + h) * k],
          };
        },
        [v.x, v.y, v.w, v.h]
      );
      return { ...at, vw: await inPage<number>(page, "innerWidth") };
    };
    const mid = (a: number[], i: 0 | 1) => Math.round((a[i] + a[i + 2]) / 2),
      size = (a: number[], i: 0 | 1) => a[i + 2] - a[i];
    const start = await where(),
      at = { x: mid(start.place, 0), y: mid(start.place, 1) },
      zoomed = async (k: number) => expect.poll(async () => (await where()).k).toBe(k);
    // 110%: wider than its window, not taller. Down, it stays in the middle; across, the wheel moves it to its edge.
    await page.keyboard.press("ControlOrMeta+Equal");
    await zoomed(1.1);
    // (Down, in the middle once the viewer has where the slide is in the page's window: the page tells it, after a
    // change of the window's size, by a message, which can come after the key. Until then the viewer centres the
    // slide's place before, as in full screen just before: 31 px too high at 110%.)
    await expect.poll(async () => ((w) => mid(w.slide, 1) - mid(w.place, 1))(await where())).toBe(0);
    const wide = await where();
    expect(wide.vw).toBe(start.vw);
    expect([size(wide.slide, 0) > size(wide.place, 0), size(wide.slide, 1) < size(wide.place, 1)]).toEqual([true, true]);
    expect(mid(wide.slide, 1)).toBe(mid(wide.place, 1));
    expect(
      await stillAfter(page, [
        { swipe: { x: 0, y: 300 }, at },
        { swipe: { x: 3000, y: 0 }, at },
      ])
    ).toEqual({ pixels: 0, places: [] });
    const right = await where();
    expect([Math.round(right.slide[2] - right.place[2]), mid(right.slide, 1)]).toEqual([0, mid(wide.place, 1)]);
    // Larger both ways: the wheel takes it down to the slide's bottom, not the empty part of its window below it.
    await page.keyboard.press("ControlOrMeta+Equal");
    await zoomed(1.25);
    expect(size((await where()).slide, 1)).toBeGreaterThan(size(wide.place, 1));
    // (A swipe on this page already kept the stillness law above.)
    await play(page, [{ swipe: { x: 0, y: 3000 }, at }]);
    await expect.poll(async () => ((w) => Math.abs(Math.round(w.slide[3] - w.place[3])))(await where())).toBe(0);
    // 80%: in the middle, across and down.
    await page.keyboard.press("ControlOrMeta+0");
    await zoomed(1);
    expect(await stillAfter(page, [{ key: "Minus" }, { key: "Minus" }, { pinch: 2, at }])).toEqual({ pixels: 0, places: [] });
    const small = await where();
    expect(small.k).toBeLessThan(1);
    expect([mid(small.slide, 0), mid(small.slide, 1)]).toEqual([mid(small.place, 0), mid(small.place, 1)]);
    await page.keyboard.press("ControlOrMeta+0");
    await expect.poll(async () => JSON.stringify(await where())).toBe(JSON.stringify(start));
    await expect.poll(fits).toBe(true);
  });

  test("editing: a click in the title types there; the bar's Slide adds a slide with the caret in its heading; Present shows the slide alone over all of the window, and Escape comes back; forward, back and → outside the text step; the list shows both, and an edit shows there with a new picture", async () => {
    await pressOn(page, ".erga-edit-button");
    await editorReady(page);
    // The page has an editor of its own and asks for Erga's text editor too (ergaEditor.register({ text: true })).
    expect(await ergaScripts(page)).toEqual({ room: true, text: true, inline: 1 });
    await expect
      .poll(() => inPage<boolean>(page, `!!document.querySelector("deck-editor")?.shadowRoot?.querySelector(".ed:not([hidden])")`))
      .toBe(true);
    // (Its editor says that the deck zooms itself from now on: Erga's zoom keys are the slide's, not the bars'.)
    await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains("erga-page-zooms"))).toBe(true);
    // The slide shows whole beside the list of slides, and the empty boxes say what to type.
    await expect
      .poll(async () => {
        const v = await showing();
        return v?.length == 1 && close(v[0].w / v[0].h, 16 / 9) && v[0].x >= 148;
      })
      .toBe(true);
    expect(
      await inPage<string[]>(
        page,
        `[...document.querySelector("deck-editor").shadowRoot.querySelectorAll(".fr .hint")].map((h) => h.textContent)`
      )
    ).toEqual(["Title", "Subtitle"]);
    await clickIn(".box.title");
    await page.keyboard.insertText("Launch");
    await expect.poll(() => textOf("h1")).toBe("Launch");
    // The box's bar has Comment: the new comment is on the box's words, in the window's box (there a person asks their
    // agent with "@agent"), and Escape leaves it.
    const commentOn = () => inPage<string>(page, `[...(CSS.highlights.get("erga-comment-on") ?? [])].join("")`);
    await pressDeck(page, '.boxbar [data-act="comment-box"]', false);
    await expect.poll(commentOn).toBe("Launch");
    await expect
      .poll(() => page.evaluate(() => document.querySelector("erga-comment-box")?.shadowRoot?.activeElement?.localName))
      .toBe("textarea");
    await page.keyboard.press("Escape");
    await expect.poll(commentOn).toBe("");
    // A new slide after this one, shown, with the caret in its heading.
    await pressDeck(page, '.deckbar [data-act="add-slide"]', false);
    await atStep(page, 1, 2);
    await page.keyboard.insertText("Second");
    await expect.poll(() => textOf("section:nth-of-type(2) h2")).toBe("Second");
    // A box is a text of its own. Backspace at the heading's start, twice, joins it to nothing (it went to the slide
    // before, which does not show); Tab goes to the next box; ⌘A twice and Backspace empty that box alone; and after
    // "/" and Escape, Backspace takes the "/" and not the box.
    const boxes = () =>
      inPage<string[][]>(
        page,
        `[...document.querySelectorAll("body > .slide")].map((s) => [...s.children].map((b) => [b.classList[1], ...[...b.children].map((e) => e.localName + " " + e.textContent)].join("|")))`
      );
    const start = [["title|h1 Launch", "body|p "], ["heading|h2 Second"]];
    for (const key of ["Home", "Backspace", "Backspace", "Tab"]) await (key == "Home" ? rawKey(page, key) : page.keyboard.press(key));
    await page.keyboard.insertText("One");
    await page.keyboard.press("Enter");
    await page.keyboard.insertText("Two");
    await expect.poll(boxes).toEqual([start[0], [...start[1], "body|p One|p Two"]]);
    for (const key of ["ControlOrMeta+a", "ControlOrMeta+a", "Backspace"]) await page.keyboard.press(key);
    await page.keyboard.insertText("/");
    for (const key of ["Escape", "Backspace", "Backspace"]) await page.keyboard.press(key);
    await page.keyboard.insertText("Body");
    await expect.poll(boxes).toEqual([start[0], [...start[1], "body|p Body"]]);
    // Present with words selected: nothing of the selection shows on stage.
    await page.keyboard.press("ControlOrMeta+a");
    // Present: the slide alone, with its own bar; the arrows step it, and Escape comes back to the editor.
    const presenting = () =>
      inPage<string | null>(
        page,
        `document.querySelector("deck-view").shadowRoot.querySelector(".pres:not([hidden]) .at")?.textContent ?? null`
      );
    // (While editing, Present is on the editor's own bar: the steps' bar has none.)
    await expect.poll(() => controlShown(page, ".present")).toBe(false);
    await pressDeck(page, '.deckbar [data-act="present"]', false);
    await expect.poll(presenting).toBe("2 / 2");
    expect(await inPage<string>(page, "String(getSelection())")).toBe("");
    // (The page asks the viewer for its full screen: the frame is over Erga's bars and the agent.)
    await expect.poll(() => full(page)).toBe("page");
    expect(await fills(page)).toBe(true);
    // (Its editor is away: an agent that asks what runs off is told that the answer needs the editor.)
    expect(
      await inPage<string>(page, `document.querySelector("deck-editor") ? "" : deckOverflow().then(String, (e) => e.message)`)
    ).toMatch(/^deckOverflow needs the deck's editor/);
    // (With its editor away the deck no longer zooms itself: the zoom is Erga's again.)
    await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains("erga-page-zooms"))).toBe(false);
    await rawKey(page, "ArrowLeft");
    await expect.poll(presenting).toBe("1 / 2");
    // A mouse's click goes forward, in the window's left third too. By a finger: a tap there goes back, in a wide
    // window too, and one on the slide's right goes forward; two fingers that spread (a pinch), and a tap on the
    // black margin over the slide, change no slide.
    const r = await inPage<{ x: number; y: number; w: number; h: number }>(
      page,
      `(() => { const r = [...document.querySelectorAll("body > section")].find((s) => s.getClientRects().length).getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; })()`
    );
    const on = (part: number) => ({ x: r.x + r.w * part, y: r.y + r.h / 2 });
    await clickAway(page, on(0.1).x, on(0.1).y, 1, false);
    await expect.poll(presenting).toBe("2 / 2");
    await touch(page, [on(0.1)]);
    await expect.poll(presenting).toBe("1 / 2");
    await touch(page, [on(0.7)]);
    await expect.poll(presenting).toBe("2 / 2");
    await touch(page, [on(0.55), on(0.45)], 120);
    await touch(page, [{ x: on(0.1).x, y: r.y / 2 }]);
    expect([r.y > 20, await presenting()]).toEqual([true, "2 / 2"]);
    // (Back on the first slide, where the steps after the stage start.)
    await touch(page, [on(0.1)]);
    await expect.poll(presenting).toBe("1 / 2");
    await escape(page);
    await expect.poll(presenting).toBeNull();
    await expect.poll(() => full(page)).toBe("");
    await expect.poll(() => inPage<boolean>(page, `!!document.querySelector("deck-editor")`)).toBe(true);
    await atStep(page, 0, 2);
    await clickOn(page, ".next");
    await atStep(page, 1, 2);
    await clickOn(page, ".back");
    await atStep(page, 0, 2);
    await inPage(page, "document.activeElement.blur(), getSelection().removeAllRanges(), true");
    await rawKey(page, "ArrowRight");
    await atStep(page, 1, 2);
    const before = await listShown(["Launch", "Second"]);
    // Type into the second slide's heading: the list's label and picture follow.
    await clickTextEnd(page, "h2");
    await rawKey(page, "End");
    await page.keyboard.insertText("!");
    await expect
      .poll(async () => {
        const b = await bar(page);
        return (
          b.items[1]?.label == "Second!" &&
          b.items[1].img.startsWith("blob:") &&
          b.items[1].img != before.items[1].img &&
          b.items[1].drawn > 0
        );
      })
      .toBe(true);
  });

  test("an image dragged over a slide shows where it will be, around the pointer; dropped, it is a box of the slide there, and the text stays", async ({
    tab,
  }) => {
    if ((await bar(page)).open) await clickOn(page, ".toggle");
    // (A point of the slide with room around it for the image: a third of the slide wide.)
    const [slide] = (await showing())!,
      at = { x: Math.round(slide.x + slide.w * 0.6), y: Math.round(slide.y + slide.h * 0.6) };
    const over = await dragTo(page, at, [onDisk("chart.png")]);
    const shown = await sign(page);
    expect(shown.map((x) => x.part)).toEqual(["into", "ghost", "chip Imageon slide 2"]);
    await over.drop();
    await expect.poll(async () => (await pictures(page)).filter((i) => i.box[2] > 0).length).toBe(1);
    const [image] = (await pictures(page)).filter((i) => i.box[2] > 0);
    // As wide as the sign was, and around the pointer as it was (the sign had no size to go by: 3 to 2; the image is 4 to 3).
    const ghost = shown[1].box;
    expect(
      [image.box[0], image.box[2], image.box[1] + image.box[3] / 2].map((n, i) => Math.abs(n - [ghost[0], ghost[2], at.y][i]) <= 1.5)
    ).toEqual([true, true, true]);
    expect(image).toMatchObject({ src: "images/chart.png", in: "slide" });
    expect(image.style).toMatch(/^left: [\d.]+%; top: [\d.]+%; width: [\d.]+%;?$/);
    // The picture under a hand: a press selects it, with a handle on each corner and none on its sides. Its upper
    // left corner dragged in by a twentieth of the slide makes it that much narrower, in its shape, and its lower right
    // corner stays where it is.
    const [x, y, w, h] = image.box;
    await clickAway(page, x + w / 2, y + h / 2);
    expect(
      await inPage<string>(
        page,
        `[...document.querySelector("deck-editor").shadowRoot.querySelectorAll(".fr.sel .h")].filter((e) => e.getClientRects().length).map((e) => e.dataset.side).join()`
      )
    ).toBe("nw,ne,sw,se");
    const f = await frameAt(page),
      by = slide.w / 20;
    await dragBy(page, { x: f.x + x, y: f.y + y }, { x: f.x + x + by, y: f.y + y });
    await expect
      .poll(async () => {
        const [now] = (await pictures(page)).filter((i) => i.box[2] > 0),
          b = now.box;
        return [
          Math.abs(b[0] + b[2] - x - w) < 1.5,
          Math.abs(b[1] + b[3] - y - h) < 1.5,
          Math.abs(b[2] - w + by) < slide.w / 100,
          Math.abs(b[2] / b[3] - w / h) < 0.02,
        ];
      })
      .toEqual([true, true, true, true]);
    // A second image dragged over the picture: the sign is on the picture and says so. Dropped, it is in the picture's
    // place, where the picture is and as wide, and the slide has no box more.
    const [was] = (await pictures(page)).filter((i) => i.box[2] > 0),
      swap = await dragTo(page, { x: Math.round(was.box[0] + was.box[2] / 2), y: Math.round(was.box[1] + was.box[3] / 2) }, [
        onDisk("swap.png"),
      ]);
    expect((await sign(page)).map((x) => x.part)).toEqual(["into", "ghost", "chip Imagein place of the picture on slide 2"]);
    await swap.drop();
    await expect
      .poll(async () => (await pictures(page)).filter((i) => i.box[2] > 0).map((i) => [i.src, i.style]))
      .toEqual([["images/swap.png", was.style]]);
    expect(await textOf("section:nth-of-type(2) h2")).toBe("Second!");
    expect(await inPage<number>(page, "ergaSteps.count()")).toBe(2);
    // An image pasted is a box of the slide too, not a part of a text's line.
    await inPage(
      page,
      `(() => { const data = new DataTransfer(); data.items.add(new File([Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkaPhfDwAEgQHAp0dVPQAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0))], "pasted.png", { type: "image/png" })); dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, cancelable: true })); return true; })()`
    );
    await expect
      .poll(async () => (await pictures(page)).map((i) => [i.src, i.in, i.loaded]), { timeout: 10_000 })
      .toEqual([
        ["images/swap.png", "slide", true],
        ["images/pasted.png", "slide", true],
      ]);
    // The pasted picture lies on the other one. Files dragged over it have their sign on it: where boxes lie on each
    // other, a drop is on the one on top (and after a paste, files dragged in are a drop again).
    const [below, top] = await pictures(page),
      mid = { x: Math.round(top.box[0] + top.box[2] / 2), y: Math.round(top.box[1] + top.box[3] / 2) },
      third = await dragTo(page, mid, [onDisk("third.png")]),
      on = await sign(page);
    expect([
      mid.x > below.box[0] && mid.x < below.box[0] + below.box[2] && mid.y > below.box[1] && mid.y < below.box[1] + below.box[3],
      on.map((x) => x.part),
      near(on[1]?.box ?? [], top.box),
    ]).toEqual([true, ["into", "ghost", "chip Imagein place of the picture on slide 2"], true]);
    await third.cancel();
    // A phone has no file to drop: its row of tools has a picture button, which opens the system's picker. The picture
    // picked is a box of the slide too.
    await page.setViewportSize({ width: 390, height: 844 });
    // (Escape ends the typing, and Escape again lets go of the box: the row has the deck's tools.)
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    const [picker] = await Promise.all([page.waitForEvent("filechooser"), pressDeck(page, '.dock [data-act="add-image"]', false)]);
    await picker.setFiles(onDisk("photo.png"));
    await expect
      .poll(async () => (await pictures(page)).map((i) => [i.src, i.in, i.loaded]).at(-1), { timeout: 10_000 })
      .toEqual(["images/photo.png", "slide", true]);
    expected(tab);
    // Slides PDF: exact 16:9 pages (960 × 540 pt = 13.333 × 7.5 in), one per slide with no trailing blank page.
    const pdf = await exportPdfCheck(s, await idOf(page.url().split("?")[0]));
    expect([pdf.status, pdf.contentType, pdf.header, pdf.eof, pdf.pages]).toEqual([200, "application/pdf", "%PDF-", true, 2]);
    expect(pdf.box!.map(Math.round)).toEqual([960, 540]);
  });
});
