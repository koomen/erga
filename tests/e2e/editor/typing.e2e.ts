// Typing on a page: text, Enter, Backspace, Tab and undo, as a writer does them. The page, the source and the file on
// disk agree, no key is lost, and undo gives the text back. Five journeys, each on one page: a page of every kind of
// content (tests/e2e/fixtures/page), a page of plain blocks (editing), two pages of blocks to join (join, join-cases), and
// a deck, whose own keys work after Escape.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Request } from "playwright-core";
import { agentClosed, expect, goto, journey, servers, test, until } from "../helpers/fixtures";
import { cost, socketBytes } from "../helpers/cost";
import { DISK_MS, editor, F, openEditor, type Editor } from "../helpers/editor";
import { newToken } from "../helpers/new-token";
import { idOf, runTool, textOf } from "../helpers/tools";
import { keysOf, looksAsItsFile, pressKeys } from "./keys-helpers";
import { backspaceAt, burst, editable, html, joins, list, moves, textNow, weight } from "./typing-helpers";

const s = await servers.main();

test("the homepage and the documents list answer", async () => {
  for (const path of ["/", "/documents"]) expect((await fetch(`${s.root}${path}`)).status, path).toBe(200);
});

journey("typing on a page", () => {
  let ed: Editor;

  test("a page opens with the caret in its first text: typing at once edits it, and undo takes it back", async ({ tab }) => {
    ed = await openEditor(tab, s, "page");
    const original = await ed.source();
    await ed.type("x");
    await expect.poll(() => ed.source()).toContain("<h1>xLaunch notes</h1>");
    await ed.press("ControlOrMeta+z");
    await expect.poll(() => ed.source()).toBe(original);
    expect(await ed.textOf("h1")).toBe("Launch notes");
  });

  test("typed text shows on the page, in the source and in the file; the arrows cross into the next block and back", async () => {
    await ed.clickEnd("h1");
    await ed.type(" v2");
    await expect.poll(() => ed.textOf("h1")).toBe("Launch notes v2");
    await ed.press("ArrowRight");
    await expect.poll(() => ed.caretIn("p.lede")).toBe(true);
    await ed.press("ArrowUp");
    await expect.poll(() => ed.caretIn("h1")).toBe(true);
    expect(await ed.source()).toContain("<h1>Launch notes v2</h1>");
    await expect.poll(() => ed.disk()).toContain("<h1>Launch notes v2</h1>");
  });

  // Exact counts (tests/e2e/helpers/cost.ts); the bytes at most: an update names two peers by random ids.
  test("a key in a paragraph styles 11 elements again and lays out 6, and sends the room 29 bytes at most", async () => {
    await ed.clickEnd("p.lede");
    await ed.idle();
    const n = (await ed.textOf("p.lede")).length;
    const socket = await socketBytes(ed.page);
    const drawn = `document.querySelector("p.lede").textContent.length == ${n + 1}`;
    expect(await cost("a key in a paragraph", await ed.pageFrame(), () => ed.type("!"), drawn)).toEqual({ styled: 11, laidOut: 6 });
    await expect.poll(() => ed.source()).toContain("<code>code</code>.!</p>");
    await ed.idle();
    expect(socket.sent(), "bytes sent to the room").toBeLessThanOrEqual(29);
    await ed.clickEnd("h1");
  });

  // Backspace in the empty block did nothing: the editor looked for text before the caret, and found none.
  test("Enter after the heading makes an empty block; Backspace takes it away, and the caret goes to the heading's end", async () => {
    const before = await textNow(ed);
    await ed.press("End");
    await ed.press("Enter");
    await expect.poll(() => ed.source()).not.toBe(before);
    await ed.press("Backspace");
    await expect.poll(() => ed.source()).toBe(before);
    expect((await ed.selection()).head).toBe(before.indexOf("Launch notes v2", before.indexOf("<body>")) + "Launch notes v2".length);
    expect(await ed.caretIn("h1")).toBe(true);
    await ed.type("!");
    await expect.poll(() => ed.source()).toContain("<h1>Launch notes v2!</h1>");
  });

  // Keys typed right after Enter were lost while the page drew the new paragraph.
  test("Enter, then typing at once fills the new paragraph, with no <br> on the page or on disk; undo gives back the <br>, redo the text", async () => {
    await ed.clickEnd("blockquote p");
    await burst(ed, "Enter", "hello");
    await expect.poll(() => ed.source()).toMatch(/<p>Typing never waits\.<\/p>\s*<p>hello<\/p>/);
    expect(await html(ed, "blockquote p:nth-of-type(2)")).toBe("hello");
    await expect.poll(() => ed.disk()).toMatch(/<p>hello<\/p>/);
    await ed.press("ControlOrMeta+z");
    await expect.poll(() => ed.source()).toMatch(/<p>Typing never waits\.<\/p>\s*<p><br><\/p>/);
    await ed.press("ControlOrMeta+Shift+z");
    await expect.poll(() => ed.source()).toMatch(/<p>hello<\/p>/);
  });

  test("composing (IME) into a new paragraph leaves no <br>, and the page shows the text once", async () => {
    await ed.idle();
    await ed.clickEnd("p.lede");
    await ed.press("Enter");
    await ed.compose(["か", "かな"], "仮名");
    await expect.poll(() => ed.source()).toMatch(/<\/p>\s*<p class="lede">仮名<\/p>/);
    expect(await ed.frame<string>(`${F}.getSelection().focusNode.parentElement.closest("[data-erga-text]").innerHTML`)).toBe("仮名");
  });

  // A browser DOM drift (macOS inline predictive text / autocorrect) used to make verify() silently lock the paragraph.
  test("a browser DOM text drift in an editable paragraph recovers in place instead of locking it", async () => {
    await ed.frame(
      `(() => { const p = ${F}.querySelectorAll("p.lede")[1]; p.firstChild.nodeValue += " ghost"; ${F}.getSelection().collapse(p.firstChild, p.firstChild.nodeValue.length); return true; })()`
    );
    await ed.type("!");
    await expect.poll(() => ed.source()).toMatch(/<\/p>\s*<p class="lede">仮名!<\/p>/);
    expect(
      await ed.frame<boolean>(
        `(() => { const p = ${F}.querySelectorAll("p.lede")[1]; return !p.classList.contains("erga-locked") && p.textContent == "仮名!" && p.contains(${F}.getSelection().focusNode); })()`
      )
    ).toBe(true);
  });

  // The X typed right after Tab was lost, or went in the wrong place, while the page drew the nested list.
  test("Tab nests a list item, and typing at once goes at the start of its text", async () => {
    // Three items in a row first, from the page's two.
    await ed.clickEnd("li:last-child");
    await ed.press("Enter");
    await ed.type("Fewer bugs");
    await expect.poll(() => list(ed)).toBe("<ul><li>Faster builds</li><li>A <strong>new</strong> editor</li><li>Fewer bugs</li></ul>");
    await ed.idle();
    await ed.clickEnd("li:nth-child(2)");
    await ed.press("Home");
    await burst(ed, "Tab", "X");
    await expect.poll(() => ed.source()).toMatch(/<ul>\s*<li>Faster builds\s*<ul>\s*<li>XA <strong>new<\/strong> editor<\/li>/);
  });

  test("the next item joins the nested list; Tab again makes three levels, on the page too; undo and redo", async () => {
    const two = "<ul><li>Faster builds<ul><li>XA <strong>new</strong> editor</li><li>Fewer bugs</li></ul></li></ul>";
    // An indent renders the page afresh: a click waits for the new page (ed.idle), keys don't need to.
    await ed.idle();
    await ed.clickEnd("li:nth-child(2)");
    await ed.press("Home");
    await ed.press("Tab");
    await expect.poll(() => list(ed)).toBe(two);
    await ed.idle();
    await ed.clickEnd("li li:last-child");
    await ed.press("Home");
    await ed.press("Tab");
    await expect
      .poll(() => list(ed))
      .toBe("<ul><li>Faster builds<ul><li>XA <strong>new</strong> editor<ul><li>Fewer bugs</li></ul></li></ul></li></ul>");
    await expect.poll(async () => (await ed.count("li li li")) == 1 && (await editable(ed))).toBe(true);
    await ed.press("ControlOrMeta+z");
    await expect.poll(() => list(ed)).toBe(two);
    await ed.press("ControlOrMeta+Shift+z");
    await expect.poll(async () => (await ed.count("li li li")) == 1 && (await editable(ed))).toBe(true);
  });

  test("Watch Mode sends each settled paragraph straight to the agent and keeps the chat draft", async ({ tab }) => {
    const { page } = tab;
    await ed.clickEnd("h2");
    await ed.type("?");
    await ed.press("Enter");
    await ed.openAgent();
    await page.keyboard.insertText("draft");
    const turns: { text: string; context: string }[] = [];
    const checks: string[] = [];
    page.on("request", (r) => {
      if (r.method() != "POST") return;
      const path = new URL(r.url()).pathname;
      if (path == "/api/agent/watch") checks.push(path);
      if (path == "/api/agent") turns.push(r.postDataJSON());
    });
    const watch = page.getByRole("button", { name: "Watch Mode", exact: true });
    // Even a capture listener in the document must never see the shell's private port.
    await ed.frame(`(() => {
      window.__leaked = false;
      window.addEventListener("message", e => {
        if (e.source === parent && e.data?.type === "erga-watch" && e.ports.length) window.__leaked = true;
      }, true);
    })()`);
    await watch.click();
    expect(await watch.getAttribute("aria-pressed")).toBe("true");
    expect(await watch.getAttribute("title")).toBe("Watch Mode");
    // Keep real keys and timer cancellation. Shorten only the shell's 900 ms Watch Mode pause for this step.
    const originalTimer = await page.evaluateHandle(() => {
      const real = window.setTimeout;
      window.setTimeout = ((fn: TimerHandler, ms?: number, ...args: unknown[]) =>
        real(fn, ms == 900 ? 200 : ms, ...args)) as typeof setTimeout;
      return real;
    });
    // A script in the document tries to supply words, then to replace the shell's Watch Mode port.
    // Use a separate paragraph so the next real key cannot cancel a check for the synthetic event.
    await ed.clickEnd("blockquote p");
    await ed.frame(`(() => {
      document.body.dispatchEvent(new InputEvent("beforeinput", {bubbles:true, cancelable:true, inputType:"insertText", data:"Please send this."}));
      const channel = new MessageChannel();
      channel.port1.onmessage = () => { window.__leaked = true; };
      window.postMessage({type:"erga-watch"}, "*", [channel.port2]);
    })()`);
    await ed.clickEnd("h2");
    await ed.press("ArrowRight");
    await ed.type("The launch date.");
    await ed.frame(`document.body.dispatchEvent(new KeyboardEvent("keydown", {bubbles:true, metaKey:true, key:"z"}))`);
    expect(turns).toEqual([]);
    await ed.clickEnd("h1");
    await ed.type(" update");
    await expect.poll(() => turns.length).toBe(2);
    await originalTimer.evaluate((real) => {
      window.setTimeout = real;
    });
    await expect.poll(() => page.locator(".msg-user:not(.pending) .msg-watch").allTextContents()).toEqual(["Watch Mode", "Watch Mode"]);
    expect(await ed.frame<boolean>("window.__leaked")).toBe(false);
    expect(checks).toEqual([]);
    expect(turns.map((t) => t.text)).toEqual(["The launch date.", " update"]);
    expect(turns[0]!.context).toContain("What changed?");
    expect(turns[0]!.context).toContain("Faster builds");
    for (const t of turns) expect(t.context).toContain("give no reply");
    expect(await page.locator("#agent-input").inputValue()).toBe("draft");
    await watch.click();
    expect(await watch.getAttribute("aria-pressed")).toBe("false");
    await ed.clickEnd("h1");
  });

  // The last step: the button's script changes text of the page that is in the source, so the page no longer shows
  // its HTML, and the editor's check says so at the next edit.
  test("a widget's button works inside the editor", async () => {
    await ed.idle();
    const r = await ed.rectOf("#bump");
    await ed.click(r.x, r.y);
    await expect.poll(() => ed.textOf("#count")).toBe("1");
  });
});

const FIRST =
  "First paragraph with some words in it that wrap across more than one line when the page is narrow enough to do so, which it should be at this length of text.";
/** The editing fixture as the page shows it, the caret nowhere. */
const PAGE = `# Title here

${FIRST}

## Section

• Apple
• Banana

A quote line.

code line one code line two

Last paragraph.`;

journey("everyday editing in a page of plain blocks", () => {
  let ed: Editor;
  /** What the page shows now, with no caret: each step changes it, and puts the caret in. */
  let now = PAGE;

  // Clicking below the last element creates a new paragraph at the end, or reuses an existing empty paragraph there.
  test("a click below the last block appends a paragraph, or places the caret in a trailing empty paragraph", async ({ tab }) => {
    ed = await openEditor(tab, s, "editing");
    await ed.clickEnd("h1");
    await ed.idle();
    const last = await ed.rectOf("#last", 0.3);
    await ed.click(last.x, last.y + 200);
    await ed.shows(`${now}\n\n|`);
    expect(await ed.source()).toContain(`<p id="last">Last paragraph.</p>\n  <p><br></p>`);
    // Clicking below again when the end is already an empty paragraph reuses it instead of adding another.
    await ed.clickEnd("h1");
    await ed.click(last.x, last.y + 200);
    await ed.shows(`${now}\n\n|`);
    expect(await ed.count("#last ~ p")).toBe(1);
    await ed.press("X");
    await ed.shows(`${now}\n\nX|`);
    // Undo takes back the typed text, then the appended paragraph.
    await ed.press("ControlOrMeta+z");
    await ed.shows(`${now}\n\n|`);
    await ed.press("ControlOrMeta+z");
    await expect.poll(() => ed.count("#last ~ p")).toBe(0);
  });

  // The click put no caret, or put it in another block.
  test("a click in the margin puts the caret at the start or end of the line beside it", async () => {
    const left = await ed.rectOf("h2", 0);
    await ed.click(left.x - 10, left.y);
    await ed.press("X");
    const right = await ed.rectOf("#last", 1);
    await ed.click(right.x + 100, right.y);
    await ed.press("Y");
    now = now.replace("## Section", "## XSection");
    await ed.shows(now.replace("Last paragraph.", "Last paragraph.Y|"));
    now = now.replace("Last paragraph.", "Last paragraph.Y");
  });

  // Cmd+B with no selection only said "Select some text to style first."
  test("Cmd+B with no selection makes the text typed next bold, and Cmd+B again ends it", async () => {
    await ed.type(" ");
    await ed.press("ControlOrMeta+b");
    await ed.type("bold");
    await ed.press("ControlOrMeta+b");
    await ed.type(" plain");
    await ed.shows(now.replace("Last paragraph.Y", "Last paragraph.Y bold plain|"));
    now = now.replace("Last paragraph.Y", "Last paragraph.Y bold plain");
    expect(await weight(ed, "#last", "bold")).toBeGreaterThanOrEqual(600);
    expect(await weight(ed, "#last", "plain")).toBeLessThan(600);
    expect(await ed.source()).toContain(`<p id="last">Last paragraph.Y <strong>bold</strong> plain</p>`);
  });

  // Pete's decision: the first Backspace makes the heading a paragraph, as Notion and Typora do (it joined at once).
  test("Backspace at the start of a heading makes it a paragraph; the next joins it to the block above", async () => {
    await ed.clickEnd("h2");
    await ed.press("Home");
    await ed.press("Backspace");
    await ed.shows(now.replace("## XSection", "|XSection"));
    expect(await ed.source()).toContain("<p>XSection</p>");
    await ed.press("Backspace");
    await ed.shows(now.replace(`${FIRST}\n\n## XSection`, `${FIRST}|XSection`));
    now = now.replace(`${FIRST}\n\n## XSection`, `${FIRST}XSection`);
  });

  // Tab moved the focus to the next block, and the text typed next went there or was lost.
  test("Tab indents the paragraph of a quote, and a selection's blocks; the caret stays", async () => {
    await ed.idle();
    await ed.clickEnd("#q");
    await ed.press("Tab");
    await ed.type("x");
    await ed.shows(now.replace("A quote line.", "A quote line.x|"));
    now = now.replace("A quote line.", "A quote line.x");
    await expect.poll(() => ed.source()).toContain(`<p id="q" style="margin-left: 40px">A quote line.x</p>`);
    await ed.press("ControlOrMeta+a");
    await ed.press("ControlOrMeta+a");
    await ed.press("Tab");
    await expect.poll(() => ed.source()).toContain(`<h1 style="margin-left: 40px">Title here</h1>`);
    expect(await ed.source()).toContain(`<p id="q" style="margin-left: 80px">`);
    expect(await ed.source()).toContain("<li>Apple</li>");
  });

  // Text that comes as input with no key (an IME, the emoji picker, dictation) over a selection was dropped.
  test("composed text over a selection across blocks replaces it", async () => {
    // (The Tab of the step before has drawn the page: a drag on a page that is being drawn is lost.)
    await ed.idle();
    const a = await ed.charAt("#first", 3),
      b = await ed.charAt("#q", 3);
    await ed.drag(a.x, a.y, b.x, b.y);
    await ed.compose(["n", "に"], "日");
    await ed.shows(`
      # Title here

      Fir日|uote line.x

      code line one code line two

      Last paragraph.Y bold plain
    `);
  });

  // With one more element in the page's body (as browser extensions add), the page loaded again, and the keys typed
  // meanwhile were lost.
  test("with an extension's element in the page, typing after Cmd+A twice and Backspace keeps every letter", async () => {
    await ed.frame(`(${F}.body.appendChild(${F}.createElement("div")), true)`);
    await ed.clickEnd("#last");
    await ed.idle();
    await ed.press("ControlOrMeta+a");
    await ed.press("ControlOrMeta+a");
    await ed.press("Backspace");
    for (const k of "fresh") await ed.press(k);
    await ed.shows(`# fresh|`);
  });

  // Pete's keys. The Backspace took the last line away with the letter: the caret showed on the empty line above,
  // and the next letter went there.
  test("Backspace of the one letter on a last line after a line break leaves that line, and the caret on it", async () => {
    await ed.press("Enter");
    await ed.type("The way we work.");
    await ed.press("Shift+Enter");
    await ed.press("Shift+Enter");
    await ed.type("s");
    await ed.press("Backspace");
    await ed.shows(`
      # fresh

      The way we work.

      |
    `);
    await ed.type("X");
    await ed.shows(`
      # fresh

      The way we work.

      X|
    `);
  });

  // An agent's write of files goes by the text that the agent has seen: what a person typed since stays. That it does
  // is one of the write's arguments, and the Worker hands the write on two times (worker/platform.ts,
  // worker/objects/document.ts): with the argument dropped at either, the file took the place of the text. No test
  // ran the real two (the live check agent-writes did, on a deployed server).
  test("an agent writes files from what it read: a word that a person typed since stays, one time", async () => {
    const { token } = await newToken(s.root, { label: "An agent", scope: "documents" });
    const id = await idOf(ed.address);
    const read = textOf((await runTool(s.root, "read", { document: id, path: "index.html" }, { token })).result);
    expect(read).toContain("</body>");
    const title = await ed.textOf("h1");
    await ed.clickEnd("h1");
    await ed.type(" typed");
    await expect.poll(() => ed.disk(), { timeout: DISK_MS }).toContain(`${title} typed</h1>`);
    const files = { "index.html": read.replace("</body>", "<p>Agent, A.</p>\n</body>") };
    expect((await runTool(s.root, "write", { document: id, files }, { token })).error).toBeUndefined();
    await expect.poll(() => ed.disk(), { timeout: DISK_MS }).toContain("<p>Agent, A.</p>");
    expect(ed.disk().split(" typed").length - 1, ed.disk()).toBe(1);
    expect(await ed.textOf("h1")).toBe(`${title} typed`);
  });

  // Was a bug (the re-render oracle, 2026-12-11): text that comes with no key (the Mac's dictation, a phone's voice
  // keyboard, a paste from the menu) was not the person's activity. A release reloaded the tab at once, mid-sentence, and
  // the words dictated as it went never reached the file. Now a release the page's code can work with waits until the
  // person is away (client/live/release-state.ts); one it can't work with waits for the quiet moment, and the page that
  // comes says why it loaded again.
  test("dictated text as a release lands: the shown tab stays; a release its code can't work with loads it again once the person stops, and every word reaches the file", async () => {
    const page = ed.page;
    await ed.clickEnd("h1");
    const title = await ed.textOf("h1");
    // The release: the editor's script under a new name, until the tab loads again; `wire` says whether the page's code
    // can still talk to the server.
    let reloadedAt = 0,
      wire = 0;
    const reloaded = (r: Request) => {
      if (r.isNavigationRequest() && r.frame() == page.mainFrame()) reloadedAt ||= Date.now();
    };
    page.on("request", reloaded);
    await page.context().route(/\/api\/release$/, async (route) => {
      if (reloadedAt) return route.continue();
      const r = await route.fetch();
      const body = (await r.json()) as { files: Record<string, string>; version: string; wire: number };
      const files = { ...body.files, "frame.js": "/_erga/frame-said.js" };
      await route.fulfill({ response: r, json: { ...body, version: `${body.version}-said`, files, wire: body.wire + wire } });
    });
    const release = async () => {
      const heard = page.waitForEvent("console", { predicate: (m) => /a new release/.test(m.text()), timeout: 10_000 });
      await page.evaluate(`ergaLive.check("every minute")`);
      await heard;
    };
    try {
      // (A tab that loaded again for a release a moment ago waits before the next time: this one never did.)
      await page.evaluate(`sessionStorage.removeItem("erga:live:reloads")`);
      await release();
      // Dictation: a word at a time, with no key.
      let said = "";
      for (let i = 0, end = Date.now() + 1500; Date.now() < end; i++, await new Promise((r) => setTimeout(r, 150))) {
        await page.keyboard.insertText(` w${i}`).catch(() => {});
        said += ` w${i}`;
      }
      // The person is here, the tab is shown: past the quiet moment (2.5 s after the last word), it stays.
      await expect.poll(() => ed.textOf("h1")).toContain(said.trim());
      for (const end = Date.now() + 3000; Date.now() < end; await new Promise((r) => setTimeout(r, 100)))
        expect(reloadedAt, "a shown tab does not load again for a release its code can work with").toBe(0);
      // The server's code can no longer talk to the page's: it loads again at once, the person being quiet.
      wire = 1;
      await release();
      await expect.poll(() => reloadedAt, { timeout: 15_000 }).toBeGreaterThan(0);
      await ed.loaded();
      await expect
        .poll(
          () =>
            page
              .locator(".erga-live-note")
              .textContent({ timeout: 100 })
              .catch(() => ""),
          {
            message: "the page says why it loaded again",
            interval: 50,
          }
        )
        .toBe("Erga was updated");
      await expect.poll(() => ed.disk(), { timeout: DISK_MS }).toContain(`${title}${said}</h1>`);
    } finally {
      page.off("request", reloaded);
    }
  });
});

journey("Backspace joins a block to the one before", () => {
  let ed: Editor;

  test("a paragraph into a paragraph: it joins, the page shows it, the caret is at the join, and one undo brings back both", async ({
    tab,
  }) => {
    ed = await openEditor(tab, s, "join");
    const original = await ed.source();
    const joined = `<p id="alpha">Press Backspace at the <em>start</em>|of a paragraph to join it.</p>\n    <h2`;
    const plain = joined.replace("|", "");
    await backspaceAt(ed, "#beta");
    const src = await ed.source();
    expect(src).toContain(plain);
    expect(src).not.toContain(`id="beta"`);
    await expect
      .poll(
        async () =>
          (await ed.count("#beta")) == 0 && (await ed.textOf("#alpha")) == "Press Backspace at the startof a paragraph to join it."
      )
      .toBe(true);
    expect((await ed.selection()).head).toBe(src.indexOf(plain) + joined.indexOf("|"));
    expect(await ed.caretIn("#alpha")).toBe(true);
    await ed.press("ControlOrMeta+z");
    await expect.poll(async () => (await ed.source()) == original && (await ed.count("#beta")) == 1).toBe(true);
  });

  // The keys sent right after the join were lost while the page drew it.
  test("a join that empties a list, then Backspace and typing at once: no key is lost", async () => {
    await ed.idle();
    await ed.clickEnd("#two");
    await ed.press("Home");
    await ed.press("Backspace");
    await ed.press("Home");
    // (The first Backspace takes the bullet off.)
    await ed.press("Backspace");
    await burst(ed, "Backspace", "+");
    await expect.poll(() => ed.source()).toContain(`<p id="gamma">keeps its own type.+Item oneItem two</p>`);
  });

  // The Editor oracle's central law in a browser (keys-helpers.ts): after the journey's keys and a seed's more, a
  // second tab makes the page anew of the file, and the two are the same in elements, boxes and pixels.
  test("after all these keys, and 14 more of a seed, the page is the page that its file renders: elements, boxes, pixels", async () => {
    await pressKeys(ed, keysOf(1, 14));
    await looksAsItsFile(ed, "joins-journey");
  });
});

journey("joins of blocks of every kind", () => {
  let ed: Editor;

  test("Backspace: a block that starts in nested inline elements joins, the caret at the join, and one undo splits it again", async ({
    tab,
  }) => {
    ed = await openEditor(tab, s, "join-cases");
    await joins(ed, "Before a span", "Deep at the start", "Backspace");
  });

  test("Tab adds a final row, Shift-Tab goes back, Escape skips the rest of the table without adding a row", async () => {
    const original = await textNow(ed);
    await ed.clickEnd("#table-a");
    await ed.press("Tab");
    expect(await ed.count("table tr")).toBe(2);
    await ed.press("Shift+Tab");
    expect(await ed.caretIn("#table-a")).toBe(true);
    await burst(ed, "Escape", "X");
    expect(await ed.textOf("#table-b")).toBe("XAfter the table");
    expect(await ed.count("table tr")).toBe(2);
    await ed.press("ControlOrMeta+z");
    await ed.press("ControlOrMeta+z");
    await expect.poll(() => textNow(ed)).toBe(original);
    await ed.clickEnd("#table-a");
    await ed.press("Escape");
    expect(await ed.caretIn("#table-b")).toBe(true);
    expect(await textNow(ed)).toBe(original);
  });

  test("with a widget between: Backspace puts the caret at the end of the block before, and Delete at the start of the next", async () => {
    await moves(ed, "Before a widget", "After the widget");
  });

  test("Delete: a paragraph after a div joins, the caret at the join, and one undo splits it again", async () => {
    await joins(ed, "A div", "then a paragraph", "Delete");
  });
});

journey("Escape on a deck", () => {
  let ed: Editor;

  test("Escape with the Share card open closes the card, and the caret stays in the text", async ({ tab }) => {
    ed = await openEditor(tab, s, "deck");
    await ed.clickEnd("h1");
    await ed.eval(`document.getElementById("btn-share").click()`);
    expect(await ed.eval<boolean>(`!document.getElementById("sharing").hidden`)).toBe(true);
    await ed.press("Escape");
    await expect.poll(() => ed.eval<boolean>(`document.getElementById("sharing").hidden`)).toBe(true);
    // The card's box had the focus: it goes back to the text, by message, a moment later.
    await expect.poll(() => ed.caretIn("[data-erga-text]")).toBe(true);
    await ed.press("ArrowLeft");
    await ed.type("!");
    await ed.shows(`
      # First slid!|e

      The arrows move between slides.
    `);
  });

  test("Escape leaves the text: the deck's arrows move between slides, the text stays as it was; a click on text edits again", async () => {
    const before = await textNow(ed);
    await ed.press("Escape");
    await expect.poll(() => ed.frame<boolean>(`!${F}.activeElement?.closest("[contenteditable]")`)).toBe(true);
    await ed.press("ArrowRight");
    await ed.press("ArrowRight");
    await ed.shows(`
      # Third slide

      The last one.
    `);
    // The focus stays in the page, not in the shell's controls.
    expect(await ed.eval<boolean>(`document.activeElement?.tagName == "IFRAME"`)).toBe(true);
    await ed.type("x");
    expect(await ed.source()).toBe(before);
    await ed.clickEnd(".current h1");
    await ed.type("!");
    await ed.shows(`
      # Third slide!|

      The last one.
    `);
    expect(await ed.source()).toContain("<h1>Third slide!</h1>");
  });
});

// Typing 50 keys into a 100 KB page and into the shell's agent pane (with a 2,000-item transcript loaded) and
// scrolling up through that transcript must stay responsive: kept-replica IDB writes and agent draft localStorage
// writes coalesce through shared/coalesce.ts, `base` stays out of `rooms`, the drawn caret does not mutate <html>'s
// class in a 60 fps loop, the docked desktop agent pane skips full-height backdrop blur, and #agent-log virtualizes.
test("typing 50 characters on a 100 KB page and typing/scrolling a 2,000-item agent transcript stay responsive", async ({ tab }) => {
  const dir = mkdtempSync(join(s.scratch, "large-typing-"));
  const block =
    "<section><h3>Section</h3><p>Paragraph with <b>bold</b>, <code>code</code>, and <em>emphasis</em> text for measuring typing latency on a large document.</p><ul><li><p>First item with notes on layout, scheduling, and storage.</p></li><li><p>Second item with inline <code>tokens</code> and wrapped prose.</p></li></ul></section>\n";
  const count = Math.ceil(105_000 / block.length);
  const file = join(dir, "index.html");
  writeFileSync(
    file,
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Large page</title></head><body><main><h1>Large page</h1><p id="target">Start: </p>${block.repeat(count)}</main></body></html>`
  );
  const note = "Reference notes and design details for a multi-file document.\n".repeat(100);
  for (let i = 0; i < 6; i++) {
    const sub = join(dir, "notes", `n${i}`);
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, "notes.md"), `# Note ${i}\n\n${note}`);
  }

  // Build a 2,000-item agent transcript (turns with thinking, tool calls, and Markdown replies) to exercise
  // composer typing and upward scrolling on long-running sessions.
  const longItems: unknown[] = [];
  let ts = Date.now() - 2 * 86_400_000;
  for (let turn = 0; longItems.length < 2000; turn++) {
    ts += 60_000;
    longItems.push({ kind: "user", text: `Turn ${turn}: check module ${turn % 20}.`, at: ts });
    if (longItems.length >= 2000) break;
    longItems.push({ kind: "thinking", text: `Checking turn ${turn}\nReady.`, at: (ts += 1000) });
    for (let k = 0; k < 3 && longItems.length < 1999; k++) {
      longItems.push({
        kind: "tool",
        id: `c-${turn}-${k}`,
        name: "read",
        path: `notes/n${k}.md`,
        status: "done",
        at: (ts += 500),
        end: ts + 200,
      });
    }
    if (longItems.length >= 2000) break;
    longItems.push({
      kind: "assistant",
      text: `### Turn ${turn}\n\n- Updated \`shared/coalesce.ts\`.\n- Checked **Event Timing** and \`#agent-log\` virtualization.`,
      at: (ts += 1000),
    });
  }
  const longLog = { items: longItems, busy: false, undoable: 0 };

  const address = await s.open(dir);
  const page = tab.page;
  let agentWs: { send(data: string): void } | null = null;
  await page.routeWebSocket("**/api/agent/events**", (ws) => {
    agentWs = ws;
  });
  await page.route("**/api/agent**", async (route) => {
    const url = new URL(route.request().url());
    if (route.request().method() == "GET" && url.pathname == "/api/agent") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          enabled: true,
          choice: "local:bench-agent",
          model: "Bench Agent",
          thread: "local:bench-agent:t1",
          models: [{ id: "local:bench-agent", label: "Bench Agent", group: "local", agent: "claude-code" }],
          log: longLog,
        }),
      });
      return;
    }
    if (route.request().method() == "GET" && url.pathname == "/api/agent/conversation") {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ log: longLog }) });
      return;
    }
    await route.continue();
  });

  await agentClosed(page);
  await goto(page, `${address}?edit`);
  const ed = editor(page, { address, dir, file });
  await ed.loaded();
  // Wait for the initial kept-replica room record to land in IndexedDB before measuring typing.
  const keptRoom = await until<{ hasBase: boolean } | null>(
    () =>
      ed.frame<{ hasBase: boolean } | null>(`(async () => {
        const dbs = await indexedDB.databases().catch(() => []);
        if (!dbs.some((d) => d.name == "erga-replicas")) return null;
        return await new Promise((resolve) => {
          const r = indexedDB.open("erga-replicas");
          r.onsuccess = () => {
            const db = r.result;
            if (!db.objectStoreNames.contains("rooms")) { db.close(); return resolve(null); }
            const q = db.transaction("rooms").objectStore("rooms").getAll();
            q.onsuccess = () => {
              const rows = q.result;
              db.close();
              resolve(rows.length ? { hasBase: "base" in rows[0] } : null);
            };
            q.onerror = () => { db.close(); resolve(null); };
          };
          r.onerror = () => resolve(null);
        });
      })()`),
    10_000,
    "the kept replica in IndexedDB"
  );
  expect(keptRoom?.hasBase, "rooms record keeps no inline base blob").toBe(false);

  await ed.clickEnd("#target");
  await ed.frame(`(() => {
    const m = (window.__typingPerf = { processing: [], loafScriptMs: 0, idbTx: 0, htmlClass: 0 });
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) if (e.name == "keydown") m.processing.push(e.processingEnd - e.processingStart);
    }).observe({ type: "event", durationThreshold: 16, buffered: false });
    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          for (const s of e.scripts || []) m.loafScriptMs += s.duration || 0;
        }
      }).observe({ type: "long-animation-frame", buffered: false });
    } catch {}
    const origTx = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (names, mode) {
      if (this.name == "erga-replicas" && mode == "readwrite") m.idbTx++;
      return origTx.apply(this, arguments);
    };
    new MutationObserver((rs) => {
      if (rs.some((r) => r.attributeName == "class")) m.htmlClass++;
    }).observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
  })()`);

  const sample = "The quick brown fox jumps over the lazy dog 12345.";
  expect(sample.length).toBe(50);
  await page.keyboard.type(sample);
  await expect.poll(() => ed.textOf("#target")).toBe(`Start: ${sample}`);
  await ed.frame(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
  const perf = await ed.frame<{ processing: number[]; loafScriptMs: number; idbTx: number; htmlClass: number }>(`window.__typingPerf`);
  const sorted = [...perf.processing].sort((a, b) => a - b);
  const p95 = sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]!) : 0;

  expect(perf.htmlClass, "caret does not mutate <html> class during typing").toBe(0);
  expect(perf.idbTx, "50 keystrokes coalesce into a few IndexedDB writes").toBeLessThanOrEqual(10);
  expect(p95, `editor p95 keydown handler time (${p95} ms) stays low`).toBeLessThanOrEqual(40);
  expect(Math.round(perf.loafScriptMs), `editor LoAF script time (${Math.round(perf.loafScriptMs)} ms) stays low`).toBeLessThanOrEqual(200);

  // Open the shell's agent pane with the 2,000-item transcript loaded and verify virtualization, typing, scrolling,
  // coalesced localStorage draft writes, and bounded sessionStorage snapshots.
  await page.click("#agent-fab");
  await expect.poll(() => page.evaluate(() => document.body.classList.contains("agent-open"))).toBe(true);
  await expect.poll(() => page.evaluate(() => document.querySelectorAll("#agent-log > *").length > 3)).toBe(true);

  const initialLogDom = await page.evaluate(() => {
    const log = document.getElementById("agent-log")!;
    return {
      children: log.children.length,
      totalNodes: log.querySelectorAll("*").length,
      backdrop: getComputedStyle(document.querySelector(".agent-glass")!).backdropFilter,
    };
  });
  expect(initialLogDom.backdrop, "docked desktop agent pane skips full-height backdrop-filter").toBe("none");
  expect(initialLogDom.children, "2,000-item transcript mounts only the viewport window").toBeLessThanOrEqual(80);
  expect(initialLogDom.totalNodes, "2,000-item transcript keeps live DOM nodes bounded").toBeLessThanOrEqual(800);

  await page.evaluate(() => {
    const w = window as unknown as {
      __shellTypingPerf?: { processing: number[]; loafScriptMs: number; draftWrites: number };
    };
    const m = (w.__shellTypingPerf = { processing: [] as number[], loafScriptMs: 0, draftWrites: 0 });
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (e.name == "keydown") {
          const ev = e as PerformanceEntry & { processingStart: number; processingEnd: number };
          m.processing.push(ev.processingEnd - ev.processingStart);
        }
      }
    }).observe({ type: "event", durationThreshold: 16, buffered: false } as PerformanceObserverInit);
    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          const scripts = (e as PerformanceEntry & { scripts?: { duration?: number }[] }).scripts ?? [];
          for (const s of scripts) m.loafScriptMs += s.duration || 0;
        }
      }).observe({ type: "long-animation-frame", buffered: false });
    } catch {}
    const origSet = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, v) {
      if (this === localStorage && String(k).includes("draft")) m.draftWrites++;
      return origSet.call(this, k, v);
    };
  });

  await page.click("#agent-input");
  await page.keyboard.type(sample);
  await expect.poll(() => page.inputValue("#agent-input")).toBe(sample);
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const shellPerf = await page.evaluate(
    () =>
      (
        window as unknown as {
          __shellTypingPerf: { processing: number[]; loafScriptMs: number; draftWrites: number };
        }
      ).__shellTypingPerf
  );
  const sSorted = [...shellPerf.processing].sort((a, b) => a - b);
  const sP95 = sSorted.length ? Math.round(sSorted[Math.min(sSorted.length - 1, Math.floor(sSorted.length * 0.95))]!) : 0;

  expect(shellPerf.draftWrites, "50 agent keystrokes coalesce into a few localStorage writes").toBeLessThanOrEqual(10);
  expect(sP95, `agent pane p95 keydown handler time (${sP95} ms) stays low`).toBeLessThanOrEqual(40);
  expect(
    Math.round(shellPerf.loafScriptMs),
    `agent pane LoAF script time (${Math.round(shellPerf.loafScriptMs)} ms) stays low`
  ).toBeLessThanOrEqual(200);

  // Blurring flushes the coalesced draft synchronously so nothing is lost on tab switch or reload.
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  const persistedDrafts = await page.evaluate(() =>
    Object.keys(localStorage)
      .filter((k) => k.includes("draft"))
      .map((k) => localStorage.getItem(k))
  );
  expect(persistedDrafts).toContain(sample);

  // Verify scrolling up from the very bottom while a reply streams in unpins within one frame (even for a tiny
  // 4 px trackpad delta inside BOTTOM_PX) and never gets overridden by streaming deltas or late layout.
  await expect.poll(() => !!agentWs).toBe(true);
  const pushAgent = (ev: Record<string, unknown>) => agentWs!.send(JSON.stringify({ type: "agent", thread: "local:bench-agent:t1", ev }));
  pushAgent({ t: "busy", busy: true });
  pushAgent({ t: "text", delta: "Streaming reply start.\n\nFirst line of live output." });
  await expect
    .poll(() => page.evaluate(() => document.getElementById("agent-log")!.textContent?.includes("First line of live output.") ?? false))
    .toBe(true);
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));

  // Wait for the panel glass to finish expanding over `#agent-log` before sending a pointer wheel at its center.
  await expect
    .poll(() =>
      page.evaluate(() => {
        const g = document.querySelector(".agent-glass")!.getBoundingClientRect();
        const l = document.getElementById("agent-log")!.getBoundingClientRect();
        return g.top <= l.top + 1 && g.bottom >= l.bottom - 1;
      })
    )
    .toBe(true);
  const logBox = (await page.locator("#agent-log").boundingBox())!;
  const beforeScrollUp = await page.evaluate(() => {
    const l = document.getElementById("agent-log")!;
    return { top: l.scrollTop, max: l.scrollHeight - l.clientHeight };
  });
  expect(beforeScrollUp.max - beforeScrollUp.top, "starts pinned at the very bottom").toBeLessThanOrEqual(4);

  // Move pointer over #agent-log and dispatch a small 4 px upward wheel scroll (inside the 8 px bottom zone)
  // while streaming new paragraphs: the view must move up on the very next frame and stay unpinned.
  await page.mouse.move(logBox.x + logBox.width / 2, logBox.y + logBox.height / 2);
  await page.mouse.wheel(0, -4);
  pushAgent({ t: "text", delta: "\n\nStreamed paragraph two that grows the log height." });
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
  const afterSmallUp = await page.evaluate(() => document.getElementById("agent-log")!.scrollTop);
  expect(afterSmallUp, "4 px upward wheel from bottom moves up within one frame without sticking").toBeLessThan(beforeScrollUp.top);

  // Stream several more paragraphs and trigger a late load event: scrollTop must stay put and Jump to latest shows.
  for (let k = 0; k < 4; k++) {
    pushAgent({ t: "text", delta: `\n\nStreamed chunk ${k}: extra lines expanding the reply below the viewport.` });
  }
  await page.evaluate(() => {
    const l = document.getElementById("agent-log")!;
    l.dispatchEvent(new Event("load", { bubbles: false }));
    return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  const afterStream = await page.evaluate(() => ({
    top: document.getElementById("agent-log")!.scrollTop,
    jumpHidden: document.getElementById("agent-jump")!.hidden,
  }));
  expect(Math.abs(afterStream.top - afterSmallUp), "streaming deltas and late layout do not pull unpinned view down").toBeLessThanOrEqual(
    2
  );
  expect(afterStream.jumpHidden, "Jump to latest shows once output streams below the unpinned view").toBe(false);
  pushAgent({ t: "busy", busy: false });

  // Scroll up across the 2,000-item transcript and verify load-independent invariants that our code controls:
  // bounded virtualized DOM on every step, zero snap-back scrollTop writes, low LoAF script time, and bounded pagehide snapshot.
  const scrollPerf = await page.evaluate(async () => {
    const log = document.getElementById("agent-log")!;
    const desc = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")!;
    let testSetting = false;
    let appScrollWrites = 0;
    let snapToBottom = 0;
    let loafScriptMs = 0;
    let maxChildren = log.children.length;
    let maxNodes = log.querySelectorAll("*").length;
    const obs = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        const scripts = (e as PerformanceEntry & { scripts?: { duration?: number }[] }).scripts ?? [];
        for (const s of scripts) loafScriptMs += s.duration || 0;
      }
    });
    try {
      obs.observe({ type: "long-animation-frame", buffered: false });
    } catch {}
    Object.defineProperty(log, "scrollTop", {
      configurable: true,
      get() {
        return desc.get!.call(this);
      },
      set(v: number) {
        if (!testSetting) {
          appScrollWrites++;
          if (v >= log.scrollHeight - log.clientHeight - 8) snapToBottom++;
        }
        desc.set!.call(this, v);
      },
    });
    const startTop = log.scrollTop;
    try {
      for (let i = 0; i < 6; i++) {
        log.dispatchEvent(new WheelEvent("wheel", { deltaY: -1200, bubbles: true }));
        testSetting = true;
        log.scrollTop = Math.max(0, log.scrollTop - 1200);
        testSetting = false;
        await new Promise<void>((r) => requestAnimationFrame(() => r()));
        maxChildren = Math.max(maxChildren, log.children.length);
        maxNodes = Math.max(maxNodes, log.querySelectorAll("*").length);
        if (log.scrollTop == 0) break;
      }
    } finally {
      delete (log as unknown as { scrollTop?: number }).scrollTop;
      obs.disconnect();
    }
    window.dispatchEvent(new Event("pagehide"));
    const snapshotBytes = (sessionStorage.getItem("erga:agent-panel") ?? "").length;
    return {
      movedPx: startTop - log.scrollTop,
      maxChildren,
      maxNodes,
      appScrollWrites,
      snapToBottom,
      loafScriptMs: Math.round(loafScriptMs),
      snapshotBytes,
    };
  });
  expect(scrollPerf.movedPx, "scrolling up moves through earlier turns").toBeGreaterThan(2000);
  expect(scrollPerf.maxChildren, "DOM stays virtualized on every scroll step").toBeLessThanOrEqual(80);
  expect(scrollPerf.maxNodes, "live DOM node count stays bounded while scrolling").toBeLessThanOrEqual(800);
  expect(scrollPerf.snapToBottom, "scrolling up never triggers a snap-back scrollTop write to the bottom").toBe(0);
  expect(scrollPerf.appScrollWrites, "scrolling up performs at most minimal anchor scrollTop writes").toBeLessThanOrEqual(12);
  expect(scrollPerf.loafScriptMs, `scroll LoAF script time (${scrollPerf.loafScriptMs} ms) stays low`).toBeLessThanOrEqual(150);
  expect(scrollPerf.snapshotBytes, "pagehide sessionStorage snapshot stays bounded").toBeLessThanOrEqual(100_000);

  // Scrolling back down to the bottom (via Jump to latest) re-pins and follows new streamed output.
  await page.click("#agent-jump");
  await expect.poll(() => page.evaluate(() => document.getElementById("agent-jump")!.hidden)).toBe(true);
  pushAgent({ t: "busy", busy: true });
  pushAgent({ t: "text", delta: "\n\nFinal line after re-pinning at the bottom." });
  await expect
    .poll(() =>
      page.evaluate(() => {
        const l = document.getElementById("agent-log")!;
        return (l.textContent?.includes("Final line after re-pinning") ?? false) && l.scrollHeight - l.scrollTop - l.clientHeight <= 8;
      })
    )
    .toBe(true);
  pushAgent({ t: "busy", busy: false });

  // Phone-sized pane (~499x510): ResizeObserver invalidates stale row heights on width change, and scrolling
  // all the way up from the bottom reaches Turn 0 cleanly at scrollTop 0 without getting stuck.
  const prevViewport = page.viewportSize();
  await page.setViewportSize({ width: 499, height: 510 });
  try {
    await expect.poll(() => page.evaluate(() => document.getElementById("agent-log")!.clientWidth)).toBeLessThanOrEqual(499);
    const phoneBox = (await page.locator("#agent-log").boundingBox())!;
    await page.mouse.move(phoneBox.x + phoneBox.width / 2, phoneBox.y + phoneBox.height / 2);
    await page.mouse.wheel(0, -300);
    const phoneTop = await page.evaluate(async () => {
      const log = document.getElementById("agent-log")!;
      let steps = 0;
      while (log.scrollTop > 0 && steps < 30) {
        const delta = Math.max(3000, Math.ceil(log.scrollTop / 3));
        log.dispatchEvent(new WheelEvent("wheel", { deltaY: -delta, bubbles: true }));
        log.scrollTop = Math.max(0, log.scrollTop - delta);
        await new Promise<void>((r) => requestAnimationFrame(() => r()));
        steps++;
      }
      await new Promise<void>((r) => requestAnimationFrame(() => r()));
      const first = log.querySelector<HTMLElement>(".msg-user");
      return {
        scrollTop: Math.round(log.scrollTop),
        firstText: first?.textContent ?? "",
        firstVisible: !!first && first.getBoundingClientRect().top >= log.getBoundingClientRect().top - 2,
        children: log.children.length,
        hasTopSpacer: !!log.querySelector(".msg-spacer[data-side='top']"),
      };
    });
    expect(phoneTop.scrollTop, "phone-sized long thread scrolls cleanly to scrollTop 0").toBe(0);
    expect(phoneTop.firstText, "Turn 0 is rendered at the top of the phone-sized thread").toContain("Turn 0: check module 0.");
    expect(phoneTop.firstVisible, "Turn 0 is visible inside the scroll viewport").toBe(true);
    expect(phoneTop.hasTopSpacer, "no top spacer remains at scrollTop 0").toBe(false);
    expect(phoneTop.children, "phone-sized pane keeps DOM virtualized").toBeLessThanOrEqual(80);
  } finally {
    if (prevViewport) await page.setViewportSize(prevViewport);
  }
});
