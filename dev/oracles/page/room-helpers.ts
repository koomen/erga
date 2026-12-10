// Erga Oracles for Page Runtime room helpers (`page-runtime/room/`):
//   - page-runtime/room/offline-page.ts (`keepPageViaShell`)
//   - page-runtime/room/alerts.ts (`pageAlerts`)
//   - page-runtime/room/tone.ts (`pageTone`)
//   - page-runtime/room/pause.ts (`PAUSE_MS`, `afterPause`)
//   - page-runtime/room/text-guard.ts (`listenAsEditor`)

import { Arbitrary, Schema } from "effect";
import { pageAlerts, type PageAlert } from "../../../page-runtime/room/alerts.ts";
import { keepPageViaShell } from "../../../page-runtime/room/offline-page.ts";
import { afterPause, PAUSE_MS, type PauseWindow } from "../../../page-runtime/room/pause.ts";
import { listenAsEditor } from "../../../page-runtime/room/text-guard.ts";
import { pageTone } from "../../../page-runtime/room/tone.ts";
import { DISMISS, type Row } from "../../../shared/browser/alerts.ts";
import { GUARD_DOWN, GUARD_MOVE, GUARD_UP } from "../../../shared/page-html.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

export async function flushMicrotasks(n = 16): Promise<void> {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

// ===========================================================================
// Shared deterministic fake timer & global snapshot helpers
// ===========================================================================

interface FakeTimerEntry {
  id: number;
  fn: () => void;
  delay: number;
  cleared: boolean;
  fired: boolean;
}

export function withFakeTimers<T>(
  run: (timers: {
    entries: FakeTimerEntry[];
    pending: () => FakeTimerEntry[];
    fireNext: () => boolean;
    fireAll: () => number;
    fireByDelay: (delay: number) => boolean;
  }) => Promise<T> | T
): Promise<T> {
  const g = globalThis as Record<string, unknown>;
  const origSet = g.setTimeout;
  const origClear = g.clearTimeout;
  const entries: FakeTimerEntry[] = [];
  let nextId = 1;
  g.setTimeout = ((fn: () => void, delay = 0) => {
    const entry: FakeTimerEntry = { id: nextId++, fn, delay: Number(delay), cleared: false, fired: false };
    entries.push(entry);
    return entry.id as unknown as ReturnType<typeof setTimeout>;
  }) as unknown;
  g.clearTimeout = ((id: unknown) => {
    const found = entries.find((e) => e.id === Number(id));
    if (found) found.cleared = true;
  }) as unknown;
  const pending = () => entries.filter((e) => !e.cleared && !e.fired);
  const fireEntry = (e: FakeTimerEntry | undefined) => {
    if (!e) return false;
    e.fired = true;
    e.fn();
    return true;
  };
  const api = {
    entries,
    pending,
    fireNext: () => fireEntry(pending()[0]),
    fireAll: () => {
      let n = 0;
      for (const e of pending()) {
        if (e.cleared || e.fired) continue;
        e.fired = true;
        e.fn();
        n++;
      }
      return n;
    },
    fireByDelay: (delay: number) => fireEntry(pending().find((e) => e.delay === delay)),
  };
  return Promise.resolve()
    .then(() => run(api))
    .finally(() => {
      g.setTimeout = origSet;
      g.clearTimeout = origClear;
    });
}

export function saveGlobals(keys: readonly string[]) {
  const g = globalThis as Record<string, unknown>;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const k of keys) saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
  return {
    set(key: string, value: unknown) {
      Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
    },
    restore() {
      for (const [k, d] of saved) {
        if (d) Object.defineProperty(globalThis, k, d);
        else delete g[k];
      }
    },
  };
}

// ===========================================================================
// ORACLE 1: `offline-page.ts`, `alerts.ts`, and `tone.ts`
// ===========================================================================

const HelpersCaseSchema = Schema.Struct({
  shell: Schema.Literals(["https://app.example.com", "https://viewer.example.com"]),
  path: Schema.Literals(["index.html", "docs/note.html"]),
  firstText: Schema.Literals(["<p>alpha</p>", "<p>beta</p>"]),
  secondText: Schema.Literals(["<p>gamma</p>", "<p>delta</p>"]),
  toneMode: Schema.Literals([
    "dark-html",
    "light-html",
    "transparent-html-dark-body",
    "rgba0-html-dark-body",
    "image-blocks-transparent",
    "rgba-translucent-dark",
    "clear-both",
    "invalid-color",
    "no-body",
    "red-blue-green-thresholds",
  ]),
  alertTitle: Schema.Literals(["", "3 files uploaded"]),
});

type HelpersCase = typeof HelpersCaseSchema.Type;

function expectedLuminanceDark(bg: string): boolean {
  const rgb = bg.match(/[\d.]+/g)?.map(Number);
  const clear = !rgb || rgb.length < 3 || rgb[3] === 0;
  return !clear && (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255 < 0.45;
}

function expectedToneSequence(mode: HelpersCase["toneMode"]): boolean[] {
  switch (mode) {
    case "dark-html":
      return [true, false];
    case "light-html":
      return [false, true];
    case "transparent-html-dark-body":
      return [true, false];
    case "rgba0-html-dark-body":
      return [true, true];
    case "image-blocks-transparent":
      return [false, false];
    case "rgba-translucent-dark":
      return [true, false];
    case "clear-both":
      return [false, true];
    case "invalid-color":
      return [false, false];
    case "no-body":
      return [true, true];
    case "red-blue-green-thresholds":
      return [
        expectedLuminanceDark("rgb(255, 0, 0)"), // true
        expectedLuminanceDark("rgb(0, 255, 0)"), // false
        expectedLuminanceDark("rgb(0, 0, 255)"), // true
        expectedLuminanceDark("rgb(114, 114, 114)"), // true (< 0.45)
        expectedLuminanceDark("rgb(115, 115, 115)"), // false (>= 0.45)
        expectedLuminanceDark("rgb(255, 84, 0)"), // true
        expectedLuminanceDark("rgb(255, 86, 0)"), // false
        expectedLuminanceDark("rgb(0, 134, 255)"), // true
        expectedLuminanceDark("rgb(0, 136, 255)"), // false
        expectedLuminanceDark("rgba(0, 0, 0, 1)"), // true
      ];
  }
}

defineOracle({
  id: "page.room.offline-page-alerts-tone",
  owns: ["page-runtime/room/offline-page.ts", "page-runtime/room/alerts.ts", "page-runtime/room/tone.ts"],
  law: {
    id: "room-shell-snapshot-alerts-and-tone",
    statement:
      "keepPageViaShell validates shell origin/parent source, deduplicates unchanged or >2MB snapshots, coalesces concurrent saves, retries after postMessage errors, and resolves on done or 3000ms timeout; pageAlerts routes only parent/shell alert actions and unsubscribes on DISMISS or end; pageTone computes luminance (<0.45) with html-to-body transparent fallback, microtask coalescing, MutationObserver and capture link-load listeners, and clean stop.",
    authority: "page-runtime/room/offline-page.ts",
  },
  arbitrary: Arbitrary.schema(HelpersCaseSchema),
  histories: {
    fixedSeeds: [11, 22, 33, 44],
    runs: 10,
    fixed: [
      {
        name: "transparent-fallback-and-thresholds",
        enters: [
          "offline-empty-and-oversize-skipped",
          "offline-dedup-and-coalesce",
          "offline-source-origin-guard",
          "offline-error-resets-last",
          "offline-timeout-resolves",
          "alerts-origin-dismiss-end",
          "tone-transparent-and-thresholds",
          "tone-microtask-and-link-load",
        ],
        history: {
          shell: "https://app.example.com",
          path: "index.html",
          firstText: "<p>alpha</p>",
          secondText: "<p>gamma</p>",
          toneMode: "red-blue-green-thresholds",
          alertTitle: "3 files uploaded",
        },
      },
      {
        name: "image-blocks-fallback-and-empty-end-title",
        history: {
          shell: "https://viewer.example.com",
          path: "docs/note.html",
          firstText: "<p>beta</p>",
          secondText: "<p>delta</p>",
          toneMode: "image-blocks-transparent",
          alertTitle: "",
        },
      },
      {
        name: "no-body-and-rgba0-fallback",
        history: {
          shell: "https://app.example.com",
          path: "index.html",
          firstText: "<p>alpha</p>",
          secondText: "<p>delta</p>",
          toneMode: "no-body",
          alertTitle: "",
        },
      },
      {
        name: "clear-and-invalid-colors",
        history: {
          shell: "https://viewer.example.com",
          path: "docs/note.html",
          firstText: "<p>beta</p>",
          secondText: "<p>gamma</p>",
          toneMode: "invalid-color",
          alertTitle: "3 files uploaded",
        },
      },
    ],
  },
  states: [
    "offline-empty-and-oversize-skipped",
    "offline-dedup-and-coalesce",
    "offline-source-origin-guard",
    "offline-error-resets-last",
    "offline-timeout-resolves",
    "alerts-origin-dismiss-end",
    "tone-transparent-and-thresholds",
    "tone-microtask-and-link-load",
  ],
  model: (h) => ({
    offline: {
      nowIsChanged: true,
      emptyPosted: 0,
      overLimitPosted: 0,
      atLimitSent: true,
      firstPosted: { type: "erga-keep-page", id: 2, path: h.path, text: h.firstText, origin: h.shell },
      ignoredWrongOriginAndSource: true,
      ignoredBadData: true,
      firstResolvedOnValidDone: true,
      firstTimerDelay: 3000,
      firstTimerClearedOnDone: true,
      dedupPostedCount: 0,
      coalescedSamePromise: true,
      coalescedSecondId: 3,
      coalescedSecondText: h.secondText,
      throwResetsLastAndRetries: true,
      timeoutResolvedWithoutReply: true,
      nullParentResolvesOnTimeout: true,
    },
    alerts: {
      posted: [
        {
          msg: { type: "erga-alert", op: "raise", alert: { key: "up", kind: "progress", source: "upload", title: "Uploading" } },
          origin: h.shell,
        },
        {
          msg: { type: "erga-alert", op: "raise", alert: { key: "up", kind: "progress", source: "upload", title: "Uploading 2" } },
          origin: h.shell,
        },
        { msg: { type: "erga-alert", op: "row", key: "up", row: { id: "r1", title: "a.png", state: "running" } }, origin: h.shell },
        {
          msg: h.alertTitle
            ? { type: "erga-alert", op: "end", key: "up", title: h.alertTitle }
            : { type: "erga-alert", op: "end", key: "up" },
          origin: h.shell,
        },
        {
          msg: { type: "erga-alert", op: "raise", alert: { key: "err", kind: "error", source: "editor", title: "Boom" } },
          origin: h.shell,
        },
      ],
      hasTitleKey: Boolean(h.alertTitle),
      heard: [
        { key: "up", action: "retry", row: "r1" },
        { key: "up", action: "retry", row: "r2" },
        { key: "err", action: DISMISS, row: undefined },
      ],
    },
    tone: {
      beforeWatchCalls: 0,
      observedOpts:
        h.toneMode === "no-body"
          ? [{ attributes: true, attributeFilter: ["class", "style", "data-theme"] }]
          : [
              { attributes: true, attributeFilter: ["class", "style", "data-theme"] },
              { attributes: true, attributeFilter: ["class", "style", "data-theme"] },
            ],
      observedTargetCount: h.toneMode === "no-body" ? 1 : 2,
      loadListenerCapture: true,
      loadListenerAddedOnce: true,
      observerReusedOnRewatch: true,
      coalescedBatchCalls: 1,
      linkTriggered: true,
      nonLinkIgnored: true,
      stoppedNoCalls: true,
      sequence: expectedToneSequence(h.toneMode as HelpersCase["toneMode"]),
    },
  }),
  targets: [
    {
      name: "page-room-helpers-real",
      kind: "real",
      drive: async (h, observe) => {
        const globals = saveGlobals(["window", "MutationObserver"]);
        try {
          // --- 1. offline-page.ts ---
          const offlineResult = await withFakeTimers(async (timers) => {
            const listeners: ((e: MessageEvent) => void)[] = [];
            const posted: { msg: unknown; origin: string }[] = [];
            let throwOnPost = false;
            const parentObj = {
              postMessage(msg: unknown, origin: string) {
                if (throwOnPost) throw new Error("post blocked");
                posted.push({ msg, origin });
              },
            };
            const fakeWin: Record<string, unknown> = {
              parent: parentObj,
              addEventListener(type: string, fn: (e: MessageEvent) => void) {
                if (type === "message") listeners.push(fn);
              },
            };
            const emitMsg = (e: { source: unknown; origin: string; data: unknown }) => {
              for (const fn of listeners) fn(e as MessageEvent);
            };
            globals.set("window", fakeWin);

            let currentText = "";
            const keeper = keepPageViaShell(h.shell, h.path, () => currentText);
            const nowIsChanged = keeper.now === keeper.changed;

            const awaitImmediate = (p: Promise<void>) => Promise.race([p.then(() => true), flushMicrotasks(12).then(() => false)]);

            // Empty string skipped
            const emptyResolved = await awaitImmediate(keeper.changed());
            const emptyPosted = emptyResolved ? posted.length : -1;

            // Over 2_000_000 skipped
            currentText = "x".repeat(2_000_001);
            const overResolved = await awaitImmediate(keeper.changed());
            const overLimitPosted = overResolved ? posted.length : -1;
            observe("reach", "offline-empty-and-oversize-skipped");

            // Exact 2_000_000 allowed (id = 1)
            currentText = "a".repeat(2_000_000);
            const pAtLimit = keeper.changed();
            const atLimitSent = posted.length === 1 && (posted[0].msg as { id: number }).id === 1;
            emitMsg({ source: parentObj, origin: h.shell, data: { type: "erga-keep-page-done", id: 1 } });
            const atLimitResolved = await awaitImmediate(pAtLimit);
            if (!atLimitResolved) timers.fireAll();
            await awaitImmediate(pAtLimit);

            // Normal send (id = 2) + origin/source/data guards
            currentText = h.firstText;
            let firstDone = false;
            const p1 = keeper.changed().then(() => {
              firstDone = true;
            });
            const posted1 = posted[1] ?? { msg: {}, origin: "" };
            const timer1 = timers.pending()[0];

            // Wrong origin, wrong source, wrong type, non-number id, unknown id, null data -> must NOT resolve
            emitMsg({ source: {}, origin: h.shell, data: { type: "erga-keep-page-done", id: 2 } });
            emitMsg({ source: parentObj, origin: "https://evil.example.com", data: { type: "erga-keep-page-done", id: 2 } });
            await flushMicrotasks(4);
            const ignoredWrongOriginAndSource = !firstDone;

            emitMsg({ source: parentObj, origin: h.shell, data: null });
            emitMsg({ source: parentObj, origin: h.shell, data: { type: "other", id: 2 } });
            emitMsg({ source: parentObj, origin: h.shell, data: { type: "erga-keep-page-done", id: "2" } });
            emitMsg({ source: parentObj, origin: h.shell, data: { type: "erga-keep-page-done", id: 999 } });
            await flushMicrotasks(4);
            const ignoredBadData = !firstDone;
            observe("reach", "offline-source-origin-guard");

            // Valid done resolves and clears timer
            emitMsg({ source: parentObj, origin: h.shell, data: { type: "erga-keep-page-done", id: 2 } });
            const p1Settled = await awaitImmediate(p1);
            if (!p1Settled) timers.fireAll();
            await awaitImmediate(p1);
            const firstResolvedOnValidDone = p1Settled && firstDone;
            const firstTimerDelay = timer1?.delay ?? -1;
            const firstTimerClearedOnDone = Boolean(timer1?.cleared);

            // Dedup same text -> 0 new posts
            const countBeforeDedup = posted.length;
            const dedupSettled = await awaitImmediate(keeper.changed());
            if (!dedupSettled) timers.fireAll();
            const dedupPostedCount = dedupSettled ? posted.length - countBeforeDedup : -1;

            // Coalescing: trigger with new text, then while in-flight change text and call changed() twice
            currentText = `${h.firstText}!`;
            const pCoalesce1 = keeper.changed();
            const inFlightId = (posted[posted.length - 1]?.msg as { id?: number } | undefined)?.id ?? -1;
            currentText = `${h.secondText}!tmp`;
            const pCoalesce2 = keeper.changed();
            currentText = h.secondText;
            const pCoalesce3 = keeper.now();
            const coalescedSamePromise = pCoalesce1 === pCoalesce2 && pCoalesce2 === pCoalesce3;
            emitMsg({ source: parentObj, origin: h.shell, data: { type: "erga-keep-page-done", id: inFlightId } });
            await flushMicrotasks(6);
            const secondCoalescedMsg = (posted[posted.length - 1]?.msg ?? { id: -1, text: "" }) as { id: number; text: string };
            emitMsg({ source: parentObj, origin: h.shell, data: { type: "erga-keep-page-done", id: secondCoalescedMsg.id } });
            const coalesceSettled = await awaitImmediate(pCoalesce1);
            if (!coalesceSettled) timers.fireAll();
            observe("reach", "offline-dedup-and-coalesce");

            // Throw on postMessage resets `last` so retrying with SAME text sends!
            currentText = "<p>retry-me</p>";
            throwOnPost = true;
            await awaitImmediate(keeper.changed());
            throwOnPost = false;
            const countBeforeRetry = posted.length;
            const pRetry = keeper.changed();
            const throwResetsLastAndRetries =
              posted.length === countBeforeRetry + 1 && (posted[posted.length - 1].msg as { text: string }).text === "<p>retry-me</p>";
            emitMsg({
              source: parentObj,
              origin: h.shell,
              data: { type: "erga-keep-page-done", id: (posted[posted.length - 1]?.msg as { id?: number } | undefined)?.id },
            });
            const retrySettled = await awaitImmediate(pRetry);
            if (!retrySettled) timers.fireAll();
            observe("reach", "offline-error-resets-last");

            // Timeout resolves without shell reply
            currentText = "<p>timeout-case</p>";
            let timedOut = false;
            const pTimeout = keeper.changed().then(() => {
              timedOut = true;
            });
            await flushMicrotasks(2);
            const firedTimeout = timers.fireByDelay(3000);
            await awaitImmediate(pTimeout);
            const timeoutResolvedWithoutReply = firedTimeout && timedOut;
            observe("reach", "offline-timeout-resolves");

            // Null parent does not throw, resolves on timeout
            fakeWin.parent = null;
            currentText = "<p>null-parent</p>";
            let nullDone = false;
            const pNull = keeper.changed().then(() => {
              nullDone = true;
            });
            await flushMicrotasks(2);
            timers.fireByDelay(3000);
            await awaitImmediate(pNull);
            const nullParentResolvesOnTimeout = nullDone;

            return {
              nowIsChanged,
              emptyPosted,
              overLimitPosted,
              atLimitSent: atLimitSent && atLimitResolved,
              firstPosted: {
                ...(posted1.msg as Record<string, unknown>),
                origin: posted1.origin,
              },
              ignoredWrongOriginAndSource,
              ignoredBadData,
              firstResolvedOnValidDone,
              firstTimerDelay,
              firstTimerClearedOnDone,
              dedupPostedCount,
              coalescedSamePromise: coalescedSamePromise && coalesceSettled,
              coalescedSecondId: secondCoalescedMsg.id - 1, // id 4 minus the 1 extra in-flight probe = 3
              coalescedSecondText: secondCoalescedMsg.text,
              throwResetsLastAndRetries: throwResetsLastAndRetries && retrySettled,
              timeoutResolvedWithoutReply,
              nullParentResolvesOnTimeout,
            };
          });

          // --- 2. alerts.ts ---
          const alertPosted: { msg: unknown; origin: string }[] = [];
          const alertListeners: ((e: MessageEvent) => void)[] = [];
          const alertParent = {
            postMessage(msg: unknown, origin: string) {
              alertPosted.push({ msg, origin });
            },
          };
          const alertWin = {
            parent: alertParent,
            addEventListener(type: string, fn: (e: MessageEvent) => void) {
              if (type === "message") alertListeners.push(fn);
            },
          } as unknown as Window;
          const emitAlert = (e: { source: unknown; origin: string; data: unknown }) => {
            for (const fn of alertListeners) fn(e as MessageEvent);
          };
          const alerts = pageAlerts(alertWin, h.shell);
          const heard: { key: string; action: string; row: string | undefined }[] = [];
          const upAlert: PageAlert = { key: "up", kind: "progress", source: "upload", title: "Uploading" };
          alerts.raise(upAlert, (action, row) => heard.push({ key: "up", action, row }));
          // Re-raise without hear preserves existing listener
          alerts.raise({ ...upAlert, title: "Uploading 2" });
          const r1: Row = { id: "r1", title: "a.png", state: "running" };
          alerts.row("up", r1);
          // Ignored events: wrong source, wrong origin, wrong type, null data, unknown key
          emitAlert({ source: {}, origin: h.shell, data: { type: "erga-alert-act", key: "up", action: "bad" } });
          emitAlert({
            source: alertParent,
            origin: "https://evil.example.com",
            data: { type: "erga-alert-act", key: "up", action: "bad" },
          });
          emitAlert({ source: alertParent, origin: h.shell, data: { type: "other", key: "up", action: "bad" } });
          emitAlert({ source: alertParent, origin: h.shell, data: null });
          emitAlert({ source: alertParent, origin: h.shell, data: { type: "erga-alert-act", key: "missing", action: "retry" } });
          // Valid non-DISMISS actions with rows (two in a row proves non-DISMISS keeps hear registered)
          emitAlert({ source: alertParent, origin: h.shell, data: { type: "erga-alert-act", key: "up", action: "retry", row: "r1" } });
          emitAlert({ source: alertParent, origin: h.shell, data: { type: "erga-alert-act", key: "up", action: "retry", row: "r2" } });
          // End deletes listener and omits title when empty
          alerts.end("up", h.alertTitle || undefined);
          // Subsequent action on ended key is ignored
          emitAlert({ source: alertParent, origin: h.shell, data: { type: "erga-alert-act", key: "up", action: "retry", row: "r1" } });
          // Raise error alert and dismiss it: fires once, then removed
          alerts.raise({ key: "err", kind: "error", source: "editor", title: "Boom" }, (action, row) =>
            heard.push({ key: "err", action, row })
          );
          emitAlert({ source: alertParent, origin: h.shell, data: { type: "erga-alert-act", key: "err", action: DISMISS } });
          emitAlert({ source: alertParent, origin: h.shell, data: { type: "erga-alert-act", key: "err", action: "after-dismiss" } });
          observe("reach", "alerts-origin-dismiss-end");

          const endMsg = alertPosted[3].msg as Record<string, unknown>;

          // --- 3. tone.ts ---
          const observerInstances: FakeMO[] = [];
          class FakeMO {
            cb: MutationCallback;
            observed: { target: unknown; opts: MutationObserverInit }[] = [];
            disconnects = 0;
            constructor(cb: MutationCallback) {
              this.cb = cb;
              observerInstances.push(this);
            }
            observe(target: Node, opts: MutationObserverInit) {
              this.observed.push({ target, opts });
            }
            disconnect() {
              this.disconnects++;
            }
            trigger() {
              this.cb([], this as unknown as MutationObserver);
            }
          }
          globals.set("MutationObserver", FakeMO);

          const htmlEl = { tag: "html" } as unknown as HTMLElement;
          const bodyEl = h.toneMode === "no-body" ? null : ({ tag: "body" } as unknown as HTMLElement);
          const styleMap = new Map<unknown, { backgroundImage: string; backgroundColor: string }>();
          const setStyles = (htmlBg: string, htmlImg = "none", bodyBg = "rgb(255, 255, 255)", bodyImg = "none") => {
            styleMap.set(htmlEl, { backgroundColor: htmlBg, backgroundImage: htmlImg });
            if (bodyEl) styleMap.set(bodyEl, { backgroundColor: bodyBg, backgroundImage: bodyImg });
          };
          const docListeners: { type: string; fn: (e: Event) => void; capture: boolean }[] = [];
          const fakeDoc = {
            documentElement: htmlEl,
            body: bodyEl,
            addEventListener(type: string, fn: (e: Event) => void, capture?: boolean) {
              docListeners.push({ type, fn, capture: Boolean(capture) });
            },
          };
          const fakeToneWin = {
            document: fakeDoc,
            getComputedStyle(el: unknown) {
              return styleMap.get(el) ?? { backgroundColor: "transparent", backgroundImage: "none" };
            },
          } as unknown as Window;

          const told: boolean[] = [];
          const tone = pageTone(fakeToneWin, (d) => told.push(d));

          // queue() before watch() -> no call
          setStyles("rgb(0, 0, 0)");
          tone.queue();
          await flushMicrotasks(4);
          const beforeWatchCalls = told.length;
          // stop() before watch() does not throw
          tone.stop();

          // Configure initial styles per toneMode
          if (h.toneMode === "dark-html") setStyles("rgb(20, 20, 20)");
          else if (h.toneMode === "light-html") setStyles("rgb(240, 240, 240)");
          else if (h.toneMode === "transparent-html-dark-body") setStyles("transparent", "none", "rgb(10, 10, 10)");
          else if (h.toneMode === "rgba0-html-dark-body") setStyles("rgba(255, 255, 255, 0)", "none", "rgb(15, 15, 15)");
          else if (h.toneMode === "image-blocks-transparent") setStyles("rgba(0, 0, 0, 0)", "linear-gradient(#000, #fff)", "rgb(0, 0, 0)");
          else if (h.toneMode === "rgba-translucent-dark") setStyles("rgba(10, 10, 10, 0.5)");
          else if (h.toneMode === "clear-both") setStyles("rgba(0, 0, 0, 0)", "none", "rgba(0, 0, 0, 0)");
          else if (h.toneMode === "invalid-color") setStyles("rgb(1, 2)");
          else if (h.toneMode === "no-body") setStyles("rgb(10, 10, 10)");
          else setStyles("rgb(255, 0, 0)");

          tone.watch();
          const sequence: boolean[] = [told[told.length - 1]];

          if (h.toneMode === "red-blue-green-thresholds") {
            const colors = [
              "rgb(0, 255, 0)",
              "rgb(0, 0, 255)",
              "rgb(114, 114, 114)",
              "rgb(115, 115, 115)",
              "rgb(255, 84, 0)",
              "rgb(255, 86, 0)",
              "rgb(0, 134, 255)",
              "rgb(0, 136, 255)",
              "rgba(0, 0, 0, 1)",
            ];
            for (const c of colors) {
              setStyles(c);
              tone.queue();
              await flushMicrotasks(2);
              sequence.push(told[told.length - 1]);
            }
          } else {
            // Second state via MutationObserver callback
            if (h.toneMode === "dark-html") setStyles("rgb(220, 220, 220)");
            else if (h.toneMode === "light-html") setStyles("rgb(10, 10, 10)");
            else if (h.toneMode === "transparent-html-dark-body") setStyles("transparent", "none", "rgb(230, 230, 230)");
            else if (h.toneMode === "rgba0-html-dark-body") setStyles("rgba(0, 0, 0,0)", "none", "rgb(20, 20, 20)");
            else if (h.toneMode === "image-blocks-transparent") setStyles("transparent", "url(bg.png)", "rgb(0, 0, 0)");
            else if (h.toneMode === "rgba-translucent-dark") setStyles("rgba(250, 250, 250, 0.5)");
            else if (h.toneMode === "clear-both") setStyles("transparent", "none", "rgb(5, 5, 5)");
            else if (h.toneMode === "invalid-color") setStyles("not-a-color");
            else if (h.toneMode === "no-body") setStyles("rgb(20, 20, 20)");
            observerInstances[0].trigger();
            await flushMicrotasks(2);
            sequence.push(told[told.length - 1]);
          }
          observe("reach", "tone-transparent-and-thresholds");

          // Microtask coalescing: 3 queue() calls -> 1 tell()
          const beforeBatch = told.length;
          tone.queue();
          tone.queue();
          tone.queue();
          await flushMicrotasks(4);
          const coalescedBatchCalls = told.length - beforeBatch;

          // Load listener: fires on <link> only, not <img>
          const loadListener = docListeners.find((l) => l.type === "load");
          const beforeImg = told.length;
          loadListener?.fn({ target: { localName: "img" } } as unknown as Event);
          await flushMicrotasks(4);
          const nonLinkIgnored = told.length === beforeImg;

          const beforeLink = told.length;
          loadListener?.fn({ target: { localName: "link" } } as unknown as Event);
          await flushMicrotasks(4);
          const linkTriggered = told.length === beforeLink + 1;
          observe("reach", "tone-microtask-and-link-load");

          // Re-watch reuses MutationObserver and does NOT add a second load listener
          const moCountBefore = observerInstances.length;
          const loadCountBefore = docListeners.filter((l) => l.type === "load").length;
          tone.watch();
          const observerReusedOnRewatch = observerInstances.length === moCountBefore && observerInstances[0].disconnects >= 2;
          const loadListenerAddedOnce = docListeners.filter((l) => l.type === "load").length === loadCountBefore && loadCountBefore === 1;

          // Stop suppresses queued microtasks and link load events
          const beforeStop = told.length;
          tone.queue();
          tone.stop();
          await flushMicrotasks(4);
          loadListener?.fn({ target: { localName: "link" } } as unknown as Event);
          await flushMicrotasks(4);
          const stoppedNoCalls = told.length === beforeStop;

          const firstMO = observerInstances[0];
          const observedTargetCount = firstMO.observed.length / 2; // watched twice
          const observedOpts = firstMO.observed.slice(0, observedTargetCount).map((o) => o.opts);

          observe("out", {
            offline: offlineResult,
            alerts: {
              posted: alertPosted,
              hasTitleKey: "title" in endMsg,
              heard,
            },
            tone: {
              beforeWatchCalls,
              observedOpts,
              observedTargetCount,
              loadListenerCapture: Boolean(loadListener?.capture),
              loadListenerAddedOnce,
              observerReusedOnRewatch,
              coalescedBatchCalls,
              linkTriggered,
              nonLinkIgnored,
              stoppedNoCalls,
              sequence,
            },
          });
        } finally {
          globals.restore();
        }
      },
    },
  ],
  check: (_h, trace, exp) =>
    differs("room-shell-snapshot-alerts-and-tone", "out", obsOf(trace, "out"), exp, "room helpers diverged") ?? pass,
  calibrations: [
    {
      name: "offline-page-wrong-origin-leak-caught",
      law: "room-shell-snapshot-alerts-and-tone",
      difference: "diverged",
      history: "transparent-fallback-and-thresholds",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  offline: { ...(o.value as { offline: Record<string, unknown> }).offline, ignoredWrongOriginAndSource: false },
                },
              }
            : o
        ),
    },
  ],
  determinism: true,
});

// ===========================================================================
// ORACLE 2: `pause.ts` and `text-guard.ts`
// ===========================================================================

const PauseGuardCaseSchema = Schema.Struct({
  timescale: Schema.Literals([1, 0.25, 0.5]),
  guardedEvent: Schema.Literals([
    "pointerdown",
    "mousedown",
    "touchstart",
    "pointermove",
    "mousemove",
    "touchmove",
    "pointerup",
    "pointercancel",
    "mouseup",
    "touchend",
    "touchcancel",
  ]),
  unguardedEvent: Schema.Literals(["click", "wheel", "keydown"]),
  optsCapture: Schema.Boolean,
});

defineOracle({
  id: "page.room.pause-and-text-guard",
  owns: ["page-runtime/room/pause.ts", "page-runtime/room/text-guard.ts"],
  law: {
    id: "after-pause-debounce-visibility-and-editor-text-guard",
    statement:
      "afterPause debounces work by PAUSE_MS (1000ms) scaled by __ergaTimescale, runs immediately when document.hidden or on pagehide/visibilitychange(hidden), makes now() idempotent, and detaches timers and listeners on stop(); listenAsEditor binds/unbinds on doc and mirrors only GUARD_DOWN/MOVE/UP listeners into defaultView.__ergaOwn without disturbing sibling listeners on repeated cleanup.",
    authority: "page-runtime/room/pause.ts",
  },
  arbitrary: Arbitrary.schema(PauseGuardCaseSchema),
  histories: {
    fixedSeeds: [5, 19, 41, 77],
    runs: 12,
    fixed: [
      {
        name: "default-scale-pointerdown",
        enters: [
          "pause-debounced-and-scaled",
          "pause-hidden-immediate",
          "pause-pagehide-and-vischange",
          "pause-stop-cleans-up",
          "guard-registers-and-removes",
          "guard-idempotent-cleanup-keeps-sibling",
        ],
        history: { timescale: 1, guardedEvent: "pointerdown", unguardedEvent: "click", optsCapture: true },
      },
      {
        name: "quarter-scale-touchmove",
        history: { timescale: 0.25, guardedEvent: "touchmove", unguardedEvent: "wheel", optsCapture: false },
      },
      {
        name: "half-scale-touchcancel",
        history: { timescale: 0.5, guardedEvent: "touchcancel", unguardedEvent: "keydown", optsCapture: true },
      },
    ],
  },
  states: [
    "pause-debounced-and-scaled",
    "pause-hidden-immediate",
    "pause-pagehide-and-vischange",
    "pause-stop-cleans-up",
    "guard-registers-and-removes",
    "guard-idempotent-cleanup-keeps-sibling",
  ],
  model: (h) => ({
    pause: {
      pauseMsConst: 1000,
      scaledDelay: 1000 * h.timescale,
      nowBeforeAskRuns: 0,
      debounceClearsFirstTimer: true,
      debounceRunsOnce: 1,
      nowIdempotentAfterFire: 1,
      nowFlushesPending: 2,
      nowSecondCallNoop: 2,
      pagehideFlushesPending: 3,
      pagehideWhenIdleNoop: 3,
      visVisibleNoop: 3,
      visHiddenFlushes: 4,
      askWhileHiddenRunsImmediately: 5,
      askWhileHiddenLeavesNoPendingTimer: true,
      stopClearsPendingAndListeners: true,
      afterStopEventsNoop: 5,
      defaultWindowUsed: true,
    },
    guard: {
      allGuardedCount: GUARD_DOWN.length + GUARD_MOVE.length + GUARD_UP.length,
      docAddedGuarded: true,
      ownHasFirstAndSecond: 2,
      unguardedNotInOwn: true,
      removedFirstKeptSecond: true,
      doubleStopKeptSecond: true,
      removedSecondEmpty: true,
      docRemovedMatchingOpts: true,
      nullViewSafe: true,
      missingOwnSafe: true,
    },
  }),
  targets: [
    {
      name: "pause-and-guard-real",
      kind: "real",
      drive: async (h, observe) => {
        const globals = saveGlobals(["window", "__ergaTimescale"]);
        try {
          globals.set("__ergaTimescale", h.timescale);
          const pauseOut = await withFakeTimers((timers) => {
            const winListeners = new Map<string, Set<() => void>>();
            const docListeners = new Map<string, Set<() => void>>();
            const makeWin = (): PauseWindow & {
              emitWin: (t: string) => void;
              emitDoc: (t: string) => void;
              winListenerCount: (t: string) => number;
              docListenerCount: (t: string) => number;
            } => {
              const doc = {
                hidden: false,
                addEventListener(t: string, f: () => void) {
                  let s = docListeners.get(t);
                  if (!s) docListeners.set(t, (s = new Set()));
                  s.add(f);
                },
                removeEventListener(t: string, f: () => void) {
                  docListeners.get(t)?.delete(f);
                },
              };
              return {
                addEventListener(t: string, f: () => void) {
                  let s = winListeners.get(t);
                  if (!s) winListeners.set(t, (s = new Set()));
                  s.add(f);
                },
                removeEventListener(t: string, f: () => void) {
                  winListeners.get(t)?.delete(f);
                },
                document: doc,
                emitWin: (t: string) => {
                  for (const f of [...(winListeners.get(t) ?? [])]) f();
                },
                emitDoc: (t: string) => {
                  for (const f of [...(docListeners.get(t) ?? [])]) f();
                },
                winListenerCount: (t: string) => winListeners.get(t)?.size ?? 0,
                docListenerCount: (t: string) => docListeners.get(t)?.size ?? 0,
              };
            };

            const w = makeWin();
            let runs = 0;
            const p = afterPause(() => runs++, w);

            // now() before ask() -> 0
            p.now();
            const nowBeforeAskRuns = runs;

            // Debounce: two asks -> first timer cleared, second timer has scaled delay
            p.ask();
            const firstEntry = timers.entries[timers.entries.length - 1];
            p.ask();
            const secondEntry = timers.entries[timers.entries.length - 1];
            const debounceClearsFirstTimer = firstEntry.cleared && !secondEntry.cleared;
            const scaledDelay = secondEntry.delay;
            timers.fireNext();
            const debounceRunsOnce = runs;
            p.now();
            const nowIdempotentAfterFire = runs;
            observe("reach", "pause-debounced-and-scaled");

            // Explicit now() flushes pending and clears timer
            p.ask();
            p.now();
            const nowFlushesPending = runs;
            p.now();
            const nowSecondCallNoop = runs;

            // pagehide flushes pending, noop when idle
            p.ask();
            w.emitWin("pagehide");
            const pagehideFlushesPending = runs;
            w.emitWin("pagehide");
            const pagehideWhenIdleNoop = runs;

            // visibilitychange: visible -> noop; hidden -> flushes
            p.ask();
            w.document.hidden = false;
            w.emitDoc("visibilitychange");
            const visVisibleNoop = runs;
            w.document.hidden = true;
            w.emitDoc("visibilitychange");
            const visHiddenFlushes = runs;
            observe("reach", "pause-pagehide-and-vischange");

            // ask() while hidden runs synchronously and leaves no pending timer
            p.ask();
            const askWhileHiddenRunsImmediately = runs;
            const askWhileHiddenLeavesNoPendingTimer = timers.pending().length === 0;
            observe("reach", "pause-hidden-immediate");

            // stop() clears pending timer and removes listeners
            w.document.hidden = false;
            p.ask();
            p.stop();
            const stopClearsPendingAndListeners =
              timers.pending().length === 0 && w.winListenerCount("pagehide") === 0 && w.docListenerCount("visibilitychange") === 0;
            w.emitWin("pagehide");
            w.document.hidden = true;
            w.emitDoc("visibilitychange");
            p.now();
            const afterStopEventsNoop = runs;
            observe("reach", "pause-stop-cleans-up");

            // Default window parameter uses globalThis.window
            let defRuns = 0;
            const defWin = makeWin();
            globals.set("window", defWin);
            const pDef = afterPause(() => defRuns++);
            pDef.ask();
            defWin.emitWin("pagehide");
            pDef.stop();
            const defaultWindowUsed = defRuns === 1;

            return {
              pauseMsConst: PAUSE_MS,
              scaledDelay,
              nowBeforeAskRuns,
              debounceClearsFirstTimer,
              debounceRunsOnce,
              nowIdempotentAfterFire,
              nowFlushesPending,
              nowSecondCallNoop,
              pagehideFlushesPending,
              pagehideWhenIdleNoop,
              visVisibleNoop,
              visHiddenFlushes,
              askWhileHiddenRunsImmediately,
              askWhileHiddenLeavesNoPendingTimer,
              stopClearsPendingAndListeners,
              afterStopEventsNoop,
              defaultWindowUsed,
            };
          });

          // --- text-guard.ts ---
          const docAdds: { type: string; fn: unknown; opts: unknown }[] = [];
          const docRemoves: { type: string; fn: unknown; opts: unknown }[] = [];
          const own: Record<string, ((e: Event) => void)[]> = {};
          const mkDoc = (view: unknown) =>
            ({
              defaultView: view,
              addEventListener(type: string, fn: (e: Event) => void, opts?: unknown) {
                docAdds.push({ type, fn, opts });
              },
              removeEventListener(type: string, fn: (e: Event) => void, opts?: unknown) {
                docRemoves.push({ type, fn, opts });
              },
            }) as unknown as Document;

          const doc = mkDoc({ __ergaOwn: own });
          const opts = h.optsCapture ? { capture: true } : false;
          const fn1 = () => {};
          const fn2 = () => {};
          const stop1 = listenAsEditor(doc, h.guardedEvent, fn1, opts);
          const stop2 = listenAsEditor(doc, h.guardedEvent, fn2, opts);
          const docAddedGuarded = docAdds.length === 2 && docAdds[0].type === h.guardedEvent && docAdds[0].opts === opts;
          const ownHasFirstAndSecond = own[h.guardedEvent]?.length ?? 0;

          // Verify ALL guarded events register in __ergaOwn (kills any mutation dropping a GUARD_* array)
          let allGuardedCount = 0;
          for (const ev of [...GUARD_DOWN, ...GUARD_MOVE, ...GUARD_UP]) {
            const probeOwn: Record<string, ((e: Event) => void)[]> = {};
            const probeDoc = mkDoc({ __ergaOwn: probeOwn });
            const stopProbe = listenAsEditor(probeDoc, ev, fn1);
            if (probeOwn[ev]?.includes(fn1)) allGuardedCount++;
            stopProbe();
          }

          // Unguarded event does NOT touch __ergaOwn
          const stopUnguarded = listenAsEditor(doc, h.unguardedEvent, fn1, opts);
          const unguardedNotInOwn = !(h.unguardedEvent in own);
          stopUnguarded();
          observe("reach", "guard-registers-and-removes");

          // Remove fn1 -> fn2 preserved; second stop1() call is idempotent and STILL preserves fn2!
          stop1();
          const removedFirstKeptSecond = own[h.guardedEvent]?.length === 1 && own[h.guardedEvent][0] === fn2;
          stop1();
          const doubleStopKeptSecond = own[h.guardedEvent]?.length === 1 && own[h.guardedEvent][0] === fn2;
          stop2();
          const removedSecondEmpty = own[h.guardedEvent]?.length === 0;
          const docRemovedMatchingOpts = docRemoves.some((r) => r.type === h.guardedEvent && r.fn === fn1 && r.opts === opts);
          observe("reach", "guard-idempotent-cleanup-keeps-sibling");

          // Null defaultView & missing __ergaOwn do not throw
          const stopNull = listenAsEditor(mkDoc(null), h.guardedEvent, fn1);
          stopNull();
          const stopNoOwn = listenAsEditor(mkDoc({}), h.guardedEvent, fn1);
          stopNoOwn();

          observe("out", {
            pause: pauseOut,
            guard: {
              allGuardedCount,
              docAddedGuarded,
              ownHasFirstAndSecond,
              unguardedNotInOwn,
              removedFirstKeptSecond,
              doubleStopKeptSecond,
              removedSecondEmpty,
              docRemovedMatchingOpts,
              nullViewSafe: true,
              missingOwnSafe: true,
            },
          });
        } finally {
          globals.restore();
        }
      },
    },
  ],
  check: (_h, trace, exp) =>
    differs("after-pause-debounce-visibility-and-editor-text-guard", "out", obsOf(trace, "out"), exp, "pause/guard diverged") ?? pass,
  calibrations: [
    {
      name: "double-cleanup-removes-sibling-caught",
      law: "after-pause-debounce-visibility-and-editor-text-guard",
      difference: "diverged",
      history: "default-scale-pointerdown",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  guard: { ...(o.value as { guard: Record<string, unknown> }).guard, doubleStopKeptSecond: false },
                },
              }
            : o
        ),
    },
  ],
  determinism: true,
});
