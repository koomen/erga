// Pure decisions for editor frame navigation and reload loops (client/shell/reload-state.ts):
// the nav path sync that prevented the sourceDigest mismatch loop, and the reload-loop guard.
import { expect, test } from "bun:test";
import {
  initial,
  MAX_RELOADS,
  pageForNav,
  RELOAD_WINDOW_MS,
  step,
  MAX_RENDERS,
  type ReloadEffect,
  type ReloadEvent,
  type ReloadState,
} from "../../../client/shell/reload-state.ts";
import { validNavPath } from "../../../contracts/page/messages.ts";

function run(...events: ReloadEvent[]) {
  let s: ReloadState = initial;
  const effects: ReloadEffect[] = [];
  for (const e of events) {
    const n = step(s, e);
    s = n.state;
    effects.push(...n.effects);
  }
  return { state: s, effects };
}

test("erga-nav path validation accepts root and clean .html paths and rejects unsafe ones", () => {
  expect(validNavPath("")).toBe("");
  expect(validNavPath("index.html")).toBe("index.html");
  expect(validNavPath("projects/cleanup-simplify/index.html")).toBe("projects/cleanup-simplify/index.html");
  expect(validNavPath("../secret.html")).toBeNull();
  expect(validNavPath(".hidden/index.html")).toBeNull();
  expect(validNavPath("projects//index.html")).toBeNull();
  expect(validNavPath("script.js")).toBeNull();
  expect(validNavPath(42)).toBeNull();
});

test("pageForNav updates pagePath while editing so erga-mode matches the frame's page, and leaves it alone while viewing", () => {
  // Editing: native frame nav to a subpage updates pagePath from index.html to the subpage.
  expect(pageForNav(true, "index.html", "projects/sub/index.html", "index.html")).toEqual({
    path: "projects/sub/index.html",
    changed: true,
  });
  // Empty navPath means the document's root page (shell.info.path).
  expect(pageForNav(true, "projects/sub/index.html", "", "index.html")).toEqual({
    path: "index.html",
    changed: true,
  });
  // Same page reloading again reports changed: false so the reload-loop counter does not reset.
  expect(pageForNav(true, "projects/sub/index.html", "projects/sub/index.html", "index.html")).toEqual({
    path: "projects/sub/index.html",
    changed: false,
  });
  // Viewing (standby): pagePath stays on the editor's original page.
  expect(pageForNav(false, "index.html", "projects/sub/index.html", "index.html")).toEqual({
    path: "index.html",
    changed: false,
  });
});

test("reload guard allows MAX_RELOADS tries in a burst, then stops and refuses further asks", () => {
  const t0 = 1000;
  const r = run(
    { type: "reload", now: t0, news: false },
    { type: "reload", now: t0 + 800, news: false },
    { type: "reload", now: t0 + 1600, news: false },
    { type: "reload", now: t0 + 2400, news: false }
  );
  expect(MAX_RELOADS).toBe(2);
  expect(r.state).toEqual({ phase: "stopped", tries: 2, lastAt: t0 + 1600, renders: 0 });
  expect(r.effects).toEqual(["reload", "reload", "stop", "refuse"]);
});

test("reload guard resets after a quiet window or an explicit page switch", () => {
  const t0 = 1000;
  // Two reloads, then a quiet gap >= RELOAD_WINDOW_MS: starts a fresh burst instead of tripping.
  const quiet = run(
    { type: "reload", now: t0, news: false },
    { type: "reload", now: t0 + 500, news: false },
    { type: "reload", now: t0 + 500 + RELOAD_WINDOW_MS, news: false },
    { type: "reload", now: t0 + 500 + RELOAD_WINDOW_MS + 500, news: false }
  );
  expect(quiet.state.phase).toBe("counting");
  expect(quiet.effects).toEqual(["reload", "reload", "reload", "reload"]);

  // Stopped on one page, then switched to another page: fresh budget.
  const switched = run(
    { type: "reload", now: t0, news: false },
    { type: "reload", now: t0 + 500, news: false },
    { type: "reload", now: t0 + 1000, news: false },
    { type: "reset" },
    { type: "reload", now: t0 + 1500, news: false }
  );
  expect(switched.state).toEqual({ phase: "counting", tries: 1, lastAt: t0 + 1500, renders: 0 });
  expect(switched.effects).toEqual(["reload", "reload", "stop", "reload"]);
});

test("a reload for each new version of the page's files goes at once and is never refused: none is a retry", () => {
  // (The hunt's seed 9087, 2026-12-11: an agent's third change of a script in a row was refused as a loop. And a page
  // the person waits on: the first goes at once after any other reload, the next ones at once too.)
  const t0 = 1000;
  const news = (now: number): ReloadEvent => ({ type: "reload", now, news: true });
  const r = run({ type: "reload", now: t0, news: false }, news(t0 + 300), news(t0 + 600), news(t0 + 900), news(t0 + 1200));
  expect(r.effects).toEqual(["reload", "reload", "reload", "reload", "reload"]);
  expect(r.state).toEqual({ phase: "counting", tries: 1, lastAt: t0 + 1200, renders: 4 });
  // (After one, a page made from the text that still doesn't match: the retries of a burst.)
  const after = run(
    news(t0),
    { type: "reload", now: t0 + 500, news: false },
    { type: "reload", now: t0 + 1000, news: false },
    { type: "reload", now: t0 + 1500, news: false }
  );
  expect(after.effects).toEqual(["reload", "reload", "reload", "stop"]);
  // (A loop that stopped stays stopped: a new version doesn't let it go.)
  expect(step(after.state, news(t0 + 2000))).toEqual({ state: after.state, effects: ["refuse"] });
});

test("a page that writes its own file as it loads, a loop through the server, stops after 10 in a row with no input of the person", () => {
  const news = (now: number): ReloadEvent => ({ type: "reload", now, news: true });
  const t = (i: number) => 1000 + i * 300;
  const loop = run(...Array.from({ length: 11 }, (_, i) => news(t(i))), news(t(11)));
  expect(MAX_RENDERS).toBe(10);
  expect(loop.effects).toEqual([...Array(10).fill("reload"), "stop", "refuse"]);
  expect(loop.state).toEqual({ phase: "stopped", tries: 10, lastAt: t(10), renders: 11 });
  // (The person's input between: no loop, the reloads go on.)
  const read = run(...Array.from({ length: 9 }, (_, i) => news(t(i))), { type: "activity" }, news(t(9)), news(t(10)));
  expect(read.effects).toEqual(Array(11).fill("reload"));
  // (Each a quiet window after the one before: no loop either.)
  const slow = run(...Array.from({ length: 12 }, (_, i) => news(1000 + i * RELOAD_WINDOW_MS)));
  expect(slow.effects).toEqual(Array(12).fill("reload"));
});

test("the person's input clears the count of new versions, not the retries: a page that fails to load again stops while they type", () => {
  const r = run(
    { type: "reload", now: 1000, news: false },
    { type: "activity" },
    { type: "reload", now: 1500, news: false },
    { type: "activity" },
    { type: "reload", now: 2000, news: false }
  );
  expect(r.effects).toEqual(["reload", "reload", "stop"]);
});

test("a frame that asks again and for new versions in turn, with the person's input between, stops as a loop", () => {
  // (Read from the code, 2026-12-11: a new version cleared the retries, and the person's input the new versions, so
  // the two in turn reloaded the page for ever while the person typed.)
  const news = (now: number): ReloadEvent => ({ type: "reload", now, news: true });
  const retry = (now: number): ReloadEvent => ({ type: "reload", now, news: false });
  const r = run(retry(1000), news(1300), { type: "activity" }, retry(1600), news(1900), { type: "activity" }, retry(2200), news(2500));
  expect(r.effects).toEqual(["reload", "reload", "reload", "reload", "stop", "refuse"]);
});

test("a retry between new versions doesn't start their count again: a page that writes its own file stops all the same", () => {
  const news = (now: number): ReloadEvent => ({ type: "reload", now, news: true });
  const steps: ReloadEvent[] = [];
  for (let i = 0; i < 11; i++) {
    steps.push(news(1000 + i * 600));
    if (i == 5) steps.push({ type: "reload", now: 1300 + i * 600, news: false });
  }
  const r = run(...steps);
  expect(r.effects).toEqual([...Array(11).fill("reload"), "stop"]);
});
