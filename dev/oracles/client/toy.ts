// Pure executable toy models for Erga Client Live/Offline & Page-Runtime state machines:
//   1. client/live/release-state.ts (checkStep, reloadStep)
//   2. client/common/frame-swap.ts (step)
//   3. client/common/pass-refused.ts (step)
//   4. client/common/writer-phase.ts (writerStep, writerText, writerName)
//   5. client/agent/voice-state.ts (voiceStep, parseVoiceTrigger, joinSpeech, nextBackoff)
//   6. shared/browser/offline-state.ts (offlineStep)
//   7. shared/browser/unsaved.ts (unsavedStep)
//   8. shared/browser/save-mark.ts (step, markOf, failures)
//   9. shared/browser/alerts.ts (step, view, problems, progress, running, headline, said)
//  10. shared/browser/top-room.ts (seatOf, insetOf)
//  11. shared/browser/zoom.ts (zoomStep, layOf, zoomAim, wheelZoom, stepZoom, clampZoom, keepFor, zoomKey, zoomFactor)
//  12. page-runtime/room/pending.ts (pending lifecycle model)
// ZERO production runtime imports (`import type` only) and ZERO IO.

import type {
  QueuedPrompt,
  SpeechSlice,
  TriggerMatch,
  VoiceEffect,
  VoiceErrorCode,
  VoiceEvent,
  VoicePhase,
  VoiceState,
} from "../../../client/agent/voice-state.ts";
import type { Swap, SwapEffect, SwapEvent } from "../../../client/common/frame-swap.ts";
import type { Refused, RefusedEffect, RefusedEvent } from "../../../client/common/pass-refused.ts";
import type { WriterEffect, WriterEvent, WriterPhase } from "../../../client/common/writer-phase.ts";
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
import type { Inset, Seat } from "../../../shared/browser/top-room.ts";
import type { Unsaved, UnsavedEffect, UnsavedEvent } from "../../../shared/browser/unsaved.ts";
import type { Keep, Lay, Point, Zoom, ZoomAim, ZoomBy, ZoomEffect, ZoomEvent } from "../../../shared/browser/zoom.ts";

// --- 1. Release check & reload (client/live/release-state.ts) ---

export const TOY_MIN_GAP_MS = 3000;
const TOY_STRONG = new Set(["a request failed", "reconnected"]);
export const toyIsStrong = (why: string) => TOY_STRONG.has(why);
const toyStronger = (have: string | null, why: string) => (have == null || (toyIsStrong(why) && !toyIsStrong(have)) ? why : have);

export const TOY_CHECK_START: CheckState = { at: "idle", last: 0, failures: 0 };

function toyAsk(last: number, failures: number, why: string, now: number): { state: CheckState; effects: CheckEffect[] } {
  const wait = last + TOY_MIN_GAP_MS - now;
  if (wait > 0) return { state: { at: "waiting", why, last, failures }, effects: [{ do: "wait", ms: wait }] };
  return { state: { at: "checking", why, next: null, last: now, failures }, effects: [{ do: "run", why }] };
}

export function toyCheckStep(s: CheckState, e: CheckEvent): { state: CheckState; effects: CheckEffect[] } {
  if (s.at === "reloading") return { state: s, effects: [] };
  if (e.type === "reloading") return { state: { at: "reloading" }, effects: [] };
  if (e.type === "ask") {
    if (s.at === "checking") return { state: { ...s, next: toyStronger(s.next, e.why) }, effects: [] };
    const why = s.at === "waiting" ? toyStronger(s.why, e.why) : e.why;
    return toyAsk(s.last, s.failures, why, e.now);
  }
  if (e.type === "timer") return s.at === "waiting" ? toyAsk(s.last, s.failures, s.why, e.now) : { state: s, effects: [] };
  if (e.type === "done") {
    if (s.at !== "checking") return { state: s, effects: [] };
    return s.next == null ? { state: { at: "idle", last: s.last, failures: 0 }, effects: [] } : toyAsk(s.last, 0, s.next, e.now);
  }
  if (s.at !== "checking") return { state: s, effects: [] };
  return {
    state: { at: "waiting", why: toyStronger(s.next, s.why), last: s.last, failures: s.failures + 1 },
    effects: [{ do: "wait", ms: Math.min(15_000, 1000 * 2 ** s.failures) }],
  };
}

export function toyReloadStep(s: ReloadState, e: ReloadEvent): { state: ReloadState; effects: ReloadEffect[] } {
  if (e.type === "stale")
    return s === "current" ? { state: "delay", effects: [{ do: "wait", ms: Math.max(0, e.delay) }] } : { state: s, effects: [] };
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

// --- 2. Frame swap (client/common/frame-swap.ts) ---

export const TOY_SWAP_INITIAL: Swap = { at: "one", n: 0, tries: 0 };

export function toySwapStep(s: Swap, e: SwapEvent): { state: Swap; effects: SwapEffect[] } {
  if (e.type === "boot") return { state: { at: "booting", n: s.n + 1, tries: 0 }, effects: [] };
  if (e.type === "reload") {
    if (s.at === "loading" || s.at === "placing") return { state: { at: "loading", n: s.n + 1, tries: 0 }, effects: ["replace"] };
    if (e.deep || s.at === "booting" || s.at === "failed") return { state: { at: "booting", n: s.n + 1, tries: 0 }, effects: ["replace"] };
    return { state: { at: "loading", n: s.n + 1, tries: 0 }, effects: ["mount"] };
  }
  if (e.type === "up" && e.n === s.n) {
    if (s.at === "loading") return { state: { at: "placing", n: s.n, tries: 0 }, effects: ["wait"] };
    if (s.at === "booting") return { state: { at: "one", n: s.n, tries: 0 }, effects: ["show"] };
  }
  if (e.type === "placed" && (s.at === "loading" || s.at === "placing") && e.n === s.n)
    return { state: { at: "one", n: s.n, tries: 0 }, effects: ["show"] };
  if (e.type === "settled" && (s.at === "loading" || s.at === "placing" || s.at === "booting") && e.n === s.n)
    return { state: { at: "one", n: s.n, tries: 0 }, effects: ["show"] };
  if (e.type === "timeout" && s.at === "placing" && e.n === s.n) return { state: { at: "one", n: s.n, tries: 0 }, effects: ["show"] };
  if (e.type === "silent" && (s.at === "loading" || s.at === "booting") && e.n === s.n) return { state: s, effects: ["backoff"] };
  if (e.type === "retry" && e.n === s.n) {
    if (s.at === "loading")
      return s.tries < 2
        ? { state: { at: "loading", n: s.n, tries: s.tries + 1 }, effects: ["retry"] }
        : { state: { at: "one", n: s.n, tries: 0 }, effects: ["abort"] };
    if (s.at === "booting")
      return s.tries < 2
        ? { state: { at: "booting", n: s.n, tries: s.tries + 1 }, effects: ["retry"] }
        : { state: { at: "failed", n: s.n, tries: 0 }, effects: ["fail"] };
  }
  if (e.type === "again" && s.at === "failed") return { state: { at: "booting", n: s.n + 1, tries: 0 }, effects: ["retry"] };
  return { state: s, effects: [] };
}

// --- 3. Pass refused (client/common/pass-refused.ts) ---

export function toyRefusedStep(s: Refused, e: RefusedEvent): { state: Refused; effects: RefusedEffect[] } {
  if (e.type === "refused" && s === "ok") return e.again ? { state: "failed", effects: ["say"] } : { state: "asking", effects: ["ask"] };
  if (e.type === "fresh" && s === "asking") return { state: "ok", effects: ["load"] };
  if (e.type === "none" && s === "asking") return { state: "failed", effects: ["say"] };
  if (e.type === "retry" && s === "failed") return { state: "asking", effects: ["ask"] };
  return { state: s, effects: [] };
}

// --- 4. Writer phase (client/common/writer-phase.ts) ---

export function toyWriterStep(p: WriterPhase, e: WriterEvent): { phase: WriterPhase; effects: WriterEffect[] } {
  const n = p.at === "none" ? 0 : p.n;
  if (e.type === "change") return { phase: { at: "writing", by: e.by, n: n + 1 }, effects: [{ wait: "quiet", n: n + 1 }] };
  if (e.type === "quiet" && p.at === "writing" && e.n === p.n)
    return { phase: { at: "updated", n: p.n }, effects: [{ wait: "done", n: p.n }] };
  if (e.type === "done" && p.at === "updated" && e.n === p.n) return { phase: { at: "none" }, effects: [] };
  return { phase: p, effects: [] };
}

export const toyWriterText = (p: WriterPhase): string | null =>
  p.at === "writing" ? `${p.by} is writing…` : p.at === "updated" ? "Updated now" : null;

export function toyWriterName(author: string): string {
  const [person, via] = author.split(", via ");
  if (!via) return author;
  const m = /^a shared agent \((.*)\)$/.exec(via);
  const shared = m?.[1]?.replace(/\s*\([^()]*\)$/, "").trim();
  return shared && shared !== "no label" ? shared : `${person}’s agent`;
}

// --- 5. Voice state machine (client/agent/voice-state.ts) ---

const TOY_VOICE_ARMED = new Set<VoicePhase>(["starting", "listening", "transcribing", "restarting", "paused"]);
const TOY_VOICE_ACTIVE = new Set<VoicePhase>(["starting", "listening", "transcribing"]);
const TOY_TRIGGER_RE = /(?:^|[\s,.;:!?—–-])send[\s,-]+prompt(?:[.!?,;:\s]+|$)/i;

export const TOY_VOICE_CONSTS = {
  HEALTHY_MS: 2000,
  CLEAN_RESTART_MS: 350,
  START_TIMEOUT_MS: 4000,
  AUDIO_CAPTURE_INIT_RETRIES: 3,
  INTERIM_TRIGGER_MS: 700,
  SPEECH_IDLE_MS: 650,
};

export const toyIsArmed = (p: VoicePhase) => TOY_VOICE_ARMED.has(p);
export const toyNextBackoff = (retries: number) => Math.min(5000, 400 * 2 ** Math.max(0, retries - 1));

export function toyJoinSpeech(a: string, b: string): string {
  const l = a.trimEnd(),
    r = b.trimStart();
  if (!l) return r;
  if (!r) return l;
  return /^[,.;:!?)]/.test(r) ? l + r : `${l} ${r}`;
}

export function toyParseVoiceTrigger(text: string): TriggerMatch | null {
  const m = TOY_TRIGGER_RE.exec(text);
  if (!m) return null;
  const prompt = text
    .slice(0, m.index)
    .replace(/[\s,;—–-]+$/, "")
    .trim();
  const remainder = text.slice(m.index + m[0].length).trimStart();
  return { prompt, remainder };
}

export const toyInitialVoice = (supported: boolean): VoiceState => ({
  phase: supported ? "off" : "unsupported",
  committed: "",
  interim: "",
  queue: [],
  agentBusy: false,
  agentAsking: false,
  agentOff: null,
  readingFiles: 0,
  files: 0,
  retries: 0,
  lastStartedAt: null,
  hasStarted: false,
  lastError: null,
  consumedThrough: 0,
  speaking: false,
  error: null,
});

function toyVoiceEnqueue(s: VoiceState, prompt: string, effects: VoiceEffect[], makeId: () => string): VoiceState {
  if (!prompt.trim() && s.files === 0) {
    effects.push({ t: "hint", text: "Nothing to send yet — speak a message, then say “send prompt”.", sticky: false });
    return s;
  }
  if (s.agentOff) {
    effects.push({ t: "hint", text: s.agentOff, sticky: true });
    return { ...s, committed: prompt, interim: "" };
  }
  if (s.agentBusy || s.agentAsking || s.readingFiles > 0) {
    return { ...s, queue: [...s.queue, { id: makeId(), text: prompt } as QueuedPrompt] };
  }
  effects.push({ t: "dispatch-prompt", text: prompt });
  return { ...s, agentBusy: true };
}

export function toyVoiceStep(
  s: VoiceState,
  ev: VoiceEvent,
  now: number,
  makeId: () => string
): { state: VoiceState; effects: VoiceEffect[] } {
  const effects: VoiceEffect[] = [];
  const sync = (next: VoiceState) =>
    effects.push({ t: "set-input", value: toyJoinSpeech(next.committed, next.interim), draft: next.committed || null });

  switch (ev.t) {
    case "toggle": {
      if (s.phase === "unsupported") {
        effects.push({
          t: "hint",
          text: "Voice mode needs a browser with Web Speech recognition (Chrome, Edge, or Safari).",
          sticky: false,
        });
        return { state: s, effects };
      }
      if (toyIsArmed(s.phase)) {
        const next: VoiceState = {
          ...s,
          phase: "off",
          committed: toyJoinSpeech(s.committed, s.interim),
          interim: "",
          retries: 0,
          lastStartedAt: null,
          hasStarted: false,
          lastError: null,
          speaking: false,
        };
        effects.push(
          { t: "cancel-restart" },
          { t: "cancel-interim-trigger" },
          { t: "cancel-speech-idle" },
          { t: "cancel-start-timeout" },
          { t: "stop-rec" }
        );
        sync(next);
        return { state: next, effects };
      }
      effects.push({ t: "start-rec" });
      return { state: { ...s, phase: "starting", error: null, retries: 0, hasStarted: false, lastError: null, speaking: false }, effects };
    }
    case "rec-start": {
      if (!TOY_VOICE_ACTIVE.has(s.phase)) return { state: s, effects };
      effects.push({ t: "cancel-start-timeout" });
      const phase: VoicePhase = s.committed || s.interim ? "transcribing" : "listening";
      return {
        state: { ...s, phase, lastStartedAt: now, hasStarted: true, lastError: null, consumedThrough: 0, speaking: false, error: null },
        effects,
      };
    }
    case "sound-start":
      if (!TOY_VOICE_ACTIVE.has(s.phase)) return { state: s, effects };
      effects.push({ t: "cancel-speech-idle" });
      return { state: { ...s, speaking: true }, effects };
    case "sound-end":
      if (!TOY_VOICE_ACTIVE.has(s.phase)) return { state: s, effects };
      effects.push({ t: "cancel-speech-idle" });
      return { state: { ...s, speaking: false }, effects };
    case "speech-idle":
      return { state: s.speaking ? { ...s, speaking: false } : s, effects };
    case "rec-result": {
      if (!TOY_VOICE_ACTIVE.has(s.phase)) return { state: s, effects };
      let committed = s.committed,
        interim = "",
        consumedThrough = s.consumedThrough,
        heard = false;
      for (let i = Math.max(ev.resultIndex, s.consumedThrough); i < ev.slices.length; i++) {
        const sl: SpeechSlice | undefined = ev.slices[i];
        if (!sl) continue;
        if (sl.transcript.trim()) heard = true;
        if (sl.isFinal) {
          committed = toyJoinSpeech(committed, sl.transcript);
          consumedThrough = i + 1;
        } else interim = toyJoinSpeech(interim, sl.transcript);
      }
      if (heard) effects.push({ t: "schedule-speech-idle", ms: TOY_VOICE_CONSTS.SPEECH_IDLE_MS });
      let next: VoiceState = { ...s, committed, interim, consumedThrough, retries: 0, speaking: heard ? true : s.speaking };
      const fm = toyParseVoiceTrigger(next.committed);
      if (fm) {
        effects.push({ t: "cancel-interim-trigger" });
        next = toyVoiceEnqueue({ ...next, committed: fm.remainder, interim: "" }, fm.prompt, effects, makeId);
        next = { ...next, phase: next.committed ? "transcribing" : "listening" };
        sync(next);
        return { state: next, effects };
      }
      const comb = toyJoinSpeech(next.committed, next.interim);
      effects.push(
        next.interim && toyParseVoiceTrigger(comb)
          ? { t: "schedule-interim-trigger", ms: TOY_VOICE_CONSTS.INTERIM_TRIGGER_MS }
          : { t: "cancel-interim-trigger" }
      );
      next = { ...next, phase: comb ? "transcribing" : "listening" };
      sync(next);
      return { state: next, effects };
    }
    case "interim-trigger-due": {
      if (!TOY_VOICE_ACTIVE.has(s.phase)) return { state: s, effects };
      const match = toyParseVoiceTrigger(toyJoinSpeech(s.committed, s.interim));
      if (!match) return { state: s, effects };
      let next: VoiceState = { ...s, committed: match.remainder, interim: "", consumedThrough: s.consumedThrough + 100 };
      next = toyVoiceEnqueue(next, match.prompt, effects, makeId);
      next = { ...next, phase: next.committed ? "transcribing" : "listening" };
      sync(next);
      effects.push({ t: "flush-rec" });
      return { state: next, effects };
    }
    case "rec-error": {
      if (!toyIsArmed(s.phase) || s.phase === "paused") return { state: s, effects };
      const code = ev.code || "unknown";
      if (code === "no-speech") return { state: s, effects };
      const fail = (errCode: VoiceErrorCode, message: string) => {
        const next: VoiceState = {
          ...s,
          phase: "error",
          committed: toyJoinSpeech(s.committed, s.interim),
          interim: "",
          retries: 0,
          lastStartedAt: null,
          hasStarted: false,
          lastError: null,
          speaking: false,
          error: { code: errCode, message },
        };
        effects.push(
          { t: "cancel-restart" },
          { t: "cancel-interim-trigger" },
          { t: "cancel-speech-idle" },
          { t: "cancel-start-timeout" },
          { t: "stop-rec" },
          { t: "hint", text: message, sticky: true, error: true }
        );
        sync(next);
        return { state: next, effects };
      };
      if (code === "not-allowed")
        return fail("not-allowed", "Microphone access is blocked. Allow mic access in your browser's site settings, then try again.");
      if (code === "service-not-allowed" && !s.hasStarted)
        return fail(
          "service-not-allowed",
          "Speech recognition isn't available here. Check that Dictation is enabled in your device settings, then try again."
        );
      const healthy = s.lastStartedAt != null && now - s.lastStartedAt >= TOY_VOICE_CONSTS.HEALTHY_MS;
      const retries = healthy ? 1 : s.retries + 1;
      if (code === "audio-capture" && !s.hasStarted && retries > TOY_VOICE_CONSTS.AUDIO_CAPTURE_INIT_RETRIES)
        return fail("audio-capture", "Couldn't access a microphone. Check your mic connection, then try again.");
      if (code === "service-not-allowed" && retries >= 5)
        return fail(
          "service-not-allowed",
          "Speech recognition isn't available here. Check that Dictation is enabled in your device settings, then try again."
        );
      if (code === "network" && retries >= 5)
        return fail(
          "network-fatal",
          "Voice recognition could not reach the browser's speech service. Check your connection, then try again."
        );
      const next: VoiceState = {
        ...s,
        phase: "restarting",
        committed: toyJoinSpeech(s.committed, s.interim),
        interim: "",
        retries,
        lastStartedAt: null,
        lastError: code,
        speaking: false,
      };
      effects.push(
        { t: "cancel-interim-trigger" },
        { t: "cancel-speech-idle" },
        { t: "cancel-start-timeout" },
        { t: "stop-rec" },
        { t: "schedule-restart", ms: toyNextBackoff(retries) }
      );
      if (s.interim) sync(next);
      return { state: next, effects };
    }
    case "start-timeout": {
      if (s.phase !== "starting" || !s.hasStarted) return { state: s, effects };
      const retries = s.retries + 1;
      effects.push(
        { t: "cancel-interim-trigger" },
        { t: "cancel-speech-idle" },
        { t: "stop-rec" },
        { t: "schedule-restart", ms: toyNextBackoff(retries) }
      );
      return { state: { ...s, phase: "restarting", retries, lastStartedAt: null, lastError: "start-timeout", speaking: false }, effects };
    }
    case "rec-end": {
      if (!TOY_VOICE_ACTIVE.has(s.phase)) return { state: s, effects };
      const healthy = s.lastStartedAt != null && now - s.lastStartedAt >= TOY_VOICE_CONSTS.HEALTHY_MS;
      const retries = healthy ? 0 : s.retries + 1;
      const next: VoiceState = {
        ...s,
        phase: "restarting",
        committed: toyJoinSpeech(s.committed, s.interim),
        interim: "",
        retries,
        lastStartedAt: null,
        speaking: false,
      };
      effects.push(
        { t: "cancel-interim-trigger" },
        { t: "cancel-speech-idle" },
        { t: "cancel-start-timeout" },
        { t: "schedule-restart", ms: healthy ? TOY_VOICE_CONSTS.CLEAN_RESTART_MS : toyNextBackoff(retries) }
      );
      if (s.interim) sync(next);
      return { state: next, effects };
    }
    case "restart-due": {
      if (s.phase !== "restarting") return { state: s, effects };
      effects.push({ t: "start-rec" });
      if (s.hasStarted) effects.push({ t: "schedule-start-timeout", ms: TOY_VOICE_CONSTS.START_TIMEOUT_MS });
      return { state: { ...s, phase: "starting" }, effects };
    }
    case "visibility": {
      if (!toyIsArmed(s.phase)) return { state: s, effects };
      if (ev.hidden) {
        const next: VoiceState = {
          ...s,
          phase: "paused",
          committed: toyJoinSpeech(s.committed, s.interim),
          interim: "",
          lastStartedAt: null,
          speaking: false,
        };
        effects.push(
          { t: "cancel-restart" },
          { t: "cancel-interim-trigger" },
          { t: "cancel-speech-idle" },
          { t: "cancel-start-timeout" },
          { t: "stop-rec" }
        );
        if (s.interim) sync(next);
        return { state: next, effects };
      }
      if (s.phase === "paused") {
        effects.push({ t: "schedule-restart", ms: TOY_VOICE_CONSTS.CLEAN_RESTART_MS });
        return { state: { ...s, phase: "restarting", lastError: null }, effects };
      }
      return { state: s, effects };
    }
    case "input-edited": {
      effects.push({ t: "cancel-interim-trigger" });
      const phase: VoicePhase =
        s.phase === "listening" || s.phase === "transcribing" ? (ev.value.trim() ? "transcribing" : "listening") : s.phase;
      return { state: { ...s, committed: ev.value, interim: "", phase }, effects };
    }
    case "manual-send":
      effects.push({ t: "cancel-interim-trigger" });
      return { state: { ...s, committed: "", interim: "", phase: s.phase === "transcribing" ? "listening" : s.phase }, effects };
    case "agent-status": {
      let next: VoiceState = {
        ...s,
        agentBusy: ev.busy,
        agentAsking: ev.asking,
        agentOff: ev.off,
        readingFiles: ev.readingFiles,
        files: ev.files,
      };
      if (!next.agentBusy && !next.agentAsking && !next.agentOff && next.readingFiles === 0 && next.queue.length > 0) {
        const [head, ...rest] = next.queue;
        next = { ...next, queue: rest, agentBusy: true };
        effects.push({ t: "dispatch-prompt", text: head!.text });
      }
      return { state: next, effects };
    }
    case "queue-send-now": {
      const item = s.queue.find((q) => q.id === ev.id);
      if (!item) return { state: s, effects };
      effects.push({ t: "dispatch-prompt", text: item.text });
      return { state: { ...s, queue: s.queue.filter((q) => q.id !== ev.id), agentBusy: true }, effects };
    }
    case "queue-drop":
      return { state: { ...s, queue: s.queue.filter((q) => q.id !== ev.id) }, effects };
    case "conversation-reset":
      return { state: { ...s, queue: [] }, effects };
  }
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
      const shown = toyAlertShows(next.alerts[at]!);
      const numbers = !!was && JSON.stringify({ ...was, p: 0, detail: "" }) === JSON.stringify({ ...e.row, p: 0, detail: "" });
      return [next, !shown ? [] : numbers ? [{ t: "paint", key: e.key, row: e.row.id }] : [draw, ...news(next.alerts[at]!, old)]];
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
      return settle({ ...drop([e.key]), seen: s.seen.filter((k) => k !== e.key) }, [{ t: "fix", alerts: [old] }, draw]);
    }
    case "fix-all": {
      const all = s.alerts.filter((a) => a.fix);
      if (!all.length) return [s, []];
      const ks = all.map((a) => a.key);
      return settle({ ...drop(ks), seen: s.seen.filter((k) => !ks.includes(k)) }, [{ t: "fix", alerts: all }, draw]);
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

// --- 10. Top room (shared/browser/top-room.ts) ---

export const toySeatOf = (fills: boolean, insets: boolean): Seat => (insets ? "whole" : fills ? "below" : "under");

export function toyInsetOf(band: number, left: number, right: number, scale: number, full: boolean): Inset {
  const s = Number.isFinite(scale) && scale > 0 ? scale : 1;
  const px = (n: number) => (full || !Number.isFinite(n) || !(n > 0) ? 0 : Math.round((n / s) * 100) / 100);
  return { top: px(band), right: px(right), bottom: 0, left: px(left) };
}

// --- 11. Zoom (shared/browser/zoom.ts) ---

const TOY_STEPS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];
export const toyClampZoom = (z: number) => (Number.isFinite(z) ? Math.min(2, Math.max(0.5, z)) : 1);
export const toyStepZoom = (z: number, dir: 1 | -1) =>
  dir > 0 ? (TOY_STEPS.find((s) => s > z + 0.001) ?? 2) : ([...TOY_STEPS].reverse().find((s) => s < z - 0.001) ?? 0.5);
export const toyApplyZoom = (z: number, by: ZoomBy) => toyClampZoom("step" in by ? toyStepZoom(z, by.step) : z * by.by);
export const toyLayOf = (s: Zoom): Lay => {
  const lay = s.phase === "pinching" ? s.lay : s.level;
  return s.keep === "all" ? { w: 1, h: 1 } : s.keep === "width" ? { w: 1, h: lay } : { w: lay, h: lay };
};
function toyStill(keep: Keep, level: number, x: number, y: number, w: number, h: number): Zoom {
  const within = (v: number, size: number) => {
    const sz = Number.isFinite(size) && size > 0 ? size : 0;
    const val = Number.isFinite(v) ? v : 0;
    return level >= 1 ? Math.min(0, Math.max(sz * (1 - level), val)) : (sz * (1 - level)) / 2;
  };
  return { phase: "still", keep, level, x: keep === "none" ? 0 : within(x, w), y: keep === "all" ? within(y, h) : 0 };
}
export function toyZoomStep(s: Zoom, e: ZoomEvent): { state: Zoom; effects: ZoomEffect[] } {
  const none = { state: s, effects: [] as ZoomEffect[] };
  if (e.type === "zoom") {
    const level = toyApplyZoom(s.level, e.by),
      step = "step" in e.by;
    if (level === s.level && (!step || s.phase === "still")) return none;
    const w = Number.isFinite(e.w) ? e.w : 0,
      h = Number.isFinite(e.h) ? e.h : 0;
    const rawAt: Point = !step && e.at ? e.at : { x: w / 2, y: h / 2 };
    const at = { x: Number.isFinite(rawAt.x) ? rawAt.x : w / 2, y: Number.isFinite(rawAt.y) ? rawAt.y : h / 2 };
    const k = level / s.level;
    const x = at.x - (at.x - s.x) * k,
      y = at.y - (at.y - s.y) * k;
    if (step) return { state: toyStill(s.keep, level, x, y, w, h), effects: ["draw", "save", "say"] };
    return { state: { phase: "pinching", keep: s.keep, level, lay: toyLayOf(s).h, x, y, at }, effects: ["draw", "wait"] };
  }
  if (e.type === "to") {
    const level = toyClampZoom(e.level),
      k = level / s.level;
    if (level === s.level && s.phase === "still") return none;
    const w = Number.isFinite(e.w) ? e.w : 0,
      h = Number.isFinite(e.h) ? e.h : 0;
    return { state: toyStill(s.keep, level, w / 2 - (w / 2 - s.x) * k, h / 2 - (h / 2 - s.y) * k, w, h), effects: ["draw", "save"] };
  }
  if (e.type === "pan") {
    if (s.keep === "none" || s.phase !== "still") return none;
    const dx = Number.isFinite(e.dx) ? e.dx : 0,
      dy = Number.isFinite(e.dy) ? e.dy : 0;
    const next = toyStill(s.keep, s.level, s.x - dx, s.y - dy, e.w, e.h);
    return next.x === s.x && next.y === s.y ? none : { state: next, effects: ["draw"] };
  }
  if (e.type === "keep") {
    if (e.keep === s.keep) return none;
    const w = Number.isFinite(e.w) ? e.w : 0,
      h = Number.isFinite(e.h) ? e.h : 0;
    return { state: toyStill(e.keep, s.level, (w * (1 - s.level)) / 2, (h * (1 - s.level)) / 2, w, h), effects: ["draw"] };
  }
  if (e.type === "reset")
    return s.phase === "still" && s.level === 1 ? none : { state: toyStill(s.keep, 1, 0, 0, 0, 0), effects: ["draw", "save", "say"] };
  return s.phase === "pinching"
    ? { state: toyStill(s.keep, Math.abs(s.level - 1) < 0.04 ? 1 : s.level, s.x, s.y, e.w, e.h), effects: ["draw", "save"] }
    : none;
}
export function toyZoomAim(s: Zoom, next: Zoom, w: number, h: number): Omit<ZoomAim, "type"> | null {
  const was = toyLayOf(s),
    now = toyLayOf(next);
  if ((was.w === now.w && was.h === now.h) || s.keep === "all" || next.keep === "all") return null;
  const at = s.phase === "pinching" ? s.at : { x: w / 2, y: h / 2 };
  return { x: (at.x - s.x) / s.level, y: (at.y - s.y) / s.level, to: at.y / next.level, w: w / now.w, top: s.phase !== "pinching" };
}

// --- 12. Pending uploads lifecycle model (page-runtime/room/pending.ts) ---

export interface ToyPendingState {
  readonly own: Set<string>;
  readonly others: Set<string>;
  readonly pictures: Set<string>;
  readonly landed: Set<string>;
  readonly stopped: boolean;
  readonly activeRaf: boolean;
  readonly revokedCount: number;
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
