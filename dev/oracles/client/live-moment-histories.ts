// Histories of `client.live.release-and-reload` (./live-runtime.ts), each with its model: the moment a page whose code
// is stale reloads ("moment"): not while the person types, points or composes, not while a script holds it back; for a
// release its code can work with, only once the person is away. The page meets each reason as it does: its own
// requests answered (./live-kept-histories.ts, withPage), a file that didn't load.

import { Schema } from "effect";
import { loadLive } from "./live-asks-histories.ts";
import { MISS_MS } from "../../../client/live/release-state.ts";
import {
  A_MOMENT,
  AS_ME,
  GONE,
  heardOnTheWayDown,
  NOT_THERE,
  named,
  THEN_OFFLINE,
  REFUSES,
  RELOADS_AT,
  SILENT,
  STALE_AT,
  THERE,
  withPage,
} from "./live-kept-histories.ts";
// ================================================================ moment

const AGES = {
  none: [],
  one: [5000],
  two: [100_000, 5000],
  "a quarter of an hour": [900_000, 5000],
  "long ago": [1_200_000],
  many: [2_400_000, 2_200_000, 2_000_000, 1_800_000, 1_600_000, 1_400_000, 1_200_000],
} as const;

export const MomentSchema = Schema.Struct({
  kind: Schema.Literal("moment"),
  /** The reloads for a release that this tab made before (a deploy that rolls out answers from two versions). */
  recent: Schema.Literals(["none", "one", "two", "a quarter of an hour", "long ago", "many"]),
  hidden: Schema.Boolean,
  /** The server's WIRE: the page's code can still work with it ("same": it waits until the person is away), or not. */
  wire: Schema.Literals(["same", "another"]),
  /**
   * Why the page asked the server: the tab shown again; a request of the page failed as a server gone for a moment
   * fails (no answer, a 5xx: a deploy's restart); or an API refused the page's call (400: its code can't talk to the
   * server); or an API isn't there (404), also when the page asks again a while later (MISS_MS), or only for a moment (a
   * server that starts again), or for a moment and then another one isn't for good (a second 404 after the first was
   * asked again), or it isn't, and the page's second ask has no answer, or a change's isn't (a POST: the page never
   * sends a change again, and asks for the release instead, which is there), or one there only for the person signed
   * in (the page asks again as the person: with their cookies); or a request of the page's had no answer (offline, or a server gone); or one of the editor's files didn't
   * load (its code can't run); or the page says one didn't, and the tab finds it (the page's word: no reason).
   */
  ask: Schema.Literals([
    "shown",
    "a request failed",
    "the server refused a request",
    "an API isn't there",
    "an API isn't there for a moment",
    "an API isn't there for a moment, then another not at all",
    "an API isn't there, then no answer",
    "a change's API isn't there",
    "an API isn't there for a moment, and never for a stranger",
    "no answer",
    "a file didn't load",
    "the page says a present file didn't load",
  ]),
  /** How long the person did nothing before the page learned it is stale (from the page's load): away at 10 minutes. */
  quiet: Schema.Literals(["a moment", "9.5 minutes", "10 minutes"]),
  /** The person leaves the tab 20 s after the page learned it is stale. */
  hides: Schema.Boolean,
  /** The browser has no idle callback; or says at once that it is idle; or is busy, and says so after the longest wait. */
  idle: Schema.Literals(["no api", "at once", "busy"]),
  /** What the page holds for the server: nothing; sent; sent at the second try; a save that fails; one that never ends. */
  flush: Schema.Literals(["nothing", "sent", "not yet", "fails", "hangs"]),
  /**
   * The server as the page is about to reload: it answers; it has no answer at the first try (offline: the reload
   * would get the browser's copy of the page from before the release; the hunt's seeds 10005, 10016 and 10028,
   * 2026-12-11), then answers; it never answers; it answers 401 (a sign-in that lapsed, behind a company's sign-in:
   * an answer of the server's own, and the reload lands on the sign-in); or 500 or 503 (a server in trouble: no answer).
   */
  reach: Schema.Literals(["answers", "not at first", "never", "401", "500", "503"]),
  /** What the person and the page's scripts do, in ms after the page learned that it is stale (negative: before). */
  does: Schema.Array(
    Schema.Struct({
      at: Schema.Literals([-2100, -1000, 0, 300, 1100, 2900, 5000, 13_000, 14_900, 16_000, 36_000]),
      /** The page's own handler stops the event where it happens: it never comes back up to the window. */
      stopped: Schema.Boolean,
      what: Schema.Literals([
        "keydown",
        "input",
        "wheel",
        "touchmove",
        "keys in a frame",
        "pointerdown",
        "pointerup",
        "pointercancel",
        "blur",
        "compositionstart",
        "compositionend",
        "hold",
        "let go",
      ]),
    })
  ).check(Schema.isMaxLength(6)),
});
export type Moment = typeof MomentSchema.Type;

const MOMENT_WATCH_MS = 60_000;
const QUIET = { "a moment": 0, "9.5 minutes": 570_000, "10 minutes": 600_000 } as const;
const HIDE_AT = 20_000;
const AWAY = 600_000;
const inOrder = (h: Moment) => [...h.does].sort((a, b) => a.at - b.at);

/**
 * A stale page whose code can still work with the server's waits while the person is here: in a tab that is shown, with
 * their input in the last 10 minutes (counted from the page's load; reading counts, as the frame tells it). It looks
 * again every 30 s (or after the delay below), and at once when the tab is hidden; away, it goes on. One whose code
 * can't work with the server (another WIRE, or an API refused its call) goes on at once; an API that isn't there
 * (404) goes on once it isn't there either when the page asks again, MISS_MS later; a server gone for a moment (no
 * answer, a 5xx, a 404 that is there when asked again) is no such reason. Then it reloads at the
 * first safe moment. It first waits out the delay of a tab that reloaded in the last quarter
 * of an hour (20 s after the last of one, 40 s of two). Then it looks every 0.4 s: not while the person composes,
 * holds the pointer down, did anything in the last 2.5 s, or a script holds the page (a hidden tab is always free); then
 * once the browser is idle and the person still isn't busy; then once what the page holds is on the server and the server answers at all (2 s
 * later again if not; a save that doesn't end counts as not, after 10 s). What the person does counts also when the
 * page's own handler stops the event.
 */
/** A second API not there comes this long after the first one's ask again. */
const AGAIN = 1000;

export function momentModel(h: Moment) {
  const does = inOrder(h);
  const ages: readonly number[] = AGES[h.recent];
  const fresh = ages.filter((a) => a < 900_000);
  const delay = fresh.length ? Math.min(600_000, 10_000 * 2 ** fresh.length) - fresh[fresh.length - 1]! : 0;
  const hiddenAt = (t: number) => h.hidden || (h.hides && t >= HIDE_AT);
  const loaded = -(STALE_AT + QUIET[h.quiet]);
  const lastInput = (t: number) =>
    Math.max(
      loaded,
      ...does
        .filter((d) => d.at < t && !["pointerup", "pointercancel", "blur", "compositionstart", "hold", "let go"].includes(d.what))
        .map((d) => d.at)
    );
  const away = (t: number) => hiddenAt(t) || t - lastInput(t) >= AWAY;
  let start: number | null = null;
  // (Whether the page set out at the hide itself: then it has heard it, and doesn't wait for the person.)
  let atHide = false;
  if (h.wire == "another" || h.ask == "the server refused a request" || h.ask == "a file didn't load" || away(0))
    start = Math.max(0, delay);
  else {
    const looks = [...(h.hides ? [HIDE_AT] : [])];
    for (let t = Math.max(30_000, delay); t <= MOMENT_WATCH_MS; t += 30_000) looks.push(t);
    start = looks.sort((a, b) => a - b).find((t) => away(t)) ?? null;
    // (Not there when asked again: from then on, as a refusal.)
    const refusedAt =
      h.ask == "an API isn't there"
        ? MISS_MS
        : h.ask == "an API isn't there for a moment, then another not at all"
          ? 2 * MISS_MS + AGAIN
          : null;
    if (refusedAt != null && (start == null || start > refusedAt)) start = Math.max(refusedAt, delay);
    atHide = h.hides && !h.hidden && start == HIDE_AT && HIDE_AT - lastInput(HIDE_AT) < AWAY;
  }
  const before0 = ages.map((a) => -a);
  // (The page's ask before it reloads signs nobody out: a 401 there is the server's answer, and the reload shows the sign-in.)
  if (start == null) return { reloadAt: null, flushes: 0, reloads: before0, signedOut: 0 };
  const idleAt = (t: number) => (!hiddenAt(t) && h.idle == "busy" ? 1000 : 0);
  const busyAt = (t: number) => {
    let active = Number.NEGATIVE_INFINITY;
    let pressed = false;
    let composing = false;
    let held = false;
    for (const d of does) {
      if (d.at >= t) break;
      if (d.what == "pointerdown") pressed = true;
      if (d.what == "pointerup" || d.what == "pointercancel" || d.what == "blur") pressed = false;
      if (d.what == "compositionstart") composing = true;
      if (d.what == "compositionend") composing = false;
      if (d.what == "hold") held = true;
      if (d.what == "let go") held = false;
      if (!["pointerup", "pointercancel", "blur", "compositionstart", "hold", "let go"].includes(d.what)) active = d.at;
    }
    // (A timer that ends as the tab is hidden ends first: the page hears the hide after it, as it hears what the person
    // does at that moment.)
    // A page that set out at the hide has heard it already.
    return !(h.hidden || (h.hides && (t > HIDE_AT || (atHide && t == HIDE_AT)))) && (composing || pressed || held || t - active < 2500);
  };
  let flushes = 0;
  let tries = 0;
  let reloadAt: number | null = null;
  for (let t = start; t <= MOMENT_WATCH_MS; ) {
    if (busyAt(t)) {
      t += 400;
      continue;
    }
    const idleMs = idleAt(t);
    t += idleMs;
    if (t > MOMENT_WATCH_MS) break;
    if (idleMs && busyAt(t)) {
      t += 400;
      continue;
    }
    if (h.flush != "nothing") flushes++;
    tries++;
    const reached = h.reach == "answers" || h.reach == "401" || (h.reach == "not at first" && tries > 1);
    if (h.flush == "hangs") t += 12_000;
    else if (!reached || h.flush == "fails" || (h.flush == "not yet" && flushes == 1)) t += 2000;
    else {
      reloadAt = t;
      break;
    }
  }
  const before = ages.map((a) => -a);
  return { reloadAt, flushes, reloads: reloadAt == null ? before : [...before.slice(-5), reloadAt], signedOut: 0 };
}

export async function momentDrive(h: Moment): Promise<ReturnType<typeof momentModel>> {
  let build = "11111111";
  let reaches = 0;
  const reach = () =>
    h.reach == "401"
      ? 401
      : h.reach == "500"
        ? 500
        : h.reach == "503"
          ? 503
          : h.reach == "never" || (h.reach == "not at first" && ++reaches == 1)
            ? null
            : 200;
  return await withPage({ has: build, build: () => build, idle: h.idle != "no api", wire: h.wire, reach }, async (env) => {
    const g = globalThis as unknown as { requestIdleCallback?: unknown };
    const onTheWayDown = heardOnTheWayDown();
    if (h.idle != "no api") {
      const whenIdle = (fn: () => void, opts?: { timeout?: number }) => setTimeout(fn, h.idle == "busy" ? (opts?.timeout ?? 50) : 0);
      g.requestIdleCallback = whenIdle;
      env.win.requestIdleCallback = whenIdle;
    }
    const stale = env.nowMs() + STALE_AT + QUIET[h.quiet];
    const ages: readonly number[] = AGES[h.recent];
    if (ages.length) env.storage.set(RELOADS_AT, JSON.stringify(ages.map((a) => stale - a)));
    let reloadAt: number | null = null;
    const reload = env.location.reload;
    env.location.reload = () => {
      reloadAt = env.nowMs() - stale;
      reload();
    };

    await loadLive();
    await env.flushMicrotasks();
    // (The person was signed in when the page loaded.)
    const account = env.doc.createElement("div");
    account.setAttribute("data-erga-account", "in");
    env.doc.body.append(account);
    const api = env.api();
    let signedOut = 0;
    api.signedOut(() => signedOut++);
    let held = false;
    let flushes = 0;
    api.hold(() => null);
    api.hold(() => {
      throw new Error("a broken hold");
    });
    api.hold(() => (held ? "a drag" : null));
    if (h.flush != "nothing")
      api.flush(() => {
        flushes++;
        if (h.flush == "fails") return Promise.reject(new Error("offline"));
        if (h.flush == "hangs") return new Promise<boolean>(() => {});
        return Promise.resolve(h.flush == "sent" || flushes > 1);
      });
    if (h.hidden) env.doc.visibilityState = "hidden";

    // (In steps of 0.1 s, each with time for a save's answer to arrive: a reload is seen at the moment it happens.)
    const to = async (t: number) => {
      while (env.nowMs() < stale + t) {
        await env.advance(Math.min(100, stale + t - env.nowMs()));
        await env.flushMicrotasks(20);
      }
    };
    const act = ({ what, stopped }: Moment["does"][number]) => {
      if (what == "keys in a frame") api.activity();
      else if (what == "hold") held = true;
      else if (what == "let go") held = false;
      else if (stopped) for (const fn of onTheWayDown.get(what) ?? []) fn({ type: what });
      else env.win.dispatchEvent({ type: what });
    };
    const does = inOrder(h);
    // (The person's long quiet: nothing happens in it.)
    await env.advance(QUIET[h.quiet]);
    await env.flushMicrotasks(20);
    for (const d of does.filter((d) => d.at < 0)) {
      await to(d.at);
      act(d);
    }
    await to(0);
    build = "22222222";
    // (As the page meets it: its own request answered, a script that says a file didn't load.)
    if (h.ask == "shown") api.check(h.ask);
    else if (h.ask == "a file didn't load") api.missed("a chunk didn't load", "https://pages.example.com/_erga/chunk-11111111.js");
    else if (h.ask == "the page says a present file didn't load") api.pageMissed("the page's chunk didn't load", THERE);
    else
      await (env.win.fetch as typeof fetch)(
        h.ask == "a request failed"
          ? GONE
          : h.ask == "no answer"
            ? SILENT
            : h.ask == "an API isn't there"
              ? NOT_THERE
              : h.ask == "an API isn't there for a moment, and never for a stranger"
                ? AS_ME
                : h.ask == "a change's API isn't there"
                  ? new Request(`https://app.example.com${NOT_THERE}`, { method: "POST" })
                  : h.ask == "an API isn't there, then no answer"
                    ? THEN_OFFLINE
                    : h.ask == "an API isn't there for a moment" || h.ask == "an API isn't there for a moment, then another not at all"
                      ? A_MOMENT
                      : REFUSES
      ).catch(() => null);
    await env.flushMicrotasks(20);
    await env.advance(0);
    await env.flushMicrotasks(20);
    const hide = { at: HIDE_AT, what: "hide the tab", stopped: false } as const;
    const second = { at: MISS_MS + AGAIN, what: "a second API not there", stopped: false } as const;
    const later = [
      ...does.filter((d) => d.at >= 0),
      ...(h.hides ? [hide] : []),
      ...(h.ask == "an API isn't there for a moment, then another not at all" ? [second] : []),
    ].sort((a, b) => a.at - b.at);
    for (const d of later) {
      await to(d.at);
      if (d.what == "a second API not there") await (env.win.fetch as typeof fetch)(NOT_THERE);
      else if (d.what == "hide the tab") {
        env.doc.visibilityState = "hidden";
        env.doc.dispatchEvent({ type: "visibilitychange" });
      } else act(d);
    }
    await to(MOMENT_WATCH_MS);
    const reloads = (JSON.parse(env.storage.get(RELOADS_AT) ?? "[]") as number[]).map((t) => t - stale);
    return { reloadAt, flushes, reloads, signedOut };
  });
}

// ================================================================ the histories that are always run

const moment = (does: Moment["does"], rest: Partial<Moment> = {}): Moment => ({
  kind: "moment",
  recent: "none",
  hidden: false,
  wire: "another",
  ask: "shown",
  quiet: "a moment",
  hides: false,
  idle: "no api",
  flush: "nothing",
  reach: "answers",
  does,
  ...rest,
});
const WAITS = ["live:waited"];
const HELD = ["live:held-back"];
const at = (t: Moment["does"][number]["at"], what: Moment["does"][number]["what"], stopped = false) => ({ at: t, what, stopped });

export const momentFixed = named<Moment>("moment", [
  ["nothing-in-the-way", WAITS, moment([])],
  ["a-release-the-code-can-work-with-waits-while-the-tab-is-shown", HELD, moment([], { wire: "same" })],
  // (Reading: the frame tells the shell of a scroll as `keys in a frame` does, through `activity`.)
  ["reader-scrolls", HELD, moment([at(-1000, "keys in a frame"), at(13_000, "keys in a frame")], { wire: "same", quiet: "10 minutes" })],
  ["away-ten-minutes-a-release-goes-while-shown", WAITS, moment([], { wire: "same", quiet: "10 minutes" })],
  ["away-ten-minutes-on-the-next-look", WAITS, moment([], { wire: "same", quiet: "9.5 minutes" })],
  ["the-person-leaves-the-tab-the-release-goes-at-once", WAITS, moment([at(-1000, "keydown")], { wire: "same", hides: true })],
  ["a-refused-request-goes-while-shown", WAITS, moment([], { wire: "same", ask: "the server refused a request" })],
  // (An API gone: found again when the page asks, MISS_MS later, also with the person idle. One gone a moment (a server
  // that starts again: restart404, 2026-12-11) is no reason; the person's edit meanwhile is sent before any reload.)
  ["an-api-not-there-goes-while-shown", WAITS, moment([], { wire: "same", ask: "an API isn't there" })],
  ["an-api-not-there-for-a-moment-waits-while-shown", HELD, moment([], { wire: "same", ask: "an API isn't there for a moment" })],
  // (The page asks again for each refusal after the last was settled; one it can't ask again for is no proof.)
  [
    "then-another-api-not-there-goes-while-shown",
    WAITS,
    moment([], { wire: "same", ask: "an API isn't there for a moment, then another not at all" }),
  ],
  ["a-change-s-api-not-there-is-not-sent-again", HELD, moment([], { wire: "same", ask: "a change's API isn't there" })],
  // (The merger's E13, 2026-12-11: the ask again made without the person's cookies took an address that answers a
  // stranger 404 as refused after a single 404.)
  [
    "an-api-there-for-the-person-is-asked-again-as-the-person",
    HELD,
    moment([], { wire: "same", ask: "an API isn't there for a moment, and never for a stranger" }),
  ],
  ["an-api-not-there-then-no-answer-waits-while-shown", HELD, moment([], { wire: "same", ask: "an API isn't there, then no answer" })],
  [
    "an-api-not-there-for-a-moment-the-edit-meanwhile-is-sent",
    WAITS,
    moment([at(300, "keydown"), at(1100, "input")], {
      wire: "same",
      ask: "an API isn't there for a moment",
      flush: "not yet",
      hides: true,
    }),
  ],
  // (A deploy's restart: a request with no answer, or a 5xx, while the person is here. The release still waits.)
  ["a-server-gone-for-a-moment-waits-while-shown", HELD, moment([], { wire: "same", ask: "a request failed" })],
  ["a-request-with-no-answer-waits-while-shown", HELD, moment([], { wire: "same", ask: "no answer" })],
  // (The gate of 2026-12-11, seed -5334613817277773: a script holds the page, and the tab is hidden; the look that the
  // hide starts finds it hidden, and free.)
  [
    "held-by-a-script-goes-as-the-tab-is-hidden",
    WAITS,
    moment([{ at: 14_900, stopped: false, what: "hold" }], {
      wire: "same",
      ask: "a request failed",
      recent: "one",
      quiet: "9.5 minutes",
      hides: true,
      flush: "sent",
    }),
  ],
  [
    "the-page-s-word-of-a-present-file-waits-while-shown",
    HELD,
    moment([], { wire: "same", ask: "the page says a present file didn't load" }),
  ],
  ["a-file-that-didnt-load-goes-while-shown", WAITS, moment([], { wire: "same", ask: "a file didn't load" })],
  ["a-release-the-code-can-work-with-goes-in-a-hidden-tab", WAITS, moment([at(-1000, "keydown")], { wire: "same", hidden: true })],
  ["waits-for-the-typing-to-end", WAITS, moment([at(-1000, "keydown")])],
  ["two-and-a-half-seconds-after-the-last-key", WAITS, moment([at(-2100, "keydown")])],
  ...(["input", "wheel", "touchmove", "keys in a frame"] as const).map((what): [string, string[], Moment] => [
    `waits-after-${what.replaceAll(" ", "-")}`,
    WAITS,
    moment([at(-1000, what)]),
  ]),
  ["never-while-the-pointer-is-down", HELD, moment([at(-1000, "pointerdown")])],
  ...(["pointerup", "pointercancel", "blur"] as const).map((what): [string, string[], Moment] => [
    `the-pointer-is-let-go-by-${what}`,
    WAITS,
    moment([at(-2100, "pointerdown"), at(300, what)]),
  ]),
  ["a-click-counts-as-something-done", WAITS, moment([at(-1000, "pointerdown"), at(0, "pointerup")])],
  ["never-while-composing", HELD, moment([at(-1000, "compositionstart")])],
  ["a-key-that-the-page-s-own-handler-stops", WAITS, moment([at(-1000, "keydown", true)])],
  ["a-press-that-the-page-s-own-handler-stops", HELD, moment([at(-1000, "pointerdown", true)])],
  ["a-release-that-the-page-s-own-handler-stops", WAITS, moment([at(-2100, "pointerdown"), at(300, "pointerup", true)])],
  ["a-composition-that-the-page-s-own-handler-stops", HELD, moment([at(-1000, "compositionstart", true)])],
  [
    "a-composition-s-end-that-the-page-s-own-handler-stops",
    WAITS,
    moment([at(-1000, "compositionstart"), at(1100, "compositionend", true)]),
  ],
  ["two-and-a-half-seconds-after-the-composition", WAITS, moment([at(-1000, "compositionstart"), at(1100, "compositionend")])],
  ["never-while-a-script-holds-the-page", HELD, moment([at(-1000, "hold")])],
  ["once-the-script-lets-go", WAITS, moment([at(-1000, "hold"), at(2900, "let go")])],
  [
    "a-hidden-tab-does-not-wait-for-the-person",
    WAITS,
    moment([at(-1000, "pointerdown"), at(-1000, "hold"), at(-1000, "compositionstart")], { hidden: true, idle: "busy" }),
  ],
  ["a-busy-browser-is-waited-for", WAITS, moment([], { idle: "busy" })],
  ["typing-while-the-browser-was-busy", WAITS, moment([at(300, "keydown")], { idle: "busy" })],
  ["an-idle-browser-says-so-at-once", WAITS, moment([at(-1000, "wheel")], { idle: "at once" })],
  ["what-the-page-holds-goes-first", WAITS, moment([], { flush: "sent" })],
  ["sent-at-the-second-try", WAITS, moment([], { flush: "not yet" })],
  ["never-while-the-save-fails", HELD, moment([], { flush: "fails" })],
  // (Offline, a reload gets the browser's copy of the page from before the release: the hunt's seeds 10005, 10016 and
  // 10028, 2026-12-11.)
  ["waits-for-the-server-to-answer-then-reloads", WAITS, moment([], { reach: "not at first" })],
  ["never-while-the-server-has-no-answer", HELD, moment([], { reach: "never" })],
  // (Behind a company's sign-in, a tab whose sign-in lapsed: the server's 401 is its answer, and the reload lands on the
  // sign-in. A 503 is no answer.)
  ["a-401-is-an-answer-it-reloads", WAITS, moment([], { reach: "401" })],
  ["never-while-the-server-answers-503", HELD, moment([], { reach: "503" })],
  ["never-while-the-server-answers-500", HELD, moment([], { reach: "500" })],
  ["never-while-the-save-does-not-end", HELD, moment([], { flush: "hangs", hidden: true })],
  ["a-tab-that-reloaded-a-moment-ago-waits", WAITS, moment([at(14_900, "keydown")], { recent: "one" })],
  ["longer-after-two-reloads", WAITS, moment([at(36_000, "keydown")], { recent: "two" })],
  ["a-reload-a-quarter-of-an-hour-ago-does-not-count", WAITS, moment([], { recent: "a quarter of an hour" })],
  ["reloads-long-ago-do-not-count", WAITS, moment([], { recent: "long ago", flush: "sent" })],
  ["the-tab-remembers-its-last-five-reloads", WAITS, moment([], { recent: "many" })],
]);
