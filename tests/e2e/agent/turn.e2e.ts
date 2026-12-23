// G1, budget 25 s (tests/e2e/budget.ts). The agent pane in the editor (on Documents: documents.e2e.ts). The risks it
// covers are listed in tests/e2e/agent/panel.ts, its helpers' file.
// (25 s, from 33 s, on 2026-12-14 UTC: the journey on Documents went to documents.e2e.ts, G3, with 8 s of it. The
// two share the last two gates' 28.2 and 29.8 s as they share the time alone, 17.9 and 5.5 s; plus 10%.)
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentClosed, expect, journey, servers, settle, test, until, type Page } from "../helpers/fixtures";
import { editor, F, openEditor, type Editor } from "../helpers/editor";
import { hold } from "../helpers/hold";
import { runTool } from "../helpers/tools";
import { runLocalBridgeChecks } from "./bridge-journey";
import { runServicePaneChecks } from "./service-journey";
import { checkAgentPaneDropGrid, setupAttachFiles } from "./drop-grid";
import {
  agentOn,
  answered,
  answers,
  button,
  calls,
  edit,
  paneOpen,
  readerLoadsAgain,
  reloadForRelease,
  say,
  script,
  tail,
  turnEnded,
  steps,
  times,
  turnLine,
  watchAnswer,
  watchSteps,
  watchTail,
  worked,
} from "./panel";
import { pressOn } from "../helpers/press";

/** Main server + a bare server with no agent key or scripted model (agent off), started together. */
const [s, off] = await Promise.all([servers.main(), servers.of("agent-bare")]);

/** Logins of this file's own: each has their own agent and conversation. */
const ADA = "TurnAda",
  BO = "TurnBo";

journey("a turn of the agent in the editor", () => {
  let ada: Editor, page: Page;
  const heads = async (ed: Editor) => `${await ed.textOf("h1")} / ${await ed.textOf("h2")} / ${await ed.textOf("figcaption")}`;
  const input = () => ada.eval<string>(`document.getElementById("agent-input").value`);

  test("coming into the editor for the first time, the pane opens by itself", async ({ tab }) => {
    page = tab.page;
    ada = await openEditor(tab, s, "page", { agent: true, query: `?user=${ADA}` });
    await expect.poll(() => paneOpen(page)).toBe(true);
    await agentOn(page);
    expect(await turnLine(page)).toBeNull();
    expect(await button(page, "agent-redo")).toBe("off");
    for (const id of ["agent-undo", "agent-redo"]) {
      const arrow = page.locator("#" + id);
      await arrow.hover();
      await expect.poll(() => arrow.evaluate((el) => getComputedStyle(el, "::after").opacity)).toBe("1");
      expect(await arrow.evaluate((el) => getComputedStyle(el, "::after").backgroundColor)).toMatch(/^rgb\(/);
      expect(await arrow.evaluate((el) => getComputedStyle(el).opacity)).toBe("1");
      expect(await arrow.evaluate((el) => getComputedStyle(el.querySelector("svg")!).opacity)).toBe("0.4");
    }
  });

  test("the agent panel is each person's own: the others see the agent's edit and its badge, and none of the conversation", async () => {
    const other = await page.context().newPage();
    const errors: string[] = [];
    other.on("pageerror", (e) => errors.push(e.stack ?? e.message));
    other.on("console", (m) => {
      if (m.type() == "error") errors.push(`console.error: ${m.text()}`);
    });
    await agentClosed(other);
    await other.goto(`${ada.address}?user=${BO}&edit`);
    const bo = editor(other, { address: ada.address, dir: ada.dir, file: ada.file });
    await bo.loaded();
    await page.bringToFront();

    // One turn: a thought, an edit and a read; then a look at the page (the server's browser renders it).
    const seen = await watchSteps(page);
    await say(
      page,
      script("Check it", [
        {
          thinking: ["The quote has no author.\n\n", "I will edit the quote first."],
          ...edit("Typing never waits.", "Typing never waits, by agent."),
        },
        { tool: "read", args: { path: "index.html" } },
        { text: "Now a look.", tool: "page", args: { op: "view_page", selector: "h1" } },
        { text: "Looked." },
      ])
    );
    await answered(page, "Looked.", 13_000);
    expect((await answers(page)).at(-2), "what the agent says between its calls stays").toBe("Now a look.");
    // While the agent worked, each step had its line as it came: the thought (its last line), then each call under it.
    const lines = await seen();
    expect(
      lines.some((l) => l.length == 3 && l[0] == "(I will edit the quote first.)" && l[1] == "Edited" && l[2].startsWith("Read")),
      JSON.stringify(lines)
    ).toBe(true);
    expect(
      lines.some((l) => l.at(-1) == "Looking at the page"),
      JSON.stringify(lines)
    ).toBe(true);
    // Each reply folded the steps before it behind one line: how long they took, and how many they were.
    expect(await steps(page)).toEqual([]);
    const folded = await worked(page);
    expect(folded.map((l) => l.replace(/\d+s/, "Ns"))).toEqual(["Worked for Ns · 3 steps", "Worked for Ns · 1 step"]);
    // A click on a line shows its steps (the thought whole, the picture that view_page answered); a second click hides them.
    const line = (n: number) => page.locator("#agent-log > button.msg-worked").nth(n);
    await line(1).click();
    expect(await steps(page)).toEqual(["Looked at the page [picture]"]);
    expect(await worked(page)).toEqual([folded[0], `${folded[1]} [open]`]);
    await line(0).click();
    expect(await steps(page)).toEqual([
      "(The quote has no author.\n\nI will edit the quote first.)",
      "Edited",
      "Read",
      "Looked at the page [picture]",
    ]);
    await line(1).click();
    await line(0).click();
    expect(await steps(page)).toEqual([]);
    expect(await worked(page)).toEqual(folded);
    // Each line has its time, in the browser's own form: the person's message, the answers, and each step.
    const shown = await times(page);
    expect(shown.length).toBe(7);
    expect(
      shown.filter((t) => !/^\d{1,2}:\d{2}/.test(t)),
      JSON.stringify(shown)
    ).toEqual([]);
    // A thread that is all from today names no day. The next day (this tab's clock, a day on), it is yesterday's.
    const days = () => page.evaluate(() => [...document.querySelectorAll("#agent-log > .msg-day")].map((e) => e.textContent));
    expect(await days()).toEqual([]);
    await page.evaluate(() => {
      const real = Date.now,
        next = new Date();
      next.setDate(next.getDate() + 1);
      const on = next.getTime() - real();
      Date.now = () => real() + on;
      (window as unknown as { __clock: () => void }).__clock = () => void (Date.now = real);
    });
    await line(0).click();
    expect(await days()).toEqual(["Yesterday"]);
    await page.evaluate(() => (window as unknown as { __clock: () => void }).__clock());
    await line(0).click();
    expect(await days()).toEqual([]);
    await expect.poll(() => turnLine(page)).toBe("Done. 1 change in index.html. [See changes] [Undo the turn]");

    await expect.poll(() => bo.textOf("blockquote p")).toBe("Typing never waits, by agent.");
    expect(await bo.eval<number>(`document.querySelectorAll("#agent-log .msg-user, #agent-log .msg-assistant").length`)).toBe(0);
    await until(
      () =>
        bo.eval<boolean>(
          `[...document.querySelectorAll(":is(#people, #me) .agent-badge")].some((e) => e.dataset.tip.includes(${JSON.stringify(`${ADA}, via their agent`)}))`
        ),
      5000,
      "the agent's badge shows on Bo's page"
    );
    // The turn is over: the agent has no caret on Bo's page.
    const carets = () => bo.frame<string>(`[...${F}.querySelectorAll("erga-peer-name")].map((e) => e.textContent).join("|")`);
    await until(async () => !(await carets()).includes(`${ADA}’s agent`), 5000, "the agent's caret goes", carets);
    expect(errors, "Bo's page has no errors").toEqual([]);
    await other.close();
  });

  test("a turn of three edits ends with one line; See changes shows them; Undo the turn takes all three back", async () => {
    await say(
      page,
      script("Edit", [
        edit("<h1>Launch notes</h1>", "<h1>Field notes</h1>"),
        edit(">What changed<", ">Dawn<"),
        edit("Where the leads go.", "Noon."),
        { text: "Done." },
      ])
    );
    await until(async () => (await heads(ada)) == "Field notes / Dawn / Noon.", 10_000, "the agent's three changes");
    await expect.poll(() => turnLine(page)).toBe("Done. 3 changes in index.html. [See changes] [Undo the turn]");

    // The text before and after the turn: this turn's lines only, not the lines of the turn before.
    await pressOn(page, "#agent-turn button.see");
    const shown = () => ada.eval<string>(`document.querySelector("dialog.agent-changes[open] pre")?.innerText ?? ""`);
    await until(async () => /^\+\s*<h1>Field notes<\/h1>$/m.test(await shown()), 10_000, "the changes show", shown);
    const diff = await shown();
    expect(diff).toMatch(/^-\s*<h1>Launch notes<\/h1>$/m);
    expect(diff).toContain("Dawn");
    expect(diff).toContain("Noon.");
    expect(diff).not.toMatch(/^[+-].*by agent/m);
    await pressOn(page, "dialog.agent-changes[open] button.close");

    // One click takes back the three changes of this turn, and leaves the turn before it.
    await pressOn(page, "#agent-turn button.undo");
    await until(async () => (await heads(ada)) == "Launch notes / What changed / Where the leads go.", 10_000, "the turn is undone");
    expect(await ada.textOf("blockquote p")).toBe("Typing never waits, by agent.");
    await expect.poll(() => turnLine(page)).toBe("Took back 3 changes.");
    await expect.poll(() => button(page, "agent-undo")).toBe("Undo the agent's last change (1 to go)");
  });

  test("Redo puts back each change that Undo took back; a new change by the agent turns Redo off", async () => {
    const click = async (id: string, want: string, undo: string, redo: string) => {
      await page.click(`#${id}`);
      await until(
        async () => (await heads(ada)) == want,
        10_000,
        `after ${id}, the page shows ${want}`,
        () => heads(ada)
      );
      await expect.poll(() => button(page, "agent-undo"), { message: `after ${id}: Undo` }).toBe(undo);
      await expect.poll(() => button(page, "agent-redo"), { message: `after ${id}: Redo` }).toBe(redo);
    };
    const UNDO = (n: number) => `Undo the agent's last change (${n} to go)`,
      REDO = (n: number) => `Redo the agent's last undone change (${n} to go)`;
    await expect.poll(() => button(page, "agent-redo")).toBe(REDO(3));
    await click("agent-redo", "Field notes / What changed / Where the leads go.", UNDO(2), REDO(2));
    await click("agent-redo", "Field notes / Dawn / Where the leads go.", UNDO(3), REDO(1));
    await click("agent-redo", "Field notes / Dawn / Noon.", UNDO(4), "off");
    await click("agent-undo", "Field notes / Dawn / Where the leads go.", UNDO(3), REDO(1));

    // Undo, then a new change by the agent: nothing is left to redo.
    const sent = (await answers(page)).length;
    await say(page, script("Edit", [edit("Faster builds", "Faster tests"), { text: "Done." }]));
    await expect.poll(() => ada.textOf("li")).toBe("Faster tests");
    await expect.poll(() => button(page, "agent-redo"), { message: "a new change clears Redo" }).toBe("off");
    await expect.poll(() => button(page, "agent-undo")).toBe(UNDO(4));
    await turnEnded(page, sent);
  });

  test("an image dropped anywhere on the agent pane attaches to the composer", async () => {
    await checkAgentPaneDropGrid(page);
  });

  /** The chips that are read and wait above the box, by their titles. */
  const chips = () =>
    ada.eval<string[]>(`[...document.querySelectorAll(".agent-attachments .file-chip:not(.reading)")].map((c) => c.title)`);
  const drag = (type: string, ...names: string[]) =>
    ada.eval(
      `document.getElementById("agent-log").dispatchEvent(new DragEvent(${JSON.stringify(type)}, { dataTransfer: __dt(...${JSON.stringify(names)}), bubbles: true, cancelable: true }))`
    );
  const lit = () => ada.eval<boolean>(`document.getElementById("agent").classList.contains("agent-drop")`);

  test("files dragged over the panel light it up; a dropped CSV waits as a chip; a PDF and a too-big file are refused, each a problem with why and a way on", async () => {
    // Files made in the tab: __dt(...names) holds them, as a drop, a paste or the file picker gives them.
    await setupAttachFiles(ada);
    await drag("dragenter", "csv");
    // (Chrome can send a dragleave as the pointer moves between the panel's parts: the drag goes on.)
    await drag("dragleave", "csv");
    await drag("dragover", "csv");
    expect(await lit()).toBe(true);
    // No more dragover (the files went elsewhere, with no dragleave here): the light goes out by itself.
    await expect.poll(lit).toBe(false);

    await drag("dragenter", "csv");
    await drag("drop", "csv", "pdf", "huge");
    await expect.poll(chips).toEqual(["data.csv (38 B)"]);
    expect(await lit()).toBe(false);
    // In the editor, each file that a message can't take is a problem in the card: why, and the way to give it to the
    // agent all the same, in the document's files (the journey of dropped files adds one: tests/e2e/editor/steady.e2e.ts).
    const WAYS = ["Add it to the document for the agent", "Remove"];
    await expect
      .poll(async () => (await ada.alerts()).alerts.map((a) => [a.title, a.detail, a.buttons]))
      .toEqual([
        ["“huge.json” is not attached", "Agent · it is too large for a message.", WAYS],
        ["“report.pdf” is not attached", "Agent · a message takes images and text files only.", WAYS],
      ]);
    // Remove: the file is let go, and its problem with it.
    await pressOn(ada.page, '#alerts [data-action="remove"]');
    await pressOn(ada.page, '#alerts [data-action="remove"]');
    await expect.poll(async () => (await ada.alerts()).view).toBe("none");
  });

  const paste = (...names: string[]) =>
    ada.eval(
      `document.getElementById("agent-input").dispatchEvent(new ClipboardEvent("paste", { clipboardData: __dt(...${JSON.stringify(names)}), bubbles: true, cancelable: true }))`
    );
  /** A message that was sent, found by the start of its text: its attachments (a picture as whether it shows one, a file by its title). */
  const sentFiles = (starts: string) =>
    ada.eval<string[]>(
      `(() => { const m = [...document.querySelectorAll("#agent-log .msg-user")].find((m) => (m.firstChild?.textContent ?? "").startsWith(${JSON.stringify(starts)})); return [...m?.querySelectorAll(".file-chip") ?? []].map((c) => c.classList.contains("image") ? "img:" + !!c.querySelector("img")?.src.startsWith("data:image/") : c.title); })()`
    );
  // A wide screenshot fills the chip by height. The white progress bar should stay centred in the crop.
  const checkPreview = async (where: string, width: number, height: number) => {
    const shot = page.locator(where + ' img[alt="Pasted image.png"][src^="data:image/jpeg"]').first();
    const preview = await shot.evaluate(async (el) => {
      const img = el as HTMLImageElement;
      await img.decode();
      const g = document.createElement("canvas").getContext("2d")!;
      g.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);
      return {
        size: [img.clientWidth, img.clientHeight],
        pixels: [img.naturalWidth, img.naturalHeight],
        red: g.getImageData(0, 0, 1, 1).data[0],
      };
    });
    expect(preview.size).toEqual([width, height]);
    expect(preview.pixels).toEqual([564, 188]); // 2× the sent height, wide enough for the draft
    expect(preview.red).toBeGreaterThan(220);
  };
  const SENT = ["img:true", "data.csv (38 B)", "img:true"];

  test("the paperclip attaches a picked picture; its × takes it out; Send takes the files: the model gets pictures as images and a CSV as text", async () => {
    const pick = (...names: string[]) =>
      ada.eval(
        `(() => { const i = document.querySelector("#agent-form input[type=file]"); i.files = __dt(...${JSON.stringify(names)}).files; i.dispatchEvent(new Event("change")); return true; })()`
      );
    const out = () => ada.eval(`document.querySelector(".agent-attachments .file-chip button").click()`);
    expect(await ada.eval<string | null>(`document.querySelector("#agent-form > .agent-attach")?.getAttribute("aria-label")`)).toBe(
      "Attach files"
    );
    await pick("big");
    await expect.poll(chips).toHaveLength(2);
    expect((await chips())[1]).toMatch(/^wide\.png/);
    await out();
    await out();
    await expect.poll(chips).toEqual([]);

    // A pasted screenshot waits as a thumbnail, and Send is on with no text.
    await paste("shot");
    await expect.poll(chips).toHaveLength(1);
    expect((await chips())[0]).toMatch(/^Pasted image\.png/);
    await checkPreview(".agent-attachments", 160, 54);
    await expect.poll(() => ada.eval<string>(`document.getElementById("agent-send").getAttribute("aria-disabled")`)).toBe("false");

    // With a dropped CSV and a big picked picture: the model gets the two pictures as images, and the CSV as text.
    await drag("drop", "csv");
    await expect.poll(chips).toHaveLength(2);
    await pick("big");
    await expect.poll(chips).toHaveLength(3);
    const before = (await answers(page)).length;
    await say(page, script("What do these show?", [{ inputs: true }]));
    expect(await chips()).toEqual([]);
    expect(await ada.eval<boolean>(`document.querySelector(".agent-attachments").hidden`)).toBe(true);
    await turnEnded(page, before);
    expect(JSON.parse((await answers(page)).at(-1)!)).toEqual({ images: ["image/png", "image/png"], files: ["data.csv"] });
    expect(await sentFiles("What do these show?")).toEqual(SENT);
    await checkPreview(".msg-files", 220, 94);
    // The transcript keeps small thumbnails. (The thread is the person's, kept by their agent: agents/person/sessions.ts.)
    const doc = await ada.eval<string>(`document.querySelector('meta[name="erga-doc"]').content`);
    const kept = (await (await fetch(`${s.root}/api/agent/conversation?doc=${doc}&user=${ADA}`)).json()) as {
      log: { items: { kind: string; files?: { thumb?: string }[] }[] };
    };
    const item = kept.log.items.find((i) => i.kind == "user" && i.files);
    expect(item?.files?.filter((f) => f.thumb).map((f) => f.thumb!.length < 60_000)).toEqual([true, true]);
  });

  test("an image sent to the agent is kept: the agent adds it to a document's files by its blob, as it was sent", async () => {
    await paste("shot");
    await expect.poll(chips).toHaveLength(1);
    // (Small enough to go as it is: the blob is the file's own sha-256.)
    const hash = await ada.eval<string>(
      `__files.shot.arrayBuffer().then((b) => crypto.subtle.digest("SHA-256", b)).then((d) => [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join(""))`
    );
    // (The fixture is a folder on disk, which takes only text: the picture goes into a document that Erga keeps.)
    const made = await runTool<{ address: string }>(s.root, "create_document", { title: "Pictures" }, { user: ADA });
    const address = made.result!.address;
    await say(
      page,
      script("Add it", [
        { tool: "edit", args: { op: "write", document: address, files: { "images/shot.png": { blob: hash } } } },
        { text: "Added." },
      ])
    );
    await answered(page, "Added.");
    expect(await chips()).toEqual([]);
    const size = await ada.eval<number>(`__files.shot.size`);
    const ls = await runTool<{ entries: { path: string; size?: number; mime?: string }[] }>(
      s.root,
      "ls",
      { document: address },
      { user: ADA }
    );
    expect(ls.result!.entries.find((e) => e.path == "images/shot.png")).toMatchObject({ size, mime: "image/png" });
  });

  test("a message that can't be sent says so, and can be tried again", async () => {
    // The host refuses the agent's endpoint for a moment, with an error that isn't a redeploy's (a message waits through that).
    await ada.eval(
      `window.__realFetch = window.fetch; window.fetch = (u, o) => String(u).includes("/api/agent?") && o?.method == "POST" ? Promise.resolve(new Response(JSON.stringify({ reason: "the host is down. Authorization: Bearer EXAMPLE_SECRET" }), { status: 500 })) : window.__realFetch(u, o)`
    );
    const sent = (await answers(page)).length;
    await say(page, "hello there");
    const failed = page.locator("#agent-log .msg-user.failed");
    await expect.poll(() => failed.locator(".send-failed button").count()).toBe(1);
    expect(await failed.textContent()).toMatch(/Not sent/);
    expect(await failed.textContent()).not.toContain("EXAMPLE_SECRET");
    expect(await failed.innerText()).not.toContain("host is down");
    await failed.locator("summary").click();
    expect(await failed.innerText()).toContain("host is down");
    // The message failed: nothing says that the agent works.
    expect(await tail(page)).toEqual(["user failed"]);
    await ada.eval(`window.fetch = window.__realFetch`);
    await failed.locator(".send-failed button").click();
    await until(
      () =>
        ada.eval<boolean>(
          `[...document.querySelectorAll("#agent-log .msg-user")].some((e) => e.textContent == "hello there" && !e.classList.contains("pending") && !e.classList.contains("failed"))`
        ),
      5000,
      "trying again sends it"
    );
    expect(await failed.count()).toBe(0);
    // The agent answers it: the turn ends before the next step sends a message.
    await turnEnded(page, sent);
  });

  // Was a bug (Pete's, erga.dev, 22 November): an open panel showed nothing more of a sent message until the model's
  // first word. Around a deploy that took a long time, and the agent looked stuck.
  test("a message sent shows the agent at work at once, before the server has it: the log says Working… until the answer's first word or call, and again after a call until the next word", async () => {
    const before = (await answers(page)).length;
    // The message to the agent waits on its way to the server.
    const sends = await hold(page, { url: /\/api\/agent(\?.*)?$/, method: "POST" });
    const tails = await watchTail(page);
    await say(page, script("Hello", [{ tool: "read", args: { path: "index.html" } }, { text: "Hi." }]));
    await expect.poll(() => page.evaluate(() => document.getElementById("agent-fab")!.classList.contains("busy"))).toBe(true);
    await expect.poll(() => sends.waiting()).toBeGreaterThan(0);
    expect(await tail(page)).toEqual(["user pending", "working"]);
    expect(await page.locator("#agent-log .msg-working").textContent()).toBe("Working…");
    // The server gets it: the answer comes.
    await sends.end();
    await turnEnded(page, before);
    expect((await answers(page)).slice(before)).toEqual(["Hi."]);
    // The line was the log's last one until the call ran, and from the call's end to the answer's first word.
    const seen = (await tails()).map((t) => t.join(", ")).filter((t, i, all) => t != all[i - 1]);
    expect(seen).toEqual([
      "user pending, working",
      "user, working",
      "user, tool step running",
      "user, tool step done, working",
      "user, worked, assistant",
    ]);
  });

  test("a new render of the page (its stylesheet changed) leaves the focus in the agent's box", async () => {
    await page.focus("#agent-input");
    const css = join(ada.dir, "style.css");
    writeFileSync(css, `${readFileSync(css, "utf8")}\nh1 { color: rgb(1, 2, 3); }\n`);
    await expect.poll(() => ada.frame<string>(`getComputedStyle(${F}.querySelector("h1")).color`)).toBe("rgb(1, 2, 3)");
    await ada.settle();
    expect(await ada.eval<string>(`document.activeElement.id`)).toBe("agent-input");
  });

  // The bug: a press just above the panel and a drag to the right, over the page, selected the bars' words and the
  // agent's messages, and a click in the page left them selected. The page is in a process of its own: it took the
  // pointer and its release, so the drag had no end in the window around it.
  test("a drag from between the controls over the page selects none of them; a drag from a message selects its text until the release, and a click in the page clears it", async () => {
    await ada.openAgent();
    const selected = () => page.evaluate(() => String(getSelection()).trim());
    const box = async (selector: string) => (await page.locator(selector).last().boundingBox())!;
    const [panel, bar, answer, frame] = [
      await box("#agent"),
      await box(".chrome-nav"),
      await box("#agent-log .msg-assistant"),
      await ada.frameAt(),
    ];
    const over = { x: Math.max(frame.x, panel.x + panel.width) + 200, y: answer.y + answer.height / 2 };
    const drag = async (x: number, y: number) => {
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(over.x, over.y, { steps: 4 });
    };
    // From the gap above the panel, and from the breadcrumbs' bar beside its words.
    for (const [x, y] of [
      [panel.x + 60, panel.y - 4],
      [bar.x + bar.width / 2, bar.y + 2],
    ]) {
      await drag(x, y);
      expect(await selected(), `a drag from ${x}, ${y}`).toBe("");
      await page.mouse.up();
    }
    // From the answer's first letter, along its line: its text, and no word of the bars or the panel's head.
    // Until the release the page takes no pointer, so the release comes to this window.
    const pageTakes = () => page.evaluate(() => getComputedStyle(document.getElementById("frame")!).pointerEvents);
    await drag(answer.x + 1, over.y);
    expect([await selected(), await pageTakes()]).toEqual(["Hi.", "none"]);
    await page.mouse.up();
    expect([await selected(), await pageTakes()]).toEqual(["Hi.", "auto"]);
    await ada.click(over.x, over.y);
    await expect.poll(selected).toBe("");
  });

  // Pete's report (erga.dev, 27 November): an answer's Markdown showed as written: "###", "---", and a link's long
  // "[label](file:///...)". Headings must not be much larger than the text.
  test("an answer's Markdown is drawn: a heading the size of the text, a rule, a list, a table that scrolls by itself, a file's label; only a web address or a page's is a link; as it streams, a mark still open shows closed, and the blocks above stay", async () => {
    const before = (await answers(page)).length;
    const rest = [
      "ld** text.",
      "## Plan",
      "### Steps",
      "- **Read** `a.ts`",
      "  - [x] done",
      "",
      "---",
      "| File | Lines | Notes | Owner | Checked |",
      "|---|--:|---|---|---|",
      `| a.ts | 120 | ${"a long note ".repeat(12)}| ada@example.com | 27 November |`,
      "",
      "[site](https://example.com/x) [page](/documents) [file](file:///tmp/a%20b.ts#L3-L9) [bad](javascript:alert(1)) <img src=x onerror=alert(1)>",
      "",
      "2 * 3 *",
    ].join("\n");
    const seen = await watchAnswer(page);
    await say(page, script("Plan it", [{ text: "First.\n\nSome **bo", more: rest }]));
    await turnEnded(page, before);
    // The first piece alone: the bold that is still open shows closed.
    expect((await seen()).map((s) => s[0])).toContain("<p>First.</p><p>Some <strong>bo</strong></p>");
    const drawn = await page.evaluate(() => {
      const a = [...document.querySelectorAll<HTMLElement>("#agent-log .msg-assistant")].at(-1)!;
      const style = (q: string) => getComputedStyle(a.querySelector(q)!);
      const table = a.querySelector(".table")!,
        log = document.getElementById("agent-log")!;
      return {
        // (The first block is the element that the first piece drew.)
        first: (window as unknown as { __block: Element }).__block.isConnected && a.firstElementChild!.textContent,
        text: a.innerText.replace(/\s+/g, " "),
        sizes: ["p", "h2", "h3"].map((q) => style(q).fontSize),
        weights: ["h2", "h3", "strong"].map((q) => style(q).fontWeight),
        links: [...a.querySelectorAll("a")].map((x) => `${x.textContent}: ${x.getAttribute("href")}`),
        file: [...a.querySelectorAll("code.ref")].map((x) => `${x.textContent}: ${x.getAttribute("title")}`),
        marks: ["hr", "li li.task.done", "td.r", "img", "script"].map((q) => a.querySelectorAll(q).length),
        scrolls: [table.scrollWidth > table.clientWidth, log.scrollWidth > log.clientWidth],
      };
    });
    expect(drawn).toEqual({
      first: "First.",
      text: `First. Some bold text. Plan Steps Read a.ts done File Lines Notes Owner Checked a.ts 120 ${"a long note ".repeat(12)}ada@example.com 27 November site page file bad <img src=x onerror=alert(1)> 2 * 3 *`,
      sizes: ["14px", "15px", "14px"],
      weights: ["600", "600", "600"],
      links: ["site: https://example.com/x", "page: /documents"],
      file: ["file: /tmp/a b.ts, lines 3–9"],
      marks: [1, 1, 1, 0, 0],
      scrolls: [true, false],
    });
  });

  // The bug: after a mouse click on Collapse, the agent's circle showed hints of a blue focus ring.
  test("collapsing the agent with the mouse leaves no ring or selection on its circle; Tab still shows a ring", async () => {
    const ring = `(() => {
      const fab = document.getElementById("agent-fab"), s = getComputedStyle(fab), sel = getSelection();
      return {
        focused: document.activeElement == fab,
        outline: s.outlineStyle != "none" && parseFloat(s.outlineWidth) > 0,
        boxShadow: s.boxShadow != "none",
        selected: !!sel && sel.rangeCount > 0 && !sel.isCollapsed && sel.containsNode(fab, true),
      };
    })()`;
    await ada.openAgent();
    await expect.poll(() => paneOpen(page)).toBe(true);
    // A real mouse click, once the panel stands still.
    await page.locator("#agent-close").click();
    await expect.poll(() => ada.eval<boolean>(`document.body.classList.contains("agent-open")`)).toBe(false);
    // The circle again, the "e" in it.
    await expect.poll(() => ada.eval<string>(`getComputedStyle(document.getElementById("agent-fab")).opacity`)).toBe("1");
    expect(await ada.eval<Record<string, boolean>>(ring)).toEqual({ focused: true, outline: false, boxShadow: false, selected: false });
    // From the keyboard, the ring shows.
    await ada.press("Shift+Tab");
    await ada.press("Tab");
    expect(await ada.eval<Record<string, boolean>>(ring)).toMatchObject({ focused: true, outline: true });
  });

  test("an open pane is open after a reload from the first frame, with its unsent message; a collapsed pane and a cleared box stay so", async () => {
    // (The pane is collapsed, and the box is empty.)
    expect(await input()).toBe("");
    await ada.press("ControlOrMeta+j");
    await expect.poll(() => paneOpen(page)).toBe(true);
    await page.focus("#agent-input");
    await ada.type("half a thought");
    // Checked as soon as the new page's script has run.
    let undoReads = 0;
    const undoRead = (r: { url(): string; method(): string }) =>
      void (r.method() == "GET" && /\/api\/undo(\?|$)/.test(r.url()) && undoReads++);
    page.on("request", undoRead);
    // Pete's bug: a picture came back twice.
    await paste("shot");
    await expect.poll(chips).toHaveLength(1);
    await reloadForRelease(page);
    expect(await paneOpen(page)).toBe(true);
    await expect.poll(chips).toHaveLength(1);
    await ada.eval(`document.querySelector(".file-chip button").click()`);
    await ada.loaded();
    // The page asks one time what Undo can take back (it asked as it started, and again with the conversation).
    await expect.poll(() => button(page, "agent-undo")).toMatch(/^Undo the agent's last change/);
    expect(await input()).toBe("half a thought");
    // The messages sent before show their files as they did (proves the conversation also finished loading).
    await expect.poll(() => sentFiles("What do these show?")).toEqual(SENT);
    await settle(page);
    expect(undoReads).toBe(1);
    page.off("request", undoRead);
    // The conversation read again has each stretch's line, with its steps out of sight: a reload closes them all.
    expect(await calls(page)).toEqual([]);
    expect((await worked(page)).some((l) => /^Worked for \d+s · 3 steps$/.test(l))).toBe(true);

    // Collapsed, and the box cleared: both stay so after the next reload.
    await ada.press("ControlOrMeta+j");
    await expect.poll(() => paneOpen(page)).toBe(false);
    await ada.eval(`(() => { const i = document.getElementById("agent-input"); i.value = ""; i.dispatchEvent(new Event("input")); })()`);
    await page.reload();
    await ada.loaded();
    expect(await paneOpen(page)).toBe(false);
    expect(await ada.eval<string>(`document.getElementById("agent-fab").getAttribute("aria-expanded")`)).toBe("false");
    expect(await input()).toBe("");
  });

  // Pete's report (erga.dev, 1 December): "Refreshing the page brings the agent pane all the way back to the beginning
  // of its thread. It should show the latest."
  test("a reader's page loaded again shows the conversation's end, or the place read back to, though its stylesheet comes after the pane is drawn", () =>
    readerLoadsAgain(page, `${ada.address}?user=${ADA}`));
});

test("no key: panel off; local bridge opens terminal, switches space, auto-expands on blocked, syncs edits", async ({ tab }) => {
  await runLocalBridgeChecks(tab, off);
});

test("an agent service: Try again, one Connect button and its window with no opener, then a card for a connection that a run needs", async ({
  tab,
}) => {
  await runServicePaneChecks(tab, off);
});
