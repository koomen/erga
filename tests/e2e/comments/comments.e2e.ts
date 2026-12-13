// Comments on a document: a person comments on a selection in the editor (the box, reply, resolve, undo, edit, a
// phone's sheet), asks their agent with @erga, which runs at once, and a person who "Can comment" comments from the viewer and can change
// no text. The page shows a comment's highlight as "{...}" in the visible snapshot: a CSS highlight, never in its HTML.
import { agentClosed, expect, goto, journey, servers, settle, test, until } from "../helpers/fixtures";
import { editor, openEditor, type Editor } from "../helpers/editor";
import { hold } from "../helpers/hold";
import { newToken } from "../helpers/new-token";
import { clickOn } from "../helpers/press";
import { runTool } from "../helpers/tools";
import { secondPage } from "../sync/room";
import {
  boxFocused,
  cards,
  clickBox,
  conversation,
  onScreen,
  scrollOf,
  selectText,
  signIn,
  slotOnScreen,
  theBox,
  threadsOf,
  unique,
} from "./comments";
import { zoom } from "../editor/caret-helpers";

const s = await servers.main();

const TEXT = "We go to Lisbon in May, before the crowds.";
/** The owner's thread, as its card shows it after each step. */
const ASKED = "T tester now June is cheaper? T tester now Or July.";

journey("comments in the editor", () => {
  let ed: Editor;
  /** The document's id, and the id of the thread on "Lisbon in May". */
  let id = "";
  let thread = "";
  /** The tab's size, before the phone's. */
  let wide = { width: 0, height: 0 };
  const cy = unique("cy");

  test("the new comment's box is Erga's, over its card: one line high, it grows as the text wraps; Esc closes it, and nothing is sent", async ({
    tab,
  }) => {
    // (Real time: "Resolved · Undo" stays for 6 s, and for 0.6 s at the tests' usual speed.)
    // A window of 1440 px, and a page with a column of 40rem: room for the rail beside it, at 100%.
    await tab.page.setViewportSize({ width: 1440, height: 900 });
    ed = await openEditor(tab, s, "column", { timescale: 1 }); // the one page load of this journey
    wide = tab.page.viewportSize()!;
    id = (await ed.eval<string>(`document.querySelector('meta[name="erga-base"]').content`)).replace(/^\/d\//, "");
    await ed.clickEnd("p");
    await ed.idle();
    await ed.type(TEXT);
    for (let i = 0; i < 20; i++) await ed.press("ArrowLeft");
    for (let i = 0; i < 13; i++) await ed.press("Shift+ArrowLeft");
    await ed.shows(`
      We go to [Lisbon in May], before the crowds.
    `);
    await ed.press("ControlOrMeta+Alt+m");
    await expect.poll(() => cards(ed)).toEqual(["T tester"]);
    // The box is the window's, not the page's (the page's scripts can't reach it), in the card's place for it.
    await boxFocused(ed, "Comment");
    expect(await ed.comments<number>(`C.querySelectorAll("textarea").length`)).toBe(0);
    await ed.type("@");
    await ed.press("Enter");
    expect((await theBox(ed))!.value).toBe("@agent ");
    await ed.type("@");
    await ed.press("Escape");
    expect((await theBox(ed))!.value).toBe("@agent @");
    await ed.press("ControlOrMeta+a");
    await ed.type("Or five?");
    const one = (await theBox(ed))!;
    expect(one.value).toBe("Or five?");
    expect(await ed.frame<string>("document.querySelector('p').textContent")).not.toContain("five");
    expect(one.rect).toEqual(await slotOnScreen(ed));
    // One line, with the box's padding and border (5 + 5 + 2) and the text's own (3 + 3): no more.
    expect(one.lines.box - one.lines.line).toBeLessThanOrEqual(18);
    expect(Math.abs(one.lines.boxMid)).toBeLessThanOrEqual(1);
    expect(Math.abs(one.lines.goMid)).toBeLessThanOrEqual(1);
    // Text that wraps: the box grows a line at a time, and so does its place in the card.
    await tab.page.keyboard.insertText(" We could fly out on the Saturday instead, and come back on the Thursday after.");
    await until(async () => (await theBox(ed))!.lines.box >= one.lines.box + one.lines.line, 5_000, "the box grows by a line");
    await expect.poll(async () => (await slotOnScreen(ed)).height).toBe((await theBox(ed))!.rect.height);

    await ed.press("Escape");
    await expect.poll(() => cards(ed)).toEqual([]);
    expect(await theBox(ed)).toBeNull();
    expect(await threadsOf(s.root, id)).toEqual([]);
    await ed.shows(`
      We go to [Lisbon in May], before the crowds.
    `);
  });

  test("⌘⌥M on a selection, then Enter: the comment's card and its highlight show; a reply joins it", async () => {
    await ed.press("ControlOrMeta+Alt+m");
    await expect.poll(() => cards(ed)).toEqual(["T tester"]);
    await boxFocused(ed, "Comment");
    await ed.type("June is cheaper?");
    await ed.press("Enter");
    await expect.poll(() => cards(ed)).toEqual(["T tester now June is cheaper?"]);
    await ed.shows(`
      We go to [{Lisbon in May}], before the crowds.
    `);
    // A reply, in the thread's own box.
    await clickBox(ed, "Reply");
    await ed.type("Or July.");
    await ed.press("Enter");
    await expect.poll(() => cards(ed)).toEqual([ASKED]);
    // In the document's table, as the person wrote it.
    const [t] = await threadsOf(s.root, id);
    thread = t.id;
    expect(t.quote).toBe("Lisbon in May");
    expect(t.comments.map((c) => [c.by, c.text])).toEqual([
      ["tester", "June is cheaper?"],
      ["tester", "Or July."],
    ]);
  });

  test("✓ resolves the thread: it and its highlight go, and Undo brings them back", async () => {
    const pill = () => ed.comments<boolean>(`!C.getElementById("pill").hidden`);
    await ed.clickIn("erga-comments", "[data-act=resolve]");
    await expect.poll(() => cards(ed)).toEqual([]);
    await ed.shows(`
      We go to [Lisbon in May], before the crowds.
    `);
    expect(await pill()).toBe(true);
    await ed.clickIn("erga-comments", "#undo");
    await expect.poll(() => cards(ed)).toEqual([ASKED]);
    await ed.shows(`
      We go to [{Lisbon in May}], before the crowds.
    `);
    expect(await pill()).toBe(false);
  });

  test("the shell hides the comments and shows them again", async () => {
    await ed.toFrame({ type: "erga-comments", show: false });
    await expect.poll(() => cards(ed)).toEqual([]);
    await ed.shows(`
      We go to [Lisbon in May], before the crowds.
    `);
    await ed.toFrame({ type: "erga-comments", show: true });
    await expect.poll(() => cards(ed)).toEqual([ASKED]);
    await ed.shows(`
      We go to [{Lisbon in May}], before the crowds.
    `);
  });

  test("✎ edits one's own comment in its place: Enter saves at once, Esc cancels, a refusal keeps the box; others' have no ✎", async ({
    tab,
  }) => {
    // An edit waits in the tab for the test, which lets it go to the server or answers itself with an error.
    const edits = await hold(tab.page, { url: /\/api\/tools\/comment/, method: "POST", body: '"edit"' });
    // A reply by another person (a commenter), and one by an agent with the person's token: they come in by themselves.
    expect((await runTool(s.root, "share_document", { document: id, login: cy, role: "commenter" })).error).toBeUndefined();
    const reply = (text: string, as: { cookie?: string; token?: string }) =>
      runTool(s.root, "comment", { document: id, action: "reply", thread, text }, as);
    expect((await reply("Me too.", { cookie: await signIn(s.root, cy) })).ok).toBe(true);
    expect((await reply("Noted.", { token: (await newToken(s.root, { label: "Edit test" })).token })).ok).toBe(true);
    // An agent's comment shows the agent: its name, then whose it is; a shared agent's picture is its label's letter.
    const others = `C ${cy} now Me too. E Edit test tester’s agent now Noted.`;
    await expect.poll(() => cards(ed)).toEqual([`${ASKED} ${others}`]);
    // Only the person's own two comments have a pencil.
    expect(await ed.comments<number>(`C.querySelectorAll("[data-act=edit]").length`)).toBe(2);
    const editBox = async () => {
      const b = await theBox(ed);
      return b?.label == "Edit your comment" ? b.value : null;
    };
    const pending = () => ed.comments<string[]>(`[...C.querySelectorAll(".msg.pending")].map((m) => m.textContent)`);

    // ✎: the text in a box in its place, the caret at its end. Enter: the new text shows at once, pending.
    await ed.clickIn("erga-comments", "[data-act=edit]");
    await expect.poll(editBox).toEqual("June is cheaper?");
    await boxFocused(ed, "Edit your comment");
    for (let i = 0; i < 16; i++) await ed.press("Backspace");
    await ed.type("June, then.");
    await ed.press("Enter");
    await expect.poll(pending).toEqual(["June, then."]);
    expect(await editBox()).toBeNull();
    await edits.pass();
    const edited = `T tester now · edited June, then. T tester now Or July. ${others}`;
    await expect.poll(() => cards(ed)).toEqual([edited]);
    await expect.poll(pending).toEqual([]);

    // Esc: as it was, and nothing is sent.
    await ed.clickIn("erga-comments", "[data-act=edit]");
    await expect.poll(editBox).toEqual("June, then.");
    await boxFocused(ed, "Edit your comment");
    await ed.type(" Or August.");
    await ed.press("Escape");
    await expect.poll(() => cards(ed)).toEqual([edited]);
    expect(await editBox()).toBeNull();

    // Refused: the box stays open with the text it sent, and the reason above it.
    await ed.clickIn("erga-comments", "[data-act=edit]");
    await expect.poll(editBox).toEqual("June, then.");
    await boxFocused(ed, "Edit your comment");
    await ed.type("!");
    await ed.press("Enter");
    // (The API's refusal as its body says it, with the status of an answer.)
    await edits.answer(200, { ok: false, error: "The server is busy." });
    await expect.poll(() => ed.comments<string | null>(`C.querySelector(".err")?.textContent ?? null`)).toEqual("The server is busy.");
    expect(await editBox()).toBe("June, then.!");
    await ed.press("Escape");
    await expect.poll(editBox).toEqual(null);
    await edits.end();

    // In the table: the new text, and when it was edited.
    const [c] = (await threadsOf(s.root, id))[0].comments;
    expect(c.text).toBe("June, then.");
    expect(c.edited_at).toBeTruthy();
  });

  test("a thread sits by the room on the screen: the rail beside the column, else its card under its text, at its own size", async ({
    tab,
  }) => {
    const page = tab.page;
    const near = (a: number, b: number) => expect(Math.abs(a - b)).toBeLessThanOrEqual(1);
    const zoomLabel = () =>
      page.evaluate(() => {
        const b = document.getElementById("btn-zoom")!;
        return b.hidden ? null : b.textContent;
      });
    // 100%: 384 px are free beside the column. The card stands in the rail, 24 px from the column, at its text's top.
    let at = await onScreen(ed, thread);
    expect(at.card!.width).toBe(272);
    near(at.card!.left, at.column.right + 24);
    near(at.card!.top, at.text.top);
    // A click elsewhere closes the thread; the rail keeps its card.
    const elsewhere = await ed.charAt("p", 2);
    await ed.click(elsewhere.x, elsewhere.y);
    await expect.poll(async () => (await cards(ed))?.length).toBe(1);

    // 90%: the page keeps its layout, smaller, and the rail has room still: its card, at its own size.
    await ed.press("ControlOrMeta+Minus");
    await expect.poll(zoomLabel).toBe("90%");
    await expect.poll(async () => (await cards(ed))?.length).toBe(1);
    await expect.poll(async () => (await onScreen(ed, thread)).card?.width).toBe(272);

    // 150%: too little room on the screen for the rail. Only the highlight shows; a click on it opens the card under
    // its text, at the same size on the screen, in the page's place.
    await ed.press("ControlOrMeta+0");
    for (let i = 0; i < 3; i++) await ed.press("ControlOrMeta+Equal");
    await expect.poll(zoomLabel).toBe("150%");
    // (The page's window has its new height: its text is where the click below goes.)
    await expect.poll(() => zoom(ed)).toBe(1.5);
    await expect.poll(() => cards(ed)).toEqual([]);
    const word = async () => {
      const t = (await onScreen(ed, thread)).text;
      return { x: t.left + 4, y: (t.top + t.bottom) / 2 };
    };
    const w = await word();
    await ed.click(w.x, w.y);
    await expect.poll(async () => (await cards(ed))?.length).toBe(1);
    const under = async () => {
      at = await onScreen(ed, thread);
      expect(at.card!.width).toBe(320);
      expect(at.card!.top).toBeGreaterThanOrEqual(at.text.bottom + 7);
      expect(at.card!.left).toBeGreaterThanOrEqual(at.place.left);
      expect(at.card!.right).toBeLessThanOrEqual(at.place.right);
    };
    await under();

    // 100% with the agent's panel open: the page's place is narrower, and the card stays under its text.
    await ed.press("ControlOrMeta+0");
    await expect.poll(zoomLabel).toBe("100%");
    await clickOn(page, "#agent-fab");
    await until(() => page.evaluate(() => document.body.classList.contains("agent-open")), 3000, "the agent's panel opens");
    await ed.frameAt();
    await expect.poll(async () => (await onScreen(ed, thread)).card?.width).toBe(320);
    await under();
    await clickOn(page, "#agent-close");
    await until(() => page.evaluate(() => !document.body.classList.contains("agent-open")), 3000, "the agent's panel closes");
    await ed.frameAt();
    await expect.poll(async () => (await onScreen(ed, thread)).card?.width).toBe(272);
  });

  test("a long thread scrolls in its card, and shows its newest comment until the person scrolls up: the card stays in the window, with its box; every caret is under it", async ({
    tab,
  }) => {
    const long = "May is mild, and the trams are less full. ".repeat(8).trim();
    const reply = async (by: string) => {
      expect((await runTool(s.root, "comment", { document: id, action: "reply", thread, text: `${by}: ${long}` })).ok).toBe(true);
      await until(async () => (await cards(ed))?.some((c) => c.endsWith(`${by}: ${long}`)), 5000, `${by}'s long reply shows`);
    };
    for (const by of ["Ana", "Ben", "Cy"]) await reply(by);
    // What the person sees: the card at most 60% of the window high, its box in the window, and the newest reply in view.
    const at = (await ed.comments<{ card: number; box: number; place: number }>(`(() => {
        const card = C.querySelector(".card.th:not(.dim)");
        return { card: card.offsetHeight, box: card.querySelector(".slot").getBoundingClientRect().bottom, place: innerHeight };
      })()`))!;
    expect(at.card).toBeLessThanOrEqual(Math.ceil(at.place * 0.6));
    expect(at.box).toBeLessThanOrEqual(at.place);
    expect((await scrollOf(ed))!.newest).toBe(true);
    // The wheel over the card scrolls the thread, not the page.
    const msgs = await ed.comments<{ x: number; y: number }>(
      `(() => { const r = C.querySelector(".card.th:not(.dim) .msgs").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`
    );
    const f = await ed.frameAt();
    /** The thread's place after a turn of the wheel up, once it rests there. */
    const up = async (by: number) => {
      let last = (await scrollOf(ed))!.top;
      const was = last;
      await tab.page.mouse.move(f.x + msgs!.x, f.y + msgs!.y);
      await tab.page.mouse.wheel(0, -by);
      const rests = async () => last == (last = (await scrollOf(ed))!.top) && last < was;
      await until(rests, 3000, "the thread scrolls up, and rests");
      return last;
    };
    const held = await up(200);
    expect(held).toBeGreaterThan(0);
    // A reply that comes while the person reads there leaves them there; their own reply shows, at the thread's end.
    await reply("Dee");
    expect(await scrollOf(ed)).toMatchObject({ top: held, newest: false });
    await clickBox(ed, "Reply");
    await ed.type("May, then.");
    await ed.press("Enter");
    await until(async () => (await cards(ed))?.some((c) => c.endsWith("now May, then.")), 5000, "the person's reply shows");
    expect((await scrollOf(ed))!.newest).toBe(true);
    // Closed and opened again, the thread forgets where the person scrolled: its newest comment shows, from its first paint.
    await up(4000);
    const word = await ed.charAt("p", 2);
    await ed.click(word.x, word.y);
    await scrollOf(ed, "start");
    const lisbon = await ed.charAt("p", TEXT.indexOf("Lisbon") + 2);
    await ed.click(lisbon.x, lisbon.y);
    await until(async () => (await scrollOf(ed))?.newest, 3000, "the thread, opened again, shows its newest comment");
    const { ends } = (await scrollOf(ed, "stop"))!;
    expect(ends.length && !ends.includes(false)).toBe(true);
    // The page's caret, in the text again: drawn under the cards, never over them.
    await ed.click(word.x, word.y);
    await ed.idle();
    const z = await ed.frame<number[]>(
      `[getComputedStyle(document.querySelector("erga-caret.on")).zIndex, getComputedStyle(document.querySelector("erga-comments").shadowRoot.querySelector(".card.th")).zIndex].map(Number)`
    );
    expect(z[0]).toBeLessThan(z[1]);
    // A second editor's caret, selection and name: under the cards too.
    const bo = unique("bo");
    expect((await runTool(s.root, "share_document", { document: id, login: bo, role: "editor" })).error).toBeUndefined();
    const other = await secondPage(tab, ed, bo);
    const spot = await other.charAt("p", 4);
    await other.click(spot.x, spot.y);
    await until(() => ed.frame<boolean>(`!!document.querySelector("erga-peers erga-peer")`), 5000, "the other editor's caret shows");
    const peers = await ed.frame<number>(`Number(getComputedStyle(document.querySelector("erga-peers")).zIndex)`);
    expect(peers).toBeLessThan(z[1]);
    await other.page.close();
  });

  test("on a phone, the Comment button opens a sheet at the bottom; a tap on a highlight opens its thread", async ({ tab }) => {
    await tab.page.setViewportSize({ width: 390, height: 760 });
    await ed.clickEnd("p");
    await ed.idle();
    await ed.press("ArrowLeft");
    for (let i = 0; i < 6; i++) await ed.press("Shift+ArrowLeft");
    await ed.clickIn("erga-controls", "[data-act=comment]");
    await boxFocused(ed, "Comment");
    expect((await theBox(ed))!.rect).toEqual(await slotOnScreen(ed));
    await ed.type("@");
    await tab.page.locator("erga-comment-box [role=option]").filter({ hasText: "tester" }).click();
    await boxFocused(ed, "Comment");
    expect((await theBox(ed))!.value).toBe("@[tester] ");
    await ed.type("Or five?");
    await ed.press("Enter");
    await expect.poll(() => cards(ed)).toEqual(["T tester now @tester Or five?"]);
    // The sheet: the window's width, at its bottom.
    const sheet = () =>
      ed.comments<number[]>(
        `(() => { const r = C.querySelector(".card.sheet").getBoundingClientRect(); return [r.left, innerWidth - r.right, innerHeight - r.bottom]; })()`
      );
    expect(await sheet()).toEqual([0, 0, 0]);
    // At most half the screen high, and its text shows over it.
    const half = await ed.comments<{ height: number; top: number; text: number }>(`(() => {
      const r = C.querySelector(".card.sheet").getBoundingClientRect(), t = [...CSS.highlights.get("erga-comment-on")][0].getBoundingClientRect();
      return { height: r.height, top: r.top, text: t.bottom };
    })()`);
    expect(half!.height).toBeLessThanOrEqual(380);
    expect(half!.text).toBeLessThanOrEqual(half!.top);
    await ed.shows(`
      We go to {Lisbon in May}, before the [{crowds}].
    `);
    // A tap elsewhere closes it; a tap on the highlight opens it again.
    const elsewhere = await ed.charAt("p", 2);
    await ed.click(elsewhere.x, elsewhere.y);
    await expect.poll(() => cards(ed)).toEqual([]);
    await ed.shows(`
      We| go to {Lisbon in May}, before the {crowds}.
    `);
    const word = await ed.charAt("p", 37);
    await ed.click(word.x, word.y);
    await expect.poll(() => cards(ed)).toEqual(["T tester now @tester Or five?"]);
    expect(await sheet()).toEqual([0, 0, 0]);
  });

  test("@erga in a reply: no question; the thread shows the person's agent at work, then its reply as Erga, their agent; or why none", async ({
    tab,
  }) => {
    const page = tab.page;
    await page.setViewportSize(wide);
    const before = (await conversation(s.root, id)).items.length;
    // The scripted model's steps ride in the comment, as a person's words would. (Its first waits: "working" shows.)
    const steps = [
      { tool: "edit", args: { op: "comment", action: "reply", thread, text: "Yes: May has fewer people." }, delay: 500 },
      { text: "Replied." },
    ];
    const asked = `@erga what does May mean here? @script ${JSON.stringify(steps)}`;
    // A click on the thread's highlight opens it, with its box for a reply.
    const word = await ed.charAt("p", TEXT.indexOf("Lisbon") + 2);
    await ed.click(word.x, word.y);
    await clickBox(ed, "Reply");
    await ed.type("@");
    await ed.press("ArrowDown");
    await ed.press("Tab");
    expect((await theBox(ed))!.value).toBe("@erga ");
    await page.keyboard.insertText(asked.slice("@erga ".length));
    await ed.press("Enter");
    const card = async () => (await cards(ed))?.find((c) => c.includes("June, then.")) ?? "";
    // The box went with the person's session: the agent starts at once, and the thread says so.
    await until(
      async () => (await card()).endsWith(`${asked} Erga tester’s agent working`),
      5_000,
      "the thread shows the agent at work",
      card
    );
    await until(
      async () => (await card()).endsWith(`${asked} Erga tester’s agent now Yes: May has fewer people.`),
      10_000,
      "the agent's reply shows",
      card
    );
    // Its picture is Erga's mark on black, never the person's letter or colour.
    expect(
      await ed.comments<string[]>(
        `[...C.querySelectorAll('.card.th[data-thread="${thread}"] .who .a')].slice(-1).map((a) => [getComputedStyle(a).backgroundColor, a.querySelector("svg.erga-mark") ? "mark" : a.textContent].join(" "))`
      )
    ).toEqual(["rgb(28, 28, 31) mark"]);
    expect((await threadsOf(s.root, id)).find((t) => t.id == thread)!.comments.slice(-2)).toMatchObject([
      { by: "tester", text: asked },
      { by: "tester", via: "their agent", text: "Yes: May has fewer people." },
    ]);
    // It ran in the person's own thread for the document, as their message.
    const said = (await conversation(s.root, id)).items.slice(before).filter((i) => i.kind == "user");
    expect(said.map((i) => i.text)).toEqual([expect.stringMatching(/^In a comment on ".*": @erga what does May mean here\?/)]);

    // A turn that ends with no reply in the thread: "working" goes, and the thread says why.
    const silent = `@agent and June? @script ${JSON.stringify([{ text: "I looked.", delay: 300 }])}`;
    await clickBox(ed, "Reply");
    await page.keyboard.insertText(silent);
    await ed.press("Enter");
    await until(async () => (await card()).endsWith(`${silent} Erga tester’s agent working`), 5_000, "the agent at work", card);
    await until(
      async () => (await card()).endsWith(`${silent} Erga tester’s agent Its turn ended with no reply here.`),
      10_000,
      "the thread says why there's no reply",
      card
    );
  });

  test("⌘F searches only the document and open comment cards, never the agent pane; second ⌘F falls through to native find", async ({
    tab,
  }) => {
    const page = tab.page;
    // Open the agent pane, which already holds "May" from the @erga turn above, and verify assistive tech can read it.
    await clickOn(page, "#agent-fab");
    await until(() => page.evaluate(() => document.body.classList.contains("agent-open")), 3000, "agent pane opens");
    await until(
      () =>
        page
          .locator("#agent-log")
          .textContent()
          .then((t) => !!t?.includes("May")),
      5000,
      "agent log contains May"
    );
    const cdp = await page.context().newCDPSession(page);
    const { nodes } = await cdp.send("Accessibility.getFullAXTree");
    await cdp.detach();
    expect(nodes.some((n: { ignored?: boolean; name?: { value?: string } }) => !n.ignored && n.name?.value?.includes("May"))).toBe(true);

    // With focus inside the agent pane, first Cmd/Ctrl+F opens Erga's labelled find bar and searches the document + comment cards.
    await page.locator("#agent-input").focus();
    await page.keyboard.press("ControlOrMeta+f");
    const barState = () =>
      page.evaluate(() => {
        const b = document.getElementById("erga-find");
        const i = document.getElementById("erga-find-input");
        return {
          open: !!b && !b.hidden,
          role: b?.getAttribute("role"),
          label: i?.getAttribute("aria-label"),
          focused: document.activeElement?.id == "erga-find-input",
          count: document.getElementById("erga-find-count")?.textContent ?? "",
          live: document.getElementById("erga-find-live")?.textContent ?? "",
        };
      });
    await expect.poll(async () => (await barState()).open).toBe(true);
    expect(await barState()).toMatchObject({ open: true, role: "search", label: "Find in document", focused: true });

    await page.keyboard.type("May");
    const highlights = () =>
      ed.frame<{ total: number; inDoc: number; inComments: number; current: string | null }>(`(() => {
        const all = [...(CSS.highlights.get("erga-find") || [])];
        const cur = [...(CSS.highlights.get("erga-find-current") || [])][0];
        const cr = document.querySelector("erga-comments")?.shadowRoot;
        return {
          total: all.length,
          inDoc: all.filter((r) => document.body.contains(r.startContainer)).length,
          inComments: cr ? all.filter((r) => cr.contains(r.startContainer)).length : 0,
          current: cur ? cur.toString() : null,
        };
      })()`);
    await expect.poll(async () => (await highlights()).total).toBeGreaterThan(1);
    const hit = await highlights();
    expect(hit.inDoc).toBe(1);
    expect(hit.inComments).toBeGreaterThanOrEqual(2);
    expect(hit.total).toBe(hit.inDoc + hit.inComments);
    expect(hit.current).toBe("May");
    await expect.poll(async () => (await barState()).count).toBe(`1 of ${hit.total}`);
    expect((await barState()).live).toBe(`1 of ${hit.total} matches`);
    // Outer shell (agent pane + chrome) never gets document find highlights.
    expect(await page.evaluate(() => CSS.highlights.has("erga-find"))).toBe(false);

    // Enter and Shift+Enter step forward and backward through matches.
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await barState()).count).toBe(`2 of ${hit.total}`);
    expect((await barState()).live).toBe(`2 of ${hit.total} matches`);
    await page.keyboard.press("Shift+Enter");
    await expect.poll(async () => (await barState()).count).toBe(`1 of ${hit.total}`);

    // Second Cmd/Ctrl+F while Erga's find bar is open does not preventDefault (falls through to native browser find).
    await page.evaluate(() => {
      const w = window as unknown as { __secondFindDefaultPrevented?: boolean };
      w.__secondFindDefaultPrevented = undefined;
      const onKey = (e: KeyboardEvent) => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() == "f") {
          w.__secondFindDefaultPrevented = e.defaultPrevented;
          window.removeEventListener("keydown", onKey);
        }
      };
      window.addEventListener("keydown", onKey);
    });
    await page.keyboard.press("ControlOrMeta+f");
    expect(await page.evaluate(() => (window as unknown as { __secondFindDefaultPrevented?: boolean }).__secondFindDefaultPrevented)).toBe(
      false
    );

    // Esc closes the bar, clears highlights, and returns focus to the document frame.
    await page.keyboard.press("Escape");
    await expect.poll(async () => (await barState()).open).toBe(false);
    await expect.poll(async () => (await highlights()).total).toBe(0);
    await expect.poll(() => page.evaluate(() => document.activeElement?.id)).toBe("frame");

    // Selecting text inside the document frame and pressing Cmd/Ctrl+F pre-fills the search box.
    // A deferred image makes a panel scrollable while Find has the keys. The page shifts too.
    // Both the panel and the window must scroll back for the same word to be visible.
    await ed.frame(`{
      document.documentElement.style.overflowAnchor="none";
      document.body.style.minHeight="240vh";
      const pic = new Image();
      pic.id="delayed";
      pic.style.cssText="display:block;width:80px;height:auto";
      const p = document.querySelector("p");
      const pane = document.createElement("div");
      pane.id="article";
      pane.style.cssText="max-height:300px;overflow:auto;overflow-anchor:none";
      p.before(pane);
      pane.append(pic,p);
    }`);
    const selection = () =>
      ed.frame<{ top: number; text: string }>(`(() => {
      const s=getSelection();
      return {top:s.rangeCount?s.getRangeAt(0).getBoundingClientRect().top:-1,text:s.toString()};
    })()`);
    const spot = await ed.charAt("p", TEXT.indexOf("Lisbon"));
    await ed.click(spot.x, spot.y);
    for (let i = 0; i < 6; i++) await ed.press("Shift+ArrowRight");
    const before = await selection();
    expect(before.text).toBe("Lisbon");
    await ed.press("ControlOrMeta+f");
    await expect.poll(async () => (await barState()).open).toBe(true);
    expect(await page.evaluate(() => (document.getElementById("erga-find-input") as HTMLInputElement).value)).toBe("Lisbon");
    await expect.poll(async () => (await barState()).count).toBe("1 of 1");
    await ed.frame(`(async () => {
      const pic=document.getElementById("delayed");
      pic.src='data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="860"></svg>');
      await pic.decode();
      const spacer=document.createElement("div");
      spacer.style.height="350px";
      pic.parentElement.append(spacer);
      pic.parentElement.style.marginTop="140px";
    })()`);
    await expect.poll(async () => Math.abs((await selection()).top - before.top)).toBeGreaterThan(400);
    await page.keyboard.press("Escape");
    await expect.poll(async () => (await barState()).open).toBe(false);

    await expect.poll(async () => (await highlights()).total).toBe(0);
    await expect.poll(async () => Math.abs((await selection()).top - before.top)).toBeLessThan(1);
    expect((await selection()).text).toBe("Lisbon");
    expect(await ed.frame<number>('document.getElementById("article").scrollTop')).toBeGreaterThan(600);

    await clickOn(page, "#agent-close");
    await until(() => page.evaluate(() => !document.body.classList.contains("agent-open")), 3000, "agent pane closes");
  });
});

journey("comments in the viewer", () => {
  let ed: Editor;
  let id = "";
  let address = "";
  /** The tab's requests for a key to the comments. */
  const keys: string[] = [];
  const ada = unique("ada");

  test("a viewer gets no comments: no button and no threads", async ({ tab }) => {
    const made = await runTool<{ id: string; address: string }>(s.root, "create_document", {
      title: unique("Trip "),
      files: { "index.html": `<!doctype html>\n<html>\n<body>\n<h1>Trip</h1>\n<p>${TEXT}</p>\n</body>\n</html>\n` },
    });
    expect(made.error).toBeUndefined();
    id = made.result!.id;
    address = s.root + made.result!.address;
    expect((await runTool(s.root, "share_document", { document: id, login: ada, role: "viewer" })).error).toBeUndefined();
    // The owner's own comment, on the heading.
    expect(
      (await runTool(s.root, "comment", { document: id, action: "add", page: "index.html", quote: "Trip", text: "A better title?" })).error
    ).toBeUndefined();
    const page = tab.page;
    tab.strict = true;
    // A page with comments asks for a key to them as it starts (client/viewer/comment.ts).
    page.on("request", (r) => void (r.url().includes("/api/key") && keys.push(r.url())));
    // (Someone signed in has their agent in the viewer: its pane stays closed here, so the comments have their room.)
    await agentClosed(page);
    await page.goto(`${address}?user=${ada}`);
    await page.locator("#frame").waitFor();
    const frame = (await until(
      async () => {
        const f = page.frames().find((x) => x != page.mainFrame());
        return f &&
          (await f
            .evaluate<boolean>("document.readyState == 'complete' && document.querySelector('h1')?.textContent == 'Trip'")
            .catch(() => false))
          ? f
          : null;
      },
      10_000,
      "the page shows Trip"
    ))!;
    expect(keys).toEqual([]);
    expect(await frame.evaluate<boolean>("!!document.querySelector('erga-comments') || !!window.ergaFrame")).toBe(false);
    expect(await page.locator(".erga-edit-button").count()).toBe(0);
  });

  test("a commenter sees the owner's comment, selects text, presses Comment, and sends a comment", async ({ tab }) => {
    const page = tab.page;
    expect((await runTool(s.root, "share_document", { document: id, login: ada, role: "commenter" })).error).toBeUndefined();
    const editorLogin = unique("maya");
    expect((await runTool(s.root, "whoami", {}, { user: editorLogin })).ok).toBe(true);
    expect((await runTool(s.root, "share_document", { document: id, login: editorLogin, role: "editor" })).ok).toBe(true);
    await page.reload();
    ed = editor(page, { address, dir: "", file: "" });
    await until(() => ed.frame<boolean>("!!window.ergaFrame?.page"), 10_000, "the comments are up");
    expect(keys).toEqual([]);
    // (The page shows each change in place from now on: the viewer's own reload stops.)
    await until(() => page.evaluate(() => document.body.classList.contains("erga-commenting")), 5000, "the viewer hears of the comments");
    // No pencil, and nothing on the page is editable.
    expect(await page.locator(".erga-edit-button").count()).toBe(0);
    expect(await ed.frame<boolean>("document.body.isContentEditable")).toBe(false);
    // The owner's thread shows its highlight; with no room for the rail beside the page's text, a click on the
    // highlight opens its card.
    await until(() => ed.frame<boolean>(`CSS.highlights.has("erga-comment")`), 5000, "the owner's highlight shows");
    expect(await cards(ed)).toEqual([]);
    const title = await ed.charAt("h1", 1);
    await ed.click(title.x, title.y);
    await expect.poll(() => cards(ed)).toEqual(["T tester now A better title?"]);
    // The card is over the next line; a click beside the heading closes it.
    const beside = await ed.rectOf("h1", 0.9);
    await ed.click(beside.x, beside.y);
    await expect.poll(() => cards(ed)).toEqual([]);
    // Hiding the anchored element hides the commenter's highlight live; showing brings it back.
    await ed.frame(`document.querySelector("h1").hidden = true`);
    await expect.poll(() => ed.frame<boolean>(`CSS.highlights.has("erga-comment")`)).toBe(false);
    await ed.frame(`document.querySelector("h1").hidden = false`);
    await expect.poll(() => ed.frame<boolean>(`CSS.highlights.has("erga-comment")`)).toBe(true);

    // She selects "Lisbon in May" with the mouse.
    await selectText(ed, "p", TEXT.indexOf("Lisbon"), TEXT.indexOf(", before"));
    await expect.poll(() => ed.frame<string>("String(getSelection())")).toEqual("Lisbon in May");
    // The Comment button shows at the selection; a click opens the box, and Enter sends.
    await ed.clickIn("erga-comments", "#cbtn");
    await boxFocused(ed, "Comment");
    await page.keyboard.type("@");
    const choices = page.locator("erga-comment-box [role=option]");
    await expect.poll(() => choices.allTextContents()).toEqual(["@agentAgent", "@ergaAgent", "@testerOwner", "@" + editorLogin + "Editor"]);
    await page.keyboard.type("ma");
    await expect.poll(() => choices.count()).toBe(1);
    await page.keyboard.press("Enter");
    await page.keyboard.type("June is cheaper?");
    await page.keyboard.press("Enter");
    await until(async () => (await cards(ed))?.some((c) => c.includes("June is cheaper?")), 5000, "her comment shows");
    expect(await ed.comments<string>('C.querySelector(".mention").innerText')).toBe("@" + editorLogin);
    // (The card shows before the server has the comment: the server's list is read until it has it.)
    await expect
      .poll(async () => (await threadsOf(s.root, id)).map((t) => [t.quote, t.comments[0].by, t.comments[0].text]).sort())
      .toEqual(
        [
          ["Lisbon in May", ada, `@[${editorLogin}] June is cheaper?`],
          ["Trip", "tester", "A better title?"],
        ].sort()
      );
  });

  test("no key that a commenter presses changes the text", async () => {
    const end = await ed.charAt("p", TEXT.indexOf(", before"));
    await ed.click(end.x + 4, end.y);
    await ed.page.keyboard.type("xyz");
    await ed.page.keyboard.press("Backspace");
    expect(await ed.textOf("p")).toBe(TEXT);
    expect(await (await fetch(`${s.root}/d/${id}/doc/index.html`)).text()).toContain(`<p>${TEXT}</p>`);
  });

  test("@erga from a commenter: their agent takes the thread and replies in it, and its edit of the text is refused", async () => {
    const mine = (await threadsOf(s.root, id)).find((t) => t.quote == "Lisbon in May")!.id;
    const steps = [
      { tool: "edit", args: { op: "write", files: { "index.html": "<h1>Gone</h1>" } } },
      { tool: "edit", args: { op: "comment", action: "reply", thread: mine, text: "I can't edit it, only comment." } },
      { text: "Done." },
    ];
    // In person, with her session (not from a page, with its key): her agent starts at once.
    const cookie = await signIn(s.root, ada);
    const text = `@erga fix the title @script ${JSON.stringify(steps)}`;
    const asked = await runTool<{ agent: unknown }>(s.root, "comment", { document: id, action: "reply", thread: mine, text }, { cookie });
    expect(asked.result?.agent).toEqual({ working: true });
    // Its reply comes to her open page by itself: in her thread's card, which a click on its highlight opens.
    const lisbon = await ed.charAt("p", TEXT.indexOf("Lisbon") + 2);
    await ed.click(lisbon.x, lisbon.y);
    await until(
      async () => (await cards(ed))?.some((c) => c.includes(`Erga ${ada}’s agent now I can't edit it, only comment.`)),
      10_000,
      "her agent's reply shows"
    );
    const comments = (await threadsOf(s.root, id)).find((t) => t.id == mine)!.comments;
    expect(comments.at(-1)).toMatchObject({ by: ada, via: "their agent", text: "I can't edit it, only comment." });
    const log = await conversation(s.root, id, cookie);
    expect(log.items.filter((i) => i.kind == "tool").map((i) => i.status)).toEqual(["error", "done"]);
    expect(await (await fetch(`${s.root}/d/${id}/doc/index.html`)).text()).toContain(`<p>${TEXT}</p>`);
    expect(await ed.textOf("h1")).toBe("Trip");
  });
});

const HIDDEN_MOCK = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  body { max-width: 40rem; margin: 24px auto; font: 16px/1.6 system-ui, sans-serif; }
  [hidden] { display: none !important; }
  .off { display: none; }
  .vh { visibility: hidden; }
  .sw .st-on { display: none; }
  .sw:has(input:checked) .st-on { display: inline; }
  .sw:has(input:checked) .st-off { display: none; }
  .tabs, .acts { display: flex; gap: 8px; margin-bottom: 12px; }
</style>
</head>
<body>
  <div class="tabs">
    <button type="button" id="tab-share" data-tab="share">Share</button>
    <button type="button" id="tab-admin" data-tab="admin">Admin</button>
  </div>
  <div class="mock-panel" data-panel="share">
    <div class="acts">
      <button type="button" id="toggle-mode">Switch mode</button>
      <button type="button" id="toggle-inline">Toggle inline</button>
      <button type="button" id="toggle-css">Toggle class</button>
      <button type="button" id="toggle-vis">Toggle visibility</button>
    </div>
    <p><span data-mode="org">Org link copy</span><span data-mode="open" hidden>Open link copy</span></p>
    <p id="inline-dn">Inline styled note</p>
    <p id="css-dn">Class hidden note</p>
    <p id="vis-hid">Visibility hidden note</p>
    <label class="sw"><input type="checkbox" id="sw"><span class="st-on">Switch enabled</span><span class="st-off">Switch disabled</span></label>
    <details id="det" open><summary id="det-sum">Details heading</summary><p id="det-body">Details body note</p></details>
  </div>
  <div class="mock-panel" data-panel="admin" hidden>
    <p id="tab2-text">Admin setting note</p>
  </div>
  <script>
    (() => {
      const q = (s) => document.querySelector(s);
      const qa = (s) => [...document.querySelectorAll(s)];
      for (const b of qa("[data-tab]")) {
        b.addEventListener("click", () => {
          for (const p of qa(".mock-panel")) p.hidden = p.dataset.panel !== b.dataset.tab;
        });
      }
      let org = true;
      q("#toggle-mode").addEventListener("click", () => {
        org = !org;
        q('[data-mode="org"]').hidden = !org;
        q('[data-mode="open"]').hidden = org;
      });
      q("#toggle-inline").addEventListener("click", () => {
        const el = q("#inline-dn");
        el.style.display = el.style.display === "none" ? "" : "none";
      });
      q("#toggle-css").addEventListener("click", () => q("#css-dn").classList.toggle("off"));
      q("#toggle-vis").addEventListener("click", () => q("#vis-hid").classList.toggle("vh"));
    })();
  </script>
</body>
</html>
`;

journey("comments on hidden elements", () => {
  test("comments follow live element visibility across hidden, display:none, visibility:hidden, :has(:checked), details, and tabs without altering comment data", async ({
    tab,
  }) => {
    const made = await runTool<{ id: string; address: string }>(s.root, "create_document", {
      title: unique("Hidden "),
      files: { "index.html": HIDDEN_MOCK },
    });
    expect(made.error).toBeUndefined();
    const id = made.result!.id;
    const address = s.root + made.result!.address;
    const seed: [string, string][] = [
      ["Org link copy", "org-note"],
      ["Open link copy", "open-note"],
      ["Inline styled note", "inline-note"],
      ["Class hidden note", "css-note"],
      ["Visibility hidden note", "vis-note"],
      ["Switch enabled", "switch-note"],
      ["Details heading", "summary-note"],
      ["Details body note", "details-note"],
      ["Admin setting note", "admin-note"],
    ];
    const added = await Promise.all(
      seed.map(([quote, text]) => runTool(s.root, "comment", { document: id, action: "add", page: "index.html", quote, text }))
    );
    for (const r of added) expect(r.error).toBeUndefined();
    const threadByNote = new Map((await threadsOf(s.root, id)).map((t) => [t.comments[0].text, t.id]));

    await tab.page.setViewportSize({ width: 1440, height: 900 });
    await agentClosed(tab.page);
    await goto(tab.page, `${address}?edit`);
    const ed = editor(tab.page, { address, dir: "", file: "" });
    await ed.loaded();
    await settle(tab.page);

    const visibleNotes = async () =>
      (await ed.comments<string[]>(`[...C.querySelectorAll(".card.th .msg")].map((m) => m.textContent.trim())`))?.sort() ?? [];
    const highlightCount = () =>
      ed.frame<number>(`[...(CSS.highlights.get("erga-comment") ?? []), ...(CSS.highlights.get("erga-comment-on") ?? [])].length`);
    const frame = tab.page.frameLocator("#frame");
    const clickEl = (sel: string) => frame.locator(sel).click();

    // Initial render: only the 6 visible anchors show cards & highlights; hidden span, :has(:checked) span, and inactive tab stay hidden.
    await expect.poll(visibleNotes).toEqual(["css-note", "details-note", "inline-note", "org-note", "summary-note", "vis-note"]);
    expect(await highlightCount()).toBe(6);

    // Script toggles [hidden] between [data-mode="org"] and [data-mode="open"].
    await clickEl("#toggle-mode");
    await expect.poll(visibleNotes).toEqual(["css-note", "details-note", "inline-note", "open-note", "summary-note", "vis-note"]);
    expect(await highlightCount()).toBe(6);

    // Switching tabs hides Tab 1 ancestor and reveals Tab 2's comment aligned beside its text.
    await clickEl("#tab-admin");
    await expect.poll(visibleNotes).toEqual(["admin-note"]);
    expect(await highlightCount()).toBe(1);
    const adminAt = await onScreen(ed, threadByNote.get("admin-note")!);
    expect(Math.abs(adminAt.card!.top - adminAt.text.top)).toBeLessThanOrEqual(2);

    // Switching back to Share tab hides Admin's comment and restores Share's 6 visible comments.
    await clickEl("#tab-share");
    await expect.poll(visibleNotes).toEqual(["css-note", "details-note", "inline-note", "open-note", "summary-note", "vis-note"]);
    expect(await highlightCount()).toBe(6);

    // Inline display:none, CSS class display:none, and CSS visibility:hidden hide and restore live.
    await clickEl("#toggle-inline");
    await expect.poll(visibleNotes).toEqual(["css-note", "details-note", "open-note", "summary-note", "vis-note"]);
    await clickEl("#toggle-inline");
    await expect.poll(visibleNotes).toEqual(["css-note", "details-note", "inline-note", "open-note", "summary-note", "vis-note"]);

    await clickEl("#toggle-css");
    await expect.poll(visibleNotes).toEqual(["details-note", "inline-note", "open-note", "summary-note", "vis-note"]);
    await clickEl("#toggle-css");
    await expect.poll(visibleNotes).toEqual(["css-note", "details-note", "inline-note", "open-note", "summary-note", "vis-note"]);

    await clickEl("#toggle-vis");
    await expect.poll(visibleNotes).toEqual(["css-note", "details-note", "inline-note", "open-note", "summary-note"]);
    expect(await highlightCount()).toBe(5);
    await clickEl("#toggle-vis");
    await expect.poll(visibleNotes).toEqual(["css-note", "details-note", "inline-note", "open-note", "summary-note", "vis-note"]);

    // CSS :has(input:checked) toggle (no attribute mutation on DOM) shows and hides the switch comment.
    await clickEl("#sw");
    await expect
      .poll(visibleNotes)
      .toEqual(["css-note", "details-note", "inline-note", "open-note", "summary-note", "switch-note", "vis-note"]);
    await clickEl("#sw");
    await expect.poll(visibleNotes).toEqual(["css-note", "details-note", "inline-note", "open-note", "summary-note", "vis-note"]);

    // Collapsing <details> hides body comment while keeping <summary> comment visible; expanding restores it.
    await clickEl("#det-sum");
    await expect.poll(visibleNotes).toEqual(["css-note", "inline-note", "open-note", "summary-note", "vis-note"]);
    expect(await highlightCount()).toBe(5);
    await clickEl("#det-sum");
    await expect.poll(visibleNotes).toEqual(["css-note", "details-note", "inline-note", "open-note", "summary-note", "vis-note"]);

    // Active thread with open Reply box: script-hiding its anchor closes both card and shell box; reshowing restores it.
    await ed.clickIn("erga-comments", `.card.th[data-thread="${threadByNote.get("open-note")}"] .who .nm`);
    await boxFocused(ed, "Reply");
    await ed.frame(`document.querySelector('[data-mode="open"]').hidden = true`);
    await expect.poll(visibleNotes).toEqual(["css-note", "details-note", "inline-note", "summary-note", "vis-note"]);
    await expect.poll(() => theBox(ed)).toBeNull();
    await ed.frame(`document.querySelector('[data-mode="open"]').hidden = false`);
    await expect.poll(visibleNotes).toEqual(["css-note", "details-note", "inline-note", "open-note", "summary-note", "vis-note"]);

    // Comment data on the server is untouched: all 9 open threads still exist.
    expect((await threadsOf(s.root, id)).length).toBe(9);
  });
});
