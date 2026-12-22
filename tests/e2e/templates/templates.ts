// Helpers for the templates' journeys: documents made from a template, opened in the viewer or the editor, and the
// step controls over a presentation, which the page draws itself (templates/shared/steps/ui/steps.ts: <erga-steps>'s shadow root).
// The document's page runs in the tab's frame (#frame), on the document's own origin: `inPage` evaluates in it.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Frame, Page } from "playwright-core";
import { SIGN } from "../helpers/drops";
import { ROOT } from "../helpers/env";
import { agentClosed, expect, goto, journey, settle, test, until, type Server, type Tab } from "../helpers/fixtures";
import { idOf, runTool } from "../helpers/tools";
import { play } from "../viewer/frames";
import { hold } from "../helpers/hold";
import { clickInPage, pointerOnPage, pressOn } from "../helpers/press";

/** Makes a document from a template (/new?template=<id>): the answer's status, and the document's address (no ?edit). */
export async function newDoc(server: Server, template: string) {
  const r = await fetch(`${server.root}/new?template=${template}`, { redirect: "manual" });
  const location = r.headers.get("location") ?? "";
  return { status: r.status, address: server.root + location.replace(/[?&]edit=?$/, "") };
}

/** The object editor must leave a modified click on a link to Erga, even over a draggable object. */
export function linkJourney(server: Server, template: string, oldText: string, insert: (link: string) => string, selected: string) {
  journey(`${template} links in edit mode`, () => {
    test("⌘-click opens another page in the editor, with Shift in a new tab, without selecting the object", async ({ tab }) => {
      const { page } = tab;
      const { address } = await newDoc(server, template);
      const document = await idOf(address);
      const newText = insert('<a href="details.html"><strong>Details</strong></a>');
      expect((await runTool(server.root, "edit", { document, path: "index.html", edits: [{ oldText, newText }] })).ok).toBe(true);
      expect((await runTool(server.root, "write", { document, path: "details.html", content: "<h1>Further reading</h1>" })).ok).toBe(true);
      await openTab(tab, address + "?edit", { width: 1200, height: 800 });
      await editorReady(page);
      const frame = page.frameLocator("#frame");
      const label = frame.locator("body a strong");
      const [opened] = await Promise.all([
        page.context().waitForEvent("page"),
        clickInPage(page, label, { modifiers: ["ControlOrMeta", "Shift"] }),
      ]);
      await expect.poll(() => opened.url()).toBe(address + "/details");
      await opened.close();
      expect(await frame.locator(selected).count()).toBe(0);
      if (template == "canvas") {
        await clickInPage(page, label);
        await expect.poll(() => frame.locator(selected).count()).toBe(4);
        expect(page.url().split("#")[0]).toBe(address + "?edit");
      }
      await clickInPage(page, label, { modifiers: ["ControlOrMeta"] });
      await expect.poll(() => page.url()).toBe(address + "/details?edit");
    });
  });
}

/**
 * Opens a URL in the journey's tab, as someone who keeps the agent pane closed (it opens by itself in the editor
 * otherwise, and the page slides over), at a window size; the page's errors fail the step.
 */
export async function openTab(tab: Tab, url: string, size?: { width: number; height: number }) {
  tab.strict = true;
  const page = tab.page;
  if (size) await page.setViewportSize(size);
  await agentClosed(page);
  await goto(page, url);
  await settle(page);
}

/** Evaluates an expression in the document's page; null while the page loads. */
export async function inPage<T = any>(page: Page, expr: string): Promise<T> {
  const f = pageFrame(page);
  return (f ? await f.evaluate(expr).catch(() => null) : null) as T;
}

/** The document's page: the viewer's frame on the document's own origin, if it is there. */
export function pageFrame(page: Page): Frame | undefined {
  const shell = page.url().startsWith("http") ? new URL(page.url()).origin : "";
  return page.frames().find((f) => {
    if (f.parentFrame() != page.mainFrame() || !f.url().startsWith("http")) return false;
    const u = new URL(f.url());
    return u.origin != shell && !u.pathname.startsWith("/_erga/") && u.pathname != "/erga-clear";
  });
}

/** The editor is in and ready, with its half in the page (a click before that loses the caret to its start). */
export const editorReady = (page: Page) =>
  until(
    async () =>
      (await page.evaluate(
        () => document.body.classList.contains("erga-editor-ready") && document.body.classList.contains("erga-editing")
      )) && (await inPage<boolean>(page, "!!window.ergaFrame?.page")),
    10_000,
    "the editor is ready"
  );

/**
 * What Erga put in the page: whether the page fetched room sync's build and the text editor's build (the text editor:
 * where people type in the page's text, never on a page with an editor of its own, which says so with
 * ergaEditor.register), and how many inline scripts of Erga's the page has (one).
 */
export const ergaScripts = (page: Page) =>
  inPage<{ room: boolean; text: boolean; inline: number }>(
    page,
    `(() => {
  const got = performance.getEntriesByType("resource").map((e) => new URL(e.name).pathname);
  const has = (start) => got.some((p) => p.startsWith(start) && p.endsWith(".js"));
  return { room: has("/_erga/frame-"), text: has("/_erga/text-"), inline: document.querySelectorAll("script[data-erga]:not([src]):not([type])").length };
})()`
  );

export type Bar = {
  shown: boolean;
  at: string;
  back: boolean;
  next: boolean;
  open: boolean;
  items: { n: string; label: string; current: boolean; img: string; drawn: number; wide: number; first: boolean }[];
};

/** The step controls in the page (<erga-steps>'s shadow root), as an expression in the page. */
const CONTROLS = `document.querySelector("erga-steps")?.shadowRoot`;

/** The step controls: shown, the step they say, back and forward off, the list open, and its steps. */
export const bar = async (page: Page): Promise<Bar> =>
  (await inPage<Bar>(
    page,
    `(() => {
  const c = ${CONTROLS}, b = c?.querySelector(".bar"), panel = c?.querySelector(".panel");
  return { shown: !!b && !b.hidden && getComputedStyle(b).visibility != "hidden" && b.getClientRects().length > 0, at: b?.querySelector(".at").textContent ?? "",
    back: !!b?.querySelector(".back")?.disabled, next: !!b?.querySelector(".next")?.disabled, open: !!panel && !panel.hidden,
    items: [...(panel?.querySelectorAll(".step") ?? [])].map((el) => { const img = el.querySelector("img"); return { n: el.querySelector(".name b").textContent, label: el.querySelector(".name span").textContent, first: el.parentElement.classList.contains("first"),
      current: el.getAttribute("aria-current") == "step", img: img?.src ?? "", drawn: img?.complete ? img.naturalWidth : 0, wide: img?.clientWidth ?? 0 }; }) };
})()`
  )) ?? { shown: false, at: "", back: false, next: false, open: false, items: [] };

/** Clicks one of the step controls (".next", ".back", ".toggle"; ".step" with `n`: the list's step n) by script. */
export const clickOn = (page: Page, selector: string, n = 0) =>
  inPage(page, `(${CONTROLS}.querySelectorAll(${JSON.stringify(selector)})[${n}].click(), true)`);

/** Whether one of the step controls shows (takes room on the page). */
export const controlShown = (page: Page, selector: string) =>
  inPage<boolean>(page, `${CONTROLS}.querySelector(${JSON.stringify(selector)}).getClientRects().length > 0`);

/** The bar in full screen: on top where it is (its counter's middle hits it), and faded while the pointer is still. */
export const fullBar = (page: Page) =>
  inPage<{ over: boolean; still: boolean }>(
    page,
    `(() => { const c = ${CONTROLS}, b = c.querySelector(".bar"), r = c.querySelector(".at").getBoundingClientRect();
    return { over: !!c.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest(".bar"), still: b.classList.contains("still") }; })()`
  );

/** Gives one of the step controls the focus, as a click on it would. */
export const focusOn = (page: Page, selector: string) =>
  inPage(page, `(${CONTROLS}.querySelector(${JSON.stringify(selector)}).focus(), true)`);

/** Scrolls the list to its step n. */
export const scrollToStep = (page: Page, n: number) =>
  inPage(page, `(${CONTROLS}.querySelectorAll(".step")[${n}]?.scrollIntoView({ block: "nearest" }), true)`);

/** Where the document's frame sits in the tab (to turn a point in the page into one for the mouse). */
export const frameAt = (page: Page) =>
  page.evaluate(() => {
    const r = document.getElementById("frame")!.getBoundingClientRect();
    return { x: r.left, y: r.top };
  });

/** The same trackpad burst on the surface and its tools. Undo each move so the journey keeps its view. */
export async function wheelOnTools(page: Page, selector: string) {
  const frame = await frameAt(page);
  const camera = () =>
    inPage<number[]>(page, `(({a,e,f}) => [a,e,f])(new DOMMatrix(getComputedStyle(document.querySelector(".board, .canvas")).transform))`);
  const [scale, left, top] = await camera();
  const button = await page.frameLocator("#frame").locator(selector).first().boundingBox();
  expect(button).toBeTruthy();
  for (const at of [
    { x: 700, y: 420 },
    { x: Math.round(button!.x + button!.width / 2), y: Math.round(button!.y + button!.height / 2) },
  ]) {
    await pointerOnPage(page, at.x, at.y);
    await play(page, [{ swipe: { x: 8, y: 12 }, at }]);
    await expect.poll(async () => near((await camera()).slice(1), [left - 8, top - 12])).toBe(true);
    await page.mouse.wheel(-8, -12);
    await expect.poll(async () => near((await camera()).slice(1), [left, top])).toBe(true);
    const k = Math.exp(12 * 0.008),
      x = at.x - frame.x,
      y = at.y - frame.y;
    await play(page, [{ pinch: -4, steps: 3, at }]);
    const [z, l, t] = await camera();
    expect(z / scale).toBeCloseTo(k, 4);
    expect(near([l, t], [x + (left - x) * k, y + (top - y) * k])).toBe(true);
    await play(page, [{ pinch: 12, steps: 1, at }]);
    await settle(page);
    const back = await camera();
    expect(back[0]).toBeCloseTo(scale, 4);
    expect(near(back.slice(1), [left, top])).toBe(true);
  }
}

/** Where one of the step controls is in the tab (the middle of it), for the mouse. */
export async function controlAt(page: Page, selector: string) {
  const f = await frameAt(page);
  const r = await inPage<{ x: number; y: number }>(
    page,
    `(() => { const r = ${CONTROLS}.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`
  );
  return { x: f.x + r.x, y: f.y + r.y };
}

/**
 * Presses one of the step controls with the mouse: a person's press, which lets the browser give full screen. It does
 * not wait for the page after it.
 */
export async function pressControl(page: Page, selector: string) {
  const at = await controlAt(page, selector);
  await dragTo(page, at, at, true, 1);
}

/** Waits until the controls say step n + 1 of `of`, and the page says step n. */
export const atStep = (page: Page, n: number, of: number, what = `step ${n + 1} of ${of}`) =>
  until(
    async () => (await bar(page)).at == `${n + 1} / ${of}` && (await inPage<number>(page, "window.ergaSteps?.current()")) == n,
    5000,
    what
  );

const RAW = { End: 35, Home: 36, ArrowLeft: 37, ArrowRight: 39 } as const;
/**
 * A key as DevTools sends it, with no editing command attached: Playwright on a Mac turns End and the arrows into
 * the Mac's own commands (End scrolls and does not move the caret), as tests/e2e/helpers/editor.ts says.
 */
export async function rawKey(page: Page, key: keyof typeof RAW) {
  const cdp = await page.context().newCDPSession(page);
  const k = { key, code: key, windowsVirtualKeyCode: RAW[key] };
  await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...k });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...k });
  await cdp.detach();
}

/**
 * Fingers on the tab (Chromium's touch input): they go down at `at`, spread by `by` (the first to the right, the
 * others to the left) and go up. A frame later the page has taken it.
 */
export async function touch(page: Page, at: { x: number; y: number }[], by = 0) {
  const cdp = await page.context().newCDPSession(page);
  const points = (d: number) => at.map((p, id) => ({ x: p.x + (id ? -d : d), y: p.y, id }));
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: points(0) });
  if (by) for (const d of [by / 2, by]) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: points(d) });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await cdp.detach();
  await page.evaluate(() => new Promise(requestAnimationFrame));
}

/** Clicks just inside the end of the text of the first visible element that matches `selector` in the page. */
export async function clickTextEnd(page: Page, selector: string, back = 2) {
  const f = await frameAt(page);
  const r = await inPage<{ x: number; y: number }>(
    page,
    `(() => { const g = document.createRange(); g.selectNodeContents([...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => e.offsetParent)); const r = g.getBoundingClientRect(); return { x: r.right - ${back}, y: r.top + r.height / 2 }; })()`
  );
  await pointerOnPage(page, f.x + r.x, f.y + r.y);
  await page.mouse.click(f.x + r.x, f.y + r.y);
  await settle(page);
}

/**
 * A drag from one point of the tab to another, on a talk (on a chip of the strip, on a stop off its text, on an image)
 * or a deck. `framed`: the page is in Erga's frame, which has the pointer first. It does not wait for the page after it.
 */
export async function dragTo(page: Page, from: { x: number; y: number }, to: { x: number; y: number }, framed = true, steps = 4) {
  if (framed) await pointerOnPage(page, from.x, from.y);
  else await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps });
  await page.mouse.up();
}

/**
 * A click in the page away from its text, and nothing selected: the page has the keys. (`count`: 2 a double click.)
 * `drawn`: and waits until the tab has drawn what the click did (not needed before a line that polls for it).
 */
export async function clickAway(page: Page, x: number, y: number, count = 1, drawn = true) {
  const f = await frameAt(page);
  await pointerOnPage(page, f.x + x, f.y + y);
  await page.mouse.click(f.x + x, f.y + y, { clickCount: count });
  if (drawn) await settle(page);
}

/** The deck editor's controls in the page (templates/shared/deck: <deck-editor>'s shadow root), as an expression in the page. */
const DECK = `document.querySelector("deck-editor")?.shadowRoot`;
/**
 * Presses one of the deck editor's controls (the first that shows and matches `selector`) with the mouse. (Its bars
 * stay where they are.) `drawn`: as clickAway's.
 */
export async function pressDeck(page: Page, selector: string, drawn = true) {
  const at = `(() => { const e = [...(${DECK}?.querySelectorAll(${JSON.stringify(selector)}) ?? [])].find((e) => e.getClientRects().length); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`;
  await until(async () => !!(await inPage(page, at)), 5000, `the deck editor shows ${selector}`);
  const r = await inPage<{ x: number; y: number }>(page, at);
  await clickAway(page, r.x, r.y, 1, drawn);
}
/** "page" while the page is full screen, the frame over all of it. */
export const full = (page: Page) =>
  page.evaluate(() =>
    document.fullscreenElement == document.documentElement && document.documentElement.classList.contains("erga-full") ? "page" : ""
  );

/**
 * Escape in full screen is the browser's own: a key that DevTools sends never reaches it, so this does what the
 * browser does with it (document.exitFullscreen).
 */
export const escape = (page: Page) => page.evaluate(() => document.exitFullscreen());

/** The frame fills the window, in full screen (not a scrolling page's frame, which starts at the window's top too). */
export const fills = (page: Page) =>
  page.evaluate(() => {
    const r = document.getElementById("frame")!.getBoundingClientRect();
    return (
      document.documentElement.classList.contains("erga-full") &&
      r.left == 0 &&
      r.top == 0 &&
      r.width == innerWidth &&
      r.height == innerHeight
    );
  });

/** The sign for dragged files on the page: its parts, each with its text and its box in the page's window. */
export const sign = (page: Page) => inPage<{ part: string; box: number[] }[]>(page, SIGN);
/** The page's images: where each is written (its parent's class), its style, its box on the screen, and whether it has loaded. */
export const pictures = (page: Page) =>
  inPage<{ src: string; in: string; style: string; box: number[]; loaded: boolean }[]>(
    page,
    `[...document.querySelectorAll("img")].map((i) => { const r = i.getBoundingClientRect(); return { src: i.getAttribute("src"), in: i.parentElement.className.split(" ")[0], style: i.getAttribute("style"), box: [r.left, r.top, r.width, r.height].map(Math.round), loaded: i.complete && i.naturalWidth > 0 }; })`
  );
/** The browser logs an error for each image that its element asked for before its bytes were there: no other error. */
export const expected = (tab: Tab) =>
  tab.errors.splice(0, tab.errors.length, ...tab.errors.filter((e) => !/Failed to load resource/.test(e)));
/** Two boxes are the same, to a pixel. */
export const near = (a: number[], b: number[]) => a.length == b.length && a.every((n, i) => Math.abs(n - b[i]) <= 1.5);

/**
 * Calls `export_document` (`format: "pdf"`), fetches the returned `/d/<id>/export.pdf` URL from the real server, and
 * returns `{ status, contentType, disposition, filename, bytes, pages, box }` (page count and first MediaBox in points).
 */
export async function exportPdfCheck(s: Server, id: string, page?: string) {
  const tool = await runTool<{ format: string; url: string; filename: string; page: string }>(s.root, "export_document", {
    document: id,
    format: "pdf",
    ...(page ? { page } : {}),
  });
  if (!tool.ok || !tool.result) throw new Error(`export_document failed: ${tool.status} ${tool.error}`);
  const res = await fetch(tool.result.url);
  const bytes = new Uint8Array(await res.arrayBuffer());
  const latin1 = new TextDecoder("latin1").decode(bytes);
  const pages = [...latin1.matchAll(/\/Type\s*\/Page\b(?!s)/g)].length;
  const mb = /\/MediaBox\s*\[\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\]/.exec(latin1);
  const box = mb ? [Number(mb[3]) - Number(mb[1]), Number(mb[4]) - Number(mb[2])] : null;
  const disp = res.headers.get("content-disposition") ?? "";
  const filename = /filename="([^"]+)"/.exec(disp)?.[1] ?? "";
  return {
    tool: tool.result,
    status: res.status,
    contentType: res.headers.get("content-type"),
    disposition: disp,
    filename,
    header: latin1.slice(0, 5),
    eof: latin1.trimEnd().endsWith("%%EOF"),
    size: bytes.byteLength,
    bytes,
    pages,
    box,
  };
}

/**
 * A template's files at `site` (an address with no server behind it), as a plain server gives them: each page as it
 * is, and Erga's shared parts at their paths there (/erga/<path>, and the builds they send on to). The page's text
 * names no server. Nothing comes from Google's fonts.
 */
export async function servedAsItIs(page: Page, s: Server, site: string, written = (html: string) => html) {
  await page.route(/^https:\/\/fonts\.(googleapis|gstatic)\.com\//, (r) => r.abort());
  await page.route(`${site}**`, async (r) => {
    const path = new URL(r.request().url()).pathname;
    if (/^\/_?erga\//.test(path)) {
      const res = await fetch(s.root + path);
      return r.fulfill({
        status: res.status,
        contentType: res.headers.get("content-type") ?? "text/javascript",
        body: Buffer.from(await res.arrayBuffer()),
      });
    }
    const [template, file = "index.html"] = new URL(r.request().url()).pathname.slice(1).split("/");
    try {
      const body = readFileSync(join(ROOT, "templates", template, file || "index.html"));
      return r.fulfill({
        contentType: file.endsWith(".js") ? "text/javascript" : "text/html",
        body: file.endsWith(".html") ? written(String(body)) : body,
      });
    } catch {
      return r.fulfill({ status: 404, body: "" });
    }
  });
}

type Drawn = { t: number; top: number; bottom: number; places: number[]; shimmer: boolean; came: boolean };

/**
 * Documents' New, opened while the person's templates are slow: the page loads with every list_documents answer held,
 * New opens, and they come 800 ms later. Each frame from the open until 500 ms after they come: whether more than 10
 * came before them, and tiles shimmered on each of those; the most the dialog's top or a built-in template moved (in
 * px), and whether that was 1 px at most; whether the bottom edge ever moved up.
 */
export async function slowFirstOpen(tab: Tab, url: string) {
  const page = tab.page;
  const slow = await hold(page, { url: /\/api\/tools\/list_documents/ }, { loads: true, answers: true });
  await openTab(tab, url);
  await page.evaluate(() => {
    const w = window as unknown as { __frames: Drawn[]; __cameAt?: number };
    w.__frames = [];
    const dialog = document.querySelector("#erga-new-dialog")!;
    const frame = (t: number) => {
      if (dialog.matches(":modal")) {
        const box = dialog.getBoundingClientRect();
        const ghost = dialog.querySelector(".erga-new-ghost b");
        const came = !!dialog.querySelector(".erga-new-own a[data-from]");
        const places = [...dialog.querySelectorAll("a[data-template]")].flatMap((a) => {
          const r = a.getBoundingClientRect();
          return [r.left, r.top];
        });
        const shimmer = !!ghost?.checkVisibility() && getComputedStyle(ghost, "::before").animationName == "erga-ghost";
        w.__frames.push({ t, top: box.top, bottom: box.bottom, places, shimmer, came });
        if (came) w.__cameAt ??= t;
      }
      if (w.__cameAt == null || t - w.__cameAt < 500) requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  });
  await pressOn(page, "header .erga-new-btn");
  const frames = () => page.evaluate(() => (window as unknown as { __frames: Drawn[] }).__frames);
  const since = async (from: (f: Drawn[]) => Drawn | undefined, ms: number) => {
    const f = await frames();
    const at = from(f);
    return !!at && f.at(-1)!.t - at.t >= ms;
  };
  await until(() => since((f) => f[0], 800), 10_000, "800 ms of the open dialog");
  await slow.end();
  await until(() => since((f) => f.find((x) => x.came), 500), 10_000, "500 ms after the person's own come");
  const drawn = await frames();
  const before = drawn.filter((f) => !f.came);
  const moved = (f: Drawn) => Math.max(Math.abs(f.top - drawn[0].top), ...f.places.map((p, i) => Math.abs(p - drawn[0].places[i])));
  const most = Math.max(...drawn.map(moved));
  return {
    frames: before.length > 10,
    shimmer: before.every((f) => f.shimmer),
    moved: most,
    steady: most <= 1,
    up: drawn.some((f, i) => i > 0 && f.bottom < drawn[i - 1].bottom - 0.5),
  };
}
