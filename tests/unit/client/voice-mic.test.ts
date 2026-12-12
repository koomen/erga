// Voice Mode's mic in the page (client/agent/voice.ts, frame()): the frames the browser gives go through the voice
// band and the meter, the filter's state carries from one frame to the next, and a new mic starts quiet; a text the
// server dropped takes its interim out of the box. Driven through
// mountVoice with a stand-in page, mic and voice socket (no browser): what it sends on the socket is what counts.

import { afterAll, beforeAll, expect, test } from "bun:test";

/** A stand-in element: any property is there; listeners are kept, so a test can click. */
function fake(): any {
  const store: Record<PropertyKey, unknown> = {};
  const on: Record<string, ((e?: unknown) => void)[]> = {};
  store.addEventListener = (type: string, f: (e?: unknown) => void) => (on[type] ??= []).push(f);
  store.fire = (type: string) => on[type]?.forEach((f) => f({ preventDefault() {}, stopPropagation() {} }));
  return new Proxy(function () {}, {
    get: (_, k) => (k == Symbol.toPrimitive ? () => "" : k == "then" ? undefined : k in store ? store[k] : (store[k] = fake())),
    set: (_, k, v) => ((store[k] = v), true),
    apply: () => fake(),
  });
}

const made: any[] = [];
const sockets: { sent: string[]; onmessage?: (e: { data: string }) => void; readyState: number; close(): void }[] = [];
let process: ((e: { inputBuffer: { getChannelData(): Float32Array } }) => void) | null = null;
let mics = 0;
const timers = new Set<ReturnType<typeof setTimeout>>();
const kept: Record<string, unknown> = {};

beforeAll(() => {
  const g = globalThis as Record<string, unknown>;
  for (const k of ["document", "window", "navigator", "location", "WebSocket", "AudioContext"]) kept[k] = g[k];
  const doc = fake();
  doc.createElement = () => {
    const el = fake();
    made.push(el);
    return el;
  };
  doc.hidden = false;
  g.document = doc;
  const win = fake();
  win.setTimeout = (f: () => void, ms: number) => {
    const t = setTimeout(f, ms);
    timers.add(t);
    return t;
  };
  win.clearTimeout = (t: ReturnType<typeof setTimeout>) => clearTimeout(t);
  g.window = win;
  g.navigator = {
    language: "en-US",
    mediaDevices: { getUserMedia: async () => (mics++, { getTracks: () => [{ stop() {} }] }) },
  };
  g.location = { href: "http://erga.test/d/x" };
  g.WebSocket = Object.assign(
    function (this: (typeof sockets)[number]) {
      this.sent = [];
      this.readyState = 1;
      this.close = () => void (this.readyState = 3);
      (this as unknown as { send(s: string): void }).send = (s: string) => this.sent.push(s);
      sockets.push(this);
    },
    { OPEN: 1 }
  );
  g.AudioContext = function () {
    return {
      createScriptProcessor: () => {
        const proc = { connect() {}, disconnect() {} } as Record<string, unknown>;
        Object.defineProperty(proc, "onaudioprocess", { set: (f) => (process = f) });
        return proc;
      },
      createMediaStreamSource: () => ({ connect() {} }),
      destination: {},
      close: async () => {},
    };
  };
});

afterAll(() => {
  for (const t of timers) clearTimeout(t);
  Object.assign(globalThis, kept);
});

/** The frames of a sound (16 kHz, 1024 samples each), as the browser gives them. */
async function play(sound: (i: number) => number, seconds: number) {
  for (let f = 0; f < (16000 * seconds) / 1024; f++) {
    const samples = Float32Array.from({ length: 1024 }, (_, j) => sound(f * 1024 + j));
    process!({ inputBuffer: { getChannelData: () => samples } });
  }
}
const quiet = (i: number) => Math.sin(i * 12.9898) * 0.002;
const hum = (i: number) => Math.sin((2 * Math.PI * 120 * i) / 16000) * 0.9 + quiet(i);
const voice = (i: number) =>
  [220, 440, 660, 880, 1320, 2200].reduce((a, hz, k) => a + Math.sin((2 * Math.PI * hz * i) / 16000) * (0.05 / (k + 1)), 0);
const starts = () => sockets.at(-1)!.sent.filter((m) => m == '{"start":true}').length;

/** Voice Mode on (the button), Google ready, the mic open. */
async function on(button: any) {
  button.fire("click");
  const ws = sockets.at(-1)!;
  ws.onmessage!({ data: JSON.stringify({ ready: true, pause: 1 }) });
  for (let i = 0; i < 20 && !process; i++) await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
}

test("the page's mic: a loud hum never opens an activity, a voice does; the filter carries between frames; a new mic starts quiet", async () => {
  const { mountVoice } = await import("../../../client/agent/voice");
  const input = fake();
  input.value = "";
  mountVoice({
    form: fake(),
    field: fake(),
    input,
    sendBtn: fake(),
    send() {},
    onInput() {},
    hint() {},
    clearVoiceHint() {},
    lastReply: () => "",
  });
  const button = made.find((el) => el.id == "agent-voice");
  await on(button);
  expect(mics).toBe(1);
  // A hum near full scale (the browser's gain raised one in Chrome), frame after frame: never an activity. Plain
  // loudness, or a filter that starts again at each frame, opens one.
  await play(quiet, 1);
  await play(hum, 3);
  expect(starts()).toBe(0);
  // A voice opens one.
  await play(quiet, 1);
  await play(voice, 0.5);
  expect(starts()).toBe(1);
  // Voice Mode off while the voice goes on, and on again: the new mic starts quiet, so the same voice opens an
  // activity on the new socket (a meter kept from the old mic would still say loud, and nothing would open).
  button.fire("click");
  process = null;
  await on(button);
  expect([mics, sockets.length]).toEqual([2, 2]);
  await play(voice, 0.5);
  expect(starts()).toBe(1);
  // Google's interim shows in the box; the server drops its final (it couldn't be speech): the box is empty again.
  const ws = sockets.at(-1)!;
  ws.onmessage!({ data: JSON.stringify({ text: "Draft 1 I want to make a tool", final: false }) });
  expect(input.value).toBe("Draft 1 I want to make a tool");
  ws.onmessage!({ data: JSON.stringify({ dropped: true }) });
  expect(input.value).toBe("");
});
