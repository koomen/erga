// The page across a redeploy, with no page (client/live/release-state.ts): the check of its code, and the reload at a
// safe moment.

import { expect, test } from "bun:test";
import {
  CHECK_START,
  checkStep,
  isStrong,
  REFUSED,
  AWAY_MS,
  LOOK_MS,
  reloadStep,
  type CheckEffect,
  type CheckEvent,
  type CheckState,
  type ReloadEffect,
  type ReloadEvent,
  type ReloadState,
} from "../../../client/live/release-state";

function check(s: CheckState, ...events: CheckEvent[]) {
  const effects: CheckEffect[] = [];
  for (const e of events) {
    const next = checkStep(s, e);
    s = next.state;
    effects.push(...next.effects);
  }
  return { state: s, effects };
}
const T = 100_000;

test("check: the first ask runs at once; one asked meanwhile runs once more after, a gap later", () => {
  const first = check(CHECK_START, { type: "ask", why: "loaded", now: T });
  expect(first.effects).toEqual([{ do: "run", why: "loaded" }]);
  const more = check(first.state, { type: "ask", why: "later", now: T + 10 }, { type: "ask", why: "every minute", now: T + 20 });
  expect(more.effects).toEqual([]);
  const done = check(more.state, { type: "done", now: T + 500 });
  expect(done.state).toMatchObject({ at: "waiting", why: "later" });
  expect(done.effects).toEqual([{ do: "wait", ms: 2500 }]);
  expect(check(done.state, { type: "timer", now: T + 3000 }).effects).toEqual([{ do: "run", why: "later" }]);
});

test("check: a strong reason wins over a weak one, and a weak one never replaces it", () => {
  const busy = check(CHECK_START, { type: "ask", why: "loaded", now: T });
  const s = check(
    busy.state,
    { type: "ask", why: "later", now: T },
    { type: "ask", why: "reconnected", now: T },
    { type: "ask", why: "every minute", now: T }
  );
  expect(s.state).toMatchObject({ at: "checking", next: "reconnected" });
  const soon = check(
    CHECK_START,
    { type: "ask", why: "loaded", now: T },
    { type: "done", now: T },
    { type: "ask", why: "later", now: T + 1 }
  );
  expect(check(soon.state, { type: "ask", why: "a request failed", now: T + 2 }).state).toMatchObject({
    at: "waiting",
    why: "a request failed",
  });
});

test("check: a server that doesn't answer is asked again, a little later each time, to 15 s; an answer starts over", () => {
  let s = check(CHECK_START, { type: "ask", why: "reconnected", now: T }).state;
  const waits: number[] = [];
  for (let i = 0; i < 6; i++) {
    const failed = check(s, { type: "failed" });
    expect(failed.state).toMatchObject({ at: "waiting", why: "reconnected" });
    waits.push((failed.effects[0] as { ms: number }).ms);
    s = check(failed.state, { type: "timer", now: T + 100_000 * (i + 1) }).state;
    expect(s.at).toBe("checking");
  }
  expect(waits).toEqual([1000, 2000, 4000, 8000, 15_000, 15_000]);
  const ok = check(s, { type: "done", now: T + 900_000 }).state;
  expect(ok).toMatchObject({ at: "idle", failures: 0 });
});

test("check: once the page reloads, nothing more is asked", () => {
  const gone = check(CHECK_START, { type: "ask", why: "loaded", now: T }, { type: "reloading" });
  expect(
    check(gone.state, { type: "done", now: T }, { type: "ask", why: "later", now: T + 9000 }, { type: "timer", now: T + 9000 })
  ).toEqual({
    state: { at: "reloading" },
    effects: [],
  });
});

const here = { hidden: false, idle: 0 };

function reload(s: ReloadState, ...events: ReloadEvent[]) {
  const effects: ReloadEffect[] = [];
  for (const e of events) {
    const next = reloadStep(s, e);
    s = next.state;
    effects.push(...next.effects);
  }
  return { state: s, effects };
}

test("reload: stale, then quiet, idle and flushed: the page reloads one time", () => {
  const r = reload(
    "current",
    { type: "stale", delay: -5, urgent: true, ...here },
    { type: "stale", delay: 0, urgent: true, ...here },
    { type: "timer", blocked: false },
    { type: "idle", blocked: false },
    { type: "flushed", ok: true, blocked: false },
    { type: "flushed", ok: true, blocked: false }
  );
  expect(r.state).toBe("reloading");
  expect(r.effects).toEqual([{ do: "wait", ms: 0 }, { do: "whenIdle" }, { do: "flush" }, { do: "reload" }]);
});

test("reload: while the person types it waits and looks again; a flush that can't go yet is tried later", () => {
  const typing = reload(
    "current",
    { type: "stale", delay: 20_000, urgent: true, ...here },
    { type: "timer", blocked: true },
    { type: "timer", blocked: true }
  );
  expect(typing.state).toBe("quiet");
  expect(typing.effects).toEqual([
    { do: "wait", ms: 20_000 },
    { do: "wait", ms: 400 },
    { do: "wait", ms: 400 },
  ]);
  expect(reload("calm", { type: "idle", blocked: true })).toEqual({ state: "quiet", effects: [{ do: "wait", ms: 400 }] });
  expect(reload("flushing", { type: "flushed", ok: false, blocked: false })).toEqual({
    state: "quiet",
    effects: [{ do: "wait", ms: 2000 }],
  });
  expect(reload("flushing", { type: "flushed", ok: true, blocked: true }).state).toBe("quiet");
});

test("reload: a release the page can work with waits while the person is here; hidden or away 10 minutes, it goes", () => {
  const here = { hidden: false, idle: AWAY_MS - 1 };
  const waits = reload(
    "current",
    { type: "stale", delay: 0, urgent: false, ...here },
    { type: "look", ...here },
    { type: "timer", blocked: false }
  );
  expect(waits).toEqual({
    state: "waiting",
    effects: [
      { do: "look", ms: LOOK_MS },
      { do: "look", ms: LOOK_MS },
    ],
  });
  expect(reload("waiting", { type: "look", hidden: true, idle: 0 })).toEqual({ state: "delay", effects: [{ do: "wait", ms: 0 }] });
  expect(reload("waiting", { type: "look", hidden: false, idle: AWAY_MS }).state).toBe("delay");
  // Hidden already when it learns of the release: no wait for a look.
  expect(reload("current", { type: "stale", delay: 0, urgent: false, hidden: true, idle: 0 }).state).toBe("delay");
  // A release it can't work with goes at the first safe moment, also from waiting.
  expect(reload("waiting", { type: "stale", delay: 0, urgent: true, ...here }).state).toBe("delay");
  expect(reload("current", { type: "stale", delay: 0, urgent: true, ...here }).state).toBe("delay");
});

test("check: a refusal asks most, over a server gone; and asks for the page's own code too, as a failed request does", () => {
  const busy = check(CHECK_START, { type: "ask", why: "loaded", now: T });
  for (const order of [
    ["a request failed", REFUSED],
    [REFUSED, "a request failed"],
  ]) {
    const asked = check(busy.state, ...order.map((why, i) => ({ type: "ask" as const, why, now: T + 10 + i })));
    expect(check(asked.state, { type: "done", now: T + 5000 }).effects).toEqual([{ do: "run", why: REFUSED }]);
  }
  expect([REFUSED, "a request failed", "reconnected", "later", "shown"].map(isStrong)).toEqual([true, true, true, false, false]);
});
