// A release while a tab is open, and the editor's files that the page names (client/live/live.ts, `missed`): gone with
// the release before, the tab loads again instead of an alert; offline, the tab stays as it is; with the server on the
// tab's own release, the page's problem says so.
import { join } from "node:path";
import type { ConsoleMessage, Page, Request } from "playwright-core";
import { editor, TIMESCALE } from "../helpers/editor";
import { expect, journey, servers, test, until } from "../helpers/fixtures";
import { MISS_MS } from "../../../client/live/live";
import { asTester, docFrame, editorUp, fixtureWith, h1Of, soon, where } from "./shell";

const s = await servers.main();

journey("a release while a tab is open: the editor's files that its page names", () => {
  let page: Page, dir: string, address: string;
  /** The editor's frame-<hash>.js isn't served to the tab while this is on (a release, or a file that doesn't load). */
  let gone = false;
  /** The server names another release's frame.js while this is on. */
  let released = false;
  /** The editor's main-<hash>.js fails to load while this is on (offline, a file the browser didn't keep). */
  let fail = false;
  const path = () => new URL(address).pathname;

  test("a document open in the viewer", async ({ tab }) => {
    tab.strict = true;
    page = tab.page;
    await asTester(page);
    const ctx = page.context();
    await ctx.route(/\/_erga\/main-[^/]*\.js/, (route) => (fail ? route.abort() : route.continue()));
    await ctx.route(/\/_erga\/frame-[^/]*\.js/, (route) => (gone ? route.fulfill({ status: 404, body: "" }) : route.continue()));
    // (And the server names the new release's while `released`: the tab asks it, and loads again for another release only.)
    await ctx.route(/\/api\/release$/, async (route) => {
      if (!released) return route.continue();
      const r = await route.fetch();
      const release = (await r.json()) as { files: Record<string, string>; version: string };
      await route.fulfill({
        response: r,
        json: { version: `${release.version}-next`, files: { ...release.files, "frame.js": "/_erga/frame-next.js" } },
      });
    });
    ({ dir, address } = await fixtureWith(s, "multi", {}));
    await page.goto(address);
    await soon(() => h1Of(page)).toBe("Field guide");
  });

  // Was a bug (Pete's, 2026-12-10): a release rolled out while the tab was open in the editor. The page in the frame
  // loaded again, and the editor's files that it named (frame-<hash>.js and a chunk, the new release's) were not served
  // to the tab at that moment; after a release, the files of the release before are gone the same way. The tab said
  // "The stylesheet “/_erga/frame-….js” didn't load", as the page's problem, with a button to have the agent fix it.
  // Now no alert: the tab loads again at a quiet moment, in the editor, and the editor works.
  test("a release while the tab is in the editor: the editor's files that the page names are gone, and the tab loads again instead of an alert", async ({
    tab,
  }) => {
    await page.goto(`${address}?edit`);
    await soon(async () => `${await where(page)} ${await editorUp(page)}`, 10_000).toBe(`${path()}?edit true`);
    const ed = editor(page, { address, dir, file: join(dir, "index.html") });
    // The release: the files the page names are gone, until the tab loads again (its page then names the new ones).
    gone = released = true;
    const reloaded = (r: Request) => {
      if (r.isNavigationRequest() && r.frame() == page.mainFrame()) gone = released = false;
    };
    page.on("request", reloaded);
    try {
      // (The tab's copies of the editor's files: a new release's are not among them.)
      await page.evaluate(`window.__before = true; caches.keys().then((ks) => Promise.all(ks.map((k) => caches.delete(k))))`);
      await docFrame(page)!.evaluate(() => location.reload());
      await soon(
        async () => (await ed.alerts()).alerts.map((a) => a.title).join() || (await page.evaluate<boolean>(`window.__before !== true`)),
        15_000
      ).toBe(true);
      await soon(async () => `${await where(page)} ${await editorUp(page)}`, 10_000).toBe(`${path()}?edit true`);
      expect((await ed.alerts()).alerts.map((a) => a.title)).toEqual([]);
      // The editor works: typing goes to the file.
      await page.frameLocator("#frame").locator("h1").click();
      await page.keyboard.press("End");
      await page.keyboard.type("?");
      await soon(() => ed.disk()).toContain("<h1>Field guide?</h1>");
      // (The files that the test took away, as the browser reports them: on purpose.)
      tab.errors.splice(0, tab.errors.length, ...tab.errors.filter((e) => !/status of 404/.test(e)));
    } finally {
      page.off("request", reloaded);
    }
  });

  // Was a bug (the live check's offline round, 2026-12-10): offline, a file of Erga's release that this browser didn't
  // keep was taken for a new release, and the tab loaded again at once, from its copy, and again: the page went away
  // under the person. Now the tab asks the server first; offline nothing answers, and the tab stays as it is.
  test("reloaded offline, with an editor's file that this browser didn't keep: the tab stays, and does not load again", async ({ tab }) => {
    await page.goto(address);
    await soon(() => h1Of(page)).toBe("Field guide?");
    // (What the tab keeps for offline is in: its page, the editor's script.)
    const keys = `caches.open("erga-offline-v1").then((c) => c.keys()).then((ks) => ks.map((r) => new URL(r.url).pathname))`;
    await soon(async () => (await page.evaluate<string[]>(keys)).some((k) => /\/_erga\/main-/.test(k)), 10_000).toBe(true);
    await page.evaluate(
      `caches.open("erga-offline-v1").then(async (c) => { for (const r of await c.keys()) if (/\\/_erga\\/(frame|main)-/.test(r.url)) await c.delete(r); })`
    );
    // (A tab that loaded again for a release a moment ago waits before the next time: this one never did.)
    await page.evaluate(`sessionStorage.removeItem("erga:live:reloads")`);
    gone = fail = true;
    await page.context().setOffline(true);
    try {
      // Reloaded offline, from what the browser kept. The page loads the editor's files ahead, once the browser is idle (and
      // a busy browser may stay busy a long time), or as the pointer comes to the pencil: it comes there.
      const missed = page.waitForEvent("console", { predicate: (m) => /didn't load/.test(m.text()), timeout: 10_000 });
      // (Failed twice in the gate, 2026-12-11 01:27Z and 02:26Z, with only the timeout to show: now it says what the tab did.)
      const said: string[] = [];
      const hear = (m: { text(): string }) => /^erga:|load|editor/i.test(m.text()) && said.push(m.text().slice(0, 120));
      page.on("console", hear);
      await page.reload({ waitUntil: "domcontentloaded" });
      await soon(() => h1Of(page)).toBe("Field guide?");
      await page.hover(".erga-edit-button");
      await missed.catch(async (e) => {
        const tab = await page
          .evaluate(
            `JSON.stringify({ spoke: window.ergaFrames?.send({ type: "erga-noop" }), pencil: document.querySelector(".erga-edit-button")?.className, ready: document.readyState })`
          )
          .catch(() => "?");
        throw new Error(`${String(e).split("\n")[0]}; the tab: ${tab}; it said: ${said.slice(-6).join(" | ") || "nothing"}`);
      });
      page.off("console", hear);
      // Before, the tab loaded again within a second (nobody typed or pointed, and the viewer has nothing to send), and
      // again, while the browser stayed offline.
      const loaded = await page.waitForEvent("framenavigated", { predicate: (f) => f == page.mainFrame(), timeout: 2500 }).then(
        () => true,
        () => false
      );
      expect(loaded, "the tab did not load again").toBe(false);
      expect(await h1Of(page)).toBe("Field guide?");
    } finally {
      await page.context().setOffline(false);
      gone = fail = false;
      tab.strict = false;
    }
  });

  // An editor's file that doesn't load while the server is on this tab's release is no release, and loading the tab
  // again would not bring it: the page's problem says so, as before (after the server answered, a while after the miss,
  // so that a release that rolls out has time to answer). Offline (the step before), nothing answers, and nothing shows.
  test("the server on the tab's own release, and an editor's file that still doesn't load: the page's problem says so, and the tab stays", async ({
    tab,
  }) => {
    await page.goto(`${address}?edit`);
    await soon(async () => `${await where(page)} ${await editorUp(page)}`, 10_000).toBe(`${path()}?edit true`);
    const ed = editor(page, { address, dir, file: join(dir, "index.html") });
    gone = true;
    // (When the page's files last missed, as the tab says it: "… didn't load: is the server on another release?")
    let lastMiss = 0;
    const missed = (m: ConsoleMessage) => {
      if (/didn't load: is the server/.test(m.text())) lastMiss = Date.now();
    };
    page.on("console", missed);
    try {
      await page.evaluate(`window.__before = true; caches.keys().then((ks) => Promise.all(ks.map((k) => caches.delete(k))))`);
      await docFrame(page)!.evaluate(() => location.reload());
      // The frame's build, and only it: /erga/room.js, the line that imports it, failed with it, and says nothing more.
      const frameOnly = [expect.stringMatching(/^The script “\/_erga\/frame-[a-z0-9]+\.js” didn't load$/)];
      await soon(async () => (await ed.alerts()).alerts.map((a) => a.title), 15_000).toEqual(frameOnly);
      // Every miss decided: the server answered a while (MISS_MS) after the last one.
      await until(
        async () => {
          const answer = page.waitForResponse((r) => /\/api\/release$/.test(r.url()));
          await page.evaluate(`window.ergaLive.check("a test")`);
          await answer;
          return Date.now() - lastMiss > MISS_MS * TIMESCALE;
        },
        15_000,
        "an answer a while after the last miss"
      );
      expect((await ed.alerts()).alerts.map((a) => a.title)).toEqual(frameOnly);
      expect(await page.evaluate<boolean>(`window.__before === true`), "the tab did not load again").toBe(true);
    } finally {
      gone = false;
      page.off("console", missed);
      tab.errors.splice(0, tab.errors.length, ...tab.errors.filter((e) => !/status of 404/.test(e)));
    }
  });
});
