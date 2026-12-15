// The viewer, for its journeys: a document's page in the test's tab.
// The tab holds Erga's two bars and the document's frame (#frame): the page on the document's own origin, viewing
// and editing alike (the editor runs in it). `inDoc` evaluates in that page.

import type { Frame, Page } from "playwright-core";
import { agentClosed, expect, until, type Server } from "../helpers/fixtures";
import { clickInPage, clickOn, pressOn } from "../helpers/press";
import { idOf, runTool } from "../helpers/tools";

/** The shell's animations at `rate` times their speed (CSS and web animations, not the page's frame), until the function that this gives. */
export async function fast(page: Page, rate = 8) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Animation.enable");
  await cdp.send("Animation.setPlaybackRate", { playbackRate: rate });
  return async () => {
    await cdp.send("Animation.setPlaybackRate", { playbackRate: 1 });
    await cdp.detach();
  };
}

/** Opens `url` in the tab at this size, as someone who keeps the agent pane closed unless `agent`. */
export async function openViewer(page: Page, url: string, opts: { width?: number; height?: number; agent?: boolean } = {}) {
  await page.setViewportSize({ width: opts.width ?? 1200, height: opts.height ?? 760 });
  if (!opts.agent) await agentClosed(page);
  await page.goto(url);
}

/** The document's page: the tab's frame on the document's own origin; null while it loads. */
export const docFrame = (page: Page): Frame | null => {
  const shell = page.url().startsWith("http") ? new URL(page.url()).origin : "";
  return (
    page.frames().find((f) => {
      if (f.parentFrame() != page.mainFrame() || !f.url().startsWith("http")) return false;
      const u = new URL(f.url());
      return u.origin != shell && !u.pathname.startsWith("/_erga/") && u.pathname != "/erga-clear";
    }) ?? null
  );
};

/** Evaluates `expr` in the document's page; null while the page loads or is replaced. */
export const inDoc = <T>(page: Page, expr: string): Promise<T | null> =>
  docFrame(page)
    ?.evaluate(expr)
    .then((v) => v as T)
    .catch(() => null) ?? Promise.resolve(null);

/** The page's heading and how it is styled: its colour, and the body's width limit. */
export const styled = (page: Page) =>
  inDoc<{ h1: string; color: string; width: string }>(
    page,
    `(() => { const h = document.querySelector("h1"); return h ? { h1: h.textContent, color: getComputedStyle(h).color, width: getComputedStyle(document.body).maxWidth } : null; })()`
  );

/** Waits until the document's page shows a heading that includes `text`. */
export const docShows = (page: Page, text: string, ms = 10_000) =>
  until(
    async () => (await inDoc<string>(page, `document.querySelector("h1")?.textContent ?? ""`))?.includes(text),
    ms,
    `the page shows "${text}"`
  );

/** The tab's address: its path and query. */
export const where = (page: Page) => page.evaluate(() => location.pathname + location.search).catch(() => "");

/** The editor is up: its controls in the tab, and its half in the page, which has joined the room. */
export const editorUp = async (page: Page) =>
  (await page
    .evaluate(() => ["erga-editor-ready", "erga-editing", "erga-listening"].every((c) => document.body.classList.contains(c)))
    .catch(() => false)) && !!(await inDoc<boolean>(page, "!!window.ergaFrame?.page && !ergaFrame.reloading"));

/** The viewer shows the page alone: nothing of the editor's is on it. */
export const viewing = async (page: Page) =>
  (await page.evaluate(() => !document.body.classList.contains("erga-editing")).catch(() => false)) &&
  !!(await inDoc<boolean>(
    page,
    `!window.ergaFrame?.page && !document.querySelector('[contenteditable], [data-erga-editing], style[data-erga="page"]')`
  ));

/** Signs `login` in on the dev server (/auth/github?as=): the session's cookie, for requests as that person. */
export async function signIn(server: Server, login: string): Promise<string> {
  const r = await fetch(`${server.root}/auth/github?as=${login}&next=/documents`, { redirect: "manual" });
  const cookie = r.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .find((c) => /^erga_\d+=/.test(c));
  if (!cookie) throw new Error(`signing in as ${login}: ${r.status}`);
  return cookie;
}

export type Box = { l: number; t: number; r: number; b: number };
/** The parts of Erga's two bars, by one name for the viewer's and the editor's. */
const PARTS = {
  view: {
    left: ".erga-crumbs",
    right: ".erga-view-buttons",
    full: ".erga-full-button",
    zoom: "#btn-zoom",
    export: "#btn-export",
    clone: ".erga-clone-button",
    edit: ".erga-edit-button",
    agent: ".erga-agent-share",
    documents: ".erga-documents-button",
    more: ".erga-more-button",
    me: ".erga-account-btn",
  },
  edit: {
    left: "#nav-documents",
    right: ".chrome-top",
    full: "#btn-full",
    zoom: "#btn-zoom",
    export: "#btn-export",
    edit: "#btn-edit",
    settings: "#btn-settings",
    share: "#btn-share",
    agent: "#btn-agent-share",
    documents: "#btn-documents",
    more: "#btn-more",
    me: ".me-slot .avatar",
  },
};
export const GLASS = { radius: "14px", blur: true, shadow: true };

// Follow the actual icons as the pencil uncovers them. Neither should wait for the gap to open.
export async function recordSlide(page: Page, direction: "open" | "close") {
  await page.evaluate((opening) => {
    const group = document.getElementById("edit-group")!;
    // The editor can finish closing between animation frames. Include the final paint too.
    (window as any).__slide = new Promise<number[][]>((done) => {
      const xs: number[][] = [];
      const box = (id: string) => document.getElementById(id)!.getBoundingClientRect();
      const center = (id: string) => {
        const r = box(id);
        return r.left + r.width / 2;
      };
      const frame = () => {
        xs.push([
          box("btn-edit").right,
          center("btn-settings"),
          center("btn-share"),
          box("btn-agent-share").left,
          +getComputedStyle(group).opacity,
        ]);
        const finished = opening ? group.classList.contains("settled") : !group.getBoundingClientRect().width;
        if (finished || xs.length >= 2000) done(xs);
        else requestAnimationFrame(frame);
      };
      frame();
    });
  }, direction == "open");
  return async () => {
    const frames = await page.evaluate(() => (window as any).__slide as Promise<number[][]>);
    if (direction == "close") frames.reverse();
    const [start, , , fixed] = frames[0];
    const [end, gear, person] = frames.at(-1)!;
    expect(frames.filter(([x]) => x < start && x > end).length, `${direction} frames`).toBeGreaterThan(1);
    expect(
      frames.filter(([x, , , agent], i) => Math.abs(agent - fixed) > 0.5 || (i && x > frames[i - 1][0])),
      "Connect moved or pencil reversed"
    ).toEqual([]);
    // Both icons leave the pencil's old edge and reach their own positions on the same frame as the pencil.
    expect(
      frames.filter(([x, settings, share, , opacity]) => {
        const progress = (start - x) / (start - end);
        const at = (target: number) => start + (target - start) * progress;
        return Math.abs(settings - at(gear)) > 0.5 || Math.abs(share - at(person)) > 0.5 || Math.abs(opacity - progress) > 0.01;
      }),
      "Settings and Share slide and appear with the pencil"
    ).toEqual([]);
  };
}
/** Slow the opening so we can check both the CSS pointer guard and what a press would hit.
 * An inert group alone can hide a missing pointer guard from elementFromPoint. */
export async function slowSlide(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Animation.enable");
  await cdp.send("Animation.setPlaybackRate", { playbackRate: 0.1 });
  return {
    async hit() {
      const on = await until(
        () =>
          page.evaluate(() => {
            const g = document.getElementById("edit-group")!,
              share = document.getElementById("btn-share")!,
              r = share.getBoundingClientRect();
            if (!document.body.classList.contains("erga-editor-ready") || g.getBoundingClientRect().width < 40) return null;
            if (g.classList.contains("settled")) return "settled";
            const e = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return { pointerEvents: getComputedStyle(share).pointerEvents, hit: e?.closest("button, a")?.id || "none" };
          }),
        20_000,
        "the slide moves"
      );
      await cdp.send("Animation.setPlaybackRate", { playbackRate: 1 });
      return on;
    },
  };
}

/** Tab skips the hidden edit actions after returning to View. */
export async function tabOrder(page: Page, mode: "edit" | "view") {
  // (The zoom's level: in the bar but on a phone, where the corner has it.)
  const zoom = (await page.locator("#btn-zoom").isVisible()) ? ["btn-zoom"] : [];
  const expected = [
    ...zoom,
    "btn-export",
    ...(mode == "edit" ? ["btn-edit", "btn-settings", "btn-share", "btn-agent-share"] : ["btn-edit", "btn-agent-share"]),
  ];
  await page.locator("#btn-full").focus();
  for (const id of expected) {
    await page.keyboard.press("Tab");
    expect(await page.evaluate(() => document.activeElement!.id)).toBe(id);
  }
}

/**
 * Settings and Share, open: left to right after the pencil, which went left by their width; Tab goes in the same order.
 */
export async function opensRight(page: Page, parts: Record<string, Box>, owner: Record<string, Box>) {
  const { edit: pencil, settings, share, agent } = parts;
  expect([pencil.r + 2, settings.r + 2, share.r + 2], "left to right").toEqual([settings.l, share.l, agent.l]);
  expect(pencil.l).toBe(owner.edit.l - (share.r - settings.l + 2));
  await tabOrder(page, "edit");
  // Connect an agent's robot stands where Share's person does: its head, body and plus in the same boxes.
  const off = await page.evaluate(() =>
    ["head", "body", "plus"].map((part) => {
      const [s, a] = ["#btn-share", "#btn-agent-share"].map((b) => {
        const e = document.querySelector(`${b} .${part}`)!.getBoundingClientRect(),
          o = document.querySelector(b)!.getBoundingClientRect();
        return [e.left - o.left, e.top - o.top, e.width, e.height];
      });
      return [part, Math.max(...s.map((n, i) => Math.abs(n - a[i])))] as const;
    })
  );
  expect(
    off.filter(([, d]) => d > 0.25),
    "parts more than 1/4 px apart"
  ).toEqual([]);
}

/** The parts that show (each on top where it is) with their boxes, and each bar's glass. */
export const bars = (page: Page, mode: "view" | "edit") =>
  page.evaluate((parts) => {
    const out: Record<string, { l: number; t: number; r: number; b: number }> = {};
    for (const [name, sel] of Object.entries(parts)) {
      const el = document.querySelector(sel);
      const r = el?.getBoundingClientRect();
      if (!el || !r?.width) continue;
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      if (!top || !el.contains(top)) continue;
      out[name] = {
        l: Math.round(r.left * 2) / 2,
        t: Math.round(r.top * 2) / 2,
        r: Math.round(r.right * 2) / 2,
        b: Math.round(r.bottom * 2) / 2,
      };
    }
    const glass = (sel: string) => {
      const s = getComputedStyle(document.querySelector(sel)!);
      return { radius: s.borderTopLeftRadius, blur: s.backdropFilter.includes("blur"), shadow: s.boxShadow != "none" };
    };
    return { parts: out, glass: [glass(parts.left), glass(parts.right)] };
  }, PARTS[mode]);

/** A page of the site: the document's stylesheet (`up` folders above), its folder's own if `blog`, and a body. */
const PAGE = (title: string, body: string, up = "", blog = false) => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>${title}</title>
  <link rel="stylesheet" href="${up}style.css">${blog ? '\n  <link rel="stylesheet" href="blog.css">' : ""}
</head>
<body>
  <main>
${body}
  </main>
</body>
</html>
`;

/**
 * A document with several pages, for a reader: a copy of tests/e2e/fixtures/multi (a home page, an about page, a blog
 * folder, a stylesheet, an image and a font), with links between its pages and a stylesheet of the blog's own
 * (its headings are red). The links are written in each way a page may write one: relative, as the page's Erga
 * address, with the server's name, and out of the document.
 */
export async function site(server: Server) {
  const { dir, address } = await server.fixture("multi");
  const id = await idOf(address);
  const path = new URL(address).pathname;
  const nav = (links: string) => `    <nav data-erga-noedit>${links}</nav>`;
  const w = await runTool(server.root, "write", {
    document: id,
    files: {
      // (Its column at the left, where it stays as the window changes: the zoom's Fit follows the place's size alone.)
      "blog/blog.css": "h1 { color: rgb(180, 40, 30); }\nbody { margin-left: 1rem; }\n",
      "blog/spring-migration.html": PAGE(
        "Spring migration",
        `${nav('<a href="./">Blog</a>')}\n    <h1>Spring migration</h1>\n    <p>The first birds are back.</p>`,
        "../",
        true
      ),
      "blog/index.html": PAGE(
        "The blog",
        `${nav(`<a href="${path}/about">About</a> · <a href="/documents">Docs</a> · <a href="${server.root}/documents">Full docs</a>`)}\n    <h1>The blog</h1>\n    <p>Every post, newest first.</p>\n    <p>Read <a href="../about.html">about us</a> here.</p>`,
        "../",
        true
      ),
      "about.html": PAGE(
        "About us",
        `${nav(`<a href="blog/spring-migration.html">A post</a> · <a href="${server.root}${path}/blog">Blog</a>`)}\n    <h1>About us</h1>\n    <p>Who writes the field guide, and why.</p>`
      ),
    },
  });
  if (!w.ok || w.result.refused.length) throw new Error(`the site's pages: ${w.status} ${w.error ?? JSON.stringify(w.result.refused)}`);
  return { dir, address, id, path };
}

/** How quiet each bar is: its contents' opacity (the glass itself stays whole: client/inline/viewer.css). */
export const barOpacity = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll(".erga-bar")].map((b) => getComputedStyle(b.querySelector(":scope > :not(.people)")!).opacity)
  );

/** The same bars, first with a mouse, then on a phone. Each assertion waits for the glass and buttons to arrive. */
export async function headerJourney(page: Page, url: string, server: Server) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Animation.enable");
  const state = () =>
    page.evaluate(() => {
      const opacity = (sel: string) => getComputedStyle(document.querySelector(sel)!).opacity;
      const grip = [...document.querySelectorAll<HTMLElement>(".erga-bar:not([inert]) .erga-grip")].find((g) => g.offsetWidth)!;
      const r = grip.getBoundingClientRect(),
        bar = grip.closest(".erga-bar")!.getBoundingClientRect();
      const face = document.querySelector<HTMLElement>(".me-slot .avatar.me") ?? document.querySelector<HTMLElement>(".erga-account-btn")!;
      const at = (el: Element) => {
        const b = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2));
      };
      const glass = getComputedStyle(grip.closest(".erga-bar")!).boxShadow != "none";
      const edge = glass && r.left >= bar.left && r.left - bar.left < 12 && at(grip) && at(face);
      return [opacity(".erga-crumbs"), opacity(".quick"), edge, at(document.getElementById("btn-edit")!), bar.width < 90];
    });
  const closed = ["0", "0", true, false, true],
    peek = ["0", "1", true, true, false],
    open = ["1", "1", true, true, false];
  const left = ".erga-bar-l .erga-grip",
    right = ".erga-bar-r .erga-grip";
  expect(await page.locator("#btn-minimize").count()).toBe(0);
  expect(await page.isVisible(left)).toBe(false);
  expect(await page.getAttribute(right, "aria-label")).toBe("Collapse header");
  await pressOn(page, right, true, 36);
  expect(await state()).toEqual(open);
  // Follow a real line inside the document. Every frame must move by just the space Erga removes.
  const padding = () => docFrame(page)!.evaluate(() => parseFloat(getComputedStyle(document.documentElement).paddingTop));
  const full = await padding();
  expect(full).toBeGreaterThan(0);
  await docFrame(page)!.evaluate(() => {
    const samples: number[][] = ((window as any).__room = []);
    const line = document.querySelector("h1")!;
    const sample = () => {
      const pad = parseFloat(getComputedStyle(document.documentElement).paddingTop);
      samples.push([pad, line.getBoundingClientRect().top - pad]);
      if (pad && samples.length < 500) requestAnimationFrame(sample);
    };
    sample();
  });
  await clickOn(page, right);
  await expect.poll(state).toEqual(closed);
  await expect.poll(padding).toBe(0);
  const samples = await docFrame(page)!.evaluate(() => (window as any).__room as number[][]);
  expect(
    samples.some(([p]) => p > 0 && p < full),
    "intermediate room"
  ).toBe(true);
  expect(
    samples.filter(([p, y], i) => Math.abs(y - samples[0][1]) > 1 || (i && p > samples[i - 1][0])),
    "line jumped"
  ).toEqual([]);
  await cdp.send("Animation.setPlaybackRate", { playbackRate: 16 });
  // Hovering the avatar keeps the bars folded. Its normal menu opens on the first click.
  const avatar = page.locator("#me .avatar.me");
  await avatar.hover();
  expect(await state()).toEqual(closed);
  await pressOn(page, "#me .avatar.me");
  await page.locator("#account").waitFor();
  expect(await state()).toEqual(closed);
  await pressOn(page, "#me .avatar.me");
  await page.locator(right).hover();
  expect(await state()).toEqual(closed);
  await clickOn(page, right);
  await expect.poll(state).toEqual(open);
  await expect.poll(padding).toBe(full);
  await page.locator(right).press("Enter");
  await expect.poll(state).toEqual(closed);
  expect(await page.evaluate(() => document.activeElement?.getAttribute("aria-label"))).toBe("Expand header");
  await page.keyboard.press("Enter");
  await expect.poll(state).toEqual(open);
  await clickOn(page, right);
  await expect.poll(state).toEqual(closed);
  await page.setViewportSize({ width: 390, height: 844 });
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  const touch = async (sel: string, ...moves: [dx: number, dy?: number][]) => {
    const b = (await page.locator(sel).boundingBox())!;
    const x = b.x + b.width / 2,
      y = b.y + b.height / 2;
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    for (const [dx, dy = 0] of moves)
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x + dx, y: y + dy }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  };
  // A different document opens with its bars. The original keeps its own choice.
  await page.goto((await server.fixture("long")).address);
  await docShows(page, "Long notes");
  await expect.poll(state).toEqual(open);
  expect(await page.isVisible(right)).toBe(false);
  // A faded button must take the very first touch, without any mouse move or avatar tap.
  await docFrame(page)!.evaluate("scrollTo(0, 480)");
  await expect.poll(() => barOpacity(page)).toEqual(["0.55", "0.55"]);
  // (On a phone the title keeps its room: Full screen is in More's menu.)
  await touch("#btn-more");
  await expect.poll(() => barOpacity(page)).toEqual(["1", "1"]);
  await touch('#more-menu [role="menuitem"]:has-text("Full screen")');
  await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true);
  await expect.poll(() => barOpacity(page)).toEqual(["1", "1"]);
  await page.evaluate(() => document.exitFullscreen());
  await expect.poll(state).toEqual(open);
  await touch(left);
  await touch(left, [23]);
  expect(await state()).toEqual(open);
  // A mostly vertical swipe crosses the horizontal threshold without folding.
  await touch(left, [32, 80]);
  expect(await state(), "vertical swipe on the grip").toEqual(open);
  await page.emulateMedia({ reducedMotion: "reduce" });
  // The pencil and both edit actions must switch instantly, even on the first press.
  expect(
    await page.locator(".edit-group, .edit-group-inner").evaluateAll((els) => els.map((el) => getComputedStyle(el).transitionDuration))
  ).toEqual(["0s", "0s"]);
  // At the bottom the browser already shortens the scroll range. Don't move the last line twice.
  await docFrame(page)!.evaluate("scrollTo(0, document.documentElement.scrollHeight)");
  const last = () =>
    docFrame(page)!
      .locator("main p:last-of-type")
      .evaluate((p) => p.getBoundingClientRect().bottom);
  const bottom = await last();
  await touch(left, [35]);
  await expect.poll(padding).toBe(0);
  expect(await last()).toBeCloseTo(bottom, 0);
  await touch(right, [-35]);
  await expect.poll(padding).toBe(full);
  expect(await last()).toBeCloseTo(bottom, 0);
  // A focused action still holds the scrolled bars solid across the desktop breakpoint.
  await page.locator("#btn-edit").focus();
  await page.keyboard.press("Tab");
  await page.setViewportSize({ width: 760, height: 844 });
  await expect.poll(() => page.getAttribute(right, "title")).toBe("Collapse header");
  expect(await page.evaluate(() => document.activeElement?.id)).toBe("btn-more");
  await expect.poll(() => barOpacity(page)).toEqual(["1", "1"]);
  await page.setViewportSize({ width: 390, height: 844 });
  // At the top of a long page, revealing the bars must push the first line back down without scrolling.
  await docFrame(page)!.evaluate("scrollTo(0, 0)");
  const first = () => docFrame(page)!.evaluate(() => [scrollY, document.querySelector("h1")!.getBoundingClientRect().top]);
  const [, top] = await first();
  await touch(left, [35]);
  await expect.poll(padding).toBe(0);
  expect(await first()).toEqual([0, top - full]);
  await touch(right, [-35]);
  await expect.poll(padding).toBe(full);
  expect(await first()).toEqual([0, top]);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto(url);
  await docShows(page, "The blog");
  await expect.poll(state).toEqual(closed);
  await expect.poll(padding).toBe(0);
  await touch(".erga-account-btn");
  await expect.poll(state).toEqual(peek);
  await expect.poll(padding).toBe(0);
  await touch(".erga-account-arrow");
  await page.locator(".erga-account-menu").waitFor();
  await touch(".erga-account-btn");
  await expect.poll(state).toEqual(closed);
  expect(await page.isVisible(".erga-account-menu")).toBe(false);
  await touch(".erga-account-btn");
  await expect.poll(state).toEqual(peek);
  await touch("#frame");
  await expect.poll(state).toEqual(closed);
  await touch(".erga-account-btn");
  await expect.poll(state).toEqual(peek);
  // A temporary phone peek must not follow the user onto desktop.
  await page.setViewportSize({ width: 760, height: 844 });
  await expect.poll(state).toEqual(closed);
  expect(await page.getAttribute(right, "title")).toBe("Expand header");
  await page.setViewportSize({ width: 390, height: 844 });
  await touch(".erga-account-btn");
  await expect.poll(state).toEqual(peek);
  // Pull left to expand, then pass the opposite threshold without lifting the finger.
  await touch(right, [-36], [36]);
  await expect.poll(state, { message: "one toggle per press" }).toEqual(open);
  await expect.poll(padding).toBe(full);
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false });
  await cdp.send("Animation.setPlaybackRate", { playbackRate: 1 });
  await cdp.detach();
}

/** A link of the page in the viewer's frame, by its name. */
export const pageLink = (page: Page, name: string) => page.frameLocator("#frame").getByRole("link", { name, exact: true });
/**
 * A click on a link of the page, with the pointer on the page first. (Was a flaky failure: just after the page's frame
 * showed again, a click went to the viewer, on its frame element, the link did nothing, and the step waited for a tab
 * until the test's limit: tests/e2e/helpers/press.ts, clickInPage.)
 */
export const follow = (page: Page, name: string, how?: Parameters<typeof clickInPage>[2]) => clickInPage(page, pageLink(page, name), how);
/** A row of Connect an agent, open: "bridge", "mcp" or "token". */
export const way = (page: Page, id: string) => page.locator(inWay(id));
/** That row, or a part of it, for pressOn: the dialog is in its host's shadow root. */
export const inWay = (id: string, part = "") => `erga-connect >> dialog[open] [data-way="${id}"] ${part}`.trim();
