// A press on an element of the tab's own document, as a person makes it: on the element, where it is when the press
// lands.
//
// Trap: never read an element's place in one call and press there in the next (getBoundingClientRect, then
// page.mouse.click(x, y)). On a busy machine the two calls are 50 ms and more apart, and an element that moves is no
// longer there: a bar that opens, a menu that comes in, a row that a live list puts in. The press lands beside it and
// does nothing, or on something else, and the step fails seconds later with no word of the press. `pressOn` checks in
// the page, as the press arrives, that it is on the element: a press that is not never reaches the page's own code,
// and is made again where the element is then. (Not Playwright's locator.click: it waits first until the element has
// stopped, 250 ms for each menu that comes in, and it refuses an element that says it is disabled.)
// Trap: a press that the tab's document never heard did not land. The document's page is in a process of its own, and
// the browser decides from its last picture which process gets a press: on a busy machine it sent the pointer's move
// to a bar's button and, a moment later, the press to the page under the bar. The button did nothing, the press
// counted as made, and the next step waited for a dialog until its limit (reader.e2e.ts, Connect an agent, in three
// gates of 13 December). Such a press is made again. The page under the bar heard the first one: a step after it
// must not count on that page being as it was.
// The pointer goes to the element first, as a person's does: the editor's bars hide while someone types, and come
// back as the pointer moves. Then the press, on an element that shows.
// tests/rules/test-habits.test.ts counts the presses at a place (mouse.click, mouse.down): a new one needs a reason.

import type { Locator, Page } from "playwright-core";
import { until } from "./fixtures";

/** The check of a press, in the page: whether it landed (null: no press yet), what to say of it, and its end. */
interface Press {
  on: boolean | null;
  /** The pointer moved on the element since the aim: the browser has this document's element under it. */
  over: boolean;
  said: string;
  stop(): void;
}

/** A press's events: after a press that missed, none of them reaches the page. */
const EVENTS = ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "dblclick", "auxclick", "contextmenu"];

/**
 * In the page: the middle of `selector`'s first element, once it is on the page with nothing over it there (else null).
 * `shows`: it shows too (not in a bar that is hidden), so the press comes next: from now until `landed`, a press that
 * starts off the element is stopped before any of the page's listeners.
 */
const aim = ([selector, events]: [string, string[]]) => {
  const w = window as unknown as { __press?: Press };
  w.__press?.stop();
  // "host >> selector": in that host's shadow root (Connect an agent's dialog). (A site served as it is has its
  // controls in a shadow root: client/inline/site-controls.ts.)
  const [host, inner] = selector.split(" >> ");
  const root = inner
    ? document.querySelector(host)?.shadowRoot
    : document.querySelector(selector)
      ? document
      : (document.querySelector("erga-controls")?.shadowRoot ?? document);
  const el = root?.querySelector(inner ?? selector),
    r = el?.getBoundingClientRect();
  const say = (e: EventTarget | null | undefined) =>
    e instanceof Element ? `<${e.tagName.toLowerCase()} id="${e.id}" class="${e.className}">` : String(e);
  const move = (e: Event) => {
    if (el && e.composedPath().includes(el)) press.over = true;
  };
  const press: Press = {
    on: null,
    over: false,
    said: `${selector}: not on the page`,
    stop: () => {
      events.forEach((n) => removeEventListener(n, hear, true));
      removeEventListener("mousemove", move, true);
    },
  };
  w.__press = press;
  if (!el || !r?.width) return null;
  // The document's frame is on its way to another place or size (the agent's pane slides it aside): until it rests,
  // the browser's picture of what is under a point is old, and a press beside the frame goes to the page in it, or
  // its start to one and its end to the other (the trap at pointerOnPage). (The pane counts only while it is open: a
  // closed one changes its width with the window's, out of sight, for half a second, and moves nothing.)
  const frame = document.getElementById("frame");
  const sliding = (a: Animation) => {
    const on = (a.effect as KeyframeEffect | null)?.target;
    return a.playState == "running" && !!on && (on.contains(frame) || (on.id == "agent" && document.body.classList.contains("agent-open")));
  };
  if (frame && document.getAnimations().some(sliding)) {
    press.said = `${selector}: the document's frame is on its way`;
    return null;
  }
  const x = r.x + r.width / 2,
    y = r.y + r.height / 2,
    top = root!.elementFromPoint(x, y);
  if (!top || !(el == top || el.contains(top))) {
    // Out of sight in what scrolls: into sight, as a person scrolls to it. Else something is over it.
    el.scrollIntoView({ block: "nearest", inline: "nearest" });
    press.said = `at ${x},${y}, over it: ${say(top)}`;
    return null;
  }
  if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
    press.said = `at ${x},${y}, it does not show`;
    return { x, y, shows: false };
  }
  function hear(e: Event) {
    if (e.type == "pointerdown") {
      press.on = e.composedPath().includes(el!);
      press.said = `at ${x},${y}, the press was on ${say(e.target)}`;
    }
    if (press.on !== false) return;
    e.stopImmediatePropagation();
    e.preventDefault();
  }
  press.said = `at ${x},${y}, the pointer did not come on it`;
  events.forEach((n) => addEventListener(n, hear, true));
  addEventListener("mousemove", move, true);
  return { x, y, shows: true };
};

/**
 * In the page: whether the press landed on the element, and the check ends. False too when this page heard no press:
 * the browser sent it to another one (the trap above). Null: a new page, which has no press to ask of (the press
 * left the old one). With `drawn`, after two frames: the tab has drawn what the press did (as `settle`).
 */
export const landed = (drawn: boolean) =>
  new Promise<boolean | null>((done) => {
    const press = (window as unknown as { __press?: Press }).__press;
    press?.stop();
    if (press && press.on == null) press.said = "this page heard no press: the browser sent it to another page";
    const on = press ? (press.on ?? false) : null;
    if (!drawn || on === false) return done(on);
    const t = setTimeout(() => done(on), 100);
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        clearTimeout(t);
        done(on);
      })
    );
  });

/**
 * Presses the first element that `selector` names, in its middle, once it is on the page with nothing over it and
 * shows. The pointer goes to it first. `dragX` moves it horizontally before release. `drawn`: and waits until the tab has drawn what the press did.
 * "host >> selector": in that host's open shadow root (one level; not Playwright's `>>`).
 */
export function pressOn(page: Page, selector: string, drawn = false, dragX = 0) {
  let tries = 0;
  return until(
    async () => {
      const at = await page.evaluate(aim, [selector, EVENTS] as [string, string[]]);
      if (!at) return false;
      if (!at.shows) {
        // It may be on its way in (a menu's first frame). Else the pointer goes there, and brings the editor's bars
        // back: only a pointer that moves does, so one that is there already moves a little.
        if (tries++) await page.mouse.move(at.x + (tries % 2 ? 3 : 0), at.y, { steps: 2 });
        return false;
      }
      // (Again: from beside the point, so that the pointer moves.)
      if (tries++) await page.mouse.move(at.x + 1, at.y);
      await page.mouse.move(at.x, at.y);
      // The browser has the element under the pointer (the trap below, at pointerOnPage: the other way round, a press
      // on the viewer's element beside the page's frame, or over it, goes to the page).
      if (!(await page.evaluate(() => (window as unknown as { __press?: Press }).__press?.over))) return false;
      await page.mouse.down();
      if (dragX) await page.mouse.move(at.x + dragX, at.y, { steps: 3 });
      await page.mouse.up();
      // (A press that left the page landed: there is no page to ask.)
      return (await page.evaluate(landed, drawn).catch(() => true)) !== false;
    },
    5000,
    `a press on ${selector}`,
    () => page.evaluate(() => (window as unknown as { __press?: Press }).__press?.said)
  );
}

/** Presses the element, then waits until the tab has drawn what the press did. */
export const clickOn = (page: Page, selector: string) => pressOn(page, selector, true);

/** In a frame: how many moves of the pointer its page has heard, from the first ask on. */
const MOVES = `(window.__moves ??= (addEventListener("mousemove", () => window.__moves.n++, true), { n: 0 })).n`;

/**
 * Puts the pointer at a point of the tab that is on the document's page, and waits until the page has it: before a
 * press or the wheel there, as a person's pointer is there first.
 *
 * Trap: the page is in a process of its own (tests/e2e/helpers/engine.ts), and the browser knows from the last picture it
 * drew which process is under a point. Just after the frame came, showed again or got another size, a press or the
 * wheel on the page goes to the viewer, on its frame element: the page hears nothing, and loses the focus. A move that
 * the page hears says that the browser has the page there. (After a zoom the browser's record of the frame's place
 * stayed old for good, when the viewer changed the frame's scale and size at once: client/viewer/zoom.ts, the
 * trap.)
 */
export const pointerOnPage = (page: Page, x: number, y: number) => pointerAt(page, async () => ({ x, y }));

/** The pointer at a point of the tab that is asked for again at each try (an element's middle, which may be on its way). */
async function pointerAt(page: Page, point: () => Promise<{ x: number; y: number }>) {
  let { x, y } = await point();
  const heard = async () => {
    const sub = page.frames().filter((f) => f != page.mainFrame());
    if (!sub.length) return 0;
    const ns = await Promise.all(sub.map((f) => f.evaluate<number>(MOVES).catch(() => 0)));
    return ns.reduce((a, b) => a + b, 0);
  };
  const was = await heard();
  let tries = 0;
  await until(
    async () => {
      // (Again: from beside the point, so that the pointer moves.)
      if (tries++) {
        ({ x, y } = await point());
        await page.mouse.move(x + 1, y);
      }
      await page.mouse.move(x, y);
      return (await heard()) > was;
    },
    5000,
    "the pointer is on the page",
    // What the viewer has at the point, and whether it heard the moves itself (the browser has no page there).
    async () => ({
      at: [x, y],
      tries,
      viewerHeard: await page.evaluate<number>(MOVES),
      ...(await page.evaluate(
        ([x, y]) => {
          const el = document.elementFromPoint(x, y),
            f = document.getElementById("frame"),
            r = f?.getBoundingClientRect();
          return {
            under: el
              ? `<${el.tagName.toLowerCase()} id="${el.id}" class="${el.getAttribute("class") ?? ""}"> ${el.textContent?.slice(0, 60)}`
              : null,
            frame: r ? [r.left, r.top, r.width, r.height].map(Math.round) : null,
            transform: f ? getComputedStyle(f).transform : null,
            html: document.documentElement.className,
            focus: document.hasFocus(),
          };
        },
        [x, y]
      )),
      frames: page.frames().map((f) => f.url().slice(0, 80)),
    })
  );
}

/**
 * Clicks an element of the document's page (a locator in its frame), with the pointer on the page first (pointerOnPage).
 * Was a flaky failure: a click on the page just after something of the viewer's over the frame went away (a dialog, a
 * card) or the frame showed again went to the viewer, and did nothing.
 *
 * The element's place is asked for again at each try. Was a flaky failure too: a paper's bar on its way up over Erga's
 * card of problems, its place taken two frames into the way; the card then covered that place, the viewer heard every
 * move, and the click waited 10 s for the page there (tests/e2e/templates/typst.e2e.ts holds the bar under the card).
 *
 * It waits for the element to show. Was a flaky failure as well: a comment's Undo, clicked as soon as the server had the
 * resolve, before the page's next frame drew it ("the element is not on the page", typst-review.ts, 2026-12-15).
 */
export async function clickInPage(page: Page, el: Locator, how?: Parameters<Locator["click"]>[0]) {
  await pointerAt(page, async () => {
    await el.waitFor({ state: "visible" });
    const b = await el.boundingBox();
    if (!b) throw new Error(`clickInPage: the element is not on the page: ${el}`);
    return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  });
  await el.click(how);
}
