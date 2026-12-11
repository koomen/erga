// The page's two processes across a redeploy (live.ts), each one value and one pure function. live.ts keeps the
// values, does the effects they return, and owns one timer for each: a new "wait" replaces the one before.
//
// The check: is this page's code still the server's?
//
//   idle --ask--> checking --done--> idle                      (asked again meanwhile: once more after, MIN_GAP_MS later)
//                 checking --failed--> waiting --timer--> checking   (the server restarts: a little later each time)
//   idle --ask, too soon after the last check--> waiting --timer--> checking
//   any --reloading--> reloading                               (the page goes: no more checks)
//
// The reload, once the code is stale. A release the page's code can still work with waits until the person is away
// (the tab hidden, or no input for AWAY_MS): an open page is not taken from under them for it. One it can't work with
// (`urgent`: another WIRE, an API that refused the page's call, a file of the page's that didn't load) goes at the
// first safe moment. A server that was gone for a moment (no answer, a 5xx) makes no release urgent.
//
//   current --stale, here, not urgent--> waiting --look, away--> delay;  waiting --look, here--> waiting
//   current --stale, away or urgent--> delay;  waiting --stale, urgent--> delay
//   delay --timer--> quiet <--timer, blocked--> quiet
//   quiet --timer, not blocked--> calm --idle--> flushing --flushed--> reloading
//   calm --idle, blocked--> quiet;  flushing --flushed, not all, or blocked--> quiet

/** At most one check every few seconds. */
export const MIN_GAP_MS = 3000;
/**
 * The server refused the page's own code: an API answered 400 or 404 (a call the old way). A release found then is one
 * this page can't work with (live.ts: urgent). A server that is gone for a moment (no answer, a 5xx) is not that: a
 * deploy's restart reloads no tab in use.
 */
export const REFUSED = "the server refused a request";
/** The reasons that also look at the page itself: one of them wins over any other, and a refusal over those. */
const STRONG = new Set(["a request failed", "reconnected", REFUSED]);
export const isStrong = (why: string) => STRONG.has(why);
const rank = (why: string) => (why == REFUSED ? 2 : isStrong(why) ? 1 : 0);
/** Of two reasons for a check, the one that asks most. */
const stronger = (have: string | null, why: string) => (have == null || rank(why) > rank(have) ? why : have);

export type CheckState =
  | { at: "idle"; last: number; failures: number }
  | { at: "waiting"; why: string; last: number; failures: number }
  /** `next`: why another check is wanted after this one, if it is. */
  | { at: "checking"; why: string; next: string | null; last: number; failures: number }
  | { at: "reloading" };

export type CheckEvent =
  | { type: "ask"; why: string; now: number }
  | { type: "timer"; now: number }
  | { type: "done"; now: number }
  | { type: "failed" }
  | { type: "reloading" };

export type CheckEffect = { do: "run"; why: string } | { do: "wait"; ms: number };

export const CHECK_START: CheckState = { at: "idle", last: 0, failures: 0 };

/** A check for `why`, now or once the gap since the last one has passed. */
function ask(last: number, failures: number, why: string, now: number, gapMs: number): { state: CheckState; effects: CheckEffect[] } {
  const wait = last + gapMs - now;
  return wait > 0
    ? { state: { at: "waiting", why, last, failures }, effects: [{ do: "wait", ms: wait }] }
    : { state: { at: "checking", why, next: null, last: now, failures }, effects: [{ do: "run", why }] };
}

export function checkStep(s: CheckState, e: CheckEvent, gapMs = MIN_GAP_MS): { state: CheckState; effects: CheckEffect[] } {
  const same = { state: s, effects: [] };
  if (s.at == "reloading") return same;
  switch (e.type) {
    case "reloading":
      return { state: { at: "reloading" }, effects: [] };
    case "ask":
      if (s.at == "checking") return { state: { ...s, next: stronger(s.next, e.why) }, effects: [] };
      return ask(s.last, s.failures, s.at == "waiting" ? stronger(s.why, e.why) : e.why, e.now, gapMs);
    case "timer":
      return s.at == "waiting" ? ask(s.last, s.failures, s.why, e.now, gapMs) : same;
    case "done":
      if (s.at != "checking") return same;
      return s.next == null ? { state: { at: "idle", last: s.last, failures: 0 }, effects: [] } : ask(s.last, 0, s.next, e.now, gapMs);
    case "failed":
      // The server isn't answering (it's restarting): ask again, for the reason that asks most, a little later each time.
      if (s.at != "checking") return same;
      return {
        state: { at: "waiting", why: stronger(s.next, s.why), last: s.last, failures: s.failures + 1 },
        effects: [{ do: "wait", ms: Math.min(15_000, 1000 * 2 ** s.failures) }],
      };
  }
}

/** A page that waits for a release looks this often whether the person is away. */
export const LOOK_MS = 30_000;
/** Away: no input from the person for this long (or the tab hidden). */
export const AWAY_MS = 10 * 60_000;

/** Whether the person is away: the tab `hidden`, or no input for `idle` ms. */
export interface Away {
  hidden: boolean;
  idle: number;
}
const isAway = (a: Away) => a.hidden || a.idle >= AWAY_MS;

export type ReloadState = "current" | "waiting" | "delay" | "quiet" | "calm" | "flushing" | "reloading";

export type ReloadEvent =
  /**
   * The page's code is stale. `delay`: how long a page that reloaded a moment ago waits first. `urgent`: the page's code
   * can no longer work with the server's.
   */
  | ({ type: "stale"; delay: number; urgent: boolean } & Away)
  /** A waiting page looks again whether the person is away. */
  | ({ type: "look" } & Away)
  /** `blocked`: the person types, composes, drags or holds the mouse button, or a script holds the page. */
  | { type: "timer"; blocked: boolean }
  /** The browser is idle. */
  | { type: "idle"; blocked: boolean }
  /** What the page holds went to the server (`ok`), or couldn't yet. */
  | { type: "flushed"; ok: boolean; blocked: boolean };

export type ReloadEffect =
  | { do: "wait"; ms: number }
  | { do: "look"; ms: number }
  | { do: "whenIdle" }
  | { do: "flush" }
  | { do: "reload" };

export function reloadStep(s: ReloadState, e: ReloadEvent): { state: ReloadState; effects: ReloadEffect[] } {
  const same = { state: s, effects: [] };
  const quiet = (ms: number): { state: ReloadState; effects: ReloadEffect[] } => ({ state: "quiet", effects: [{ do: "wait", ms }] });
  switch (e.type) {
    case "stale":
      if (s != "current" && !(s == "waiting" && e.urgent)) return same;
      if (e.urgent || isAway(e)) return { state: "delay", effects: [{ do: "wait", ms: Math.max(0, e.delay) }] };
      return { state: "waiting", effects: [{ do: "look", ms: Math.max(LOOK_MS, e.delay) }] };
    case "look":
      if (s != "waiting") return same;
      return isAway(e)
        ? { state: "delay", effects: [{ do: "wait", ms: 0 }] }
        : { state: "waiting", effects: [{ do: "look", ms: LOOK_MS }] };
    case "timer":
      if (s != "delay" && s != "quiet") return same;
      return e.blocked ? quiet(400) : { state: "calm", effects: [{ do: "whenIdle" }] };
    case "idle":
      if (s != "calm") return same;
      return e.blocked ? quiet(400) : { state: "flushing", effects: [{ do: "flush" }] };
    case "flushed":
      if (s != "flushing") return same;
      // What the page holds goes to the server first; if it can't yet (offline), try again later.
      if (!e.ok) return quiet(2000);
      return e.blocked ? quiet(400) : { state: "reloading", effects: [{ do: "reload" }] };
  }
}

// The files of Erga's that didn't load (live.ts's `missed`): by address, each with when it first didn't, at most
// MAX_MISSES of them. A page can say any address, again and again (a document's own script): one more time is no new
// miss, and its list stays small. Each is asked for again a while after its own miss, whatever came after it: a page
// that says a new address every few seconds keeps no other file from being asked for (oracle-layout, 2026-12-11).

/**
 * How long after a file that didn't load an answer with this page's own release says that the file is truly missing:
 * long enough for a release that rolls out to answer (its old version may answer first).
 */
export const MISS_MS = 10_000;
/** At most this many files that didn't load are kept; more are no news. */
export const MAX_MISSES = 16;
export type Misses = ReadonlyMap<string, number>;

/** `url` didn't load `at`: a new miss, unless it is known, or the list is full. */
export function addMiss(m: Misses, url: string, at: number): Misses {
  return m.has(url) || m.size >= MAX_MISSES ? m : new Map(m).set(url, at);
}

/** The files to ask for again `now`: each `waitMs` or more after its own miss. */
export function askAgain(m: Misses, now: number, waitMs: number): string[] {
  return [...m].filter(([, at]) => now - at >= waitMs).map(([url]) => url);
}
