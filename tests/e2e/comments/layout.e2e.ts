// Where the comments' cards stand, and what closes one (Pete's reports of 2026-12-13): on a short page with four long
// threads, the page scrolls to the last card's end, and the cards scroll with their text (2026-12-15); a new comment's card stands at its text, on the screen, and the
// others make room; every card has ✓ and ✎; a box that is emptied stays open, and words that are not sent go only
// with Discard; a box of many lines shows one send button. Then the same on a phone, in the sheet; and the sheet with
// the phone's keyboard up (Pete's iPhone, 2026-12-14: comments.ts, phoneKeyboard).
//
// C5, budget 3.5 s (tests/e2e/budget.ts; 3 until the phone's keyboard, 2026-12-14). The risk it covers: A new comment's
// card, or the open thread's, stands under the others or off the screen; the page cannot scroll to the last card's
// end. A card at rest trails its text by a frame as the page scrolls. A card shows without ✓ or ✎. A box closes as its last letter goes, or a press loses words that are not sent
// with no question. A second send button shows behind the box's. On a phone with its keyboard up, the box stands
// apart from its sheet, or the sheet's box and note are under the phone's bars or the keyboard, or the note is over
// the box, or the sheet has empty room or the agent's circle under them.
import { expect, journey, servers, test, until } from "../helpers/fixtures";
import { decodePng } from "../../../dev/demos/png-diff";
import { cdpOf, openEditor, type Editor } from "../helpers/editor";
import { runTool } from "../helpers/tools";
import { boxFocused, cards, clickBox, conversation, phoneKeyboard, theBox, threadsOf } from "./comments";

const s = await servers.main();

/** Whether the agent's circle shows, and whether its panel is open. */
const CIRCLE = `[getComputedStyle(document.querySelector(".agent")).visibility, document.body.classList.contains("agent-open")]`;

const LINES = [
  "Alpha is the first line.",
  "Bravo comes second.",
  "Charlie is third.",
  "Delta is the fourth line.",
  "Echo is the last line.",
];
const LONG = "Today every page in edit mode loads the code for Settings, the Pages menu and the agent chat, even if you never open them.";
/** Text that takes more than one line of a box. */
const WRAPS = "We could fly out on the Saturday instead, and come back on the Thursday after that one.";

interface Card {
  id: string;
  top: number;
  bottom: number;
  open: boolean;
  acts: string;
}

/** The cards and the first line of each commented text (by its words), px in the page's window; and the window's height. */
const layout = async (ed: Editor) =>
  (await ed.comments<{ tall: number; cards: Card[]; lines: Record<string, { top: number; bottom: number }> }>(`(() => {
    const lines = ["erga-comment", "erga-comment-on"].flatMap((name) => [...(CSS.highlights.get(name) ?? [])]).map((r) => {
      const b = r.getClientRects()[0];
      return [r.toString(), { top: b.top, bottom: b.bottom }];
    });
    return { tall: innerHeight, lines: Object.fromEntries(lines), cards: [...C.querySelectorAll(".card.th")].map((c) => {
      const r = c.getBoundingClientRect();
      return { id: c.dataset.thread, top: r.top, bottom: r.bottom, open: !c.classList.contains("dim"),
        acts: [...c.querySelectorAll("[data-act]")].map((b) => b.dataset.act).join(" ") };
    }) };
  })()`))!;

/** The question over a box with words that are not sent, as its card shows it; null with none. */
const question = (ed: Editor) => ed.comments<string | null>(`C.querySelector(".ask span")?.textContent ?? null`);

/** Close is the open card's last header button. Only Send stays beside the input. */
async function clickX(ed: Editor) {
  expect(await ed.page.locator("erga-comment-box .reply > button:visible").count()).toBe(1);
  // A long thread opens at its end. Scroll the header into view before pressing Close.
  await ed.page.frameLocator("#frame").locator("erga-comments .th:not(.dim) .who [data-act=close]:last-child").click();
}

/** How far the window's send button is from the one that the page draws under it (px, across and down). */
async function sendButtons(ed: Editor) {
  const under = await ed.comments<{ x: number; y: number; z: number }>(`(() => {
    const r = C.querySelector(".card.th:not(.dim) .slot .go").getBoundingClientRect();
    return { x: r.left, y: r.top, z: window.ergaFrame.zoom };
  })()`);
  const over = await ed.eval<{ x: number; y: number }>(`(() => {
    const r = document.querySelector("erga-comment-box").shadowRoot.querySelector(".go").getBoundingClientRect();
    return { x: r.left, y: r.top };
  })()`);
  const f = await ed.frameAt();
  return [Math.round(Math.abs(f.x + under!.x * under!.z - over.x)), Math.round(Math.abs(f.y + under!.y * under!.z - over.y))];
}

journey("where the comments' cards stand, and what closes one", () => {
  let ed: Editor;
  let id = "";
  /** The threads on Alpha, Bravo, Charlie and Delta. */
  const ids: string[] = [];
  const reply = async (thread: string) =>
    expect((await runTool(s.root, "comment", { document: id, action: "reply", thread, text: `Reply. ${LONG}` })).ok).toBe(true);
  /** The page scrolled as far down as it goes. */
  const toEnd = () => ed.frame(`window.scrollTo(0, 1e6)`);
  /** The new comment's box on the last line's last word. */
  const compose = async () => {
    await ed.clickEnd("p:nth-of-type(5)");
    await ed.idle();
    for (let i = 0; i < 5; i++) await ed.press("Shift+ArrowLeft");
    await ed.press("ControlOrMeta+Alt+m");
    await boxFocused(ed, "Comment");
  };
  /** Each card stands under the one before it, 10 px apart or more, in the order given. */
  const apart = (list: Card[]) => {
    for (let i = 1; i < list.length; i++) expect(list[i].top).toBeGreaterThanOrEqual(list[i - 1].bottom + 9.5);
  };

  test("four long threads on a short page: each card has ✓ and ✎, and the page scrolls to the last card's end", async ({ tab }) => {
    await tab.page.setViewportSize({ width: 1440, height: 700 });
    ed = await openEditor(tab, s, "column"); // the one page load of this journey
    id = (await ed.eval<string>(`document.querySelector('meta[name="erga-base"]').content`)).replace(/^\/d\//, "");
    await ed.clickEnd("p");
    await ed.idle();
    for (const [i, line] of LINES.entries()) {
      if (i) await ed.press("Enter");
      await tab.page.keyboard.insertText(line);
    }
    for (const quote of ["Alpha", "Bravo", "Charlie", "Delta"]) {
      const add = { document: id, action: "add", page: "index.html", quote, text: `${quote}: ${LONG}` };
      // (Once the server has the typed text: a comment's words must be in it.)
      const made = (await until(
        async () => (await runTool<{ thread: { id: string } }>(s.root, "comment", add)).result,
        5_000,
        `a comment on ${quote}`
      ))!;
      ids.push(made.thread.id);
      await reply(made.thread.id);
    }
    await expect.poll(async () => (await cards(ed))?.filter((c) => c.includes("Reply.")).length).toBe(4);
    const at = await layout(ed);
    const stand = ids.map((t) => at.cards.find((c) => c.id == t)!);
    // No card is open: each has its thread's ✓, and ✎ on each of the person's own comments.
    expect(stand.map((c) => [c.open, c.acts])).toEqual(ids.map(() => [false, "edit resolve edit"]));
    // The first one at its text, the others under it: the last one ends far under the page's last line, and the window.
    expect(Math.abs(stand[0].top - at.lines.Alpha.top)).toBeLessThanOrEqual(1);
    apart(stand);
    expect(stand[3].bottom).toBeGreaterThan(at.tall);
    // Pete could not scroll to the last card's end: the page scrolls that far.
    await toEnd();
    await expect.poll(async () => (await layout(ed)).cards.find((c) => c.id == ids[3])!.bottom).toBeLessThanOrEqual(at.tall - 7);
    await ed.frame(`window.scrollTo(0, 0)`);
  });

  test("the cards move with their text as the page scrolls, in every frame the browser draws", async ({ tab }) => {
    // (Pete, 2026-12-15: "jerkiness when I scroll". A card that the page's script placed again after each scroll stood
    // where its text had been a frame before: 7 to 33 px behind it at a trackpad's speed.) Marked to be found in a
    // picture: Alpha's highlight green, the cards' tops magenta.
    await ed.frame(
      `document.head.insertAdjacentHTML("beforeend", "<style>::highlight(erga-comment) { background-color: #00ff00 }</style>")`
    );
    await ed.comments(
      `C.append(Object.assign(document.createElement("style"), { textContent: ".card.th { border-top: 6px solid #ff00ff }" }))`
    );
    const cdp = await cdpOf(tab.page);
    const shots: Buffer[] = [];
    const shot = (e: { data: string; sessionId: number }) => {
      shots.push(Buffer.from(e.data, "base64"));
      void cdp.send("Page.screencastFrameAck", { sessionId: e.sessionId }).catch(() => {});
    };
    cdp.on("Page.screencastFrame", shot);
    await cdp.send("Page.startScreencast", { format: "png", everyNthFrame: 1 });
    try {
      // (30 px: Alpha's card stays clear of the window's bar over the page's top right.)
      const f = await ed.frameAt();
      await cdp.send("Input.synthesizeScrollGesture", {
        x: f.x + 300,
        y: f.y + 300,
        yDistance: -30,
        speed: 300,
        gestureSourceType: "mouse",
      });
    } finally {
      await cdp.send("Page.stopScreencast");
      cdp.off("Page.screencastFrame", shot);
    }
    // In each picture: the first row of the card's top, less the first row of its text's highlight.
    const first = (png: { width: number; height: number; rgba: Uint8Array }, [r, g, b]: number[]) => {
      for (let y = 0; y < png.height; y++)
        for (let x = 0, n = 0; x < png.width; x++) {
          const i = (y * png.width + x) * 4;
          if (Math.abs(png.rgba[i] - r) + Math.abs(png.rgba[i + 1] - g) + Math.abs(png.rgba[i + 2] - b) < 60 && ++n == 8) return y;
        }
      return null;
    };
    // (Alpha's card stands at its text's top: 0 apart. A picture that misses either is one without a card or a page.)
    const apartBy = shots
      .map((s) => decodePng(s))
      .flatMap((png) => {
        const card = first(png, [255, 0, 255]),
          text = first(png, [0, 255, 0]);
        return card == null || text == null ? [] : [card - text];
      });
    expect(apartBy.length).toBeGreaterThan(5);
    expect(apartBy.filter((d) => Math.abs(d) > 2)).toEqual([]);
    await ed.frame(`window.scrollTo(0, 0)`);
  });

  test("a new comment's card stands at its text, on the screen, and the others make room; emptied, its box stays open", async () => {
    await compose();
    const at = await layout(ed);
    const mine = at.cards.find((c) => c.id == "")!;
    // Pete's new card stood under the others, off the screen. It is at its text's line, whole in the window, and so is its box.
    expect(Math.abs(mine.top - at.lines["line."].top)).toBeLessThanOrEqual(1);
    expect(mine.bottom).toBeLessThanOrEqual(at.tall);
    const box = (await theBox(ed))!.rect;
    expect(box.top + box.height).toBeLessThanOrEqual(at.tall);
    // The others stand over it, in their order.
    apart([...ids.map((t) => at.cards.find((c) => c.id == t)!), mine]);
    // Its last character deleted: the box is open as before, with the keys. Its x closes it, as Esc does, with no question.
    await ed.type("x");
    await ed.press("Backspace");
    await expect.poll(async () => (await theBox(ed))?.value).toBe("");
    await boxFocused(ed, "Comment");
    // (Beside a card in the rail, the agent's circle stays: it goes only from under a sheet's box.)
    expect(await ed.eval<unknown[]>(CIRCLE)).toEqual(["visible", false]);
    expect((await layout(ed)).cards.some((c) => c.id == "")).toBe(true);
    await clickX(ed);
    await expect.poll(async () => (await cards(ed))?.length).toBe(4);
    expect(await theBox(ed)).toBeNull();
  });

  test("words that are not sent: Esc and a click on another thread ask first; Keep keeps them, Discard does the press; a wrapped box shows one send button", async () => {
    const held = async () => [(await theBox(ed))?.label, (await theBox(ed))?.value];
    await compose();
    await ed.type("Keep me");
    // Esc: the question, and the box as it was. Esc again: the question goes, the words stay.
    await ed.press("Escape");
    await expect.poll(() => question(ed)).toBe("Discard what you wrote?");
    expect(await held()).toEqual(["Comment", "Keep me"]);
    await ed.press("Escape");
    await expect.poll(() => question(ed)).toBeNull();
    expect(await held()).toEqual(["Comment", "Keep me"]);
    // The card's × does as Esc: it asks too. Keep: the box has the keys again, with its words.
    await clickX(ed);
    await expect.poll(() => question(ed)).toBe("Discard what you wrote?");
    await ed.clickIn("erga-comments", "[data-act=keep]");
    await expect.poll(() => question(ed)).toBeNull();
    await boxFocused(ed, "Comment");
    expect(await held()).toEqual(["Comment", "Keep me"]);
    // A click on another thread's card asks too. Discard: the click is done. That thread is open, at its text, whole
    // in the window; nothing was sent.
    // (Its last comment's words: the card's first line is under the window's bar, over the new comment's card.)
    const delta = `.card.th[data-thread="${ids[3]}"] .msg:last-child`;
    await ed.clickIn("erga-comments", delta);
    await expect.poll(() => question(ed)).toBe("Discard what you wrote?");
    await ed.clickIn("erga-comments", "[data-act=discard]");
    await expect.poll(held).toEqual(["Reply", ""]);
    const at = await layout(ed);
    const open = at.cards.find((c) => c.open)!;
    expect(open.id).toBe(ids[3]);
    expect(Math.abs(open.top - at.lines.Delta.top)).toBeLessThanOrEqual(1);
    expect(open.bottom).toBeLessThanOrEqual(at.tall);
    expect((await threadsOf(s.root, id)).length).toBe(4);
    // A reply of many lines: Pete saw the page's grey button behind the window's blue one. They are one on the other.
    await clickBox(ed, "Reply");
    const one = (await theBox(ed))!.lines.box;
    await ed.page.keyboard.insertText(WRAPS);
    await expect.poll(async () => (await theBox(ed))!.lines.box).toBeGreaterThan(one);
    await expect.poll(() => sendButtons(ed)).toEqual([0, 0]);
    // The thread grows while its box has words: its card stays open, and the page scrolls to its end.
    await reply(ids[3]);
    await expect.poll(async () => (await cards(ed))?.filter((c) => c.includes("Reply.")).length).toBe(4);
    await expect.poll(async () => (await cards(ed))?.find((c) => c.startsWith("T tester now Delta"))?.split("Reply.").length).toBe(3);
    await toEnd();
    await expect.poll(async () => (await layout(ed)).cards.find((c) => c.open)!.bottom).toBeLessThanOrEqual(at.tall);
    expect(await held()).toEqual(["Reply", WRAPS]);
    await clickX(ed);
    await expect.poll(() => question(ed)).toBe("Discard what you wrote?");
    await ed.clickIn("erga-comments", "[data-act=discard]");
    await expect.poll(async () => (await layout(ed)).cards.some((c) => c.open)).toBe(false);
    // An edit that makes its thread longer than its card, which shows its end: the question over the edit's box is in sight.
    const third = await ed.charAt("p:nth-of-type(3)", 2);
    await ed.click(third.x, third.y);
    await expect.poll(async () => (await layout(ed)).cards.find((c) => c.open)?.id).toBe(ids[2]);
    await ed.clickIn("erga-comments", `.card.th[data-thread="${ids[2]}"] [data-act=edit]`);
    await boxFocused(ed, "Edit your comment");
    await ed.page.keyboard.insertText(` ${WRAPS}`);
    await ed.press("Escape");
    await expect
      .poll(() =>
        ed.comments<boolean>(`(() => {
          const ask = C.querySelector(".ask"), msgs = ask?.closest(".msgs");
          return !!msgs && msgs.scrollHeight > msgs.clientHeight && ask.getBoundingClientRect().top >= msgs.getBoundingClientRect().top - 1;
        })()`)
      )
      .toBe(true);
    await ed.clickIn("erga-comments", "[data-act=discard]");
    await boxFocused(ed, "Reply");
    await ed.press("Escape");
    await expect.poll(async () => (await layout(ed)).cards.some((c) => c.open)).toBe(false);
    // A card far under its text, clicked: the page scrolls its text into view, and the card stands at it.
    await toEnd();
    // (The cards go with the page in its next frame: the click waits for the card to be in the window.)
    await expect.poll(async () => (await layout(ed)).cards.find((c) => c.id == ids[3])!.bottom).toBeLessThanOrEqual(at.tall);
    await ed.clickIn("erga-comments", delta);
    await expect
      .poll(async () => {
        const now = await layout(ed);
        const card = now.cards.find((c) => c.id == ids[3])!;
        return card.open && now.lines.Delta.top >= 0 && Math.abs(card.top - now.lines.Delta.top) <= 1 && card.bottom <= now.tall;
      })
      .toBe(true);
  });

  test("on a phone, the sheet has ✓ and ✎; its box stays open when emptied, asks before it loses words, and shows one send button; a new comment's sheet is on the screen, its text over it", async ({
    tab,
  }) => {
    await tab.page.setViewportSize({ width: 390, height: 760 });
    const sheet = () =>
      ed.comments<{ acts: string; top: number; under: number } | null>(`(() => {
        const c = C.querySelector(".card.sheet"), r = c?.getBoundingClientRect();
        return c ? { acts: [...c.querySelectorAll("[data-act]")].map((b) => b.dataset.act).join(" "), top: r.top, under: innerHeight - r.bottom } : null;
      })()`);
    // The open thread is in the sheet, with its ✓ and each ✎.
    await expect.poll(async () => (await sheet())?.acts).toBe("edit resolve close edit edit");
    await tab.page.locator("erga-comment-box #box").click({ position: { x: 2, y: 12 } });
    await boxFocused(ed, "Reply");
    await ed.type("x");
    await ed.press("Backspace");
    await expect.poll(async () => (await theBox(ed))?.value).toBe("");
    await boxFocused(ed, "Reply");
    const one = (await theBox(ed))!.lines.box;
    await ed.page.keyboard.insertText(WRAPS);
    await expect.poll(async () => (await theBox(ed))!.lines.box).toBeGreaterThan(one);
    await expect.poll(() => sendButtons(ed)).toEqual([0, 0]);
    await clickX(ed);
    await expect.poll(() => question(ed)).toBe("Discard what you wrote?");
    expect((await theBox(ed))!.value).toBe(WRAPS);
    await ed.clickIn("erga-comments", "[data-act=discard]");
    await expect.poll(sheet).toBeNull();
    // A new comment: its sheet at the window's bottom, its text over the sheet; Esc closes it.
    await ed.clickEnd("p:nth-of-type(5)");
    await ed.idle();
    for (let i = 0; i < 5; i++) await ed.press("Shift+ArrowLeft");
    await ed.clickIn("erga-controls", "[data-act=comment]");
    await boxFocused(ed, "Comment");
    await expect
      .poll(async () => {
        const at = await sheet();
        return !!at && at.under == 0 && (await layout(ed)).lines["line."].bottom <= at.top;
      })
      .toBe(true);
    expect((await sheet())?.acts).toBe("close");
    await ed.press("Escape");
    await expect.poll(sheet).toBeNull();
    expect((await threadsOf(s.root, id)).length).toBe(4);
  });

  test("on a phone with its keyboard up, the box stays over its place in the sheet as the phone pans to it, clear of the phone's bars, with the note under it at the sheet's end and no circle; sent, it is the thread's Reply box, in its place; a reply the same", async ({
    tab,
  }) => {
    // Pete's iPhone: a loose box with his words stood over the page's text, far over the sheet; the sheet's own box
    // and its note were under the phone's bars. (His page was drawn smaller than 100%.) Then, 2026-12-13: the note
    // was over the box, and 72 px of empty sheet under it. (The comment is on the typed "@agent" itself: agent-tag.e2e.ts.)
    const right = { box: [0, 0], bars: 0, note: 0, sheet: 0, gap: 0, end: 0, circle: 0 };
    await ed.clickEnd("p:nth-of-type(5)");
    await ed.idle();
    await ed.press("ControlOrMeta+Minus");
    const phone = await phoneKeyboard(ed, 300);
    try {
      await ed.type(" @agent");
      await boxFocused(ed, "Comment");
      await phone.show();
      await expect.poll(phone.sees).toEqual(right);
      expect(await ed.comments(`[...CSS.highlights.get("erga-comment-on")].map(String)`)).toEqual(["@agent"]);
      // His words, sent (the scripted model's answer rides in them): one box, the thread's, empty, in its place.
      await tab.page.keyboard.insertText(`what devbox? @script ${JSON.stringify([{ text: "None." }])}`);
      await ed.press("Enter");
      // (The keys are the page's again: the sheet is back at the keyboard, before the phone pans back.)
      await expect.poll(async () => [(await theBox(ed))?.label, (await theBox(ed))?.focused]).toEqual(["Reply", false]);
      await expect.poll(phone.sees).toEqual(right);
      await phone.show();
      await expect.poll(phone.sees).toEqual(right);
      expect((await theBox(ed))!.value).toBe("");
      // A reply, at 100%.
      await ed.press("ControlOrMeta+Digit0");
      await tab.page.locator("erga-comment-box #box").click({ position: { x: 2, y: 12 } });
      await boxFocused(ed, "Reply");
      await ed.type("Which one?");
      await phone.show();
      await expect.poll(phone.sees).toEqual(right);
      await ed.press("Enter");
      await expect.poll(async () => (await cards(ed))?.at(-1)).toContain("Which one?");
      await expect.poll(phone.sees).toEqual(right);
      expect((await theBox(ed))!.value).toBe("");
    } finally {
      await phone.off();
    }
    await until(async () => !(await conversation(s.root, id)).busy, 5_000, "the agent's turn ends");
  });
});
