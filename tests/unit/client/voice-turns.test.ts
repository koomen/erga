// Voice Mode on Google's transcription (client/agent/voice-state.ts, engine "google"): Erga ends the turn. The meter
// says loud and quiet; at 0.6 s of quiet the activity ends at Google, its final text comes, and the check is asked;
// at the pause N (the voice_pause_seconds setting) the turn goes if the check said "done". "send" at the end goes at
// once when the check calls it a command, without the word.

import { expect, test } from "bun:test";
import {
  FALLBACK_MS,
  NUDGE_MS,
  READY_TIMEOUT_MS,
  TURN_FINAL_MS,
  endsInSend,
  hear,
  initialVoiceState,
  listen,
  QUIET_EAR,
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
  expect(pause.effects).toContainEqual({ t: "schedule-turn", timer: "fallback", ms: FALLBACK_MS });

  const final = run(pause.state, [
    { t: "turn-due", timer: "final" },
    { t: "g-text", text: "Make the header bigger.", final: true },
  ]);
  expect(final.effects).toContainEqual({ t: "activity", on: false });
  expect(asked(final.effects)).toEqual([{ t: "ask-check", seq: 1, text: "Make the header bigger." }]);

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

test("a lone send, with nothing before it, sends nothing", () => {
  const s = run(ready(), [
    { t: "loud" },
    { t: "quiet" },
    { t: "turn-due", timer: "final" },
    { t: "g-text", text: "Send.", final: true },
    { t: "verdict", seq: 1, verdict: "command" },
    { t: "turn-due", timer: "send" },
  ]);
  expect(sent(s.effects)).toEqual([]);
  const said = run({ ...ready(), saySend: true }, [
    { t: "loud" },
    { t: "quiet" },
    { t: "turn-due", timer: "final" },
    { t: "g-text", text: "Send.", final: true },
  ]);
  expect(sent(said.effects)).toEqual([]);
});

test("saying send prompt sends at once, without asking the check", () => {
  const s = run(ready(), [{ t: "loud" }, { t: "g-text", text: "Check dark mode, send prompt.", final: true }]);
  expect(sent(s.effects)).toEqual(["Check dark mode"]);
  expect(asked(s.effects)).toEqual([]);
});

test("an incomplete sentence is never sent at the pause: a late check is waited for, and only done sends", () => {
  // Pete's "Let's move security phase 2 to" (2026-12-11): the check hadn't answered by the 1 s pause, and that sent it.
  const base = run(ready(), [
    { t: "loud" },
    { t: "quiet" },
    { t: "turn-due", timer: "final" },
    { t: "g-text", text: "Let's move security phase 2 to", final: true },
  ]).state;
  const atPause = run(base, [{ t: "turn-due", timer: "send" }]);
  expect(sent(atPause.effects)).toEqual([]);
  // It answers late: "more" keeps listening; "done" sends then.
  expect(
    sent(
      run(atPause.state, [
        { t: "verdict", seq: 1, verdict: "more" },
        { t: "turn-due", timer: "fallback" },
      ]).effects
    )
  ).toEqual([]);
  expect(sent(run(atPause.state, [{ t: "verdict", seq: 1, verdict: "done" }]).effects)).toEqual(["Let's move security phase 2 to"]);
});

test("a check that fails, or never answers, sends nothing: Voice Mode keeps listening and says to say send", () => {
  // Pete's decision (2026-12-11): no turn goes by itself without the check's "done".
  const base = run(ready(), [
    { t: "loud" },
    { t: "quiet" },
    { t: "turn-due", timer: "final" },
    { t: "g-text", text: "Add a footer.", final: true },
  ]).state;
  const note: VoiceEffect = { t: "hint", text: "Say “send” to send.", sticky: false };
  // An error before the pause: the note at the pause.
  const failed = run(base, [
    { t: "check-failed", seq: 1 },
    { t: "turn-due", timer: "send" },
  ]);
  expect(failed.effects).toContainEqual(note);
  // An error after the pause: the note at once.
  const late = run(base, [
    { t: "turn-due", timer: "send" },
    { t: "check-failed", seq: 1 },
  ]);
  expect(late.effects).toContainEqual(note);
  // No answer: the note after 4 s of quiet; a "done" after it still sends.
  const silent = run(base, [
    { t: "turn-due", timer: "send" },
    { t: "turn-due", timer: "fallback" },
  ]);
  expect(silent.effects).toContainEqual(note);
  for (const r of [failed, late, silent, run(failed.state, [{ t: "turn-due", timer: "fallback" }])]) expect(sent(r.effects)).toEqual([]);
  expect(silent.state.phase).toBe("transcribing");
  expect(sent(run(silent.state, [{ t: "verdict", seq: 1, verdict: "done" }]).effects)).toEqual(["Add a footer."]);
  // Saying "send" then sends it at once, without the check (it is what failed).
  const said = run(failed.state, [
    { t: "loud" },
    { t: "quiet" },
    { t: "turn-due", timer: "final" },
    { t: "g-text", text: "Send.", final: true },
  ]);
  expect(sent(said.effects)).toEqual(["Add a footer."]);
  expect(asked(said.effects)).toEqual([]);
});

test("Google's final text without what it carries from before the activity: the box has each word once", () => {
  // Seen on real Google: the next activity's interim "Testing 1 2 3." and its final ". Testing 1 2 3."; Pete's
  // message came through as "3 testing 1 2 3testing 1 2 3".
  const say = (committed: string, interim: string, final: string) =>
    run({ ...ready(), committed }, [
      { t: "loud" },
      { t: "g-text", text: interim, final: false },
      { t: "quiet" },
      { t: "turn-due", timer: "final" },
      { t: "g-text", text: final, final: true },
    ]).state.committed;
  expect(say("", "Testing 1 2 3.", ". Testing 1 2 3.")).toBe("Testing 1 2 3.");
  expect(say("Testing 1 2 3", "testing 1 2 3", "3 testing 1 2 3testing 1 2 3")).toBe("Testing 1 2 3 testing 1 2 3");
  // A final with more than its last interim is kept whole.
  expect(say("", "Add a heading called Groceries to this", "Add a heading called Groceries to this page.")).toBe(
    "Add a heading called Groceries to this page."
  );
  expect(say("Rename it", "", "notes.md.")).toBe("Rename it notes.md.");
  // A sentence that goes on after a pause: Google's period at the pause goes.
  expect(say("Let's move security phase two.", "to next", "to next week.")).toBe("Let's move security phase two to next week.");
  expect(say("Add a footer.", "Then", "Then a header.")).toBe("Add a footer. Then a header.");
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
    text: "Voice Mode uses the browser's speech recognition: Google closed the connection: models/gemini-transcribe-live-1 is not found. Say “send prompt” to send.",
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

test("hear: loud after three loud frames over the room's noise floor, quiet after two quiet ones", () => {
  let m: Meter = QUIET_METER;
  for (let i = 0; i < 20; i++) m = hear(m, 0.002);
  expect(m.loud).toBe(false);
  m = hear(m, 0.05);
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

test("silence in, nothing typed: a quiet room never opens an activity, and the agent at work (its edits, its status) never writes the box", () => {
  // Pete's report (2026-12-12): with Voice Mode on and him silent, the box filled. The page's own part: a quiet mic's
  // frames keep the meter quiet, so no audio goes to Google; and nothing but Google's text or the person's own typing
  // writes the box.
  let m = QUIET_METER;
  for (let i = 0; i < 400; i++) m = hear(m, 0.002 + (i % 7) * 0.0003);
  expect(m.loud).toBe(false);
  const busy = { busy: true, asking: false, off: null, readingFiles: 0, files: 0 };
  const r = run(ready(), [
    { t: "agent-status", ...busy },
    { t: "agent-status", ...busy, busy: false },
    { t: "visibility", hidden: true },
    { t: "visibility", hidden: false },
  ] as VoiceEvent[]);
  expect([r.state.committed, r.state.interim]).toEqual(["", ""]);
  expect(r.effects.filter((e) => e.t == "activity" || e.t == "ask-check" || e.t == "dispatch-prompt" || e.t == "set-input")).toEqual([]);
});

/** The mic as the page hears it: frames of 1024 samples at 16 kHz, through the voice band and the meter. */
function opens(sound: (i: number) => number, seconds: number) {
  let ear = QUIET_EAR,
    opened = false;
  const quiet = (i: number) => Math.sin(i * 12.9898) * 0.002;
  const at = (i: number) => (i < 16000 ? quiet(i) : i < 16000 * (1 + seconds) ? sound(i - 16000) + quiet(i) : quiet(i));
  for (let f = 0; f < (16000 * (2 + seconds)) / 1024; f++) {
    ear = listen(
      ear,
      Float32Array.from({ length: 1024 }, (_, j) => at(f * 1024 + j))
    );
    opened ||= ear.meter.loud;
  }
  return opened;
}

test("a hum or a click never opens an activity: only a sound in the voice band that lasts (0.2 s) does", () => {
  // Pete's phantom turns (2026-12-12): any sound over the room's floor for 2 frames (0.13 s) opened an activity, and
  // its audio went to Google. A mains hum (120 Hz, near full scale: in Chrome the browser's gain raised one; three high-passes let it through), a knock and a key's
  // click (a 0.1 s burst) must not; a voice must.
  const hum = (i: number) => Math.sin((2 * Math.PI * 120 * i) / 16000) * 0.9;
  const click = (i: number) => (i < 1600 ? Math.sin(i * 78.233) * 0.4 * Math.exp(-i / 400) : 0);
  const thud = (i: number) => Math.sin((2 * Math.PI * 60 * i) / 16000) * 0.8 * Math.exp(-i / 2000);
  const voice = (i: number) =>
    [220, 440, 660, 880, 1320, 2200].reduce((a, hz, k) => a + Math.sin((2 * Math.PI * hz * i) / 16000) * (0.05 / (k + 1)), 0);
  expect([opens(hum, 2), opens(click, 0.1), opens(thud, 0.3), opens(voice, 0.5)]).toEqual([false, false, false, true]);
});

test("a dropped final takes its activity's interim with it: nothing of it stays in the box, is checked or is sent", () => {
  // The merger's probe (2026-12-12): Google's interim "Draft 1 I want to make a tool", then a final the server dropped
  // (a model's markdown). The interim stayed in the box, was checked, and on "done" went to the agent.
  const talk = run(ready(), [{ t: "loud" }, { t: "g-text", text: "Draft 1 I want to make a tool", final: false }, { t: "quiet" }]);
  expect(talk.state.interim).toBe("Draft 1 I want to make a tool");
  const r = run(talk.state, [
    { t: "turn-due", timer: "final" },
    { t: "g-dropped" },
    { t: "turn-due", timer: "send" },
    { t: "turn-due", timer: "fallback" },
  ]);
  expect([r.state.committed, r.state.interim, r.state.phase]).toEqual(["", "", "listening"]);
  expect(r.effects.filter((e) => e.t == "set-input").at(-1)).toEqual({ t: "set-input", value: "", draft: null });
  expect([asked(r.effects), sent(r.effects)]).toEqual([[], []]);
  // What was said before it stays: a spoken final, then a dropped one.
  const before = run(ready(), [
    { t: "loud" },
    { t: "g-text", text: "Rename this page.", final: true },
    { t: "g-text", text: "Draft", final: false },
    { t: "g-dropped" },
  ]);
  expect([before.state.committed, before.state.interim]).toEqual(["Rename this page.", ""]);
});

test("loud frames open an activity only in a row: loud and quiet frames by turns never do", () => {
  let m: Meter = QUIET_METER;
  for (let i = 0; i < 20; i++) m = hear(m, 0.002);
  for (let i = 0; i < 40; i++) {
    m = hear(m, i % 2 ? 0.002 : 0.05);
    expect(m.loud).toBe(false);
  }
});

test("a dropped text makes the check that its words went into stale: its answer sends nothing, and what remains is asked again", () => {
  // The merger's probe (2026-12-12): "Rename the file to" (the check: more), then a sound whose interim was "Draft 1 I
  // want to make a tool"; at the pause the check was asked with both; then the final was dropped, and the check's "done"
  // sent "Rename the file to", on an answer for a text that was gone.
  const first = run(ready(), [
    { t: "loud" },
    { t: "g-text", text: "Rename the file to", final: false },
    { t: "quiet" },
    { t: "turn-due", timer: "final" },
    { t: "g-text", text: "Rename the file to", final: true },
  ]);
  const one = asked(first.effects)[0] as { seq: number };
  const more = run(first.state, [
    { t: "verdict", seq: one.seq, verdict: "more" },
    { t: "turn-due", timer: "send" },
  ]);
  const sound = run(more.state, [
    { t: "loud" },
    { t: "g-text", text: "Draft 1 I want to make a tool", final: false },
    { t: "quiet" },
    { t: "turn-due", timer: "final" },
    { t: "turn-due", timer: "send" },
  ]);
  const two = asked(sound.effects)[0] as { seq: number; text: string };
  expect(two.text).toBe("Rename the file to Draft 1 I want to make a tool");
  const dropped = run(sound.state, [{ t: "g-dropped" }]);
  expect(asked(dropped.effects)).toEqual([{ t: "ask-check", seq: two.seq + 1, text: "Rename the file to" }]);
  const late = run(dropped.state, [{ t: "verdict", seq: two.seq, verdict: "done" }]);
  expect(sent(late.effects)).toEqual([]);
  // The answer for what remains decides: "more" sends nothing.
  expect(sent(run(late.state, [{ t: "verdict", seq: two.seq + 1, verdict: "more" }]).effects)).toEqual([]);
  // Before the pause, a dropped text leaves no check behind: the pause asks with what remains.
  const early = run(more.state, [
    { t: "loud" },
    { t: "g-text", text: "Draft 1", final: false },
    { t: "quiet" },
    { t: "turn-due", timer: "final" },
    { t: "g-dropped" },
  ]);
  expect([early.state.check, asked(early.effects)]).toEqual([null, []]);
  expect(asked(run(early.state, [{ t: "turn-due", timer: "send" }]).effects).map((e) => (e as { text: string }).text)).toEqual([
    "Rename the file to",
  ]);
  // With nothing before it, the check asked with the dropped words alone is gone, and nothing is asked again.
  const alone = run(ready(), [
    { t: "loud" },
    { t: "g-text", text: "Draft 1 I want", final: false },
    { t: "quiet" },
    { t: "turn-due", timer: "final" },
    { t: "turn-due", timer: "send" },
  ]);
  expect(asked(alone.effects).length).toBe(1);
  const gone = run(alone.state, [{ t: "g-dropped" }]);
  expect([gone.state.check, asked(gone.effects)]).toEqual([null, []]);
});

test("a dropped text with no interim of its own leaves the check alone: its answer still sends", () => {
  const r = run(ready(), [
    { t: "loud" },
    { t: "quiet" },
    { t: "turn-due", timer: "final" },
    { t: "g-text", text: "Rename this page.", final: true },
    { t: "g-dropped" },
  ]);
  const check = asked(r.effects)[0] as { seq: number };
  const done = run(r.state, [
    { t: "verdict", seq: check.seq, verdict: "done" },
    { t: "turn-due", timer: "send" },
  ]);
  expect(sent(done.effects)).toEqual(["Rename this page."]);
});

test("a dropped text while Voice Mode is off changes nothing", () => {
  const off = initialVoiceState(true, "google");
  const r = voiceStep(off, { t: "g-dropped" }, 10_000);
  expect(r.state).toBe(off);
  expect(r.effects).toEqual([]);
});
