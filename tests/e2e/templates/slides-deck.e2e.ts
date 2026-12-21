// A deck in its editor (tests/e2e/fixtures/slides, the slides template with a text of its own): the editor's buttons
// and menus, the keys, the list of slides, the deck's Undo and Redo, layouts, and an agent's edits of the
// deck. A journey of its own, so that the agents' tools (tests/e2e/agent/tools.e2e.ts) keep their time.
//
// T9, budget 5 s (tests/e2e/budget.ts). The risk it covers: In a deck's editor, Undo of a moved slide shows another
// slide; a bar's button takes the caret from the text; a click on the empty slide, a key or a drag leaves a box's text
// wrong; text over the slide's edge has no mark, or Fit and Split do not mend it. A small slide dragged in the list
// lands elsewhere. On a phone the tools leave the window or the small slides are not two wide; on its side the slide is
// not at full height beside a column of tools. Typing there by touch, the deck's tools lie with Erga's row of keys, or
// the slide goes under that row; the link bar ends the typing or brings the deck's tools back. Erga's zoom makes the
// bars or the list larger or moves them, or its key, the wheel or two fingers do not zoom and move the slide alone. A
// deck's layout makes no slide with its boxes, another layout loses a slide's words, Undo leaves one of them, the bar
// has a Theme button (an agent sets the theme), an agent's theme does not change the deck's colours, or a deck whose
// own edits have no layouts has a button for them. A slide's notes cannot be typed under it, or show on stage. An
// agent's edit of a deck adds no slide, or moves the person's view. An agent that asks what runs off a slide gets no
// box or another, or not Fit's size and Split's line.
// The copy, cut and paste keys do not copy a selected box or a slide of the list, or make a box of a paste in a box's
// text; Undo of a step on a box of another slide does not show that slide; a word that is no tone is taken in the page.
// An agent that asks what runs off while the deck's editor still loads gets an error for an answer.
// A Shift-click or a marquee does not select several boxes, or they do not move, copy and go together in one step.
// A block with data-step shows before its click on stage, out of its number's order, or stays away in the editor.
import { DISK_MS, F, openEditor, type Editor } from "../helpers/editor";
import { expect, journey, servers, test } from "../helpers/fixtures";
import { idOf } from "../helpers/tools";
import { dragTo, escape, full, linkJourney, touch } from "./templates";
import { pointerOnPage } from "../helpers/press";
import { apisOf, person } from "../agent/panel";

/**
 * Erga's zoom in the deck's editor is the slide's (window.ergaZoom): Erga draws the page at 100%, and the bars and the
 * list of slides stay as they are.
 */
async function runZoomChecks(ed: Editor): Promise<void> {
  const places = placesIn(ed);
  const look = async () => ({ slide: (await places("section.slide", true))[0], rest: [await places(".deckbar"), await places(".film")] });
  const whole = await look(),
    [x, y, w, h] = whole.slide,
    f = await pageAt(ed),
    at = { x: x + w / 4, y: y + h / 4 };
  /** How many times larger the slide is, the part of it under the point `at`, and whether all the rest is where it was. */
  const zoom = async () => {
    const now = await look(),
      [l, t, sw, sh] = now.slide;
    return {
      by: Math.round((sw / w) * 20) / 20,
      at: [(at.x - l) / sw, (at.y - t) / sh].map((v) => Math.round(v * 20) / 20),
      rest: JSON.stringify(now.rest) == JSON.stringify(whole.rest),
    };
  };
  // Erga's key: a quarter closer, around the pointer on the slide. Erga's own zoom of the page is off.
  await pointerOnPage(ed.page, f.x + at.x, f.y + at.y);
  await ed.press("ControlOrMeta+Equal");
  await expect.poll(zoom).toEqual({ by: 1.25, at: [0.25, 0.25], rest: true });
  expect(await ed.eval<string>(`document.documentElement.className.match(/erga-(page-zooms|zoomed)/g).join()`)).toBe("erga-page-zooms");
  // The wheel moves the zoomed slide.
  const zoomed = (await look()).slide;
  await ed.page.mouse.wheel(40, 30);
  await expect.poll(async () => (await look()).slide).toEqual([zoomed[0] - 40, zoomed[1] - 30, zoomed[2], zoomed[3]]);
  // A finger moves the zoomed slide, and its tap on a box still selects the box.
  // (The page's frame is a process of its own: the finger is set there.)
  const cdp = await ed.page
    .context()
    .newCDPSession(ed.page.frames().find((fr) => fr != ed.page.mainFrame() && /[?&]erga-edit/.test(fr.url()))!);
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  await expect.poll(async () => (await places(".shield.on")).length).toBe(1);
  await touch(ed.page, [{ x: f.x + x + w / 2, y: f.y + y + h - 30 }], 40);
  await expect.poll(async () => (await look()).slide).toEqual([zoomed[0], zoomed[1] - 30, zoomed[2], zoomed[3]]);
  const [box] = await places("section.slide .box", true);
  await touch(ed.page, [{ x: f.x + box[0] + box[2] / 2, y: f.y + box[1] + box[3] / 2 }]);
  await expect.poll(async () => (await places(".fr.sel")).length).toBe(1);
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false });
  await cdp.detach();
  // Two fingers that spread to three times as far apart: three times closer. Nothing of the slide shows under the list.
  const mid = { x: f.x + x + w / 2, y: f.y + y + h - 30 },
    [list] = whole.rest[1];
  await touch(
    ed.page,
    [
      { x: mid.x + 20, y: mid.y },
      { x: mid.x - 20, y: mid.y },
    ],
    40
  );
  const under = () =>
    ed.frame<boolean>(`${F}.elementsFromPoint(${list[0] + list[2] / 2}, ${y + h / 2}).some((e) => e.closest("section.slide"))`);
  await expect.poll(async () => [(await zoom()).by, (await zoom()).rest, await under()]).toEqual([3.75, true, false]);
  // ⌘0: the whole slide, where it was.
  await ed.press("ControlOrMeta+0");
  await expect.poll(look).toEqual(whole);
}

const s = await servers.main();

/**
 * Presses one of the deck editor's controls (templates/shared/deck: the first that shows and matches `selector`), with
 * the mouse. The page's place in the tab is read once for a size of the window (this journey opens no pane beside
 * the page), and a second press of the control just pressed moves no pointer: it is there.
 */
let pressed: { size: string; f: { x: number; y: number }; selector: string } | null = null;
/** The page's place in the tab, as the last press read it for this size of the window. */
const pageAt = async (ed: Editor) => (pressed?.size == JSON.stringify(ed.page.viewportSize()) ? pressed.f : await ed.frameAt());
async function deckPress(ed: Editor, selector: string) {
  const at = () =>
    ed.frame<{ x: number; y: number } | null>(
      `(() => { const e = [...(${F}.querySelector("deck-editor")?.shadowRoot?.querySelectorAll(${JSON.stringify(selector)}) ?? [])].find((e) => e.getClientRects().length); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`
    );
  let r: { x: number; y: number } | null = null;
  await expect.poll(async () => (r = await at()), { message: `the deck editor shows ${selector}` }).not.toBeNull();
  const size = JSON.stringify(ed.page.viewportSize()),
    again = pressed?.size == size && pressed.selector == selector,
    f = await pageAt(ed);
  if (!again) await pointerOnPage(ed.page, f.x + r!.x, f.y + r!.y);
  await ed.page.mouse.click(f.x + r!.x, f.y + r!.y);
  pressed = { size, f, selector };
}

/**
 * A drag (with one place: a press) on the page, for a line that polls for its result next: it does not wait for the
 * page's next frames first, as `ed.drag` and `ed.click` do.
 */
const hand = (ed: Editor, x1: number, y1: number, x2 = x1, y2 = y1, steps = 1) =>
  dragTo(ed.page, { x: x1, y: y1 }, { x: x2, y: y2 }, true, steps);

journey("a deck: its editor's buttons, the keys and the agent's add_slide", () => {
  let ed: Editor;
  const shown = () => ed.frame<boolean[]>(`[...${F}.querySelectorAll("section.slide")].map((s) => s.getClientRects().length > 0)`);
  const press = (selector: string) => deckPress(ed, selector);

  // The bug: after Undo of a slide moved down, the slide did not show in its old place.
  test("undo of a slide moved down in the list (⌘↓) shows the slide back in its place", async ({ tab }) => {
    // The bug: an agent's eval_in_page asked deckOverflow as soon as Erga's editor was on the page, before the deck's
    // own editor had loaded ("deckOverflow is not defined"). Asked here at that very moment, and again while the
    // editor loads: each answer waits for it.
    await tab.page.addInitScript(() => {
      const w = window as any;
      const ask = () => (w.deckOverflow ? w.deckOverflow().catch(String) : "no deckOverflow");
      if (window.top != window) addEventListener("erga-editing", () => (w.asked = Promise.all([ask(), ask()])), { once: true });
    });
    ed = await openEditor(tab, s, "slides");
    expect(await ed.frame<unknown>(`${F}.defaultView.asked`)).toEqual([[], []]);
    expect(await shown()).toEqual([true, false]);
    expect(await ed.frame<number>(`${F}.defaultView.ergaSteps.count()`)).toBe(2);
    await press(".thumb .pick");
    await ed.press("ControlOrMeta+ArrowDown");
    await expect.poll(() => ed.source()).toMatch(/<h2>Steps<\/h2>[\s\S]*<h1>Launch plan<\/h1>/);
    await expect.poll(shown).toEqual([false, true]);
    await ed.press("ControlOrMeta+z");
    await expect.poll(() => ed.source()).toMatch(/<h1>Launch plan<\/h1>[\s\S]*<h2>Steps<\/h2>/);
    await expect.poll(shown).toEqual([true, false]);
  });

  // The bug: a click on the deck's bar left the caret out of the slide that shows, so typed text went nowhere.
  test("the box's bar keeps the caret in the text: after its alignment and its text style, typing adds to the text", async () => {
    await ed.clickEnd("h1");
    await press('.boxbar [data-act="align"]');
    await expect
      .poll(() => ed.source())
      .toContain(`<div class="box title" data-hint="Title" style="left: 6%; top: 32%; width: 88%; text-align: right">`);
    await ed.type("!");
    await expect.poll(() => ed.source()).toContain("<h1>Launch plan!</h1>");
    await press('.boxbar [data-act="role"]');
    await press('.menu [data-act="role-heading"]');
    // (A heading's first line is an h2: the element changes with the style, and the caret keeps its place.)
    await expect
      .poll(() => ed.source())
      .toContain(
        `<div class="box heading" data-hint="Title" style="left: 6%; top: 32%; width: 88%; text-align: right"><h2>Launch plan!</h2>`
      );
    await ed.type("?");
    await expect.poll(() => ed.source()).toContain("<h2>Launch plan!?</h2>");
    expect(await shown()).toEqual([true, false]);
  });

  // The bug: a click on the empty slide put the caret in the nearest box, and typed words went there.
  test("a click on the empty slide leaves the text: typed words go nowhere; a deleted box comes back by undo, selected, with no caret", async () => {
    const before = await ed.source();
    const at = await ed.frame<{ x: number; y: number }>(
      `(() => { const r = ${F}.querySelector("section.slide").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height * 0.85 }; })()`
    );
    const f = await pageAt(ed);
    await ed.click(f.x + at.x, f.y + at.y);
    await ed.type("zzz");
    const frames = () =>
      ed.frame<string[]>(
        `[...${F}.querySelector("deck-editor").shadowRoot.querySelectorAll(".fr")].map((x) => x.className.replace(" hover", ""))`
      );
    expect(await frames()).toEqual(["fr", "fr"]);
    expect(await ed.source()).toBe(before);
    // A box selected by Tab (past the first box's bar, Comment its last button), deleted, and back: it is selected
    // again, and the arrows move it.
    await ed.press("Tab");
    await ed.press("Tab");
    await ed.press("Tab");
    await ed.press("Tab");
    await ed.press("Tab");
    await ed.press("Tab");
    await ed.press("Tab");
    await expect.poll(frames).toEqual(["fr", "fr sel"]);
    await ed.press("Delete");
    await expect.poll(() => ed.count("section.slide:first-of-type > .box")).toBe(1);
    await ed.press("ControlOrMeta+z");
    await expect.poll(frames).toEqual(["fr", "fr sel"]);
    expect(await ed.caretIn("[data-erga-text]")).toBe(false);
    expect(await ed.source()).toBe(before);
    // The title's box selected, with no caret: what is typed next goes to the end of its text, a first space too.
    await ed.clickEnd("h2");
    await ed.press("Escape");
    await expect.poll(frames).toEqual(["fr sel", "fr"]);
  });

  test("typing with a box selected goes to the end of its text; ⌘⇧Enter adds a slide after it, shown, with the caret in its heading; undo takes it back", async () => {
    // (Keys, as a person presses them: the first one puts the caret in the box's text.)
    await ed.page.keyboard.type(" now");
    await expect.poll(() => ed.source()).toContain("<h2>Launch plan!? now</h2>");
    // Typed at once after the key: the new slide is there for it (the deck makes its edit in the key's own event).
    await ed.press("ControlOrMeta+Shift+Enter");
    await ed.type("Why");
    await expect.poll(shown).toEqual([false, true, false]);
    await expect
      .poll(() => ed.source())
      .toMatch(
        /<p>For the team<\/p><\/div>\n {2}<\/section>\n {2}<section class="slide" data-layout="content" id="slide-\w+">\n {4}<div class="box heading" id="box-\w+" data-hint="Title" style="left: 6%; top: 10%; width: 88%"><h2>Why<\/h2><\/div>/
      );
    await expect.poll(() => ed.disk(), { timeout: DISK_MS }).toContain("<h2>Why</h2>");
    expect(await ed.frame<number>(`${F}.defaultView.ergaSteps.current()`)).toBe(1);
    await ed.press("ControlOrMeta+z");
    await ed.press("ControlOrMeta+z");
    await expect.poll(() => ed.count("section.slide")).toBe(2);
  });

  test("a key stays in its box; the box under a title that grows goes down with it; text over the slide's edge is marked, and Split moves its end to a new slide; a run of arrows is one undo; Undo is off when no step is left", () =>
    runDeckKeysChecks(ed));

  test("a layout from the deck bar is a new slide with its boxes; a slide that gets another keeps its words; Undo takes each back; the bar has no Theme button", () =>
    runDeckLooksChecks(ed));

  test("a phone's window: the slide, one row of tools, the small slides two wide to the window's end; on its side the slide at full height between the list and a column of tools; typing by touch, Erga's row is the one bar and the slide ends over it", () =>
    runPhoneChecks(ed));

  test("Erga's zoom key, the wheel and two fingers zoom and move the slide alone, around the pointer: the bars and the list keep their size and place; ⌘0 shows the whole slide", () =>
    runZoomChecks(ed));

  test("an agent's add_slide (call_edit) adds a slide to the deck; document_api lists the deck's own edits and erga/text's; an agent's set_theme is the deck's colours; a deck without set_layout has no button for it, and one without several no marquee", async () => {
    // (The tools with a token of the dev server's own person, "tester", who owns the fixtures' documents.)
    const t = (await (await person(s, "tester")).tools()).on(await idOf(ed.address));
    const apis = await apisOf(t);
    expect(apis.map((a) => a.api)).toEqual(["slides", "erga/text"]);
    // (Each edit by name, with its schema: tests/unit/templates/slides-template.test.ts.)
    expect(apis[0].edits.map((e) => e.name)).toContain("add_slide");
    expect(apis[1].edits.map((e) => e.name)).toContain("replace_text");
    const before = await shown();
    expect(
      (await t.ok("call_edit", { path: "index.html", edit: "add_slide", input: { after: 2, layout: "title", title: "Thanks" } })).text
    ).toMatch(/^Made slides's add_slide\. Edited index\.html/);
    await expect.poll(() => ed.disk(), { timeout: DISK_MS }).toContain(`<h1>Thanks</h1>`);
    await expect.poll(() => ed.count("section.slide")).toBe(3);
    // The person's view stays on its slide.
    expect(await shown()).toEqual([...before, false]);
    // A slide with its text, in one call (the page: index.html, by default); then a box on it, placed and styled.
    expect((await t.ok("call_edit", { edit: "add_slide", input: { after: 3, title: "Why", text: "Fast\nA & B" } })).text).toMatch(
      /^Made slides's add_slide\./
    );
    const styled = { slide: 4, box: 2, x: 62, w: 40, align: "center", tone: "muted" };
    expect((await t.ok("call_edit", { edit: "set_box", input: styled })).text).toMatch(/^Made slides's set_box\./);
    // A word that is no tone is refused in the page too (ergaEditor.call checks no schema): the box keeps its colour.
    expect(await ed.frame<unknown>(`${F}.defaultView.ergaEditor.call("set_box", { slide: 4, box: 2, tone: "red" })`)).toEqual({
      ok: false,
      error: "A box's tone is one of ink, muted, accent, paper.",
    });
    // The box now reaches past the slide's right edge. The page, drawn in the editor, says what runs off (what an
    // agent's eval_in_page asks it: that path to the editor, tests/e2e/agent/tools.e2e.ts): that box, by its id and
    // its place. It is not text that is too long: no size and no line mend it.
    await expect
      .poll(() => ed.frame<unknown>(`${F}.defaultView.deckOverflow()`))
      .toEqual([{ slide: 4, box: 2, id: expect.stringMatching(/^box-\w+$/), x: 62, y: 30, w: 40, h: expect.any(Number) }]);
    const [read, none, wrong] = await Promise.all([
      t.ok("read", { path: "index.html" }),
      t.fails("call_edit", { path: "index.html", edit: "delete_slide", input: { slide: 9 } }),
      t.fails("call_edit", { path: "index.html", edit: "move_slide", input: { slide: 3, by: -1 } }),
    ]);
    expect(read.text).toMatch(
      /<h2>Why<\/h2><\/div>\s*<div class="box body" id="box-\w+" data-hint="Text" style="left: 62%; top: 30%; width: 40%; text-align: center; color: var\(--muted\)"><p>Fast<\/p><p>A &amp; B<\/p><\/div>/
    );
    expect(none).toMatch(/no slide 9: the deck has slides 1 to 4/);
    expect(wrong).toBe("move_slide's input is wrong: to is required. document_api lists its input's schema.");
    // A theme is an agent's edit (the editor has no button for it): the open deck is drawn in its colours.
    await t.ok("call_edit", { edit: "set_theme", input: { theme: "studio" } });
    await expect
      .poll(() => ed.frame<string>(`getComputedStyle(${F}.querySelector("section.slide")).backgroundColor`))
      .toBe("rgb(23, 24, 28)");
    // Builds: an agent writes data-step on two paragraphs of slide 4 (no control sets it). In the editor both show,
    // and the slide is one step. On stage they wait: a click shows the one with a number (the second paragraph)
    // before the one with none, and that is the slide's second part, 4.2. Back in the editor the slide starts over.
    const steps = { oldText: "<p>Fast</p><p>A &amp; B</p>", newText: '<p data-step>Fast</p><p data-step="1">A &amp; B</p>' };
    await t.ok("edit", { path: "index.html", edits: [steps] });
    const builds = () =>
      ed.frame<unknown[]>(
        `[[...${F}.querySelectorAll("[data-step]")].map((p) => getComputedStyle(p).visibility).join(), ${F}.location.hash, ${F}.defaultView.ergaSteps.count()]`
      );
    await press('.thumb[data-i="3"] .pick');
    await expect.poll(builds).toEqual(["visible,visible", "#4", 4]);
    // Notes: under the slide, a field of the editor's own. What is typed is the slide's file of notes under
    // editors-only/, which only those who may edit get, and never the deck, which every reader gets. A press in them
    // lets go of the box; an agent's change of the file shows there; Escape leaves them. On stage they do not show.
    const file = `editors-only/notes/index/${await ed.frame<string>(`${F}.querySelectorAll("section.slide")[3].id`)}.txt`;
    const notes = () =>
      ed.frame<unknown[] | null>(
        `((r) => (r ? [r.querySelector(".notes").value, r.querySelector(".notes").hidden, r.activeElement?.className ?? null, r.querySelectorAll(".fr.sel").length] : null))(${F}.querySelector("deck-editor")?.shadowRoot)`
      );
    const title = await ed.rectOf("section.slide:nth-of-type(4) h2");
    await hand(ed, title.x, title.y);
    await expect.poll(async () => (await notes())?.[3]).toBe(1);
    // (The alert of the tone refused above covers the notes' middle: a person closes it first.)
    await ed.page.getByRole("region", { name: "Alerts" }).getByRole("button", { name: "Close" }).click();
    await press(".notes");
    await ed.type("Say hi");
    await expect.poll(notes).toEqual(["Say hi", false, "notes", 0]);
    await expect.poll(async () => (await t.ok("read", { path: file })).text).toContain("Say hi");
    expect(await ed.source()).not.toContain("Say hi");
    await t.ok("edit", { path: file, edits: [{ oldText: "Say hi", newText: "Say hi, then wait" }] });
    await expect.poll(async () => (await notes())?.[0]).toBe("Say hi, then wait");
    await ed.press("Escape");
    await expect.poll(async () => (await notes())?.[2]).not.toBe("notes");
    await press('.deckbar [data-act="present"]');
    await expect.poll(builds).toEqual(["hidden,hidden", "#4", 6]);
    expect(await notes()).toBeNull();
    // (The click, once the page has the whole window: the slide moves until then.)
    await expect.poll(() => full(ed.page)).toBe("page");
    const mid = ed.page.viewportSize()!;
    await hand(ed, mid.width / 2, mid.height / 2);
    await expect.poll(builds).toEqual(["hidden,visible", "#4.2", 6]);
    // (Each part's small picture, for the list of steps: without the builds that come after it.)
    expect(
      await ed.frame<string[]>(
        `Promise.all([3, 4, 5].map((n) => ${F}.defaultView.ergaSteps.image(n, { width: 160, height: 90 }))).then((all) => all.map((u) => (decodeURIComponent(u).match(/\\[data-step="\\d*"\\]/g) ?? []).join("")))`
      )
    ).toEqual(['[data-step="1"][data-step=""]', '[data-step=""]', ""]);
    await escape(ed.page);
    await expect.poll(builds).toEqual(["visible,visible", "#4", 4]);
    await runOldDeckChecks(ed, (a, b) => t.ok("edit", { path: "api.js", edits: [{ oldText: a, newText: b }] }));
  });
});

async function runDeckKeysChecks(ed: Editor): Promise<void> {
  const shown = () => ed.frame<boolean[]>(`[...${F}.querySelectorAll("section.slide")].map((s) => s.getClientRects().length > 0)`);
  const press = (selector: string) => deckPress(ed, selector);
  const root = `${F}.querySelector("deck-editor").shadowRoot`;
  const can = () => ed.frame<boolean[]>(`["undo", "redo"].map((a) => !${root}.querySelector('.deckbar [data-act="' + a + '"]').disabled)`);
  const caretBox = () =>
    ed.frame<string | null>(
      `((n) => (n && (n.nodeType == 1 ? n : n.parentElement).closest(".box")?.classList[1]) ?? null)(${F}.getSelection().focusNode)`
    );
  /** The first slide's second box in the source: its left and its top, in percent. */
  const place = async () =>
    /<div class="box body"[^>]* style="left: ([\d.]+)%; top: ([\d.]+)%/
      .exec(await ed.source())!
      .slice(1)
      .map(Number);
  await expect.poll(shown).toEqual([true, false]);
  // The bug: after Home in a box, Tab came back to the same box. And the arrows stay in a box: up from its first line,
  // with Shift or without, the selection is still in it.
  await ed.clickEnd("h2");
  await ed.press("Home");
  await ed.press("Tab");
  await expect.poll(caretBox).toBe("body");
  await ed.press("ArrowUp");
  await ed.press("Shift+ArrowUp");
  await expect
    .poll(async () => [await caretBox(), await ed.frame<boolean>(`String(${F}.getSelection()).includes("Launch")`)])
    .toEqual(["body", false]);
  // A drag from the middle of that box's text up into the title: the selection ends at the box's edge.
  const middle = async (selector: string) => {
    const f = await pageAt(ed),
      r = await ed.frame<{ x: number; y: number }>(
        `((r) => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 }))(${F}.querySelector(${JSON.stringify(selector)}).getBoundingClientRect())`
      );
    return [f.x + r.x, f.y + r.y] as const;
  };
  await hand(ed, ...(await middle(".box.body p")), ...(await middle("section.slide .box > *")), 2);
  await expect.poll(() => ed.frame<string>(`String(${F}.getSelection())`)).toMatch(/^For \w+$/);
  // A second line in the title: the box under it goes down with it, in the deck when the typing there ends (Tab),
  // and the caret stays in the box it went to. The deck's Undo takes that move back first, then the line.
  await ed.clickEnd("h2");
  await ed.type("\nDay");
  await ed.press("Tab");
  await expect.poll(async () => (await place())[1]).toBeGreaterThan(52);
  await ed.type("!");
  await expect.poll(() => ed.source()).toContain("<p>For the team!</p>");
  await press('.deckbar [data-act="undo"]');
  await press('.deckbar [data-act="undo"]');
  await expect.poll(async () => [(await place())[1], /<p>Day<\/p>/.test(await ed.source())]).toEqual([52, true]);
  await press('.deckbar [data-act="undo"]');
  await press('.deckbar [data-act="undo"]');
  await expect.poll(() => ed.source()).not.toContain("Day");
  // Text too long for its place (a second line, in a box that is low): the box and its small slide keep a mark. Split
  // moves the line that is over the edge to a copy of the slide, after it; one Undo brings it back.
  await ed.clickEnd(".box.body p");
  await ed.type("\nMore");
  // An agent has no eyes on the slide: the editor's page tells it the box that runs off (deckOverflow), at once after
  // the edit, with the size that Fit gives it and the line where Split cuts it. Asked again, the same: the question
  // changes nothing.
  const over = await ed.frame<{ size: number }[]>(
    `${F}.defaultView.ergaEditor.call("set_box", { slide: 1, box: 2, y: 89 }).then(() => ${F}.defaultView.deckOverflow())`
  );
  await expect.poll(() => ed.frame<boolean[]>(`[".fr.long", ".thumb.over"].map((s) => !!${root}.querySelector(s))`)).toEqual([true, true]);
  expect(over).toEqual([{ slide: 1, box: 2, x: 6, y: 89, w: 88, h: expect.any(Number), size: expect.any(Number), keep: 1 }]);
  expect(await ed.frame<unknown>(`${F}.defaultView.deckOverflow()`)).toEqual(over);
  // Fit makes the text smaller, to a size of its own that ends on the slide: no mark is left. Undo: the mark is back.
  await press('.fr.long [data-act="fit"]');
  const fitted = /<div class="box body"[^>]*font-size: ([\d.]+)cqw/;
  await expect.poll(() => ed.source()).toMatch(fitted);
  expect(Number(fitted.exec(await ed.source())![1])).toBeCloseTo(over[0]!.size, 1);
  await expect.poll(() => ed.frame<boolean>(`!${root}.querySelector(".fr.long")`)).toBe(true);
  await press('.deckbar [data-act="undo"]');
  await expect.poll(() => ed.source()).not.toMatch(fitted);
  await press('.fr.long [data-act="split"]');
  await expect
    .poll(() => ed.source())
    .toMatch(
      /<p>For the team<\/p><\/div>\s*<\/section>\s*<section class="slide" id="slide-\w+">[^]*?<p>More<\/p><\/div>\s*<\/section>\s*<section class="slide">/
    );
  await press('.deckbar [data-act="undo"]');
  await expect.poll(() => ed.source()).toMatch(/<p>For the team<\/p>\s*<p>More<\/p>/);
  expect(await ed.count("section.slide")).toBe(2);
  // Undo shows the slide that it changes: from the second slide, Undo of the box's move shows the first.
  await press('.thumb[data-i="1"] .pick');
  await expect.poll(shown).toEqual([false, true]);
  await press('.deckbar [data-act="undo"]');
  await expect.poll(shown).toEqual([true, false]);
  // Several boxes. The text's box is selected (the Undo above brought its move back, with no caret). A marquee from
  // the empty slide over the title's upper edge selects the title alone; one with Shift over the text's lower edge
  // adds the text's box: both are selected. A Shift-click on the title's text lets it go, and a second one adds it
  // again (in Erga that press is the text editor's, which puts its
  // caret there: the click selects, and no caret stays). Both are selected, with no handle and no text style in their
  // bar.
  const marks = () => ed.frame<string[]>(`[...${root}.querySelectorAll(".fr")].map((x) => x.className.replace(" hover", ""))`);
  const lefts = async () =>
    [...(await ed.source()).split("</section>")[0]!.matchAll(/<div class="box \w+"[^>]* style="left: ([\d.]+)%/g)].map((m) => Number(m[1]));
  const title = await ed.rectOf("h2", 0.5);
  const shiftTitle = async () => {
    // (As a hand presses: the caret is in the text before the button is up.)
    await ed.page.keyboard.down("Shift");
    await hand(ed, title.x, title.y);
    await ed.page.keyboard.up("Shift");
  };
  /** The middle of a box's edge (the box's number from 0, the edge's side), in the page. */
  const edge = (i: number, side: string) =>
    ed.frame<number[]>(
      `(({ left, top, width, height }) => [left + width / 2, top + height / 2])(${root}.querySelectorAll(".fr")[${i}].querySelector(".edge.${side}").getBoundingClientRect())`
    );
  const f = await pageAt(ed),
    sl = await ed.frame<number[]>(
      `(({ left, top, width, height }) => [left, top, width, height])(${F}.querySelector("section.slide").getBoundingClientRect())`
    ),
    upper = await edge(0, "n"),
    lower = await edge(1, "s");
  await hand(ed, f.x + sl[0]! + 12, f.y + sl[1]! + 12, f.x + sl[0]! + sl[2]! / 2, f.y + upper[1]! + 6);
  await expect.poll(marks).toEqual(["fr sel", "fr"]);
  await ed.page.keyboard.down("Shift");
  await hand(ed, f.x + sl[0]! + 12, f.y + sl[1]! + sl[3]! - 12, f.x + sl[0]! + sl[2]! / 2, f.y + lower[1]! - 6);
  await ed.page.keyboard.up("Shift");
  await expect.poll(marks).toEqual(["fr sel many", "fr sel many"]);
  await shiftTitle();
  await expect.poll(marks).toEqual(["fr", "fr sel"]);
  await shiftTitle();
  await expect
    .poll(async () => [
      ...(await marks()),
      await ed.frame(`[${root}.querySelectorAll(".boxbar button").length, ${F}.getSelection().rangeCount]`),
    ])
    .toEqual(["fr sel many", "fr sel many", [2, 0]]);
  // A run of arrows on them is one step: one Undo puts both back, and one Redo moves both as far again, still
  // selected. (Enter is no key of several boxes: the arrows after it move them, and no caret.)
  await ed.press("Enter");
  for (let i = 0; i < 3; i++) await ed.press("ArrowRight");
  await press('.deckbar [data-act="undo"]');
  await expect.poll(lefts).toEqual([6, 6]);
  await press('.deckbar [data-act="redo"]');
  await expect.poll(lefts).toEqual([7.5, 7.5]);
  // (Erga's caret came into the title with the step: the editor takes it out again, and the boxes stay selected.)
  await expect.poll(() => ed.frame<number>(`${F}.getSelection().rangeCount`)).toBe(0);
  // The title dragged by its edge takes the other with it, and both stay selected (Erga makes the boxes anew for that
  // edit): ⌘D copies both. The copies are selected: ⌘X takes them away and ⌘V puts them back, selected. A press on
  // one of them, with no drag, selects it alone.
  await hand(ed, f.x + upper[0]!, f.y + upper[1]!, f.x + upper[0]! - sl[2]! * 0.02, f.y + upper[1]!);
  // (To the left, where the slide's margin takes the title: 6.)
  await expect.poll(lefts).toEqual([6, 6]);
  await ed.press("ControlOrMeta+d");
  await expect.poll(lefts).toEqual([6, 6, 9, 9]);
  await ed.press("ControlOrMeta+x");
  await expect.poll(lefts).toEqual([6, 6]);
  await ed.press("ControlOrMeta+v");
  await expect.poll(marks).toEqual(["fr", "fr", "fr sel many", "fr sel many"]);
  const copy = await edge(3, "s");
  await hand(ed, f.x + copy[0]!, f.y + copy[1]!);
  await expect.poll(marks).toEqual(["fr", "fr", "fr", "fr sel"]);
  // The clipboard, outside the text: ⌘C keeps the selected box (the text's copy), and its words go to the clipboard:
  // in the box's text ⌘V is the text's, and adds those words (no box). Outside it, ⌘V puts the copy beside the box.
  const copies = async () =>
    [...(await ed.source()).matchAll(/<div class="box body"[^>]*style="left: ([\d.]+)%; top: ([\d.]+)%[^>]*><p>For the team<\/p>/g)].map(
      (m) => m[1]
    );
  await ed.press("ControlOrMeta+c");
  await ed.press("Enter");
  await ed.press("ArrowRight");
  await ed.press("ControlOrMeta+v");
  await expect.poll(() => ed.source()).toContain("<p>MoreFor the team</p>");
  await ed.press("Escape");
  await ed.press("ControlOrMeta+v");
  await expect.poll(copies).toEqual(["6", "9", "11.5"]);
  // ⌘C and ⌘V on the second slide in the list: a copy of the slide after it, with an id of its own, shown.
  await press('.thumb[data-i="1"] .pick');
  await ed.press("ControlOrMeta+c");
  await ed.press("ControlOrMeta+v");
  await expect.poll(shown).toEqual([false, false, true]);
  expect(await ed.source()).toMatch(/<h2>Steps<\/h2>[^]*<section class="slide" id="slide-\w+">[^]*<h2>Steps<\/h2>/);
  // Undo by its key (the button was pressed above). The pasted slide goes. Then the pasted box goes from the first
  // slide, which shows: a step on a box has no caret of Erga's to show its slide. It shows also when the person's next
  // key is down at once (Shift here).
  await ed.press("ControlOrMeta+z");
  await expect.poll(shown).toEqual([false, true]);
  const keys = ed.page.keyboard;
  await keys.down("ControlOrMeta");
  await Promise.all([keys.down("z"), keys.down("Shift")]);
  for (const key of ["Shift", "z", "ControlOrMeta"]) await keys.up(key);
  await expect.poll(shown).toEqual([true, false]);
  // Undo, until no step is left: the deck is as it was opened, Undo is off and Redo is on; a typed letter turns Redo off.
  for (let i = 0; i < 40 && (await can())[0]; i++) await ed.press("ControlOrMeta+z");
  await expect.poll(can).toEqual([false, true]);
  expect(await ed.source()).toContain(
    `<h1>Launch plan</h1></div>\n    <div class="box body" data-hint="Subtitle" style="left: 6%; top: 52%; width: 88%; text-align: center"><p>For the team</p></div>`
  );
  await ed.clickEnd("h1");
  await ed.type("!");
  await expect.poll(can).toEqual([true, false]);
  // In the text ⌘C is the text's: the clipboard has other words now ("!"), so ⌘V outside the text is not the copied
  // slide any more, nor a copy of this box. The box stays selected: a letter goes to its text.
  await ed.press("Shift+ArrowLeft");
  await ed.press("ControlOrMeta+c");
  await ed.press("Escape");
  await ed.press("ControlOrMeta+v");
  await ed.page.keyboard.type("?");
  await expect.poll(() => ed.source()).toContain("<h1>Launch plan!?</h1>");
  expect((await ed.source()).match(/<h1>/g)).toHaveLength(1);
}

/** The deck's looks: a layout for a new slide, another for a slide that has words; Undo takes each back. No Theme button. */
async function runDeckLooksChecks(ed: Editor): Promise<void> {
  const press = (selector: string) => deckPress(ed, selector);
  /** The open menu's layouts that have the mark: the slide's own. */
  const marks = () =>
    ed.frame<string[]>(
      `[...${F}.querySelector("deck-editor").shadowRoot.querySelectorAll('.menu [data-act^="layout-"]')].filter((b) => b.querySelector(".lay.on")).map((b) => b.dataset.act.slice(7))`
    );
  // The deck's bar: no Theme button (a theme is an agent's edit, set_theme).
  expect(await acts(ed, ".deckbar")).toEqual(["add-slide", "layouts", "add-text", "undo", "redo", "present"]);
  // A slide with nothing on it says how to start, over the slide, to the one who edits; with a box on it, it says nothing.
  const hint = () =>
    ed.frame<string | null>(
      `((b) => (b.hidden ? null : b.textContent))(${F}.querySelector("deck-editor").shadowRoot.querySelector(".blank"))`
    );
  await press('.deckbar [data-act="layouts"]');
  await press('.menu [data-act="layout-blank"]');
  await expect.poll(hint).toBe("Double-click for text, or drop an image");
  await press('.deckbar [data-act="undo"]');
  await expect.poll(async () => [await ed.count("section.slide"), await hint()]).toEqual([2, null]);
  // (A small slide dragged in the list: on a phone, below, where the list has two in a row.)
  // The arrow beside Slide: the layouts, drawn. Two columns is a new slide after this one, shown, with its three boxes.
  await press('.deckbar [data-act="layouts"]');
  await press('.menu [data-act="layout-two"]');
  await ed.type("Both");
  await expect
    .poll(() => ed.source())
    .toMatch(
      /<section class="slide" data-layout="two" id="slide-\w+">\s*<div class="box heading"[^>]*><h2>Both<\/h2><\/div>(\s*<div class="box body"[^>]*><p><\/p><\/div>){2}\s*<\/section>/
    );
  // The slide's own menu, Layout…, with a mark on the slide's layout: Big statement keeps the words, as its one title, and the empty boxes go.
  await press('.thumb[data-i="1"] .more');
  await press('.menu [data-act="slide-layout"]');
  await expect.poll(marks).toEqual(["two"]);
  await press('.menu [data-act="layout-statement"]');
  await expect
    .poll(() => ed.source())
    .toMatch(
      /<section class="slide" data-layout="statement" id="slide-\w+">\s*<div class="box title"[^>]*text-align: center"><h1>Both<\/h1><\/div>\s*<\/section>/
    );
  // Undo: the layout, the word and the slide.
  for (let i = 0; i < 6 && (await ed.count("section.slide")) > 2; i++) {
    const was = await ed.source();
    await press('.deckbar [data-act="undo"]');
    await expect.poll(() => ed.source()).not.toBe(was);
  }
  expect(await ed.source()).not.toMatch(/<section[^>]* data-layout/);
}

/** The places in the deck's frame of what `selector` finds and shows there (in the editor, or `page`: on the page): [left, top, width, height]. */
const placesIn =
  (ed: Editor) =>
  (selector: string, page = false) =>
    ed.frame<number[][]>(
      `[...${page ? F : `${F}.querySelector("deck-editor").shadowRoot`}.querySelectorAll(${JSON.stringify(selector)})].filter((e) => e.getClientRects().length).map((e) => ((r) => [r.left, r.top, r.width, r.height].map(Math.round))(e.getBoundingClientRect()))`
    );

/**
 * The deck's editor in a window of a phone's size, upright and then on its side (the layout goes by the window's size;
 * the pointer here is a mouse), with the two slides the checks above leave: a title's and a heading's.
 */
async function runPhoneChecks(ed: Editor): Promise<void> {
  const was = ed.page.viewportSize()!;
  const places = placesIn(ed);
  const frame = () => ed.frame<number[]>("[innerWidth, innerHeight]");
  /** Each is 44 px or more from the one before it, along `axis` (0: a row, 1: a column), and all are in one line. */
  const fingers = (list: number[][], axis: 0 | 1) =>
    list.length > 1 &&
    list.every(
      (r, i) => !i || (r[axis] - list[i - 1][axis] >= 44 && r[1 - axis] + r[3 - axis] / 2 == list[0][1 - axis] + list[0][3 - axis] / 2)
    );
  const first = () => ed.frame<string>(`${F}.querySelector("section.slide .box").className`);

  // Upright: under the slide one row of tools, each a finger wide, inside the window; under it the small slides two wide, down to the window's end.
  await ed.page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(async () => (await places(".thumb")).map((r) => r[1])).toEqual([expect.any(Number), expect.any(Number)]);
  await expect
    .poll(async () => {
      const [[W, H], [slide], tools, [a, b], [film]] = [
        await frame(),
        await places("section.slide", true),
        await places(".dock .erga-btn"),
        await places(".thumb"),
        await places(".film"),
      ];
      const last = tools.at(-1)!;
      return {
        slide: slide[2] == W,
        row: fingers(tools, 0) && tools[0][1] >= slide[1] + slide[3] && last[0] + last[2] <= W,
        two: b[1] == a[1] && b[0] >= a[0] + a[2] && a[1] >= tools[0][1] + 44,
        end: film[1] + film[3] == H,
      };
    })
    .toEqual({ slide: true, row: true, two: true, end: true });
  // The first small slide dragged onto the place beside it lands there (in a column it could not); Undo, in the row, puts it back.
  const f = await pageAt(ed),
    [a, b] = await places(".thumb .pick");
  await hand(ed, f.x + a[0] + a[2] / 2, f.y + a[1] + a[3] / 2, f.x + b[0] + b[2] / 2, f.y + b[1] + b[3] / 2, 3);
  await expect.poll(first).toBe("box heading");
  await deckPress(ed, '.dock [data-act="undo"]');
  await expect.poll(first).toBe("box title");
  // A slide with nothing on it names the row's own button for text; Undo takes the slide back.
  await deckPress(ed, '.dock [data-act="layouts"]');
  await deckPress(ed, '.menu [data-act="layout-blank"]');
  await expect
    .poll(() =>
      ed.frame<string | null>(
        `((b) => (b.hidden ? null : b.textContent))(${F}.querySelector("deck-editor").shadowRoot.querySelector(".blank"))`
      )
    )
    .toBe("Tap T to add text");
  await deckPress(ed, '.dock [data-act="undo"]');
  await expect.poll(() => ed.count("section.slide")).toBe(2);

  // Typing with a finger for a pointer: Erga's row at the window's end is the one bar. The deck's own tools are away, and the small slides are right under the slide.
  // (The page's frame is a process of its own: the finger is set there.)
  const cdp = await ed.page
    .context()
    .newCDPSession(ed.page.frames().find((fr) => fr != ed.page.mainFrame() && /[?&]erga-edit/.test(fr.url()))!);
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  /** Erga's row: the top of it in the frame, or null while it does not show. */
  const row = () => ed.controls<number | null>(`((D) => (D.hidden ? null : D.getBoundingClientRect().top))(C.getElementById("dock"))`);
  const typing = async () => ({ tools: (await places(".dock .erga-btn")).length, row: (await row()) != null });
  await ed.clickEnd("h1");
  await deckPress(ed, '.dock [data-act="edit-text"]');
  await expect.poll(typing).toEqual({ tools: 0, row: true });
  await expect
    .poll(async () => {
      const [[slide], [a]] = [await places("section.slide", true), await places(".thumb")];
      return a[1] - (slide[1] + slide[3]);
    })
    .toBeLessThan(44);
  // Link in the row takes the keys to Erga's link bar: the row goes for it, and that is no end of the typing (the deck
  // took the keys from the address before, as from Done). Escape gives them back to the text.
  await ed.press("Shift+ArrowLeft");
  await ed.clickIn("erga-controls", '#dock [data-act="link"]');
  await expect.poll(() => ed.controls<boolean>(`C.activeElement?.id == "link-url"`)).toBe(true);
  await expect.poll(typing).toEqual({ tools: 0, row: false });
  expect(await ed.controls<boolean>(`C.activeElement?.id == "link-url"`)).toBe(true);
  await ed.press("Escape");
  await expect.poll(typing).toEqual({ tools: 0, row: true });

  // On its side, typing: the slide ends over Erga's row, so the caret is never under it.
  await ed.page.setViewportSize({ width: 844, height: 390 });
  await expect
    .poll(async () => {
      const [[slide], top, t] = [await places("section.slide", true), await row(), await typing()];
      // (Beside the list: the layout is the side's, not yet the one before the window turned.)
      return { ...t, beside: slide[0] >= 132, over: top != null && slide[1] + slide[3] <= top };
    })
    .toEqual({ tools: 0, row: true, beside: true, over: true });
  // Erga's key that puts the keyboard away ends the typing: the box stays, and the deck's tools are back, with Edit text.
  await ed.clickIn("erga-controls", '#dock [data-act="done"]');
  await expect
    .poll(() =>
      ed.frame<boolean>(
        `!!${F}.querySelector("deck-editor").shadowRoot.querySelector('.dock [data-act="edit-text"]')?.getClientRects().length`
      )
    )
    .toBe(true);
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false });
  await deckPress(ed, '.dock [data-act="done"]');

  // On its side: the list at the left, the slide down to the window's end, the tools in one column at the right.
  await expect
    .poll(async () => {
      const [[W, H], [slide], tools, [a, b]] = [
        await frame(),
        await places("section.slide", true),
        await places(".dock .erga-btn"),
        await places(".thumb"),
      ];
      return {
        list: b[0] == a[0] && b[1] > a[1] && a[0] + a[2] <= slide[0],
        slide: slide[1] + slide[3] >= H - 10,
        column: fingers(tools, 1) && tools[0][0] >= slide[0] + slide[2] && tools[0][0] + tools[0][2] <= W,
      };
    })
    .toEqual({ list: true, slide: true, column: true });

  await ed.page.setViewportSize(was);
  await expect.poll(() => places(".deckbar")).toHaveLength(1);
}

/** The buttons that show in a part of the deck's editor (".deckbar", ".menu"), by their acts. */
const acts = (ed: Editor, where: string) =>
  ed.frame<string[]>(
    `[...${F}.querySelector("deck-editor").shadowRoot.querySelectorAll('${where} [data-act]')].filter((b) => b.getClientRects().length).map((b) => b.dataset.act)`
  );

/**
 * A deck whose own edits have no set_layout, as one made before it: its bar has no arrow of layouts, and a slide's
 * menu no Layout…. (`write`: an agent's edit of the deck's api.js.)
 */
async function runOldDeckChecks(ed: Editor, write: (oldText: string, newText: string) => Promise<unknown>): Promise<void> {
  await write(
    "export default deck;",
    "export default { ...deck, edits: deck.edits.filter((e) => !/^(set_layout|several)$/.test(e.name)) };"
  );
  await ed.page.reload();
  await ed.loaded();
  await expect.poll(() => acts(ed, ".deckbar")).toEqual(["add-slide", "add-text", "undo", "redo", "present"]);
  await deckPress(ed, ".thumb.cur .more");
  await expect.poll(() => acts(ed, ".menu")).toContain("slide-dup");
  expect(await acts(ed, ".menu")).not.toContain("slide-layout");
  // Without the edit `several`, boxes are selected one at a time: a marquee over the slide selects none.
  const f = await pageAt(ed),
    r = await ed.frame<number[]>(
      `(({ left, top, width, height }) => [left, top, width, height])([...${F}.querySelectorAll("section.slide")].find((s) => s.getClientRects().length).getBoundingClientRect())`
    );
  await ed.drag(f.x + r[0] + r[2] * 0.02, f.y + r[1] + r[3] * 0.95, f.x + r[0] + r[2] * 0.9, f.y + r[1] + r[3] * 0.1, 1);
  expect(await ed.frame<number>(`${F}.querySelector("deck-editor").shadowRoot.querySelectorAll(".fr.sel").length`)).toBe(0);
}

linkJourney(
  s,
  "slides",
  '<div class="box title"',
  (link) => `<div class="box" data-erga-noedit style="left:30%;top:10%;width:40%">${link}</div><div class="box title"`,
  "deck-editor .fr.sel:not(.text)"
);
