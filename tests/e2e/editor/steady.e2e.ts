// E6, budget 11.5 s (tests/e2e/budget.ts). The risk it covers: Keys are lost while the page renders again; a browser
// extension, broken HTML or an edit on disk corrupts the document; a key typed in a page that waits for an agent's turn
// to end goes into the file away from the caret. In the editor, Esc at the question before a new conversation fades the
// controls and leaves the question.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { expect, journey, servers, test, until } from "../helpers/fixtures";
import { DISK_MS, F, openEditor, type Editor } from "../helpers/editor";
import { hold, holdLoads } from "../helpers/hold";
import { clickOn, pressOn } from "../helpers/press";
import { runTool, textOf } from "../helpers/tools";
import { WAIT_MS } from "../../../client/common/frame-swap";
import { FIX_REPORTED } from "../../../shared/page-report";
import {
  agentBox,
  agentPlays,
  checkNoEditControls,
  checkUndoCoherenceAndNoFlash,
  fixButton,
  lockNote,
  oldPageShows,
  pageStill,
  quietRoom,
} from "./steady-helpers";
import { asksFirst, newConversation } from "../agent/panel";

const s = await servers.main();

const fullOnNextSave = (ed: Editor) =>
  ed.frame(`{
      const store = Storage.prototype.setItem;
      Storage.prototype.setItem = function(k,v) {
        if (!k.startsWith("erga:carry:")) return store.call(this,k,v);
        Storage.prototype.setItem = store;
        throw new DOMException("full","QuotaExceededError");
      };
    }`);

journey("a page with parts of its own: keys go where the caret is", () => {
  let ed: Editor;

  // The page's own contenteditable box is text like any other. The editor did not save what a person typed in it.
  test("a demo’s controls run; the page’s editable box and a button’s label, from its pencil, keep their edits through a reload", async ({
    tab,
  }) => {
    ed = await openEditor(tab, s, "steady"); // page load 1
    await ed.clickEnd("#own");
    await ed.type(" XY");
    // A demo's controls do their job, and the page's script hears of it. They take no caret (Pete's report, 2026-12-21).
    const button = "[data-copy-key]";
    const click = async (selector: string) => {
      const at = await ed.rectOf(selector);
      await ed.click(at.x, at.y);
    };
    /** A caret to type at, in the element (the browser's selection can be in a control with no caret there). */
    const caretIn = (selector: string) =>
      ed.frame<boolean>(`(() => {
        const at = ${F}.getSelection().anchorNode, el = at?.nodeType == 3 ? at.parentElement : at;
        return !!el?.isContentEditable && ${F}.querySelector(${JSON.stringify(selector)}).contains(el);
      })()`);
    for (const control of ["#tab", button]) {
      await click(control);
      expect(await caretIn(control), control).toBe(false);
    }
    await ed.press("Enter");
    await ed.clickEnd("#sky");
    await click("#rain");
    await expect.poll(() => ed.textOf("#heard")).toBe("tab join join raintrue raintrue ");
    const before = await ed.source();
    // The tick goes into the file, and what the script wrote as it heard of it does not.
    expect(before).toContain('<input id="rain" type="checkbox" checked> Show rain</label> <span id="sky">Dry</span>');
    // The pencil beside a control edits its words.
    const at = await ed.rectOf(button);
    await ed.page.mouse.move(at.x, at.y);
    await expect.poll(() => ed.frame<boolean>(`${F}.querySelector("erga-label").hidden`)).toBe(false);
    await ed.frame(`(${F}.querySelector("#redraw").click(), true)`); // (A script that draws the button again.)
    await click("erga-label");
    expect(await ed.frame<string>(`getComputedStyle(${F}.activeElement).caretColor`), "one caret, the editor's").toBe("rgba(0, 0, 0, 0)");
    const fromEnd = `${F}.querySelector("erga-caret.on")?.getBoundingClientRect().left - ${F}.activeElement.getBoundingClientRect().right`;
    await expect.poll(() => ed.frame<boolean>(`Math.abs(${fromEnd}) < 3`)).toBe(true); // (At the words' end.)
    await ed.type(' "now"');
    const after = before.replace('"Join the hike"', JSON.stringify('Join the hike "now"'));
    expect(await ed.textOf(button)).toBe('Join the hike "now"');
    expect(await ed.source()).toBe(after);
    await ed.press("ControlOrMeta+z");
    expect(await ed.textOf(button)).toBe("Join the hike");
    expect(await ed.source()).toBe(before);
    await ed.press("ControlOrMeta+Shift+z");
    // While its words are edited, a press on the button's edge does not run it.
    await ed.frame(`(() => { ${F}.querySelector(${JSON.stringify(button)}).style.padding = "0 30px"; return true; })()`);
    const edge = await ed.rectOf(button, 0.02);
    await ed.click(edge.x, edge.y);
    expect(await caretIn(button)).toBe(true);
    await ed.press("Enter");
    await click("#redraw");
    expect(await ed.textOf(button)).toBe('Join the hike "now"');
    expect(await ed.textOf("#heard")).toBe("tab join join raintrue raintrue ");
    await ed.frame(`(${F}.querySelector(${JSON.stringify(button)}).focus(), true)`);
    await ed.press("F2");
    await ed.press("ControlOrMeta+a");
    await ed.type("Go");
    expect(await ed.textOf(button)).toBe("Go");
    await ed.press("ControlOrMeta+z");
    await ed.press("Escape");
    expect(await ed.source()).toBe(after);
    // Two labels in one control: while one is edited, a press on the other edits that one.
    await ed.frame(`(${F}.querySelector("[data-copy-key=other]").parentElement.focus(), true)`);
    await ed.press("F2");
    await click("[data-copy-key=day]");
    await ed.type("!");
    await expect.poll(() => ed.source()).toMatch(/"day": "\w*!\w*"/);
    await ed.press("ControlOrMeta+z");
    await ed.press("Escape");
    expect(await ed.source()).toBe(after);
    expect(await ed.textOf("#heard")).toBe("tab join join raintrue raintrue ");
    await tab.page.reload(); // page load 2: the journey goes on in it
    await ed.loaded();
    expect(await ed.textOf(button)).toBe('Join the hike "now"');
    expect(await ed.textOf("#own")).toBe("Own editable XY");
    await ed.settle();
  });

  // An extension (as Grammarly did) wraps some of a paragraph's text in its own <span>. The keys typed after it were lost.
  test("keys typed after an extension wraps a word in a <span> show in the paragraph", async () => {
    await ed.clickEnd("#last");
    await ed.type("12");
    await ed.frame(
      `(() => { const t = ${F}.getElementById("last").firstChild, r = ${F}.createRange(); r.setStart(t, 1); r.setEnd(t, 3); const s = ${F}.createElement("span"); s.className = "gr_ gr-alert"; r.surroundContents(s); return true; })()`
    );
    await ed.type("34");
    await until(
      async () => (await ed.textOf("#last")) == "Last paragraph.1234",
      3000,
      "the paragraph shows the keys",
      () => ed.textOf("#last")
    );
  });

  // An extension wraps a whole text node in its own <span>: the node is still the editor's, so the keys go into it.
  test("keys typed after an extension wraps a whole text node in a <span> go into that node", async () => {
    await ed.clickEnd("#last");
    await ed.frame(
      `(() => { const t = ${F}.getElementById("last").firstChild, s = ${F}.createElement("span"); s.className = "ext"; t.before(s); s.append(t); return true; })()`
    );
    await ed.type("56");
    await until(
      async () => (await ed.textOf("#last")) == "Last paragraph.123456",
      3000,
      "the paragraph shows the keys",
      () => ed.textOf("#last")
    );
    expect(await ed.frame<string>(`${F}.querySelector("#last .ext")?.textContent ?? ""`)).toBe("Last paragraph.123456");
  });

  // With a <div> that an extension added to the body, Tab loaded the page again, and the key typed while it loaded was
  // lost. A person types right after Tab and does not wait.
  test("a key right after Tab is kept when an extension has put a <div> in the page", async () => {
    await ed.press("Enter");
    await ed.type("- One");
    await ed.press("Enter");
    await ed.type("Two");
    await ed.frame(`(${F}.body.appendChild(${F}.createElement("div")), true)`);
    await ed.press("Tab");
    await ed.type("x");
    await ed.idle();
    await until(
      async () => (await ed.textOf("li li")) == "Twox",
      3000,
      "the nested item shows the key",
      () => ed.textOf("ul")
    );
  });

  test("text typed in the page's own contenteditable box marked data-erga-noedit shows, and the file does not change", async () => {
    const before = await ed.source();
    await ed.clickEnd("#scratch p");
    await ed.type(" XY");
    await expect.poll(() => ed.textOf("#scratch")).toBe("Scratch XY");
    expect((await ed.alerts()).view).toBe("none");
    await ed.settle();
    expect(await ed.source()).toBe(before);
    // The text around it still edits.
    await ed.clickEnd("#last");
    await ed.type("!");
    await expect.poll(() => ed.source()).toContain("Last paragraph.123456!</p>");
  });

  test("selecting inside data-erga-noedit shows no style bar, link bar, slash menu or comment, keeps browser selection, and real text still gets the bar", async () => {
    await checkNoEditControls(ed);
  });

  test("Enter at the end of a block with an id: the new block has its class but not its id, and typing goes in it", async () => {
    await ed.clickEnd("#target");
    await ed.press("Enter");
    await ed.type("new");
    await expect.poll(() => ed.source()).toContain(`<p id="target" class="lead">A block with an id.</p>\n<p class="lead">new</p>`);
    expect(await ed.count("[id=target]")).toBe(1);
  });

  // An agent changed only the style of the demos that the page's script mounts on load (a shadow root in a no-edit
  // div), each in its own place: the open editor put new, empty divs in their place, and the demos were gone until a
  // reload (2026-12-15).
  test("an agent's edit to the style of two mounted demos shows in place: what the script mounted stays", async () => {
    const shows = () =>
      ed.frame<string[]>(`[...${F}.querySelectorAll(".mount")].map((m) => m.style.marginTop + " " + m.shadowRoot?.textContent)`);
    expect(await shows()).toEqual(["4px Demo m1", "4px Demo m2"]);
    const edits = ["m1", "m2"].map((id) => {
      const open = `<div class="mount" id="${id}" data-erga-noedit style="margin:4px auto">`;
      return { oldText: open, newText: open.replace("4px", "20px") };
    });
    const done = await runTool(s.root, "edit", { document: new URL(ed.address).pathname, path: "index.html", edits });
    expect(done.ok, done.error).toBe(true);
    await expect.poll(shows).toEqual(["20px Demo m1", "20px Demo m2"]);
  });

  // A page's script drew the caret's block again (a row of a list that it keeps). The caret then was in a node that
  // is no longer on the page: each key raised "WrongDocumentError: Failed to execute 'comparePoint' on 'Range'", and
  // was lost.
  test("keys after the page's script draws the caret's block again raise no error, and go into the next text", async ({ tab }) => {
    await ed.frame(`(() => { const p = ${F}.querySelector("p.lead:not([id])"); p.replaceWith(p.cloneNode(true)); return true; })()`);
    // Real keys: the editor looks at the caret a frame after each key goes down. (The first key finds the caret
    // between two blocks: the editor may refuse it, with a notice.)
    await tab.page.keyboard.press("x");
    await expect.poll(() => ed.caretIn(".free")).toBe(true);
    await tab.page.keyboard.press("y");
    await expect.poll(() => ed.source()).toMatch(/<p class="free">x?yTotal: /);
    expect(tab.errors).toEqual([]);
  });

  test("a change to the page's stylesheet reaches the page, and the page still edits", async () => {
    appendFileSync(join(ed.dir, "style.css"), "\nh1 { letter-spacing: 3px; }\n");
    await expect.poll(() => ed.frame<string>(`getComputedStyle(${F}.querySelector("h1")).letterSpacing`)).toBe("3px");
    // (The page is made afresh for a stylesheet that changes.)
    await ed.loaded();
    await ed.settle();
    await ed.clickEnd("h1");
    await ed.type("!");
    await expect.poll(() => ed.source()).toContain("<h1>Page parts!</h1>");
  });

  // A demo's buttons are often a <div> with a click handler: each click on one said, in the problems, that the part was not
  // editable by hand. A click there does what the page does, and the editor says nothing.
  test("clicks on a demo's controls, a no-edit part and a locked paragraph raise nothing; typing there changes nothing, and the paragraph beside it still edits", async () => {
    const before = await ed.source();
    const press = await ed.rectOf(".press", 0.5);
    for (let i = 0; i < 3; i++) await ed.click(press.x, press.y);
    await expect.poll(() => ed.textOf("#presses")).toBe("3");
    for (const sel of [".fixed p", ".typo p", "#now"]) {
      const r = await ed.rectOf(sel, 0.3);
      await ed.click(r.x, r.y);
      await ed.type("xyz");
    }
    await ed.settle();
    expect(await ed.source()).toBe(before);
    await ed.clickEnd(".free");
    await ed.type("!");
    await expect.poll(() => ed.source()).toContain("items.!</p>");
    expect((await ed.alerts()).view).toBe("none");
  });

  test("the agent stops on an error while its panel is closed: an alert says so, and its Show opens the panel", async () => {
    await ed.openAgent();
    // The message is slow on its way to the server: it gets there when the panel is closed, and the agent's error
    // comes then. (Before, the error came 1 s after the message, and the step waited for that second.)
    const toAgent = await hold(ed.page, { url: /\/api\/agent(\?|$)/, method: "POST" });
    await agentPlays(ed, [{ error: "overloaded" }]);
    // (The panel's key, as it still slides in: a press on its close button waits until the panel has stopped.)
    await ed.page.keyboard.press("ControlOrMeta+j");
    await expect.poll(() => ed.eval<boolean>(`document.body.classList.contains("agent-open")`)).toBe(false);
    await toAgent.end();
    const stopped = {
      title: "Your agent stopped",
      count: "",
      detail: 'Agent · overloaded. Say "go on" to try again.',
      rows: [],
      buttons: ["Show"],
    };
    await expect.poll(async () => (await ed.alerts()).alerts).toEqual([stopped]);
    // (pressOn: Playwright's click waits first until the card, which comes in, has stopped.)
    await pressOn(ed.page, '#alerts .alert [data-action="show"]');
    await expect.poll(() => ed.eval<boolean>(`document.body.classList.contains("agent-open")`)).toBe(true);
    expect((await ed.alerts()).view).toBe("none");
    expect(await ed.eval<string>(`document.querySelector("#agent-log .msg-error").textContent`)).toBe(
      'overloaded. Say "go on" to try again.'
    );
  });

  // An agent added a script to the page's head (a change that the page can't show in place: it loads again at the
  // turn's end), then changed a paragraph, in the same turn. The second change went into the page by the places that the
  // text had before the first: the paragraph showed text from beside it ('lass="lede">People with a role of their ').
  // And a key typed in the page meanwhile went into the file as many characters before its place as the script is
  // long ('Z<p id="last">Last paragraph.').
  test("an agent changes the page's head, then a paragraph, in one turn: the paragraph shows no other text, and keys typed meanwhile go where the caret is; the page then shows both, and edits", async ({
    tab,
  }) => {
    const WAS = "A block with an id.",
      NOW = "The block with an id.",
      SCRIPT = "<script>window.note = 1</script>";
    await agentPlays(ed, [
      {
        tool: "edit",
        args: { path: "index.html", edits: [{ oldText: "<title>Page parts</title>", newText: `<title>Page parts</title>${SCRIPT}` }] },
      },
      { tool: "edit", args: { path: "index.html", edits: [{ oldText: WAS, newText: NOW }] } },
      { text: "Done.", delay: 12_000 },
    ]);
    await until(
      () => ed.frame<boolean>(`ergaFrame.page.state.doc.toString().includes("${NOW}")`),
      10_000,
      "the page's editor has both changes"
    );
    expect([WAS, NOW]).toContain(await ed.textOf("#target"));
    // The page waits for the turn's end. Keys typed in it go where the caret is, and the page loads again for them.
    expect(await ed.frame<boolean>(`ergaFrame.page.stale`)).toBe(true);
    await ed.clickEnd("#last");
    for (const key of "ZY") await tab.page.keyboard.press(key);
    await until(
      () => ed.frame<boolean>(`/<p id="last">[^<]*ZY<\\/p>/.test(ergaFrame.page.state.doc.toString())`),
      5000,
      "the keys are at the end of the last paragraph, in the file",
      () => ed.frame<string>(`ergaFrame.page.state.doc.toString().match(/.{40}Z.{0,40}/s)?.[0]`)
    );
    await expect.poll(() => ed.textOf("#target"), { timeout: 10_000 }).toBe(NOW);
    expect(await ed.frame<number>(`window.note`), "the page loaded again: the agent's script ran").toBe(1);
    // The turn ends (the person starts a new conversation), and the page edits.
    await newConversation(ed.page);
    await ed.loaded();
    await ed.clickEnd("#target");
    await tab.page.keyboard.press("!");
    await expect.poll(() => ed.disk(), { timeout: DISK_MS }).toContain(`${NOW}!</p>`);
    expect(ed.disk()).toContain(SCRIPT);
    expect(ed.disk()).toMatch(/<p id="last">[^<]*ZY<\/p>/);
  });

  // A click in the old page took the focus, and the keys after it were lost (the live check's lost word: oldPageShows).
  // And a click in the new page before its editor's script ran was undone as the editor started: it put back the caret
  // that it carried, and the keys after the click went there (the gate's "The block with an id.!67"). A key before the
  // click goes where the caret was, and can move the page: the click is where it was on the page as it was clicked.
  test("a key, a click and keys while the old page still shows over the one that loads again: every key is in the text, each where it was typed", async ({
    tab,
  }) => {
    const r = await ed.rectOf("#last", 0.98);
    const script = await holdLoads(tab.page, /\/erga\/room\.js/);
    const show = await oldPageShows(ed);
    await ed.page.keyboard.press("5");
    await ed.page.mouse.click(r.x + 2, r.y);
    for (const key of "67") await ed.page.keyboard.press(key);
    await ed.rawKey({ key: "+", code: "Digit8", windowsVirtualKeyCode: 56 }, ["ControlOrMeta", "Shift"]);
    script.release();
    await show();
    // The shortcut held by the reader applies to the clicked paragraph, separately from those letters.
    expect(await ed.count("ul > li#last")).toBe(1);
    expect(await ed.page.locator("#btn-zoom").textContent()).toBe("100%");
    await ed.press("ControlOrMeta+z");
    await expect.poll(() => ed.disk(), { timeout: DISK_MS }).toMatch(/id\.!5<\/p>[^]*<p id="last">[^<]*!ZY67<\/p>/);
    // The editor has the keys and presses from now on: nothing is held for it any more.
    await ed.page.frameLocator("#frame").locator("#last").click();
    expect(await ed.frame<number>(`window.__ergaReader.keys.held.length`)).toBe(0);
  });

  // The page's own box (data-erga-noedit) takes its own keys, also while the page that loads again waits for its editor.
  test("keys in the page's own box while the page that loads again waits for its editor's script go in the box", async ({ tab }) => {
    const before = await ed.source();
    const script = await holdLoads(tab.page, /\/erga\/room\.js/);
    const show = await oldPageShows(ed);
    const page = ed.page.frameLocator("#frame");
    await page.locator("#scratch p").click();
    await ed.page.keyboard.press("Q");
    // A field of the page's own (one that its script made) takes its presses and keys too.
    await page.locator("body").evaluate((b) => b.append(Object.assign(document.createElement("input"), { id: "field" })));
    await page.locator("#field").click();
    await ed.page.keyboard.press("W");
    script.release();
    await show();
    await expect.poll(() => ed.textOf("#scratch")).toContain("Q");
    expect(await page.locator("#field").inputValue()).toBe("W");
    // The presses were the page's: the field keeps the focus as the editor comes.
    expect(await page.locator("body").evaluate(() => document.activeElement?.id)).toBe("field");
    await page.locator("#field").evaluate((f) => f.remove());
    await ed.settle();
    expect(await ed.source()).toBe(before);
  });

  test("when the tab cannot keep the editor for a reload, the page stays, the next keys go in once and Undo works", async () => {
    await ed.clickEnd("#own");
    const before = await ed.textOf("#own");
    const start = await ed.frame<number>("performance.timeOrigin");
    await ed.type(" keep");
    await fullOnNextSave(ed);
    await ed.frame(`ergaFrame.page.render()`);
    for (const key of "123") await ed.page.keyboard.press(key);
    await expect.poll(async () => (await ed.alerts()).alerts.map((a) => a.title), { timeout: 1800 }).toContain("This page stayed open");
    expect(await ed.frame<number>("performance.timeOrigin")).toBe(start);
    await expect.poll(() => ed.textOf("#own")).toBe(before + " keep123");
    await ed.press("ControlOrMeta+z");
    await expect.poll(() => ed.textOf("#own")).toBe(before);
  });
});

journey("a deck that changes on disk and by an agent while the person types", () => {
  let ed: Editor;
  /** The text of the slide's paragraph (1 to 3): the page shows one slide, and holds all. */
  const para = (n: number) => ed.textOf(`.slide:nth-of-type(${n}) p`);
  const TITLE = ".current h1";
  /** Whether the agent is at work: its round button says so. */
  const working = (ed: Editor) => ed.eval<boolean>(`document.getElementById("agent-fab").classList.contains("busy")`);
  let room: Awaited<ReturnType<typeof quietRoom>>;

  // Pete saw "Applying change set to a document with the wrong length" while he edited his deck: an edit from outside
  // that came while the page loaded again went to the new page twice.
  test("an edit on disk and keys while the page loads again: no error, and the file ends with the edit and every key", async ({ tab }) => {
    room = await quietRoom(tab.page);
    ed = await openEditor(tab, s, "deck"); // the journey's one page load
    await ed.press("Escape");
    await ed.press("ArrowRight");
    await ed.press("ArrowRight");
    await ed.clickEnd(TITLE);
    await ed.type(" one");
    await ed.idle();
    // The page loads slowly, as on a real network: the edit on disk comes while it loads. It takes longer than the
    // viewer waits for a new page (frame-swap.ts): until it comes, that wait takes no time.
    await ed.eval(
      `window.__setTimeout = window.setTimeout; window.setTimeout = (f, ms, ...a) => window.__setTimeout(f, ms == ${WAIT_MS} ? 0 : ms, ...a)`
    );
    const load = await holdLoads(tab.page, /\/d\/[^/]+\/files\/index\.html/);
    // The page made afresh, as for a change the editor can't patch in: it loads again.
    await ed.frame(`ergaFrame.page.render()`);
    // (The old page has handed its state over, and asked for the new one: it stays until the new one comes.)
    await until(() => load.asked() > 0, 5000, "the page asks for the new page");
    ed.write(ed.disk().replace("The arrows move between slides.", "The arrows move between slides, and the disk edits."));
    await until(() => ed.frame<boolean>(`ergaFrame.collab.current().includes("the disk edits")`), DISK_MS, "the room has the edit on disk");
    // The person types on while the page loads.
    await ed.type(" two");
    // The first snapshot fit, but adding the last keys exceeds the quota.
    await fullOnNextSave(ed);
    // (From now on the page loads at once, and the viewer waits as long as it does.)
    await ed.eval(`window.setTimeout = window.__setTimeout`);
    load.release();
    await ed.loaded();
    await ed.type(" three");
    await ed.idle();
    await ed.shows(`
      # Third slide one two three|

      The last one.
    `);
    expect(tab.errors.filter((e) => /wrong length|RangeError/.test(e))).toEqual([]);
    await until(
      () => ed.disk().includes("Third slide one two three") && ed.disk().includes("the disk edits"),
      DISK_MS,
      "the file has both"
    );
    expect(await para(1), "the first slide has the edit on disk").toContain("the disk edits");
  });

  // A key that a person pressed after the new page was up, and before its editor's script ran, was lost: the new
  // page had the keys, and nothing in it held them ("abcefg", with no "d").
  test("keys pressed while the page that loads again waits for its editor's script: every key is in the text", async ({ tab }) => {
    // The next page's editor's script comes slowly, as on a real network: the page is up before it.
    const script = await holdLoads(tab.page, /\/erga\/room\.js/);
    await ed.frame(`ergaFrame.page.render()`);
    await until(() => script.asked() > 0, 5000, "the new page asks for its editor's script");
    // (The new page is up: the viewer gave it the keys.)
    await until(() => ed.eval<boolean>(`document.activeElement?.id == "frame"`), 5000, "the new page has the keys");
    for (const key of "45") await tab.page.keyboard.press(key);
    script.release();
    await ed.loaded();
    await ed.idle();
    await ed.shows(`
      # Third slide one two three45|

      The last one.
    `);
    // (The title as it was, for the steps after this one.)
    await ed.press("Backspace");
    await ed.press("Backspace");
    await ed.shows(`
      # Third slide one two three|

      The last one.
    `);
  });

  // Pete's tab froze while a bridge saved index.html (2026-12-15, 9:29 PT): the page loaded again while the document's
  // room was busy for 18 s, and the new page's editor waited for the room before it took a key.
  test("keys while the page loads again and its room doesn't answer: the new page takes them from this browser's copy, and none is lost", async () => {
    room.quiet();
    await ed.frame(`ergaFrame.page.render()`);
    for (const key of "78") await ed.page.keyboard.press(key);
    await expect.poll(() => ed.textOf(TITLE), { timeout: 5000 }).toBe("Third slide one two three78");
    room.speak();
    await ed.type("9");
    await ed.idle();
    await until(() => ed.disk().includes("Third slide one two three789"), DISK_MS, "the file has every key");
    for (let i = 0; i < 3; i++) await ed.press("Backspace");
    await ed.shows(`
      # Third slide one two three|

      The last one.
    `);
  });

  test("typing and a disk edit at once: both survive, unmarked; ⌘Z takes back the typing only, ⌘⇧Z brings it back", async () => {
    await ed.clickEnd(TITLE);
    await ed.type(" now");
    await ed.watchMarks();
    ed.write(ed.disk().replace("Space and Page Down go on too.", "Space and Page Down went on."));
    await until(
      async () => (await para(2)) == "Space and Page Down went on.",
      DISK_MS,
      "the disk's edit shows",
      async () => ({ second: await para(2), title: await ed.textOf(TITLE) })
    );
    expect(await ed.seenMarks()).toEqual([]);
    await expect.poll(() => ed.disk(), { timeout: DISK_MS }).toMatch(/Page Down went on\.[\s\S]* now<\/h1>/);
    expect(await ed.textOf(TITLE)).toMatch(/ now$/);
    expect(await para(2)).toBe("Space and Page Down went on.");
    await ed.press("ControlOrMeta+z");
    await expect.poll(() => ed.textOf(TITLE)).not.toMatch(/ now$/);
    expect(await para(2)).toBe("Space and Page Down went on.");
    await ed.press("ControlOrMeta+Shift+z");
    await expect.poll(() => ed.textOf(TITLE)).toMatch(/ now$/);
  });

  test("a diagram added on disk shows up without a reload, and the page still edits", async () => {
    // (The file has the step before's last change: the edit below is the only one on disk.)
    await until(() => ed.disk().includes("three now</h1>"), DISK_MS, "the file has the title");
    const loaded = await ed.frame<number>(`performance.timeOrigin`);
    ed.write(
      ed
        .disk()
        .replace(
          "<h1>Third slide",
          `<svg id="diagram" width="80" height="20"><rect width="80" height="20" fill="#c00"/></svg><h1>Third slide`
        )
    );
    await expect.poll(() => ed.frame<boolean>(`!!${F}.getElementById("diagram")`), { timeout: DISK_MS }).toBe(true);
    await expect.poll(() => ed.count("[data-erga-text]")).toBeGreaterThanOrEqual(6);
    await ed.settle();
    await ed.clickEnd(TITLE);
    await ed.type("!");
    await expect.poll(() => ed.textOf(TITLE)).toBe("Third slide one two three now!");
    expect(await ed.frame<number>(`performance.timeOrigin`), "the page is the one that was there").toBe(loaded);
  });

  test("while an agent edits the source, and makes a page's own edit (call_edit), the page stays editable, with no lock, and concurrent typing merges without reload", async () => {
    const loaded = await ed.frame<number>(`performance.timeOrigin`);
    await ed.openAgent();
    // The agent's run: an edit of the source, a page's own edit, then a long thought. The person types while it runs,
    // and ends it below (a new conversation).
    await agentPlays(ed, [
      {
        tool: "edit",
        args: { path: "index.html", edits: [{ oldText: "<h1>First slide</h1>", newText: "<h1>First slide</h1><h2>From the agent.</h2>" }] },
      },
      {
        tool: "edit",
        args: {
          op: "call_edit",
          path: "index.html",
          edit: "replace_text",
          input: { selector: ".slide:nth-of-type(2) h1", find: "Second", text: "Middle" },
        },
      },
      { text: "Done.", delay: 12_000 },
    ]);
    await expect.poll(() => ed.count(".slide h2")).toBe(1);
    await expect.poll(() => ed.textOf(".slide:nth-of-type(2) h1")).toBe("Middle slide");
    // No read-only lock: the page stays editable while the agent works and concurrent edits merge cleanly.
    expect(await working(ed)).toBe(true);
    expect(await lockNote(ed)).toBe("");
    expect(await ed.frame<boolean>(`${F}.body.isContentEditable`)).toBe(true);
    await ed.clickEnd(TITLE);
    await ed.type("?");
    await expect
      .poll(() => ed.disk(), { timeout: DISK_MS })
      .toMatch(
        /<h1>First slide<\/h1><h2>From the agent\.<\/h2>[\s\S]*<h1>Middle slide<\/h1>[\s\S]*<h1>Third slide one two three now!\?<\/h1>/
      );
    expect(await ed.frame<number>(`performance.timeOrigin`), "no reload during agent source edit").toBe(loaded);
    expect(await working(ed)).toBe(true);
    // The new conversation that ends it asks first: in the editor too, Esc is the question's (panel.ts; a phone's: G1).
    await asksFirst(ed.page);
    await until(async () => !(await working(ed)), 10_000, "the agent's turn ends");
  });

  test("undo/redo on a script-revealed element updates in the same frame, saves with zero node replacements, and matches the file", async () => {
    await checkUndoCoherenceAndNoFlash(ed);
  });
});

journey("a broken page says what is wrong, all of it in one card", () => {
  let ed: Editor;
  const titles = async () => (await ed.alerts()).alerts.map((a) => a.title).sort();

  test("a broken page says what's wrong by itself: both problems in one card, each with a button to have the agent fix it, and one for all", async ({
    tab,
  }) => {
    // The page's script error is the point.
    ed = await openEditor(tab, s, "broken", { allowErrors: true }); // the journey's one page load
    await expect.poll(titles).toEqual(["The page's script hit an error", "The stylesheet “missing.css” didn't load"]);
    // The buttons are off ("Connecting to the agent…") until the agent's state comes, which can be after the page's problems.
    await expect.poll(async () => (await ed.alerts()).alerts.map((a) => a.buttons)).toEqual([["Fix with agent"], ["Fix with agent"]]);
    const shown = await ed.alerts();
    expect([shown.view, shown.head, shown.all]).toEqual(["card", "2 problems", true]);
    expect(shown.alerts.find((a) => /script/.test(a.title))!.detail).toMatch(
      /^Page · .*drawTheChart is not defined \(index\.html, line \d+\)$/
    );
    // Was a bug: the agent, asked about the error, read the page's console, found no word of the card's, and asked the
    // person what it said. It reads each problem as the card says it: in page_log's console, and with a typed message.
    const said = shown.alerts.map((a) => `${a.title}\n${a.detail}`);
    const log = await runTool(s.root, "page_log", { document: new URL(tab.page.url()).pathname, kind: "console", pattern: "problem card" });
    for (const problem of said) expect(textOf(log.result)).toContain(`error (problem card): ${problem}\n`);
    const note = await ed.eval<string>(`window.ergaPage.agentContext()`);
    expect(note).toContain("The editor shows the user 2 problems now");
    for (const problem of said) expect(note).toContain(`<page-report>\n${problem}\n</page-report>`);
  });

  test("Ctrl+S while the problems show: “Saved” shows over the card, in its own place, and the problems stay; typed text goes into the page", async () => {
    await ed.clickEnd("h1");
    await ed.press("ControlOrMeta+s");
    await expect.poll(async () => (await ed.toast()).shown).toBe(true);
    expect((await ed.toast()).text).toMatch(/^Saved/);
    const gap = await ed.eval<number>(
      `document.querySelector("#alerts .alerts-card").getBoundingClientRect().top - document.getElementById("toast").getBoundingClientRect().bottom`
    );
    expect(gap).toBeGreaterThanOrEqual(0);
    await ed.type("!");
    await expect.poll(() => ed.source()).toContain("<h1>Something is off here!</h1>");
    // The confirmation goes by itself; both problems are still there.
    await expect.poll(async () => (await ed.toast()).shown).toBe(false);
    expect((await ed.alerts()).head).toBe("2 problems");
  });

  test("a problem's Fix with agent asks the agent, takes only its own alert off, and the card shows beside the agent's panel", async () => {
    // Was a bug: news drew the card again (a new alert, or the agent's state, which its panel reads as its socket
    // opens), with new buttons. A click whose press was on the old button and whose release was on the new one did
    // nothing. Here the agent's state comes during the press: the card waits for the release (client/common/pressed.ts).
    await ed.eval(
      `(document.addEventListener("mousedown", () => window.dispatchEvent(new Event("erga:agent-state")), { capture: true, once: true }), true)`
    );
    // (clickOn: the press is checked as it lands, and made again if it missed.)
    const sent = ed.page.waitForRequest((r) => r.method() == "POST" && new URL(r.url()).pathname.endsWith("/api/agent"));
    await clickOn(ed.page, await fixButton(ed, /stylesheet/));
    await expect.poll(async () => (await agentBox(ed)).sent).toBe(1);
    expect(await ed.eval<string>(`document.querySelector(".msg-user").textContent`)).toBe(FIX_REPORTED);
    // The prompt is the shell's own words; the problem goes with it as a report, which the agent reads as data.
    const body = JSON.parse((await sent).postData() ?? "{}") as { text: string; context: string };
    expect(body.text).toBe(FIX_REPORTED);
    expect(/<page-report>\n([\s\S]*)\n<\/page-report>/.exec(body.context)?.[1]).toMatch(
      /^The stylesheet “missing\.css” didn't load\nPage · The page may not look or work as it should\.\nThe page refers to the stylesheet “missing\.css”/
    );
    expect(await titles()).toEqual(["The page's script hit an error"]);
    // Beside the agent's panel, not under it (the panel slides in).
    await expect
      .poll(() =>
        ed.eval<boolean>(
          `document.querySelector("#alerts .alerts-card").getBoundingClientRect().left >= document.getElementById("agent").getBoundingClientRect().right`
        )
      )
      .toBe(true);
    await pageStill(ed);
  });

  test("one click on × closes the problem that is left; when the page loads again, it does not come back, and the one the agent was asked to fix, still there, does", async () => {
    await pressOn(ed.page, "#alerts .alerts-close");
    expect((await ed.alerts()).view).toBe("none");
    // (The agent's panel had the focus: the text takes it back.)
    await ed.clickEnd("h1");
    await ed.type("?");
    await expect.poll(() => ed.source()).toContain("<h1>Something is off here!?</h1>");
    // The page made afresh: its script throws again, and its stylesheet fails again.
    await ed.frame(`ergaFrame.page.render()`);
    await ed.loaded();
    await until(() => ed.frame<boolean>(`document.readyState == "complete"`), 5000, "the page has loaded, with its problems");
    await ed.settle();
    await expect.poll(titles).toEqual(["The stylesheet “missing.css” didn't load"]);
  });
});
