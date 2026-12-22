// The owner of a page's live socket (client/live/socket.ts): when it tries again after its socket closed. The phase
// itself is shared/socket-phase.ts's (tests/unit/shared/socket-phases.test.ts); this holds what the owner says to it.

import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { liveSocket } from "../../../client/live/socket";

class FakeSocket {
  static OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;
  onclose: ((e: CloseEvent) => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send(): void {}
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  close(code = 1006): void {
    if (this.readyState == 3) return;
    this.readyState = 3;
    this.onclose?.({ code } as CloseEvent);
  }
}

const KEYS = ["window", "location", "navigator", "WebSocket", "fetch"] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
const random = Math.random;
beforeEach(() => {
  FakeSocket.all = [];
  const set = (k: string, value: unknown) => Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  set("window", {});
  set("location", new URL("https://erga.example/documents"));
  set("navigator", { onLine: true });
  set("WebSocket", FakeSocket);
  set("fetch", async () => new Response(null, { status: 204 }));
  // (The wait's jitter at its middle: 500 ms the first time, 1000 the second.)
  Math.random = () => 0.5;
  jest.useFakeTimers();
});
afterEach(() => {
  jest.useRealTimers();
  Math.random = random;
  for (const k of KEYS) {
    if (saved[k]) Object.defineProperty(globalThis, k, saved[k]);
    else delete (globalThis as Record<string, unknown>)[k];
  }
});

// A live socket has no first exchange to wait for: it is ready as it opens, so each loss starts the count again.
// Without that, its waits grew with every drop, and after two drops one failed try could end it.
test("a live socket that drops is tried again after the first wait each time; one that does not open, after a longer one", () => {
  const news = liveSocket({ name: "news", path: "/api/news", message() {} });
  news.start();
  for (let i = 0; i < 4; i++) {
    expect(FakeSocket.all.length).toBe(i + 1);
    FakeSocket.all[i].open();
    FakeSocket.all[i].close();
    jest.advanceTimersByTime(510);
  }
  expect(FakeSocket.all.length).toBe(5);
  expect(FakeSocket.all[4].url).toBe("wss://erga.example/api/news");
  // It does not open: one more failed try, and the wait doubles.
  FakeSocket.all[4].close();
  jest.advanceTimersByTime(510);
  expect(FakeSocket.all.length).toBe(5);
  jest.advanceTimersByTime(500);
  expect(FakeSocket.all.length).toBe(6);
  news.stop();
});

test("a refused viewer socket checks sign-in without starting a second sign-in on the document path", () => {
  const checks: string[] = [];
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (url: string) => {
      checks.push(url);
      return new Response(null, { status: 401 });
    },
  });
  const viewer = liveSocket({ name: "view", path: "/d/abcd1234/api/room?watch=view", message() {} });
  let signingIn = true;
  Object.assign(window, { localStorage: { getItem: () => (signingIn ? String(Date.now() + 30_000) : null) } });
  viewer.start();
  FakeSocket.all[0].close();
  expect(checks).toEqual([]);
  signingIn = false;
  jest.advanceTimersByTime(1100);
  FakeSocket.all[1].close();
  viewer.stop();
  expect(checks).toEqual(["/api/news"]);
});
