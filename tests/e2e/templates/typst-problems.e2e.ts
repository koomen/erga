// The Typst template's problems, in Erga: what Typst says is wrong shows where it is, on the paper and in Erga's card.
// (The paper itself: typst.e2e.ts.)
//
// T12, budget 3.5 s (tests/e2e/budget.ts). The risk it covers: What Typst says is wrong is not on its block and under
// the block's source, with its line and hint, or not in Erga's card with a way to each; a picture that is not in the
// folder stops the paper instead of a stand-in; the document does not hear an error for the agent that wrote it; a
// card comes up over someone's typing, or stays after the fix. An error that went to the agent with "Fix with agent"
// is not on the card again when the agent's work leaves it. A file that comes after the paper asked for it does not
// show until the paper changes. A new paper has no way to a blank one or to a sample. An "@" in the source brings
// no list of the paper's labels and sources to take from.
// (From typst.e2e.ts, T4, which ran over its 14 s at the gates of 2026-12-14: 2 s there, and its own paper here.)
// (3 to 3.5 s, 2026-12-15: the new paper's two starts, with the sample typeset: 0.4 s.)
import { expect, journey, servers, test } from "../helpers/fixtures";
import { pressOn } from "../helpers/press";
import { idOf, runTool } from "../helpers/tools";
import { editorReady, newDoc, openTab } from "./templates";
import { paperIn } from "./typst-paper";

const s = await servers.main();

journey("the Typst template's problems, where they are", () => {
  test("what Typst says is wrong shows where it is: a mark on its block and its words under the block's source, Erga's card of problems with a way to each, a stand-in for a picture that is not there, and the document hears it", async ({
    tab,
  }) => {
    const page = tab.page;
    const { paper, typeset, click, onScreen } = paperIn(() => page);
    const { address } = await newDoc(s, "typst");
    const id = await idOf(address);
    const short = await (await fetch(`${s.root}/d/${id}/doc/main.typ`)).text();
    await openTab(tab, `${address}?edit`, { width: 1100, height: 800 });
    await editorReady(page);
    await typeset();
    /** Erga's card of problems: each alert's title and the line under it, from the top. */
    const card = () =>
      page.evaluate(() =>
        [...document.querySelectorAll("#alerts .alert")].map((a) =>
          [".alert-title", ".alert-detail"].map((q) => a.querySelector(q)!.textContent)
        )
      );
    /** The blocks with a mark, and each mark's kind. */
    const marks = () =>
      paper<string[]>(`[...r.querySelectorAll(".blk")].flatMap((b, i) => (b.dataset.is ? [i + " " + b.dataset.is] : []))`);
    const message = () =>
      paper<string | null>(`(() => { const e = r.querySelector(".strip .err"); return e && !e.hidden ? e.textContent : null; })()`);
    // A new paper says so over its bar, with its two starts. "Use sample paper": the sample is the file, typeset with
    // no problem, and the line is gone. (The agent's paper below comes after the file has the sample.)
    const news = () => paper<string>(`(() => { const n = r.querySelector(".news.say"); return n.hidden ? "" : n.textContent; })()`);
    expect(await news()).toBe("A new paper. Start blank Use sample paper");
    await click(".news.say .act", 1);
    await expect.poll(() => paper<string>(`r.querySelector(".master svg").textContent`)).toContain("Two runs of the method");
    expect([await news(), await marks(), await card()]).toEqual(["", [], []]);
    await expect.poll(async () => (await fetch(`${s.root}/d/${id}/doc/main.typ`)).text()).toContain("A sample paper");
    expect((await runTool(s.root, "read", { document: id, path: "main.typ" })).ok).toBe(true);
    // (What the viewer says to the document from here on.)
    await page.evaluate(() => {
      const w = window as unknown as { __said: string[]; __send: WebSocket["send"] };
      w.__said = [];
      w.__send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        w.__said.push(String(data));
        return w.__send.call(this, data);
      };
    });
    // An agent's paper, longer than the window: a paper size that Typst does not know (a rule that only the PDF
    // follows), a picture whose file is not there, and a typeface that is not there.
    const text = Array.from({ length: 16 }, (_, i) => `Paragraph ${i} of the paper, about as long as a line of it.`).join("\n\n");
    const broken = `#set page(paper: "a44")\n= Thesis\n\n${text}\n\n#figure(image("gone.svg"), caption: [Lost]) <lost>\n\n#text(font: "Nope")[Odd] words.\n`;
    // (The paper's bar goes up over Erga's card when the page hears of it. It stops on its way here, under the card,
    // until the test's click below has had its first try: a slow machine's order.)
    await paper(
      `(window.__bar = { top: r.querySelector(".dock").getBoundingClientRect().top, go: false }, (function watch() { const d = r.querySelector(".dock"); if (window.__bar.go) return d.getAnimations().forEach((a) => a.play()); if (d.getBoundingClientRect().top < window.__bar.top - 30) d.getAnimations().forEach((a) => a.pause()); requestAnimationFrame(watch); })(), true)`
    );
    const asks = new Set<unknown>();
    page.context().on("request", (q) => void (q.url().endsWith("gone.svg") && asks.add(q)));
    page.context().on("requestfinished", (q) => void asks.delete(q));
    expect((await runTool(s.root, "write", { document: id, path: "main.typ", content: broken })).ok).toBe(true);
    // The rest of the paper is typeset, with a box that names the file. Erga's card has each problem with its line
    // and Typst's hint, the one that came last first (what the PDF alone would say); each block has its mark (the
    // warning's line is the file's own).
    await expect.poll(card).toEqual([
      [expect.stringMatching(/^Expected "a0", "a1", "a2", "a3" or one of \d+ more$/), "Editor · main.typ, line 1."],
      ["File not found", `Editor · main.typ, line 36. "gone.svg" is not in the paper's folder.`],
      ["Warning: unknown font family: nope", expect.stringMatching(/^Editor · main\.typ, line 38\. Put the typeface's files in/)],
    ]);
    expect(await paper<string>(`r.querySelector(".master svg").textContent`)).toMatch(/Missing: gone\.svg[^]*Odd words/);
    // (Each ask for the picture ends: the paper reads the "not found" to its end. "GET …/gone.png: no answer yet".)
    await expect.poll(() => asks.size).toBe(0);
    expect(await marks()).toEqual(["0 bad", "18 bad", "19 warn"]);
    // The viewer told the document of each error, for the agent that saved the file.
    const heard = await page.evaluate(() =>
      (window as unknown as { __said: string[] }).__said.filter((m) => m.includes('"problem"')).map((m) => JSON.parse(m))
    );
    expect(heard.map((m) => [m.kind, m.path, m.line, m.page])).toEqual([
      ["script", "main.typ", 36, "index.html"],
      ["script", "main.typ", 1, "index.html"],
    ]);
    // Show, on the card: the block opens with its problem's words under its source, in sight over the paper's bar,
    // which stays over the card. From Pages too, which has no source: the paper is line by line again.
    // (The click on the bar comes while the bar is under the card, where its first try lands on the card: the bar
    // goes on up, and the click follows it. Was a flaky failure: the click kept the place that the bar had left, "the
    // pointer is on the page at 638.9,739.0 didn't hold", in a gate's run on 2026-12-14: tests/e2e/helpers/press.ts.)
    const onCard = page.evaluate(
      () => new Promise((done) => document.querySelector("#alerts")!.addEventListener("mousemove", () => done(true), { once: true }))
    );
    await expect.poll(() => paper<boolean>(`r.querySelector(".dock").getAnimations().some((a) => a.playState == "paused")`)).toBe(true);
    const pages = click('.erga-choice[data-id="pages"]');
    await onCard;
    await paper(`(window.__bar.go = true)`);
    await pages;
    await pressOn(page, '#alerts .alert:nth-child(2) [data-action="show"]');
    await expect.poll(() => paper<string>(`r.querySelector(".panes").dataset.mode`)).toBe("line");
    await expect.poll(message).toBe(`File not found. "gone.svg" is not in the paper's folder.`);
    expect(await paper<string>(`r.querySelector(".blk.at").dataset.i`)).toBe("18");
    const under = async () => {
      const [words, dock] = [await onScreen(".strip .err"), await onScreen(".dock")];
      const top = await page.evaluate(() => document.querySelector("#alerts .alerts-card")!.getBoundingClientRect().top);
      return [words.y + words.height <= dock.y, dock.y + dock.height <= top];
    };
    await expect.poll(under).toEqual([true, true]);
    // The file comes, an agent's, after the paper asked for it: the paper has the picture at once, and neither the
    // card nor the block says any longer that it is missing.
    const picture = `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"><rect width="20" height="10"/></svg>`;
    expect((await runTool(s.root, "write", { document: id, path: "gone.svg", content: picture })).ok).toBe(true);
    await expect
      .poll(async () => [(await card()).map((c) => c[1]), await message()])
      .toEqual([["Editor · main.typ, line 1.", expect.stringContaining("line 38. Put")], null]);
    expect(await paper<string>(`r.querySelector(".master svg").textContent`)).not.toContain("Missing");
    // The card closed, the person types another error in the block: the block says it after a pause, and no card
    // comes up over the typing. Out of the block, the card has it, and says that the page is the older one.
    await pressOn(page, "#alerts .alerts-close");
    // (First, an "@" after the figure's label: the paper's labels come under the caret. Escape closes the list and
    // not the block's source, the next letter has the list again, and Enter takes the one in it.)
    const names = () => paper<string[]>(`[...r.querySelectorAll(".refs:not([hidden]) li")].map((l) => l.textContent)`);
    await page.keyboard.press("ControlOrMeta+ArrowDown");
    await page.keyboard.type(" @");
    await expect.poll(names).toEqual(["lost"]);
    await page.keyboard.press("Escape");
    expect([await names(), await paper<boolean>(`!!r.querySelector(".strip .ta")`)]).toEqual([[], true]);
    await page.keyboard.type("l");
    await expect.poll(names).toEqual(["lost"]);
    await page.keyboard.press("Enter");
    expect(await paper<string>(`r.querySelector(".strip .ta").value`)).toMatch(/<lost> @lost$/);
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("#foo");
    await expect.poll(message).toBe("Unknown variable: foo.");
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true)))));
    expect(await card()).toEqual([]);
    await page.keyboard.press("Escape");
    await expect
      .poll(card)
      .toEqual([["Unknown variable: foo", "Editor · main.typ, line 36. The page shows the last version that worked."]]);
    // "Fix with agent" takes the alert off the card, to the agent (whose panel opens: ⌘J closes it). The agent's
    // work leaves the error as it was, in its line: the card has it again. (An agent reads first: its file changes
    // the text that it saw, and a person's keys since then stay.)
    await pressOn(page, '#alerts .alert [data-action="fix"]');
    await expect.poll(card).toEqual([]);
    await page.keyboard.press("ControlOrMeta+j");
    expect((await runTool(s.root, "read", { document: id, path: "main.typ" })).ok).toBe(true);
    const left = broken.replace(/#figure.*/, "#foo").replace("Odd", "Even");
    expect((await runTool(s.root, "write", { document: id, path: "main.typ", content: left })).ok).toBe(true);
    await expect
      .poll(card)
      .toEqual([["Unknown variable: foo", "Editor · main.typ, line 36. The page shows the last version that worked."]]);
    // The agent's fix: the card goes, and the marks.
    expect((await runTool(s.root, "read", { document: id, path: "main.typ" })).ok).toBe(true);
    expect((await runTool(s.root, "write", { document: id, path: "main.typ", content: short })).ok).toBe(true);
    await expect.poll(async () => [await card(), await marks()]).toEqual([[], []]);
    // (The paper is the new one again, with its two starts. "Start blank": no text, and the caret in the paper.)
    await click(".news.say .act", 0);
    await expect.poll(() => paper<string | null>(`r.activeElement?.value ?? null`)).toBe("");
    expect([await news(), await paper<number>(`r.querySelectorAll(".blk").length`)]).toEqual(["", 1]);
    // (The errors that the page said on purpose, and the file that is not there, are not the test's.)
    const meant = tab.errors.filter((e) => /main\.typ:\d+: |Failed to load resource/.test(e));
    tab.errors.splice(0, tab.errors.length, ...tab.errors.filter((e) => !meant.includes(e)));
    await page.evaluate(() => {
      const w = window as unknown as { __send: WebSocket["send"] };
      WebSocket.prototype.send = w.__send;
    });
  });
});
