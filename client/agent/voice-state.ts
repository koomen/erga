// Voice Mode for the agent panel (client/agent/voice.ts runs it): one state, one pure step function (`voiceStep`),
// and the spoken `"send prompt"` trigger parser (`parseVoiceTrigger`). No DOM or browser globals here, so every
// transition, backoff curve, queue rule and punctuation quirk tests directly in bun:test.
//
// Two engines. "google": the server relays the mic to Google's gemini-transcribe-live-1 (agents/person/voice.ts) and
// Erga ends the turn: the meter (`hear`) says loud and quiet; at TURN_FINAL_MS of quiet the activity ends at Google,
// its final text comes and the check (Gemini Decision 2, else Gemini Flash-Lite) is asked whether the person is done; at the pause (the
// voice_pause_seconds setting) the turn is sent if it said "done"; a later "done" sends then; "more" keeps listening.
// A check that fails or never answers sends nothing: a note says to say "send". "command": the text ends in "send", said to send
// it: it goes at once, without the word. "send prompt" always sends. "browser": the browser's Web Speech, where only
// "send prompt" sends; Voice Mode falls back to it when the server has no Google key or Google refuses (`g-off`).
//
// Phases:
//   unsupported   browser lacks SpeechRecognition / webkitSpeechRecognition (never a silent no: click shows a hint)
//   off           disabled; mic closed
//   starting      armed; waiting for SpeechRecognition.onstart (and permission prompt if first time)
//   listening     armed; mic open and waiting for speech
//   transcribing  armed; live speech (committed and/or interim) is in the compose box
//   restarting    armed; browser ended the session (silence cutoff or transient error), restart timer scheduled
//   paused        armed; tab is hidden (document.hidden), resumes automatically when visible again
//   error         terminal mic failure (not-allowed, unavailable speech service, mic missing on init, or repeated network errors); tap retries

export type VoicePhase = "unsupported" | "off" | "starting" | "listening" | "transcribing" | "restarting" | "paused" | "error";

export type VoiceEngine = "google" | "browser";
export type Verdict = "done" | "more" | "command";
/** The turn's timers: final text at Google, the pause, the hint after "more", the check's time limit. */
export type TurnTimer = "final" | "send" | "nudge" | "fallback";

export type VoiceErrorCode = "not-allowed" | "service-not-allowed" | "audio-capture" | "network-fatal";

export interface SpeechSlice {
  readonly transcript: string;
  readonly isFinal: boolean;
}

export interface QueuedPrompt {
  readonly id: string;
  readonly text: string;
}

export interface VoiceState {
  readonly phase: VoicePhase;
  /** Finalized speech and any manual edits currently in #agent-input. */
  readonly committed: string;
  /** Live, unstable speech hypothesis appended after `committed`. */
  readonly interim: string;
  /** Prompts ended with "send prompt" while the agent was busy, asking for approval, or reading attachments. */
  readonly queue: readonly QueuedPrompt[];
  readonly agentBusy: boolean;
  readonly agentAsking: boolean;
  readonly agentOff: string | null;
  readonly readingFiles: number;
  readonly files: number;
  /** Consecutive rapid restarts or transient errors, for exponential backoff. */
  readonly retries: number;
  /** Timestamp (ms) when the current recognition session started, to tell healthy uptime from rapid cutoffs. */
  readonly lastStartedAt: number | null;
  /** True once a recognition session has opened in this armed cycle, proving a working mic exists. */
  readonly hasStarted: boolean;
  /** Most recent transient error code while restarting, for concise UI status copy. */
  readonly lastError: string | null;
  /** Highest SpeechRecognitionResult index already consumed in this recognition session. */
  readonly consumedThrough: number;
  /** True while the recognizer is actively picking up the user's voice (soundstart/speechstart or incoming words). */
  readonly speaking: boolean;
  readonly error: { readonly code: VoiceErrorCode; readonly message: string } | null;
  readonly engine: VoiceEngine;
  /** The pause before a turn is sent (voice_pause_seconds, from the server as the socket opens). */
  readonly pauseMs: number;
  /** An activity is open at Google: the person is speaking, or was less than TURN_FINAL_MS ago. */
  readonly talking: boolean;
  /** The pause has passed since the person last spoke. */
  readonly silent: boolean;
  /** The check of this turn's text: asked (number `seq`), or its answer. */
  readonly check: { readonly seq: number; readonly verdict: Verdict | "asked" | "failed" } | null;
  readonly checks: number;
  /** The note to say "send" showed: a text that ends in "send" now goes at once, without the check. */
  readonly saySend: boolean;
}

export type VoiceEvent =
  | { readonly t: "toggle" }
  | { readonly t: "rec-start" }
  | { readonly t: "sound-start" }
  | { readonly t: "sound-end" }
  | { readonly t: "speech-idle" }
  | { readonly t: "rec-result"; readonly resultIndex: number; readonly slices: readonly SpeechSlice[] }
  | { readonly t: "rec-end" }
  | { readonly t: "rec-error"; readonly code: string }
  | { readonly t: "restart-due" }
  | { readonly t: "start-timeout" }
  | { readonly t: "interim-trigger-due" }
  | { readonly t: "input-edited"; readonly value: string }
  | { readonly t: "manual-send" }
  | {
      readonly t: "agent-status";
      readonly busy: boolean;
      readonly asking: boolean;
      readonly off: string | null;
      readonly readingFiles: number;
      readonly files: number;
    }
  | { readonly t: "queue-send-now"; readonly id: string }
  | { readonly t: "queue-drop"; readonly id: string }
  | { readonly t: "conversation-reset" }
  | { readonly t: "visibility"; readonly hidden: boolean }
  | { readonly t: "g-answered" }
  /** Google's text that couldn't be speech, which the server dropped (agents/person/voice.ts): its interim goes too. */
  | { readonly t: "g-dropped" }
  | { readonly t: "g-ready"; readonly pauseMs: number }
  | { readonly t: "g-off"; readonly reason: string; readonly error: boolean }
  | { readonly t: "loud" }
  | { readonly t: "quiet" }
  | { readonly t: "g-text"; readonly text: string; readonly final: boolean }
  | { readonly t: "turn-due"; readonly timer: TurnTimer }
  | { readonly t: "verdict"; readonly seq: number; readonly verdict: Verdict }
  | { readonly t: "check-failed"; readonly seq: number };

export type VoiceEffect =
  | { readonly t: "start-rec" }
  | { readonly t: "stop-rec" }
  | { readonly t: "flush-rec" }
  | { readonly t: "schedule-restart"; readonly ms: number }
  | { readonly t: "cancel-restart" }
  | { readonly t: "schedule-start-timeout"; readonly ms: number }
  | { readonly t: "cancel-start-timeout" }
  | { readonly t: "schedule-interim-trigger"; readonly ms: number }
  | { readonly t: "cancel-interim-trigger" }
  | { readonly t: "schedule-speech-idle"; readonly ms: number }
  | { readonly t: "cancel-speech-idle" }
  | { readonly t: "set-input"; readonly value: string; readonly draft: string | null }
  | { readonly t: "dispatch-prompt"; readonly text: string }
  | { readonly t: "hint"; readonly text: string; readonly sticky: boolean; readonly error?: boolean }
  | { readonly t: "activity"; readonly on: boolean }
  | { readonly t: "ask-check"; readonly seq: number; readonly text: string }
  | { readonly t: "schedule-turn"; readonly timer: TurnTimer; readonly ms: number }
  | { readonly t: "cancel-turn" };

const ARMED = new Set<VoicePhase>(["starting", "listening", "transcribing", "restarting", "paused"]);
const ACTIVE = new Set<VoicePhase>(["starting", "listening", "transcribing"]);

/** Matches "send prompt" with case-insensitive spelling, recognizer punctuation, and word boundaries. */
const TRIGGER_RE = /(?:^|[\s,.;:!?—–-])send[\s,-]+prompt(?:[.!?,;:\s]+|$)/i;

/** A recognition session that lasted at least this long resets the restart backoff. */
export const HEALTHY_MS = 2000;
/** Delay before a clean restart or tab foreground resume so iOS AVAudioSession finishes tearing down. */
export const CLEAN_RESTART_MS = 350;
/** Watchdog timeout for silent WebKit zombie starts once permission has already succeeded (hasStarted). */
export const START_TIMEOUT_MS = 4000;
/** How long Google's engine waits for Google to answer before it uses the browser's recognizer. */
export const READY_TIMEOUT_MS = 5000;
/** Number of initial audio-capture retries before concluding no microphone is available on first start. */
export const AUDIO_CAPTURE_INIT_RETRIES = 3;
/** Stability window before firing a trigger phrase that sits only in trailing interim speech. */
export const INTERIM_TRIGGER_MS = 700;
/** Decay window after incoming speech results before settling the speaking animation back to calm. */
export const SPEECH_IDLE_MS = 650;
/** Quiet before the activity ends at Google and its final text is asked for (or the pause, if sooner). */
export const TURN_FINAL_MS = 600;
/** Quiet after which a check that never answered gets the note to say "send" (nothing goes without its "done"). */
export const FALLBACK_MS = 4000;
/** After "more" and the pause, this much more quiet before the hint to say "send". */
export const NUDGE_MS = 3000;

/** The loudness meter: the room's noise floor, and whether the mic hears speech now. */
export interface Meter {
  readonly floor: number;
  readonly loud: boolean;
  /** Frames in a row that disagree with `loud`. */
  readonly run: number;
}
export const QUIET_METER: Meter = { floor: 0.003, loud: false, run: 0 };

/** The voice band's filter: four high-passes at 400 Hz, one after another (each one's last input and output). */
export type Band = readonly number[];
export const NO_BAND: Band = [0, 0, 0, 0, 0, 0, 0, 0];
/** A first-order high-pass at 400 Hz, at 16 kHz: RC / (RC + dt). */
const HIGH_PASS = 1 / (1 + (2 * Math.PI * 400) / 16000);

/**
 * One frame's loudness in the voice band (RMS, 0..1): above 400 Hz, where a voice's harmonics are, and not a hum (mains
 * at 50 to 120 Hz, a hundredth of it left even when the browser's gain raises it), a thud or a fan. Trap: plain RMS
 * let any sound open an activity, and Google's transcriber made text of what it heard: Pete's phantom turns
 * (2026-12-12).
 */
export function voiceBand(samples: Float32Array, band: Band): [number, Band] {
  const b = [...band];
  let sum = 0;
  for (let x of samples) {
    for (let k = 0; k < b.length; k += 2) {
      const y = HIGH_PASS * (b[k + 1] + x - b[k]);
      b[k] = x;
      b[k + 1] = x = y;
    }
    sum += x * x;
  }
  return [Math.sqrt(sum / samples.length), b];
}

/**
 * One frame's loudness (voiceBand's RMS): three frames in a row over 3× the floor (and over 0.01) are loud, 0.19 s, so
 * a click or a knock never is; two under it, quiet. The floor follows a quieter frame at once and a louder one slowly: a
 * hum becomes the floor in a second or two, and the valleys between a person's words keep it low while they talk.
 */
export function hear(m: Meter, rms: number): Meter {
  const over = rms > Math.max(0.01, m.floor * 3);
  const floor = Math.max(0.001, rms < m.floor ? (m.floor + rms) / 2 : m.floor + (rms - m.floor) * 0.01);
  if (over == m.loud) return { floor, loud: m.loud, run: 0 };
  return m.run + 1 >= (over ? 3 : 2) ? { floor, loud: over, run: 0 } : { floor, loud: m.loud, run: m.run + 1 };
}

/** What the page hears of a mic: the voice band's filter and the meter, carried from frame to frame. */
export interface Ear {
  readonly band: Band;
  readonly meter: Meter;
}
export const QUIET_EAR: Ear = { band: NO_BAND, meter: QUIET_METER };
/** One more frame of the mic. */
export function listen(ear: Ear, samples: Float32Array): Ear {
  const [rms, band] = voiceBand(samples, ear.band);
  return { band, meter: hear(ear.meter, rms) };
}

/** The text before a last spoken "send" (or "send prompt"), or null when the text doesn't end in one. */
export function endsInSend(text: string): string | null {
  const m = /(?:^|[\s,.;:!?—–-])send(?:[\s,-]+prompt)?[\s.!?,;:]*$/i.exec(text);
  if (!m) return null;
  return text
    .slice(0, m.index)
    .replace(/[\s,;—–-]+$/, "")
    .trim();
}

export const isArmed = (phase: VoicePhase): boolean => ARMED.has(phase);

/** Joins two speech segments without double spaces or spaces before punctuation. */
/**
 * Google's final text without what it carries from before its activity: the previous sentence's period, or its
 * words again (". Testing 1 2 3." after "Testing 1 2 3"). The activity's last interim marks where its own words
 * start: from the last place, at a word's start, where the final's letters and digits run on as the interim's do.
 */
export function ownPart(final: string, interim: string): string {
  const key = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const want = key(interim);
  if (want.length >= 4) {
    const starts = [...final.matchAll(/[\p{L}\p{N}]+/gu)]
      .flatMap((m) => [...m[0].matchAll(/\p{L}+|\p{N}+/gu)].map((p) => m.index! + p.index!))
      .reverse();
    const at = starts.find(
      (i) => key(final.slice(i)).startsWith(want) || (want.startsWith(key(final.slice(i))) && key(final.slice(i)).length >= 4)
    );
    if (at != null) return final.slice(at);
  }
  return final.replace(/^[\s,.;:!?)]+/, "");
}

/** A final after the text so far: a sentence that goes on in lowercase loses the period Google put at the pause. */
const joinFinal = (before: string, final: string) =>
  joinSpeech(/^\p{Ll}/u.test(final.trimStart()) ? before.replace(/\.\s*$/, "") : before, final);

export function joinSpeech(a: string, b: string): string {
  const left = a.trimEnd();
  const right = b.trimStart();
  if (!left) return right;
  if (!right) return left;
  if (/^[,.;:!?)]/.test(right)) return left + right;
  return `${left} ${right}`;
}

export interface TriggerMatch {
  readonly prompt: string;
  readonly remainder: string;
}

/** Extracts the prompt before the first `"send prompt"` phrase and any trailing carry-over speech after it. */
export function parseVoiceTrigger(text: string): TriggerMatch | null {
  const m = TRIGGER_RE.exec(text);
  if (!m) return null;
  const prompt = text
    .slice(0, m.index)
    .replace(/[\s,;—–-]+$/, "")
    .trim();
  const remainder = text.slice(m.index + m[0].length).trimStart();
  return { prompt, remainder };
}

/** Exponential backoff for rapid restarts or transient errors: 400 ms, 800 ms, 1.6 s, 3.2 s, capped at 5 s. */
export const nextBackoff = (retries: number): number => Math.min(5000, 400 * 2 ** Math.max(0, retries - 1));

export const initialVoiceState = (supported: boolean, engine: VoiceEngine = "browser"): VoiceState => ({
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
  engine,
  pauseMs: 1000,
  talking: false,
  silent: false,
  check: null,
  checks: 0,
  saySend: false,
});

/** No turn in progress (the socket closed, voice off, the box edited, a turn sent). */
const NO_TURN = { talking: false, silent: false, check: null } as const;

let seq = 0;
const defaultId = () => `v${++seq}`;

function enqueueOrDispatch(s: VoiceState, prompt: string, effects: VoiceEffect[], makeId: () => string): VoiceState {
  if (!prompt.trim() && s.files == 0) {
    effects.push({
      t: "hint",
      text: "Nothing to send yet — speak a message, then say “send prompt”.",
      sticky: false,
    });
    return s;
  }
  if (s.agentOff) {
    effects.push({ t: "hint", text: s.agentOff, sticky: true });
    return { ...s, committed: prompt, interim: "" };
  }
  if (s.agentBusy || s.agentAsking || s.readingFiles > 0) {
    return { ...s, queue: [...s.queue, { id: makeId(), text: prompt }] };
  }
  effects.push({ t: "dispatch-prompt", text: prompt });
  return { ...s, agentBusy: true };
}

export function voiceStep(
  s: VoiceState,
  ev: VoiceEvent,
  now: number,
  makeId: () => string = defaultId
): { state: VoiceState; effects: VoiceEffect[] } {
  const effects: VoiceEffect[] = [];
  const syncInput = (next: VoiceState) => {
    const value = joinSpeech(next.committed, next.interim);
    effects.push({ t: "set-input", value, draft: next.committed || null });
  };
  /** Google's turn stops: its timers go (the browser engine has none). */
  const endTurn = () => {
    if (s.engine == "google") effects.push({ t: "cancel-turn" });
  };
  const askCheck = (next: VoiceState, text: string): VoiceState => {
    const seq = next.checks + 1;
    effects.push({ t: "ask-check", seq, text });
    return { ...next, check: { seq, verdict: "asked" }, checks: seq };
  };
  const sendTurn = (next: VoiceState, text: string): VoiceState => {
    effects.push({ t: "cancel-turn" });
    let out = enqueueOrDispatch({ ...next, ...NO_TURN, committed: "", interim: "", saySend: false }, text, effects, makeId);
    out = { ...out, phase: out.committed ? "transcribing" : "listening" };
    syncInput(out);
    return out;
  };
  /** The check failed, or never answered: nothing goes by itself (Pete, 2026-12-11); "send" sends it. */
  const saySend = () => void effects.push({ t: "hint", text: "Say “send” to send.", sticky: false });
  /** A check that fails: the note at the pause, or now if the pause has come. */
  const failCheck = (next: VoiceState, seq: number): VoiceState => {
    if (next.silent) saySend();
    return { ...next, check: { seq, verdict: "failed" }, saySend: next.saySend || next.silent };
  };

  switch (ev.t) {
    case "toggle": {
      if (s.phase == "unsupported") {
        effects.push({
          t: "hint",
          text: "Voice Mode needs a browser with Web Speech recognition (Chrome, Edge, or Safari).",
          sticky: false,
        });
        return { state: s, effects };
      }
      if (isArmed(s.phase)) {
        const merged = joinSpeech(s.committed, s.interim);
        const next: VoiceState = {
          ...s,
          phase: "off",
          committed: merged,
          interim: "",
          retries: 0,
          lastStartedAt: null,
          hasStarted: false,
          lastError: null,
          speaking: false,
          ...NO_TURN,
          saySend: false,
        };
        endTurn();
        effects.push(
          { t: "cancel-restart" },
          { t: "cancel-interim-trigger" },
          { t: "cancel-speech-idle" },
          { t: "cancel-start-timeout" },
          { t: "stop-rec" }
        );
        syncInput(next);
        return { state: next, effects };
      }
      const next: VoiceState = { ...s, phase: "starting", error: null, retries: 0, hasStarted: false, lastError: null, speaking: false };
      effects.push({ t: "start-rec" });
      if (s.engine == "google") effects.push({ t: "schedule-start-timeout", ms: READY_TIMEOUT_MS });
      return { state: next, effects };
    }

    case "rec-start": {
      if (!ACTIVE.has(s.phase)) return { state: s, effects };
      effects.push({ t: "cancel-start-timeout" });
      const phase: VoicePhase = s.committed || s.interim ? "transcribing" : "listening";
      return {
        state: { ...s, phase, lastStartedAt: now, hasStarted: true, lastError: null, consumedThrough: 0, speaking: false, error: null },
        effects,
      };
    }

    case "sound-start": {
      if (!ACTIVE.has(s.phase)) return { state: s, effects };
      effects.push({ t: "cancel-speech-idle" });
      return { state: { ...s, speaking: true }, effects };
    }

    case "sound-end": {
      if (!ACTIVE.has(s.phase)) return { state: s, effects };
      effects.push({ t: "cancel-speech-idle" });
      return { state: { ...s, speaking: false }, effects };
    }

    case "speech-idle":
      return { state: s.speaking ? { ...s, speaking: false } : s, effects };

    case "rec-result": {
      if (!ACTIVE.has(s.phase)) return { state: s, effects };
      let committed = s.committed;
      let interim = "";
      let consumedThrough = s.consumedThrough;
      let heardSpeech = false;
      const start = Math.max(ev.resultIndex, s.consumedThrough);

      for (let i = start; i < ev.slices.length; i++) {
        const slice = ev.slices[i];
        if (!slice) continue;
        if (slice.transcript.trim()) heardSpeech = true;
        if (slice.isFinal) {
          committed = joinSpeech(committed, slice.transcript);
          consumedThrough = i + 1;
        } else {
          interim = joinSpeech(interim, slice.transcript);
        }
      }

      if (heardSpeech) effects.push({ t: "schedule-speech-idle", ms: SPEECH_IDLE_MS });
      let next: VoiceState = { ...s, committed, interim, consumedThrough, retries: 0, speaking: heardSpeech ? true : s.speaking };

      // 1. Immediate dispatch on finalized trigger.
      const finalMatch = parseVoiceTrigger(next.committed);
      if (finalMatch) {
        effects.push({ t: "cancel-interim-trigger" });
        next = { ...next, committed: finalMatch.remainder, interim: "" };
        next = enqueueOrDispatch(next, finalMatch.prompt, effects, makeId);
        next = { ...next, phase: next.committed ? "transcribing" : "listening" };
        syncInput(next);
        return { state: next, effects };
      }

      // 2. Debounced dispatch when trigger sits only in trailing interim speech.
      const combined = joinSpeech(next.committed, next.interim);
      if (next.interim && parseVoiceTrigger(combined)) effects.push({ t: "schedule-interim-trigger", ms: INTERIM_TRIGGER_MS });
      else effects.push({ t: "cancel-interim-trigger" });

      next = { ...next, phase: combined ? "transcribing" : "listening" };
      syncInput(next);
      return { state: next, effects };
    }

    case "interim-trigger-due": {
      if (!ACTIVE.has(s.phase)) return { state: s, effects };
      const combined = joinSpeech(s.committed, s.interim);
      const match = parseVoiceTrigger(combined);
      if (!match) return { state: s, effects };
      let next: VoiceState = {
        ...s,
        committed: match.remainder,
        interim: "",
        // Guard past any pending in-flight results from this utterance while the recognizer flushes.
        consumedThrough: s.consumedThrough + 100,
      };
      next = enqueueOrDispatch(next, match.prompt, effects, makeId);
      next = { ...next, phase: next.committed ? "transcribing" : "listening" };
      syncInput(next);
      effects.push({ t: "flush-rec" });
      return { state: next, effects };
    }

    case "rec-error": {
      if (!isArmed(s.phase) || s.phase == "paused") return { state: s, effects };
      const code = ev.code || "unknown";
      // Normal silence cutoff: let rec-end handle the clean restart without bumping retry backoff.
      if (code == "no-speech") return { state: s, effects };

      const fail = (errCode: VoiceErrorCode, message: string) => {
        const merged = joinSpeech(s.committed, s.interim);
        const next: VoiceState = {
          ...s,
          phase: "error",
          committed: merged,
          interim: "",
          retries: 0,
          lastStartedAt: null,
          hasStarted: false,
          lastError: null,
          speaking: false,
          error: { code: errCode, message },
          ...NO_TURN,
        };
        endTurn();
        effects.push(
          { t: "cancel-restart" },
          { t: "cancel-interim-trigger" },
          { t: "cancel-speech-idle" },
          { t: "cancel-start-timeout" },
          { t: "stop-rec" },
          { t: "hint", text: message, sticky: true, error: true }
        );
        syncInput(next);
        return { state: next, effects };
      };

      if (code == "not-allowed") {
        return fail("not-allowed", "Microphone access is blocked. Allow mic access in your browser's site settings, then try again.");
      }
      if (code == "service-not-allowed" && !s.hasStarted) {
        return fail(
          "service-not-allowed",
          "Speech recognition isn't available here. Check that Dictation is enabled in your device settings, then try again."
        );
      }

      const healthy = s.lastStartedAt != null && now - s.lastStartedAt >= HEALTHY_MS;
      const retries = healthy ? 1 : s.retries + 1;

      if (code == "audio-capture" && !s.hasStarted && retries > AUDIO_CAPTURE_INIT_RETRIES) {
        return fail("audio-capture", "Couldn't access a microphone. Check your mic connection, then try again.");
      }
      if (code == "service-not-allowed" && retries >= 5) {
        return fail(
          "service-not-allowed",
          "Speech recognition isn't available here. Check that Dictation is enabled in your device settings, then try again."
        );
      }
      if (code == "network" && retries >= 5) {
        return fail("network-fatal", "Voice Mode could not reach the browser's speech service. Check your connection, then try again.");
      }

      // Transient contention (including post-start iOS audio-capture, aborted, start-failed, and bounded network/service hiccups):
      // stay armed, abort the errored recognizer so trailing onend cannot double-count or wipe backoff, and schedule retry.
      const merged = joinSpeech(s.committed, s.interim);
      const next: VoiceState = {
        ...s,
        phase: "restarting",
        committed: merged,
        interim: "",
        retries,
        lastStartedAt: null,
        lastError: code,
        speaking: false,
        ...NO_TURN,
      };
      endTurn();
      effects.push(
        { t: "cancel-interim-trigger" },
        { t: "cancel-speech-idle" },
        { t: "cancel-start-timeout" },
        { t: "stop-rec" },
        { t: "schedule-restart", ms: nextBackoff(retries) }
      );
      if (s.interim) syncInput(next);
      return { state: next, effects };
    }

    case "start-timeout": {
      if (s.engine == "google" && s.phase == "starting" && !s.hasStarted)
        return voiceStep(s, { t: "g-off", reason: "Google didn't answer in 5 s", error: true }, now, makeId);
      if (s.phase != "starting" || !s.hasStarted) return { state: s, effects };
      const retries = s.retries + 1;
      const next: VoiceState = {
        ...s,
        phase: "restarting",
        retries,
        lastStartedAt: null,
        lastError: "start-timeout",
        speaking: false,
        ...NO_TURN,
      };
      endTurn();
      effects.push(
        { t: "cancel-interim-trigger" },
        { t: "cancel-speech-idle" },
        { t: "stop-rec" },
        { t: "schedule-restart", ms: nextBackoff(retries) }
      );
      return { state: next, effects };
    }

    case "rec-end": {
      if (!ACTIVE.has(s.phase)) return { state: s, effects };
      const healthy = s.lastStartedAt != null && now - s.lastStartedAt >= HEALTHY_MS;
      const retries = healthy ? 0 : s.retries + 1;
      const ms = healthy ? CLEAN_RESTART_MS : nextBackoff(retries);
      const merged = joinSpeech(s.committed, s.interim);
      const next: VoiceState = {
        ...s,
        phase: "restarting",
        committed: merged,
        interim: "",
        retries,
        lastStartedAt: null,
        speaking: false,
        ...NO_TURN,
      };
      endTurn();
      effects.push(
        { t: "cancel-interim-trigger" },
        { t: "cancel-speech-idle" },
        { t: "cancel-start-timeout" },
        { t: "schedule-restart", ms }
      );
      if (s.interim) syncInput(next);
      return { state: next, effects };
    }

    case "restart-due": {
      if (s.phase != "restarting") return { state: s, effects };
      effects.push({ t: "start-rec" });
      if (s.hasStarted) effects.push({ t: "schedule-start-timeout", ms: START_TIMEOUT_MS });
      return { state: { ...s, phase: "starting" }, effects };
    }

    case "visibility": {
      if (!isArmed(s.phase)) return { state: s, effects };
      if (ev.hidden) {
        const merged = joinSpeech(s.committed, s.interim);
        const next: VoiceState = {
          ...s,
          phase: "paused",
          committed: merged,
          interim: "",
          lastStartedAt: null,
          speaking: false,
          ...NO_TURN,
        };
        endTurn();
        effects.push(
          { t: "cancel-restart" },
          { t: "cancel-interim-trigger" },
          { t: "cancel-speech-idle" },
          { t: "cancel-start-timeout" },
          { t: "stop-rec" }
        );
        if (s.interim) syncInput(next);
        return { state: next, effects };
      }
      if (s.phase == "paused") {
        // Give iOS Safari a short settle window to reclaim AVAudioSession when foregrounding the tab.
        effects.push({ t: "schedule-restart", ms: CLEAN_RESTART_MS });
        return { state: { ...s, phase: "restarting", lastError: null }, effects };
      }
      return { state: s, effects };
    }

    case "input-edited": {
      effects.push({ t: "cancel-interim-trigger" });
      const phase: VoicePhase =
        s.phase == "listening" || s.phase == "transcribing" ? (ev.value.trim() ? "transcribing" : "listening") : s.phase;
      endTurn();
      return { state: { ...s, committed: ev.value, interim: "", phase, silent: false, check: null }, effects };
    }

    case "manual-send": {
      effects.push({ t: "cancel-interim-trigger" });
      endTurn();
      const next: VoiceState = {
        ...s,
        committed: "",
        interim: "",
        phase: s.phase == "transcribing" ? "listening" : s.phase,
        silent: false,
        check: null,
        saySend: false,
      };
      return { state: next, effects };
    }

    case "agent-status": {
      let next: VoiceState = {
        ...s,
        agentBusy: ev.busy,
        agentAsking: ev.asking,
        agentOff: ev.off,
        readingFiles: ev.readingFiles,
        files: ev.files,
      };
      if (!next.agentBusy && !next.agentAsking && !next.agentOff && next.readingFiles == 0 && next.queue.length > 0) {
        const [head, ...rest] = next.queue;
        next = { ...next, queue: rest, agentBusy: true };
        effects.push({ t: "dispatch-prompt", text: head.text });
      }
      return { state: next, effects };
    }

    case "queue-send-now": {
      const item = s.queue.find((q) => q.id == ev.id);
      if (!item) return { state: s, effects };
      const rest = s.queue.filter((q) => q.id != ev.id);
      effects.push({ t: "dispatch-prompt", text: item.text });
      return { state: { ...s, queue: rest, agentBusy: true }, effects };
    }

    case "queue-drop":
      return { state: { ...s, queue: s.queue.filter((q) => q.id != ev.id) }, effects };

    case "conversation-reset":
      return { state: { ...s, queue: [] }, effects };

    case "g-answered":
      // Google is ready; the mic's permission prompt may take longer than the limit.
      effects.push({ t: "cancel-start-timeout" });
      return { state: s, effects };

    case "g-ready": {
      const r = voiceStep(s, { t: "rec-start" }, now, makeId);
      return { state: ACTIVE.has(s.phase) ? { ...r.state, pauseMs: ev.pauseMs } : r.state, effects: r.effects };
    }

    case "g-off": {
      if (!isArmed(s.phase) || s.engine != "google") return { state: s, effects };
      // No Google key is a server's choice: no hint (the Agents and models page says it). Google's refusal says why.
      const why = ev.reason.trim().replace(/[.!?]+$/, "");
      effects.push({ t: "cancel-turn" });
      if (ev.error)
        effects.push({
          t: "hint",
          text: `Voice Mode uses the browser's speech recognition: ${why}. Say “send prompt” to send.`,
          sticky: true,
          error: true,
        });
      effects.push({ t: "start-rec" });
      return { state: { ...s, ...NO_TURN, engine: "browser", phase: "starting" }, effects };
    }

    case "loud": {
      if (!ACTIVE.has(s.phase) || s.engine != "google") return { state: s, effects };
      // Talking again: the turn's timers go, and an answer to an old question means nothing.
      effects.push({ t: "cancel-turn" });
      if (!s.talking) effects.push({ t: "activity", on: true });
      return { state: { ...s, ...NO_TURN, talking: true, speaking: true }, effects };
    }

    case "quiet": {
      if (!ACTIVE.has(s.phase) || !s.talking) return { state: s, effects };
      effects.push(
        { t: "schedule-turn", timer: "final", ms: Math.min(TURN_FINAL_MS, s.pauseMs) },
        { t: "schedule-turn", timer: "send", ms: s.pauseMs },
        { t: "schedule-turn", timer: "fallback", ms: FALLBACK_MS }
      );
      return { state: { ...s, speaking: false }, effects };
    }

    case "g-text": {
      if (!ACTIVE.has(s.phase)) return { state: s, effects };
      let next: VoiceState = ev.final
        ? { ...s, committed: joinFinal(s.committed, ownPart(ev.text, s.interim)), interim: "" }
        : { ...s, interim: ev.text };
      const match = ev.final ? parseVoiceTrigger(next.committed) : null;
      if (match) {
        // "send prompt" sends as it always has, with no check; an open activity keeps its timers.
        next = enqueueOrDispatch({ ...next, committed: match.remainder, check: null, silent: false }, match.prompt, effects, makeId);
      } else if (ev.final && next.saySend && endsInSend(next.committed) != null) {
        next = sendTurn(next, endsInSend(next.committed)!);
      } else if (ev.final && !next.talking && next.committed.trim()) {
        next = askCheck(next, next.committed);
      }
      next = { ...next, phase: joinSpeech(next.committed, next.interim) ? "transcribing" : "listening" };
      syncInput(next);
      return { state: next, effects };
    }

    case "g-dropped": {
      if (!ACTIVE.has(s.phase)) return { state: s, effects };
      // A check asked with the dropped words is stale: its answer counts for nothing. After the pause, what remains
      // is asked again; before it, the pause asks.
      let next: VoiceState = { ...s, interim: "", phase: joinSpeech(s.committed, "") ? "transcribing" : "listening" };
      if (s.interim.trim()) next = { ...next, check: null };
      if (s.interim.trim() && s.silent && !s.talking && s.committed.trim()) next = askCheck(next, s.committed);
      syncInput(next);
      return { state: next, effects };
    }

    case "turn-due": {
      if (!ACTIVE.has(s.phase) || s.engine != "google") return { state: s, effects };
      const text = joinSpeech(s.committed, s.interim);
      switch (ev.timer) {
        case "final":
          if (!s.talking) return { state: s, effects };
          effects.push({ t: "activity", on: false });
          return { state: { ...s, talking: false }, effects };
        case "send": {
          if (s.talking) return { state: s, effects };
          const next: VoiceState = { ...s, silent: true };
          if (!text.trim()) return { state: next, effects };
          if (!s.check) return { state: askCheck(next, text), effects };
          // Only "done" sends at the pause: a late answer is waited for, a failed one waits for the fallback.
          if (s.check.verdict == "done") return { state: sendTurn(next, text), effects };
          if (s.check.verdict == "failed") {
            saySend();
            return { state: { ...next, saySend: true }, effects };
          }
          if (s.check.verdict == "more") effects.push({ t: "schedule-turn", timer: "nudge", ms: NUDGE_MS });
          return { state: next, effects };
        }
        case "nudge":
          effects.push({ t: "hint", text: "Say “send” when you're done.", sticky: false });
          return { state: s, effects };
        case "fallback":
          if (s.talking || !text.trim() || s.check?.verdict != "asked") return { state: s, effects };
          saySend();
          return { state: { ...s, saySend: true }, effects };
      }
      return { state: s, effects };
    }

    case "verdict": {
      if (!ACTIVE.has(s.phase) || s.talking || s.check?.seq != ev.seq || s.check.verdict != "asked") return { state: s, effects };
      const text = joinSpeech(s.committed, s.interim);
      const rest = ev.verdict == "command" ? endsInSend(text) : null;
      if (rest != null) return { state: sendTurn(s, rest), effects };
      // "command" for a text that doesn't end in "send" is only "done".
      const verdict: Verdict = ev.verdict == "command" ? "done" : ev.verdict;
      const next: VoiceState = { ...s, check: { seq: ev.seq, verdict } };
      if (s.silent && verdict == "done") return { state: sendTurn(next, text), effects };
      if (s.silent && verdict == "more") effects.push({ t: "schedule-turn", timer: "nudge", ms: NUDGE_MS });
      return { state: next, effects };
    }

    case "check-failed":
      if (s.check?.seq != ev.seq || s.check.verdict != "asked") return { state: s, effects };
      return { state: failCheck(s, ev.seq), effects };
  }
}
