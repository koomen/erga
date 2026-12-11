// Voice Mode on Google's transcription (client/agent/voice-state.ts, engine "google"): Erga ends the turn. The meter
// says loud and quiet; at 0.6 s of quiet the activity ends at Google, its final text comes, and the check is asked;
// at the pause N (the voice_pause_seconds setting) the turn goes if the check said "done". "send" at the end goes at
// once when the check calls it a command, without the word.

import { expect, test } from "bun:test";
import {
  CHECK_TIMEOUT_MS,
  NUDGE_MS,
  READY_TIMEOUT_MS,
  TURN_FINAL_MS,
  endsInSend,
  hear,
  initialVoiceState,
  QUIET_METER,
  voiceStep,
  type Meter,
  type VoiceEffect,
  type VoiceEvent,
  type VoiceState,
} from "../../../client/agent/voice-state";

function run(start: VoiceState, events: VoiceEvent[]) {
  let state = start;
  const effects: VoiceEffect[] = [];
  for (const ev of events) {
    const res = voiceStep(state, ev, 10_000);
    state = res.state;
    effects.push(...res.effects);
  }
  return { state, effects };
}

const ready = (pauseMs = 1000) => run(initialVoiceState(true, "google"), [{ t: "toggle" }, { t: "g-ready", pauseMs }]).state;
const sent = (effects: VoiceEffect[]) =>
  effects.filter((e) => e.t == "dispatch-prompt").map((e) => (e.t == "dispatch-prompt" ? e.text : ""));
const asked = (effects: VoiceEffect[]) => effects.filter((e) => e.t == "ask-check");

test("a turn: speech opens the activity, 0.6 s of quiet ends it, the final text is checked, and at the pause a done turn is sent", () => {
  const s = ready();
  expect(s.phase).toBe("listening");
  const talk = run(s, [{ t: "loud" }, { t: "g-text", text: "Make the header", final: false }]);
  expect(talk.effects).toContainEqual({ t: "activity", on: true });
  expect(talk.state.interim).toBe("Make the header");

  const pause = run(talk.state, [{ t: "quiet" }]);
  expect(pause.effects).toContainEqual({ t: "schedule-turn", timer: "final", ms: TURN_FINAL_MS });
  expect(pause.effects).toContainEqual({ t: "schedule-turn", timer: "send", ms: 1000 });

  const final = run(pause.state, [
    { t: "turn-due", timer: "final" },
    { t: "g-text", text: "Make the header bigger.", final: true },
  ]);
  expect(final.effects).toContainEqual({ t: "activity", on: false });
  expect(asked(final.effects)).toEqual([{ t: "ask-check", seq: 1, text: "Make the header bigger." }]);
  expect(final.effects).toContainEqual({ t: "schedule-turn", timer: "check", ms: CHECK_TIMEOUT_MS });

  // The check answers before the pause: nothing goes until the pause ends.
  const early = run(final.state, [{ t: "verdict", seq: 1, verdict: "done" }]);
  expect(sent(early.effects)).toEqual([]);
  const due = run(early.state, [{ t: "turn-due", timer: "send" }]);
  expect(sent(due.effects)).toEqual(["Make the header bigger."]);
  expect(due.state.committed).toBe("");
  expect(due.state.phase).toBe("listening");
});

test("more keeps the turn open, a hint says to say send after 3 s more, and talking again makes the old answer stale", () => {
  const s = run(ready(), [
    { t: "loud" },
    { t: "quiet" },
    { t: "turn-due", timer: "final" },
    { t: "g-text", text: "Rename the file to", final: true },
    { t: "verdict", seq: 1, verdict: "more" },
    { t: "turn-due", timer: "send" },
  ]);
  expect(sent(s.effects)).toEqual([]);
  expect(s.effects).toContainEqual({ t: "schedule-turn", timer: "nudge", ms: NUDGE_MS });
  const nudge = run(s.state, [{ t: "turn-due", timer: "nudge" }]);
  expect(nudge.effects).toContainEqual({ t: "hint", text: "Say “send” when you're done.", sticky: false });

  // Talking again: a new activity, and an answer to the old question does nothing.
  const again = run(s.state, [{ t: "loud" }, { t: "verdict", seq: 1, verdict: "done" }, { t: "turn-due", timer: "send" }]);
  expect(again.effects).toContainEqual({ t: "cancel-turn" });
  expect(sent(again.effects)).toEqual([]);
  // The next turn's text is the whole of what was said.
  const next = run(again.state, [{ t: "quiet" }, { t: "turn-due", timer: "final" }, { t: "g-text", text: "notes.md.", final: true }]);
  expect(asked(next.effects)).toEqual([{ t: "ask-check", seq: 2, text: "Rename the file to notes.md." }]);
});

test("send as a command goes at once without the word; send inside the sentence waits for the pause", () => {
  const ask = (text: string) =>
    run(ready(), [{ t: "loud" }, { t: "quiet" }, { t: "turn-due", timer: "final" }, { t: "g-text", text, final: true }]).state;
  const command = run(ask("Fix the typo in the title. Send."), [{ t: "verdict", seq: 1, verdict: "command" }]);
  expect(sent(command.effects)).toEqual(["Fix the typo in the title."]);

  const sentence = run(ask("Draft the email we will send"), [
    { t: "verdict", seq: 1, verdict: "done" },
    { t: "turn-due", timer: "send" },
  ]);
  expect(sent(sentence.effects)).toEqual(["Draft the email we will send"]);

  // "command" for a text that doesn't end in send is only "done".
  const odd = run(ask("Add a footer"), [{ t: "verdict", seq: 1, verdict: "command" }]);
  expect(sent(odd.effects)).toEqual([]);
  expect(sent(run(odd.state, [{ t: "turn-due", timer: "send" }]).effects)).toEqual(["Add a footer"]);
});

test("saying send prompt sends at once, without asking the check", () => {
  const s = run(ready(), [{ t: "loud" }, { t: "g-text", text: "Check dark mode, send prompt.", final: true }]);
  expect(sent(s.effects)).toEqual(["Check dark mode"]);
  expect(asked(s.effects)).toEqual([]);
});

test("a check that fails or is late counts as done: the turn goes at the pause, with no note", () => {
  const base = run(ready(), [
    { t: "loud" },
    { t: "quiet" },
    { t: "turn-due", timer: "final" },
    { t: "g-text", text: "Add a footer.", final: true },
  ]).state;
  const hints = (effects: VoiceEffect[]) => effects.filter((e) => e.t == "hint");
  // An error before the pause: the pause sends.
  const failed = run(base, [{ t: "check-failed", seq: 1 }]);
  expect(sent(failed.effects)).toEqual([]);
  const paused = run(failed.state, [{ t: "turn-due", timer: "send" }]);
  expect(sent(paused.effects)).toEqual(["Add a footer."]);
  expect(hints([...failed.effects, ...paused.effects])).toEqual([]);
  // No answer yet at the pause: the pause sends; the late answer changes nothing.
  const late = run(base, [
    { t: "turn-due", timer: "send" },
    { t: "verdict", seq: 1, verdict: "more" },
  ]);
  expect(sent(late.effects)).toEqual(["Add a footer."]);
  expect(hints(late.effects)).toEqual([]);
  // An error after the pause (the check was asked at it): sent at once.
  const atPause = run(ready(), [
    { t: "loud" },
    { t: "g-text", text: "Open the menu", final: false },
    { t: "quiet" },
    { t: "turn-due", timer: "final" },
    { t: "turn-due", timer: "send" },
    { t: "check-failed", seq: 1 },
  ]);
  expect(sent(atPause.effects)).toEqual(["Open the menu"]);
  // And so is one past its 1.5 s.
  const slow = run(ready(), [
    { t: "loud" },
    { t: "g-text", text: "Open the menu", final: false },
    { t: "quiet" },
    { t: "turn-due", timer: "final" },
    { t: "turn-due", timer: "send" },
    { t: "turn-due", timer: "check" },
  ]);
  expect(sent(slow.effects)).toEqual(["Open the menu"]);
  expect(hints([...atPause.effects, ...slow.effects])).toEqual([]);
});

test("the pause comes from the server's setting; the final text is asked for at 0.6 s or at the pause, if that is sooner", () => {
  const s = run(ready(500), [{ t: "loud" }, { t: "quiet" }]);
  expect(s.effects).toContainEqual({ t: "schedule-turn", timer: "final", ms: 500 });
  expect(s.effects).toContainEqual({ t: "schedule-turn", timer: "send", ms: 500 });
});

test("with no final text at the pause, the check is asked with what is in the box", () => {
  const s = run(ready(), [
    { t: "loud" },
    { t: "g-text", text: "Open the menu", final: false },
    { t: "quiet" },
    { t: "turn-due", timer: "final" },
    { t: "turn-due", timer: "send" },
  ]);
  expect(asked(s.effects)).toEqual([{ t: "ask-check", seq: 1, text: "Open the menu" }]);
});

test("without Google, Voice Mode falls back to the browser's recognizer: quietly with no key, saying why when Google refused", () => {
  const s = run(initialVoiceState(true, "google"), [
    { t: "toggle" },
    { t: "g-off", reason: "Gemini 4 Hydrogen has no key to run it now", error: false },
  ]);
  expect(s.state.engine).toBe("browser");
  expect(s.state.phase).toBe("starting");
  expect(s.effects).toContainEqual({ t: "start-rec" });
  expect(s.effects.some((e) => e.t == "hint")).toBe(false);
  const refused = run(initialVoiceState(true, "google"), [
    { t: "toggle" },
    { t: "g-off", reason: "Google closed the connection: models/gemini-transcribe-live-1 is not found.", error: true },
  ]);
  expect(refused.effects).toContainEqual({
    t: "hint",
    text: "Voice uses the browser's speech recognition: Google closed the connection: models/gemini-transcribe-live-1 is not found. Say “send prompt” to send.",
    sticky: true,
    error: true,
  });
});

test("Google silent for 5 s after voice is turned on: the browser's recognizer, saying why; Google's answer stops the clock", () => {
  const on = run(initialVoiceState(true, "google"), [{ t: "toggle" }]);
  expect(on.effects).toContainEqual({ t: "schedule-start-timeout", ms: READY_TIMEOUT_MS });
  expect(READY_TIMEOUT_MS).toBe(5000);
  const late = run(on.state, [{ t: "start-timeout" }]);
  expect(late.state.engine).toBe("browser");
  expect(late.state.phase).toBe("starting");
  expect(late.effects).toContainEqual({ t: "start-rec" });
  expect(late.effects.find((e) => e.t == "hint")).toMatchObject({
    text: expect.stringContaining("Google didn't answer in 5 s"),
    error: true,
  });
  // Google said ready; the mic's permission prompt may take longer than 5 s.
  const answered = run(on.state, [{ t: "g-answered" }]);
  expect(answered.effects).toContainEqual({ t: "cancel-start-timeout" });
});

test("typing in the box or turning voice off cancels the turn", () => {
  const s = run(ready(), [{ t: "loud" }, { t: "quiet" }]).state;
  expect(run(s, [{ t: "input-edited", value: "typed" }]).effects).toContainEqual({ t: "cancel-turn" });
  const off = run(s, [{ t: "toggle" }]);
  expect(off.effects).toContainEqual({ t: "cancel-turn" });
  expect(off.state.talking).toBe(false);
});

test("endsInSend: the text before a last spoken send or send prompt, else null", () => {
  expect(endsInSend("Fix the typo. Send.")).toBe("Fix the typo.");
  expect(endsInSend("fix the typo, send prompt")).toBe("fix the typo");
  expect(endsInSend("Draft the email we will send")).toBe("Draft the email we will");
  expect(endsInSend("resend")).toBeNull();
  expect(endsInSend("send it to Ana")).toBeNull();
});

test("hear: loud after two loud frames over the room's noise floor, quiet after two quiet ones", () => {
  let m: Meter = QUIET_METER;
  for (let i = 0; i < 20; i++) m = hear(m, 0.002);
  expect(m.loud).toBe(false);
  m = hear(m, 0.05);
  expect(m.loud).toBe(false);
  m = hear(m, 0.05);
  expect(m.loud).toBe(true);
  m = hear(m, 0.002);
  expect(m.loud).toBe(true);
  m = hear(m, 0.002);
  expect(m.loud).toBe(false);
  // A loud room raises the floor: its hum is not speech.
  let room: Meter = QUIET_METER;
  for (let i = 0; i < 60; i++) room = hear(room, 0.02);
  expect(room.loud).toBe(false);
});
