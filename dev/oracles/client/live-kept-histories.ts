// Histories of `client.live.release-and-reload` (./live-runtime.ts), each with its model: the moment a page whose code
// is stale reloads ("moment"), and what it keeps as it goes and the next page puts back ("kept").

import { Schema } from "effect";
import { mountLive } from "../../../client/live/live.ts";
import { WIRE } from "../../../shared/assets.ts";
import { RESTORE_KEY, type restored, type restoredFor, type Saved } from "../../../client/live/restore.ts";
import { loadLive } from "./live-asks-histories.ts";
import {
  type FakeDocument,
  FakeDetailsElement,
  FakeElement,
  FakeInputElement,
  FakeSelectElement,
  FakeTextAreaElement,
  type LiveHarness,
  withLiveEnv,
} from "./live-dom-harness.ts";

const jsonRes = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
const RELOADS_AT = "erga:live:reloads";
const GONE = "/api/gone";
const SILENT = "/api/silent";
const REFUSES = "/api/refuses";
/** The page learns that its code is stale this long after it loaded. */
const STALE_AT = 5000;

/**
 * A page that uses the main.js of the build `has`, and a server whose release names the main.js of `build()`. `wire`:
 * whether the page's code can still work with that server's ("same"), or not, which reloads it while the person is here.
 */
const withPage = <T>(
  opts: {
    has: string;
    build: () => string;
    idle?: boolean;
    wire?: "same" | "another";
    early?: ((l: ReturnType<LiveHarness["api"]>) => void)[];
  },
  fn: (env: LiveHarness) => Promise<T>
): Promise<T> =>
  withLiveEnv(
    {
      url: "https://app.example.com/board?task=7",
      pollMs: 600_000,
      withIdle: opts.idle ?? false,
      preQueue: opts.early,
      // (The page's own requests: an API that is gone a moment (a deploy's restart), or one that refuses its call.)
      fetchImpl: async (input) =>
        String(input) == GONE
          ? new Response("", { status: 502 })
          : String(input) == SILENT
            ? Promise.reject(new TypeError("Failed to fetch"))
            : String(input) == REFUSES
              ? new Response("", { status: 404 })
              : jsonRes({
                  version: "v1",
                  wire: (opts.wire ?? "another") == "same" ? WIRE : WIRE + 1,
                  files: { "main.js": `/_erga/main-${opts.build()}.js` },
                }),
    },
    async (env) => {
      const script = env.doc.createElement("script");
      script.setAttribute("src", `/_erga/main-${opts.has}.js`);
      env.doc.head.append(script);
      return await fn(env);
    }
  );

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
   * fails (no answer, a 5xx: a deploy's restart); or an API refused the page's call (400, 404: its code can't talk to the
   * server); or a request of the page's had no answer (offline, or a server gone); or one of the editor's files didn't
   * load (its code can't run).
   */
  ask: Schema.Literals(["shown", "a request failed", "the server refused a request", "no answer", "a file didn't load"]),
  /** How long the person did nothing before the page learned it is stale (from the page's load): away at 10 minutes. */
  quiet: Schema.Literals(["a moment", "9.5 minutes", "10 minutes"]),
  /** The person leaves the tab 20 s after the page learned it is stale. */
  hides: Schema.Boolean,
  /** The browser has no idle callback; or says at once that it is idle; or is busy, and says so after the longest wait. */
  idle: Schema.Literals(["no api", "at once", "busy"]),
  /** What the page holds for the server: nothing; sent; sent at the second try; a save that fails; one that never ends. */
  flush: Schema.Literals(["nothing", "sent", "not yet", "fails", "hangs"]),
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
 * can't work with the server (another WIRE, or an API refused its call) goes on at once; a server gone for a moment
 * (no answer, a 5xx) is no such reason. Then it reloads at the
 * first safe moment. It first waits out the delay of a tab that reloaded in the last quarter
 * of an hour (20 s after the last of one, 40 s of two). Then it looks every 0.4 s: not while the person composes,
 * holds the pointer down, did anything in the last 2.5 s, or a script holds the page (a hidden tab is always free); then
 * once the browser is idle and the person still isn't busy; then once what the page holds is on the server (2 s
 * later again if not; a save that doesn't end counts as not, after 10 s). What the person does counts also when the
 * page's own handler stops the event.
 */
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
  if (h.wire == "another" || h.ask == "the server refused a request" || h.ask == "a file didn't load" || away(0))
    start = Math.max(0, delay);
  else {
    const looks = [...(h.hides ? [HIDE_AT] : [])];
    for (let t = Math.max(30_000, delay); t <= MOMENT_WATCH_MS; t += 30_000) looks.push(t);
    start = looks.sort((a, b) => a - b).find((t) => away(t)) ?? null;
  }
  const before0 = ages.map((a) => -a);
  if (start == null) return { reloadAt: null, flushes: 0, reloads: before0 };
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
    return !(h.hidden || (h.hides && t > HIDE_AT)) && (composing || pressed || held || t - active < 2500);
  };
  let flushes = 0;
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
    if (h.flush == "fails" || (h.flush == "not yet" && flushes == 1)) t += 2000;
    else if (h.flush == "hangs") t += 12_000;
    else {
      reloadAt = t;
      break;
    }
  }
  const before = ages.map((a) => -a);
  return { reloadAt, flushes, reloads: reloadAt == null ? before : [...before.slice(-5), reloadAt] };
}

type Hears = (ev: unknown) => void;
/** The window's listeners that hear an event on its way down: the only ones that hear one the page's own handler stops. */
function heardOnTheWayDown(): Map<string, Hears[]> {
  const g = globalThis as unknown as { addEventListener: (type: string, fn: Hears, opts?: boolean | { capture?: boolean }) => void };
  const heard = new Map<string, Hears[]>();
  const listen = g.addEventListener;
  g.addEventListener = (type, fn, opts) => {
    if (opts === true || (typeof opts == "object" && opts.capture)) heard.set(type, [...(heard.get(type) ?? []), fn]);
    listen(type, fn, opts);
  };
  return heard;
}

export async function momentDrive(h: Moment): Promise<ReturnType<typeof momentModel>> {
  let build = "11111111";
  return await withPage({ has: build, build: () => build, idle: h.idle != "no api", wire: h.wire }, async (env) => {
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
    const api = env.api();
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
    else
      await (env.win.fetch as typeof fetch)(h.ask == "a request failed" ? GONE : h.ask == "no answer" ? SILENT : REFUSES).catch(() => null);
    await env.flushMicrotasks(20);
    await env.advance(0);
    await env.flushMicrotasks(20);
    const hide = { at: HIDE_AT, what: "hide the tab", stopped: false } as const;
    const later = [...does.filter((d) => d.at >= 0), ...(h.hides ? [hide] : [])].sort((a, b) => a.at - b.at);
    for (const d of later) {
      await to(d.at);
      if (d.what == "hide the tab") {
        env.doc.visibilityState = "hidden";
        env.doc.dispatchEvent({ type: "visibilitychange" });
      } else act(d);
    }
    await to(MOMENT_WATCH_MS);
    const reloads = (JSON.parse(env.storage.get(RELOADS_AT) ?? "[]") as number[]).map((t) => t - stale);
    return { reloadAt, flushes, reloads };
  });
}

// ================================================================ kept

const FieldSchema = Schema.Struct({
  type: Schema.Literals([
    "text",
    "textarea",
    "checkbox",
    "radio",
    "select",
    "password",
    "file",
    "hidden",
    "submit",
    "button",
    "reset",
    "image",
  ]),
  /** How the page tells the field from the others: by its id, by its box's id, by its place alone, or by its place though it has an id (another element has the same). */
  place: Schema.Literals(["its id", "a box's id", "no id", "a shared id"]),
  /** The person changed it. */
  typed: Schema.Boolean,
  /** In a part of the page that asked not to be kept. */
  skip: Schema.Boolean,
  /** On the next page: there as the page starts; a moment later; after the 8 s; with another value from the server; changed by the person already; not at all; another element in its place. */
  next: Schema.Literals(["there", "late", "too late", "another default", "typed again", "gone", "something else"]),
});
type Field = typeof FieldSchema.Type;

export const KeptSchema = Schema.Struct({
  kind: Schema.Literal("kept"),
  /** The page goes for a new release, or the person reloads it. */
  leave: Schema.Literals(["a release", "by hand"]),
  /** The next page loads in a tab the person isn't looking at, which they show a moment later. */
  comes: Schema.Literals(["shown", "hidden"]),
  /** A connection of the page that comes is gone as it loads: its note takes the foot of the page. */
  gone: Schema.Boolean,
  /** How the next page loads. */
  load: Schema.Literals(["reload", "navigate"]),
  fields: Schema.Array(FieldSchema).check(Schema.isMaxLength(5)),
  scroll: Schema.Literals(["top", "down", "across", "down and across"]),
  /** The next page is long and wide enough from the start; a moment later; never. */
  room: Schema.Literals(["ready", "grows", "short"]),
  pane: Schema.Literals(["top", "down", "across", "down and across"]),
  /** The next page's panel scrolls from the start; once it is long and wide enough; once it is shown; to 2 px short of where it is told. */
  paneThen: Schema.Literals(["ready", "grows", "not yet", "snaps"]),
  more: Schema.Literals(["absent", "open", "closed"]),
  focus: Schema.Literals(["nothing", "the search field", "a button", "the frame", "the page"]),
  focusThen: Schema.Literals(["at once", "shown later", "takes later"]),
  /** What the person does on the next page, 0.15 s in. */
  touch: Schema.Literals(["none", "keydown", "pointerdown", "wheel", "touchmove"]),
  keeps: Schema.Array(
    Schema.Struct({
      name: Schema.Literals(["editor", "agent", "board"]),
      holds: Schema.Literals(["a little", "a lot", "to the brim", "nothing", "throws"]),
      /** Kept for a reload by hand too. */
      every: Schema.Boolean,
      /** `every` is a question, asked as the page goes (before, it answers the other way). */
      asked: Schema.Boolean,
      /** Asked before live.js loaded. */
      early: Schema.Boolean,
    })
  ).check(Schema.isMaxLength(3)),
  /** The tab's storage takes everything; no more than 420,000 characters in one entry; no more than 20,000; nothing. */
  storage: Schema.Literals(["plenty", "tight", "scant", "none"]),
});
export type Kept = typeof KeptSchema.Type;

const SCROLL = { top: [0, 0], down: [0, 120], across: [5, 0], "down and across": [5, 120] } as const;
const PANE = { top: [0, 0], down: [0, 180], across: [12, 0], "down and across": [12, 180] } as const;
const TICKS = ["checkbox", "radio"];
const KEPT_TYPES = ["text", "textarea", "checkbox", "radio", "select"];
const NAMES = ["editor", "agent", "board"] as const;
/** The first look of the next page after the person's touch, and after everything late is there. */
const LATE_MS = 500;
const TOUCH_MS = 150;
/** What a keeper keeps, in characters: over the 200,000 that may stay when the storage is full, and exactly that many once quoted. */
const A_LOT = 250_000;
const BRIM = 199_998;
const LIMIT = { tight: 420_000, scant: 20_000 } as const;
/** Where the next page is as it starts, and where its own code scrolled its list: 40 px down. */
const OWN_PLACE = 40;
type Value = string | boolean | null;

/** What a field shows: on the page that goes (`next` undefined), or on the next one before anything is put back. */
function shows(f: Field, i: number, next?: Field["next"]): { was: Value; value: Value } {
  const typed = next ? next == "typed again" : f.typed;
  const moved = next == "another default" || next == "typed again";
  if (TICKS.includes(f.type)) return next ? { was: moved, value: next == "another default" } : { was: false, value: typed };
  if (f.type == "select")
    return { was: next == "another default" ? "admin" : "read", value: next && moved ? "admin" : typed ? "edit" : "read" };
  const was = next == "another default" ? `server ${i}` : `was ${i}`;
  return { was, value: typed ? (next ? `mine ${i}` : `typed ${i}`) : was };
}

/** What the tab's storage has of the keepers after the page went, by name; null: no entry at all. */
function keptOf(h: Kept): Map<string, Kept["keeps"][number]["holds"]> | null {
  const asked = new Map([...h.keeps.filter((k) => k.early), ...h.keeps.filter((k) => !k.early)].map((k) => [k.name, k]));
  const named = [...asked.values()].filter((k) => h.leave == "a release" || k.every);
  if (h.storage == "none" || (h.leave == "by hand" && !named.length)) return null;
  const kept = named.filter((k) => k.holds != "throws" && k.holds != "nothing");
  // (The entry's other parts are under 2,000 characters.)
  const limit = h.storage == "plenty" ? Number.POSITIVE_INFINITY : LIMIT[h.storage];
  const fits = (ks: typeof kept) =>
    ks.reduce((n, k) => n + (k.holds == "a lot" ? A_LOT + 2 : k.holds == "to the brim" ? 200_000 : 8), 2000) <= limit;
  // Too much for the storage: what is over 200,000 characters goes; still too much: all that the scripts keep goes.
  const rest = kept.filter((k) => k.holds != "a lot");
  return new Map((fits(kept) ? kept : fits(rest) ? rest : []).map((k) => [k.name, k.holds]));
}

/**
 * A page that reloads for a release keeps its scroll, its panels' scroll, the fields the person changed (never a
 * password, a file, a hidden field, a button, or one in a part that asked not to be kept), the open and closed
 * details, the focus with its caret, and what each script keeps; a page reloaded by hand keeps them when a script asked
 * for that, and only what those scripts keep. When the storage is full, what is over 200,000 characters goes first, then
 * all that the scripts keep: the page's own fields and scroll stay while the storage takes them.
 * The next page puts all of it back as each part arrives, for 8 s: a field only where the person hasn't typed since,
 * the scroll once there is room down and across (to a pixel) and the focus once it takes, neither after the person
 * touched the page. A panel that has the room but takes no scroll yet is tried again until it is there, down and
 * across, or 2 px short; after that it is the page's own to move. What wasn't scrolled stays where the next page has it.
 */
export function keptModel(h: Kept) {
  const kept = keptOf(h);
  const back = kept != null && (h.leave == "a release" || h.load == "reload");
  const fields = h.fields.map((f, i) => {
    if (f.next == "gone" || f.next == "something else") return { value: null, inputs: 0 };
    const now = shows(f, i, f.next).value;
    const put = back && KEPT_TYPES.includes(f.type) && f.typed && !f.skip && f.next != "too late" && f.next != "typed again";
    return { value: put ? shows(f, i).value : now, inputs: put ? 1 : 0 };
  });
  const untouched = (at: number) => at < TOUCH_MS || h.touch == "none";
  const [x, y] = SCROLL[h.scroll];
  const winAt = h.room == "ready" ? 0 : h.room == "grows" ? LATE_MS : 8000;
  const win = (t: number) => (back && h.scroll != "top" && t >= winAt && untouched(winAt) ? [x, y] : [0, OWN_PLACE]);
  const [px, py] = PANE[h.pane];
  const paneAt = h.paneThen == "ready" || h.paneThen == "snaps" ? 0 : LATE_MS;
  const paneBack = (t: number) => back && h.pane != "top" && t >= paneAt && untouched(paneAt);
  const snap = (v: number) => (h.paneThen == "snaps" && v ? v - 2 : v);
  const pane = (t: number) => (paneBack(t) ? [snap(px), snap(py)] : [0, 0]);
  const focusAt = h.focusThen == "at once" ? 0 : LATE_MS;
  const focused = back && (h.focus == "the search field" || h.focus == "a button") && untouched(focusAt);
  return {
    reloads: h.leave == "a release" ? 1 : 0,
    // After a release's reload the page that comes says so in one quiet line, for some seconds (none if the tab keeps
    // nothing); a page that comes in a hidden tab says it once shown, not before.
    // One line at a time: a gone connection's note takes the place of "Erga was updated". The tab's mark is used up.
    updated: {
      hidden: h.comes == "hidden" && h.gone ? ["Reconnecting…"] : [],
      soon: h.gone ? ["Reconnecting…"] : h.leave == "a release" && h.storage != "none" ? ["Erga was updated"] : [],
      end: h.gone ? ["Reconnecting…"] : [],
      left: false,
    },
    fields,
    more: h.more == "absent" ? null : back ? h.more == "open" : h.more != "open",
    soon: { win: win(250), pane: pane(250) },
    settled: {
      win: win(700),
      pane: pane(700),
      active: focused ? (h.focus == "a button" ? "go" : "q") : "none",
      caret: focused && h.focus == "the search field" ? [1, 3] : null,
    },
    // (By then the page's own code moved the panel and the focus: nothing put them back a second time.)
    end: { win: win(9000), pane: [3, 7], list: OWN_PLACE, active: "ok" },
    keeps: NAMES.map((n) => {
      const holds = back ? kept?.get(n) : undefined;
      return holds == "a little" ? { n: 1 } : holds == "a lot" ? A_LOT : holds == "to the brim" ? BRIM : "nothing";
    }),
  };
}

/** What a history of this kind comes to, beside what the next page shows: the oracle's states. */
export function keptStates(h: Kept): string[] {
  const kept = keptOf(h);
  const asked = h.keeps.filter((k) => (h.leave == "a release" || k.every) && k.holds != "throws" && k.holds != "nothing");
  const sideways = h.pane == "across" && keptModel(h).settled.pane[0];
  return [
    ...(kept && kept.size < new Set(asked.map((k) => k.name)).size ? ["live:keepers-dropped"] : []),
    ...(sideways && h.paneThen == "grows" ? ["live:sideways-late"] : []),
    ...(sideways && h.paneThen == "not yet" ? ["live:sideways-stiff"] : []),
  ];
}

/**
 * A panel that scrolls no further than its content lets it, as a browser's does; only once it is shown (`deaf` until
 * then); or one that stops 2 px short.
 */
class Pane extends FakeElement {
  top = 0;
  left = 0;
  scrollWidth = 800;
  clientWidth = 200;
  deaf = false;
  snaps = false;
  constructor(doc: FakeDocument) {
    super(doc, "div");
    Object.defineProperty(this, "scrollTop", {
      get: () => this.top,
      set: (v: number) => {
        const to = Math.min(v, Math.max(0, this.scrollHeight - this.clientHeight));
        if (!this.deaf) this.top = this.snaps && to ? to - 2 : to;
      },
    });
    Object.defineProperty(this, "scrollLeft", {
      get: () => this.left,
      set: (v: number) => {
        const to = Math.min(v, Math.max(0, this.scrollWidth - this.clientWidth));
        if (!this.deaf) this.left = this.snaps && to ? to - 2 : to;
      },
    });
  }
}

function fieldOf(doc: FakeDocument, f: Field, i: number, next?: Field["next"]): FakeElement {
  if (next == "something else") return doc.createElement("div");
  const { was, value } = shows(f, i, next);
  if (f.type == "select") {
    const el = new FakeSelectElement(doc);
    el.options = ["read", "edit", "admin"].map((v) => ({ value: v, selected: v == value, defaultSelected: v == was }));
    return el;
  }
  const el = f.type == "textarea" ? new FakeTextAreaElement(doc) : new FakeInputElement(doc, f.type);
  if (el instanceof FakeInputElement && typeof value == "boolean") {
    el.defaultChecked = was === true;
    el.checked = value;
  } else {
    el.defaultValue = String(was);
    el.value = String(value);
  }
  return el;
}

interface Built {
  /** Puts field `i` in its box (on the next page, when it arrives). */
  arrive: (i: number) => void;
  fields: (FakeElement | null)[];
  inputs: number[];
  pane: Pane;
  list: FakeElement;
  more: FakeDetailsElement | null;
  q: FakeInputElement;
  go: FakeElement;
  frame: FakeElement;
  ok: FakeElement;
}

/** The page's parts, in the same places on both pages: a box for each field, the panel, the search field, a button, the document's frame, a dialog's button. */
function build(env: LiveHarness, h: Kept, coming: boolean): Built {
  const doc = env.doc;
  const named = (el: FakeElement, id: string) => {
    el.id = id;
    return el;
  };
  const fields: (FakeElement | null)[] = h.fields.map(() => null);
  const inputs = h.fields.map(() => 0);
  const boxes = h.fields.map((f, i) => {
    const box = doc.createElement("div");
    if (f.place == "a box's id") box.id = `box${i}`;
    if (f.skip) box.setAttribute("data-live-skip", "");
    return box;
  });
  const arrive = (i: number) => {
    const f = h.fields[i]!;
    const el = fieldOf(doc, f, i, coming ? f.next : undefined);
    if (f.place == "its id") el.id = `f${i}`;
    if (f.place == "a shared id") el.id = "twin";
    el.addEventListener("input", () => inputs[i]!++);
    boxes[i]!.append(el);
    fields[i] = el;
  };
  const pane = named(new Pane(doc), "pane") as Pane;
  pane.scrollHeight = 800;
  pane.clientHeight = 200;
  const q = named(new FakeInputElement(doc, "text"), "q") as FakeInputElement;
  q.defaultValue = q.value = "find";
  const go = named(doc.createElement("button"), "go");
  const frame = named(doc.createElement("iframe"), "doc");
  const ok = named(doc.createElement("button"), "ok");
  const list = named(doc.createElement("div"), "list");
  list.scrollHeight = 500;
  list.clientHeight = 100;
  doc.body.append(...boxes, pane, list, q, go, frame, ok, named(doc.createElement("div"), "twin"));
  const more = h.more == "absent" ? null : (named(new FakeDetailsElement(doc), "more") as FakeDetailsElement);
  return { arrive, fields, inputs, pane, list, more, q, go, frame, ok };
}

let loads = 0;
/** restore.ts as a page that just loaded has it: a copy of its own, which has read nothing yet. */
const freshRestore = (): Promise<{ restored: typeof restored; restoredFor: typeof restoredFor }> => {
  const path = "../../../client/live/restore.ts";
  return import(`${path}?page=${++loads}`);
};

export async function keptDrive(h: Kept): Promise<Omit<ReturnType<typeof keptModel>, "keeps"> & { keeps: unknown[] }> {
  const say = (k: Kept["keeps"][number]) => () => {
    if (k.holds == "throws") throw new Error("a broken keeper");
    return k.holds == "a little" ? { n: 1 } : k.holds == "nothing" ? undefined : "x".repeat(k.holds == "a lot" ? A_LOT : BRIM);
  };
  const storage = (env: LiveHarness) => {
    if (h.storage == "tight" || h.storage == "scant") env.storageRejectAbove = LIMIT[h.storage];
    if (h.storage == "none") env.storageThrow = true;
  };
  let release = "11111111";
  let going = false;
  const every = (k: Kept["keeps"][number]) => (k.asked ? () => (going ? k.every : !k.every) : k.every);
  const early = h.keeps
    .filter((k) => k.early)
    .map((k) => (l: ReturnType<LiveHarness["api"]>) => l.keep(k.name, say(k), { everyReload: every(k) }));

  // The page that goes.
  const went = await withPage({ has: release, build: () => release, early }, async (env) => {
    storage(env);
    const page = build(env, h, false);
    h.fields.forEach((_, i) => page.arrive(i));
    const [x, y] = SCROLL[h.scroll];
    env.setWindowScroll(x, y);
    [page.pane.left, page.pane.top] = PANE[h.pane];
    if (page.more) {
      page.more.open = h.more == "open";
      env.doc.body.append(page.more);
    }
    page.q.selectionStart = 1;
    page.q.selectionEnd = 3;
    env.doc.activeElement = {
      nothing: null,
      "the search field": page.q,
      "a button": page.go,
      "the frame": page.frame,
      "the page": env.doc.body,
    }[h.focus];
    mountLive(() => null);
    await env.flushMicrotasks();
    for (const k of h.keeps.filter((k) => !k.early)) env.api().keep(k.name, say(k), { everyReload: every(k) });
    await env.advance(STALE_AT);
    if (h.leave == "a release") {
      release = "22222222";
      env.api().check("shown");
      await env.flushMicrotasks(20);
      await env.advance(0);
      await env.flushMicrotasks(20);
    }
    going = true;
    env.win.dispatchEvent({ type: "pagehide" });
    return { reloads: env.reloaded, tab: new Map(env.storage) };
  });

  // The page that comes.
  const g = globalThis as { performance: unknown };
  const performance = g.performance;
  try {
    return await withPage({ has: release, build: () => release }, async (env) => {
      storage(env);
      for (const [k, v] of went.tab) env.storage.set(k, v);
      const entry = went.tab.get(RESTORE_KEY);
      const savedAt = entry ? (JSON.parse(entry) as Saved).at : env.nowMs();
      g.performance = { timeOrigin: savedAt + 300, getEntriesByType: (type: string) => (type == "navigation" ? [{ type: h.load }] : []) };
      const restore = await freshRestore();
      const page = build(env, h, true);
      const start = env.nowMs();
      const to = async (t: number) => {
        while (env.nowMs() < start + t) await env.advance(Math.min(2000, start + t - env.nowMs()));
      };
      const says = () => env.doc.body.children.filter((c) => c.className == "erga-live-note").map((c) => c.textContent);
      const arrive = (when: Field["next"][]) => h.fields.forEach((f, i) => when.includes(f.next) && page.arrive(i));
      // (The page has room for its scroll to a pixel, or 2 px too little; down and across, where it was scrolled.)
      const whole = env.doc.scrollingElement as FakeElement & { scrollWidth: number; clientWidth: number };
      const less = h.room == "ready" ? 1 : 2;
      whole.clientHeight = 300;
      whole.clientWidth = 400;
      whole.scrollHeight = Math.max(300, 300 + SCROLL[h.scroll][1] - less);
      whole.scrollWidth = Math.max(400, 400 + SCROLL[h.scroll][0] - less);
      env.doc.body.offsetParent = null;
      page.pane.snaps = h.paneThen == "snaps";
      page.pane.deaf = h.paneThen == "not yet";
      if (h.paneThen == "grows") {
        page.pane.scrollHeight = Math.max(200, 200 + PANE[h.pane][1] - 2);
        page.pane.scrollWidth = Math.max(200, 200 + PANE[h.pane][0] - 2);
      }
      // (A browser that focuses an element scrolls to it, unless told not to; the search field and the button are far down.)
      let takes = h.focusThen != "takes later";
      for (const el of [page.q, page.go]) {
        const focus = el.focus.bind(el);
        el.focus = (opts?: unknown) => {
          if (!takes) return;
          if (!(opts as { preventScroll?: boolean } | undefined)?.preventScroll) scrollTo(0, 999);
          focus(opts);
        };
        if (h.focusThen == "shown later") el.offsetParent = null;
      }
      const where = () => ({ win: [whole.scrollLeft, whole.scrollTop], pane: [page.pane.left, page.pane.top] });
      const active = () => env.doc.activeElement?.id || "none";

      arrive(["there", "another default", "typed again", "something else"]);
      scrollTo(0, OWN_PLACE);
      page.list.scrollTop = OWN_PLACE;
      // (The page stops the person's touch on its way up, as an editor does with its keys.)
      const onTheWayDown = heardOnTheWayDown();
      if (h.comes == "hidden") env.doc.visibilityState = "hidden";
      mountLive(restore.restored);
      await env.flushMicrotasks();
      if (h.gone) env.api().connection("room", "gone");
      const updatedHidden = h.comes == "hidden" ? says() : [];
      await to(TOUCH_MS);
      if (h.comes == "hidden") {
        env.doc.visibilityState = "visible";
        env.doc.dispatchEvent({ type: "visibilitychange" });
      }
      if (h.touch != "none") for (const fn of onTheWayDown.get(h.touch) ?? []) fn({ type: h.touch });
      await to(250);
      const soon = where();
      const updatedSoon = says();
      await to(300);
      arrive(["late"]);
      if (page.more) {
        page.more.open = h.more != "open";
        env.doc.body.append(page.more);
      }
      await to(400);
      if (h.room == "grows") whole.scrollHeight = whole.scrollWidth = 2000;
      page.pane.scrollHeight = page.pane.scrollWidth = 800;
      page.pane.deaf = false;
      takes = true;
      page.q.offsetParent = page.q;
      page.go.offsetParent = page.go;
      await to(700);
      const settled = { ...where(), active: active(), caret: active() == "q" ? page.q.selectionSet : null };
      await to(1000);
      [page.pane.left, page.pane.top] = [3, 7];
      page.ok.focus();
      await to(8050);
      arrive(["too late"]);
      await to(9000);
      return {
        reloads: went.reloads,
        updated: { hidden: updatedHidden, soon: updatedSoon, end: says(), left: !!env.storage.get("erga:live:updated") },
        fields: page.fields.map((el, i) => {
          const at = el as { checked?: boolean; value?: string } | null;
          const tick = el instanceof FakeInputElement && TICKS.includes(el.type);
          return { value: (tick ? at?.checked : at?.value) ?? null, inputs: page.inputs[i]! };
        }),
        more: page.more ? page.more.open : null,
        soon,
        settled,
        end: { ...where(), list: page.list.scrollTop, active: active() },
        keeps: NAMES.map((n) => {
          const v = restore.restoredFor<unknown>(n);
          return v === undefined ? "nothing" : typeof v == "string" ? v.length : v;
        }),
      };
    });
  } finally {
    g.performance = performance;
  }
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
  does,
  ...rest,
});
const named = <H>(prefix: string, list: readonly [string, readonly string[], H][]) =>
  list.map(([name, enters, history]) => ({ name: `${prefix}-${name}`, enters, history }));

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
  // (A deploy's restart: a request with no answer, or a 5xx, while the person is here. The release still waits.)
  ["a-server-gone-for-a-moment-waits-while-shown", HELD, moment([], { wire: "same", ask: "a request failed" })],
  ["a-request-with-no-answer-waits-while-shown", HELD, moment([], { wire: "same", ask: "no answer" })],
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
  ["never-while-the-save-does-not-end", HELD, moment([], { flush: "hangs", hidden: true })],
  ["a-tab-that-reloaded-a-moment-ago-waits", WAITS, moment([at(14_900, "keydown")], { recent: "one" })],
  ["longer-after-two-reloads", WAITS, moment([at(36_000, "keydown")], { recent: "two" })],
  ["a-reload-a-quarter-of-an-hour-ago-does-not-count", WAITS, moment([], { recent: "a quarter of an hour" })],
  ["reloads-long-ago-do-not-count", WAITS, moment([], { recent: "long ago", flush: "sent" })],
  ["the-tab-remembers-its-last-five-reloads", WAITS, moment([], { recent: "many" })],
]);

const field = (type: Field["type"], rest: Partial<Field> = {}): Field => ({
  type,
  place: "its id",
  typed: true,
  skip: false,
  next: "there",
  ...rest,
});
const kept = (rest: Partial<Kept> = {}): Kept => ({
  kind: "kept",
  leave: "a release",
  comes: "shown",
  gone: false,
  load: "reload",
  fields: [],
  scroll: "top",
  room: "ready",
  pane: "top",
  paneThen: "ready",
  more: "absent",
  focus: "nothing",
  focusThen: "at once",
  touch: "none",
  keeps: [],
  storage: "plenty",
  ...rest,
});
const keeps = (
  holds: Kept["keeps"][number]["holds"],
  name: Kept["keeps"][number]["name"] = "editor",
  every = false,
  early = false,
  asked = false
) => ({ name, holds, every, early, asked });
const BACK = ["live:put-back"];
const DROPPED = ["live:put-back", "live:keepers-dropped"];
const all = (rest: Partial<Field>) => [
  field("text", rest),
  field("textarea", rest),
  field("checkbox", rest),
  field("radio", rest),
  field("select", rest),
];

export const keptFixed = named<Kept>("kept", [
  ["what-was-typed-comes-back", BACK, kept({ fields: all({}) })],
  ["a-password-a-file-and-a-hidden-field-are-not-kept", [], kept({ fields: [field("password"), field("file"), field("hidden")] })],
  ["a-button-s-words-are-not-kept", [], kept({ fields: [field("submit"), field("button"), field("reset"), field("image")] })],
  ["a-part-that-asked-not-to-be-kept", [], kept({ fields: all({ skip: true }) })],
  ["fields-told-apart-by-their-box", BACK, kept({ fields: all({ place: "a box's id", next: "late" }) })],
  ["fields-told-apart-by-their-place", BACK, kept({ fields: all({ place: "no id", next: "late" }) })],
  ["fields-with-an-id-that-another-has", BACK, kept({ fields: all({ place: "a shared id" }) })],
  ["fields-the-person-left-alone-take-the-server-s-value", [], kept({ fields: all({ typed: false, next: "another default" }) })],
  ["fields-typed-in-take-the-place-of-the-server-s-value", BACK, kept({ fields: all({ next: "another default" }) })],
  ["fields-typed-in-again-are-left-alone", [], kept({ fields: all({ next: "typed again" }) })],
  [
    "fields-that-come-after-eight-seconds-are-left-alone",
    BACK,
    kept({ fields: [field("text", { next: "too late" }), field("text", { next: "late" })] }),
  ],
  [
    "fields-that-are-gone-or-something-else",
    BACK,
    kept({
      fields: [
        field("text", { next: "gone" }),
        field("checkbox", { next: "something else" }),
        field("text", { next: "something else" }),
        field("text"),
      ],
    }),
  ],
  ["the-page-s-scroll", [], kept({ scroll: "down" })],
  ["the-page-s-scroll-once-the-page-is-long-enough", [], kept({ scroll: "down and across", room: "grows" })],
  ["the-page-s-scroll-at-the-end-of-eight-seconds", [], kept({ scroll: "down", room: "short" })],
  [
    "not-the-scroll-after-the-person-turned-the-wheel",
    [],
    kept({ scroll: "down", room: "grows", pane: "down", paneThen: "grows", touch: "wheel" }),
  ],
  ["the-scroll-that-was-back-before-a-key", [], kept({ scroll: "down", pane: "down", focus: "a button", touch: "keydown" })],
  ["the-page-scrolled-only-sideways", [], kept({ scroll: "across" })],
  ["the-page-scrolled-only-sideways-once-it-is-wide-enough", [], kept({ scroll: "across", room: "grows" })],
  ["a-panel-s-scroll", [], kept({ pane: "down" })],
  ["a-panel-s-scroll-once-it-is-long-enough", [], kept({ pane: "down", paneThen: "grows" })],
  ["a-panel-scrolled-only-sideways", [], kept({ pane: "across" })],
  ["a-panel-scrolled-only-sideways-whose-content-comes-late", ["live:sideways-late"], kept({ pane: "across", paneThen: "grows" })],
  ["a-panel-scrolled-only-sideways-that-stops-short", [], kept({ pane: "across", paneThen: "snaps" })],
  ["a-panel-scrolled-only-sideways-that-takes-no-scroll-yet", ["live:sideways-stiff"], kept({ pane: "across", paneThen: "not yet" })],
  ["not-a-sideways-panel-s-scroll-after-the-wheel", [], kept({ pane: "across", paneThen: "grows", touch: "wheel" })],
  ["a-panel-that-stops-short-both-ways", [], kept({ pane: "down and across", paneThen: "snaps" })],
  ["a-panel-s-scroll-once-it-is-shown", [], kept({ pane: "down and across", paneThen: "not yet" })],
  ["a-panel-that-stops-two-pixels-short", [], kept({ pane: "down", paneThen: "snaps" })],
  ["not-a-panel-s-scroll-after-a-touch", [], kept({ pane: "down", paneThen: "not yet", touch: "touchmove" })],
  ["details-that-were-open", [], kept({ more: "open" })],
  ["details-that-were-closed", [], kept({ more: "closed" })],
  ["the-caret-in-the-search-field", [], kept({ focus: "the search field", scroll: "down" })],
  ["the-focus-on-a-button-shown-later", [], kept({ focus: "a button", focusThen: "shown later" })],
  ["the-focus-once-the-field-takes-it", [], kept({ focus: "the search field", focusThen: "takes later" })],
  [
    "not-the-focus-after-the-person-pressed-the-pointer",
    [],
    kept({ focus: "the search field", focusThen: "takes later", touch: "pointerdown" }),
  ],
  ["the-document-s-frame-keeps-its-own-focus", [], kept({ focus: "the frame" })],
  ["no-focus-to-keep", [], kept({ focus: "the page", fields: [field("text")] })],
  ["nothing-focused-at-all", BACK, kept({ focus: "nothing", fields: [field("text")] })],
  [
    "what-each-script-keeps",
    BACK,
    kept({ keeps: [keeps("a lot"), keeps("to the brim", "agent", false, true), keeps("a little", "board")] }),
  ],
  [
    "a-full-storage-drops-the-largest",
    DROPPED,
    kept({ keeps: [keeps("a lot"), keeps("a lot", "agent"), keeps("to the brim", "board")], storage: "tight" }),
  ],
  [
    "a-full-storage-keeps-the-largest-that-may-stay",
    DROPPED,
    kept({ leave: "by hand", keeps: [keeps("to the brim", "editor", true), keeps("a lot", "agent", true)], storage: "tight" }),
  ],
  [
    "a-full-storage-and-a-script-that-keeps-nothing",
    DROPPED,
    kept({ fields: [field("text")], keeps: [keeps("nothing"), keeps("a lot", "agent"), keeps("a lot", "board")], storage: "tight" }),
  ],
  ["two-that-fill-the-storage-and-fit", BACK, kept({ keeps: [keeps("to the brim"), keeps("to the brim", "agent")], storage: "tight" })],
  [
    "three-that-may-each-stay-but-are-too-much-together",
    DROPPED,
    kept({
      fields: [field("text")],
      scroll: "down",
      keeps: [keeps("to the brim"), keeps("to the brim", "agent"), keeps("to the brim", "board")],
      storage: "tight",
    }),
  ],
  [
    "a-storage-too-small-for-what-a-script-keeps-keeps-the-page",
    DROPPED,
    kept({ leave: "by hand", fields: [field("text")], scroll: "down", keeps: [keeps("to the brim", "editor", true)], storage: "scant" }),
  ],
  [
    "a-small-storage-keeps-the-little-there-is",
    DROPPED,
    kept({ fields: [field("text")], keeps: [keeps("a little"), keeps("a lot", "agent")], storage: "scant" }),
  ],
  [
    "a-small-storage-and-one-that-may-not-go-alone",
    DROPPED,
    kept({ fields: [field("text")], keeps: [keeps("a little"), keeps("to the brim", "agent")], storage: "scant" }),
  ],
  ["a-script-that-fails-to-keep", BACK, kept({ keeps: [keeps("throws"), keeps("a little", "agent")] })],
  [
    "a-script-that-asked-twice",
    BACK,
    kept({ keeps: [keeps("a little", "editor", false, true), keeps("a lot", "editor"), keeps("a little", "board", false, true)] }),
  ],
  ["no-storage-at-all", [], kept({ fields: [field("text")], keeps: [keeps("a little")], storage: "none" })],
  [
    "a-reload-by-hand-keeps-what-asked-for-it",
    BACK,
    kept({ leave: "by hand", fields: [field("text")], keeps: [keeps("a little", "editor", true), keeps("a little", "agent")] }),
  ],
  [
    "kept-by-hand-is-for-a-reload-only",
    [],
    kept({ leave: "by hand", load: "navigate", fields: [field("text")], keeps: [keeps("a little", "editor", true)] }),
  ],
  ["a-reload-by-hand-of-a-page-that-keeps-nothing", [], kept({ leave: "by hand", fields: [field("text")], keeps: [keeps("a little")] })],
  // (Pete's admin page, 2026-12-11: the agent's keeper asks by hand only beside the editor; elsewhere a box the server
  // has on came back off.)
  [
    "asked-as-the-page-goes-yes",
    BACK,
    kept({ leave: "by hand", fields: [field("checkbox")], keeps: [keeps("a little", "agent", true, false, true)] }),
  ],
  [
    "asked-as-the-page-goes-no",
    [],
    kept({ leave: "by hand", fields: [field("checkbox")], keeps: [keeps("a little", "agent", false, false, true)] }),
  ],
  ["a-release-s-reload-in-a-hidden-tab-says-so-once-shown", [], kept({ comes: "hidden" })],
  ["a-gone-connection-s-note-takes-the-place-of-the-update-s", [], kept({ gone: true })],
  ["hidden-with-a-gone-connection-one-line", [], kept({ gone: true, comes: "hidden" })],
  ["a-release-s-reload-is-put-back-however-the-page-loads", BACK, kept({ load: "navigate", fields: [field("text")] })],
]);
