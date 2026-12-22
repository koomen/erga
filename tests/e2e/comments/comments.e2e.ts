// Comments on a document: a person comments on a selection in the editor (the box, reply, resolve, undo, edit, a
// phone's sheet), asks their agent with @agent, which runs at once (the viewer's comments: viewer.e2e.ts). The page shows a comment's highlight as "{...}" in the visible snapshot: a CSS highlight, never in its HTML.
//
// C1, budget 8 s (tests/e2e/budget.ts). The risk it covers: A comment is lost or lands on the wrong text. A sent or
// edited comment shows late, in parts, or moves its card; an edit's box opens empty. The first key after a comment is
// sent takes its text, and the comment with it. A thread's card and highlight are not back when an undo puts its text
// back, deleted with the space before it. ⌘⌥M pressed before the comments' script has come opens no box, and the
// comment's words go over the selected text. A card covers its text, or leaves the screen at a zoom or on a phone.
import { ErgaBridgeClient } from "../../../bridge/core/bridge-client";
import { localChoice } from "../../../contracts/bridge/protocol";
import { expect, journey, servers, settle, test, until } from "../helpers/fixtures";
import { openEditor, type Editor } from "../helpers/editor";
import { hold } from "../helpers/hold";
import { newToken } from "../helpers/new-token";
import { clickOn, pressOn } from "../helpers/press";
import { runTool } from "../helpers/tools";
import { goOffline, secondPage, watchSockets, withoutOffline } from "../sync/room";
import {
  boxFocused,
  type CardFrame,
  cards,
  clickBox,
  commentsScript,
  conversation,
  frames,
  held,
  looks,
  onScreen,
  scrollOf,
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

  test("the new comment's box is Erga's, over its card: one line high, it grows as the text wraps; Esc and Discard close it, and nothing is sent", async ({
    tab,
  }) => {
    // (Real time: "Resolved · Undo" stays for 6 s, and for 0.6 s at the tests' usual speed.)
    // A window of 1440 px, and a page with a column of 40rem: room for the rail beside it, at 100%.
    await tab.page.setViewportSize({ width: 1440, height: 900 });
    // The comments' script comes late, as on a slow network: the editor takes keys before it has come.
    const script = await hold(tab.page, { url: commentsScript() }, { loads: true });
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
    // ⌘⌥M before the script has come (live, the key did nothing, and the comment's words went over the selected
    // text): no key goes into the text meanwhile, and the box opens as the script comes.
    await ed.press("ControlOrMeta+Alt+m");
    await tab.page.keyboard.type("Is");
    expect(await script.waiting()).toBe(1);
    await ed.shows(`
      We go to [Lisbon in May], before the crowds.
    `);
    await script.end();
    await expect.poll(() => cards(ed)).toEqual(["T tester"]);
    // The box is the window's, not the page's (the page's scripts can't reach it), in the card's place for it.
    await boxFocused(ed, "Comment");
    const beforeListKey = await ed.source();
    await ed.press("ControlOrMeta+Shift+Digit7");
    expect(await ed.source()).toBe(beforeListKey);
    expect(await ed.comments<number>(`C.querySelectorAll("textarea").length`)).toBe(0);
    expect((await theBox(ed))!.hint).toBe("Tag @agent to send this comment to the agent");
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

    // (With words in it, Esc asks first: layout.e2e.ts.)
    await ed.press("Escape");
    await ed.clickIn("erga-comments", "[data-act=discard]");
    await expect.poll(() => cards(ed)).toEqual([]);
    expect(await theBox(ed)).toBeNull();
    expect(await threadsOf(s.root, id)).toEqual([]);
    await ed.shows(`
      We go to [Lisbon in May], before the crowds.
    `);
  });

  test("⌘⌥M on a selection, then Enter: the comment's card and its highlight show, at once as they stay; a reply joins it", async ({
    tab,
  }) => {
    // Each comment waits in the tab for the test: what its card shows before the server's answer is what it shows after.
    const calls = await hold(tab.page, { url: /\/api\/tools\/comment/, method: "POST", body: '"text"' });
    /** The comments on their way: each has a pencil that names no comment yet. */
    const onTheirWay = () => ed.comments<number>(`C.querySelectorAll('[data-act=edit][data-comment=""]').length`);
    /** From the first frame that shows `text` to the last one: the card's pictures. */
    const since = (card: CardFrame[], text: string) => looks(card.slice(card.findIndex((f) => f.text.includes(text))));
    await ed.press("ControlOrMeta+Alt+m");
    await expect.poll(() => cards(ed)).toEqual(["T tester"]);
    await boxFocused(ed, "Comment");
    await ed.type("June is cheaper?");
    let seen = await frames(ed);
    await ed.press("Enter");
    await expect.poll(() => cards(ed)).toEqual(["T tester now June is cheaper?"]);
    expect(await onTheirWay()).toBe(1);
    // ⌘⌥M again before the answer: no new comment yet, and the keys stay the page's.
    await ed.press("ControlOrMeta+Alt+m");
    await settle(tab.page);
    expect((await theBox(ed))!.focused).toBe(false);
    await calls.pass();
    await expect.poll(onTheirWay).toBe(0);
    // Pete saw the buttons come late. From the first frame with the comment, through its answer, the card is one
    // picture: the comment with its ✎, ✓ and Reply box, where the new comment's card was.
    let { card } = await seen.stop();
    const added = since(card, "June is cheaper?");
    expect(added).toEqual([
      { text: "T tester now June is cheaper?", acts: "edit resolve close", box: "Reply", top: card[0].top, height: added[0].height },
    ]);
    // Pete's Backspace after Enter took the commented text, and its comment with it. The keys are the page's again,
    // with the caret after that text: a Backspace takes one letter, and the comment stays (⌘Z: the letter is back).
    await ed.shows(`
      We go to {Lisbon in May}|, before the crowds.
    `);
    await ed.press("Backspace");
    await ed.shows(`
      We go to {Lisbon in Ma}|, before the crowds.
    `);
    expect(await cards(ed)).toEqual(["T tester now June is cheaper?"]);
    await ed.press("ControlOrMeta+z");
    await ed.shows(`
      We go to {Lisbon in May}|, before the crowds.
    `);
    // The text deleted with the space before it (as Pete's Backspace on a paragraph's last word does): an undo puts
    // it back with its comment, though the undo's text starts before the comment's.
    for (let i = 0; i < 14; i++) await ed.press("Shift+ArrowLeft");
    await ed.press("Backspace");
    await ed.shows(`
      We go to|, before the crowds.
    `);
    await expect.poll(() => cards(ed)).toEqual([]);
    await ed.press("ControlOrMeta+z");
    await expect.poll(() => cards(ed)).toEqual(["T tester now June is cheaper?"]);
    await ed.shows(`
      We go to[ {Lisbon in May}], before the crowds.
    `);
    await ed.press("ArrowRight");
    // A reply, in the thread's own box (a click on the box's edge gives its text the keys): the same.
    await tab.page.locator("erga-comment-box #box").click({ position: { x: 2, y: 12 } });
    await boxFocused(ed, "Reply");
    await ed.type("Or [July](/logo.png).");
    seen = await frames(ed);
    await ed.press("Enter");
    await expect.poll(() => cards(ed)).toEqual([ASKED]);
    expect(await onTheirWay()).toBe(1);
    await calls.pass();
    await expect.poll(onTheirWay).toBe(0);
    ({ card } = await seen.stop());
    const replied = since(card, "Or July.");
    expect(replied).toEqual([{ text: ASKED, acts: "edit resolve close edit", box: "Reply", top: card[0].top, height: replied[0].height }]);
    await calls.end();
    // In the document's table, as the person wrote it.
    const [t] = await threadsOf(s.root, id);
    thread = t.id;
    expect(t.quote).toBe("Lisbon in May");
    expect(t.comments.map((c) => [c.by, c.text])).toEqual([
      ["tester", "June is cheaper?"],
      ["tester", "Or [July](/logo.png)."],
    ]);
  });

  test("✓ resolves the thread: it and its highlight go, and Undo brings them back", async () => {
    const pill = () => ed.comments<boolean>(`!C.getElementById("pill").hidden`);
    await ed.clickIn("erga-comments", "[data-act=resolve]");
    await expect.poll(() => cards(ed)).toEqual([]);
    await ed.shows(`
      We go to Lisbon in May|, before the crowds.
    `);
    expect(await pill()).toBe(true);
    await ed.clickIn("erga-comments", "#undo");
    await expect.poll(() => cards(ed)).toEqual([ASKED]);
    await ed.shows(`
      We go to {Lisbon in May}|, before the crowds.
    `);
    expect(await pill()).toBe(false);
  });

  test("a thread resolved while the connection was down goes from the tab as it comes back", async ({ tab }) => {
    // Pete resolved a thread in one tab, and it stayed in his other tab of the document: a tab hears "comments" only
    // while its connection is up, and one that came back (a release, a sleep) kept the threads it had.
    const other = await secondPage(tab, ed, undefined, "editor", watchSockets);
    await expect.poll(() => cards(other)).toEqual([ASKED]);
    // A link in the saved reply opens on the app origin and leaves the card at rest.
    const opened = other.page.context().waitForEvent("page");
    await other.clickIn("erga-comments", ".msg a");
    const link = await opened;
    await expect.poll(() => link.url()).toBe(s.root + "/logo.png");
    await link.close();
    expect(await theBox(other)).toBeNull();
    await goOffline(other);
    expect((await runTool(s.root, "comment", { document: id, action: "resolve", thread })).ok).toBe(true);
    await other.page.context().setOffline(false);
    await expect.poll(() => cards(other)).toEqual([]);
    await other.page.close();
    expect((await runTool(s.root, "comment", { document: id, action: "reopen", thread })).ok).toBe(true);
    await expect.poll(() => cards(ed)).toEqual([ASKED]);
    withoutOffline(tab);
  });

  test("the shell hides the comments and shows them again", async () => {
    await ed.toFrame({ type: "erga-comments", show: false });
    await expect.poll(() => cards(ed)).toEqual([]);
    await ed.shows(`
      We go to Lisbon in May|, before the crowds.
    `);
    await ed.toFrame({ type: "erga-comments", show: true });
    await expect.poll(() => cards(ed)).toEqual([ASKED]);
    await ed.shows(`
      We go to {Lisbon in May}|, before the crowds.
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
    expect((await reply("**Total** · **$36**", { token: (await newToken(s.root, { label: "Edit test" })).token })).ok).toBe(true);
    // An agent's comment shows the agent: its name, then whose it is; a shared agent's picture is its label's letter.
    const others = `C ${cy} now Me too. E Edit test tester’s agent now Total · $36`;
    await expect.poll(() => cards(ed)).toEqual([`${ASKED} ${others}`]);
    expect(await ed.comments(`[...C.querySelectorAll(".msg strong")].map(n => n.textContent)`)).toEqual(["Total", "$36"]);
    // Only the person's own two comments have a pencil.
    expect(await ed.comments<number>(`C.querySelectorAll("[data-act=edit]").length`)).toBe(2);
    const editBox = async () => {
      const b = await theBox(ed);
      return b?.label == "Edit your comment" ? b.value : null;
    };
    /** The page's card knows that the window's box is over its edit's place: it shows the text itself until then. */
    const boxUp = () => ed.comments<boolean>(`!!C.querySelector(".slot.edit .reply:not(.was)")`);

    // ✎: the text in a box in its place, the caret at its end. Pete saw an empty field that filled in later: in every
    // frame, the box has the text when it shows, and the card shows the text (the comment, then in its box's place).
    let seen = await frames(ed);
    await ed.clickIn("erga-comments", "[data-act=edit]");
    await expect.poll(editBox).toEqual("June is cheaper?");
    await boxFocused(ed, "Edit your comment");
    await expect.poll(boxUp).toBe(true);
    let { card, box, up } = await seen.stop();
    expect(held(box)).toEqual(["June is cheaper?"]);
    expect(looks(card).map((f) => (f.text.includes("June is cheaper?") ? "comment" : f.box))).toEqual([
      "comment",
      "June is cheaper?",
      "Edit your comment",
    ]);
    // The card gives its place to the window's box only once that box is painted: the window's word of it comes in
    // that frame or after it. (2 ms: the two clocks' rounding.)
    expect(up).toBeGreaterThanOrEqual(box.find((b) => b.label == "Edit your comment")!.at - 2);

    // Enter: the comment as edited, at once, with its pencil and the thread's box for a reply; its answer changes nothing.
    for (let i = 0; i < 16; i++) await ed.press("Backspace");
    const source = "*June*, then.";
    await ed.type(source);
    seen = await frames(ed);
    await ed.press("Enter");
    const edited = `T tester now · edited June, then. T tester now Or July. ${others}`;
    await expect.poll(() => cards(ed)).toEqual([edited]);
    expect(await editBox()).toBeNull();
    await edits.pass();
    await settle(tab.page);
    ({ card, box } = await seen.stop());
    expect(held(box)).toEqual([source]);
    expect(looks(card.slice(card.findIndex((f) => f.text.includes("June, then."))))).toEqual([
      { text: edited, acts: "edit resolve close edit", box: "Reply", top: card[0].top, height: card[0].height },
    ]);

    // ✎ on the open card, then Esc: as it was, and nothing is sent. The card keeps its place and height, and the
    // edit's box is never empty.
    seen = await frames(ed);
    await ed.clickIn("erga-comments", "[data-act=edit]");
    await expect.poll(editBox).toEqual(source);
    await boxFocused(ed, "Edit your comment");
    await expect.poll(boxUp).toBe(true);
    await ed.press("Escape");
    await expect.poll(() => cards(ed)).toEqual([edited]);
    expect(await editBox()).toBeNull();
    ({ card, box } = await seen.stop());
    expect(held(box)[0]).toBe(source);
    expect(held(box)).not.toContain("");
    expect(looks(card).map((f) => f.box)).toEqual(["Reply", source, "Edit your comment"]);
    // (The last frame is the first one's picture again.)
    expect(looks([card.at(-1)!])).toEqual(looks([card[0]]));
    expect(new Set(card.map((f) => `${f.top} ${f.height}`)).size).toBe(1);

    // Refused (Save and Cancel are the box's buttons): the box stays open with the text it sent, and the reason above it.
    await ed.clickIn("erga-comments", "[data-act=edit]");
    await expect.poll(editBox).toEqual(source);
    await boxFocused(ed, "Edit your comment");
    await ed.type("!");
    await pressOn(tab.page, "erga-comment-box >> .save");
    // (The API's refusal as its body says it, with the status of an answer.)
    await edits.answer(200, { ok: false, error: "The server is busy." });
    await expect.poll(() => ed.comments<string | null>(`C.querySelector(".err")?.textContent ?? null`)).toEqual("The server is busy.");
    expect(await editBox()).toBe(source + "!");
    // (Cancel, with other words than the comment's in the box, asks first.)
    await pressOn(tab.page, "erga-comment-box >> .cancel");
    await ed.clickIn("erga-comments", "[data-act=discard]");
    await expect.poll(editBox).toEqual(null);
    await edits.end();

    // In the table: the new text, and when it was edited.
    const [c] = (await threadsOf(s.root, id))[0].comments;
    expect(c.text).toBe(source);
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
    // A selection by keys over the card: no style bar, which would stand on it. Esc closes the card: the bar comes.
    const bar = () => ed.controls<boolean>(`!C.getElementById("fmt").hidden`);
    for (let i = 0; i < 3; i++) await ed.press("Shift+ArrowRight");
    await settle(page);
    expect(await bar()).toBe(false);
    await ed.press("Escape");
    await expect.poll(bar).toBe(true);
    await ed.click(w.x, w.y);
    await expect.poll(async () => (await cards(ed))?.length).toBe(1);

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
    const reply = async (by: string, user = "tester") => {
      expect((await runTool(s.root, "comment", { document: id, action: "reply", thread, text: `${by}: ${long}` }, { user })).ok).toBe(true);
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
    await reply("Dee", cy);
    expect(await scrollOf(ed)).toMatchObject({ top: held, newest: false });
    // Only scrolling brings Dee's reply into view. Wait for the server before any other action redraws the card.
    const unread = async () => (await threadsOf(s.root, id)).find((t) => t.id == thread)!.comments.at(-1)!.unread;
    expect(await unread()).toBe(true);
    await tab.page.mouse.move(f.x + msgs!.x, f.y + msgs!.y);
    await tab.page.mouse.wheel(0, 4000);
    await expect.poll(unread).toBeUndefined();
    await up(200);
    await clickBox(ed, "Reply");
    await ed.type("May, then.");
    await ed.press("Enter");
    // (An agent of theirs commented in this thread, so their reply asks it: its row comes under the reply. The wheel
    // below waits for it: a turn of the wheel in the frame that draws a card again is lost.)
    const ended = "T tester now May, then. Erga tester’s agent Its turn ended with no reply here.";
    await until(async () => (await cards(ed))?.some((c) => c.endsWith(ended)), 5000, "the person's reply shows, and the agent's turn ends");
    expect((await scrollOf(ed))!.newest).toBe(true);
    await up(4000);
    // At the thread's top, its rightmost button is clear of its scrollbar: a Mac's, once used, takes presses in the scroll box's right
    // 14 px (Pete, 2026-12-17). Also with a long name, which wraps; its time and "· edited" stay one line high each.
    const clear = await ed.comments<{ gaps: number[]; lines: number[] }>(`(() => {
      const m = C.querySelector(".card.th:not(.dim) .msgs"), name = m.querySelector(".nm").firstChild, was = name.textContent;
      const gap = () => m.getBoundingClientRect().right - m.querySelector("[data-act=close]").getBoundingClientRect().right;
      const short = gap();
      name.textContent = "Maximiliana Konstantinopoulou-Vanderberg ";
      const long = gap(), lines = [...m.querySelector(".who").querySelectorAll(".t")].map((t) => Math.round(t.offsetHeight / parseFloat(getComputedStyle(t).lineHeight)));
      name.textContent = was;
      return { gaps: [short, long], lines };
    })()`);
    expect(Math.min(...clear!.gaps)).toBeGreaterThanOrEqual(16);
    expect(clear!.lines).toEqual([1, 1]);
    // Closed and opened again, the thread forgets where the person scrolled: its newest comment shows, from its first paint.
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
    // Two taps elsewhere in the text (the first one leaves the selection as it is), then the box again: the caret
    // stays where she tapped, also as the comment goes.
    const tapped = await ed.charAt("p", 2);
    await ed.click(tapped.x, tapped.y);
    await ed.click(tapped.x, tapped.y);
    await tab.page.locator("erga-comment-box #box").click({ position: { x: 2, y: 12 } });
    await boxFocused(ed, "Comment");
    await ed.type("@");
    await tab.page.locator("erga-comment-box [role=option]").filter({ hasText: "tester" }).click();
    await boxFocused(ed, "Comment");
    expect((await theBox(ed))!.value).toBe("@[tester] ");
    // (The comment waits in the tab: the taps below come before its answer.)
    const calls = await hold(tab.page, { url: /\/api\/tools\/comment/, method: "POST", body: '"text"' });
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
      We| go to {Lisbon in May}, before the {crowds}.
    `);
    // A tap elsewhere closes it, also before the comment's answer (then, when it has come); a tap on the highlight
    // opens it again.
    const elsewhere = await ed.charAt("p", 2);
    await ed.click(elsewhere.x, elsewhere.y);
    await calls.pass();
    await calls.end();
    await expect.poll(() => cards(ed)).toEqual([]);
    await ed.shows(`
      We| go to {Lisbon in May}, before the {crowds}.
    `);
    const word = await ed.charAt("p", 37);
    await ed.click(word.x, word.y);
    await expect.poll(() => cards(ed)).toEqual(["T tester now @tester Or five?"]);
    expect(await sheet()).toEqual([0, 0, 0]);
  });

  test('@agent in a reply: no question; the comment shows one time, then "Agent is typing…", then the reply that the agent wrote with the comment tool, as Erga, their agent; or why none', async ({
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
    const asked = `@agent what does May mean here? @script ${JSON.stringify(steps)}`;
    // A click on the thread's highlight opens it, with its box for a reply.
    const word = await ed.charAt("p", TEXT.indexOf("Lisbon") + 2);
    await ed.click(word.x, word.y);
    await clickBox(ed, "Reply");
    // @agent is the list's first row, also once the people come (a press of ArrowDown would reach @[tester]).
    await ed.type("@");
    await expect.poll(() => page.locator("erga-comment-box [role=option]").filter({ hasText: "tester" }).count()).toBe(1);
    await ed.press("Tab");
    expect((await theBox(ed))!.value).toBe("@agent ");
    await page.keyboard.insertText(asked.slice("@agent ".length));
    // Pete saw his comment twice for a moment after Enter, then "Erga … working" in the second one's place. Each time
    // the card changes, from Enter until the reply: how many times it shows the comment, and each line that says the
    // agent works.
    await ed.comments(`(() => {
      const seen = (window.__asked = { most: 0, least: 9, typing: [] });
      const look = () => {
        const msgs = [...C.querySelectorAll('.card.th[data-thread="${thread}"] .msg')];
        const n = msgs.filter((m) => m.textContent == ${JSON.stringify(asked)}).length;
        if (n || seen.most) (seen.most = Math.max(seen.most, n)), (seen.least = Math.min(seen.least, n));
        for (const t of msgs.filter((m) => m.classList.contains("typing"))) if (!seen.typing.includes(t.textContent)) seen.typing.push(t.textContent);
      };
      new MutationObserver(look).observe(C, { subtree: true, childList: true, characterData: true });
    })()`);
    // The call's answer waits, as it did for Pete's agent to start: the document tells the page of the comment first,
    // and the card, which showed it on its way, shows it as the thread has it. Then the answer comes.
    const answers = await hold(page, { url: /\/api\/tools\/comment/, method: "POST", body: '"reply"' }, { answers: true });
    await ed.press("Enter");
    const card = async () => (await cards(ed))?.find((c) => c.includes("June, then.")) ?? "";
    await until(
      () =>
        ed.comments<boolean>(
          // (As the thread has it: its pencil names it. On its way, its pencil names none.)
          `(() => { const c = C.querySelector('.card.th[data-thread="${thread}"]'); return !c.querySelector('[data-act=edit][data-comment=""]') && [...c.querySelectorAll(".msg")].some((m) => m.textContent == ${JSON.stringify(asked)}); })()`
        ),
      5_000,
      "the thread has the comment before the call's answer"
    );
    await answers.end();
    // The box went with the person's session: the agent starts at once, and the thread says so, with no name (below).
    await until(
      async () => (await card()).endsWith(`${asked} Erga tester’s agent now Yes: May has fewer people.`),
      10_000,
      "the agent's reply shows",
      card
    );
    // In every state of the card, the comment one time; and the line of the agent at work was these words alone.
    expect(await ed.comments("window.__asked")).toEqual({ most: 1, least: 1, typing: ["Agent is typing…"] });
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
    expect(said.map((i) => i.text)).toEqual([expect.stringMatching(/^In a comment on ".*": @agent what does May mean here\?/)]);

    // A turn that ends with an answer in the panel alone, and no reply in the thread: the line goes, and the thread
    // says why. The panel's answer stays in the panel.
    const silent = `@agent and June? @script ${JSON.stringify([{ text: "I looked.", delay: 300 }])}`;
    await clickBox(ed, "Reply");
    await page.keyboard.insertText(silent);
    await ed.press("Enter");
    await until(async () => (await card()).endsWith(`${silent} Agent is typing…`), 5_000, "the agent at work", card);
    await until(
      async () => (await card()).endsWith(`${silent} Erga tester’s agent Its turn ended with no reply here.`),
      10_000,
      "the thread says the turn ended with no reply",
      card
    );
  });

  test("@agent, and a reply with no tag in its thread, reach the agent that the panel is on, a terminal's session attached by the bridge: its message names the thread and the comment tool, and its reply with that tool shows as that agent's", async () => {
    // Pete's connected Claude Code answered his comments in its panel, and each thread said "Its turn ended with no
    // reply here.": its message had no thread. The agent here is the bridge's client with a token, as a terminal's
    // session attaches; it has the message alone, and the tools of POST /mcp, which the bridge's MCP server passes on.
    const { token, error } = await newToken(s.root, { label: "Claude Code" });
    expect(error).toBe("");
    const bridge = new ErgaBridgeClient({
      origin: s.root,
      id: "e2e-comments",
      agent: "claude-code",
      label: "Claude Code",
      version: "dev",
      token: async () => token,
      async onMessage(msg) {
        if (msg.type != "prompt") return;
        const [, to, document] = /action reply, thread (\S+)\), in document (\S+), page/.exec(msg.text) ?? [];
        const text = msg.text.includes("August") ? "August is hot." : "September is mild.";
        await fetch(`${s.root}/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "edit", arguments: { op: "comment", document, action: "reply", thread: to, text } },
          }),
        });
        bridge.sendEvent(msg.doc, { t: "text", delta: "Replied in the thread." });
        bridge.sendEvent(msg.doc, { t: "busy", busy: false });
      },
    });
    const panel = async () => ((await (await fetch(`${s.root}/api/agent?doc=${id}`)).json()) as { thread?: string }).thread ?? "";
    let gone: unknown;
    try {
      await bridge.start();
      bridge.bind(id, { label: "Claude Code", sessionId: "e2e-c1", attached: true });
      await until(async () => (await panel()) == "local:e2e-comments:e2e-c1", 5_000, "the document's panel is on the connected agent");
      const card = async () => (await cards(ed))?.find((c) => c.includes("June, then.")) ?? "";
      const asked = ["@agent and August?", "And September?"];
      const theirs = ["August is hot.", "September is mild."].map((t) => `C Claude Code tester’s agent now ${t}`);
      for (const [i, text] of asked.entries()) {
        await clickBox(ed, "Reply");
        await ed.page.keyboard.insertText(text);
        await ed.press("Enter");
        await until(
          async () => (await card()).endsWith(`${text} ${theirs[i]}`),
          10_000,
          `the connected agent's reply to "${text}" shows`,
          card
        );
      }
      // Its replies are that agent's, and no turn's end left "no reply" in their place.
      expect((await card()).endsWith(`${asked[0]} ${theirs[0]} T tester now ${asked[1]} ${theirs[1]}`)).toBe(true);
      expect((await threadsOf(s.root, id)).find((t) => t.id == thread)!.comments.slice(-1)).toMatchObject([
        { by: "tester", via: "a shared agent (Claude Code)", text: "September is mild." },
      ]);
    } finally {
      // The person disconnects it: the document's panel is Erga's own agent's again.
      gone = await ed.page.evaluate(
        ([doc, model]) =>
          fetch(`/api/agent/disconnect?doc=${doc}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ model }),
          }).then((r) => r.json()),
        [id, localChoice("e2e-comments")]
      );
      bridge.stop();
    }
    // Erga's own agent heard neither comment.
    expect(gone).toMatchObject({ ok: true, thread: "embedded" });
    expect((await conversation(s.root, id)).items.some((i) => i.text?.includes("August"))).toBe(false);
  });

  test("⌘F searches only the document and open comment cards, never the agent pane; second ⌘F falls through to native find", async ({
    tab,
  }) => {
    const page = tab.page;
    // Open the agent pane, which already holds "May" from the @agent turn above, and verify assistive tech can read it.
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
    const beforeListKey = await ed.source();
    await ed.press("ControlOrMeta+Shift+Digit8");
    expect(await ed.source()).toBe(beforeListKey);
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

    // The close button clears highlights and returns focus to the document frame.
    await clickOn(page, "#erga-find-close");
    await expect.poll(async () => (await barState()).open).toBe(false);
    await expect.poll(async () => (await highlights()).total).toBe(0);
    await expect.poll(() => page.evaluate(() => document.activeElement?.id)).toBe("frame");

    // A selection fills Find. A late image pushes the next Lisbon down inside the scrolling article.
    await ed.frame(`{
      document.documentElement.style.overflowAnchor="none";
      document.body.style.minHeight="240vh";
      const p=document.querySelector("p"), pane=document.createElement("div");
      pane.style.cssText="max-height:300px;overflow:auto;overflow-anchor:none";
      p.before(pane);
      pane.append(p);
      pane.insertAdjacentHTML("beforeend", '<img id="delayed" style="display:block;width:80px"><div id="port" style="margin-bottom:300px">Lisbon harbour</div>');
    }`);
    const spot = await ed.charAt("p", TEXT.indexOf("Lisbon"));
    await ed.click(spot.x, spot.y);
    for (let i = 0; i < 6; i++) await ed.press("Shift+ArrowRight");
    await ed.press("ControlOrMeta+f");
    await expect.poll(async () => (await barState()).count).toBe("1 of 2");
    expect(await page.locator("#erga-find-input").inputValue()).toBe("Lisbon");
    await ed.frame(`(async () => {
      const pic=document.getElementById("delayed");
      pic.src='data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="860"></svg>');
      await pic.decode();
      pic.parentElement.style.marginTop="140px";
    })()`);
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await barState()).count).toBe("2 of 2");
    const port = page.frameLocator("#frame").locator("#port");
    await expect.poll(() => port.evaluate((el) => el.parentElement!.scrollTop)).toBeGreaterThan(600);
    // Escape leaves the visible result in place, even after focus returns to the original selection.
    const before = await port.boundingBox();
    expect(before).not.toBeNull();
    await page.keyboard.press("Escape");
    await expect.poll(async () => (await barState()).open).toBe(false);
    await expect.poll(async () => (await highlights()).total).toBe(0);
    await expect.poll(() => ed.frame<boolean>("document.hasFocus()")).toBe(true);
    await settle(page);
    expect(await port.boundingBox()).toEqual(before);
    expect(await ed.frame<string>("String(getSelection())")).toBe("Lisbon");

    await clickOn(page, "#agent-close");
    await until(() => page.evaluate(() => !document.body.classList.contains("agent-open")), 3000, "agent pane closes");
  });
});
