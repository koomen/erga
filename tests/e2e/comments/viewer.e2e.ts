// Comments from the viewer: a person who "Can view" gets none; a person who "Can comment" sees the threads, comments
// on a selection (with a picture dropped on its box), asks their agent with @agent, and can change no text.
//
// C4, budget 2.2 s (tests/e2e/budget.ts). The risk it covers: A viewer gets the comments; a commenter does not see
// them, cannot comment, or changes the text. A picture dropped on a comment's box is lost, or doesn't show in its card.
// (1.7 s before 2026-12-15: the picture's step, with its reload, took 0.47 s.)
import { agentClosed, expect, journey, servers, test, until } from "../helpers/fixtures";
import { editor, type Editor } from "../helpers/editor";
import { runTool } from "../helpers/tools";
import { dragAt, onDisk } from "../helpers/drops";
import { boxFocused, cards, conversation, selectText, signIn, threadsOf, unique } from "./comments";

const s = await servers.main();

const TEXT = "We go to Lisbon in May, before the crowds.";

journey("comments in the viewer", () => {
  let ed: Editor;
  let id = "";
  let address = "";
  /** The tab's requests for a key to the comments. */
  const keys: string[] = [];
  const ada = unique("ada");

  test("a viewer gets no comments: no button and no threads", async ({ tab }) => {
    const made = await runTool<{ id: string; address: string }>(s.root, "create_document", {
      title: unique("Trip "),
      files: { "index.html": `<!doctype html>\n<html>\n<body>\n<h1>Trip</h1>\n<p>${TEXT}</p>\n</body>\n</html>\n` },
    });
    expect(made.error).toBeUndefined();
    id = made.result!.id;
    address = s.root + made.result!.address;
    expect((await runTool(s.root, "share_document", { document: id, login: ada, role: "viewer" })).error).toBeUndefined();
    // The owner's own comment, on the heading.
    expect(
      (await runTool(s.root, "comment", { document: id, action: "add", page: "index.html", quote: "Trip", text: "A better title?" })).error
    ).toBeUndefined();
    const page = tab.page;
    tab.strict = true;
    // A page with comments asks for a key to them as it starts (client/viewer/comment.ts).
    page.on("request", (r) => void (r.url().includes("/api/key") && keys.push(r.url())));
    // (Someone signed in has their agent in the viewer: its pane stays closed here, so the comments have their room.)
    await agentClosed(page);
    await page.goto(`${address}?user=${ada}`);
    await page.locator("#frame").waitFor();
    const frame = (await until(
      async () => {
        const f = page.frames().find((x) => x != page.mainFrame());
        return f &&
          (await f
            .evaluate<boolean>("document.readyState == 'complete' && document.querySelector('h1')?.textContent == 'Trip'")
            .catch(() => false))
          ? f
          : null;
      },
      10_000,
      "the page shows Trip"
    ))!;
    expect(keys).toEqual([]);
    expect(await frame.evaluate<boolean>("!!document.querySelector('erga-comments') || !!window.ergaFrame")).toBe(false);
    expect(await page.locator(".erga-edit-button").count()).toBe(0);
  });

  test("a commenter sees the owner's comment, selects text, presses Comment, and sends a comment", async ({ tab }) => {
    const page = tab.page;
    expect((await runTool(s.root, "share_document", { document: id, login: ada, role: "commenter" })).error).toBeUndefined();
    const editorLogin = unique("maya");
    expect((await runTool(s.root, "whoami", {}, { user: editorLogin })).ok).toBe(true);
    expect((await runTool(s.root, "share_document", { document: id, login: editorLogin, role: "editor" })).ok).toBe(true);
    await page.reload();
    ed = editor(page, { address, dir: "", file: "" });
    await until(() => ed.frame<boolean>("!!window.ergaFrame?.page"), 10_000, "the comments are up");
    expect(keys).toEqual([]);
    // (The page shows each change in place from now on: the viewer's own reload stops.)
    await until(() => page.evaluate(() => document.body.classList.contains("erga-commenting")), 5000, "the viewer hears of the comments");
    // No pencil, and nothing on the page is editable.
    expect(await page.locator(".erga-edit-button").count()).toBe(0);
    expect(await ed.frame<boolean>("document.body.isContentEditable")).toBe(false);
    // The owner's thread shows its highlight; with no room for the rail beside the page's text, a click on the
    // highlight opens its card.
    await until(() => ed.frame<boolean>(`CSS.highlights.has("erga-comment")`), 5000, "the owner's highlight shows");
    expect(await cards(ed)).toEqual([]);
    const title = await ed.charAt("h1", 1);
    await ed.click(title.x, title.y);
    await expect.poll(() => cards(ed)).toEqual(["T tester now A better title?"]);
    // The card is over the next line; a click beside the heading closes it.
    const beside = await ed.rectOf("h1", 0.9);
    await ed.click(beside.x, beside.y);
    await expect.poll(() => cards(ed)).toEqual([]);
    // Hiding the anchored element hides the commenter's highlight live; showing brings it back.
    await ed.frame(`document.querySelector("h1").hidden = true`);
    await expect.poll(() => ed.frame<boolean>(`CSS.highlights.has("erga-comment")`)).toBe(false);
    await ed.frame(`document.querySelector("h1").hidden = false`);
    await expect.poll(() => ed.frame<boolean>(`CSS.highlights.has("erga-comment")`)).toBe(true);

    // She selects "Lisbon in May" with the mouse.
    await selectText(ed, "p", TEXT.indexOf("Lisbon"), TEXT.indexOf(", before"));
    await expect.poll(() => ed.frame<string>("String(getSelection())")).toEqual("Lisbon in May");
    // The Comment button shows at the selection; a click opens the box, and Enter sends.
    await ed.clickIn("erga-comments", "#cbtn");
    await boxFocused(ed, "Comment");
    await page.keyboard.type("@");
    const choices = page.locator("erga-comment-box [role=option]");
    await expect.poll(() => choices.allTextContents()).toEqual(["@agentAgent", "@testerOwner", "@" + editorLogin + "Editor"]);
    await page.keyboard.type("ma");
    await expect.poll(() => choices.count()).toBe(1);
    await page.keyboard.press("Enter");
    await page.keyboard.type("June is cheaper?");
    await page.keyboard.press("Enter");
    await until(async () => (await cards(ed))?.some((c) => c.includes("June is cheaper?")), 5000, "her comment shows");
    expect(await ed.comments<string>('C.querySelector(".mention").innerText')).toBe("@" + editorLogin);
    // (The card shows before the server has the comment: the server's list is read until it has it.)
    await expect
      .poll(async () => (await threadsOf(s.root, id)).map((t) => [t.quote, t.comments[0].by, t.comments[0].text]).sort())
      .toEqual(
        [
          ["Lisbon in May", ada, `@[${editorLogin}] June is cheaper?`],
          ["Trip", "tester", "A better title?"],
        ].sort()
      );
  });

  test("a PNG dropped on a commenter's new comment goes with it: after a reload its card shows it, and a click opens it whole", async () => {
    const page = ed.page;
    await selectText(ed, "p", TEXT.indexOf("the crowds"), TEXT.length - 1);
    await ed.clickIn("erga-comments", "#cbtn");
    await boxFocused(ed, "Comment");
    // A real drag, from a file on this machine's disk, onto the box.
    const b = (await page.locator("erga-comment-box #box").boundingBox())!;
    const thumb = page.locator("erga-comment-box .pic img");
    // The addresses the window gives back (a picture that leaves the box): each one's bytes go from its memory.
    await page.evaluate(() => {
      const w = window as unknown as { revoked: string[] },
        give = URL.revokeObjectURL.bind(URL);
      w.revoked = [];
      URL.revokeObjectURL = (u) => (w.revoked.push(u), give(u));
    });
    const kept = (src: string) => page.evaluate((u) => !(window as unknown as { revoked: string[] }).revoked.includes(u), src);
    const drop = async () => {
      await (await dragAt(page, { x: b.x + b.width / 2, y: b.y + b.height / 2 }, [onDisk("dot.png")])).drop();
      await expect.poll(() => thumb.count()).toBe(1);
      return (await thumb.getAttribute("src"))!;
    };
    // Dropped, then taken out with ×: no picture, and its address is given back.
    const removed = await drop();
    expect(await kept(removed)).toBe(true);
    await page.locator("erga-comment-box .pic button").click();
    await expect.poll(() => thumb.count()).toBe(0);
    expect(await kept(removed)).toBe(false);
    const src = await drop();
    await page.keyboard.type("Like this?");
    await page.keyboard.press("Enter");
    await expect
      .poll(async () => (await threadsOf(s.root, id)).find((t) => t.quote == "the crowds")?.comments[0].images?.map((p) => p.type))
      .toEqual(["image/png"]);
    // Sent: the server has it, and the box's address for it goes.
    await expect.poll(() => kept(src)).toBe(false);
    await page.reload();
    // Both threads' highlights ("Trip", "the crowds"): a click before the threads come opens no card. (Under load, the
    // click went before them: the gate's runs of 2026-12-15.)
    await until(
      () =>
        ed.frame<boolean>(`[...(CSS.highlights.get("erga-comment") ?? []), ...(CSS.highlights.get("erga-comment-on") ?? [])].length >= 2`),
      10_000,
      "both threads' highlights show"
    );
    const at = await ed.charAt("p", TEXT.indexOf("the crowds") + 2);
    await ed.click(at.x, at.y);
    await until(
      () => ed.comments<boolean>(`[...C.querySelectorAll(".card.th .pic img")].some((i) => i.complete && i.naturalWidth == 200)`),
      5000,
      "the picture shows in its card"
    );
    expect((await cards(ed))!.join(" | ")).toContain("now Like this?");
    await ed.clickIn("erga-comments", ".pic");
    await until(() => ed.comments<boolean>(`C.querySelector("#whole img")?.naturalWidth == 200`), 5000, "the picture opens whole");
    await page.keyboard.press("Escape");
    await expect.poll(() => ed.comments<boolean>(`!!C.querySelector("#whole")`)).toBe(false);
  });

  test("no key that a commenter presses changes the text, and their browser keeps no replica of the room", async () => {
    const end = await ed.charAt("p", TEXT.indexOf(", before"));
    await ed.click(end.x + 4, end.y);
    await ed.page.keyboard.type("xyz");
    await ed.page.keyboard.press("Backspace");
    expect(await ed.textOf("p")).toBe(TEXT);
    expect(await (await fetch(`${s.root}/d/${id}/doc/index.html`)).text()).toContain(`<p>${TEXT}</p>`);
    // Nor does this browser keep their replica of the room: it lacks the files for editors only (page-runtime/room/frame.ts).
    expect(
      await ed.frame<number>(`(async () => {
      if (!(await indexedDB.databases()).some((d) => d.name == "erga-replicas")) return 0;
      return await new Promise((done) => {
        const r = indexedDB.open("erga-replicas");
        r.onsuccess = () => {
          const db = r.result;
          if (!db.objectStoreNames.contains("rooms")) return db.close(), done(0);
          const q = db.transaction("rooms").objectStore("rooms").count();
          q.onsuccess = () => (db.close(), done(q.result));
        };
      });
    })()`)
    ).toBe(0);
  });

  test("@agent from a commenter: their agent takes the thread and replies in it, and its edit of the text is refused", async () => {
    const mine = (await threadsOf(s.root, id)).find((t) => t.quote == "Lisbon in May")!.id;
    const steps = [
      { tool: "edit", args: { op: "write", files: { "index.html": "<h1>Gone</h1>" } } },
      { tool: "edit", args: { op: "comment", action: "reply", thread: mine, text: "I can't edit it, only comment." } },
      { text: "Done." },
    ];
    // In person, with her session (not from a page, with its key): her agent starts at once.
    const cookie = await signIn(s.root, ada);
    const text = `@agent fix the title @script ${JSON.stringify(steps)}`;
    const asked = await runTool<{ agent: unknown }>(s.root, "comment", { document: id, action: "reply", thread: mine, text }, { cookie });
    expect(asked.result?.agent).toEqual({ working: true });
    // Its reply comes to her open page by itself: in her thread's card, which a click on its highlight opens.
    const pulsing = () => ed.frame<string>('[...(CSS.highlights.get("erga-comment-unread") ?? [])].join("")');
    await expect.poll(pulsing).toBe("Lisbon in May");
    // The card can finish opening in a background tab. Only returning to the page starts its read clock.
    await ed.frame(
      `Object.defineProperty(document, "hidden", { configurable: true, value: true }); document.dispatchEvent(new Event("visibilitychange"))`
    );
    const lisbon = await ed.charAt("p", TEXT.indexOf("Lisbon") + 2);
    await ed.click(lisbon.x, lisbon.y);
    await until(
      async () => (await cards(ed))?.some((c) => c.includes(`Erga ${ada}’s agent now I can't edit it, only comment.`)),
      10_000,
      "her agent's reply shows"
    );
    expect(await pulsing()).toBe("Lisbon in May");
    await ed.frame(`delete document.hidden; document.dispatchEvent(new Event("visibilitychange"))`);
    await expect.poll(pulsing).toBe("");
    const comments = (await threadsOf(s.root, id)).find((t) => t.id == mine)!.comments;
    expect(comments.at(-1)).toMatchObject({ by: ada, via: "their agent", text: "I can't edit it, only comment." });
    const log = await conversation(s.root, id, cookie);
    expect(log.items.filter((i) => i.kind == "tool").map((i) => i.status)).toEqual(["error", "done"]);
    expect(await (await fetch(`${s.root}/d/${id}/doc/index.html`)).text()).toContain(`<p>${TEXT}</p>`);
    expect(await ed.textOf("h1")).toBe("Trip");
  });
});
