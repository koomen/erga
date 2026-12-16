// A release while a tab is open, and the editor's files that the page names (client/live/live.ts, `missed`): gone with
// the release before, the tab loads again instead of an alert; offline, the tab stays as it is; with the server on the
// tab's own release, nothing shows, and the tab loads again once the file comes.
//
// S4, budget 14.5 s (tests/e2e/budget.ts). The risk it covers: A release while a tab is open shows an alert for the
// editor's files of the release before instead of loading the tab again; offline, a file the browser didn't keep loads
// the tab again and again; a chunk of the editor's that doesn't load on the server's own release (a release rolling
// out) is the page's problem with "Fix with agent", and the editor stays dead until the tab loads again by hand; the
// agent panel's script that doesn't load leaves the panel dead, silently; live.js that doesn't load (a chunk it shares
// with the viewer's) leaves nothing to load the tab again; a release found only as the person comes back to a hidden
// tab loads it again in front of them. The editor's scripts before it takes typing pass the size
// the journey holds (16 KB above main's), or are 1 KB or more under that room and the limit stays.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ConsoleMessage, Page, Request } from "playwright-core";
import { beforeTyping } from "../../../shared/assets";
import { editor, TIMESCALE } from "../helpers/editor";
import { ROOT } from "../helpers/env";
import { expect, journey, servers, test, until } from "../helpers/fixtures";
import { MISS_MS } from "../../../client/live/release-state";
import { asTester, docFrame, editorUp, fixtureWith, h1Of, soon, where } from "./shell";

const s = await servers.main();

// The editor's scripts before it takes typing (shared/assets.ts), in KB: 16 KB above their size on main (641,205 bytes,
// 2026-12-15, once the comment box loaded at the page's first ask for it), so that a change of a few hundred bytes passes and a jump (a library, a chunk that now loads first)
// fails. Every gate says what a branch adds or removes (dev/workflow/telemetry.ts, beforeTypingNote). Over: raise it, with
// the reason, in the diff. Smaller by 1 KB or more: lower it to 16 KB above the new size.
// Held at 642 (2026-12-15), 2.6 KB above the size rather than 16, as the merge's manager asked: the "/" menu became a
// chunk that loads once the editor is up (templates/shared/text/ui/text.ts), 659,904 bytes to 654,583.
// Raised to 648 (2026-12-16), 3 KB above the size: a doc for each text (page-runtime/room/collab.ts syncs each doc,
// asks for the texts it lacks and keeps a base for each), 655,258 bytes to 660,478.
const BEFORE_TYPING_KB = 648;
const ROOM_KB = 16;

test(`the editor's scripts before it takes typing are at most ${BEFORE_TYPING_KB} KB, and that is ${ROOM_KB} KB above them`, () => {
  const built = join(ROOT, ".build");
  const bytes = beforeTyping(JSON.parse(readFileSync(join(built, "manifest.json"), "utf8"))).reduce(
    (n, u) => n + statSync(join(built, u)).size,
    0
  );
  const at = Math.ceil(bytes / 1024 + ROOM_KB);
  const where = `${bytes} bytes, held at ${BEFORE_TYPING_KB} KB (tests/e2e/shell/release.e2e.ts)`;
  expect(bytes, `${where}: over it; raise it with the reason, or make them smaller`).toBeLessThanOrEqual(BEFORE_TYPING_KB * 1024);
  expect(BEFORE_TYPING_KB, `${where}: they are smaller; lower it to ${at}`).toBeLessThanOrEqual(at + 1);
});

journey("a release while a tab is open: the editor's files that its page names", () => {
  let page: Page, dir: string, address: string;
  /** The editor's frame-<hash>.js isn't served to the tab while this is on (a release, or a file that doesn't load). */
  let gone = false;
  /** The server names another release's frame.js while this is on. */
  let released = false;
  /** The editor's main-<hash>.js fails to load while this is on (offline, a file the browser didn't keep). */
  let fail = false;
  /** The editor's chunks aren't served to the tab while this is on (the old version answers as a release rolls out). */
  let lost = false;
  /** The agent's panel's script (person-agent-<hash>.js, the tab's own) isn't served while this is on. */
  let lostAgent = false;
  /** Live.js (live-<hash>.js) answers 404 to the next ask for it while this is on, once. */
  let lostLive = false;
  const path = () => new URL(address).pathname;

  test("a document open in the viewer", async ({ tab }) => {
    tab.strict = true;
    page = tab.page;
    await asTester(page);
    const ctx = page.context();
    await ctx.route(/\/_erga\/main-[^/]*\.js/, (route) => (fail ? route.abort() : route.continue()));
    await ctx.route(/\/_erga\/frame-[^/]*\.js/, (route) => (gone ? route.fulfill({ status: 404, body: "" }) : route.continue()));
    await ctx.route(/\/_erga\/chunk-[^/]*\.js/, (route) => (lost ? route.fulfill({ status: 404, body: "" }) : route.continue()));
    await ctx.route(/\/_erga\/person-agent-[^/]*\.js/, (route) =>
      lostAgent ? route.fulfill({ status: 404, body: "" }) : route.continue()
    );
    await ctx.route(/\/_erga\/live-[^/]*\.js/, (route) => {
      if (!lostLive) return route.continue();
      lostLive = false;
      return route.fulfill({ status: 404, body: "" });
    });
    // (And the server names the new release's while `released`, with the same WIRE: the tab asks it, and loads again for
    // another release only.)
    await ctx.route(/\/api\/release$/, async (route) => {
      if (!released) return route.continue();
      const r = await route.fetch();
      const release = (await r.json()) as { files: Record<string, string>; version: string };
      await route.fulfill({
        response: r,
        json: { ...release, version: `${release.version}-next`, files: { ...release.files, "frame.js": "/_erga/frame-next.js" } },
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
    // (The files fail from now on, then go from the copy: a keep the tab asked for earlier, which the worker does when it
    // can, puts back only what it can fetch. Before, one that came after the delete put them back, and the tab reloaded
    // offline had them: nothing failed, and nothing said so (2026-12-11, twice in a gate).)
    gone = fail = true;
    await page.evaluate(
      `caches.open("erga-offline-v1").then(async (c) => { for (const r of await c.keys()) if (/\\/_erga\\/(frame|main)-/.test(r.url)) await c.delete(r); })`
    );
    // (A tab that loaded again for a release a moment ago waits before the next time: this one never did.)
    await page.evaluate(`sessionStorage.removeItem("erga:live:reloads")`);
    expect((await page.evaluate<string[]>(keys)).filter((k) => /\/_erga\/(frame|main)-/.test(k))).toEqual([]);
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
        const kept = await page
          .evaluate<string[]>(
            `caches.open("erga-offline-v1").then((c) => c.keys()).then((ks) => ks.map((r) => r.url).filter((u) => /_erga\\/(frame|main)-/.test(u)))`
          )
          .catch(() => ["?"]);
        const tab0 = await page
          .evaluate(
            `JSON.stringify({ live: !!window.ergaLive, spoke: window.ergaFrames?.send({ type: "erga-noop" }), pencil: document.querySelector(".erga-edit-button")?.className, ready: document.readyState })`
          )
          .catch(() => "?");
        const tab = `${tab0}; kept now: ${kept.join(", ") || "none"}`;
        throw new Error(`${String(e).split("\n")[0]}; the tab: ${tab}; it said: ${said.slice(-6).join(" | ") || "nothing"}`);
      });
      page.off("console", hear);
      // Before, the tab loaded again within a second (nobody typed or pointed, and the viewer has nothing to send), and
      // again, while the browser stayed offline. (A new document, not a framenavigated: the page's own replaceState of
      // its address is one too, and was taken for a load, 2026-12-11.)
      const loaded = await page.waitForEvent("domcontentloaded", { timeout: 2500 }).then(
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

  // Was a bug (Pete's, 2026-12-11): a release rolled out, the frame's page loaded again and named the new release's
  // chunk-76kp15ar.js, and the old version, still answering, didn't have it. The tab said "The script
  // /_erga/chunk-76kp15ar.js didn't load", as the page's problem with "Fix with agent", and the editor stayed dead until
  // he loaded the tab again. A file of Erga's is no problem of the page's: while the server lacks it, nothing shows and
  // the tab stays (loading again would not bring it); once it comes, the tab loads again at a quiet moment, and works.
  test("the server on the tab's own release, and a chunk of the editor's that doesn't load: no alert; once it comes, the tab loads again and the editor works", async ({
    tab,
  }) => {
    await page.goto(`${address}?edit`);
    await soon(async () => `${await where(page)} ${await editorUp(page)}`, 10_000).toBe(`${path()}?edit true`);
    const ed = editor(page, { address, dir, file: join(dir, "index.html") });
    lost = true;
    // (When the page's files last missed, as the tab says it: "… didn't load: is the server on another release?")
    let lastMiss = 0;
    const missed = (m: ConsoleMessage) => {
      if (/didn't load: is the server/.test(m.text())) lastMiss = Date.now();
    };
    page.on("console", missed);
    try {
      await page.evaluate(`window.__before = true; caches.keys().then((ks) => Promise.all(ks.map((k) => caches.delete(k))))`);
      await docFrame(page)!.evaluate(() => location.reload());
      await soon(() => lastMiss > 0, 15_000).toBe(true);
      // The server answers on the tab's own release, a while (MISS_MS) after the last miss, and still lacks the chunk.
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
      expect((await ed.alerts()).alerts.map((a) => a.title)).toEqual([]);
      expect(await page.evaluate<boolean>(`window.__before === true`), "the tab did not load again").toBe(true);
      // The chunk comes (the release rolled out): at the next answer, the tab loads again, and the editor works.
      lost = false;
      await page.evaluate(`window.ergaLive.check("a test")`);
      await soon(() => page.evaluate<boolean>(`window.__before !== true`).catch(() => false), 15_000).toBe(true);
      await soon(async () => `${await where(page)} ${await editorUp(page)}`, 10_000).toBe(`${path()}?edit true`);
      expect((await ed.alerts()).alerts.map((a) => a.title)).toEqual([]);
      await page.frameLocator("#frame").locator("h1").click();
      await page.keyboard.press("End");
      await page.keyboard.type("!");
      await soon(() => ed.disk()).toContain("<h1>Field guide?!</h1>");
    } finally {
      lost = false;
      page.off("console", missed);
      tab.errors.splice(0, tab.errors.length, ...tab.errors.filter((e) => !/status of 404/.test(e)));
    }
  });

  // Was a bug (Pete's, 2026-12-11, the same rollout): a file dropped onto the agent's panel did nothing until he loaded
  // the tab again. The tab's own scripts (the agent's panel's) that didn't load said nothing to anyone. Now the tab
  // asks the server, as for the frame's, and loads again once the file comes: the panel works.
  test("the agent's panel's script doesn't load as the tab opens: no alert; once it comes, the tab loads again and the panel works", async ({
    tab,
  }) => {
    // (The tab's copies of the editor's files: the release's that didn't come are not among them.)
    await page.evaluate(`caches.keys().then((ks) => Promise.all(ks.map((k) => caches.delete(k))))`);
    // (A tab that loaded again a moment ago, as this one did in the step before, waits before the next time.)
    await page.evaluate(`sessionStorage.removeItem("erga:live:reloads")`);
    lostAgent = true;
    const asked = page.waitForRequest(/\/_erga\/person-agent-[^/]*\.js/);
    const said = page.waitForEvent("console", { predicate: (m) => /person-agent-[a-z0-9]+\.js didn't load: is the server/.test(m.text()) });
    try {
      await page.goto(address);
      await soon(() => h1Of(page)).toBe("Field guide?!");
      await asked;
      await said;
      await page.evaluate(`window.__before = true`);
      expect(await page.evaluate<boolean>(`!!window.ergaAgentPanel`), "the panel's script did not run").toBe(false);
      lostAgent = false;
      // At the server's next answer, a while after the miss (MISS_MS), the file comes: the tab loads again.
      await until(
        async () => {
          await page.evaluate(`window.ergaLive.check("a test")`).catch(() => {});
          return await page.evaluate<boolean>(`window.__before !== true`).catch(() => false);
        },
        15_000,
        "the tab loads again"
      );
      await soon(() => page.evaluate<boolean>(`!!window.ergaAgentPanel`).catch(() => false), 10_000).toBe(true);
      await soon(() => h1Of(page)).toBe("Field guide?!");
    } finally {
      lostAgent = false;
      tab.errors.splice(0, tab.errors.length, ...tab.errors.filter((e) => !/status of 404/.test(e)));
    }
  });
  // Was a bug (the live check "Offline reload", twice on 2026-12-11): a file that live.js needs (a chunk it shares with
  // the viewer's script) didn't load on a connection the network broke, and nothing loaded it again: live.js is what
  // would. The viewer never ran, so the browser kept nothing for offline. Now the tab loads again by itself.
  test("live.js doesn't load as the tab opens: the tab loads again by itself, and its scripts run", async ({ tab }) => {
    // (What the tab asks for: live.js, and then the server's release, which only live.js itself asks for.)
    const asks: string[] = [];
    const ask = (r: Request) => {
      if (/\/_erga\/live-[^/]*\.js/.test(r.url())) asks.push("live.js");
      else if (/\/api\/release$/.test(r.url()) && asks.length) asks.push("release");
    };
    page.on("request", ask);
    // (As a new browser has it: no copy of the release's files kept.)
    await page.evaluate(`caches.keys().then((ks) => Promise.all(ks.map((k) => caches.delete(k))))`);
    lostLive = true;
    try {
      await page.goto(address);
      // Live.js didn't load; the page loaded again, asked for it again, and it ran.
      await soon(() => asks.slice(0, 3).join(" "), 10_000).toBe("live.js live.js release");
      await soon(() => h1Of(page)).toBe("Field guide?!");
    } finally {
      lostLive = false;
      page.off("request", ask);
      tab.errors.splice(0, tab.errors.length, ...tab.errors.filter((e) => !/status of 404/.test(e)));
    }
  });

  // Was a bug (Pete's, 2026-12-15: "every time I come back to this browser tab it's blank and takes multiple seconds"):
  // a hidden tab never asked for the release, so the person's return found it and reloaded the editor in front of them.
  // Now the tab asks as it is hidden, and loads again then, unseen.
  test("a release while the tab is hidden: it loads again then, not when the person comes back", async () => {
    // (Once the page has asked for the release as it loaded and as its editor started: the release comes after.)
    let asked = 0;
    const answered = (r: { url(): string }) => /\/api\/release$/.test(r.url()) && asked++;
    page.on("response", answered);
    await page.goto(`${address}?edit`);
    await soon(async () => `${await where(page)} ${await editorUp(page)}`, 10_000).toBe(`${path()}?edit true`);
    await soon(() => asked).toBe(2);
    page.off("response", answered);
    // (The journey's tab loaded again for releases a moment ago: such a tab waits longer each time. This one did not.)
    await page.evaluate(() => sessionStorage.removeItem("erga:live:reloads"));
    let loads = 0;
    const reloaded = (r: Request) => {
      if (r.isNavigationRequest() && r.frame() == page.mainFrame()) loads++, (released = false);
    };
    page.on("request", reloaded);
    released = true;
    try {
      // The person goes to another tab.
      await page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await soon(() => loads, 5000).toBe(1);
      await soon(async () => `${await where(page)} ${await editorUp(page)}`, 10_000).toBe(`${path()}?edit true`);
    } finally {
      page.off("request", reloaded);
      released = false;
    }
  });
});
