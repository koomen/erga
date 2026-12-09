// Boundary & invariant checks for client-voice-rows.oracle.test.ts:
// client/agent/voice-state.ts, client/common/find-rows.ts, and client/common/live-rows.ts.

import {
  AUDIO_CAPTURE_INIT_RETRIES,
  CLEAN_RESTART_MS,
  HEALTHY_MS,
  initialVoiceState,
  nextBackoff,
  voiceStep,
  type VoiceState,
} from "../../../client/agent/voice-state.ts";
import { findRows } from "../../../client/common/find-rows.ts";
import { changed as liveChanged, liveList, refresh as liveRefresh } from "../../../client/common/live-rows.ts";

function check(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg);
}

// ============================================================================
// 1. Voice state machine boundaries (`client/agent/voice-state.ts`)
// ============================================================================

export function checkVoiceStateBoundaries(): void {
  let idSeq = 0;
  const id = () => `b${++idSeq}`;
  const startListening = (t = 1_000): VoiceState => {
    const s1 = voiceStep(initialVoiceState(true), { t: "toggle" }, t, id).state;
    return voiceStep(s1, { t: "rec-start" }, t, id).state;
  };

  // Empty prompt with files===0 shows hint and does NOT dispatch; with files===1 DOES dispatch ""
  {
    const base = startListening(1_000);
    const r0 = voiceStep(base, { t: "rec-result", resultIndex: 0, slices: [{ transcript: "send prompt", isFinal: true }] }, 1_100, id);
    check(
      r0.effects.some((f) => f.t === "hint" && !f.sticky) && !r0.effects.some((f) => f.t === "dispatch-prompt"),
      "empty prompt with 0 files emits hint and does not dispatch"
    );
    const withFile = voiceStep(
      base,
      { t: "agent-status", busy: false, asking: false, off: null, readingFiles: 0, files: 1 },
      1_100,
      id
    ).state;
    const r1 = voiceStep(withFile, { t: "rec-result", resultIndex: 0, slices: [{ transcript: "send prompt", isFinal: true }] }, 1_200, id);
    check(
      r1.effects.some((f) => f.t === "dispatch-prompt" && f.text === ""),
      "empty prompt with attached file dispatches"
    );
  }

  // speech-idle when speaking===false returns exact same state ref
  {
    const s = startListening();
    const r = voiceStep(s, { t: "speech-idle" }, 1_100, id);
    check(r.state === s && r.effects.length === 0, "speech-idle when not speaking returns identical state ref");
  }

  // rec-result: whitespace-only slice keeps speaking=false and skips schedule-speech-idle; falsy sparse slice skipped safely
  {
    const s = startListening();
    const rWs = voiceStep(s, { t: "rec-result", resultIndex: 0, slices: [{ transcript: "   ", isFinal: false }] }, 1_100, id);
    check(!rWs.state.speaking && !rWs.effects.some((f) => f.t === "schedule-speech-idle"), "whitespace slice does not mark speaking");
    const sparse = [undefined, { transcript: "hello", isFinal: true }] as unknown as { transcript: string; isFinal: boolean }[];
    const rSparse = voiceStep(s, { t: "rec-result", resultIndex: 0, slices: sparse }, 1_200, id);
    check(rSparse.state.committed === "hello" && rSparse.state.speaking, "sparse slice skipped cleanly");
  }

  // interim-trigger-due: ignored when not ACTIVE, ignored when no trigger match, sets phase="transcribing" when remainder non-empty
  {
    const s = startListening();
    const rInterimNoTrig = voiceStep(
      s,
      { t: "rec-result", resultIndex: 0, slices: [{ transcript: "just talking", isFinal: false }] },
      1_100,
      id
    ).state;
    const rNoMatch = voiceStep(rInterimNoTrig, { t: "interim-trigger-due" }, 1_200, id);
    check(rNoMatch.state === rInterimNoTrig && rNoMatch.effects.length === 0, "interim-trigger-due without trigger is no-op");

    const rInterimRem = voiceStep(
      s,
      { t: "rec-result", resultIndex: 0, slices: [{ transcript: "fix bug send prompt more words", isFinal: false }] },
      1_100,
      id
    ).state;
    const pausedWithTrig = voiceStep(rInterimRem, { t: "visibility", hidden: true }, 1_150, id).state;
    const rPaused = voiceStep(pausedWithTrig, { t: "interim-trigger-due" }, 1_200, id);
    check(rPaused.state === pausedWithTrig && rPaused.effects.length === 0, "interim-trigger-due while paused is ignored");

    const rRem = voiceStep(rInterimRem, { t: "interim-trigger-due" }, 1_200, id);
    check(
      rRem.state.phase === "transcribing" &&
        rRem.state.committed === "more words" &&
        rRem.effects.some((f) => f.t === "dispatch-prompt" && f.text === "fix bug") &&
        rRem.effects.some((f) => f.t === "flush-rec"),
      "interim-trigger-due with remainder stays transcribing"
    );
  }

  // rec-error: exact HEALTHY_MS boundary (>= resets retries to 1, < increments retries), post-start audio-capture stays restarting, interim syncs input
  {
    let s = startListening(1_000);
    // Build retries=3 via rapid network errors
    for (let i = 0; i < 3; i++) {
      s = voiceStep(s, { t: "rec-error", code: "network" }, 1_010 + i, id).state;
      s = voiceStep(s, { t: "restart-due" }, 1_020 + i, id).state;
      s = voiceStep(s, { t: "rec-start" }, 1_030 + i, id).state;
    }
    check(s.retries === 3 && s.lastStartedAt === 1_032, "retries=3 before HEALTHY_MS check");
    // At exact dt === HEALTHY_MS - 1 -> unhealthy -> retries becomes 4
    const rUnhealthy = voiceStep(s, { t: "rec-error", code: "network" }, 1_032 + HEALTHY_MS - 1, id);
    check(rUnhealthy.state.retries === 4 && rUnhealthy.state.phase === "restarting", "rec-error at HEALTHY_MS-1 increments retries");
    // At exact dt === HEALTHY_MS -> healthy -> retries resets to 1
    const rHealthy = voiceStep(s, { t: "rec-error", code: "network" }, 1_032 + HEALTHY_MS, id);
    check(rHealthy.state.retries === 1 && rHealthy.state.phase === "restarting", "rec-error at exact HEALTHY_MS resets retries to 1");

    // Post-start audio-capture beyond AUDIO_CAPTURE_INIT_RETRIES stays restarting (never fatal because hasStarted=true)
    const sHighRetries: VoiceState = { ...s, hasStarted: true, retries: AUDIO_CAPTURE_INIT_RETRIES + 2 };
    const rPostCap = voiceStep(sHighRetries, { t: "rec-error", code: "audio-capture" }, 1_040, id);
    check(rPostCap.state.phase === "restarting", "post-start audio-capture stays restarting");

    // rec-error with interim emits set-input
    const sInterim = voiceStep(
      startListening(2_000),
      { t: "rec-result", resultIndex: 0, slices: [{ transcript: "draft", isFinal: false }] },
      2_010,
      id
    ).state;
    const rErrInterim = voiceStep(sInterim, { t: "rec-error", code: "aborted" }, 2_020, id);
    check(
      rErrInterim.effects.some((f) => f.t === "set-input" && f.value === "draft"),
      "rec-error with interim syncs input"
    );
  }

  // start-timeout: ignored when phase !== "starting" (even if hasStarted) AND ignored when !hasStarted (even if phase === "starting")
  {
    const sStartingFresh = voiceStep(initialVoiceState(true), { t: "toggle" }, 1_000, id).state;
    check(sStartingFresh.phase === "starting" && !sStartingFresh.hasStarted, "pre-start starting state");
    const rPreTimeout = voiceStep(sStartingFresh, { t: "start-timeout" }, 5_500, id);
    check(
      rPreTimeout.state === sStartingFresh && rPreTimeout.effects.length === 0,
      "start-timeout ignored before first start (!hasStarted)"
    );

    const sListeningStarted = startListening(1_000);
    const rListTimeout = voiceStep(sListeningStarted, { t: "start-timeout" }, 5_500, id);
    check(rListTimeout.state === sListeningStarted && rListTimeout.effects.length === 0, "start-timeout ignored while listening");
  }

  // rec-end: exact HEALTHY_MS boundary (dt===HEALTHY_MS -> retries=0 & CLEAN_RESTART_MS; dt===HEALTHY_MS-1 -> retries+1 & backoff) + interim syncs input
  {
    const s: VoiceState = { ...startListening(1_000), retries: 2 };
    const rEndHealthy = voiceStep(s, { t: "rec-end" }, 1_000 + HEALTHY_MS, id);
    check(
      rEndHealthy.state.retries === 0 && rEndHealthy.effects.some((f) => f.t === "schedule-restart" && f.ms === CLEAN_RESTART_MS),
      "rec-end at exact HEALTHY_MS resets retries and uses CLEAN_RESTART_MS"
    );
    const rEndRapid = voiceStep(s, { t: "rec-end" }, 1_000 + HEALTHY_MS - 1, id);
    check(
      rEndRapid.state.retries === 3 && rEndRapid.effects.some((f) => f.t === "schedule-restart" && f.ms === nextBackoff(3)),
      "rec-end at HEALTHY_MS-1 increments retries and backs off"
    );
    const sInterim = voiceStep(
      startListening(2_000),
      { t: "rec-result", resultIndex: 0, slices: [{ transcript: "half", isFinal: false }] },
      2_010,
      id
    ).state;
    const rEndInterim = voiceStep(sInterim, { t: "rec-end" }, 2_020, id);
    check(
      rEndInterim.effects.some((f) => f.t === "set-input" && f.value === "half"),
      "rec-end with interim syncs input"
    );
  }

  // visibility: hidden without interim does NOT emit set-input; visible when NOT paused is a no-op
  {
    const s = startListening(1_000);
    const rHideNoInt = voiceStep(s, { t: "visibility", hidden: true }, 1_010, id);
    check(
      rHideNoInt.state.phase === "paused" && !rHideNoInt.effects.some((f) => f.t === "set-input"),
      "hide without interim skips set-input"
    );
    const rShowWhileListening = voiceStep(s, { t: "visibility", hidden: false }, 1_020, id);
    check(rShowWhileListening.state === s && rShowWhileListening.effects.length === 0, "visible while not paused is no-op");
  }

  // input-edited from listening -> transcribing; manual-send from transcribing -> listening
  {
    const sList = startListening(1_000);
    const rEdit = voiceStep(sList, { t: "input-edited", value: "typed draft" }, 1_010, id);
    check(
      rEdit.state.phase === "transcribing" && rEdit.state.committed === "typed draft",
      "input-edited from listening transitions to transcribing"
    );
    const rSend = voiceStep(rEdit.state, { t: "manual-send" }, 1_020, id);
    check(rSend.state.phase === "listening" && rSend.state.committed === "", "manual-send from transcribing transitions to listening");
  }

  // agent-status queue drain: every guard individually blocks drain; empty queue does NOT dispatch; idle drains; queue-send-now/drop/reset
  {
    const base = startListening(1_000);
    const emptyIdle = voiceStep(base, { t: "agent-status", busy: false, asking: false, off: null, readingFiles: 0, files: 0 }, 1_010, id);
    check(!emptyIdle.state.agentBusy && emptyIdle.effects.length === 0, "agent-status with empty queue does not dispatch");

    const queued: VoiceState = {
      ...base,
      queue: [
        { id: "q1", text: "first" },
        { id: "q2", text: "second" },
      ],
    };
    const guards = [
      { busy: true, asking: false, off: null, readingFiles: 0 },
      { busy: false, asking: true, off: null, readingFiles: 0 },
      { busy: false, asking: false, off: "Off", readingFiles: 0 },
      { busy: false, asking: false, off: null, readingFiles: 1 },
    ];
    for (const g of guards) {
      const r = voiceStep(queued, { t: "agent-status", ...g, files: 0 }, 1_020, id);
      check(
        r.state.queue.length === 2 && !r.effects.some((f) => f.t === "dispatch-prompt"),
        `agent-status guard ${JSON.stringify(g)} blocks drain`
      );
    }
    const rDrain = voiceStep(queued, { t: "agent-status", busy: false, asking: false, off: null, readingFiles: 0, files: 0 }, 1_030, id);
    check(
      rDrain.state.agentBusy &&
        rDrain.state.queue.length === 1 &&
        rDrain.effects.some((f) => f.t === "dispatch-prompt" && f.text === "first"),
      "agent-status drains head when idle"
    );

    // queue-send-now with existing id dispatches and removes item; missing id is no-op; queue-drop removes; conversation-reset clears
    const rNow = voiceStep(queued, { t: "queue-send-now", id: "q2" }, 1_040, id);
    check(
      rNow.state.agentBusy &&
        rNow.state.queue.map((q) => q.id).join(",") === "q1" &&
        rNow.effects.some((f) => f.t === "dispatch-prompt" && f.text === "second"),
      "queue-send-now dispatches matching queued item"
    );
    const rMiss = voiceStep(queued, { t: "queue-send-now", id: "nope" }, 1_050, id);
    check(rMiss.state === queued && rMiss.effects.length === 0, "queue-send-now missing id is no-op");
    const rDrop = voiceStep(queued, { t: "queue-drop", id: "q1" }, 1_060, id);
    check(rDrop.state.queue.map((q) => q.id).join(",") === "q2", "queue-drop removes matching item");
    const rReset = voiceStep(queued, { t: "conversation-reset" }, 1_070, id);
    check(rReset.state.queue.length === 0, "conversation-reset clears queue");
  }
}

// ============================================================================
// 2. Find rows & Live rows boundaries (`find-rows.ts` & `live-rows.ts`)
// ============================================================================

export async function checkFindAndLiveRowsBoundaries(): Promise<void> {
  checkFindRowsBoundaries();
  await checkLiveRowsBoundaries();
}

function checkFindRowsBoundaries(): void {
  let row1Queries = 0;
  let rowNoAnchorQueries = 0;
  let lastListSelector = "";
  const makeRow = (anchor: { textContent: string | null; href: string } | null, onQuery?: () => void) => {
    const classes = new Set<string>();
    return {
      classes,
      classList: {
        toggle(c: string, force?: boolean) {
          if (force) classes.add(c);
          else classes.delete(c);
          return classes.has(c);
        },
      },
      querySelector(sel: string) {
        check(sel === "a.doc", `expected a.doc selector, got ${sel}`);
        onQuery?.();
        return anchor;
      },
    };
  };

  const rEncoded = makeRow({ textContent: "Title", href: "https://example.com/d/hello%20world" }, () => row1Queries++);
  const rNullText = makeRow({ textContent: null, href: "https://example.com/d/only-path" });
  const rNoAnchor = makeRow(null, () => rowNoAnchorQueries++);
  const rows = [rEncoded, rNullText, rNoAnchor];

  const listeners = new Map<string, ((e: unknown) => void)[]>();
  const input = {
    value: "",
    addEventListener: (t: string, fn: (e: unknown) => void) => listeners.set(t, [...(listeners.get(t) ?? []), fn]),
    blur() {},
  };
  const list = {
    querySelectorAll(sel: string) {
      lastListSelector = sel;
      return rows;
    },
  };
  let shown = 0;
  const finder = findRows(input as unknown as HTMLInputElement, list as unknown as HTMLElement, () => shown++);

  // Empty query must NOT call words(row) / querySelector on fresh rows
  input.value = "   ";
  for (const fn of listeners.get("input") ?? []) fn({});
  check(lastListSelector === ":scope > li[data-live]", "findRows queries ':scope > li[data-live]'");
  check(row1Queries === 0 && rowNoAnchorQueries === 0, "empty query skips reading row words");

  // Decoded URL pathname matches "hello world", and caches in WeakMap (only 1 querySelector call across 2 searches!)
  input.value = "hello world";
  for (const fn of listeners.get("input") ?? []) fn({});
  check(
    !rEncoded.classes.has("miss") && rNullText.classes.has("miss") && rNoAnchor.classes.has("miss"),
    "decoded pathname matches 'hello world'"
  );
  check(row1Queries === 1 && rowNoAnchorQueries === 1, "first non-empty search reads row words once");

  // Second search hits WeakMap cache (0 additional querySelector calls) & verifies null textContent does NOT become "undefined"
  input.value = "undefined";
  for (const fn of listeners.get("input") ?? []) fn({});
  check(rNullText.classes.has("miss") && rNoAnchor.classes.has("miss"), "null textContent/anchor must not match 'undefined'");
  check(row1Queries === 1 && rowNoAnchorQueries === 1, "WeakMap caches words across searches");

  // Direct finder.apply on a brand-new row obeys active query
  const rLate = makeRow({ textContent: "Late", href: "https://example.com/d/late" });
  input.value = "late";
  for (const fn of listeners.get("input") ?? []) fn({});
  finder.apply(rLate as unknown as HTMLElement);
  check(!rLate.classes.has("miss"), "finder.apply shows matching live row");
}

// Mini DOM model for thorough live-rows.ts testing
interface MiniControl {
  tag: string;
  type: string;
  editable: boolean;
  focused: boolean;
  focusOpts: unknown;
  matches(sel: string): boolean;
  focus(opts?: unknown): void;
}
interface MiniStatus {
  textContent: string;
  className: string;
}
interface MiniNode {
  dataset: Record<string, string | undefined>;
  unsaved: boolean;
  controls: MiniControl[];
  statuses: MiniStatus[];
  nextElementSibling: MiniNode | null;
  previousElementSibling: MiniNode | null;
  parentList: MiniList | null;
  closest(sel: string): unknown;
  contains(n: unknown): boolean;
  querySelectorAll(sel: string): unknown[];
  replaceWith(n: MiniNode): void;
  remove(): void;
  after(...ns: MiniNode[]): void;
}
interface MiniList {
  dataset: Record<string, string | undefined>;
  hidden: boolean;
  unsaved: boolean;
  nodes: MiniNode[];
  insertBeforeCalls: number;
  appendCalls: number;
  closest(sel: string): unknown;
  contains(n: unknown): boolean;
  querySelector(sel: string): MiniNode | null;
  querySelectorAll(sel: string): MiniNode[];
  insertBefore(n: MiniNode, ref: MiniNode): void;
  append(n: MiniNode): void;
}

function makeControl(tag: string, type = "", editable = false): MiniControl {
  const c: MiniControl = {
    tag,
    type,
    editable,
    focused: false,
    focusOpts: undefined,
    matches(sel: string) {
      if (sel.includes("textarea") && (tag === "textarea" || tag === "select" || editable)) return true;
      if (sel === "input" && tag === "input") return true;
      return false;
    },
    focus(opts?: unknown) {
      c.focused = true;
      c.focusOpts = opts;
    },
  };
  return c;
}

function makeMiniList(dataset: Record<string, string | undefined>): MiniList {
  const link = () => {
    for (let i = 0; i < list.nodes.length; i++) {
      list.nodes[i]!.previousElementSibling = list.nodes[i - 1] ?? null;
      list.nodes[i]!.nextElementSibling = list.nodes[i + 1] ?? null;
      list.nodes[i]!.parentList = list;
    }
  };
  const list: MiniList = {
    dataset,
    hidden: true,
    unsaved: false,
    nodes: [],
    insertBeforeCalls: 0,
    appendCalls: 0,
    closest(sel: string) {
      return sel === "[data-unsaved]" && list.unsaved ? list : null;
    },
    contains: () => false,
    querySelector(sel: string) {
      const m = /data-live="([^"]+)"/.exec(sel);
      return m ? (list.nodes.find((x) => x.dataset.live === m[1]) ?? null) : null;
    },
    querySelectorAll(sel: string) {
      check(sel === ":scope > [data-live]", `unexpected list selector: ${sel}`);
      return list.nodes.filter((x) => Boolean(x.dataset.live));
    },
    insertBefore(n: MiniNode, ref: MiniNode) {
      list.insertBeforeCalls++;
      const cur = list.nodes.indexOf(n);
      if (cur >= 0) list.nodes.splice(cur, 1);
      const idx = list.nodes.indexOf(ref);
      if (idx >= 0) list.nodes.splice(idx, 0, n);
      else list.nodes.push(n);
      link();
    },
    append(n: MiniNode) {
      list.appendCalls++;
      const cur = list.nodes.indexOf(n);
      if (cur >= 0) list.nodes.splice(cur, 1);
      list.nodes.push(n);
      link();
    },
  };
  return list;
}

function makeMiniNode(
  dataset: Record<string, string | undefined>,
  controls: MiniControl[] = [],
  statuses: MiniStatus[] = [],
  unsaved = false
): MiniNode {
  const link = (list: MiniList | null) => {
    if (!list) return;
    for (let i = 0; i < list.nodes.length; i++) {
      list.nodes[i]!.previousElementSibling = list.nodes[i - 1] ?? null;
      list.nodes[i]!.nextElementSibling = list.nodes[i + 1] ?? null;
      list.nodes[i]!.parentList = list;
    }
  };
  const node: MiniNode = {
    dataset,
    unsaved,
    controls,
    statuses,
    nextElementSibling: null,
    previousElementSibling: null,
    parentList: null,
    closest(sel: string) {
      if (sel !== "[data-unsaved]") return null;
      return node.unsaved ? node : (node.parentList?.closest(sel) ?? null);
    },
    contains(n: unknown) {
      return n === node || node.controls.includes(n as MiniControl);
    },
    querySelectorAll(sel: string) {
      if (sel === '[role="status"]') return node.statuses;
      if (sel === "a, button, input, select, textarea") return node.controls;
      return [];
    },
    replaceWith(n: MiniNode) {
      const list = node.parentList;
      if (!list) return;
      const i = list.nodes.indexOf(node);
      if (i >= 0) list.nodes[i] = n;
      node.parentList = null;
      link(list);
    },
    remove() {
      const list = node.parentList;
      if (!list) return;
      const i = list.nodes.indexOf(node);
      if (i >= 0) list.nodes.splice(i, 1);
      node.parentList = null;
      link(list);
    },
    after(...ns: MiniNode[]) {
      const list = node.parentList;
      if (!list) return;
      let anchor = node;
      for (const n of ns) {
        const cur = list.nodes.indexOf(n);
        if (cur >= 0) list.nodes.splice(cur, 1);
        const idx = list.nodes.indexOf(anchor);
        if (idx >= 0) list.nodes.splice(idx + 1, 0, n);
        anchor = n;
      }
      link(list);
    },
  };
  return node;
}

function parseMiniHtml(html: string): MiniNode | null {
  const trimmed = html.trim();
  if (!trimmed) return null;
  const km = /data-live="([^"]+)"/.exec(trimmed);
  if (!km) return null;
  const sm = /data-sort="([^"]*)"/.exec(trimmed);
  const unsaved = trimmed.includes("data-unsaved");
  const controls: MiniControl[] = [];
  if (trimmed.includes("<input-text")) controls.push(makeControl("input", "text"));
  if (trimmed.includes("<input-check")) controls.push(makeControl("input", "checkbox"));
  if (trimmed.includes("<textarea")) controls.push(makeControl("textarea"));
  if (trimmed.includes("<button")) controls.push(makeControl("button"));
  const statuses: MiniStatus[] = [];
  for (const m of trimmed.matchAll(/role="status" class="([^"]*)" data-txt="([^"]*)"/g)) {
    statuses.push({ className: m[1]!, textContent: m[2]! });
  }
  const ds: Record<string, string | undefined> = { live: km[1]! };
  if (sm) ds.sort = sm[1]!;
  return makeMiniNode(ds, controls, statuses, unsaved);
}

let liveAtClock = 1_000_000;

async function checkLiveRowsBoundaries(): Promise<void> {
  liveAtClock += 100_000;
  const baseAt = liveAtClock;

  const g = globalThis as Record<string, unknown>;
  const origDoc = g.document,
    origWin = g.window,
    origLoc = g.location,
    origFetch = g.fetch,
    origWS = g.WebSocket,
    origNav = g.navigator,
    origCSS = g.CSS,
    origST = g.setTimeout;

  const docListeners = new Map<string, ((e: unknown) => void)[]>();
  const removedDocEvents: string[] = [];
  const addedDocEvents: string[] = [];
  const wsSent: string[] = [];
  let wsCreated = 0;
  let wsClosed = 0;
  let reloadCount = 0;
  const scheduledTimers: { fn: () => void; ms: number }[] = [];
  const fetchCalls: { url: string; accept: string | null }[] = [];
  let fetchHandler: (url: string, init?: RequestInit) => Promise<Response> = async () =>
    new Response(JSON.stringify({ rows: {} }), { status: 200 });

  let activeWs: {
    onopen?: () => void;
    onmessage?: (e: { data: string }) => void;
    onclose?: (e?: unknown) => void;
    readyState: number;
    send(d: string): void;
    close(): void;
  } | null = null;

  const fakeDoc = {
    hidden: false,
    activeElement: null as unknown,
    addEventListener(t: string, fn: (e: unknown) => void) {
      addedDocEvents.push(t);
      docListeners.set(t, [...(docListeners.get(t) ?? []), fn]);
    },
    removeEventListener(t: string, fn: (e: unknown) => void) {
      removedDocEvents.push(t);
      docListeners.set(
        t,
        (docListeners.get(t) ?? []).filter((f) => f !== fn)
      );
    },
    createElement(tag: string) {
      check(tag === "template", `expected template element, got ${tag}`);
      let html = "";
      return {
        set innerHTML(v: string) {
          html = v;
        },
        get content() {
          return { firstElementChild: parseMiniHtml(html) };
        },
      };
    },
  };

  const releasers: { first?: () => void; abort?: () => void; json?: () => void } = {};
  const controllers: AbortController[] = [];
  try {
    g.CSS = { escape: (s: string) => s };
    g.setTimeout = ((fn: () => void, ms = 0) => {
      scheduledTimers.push({ fn, ms });
      return scheduledTimers.length;
    }) as unknown as typeof setTimeout;
    g.window = { ergaLive: { connection() {}, signedOut() {} } };
    g.location = {
      protocol: "https:",
      host: "example.com",
      search: "",
      reload() {
        reloadCount++;
      },
    };
    g.navigator = { onLine: true };
    g.document = fakeDoc;
    g.WebSocket = class MockWS {
      static OPEN = 1;
      readyState = 1;
      onopen?: () => void;
      onmessage?: (e: { data: string }) => void;
      onclose?: (e?: unknown) => void;
      constructor() {
        wsCreated++;
        activeWs = this;
      }
      send(d: string) {
        wsSent.push(d);
      }
      close() {
        wsClosed++;
        this.readyState = 3;
      }
    };
    g.fetch = async (url: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      fetchCalls.push({ url: String(url), accept: headers.Accept ?? null });
      if (fetchCalls.length > 40) throw new Error("live-rows ask loop runaway");
      return fetchHandler(String(url), init);
    };

    // --- 1. Multi-list registration, since = liveAt - 5000, multi-kind shows(), WS messages, reset, partial vs full abort ---
    const listDocs = makeMiniList({ liveKind: "doc", liveView: "documents", liveOrder: "desc", liveAt: String(baseAt) });
    const listPeople = makeMiniList({ liveKind: "user person", liveView: "people", liveOrder: "asc", liveAt: "" });
    const listNoKind = makeMiniList({ liveView: "empty" });
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const ac3 = new AbortController();
    controllers.push(ac1, ac2, ac3);

    const wiredDocs: string[] = [];
    const removedDocs: string[] = [];
    let docsChanged = 0;
    let peopleChanged = 0;

    liveList(
      listDocs as unknown as HTMLElement,
      {
        wire: (r) => wiredDocs.push((r as unknown as MiniNode).dataset.live!),
        removing: (r) => removedDocs.push((r as unknown as MiniNode).dataset.live!),
        changed: () => docsChanged++,
      },
      ac1.signal
    );
    liveList(listPeople as unknown as HTMLElement, { wire: () => {}, changed: () => peopleChanged++ }, ac2.signal);
    liveList(listNoKind as unknown as HTMLElement, { wire: () => {} }, ac3.signal);

    check(wsCreated === 1, "multiple liveList calls share one WebSocket");
    check(addedDocEvents.join(",") === "visibilitychange", "registers exact visibilitychange listener once");

    // Initial up sends since = baseAt - 5000 (kills liveAt - 5000 -> + 5000 and liveAt || 0 -> && 0)
    activeWs!.onopen!();
    const jsonSent1 = wsSent.filter((s) => s.startsWith("{"));
    check(jsonSent1[0] === JSON.stringify({ since: baseAt - 5000 }), `initial since must be baseAt-5000, got ${JSON.stringify(wsSent)}`);

    // Malformed JSON and empty {} do not throw or reload
    activeWs!.onmessage!({ data: "{bad-json" });
    activeWs!.onmessage!({ data: JSON.stringify({}) });
    check(reloadCount === 0, "empty/malformed WS messages do not trigger reload");

    // WS reset calls reload and returns without fetching
    fetchCalls.length = 0;
    activeWs!.onmessage!({ data: JSON.stringify({ reset: true, changed: [{ key: "doc:1", v: baseAt + 1 }] }) });
    check(reloadCount === 1 && fetchCalls.length === 0, "reset calls location.reload() and skips fetch");

    // WS changed filters non-finite/non-number versions and unknown kinds, advances since to max valid numeric v
    fetchHandler = async () => new Response(JSON.stringify({ rows: {} }), { status: 200 });
    activeWs!.onmessage!({
      data: JSON.stringify({
        changed: [
          { key: "doc:1", v: baseAt + 10 },
          { key: "doc:2", v: "999999999" },
          { key: "doc:3", v: Number.POSITIVE_INFINITY },
          { key: "doc:4", v: Number.NaN },
          { key: "other:9", v: baseAt + 25 },
          { key: ":bad", v: baseAt + 30 },
          { key: "nodelimiter", v: baseAt + 35 },
        ],
      }),
    });
    await Promise.resolve();
    await Promise.resolve();
    // Trigger real reconnect cycle via onclose -> scheduled reconnect timer -> fresh socket onopen -> up(ws) sends updated since!
    wsSent.length = 0;
    scheduledTimers.length = 0;
    const prevWs = activeWs!;
    prevWs.onclose?.({ code: 1006 });
    for (const t of scheduledTimers.splice(0)) t.fn();
    check(activeWs !== prevWs, "socket reconnects after close");
    activeWs!.onopen!();
    const jsonSent2 = wsSent.filter((s) => s.startsWith("{"));
    check(jsonSent2[0] === JSON.stringify({ since: baseAt + 35 }), `since advances only on finite numbers, got ${JSON.stringify(wsSent)}`);
    wsCreated = 1; // keep baseline counter clear for subsequent checks
    check(
      fetchCalls.length === 1 && fetchCalls[0]!.accept === "application/json",
      "WS changed fetches matching doc keys with Accept header"
    );
    const wsKeys = new URL(fetchCalls[0]!.url, "https://example.com").searchParams.get("keys");
    check(wsKeys === "doc:1,doc:2,doc:3,doc:4", `comma-joined matching keys only, got ${wsKeys}`);

    // Multi-kind ("user person") matches "person:p1", skips listDocs (mine.length===0), skips ":bad" and "nodelimiter"
    fetchCalls.length = 0;
    const pChanged = liveChanged("person:p1", "unknown:x", ":bad", "nodelimiter");
    check(pChanged instanceof Promise, "changed() returns Promise");
    await pChanged;
    check(
      fetchCalls.length === 1 && fetchCalls[0]!.url.includes("view=people") && fetchCalls[0]!.url.includes("person%3Ap1"),
      "person:p1 routes only to multi-kind people list"
    );

    // --- 2. Numeric vs string sorting (asc & desc), group children, in-place replace, status & focus preservation ---
    // Numeric desc: 10 vs 2 -> numeric order puts 10 BEFORE 2 (lexicographic would put "2" before "10"!)
    fetchHandler = async (url) => {
      const ks = new URL(url, "https://example.com").searchParams.get("keys")!.split(",");
      const rows: Record<string, { html: string; sort: number | string } | null> = {};
      for (const k of ks) {
        if (k === "doc:2") rows[k] = { html: '<li data-live="doc:2" data-sort="2"><input-text/><button/></li>', sort: 2 };
        if (k === "doc:10")
          rows[k] = {
            html: '<li data-live="doc:10" data-sort="10"><span role="status" class="ok" data-txt="Saved."/><span role="status" class="w" data-txt="Old"/></li>',
            sort: 10,
          };
        if (k === "doc:5") rows[k] = { html: '<li data-live="doc:5" data-sort="5"></li>', sort: 5 };
      }
      return new Response(JSON.stringify({ rows }), { status: 200 });
    };
    scheduledTimers.length = 0;
    await liveChanged("doc:2", "doc:10", "doc:5");
    check(!listDocs.hidden, "put() unhides list (el.hidden = false)");
    check(listDocs.nodes.map((n) => n.dataset.live).join(",") === "doc:10,doc:5,doc:2", "desc numeric sort places 10 > 5 > 2");
    check(scheduledTimers.length === 0, "clean put() schedules no retry timer");

    // Attach a non-data-live child node under doc:10 AND under doc:2 (group(row))!
    const childOf10 = makeMiniNode({ sub: "c10" });
    const childOf2 = makeMiniNode({ sub: "c2" });
    listDocs.nodes[0]!.after(childOf10);
    listDocs.nodes[listDocs.nodes.length - 1]!.after(childOf2);

    // Insert new lowest row doc:1 (sort=1) at the very end -> MUST land AFTER childOf2 (`group(others.at(-1)).at(-1)`)!
    fetchHandler = async () =>
      new Response(JSON.stringify({ rows: { "doc:1": { html: '<li data-live="doc:1" data-sort="1"></li>', sort: 1 } } }), { status: 200 });
    await liveChanged("doc:1");
    check(
      listDocs.nodes.map((n) => n.dataset.live ?? n.dataset.sub).join(",") === "doc:10,c10,doc:5,doc:2,c2,doc:1",
      "inserting at end places new row after last row's group children"
    );

    // Replace doc:10 keeping its sort (10), moving its child c10 along, and inheriting empty status[0] while preserving non-empty status[1]!
    fetchHandler = async () =>
      new Response(
        JSON.stringify({
          rows: {
            "doc:10": {
              html: '<li data-live="doc:10" data-sort="10"><span role="status" class="" data-txt=""/><span role="status" class="n" data-txt="Fresh"/></li>',
              sort: 10,
            },
          },
        }),
        { status: 200 }
      );
    await liveChanged("doc:10");
    const new10 = listDocs.nodes[0]!;
    check(
      new10.statuses[0]!.textContent === "Saved." && new10.statuses[0]!.className === "ok" && new10.statuses[1]!.textContent === "Fresh",
      "replaced row inherits empty status text+className and keeps non-empty status"
    );
    check(listDocs.nodes[1] === childOf10, "group child stays right after replaced row");

    // Equal-sort desc insert + move existing row to bottom via prev.after
    fetchHandler = async () =>
      new Response(JSON.stringify({ rows: { "doc:5b": { html: '<li data-live="doc:5b" data-sort="5"></li>', sort: 5 } } }), {
        status: 200,
      });
    await liveChanged("doc:5b");
    check(
      listDocs.nodes.map((n) => n.dataset.live ?? n.dataset.sub).join(",") === "doc:10,c10,doc:5b,doc:5,doc:2,c2,doc:1",
      "equal-sort desc insert places new row before existing equal row"
    );
    fetchHandler = async () =>
      new Response(JSON.stringify({ rows: { "doc:5b": { html: '<li data-live="doc:5b" data-sort="0"></li>', sort: 0 } } }), {
        status: 200,
      });
    await liveChanged("doc:5b");
    check(
      listDocs.nodes.map((n) => n.dataset.live ?? n.dataset.sub).join(",") === "doc:10,c10,doc:5,doc:2,c2,doc:1,doc:5b",
      "moving existing row to bottom places it after last row via prev.after"
    );
    fetchHandler = async () => new Response(JSON.stringify({ rows: { "doc:5b": null } }), { status: 200 });
    await liveChanged("doc:5b");

    // In-place replace of doc:5 (no children, nextElementSibling === doc:2) must NOT redundantly call insertBefore!
    const ibBefore = listDocs.insertBeforeCalls;
    fetchHandler = async () =>
      new Response(JSON.stringify({ rows: { "doc:5": { html: '<li data-live="doc:5" data-sort="5"></li>', sort: 5 } } }), { status: 200 });
    await liveChanged("doc:5");
    check(listDocs.insertBeforeCalls === ibBefore, "in-place replace with unchanged next and no children skips insertBefore");

    // --- 3. typing() guard, own refresh() override + focus restoration (at===0 and at===1), checkbox allowed, [data-unsaved] guard ---
    const row2 = listDocs.nodes.find((n) => n.dataset.live === "doc:2")!;
    const textInput = row2.controls[0]!; // index 0: input type="text"
    const btnCtrl = row2.controls[1]!; // index 1: button

    // Textarea focus defers changed(); unrelated external input focus does NOT defer
    const taRow = listDocs.nodes.find((n) => n.dataset.live === "doc:5")!;
    const taCtrl = makeControl("textarea");
    taRow.controls.push(taCtrl);
    fakeDoc.activeElement = taCtrl;
    scheduledTimers.length = 0;
    fetchHandler = async () =>
      new Response(JSON.stringify({ rows: { "doc:5": { html: '<li data-live="doc:5" data-sort="5"><textarea/></li>', sort: 5 } } }), {
        status: 200,
      });
    await liveChanged("doc:5");
    check(
      listDocs.nodes.find((n) => n.dataset.live === "doc:5") === taRow && scheduledTimers.length === 1,
      "textarea focus defers changed()"
    );
    fakeDoc.activeElement = makeControl("input", "text");
    await liveChanged("doc:5");
    check(listDocs.nodes.find((n) => n.dataset.live === "doc:5") !== taRow, "focus outside row does NOT defer replacement");
    fakeDoc.activeElement = null;

    // Focus in textInput: changed("doc:2") is DEFERRED (returns false -> re-queued & schedules 1000ms timer!)
    fakeDoc.activeElement = textInput;
    scheduledTimers.length = 0;
    fetchHandler = async () =>
      new Response(
        JSON.stringify({ rows: { "doc:2": { html: '<li data-live="doc:2" data-sort="2"><input-text/><button/></li>', sort: 2 } } }),
        {
          status: 200,
        }
      );
    await liveChanged("doc:2");
    check(listDocs.nodes.find((n) => n.dataset.live === "doc:2") === row2, "typing in text input defers changed() replacement");
    check(scheduledTimers.length === 1 && scheduledTimers[0]!.ms === 1000, "deferred put() schedules 1000ms retry");

    // refresh("doc:2") (own!) overrides typing() AND restores focus to index 0 with { preventScroll: true }!
    const pRef = liveRefresh("doc:2");
    check(pRef instanceof Promise, "refresh() returns Promise");
    await pRef;
    const row2New = listDocs.nodes.find((n) => n.dataset.live === "doc:2")!;
    check(row2New !== row2, "refresh() overrides typing guard for own key");
    check(
      row2New.controls[0]!.focused && (row2New.controls[0]!.focusOpts as { preventScroll?: boolean })?.preventScroll === true,
      "focus restored to index 0 control with preventScroll: true"
    );

    // Focus in non-typing control (button / checkbox) does NOT defer changed(), and restores focus to index 1!
    fakeDoc.activeElement = row2New.controls[1]!; // button at index 1
    await liveChanged("doc:2");
    const row2AfterBtn = listDocs.nodes.find((n) => n.dataset.live === "doc:2")!;
    check(row2AfterBtn !== row2New && row2AfterBtn.controls[1]!.focused, "non-typing focus allows replace and restores focus at index 1");
    check(btnCtrl !== row2AfterBtn.controls[1], "fresh control created");
    fakeDoc.activeElement = null;

    // [data-unsaved] on existing row (NOT on list!) defers even refresh()!
    row2AfterBtn.unsaved = true;
    scheduledTimers.length = 0;
    await liveRefresh("doc:2");
    check(
      listDocs.nodes.find((n) => n.dataset.live === "doc:2") === row2AfterBtn && scheduledTimers.length === 1,
      "row [data-unsaved] defers update"
    );
    row2AfterBtn.unsaved = false;

    // [data-unsaved] on list defers inserting new row (old === null -> falls back to el.closest("[data-unsaved]")!)
    listDocs.unsaved = true;
    fetchHandler = async () =>
      new Response(JSON.stringify({ rows: { "doc:99": { html: '<li data-live="doc:99" data-sort="99"></li>', sort: 99 } } }), {
        status: 200,
      });
    await liveChanged("doc:99");
    check(!listDocs.nodes.some((n) => n.dataset.live === "doc:99"), "list [data-unsaved] blocks new row insertion");
    listDocs.unsaved = false;

    // --- 4. Removal (existing vs missing), empty HTML row, string sort on asc list, missing dataset.sort ---
    removedDocs.length = 0;
    fetchHandler = async () =>
      new Response(JSON.stringify({ rows: { "doc:1": null, "doc:missing": null, "doc:empty": { html: "   ", sort: 0 } } }), {
        status: 200,
      });
    scheduledTimers.length = 0;
    await liveChanged("doc:1", "doc:missing", "doc:empty");
    check(removedDocs.join(",") === "doc:1", "removing() called only for existing removed row");
    check(!listDocs.nodes.some((n) => n.dataset.live === "doc:1"), "removed row deleted from DOM");
    check(scheduledTimers.length === 0, "null/empty rows return true (not re-queued)");

    // Asc string sort (alpha -> gamma -> beta between them -> equal beta2 before beta -> empty sort), plus sole-row replace skips append()
    fetchHandler = async () =>
      new Response(JSON.stringify({ rows: { "user:a": { html: '<li data-live="user:a" data-sort="alpha"></li>', sort: "alpha" } } }), {
        status: 200,
      });
    await liveChanged("user:a");
    const appBeforeSingle = listPeople.appendCalls;
    await liveChanged("user:a");
    check(listPeople.appendCalls === appBeforeSingle, "replacing sole row does not redundantly call append()");

    fetchHandler = async () =>
      new Response(
        JSON.stringify({
          rows: {
            "user:g": { html: '<li data-live="user:g" data-sort="gamma"></li>', sort: "gamma" },
            "user:b": { html: '<li data-live="user:b" data-sort="beta"></li>', sort: "beta" },
            "user:b2": { html: '<li data-live="user:b2" data-sort="beta"></li>', sort: "beta" },
            "user:n": { html: '<li data-live="user:n"></li>', sort: "" },
          },
        }),
        { status: 200 }
      );
    await liveChanged("user:g", "user:b", "user:b2", "user:n");
    check(
      listPeople.nodes.map((n) => n.dataset.live).join(",") === "user:n,user:a,user:b2,user:b,user:g",
      `asc string sort orders '' < alpha < beta(new) < beta(old) < gamma, got ${listPeople.nodes.map((n) => n.dataset.live).join(",")}`
    );
    fetchHandler = async () =>
      new Response(JSON.stringify({ rows: { "user:num": { html: '<li data-live="user:num" data-sort="5"></li>', sort: 5 } } }), {
        status: 200,
      });
    await liveChanged("user:num");
    check(
      listPeople.nodes.some((n) => n.dataset.live === "user:num"),
      "numeric sort compares cleanly against missing/string dataset.sort"
    );

    // --- 5. document.hidden deferral + visibilitychange resume; concurrent ask() (`running` + `again`); fetch/json error retry ---
    fakeDoc.hidden = true;
    fetchCalls.length = 0;
    await liveChanged("doc:5");
    check(fetchCalls.length === 0, "hidden tab defers fetch");
    fakeDoc.hidden = false;
    fetchHandler = async () => new Response(JSON.stringify({ rows: {} }), { status: 200 });
    for (const fn of docListeners.get("visibilitychange") ?? []) fn({});
    await Promise.resolve();
    await Promise.resolve();
    check(fetchCalls.length === 1, "visibilitychange triggers deferred fetch when shown");

    // Concurrent ask(): while fetch #1 is in-flight, calling liveChanged("doc:10") returns same promise and triggers fetch #2!
    let firstStarted!: () => void;
    const waitFirstStarted = new Promise<void>((r) => (firstStarted = r));
    let concCalls = 0;
    fetchHandler = async () => {
      concCalls++;
      if (concCalls === 1) {
        firstStarted();
        await new Promise<void>((r) => (releasers.first = r));
      }
      return new Response(JSON.stringify({ rows: {} }), { status: 200 });
    };
    const p1 = liveChanged("doc:5");
    await waitFirstStarted;
    const p2 = liveChanged("doc:10");
    check(p1 === p2, "concurrent ask() returns existing running promise");
    releasers.first?.();
    releasers.first = undefined;
    await p1;
    check(concCalls === 2, "concurrent ask() runs again for keys queued while in-flight");

    // Fetch network throw & invalid JSON re-queue keys and schedule 1000ms retry
    scheduledTimers.length = 0;
    fetchHandler = async () => {
      throw new Error("net-down");
    };
    await liveChanged("doc:5");
    check(scheduledTimers.length === 1 && scheduledTimers[0]!.ms === 1000, "network failure re-queues and schedules retry");

    // Abort mid-fetch skips r.json() completely
    const docsChangedBeforeAbort = docsChanged;
    let jsonCallsOnAborted = 0;
    let abortedFetchStarted!: () => void;
    const waitAbortedStart = new Promise<void>((r) => (abortedFetchStarted = r));
    fetchHandler = async () => {
      abortedFetchStarted();
      await new Promise<void>((r) => (releasers.abort = r));
      return {
        ok: true,
        json: async () => {
          jsonCallsOnAborted++;
          return { rows: { "doc:5": { html: '<li data-live="doc:5" data-sort="5"></li>', sort: 5 } } };
        },
      } as unknown as Response;
    };
    const pAbort1 = liveChanged("doc:5");
    await waitAbortedStart;
    ac1.abort();
    releasers.abort?.();
    releasers.abort = undefined;
    await pAbort1;
    check(wsClosed === 0, "aborting one of multiple lists keeps socket open");
    check(docsChanged === docsChangedBeforeAbort && jsonCallsOnAborted === 0, "aborted list ignores late fetch before calling json()");

    // Mid-json abort on listPeople (ac2)
    const peopleChangedBefore = peopleChanged;
    let jsonStarted!: () => void;
    const waitJsonStart = new Promise<void>((r) => (jsonStarted = r));
    fetchHandler = async () =>
      ({
        ok: true,
        json: async () => {
          jsonStarted();
          await new Promise<void>((r) => (releasers.json = r));
          return { rows: { "user:a": { html: '<li data-live="user:a" data-sort="alpha"></li>', sort: "alpha" } } };
        },
      }) as unknown as Response;
    const pAbort2 = liveChanged("user:a");
    await waitJsonStart;
    ac2.abort();
    releasers.json?.();
    releasers.json = undefined;
    await pAbort2;
    check(peopleChanged === peopleChangedBefore, "aborted list ignores late json response");

    // Final abort (ac3): closes socket and removes visibilitychange listener
    check(wsClosed === 0 && removedDocEvents.length === 0, "socket stays open while last list remains");
    ac3.abort();
    check(
      wsClosed === 1 && removedDocEvents.join(",") === "visibilitychange",
      "aborting last list closes socket and removes visibilitychange"
    );
  } finally {
    releasers.first?.();
    releasers.abort?.();
    releasers.json?.();
    for (const c of controllers) c.abort();
    g.document = origDoc;
    g.window = origWin;
    g.location = origLoc;
    g.fetch = origFetch;
    g.WebSocket = origWS;
    g.navigator = origNav;
    g.CSS = origCSS;
    g.setTimeout = origST;
  }
}
