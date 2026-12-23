// "@agent" typed in a page's text, in the editor: the comment box opens there, on the tag itself (its highlight is the
// tag and nothing else), with the tag in it and the keys, and the note about the tag under it. Sent, the comment is
// the person's, their agent gets exactly its words, and the tag stays in the text, the comment's anchor. Not sent
// (Esc, a click elsewhere), the text keeps a plain "@agent". An address opens nothing. With an agent of the person's
// own connected to the document (the bridge), that agent gets the comment.
//
// C3, budget 3 s (tests/e2e/budget.ts). The risk it covers: "@agent" typed in a page's text opens no comment box, or
// one with other words than the tag, or with the note about the tag in the box, or on other text than the tag. Its
// comment goes with other words, or takes the tag out of the text; a comment not sent changes the text. An address
// opens a box. With the person's own agent connected to the document, the tag's comment goes elsewhere than to that
// agent. A tag added with the pencil sends nothing, sends twice, or sends a newer reply instead.
import { ErgaBridgeClient } from "../../../bridge/core/bridge-client";
import type { ToBridge } from "../../../contracts/bridge/protocol";
import { expect, journey, servers, test, until } from "../helpers/fixtures";
import { F, openEditor, type Editor } from "../helpers/editor";
import { newToken } from "../helpers/new-token";
import { pressOn } from "../helpers/press";
import { boxFocused, cards, clickBox, conversation, noteOf, theBox, threadsOf } from "./comments";

const s = await servers.main();

/** After the comment's words, the agent's message says where to answer (server/operations/comments.ts, agentTask). */
const ANSWER = "\n\nAnswer in its thread with the comment tool";
/** The comment in the agent's message: all of it before that. */
const request = (message: string) => message.split(ANSWER)[0];

journey("@agent in the page's text", () => {
  let ed: Editor;
  let id = "";
  const told = async () => (await conversation(s.root, id)).items.filter((i) => i.kind == "user").map((i) => i.text ?? "");
  /** Each paragraph's text, as the page shows it, to the letter. */
  const lines = () => ed.frame<string[]>(`[...${F}.querySelectorAll("p")].map((p) => p.textContent.replace(/\\u00a0/g, " "))`);
  /** The words that the page highlights for its comments. */
  const lit = () =>
    ed.frame<string[]>(`["erga-comment", "erga-comment-on"].flatMap((n) => [...(CSS.highlights.get(n) ?? [])].map(String))`);
  /** The tag's box: a new comment's, with the keys, and nothing in it but the tag. */
  const tagBox = async () => {
    await boxFocused(ed, "Comment");
    expect((await theBox(ed))!.value).toBe("@agent ");
  };

  test("a typed tag opens the comment box on the tag, with the tag in it; sent, the agent has its words and the tag stays; not sent, the text keeps it", async ({
    tab,
  }) => {
    ed = await openEditor(tab, s, "column");
    id = (await ed.eval<string>(`document.querySelector('meta[name="erga-base"]').content`)).replace(/^\/d\//, "");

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

    // Sent: the person's comment on the tag itself, and their agent's task, to the letter. (The space typed after
    // the tag is in the box already. The scripted model's steps ride in the comment, as a person's words would.)
    const words = `@agent total these @script ${JSON.stringify([{ text: "12 in all." }])}`;
    await ed.clickEnd("p:nth-of-type(2)");
    await ed.idle();
    await ed.press("Enter");
    await ed.type("Hello @agent");
    await tagBox();
    // On the tag alone: its highlight is "@agent", none of the words before it.
    await expect.poll(lit).toEqual(["@agent"]);
    await ed.press("Space");
    await ed.type(words.slice("@agent ".length));
    expect((await theBox(ed))!.value).toBe(words);
    await ed.press("Enter");
    await until(async () => (await told()).length == 1, 5_000, "the agent has the comment", told);
    const [thread] = await threadsOf(s.root, id);
    expect(thread).toMatchObject({ quote: "@agent", comments: [{ by: "tester", text: words }] });
    expect(request((await told())[0])).toBe(`In a comment on "Column": ${words}`);
    expect((await told())[0]).toContain(`${ANSWER} (edit op comment, action reply, thread ${thread.id})`);
    expect(await lines()).toEqual(["Costs @agent stay, mail a@agent.com", "Rent @agent", "Hello @agent"]);
    await expect.poll(lit).toEqual(["@agent"]);
    await until(async () => !(await conversation(s.root, id)).busy, 5_000, "the agent's turn ends");
  });

  test("pencil, @, Agent, Save asks once, even after a newer reply by the same person", async () => {
    const before = (await told()).length;
    await ed.press("Enter");
    await ed.type("Budget");
    for (let i = 0; i < 6; i++) await ed.press("Shift+ArrowLeft");
    await ed.press("ControlOrMeta+Alt+m");
    await boxFocused(ed, "Comment");
    await ed.type("Check the total?");
    await ed.press("Enter");
    await clickBox(ed, "Reply");
    await ed.type("Newer reply");
    await ed.press("Enter");
    const saved = async () => (await threadsOf(s.root, id)).find((t) => t.quote == "Budget");
    await expect.poll(async () => (await saved())?.comments.length).toBe(2);
    await ed.clickIn("erga-comments", ".th:not(.dim) [data-act=edit]");
    await boxFocused(ed, "Edit your comment");
    await ed.type(" @");
    await pressOn(ed.page, "erga-comment-box >> [role=option]");
    await pressOn(ed.page, "erga-comment-box >> .save");
    const tagged = "Check the total? @agent";
    await expect.poll(async () => (await saved())?.comments[0].text).toBe(tagged);
    await expect.poll(async () => (await told()).slice(before).map(request)).toEqual([`In a comment on "Column": ${tagged}`]);
    await expect.poll(async () => (await cards(ed))?.some((c) => c.includes(tagged) && c.includes("Its turn ended"))).toBe(true);
    await ed.clickEnd("p:last-of-type");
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
        () => ed.eval<boolean>(`document.getElementById("agent-model").textContent == "tag (Claude Code)"`),
        5_000,
        "the connected agent is the document's"
      );
      await ed.press("Enter");
      await ed.type("Buy milk @agent");
      await tagBox();
      await ed.type("when?");
      await ed.press("Enter");
      await until(async () => (await asked()).length == 1, 5_000, "the connected agent has the comment", asked);
      await clickBox(ed, "Reply");
      await ed.type("@agent and the tip");
      await ed.press("Enter");
      await expect.poll(async () => (await conversation(s.root, id)).items.filter((i) => i.kind == "user").length).toBe(2);
      // The agent still works on the first, and takes nothing meanwhile: the reply waits in the conversation until the turn ends.
      const last = async () => (await conversation(s.root, id)).items.at(-1);
      expect(await last()).toMatchObject({ kind: "user", waiting: "turn" });
      expect(asked()).toHaveLength(1);
      bridge.sendEvent(id, { t: "busy", busy: false });
      await until(async () => (await asked()).length == 2, 5_000, "the connected agent has the reply", asked);
      expect(asked()).toEqual(["when?", "and the tip"].map((words) => `In a comment on "Column": @agent ${words}`));
      expect(received.filter((m) => m.type == "prompt").every((m) => m.doc == id)).toBe(true);
      // The first turn's end said nothing of the reply, which that turn didn't have. Its own turn's end does.
      const ended = async () => (await cards(ed))?.some((c) => c.includes("and the tip") && c.includes("Its turn ended"));
      const reply = received.flatMap((m) => (m.type == "prompt" ? [m.id ?? ""] : [])).at(-1)!;
      bridge.send({ type: "steered", doc: id, id: reply, ok: true });
      bridge.sendEvent(id, { t: "busy", busy: true });
      bridge.sendEvent(id, { t: "text", delta: "Two euros." });
      await until(
        () => ed.eval<boolean>(`document.getElementById("agent-log").textContent.includes("Two euros.")`),
        5_000,
        "its words show"
      );
      expect(await ended()).toBe(false);
      bridge.sendEvent(id, { t: "busy", busy: false });
      await expect.poll(ended).toBe(true);
    } finally {
      bridge.stop();
    }
  });
});
