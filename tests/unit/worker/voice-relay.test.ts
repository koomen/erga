// The voice relay (worker/voice.ts) on fake sockets: the Google key never reaches the page, whatever Google or the
// network says (a refusal's body, a close's reason, an error's message, the check's error all may name it), and it
// goes to Google in a header, not in the address. The page gets "off" (the browser's own speech) for each way the
// connection to Google can fail: no key, a fetch that throws, an answer with no socket (a host whose fetch can't
// upgrade), a close before Google is ready.

import { expect, spyOn, test } from "bun:test";
import { joinVoice, type Connect, type Sock } from "../../../worker/voice.ts";
import type { VoiceSetup } from "../../../agents/person/voice.ts";

const KEY = "AIzaSyTESTabcdefghijklmnop0123456789";

class FakeSock implements Sock {
  sent: string[] = [];
  closed: { code?: number; reason?: string } | null = null;
  private on: Record<string, ((e: { data?: unknown; code?: number; reason?: string }) => void)[]> = {};
  accept() {}
  send(s: string) {
    this.sent.push(s);
  }
  close(code?: number, reason?: string) {
    this.closed = { code, reason };
  }
  addEventListener(type: string, f: (e: { data?: unknown; code?: number; reason?: string }) => void) {
    (this.on[type] ??= []).push(f);
  }
  emit(type: string, e: { data?: unknown; code?: number; reason?: string }) {
    for (const f of this.on[type] ?? []) f(e);
  }
}

const setup = (over: Partial<VoiceSetup> = {}): VoiceSetup => ({
  key: KEY,
  reason: "",
  pauseSeconds: 1.2,
  check: async () => ({ error: `API key not valid: ${KEY}` }),
  ...over,
});
const settle = () => new Promise((r) => setTimeout(r, 0));
/** Waits for `ok`, up to 1 s. */
async function until(ok: () => boolean) {
  for (let i = 0; i < 100 && !ok(); i++) await settle();
}
/** Everything the page got, as one text: the key, or its address-encoded form, must be in none of it. */
const pageSaw = (page: FakeSock) => page.sent.join("\n");
const keyIn = (text: string) => text.includes(KEY) || text.includes(encodeURIComponent(KEY)) || text.includes(KEY.slice(4, 20));

test("the key goes to Google in a header, not the address; a working connection relays text and audio", async () => {
  const page = new FakeSock();
  const up = new FakeSock();
  let asked: { url: string; headers: Record<string, string> } | null = null;
  const connect: Connect = async (url, init) => {
    asked = { url, headers: init.headers };
    return { status: 101, webSocket: up, text: async () => "" };
  };
  joinVoice(page, setup(), connect);
  await settle();
  expect(asked!.url).not.toContain(KEY);
  expect(asked!.headers["x-goog-api-key"]).toBe(KEY);
  expect(JSON.parse(up.sent[0]).setup.model).toBe("models/gemini-transcribe-live-1");
  up.emit("message", { data: JSON.stringify({ setupComplete: {} }) });
  await settle();
  expect(JSON.parse(page.sent.at(-1)!)).toEqual({ ready: true, pause: 1.2 });
  page.emit("message", { data: JSON.stringify({ audio: "AAAA" }) });
  expect(JSON.parse(up.sent.at(-1)!)).toEqual({ realtimeInput: { audio: { data: "AAAA", mimeType: "audio/pcm;rate=16000" } } });
  up.emit("message", { data: JSON.stringify({ serverContent: { inputTranscription: { text: "Hi." } } }) });
  await settle();
  expect(JSON.parse(page.sent.at(-1)!)).toEqual({ text: "Hi.", final: true });
  // The check's error names the key: the page gets it masked.
  page.emit("message", { data: JSON.stringify({ check: { seq: 3, text: "Hi.", last: "" } }) });
  await settle();
  expect(JSON.parse(page.sent.at(-1)!).seq).toBe(3);
  expect(keyIn(pageSaw(page))).toBe(false);
});

test("Google's frames come as Blobs (workerd's fetch upgrade): read in order, ready, then the text heard", async () => {
  const page = new FakeSock();
  const up = new FakeSock();
  joinVoice(page, setup(), async () => ({ status: 101, webSocket: up, text: async () => "" }));
  await settle();
  const blob = (m: object) => new Blob([JSON.stringify(m)]);
  // The first frame is slower to read than the ones after it: they still reach the page after it.
  const slow = (m: object) =>
    new ReadableStream({ start: (c) => void setTimeout(() => (c.enqueue(new TextEncoder().encode(JSON.stringify(m))), c.close()), 20) });
  up.emit("message", { data: slow({ setupComplete: {} }) });
  up.emit("message", { data: blob({ serverContent: { interimInputTranscription: { text: "Add a" } } }) });
  up.emit("message", { data: blob({ serverContent: { inputTranscription: { text: "Add a heading.", languageCode: "en" } } }) });
  await until(() => page.sent.length == 3);
  expect(page.sent.map((m) => JSON.parse(m))).toEqual([
    { ready: true, pause: 1.2 },
    { text: "Add a", final: false },
    { text: "Add a heading.", final: true },
  ]);
});

test("a transcription that can't be speech never reaches the page, only that one was dropped; the logs say each final's length, and a dropped one's, not its words", async () => {
  const logs = spyOn(console, "log").mockImplementation(() => {});
  const page = new FakeSock();
  const up = new FakeSock();
  joinVoice(page, setup(), async () => ({ status: 101, webSocket: up, text: async () => "" }));
  await settle();
  const said = (m: object) => up.emit("message", { data: JSON.stringify({ serverContent: m }) });
  up.emit("message", { data: JSON.stringify({ setupComplete: {} }) });
  said({ interimInputTranscription: { text: "*   *Draft 1 (Mental):*" } });
  said({ inputTranscription: { text: '*   *Draft 1 (Mental):* "I want to make a tool' } });
  said({ inputTranscription: { text: "Add a heading." } });
  await until(() => page.sent.length == 4);
  await settle();
  const logged = logs.mock.calls.map((c) => String(c[0]));
  logs.mockRestore();
  // The page hears that a text was dropped (not what it was): its activity's interim goes with it.
  expect(page.sent.map((m) => JSON.parse(m))).toEqual([
    { ready: true, pause: 1.2 },
    { dropped: true },
    { dropped: true },
    { text: "Add a heading.", final: true },
  ]);
  expect(logged.filter((l) => !l.startsWith("voice: Google's first message"))).toEqual([
    "voice: Google's interim couldn't be speech (23 characters): dropped",
    "voice: Google's final couldn't be speech (46 characters): dropped",
    "voice: Google's final: 14 characters",
  ]);
});

test("each check's answer and its time go to the logs, the key masked", async () => {
  const logs = spyOn(console, "log").mockImplementation(() => {});
  const page = new FakeSock();
  const up = new FakeSock();
  let n = 0;
  const answers = [
    { verdict: "more" as const, by: "Gemini Decision 2" as const },
    { error: `This model is currently experiencing high demand (${KEY}).` },
  ];
  joinVoice(page, setup({ check: async () => answers[n++] }), async () => ({ status: 101, webSocket: up, text: async () => "" }));
  await settle();
  page.emit("message", { data: JSON.stringify({ check: { seq: 1, text: "Let's move security phase 2 to", last: "" } }) });
  page.emit("message", { data: JSON.stringify({ check: { seq: 2, text: "Let's move security phase 2 to", last: "" } }) });
  await settle();
  const logged = logs.mock.calls.map((c) => String(c[0]));
  logs.mockRestore();
  expect(logged.find((l) => l.startsWith("voice: check 1: "))).toMatch(/^voice: check 1: more by Gemini Decision 2 in \d+ ms$/);
  expect(logged.find((l) => l.startsWith("voice: check 2: "))).toMatch(
    /^voice: check 2: error in \d+ ms: This model is currently experiencing high demand \(\[the key\]\)\.$/
  );
});

test("the key never reaches the page or the logs: a fetch that throws, a refusal's body, a close's reason", async () => {
  const logs = spyOn(console, "log").mockImplementation(() => {});
  const thrown = new FakeSock();
  joinVoice(thrown, setup(), async () => {
    throw new Error(`fetch failed for https://example.com/ws?key=${encodeURIComponent(KEY)} (${KEY})`);
  });
  await settle();

  const refused = new FakeSock();
  joinVoice(refused, setup(), async () => ({
    status: 400,
    webSocket: null,
    text: async () => `{"error":{"message":"API key not valid. Please pass a valid API key.","key":"${KEY}"}}`,
  }));
  await settle();

  const closed = new FakeSock();
  const up = new FakeSock();
  joinVoice(closed, setup(), async () => ({ status: 101, webSocket: up, text: async () => "" }));
  await settle();
  up.emit("close", { code: 1007, reason: `API key ${KEY} is not valid` });

  // A long body cut short: the cut must not fall inside the key.
  const cut = new FakeSock();
  joinVoice(cut, setup(), async () => ({ status: 403, webSocket: null, text: async () => `${"x".repeat(280)}${KEY}` }));
  await settle();

  for (const page of [thrown, refused, closed, cut]) {
    const off = JSON.parse(page.sent[0]);
    expect(off.error).toBe(true);
    expect(typeof off.off).toBe("string");
    expect(keyIn(pageSaw(page))).toBe(false);
    expect(keyIn(page.closed?.reason ?? "")).toBe(false);
  }
  // Masked, the reason still says what went wrong.
  expect(JSON.parse(refused.sent[0]).off).toContain("API key not valid");
  // The Workers logs say it too, masked: Google's first message (the whole key inside the line's 300 characters)...
  up.emit("message", { data: `{"error":"${"x".repeat(200)}${KEY}"}` });
  // ...and a close whose reason the cut at 300 splits inside the key, 20 of its characters before the cut: masked first.
  const up2 = new FakeSock();
  joinVoice(new FakeSock(), setup(), async () => ({ status: 101, webSocket: up2, text: async () => "" }));
  await settle();
  up2.emit("close", { code: 1007, reason: `${"x".repeat(252)}${KEY}` });
  await settle();
  // ...and a frame that can't be read, whose error names the key.
  const up3 = new FakeSock();
  joinVoice(new FakeSock(), setup(), async () => ({ status: 101, webSocket: up3, text: async () => "" }));
  await settle();
  up3.emit("message", { data: new ReadableStream({ start: (c) => c.error(new Error(`bad frame for ${KEY}`)) }) });
  await settle();
  const logged = logs.mock.calls.map((c) => String(c[0])).join("\n");
  logs.mockRestore();
  expect(logged).toContain("voice: off: Google refused the connection (400)");
  expect(logged).toContain("voice: Google closed (1007: API key [the key] is not valid)");
  expect(logged).toContain(`voice: Google closed (1007: ${"x".repeat(252)}`);
  expect(logged).toContain("voice: a message from Google couldn't be read: bad frame for [the key]");
  expect(keyIn(logged)).toBe(false);
});

test("the key never reaches the page after Google is ready: a close's reason", async () => {
  const page = new FakeSock();
  const up = new FakeSock();
  joinVoice(page, setup(), async () => ({ status: 101, webSocket: up, text: async () => "" }));
  await settle();
  up.emit("message", { data: JSON.stringify({ setupComplete: {} }) });
  up.emit("close", { code: 1011, reason: `quota for ${KEY} exceeded` });
  await settle();
  expect(page.sent.length).toBe(2);
  expect(keyIn(pageSaw(page))).toBe(false);
});

test('a key with + / " \\ in it never reaches the page: not as it is, address-encoded or JSON-escaped', async () => {
  const odd = 'AIza+TEST/key"quote\\back';
  const forms = [odd, encodeURIComponent(odd), JSON.stringify(odd).slice(1, -1)];
  expect(new Set(forms).size).toBe(3);
  const page = new FakeSock();
  joinVoice(page, setup({ key: odd }), async () => {
    throw new Error(`fetch failed: ${forms.join(" ")}`);
  });
  await settle();
  // The page gets JSON, where the key as it is shows JSON-escaped: each form is masked on its own.
  const saw = pageSaw(page);
  expect(JSON.parse(page.sent[0]).off).toBe("Couldn't reach Google: fetch failed: [the key] [the key] [the key]");
  for (const f of [...forms, encodeURIComponent(odd).slice(4)]) expect(saw).not.toContain(f);
});

test("a host whose fetch can't upgrade to Google (an answer with no socket) is off: the browser's own speech", async () => {
  const page = new FakeSock();
  joinVoice(page, setup(), async () => ({ status: 200, webSocket: null, text: async () => "" }));
  await settle();
  expect(JSON.parse(page.sent[0])).toEqual({
    off: "Google refused the connection (200): this server's fetch gave no socket",
    error: true,
  });
  expect(page.closed).not.toBeNull();
});

test("with no key, the page is off at once, quietly, and nothing is fetched", async () => {
  const page = new FakeSock();
  let fetched = false;
  joinVoice(page, setup({ key: null, reason: "Gemini 4 Hydrogen has no key to run it now" }), async () => {
    fetched = true;
    return { status: 500, webSocket: null, text: async () => "" };
  });
  await settle();
  expect(fetched).toBe(false);
  expect(JSON.parse(page.sent[0])).toEqual({ off: "Gemini 4 Hydrogen has no key to run it now", error: false });
});
