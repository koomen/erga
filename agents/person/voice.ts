// Voice Mode on Google (client/agent/voice.ts, engine "google"): the page's socket (/api/agent/voice,
// ./routes.ts) and the server's own to Google's Live API (worker/voice.ts joins them), with gemini-transcribe-live-1. The page never holds the key:
// it sends only its audio while the person speaks, "start" and "end" (Erga ends the turn: Google's own activity
// detection is off), and "check": the text so far, for Gemini Flash-Lite to say whether the person is done. Google's
// answers come back as the text heard, interim or final. The first message says "ready" with the pause before a turn
// is sent (voice_pause_seconds), or "off" and why (no key, Google refused): the page then uses the browser's
// recognizer.
//
// Google's messages were read from its live-transcribe doc (2026-12-11), not yet from a live connection: `fromGoogle` takes the
// field names in both spellings the docs use.

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AiError, LanguageModel } from "effect/ai";
import { type AgentConfig, languageModel } from "../models.ts";
import type { ModelChoice } from "../../shared/models.ts";

export const TRANSCRIBE_MODEL = "gemini-transcribe-live-1";
/** Gemini Flash-Lite: about 0.5 s a check (Gemini 4 Hydrogen took 1.5–24.5 s, or "high demand"; 2026-12-11). */
export const CHECK_MODEL: ModelChoice = "gemini-flash-lite";

export type Verdict = "done" | "more" | "command";

/** The setup Google gets first: the model, text out, the input's transcription (any language), and no activity
 * detection of its own. Trap: without inputAudioTranscription and TEXT, Google says nothing back. */
export const setupMessage = () =>
  JSON.stringify({
    setup: {
      model: `models/${TRANSCRIBE_MODEL}`,
      generationConfig: { responseModalities: ["TEXT"] },
      inputAudioTranscription: { languageCodes: [] },
      realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
    },
  });

const PageMessage = Schema.Union([
  Schema.Struct({ audio: Schema.String }),
  Schema.Struct({ start: Schema.Literal(true) }),
  Schema.Struct({ end: Schema.Literal(true) }),
  Schema.Struct({ check: Schema.Struct({ seq: Schema.Finite, text: Schema.String, last: Schema.String }) }),
]);
const readPage = Schema.decodeUnknownOption(Schema.fromJsonString(PageMessage));
const readJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/** The page's message as Google's realtime input; null for anything else (a check is the server's own). */
export function toGoogle(raw: string): string | null {
  const m = Option.getOrNull(readPage(raw));
  if (!m || "check" in m) return null;
  const input =
    "audio" in m
      ? { audio: { data: m.audio, mimeType: "audio/pcm;rate=16000" } }
      : "start" in m
        ? { activityStart: {} }
        : { activityEnd: {} };
  return JSON.stringify({ realtimeInput: input });
}

/** The page's check, if its message is one. */
export const checkOf = (raw: string) => {
  const m = Option.getOrNull(readPage(raw));
  return m && "check" in m ? m.check : null;
};

type Obj = Record<string, unknown>;
const field = (o: unknown, camel: string, snake: string): unknown =>
  o && typeof o == "object" ? ((o as Obj)[camel] ?? (o as Obj)[snake]) : undefined;
const textOf = (o: unknown) => {
  const t = field(o, "text", "text");
  return typeof t == "string" ? t : null;
};

/**
 * What a transcript of speech never holds: markdown and code (asterisks, backticks, brackets, braces, angle brackets) and
 * line breaks. Google's transcriber is a generative model: once, with Voice Mode on and nobody speaking, its
 * transcription was a model's draft ("*   *Draft 1 (Mental):* …", 2026-12-12), and it went into the box and to the agent.
 */
const NOT_SPEECH = /[*`\n{}[\]<>]/;

/**
 * Google's message as the page needs it: ready (setup done), the text heard, or a text that can't be speech (`dropped`:
 * its length, for the logs; it never reaches the page); null for the rest.
 */
export function fromGoogle(raw: string): { ready: true } | { text: string; final: boolean } | { dropped: number; final: boolean } | null {
  const m = Option.getOrNull(readJson(raw));
  if (field(m, "setupComplete", "setup_complete") !== undefined) return { ready: true };
  const content = field(m, "serverContent", "server_content");
  const final = textOf(field(content, "inputTranscription", "input_transcription"));
  const text = final ?? textOf(field(content, "interimInputTranscription", "interim_input_transcription"));
  if (text == null) return null;
  return NOT_SPEECH.test(text) ? { dropped: text.length, final: final != null } : { text, final: final != null };
}

/** What the check is asked: one word for the person's words so far, with the end of the agent's last message. */
export const checkPrompt = (text: string, last: string) => `A person is speaking a request to an AI agent. Erga sends it when they are done.
Their words come from speech-to-text, which ends each pause with a period: the end's punctuation says nothing.
Decide from the words alone whether they have finished. Answer with one word:
done: the request is complete; nothing it needs is missing; send it now.
more: they paused mid-thought: the words could go on (a move without where to, an open list or clause).
command: the words end with "send" (or "send prompt") said to send the request, not as part of a sentence.
For example: «Move the review» more (move it where?); «Move the review to Friday» done; «Write to Sam about» more; «Write to Sam» done; «What's on this page» done.

The end of the agent's last message: «${last.slice(-500)}»
The person's words so far: «${text.replace(/[.。]\s*$/, "")}»`;

/** The check's answer as a verdict, or null for any other answer. */
export function verdictOf(answer: string): Verdict | null {
  const word = answer
    .trim()
    .toLowerCase()
    .replace(/[^a-z]+$/, "");
  return word == "done" || word == "more" || word == "command" ? word : null;
}

/** The same short, low-effort check for a pause in speech or typing. */
export const checkText = (cfg: AgentConfig, prompt: string) =>
  LanguageModel.generateText({ prompt }).pipe(
    Effect.provide(languageModel({ ...cfg, effort: "low" }, CHECK_MODEL)),
    Effect.map((r) => r.text)
  );

/** Asks Gemini Flash-Lite (with the least thinking) whether the person is done; or the exact error. */
export const runCheck = (cfg: AgentConfig, text: string, last: string): Promise<{ verdict: Verdict } | { error: string }> =>
  Effect.runPromise(
    checkText(cfg, checkPrompt(text, last)).pipe(
      Effect.map((r) => {
        const verdict = verdictOf(r);
        return verdict ? { verdict } : { error: `Gemini Flash-Lite answered “${r.trim().slice(0, 80)}”, not done, more or command.` };
      }),
      Effect.catch((e: unknown) =>
        Effect.succeed({ error: AiError.isAiError(e) ? e.reason.message : e instanceof Error ? e.message : String(e) })
      )
    )
  );

declare module "../../server/platform.ts" {
  interface Platform {
    /** The page's voice socket, joined to the server's own to Google (worker/voice.ts). */
    voiceSocket(o: VoiceSetup): Response;
  }
}

export interface VoiceSetup {
  /** The Google key that runs the check (the person's own, else the server's); null: why there's none. */
  key: string | null;
  reason: string;
  pauseSeconds: number;
  check(text: string, last: string): Promise<{ verdict: Verdict } | { error: string }>;
}
