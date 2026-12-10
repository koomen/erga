// Erga Oracles for Client Agent Voice & Document List Rows:
//   - client/agent/voice-state.ts (dual real <-> toy)
//   - client/common/find-rows.ts & client/common/live-rows.ts (real-only)

import { Arbitrary, Schema } from "effect";
import {
  AUDIO_CAPTURE_INIT_RETRIES,
  initialVoiceState,
  isArmed,
  joinSpeech,
  nextBackoff,
  parseVoiceTrigger,
  voiceStep,
  type VoiceEffect,
  type VoiceEvent,
  type VoiceState,
} from "../../../client/agent/voice-state.ts";
import { findRows } from "../../../client/common/find-rows.ts";
import { changed as liveChanged, liveList, refresh as liveRefresh } from "../../../client/common/live-rows.ts";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";
import "./autosave-pressed-protocol.ts";
import { toyInitialVoice, toyIsArmed, toyJoinSpeech, toyNextBackoff, toyParseVoiceTrigger, toyVoiceStep } from "./toy.ts";
import { checkFindAndLiveRowsBoundaries, checkVoiceStateBoundaries } from "./voice-rows-checks.ts";

const obsOf = (trace: readonly Observation[], cp: string) => trace.find((o) => o.checkpoint === cp)?.value;

// ===========================================================================
// ORACLE 5: Voice mode state machine (`client/agent/voice-state.ts`)
// ===========================================================================

const VoiceEvSchema = Schema.Struct({
  dt: Schema.Literals([0, 100, 500, 2000, 5000]),
  ev: Schema.Union([
    Schema.Struct({ t: Schema.Literal("toggle") }),
    Schema.Struct({ t: Schema.Literal("rec-start") }),
    Schema.Struct({ t: Schema.Literal("sound-start") }),
    Schema.Struct({ t: Schema.Literal("sound-end") }),
    Schema.Struct({ t: Schema.Literal("speech-idle") }),
    Schema.Struct({
      t: Schema.Literal("rec-result"),
      resultIndex: Schema.Literals([0, 1]),
      slices: Schema.Array(
        Schema.Struct({
          transcript: Schema.Literals([
            "hello",
            "world",
            ", please",
            "fix title send prompt",
            "send prompt",
            "send prompt next",
            "  ",
            "late",
            "stale",
          ]),
          isFinal: Schema.Boolean,
        })
      ).check(Schema.isMinLength(1), Schema.isMaxLength(2)),
    }),
    Schema.Struct({ t: Schema.Literal("rec-end") }),
    Schema.Struct({
      t: Schema.Literal("rec-error"),
      code: Schema.Literals(["", "no-speech", "not-allowed", "service-not-allowed", "audio-capture", "network", "aborted", "start-failed"]),
    }),
    Schema.Struct({ t: Schema.Literal("restart-due") }),
    Schema.Struct({ t: Schema.Literal("start-timeout") }),
    Schema.Struct({ t: Schema.Literal("interim-trigger-due") }),
    Schema.Struct({ t: Schema.Literal("input-edited"), value: Schema.Literals(["", "   ", "manual draft"]) }),
    Schema.Struct({ t: Schema.Literal("manual-send") }),
    Schema.Struct({
      t: Schema.Literal("agent-status"),
      busy: Schema.Boolean,
      asking: Schema.Boolean,
      off: Schema.NullOr(Schema.Literals(["Agent off", "Off"])),
      readingFiles: Schema.Literals([0, 1]),
      files: Schema.Literals([0, 1]),
    }),
    Schema.Struct({ t: Schema.Literal("queue-send-now"), pickFirst: Schema.Boolean }),
    Schema.Struct({ t: Schema.Literal("queue-drop"), pickFirst: Schema.Boolean }),
    Schema.Struct({ t: Schema.Literal("conversation-reset") }),
    Schema.Struct({ t: Schema.Literal("visibility"), hidden: Schema.Boolean }),
  ]),
});
const VoiceHistorySchema = Schema.Struct({
  supported: Schema.Boolean,
  steps: Schema.Array(VoiceEvSchema).check(Schema.isMinLength(1), Schema.isMaxLength(24)),
});
type VoiceHistory = typeof VoiceHistorySchema.Type;

function runVoice(
  plan: VoiceHistory,
  initFn: typeof initialVoiceState,
  stepFn: (s: VoiceState, ev: VoiceEvent, now: number, makeId: () => string) => { state: VoiceState; effects: VoiceEffect[] },
  armedFn: typeof isArmed,
  joinFn: typeof joinSpeech,
  parseFn: typeof parseVoiceTrigger,
  backoffFn: typeof nextBackoff,
  observe?: (cp: string, v: unknown) => void
) {
  let s: VoiceState = initFn(plan.supported);
  let now = 10_000;
  let seq = 0;
  const makeId = () => `id${++seq}`;
  const steps: { evType: VoiceEvent["t"]; prevPhase: VoiceState["phase"]; state: VoiceState; effects: VoiceEffect[] }[] = [];
  for (const item of plan.steps) {
    now += item.dt;
    let ev: VoiceEvent;
    if (item.ev.t === "queue-send-now") ev = { t: "queue-send-now", id: item.ev.pickFirst && s.queue[0] ? s.queue[0].id : "missing" };
    else if (item.ev.t === "queue-drop") ev = { t: "queue-drop", id: item.ev.pickFirst && s.queue[0] ? s.queue[0].id : "missing" };
    else ev = item.ev;
    const prevPhase = s.phase;
    const r = stepFn(s, ev, now, makeId);
    s = r.state;
    steps.push({ evType: ev.t, prevPhase, state: s, effects: r.effects });
    if (observe) {
      if (s.phase === "unsupported") observe("reach", "unsupported");
      if (s.phase === "listening") observe("reach", "listening");
      if (s.phase === "transcribing") observe("reach", "transcribing");
      if (s.phase === "restarting") observe("reach", "restarting");
      if (s.phase === "paused") observe("reach", "paused");
      if (s.phase === "error") observe("reach", "error");
      if (r.effects.some((f) => f.t === "dispatch-prompt")) observe("reach", "dispatched");
      if (s.queue.length > 0) observe("reach", "queued");
    }
  }
  const helpers = {
    armed: (["unsupported", "off", "starting", "listening", "transcribing", "restarting", "paused", "error"] as const).map(armedFn),
    joins: [joinFn("", "hi"), joinFn("hi", ""), joinFn("hi ", " there"), joinFn("hi", ", world")],
    parses: [parseFn("Make it bigger, send prompt."), parseFn("Add footer. Send-prompt! Now check"), parseFn("resend prompts")],
    backoffs: [0, 1, 2, 3, 4, 5, 10].map(backoffFn),
  };
  if (observe) {
    observe("helpers", helpers);
    observe("steps", steps);
  }
  return { helpers, steps };
}

defineOracle<VoiceHistory, VoiceHistory, ReturnType<typeof runVoice>>({
  id: "client.agent.voice-state",
  owns: ["client/agent/voice-state.ts"],
  law: {
    id: "client.agent.voice-state.law",
    statement:
      "Voice state machine never corrupts paused or restarting phases on late recognizer callbacks nor wakes a hidden tab on rec-error; escalates fatal mic/network/service errors cleanly; drains queue only when idle and not asking.",
    authority: "client/agent/voice-state.ts",
  },
  arbitrary: Arbitrary.schema(VoiceHistorySchema),
  histories: {
    fixedSeeds: [71, 81],
    runs: 35,
    fixed: [
      {
        name: "late-callbacks-while-paused-and-restarting",
        enters: ["listening", "transcribing", "paused", "restarting", "dispatched", "queued", "error"],
        history: {
          supported: true,
          steps: [
            { dt: 0, ev: { t: "toggle" } },
            { dt: 100, ev: { t: "rec-start" } },
            { dt: 100, ev: { t: "sound-start" } },
            { dt: 100, ev: { t: "sound-end" } },
            { dt: 100, ev: { t: "rec-result", resultIndex: 0, slices: [{ transcript: "hello", isFinal: false }] } },
            { dt: 100, ev: { t: "speech-idle" } },
            { dt: 100, ev: { t: "visibility", hidden: true } },
            { dt: 100, ev: { t: "rec-result", resultIndex: 0, slices: [{ transcript: "late", isFinal: false }] } },
            { dt: 100, ev: { t: "rec-start" } },
            { dt: 100, ev: { t: "sound-start" } },
            { dt: 100, ev: { t: "rec-error", code: "aborted" } },
            { dt: 100, ev: { t: "visibility", hidden: false } },
            { dt: 100, ev: { t: "rec-result", resultIndex: 0, slices: [{ transcript: "stale", isFinal: false }] } },
            { dt: 500, ev: { t: "restart-due" } },
            { dt: 100, ev: { t: "start-timeout" } },
            { dt: 500, ev: { t: "restart-due" } },
            { dt: 100, ev: { t: "rec-start" } },
            { dt: 100, ev: { t: "agent-status", busy: true, asking: false, off: null, readingFiles: 0, files: 0 } },
            { dt: 100, ev: { t: "rec-result", resultIndex: 0, slices: [{ transcript: "fix title send prompt", isFinal: true }] } },
            { dt: 100, ev: { t: "agent-status", busy: false, asking: false, off: null, readingFiles: 0, files: 0 } },
            { dt: 100, ev: { t: "rec-error", code: "not-allowed" } },
          ],
        },
      },
      {
        name: "interim-trigger-and-error-escalations",
        enters: ["listening", "transcribing", "restarting", "dispatched", "error"],
        history: {
          supported: true,
          steps: [
            { dt: 0, ev: { t: "toggle" } },
            // Pre-start audio-capture retries exceed AUDIO_CAPTURE_INIT_RETRIES -> error
            ...Array.from({ length: AUDIO_CAPTURE_INIT_RETRIES + 1 }, () => [
              { dt: 100 as const, ev: { t: "rec-error" as const, code: "audio-capture" as const } },
              { dt: 100 as const, ev: { t: "restart-due" as const } },
            ]).flat(),
            // Re-arm -> pre-start service-not-allowed -> immediate error
            { dt: 100, ev: { t: "toggle" } },
            { dt: 100, ev: { t: "rec-error", code: "service-not-allowed" } },
            // Re-arm -> rec-start -> interim trigger -> healthy rec-end -> off
            { dt: 100, ev: { t: "toggle" } },
            { dt: 100, ev: { t: "rec-start" } },
            { dt: 100, ev: { t: "rec-result", resultIndex: 0, slices: [{ transcript: "fix title send prompt", isFinal: false }] } },
            { dt: 100, ev: { t: "interim-trigger-due" } },
            { dt: 100, ev: { t: "rec-result", resultIndex: 0, slices: [{ transcript: "send prompt", isFinal: true }] } },
            { dt: 2000, ev: { t: "rec-end" } },
            { dt: 100, ev: { t: "toggle" } },
          ],
        },
      },
      {
        name: "network-service-5-escalations-and-agent-off",
        enters: ["listening", "restarting", "error"],
        history: {
          supported: true,
          steps: [
            { dt: 0, ev: { t: "toggle" } },
            { dt: 100, ev: { t: "rec-start" } },
            { dt: 100, ev: { t: "agent-status", busy: false, asking: false, off: "Off", readingFiles: 0, files: 0 } },
            { dt: 100, ev: { t: "rec-result", resultIndex: 0, slices: [{ transcript: "fix title send prompt", isFinal: true }] } },
            { dt: 100, ev: { t: "input-edited", value: "" } },
            { dt: 100, ev: { t: "manual-send" } },
            { dt: 100, ev: { t: "rec-error", code: "no-speech" } },
            { dt: 100, ev: { t: "rec-error", code: "network" } },
            { dt: 100, ev: { t: "rec-error", code: "network" } },
            { dt: 100, ev: { t: "rec-error", code: "network" } },
            { dt: 100, ev: { t: "rec-error", code: "network" } },
            { dt: 100, ev: { t: "rec-error", code: "network" } },
            { dt: 100, ev: { t: "toggle" } },
            { dt: 100, ev: { t: "rec-start" } },
            { dt: 100, ev: { t: "rec-error", code: "service-not-allowed" } },
            { dt: 100, ev: { t: "rec-error", code: "service-not-allowed" } },
            { dt: 100, ev: { t: "rec-error", code: "service-not-allowed" } },
            { dt: 100, ev: { t: "rec-error", code: "service-not-allowed" } },
            { dt: 100, ev: { t: "rec-error", code: "service-not-allowed" } },
          ],
        },
      },
      {
        name: "unsupported-stays-unsupported",
        enters: ["unsupported"],
        history: { supported: false, steps: [{ dt: 0, ev: { t: "toggle" } }] },
      },
    ],
  },
  states: ["unsupported", "listening", "transcribing", "paused", "restarting", "dispatched", "queued", "error"],
  model: (p) => runVoice(p, toyInitialVoice, toyVoiceStep, toyIsArmed, toyJoinSpeech, toyParseVoiceTrigger, toyNextBackoff),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (p, obs) => {
        runVoice(p, initialVoiceState, voiceStep, isArmed, joinSpeech, parseVoiceTrigger, nextBackoff, obs);
        if (!p.supported && p.steps.length === 1 && p.steps[0]?.ev.t === "toggle") checkVoiceStateBoundaries();
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive: (p, obs) =>
        void runVoice(p, toyInitialVoice, toyVoiceStep, toyIsArmed, toyJoinSpeech, toyParseVoiceTrigger, toyNextBackoff, obs),
    },
  ],
  differential: {
    against: ["real", "toy"],
    project: (t) => ({ helpers: obsOf(t, "helpers"), steps: obsOf(t, "steps") }),
  },
  check: (_plan, trace, expected) =>
    differs(
      "client.agent.voice-state.law",
      "trace",
      { helpers: obsOf(trace, "helpers"), steps: obsOf(trace, "steps") },
      expected,
      "voice-state diverged"
    ) ?? pass,
  determinism: true,
});

// ===========================================================================
// ORACLE 7: Find rows & Live rows (`client/common/find-rows.ts`, `client/common/live-rows.ts`)
// ===========================================================================

const RowsHistorySchema = Schema.Struct({
  query: Schema.Literals(["", "alpha", "alpha beta", "gamma", "doc", "%e0", "zzz"]),
  order: Schema.Literals(["asc", "desc"]),
  badKey: Schema.Literals(["docs", ":1", "doc:1", "user:2"]),
  versionTag: Schema.Literals(["10", "5000", "nan"]),
  malformedHref: Schema.Boolean,
  fetchFail: Schema.Boolean,
});
type RowsHistory = typeof RowsHistorySchema.Type;
const parseNumTag = (t: string): number => (t === "nan" ? Number.NaN : Number(t));

function makeFakeFindDom(malformedHref: boolean) {
  const specs = [
    { title: "Alpha Beta", href: "https://example.com/d/alpha" },
    { title: "Gamma", href: malformedHref ? "https://example.com/d/%E0%A4%A" : "https://example.com/d/gamma" },
    { title: "Delta", href: malformedHref ? "" : "https://example.com/d/delta" },
  ];
  const rows = specs.map(({ title, href }) => {
    const classes = new Set<string>();
    return {
      title,
      href,
      classList: {
        toggle(c: string, force?: boolean) {
          if (force) classes.add(c);
          else classes.delete(c);
          return classes.has(c);
        },
        contains: (c: string) => classes.has(c),
      },
      querySelector: (sel: string) => (sel === "a.doc" ? { textContent: title, href } : null),
    };
  });
  const listeners = new Map<string, ((e: unknown) => void)[]>();
  let blurred = false;
  let prevented = 0,
    stopped = 0;
  const input = {
    value: "",
    addEventListener(t: string, fn: (e: unknown) => void) {
      listeners.set(t, [...(listeners.get(t) ?? []), fn]);
    },
    blur() {
      blurred = true;
    },
  };
  const list = { querySelectorAll: () => rows };
  return {
    rows,
    input: input as unknown as HTMLInputElement,
    list: list as unknown as HTMLElement,
    emit(t: string, e: Record<string, unknown> = {}) {
      for (const fn of listeners.get(t) ?? []) fn({ preventDefault: () => prevented++, stopPropagation: () => stopped++, ...e });
    },
    wasBlurred: () => blurred,
    counts: () => ({ prevented, stopped }),
  };
}

defineOracle<RowsHistory, RowsHistory, null>({
  id: "client.common.find-and-live-rows",
  owns: ["client/common/find-rows.ts", "client/common/live-rows.ts"],
  law: {
    id: "client.common.find-and-live-rows.law",
    statement:
      "findRows filters rows by all lowercase title+path terms without crashing on malformed URLs and handles Escape cleanly; live-rows ignores colonless/empty-prefix keys, resists NaN versions, inserts/replaces/removes rows in asc/desc order, respects unsaved/typing guards, and cleans up on abort.",
    authority: "client/common/find-rows.ts, client/common/live-rows.ts",
  },
  arbitrary: Arbitrary.schema(RowsHistorySchema),
  histories: {
    fixedSeeds: [123],
    runs: 25,
    fixed: [
      {
        name: "malformed-href-and-colonless-live-key",
        enters: ["find-filtered", "find-escape", "live-fetched"],
        history: { query: "alpha beta", order: "desc", badKey: "docs", versionTag: "nan", malformedHref: true, fetchFail: false },
      },
      {
        name: "empty-prefix-and-asc-order",
        enters: ["find-filtered", "find-escape", "live-fetched"],
        history: { query: "gamma", order: "asc", badKey: ":1", versionTag: "5000", malformedHref: false, fetchFail: true },
      },
    ],
  },
  states: ["find-filtered", "find-escape", "live-fetched"],
  model: () => null,
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, obs) {
        const fdom = makeFakeFindDom(plan.malformedHref);
        let shownCalls = 0;
        const finder = findRows(fdom.input, fdom.list, () => shownCalls++);
        fdom.input.value = plan.query;
        fdom.emit("input");
        const hiddenAfterQuery = fdom.rows.map((r) => r.classList.contains("miss"));
        const queryVal = finder.query();
        obs("reach", "find-filtered");
        fdom.emit("keydown", { key: "Enter", isComposing: false });
        fdom.emit("keydown", { key: "Escape", isComposing: true });
        const afterCompEsc = fdom.input.value;
        fdom.emit("keydown", { key: "Escape", isComposing: false });
        const afterEsc1 = fdom.input.value;
        fdom.emit("keydown", { key: "Escape", isComposing: false });
        const blurredAfterEsc2 = fdom.wasBlurred();
        obs("reach", "find-escape");

        // live-rows with mini DOM list supporting insert/replace/remove/order
        const g = globalThis as Record<string, unknown>;
        const origDoc = g.document,
          origWin = g.window,
          origLoc = g.location,
          origFetch = g.fetch,
          origWS = g.WebSocket,
          origNav = g.navigator,
          origCSS = g.CSS,
          origST = g.setTimeout;
        const fetchedUrls: string[] = [];
        const wsSent: string[] = [];
        let wiredKeys: string[] = [];
        let removedKeys: string[] = [];
        let changedCount = 0;
        let reloaded = false;
        let lastWs: {
          onopen?: () => void;
          onmessage?: (e: { data: string }) => void;
          readyState: number;
          send(d: string): void;
          close(): void;
        } | null = null;
        try {
          type FakeLi = {
            dataset: Record<string, string>;
            nextElementSibling: FakeLi | null;
            previousElementSibling: FakeLi | null;
            closest(sel: string): unknown;
            contains(n: unknown): boolean;
            querySelectorAll(sel: string): unknown[];
            replaceWith(n: FakeLi): void;
            remove(): void;
            after(...ns: FakeLi[]): void;
          };
          const items: FakeLi[] = [];
          const linkSibs = () => {
            for (let i = 0; i < items.length; i++) {
              items[i]!.previousElementSibling = items[i - 1] ?? null;
              items[i]!.nextElementSibling = items[i + 1] ?? null;
            }
          };
          const makeLi = (key: string, sort: string): FakeLi => {
            const li: FakeLi = {
              dataset: { live: key, sort },
              nextElementSibling: null,
              previousElementSibling: null,
              closest: () => null,
              contains: () => false,
              querySelectorAll: () => [],
              replaceWith(n) {
                const i = items.indexOf(li);
                if (i >= 0) items[i] = n;
                linkSibs();
              },
              remove() {
                const i = items.indexOf(li);
                if (i >= 0) items.splice(i, 1);
                linkSibs();
              },
              after(...ns) {
                for (const n of ns) {
                  const cur = items.indexOf(n);
                  if (cur >= 0) items.splice(cur, 1);
                  const idx = items.indexOf(li);
                  if (idx >= 0) items.splice(idx + 1, 0, n);
                }
                linkSibs();
              },
            };
            return li;
          };
          const listEl = {
            dataset: { liveKind: "doc", liveView: "documents", liveOrder: plan.order, liveAt: "10000" },
            hidden: true,
            contains: () => false,
            closest: () => null,
            querySelector: (sel: string) => {
              const m = /data-live="([^"]+)"/.exec(sel);
              return m ? (items.find((x) => x.dataset.live === m[1]) ?? null) : null;
            },
            querySelectorAll: () => [...items],
            insertBefore(n: FakeLi, ref: FakeLi) {
              const cur = items.indexOf(n);
              if (cur >= 0) items.splice(cur, 1);
              const idx = items.indexOf(ref);
              if (idx >= 0) items.splice(idx, 0, n);
              else items.push(n);
              linkSibs();
            },
            append(n: FakeLi) {
              const cur = items.indexOf(n);
              if (cur >= 0) items.splice(cur, 1);
              items.push(n);
              linkSibs();
            },
          } as unknown as HTMLElement;

          const docListeners = new Map<string, ((e: unknown) => void)[]>();
          g.CSS = { escape: (s: string) => s };
          g.setTimeout = (() => 0) as unknown as typeof setTimeout;
          g.window = { ergaLive: { connection() {}, signedOut() {} } };
          g.location = {
            protocol: "https:",
            host: "example.com",
            search: "",
            reload() {
              reloaded = true;
            },
          };
          g.navigator = { onLine: true };
          g.document = {
            hidden: false,
            activeElement: null,
            addEventListener(t: string, fn: (e: unknown) => void) {
              docListeners.set(t, [...(docListeners.get(t) ?? []), fn]);
            },
            removeEventListener(t: string, fn: (e: unknown) => void) {
              docListeners.set(
                t,
                (docListeners.get(t) ?? []).filter((f) => f !== fn)
              );
            },
            createElement: () => {
              let html = "";
              return {
                set innerHTML(v: string) {
                  html = v;
                },
                get content() {
                  const km = /data-live="([^"]+)"/.exec(html);
                  const sm = /data-sort="([^"]+)"/.exec(html);
                  return { firstElementChild: km ? makeLi(km[1]!, sm?.[1] ?? "") : null };
                },
              };
            },
          };
          g.WebSocket = class FakeWS {
            static OPEN = 1;
            readyState = 1;
            onopen?: () => void;
            onmessage?: (e: { data: string }) => void;
            constructor() {
              lastWs = this;
            }
            send(d: string) {
              wsSent.push(d);
            }
            close() {
              this.readyState = 3;
            }
          };
          let callN = 0;
          g.fetch = async (url: string) => {
            fetchedUrls.push(String(url));
            callN++;
            if (plan.fetchFail && callN === 1) return new Response("err", { status: 503 });
            const keys = new URL(String(url), "https://example.com").searchParams.get("keys")?.split(",") ?? [];
            const rows: Record<string, { html: string; sort: number } | null> = {};
            for (const k of keys) {
              if (k === "doc:del") rows[k] = null;
              else if (k === "doc:10") rows[k] = { html: '<li data-live="doc:10" data-sort="10"></li>', sort: 10 };
              else if (k === "doc:20") rows[k] = { html: '<li data-live="doc:20" data-sort="20"></li>', sort: 20 };
              else rows[k] = { html: `<li data-live="${k}" data-sort="15"></li>`, sort: 15 };
            }
            return new Response(JSON.stringify({ rows }), { status: 200, headers: { "Content-Type": "application/json" } });
          };
          const ac = new AbortController();
          liveList(
            listEl,
            {
              wire: (r) => wiredKeys.push((r as unknown as FakeLi).dataset.live!),
              removing: (r) => removedKeys.push((r as unknown as FakeLi).dataset.live!),
              changed: () => changedCount++,
            },
            ac.signal
          );
          const getWs = () => lastWs;
          getWs()?.onopen?.();
          getWs()?.onmessage?.({ data: JSON.stringify({ changed: [{ key: plan.badKey, v: parseNumTag(plan.versionTag) }] }) });
          await liveRefresh(plan.badKey);
          await liveChanged("doc:20", "doc:10");
          const orderAfterInsert = items.map((x) => x.dataset.live);
          await liveChanged("doc:del");
          // Test reset reload
          getWs()?.onmessage?.({ data: JSON.stringify({ reset: true }) });
          // Re-open socket to check `since` wasn't poisoned
          getWs()?.onopen?.();
          ac.abort();
          obs("reach", "live-fetched");
          obs("out", {
            shownCalls,
            hiddenAfterQuery,
            queryVal,
            afterCompEsc,
            afterEsc1,
            blurredAfterEsc2,
            escCounts: fdom.counts(),
            fetchedUrls,
            wsSent: wsSent.map((m) => m.replace(/"since":\d+/, '"since":<n>')),
            orderAfterInsert,
            wiredKeys,
            removedKeys,
            changedCount,
            reloaded,
            listHidden: listEl.hidden,
          });
        } finally {
          g.document = origDoc;
          g.window = origWin;
          g.location = origLoc;
          g.fetch = origFetch;
          g.WebSocket = origWS;
          g.navigator = origNav;
          g.CSS = origCSS;
          g.setTimeout = origST;
        }
        if (
          plan.query === "alpha beta" &&
          plan.order === "desc" &&
          plan.badKey === "docs" &&
          plan.versionTag === "nan" &&
          plan.malformedHref &&
          !plan.fetchFail
        ) {
          await checkFindAndLiveRowsBoundaries();
        }
      },
    },
  ],
  check: (plan, trace) => {
    const out = obsOf(trace, "out") as {
      shownCalls: number;
      hiddenAfterQuery: boolean[];
      queryVal: string;
      afterCompEsc: string;
      afterEsc1: string;
      blurredAfterEsc2: boolean;
      escCounts: { prevented: number; stopped: number };
      fetchedUrls: string[];
      wsSent: string[];
      orderAfterInsert: string[];
      reloaded: boolean;
      listHidden: boolean;
    };
    const terms = plan.query.toLowerCase().split(/\s+/).filter(Boolean);
    const wantWords = [
      "alpha beta /d/alpha",
      plan.malformedHref ? "gamma https://example.com/d/%e0%a4%a" : "gamma /d/gamma",
      plan.malformedHref ? "delta " : "delta /d/delta",
    ];
    const wantHidden = wantWords.map((w) => (terms.length ? terms.some((t) => !w.includes(t)) : false));
    const hd = differs("client.common.find-and-live-rows.law", "out", out.hiddenAfterQuery, wantHidden, "findRows miss flags mismatch");
    if (hd) return hd;
    if (out.queryVal !== plan.query.trim())
      return violation("client.common.find-and-live-rows.law", "out", "query() mismatch", {
        actual: out.queryVal,
        expected: plan.query.trim(),
      });
    if (out.afterCompEsc !== plan.query || out.afterEsc1 !== "" || !out.blurredAfterEsc2) {
      return violation("client.common.find-and-live-rows.law", "out", "Escape handling mismatch", {
        actual: out,
        expected: "clear then blur",
      });
    }
    if (out.escCounts.prevented !== 2 || out.escCounts.stopped !== 2) {
      return violation("client.common.find-and-live-rows.law", "out", "Escape did not prevent/stop propagation", {
        actual: out.escCounts,
        expected: { prevented: 2, stopped: 2 },
      });
    }
    const wantShown = plan.query ? 2 : 1;
    if (out.shownCalls !== wantShown)
      return violation("client.common.find-and-live-rows.law", "out", "shown() call count mismatch", {
        actual: out.shownCalls,
        expected: wantShown,
      });
    const badFetched = out.fetchedUrls.some((u) => {
      const keys = new URL(u, "https://example.com").searchParams.get("keys")?.split(",") ?? [];
      return keys.includes("docs") || keys.includes(":1");
    });
    if (badFetched)
      return violation("client.common.find-and-live-rows.law", "out", "colonless/empty-prefix key fetched", {
        actual: out.fetchedUrls,
        expected: "no docs or :1",
      });
    if (out.wsSent.some((msg) => msg.includes('"since":null'))) {
      return violation("client.common.find-and-live-rows.law", "out", "NaN version poisoned since", {
        actual: out.wsSent,
        expected: "numeric since",
      });
    }
    if (!out.reloaded)
      return violation("client.common.find-and-live-rows.law", "out", "ws reset did not reload", { actual: false, expected: true });
    // Verify asc vs desc ordering of doc:10 (sort=10) and doc:20 (sort=20)
    const i10 = out.orderAfterInsert.indexOf("doc:10"),
      i20 = out.orderAfterInsert.indexOf("doc:20");
    if (i10 >= 0 && i20 >= 0) {
      const okOrder = plan.order === "asc" ? i10 < i20 : i20 < i10;
      if (!okOrder)
        return violation("client.common.find-and-live-rows.law", "out", `wrong live order for ${plan.order}`, {
          actual: out.orderAfterInsert,
          expected: plan.order,
        });
    }
    return pass;
  },
  determinism: true,
});
