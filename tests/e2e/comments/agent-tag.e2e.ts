// "@agent" typed in a page's text, in the editor: the comment box opens there, on the tag's paragraph, with the tag
// in it and the keys, and the note about the tag under it. Sent, the comment is the person's, their agent gets exactly
// its words, and the typed tag is out of the text, with the space before it. Not sent (Esc, a click elsewhere), the
// text keeps a plain "@agent". An address opens nothing. With an agent of the person's own connected to the document
// (the bridge), that agent gets the comment. A tag at a line's start: its comment is on the words after it. A tag alone
// on its line: its comment is on the empty line that it leaves, which has a mark that opens the thread. An undo brings
// a deleted line's mark back.
//
// C3, budget 3 s (tests/e2e/budget.ts). The risk it covers: "@agent" typed in a page's text opens no comment box, or
// one with other words than the tag, or with the note about the tag in the box. Its comment goes with other words, or
// leaves the typed tag in the text; a comment not sent changes the text. An address opens a box. With the person's own
// agent connected to the document, the tag's comment goes elsewhere than to that agent. A tag at a line's start: its
// comment is not on the words after it. A tag alone on its line: its comment has no mark at the empty line, or one that
// doesn't open the thread, or that is lost with an edit before it, a reload, Enter on the line or words on it; or the
// thread is lost with its line, or its mark is not back when an undo puts the line back.
import { ErgaBridgeClient } from "../../../bridge/core/bridge-client";
import type { ToBridge } from "../../../contracts/bridge/protocol";
import { expect, journey, servers, test, until } from "../helpers/fixtures";
import { F, openEditor, type Editor } from "../helpers/editor";
import { newToken } from "../helpers/new-token";
import { runTool } from "../helpers/tools";
import { boxFocused, cards, conversation, noteOf, theBox, threadsOf } from "./comments";

const s = await servers.main();

/** After the comment's words, the agent's message says where to answer (server/operations/comments.ts, agentTask). */
const ANSWER = "\n\nAnswer in its thread with the comment tool";
/** The comment in the agent's message: all of it before that. */
const request = (message: string) => message.split(ANSWER)[0];
/** What the thread of a comment on the empty line after "Buy milk" says it is on. */
const EMPTY = 'empty line after "Buy milk"';

journey("@agent in the page's text", () => {
  let ed: Editor;
  let id = "";
  /** Each paragraph's text, as the page shows it, to the letter. */
  const lines = () => ed.frame<string[]>(`[...${F}.querySelectorAll("p")].map((p) => p.textContent.replace(/\\u00a0/g, " "))`);
  /** The tag's box: a new comment's, with the keys, and nothing in it but the tag. */
  const tagBox = async () => {
    await boxFocused(ed, "Comment");
    expect((await theBox(ed))!.value).toBe("@agent ");
  };

  test("a typed tag opens the comment box with the tag in it; sent, the agent has its words and the tag is out of the text; not sent, the text keeps it", async ({
    tab,
  }) => {
    ed = await openEditor(tab, s, "column");
    id = (await ed.eval<string>(`document.querySelector('meta[name="erga-base"]').content`)).replace(/^\/d\//, "");
    const told = async () => (await conversation(s.root, id)).items.filter((i) => i.kind == "user").map((i) => i.text ?? "");

    // Esc: the box closes, the text is as typed, and the caret is back after the tag. An address opens no box.
    await ed.clickEnd("p");
    await ed.idle();
    await ed.type("Costs @agent");
    await tagBox();
    // The note about the tag is a line of the card's, under the box's border: the box has the tag alone.
    expect(await noteOf(ed)).toEqual({ says: "Tag @agent to send this comment to the agent", under: 4, inCard: true });
    await ed.press("Escape");
    await ed.idle();
    await ed.type(" stay, mail a@agent.com");
    expect(await theBox(ed)).toBeNull();
    // A click elsewhere in the text closes it the same way.
    await ed.press("Enter");
    await ed.type("Rent @agent");
    await tagBox();
    await ed.clickEnd("p");
    await until(async () => (await theBox(ed)) == null, 3_000, "a click elsewhere closes the tag's box");
    expect(await lines()).toEqual(["Costs @agent stay, mail a@agent.com", "Rent @agent"]);
    expect(await threadsOf(s.root, id)).toEqual([]);

    // Sent: the person's comment on the tag's paragraph, and their agent's task, to the letter. (The space typed after
    // the tag is in the box already. The scripted model's steps ride in the comment, as a person's words would.)
    const words = `@agent total these @script ${JSON.stringify([{ text: "12 in all." }])}`;
    await ed.clickEnd("p:nth-of-type(2)");
    await ed.idle();
    await ed.press("Enter");
    await ed.type("Trip costs rise @agent");
    await tagBox();
    await ed.press("Space");
    await ed.type(words.slice("@agent ".length));
    expect((await theBox(ed))!.value).toBe(words);
    await ed.press("Enter");
    await until(async () => (await told()).length == 1, 5_000, "the agent has the comment", told);
    const [thread] = await threadsOf(s.root, id);
    expect(thread).toMatchObject({ quote: "Trip costs rise", comments: [{ by: "tester", text: words }] });
    expect(request((await told())[0])).toBe(`In a comment on "Column": ${words}`);
    expect((await told())[0]).toContain(`${ANSWER} (edit op comment, action reply, thread ${thread.id})`);
    await until(async () => (await lines())[2] == "Trip costs rise", 3_000, "the typed tag and its space are out of the text", lines);
    await until(async () => !(await conversation(s.root, id)).busy, 5_000, "the agent's turn ends");
  });

  test("with the person's own agent connected to the document, the tag's comment reaches that agent", async () => {
    const { token } = await newToken(s.root, { label: "Erga Bridge" });
    const received: ToBridge[] = [];
    // (Of this document alone, from its first word: the person's other documents keep Erga's agent.)
    const bridge = new ErgaBridgeClient({
      origin: s.root,
      id: "e2e-tag",
      agent: "claude-code",
      label: "Claude Code (tag)",
      version: "dev",
      doc: id,
      attached: true,
      token: async () => token,
      onMessage: (msg) => void received.push(msg),
    });
    const asked = () => received.flatMap((m) => (m.type == "prompt" ? [request(m.text)] : []));
    try {
      await bridge.start();
      bridge.bind(id, { label: "Claude Code (tag)", sessionId: "tag-e2e", attached: true });
      await until(
        () => ed.eval<boolean>(`document.getElementById("agent-model").textContent == "Claude Code (tag)"`),
        5_000,
        "the connected agent is the document's"
      );
      // At the start of a line with words: the comment is on those words, and the tag goes with the space after it.
      await ed.press("Enter");
      await ed.type(" Buy milk");
      await ed.press("Home");
      await ed.type("@agent");
      await tagBox();
      await ed.type("when?");
      await ed.press("Enter");
      await until(async () => (await asked()).length == 1, 5_000, "the connected agent has the comment", asked);
      await until(async () => (await lines())[3] == "Buy milk", 3_000, "the tag and the space after it are out of the text", lines);
      expect((await threadsOf(s.root, id)).map((t) => t.quote)).toEqual(["Trip costs rise", "Buy milk"]);
      // Alone on its line, the tag leaves an empty line: its comment is on that line, which its thread names.
      await ed.clickEnd("p:nth-of-type(4)");
      await ed.idle();
      await ed.press("Enter");
      await ed.type("@agent");
      await tagBox();
      await ed.type("add the tax");
      await ed.press("Enter");
      await until(async () => (await asked()).length == 2, 5_000, "the connected agent has the second comment", asked);
      const thread = (await threadsOf(s.root, id)).find((t) => t.quote == EMPTY)!;
      expect((await runTool(s.root, "comment", { document: id, action: "reply", thread: thread.id, text: "@agent and the tip" })).ok).toBe(
        true
      );
      await until(async () => (await asked()).length == 3, 5_000, "the connected agent has the reply", asked);
      expect(asked()).toEqual(["when?", "add the tax", "and the tip"].map((words) => `In a comment on "Column": @agent ${words}`));
      expect(received.filter((m) => m.type == "prompt").every((m) => m.doc == id)).toBe(true);
      await until(async () => (await lines())[4] == "", 3_000, "the tag is out of its line", lines);
    } finally {
      bridge.stop();
    }
  });

  test("a comment on an empty line has a mark at the line, which opens its thread; it stays through an edit before it, a reload, Enter and words on the line, goes with the line, and is back with an undo", async () => {
    const thread = (await threadsOf(s.root, id)).find((t) => t.quote == EMPTY)!;
    /** The marks of the comments on lines with no text: each one's thread, whether that is open, and how far the mark's left, top and height are from the empty line's (px). */
    const marks = () =>
      ed.comments<{ thread: string; open: boolean; off: number[] }[]>(`[...C.querySelectorAll(".pin")].map((pin) => {
        const line = [...${F}.querySelectorAll("p")].find((p) => !p.textContent)?.querySelector("br").getBoundingClientRect();
        const r = pin.getBoundingClientRect();
        return { thread: pin.dataset.thread, open: pin.classList.contains("on"), off: line ? [r.left - line.left, r.top - line.top, r.height - line.height].map(Math.round) : [] };
      })`);
    const mark = (open: boolean) => [{ thread: thread.id, open, off: [0, 0, 0] }];
    /** How far down the page the mark is (px). */
    const top = () => ed.comments<number>(`C.querySelector(".pin")?.getBoundingClientRect().top ?? -1`);
    /** The open thread's card, as the page shows it. */
    const open = () => ed.comments<string>(`C.querySelector(".card.th:not(.dim)")?.innerText.replace(/\\s+/g, " ").trim() ?? ""`);
    /** The words that the page highlights for its comments. */
    const lit = () =>
      ed.frame<string[]>(`["erga-comment", "erga-comment-on"].flatMap((n) => [...(CSS.highlights.get(n) ?? [])].map(String))`);

    // The thread closes with a click in the text; a click on its mark opens it again.
    await ed.clickEnd("p");
    await expect.poll(marks).toEqual(mark(false));
    await ed.clickIn("erga-comments", ".pin");
    await expect.poll(marks).toEqual(mark(true));
    expect(await open()).toContain("@agent add the tax");
    // A line typed before it: the mark goes down with its line.
    const was = (await top())!;
    await ed.clickEnd("p");
    await ed.idle();
    await ed.press("Enter");
    await ed.type("One more line");
    await until(async () => (await top())! > was, 3_000, "the mark goes down with its line", top);
    expect(await marks()).toEqual(mark(false));
    // The page loaded again: the mark is at its line.
    await ed.page.reload();
    await ed.loaded();
    await expect.poll(marks).toEqual(mark(false));
    // Enter on the line, and words on the next one: the mark stays at its line, and those words are no thread's.
    await ed.clickEnd("p:nth-of-type(5)");
    await ed.idle();
    await ed.press("ArrowDown");
    await ed.press("Enter");
    await ed.type("Porto next");
    await until(async () => (await lines()).at(-1) == "Porto next", 3_000, "the words on the next line", lines);
    expect([await marks(), (await lit())!.includes("Porto next")]).toEqual([mark(false), false]);
    // Words typed on the line are the thread's text, highlighted as any thread's; without them, the mark is back.
    await ed.press("ArrowUp");
    await ed.type("Hats");
    await until(async () => (await lit())!.includes("Hats"), 3_000, "the words on the line are highlighted", lit);
    expect(await marks()).toEqual([]);
    for (let i = 0; i < 4; i++) await ed.press("Backspace");
    await expect.poll(marks).toEqual(mark(false));
    // The line deleted: its mark and its card go from the page, as a thread's whose text is deleted; the thread stays.
    await ed.press("Backspace");
    await until(async () => (await marks())!.length == 0, 3_000, "the mark goes with its line", marks);
    expect((await cards(ed))!.filter((c) => c.includes("add the tax"))).toEqual([]);
    expect(await lines()).toEqual([
      "Costs @agent stay, mail a@agent.com",
      "One more line",
      "Rent @agent",
      "Trip costs rise",
      "Buy milk",
      "Porto next",
    ]);
    expect((await threadsOf(s.root, id)).find((t) => t.id == thread.id)).toMatchObject({
      quote: EMPTY,
      comments: [{ text: "@agent add the tax" }, {}],
    });
    // Undo puts the line back, and its mark with it.
    await ed.press("ControlOrMeta+z");
    await expect.poll(marks).toEqual(mark(false));
  });
});
