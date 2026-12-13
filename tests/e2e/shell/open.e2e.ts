// Into the editor and back. A document that is slow to open, a short network drop, the bars over a scrolling page, the
// page's own place in its address (a hash) in the viewer and the editor, the pencil with Back and an agent's
// open_page on a document of several pages, and a deck: a refused edit key, full screen, a reload.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Frame, Page } from "playwright-core";
import { editor, F, openEditor, type Editor } from "../helpers/editor";
import { ROOT } from "../helpers/env";
import { expect, journey, servers, test, until } from "../helpers/fixtures";
import { holdLoads } from "../helpers/hold";
import { newToken } from "../helpers/new-token";
import { clickInPage, clickOn, pointerOnPage } from "../helpers/press";
import { idOf, runTool, textOf } from "../helpers/tools";
import {
  agentTurn,
  asTester,
  bars,
  docFrame,
  editing,
  editorUp,
  fixtureWith,
  h1Of,
  hold,
  openPage,
  soon,
  startNote,
  viewing,
  welcome,
  where,
} from "./shell";
import { stillAfter, views, type Input } from "../viewer/frames";

const s = await servers.main();

journey("a document that is slow to open", () => {
  let ed: Editor, page: Page;
  let held: Awaited<ReturnType<typeof hold>>;
  /** The page's own socket (it opens with the edit key) waits here. */
  const own: (() => void)[] = [];
  const said: string[] = [];
  /** The second heading's top edge, in the page: editing and viewing. */
  const more = () => docFrame(page)!.evaluate(() => document.getElementById("more")!.getBoundingClientRect().top);
  const h1More = () => docFrame(page)!.evaluate(() => document.getElementById("more")!.textContent);
  /** Where that heading is, down the page, before the eye. */
  let at = 0;
  /** Each version of the document that the viewer heard (client/viewer/live.ts). */
  const heard: string[] = [];

  /**
   * The viewer hears each new version, at most every 2 s (document/api/view.ts). The last edit's comes after the eye,
   * most times: then the viewer loads the page again in a new frame, and that page's editor joins the room ahead
   * (GET /api/start). Back once that is over: the viewer has the last version, and the one page it shows is in the
   * room. (Before it, the old page's frame can go under a step that reads it: "Frame was detached".)
   */
  const rested = async () => {
    await until(
      async () => (await fetch(`${ed.address}/doc/index.html`).then((r) => r.text())).includes(">X</h2>"),
      5000,
      "the room has the last edit"
    );
    const ver = /name="erga-ver" content="([^"]+)"/.exec(await (await fetch(ed.address)).text())?.[1];
    await until(
      () => !!ver && heard.at(-1) == ver,
      10_000,
      "the viewer hears the last edit's version",
      () => ({ ver, heard })
    );
    await until(
      async () => {
        const shell = new URL(page.url()).origin;
        const shown = page.frames().filter((f) => {
          if (f.parentFrame() != page.mainFrame() || !f.url().startsWith("http")) return false;
          const u = new URL(f.url());
          return u.origin != shell && !u.pathname.startsWith("/_erga/") && u.pathname != "/erga-clear";
        });
        const frame = await (await page.$("#frame"))?.contentFrame();
        return (
          shown.length == 1 &&
          shown[0] == frame &&
          (await shown[0].evaluate(() => !!(window as any).ergaFrame?.collab?.synced).catch(() => false))
        );
      },
      10_000,
      "one page shows, and its editor has the room's start"
    );
  };

  // Before, the editor gave the room's hello 8 s, then said "Nothing to edit here" for good. And until 2026-12-12 it
  // covered the page, readable already, with "The document is still opening" after 3 s: now a note by the pencil says so.
  test("a room that stays silent: the page stays the reader's, a note says the editor is loading, offers a reload, and goes as the hello comes", async ({
    tab,
  }) => {
    tab.strict = true;
    page = tab.page;
    await page.setViewportSize({ width: 1100, height: 760 });
    page.on("console", (m) => said.push(m.text()));
    page.on("websocket", (ws) => {
      if (!/watch=view/.test(ws.url())) return;
      ws.on("framereceived", ({ payload }) => {
        const ver = /"type":"view","ver":"([^"]+)"/.exec(String(payload))?.[1];
        if (ver) heard.push(ver);
      });
    });
    held = await hold(page);
    // The editor's timers run 100 times faster while it opens: its minute is 600 ms.
    await asTester(page, 0.01);
    const { dir, address } = await s.fixture("tall-block");
    await page.goto(`${address}?edit`);
    await until(async () => (await startNote(page)).startsWith("Loading the editor..."), 10_000, "the note says the editor is loading");
    // Long after: a reload is offered in it, and it still waits.
    await until(() => page.evaluate(() => !!document.querySelector(".erga-start-note button")), 10_000, "the note offers a reload");
    expect(await welcome(page), "nothing covers the page").toBe("");
    await pointerOnPage(page, 550, 400);
    held.release();
    ed = editor(page, { address, dir, file: join(dir, "index.html") });
    await ed.loaded();
    await soon(() => startNote(page)).toBe("");
    expect(await welcome(page)).toBe("");
    await page.evaluate(`window.__ergaTimescale = 0.1`);
  });

  test("the page's editor takes keys while its socket still connects; the text reaches the room when it opens", async () => {
    // Hold the next room socket reconnect so the editor types while reconnecting, keeping held.drop/opened tracking active sockets.
    const liveSockets: { close(): Promise<void> }[] = [];
    await page.routeWebSocket(/\/api\/room\?events=1/, (ws) => {
      liveSockets.push(ws);
      if (own.length) ws.connectToServer();
      else own.push(() => ws.connectToServer());
    });
    const prevDrop = held.drop;
    held = {
      ...held,
      opened: () => liveSockets.length,
      drop: async () => {
        for (const ws of liveSockets.splice(0)) await ws.close().catch(() => {});
      },
    };
    await prevDrop();
    await until(() => own.length > 0, 5000, "the shell asks for its room socket");
    await ed.clickEnd("h1");
    await ed.type(" Milk");
    await soon(() => ed.textOf("h1")).toBe("A page like the homepage Milk");
    expect(await ed.caretIn("h1")).toBe(true);
    // The socket opens: the room receives the text typed while connecting.
    expect(own.length).toBe(1);
    own[0]();
    await until(
      async () => (await fetch(`${ed.address}/doc/index.html`).then((r) => r.text())).includes("homepage Milk</h1>"),
      10_000,
      "the text reaches the room"
    );
  });

  test("a scrolling page: its first line starts below the bars; scrolled, its text goes under them; the room is not in its HTML", async () => {
    const b = await bars(page);
    expect(b.frame, "the frame starts at the top of the window").toBe(0);
    const h1 = await ed.frame<number>(`${F}.querySelector("h1").getBoundingClientRect().top`);
    expect(h1, "the first line starts below the bars").toBeGreaterThan(b.bottom);
    expect(await ed.frame<string>(`getComputedStyle(${F}.documentElement).paddingTop`)).toBe("56px");
    expect(await ed.frame<string>(`getComputedStyle(${F}.documentElement).paddingBottom`)).toBe("240px");
    expect(await ed.source(), "the room is not in the page's HTML").not.toMatch(/padding-top|padding-bottom|data-erga/);
    // The wheel over the page: its text moves under the bars, where they show it through their glass.
    const under = () =>
      ed.frame<boolean>(
        `[...${F}.querySelectorAll("body > :is(h1, h2, p, div)")].some((el) => { const r = el.getBoundingClientRect(); return r.height > 0 && r.top < ${b.bottom} - 10 && r.bottom > 10; })`
      );
    expect(await under(), "at the top, nothing of the page is under the bars").toBe(false);
    await pointerOnPage(page, 550, 400);
    await page.mouse.wheel(0, 120);
    await soon(under).toBe(true);
    expect((await bars(page)).frame).toBe(0);
  });

  // Pete's keys on the homepage: scroll to the heading below its tall demo, select it with a triple click, type a
  // letter. The page jumped 56px: the room's measure took its rule off for a moment, and the scroll went up with it.
  test("typing over a selected heading down the page does not move the page", async () => {
    while ((await more()) > 360) {
      await page.mouse.wheel(0, 120);
      await ed.frame(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    }
    // The wheel's scroll has come to rest: the same place in two frames that follow each other.
    let last = -1;
    await until(
      async () => {
        const was = last;
        last = await ed.frame<number>(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(scrollY))))`);
        return was == last;
      },
      5000,
      "the scroll rests"
    );
    // (Not ed.rectOf: it scrolls the heading to the middle.) The frame starts at the tab's top-left.
    const at = await ed.frame<{ x: number; y: number }>(
      `(() => { const r = ${F}.getElementById("more").getBoundingClientRect(); return { x: r.left + 20, y: r.top + r.height / 2 }; })()`
    );
    const before = await more();
    await ed.click(at.x, at.y, { clickCount: 3 });
    expect(await more(), "the selection does not move the page").toBeCloseTo(before, 0);
    await page.keyboard.press("X");
    await soon(() => ed.textOf("#more")).toBe("X");
    // A few frames: the room is measured again on the next one, after the editor draws its caret.
    await ed.frame(`new Promise((r) => { let n = 10; const f = () => (--n ? requestAnimationFrame(f) : r(1)); f(); })`);
    expect(await more(), "the letter does not move the page").toBeCloseTo(before, 0);
  });

  test("the eye, down the page: every frame the tab paints shows the page where it was", async () => {
    at = await more();
    await soon(() => page.evaluate<number>("ergaPage.socket.others().length")).toBe(1);
    const out = await views(page, async () => {
      await page.locator("#btn-edit").click();
      await soon(() => viewing(page)).toBe(true);
    });
    expect(out, "no frame with another view, none without the page").toMatchObject({ moved: [], empty: 0 });
    // (The page of the last edit, if the viewer loads it now: it has the same view.)
    await rested();
    expect(await more(), "the eye does not move the page").toBeCloseTo(at, 0);
    expect(await docFrame(page)!.evaluate<string>(`getComputedStyle(document.documentElement).paddingBottom`)).toBe("0px");
    // The page's editor stays in the room, for the pencil; nobody there sees a person who views.
    await soon(() => page.evaluate<number>("ergaPage.socket.others().length")).toBe(0);
  });

  // Before, the page asked for its build after the connection came back, the build was another after any edit, and
  // the page reloaded itself at the next quiet moment. And (Pete's): it asked at its address of the moment, and the
  // page was made for another (with ?edit, or without: the pencil changes the address, not the page). On a real
  // network the tab loaded again 3 s after the first press on the pencil: the room's socket opens after the editor
  // starts, which counts as a connection that came back.
  test("an edit, the eye, then a short network drop: the tab does not load again, and asks for the build of the page it was made for", async () => {
    await page.evaluate(`window.__before = true`);
    const checked = page.waitForResponse((r) => r.request().headers()["x-erga-check"] == "build", { timeout: 12_000 });
    expect(held.opened()).toBeGreaterThan(0);
    // The network goes for a moment: the tab's socket closes, and comes back by itself.
    await held.drop();
    expect(new URL((await checked).url()).search, "the page was opened at ?edit").toBe("?edit");
    // (Its answer is in: live.js decides at once.)
    await page.evaluate(`new Promise((r) => setTimeout(r, 0))`);
    expect(said.filter((t) => t.includes("a new release"))).toEqual([]);
    expect(await page.evaluate<boolean>(`window.__before === true`)).toBe(true);
    // (Viewing: the page editor's standby replica, and the page as it is.)
    expect(await docFrame(page)!.evaluate<string>("ergaFrame.collab.current()")).toContain("homepage Milk</h1>");
    expect(await h1More()).toBe("X");
  });

  // Before, the page's editor left the room at the eye, and the pencil waited for the room again (250 ms on a real network).
  test("the pencil, down the page: the page's editor is in the room already, and every frame the tab paints shows the page where it was", async () => {
    // (The pencil's part: the page of the last edit shows, and its editor is in the room.)
    await rested();
    // Clicking the pencil while #frame has focus used to queue a stale blur/focus timer in viewer-frames.ts that
    // fired after click's frame.focus(), re-triggering window focus and locking the tab into a blur/focus spin loop.
    await page.evaluate(() => {
      const f = document.getElementById("frame") as HTMLIFrameElement;
      f.focus();
      const origBlur = HTMLIFrameElement.prototype.blur;
      const origST = window.setTimeout;
      const held: (() => void)[] = [];
      let blurs = 0;
      HTMLIFrameElement.prototype.blur = function () {
        blurs++;
        return origBlur.apply(this);
      };
      window.setTimeout = ((fn: TimerHandler, ms?: number, ...args: unknown[]) => {
        if (typeof fn == "function" && ms === undefined && document.activeElement == f) {
          held.push(() => fn(...args));
          return 0;
        }
        return origST(fn, ms, ...args);
      }) as typeof setTimeout;
      (window as unknown as Record<string, unknown>).__blurProbe = {
        release() {
          window.setTimeout = origST;
          for (const fn of held.splice(0)) fn();
        },
        count: () => blurs,
        stop() {
          window.setTimeout = origST;
          HTMLIFrameElement.prototype.blur = origBlur;
        },
      };
    });
    const starts: string[] = [];
    const asked = (r: { url(): string }) => void (/\/api\/start\b/.test(r.url()) && starts.push(r.url()));
    page.on("request", asked);
    try {
      const back = await views(page, async () => {
        await page.locator(".erga-edit-button").click();
        await soon(() => editorUp(page)).toBe(true);
      });
      expect(starts, "it asks the room for nothing").toEqual([]);
      // (And the room sees the person edit again.)
      await soon(() => page.evaluate<number>("ergaPage.socket.others().length")).toBe(1);
      expect(back, "no frame with another view, none without the page").toMatchObject({ moved: [], empty: 0 });
      expect(await more(), "the pencil does not move the page").toBeCloseTo(at, 0);
      expect(await page.evaluate<boolean>(`window.__before === true`)).toBe(true);
      // Release any focus-crossing timer queued during the pencil mousedown now that #frame has focus again.
      await ed.clickEnd("#more");
      await ed.press("End");
      await page.evaluate(() => {
        (window as unknown as { __blurProbe: { release(): void } }).__blurProbe.release();
        return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      });
      await ed.type(" Edited here.");
      await soon(() => ed.textOf("#more")).toBe("X Edited here.");
      expect(
        await page.evaluate(() => (window as unknown as { __blurProbe: { count(): number } }).__blurProbe.count()),
        "clicking Edit while the frame has focus does not trigger blur/focus loops"
      ).toBe(0);
    } finally {
      page.off("request", asked);
      await page.evaluate(() => (window as unknown as { __blurProbe?: { stop(): void } }).__blurProbe?.stop());
    }
  });
});

test("a document deleted while it opens: the editor says there is nothing to edit here, and the note that it loads goes", async ({
  tab,
}) => {
  tab.strict = true;
  const page = tab.page;
  // The room's socket does not reach the server while the start is held: the document goes before the room's hello.
  const held = await hold(page, "closed");
  await asTester(page);
  const { address } = await s.fixture("empty");
  const id = await idOf(address);
  await page.goto(`${address}?edit`);
  await until(() => held.opened() > 0, 10_000, "the shell asks for the room");
  await until(async () => (await startNote(page)) != "", 10_000, "the note that the editor loads");
  expect((await runTool(s.root, "delete_document", { document: id })).status).toBe(200);
  held.release();
  await until(async () => /Nothing to edit here/.test(await welcome(page)), 10_000, "the editor says there is nothing to edit");
  // Nothing loads any more: the note goes (client/shell/opening.ts, ergaShell.ended).
  await soon(() => startNote(page)).toBe("");
  // The browser logs the refused start (404) and the refused sockets: the server's answer, not the page's error. They
  // come at any time from here on, so the test looks at the errors itself: any other one fails it.
  tab.strict = false;
  expect(tab.errors.filter((e) => !/status of 404|WebSocket connection to .* failed/.test(e))).toEqual([]);
});

journey("a page that keeps its view in its address, in the viewer and in the editor", () => {
  let page: Page, address: string;
  /** What the page shows: the view its switch has on, and the line of that view. */
  const shown = () =>
    docFrame(page)
      ?.evaluate(() => ({
        pressed: document.querySelector('.switch button[aria-pressed="true"]')?.textContent,
        line: [...document.querySelectorAll("#arch-grid p")].find((p) => p.getClientRects().length)?.textContent,
      }))
      .catch(() => null);
  const AWS = { pressed: "AWS", line: "ECS tasks" };
  const CF = { pressed: "Cloudflare", line: "Durable Objects" };
  const hash = () => new URL(page.url()).hash;
  const entries = () => page.evaluate(() => history.length);
  /** Clicks the middle of an element of the page, with the mouse, in the tab. */
  const clickIn = async (selector: string) => {
    const r = await docFrame(page)!.evaluate((sel) => {
      const b = document.querySelector(sel)!.getBoundingClientRect();
      return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
    }, selector);
    const at = await page.evaluate(() => document.getElementById("frame")!.getBoundingClientRect());
    await pointerOnPage(page, at.left + r.x, at.top + r.y);
    await page.mouse.click(at.left + r.x, at.top + r.y);
  };

  test("the viewer, opened at #aws, shows AWS", async ({ tab }) => {
    tab.strict = true;
    page = tab.page;
    await asTester(page);
    ({ address } = await s.fixture("hash-switch"));
    await openPage(page, `${address}#aws`);
    await soon(shown).toEqual(AWS);
    expect(hash()).toBe("#aws");
  });

  test("viewer: a click on the page's own button shows its view; the tab's address follows, with no new entry", async () => {
    const before = await entries();
    await clickIn('.switch button[data-host="cf"]');
    await soon(shown).toEqual(CF);
    await soon(hash).toBe("#cloudflare");
    await clickIn('.switch button[data-host="aws"]');
    await soon(shown).toEqual(AWS);
    await soon(hash).toBe("#aws");
    expect(await entries(), "replaceState: a replace, as at the top").toBe(before);
  });

  test("viewer: pushState of #cloudflare, then a link to #aws: each is a new place, and Back goes through them", async () => {
    const before = await entries();
    await clickIn("#push-cf");
    await soon(hash).toBe("#cloudflare");
    await soon(shown).toEqual(CF);
    await clickIn("#to-aws");
    await soon(hash).toBe("#aws");
    await soon(shown).toEqual(AWS);
    expect(await entries()).toBe(before + 2);
    await page.goBack();
    await soon(hash).toBe("#cloudflare");
    await soon(shown).toEqual(CF);
    await page.goBack();
    await soon(hash).toBe("#aws");
    await soon(shown).toEqual(AWS);
    await page.goForward();
    await soon(hash).toBe("#cloudflare");
    await soon(shown).toEqual(CF);
    // The frame's own history got nothing: no Back press does nothing.
    expect(await entries()).toBe(before + 2);
  });

  test("viewer: the tab's address changed to #aws, with no reload, shows AWS; Back shows Cloudflare again", async () => {
    await page.evaluate(() => ((window as any).__same = true));
    await page.goto(`${address}#aws`);
    await soon(shown).toEqual(AWS);
    await page.goto(`${address}#cloudflare`);
    await soon(shown).toEqual(CF);
    await page.goBack();
    await soon(hash).toBe("#aws");
    await soon(shown).toEqual(AWS);
    await page.goBack();
    await soon(hash).toBe("#cloudflare");
    await soon(shown).toEqual(CF);
    expect(await page.evaluate(() => (window as any).__same), "no reload").toBe(true);
  });

  test("editor: the pointer on the pencil starts the editor, out of sight; the pencil keeps the page's view; a click on the page's own button shows the other, with no new entry", async () => {
    await page.locator(".erga-edit-button").hover();
    await soon(() => page.evaluate(() => document.body.classList.contains("erga-editor-ready")), 10_000).toBe(true);
    expect(`${await viewing(page)} ${await where(page)}`, "still the viewer").toBe(`true ${new URL(address).pathname}`);
    await page.locator(".erga-edit-button").click();
    await soon(() => editorUp(page), 10_000).toBe(true);
    expect(await page.evaluate(() => (window as any).__same), "no reload").toBe(true);
    expect(`${await where(page)}${hash()}`).toBe(`${new URL(address).pathname}?edit#cloudflare`);
    await soon(shown).toEqual(CF);
    const before = await entries();
    await clickIn('.switch button[data-host="aws"]');
    await soon(shown).toEqual(AWS);
    await soon(hash).toBe("#aws");
    expect(await entries(), "replaceState: a replace, as at the top").toBe(before);
  });

  // Was a bug (Pete's): the page loads again for an agent's change to its script, and a canvas's camera went back to
  // a frame; then the page showed its start for a moment before the camera came back. And the editor's caret below
  // the window counted as the page's overflow: the frame moved up.
  test("editor: a canvas dragged away, its caret out of the window, stays as it is when an agent changes its script, and when the person loads the tab again: the camera, the frame, the history, on every frame the tab paints", async () => {
    // (A canvas of frames that a camera glides over, with its own script: tests/e2e/fixtures/frames.)
    const { address: canvas } = await s.fixture("frames");
    await page.goto(`${canvas}?edit`);
    const ed = editor(page, { address: canvas, dir: "", file: "" });
    await ed.loaded();
    await ed.clickEnd(".frame.current p");
    /** The camera, the page's frame in the tab, and the tab's address and entries. */
    const view = async () => ({
      camera: await ed.frame<string>(`${F}.querySelector(".canvas").style.transform`),
      frame: await ed.eval<number[]>(
        `(() => { const r = document.getElementById("frame").getBoundingClientRect(); return [r.top, r.height]; })()`
      ),
      hash: hash(),
      entries: await entries(),
    });
    const first = await view();
    // A drag from the empty canvas left of the frame, down, until the caret's line is below the window's bottom.
    const down = await ed.frame<number>(`Math.round(innerHeight - ${F}.querySelector("erga-caret").getBoundingClientRect().top + 10)`);
    const at = await ed.frameAt(),
      y = at.y + Math.round(first.frame[1] * 0.3);
    await ed.drag(at.x + 8, y, at.x + 48, y + down);
    // The address says where the camera rests, with no new entry.
    await soon(hash).toMatch(/^#1@-?[\d.]+,-?[\d.]+,[\d.]+$/);
    const before = await view();
    expect(before.camera).not.toBe(first.camera);
    expect({ ...before, camera: "", hash: "" }).toEqual({ ...first, camera: "", hash: "" });
    await ed.frame(`window.__before = true`);
    // The page loads again in a second frame: the first one shows until the new page has the same view.
    const edited = await views(page, async () => {
      const calls = await agentTurn(s, await idOf(canvas), "Glide further", [
        { tool: "edit", args: { path: "canvas.js", edits: [{ oldText: "const RHO = 1.1;", newText: "const RHO = 1.2;" }] } },
      ]);
      expect(calls.map((c) => c.status)).toEqual(["done"]);
      await soon(() => ed.frame<boolean>(`!window.__before`), 10_000).toBe(true);
      await ed.loaded();
      await soon(view).toEqual(before);
      await soon(() => page.evaluate(() => document.querySelectorAll("iframe.erga-view").length)).toBe(1);
    });
    expect(edited, "the agent's change: no frame with another view, none without the page").toMatchObject({ moved: [], empty: 0 });
    // The person loads the tab again (⌘R): the page is out of sight until its camera is where it was. The viewer's
    // word on what its bars cover comes late, after the page has loaded (a slow shell). Was a bug: the canvas got
    // "nothing covered" first, and its camera, and the address with it, moved up by half the bars' height at each ⌘R.
    await page.addInitScript(() => {
      if (window.top == window) return;
      const held: MessageEvent[] = [];
      let late = true;
      addEventListener(
        "message",
        (e) => {
          if (!late || e.data?.type != "erga-room") return;
          e.stopImmediatePropagation();
          held.push(e);
        },
        true
      );
      addEventListener("load", () =>
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            late = false;
            for (const e of held) dispatchEvent(new MessageEvent("message", { data: e.data, origin: e.origin, source: e.source }));
          })
        )
      );
    });
    const again = await views(page, async () => {
      await page.reload();
      await ed.loaded();
      await soon(view).toEqual(before);
    });
    expect(again.moved, "⌘R: no frame with another view").toEqual([]);
    // A canvas made before it had the whole window (no window.ergaInset) sits below the bars, as a page that fills
    // its window does. The caret's text is below the window's bottom, cut off by the canvas: the editor draws no
    // caret there (templates/shared/text/ui/caret.ts), which would be the page's overflow. Measured again (a resize), the page
    // still fills its window.
    await soon(() =>
      ed.frame<boolean>(
        `!${F}.querySelector("erga-caret.on") && ${F}.getSelection().getRangeAt(0).getBoundingClientRect().top > innerHeight`
      )
    ).toBe(true);
    await ed.frame(`delete window.ergaInset`);
    const size = page.viewportSize()!;
    await page.setViewportSize({ width: size.width + 40, height: size.height });
    await soon(async () => (await view()).frame[0]).toBeGreaterThan(0);
    await page.setViewportSize(size);
  });
});

journey("a document of several pages: the pencil, Back, and an agent's open_page", () => {
  let page: Page, dir: string, address: string;
  /** The editor's script fails to load while this is on. */
  let fail = false;
  const path = () => new URL(address).pathname;

  test("the editor's script fails to load: the pencil stops, the viewer says so, and the pencil tries again", async ({ tab }) => {
    tab.strict = true;
    page = tab.page;
    await page.context().route(/\/_erga\/main-[^/]*\.js/, (route) => (fail ? route.abort() : route.continue()));
    await asTester(page);
    const home = readFileSync(join(ROOT, "tests/e2e/fixtures/multi/index.html"), "utf8");
    ({ dir, address } = await fixtureWith(s, "multi", {
      "index.html": home.replace("<h1>", `<nav data-erga-noedit><a href="about.html">About</a></nav>\n    <h1>`),
      "about.html": readFileSync(join(ROOT, "tests/e2e/fixtures/multi/about.html"), "utf8").replace(
        "<h1>",
        `<nav data-erga-noedit><a href="contact.html">Contact</a></nav>\n    <h1>`
      ),
    }));
    // (With the page's place in the address: the second try loaded nothing then, as the address changed in its hash only.)
    // Block the editor script before opening the viewer so edit-boot's idle prefetch doesn't cache it ahead of the click.
    fail = true;
    await openPage(page, `${address}#place`);
    await soon(() => h1Of(page)).toBe("Field guide");
    await page.locator(".erga-edit-button").click();
    // The viewer again, the address without ?edit, and a note by the pencil.
    await soon(() => viewing(page)).toBe(true);
    await soon(() => where(page)).toBe(path());
    await soon(() =>
      page
        .locator(".erga-edit-failed")
        .textContent()
        .catch(() => "")
    ).toContain("The editor didn't load");
    expect(await page.locator(".erga-edit-failed").isVisible()).toBe(true);
    // (The script that the test stopped, as the browser reports it: on purpose.)
    await until(() => tab.errors.some((e) => /net::ERR_FAILED/.test(e)), 5000, "the browser reports the script");
    tab.errors.splice(0, tab.errors.length, ...tab.errors.filter((e) => !/net::ERR_FAILED/.test(e)));
    // The pencil again, the network back: the editor opens.
    fail = false;
    await page.locator(".erga-edit-button").click();
    await soon(async () => `${await where(page)} ${await editorUp(page)}`, 10_000).toBe(`${path()}?edit true`);
  });

  // Before, Back showed the first page with the pencil pressed and the editor's controls, but the page was the viewer's.
  test("editor, pencil off, a link to another page, then Back: the first page in the viewer, not editable, the pencil off", async () => {
    await page.locator("#btn-edit").click();
    await soon(() =>
      page.evaluate(
        () => !!document.querySelector(".erga-crumbs > .erga-here")?.checkVisibility({ visibilityProperty: true, opacityProperty: true })
      )
    ).toBe(true);
    await clickInPage(page, page.frameLocator("#frame").getByRole("link", { name: "About" }));
    await soon(async () => `${await where(page)} ${await h1Of(page)}`).toBe(`${path()}/about About us`);
    await page.goBack();
    await soon(async () => `${await where(page)} ${await h1Of(page)}`).toBe(`${path()} Field guide`);
    // What the page shows: the viewer's pencil, not pressed, and the editor's controls hidden.
    await soon(() => viewing(page)).toBe(true);
    // Typing in the page changes nothing; the pencil then opens the editor, and typing goes to the file.
    const h1 = page.frameLocator("#frame").locator("h1");
    await h1.click();
    await page.keyboard.type("X");
    await page.locator(".erga-edit-button").click();
    await soon(() => editorUp(page)).toBe(true);
    await h1.click();
    await page.keyboard.press("End");
    await page.keyboard.type("!");
    const ed = editor(page, { address, dir, file: join(dir, "index.html") });
    await soon(() => ed.disk()).toContain("<h1>Field guide!</h1>");
    expect(await h1Of(page)).toBe("Field guide!");
  });

  test("a page opened in the editor, the eye, a link to another page, then two entries back at once: the first page in the editor, its address kept", async () => {
    const link = (name: string) => clickInPage(page, page.frameLocator("#frame").getByRole("link", { name }));
    // In the editor, About opens in place: a new entry. The eye adds none, and the link in the viewer is the frame's own.
    await link("About");
    await soon(async () => `${await where(page)} ${await h1Of(page)} ${await editorUp(page)}`).toBe(`${path()}/about?edit About us true`);
    await page.locator("#btn-edit").click();
    await soon(() => viewing(page)).toBe(true);
    await link("Contact");
    await soon(async () => `${await where(page)} ${await h1Of(page)}`).toBe(`${path()}/contact Contact`);
    // Two entries back at once (the Back button's menu): the frame's history and the tab's go back together.
    await page.evaluate(() => history.go(-2));
    await soon(async () => `${await where(page)} ${await h1Of(page)} ${await editorUp(page)}`).toBe(`${path()}?edit Field guide! true`);
  });

  test("open_page, from the document's agent and from an agent outside, takes the open editor to another page", async () => {
    const id = await idOf(address);
    const calls = await agentTurn(s, id, "Take me to Contact", [
      { tool: "page", args: { op: "open_page", path: "contact.html" } },
      { text: "There." },
    ]);
    expect(calls.map((c) => `${c.name} ${c.status}`)).toEqual(["open_page done"]);
    await soon(async () => `${await where(page)} ${await editorUp(page)} ${await editing(page)}`).toBe(
      `${path()}/contact?edit true contact.html`
    );
    const { token } = await newToken(s.root, { label: "Shell journey" });
    const back = await runTool(s.root, "open_page", { document: id, path: "about" }, { token });
    expect(back.ok).toBe(true);
    expect(textOf(back.result).startsWith("Opened about.html")).toBe(true);
    await soon(async () => `${await where(page)} ${await editorUp(page)}`).toBe(`${path()}/about?edit true`);
  });

  // Was a bug (Pete's on iPhone, 402 px): following a link to a subpage while the first page's editor was still
  // syncing (before data-erga-editing attached) navigated the frame natively, updating meta[erga-page] while leaving
  // shell.pagePath on index.html and trapping the subpage in an infinite erga-reload loop.
  test("following a link to a subpage at phone width before the editor finishes attaching switches in place and loads the frame once", async () => {
    const prev = page.viewportSize()!;
    await page.setViewportSize({ width: 402, height: 714 });
    let holdSync = true;
    let releaseSync = () => {};
    const heldSync = new Promise<void>((r) => (releaseSync = r));
    const heldStart = await holdLoads(page, /\/api\/start\b/);
    await page.routeWebSocket(/\/api\/room\b/, (ws) => {
      const server = ws.connectToServer();
      server.onMessage((m) => {
        if (typeof m != "string" && holdSync) void heldSync.then(() => ws.send(m));
        else ws.send(m);
      });
    });
    const aboutLoads: string[] = [];
    const contactLoads: string[] = [];
    const onReq = (r: { url(): string; resourceType(): string }) => {
      if (r.resourceType() != "document") return;
      if (/\/about\.html(\?|$)/.test(r.url())) aboutLoads.push(r.url());
      if (/\/contact\.html(\?|$)/.test(r.url())) contactLoads.push(r.url());
    };
    page.on("request", onReq);
    try {
      await page.goto(`${address}?edit`);
      await until(() => page.evaluate(() => document.body.classList.contains("erga-editor-ready")), 10_000, "shell ready");
      const aboutLink = page.frameLocator("#frame").getByRole("link", { name: "About" });
      await aboutLink.waitFor({ state: "visible", timeout: 10_000 });
      expect(
        await docFrame(page)!.evaluate(() => document.documentElement.hasAttribute("data-erga-editing")),
        "the first page has not attached yet while room sync is held"
      ).toBe(false);
      await aboutLink.click();
      holdSync = false;
      releaseSync();
      heldStart.release();
      await soon(async () => `${await where(page)} ${await editorUp(page)} ${await editing(page)} ${await h1Of(page)}`, 10_000).toBe(
        `${path()}/about?edit true about.html About us`
      );
      expect(aboutLoads.length, "the subpage frame loads once, with no reload loop").toBe(1);
      // Native frame navigation (as from a page script or a click before erga-mode) also syncs pagePath and loads once.
      await docFrame(page)!.evaluate(() => location.assign("contact.html"));
      await soon(async () => `${await where(page)} ${await editorUp(page)} ${await editing(page)}`, 10_000).toBe(
        `${path()}/contact?edit true contact.html`
      );
      expect(contactLoads.length, "native frame navigation loads the target page once").toBe(1);
    } finally {
      holdSync = false;
      releaseSync();
      heldStart.release();
      page.off("request", onReq);
      await page.setViewportSize(prev);
    }
  });
});

journey("a deck in the editor", () => {
  let ed: Editor;
  const THIRD = `
    # Third slide

    The last one.
  `;

  /** From now on, the page keeps the words the shell tells it. */
  const watch = () =>
    ed.frame(
      `(() => { window.__said = []; addEventListener("message", (e) => { const t = e.data?.type; if (t == "erga-mode") __said.push(e.data.mode); else if (t == "erga-test-mark") __said.push("mark"); }); return true; })()`
    );
  /** The words the page got since `watch`, up to a mark the shell sends after all it has to do now. */
  const said = async (): Promise<string[]> => {
    await ed.frame(`(() => { __said = __said.filter((w) => w != "mark"); return true; })()`);
    await ed.eval(
      `new Promise((done) => setTimeout(() => { document.getElementById("frame").contentWindow.postMessage({ type: "erga-test-mark" }, "*"); done(true); }))`
    );
    await soon(() => ed.frame<boolean>(`__said.includes("mark")`)).toBe(true);
    return ed.frame<string[]>(`__said.slice(0, __said.indexOf("mark"))`);
  };
  /** The page's editor runs. */
  const runs = () => ed.frame<boolean>(`${F}.documentElement.hasAttribute("data-erga-editing")`);

  test("opening the editor needs no edit key: it starts immediately with zero /api/key requests, and a late frame hands focus cleanly to the agent box", async ({
    tab,
  }) => {
    let keyCalls = 0;
    await tab.page.route("**/api/key*", (r) => {
      keyCalls++;
      return r.fulfill({ status: 500, body: "no" });
    });
    // Hold the fresh pages-origin document until the shell calls frame.focus(), triggering Blink's late-OOPIF
    // window focus crossing (113b21ab), and verify viewer-frames.ts performs exactly one handoff without looping.
    await tab.page.addInitScript(() => {
      if (window.top != window) return;
      let blurs = 0;
      const origBlur = HTMLIFrameElement.prototype.blur;
      HTMLIFrameElement.prototype.blur = function () {
        blurs++;
        (window as unknown as Record<string, number>).__lateBlurs = blurs;
        return origBlur.apply(this);
      };
    });
    const shellOrigin = new URL(s.root).origin;
    let releaseFrame!: () => void;
    const frameHeld = new Promise<void>((r) => (releaseFrame = r));
    let heldOnce = false;
    await tab.page.route("**/*", async (route) => {
      const url = route.request().url();
      if (!heldOnce && url.startsWith("http") && new URL(url).origin != shellOrigin && route.request().resourceType() == "document") {
        heldOnce = true;
        await frameHeld;
      }
      await route.fallback();
    });
    const opening = openEditor(tab, s, "deck");
    await until(() => tab.page.evaluate(() => document.activeElement?.id == "frame").catch(() => false), 10_000, "shell focuses frame");
    releaseFrame();
    ed = await opening;
    expect(await runs()).toBe(true);
    expect(keyCalls).toBe(0);
    expect((await ed.alerts()).view).toBe("none");
    await tab.page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    expect(
      await tab.page.evaluate(() => (window as unknown as Record<string, number>).__lateBlurs ?? 0),
      "late frame triggers exactly one focus handoff without looping"
    ).toBe(1);
    await clickOn(tab.page, "#agent-fab");
    await soon(() => tab.page.locator("#agent-input").isVisible()).toBe(true);
    await clickOn(tab.page, "#agent-input");
    await tab.page.keyboard.type("Focus check");
    await soon(() => tab.page.inputValue("#agent-input")).toBe("Focus check");
    await tab.page.fill("#agent-input", "");
    await clickOn(tab.page, "#agent-close");
    await soon(() => tab.page.evaluate(() => !document.body.classList.contains("agent-open"))).toBe(true);
    await ed.clickEnd(".current h1");
    tab.strict = true;
  });

  test("full screen: the page's editor stops, and the arrows step the deck; out of full screen it runs again", async () => {
    await watch();
    await ed.page.locator("#btn-full").click();
    await soon(() => ed.eval<boolean>(`document.documentElement.classList.contains("erga-full")`)).toBe(true);
    expect(await said()).toEqual(["standby"]);
    await soon(runs).toBe(false);
    await ed.press("ArrowRight");
    await soon(() => ed.eval<string>(`location.hash`)).toBe("#2");
    await ed.page.evaluate(() => document.exitFullscreen());
    await soon(runs).toBe(true);
    expect(await said()).toEqual(["standby", "edit"]);
  });

  test("a pinch, a swipe and the keys on the deck: each time the input stops, nothing on the screen changes", async () => {
    const r = await ed.eval<{ x: number; y: number }>(
      `(() => { const r = document.getElementById("frame").getBoundingClientRect(); return { x: r.left + r.width * 0.3, y: r.top + r.height * 0.5 }; })()`
    );
    for (const history of [
      [{ pinch: -4, at: r }],
      [{ swipe: { x: 80, y: 40 }, at: r }],
      [{ key: "Equal" }, { pinch: 4, steps: 3, at: r }],
    ] satisfies Input[][])
      expect(await stillAfter(ed.page, history), JSON.stringify(history)).toEqual({ pixels: 0, places: [] });
    await ed.press("ControlOrMeta+Digit0");
    await soon(() => ed.eval<string>(`document.documentElement.style.getPropertyValue("--erga-zoom") || "1"`)).toBe("1");
  });

  test("at slide 3, a reload of the tab opens the editor at slide 3; the tab's address says #3", async ({ tab }) => {
    // Escape: the keys go to the page, and its arrows move between slides.
    await ed.press("Escape");
    await ed.press("ArrowRight");
    await ed.shows(THIRD);
    await soon(() => ed.eval<string>(`location.hash`)).toBe("#3");
    await tab.page.reload();
    await ed.loaded();
    await ed.shows(THIRD);
    expect(await ed.eval<string>(`location.hash`)).toBe("#3");
    expect(await ed.eval<string>(`location.search`)).toBe("?edit");
  });

  test("the editor's own reload of the page keeps slide 3, and the caret where it was", async () => {
    await ed.clickEnd(".current h1");
    await ed.shows(`
      # Third slide|

      The last one.
    `);
    await ed.frame(`window.__before = true`);
    // The page made afresh, as for a change the editor can't patch in: it loads again, in a new window.
    await ed.frame(`ergaFrame.page.render()`);
    await soon(() => ed.frame<boolean>(`!window.__before`)).toBe(true);
    await ed.idle();
    await ed.shows(`
      # Third slide|

      The last one.
    `);
    expect(await ed.eval<string>(`location.hash`)).toBe("#3");
  });

  test("a slides page fills the window: its frame stays below the bars, with no room added", async ({ tab }) => {
    const slides = await openEditor(tab, s, "slides");
    await soon(() => slides.eval<boolean>(`document.documentElement.classList.contains("erga-fills")`)).toBe(true);
    // (The frame moves below the bars as the page says that it fills the window.)
    await soon(async () => {
      const b = await bars(tab.page);
      return { below: b.frame >= b.bottom, toTheEnd: b.height == (await slides.eval<number>(`innerHeight`)) - b.frame };
    }).toEqual({ below: true, toTheEnd: true });
    expect(await slides.frame<string>(`getComputedStyle(${F}.documentElement).paddingTop`)).toBe("0px");
    expect(await slides.frame<string>(`getComputedStyle(${F}.documentElement).paddingBottom`)).toBe("0px");
  });
});

// Pete's (10 Dec): a long document opened in the editor, scrolled at once, went back to its top a few seconds later.
// The page comes from the loader's location.reload(), so the browser restored the loader's place (0, 0) at the page's
// load event, which a picture or a web font can hold back for seconds: a place that a script set before then (the
// page's own, a find, a link to a part) went, and only input that scrolled stopped the browser (page-view.ts, initView).
journey("a long page whose load event comes late: the place before it stays", () => {
  let page: Page, frame: Frame;
  /** A copy of the long page with a picture that the test holds (so its load event waits), open in the editor. */
  const openLate = async (hash = "") => {
    const { address } = await fixtureWith(s, "long", {
      "index.html": readFileSync(join(ROOT, "tests/e2e/fixtures/long/index.html"), "utf8").replace(
        "</main>",
        '<img id="late" src="late.svg" width="10" height="10" alt=""></main>'
      ),
      "late.svg": '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>',
    });
    const picture = await holdLoads(page, new RegExp(`/d/${await idOf(address)}/files/late\\.svg`));
    await page.goto(`${address}?edit${hash}`, { waitUntil: "commit" });
    frame = (await until(
      async () => {
        const f = docFrame(page);
        const up = await f
          ?.evaluate(
            () =>
              document.readyState != "loading" &&
              !!document.getElementById("p41") &&
              getComputedStyle(document.documentElement).visibility == "visible"
          )
          .catch(() => false);
        return up ? f! : null;
      },
      10_000,
      "the page shows, before its load event"
    ))!;
    expect(await frame.evaluate(() => document.readyState), "the picture holds the load event").toBe("interactive");
    // Each frame the page paints, its place: from here to the end of the step.
    await frame.evaluate(() => {
      const w = window as any;
      w.__places = [];
      (function log() {
        w.__places.push(scrollY);
        requestAnimationFrame(log);
      })();
    });
    return picture;
  };
  /** The picture comes, the page's load event, the editor's start, then 20 frames: the places the page painted since `from`. */
  const placesAfterLoad = async (picture: { release: () => void }, from: number) => {
    picture.release();
    await until(() => editorUp(page), 10_000, "the editor starts");
    return frame.evaluate(async (from) => {
      await new Promise((r) => (document.readyState == "complete" ? r(0) : addEventListener("load", r, { once: true })));
      await new Promise((r) => {
        let n = 20;
        const f = () => (--n ? requestAnimationFrame(f) : r(0));
        f();
      });
      // (The same document: one that loaded again has no list.)
      return ((window as any).__places as number[]).slice(from);
    }, from);
  };
  const rest = async () => {
    let last = -1;
    await until(
      async () => {
        const was = last;
        last = await frame.evaluate(() => new Promise<number>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(scrollY)))));
        return was == last;
      },
      5000,
      "the scroll rests"
    );
    return last;
  };

  test("a script puts the page down before its load event: through the load and the editor's start, it stays there", async ({ tab }) => {
    page = tab.page;
    await asTester(page);
    const picture = await openLate();
    const at = await frame.evaluate(() => {
      scrollTo(0, 1200);
      return { y: scrollY, painted: (window as any).__places.length };
    });
    expect(at.y).toBe(1200);
    const places = await placesAfterLoad(picture, at.painted);
    expect(places.length, "the same page, painted on").toBeGreaterThan(20);
    expect(
      places.filter((y) => Math.abs(y - 1200) > 1),
      "every frame shows the place"
    ).toEqual([]);
  });

  test("the wheel before the load event (the browser's own input): through the load and the editor's start, the page stays there", async () => {
    const picture = await openLate();
    const box = await page.evaluate(() => document.getElementById("frame")!.getBoundingClientRect().toJSON());
    await pointerOnPage(page, box.left + box.width / 2, box.top + 400);
    for (let i = 0; i < 6; i++) await page.mouse.wheel(0, 200);
    const y = await rest();
    expect(y).toBeGreaterThan(600);
    const painted = await frame.evaluate(() => (window as any).__places.length);
    const places = await placesAfterLoad(picture, painted);
    expect(
      places.filter((p) => Math.abs(p - y) > 1),
      "every frame shows the place"
    ).toEqual([]);
  });

  test("a link to a part (#s3) opens the page at that part, also when its load event comes late", async () => {
    const picture = await openLate("#s3");
    await placesAfterLoad(picture, 0);
    const top = await frame.evaluate(() => document.getElementById("s3")!.getBoundingClientRect().top);
    expect(top, "the part's heading at the window's top").toBeGreaterThanOrEqual(-1);
    expect(top).toBeLessThan(80);
  });

  test("the person scrolls, then loads the tab again: the page opens where it was", async () => {
    const box = await page.evaluate(() => document.getElementById("frame")!.getBoundingClientRect().toJSON());
    await pointerOnPage(page, box.left + box.width / 2, box.top + 400);
    for (let i = 0; i < 4; i++) await page.mouse.wheel(0, 200);
    const y = await rest();
    await page.reload();
    await until(() => editorUp(page), 10_000, "the editor starts again");
    frame = docFrame(page)!;
    expect(Math.abs((await rest()) - y), `the place (${y})`).toBeLessThanOrEqual(1);
  });
});
