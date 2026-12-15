// The Typst journey's steps for comments on a paper and for a second person's caret (typst.e2e.ts, which is at its
// size's limit, calls them): the comments are on the paper's file, main.typ, and Erga draws them.
import { agentClosed, errorsOf, expect, type Page, type Tab } from "../helpers/fixtures";
import { clickInPage, pressOn } from "../helpers/press";
import { runTool } from "../helpers/tools";
import { inPage } from "./templates";
import { paperIn } from "./typst-paper";

/** `at()`: the journey's tab; `root()`: the server; `file()`: main.typ's text now. */
export function reviewIn(at: () => Page, root: () => string, file: () => Promise<string>) {
  const { paper, click, clickDrawn, typeset, commentBox } = paperIn(at);
  /** What Erga marks: the open thread's words, then the other threads'. */
  const marked = () =>
    paper<string[]>(`["erga-comment-on", "erga-comment"].map((name) => [...(CSS.highlights.get(name) ?? [])].join("|"))`);
  const threads = async (id: string) =>
    (await runTool(root(), "comments", { document: id })).result.threads as { id: string; page: string; quote: string }[];
  const quotes = async (id: string) => (await threads(id)).map((t) => `${t.page}: ${t.quote}`);
  /** Something in Erga's comments on the page (their own shadow root), for a click. */
  const inCards = (selector: string) => at().frameLocator("#frame").locator(`erga-comments ${selector}`);
  /**
   * Line by line, with the title's block open. Its source, selected, and ⌘⌥M: the comment goes in Erga's box, and its
   * thread has Erga's highlight on those words. An agent's suggestion on words of a block that shows no source: that
   * block has a bar in its margin, which Erga highlights as it does text.
   */
  async function inBlocks(id: string) {
    await click(".strip .ta");
    await expect.poll(() => paper<string>(`r.activeElement?.value`)).toBe("= Thesis");
    await at().keyboard.press("ControlOrMeta+a");
    await at().keyboard.press("ControlOrMeta+Alt+m");
    await commentBox();
    expect(await marked()).toEqual(["= Thesis", ""]);
    await at().keyboard.type("A better title?");
    await at().keyboard.press("ControlOrMeta+Enter");
    await expect.poll(() => quotes(id)).toEqual(["main.typ: = Thesis"]);
    const said = { document: id, action: "add", page: "main.typ", quote: "ask your agent", text: "Shorter?", replace: "ask an agent" };
    expect((await runTool(root(), "comment", said)).ok).toBe(true);
    await expect.poll(marked).toEqual(["= Thesis", "\u00a0"]);
    expect(await paper<string>(`[...r.querySelectorAll(".blk")].map((b) => !!b.querySelector(".note")).join()`)).toBe("false,true,false");
  }

  /**
   * In Source: both threads have their words marked. The suggestion's card says what would take its words' place;
   * Accept puts that in the file, as the person's own edit, and resolves the thread. Resolved, nothing is marked.
   */
  async function inSource(id: string) {
    await expect.poll(async () => (await marked()).join("|").split("|").filter(Boolean)).toEqual(["= Thesis", "ask your agent"]);
    // (A highlight is no element: the click is where its words are drawn.)
    await clickDrawn(`[...CSS.highlights.get("erga-comment")].find((m) => String(m) == "ask your agent")`, -1);
    await expect.poll(() => inCards(".card.th:not(.dim) .sug").textContent()).toBe("ask an agentAccept");
    await clickInPage(at(), inCards(".card.th:not(.dim) [data-act=accept]"));
    await expect.poll(file).toContain("or ask an agent for a table");
    await expect.poll(() => quotes(id)).toEqual(["main.typ: = Thesis"]);
    // Undo reopens the thread, as after Resolve, and leaves the file's new words: those are a step of the person's
    // own, which ⌘Z in the source takes back.
    await clickInPage(at(), inCards("#undo"));
    await expect.poll(async () => (await threads(id)).length).toBe(2);
    expect(await file()).toContain("or ask an agent for a table");
    await click(".code.full .ta");
    await at().keyboard.press("ControlOrMeta+z");
    await expect.poll(file).toContain("or ask your agent for a table");
    for (const t of await threads(id)) await runTool(root(), "comment", { document: id, action: "resolve", thread: t.id });
    await expect.poll(marked).toEqual(["", ""]);
  }

  /**
   * Someone who may comment and not edit sees no source to select. A click on the paper picks the block under it:
   * ⌘⌥M is then a comment on that block's source, and its bar stands beside the block's part of the picture.
   */
  async function asCommenter(address: string, id: string) {
    const bo = `bo${crypto.randomUUID().slice(0, 8)}`;
    expect((await runTool(root(), "share_document", { document: id, login: bo, role: "commenter" })).error).toBeUndefined();
    await at().goto(`${address}?user=${bo}`);
    await typeset();
    await expect.poll(() => inPage<boolean>(at(), `!!document.querySelector("erga-comments")`)).toBe(true);
    await click(".paper");
    await expect.poll(() => paper<boolean>(`r.querySelector(".pick").checkVisibility()`)).toBe(true);
    await at().keyboard.press("ControlOrMeta+Alt+m");
    await commentBox();
    await at().keyboard.type("Is this so?");
    await at().keyboard.press("ControlOrMeta+Enter");
    await expect.poll(async () => (await threads(id)).length).toBe(1);
    // (The thread's words are one whole block of the file.)
    const [{ page, quote }] = await threads(id);
    expect([page, quote.length > 1, `\n${await file()}\n`.includes(`\n${quote}\n`)]).toEqual(["main.typ", true, true]);
    const bars = `[r.querySelectorAll(".notes .note").length, [...(CSS.highlights.get("erga-comment-on") ?? [])].join("|"), r.querySelector(".pick").hidden].join()`;
    await expect.poll(() => paper<string>(bars)).toBe("1,\u00a0,true");
    // A press on the bar is for its thread, not for the block beside it.
    await clickDrawn(".notes .note");
    expect(await paper<string>(bars)).toBe("1,\u00a0,true");
  }

  /**
   * A second person who edits, in a tab of their own, while the first one's caret is in Source. Each sees where the
   * other's caret is in the file: beside a block that shows no source, a line; in the open block and in Source, a
   * caret with the person's name. It goes when the person stops editing.
   */
  async function carets(tab: Tab, address: string, id: string) {
    const bo = `bo${crypto.randomUUID().slice(0, 8)}`;
    expect((await runTool(root(), "share_document", { document: id, login: bo, role: "editor" })).error).toBeUndefined();
    const other = await at().context().newPage();
    errorsOf(other, tab.errors);
    await agentClosed(other);
    await other.setViewportSize(at().viewportSize()!);
    await other.goto(`${address}?user=${bo}&edit`);
    const theirs = paperIn(() => other);
    await theirs.typeset();
    const marks = `[...r.querySelectorAll(".peer:not(.sel)")].map((e) => e.className + (e.textContent ? ", named, in ." : ", in .") + e.parentElement.classList[0]).join("; ")`;
    await expect.poll(() => theirs.paper<string>(marks)).toBe("peer at, named, in .blk");
    const block = await theirs.paper<number>(`Number(r.querySelector(".peer").parentElement.dataset.i)`);
    await theirs.click(".blk", block);
    await expect.poll(() => theirs.paper<string>(marks)).toBe("peer, named, in .code");
    await expect.poll(() => paper<string>(marks)).toBe("peer, named, in .code");
    // (The second's face in Erga's bar does not say that they are not in the text.)
    await expect
      .poll(() => at().evaluate(() => [...document.querySelectorAll<HTMLElement>(".avatar:not(.me)")].map((b) => b.dataset.tip).join()))
      .toBe(bo);
    // The second puts the pencil down: their caret goes.
    await pressOn(other, "#btn-edit");
    await expect.poll(() => paper<string>(marks)).toBe("");
    await other.close();
  }
  return { inBlocks, inSource, asCommenter, carets };
}
