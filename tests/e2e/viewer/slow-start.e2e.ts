// An editor slow to start, beside the reader's history (reader-history.e2e.ts, which ended the gate's browser step
// alone: the suite's time): no cover over the page the reader reads, but a note by the pencil until the editor runs.
//
// V6, budget 3.5 s (tests/e2e/budget.ts). The risk it covers: An editor slow to start covers the page that the reader
// reads, or says nothing by the pencil; a quick start shows the note for a moment; the pencil pressed again and again
// shows it early.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { devices, webkit } from "playwright-core";
import { theBox } from "../comments/comments";
import { DISK_MS, editor } from "../helpers/editor";
import { ROOT } from "../helpers/env";
import { expect, journey, servers, test, until, type Page } from "../helpers/fixtures";
import { hold, holdLoads } from "../helpers/hold";
import { clickOn, pointerOnPage } from "../helpers/press";
import { asTester, fixtureWith, soon } from "../shell/shell";
import { docFrame, editorUp, openViewer } from "./viewer";

const s = await servers.main();

// The editor slow to start: no cover over the page the reader reads, but a note by the pencil, 0.5 s after the editor
// was asked for, until it runs (Pete's choice, 2026-12-12). Before, the editor's welcome covered the page after 3 s.
journey("an editor slow to start", () => {
  /** When (ms after the tab's start) the note first showed, and its words then. */
  const noteSeen = (page: Page) => page.evaluate(() => (window as any).__noteAt as [number, string] | undefined);
  const watchNote = (page: Page) =>
    page.addInitScript(() => {
      if (window.top != window) return;
      new MutationObserver(() => {
        const n = document.querySelector<HTMLElement>(".erga-start-note");
        if (n?.checkVisibility() && !(window as any).__noteAt) (window as any).__noteAt = [performance.now(), n.textContent];
      }).observe(document, { subtree: true, childList: true, attributes: true });
    });

  test("its page's script held: the page reads, a note says the editor is loading from 0.5 s, and it goes as the editor runs", async ({
    tab,
  }) => {
    const page = tab.page;
    await asTester(page);
    await watchNote(page);
    await page.addInitScript(() => {
      if (window.top != window) return;
      const said: boolean[] = ((window as any).__on = []);
      addEventListener("message", (e) => e.data?.type == "erga-on" && said.push(e.data.on));
    });

    const { address } = await fixtureWith(s, "long", {});
    const script = await holdLoads(page, /\/erga\/room\.js/);
    await page.goto(`${address}?edit`, { waitUntil: "commit" });
    await until(() => noteSeen(page), 10_000, "the note");
    const [at, words] = (await noteSeen(page))!;
    expect(words).toBe("Loading the editor...");
    expect(at, "not before 0.5 s").toBeGreaterThanOrEqual(500);
    // Nothing covers the page: the wheel scrolls it.
    const frame = (await until(() => docFrame(page), 5000, "the page"))!;
    const box = await page.evaluate(() => document.getElementById("frame")!.getBoundingClientRect().toJSON());
    await pointerOnPage(page, box.left + box.width / 2, box.top + 400);
    await page.mouse.wheel(0, 300);
    await soon(() => frame.evaluate(() => scrollY)).toBeGreaterThan(100);
    expect(await page.locator(".erga-start-note").isVisible()).toBe(true);
    script.release();
    await until(() => editorUp(page), 10_000, "the editor runs");
    await soon(() => page.locator(".erga-start-note").isVisible()).toBe(false);
    // The editor off (the pencil): its page says so, so the note waits for its editor again on the way back in, if that is
    // slow (client/common/start-note.ts). The merger's N6: the page didn't say so, and a slow way back showed no note. (A
    // slow way back is the page's own join, which no hold here makes slow: the step checks the page's word itself.)
    const said = () => page.evaluate(() => (window as any).__on as boolean[]);
    expect(await said()).toEqual([true]);
    await page.locator("#btn-edit").click();
    await soon(said).toEqual([true, false]);
  });

  test("a start that is quick (the editor ahead, from the pointer on the pencil): no note shows, not for a moment", async ({ tab }) => {
    const page = tab.page;
    await asTester(page);
    await watchNote(page);
    const { address } = await fixtureWith(s, "long", {});
    await openViewer(page, address);
    await page.locator(".erga-edit-button").hover();
    await until(() => page.evaluate(() => document.body.classList.contains("erga-editor-ready")), 10_000, "the editor ahead");
    await clickOn(page, ".erga-edit-button");
    await until(() => editorUp(page), 10_000, "the editor runs");
    // (Past the note's 0.5 s from the press.)
    const t = Date.now();
    await until(() => Date.now() - t > 600, 2000, "0.6 s");
    expect(await noteSeen(page)).toBeUndefined();
  });

  // The pencil on, off and on again while the editor's code is on its way: the note waits half a second from the last
  // press, and its reload a minute after it, not after the first (the merger's N13: the first press's timer, run again in
  // the wait it found, showed it early).
  test("the pencil on, off and on again as the editor loads: the note shows half a second after the last press", async ({ tab }) => {
    const page = tab.page;
    // (The editor's timers at a hundredth: its minute, before the note offers a reload, is 600 ms.)
    await asTester(page, 0.01);
    await page.addInitScript(() => {
      if (window.top != window) return;
      const w = window as any;
      w.__presses = [];
      document.addEventListener(
        "click",
        (e) => (e.target as Element).closest?.(".erga-edit-button") && w.__presses.push(performance.now()),
        true
      );
      new MutationObserver(() => {
        if (!w.__lastNoteAt && document.querySelector(".erga-start-note")) w.__lastNoteAt = performance.now();
        if (!w.__reloadAt && document.querySelector(".erga-start-note button")) w.__reloadAt = performance.now();
      }).observe(document, { subtree: true, childList: true });
    });
    const { address } = await fixtureWith(s, "long", {});
    const script = await holdLoads(page, /\/erga\/room\.js/);
    await openViewer(page, address);
    const since = () => page.evaluate(() => performance.now() - (window as any).__presses[0]);
    await clickOn(page, ".erga-edit-button");
    await clickOn(page, ".erga-edit-button");
    // (The first press's half second is well under way.)
    await until(async () => (await since()) > 250, 2000, "a moment after the first press");
    await clickOn(page, ".erga-edit-button");
    await until(() => page.evaluate(() => (window as any).__lastNoteAt), 5000, "the note");
    const [presses, at] = await page.evaluate(
      () => [(window as any).__presses as number[], (window as any).__lastNoteAt as number] as const
    );
    expect(presses).toHaveLength(3);
    expect(at - presses[2], "the note, from the last press").toBeGreaterThanOrEqual(500);
    await until(() => page.evaluate(() => (window as any).__reloadAt), 5000, "the reload");
    const reload = await page.evaluate(() => (window as any).__reloadAt as number);
    expect(reload - presses[2], "the reload, from the last press").toBeGreaterThanOrEqual(600);
    script.release();
    await until(() => editorUp(page), 10_000, "the editor runs");
  });

  // Pete on iPhone: the note still showed over text he could edit, and typing @agent opened nothing.
  // WebKit doesn't resolve *.localhost here. Send those requests to the local server with their original Host.
  test("iPhone: an edit clears a missed ready notice and @agent typed while comments load opens one focused draft", async () => {
    const browser = await webkit.launch({ proxy: { server: s.root, bypass: "127.0.0.1" } });
    try {
      const page = await browser.newPage({ ...devices["iPhone 15 Pro"], viewport: { width: 402, height: 874 } });
      const { address, dir } = await fixtureWith(s, "empty", {});
      const ed = editor(page, { address, dir, file: join(dir, "index.html") });
      const built = join(ROOT, ".build");
      const assets: string[] = JSON.parse(readFileSync(join(built, "manifest.json"), "utf8")).frame;
      const chunk = assets.find((file) => file.includes("chunk-") && readFileSync(join(built, file), "utf8").includes("mountComments"));
      if (!chunk) throw new Error("Missing the comments module in the frame build");
      const script = await hold(page, { url: new RegExp(chunk) }, { loads: true });
      await page.addInitScript(() => {
        if (top != window) return;
        const miss = (e: MessageEvent) => {
          if (e.data?.type != "erga-on" || !e.data.on) return;
          removeEventListener("message", miss, true);
          e.stopImmediatePropagation();
        };
        addEventListener("message", miss, true);
      });
      await page.goto(address);
      const line = page.frameLocator("#frame").locator("p").first();
      await line.waitFor();
      await page.locator(".erga-edit-button").tap();
      await soon(() => script.waiting()).toBe(1);
      await soon(() => page.locator(".erga-start-note").isVisible()).toBe(true);
      await line.tap();
      await page.keyboard.press("ArrowLeft");
      expect(await page.locator(".erga-start-note").isVisible()).toBe(true);
      await page.keyboard.type("@");
      await soon(() => page.locator(".erga-start-note").isVisible()).toBe(false);
      await page.keyboard.type("agent");
      await soon(() => ed.disk(), DISK_MS).toContain("<p>@agent</p>");
      await script.end();
      await soon(async () => {
        const box = await theBox(ed);
        return [box?.value.trim(), box?.focused];
      }).toEqual(["@agent", true]);
    } finally {
      await browser.close();
    }
  });
});
