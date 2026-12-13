// "@agent" typed in a page's text, in the editor: the comment box opens there, on the tag's paragraph, with the tag
// in it and the keys. Sent, the comment is the person's, their agent gets exactly its words, and the typed tag is out
// of the text, with the space before it. Not sent (Esc, a click elsewhere), the text keeps a plain "@agent". An address
// opens nothing. With an agent of the person's own connected to the document (the bridge), that agent gets the comment.
import { ErgaBridgeClient } from "../../../bridge/core/bridge-client";
import type { ToBridge } from "../../../contracts/bridge/protocol";
import { expect, journey, servers, test, until } from "../helpers/fixtures";
import { F, openEditor, type Editor } from "../helpers/editor";
import { newToken } from "../helpers/new-token";
import { runTool } from "../helpers/tools";
import { boxFocused, conversation, theBox, threadsOf } from "./comments";

const s = await servers.main();

/** After the comment's words, the agent's message says where to answer (server/operations/comments.ts, agentTask). */
const ANSWER = "\n\nAnswer in its thread with the comment tool";
/** The comment in the agent's message: all of it before that. */
const request = (message: string) => message.split(ANSWER)[0];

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
      await ed.press("Enter");
      await ed.type("@agent");
      await tagBox();
      await ed.type("add the tax");
      await ed.press("Enter");
      await until(async () => (await asked()).length == 1, 5_000, "the connected agent has the comment", asked);
      // (Alone on its line, the tag is the text its comment is on.)
      const thread = (await threadsOf(s.root, id)).find((t) => t.quote == "@agent")!;
      expect((await runTool(s.root, "comment", { document: id, action: "reply", thread: thread.id, text: "@agent and the tip" })).ok).toBe(
        true
      );
      await until(async () => (await asked()).length == 2, 5_000, "the connected agent has the reply", asked);
      expect(asked()).toEqual(['In a comment on "Column": @agent add the tax', 'In a comment on "Column": @agent and the tip']);
      expect(received.filter((m) => m.type == "prompt").every((m) => m.doc == id)).toBe(true);
    } finally {
      bridge.stop();
    }
  });
});
