// Oracles for client/live/socket.ts and client/shell/room.ts:
//   1. `client.live-socket.lifecycle`: virtual-clock + FakeWebSocket protocol law for liveSocket():
//      ws/wss + asUser(?user=) URL building, socketStep reconnect/backoff/stop/signed-out transitions,
//      single signedOut registration, stale-socket onopen/onclose isolation, send() open/closed/throw,
//      ping keepalive (open prime PING, 30 s periodic PING, 75 s silent close, heard reset & PONG filter),
//      and unopened-close X-Erga-Check: socket fetch (online, !out, 60 s throttle, body cancel).
//   2. `client.shell-room.events-and-tree`: differential real-vs-toy law for mountRoom():
//      connectionChanged (erga-listening removal, dedup, DELETED_NOTE on gone, connected getter) and
//      every socketEvent (hello first vs reconnect, stillHere chained moves/folder prefix/deleted fallback,
//      tree erga-tree dispatch & moved/deleted navigation without sibling false-matches, undoable, live,
//      name, versions, publishing, access, uploads, open dedup, and external file-edit).
// Imported by dev/oracles/client/client-editor-socket.oracle.test.ts.

import { Arbitrary, Schema } from "effect";
import { LIVE_SOCKET_PING_MS, liveSocket } from "../../../client/live/socket.ts";
import { ALB_IDLE_TIMEOUT_SECONDS } from "../../../deploy/hosts/aws/template-alb.ts";
import { mountRoom } from "../../../client/shell/room.ts";
import type { Shell } from "../../../client/shell/shell.ts";
import type { Hello } from "../../../contracts/http/document.ts";
import { DELETED_NOTE, PING, PONG } from "../../../contracts/room/socket.ts";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";

// client/shell/room.ts imports type Shell (which transitively references client/shell/alerts.ts -> window.ergaAgentPanel,
// whose global augmentation lives in client/agent/person-agent.ts under tsconfig.browser.json).
declare global {
  interface Window {
    ergaAgentPanel?: {
      ask(text: string, context: string | null): void;
      readonly off: string | null;
      readonly busy: boolean;
    };
  }
}

const BASE_NOW = 1_780_000_000_000;

async function settleMicro(n = 32): Promise<void> {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

function checkEq(bad: string[], label: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) != JSON.stringify(expected)) {
    bad.push(`${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
}

function makeClock() {
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  const origDateNow = Date.now;
  let now = BASE_NOW;
  let seq = 0;
  const tasks = new Map<number, { due: number; every: number | null; fn: () => void }>();

  const fakeSetTimeout = ((fn: () => void, ms = 0) => {
    const id = ++seq;
    tasks.set(id, { due: now + Math.max(0, Number(ms) || 0), every: null, fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  const fakeClearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    tasks.delete(id as unknown as number);
  }) as typeof clearTimeout;
  const fakeSetInterval = ((fn: () => void, ms = 0) => {
    const id = ++seq;
    const step = Math.max(1, Number(ms) || 1);
    tasks.set(id, { due: now + step, every: step, fn });
    return id as unknown as ReturnType<typeof setInterval>;
  }) as typeof setInterval;
  const fakeClearInterval = ((id: ReturnType<typeof setInterval>) => {
    tasks.delete(id as unknown as number);
  }) as typeof clearInterval;

  Object.defineProperty(globalThis, "setTimeout", { value: fakeSetTimeout, configurable: true, writable: true });
  Object.defineProperty(globalThis, "clearTimeout", { value: fakeClearTimeout, configurable: true, writable: true });
  Object.defineProperty(globalThis, "setInterval", { value: fakeSetInterval, configurable: true, writable: true });
  Object.defineProperty(globalThis, "clearInterval", { value: fakeClearInterval, configurable: true, writable: true });
  Date.now = () => now;

  return {
    now: () => now,
    advance: async (ms: number) => {
      const target = now + ms;
      for (let fired = 0; ; fired++) {
        if (fired > 500) throw new Error("virtual clock timer loop");
        let nextId = -1;
        let nextDue = Infinity;
        for (const [id, t] of tasks) {
          if (t.due <= target && (t.due < nextDue || (t.due == nextDue && id < nextId))) {
            nextDue = t.due;
            nextId = id;
          }
        }
        if (nextId < 0) break;
        const entry = tasks.get(nextId)!;
        if (entry.every != null) entry.due += entry.every;
        else tasks.delete(nextId);
        now = entry.every != null ? entry.due - entry.every : entry.due;
        entry.fn();
        await settleMicro(16);
      }
      now = target;
      await settleMicro(16);
    },
    restore: () => {
      Date.now = origDateNow;
      Object.defineProperty(globalThis, "setTimeout", { value: origSetTimeout, configurable: true, writable: true });
      Object.defineProperty(globalThis, "clearTimeout", { value: origClearTimeout, configurable: true, writable: true });
      Object.defineProperty(globalThis, "setInterval", { value: origSetInterval, configurable: true, writable: true });
      Object.defineProperty(globalThis, "clearInterval", { value: origClearInterval, configurable: true, writable: true });
    },
  };
}

function makeStubGlobals(keys: readonly string[]) {
  const saved = Object.fromEntries(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  return {
    set: (k: string, value: unknown) => Object.defineProperty(globalThis, k, { value, configurable: true, writable: true }),
    restore: () => {
      for (const k of keys) {
        const desc = saved[k];
        if (desc) Object.defineProperty(globalThis, k, desc);
        else delete (globalThis as Record<string, unknown>)[k];
      }
    },
  };
}

// ============================================================================
// Law 1: client/live/socket.ts
// ============================================================================

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static all: FakeWebSocket[] = [];

  readonly url: string;
  readyState = FakeWebSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  readonly sent: string[] = [];
  closeCalls = 0;
  throwOnSend = false;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.all.push(this);
  }
  send(data: string) {
    if (this.throwOnSend) throw new Error("ws send failed");
    this.sent.push(data);
  }
  close() {
    this.closeCalls++;
    this.readyState = FakeWebSocket.CLOSED;
  }
  triggerOpen() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }
  triggerMessage(data: string) {
    this.onmessage?.({ data } as MessageEvent);
  }
  triggerClose(code = 1006) {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code });
  }
}

type SocketScenario = "urlProtocolPingKeepaliveAndSend" | "reconnectBackoffStaleSocketAndStop" | "unopenedCheckThrottleAndSignOut";

async function runSocketScenario(scenario: SocketScenario): Promise<string[]> {
  const bad: string[] = [];
  const mount = (opts: { protocol?: string; host?: string; search?: string; onLine?: boolean } = {}) => {
    FakeWebSocket.all = [];
    const clock = makeClock();
    const origRand = Math.random;
    Math.random = () => 0.5; // deterministic backoff = Math.min(10000, 500*2^n) * 1.0
    const globals = makeStubGlobals(["WebSocket", "window", "location", "navigator", "fetch"]);
    let online = opts.onLine ?? true;
    const connLog: [string, string | null, string | null | undefined][] = [];
    const signOutFns: (() => void)[] = [];
    const checkFetches: { url: string; credentials?: string; header: string | null; canceled: boolean }[] = [];

    globals.set("WebSocket", FakeWebSocket);
    globals.set("location", {
      protocol: opts.protocol ?? "https:",
      host: opts.host ?? "app.example.com",
      search: opts.search ?? "",
    });
    globals.set("navigator", {
      get onLine() {
        return online;
      },
    });
    globals.set("window", {
      ergaLive: {
        connection(name: string, state: string | null, note?: string | null) {
          connLog.push([name, state, note]);
        },
        signedOut(fn: () => void) {
          signOutFns.push(fn);
        },
      },
    });
    globals.set("fetch", async (url: string, init?: RequestInit) => {
      const rec = {
        url: String(url),
        credentials: init?.credentials,
        header: new Headers(init?.headers).get("X-Erga-Check"),
        canceled: false,
      };
      checkFetches.push(rec);
      return {
        body: {
          cancel: async () => {
            rec.canceled = true;
          },
        },
      };
    });

    return {
      clock,
      connLog,
      signOutFns,
      checkFetches,
      setOnline: (v: boolean) => {
        online = v;
      },
      triggerSignOut: () => {
        for (const fn of [...signOutFns]) fn();
      },
      restore: () => {
        Math.random = origRand;
        globals.restore();
        clock.restore();
      },
    };
  };

  if (scenario == "urlProtocolPingKeepaliveAndSend") {
    const env = mount({ protocol: "https:", host: "app.example.com", search: "?user=ada" });
    try {
      const ups: FakeWebSocket[] = [];
      const msgs: string[] = [];
      const sock = liveSocket({
        name: "live",
        path: "/api/live?v=1",
        ping: true,
        up: (ws) => ups.push(ws as unknown as FakeWebSocket),
        message: (e) => msgs.push(String(e.data)),
      });

      // send() before start -> false
      checkEq(bad, "send-before-start", sock.send("x"), false);
      sock.start();
      const ws = FakeWebSocket.all[0]!;
      checkEq(bad, "wss-url-with-asUser", ws.url, "wss://app.example.com/api/live?v=1&user=ada");
      // send() while CONNECTING -> false
      checkEq(bad, "send-while-connecting", sock.send("x"), false);

      // Periodic 15s ping (below ALB 25s idle timeout) while NOT open is a no-op!
      checkEq(bad, "ping-below-alb-idle", LIVE_SOCKET_PING_MS < ALB_IDLE_TIMEOUT_SECONDS * 1000, true);
      await env.clock.advance(15_000);
      checkEq(bad, "no-ping-before-open", ws.sent, []);

      // Open primes workerd hibernatable socket with PING, calls up(ws), reports "up".
      ws.triggerOpen();
      checkEq(bad, "open-primed-ping-and-up", [ws.sent, ups.length, env.connLog.at(-1)], [[PING], 1, ["live", "up", undefined]]);
      checkEq(bad, "send-when-open", [sock.send("hello"), ws.sent.at(-1)], [true, "hello"]);

      // send() catching throw -> false
      ws.throwOnSend = true;
      checkEq(bad, "send-throw-false", sock.send("boom"), false);
      ws.throwOnSend = false;

      // Exact 15s ping boundary: not yet at +14_999ms, fires at +15_000ms.
      await env.clock.advance(14_999);
      checkEq(bad, "no-early-ping-before-15s", ws.sent.filter((s) => s == PING).length, 1);
      await env.clock.advance(1); // t=30s: sends PING
      checkEq(bad, "ping-at-15s", ws.sent.filter((s) => s == PING).length, 2);
      await env.clock.advance(15_000); // t=45s
      ws.triggerMessage(PONG);
      ws.triggerMessage("payload-1"); // heard = 45_000
      checkEq(bad, "pong-filtered-msg-delivered", msgs, ["payload-1"]);

      // Exact boundary: interval ticks at 60s, 75s, 90s, 105s, 120s (delta=75_000 == 75_000, NOT > 75_000) -> stays open!
      await env.clock.advance(75_000); // t=120s, delta === 75_000
      checkEq(bad, "still-open-at-exact-75s-silent", ws.closeCalls, 0);
      await env.clock.advance(15_000); // t=135s, delta=90_000 > 75_000 -> closes silent socket!
      checkEq(bad, "closed-after-75s-silent", ws.closeCalls, 1);
      ws.triggerClose(1006);
      await settleMicro(16);
      // Since ws HAD opened (opened = true), closing it must NOT fire X-Erga-Check!
      checkEq(bad, "no-check-after-opened-close", env.checkFetches.length, 0);
      // Closing clears the ping interval so advancing further sends nothing on closed ws.
      const sentBefore = ws.sent.length;
      await env.clock.advance(60_000);
      checkEq(bad, "ping-interval-cleared-on-close", ws.sent.length, sentBefore);
      sock.stop();
    } finally {
      env.restore();
    }
    return bad;
  }

  if (scenario == "reconnectBackoffStaleSocketAndStop") {
    const env = mount({ protocol: "http:", host: "localhost:3000", search: "" });
    try {
      const ups: number[] = [];
      const sock = liveSocket({
        name: "rows",
        path: "/api/rows",
        rules: { final: { 4404: "gone" } },
        up: () => ups.push(FakeWebSocket.all.length),
        message: () => {},
        ended: (why) => `ended:${why}`,
      });
      sock.start();
      const ws1 = FakeWebSocket.all[0]!;
      checkEq(bad, "http-uses-ws-no-ping", [ws1.url, ws1.sent], ["ws://localhost:3000/api/rows", []]);
      ws1.triggerOpen();
      // With ping disabled, advancing past 30s sends zero PING frames.
      await env.clock.advance(35_000);
      checkEq(bad, "no-ping-when-disabled", ws1.sent, []);

      // Transient close -> "down", schedules backoff retry (tries=0 -> 500ms at Math.random()=0.5).
      ws1.triggerClose(1006);
      checkEq(bad, "down-on-transient-close", env.connLog.at(-1), ["rows", "down", undefined]);
      // Calling start() while in backoff is a no-op and MUST NOT clear the pending retry timer!
      sock.start();
      await env.clock.advance(499);
      checkEq(bad, "no-retry-at-499ms", FakeWebSocket.all.length, 1);
      await env.clock.advance(1);
      checkEq(bad, "retried-at-500ms", FakeWebSocket.all.length, 2);
      const ws2 = FakeWebSocket.all[1]!;

      // Stale events from ws1 are ignored (must neither call up() nor transition/end ws2)!
      const logBeforeStale = env.connLog.length;
      ws1.triggerOpen();
      ws1.triggerClose(4404);
      checkEq(bad, "stale-ws1-ignored", [ups.length, FakeWebSocket.all.length, env.connLog.length], [1, 2, logBeforeStale]);

      // ws2 opens (ups -> 2) then receives permanent close code 4404 -> "gone" with ended("gone") note, NO retry!
      ws2.triggerOpen();
      checkEq(bad, "ws2-opened-after-stale-ws1", ups.length, 2);
      ws2.triggerClose(4404);
      checkEq(bad, "permanent-end-note", env.connLog.at(-1), ["rows", "gone", "ended:gone"]);
      await env.clock.advance(10_000);
      checkEq(bad, "no-retry-after-permanent-end", FakeWebSocket.all.length, 2);

      // Restarting after permanent end requires stop() -> start(); stop() while in backoff MUST clear retry timer!
      // Verify old timer doesn't fire early into a subsequent backoff window:
      // ws3 closes at T -> backoff due at T+500; advance 200ms -> stop() -> start() -> ws4 closes at T+200 -> new backoff due at T+700.
      // At T+500 (advance 300ms), stale ws3 timer would fire if clearTimeout(retry) were skipped!
      sock.stop();
      sock.start();
      const ws3 = FakeWebSocket.all[2]!;
      ws3.triggerOpen();
      ws3.triggerClose(1006); // backoff #1 due at +500
      await env.clock.advance(200);
      sock.stop();
      checkEq(bad, "stop-reports-null", env.connLog.at(-1), ["rows", null, undefined]);
      sock.start();
      const ws4 = FakeWebSocket.all[3]!;
      ws4.triggerOpen();
      ws4.triggerClose(1006); // backoff #2 due at +500 from now (+700 total)
      await env.clock.advance(300); // +500 from ws3 close -> must NOT reconnect yet!
      checkEq(bad, "stop-cleared-backoff-timer", FakeWebSocket.all.length, 4);
      await env.clock.advance(200); // +500 from ws4 close -> reconnects now!
      checkEq(bad, "new-backoff-timer-fired", FakeWebSocket.all.length, 5);

      // Stop while OPEN -> closes active socket and ignores its subsequent onclose.
      const ws5 = FakeWebSocket.all[4]!;
      ws5.triggerOpen();
      sock.stop();
      checkEq(bad, "stop-closed-active-ws", ws5.closeCalls, 1);
      const logLen = env.connLog.length;
      ws5.triggerClose(1000);
      checkEq(bad, "onclose-after-stop-ignored", env.connLog.length, logLen);
    } finally {
      env.restore();
    }
    return bad;
  }

  // unopenedCheckThrottleAndSignOut
  const env = mount({ protocol: "https:", host: "app.example.com", search: "?user=bob", onLine: true });
  try {
    const sock = liveSocket({
      name: "agent",
      path: "/api/agent",
      rules: { final: { 4401: "signed-out", 4403: "denied" } },
      message: () => {},
      ended: (why) => `why:${why}`,
    });
    sock.start();
    // First start() registers signedOut immediately (`!hears`), second start() does NOT double-register.
    checkEq(bad, "signedOut-registered-on-first-start", env.signOutFns.length, 1);
    sock.start();
    checkEq(bad, "single-signedOut-registration", env.signOutFns.length, 1);

    // 1. Unopened close while online triggers X-Erga-Check: socket fetch with credentials: same-origin & cancels body!
    const ws1 = FakeWebSocket.all[0]!;
    ws1.triggerClose(1006); // asked = BASE_NOW
    await settleMicro(24);
    checkEq(bad, "unopened-check-fetch", env.checkFetches, [
      { url: "/api/agent?user=bob", credentials: "same-origin", header: "socket", canceled: true },
    ]);

    // 2. Second unopened close at EXACTLY +60_000 ms (Date.now() - asked == 60_000, NOT > 60_000) is still throttled!
    await env.clock.advance(60_000);
    const ws2 = FakeWebSocket.all[1]!;
    ws2.triggerClose(1006);
    await settleMicro(16);
    checkEq(bad, "check-throttled-at-exact-60s", env.checkFetches.length, 1);

    // 3. Offline unopened close after > 60s does NOT send check fetch!
    env.setOnline(false);
    await env.clock.advance(1000); // backoff tries=1 -> 1000ms -> connects ws3 at +61_000ms
    const ws3 = FakeWebSocket.all[2]!;
    ws3.triggerClose(1006);
    await settleMicro(16);
    checkEq(bad, "no-check-when-offline", env.checkFetches.length, 1);

    // 4. Online unopened close after > 60s DOES send second check fetch!
    env.setOnline(true);
    await env.clock.advance(2000); // backoff tries=2 -> 2000ms -> connects ws4 at +63_000ms
    const ws4 = FakeWebSocket.all[3]!;
    ws4.triggerClose(1006);
    await settleMicro(16);
    checkEq(bad, "check-fires-after-60s-online", env.checkFetches.length, 2);

    // 5. Sign-out fires while in backoff -> sets out=true, cancels retry, sends connection(name, null) (not "gone")!
    env.triggerSignOut();
    checkEq(bad, "signout-clears-connection", env.connLog.at(-1), ["agent", null, undefined]);
    const countAfterOut = FakeWebSocket.all.length;
    await env.clock.advance(30_000);
    checkEq(bad, "no-reconnect-after-signout", FakeWebSocket.all.length, countAfterOut);

    // 6. Unopened close while already signed out (out == true) must NOT fire X-Erga-Check fetch and must end with null!
    const checksBefore = env.checkFetches.length;
    await env.clock.advance(70_000);
    sock.stop();
    sock.start();
    const wsAfterOut = FakeWebSocket.all.at(-1)!;
    checkEq(bad, "new-socket-after-stop-start", FakeWebSocket.all.length, countAfterOut + 1);
    wsAfterOut.triggerClose(1006);
    await settleMicro(16);
    checkEq(bad, "no-check-when-signed-out", env.checkFetches.length, checksBefore);
    checkEq(bad, "closed-while-out-ends-null", env.connLog.at(-1), ["agent", null, undefined]);
    await env.clock.advance(10_000);
    checkEq(bad, "no-retry-after-closed-while-out", FakeWebSocket.all.length, countAfterOut + 1);
  } finally {
    env.restore();
  }
  return bad;
}

defineOracle<{ scenario: SocketScenario }, { scenario: SocketScenario }, null>({
  id: "client.live-socket.lifecycle",
  owns: ["client/live/socket.ts"],
  law: {
    id: "client.live-socket.lifecycle.law",
    statement:
      "liveSocket builds ws/wss URLs via asUser, runs socketStep reconnect/backoff/stop/signed-out transitions cleanly (ignoring stale sockets and double-registering signedOut once), primes and maintains 15 s PING keepalive (below ALB 25 s idle timeout) with 75 s silent close and PONG filtering, guards send() on OPEN state and throws, and throttles unopened-close X-Erga-Check: socket fetches to once per 60 s while online and signed in.",
    authority: "client/live/socket.ts",
  },
  histories: {
    fixed: [
      { name: "url-protocol-ping-keepalive-and-send", history: { scenario: "urlProtocolPingKeepaliveAndSend" } },
      { name: "reconnect-backoff-stale-socket-and-stop", history: { scenario: "reconnectBackoffStaleSocketAndStop" } },
      { name: "unopened-check-throttle-and-sign-out", history: { scenario: "unopenedCheckThrottleAndSignOut" } },
    ],
  },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: async (h, obs) => obs("failures", await runSocketScenario(h.scenario)) }],
  check: (_h, trace) => {
    const f = (trace.find((o: Observation) => o.checkpoint == "failures")?.value as string[] | undefined) ?? ["missing"];
    return f.length ? violation("client.live-socket.lifecycle.law", "failures", f.join("; "), { actual: f, expected: [] }) : pass;
  },
  calibrations: [
    {
      name: "catches-reconnect-after-signout",
      law: "client.live-socket.lifecycle.law",
      difference: /no-reconnect-after-signout/,
      history: "unopened-check-throttle-and-sign-out",
      corrupt: (t) => t.map((o) => (o.checkpoint == "failures" ? { ...o, value: ["no-reconnect-after-signout: got 5, expected 4"] } : o)),
    },
  ],
  determinism: true,
});

// ============================================================================
// Law 2: client/shell/room.ts (differential real-vs-toy)
// ============================================================================

const PagePathSchema = Schema.Literals(["index.html", "docs/a.html", "docs/sub/b.html", "docs2/a.html", "docs2/c.html"]);
const RoomOpSchema = Schema.Union([
  Schema.Struct({ t: Schema.Literal("conn"), status: Schema.Literals(["up", "down", "gone"]) }),
  Schema.Struct({
    t: Schema.Literal("hello"),
    entries: Schema.Array(PagePathSchema).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
    moved: Schema.Literals(["none", "direct", "folder", "chain", "siblingOnly"]),
    hasRecent: Schema.Boolean,
    hasName: Schema.Boolean,
  }),
  Schema.Struct({
    t: Schema.Literal("tree"),
    kind: Schema.Literals(["none", "moveExact", "moveFolder", "moveSibling", "deleteFolder", "deleteSibling"]),
    hasEntries: Schema.Boolean,
  }),
  Schema.Struct({
    t: Schema.Literal("simple"),
    kind: Schema.Literals([
      "undoable",
      "live",
      "liveNoId",
      "liveNoReq",
      "name",
      "nameMissing",
      "versions",
      "publishing",
      "access",
      "uploads",
      "openMissing",
    ]),
  }),
  Schema.Struct({ t: Schema.Literal("open"), path: PagePathSchema }),
  Schema.Struct({ t: Schema.Literal("fileEdit"), external: Schema.Boolean, hasBroken: Schema.Boolean }),
]);

const RoomHistorySchema = Schema.Struct({
  initialPage: PagePathSchema,
  ops: Schema.Array(RoomOpSchema).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
});
type RoomHistory = typeof RoomHistorySchema.Type;

interface RoomTraceOut {
  readonly connected: boolean;
  readonly listening: boolean;
  readonly connCalls: readonly [string, string, string | null][];
  readonly goTos: readonly [string, boolean][];
  readonly openedPages: readonly string[];
  readonly docSettingsEvents: readonly string[];
  readonly invalidatedVerCount: number;
  readonly treeEntries: readonly string[];
  readonly treeEventTypes: readonly string[];
  readonly agentToolEventCount: number;
  readonly liveCalls: number;
  readonly nameShows: number;
  readonly accessChanges: number;
  readonly uploadCalls: number;
  readonly seedRecentCalls: number;
  readonly externalEdits: readonly [readonly string[], readonly string[]][];
}

function movesFor(kind: "none" | "direct" | "folder" | "chain" | "siblingOnly"): { from: string; to: string }[] {
  if (kind == "direct") return [{ from: "docs/a.html", to: "docs2/c.html" }];
  if (kind == "folder") return [{ from: "docs", to: "docs2" }];
  if (kind == "chain")
    return [
      { from: "docs/a.html", to: "tmp/a.html" },
      { from: "tmp", to: "docs2" },
    ];
  if (kind == "siblingOnly") return [{ from: "doc", to: "other" }];
  return [];
}

function runToyRoom(plan: RoomHistory): RoomTraceOut {
  let status: "up" | "down" | "gone" = "up";
  let listening = false;
  let greeted = false;
  let pagePath = plan.initialPage;
  const connCalls: [string, string, string | null][] = [];
  const goTos: [string, boolean][] = [];
  const openedPages: string[] = [];
  const docSettingsEvents: string[] = [];
  let invalidatedVerCount = 0;
  let treeEntries: string[] = [];
  const treeEventTypes: string[] = [];
  let agentToolEventCount = 0;
  let liveCalls = 0;
  let nameShows = 0;
  let accessChanges = 0;
  let uploadCalls = 0;
  let seedRecentCalls = 0;
  const externalEdits: [readonly string[], readonly string[]][] = [];

  const under = (cur: string, prefix: string) => cur == prefix || cur.startsWith(`${prefix}/`);

  for (const op of plan.ops) {
    if (op.t == "conn") {
      if (op.status != "up") listening = false;
      if (op.status != status) {
        status = op.status;
        connCalls.push(["room", op.status, op.status == "gone" ? DELETED_NOTE : null]);
      }
    } else if (op.t == "hello") {
      listening = true;
      if (op.hasRecent) seedRecentCalls++;
      if (op.hasName) nameShows++;
      if (greeted) docSettingsEvents.push("versions", "publishing", "tree");
      greeted = true;
      const entries = [...new Set(op.entries)];
      treeEntries = entries;
      if (!entries.includes(pagePath)) {
        let at: string = pagePath;
        for (const m of movesFor(op.moved)) {
          if (under(at, m.from)) at = m.to + at.slice(m.from.length);
        }
        const target = entries.includes(at as typeof pagePath) ? at : null;
        goTos.push([target ? `/doc/${target}` : "/doc/", true]);
      }
    } else if (op.t == "tree") {
      invalidatedVerCount++;
      if (op.hasEntries) treeEntries = ["index.html"];
      treeEventTypes.push("tree");
      if (op.kind == "moveExact" && under(pagePath, "docs/a.html")) {
        goTos.push([`/doc/${"docs2/c.html" + pagePath.slice("docs/a.html".length)}`, true]);
      } else if (op.kind == "moveFolder" && under(pagePath, "docs")) {
        goTos.push([`/doc/${"docs2" + pagePath.slice("docs".length)}`, true]);
      } else if (op.kind == "moveSibling" && under(pagePath, "doc")) {
        goTos.push([`/doc/${"other" + pagePath.slice("doc".length)}`, true]);
      } else if (op.kind == "deleteFolder" && under(pagePath, "docs")) {
        goTos.push(["/doc/", true]);
      } else if (op.kind == "deleteSibling" && under(pagePath, "doc")) {
        goTos.push(["/doc/", true]);
      }
      docSettingsEvents.push("tree");
    } else if (op.t == "simple") {
      if (op.kind == "undoable") agentToolEventCount++;
      else if (op.kind == "live") liveCalls++;
      else if (op.kind == "name") nameShows++;
      else if (op.kind == "versions" || op.kind == "publishing") docSettingsEvents.push(op.kind);
      else if (op.kind == "access") accessChanges++;
      else if (op.kind == "uploads") {
        invalidatedVerCount++;
        uploadCalls++;
      }
    } else if (op.t == "open") {
      if (op.path != pagePath) {
        openedPages.push(op.path);
        pagePath = op.path;
      }
    } else if (op.t == "fileEdit") {
      if (op.external) {
        invalidatedVerCount++;
        externalEdits.push([["docs/a.html"], op.hasBroken ? ["docs/a.html"] : []]);
      }
    }
  }

  return {
    connected: status == "up",
    listening,
    connCalls,
    goTos,
    openedPages,
    docSettingsEvents,
    invalidatedVerCount,
    treeEntries,
    treeEventTypes,
    agentToolEventCount,
    liveCalls,
    nameShows,
    accessChanges,
    uploadCalls,
    seedRecentCalls,
    externalEdits,
  };
}

async function driveRealRoom(plan: RoomHistory, observe: (cp: string, v: unknown) => void): Promise<void> {
  const globals = makeStubGlobals(["document", "window"]);
  const classes = new Set<string>();
  const connCalls: [string, string, string | null][] = [];
  const goTos: [string, boolean][] = [];
  const openedPages: string[] = [];
  const docSettingsEvents: string[] = [];
  let invalidatedVerCount = 0;
  const treeEventTypes: string[] = [];
  let agentToolEventCount = 0;
  let liveCalls = 0;
  let nameShows = 0;
  let accessChanges = 0;
  let uploadCalls = 0;
  let seedRecentCalls = 0;
  const externalEdits: [readonly string[], readonly string[]][] = [];

  globals.set("document", {
    body: {
      classList: {
        add: (c: string) => classes.add(c),
        remove: (c: string) => classes.delete(c),
      },
    },
  });
  globals.set("window", {
    ergaLive: {
      connection: (name: string, state: string, note: string | null) => connCalls.push([name, state, note]),
    },
    ergaFrames: {
      invalidateVer: () => invalidatedVerCount++,
    },
    dispatchEvent: (ev: Event) => {
      if (ev.type == "erga-tree") {
        const detail = (ev as CustomEvent<{ type?: string }>).detail;
        treeEventTypes.push(String(detail?.type ?? ""));
      } else if (ev.type == "erga:agent-tool") agentToolEventCount++;
      return true;
    },
  });

  const shell = {
    pagePath: plan.initialPage as string,
    treeEntries: [] as Hello["tree"]["entries"],
    docName: { title: "Doc", slug: "doc" },
    addressOf: (p: string | null) => (p ? `/doc/${p}` : "/doc/"),
    goTo: (addr: string, replace: boolean) => goTos.push([addr, replace]),
    openPage: (p: string) => {
      openedPages.push(p);
      shell.pagePath = p;
    },
    problemHold: {
      seedRecent: () => seedRecentCalls++,
      externalEdit: (paths: string[], broken: string[]) => externalEdits.push([paths, broken]),
    },
    naming: { showName: () => nameShows++ },
    docSettings: { event: (e: string) => docSettingsEvents.push(e) },
    requests: { answerLive: () => liveCalls++ },
    sharing: { accessChanged: () => accessChanges++ },
    uploads: { heard: () => uploadCalls++ },
  };

  try {
    const room = mountRoom(shell as unknown as Shell);
    for (const op of plan.ops) {
      if (op.t == "conn") {
        room.connectionChanged(op.status);
      } else if (op.t == "hello") {
        const entries = [...new Set(op.entries)].map((path) => ({ path, title: path }));
        const moved = movesFor(op.moved);
        room.socketEvent({
          type: "hello",
          tree: moved.length ? { entries, moved } : { entries },
          info: { docName: op.hasName ? { title: "T", slug: "s" } : null },
          ...(op.hasRecent ? { recentExternalSaves: [{ path: "docs/a.html", at: 1 }] } : {}),
        } as never);
      } else if (op.t == "tree") {
        const msg: Record<string, unknown> = { type: "tree" };
        if (op.hasEntries) msg.entries = [{ path: "index.html", title: "Home" }];
        if (op.kind == "moveExact") msg.moved = { from: "docs/a.html", to: "docs2/c.html" };
        else if (op.kind == "moveFolder") msg.moved = { from: "docs", to: "docs2" };
        else if (op.kind == "moveSibling") msg.moved = { from: "doc", to: "other" };
        else if (op.kind == "deleteFolder") msg.deleted = "docs";
        else if (op.kind == "deleteSibling") msg.deleted = "doc";
        room.socketEvent(msg as never);
      } else if (op.t == "simple") {
        if (op.kind == "undoable") room.socketEvent({ type: "undoable" } as never);
        else if (op.kind == "live") room.socketEvent({ type: "live", id: "1", req: { kind: "console" } } as never);
        else if (op.kind == "liveNoId") room.socketEvent({ type: "live", req: { kind: "console" } } as never);
        else if (op.kind == "liveNoReq") room.socketEvent({ type: "live", id: "1" } as never);
        else if (op.kind == "name") room.socketEvent({ type: "name", name: { title: "N", slug: "n" } } as never);
        else if (op.kind == "nameMissing") room.socketEvent({ type: "name" } as never);
        else if (op.kind == "versions" || op.kind == "publishing") room.socketEvent({ type: op.kind } as never);
        else if (op.kind == "access") room.socketEvent({ type: "access" } as never);
        else if (op.kind == "uploads") room.socketEvent({ type: "uploads", files: [] } as never);
        else if (op.kind == "openMissing") room.socketEvent({ type: "open" } as never);
      } else if (op.t == "open") {
        room.socketEvent({ type: "open", path: op.path } as never);
      } else if (op.t == "fileEdit") {
        room.socketEvent({
          type: "file-edit",
          external: op.external,
          paths: ["docs/a.html"],
          ...(op.hasBroken ? { broken: ["docs/a.html"] } : {}),
        } as never);
      }
    }

    observe("out", {
      connected: room.connected,
      listening: classes.has("erga-listening"),
      connCalls,
      goTos,
      openedPages,
      docSettingsEvents,
      invalidatedVerCount,
      treeEntries: Array.isArray(shell.treeEntries) ? shell.treeEntries.map((e) => e.path) : ["<non-array>"],
      treeEventTypes,
      agentToolEventCount,
      liveCalls,
      nameShows,
      accessChanges,
      uploadCalls,
      seedRecentCalls,
      externalEdits,
    } satisfies RoomTraceOut);
  } finally {
    globals.restore();
  }
}

defineOracle<RoomHistory, RoomHistory, RoomTraceOut>({
  id: "client.shell-room.events-and-tree",
  owns: ["client/shell/room.ts"],
  law: {
    id: "client.shell-room.events-and-tree.law",
    statement:
      "mountRoom toggles erga-listening, deduplicates connectionChanged (reporting DELETED_NOTE on gone), refreshes docSettings on reconnect hello only, replays hello.tree.moved and tree moved/deleted prefix paths without false-matching sibling prefixes, and routes undoable/live/name/versions/publishing/access/uploads/open/external file-edit events identically to the spec model.",
    authority: "client/shell/room.ts",
  },
  arbitrary: Arbitrary.schema(RoomHistorySchema),
  histories: {
    fixedSeeds: [901, 902],
    runs: 35,
    random: true,
    fixed: [
      {
        name: "hello-reconnect-chained-move-and-sibling-prefix-safety",
        history: {
          initialPage: "docs/a.html",
          ops: [
            { t: "hello", entries: ["index.html", "docs/a.html"], moved: "none", hasRecent: true, hasName: true },
            { t: "conn", status: "down" },
            { t: "conn", status: "down" },
            { t: "hello", entries: ["index.html", "docs2/a.html"], moved: "chain", hasRecent: false, hasName: false },
            { t: "tree", kind: "moveSibling", hasEntries: true },
            { t: "tree", kind: "deleteSibling", hasEntries: false },
            { t: "tree", kind: "moveFolder", hasEntries: false },
            { t: "tree", kind: "deleteFolder", hasEntries: false },
            { t: "conn", status: "gone" },
          ],
        },
      },
      {
        name: "all-room-events-open-dedup-and-file-edit",
        history: {
          initialPage: "docs/sub/b.html",
          ops: [
            { t: "simple", kind: "undoable" },
            { t: "simple", kind: "live" },
            { t: "simple", kind: "liveNoId" },
            { t: "simple", kind: "liveNoReq" },
            { t: "simple", kind: "name" },
            { t: "simple", kind: "nameMissing" },
            { t: "simple", kind: "versions" },
            { t: "simple", kind: "publishing" },
            { t: "simple", kind: "access" },
            { t: "simple", kind: "uploads" },
            { t: "simple", kind: "openMissing" },
            { t: "open", path: "docs/sub/b.html" },
            { t: "open", path: "docs2/c.html" },
            { t: "tree", kind: "none", hasEntries: true },
            { t: "tree", kind: "none", hasEntries: false },
            { t: "fileEdit", external: false, hasBroken: true },
            { t: "fileEdit", external: true, hasBroken: true },
            { t: "fileEdit", external: true, hasBroken: false },
            { t: "hello", entries: ["index.html"], moved: "none", hasRecent: false, hasName: false },
          ],
        },
      },
    ],
  },
  model: runToyRoom,
  targets: [
    { name: "real", kind: "real", drive: driveRealRoom },
    { name: "toy", kind: "toy", drive: async (p, obs) => obs("out", runToyRoom(p)) },
  ],
  differential: { against: ["real", "toy"], project: (t) => t.find((o) => o.checkpoint == "out")?.value },
  check: (_p, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "out")?.value as RoomTraceOut | undefined;
    if (!actual) return violation("client.shell-room.events-and-tree.law", "out", "missing out");
    return differs("client.shell-room.events-and-tree.law", "out", actual, expected, "mountRoom outcome diverged") ?? pass;
  },
  calibrations: [
    {
      name: "catches-sibling-prefix-false-navigation",
      law: "client.shell-room.events-and-tree.law",
      difference: /diverged/,
      history: "hello-reconnect-chained-move-and-sibling-prefix-safety",
      corrupt: (t) =>
        t.map((o) =>
          o.checkpoint == "out" ? { ...o, value: { ...(o.value as RoomTraceOut), goTos: [["/doc/other/s/a.html", true]] } } : o
        ),
    },
  ],
  determinism: true,
});
