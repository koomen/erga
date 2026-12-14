// Pure executable toy models for Erga Client Live/Offline state machines:
//   1. client/live/release-state.ts (checkStep, reloadStep)
//   6. shared/browser/offline-state.ts (offlineStep)
//   7. shared/browser/unsaved.ts (unsavedStep)
//   8. shared/browser/save-mark.ts (step, markOf, failures)
//   9. shared/browser/alerts.ts (step, view, problems, progress, running, headline, said)
// ZERO production runtime imports (`import type` only) and ZERO IO.

import type { CheckEffect, CheckEvent, CheckState, ReloadEffect, ReloadEvent, ReloadState } from "../../../client/live/release-state.ts";
import type {
  Alert,
  Effect as AlertEffect,
  Event as AlertEvent,
  Raise as AlertRaise,
  Row as AlertRow,
  State as AlertState,
} from "../../../shared/browser/alerts.ts";
import type { Offline, OfflineEffect, OfflineEvent } from "../../../shared/browser/offline-state.ts";
import type {
  At as SaveAt,
  Effect as SaveEffect,
  Event as SaveEvent,
  State as SaveState,
  Why as SaveWhy,
} from "../../../shared/browser/save-mark.ts";
import type { Unsaved, UnsavedEffect, UnsavedEvent } from "../../../shared/browser/unsaved.ts";

// --- 1. Release check & reload (client/live/release-state.ts) ---

export const TOY_MIN_GAP_MS = 3000;
/** The server refused the page's call (400, 404 from an API): stronger than any other reason. */
const TOY_REFUSED = "the server refused a request";
const TOY_STRONG = new Set(["a request failed", "reconnected", TOY_REFUSED]);
export const toyIsStrong = (why: string) => TOY_STRONG.has(why);
const toyRank = (why: string) => (why == TOY_REFUSED ? 2 : toyIsStrong(why) ? 1 : 0);
const toyStronger = (have: string | null, why: string) => (have == null || toyRank(why) > toyRank(have) ? why : have);

export const TOY_CHECK_START: CheckState = { at: "idle", last: 0, failures: 0 };

function toyAsk(last: number, failures: number, why: string, now: number, gapMs: number): { state: CheckState; effects: CheckEffect[] } {
  const wait = last + gapMs - now;
  if (wait > 0) return { state: { at: "waiting", why, last, failures }, effects: [{ do: "wait", ms: wait }] };
  return { state: { at: "checking", why, next: null, last: now, failures }, effects: [{ do: "run", why }] };
}

export function toyCheckStep(s: CheckState, e: CheckEvent, gapMs = TOY_MIN_GAP_MS): { state: CheckState; effects: CheckEffect[] } {
  if (s.at === "reloading") return { state: s, effects: [] };
  if (e.type === "reloading") return { state: { at: "reloading" }, effects: [] };
  if (e.type === "ask") {
    if (s.at === "checking") return { state: { ...s, next: toyStronger(s.next, e.why) }, effects: [] };
    const why = s.at === "waiting" ? toyStronger(s.why, e.why) : e.why;
    return toyAsk(s.last, s.failures, why, e.now, gapMs);
  }
  if (e.type === "timer") return s.at === "waiting" ? toyAsk(s.last, s.failures, s.why, e.now, gapMs) : { state: s, effects: [] };
  if (e.type === "done") {
    if (s.at !== "checking") return { state: s, effects: [] };
    return s.next == null ? { state: { at: "idle", last: s.last, failures: 0 }, effects: [] } : toyAsk(s.last, 0, s.next, e.now, gapMs);
  }
  if (s.at !== "checking") return { state: s, effects: [] };
  return {
    state: { at: "waiting", why: toyStronger(s.next, s.why), last: s.last, failures: s.failures + 1 },
    effects: [{ do: "wait", ms: Math.min(15_000, 1000 * 2 ** s.failures) }],
  };
}

export function toyReloadStep(s: ReloadState, e: ReloadEvent): { state: ReloadState; effects: ReloadEffect[] } {
  const away = (a: { hidden: boolean; idle: number }) => a.hidden || a.idle >= 600_000;
  if (e.type === "stale") {
    if (s === "current" || (s === "waiting" && e.urgent))
      return e.urgent || away(e)
        ? { state: "delay", effects: [{ do: "wait", ms: Math.max(0, e.delay) }] }
        : { state: "waiting", effects: [{ do: "look", ms: Math.max(30_000, e.delay) }] };
    return { state: s, effects: [] };
  }
  if (e.type === "look") {
    if (s !== "waiting") return { state: s, effects: [] };
    return away(e) ? { state: "delay", effects: [{ do: "wait", ms: 0 }] } : { state: "waiting", effects: [{ do: "look", ms: 30_000 }] };
  }
  if (e.type === "timer") {
    if (s !== "delay" && s !== "quiet") return { state: s, effects: [] };
    return e.blocked ? { state: "quiet", effects: [{ do: "wait", ms: 400 }] } : { state: "calm", effects: [{ do: "whenIdle" }] };
  }
  if (e.type === "idle") {
    if (s !== "calm") return { state: s, effects: [] };
    return e.blocked ? { state: "quiet", effects: [{ do: "wait", ms: 400 }] } : { state: "flushing", effects: [{ do: "flush" }] };
  }
  if (s !== "flushing") return { state: s, effects: [] };
  if (!e.ok) return { state: "quiet", effects: [{ do: "wait", ms: 2000 }] };
  return e.blocked ? { state: "quiet", effects: [{ do: "wait", ms: 400 }] } : { state: "reloading", effects: [{ do: "reload" }] };
}

// --- 6. Offline sign-out (shared/browser/offline-state.ts) ---

export function toyOfflineStep(state: Offline, event: OfflineEvent): { state: Offline; effects: OfflineEffect[] } {
  if (event === "sign-in") return { state: "keeping", effects: state === "signed-out" ? ["unmark"] : [] };
  if (event === "sign-out") return { state: "signed-out", effects: state === "keeping" ? ["mark", "clear"] : ["clear"] };
  if (event === "write") return { state, effects: state === "keeping" ? ["write"] : [] };
  return { state, effects: state === "signed-out" ? ["undo"] : [] };
}

// --- 7. Unsaved edits (shared/browser/unsaved.ts) ---

export const TOY_UNSAVED_START: Unsaved = { at: "saved", n: 0 };

export function toyUnsavedStep(s: Unsaved, e: UnsavedEvent): { state: Unsaved; effects: UnsavedEffect[] } {
  if (e.t === "edit" && s.at === "saved") {
    const n = s.n + 1;
    return { state: { at: "saving", n }, effects: [{ t: "wait", n }, { t: "ask" }, { t: "mark", at: "saving" }] };
  }
  if (e.t === "grace" && s.at === "saving" && e.n === s.n) return { state: { at: "error", n: s.n }, effects: [{ t: "mark", at: "error" }] };
  if (e.t === "saved" && s.at !== "saved") return { state: { at: "saved", n: s.n }, effects: [{ t: "mark", at: "saved" }] };
  return { state: s, effects: [] };
}

// --- 8. Save mark (shared/browser/save-mark.ts) ---

export const TOY_SAVE_INITIAL: SaveState = { sources: [], open: false, over: false, shown: "gone", n: 0 };
export const TOY_HOLD_MS = 400;
export const TOY_REST_MS = 3000;
export const TOY_FADE_MS = 400;

export const toyMarkOf = (s: SaveState): SaveAt =>
  s.sources.some((x) => x.at === "error") ? "error" : s.sources.length ? "saving" : "saved";

export const toyFailures = (s: SaveState): (SaveWhy & { key: string })[] => {
  const seen = new Set<string>();
  const out: (SaveWhy & { key: string })[] = [];
  for (const x of s.sources) {
    if (x.at !== "error" || !x.why) continue;
    const k = `${x.why.title}\0${x.why.detail}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ ...x.why, key: x.key });
  }
  return out;
};

export function toySaveStep(s: SaveState, e: SaveEvent): [SaveState, SaveEffect[]] {
  const rest = (st: SaveState): [SaveState, SaveEffect[]] => [
    { ...st, shown: "saved", n: st.n + 1 },
    [{ t: "draw" }, { t: "wait", n: st.n + 1, ms: TOY_REST_MS }],
  ];
  if (e.t === "set") {
    const was = s.sources.find((x) => x.key === e.key);
    if (was ? was.at === e.at && JSON.stringify(was.why) === JSON.stringify(e.why) : e.at === "saved") return [s, []];
    const others = s.sources.filter((x) => x !== was);
    const sources = e.at === "saved" ? others : [...others, { key: e.key, at: e.at, ...(e.why ? { why: e.why } : {}) }];
    const next = { ...s, sources };
    const worst = toyMarkOf(next);
    if (worst === "saved" && s.shown === "saving") return [{ ...next, n: s.n + 1 }, [{ t: "wait", n: s.n + 1, ms: TOY_HOLD_MS }]];
    if (worst === "saved") return rest({ ...next, open: false });
    return [{ ...next, shown: worst, open: worst === "error" && s.open }, [{ t: "draw" }]];
  }
  if (e.t === "waited") {
    if (e.n !== s.n || toyMarkOf(s) !== "saved") return [s, []];
    if (s.shown === "saving") return rest(s);
    if (s.shown === "saved") return [{ ...s, shown: "fading", n: s.n + 1 }, [{ t: "draw" }, { t: "wait", n: s.n + 1, ms: TOY_FADE_MS }]];
    return s.shown === "fading" ? [{ ...s, shown: "gone", over: false }, [{ t: "draw" }]] : [s, []];
  }
  if (e.t === "press") return toyMarkOf(s) === "error" ? [{ ...s, open: !s.open }, [{ t: "draw" }]] : [s, []];
  if (e.t === "over") return e.on === s.over ? [s, []] : [{ ...s, over: e.on }, [{ t: "draw" }]];
  if (e.t === "retry")
    return s.sources.some((x) => x.key === e.key && x.at === "error" && x.why?.retry) ? [s, [{ t: "retry", key: e.key }]] : [s, []];
  if (e.t === "clear")
    return s.sources.length || s.shown !== "gone"
      ? [{ ...s, sources: [], open: false, over: false, shown: "gone" }, [{ t: "draw" }]]
      : [s, []];
  return s.open ? [{ ...s, open: false }, [{ t: "draw" }]] : [s, []];
}

// --- 9. Alerts (shared/browser/alerts.ts) ---

export const TOY_ALERT_INITIAL: AlertState = { alerts: [], open: false, seen: [], timers: 0 };
const TOY_SRC = { page: "Page", editor: "Editor", upload: "Upload", agent: "Agent" } as const;
const toyFailed = (a: Alert) => a.rows.filter((r) => r.state === "error").length;
export const toyAlertShows = (a: Alert) => a.kind === "error" || !a.quiet || a.done || toyFailed(a) > 0;
export const toyAlertProblems = (s: AlertState) =>
  s.alerts.reduce((n, a) => n + (a.kind === "error" ? Math.max(1, toyFailed(a)) : toyFailed(a)), 0);
export const toyAlertUnder = (a: AlertRaise) => [TOY_SRC[a.source], a.by && `by ${a.by.name}`, a.detail].filter(Boolean).join(" · ");
export const toyAlertSaid = (a: Alert): string[] => [
  ...(a.kind === "error" ? [`${a.title}\n${toyAlertUnder(a)}`] : []),
  ...a.rows.filter((r) => r.state === "error").map((r) => `${r.title}\n${TOY_SRC[a.source]} · ${r.detail ?? "It failed."}`),
];
export const toyAlertView = (s: AlertState): "none" | "line" | "card" =>
  !s.alerts.some(toyAlertShows) ? "none" : s.open || toyAlertProblems(s) > 0 ? "card" : "line";

export function toyAlertStep(s: AlertState, e: AlertEvent): [AlertState, AlertEffect[]] {
  const at = "key" in e ? s.alerts.findIndex((a) => a.key === e.key) : -1;
  const old = at < 0 ? null : s.alerts[at]!;
  const put = (a: Alert): AlertState => ({ ...s, alerts: s.alerts.map((x) => (x === old ? a : x)) });
  const drop = (ks: string[]): AlertState => ({ ...s, alerts: s.alerts.filter((a) => !ks.includes(a.key)) });
  const settle = (n: AlertState, fx: AlertEffect[]): [AlertState, AlertEffect[]] => [
    n.open && !n.alerts.some(toyAlertShows) ? { ...n, open: false } : n,
    fx,
  ];
  const news = (a: Alert, was?: Alert | null, again = false): AlertEffect[] => {
    const before = was ? toyAlertSaid(again ? { ...was, kind: "progress" } : was) : [];
    return toyAlertSaid(a)
      .filter((t) => !before.includes(t))
      .map((text) => ({ t: "log", text }));
  };
  const draw: AlertEffect = { t: "draw" };
  switch (e.t) {
    case "raise": {
      const r = e.alert;
      if (r.once && s.seen.includes(r.key)) return [s, []];
      const was = s.alerts.find((a) => a.key === r.key);
      const seen = r.once ? [...s.seen, r.key] : s.seen;
      const made: Alert = {
        ...r,
        actions: r.actions ?? [],
        rows: r.rows ?? [],
        count: was && r.kind === "error" && was.kind === "error" ? was.count + 1 : 1,
        quiet: r.kind === "progress" && (was ? was.quiet : true),
        done: false,
        n: was ? was.n : s.timers + 1,
      };
      if (was)
        return [
          {
            ...s,
            seen,
            open: s.open || (toyAlertView(s) === "card" && toyAlertShows(was)),
            alerts: s.alerts.map((a) => (a === was ? made : a)),
          },
          [draw, ...news(made, was, true)],
        ];
      const next = { ...s, seen, alerts: [made, ...s.alerts], timers: made.n };
      return [
        next,
        made.kind === "progress"
          ? [{ t: "timer", key: r.key, what: "quiet", ms: 1000, n: made.n }, ...(toyAlertShows(made) ? [draw] : []), ...news(made)]
          : [draw, ...news(made)],
      ];
    }
    case "row": {
      if (!old || old.done) return [s, []];
      const was: AlertRow | undefined = old.rows.find((r) => r.id === e.row.id);
      const next = put({ ...old, rows: was ? old.rows.map((r) => (r === was ? e.row : r)) : [...old.rows, e.row] });
      if (!toyAlertShows(next.alerts[at]!)) return settle(next, toyAlertShows(old) ? [draw] : []);
      const numbers = !!was && JSON.stringify({ ...was, p: 0, detail: "" }) === JSON.stringify({ ...e.row, p: 0, detail: "" });
      return [next, numbers ? [{ t: "paint", key: e.key, row: e.row.id }] : [draw, ...news(next.alerts[at]!, old)]];
    }
    case "end": {
      if (!old) return [s, []];
      if (toyFailed(old)) {
        const left: Alert = {
          ...old,
          kind: "error",
          quiet: false,
          title: e.title ?? old.title,
          rows: old.rows.filter((r) => r.state === "error"),
        };
        return [put(left), [draw, ...news(left, old)]];
      }
      if (old.kind === "progress" && toyAlertShows(old) && e.title) {
        const n = s.timers + 1;
        const doneA: Alert = {
          ...old,
          done: true,
          n,
          title: e.title,
          line: undefined,
          head: undefined,
          detail: undefined,
          actions: [],
          rows: [],
          p: 1,
        };
        return [{ ...put(doneA), timers: n }, [{ t: "timer", key: e.key, what: "done", ms: 2000, n }, draw]];
      }
      return settle(drop([e.key]), toyAlertShows(old) ? [draw] : []);
    }
    case "act": {
      if (!old) return [s, []];
      if (e.action !== "fix") return [s, [{ t: "tell", key: e.key, row: e.row, action: e.action }]];
      if (!old.fix) return [s, []];
      return settle({ ...drop([e.key]), seen: s.seen.filter((k) => k !== e.key) }, [
        { t: "fix", alerts: [old] },
        { t: "tell", key: e.key, action: "fix" },
        draw,
      ]);
    }
    case "fix-all": {
      const all = s.alerts.filter((a) => a.fix);
      if (!all.length) return [s, []];
      const ks = all.map((a) => a.key);
      return settle({ ...drop(ks), seen: s.seen.filter((k) => !ks.includes(k)) }, [
        { t: "fix", alerts: all },
        ...ks.map((key): AlertEffect => ({ t: "tell", key, action: "fix" })),
        draw,
      ]);
    }
    case "open":
      return toyAlertView(s) === "line" ? [{ ...s, open: true }, [draw]] : [s, []];
    case "close": {
      if (toyAlertView(s) !== "card") return [s, []];
      const gone = s.alerts.filter((a) => a.kind === "error" || toyFailed(a));
      const alerts = s.alerts
        .filter((a) => a.kind !== "error")
        .map((a) => (toyFailed(a) ? { ...a, rows: a.rows.filter((r) => r.state !== "error") } : a));
      return [{ ...s, alerts, open: false }, [...gone.map((a): AlertEffect => ({ t: "tell", key: a.key, action: "dismiss" })), draw]];
    }
    case "timeout": {
      if (!old || old.n !== e.n) return [s, []];
      if (e.what === "quiet") return old.quiet ? [put({ ...old, quiet: false }), toyAlertShows(old) ? [] : [draw]] : [s, []];
      return old.done ? settle(drop([e.key]), [draw]) : [s, []];
    }
    case "load":
    case "page": {
      const gone = s.alerts.filter((a) => a.life).map((a) => a.key);
      const next = { ...drop(gone), seen: e.t === "page" ? [] : s.seen.filter((k) => !gone.includes(k)) };
      return settle(next, gone.length ? [draw] : []);
    }
  }
}

export type ToyPendingAction =
  | { readonly t: "setOwn"; readonly paths: readonly { readonly path: string; readonly hasImage: boolean }[] }
  | { readonly t: "setOthers"; readonly paths: readonly string[] }
  | { readonly t: "arrived"; readonly path: string }
  | { readonly t: "mediaLoaded"; readonly path: string }
  | { readonly t: "stop" };

export function toyPendingRun(
  imgPaths: readonly string[],
  actions: readonly ToyPendingAction[]
): {
  readonly activePictures: number;
  readonly activeLanded: number;
  readonly activeRaf: boolean;
  readonly revokedCount: number;
  readonly stopped: boolean;
} {
  const imgs = new Set(imgPaths);
  const own = new Set<string>();
  const others = new Set<string>();
  const pictures = new Set<string>();
  const landed = new Set<string>();
  let stopped = false;
  let activeRaf = false;
  let revokedCount = 0;

  const drop = (p: string) => {
    if (own.has(p) || landed.has(p)) return;
    if (pictures.delete(p)) revokedCount++;
  };
  const arrive = (p: string) => {
    if (imgs.has(p)) landed.add(p);
    if (!landed.has(p)) drop(p);
  };
  const syncRaf = () => {
    activeRaf = !stopped && (own.size > 0 || others.size > 0 || landed.size > 0);
  };

  for (const a of actions) {
    if (stopped) continue;
    if (a.t === "setOwn") {
      const next = new Set(a.paths.map((x) => x.path));
      for (const x of a.paths) if (x.hasImage && !pictures.has(x.path)) pictures.add(x.path);
      const gone = [...own].filter((p) => !next.has(p));
      own.clear();
      for (const p of next) own.add(p);
      for (const p of gone) drop(p);
      syncRaf();
    } else if (a.t === "setOthers") {
      const next = new Set(a.paths);
      const gone = [...others].filter((p) => !next.has(p) && !own.has(p));
      others.clear();
      for (const p of next) others.add(p);
      for (const p of gone) arrive(p);
      syncRaf();
    } else if (a.t === "arrived") {
      arrive(a.path);
    } else if (a.t === "mediaLoaded") {
      if (landed.delete(a.path)) {
        drop(a.path);
        syncRaf();
      }
    } else if (a.t === "stop") {
      stopped = true;
      activeRaf = false;
      own.clear();
      others.clear();
      landed.clear();
      revokedCount += pictures.size;
      pictures.clear();
    }
  }
  return {
    activePictures: pictures.size,
    activeLanded: landed.size,
    activeRaf,
    revokedCount,
    stopped,
  };
}
