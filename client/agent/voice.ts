// Voice Mode for the agent panel (client/agent/person-agent.ts): thin browser IO owner around `voiceStep`
// (client/agent/voice-state.ts). Mounts the five-bar waveform toggle button (#agent-voice) between #agent-field and
// #agent-send, and a compact queue strip above #agent-form. First it tries Google (engine "google"): the mic at 16 kHz,
// a loudness meter (`hear`) for loud and quiet, and a socket to the server (/api/agent/voice, agents/person/voice.ts),
// which holds the key and talks to Google; the audio goes only while an activity is open, with the 0.3 s before it.
// When the server says "off", the browser's Web Speech API (SpeechRecognition / webkitSpeechRecognition), where saying
// "send prompt" dispatches. Either way speech streams live into #agent-input, and Voice Mode stays armed until the
// user turns it off.

import {
  hear,
  initialVoiceState,
  isArmed,
  QUIET_METER,
  voiceStep,
  type SpeechSlice,
  type TurnTimer,
  type VoiceEffect,
  type VoiceEvent,
  type VoiceState,
} from "./voice-state";

interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  lang: string;
  onstart: (() => void) | null;
  onsoundstart: (() => void) | null;
  onsoundend: (() => void) | null;
  onspeechstart: (() => void) | null;
  onspeechend: (() => void) | null;
  onresult: ((e: SpeechRecognitionResultEventLike) => void) | null;
  onerror: ((e: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort?(): void;
}

interface SpeechRecognitionResultEventLike {
  readonly resultIndex: number;
  readonly results: {
    readonly length: number;
    [index: number]: { readonly isFinal: boolean; readonly 0?: { readonly transcript?: string } };
  };
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

const speechCtor = (): SpeechRecognitionCtor | null => {
  const w = window as unknown as { SpeechRecognition?: SpeechRecognitionCtor; webkitSpeechRecognition?: SpeechRecognitionCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
};

export interface VoiceOptions {
  pane: HTMLElement;
  form: HTMLElement;
  field: HTMLElement;
  input: HTMLTextAreaElement;
  sendBtn: HTMLButtonElement;
  fab: HTMLElement;
  /** Sends a prompt through the panel's existing ask() pipeline. */
  send(text: string): void;
  /** Called whenever speech updates #agent-input, with the committed draft for localStorage. */
  onInput(draft: string | null): void;
  /** Shows an inline hint in #agent-hint. */
  hint(text: string, sticky?: boolean, error?: boolean): void;
  /** Clears a voice-owned sticky error hint when the user toggles or edits. */
  clearVoiceHint(): void;
  /** The agent's last message, for the check of whether the person is done. */
  lastReply(): string;
}

/** Frames of the mic at 16 kHz (64 ms each), and how many before speech go with it (0.3 s). */
const FRAME = 1024;
const PREROLL = 5;

/** A frame of the mic as 16-bit PCM, in base64. */
function pcm64(samples: Float32Array): string {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) out[i] = Math.max(-1, Math.min(1, samples[i])) * 0x7fff;
  const bytes = new Uint8Array(out.buffer);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

const errorCode = (err: unknown) => {
  const name = err instanceof Error ? err.name : "";
  return name == "NotAllowedError"
    ? "not-allowed"
    : name == "SecurityError"
      ? "service-not-allowed"
      : name == "NotFoundError"
        ? "audio-capture"
        : "";
};

export interface VoiceControl {
  /** True while Voice Mode is armed (listening, transcribing, restarting, starting, or paused while tab hidden). */
  readonly armed: boolean;
  /** True while this module is writing to #agent-input programmatically. */
  readonly writing: boolean;
  /** Syncs current agent busy/asking/off/attachment state into the state machine and refreshes voice chrome. */
  sync(status: { placeholder: string; busy: boolean; asking: boolean; off: string | null; readingFiles: number; files: number }): void;
  /** Notifies the state machine that the user edited #agent-input manually. */
  inputEdited(value: string): void;
  /** Notifies the state machine that the user submitted #agent-input manually (stays armed). */
  manualSend(): void;
  /** Clears queued voice prompts when starting a new conversation. */
  resetConversation(): void;
}

const WAVE_ICON = `<svg class="voice-wave" viewBox="0 0 24 24" aria-hidden="true"><path class="bar b1" d="M4 10.5v3"/><path class="bar b2" d="M8 7v10"/><path class="bar b3" d="M12 4v16"/><path class="bar b4" d="M16 7v10"/><path class="bar b5" d="M20 10.5v3"/></svg>`;
const WAVE_ERR_ICON = `<svg class="voice-wave" viewBox="0 0 24 24" aria-hidden="true"><path class="bar b1" d="M4 10.5v3"/><path class="bar b2" d="M8 7v10"/><path class="bar b3" d="M12 4v16"/><path class="bar b4" d="M16 7v10"/><path class="bar b5" d="M20 10.5v3"/><path d="M3.5 3.5 20.5 20.5"/></svg>`;

export function mountVoice(o: VoiceOptions): VoiceControl {
  const { pane, form, field, input, sendBtn, fab } = o;

  const queueEl = document.createElement("div");
  queueEl.className = "agent-voice-queue";
  queueEl.hidden = true;
  const queueText = document.createElement("span");
  queueText.className = "queue-text";
  const queueActs = document.createElement("span");
  queueActs.className = "queue-acts";
  const queueNow = Object.assign(document.createElement("button"), { type: "button", textContent: "Send now" });
  const queueDrop = Object.assign(document.createElement("button"), { type: "button", textContent: "×", title: "Remove queued prompt" });
  queueDrop.setAttribute("aria-label", "Remove queued prompt");
  queueActs.append(queueNow, queueDrop);
  queueEl.append(queueText, queueActs);
  form.before(queueEl);

  const btn = Object.assign(document.createElement("button"), {
    type: "button",
    id: "agent-voice",
    className: "icon-btn agent-voice",
  });
  btn.innerHTML = WAVE_ICON;
  sendBtn.before(btn);

  // Lower-left sub-icon on the collapsed agent FAB: blue circle with the animated waveform while Voice Mode stays on.
  const fabVoice = document.createElement("span");
  fabVoice.className = "agent-fab-voice";
  fabVoice.setAttribute("aria-hidden", "true");
  fabVoice.innerHTML = WAVE_ICON;
  pane.append(fabVoice);

  let state: VoiceState = initialVoiceState(!!speechCtor() || !!navigator.mediaDevices?.getUserMedia, "google");
  let rec: SpeechRecognitionLike | null = null;
  let restartTimer = 0;
  let startTimeoutTimer = 0;
  let interimTimer = 0;
  let speechIdleTimer = 0;
  let writing = false;
  let iconError = false;
  // Google's engine: the mic, its meter, the frames before speech, the socket (ready once Google's setup is done).
  let mic: { stream: MediaStream; ctx: AudioContext; proc: ScriptProcessorNode } | null = null;
  let meter = QUIET_METER;
  let preroll: string[] = [];
  let ws: WebSocket | null = null;
  let wsReady = false;
  let gen = 0;
  const turnTimers: Partial<Record<TurnTimer, number>> = {};

  const up = (m: object) => {
    if (ws?.readyState == WebSocket.OPEN) ws.send(JSON.stringify(m));
  };

  function frame(samples: Float32Array) {
    let sum = 0;
    for (const x of samples) sum += x * x;
    const was = meter.loud;
    meter = hear(meter, Math.sqrt(sum / samples.length));
    const audio = pcm64(samples);
    if (wsReady && meter.loud != was) dispatch({ t: meter.loud ? "loud" : "quiet" });
    if (wsReady && state.talking) up({ audio });
    else preroll = [...preroll, audio].slice(-PREROLL);
  }

  async function openMic() {
    if (mic) return;
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    try {
      const ctx = new AudioContext({ sampleRate: 16000 });
      const proc = ctx.createScriptProcessor(FRAME, 1, 1);
      proc.onaudioprocess = (e) => frame(e.inputBuffer.getChannelData(0));
      ctx.createMediaStreamSource(stream).connect(proc);
      proc.connect(ctx.destination);
      mic = { stream, ctx, proc };
    } catch (err) {
      for (const t of stream.getTracks()) t.stop();
      throw err;
    }
  }

  function closeMic() {
    if (!mic) return;
    mic.proc.disconnect();
    for (const t of mic.stream.getTracks()) t.stop();
    void mic.ctx.close();
    mic = null;
    meter = QUIET_METER;
    preroll = [];
  }

  function closeSocket() {
    const old = ws;
    ws = null;
    wsReady = false;
    if (old) {
      old.onmessage = old.onclose = null;
      old.close();
    }
  }

  /** Google's engine: the socket first (no mic, and no permission prompt, while the server has no Google key), then the mic once Google is ready. */
  function startGoogle() {
    const mine = ++gen;
    closeSocket();
    const url = new URL("/api/agent/voice", location.href);
    url.protocol = url.protocol == "https:" ? "wss:" : "ws:";
    const s = new WebSocket(url);
    ws = s;
    const off = (reason: string, error: boolean) => {
      closeSocket();
      closeMic();
      dispatch({ t: "g-off", reason, error });
    };
    s.onmessage = async (e) => {
      let m: {
        ready?: boolean;
        pause?: number;
        off?: string;
        error?: unknown;
        text?: string;
        final?: boolean;
        seq?: number;
        verdict?: "done" | "more" | "command";
      };
      try {
        m = JSON.parse(String(e.data));
      } catch {
        return;
      }
      if (m.ready) {
        dispatch({ t: "g-answered" });
        try {
          await openMic();
        } catch (err) {
          if (mine != gen) return;
          const code = errorCode(err);
          closeSocket();
          // A browser that can't record at 16 kHz uses its own recognizer.
          if (code) dispatch({ t: "rec-error", code });
          else off(`this browser can't record for Google (${err instanceof Error ? err.message : String(err)})`, true);
          return;
        }
        if (mine != gen) return;
        wsReady = true;
        dispatch({ t: "g-ready", pauseMs: Math.round((m.pause ?? 1) * 1000) });
      } else if (typeof m.off == "string") off(m.off, !!m.error);
      else if (typeof m.text == "string") dispatch({ t: "g-text", text: m.text, final: !!m.final });
      else if (typeof m.seq == "number")
        dispatch(m.verdict ? { t: "verdict", seq: m.seq, verdict: m.verdict } : { t: "check-failed", seq: m.seq });
      else if (typeof m.error == "string") o.hint(m.error, true, true);
    };
    s.onclose = () => {
      if (ws != s) return;
      // The first socket closed before Google was ready: the server can't reach it here; the browser's recognizer.
      if (!state.hasStarted) return off("the voice connection closed before Google was ready", true);
      ws = null;
      wsReady = false;
      dispatch({ t: "rec-end" });
    };
  }

  function stopRec() {
    gen++;
    closeSocket();
    if (!rec) return;
    const old = rec;
    rec = null;
    old.onstart = old.onsoundstart = old.onsoundend = old.onspeechstart = old.onspeechend = old.onresult = old.onerror = old.onend = null;
    try {
      // abort() releases iOS AVAudioSession immediately instead of waiting for server finalization.
      if (old.abort) old.abort();
      else old.stop();
    } catch {
      /* already stopped */
    }
  }

  function startRec() {
    if (state.engine == "google") return startGoogle();
    stopRec();
    closeSocket();
    const Ctor = speechCtor();
    if (!Ctor) {
      dispatch({ t: "rec-error", code: "service-not-allowed" });
      return;
    }
    try {
      const r = new Ctor();
      r.continuous = true;
      r.interimResults = true;
      r.maxAlternatives = 1;
      r.lang = navigator.language || "en-US";
      r.onstart = () => dispatch({ t: "rec-start" });
      r.onsoundstart = r.onspeechstart = () => dispatch({ t: "sound-start" });
      r.onsoundend = r.onspeechend = () => dispatch({ t: "sound-end" });
      r.onresult = (e) => {
        const slices: SpeechSlice[] = [];
        for (let i = 0; i < e.results.length; i++) {
          slices[i] = { transcript: e.results[i][0]?.transcript ?? "", isFinal: !!e.results[i].isFinal };
        }
        dispatch({ t: "rec-result", resultIndex: e.resultIndex, slices });
      };
      r.onerror = (e) => dispatch({ t: "rec-error", code: e.error ?? "unknown" });
      r.onend = () => {
        if (rec == r) rec = null;
        dispatch({ t: "rec-end" });
      };
      rec = r;
      r.start();
    } catch (err) {
      if (rec) {
        rec.onstart =
          rec.onsoundstart =
          rec.onsoundend =
          rec.onspeechstart =
          rec.onspeechend =
          rec.onresult =
          rec.onerror =
          rec.onend =
            null;
        rec = null;
      }
      const name = err instanceof Error ? err.name : "";
      const code =
        name == "NotAllowedError"
          ? "not-allowed"
          : name == "SecurityError"
            ? "service-not-allowed"
            : name == "NotFoundError"
              ? "audio-capture"
              : "start-failed";
      dispatch({ t: "rec-error", code });
    }
  }

  function runEffects(effects: VoiceEffect[]) {
    for (const fx of effects) {
      switch (fx.t) {
        case "start-rec":
          startRec();
          break;
        case "stop-rec":
          stopRec();
          closeMic();
          break;
        case "activity":
          up(fx.on ? { start: true } : { end: true });
          if (fx.on) for (const audio of preroll) up({ audio });
          preroll = [];
          break;
        case "ask-check":
          up({ check: { seq: fx.seq, text: fx.text, last: o.lastReply() } });
          break;
        case "schedule-turn":
          clearTimeout(turnTimers[fx.timer]);
          turnTimers[fx.timer] = window.setTimeout(() => dispatch({ t: "turn-due", timer: fx.timer }), fx.ms);
          break;
        case "cancel-turn":
          for (const t of Object.values(turnTimers)) clearTimeout(t);
          break;
        case "flush-rec":
          if (rec) {
            try {
              rec.stop();
            } catch {
              /* already stopping */
            }
          }
          break;
        case "schedule-restart":
          clearTimeout(restartTimer);
          restartTimer = window.setTimeout(() => dispatch({ t: "restart-due" }), fx.ms);
          break;
        case "cancel-restart":
          clearTimeout(restartTimer);
          break;
        case "schedule-start-timeout":
          clearTimeout(startTimeoutTimer);
          startTimeoutTimer = window.setTimeout(() => dispatch({ t: "start-timeout" }), fx.ms);
          break;
        case "cancel-start-timeout":
          clearTimeout(startTimeoutTimer);
          break;
        case "schedule-interim-trigger":
          clearTimeout(interimTimer);
          interimTimer = window.setTimeout(() => dispatch({ t: "interim-trigger-due" }), fx.ms);
          break;
        case "cancel-interim-trigger":
          clearTimeout(interimTimer);
          break;
        case "schedule-speech-idle":
          clearTimeout(speechIdleTimer);
          speechIdleTimer = window.setTimeout(() => dispatch({ t: "speech-idle" }), fx.ms);
          break;
        case "cancel-speech-idle":
          clearTimeout(speechIdleTimer);
          break;
        case "set-input":
          writing = true;
          input.value = fx.value;
          o.onInput(fx.draft);
          writing = false;
          break;
        case "dispatch-prompt":
          o.send(fx.text);
          break;
        case "hint":
          o.hint(fx.text, fx.sticky, fx.error);
          break;
      }
    }
  }

  let idlePlaceholder = input.placeholder;
  let lastRender = "";
  function render() {
    const armed = isArmed(state.phase);
    const busy = state.agentBusy || state.agentAsking;
    const speaking = armed && state.speaking;
    const isErr = state.phase == "error";
    const head = state.queue[0];
    const renderKey = `${idlePlaceholder}|${state.phase}|${busy}|${speaking}|${state.agentOff ?? ""}|${state.agentAsking}|${state.agentBusy}|${state.lastError ?? ""}|${state.retries >= 2}|${state.readingFiles > 0}|${state.queue.length}|${head?.text ?? ""}`;
    if (renderKey == lastRender) return;
    lastRender = renderKey;
    if (isErr != iconError) {
      iconError = isErr;
      btn.innerHTML = isErr ? WAVE_ERR_ICON : WAVE_ICON;
    }
    btn.dataset.voice = state.phase;
    btn.dataset.armedBusy = String(armed && busy);
    btn.dataset.speaking = String(speaking);
    btn.setAttribute("aria-pressed", String(armed));
    btn.setAttribute("aria-disabled", String(state.phase == "unsupported"));
    const label =
      state.phase == "unsupported" ? "Voice mode needs Chrome, Edge, or Safari" : armed ? "Stop voice mode" : "Start voice mode";
    btn.title = label;
    btn.setAttribute("aria-label", label);

    field.classList.toggle("voice-live", armed);
    field.classList.toggle("voice-busy", armed && busy);
    if (armed && !state.agentOff) {
      input.placeholder = state.agentAsking
        ? "Waiting for approval…"
        : state.agentBusy
          ? "Voice on · working…"
          : state.phase == "restarting"
            ? state.lastError == "audio-capture" && state.retries >= 2
              ? "Waiting for mic…"
              : "Reconnecting voice…"
            : "Listening…";
    } else input.placeholder = idlePlaceholder;

    fab.classList.toggle("voice-on", armed);
    fab.setAttribute("aria-label", armed ? "Open the agent (voice mode is on)" : "Open the agent (⌘J)");
    fabVoice.dataset.voiceOn = String(armed);
    fabVoice.dataset.speaking = String(speaking);

    if (state.queue.length > 0) {
      queueEl.hidden = false;
      const head = state.queue[0];
      const suffix = state.agentAsking ? " (waiting for approval)" : state.readingFiles > 0 ? " (reading files…)" : "";
      queueText.textContent = `Queued (${state.queue.length}): “${head.text || "Attachments"}”${suffix}`;
      queueNow.hidden = state.agentAsking || state.readingFiles > 0;
    } else {
      queueEl.hidden = true;
    }
  }

  function dispatch(ev: VoiceEvent) {
    const res = voiceStep(state, ev, Date.now());
    state = res.state;
    runEffects(res.effects);
    render();
  }

  btn.addEventListener("click", () => {
    o.clearVoiceHint();
    // Seed committed from any draft already in the box when arming Voice Mode.
    if (!isArmed(state.phase) && input.value) state = { ...state, committed: input.value, interim: "" };
    dispatch({ t: "toggle" });
  });
  queueNow.addEventListener("click", () => {
    if (state.queue.length) dispatch({ t: "queue-send-now", id: state.queue[0].id });
  });
  queueDrop.addEventListener("click", () => {
    if (state.queue.length) dispatch({ t: "queue-drop", id: state.queue[0].id });
  });
  document.addEventListener("visibilitychange", () => dispatch({ t: "visibility", hidden: document.hidden }));
  window.addEventListener("pagehide", () => {
    stopRec();
    closeMic();
  });

  render();

  return {
    get armed() {
      return isArmed(state.phase);
    },
    get writing() {
      return writing;
    },
    sync({ placeholder, ...status }) {
      idlePlaceholder = placeholder;
      dispatch({ t: "agent-status", ...status });
    },
    inputEdited(value) {
      if (!isArmed(state.phase)) return;
      dispatch({ t: "input-edited", value });
    },
    manualSend() {
      dispatch({ t: "manual-send" });
    },
    resetConversation() {
      dispatch({ t: "conversation-reset" });
    },
  };
}
