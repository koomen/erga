// Helpers for the agent's journeys (turn.e2e.ts, documents.e2e.ts, tools.e2e.ts): the person's agent panel on a page
// (a message sent, the answers, the turn's line), and a person who runs tools with a token.
//
// The risks that G1 (turn.e2e.ts, the editor) and G3 (documents.e2e.ts, Documents) cover: The agent's turn is not
// shown, cannot be undone, or acts without the person's Approve. The agent's steps do not show as they come, do not
// fold behind their line when the reply lands, or cannot be opened; a line has no time. A sent message shows nothing
// until the model's first word. A file attached comes back twice when the tab loads again. An answer's Markdown shows
// as written, a heading is larger than the text, or an address that is no web page is a link. A document's panel shows
// another page's thread, or opens or closes because of another page. The + (or the service menu's New conversation)
// ends a conversation with messages without asking, the question is not a dialog in the middle of the dimmed pane, the
// pane behind it takes a click or Tab leaves the dialog, Cancel, Esc or a click on the dimmed pane ends the
// conversation or closes the pane, an empty one asks, or the question says wrongly whether the old one can be opened
// again. A message half typed for one session (a document's thread, a connected agent's) shows in another one's box, or
// is not there in a second tab of its own. A reader's page loaded again shows the pane at its thread's first line, not
// at its end or where the person read back to; a long thread (a connected agent's too) comes back after a reload, or
// after its bridge comes back, near its top or at its end, not at the row read back to; scrolled to its end, the log sets
// its own scrollTop in the person's scroll; scrolled up, at 100% or a larger text size, the log shows none of it. The
// editor's pane loses its place when its conversation is read again (its socket opens again); read back, it shows no
// "Jump to latest", or that button does not take it to the end. A connected local agent bridge
// fails to enable the panel, route prompts and approvals, or sync edits. The panel's menu cannot disconnect a connected
// agent, or the agent comes back by itself; Connect an agent does not open from the panel, or stays open when the agent
// connects. An agent service that can't be reached leaves the pane with no way to try again but a reload; a person it
// does not know gets no Connect button, or a sign-in window whose page can send the Erga tab to another address, or
// that leaves the pane as it was. A run that needs a connection shows only an address to open, with no card, or the
// pane does not go on when the service does. The admin's test of the connection says nothing, or not what this browser
// got from the service.
//
// The agent runs on the scripted model (agents/script-model.ts): a message with `@script [steps]` plays the tool calls and
// the answers that it lists. No model is in the loop.
import type { Frame } from "playwright-core";
import { expect, settle, until, type Page, type Server } from "../helpers/fixtures";
import { newToken } from "../helpers/new-token";
import { runTool, textOf } from "../helpers/tools";
import { pressOn } from "../helpers/press";

/** A scripted step: an edit of the page's file, exact text to new text. */
export const edit = (oldText: string, newText: string, path = "index.html") => ({
  tool: "edit",
  args: { path, edits: [{ oldText, newText }] },
});

/** A message with a script: the steps that the agent plays. */
export const script = (text: string, steps: object[]) => `${text} @script ${JSON.stringify(steps)}`;

/** Types a message into the agent's box and sends it with Enter, as a person does. */
export async function say(page: Page, text: string) {
  await page.focus("#agent-input");
  await page.keyboard.insertText(text);
  await page.keyboard.press("Enter");
}

/** The agent's answers in the panel: each one's text. */
export const answers = (page: Page) =>
  page.evaluate(() => [...document.querySelectorAll("#agent-log .msg-assistant")].map((e) => e.textContent ?? ""));

/** The lines of the agent's tool calls that show in the panel: each one's text, and whether it has a picture. */
const CALLS = `[...document.querySelectorAll("#agent-log .msg-tool:not([hidden])")].map((e) => e.textContent + (e.querySelector("img.shot")?.naturalWidth > 0 ? " [picture]" : ""))`;
export const calls = (page: Page) => page.evaluate<string[]>(CALLS);

/** Records what `read` gives each time the panel's log changes, from now on, under `name`: the answer reads the records. */
async function watch(page: Page, name: string, read: string) {
  await page.evaluate(`(() => {
    const seen = (window.${name} = []);
    new MutationObserver(() => seen.push(${read})).observe(document.getElementById("agent-log"), { childList: true, subtree: true });
  })()`);
  return () => page.evaluate<string[][]>(`window.${name}`);
}

/** Records the tool calls' lines (calls) each time the panel's log changes. */
export const watchCalls = (page: Page) => watch(page, "__calls", CALLS);

/**
 * The steps of the agent's work that show in the panel, in their order: a call's line as `calls` has it, and a
 * thought's in brackets. Each shows while its stretch runs, and when its stretch's line is open.
 */
const STEPS = `[...document.querySelectorAll("#agent-log > .step:not([hidden])")].map((e) => e.classList.contains("msg-thinking") ? "(" + e.textContent + ")" : e.textContent + (e.querySelector("img.shot")?.naturalWidth > 0 ? " [picture]" : ""))`;
export const steps = (page: Page) => page.evaluate<string[]>(STEPS);
/** Records the steps that show each time the panel's log changes. */
export const watchSteps = (page: Page) => watch(page, "__steps", STEPS);

/** The lines of the stretches of work that ended ("Worked for 2s · 3 steps"), with "[open]" where the steps show. */
export const worked = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll("#agent-log > button.msg-worked")].map(
      (b) => b.textContent + (b.getAttribute("aria-expanded") == "true" ? " [open]" : "")
    )
  );

/** The time that each message, answer and step shows (its data-time; "" for none), in the log's order. */
export const times = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("#agent-log > :is(.msg-user, .msg-assistant, .step)")].map((e) => e.dataset.time ?? "")
  );

/**
 * Records the last answer's markup each time the panel's log changes (a reply that streams), and keeps its first block
 * as first drawn (window.__block).
 */
export const watchAnswer = (page: Page) =>
  watch(
    page,
    "__answer",
    `(() => {
      const a = [...document.querySelectorAll("#agent-log .msg-assistant")].at(-1);
      window.__block ??= a?.firstElementChild ?? undefined;
      return [a?.innerHTML ?? ""];
    })()`
  );

/**
 * The log's lines from the person's last message on, as the panel shows them: each line's kind and state ("user
 * pending", "tool done", "assistant"), and "working" for the line that says the agent works.
 */
const TAIL = `(() => {
  const all = [...document.querySelectorAll("#agent-log > :not([hidden])")].map((e) => e.className.replace(/msg-/g, ""));
  return all.slice(all.findLastIndex((c) => c.startsWith("user")));
})()`;
export const tail = (page: Page) => page.evaluate<string[]>(TAIL);
/** Records the tail each time the panel's log changes. */
export const watchTail = (page: Page) => watch(page, "__tails", TAIL);

/**
 * The agent's answers, and whether a turn is under way: the agent works, or a message is still on its way.
 * Trap: between the moment the server has a message and the moment it says that the agent works, the panel shows
 * neither. So "not at work" alone does not say that a turn has ended: wait for the turn's answer too.
 */
const state = (page: Page) =>
  page.evaluate(() => ({
    answers: [...document.querySelectorAll("#agent-log .msg-assistant")].map((e) => e.textContent ?? ""),
    working: document.getElementById("agent-fab")!.classList.contains("busy") || !!document.querySelector("#agent-log .msg-user.pending"),
  }));

/** Waits until the agent's last answer is `text`, and its turn has ended. */
export const answered = (page: Page, text: string, ms = 10_000) =>
  until(
    async () => {
      const s = await state(page);
      return s.answers.at(-1) == text && !s.working;
    },
    ms,
    `the agent answers "${text}"`,
    () => state(page)
  );

/** Waits until the agent has more than `n` answers (the count before the message went), and its turn has ended. */
export const turnEnded = (page: Page, n: number, ms = 10_000) =>
  until(
    async () => {
      const s = await state(page);
      return s.answers.length > n && !s.working;
    },
    ms,
    "the agent's turn ends",
    () => state(page)
  );

/** The panel is open and the agent is on: its model shows. */
export const agentOn = (page: Page) =>
  until(
    () =>
      page.evaluate(
        () => document.body.classList.contains("agent-open") && document.getElementById("agent-model")!.textContent == "Erga Agent"
      ),
    10_000,
    "the agent is on"
  );

/** What is typed in the agent's box. */
export const typed = (page: Page) => page.inputValue("#agent-input");

/**
 * A step of documents.e2e.ts. Pete (erga.dev, 1 December): "When I have a partially typed message to the embedded
 * agent, it seems to persist across tabs, between different agent sessions. That doesn't make any sense. It should
 * persist only in the session it was typed in." (One value in the browser's storage, for every thread.)
 *
 * `page` has come to a document, with a message half typed on the last one: its box is empty, and takes its own. A
 * second tab on the same thread, a phone's: the same message, as it is typed in either tab. Sent there, it leaves both
 * boxes; a new conversation ends the thread, and what was typed for it. In the end only the last document's is kept.
 */
export async function halfInSecondTab(page: Page) {
  const half = "half for B";
  expect(await typed(page)).toBe("");
  await pressOn(page, "#agent-input");
  await page.keyboard.type(half);
  const phone = await page.context().newPage();
  await phone.setViewportSize({ width: 390, height: 844 });
  await phone.goto(page.url());
  await pressOn(phone, "#agent-fab");
  await agentOn(phone);
  await expect.poll(() => typed(phone)).toBe(half);
  await pressOn(phone, "#agent-input");
  await phone.keyboard.type(", and more");
  await expect.poll(() => typed(page)).toBe(`${half}, and more`);
  await phone.keyboard.press("Enter");
  await answered(phone, "(no script)");
  expect([await typed(phone), await typed(page)]).toEqual(["", ""]);
  await page.keyboard.type("for a thread that ends");
  await expect.poll(() => typed(phone)).toBe("for a thread that ends");
  // (The question before it, at a phone's width; in the editor at a wide window's: steady.e2e.ts.)
  await asksFirst(phone);
  // Each tab empties its box when the reset comes back on its own room socket (client/agent/person-agent.ts), in either
  // order: the tab that clicked is not the first by rule.
  await expect.poll(async () => [await typed(phone), await typed(page)]).toEqual(["", ""]);
  expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.includes("draft")).length)).toBe(1);
  await phone.close();
}

/** Whether the agent's pane is open, and a person can use it. */
export const paneOpen = (page: Page) =>
  page.evaluate(() => document.body.classList.contains("agent-open") && !document.getElementById("agent")!.inert);

/** A new conversation in place of one with messages: the +, then the question's New conversation. */
export async function newConversation(page: Page) {
  await pressOn(page, "#agent-reset");
  await pressOn(page, "#agent-ask .go");
}

/**
 * Was: "clicking the new thread button should trigger a confirmation dialog" (one click on the + cleared a conversation);
 * then "The confirm new conversation dialog should show up over the agent pane, not at the bottom of it."
 *
 * The + on a conversation with messages asks first, in a dialog in the middle of the pane, which is dimmed behind it
 * and takes no click; the focus is on Cancel, and Tab keeps it in the dialog. Cancel, Esc, a click on the
 * dimmed pane and the focus going elsewhere keep the conversation, what is typed for it, and the pane open; Enter
 * starts the new one. The + on that empty one asks too.
 */
export async function asksFirst(page: Page) {
  const rows = () => page.locator("#agent-log .msg-user, #agent-log .msg-assistant").count();
  /** The dialog's sentence and its buttons, then what has the focus; null with no dialog. */
  const asks = () =>
    page.evaluate(() => {
      const ask = document.getElementById("agent-ask")!;
      return ask.hidden
        ? null
        : [...ask.querySelectorAll("p, button")].map((e) => e.textContent).concat(document.activeElement?.textContent ?? "");
    });
  const [had, box] = [await rows(), await typed(page)];
  const SAID = [
    "Start a new conversation? This thread will be discarded. You can’t reopen it here." + (box ? " Your draft will be cleared." : ""),
    "Cancel",
    "New conversation",
  ];
  expect(had).toBeGreaterThan(0);
  const dimmed = () => page.click("#agent-ask", { position: { x: 12, y: 12 } });
  const elsewhere = () => page.focus("#agent-input");
  for (const cancel of [() => pressOn(page, "#agent-ask .cancel"), () => page.keyboard.press("Escape"), dimmed, elsewhere]) {
    await pressOn(page, "#agent-reset");
    expect(await asks()).toEqual([...SAID, "Cancel"]);
    await cancel();
    expect([await asks(), await rows(), await typed(page), await paneOpen(page)]).toEqual([null, had, box, true]);
  }
  await pressOn(page, "#agent-reset");
  expect(
    await page.evaluate(() => {
      const rect = (sel: string) => document.querySelector(sel)!.getBoundingClientRect();
      const [pane, dim, dialog, input] = [rect("#agent .agent-card"), rect("#agent-ask"), rect("#agent-ask .box"), rect("#agent-input")];
      const mid = (r: DOMRect) => [r.left + r.width / 2, r.top + r.height / 2];
      const edges = (r: DOMRect) => [r.left, r.top, r.right, r.bottom].join();
      return {
        dim: edges(dim) == edges(pane) && getComputedStyle(document.getElementById("agent-ask")!).backgroundColor,
        middle: mid(dialog).every((v, i) => Math.abs(v - mid(pane)[i]) < 1) && dialog.left > pane.left && dialog.right < pane.right,
        overBox: document.elementFromPoint(mid(input)[0], mid(input)[1])?.id,
      };
    })
  ).toEqual({ dim: "rgba(0, 0, 0, 0.25)", middle: true, overBox: "agent-ask" });
  const focus = async (key: string) => (await page.keyboard.press(key), (await asks())?.at(-1));
  expect([await focus("Tab"), await focus("Tab"), await focus("Shift+Tab"), await focus("Shift+Tab")]).toEqual([
    "New conversation",
    "Cancel",
    "New conversation",
    "Cancel",
  ]);
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect.poll(rows).toBe(0);
  await pressOn(page, "#agent-reset");
  expect((await asks())?.at(-1)).toBe("Cancel");
  await page.keyboard.press("Escape");
}

/**
 * The log's place as a person sees it: the row at its top (its first words) and how far that row stands above the
 * log's top edge; the rows in the page (only those near the view, in a long thread: transcript-window.ts); the px below.
 */
export const logPlace = (page: Page) =>
  page.evaluate(() => {
    const l = document.getElementById("agent-log")!,
      top = l.getBoundingClientRect().top;
    const row = ([...l.children] as HTMLElement[]).find(
      (c) => !c.classList.contains("msg-spacer") && c.getBoundingClientRect().bottom > top + 1
    );
    return {
      row: (row?.textContent ?? "").slice(0, 40),
      above: row ? Math.round(top - row.getBoundingClientRect().top) : null,
      below: Math.round(l.scrollHeight - l.scrollTop - l.clientHeight),
    };
  });

/** The log at `place` (logPlace): the same row at its top, as far above it, to 1 px. */
export async function atPlace(page: Page, place: { row: string; above: number | null }, why: string) {
  const now = await logPlace(page);
  expect(now.row, why).toBe(place.row);
  expect(Math.abs((now.above ?? NaN) - (place.above ?? NaN)), `${why}: ${JSON.stringify(now)}`).toBeLessThanOrEqual(1);
}

/** Whether the log's "Jump to latest" button shows. */
const jumpShows = (page: Page) => page.evaluate(() => !document.getElementById("agent-jump")!.hidden);

/**
 * A step of turn.e2e.ts: the document at `address` as someone reads it, its pane open, its thread long, loaded again:
 * the pane shows the thread's end; read back, that place, the same row as high.
 *
 * The bugs. Someone who reads has the stylesheet from a script (client/inline/viewer-style.ts), so the pane was drawn as
 * the last page left it before the stylesheet, where its log scrolls nowhere. The agent's script, which started after
 * the stylesheet, took the log's first line for the place the person had read back to. Here each load has that order.
 * Then (Pete, 11 December, a connected agent's thread of hundreds of turns): a long thread has only the rows near the
 * view in the page, and the tab's copy only 40 of them. The place read back to was kept in px, and taken as px of the
 * copy, then of the whole thread: near its top.
 */
export async function readerLoadsAgain(tab: Page, address: string) {
  // A page of its own: the journey's holds stay with its tab.
  const page = await tab.context().newPage();
  // The stylesheet and the agent's script wait for the test (routes for the tab's life: tests/e2e/helpers/hold.ts).
  let sheet: Promise<void> | null = null,
    agent: Promise<void> | null = null,
    early = false;
  await page.route(/\/_erga\/style-[^/]*\.css/, async (route) => (await sheet, route.continue()));
  await page.route(/\/_erga\/person-agent-[^/]*\.js/, async (route) => (await agent, route.continue()));
  /** The page loaded again: the pane drawn as it was left, then the stylesheet, then the agent's script. */
  const again = async () => {
    let styled = () => {},
      run = () => {};
    sheet = new Promise((r) => (styled = r));
    agent = new Promise((r) => (run = r));
    await page.evaluate(() => ((window as unknown as { __before: boolean }).__before = true));
    await page.reload({ waitUntil: "commit" });
    const has = (what: string) => page.evaluate<boolean>(`!window.__before && !!(${what})`).catch(() => false);
    await until(() => has(`window.ergaAgent`), 5000, "the pane is drawn");
    styled();
    await until(() => has(`getComputedStyle(document.getElementById("agent-log")).overflowY == "auto"`), 5000, "the stylesheet is in");
    // "Jump to latest" as the tab's copy is drawn, before the agent's script: read back, it shows.
    early = await jumpShows(page);
    run();
    await agentOn(page);
    // The thread loaded: the log has the rows near the view, and the room for the others (transcript-window.ts).
    await until(() => has(`document.querySelector("#agent-log .msg-spacer")`), 5000, "the thread is loaded");
    await settle(page);
  };
  await page.goto(address);
  await page.keyboard.press("ControlOrMeta+j");
  await agentOn(page);
  // A long thread: a turn that says something between each of its 90 calls.
  const parts = Array.from({ length: 90 }, (_, i) => ({ text: `Part ${i} of the work.`, tool: "read", args: { path: "index.html" } }));
  await say(page, script("A long one", [...parts, { text: "All of it done." }]));
  await answered(page, "All of it done.");
  await settle(page);
  const end = await logPlace(page);
  expect(end.below).toBe(0);

  // Read back, then scrolled down to the end: the scroll is the person's alone. Pete's iPhone, 14 December: the pane
  // shook for a second at the end of a long thread, as the log set its own scrollTop in the scroll (rows that came and
  // went a few px off their guess, then the end's pin) and fought the phone's momentum and bounce, which no Chromium has.
  const box = (await page.locator("#agent-log").boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await until(async () => (await page.mouse.wheel(0, -400), (await logPlace(page)).below > 2000), 5000, "the wheel scrolls the log up");
  await settle(page);
  await page.evaluate(() => {
    const l = document.getElementById("agent-log")!,
      d = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")!,
      w: number[] = [];
    (window as unknown as { __writes: number[] }).__writes = w;
    Object.defineProperty(l, "scrollTop", { get: () => d.get!.call(l), set: (v: number) => (w.push(Math.round(v)), d.set!.call(l, v)) });
  });
  await until(
    async () => (await page.mouse.wheel(0, 400), (await logPlace(page)).below == 0),
    5000,
    "the wheel scrolls the log to its end",
    () => logPlace(page)
  );
  await settle(page);
  expect(await logPlace(page)).toEqual(end);
  expect(await page.evaluate(() => (window as unknown as { __writes: number[] }).__writes), "scrollTop set by the page").toEqual([]);
  await again();
  await expect.poll(() => logPlace(page)).toEqual(end);
  expect([early, await jumpShows(page)], "no Jump to latest at the end").toEqual([false, false]);

  // Read back, a little and far: that place stays.
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (const turns of [1, 6]) {
    const from = (await logPlace(page)).below;
    for (let i = 0; i < turns; i++) await page.mouse.wheel(0, -400);
    await until(
      async () => (await logPlace(page)).below > from + turns * 300,
      2000,
      "the wheel scrolls the log up",
      () => logPlace(page)
    );
    await settle(page);
    const back = await logPlace(page);
    await again();
    await atPlace(page, back, "where it was read back to, after a reload");
    expect([early, await jumpShows(page)], "Jump to latest, read back, from the first frame").toEqual([true, true]);
  }

  // Read back to its top in steps of the wheel, at 100% and at 125% (pane-zoom.ts): at each step some of the thread
  // shows. Pete's, 15 December: scrolled up in a long thread, the pane was blank grey but for "Jump to latest" (the text
  // size zoomed the spacers that stand for the rows out of the page, agent.css).
  for (const level of ["1", "1.25"]) {
    if (level != "1") {
      await pressOn(page, "#agent-zoom");
      await pressOn(page, `#agent-zoom-menu [data-level="${level}"]`);
    }
    await page.locator("#agent-jump").click();
    await expect.poll(async () => (await logPlace(page)).below).toBe(0);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    // (A step's place, not its scrollTop: rows that come in above, a few px off their guess, move the scrollTop.)
    for (let at = await inView(page), steps = 0; at.top > 0; steps++) {
      expect(steps, "the wheel reaches the log's top").toBeLessThan(60);
      await page.mouse.wheel(0, -600);
      const from = at;
      await until(
        async () => ((at = await inView(page)), at.row != from.row || at.top != from.top),
        2000,
        `the wheel scrolls the log up, at ${level}`
      );
      const why = `some of the thread shows at ${level}: ${JSON.stringify(at)}`;
      if (!at.text) await expect.poll(async () => (await inView(page)).text, { message: why, timeout: 1000 }).toBe(true);
    }
  }
  await page.close();
}

/** The log's view: its scrollTop, the row at its top (its key), and whether a row with text stands in it. */
const inView = (page: Page) =>
  page.evaluate(() => {
    const l = document.getElementById("agent-log")!,
      v = l.getBoundingClientRect(),
      rows = ([...l.children] as HTMLElement[]).filter((c) => !c.classList.contains("msg-spacer"));
    const shown = (c: HTMLElement) => {
      const r = c.getBoundingClientRect();
      return r.bottom > v.top + 1 && r.top < v.bottom - 1;
    };
    return {
      top: Math.round(l.scrollTop),
      row: rows.find((c) => c.getBoundingClientRect().bottom > v.top + 1)?.dataset.row ?? null,
      text: rows.some((c) => shown(c) && !!c.textContent?.trim()),
    };
  });

/**
 * Off (15 December): no journey runs it. It flaked 6 times in other agents' gates ("the page had errors: 426"): it
 * closed the agent's socket at times before it opened, and the page then asks the server why (client/live/socket.ts).
 * Its fix, on branch pane-flake, goes back into G1 once it passes 20 runs in a row.
 *
 * A step of turn.e2e.ts: the editor's pane on a long thread (readerLoadsAgain's) keeps its place when the agent's socket
 * closes and opens again (the conversation is read and drawn again), at its end or read back; read back, "Jump to latest"
 * shows, and takes the log to its end. Pete's, 15 December: after the tab locked up, the pane stood at its top, with no
 * button to go back down.
 */
export async function paneKeepsItsPlace(page: Page) {
  const sockets: { close(): Promise<void> }[] = [];
  // (For the tab's life: it passes each message on.)
  await page.routeWebSocket(/\/api\/agent\/events/, (ws) => (sockets.push(ws), ws.connectToServer()));
  /** The agent's socket closes and opens again: the page reads the conversation again and draws it. */
  const reconnect = async () => {
    const n = sockets.length;
    await sockets[n - 1].close();
    await until(() => sockets.length > n, 10_000, "the agent's socket opens again");
    await until(() => page.evaluate(() => !!document.querySelector("#agent-log .msg-spacer")), 5000, "the thread is drawn again");
    await settle(page);
  };
  await page.reload();
  await agentOn(page);
  await until(() => page.evaluate(() => !!document.querySelector("#agent-log .msg-spacer")), 5000, "the long thread is loaded");
  await until(() => sockets.length > 0, 10_000, "the agent's socket opens");
  await settle(page);
  expect((await logPlace(page)).below, "at the end after a reload").toBe(0);
  expect(await jumpShows(page), "no Jump to latest at the end").toBe(false);
  await reconnect();
  expect((await logPlace(page)).below, "at the end after a reconnect").toBe(0);
  expect(await jumpShows(page)).toBe(false);

  // Read back: the button shows, and the place stays through a reconnect.
  const box = (await page.locator("#agent-log").boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let i = 0; i < 4; i++) await page.mouse.wheel(0, -400);
  await until(
    async () => (await logPlace(page)).below > 1200,
    3000,
    "the wheel scrolls the log up",
    () => logPlace(page)
  );
  await settle(page);
  await expect.poll(() => jumpShows(page), { message: "Jump to latest shows, read back" }).toBe(true);
  const back = await logPlace(page);
  await reconnect();
  await atPlace(page, back, "where it was read back to, after a reconnect");
  expect(await jumpShows(page)).toBe(true);

  await page.locator("#agent-jump").click();
  await expect.poll(async () => (await logPlace(page)).below, { message: "Jump to latest reaches the end" }).toBe(0);
  expect(await page.evaluate(() => [...document.querySelectorAll("#agent-log .msg-assistant")].at(-1)?.textContent)).toBe(
    "All of it done."
  );
  await expect.poll(() => jumpShows(page)).toBe(false);
}

/** The turn's line as the panel shows it: its text and its buttons; null while it is hidden. */
export const turnLine = (page: Page) =>
  page.evaluate(() => {
    const t = document.getElementById("agent-turn")!;
    if (t.hidden) return null;
    const buttons = [...t.querySelectorAll("button")].filter((b) => !b.hidden).map((b) => `[${b.textContent}]`);
    return [t.querySelector("span")!.textContent, ...buttons].join(" ");
  });

/** A button of the panel's head (agent-undo, agent-redo): "off", or its tip. */
export const button = (page: Page, id: string) =>
  page.evaluate((id) => {
    const b = document.getElementById(id)!;
    return b.getAttribute("aria-disabled") == "true" ? "off" : (b.dataset.tip ?? "");
  }, id);

type Content = { type: string; text?: string; data?: string; mimeType?: string };
/** A tool's answer: its status, its text (the error's, when it failed), its pictures and its content. */
export interface Answer {
  status: number;
  ok: boolean;
  text: string;
  images: string[];
  content: Content[];
}
type Args = Record<string, unknown>;

/** The tools as an outside agent calls them (POST /api/tools/<name>), with an agent token. */
export function toolsOf(root: string, token: string) {
  const call = async (name: string, args: Args = {}): Promise<Answer> => {
    const a = await runTool<Content[]>(root, name, args, { token });
    const content = Array.isArray(a.result) ? a.result : [];
    return {
      status: a.status,
      ok: a.ok,
      text: a.ok ? textOf(a.result) : (a.error ?? ""),
      images: content.filter((c) => c.type == "image").map((c) => c.data!),
      content,
    };
  };
  return {
    token,
    call,
    /** The tools on one document: `ok` gives a call's answer and fails unless it passed; `fails` gives the error's text. */
    on(document: string) {
      return {
        call: (name: string, args: Args = {}) => call(name, { document, ...args }),
        async ok(name: string, args: Args = {}) {
          const a = await call(name, { document, ...args });
          expect(a.ok, `${name}: ${a.text}`).toBe(true);
          return a;
        },
        async fails(name: string, args: Args = {}) {
          const a = await call(name, { document, ...args });
          expect(a.ok, `${name} must fail: ${a.text.slice(0, 200)}`).toBe(false);
          return a.text;
        },
      };
    },
    /** A new document of the token's person (create_document): its id and address. */
    async create(args: Args) {
      const a = await call("create_document", args);
      expect(a.ok, `create_document: ${a.text}`).toBe(true);
      return JSON.parse(a.text) as { id: string; address: string };
    },
  };
}
export type Tools = ReturnType<typeof toolsOf>;
export type DocTools = ReturnType<Tools["on"]>;

/** The page's edits, as document_api lists them: each API's name and its edits. */
export const apisOf = async (t: DocTools) =>
  (JSON.parse((await t.ok("document_api", { path: "index.html" })).text) as { apis: { api: string; edits: { name: string }[] }[] }).apis;

/**
 * A person signed in on the server (`login`): their requests (with their session cookie), their agent's turns, and
 * the tools with an agent token of theirs (`tools()`, made as Settings makes one).
 */
export async function person(server: Server, login: string) {
  const root = server.root;
  const r = await fetch(`${root}/auth/github?as=${login}&next=/documents`, { redirect: "manual" });
  const cookie = r.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .find((c) => /^erga_\d+=/.test(c));
  if (!cookie) throw new Error(`signing in as ${login}: ${r.status}`);
  const get = (path: string, init: RequestInit = {}) =>
    fetch(root + path, {
      redirect: "manual",
      ...init,
      headers: { Cookie: cookie, Origin: root, ...(init.headers as Record<string, string>) },
    });
  /** Their thread for the document `doc` (its id), as the server keeps it. */
  const log = async (doc: string) => ((await (await get(`/api/agent/conversation?doc=${doc}`)).json()) as { log: Log }).log;
  return {
    login: login.toLowerCase(),
    cookie,
    get,
    log,
    /** An operation as this person, as their pages run it (POST /api/tools/<name> with their cookie). */
    run: <T = any>(name: string, args: Args = {}) => runTool<T>(root, name, args, { cookie }),
    /** The tools with an agent token of theirs (`scope`: documents, or admin for an admin). */
    async tools(scope = "documents") {
      const made = await newToken(root, { label: "Agent tools test", scope }, cookie);
      if (!made.token) throw new Error(`no token for ${login}: ${made.error}`);
      return toolsOf(root, made.token);
    },
    /** A scripted turn of their agent, from the page of the document `doc` (its id); the turn's items, once it has ended. */
    async turn(doc: string, steps: object[], text = "Test") {
      const before = (await log(doc)).items.length;
      const sent = await get(`/api/agent?doc=${doc}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: script(text, steps) }),
      });
      expect(sent.ok, `the agent takes the message (${sent.status})`).toBe(true);
      let now = await log(doc);
      await until(
        async () => {
          now = await log(doc);
          return !now.busy && now.items.length > before + 1;
        },
        10_000,
        `${login}'s agent ends its turn`,
        () => now
      );
      return now.items.slice(before);
    },
  };
}
export type Person = Awaited<ReturnType<typeof person>>;

export type Item = { kind: string; text?: string; name?: string; status?: string; detail?: string; image?: string };
interface Log {
  items: Item[];
  busy: boolean;
}

/** The first JSON value of a tool's answer (eval_in_page gives the value, a blank line, then its notes). */
export const valueOf = <T = unknown>(text: string): T => JSON.parse(text.split("\n\n")[0]);

/** The colour of one pixel of a picture (a PNG in base 64), decoded in the tab. */
export const pixel = (page: Page, png: string, x: number, y: number) =>
  page.evaluate(
    ({ png, x, y }) =>
      new Promise<number[]>((ok) => {
        const i = new Image();
        i.onload = () => {
          const c = document.createElement("canvas");
          c.width = i.width;
          c.height = i.height;
          const g = c.getContext("2d")!;
          g.drawImage(i, 0, 0);
          ok([...g.getImageData(x, y, 1, 1).data].slice(0, 3));
        };
        i.src = `data:image/png;base64,${png}`;
      }),
    { png, x, y }
  );

/**
 * Open or closed, as a page showed the panel from when it showed it (server/pages/agent.ts sends it hidden): each
 * change, in order, noted as it happens. (Not at each frame: a busy machine draws a frame late, or none for a while.)
 */
export const PANEL_STATES = `(() => {
  if (window.top != window) return;
  const seen = (window.__panelStates = []);
  new MutationObserver(() => {
    const a = document.getElementById("agent");
    if (!a || a.hidden) return;
    const open = document.body.classList.contains("agent-open");
    if (seen[seen.length - 1] !== open) seen.push(open);
  }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["class", "hidden"] });
})()`;

/**
 * A new release (the server names another frame.js) while the tab is in the editor: it loads again at the next quiet
 * moment, as live.ts does it. Resolves when the new page has started.
 */
export async function reloadForRelease(page: Page): Promise<void> {
  let released = true;
  await page.context().route(/\/api\/release$/, async (route) => {
    if (!released) return route.continue();
    const r = await route.fetch();
    const { files, version } = (await r.json()) as { files: Record<string, string>; version: string };
    await route.fulfill({ response: r, json: { version: `${version}-next`, files: { ...files, "frame.js": "/_erga/frame-next.js" } } });
  });
  const done = (f: Frame) => {
    if (f != page.mainFrame()) return;
    released = false;
    page.off("framenavigated", done);
  };
  page.on("framenavigated", done);
  await page.evaluate(`window.__beforeReload = true; ergaLive.check("a test")`);
  await expect
    .poll(() => page.evaluate<boolean>(`!window.__beforeReload && !!window.ergaPage`).catch(() => false), { timeout: 10_000 })
    .toBe(true);
}

/** At each page's first frame that shows the panel open: what its log shows, before the agent's own script loads the conversation. */
export const FIRST_PAINT = `(() => {
  if (window.top != window) return;
  const look = () => {
    const l = document.getElementById("agent-log");
    if (!l || l.closest("#agent").hidden || !document.body.classList.contains("agent-open")) return requestAnimationFrame(look);
    window.__firstPaint = { n: l.children.length, top: l.scrollTop, model: document.getElementById("agent-model").textContent };
    // For a failure's message: whether the panel's own script had run by then, and whether the tab had a copy to draw.
    window.__firstPaintFacts = { script: !!window.ergaAgent, copy: (sessionStorage.getItem("erga:agent-panel") || "").length };
    window.__firstItem = l.firstElementChild;
  };
  requestAnimationFrame(look);
})()`;
