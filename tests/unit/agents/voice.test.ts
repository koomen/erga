// The server's half of Voice Mode on Google (agents/person/voice.ts): the page's socket says only "audio", "start",
// "end" and "check"; the server sends Google its own setup (activity detection off: Erga ends the turn) with the key
// only it holds, and passes back only the text Google heard. The pause before a turn is sent is the setting
// voice_pause_seconds, on the Agents and models page.

import { expect, test } from "bun:test";
import { MODELS } from "../../../shared/models.ts";
import * as Redacted from "effect/Redacted";
import type { AgentConfig } from "../../../agents/models.ts";
import {
  CHECK_MODEL,
  checkPrompt,
  fromGoogle,
  runCheck,
  setupMessage,
  toGoogle,
  TRANSCRIBE_MODEL,
  verdictOf,
} from "../../../agents/person/voice.ts";
import { SETTINGS } from "../../../server/directory/index.ts";
import { PAGE_SETTINGS } from "../../../server/admin/settings.ts";

test("Google's setup names the transcription model, asks for text and the input's transcription, and turns its own activity detection off", () => {
  // Without inputAudioTranscription and TEXT, Google transcribes nothing: Voice Mode on erga.dev showed nothing (2026-12-11).
  expect(TRANSCRIBE_MODEL).toBe("gemini-transcribe-live-1");
  // The check is Gemini Flash-Lite: Gemini 4 Hydrogen took 1.5–24.5 s or "high demand", and once called an
  // incomplete sentence done (2026-12-11).
  expect(CHECK_MODEL).toBe("gemini-flash-lite");
  expect(MODELS[CHECK_MODEL]).toEqual({ provider: "google", id: "gemini-flash-lite-latest", label: "Gemini Flash-Lite" });
  expect(JSON.parse(setupMessage())).toEqual({
    setup: {
      model: "models/gemini-transcribe-live-1",
      generationConfig: { responseModalities: ["TEXT"] },
      inputAudioTranscription: { languageCodes: [] },
      realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
    },
  });
});

test("the page's messages become Google's realtime input; anything else is dropped", () => {
  expect(JSON.parse(toGoogle(JSON.stringify({ audio: "AAAA" })) ?? "")).toEqual({
    realtimeInput: { audio: { data: "AAAA", mimeType: "audio/pcm;rate=16000" } },
  });
  expect(JSON.parse(toGoogle(JSON.stringify({ start: true })) ?? "")).toEqual({ realtimeInput: { activityStart: {} } });
  expect(JSON.parse(toGoogle(JSON.stringify({ end: true })) ?? "")).toEqual({ realtimeInput: { activityEnd: {} } });
  // A page can't change the setup, or send Google anything of its own.
  expect(toGoogle(JSON.stringify({ setup: { model: "models/other" } }))).toBeNull();
  expect(toGoogle(JSON.stringify({ audio: 5 }))).toBeNull();
  expect(toGoogle("not json")).toBeNull();
});

test("Google's messages become the text heard, interim or final; its setup's end becomes ready", () => {
  expect(fromGoogle(JSON.stringify({ setupComplete: {} }))).toEqual({ ready: true });
  expect(fromGoogle(JSON.stringify({ serverContent: { interimInputTranscription: { text: "Make the" } } }))).toEqual({
    text: "Make the",
    final: false,
  });
  expect(fromGoogle(JSON.stringify({ serverContent: { inputTranscription: { text: "Make the header bigger." } } }))).toEqual({
    text: "Make the header bigger.",
    final: true,
  });
  expect(fromGoogle(JSON.stringify({ server_content: { input_transcription: { text: "Hi." } } }))).toEqual({ text: "Hi.", final: true });
  expect(fromGoogle(JSON.stringify({ usageMetadata: {} }))).toBeNull();
});

test("a transcription that can't be speech (a model's markdown) is dropped, final or interim; a spoken one stays", () => {
  // Pete's box, Voice Mode on while he said nothing (2026-12-12, erga.koomen.dev): Google's transcription was this.
  const pete =
    '*   *Draft 1 (Mental):* "I want to make a tool that helps people learn to code. It should be easy to use fo *   *Draft 1 (Mental):* "I want to change the dropdown menu on the settings page. The dropdown menu on the settings page is';
  const heard = (text: string, final: boolean) =>
    fromGoogle(JSON.stringify({ serverContent: { [final ? "inputTranscription" : "interimInputTranscription"]: { text } } }));
  expect(heard(pete, true)).toEqual({ dropped: pete.length, final: true });
  expect(heard("*   *Draft 1", false)).toEqual({ dropped: 12, final: false });
  expect(heard("**Thinking**\nThe user", true)).toEqual({ dropped: 21, final: true });
  expect(heard("Make it `code`.", true)).toEqual({ dropped: 15, final: true });
  // Each of the others alone, with no asterisk or backtick.
  for (const text of ["Draft 1\nI want", "Draft {1}", "Draft [1]", "Draft <1>"])
    expect(heard(text, true)).toEqual({ dropped: text.length, final: true });
  // Spoken punctuation, numbers, quotes and dashes stay.
  for (const said of ['Move phase 2 to Q3, then "ship" it — 50% done.', "It's 3:15 (roughly); go!", "Email sam@example.com"])
    expect(heard(said, true)).toEqual({ text: said, final: true });
});

test("the check asks for one word, and its answer is read as done, more or command", () => {
  const p = checkPrompt("Draft the email we will send", "Here is the outline.");
  expect(p).toContain("Draft the email we will send");
  expect(p).toContain("Here is the outline.");
  expect(verdictOf("done")).toBe("done");
  expect(verdictOf(" More.\n")).toBe("more");
  expect(verdictOf("COMMAND")).toBe("command");
  expect(verdictOf("I think they are finished")).toBeNull();
});

test("the check never sees the period Google puts at a pause, and is told that a request left open is more", () => {
  // Real Google, mid-sentence pause (2026-12-11): the final "Let's move security phase two." got "done" 5 times in 5
  // from Gemini Flash-Lite, and the half sentence was sent; with no period and the examples, "more" 5 times in 5.
  const p = checkPrompt("Let's move security phase two.", "");
  expect(p).toContain("«Let's move security phase two»");
  expect(p).toContain("«Move the review» more");
  expect(checkPrompt("What time is it?", "")).toContain("«What time is it?»");
});

test("voice_pause_seconds: 1 s at first, seconds from 0.5 to 5 in tenths, on the Agents and models page", () => {
  const s = SETTINGS.voice_pause_seconds;
  expect(s.default).toBe(1);
  expect(s.parse(1.25)).toBe(1.3);
  expect(s.parse(0.5)).toBe(0.5);
  expect(() => s.parse(0.2)).toThrow("must be a number of seconds from 0.5 to 5");
  expect(() => s.parse("1")).toThrow();
  expect(PAGE_SETTINGS.voice).toEqual(["voice_pause_seconds"]);
});

test("the check asks Gemini Decision 2 with the person's Google key; Gemini Flash-Lite answers only when Decision 2 can't", async () => {
  // Measured on real Google (2026-12-15), 48 labelled transcripts: Gemini Decision 2 answered in 0.13 s at the median
  // with no wrong send; Flash-Lite took 1.8 s.
  const real = globalThis.fetch;
  const asked: { url: string; key: string | null; body: any }[] = [];
  let decisionUp = true;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    asked.push({ url: req.url, key: req.headers.get("x-goog-api-key"), body: await req.json() });
    if (req.url.endsWith("/v1beta/decisions"))
      return decisionUp
        ? Response.json({
            answers: {
              turn: { type: "choice", choice: "more", probabilities: { command: 0.01, done: 0.04, more: 0.95 }, confidence: 0.95 },
            },
          })
        : Response.json({ error: { code: 404, message: "models/gemini-decision-2 is not found" } }, { status: 404 });
    return Response.json({
      id: "c",
      object: "chat.completion",
      created: 0,
      model: "m",
      choices: [{ index: 0, message: { role: "assistant", content: "more" }, finish_reason: "stop" }],
    });
  }) as typeof fetch;
  try {
    const cfg: AgentConfig = {
      own: { google: Redacted.make("g-own") },
      server: {},
      mode: "server",
      off: [],
      model: "opus",
      effort: "high",
    };
    expect(await runCheck(cfg, "Rename the file to.", "Done. Anything else?")).toEqual({ verdict: "more", by: "Gemini Decision 2" });
    expect(asked).toHaveLength(1);
    expect(asked[0]!.key).toBe("g-own");
    expect(asked[0]!.body).toMatchObject({
      model: "gemini-decision-2",
      input: "The end of the agent's last message: «Done. Anything else?»\nThe person's words so far: «Rename the file to»",
      questions: { turn: { type: "choice" } },
    });
    expect(Object.keys(asked[0]!.body.questions.turn.criteria)).toEqual(["done", "more", "command"]);

    decisionUp = false;
    asked.length = 0;
    expect(await runCheck(cfg, "Rename the file to.", "")).toEqual({ verdict: "more", by: "Gemini Flash-Lite" });
    expect(asked.map((a) => a.body.model)).toEqual(["gemini-decision-2", "gemini-flash-lite-latest"]);
  } finally {
    globalThis.fetch = real;
  }
});
