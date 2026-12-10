// Deep behavioral checks for bridge/core/bridge-client.ts wired into bridge-client-mcp-auth.oracle.test.ts.

import { enqueueBridgeFrame, ErgaBridgeClient, type OutboundBridgeFrame } from "../../../bridge/core/bridge-client.ts";
import { BRIDGE_VERSION } from "../../../bridge/core/updater.ts";
import { PING, PONG } from "../../../contracts/room/socket.ts";
import { flushTurns, type VirtualWebSocket, withControlledTimers, withVirtualWebSocket } from "./helpers.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

/** Ensures a virtual-WS promise settles within a few macrotask turns (kills open/settled timeout mutants without real sleeps). */
export async function settleFast<T>(
  p: Promise<T>,
  label: string
): Promise<{ settled: true; value: T } | { settled: true; error: unknown } | { settled: false }> {
  let state: { settled: true; value: T } | { settled: true; error: unknown } | { settled: false } = { settled: false };
  void p.then(
    (value) => {
      state = { settled: true, value };
    },
    (error) => {
      state = { settled: true, error };
    }
  );
  await flushTurns(8);
  if (!state.settled) throw new Error(`did not settle promptly: ${label}`);
  return state;
}

/** Captures setInterval/clearInterval deterministically without wall-clock waits. */
async function withControlledIntervals<T>(
  fn: (intervals: { count(): number; delays(): number[]; fireAll(): number }) => Promise<T>
): Promise<T> {
  const origSet = globalThis.setInterval;
  const origClear = globalThis.clearInterval;
  let nextId = 1;
  const active = new Map<number, { fn: () => void; ms: number }>();
  globalThis.setInterval = ((cb: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const id = nextId++;
    active.set(id, { fn: () => cb(...args), ms: Number(ms ?? 0) });
    return id as unknown as ReturnType<typeof setInterval>;
  }) as typeof setInterval;
  globalThis.clearInterval = ((id: ReturnType<typeof setInterval>) => {
    active.delete(id as unknown as number);
  }) as typeof clearInterval;
  try {
    return await fn({
      count: () => active.size,
      delays: () => [...active.values()].map((e) => e.ms),
      fireAll: () => {
        let n = 0;
        for (const entry of [...active.values()]) {
          entry.fn();
          n++;
        }
        return n;
      },
    });
  } finally {
    globalThis.setInterval = origSet;
    globalThis.clearInterval = origClear;
  }
}

export async function runBridgeClientDeepChecks(): Promise<void> {
  // 1. enqueueBridgeFrame: coalescing text & thinking per doc, non-coalescing across docs/kinds, max truncation boundary
  let q: OutboundBridgeFrame[] = [];
  q = enqueueBridgeFrame(q, { type: "event", doc: "d1", ev: { t: "text", delta: "he" } }, 4);
  q = enqueueBridgeFrame(q, { type: "event", doc: "d1", ev: { t: "text", delta: "llo" } }, 4);
  assert(q.length === 1 && q[0]!.type === "event" && q[0]!.ev.t === "text" && q[0]!.ev.delta === "hello", "coalesces same-doc text");

  q = enqueueBridgeFrame(q, { type: "event", doc: "d2", ev: { t: "text", delta: "x" } }, 4);
  assert(q.length === 2, "does not coalesce across different docs");

  q = enqueueBridgeFrame(q, { type: "event", doc: "d2", ev: { t: "thinking", delta: "a" } }, 4);
  q = enqueueBridgeFrame(q, { type: "event", doc: "d2", ev: { t: "thinking", delta: "b" } }, 4);
  assert(
    q.length === 3 && q[2]!.type === "event" && q[2]!.ev.t === "thinking" && q[2]!.ev.delta === "ab",
    "coalesces same-doc thinking, keeps distinct from text"
  );

  const qAtMax = enqueueBridgeFrame(q, { type: "turn_done", doc: "d2" }, 4);
  assert(qAtMax.length === 4 && qAtMax[0]!.doc === "d1", "exact max keeps oldest item");
  const qOver = enqueueBridgeFrame(qAtMax, { type: "event", doc: "d2", ev: { t: "busy", busy: false } }, 4);
  assert(qOver.length === 4 && qOver[0]!.doc === "d2" && qOver[3]!.type === "event", "exceeding max drops oldest");

  // 2. Headers, default vs explicit version, http -> ws URL, minimal vs full hello fields, initialReconnect, ping interval
  await withControlledTimers(async (timers) => {
    await withControlledIntervals(async (intervals) => {
      const sockets: VirtualWebSocket[] = [];
      let failNext = false;
      let throwSendAt = -1;
      let sendCount = 0;

      await withVirtualWebSocket(
        {
          onConnect: (ws) => {
            sockets.push(ws);
            const origSend = ws.send.bind(ws);
            ws.send = (data: string | ArrayBuffer | ArrayBufferView) => {
              sendCount++;
              if (throwSendAt === sendCount) throw new Error("send boom");
              origSend(data);
            };
            queueMicrotask(() => {
              if (failNext) {
                failNext = false;
                ws.serverError();
                ws.serverClose(1006, "refused");
              } else {
                ws.serverOpen();
              }
            });
          },
        },
        async () => {
          // Minimal client on http:// -> ws://, default BRIDGE_VERSION, omits optional hello fields
          const minClient = new ErgaBridgeClient({
            origin: "http://erga.example.com",
            id: "c-min",
            agent: "stub",
            label: "Min",
            token: async () => "tok-min",
            onMessage: () => {},
          });
          assert(
            !minClient.connected && minClient.turnDone("d1") === false && minClient.sendEvent("d1", { t: "busy", busy: true }) === false,
            "closed/unconnected guards"
          );
          const s1 = await settleFast(minClient.start(), "min start");
          assert("value" in s1 && Boolean(minClient.connected), "minClient connected");
          const wsMin = sockets.at(-1)!;
          assert(
            wsMin.url === "ws://erga.example.com/api/agent/bridge" &&
              wsMin.headers.Authorization === "Bearer tok-min" &&
              wsMin.headers["User-Agent"] === `erga-bridge/${BRIDGE_VERSION}`,
            "http->ws url, Bearer header, default User-Agent"
          );
          const minHello = JSON.parse(wsMin.sentText[0]!) as Record<string, unknown>;
          assert(
            minHello.type === "hello" &&
              minHello.version === BRIDGE_VERSION &&
              !("doc" in minHello) &&
              !("sessionId" in minHello) &&
              !("threadId" in minHello) &&
              !("cwd" in minHello) &&
              !("model" in minHello) &&
              !("attached" in minHello) &&
              !("reconnect" in minHello),
            "minimal hello omits undefined optional fields"
          );
          // Interval pinger fires PING while open, skips when not open, stops on stop()
          assert(intervals.count() === 1 && intervals.delays()[0] === 15_000, "pinger scheduled at 15s");
          intervals.fireAll();
          assert(wsMin.sentText.includes(PING), "pinger sends PING when open");
          const pingsBeforeClosed = wsMin.sentText.filter((t) => t === PING).length;
          wsMin.readyState = 3; // CLOSED without firing close event -> pinger guard must skip send!
          intervals.fireAll();
          assert(wsMin.sentText.filter((t) => t === PING).length === pingsBeforeClosed, "pinger skips send when socket not OPEN");
          wsMin.readyState = 1;
          minClient.stop();
          assert(intervals.count() === 0 && minClient.connected === false, "stop clears pinger");
          assert(
            minClient.sendEvent("d1", { t: "text", delta: "x" }) === false && minClient.turnDone("d1") === false,
            "after stop sendEvent/turnDone false"
          );
          // start() after stop() is immediate no-op
          const prevCount = sockets.length;
          await settleFast(minClient.start(), "start after stop");
          assert(sockets.length === prevCount, "start after stop creates no socket");

          // Explicit version + initialReconnect + selective updateSession
          const fullClient = new ErgaBridgeClient({
            origin: "https://erga.example.com",
            id: "c-full",
            agent: "stub",
            label: "Full",
            version: "9.8.7",
            doc: "d0",
            sessionId: "s0",
            threadId: "t0",
            cwd: "/work",
            model: "m0",
            attached: true,
            initialReconnect: true,
            reconnectMs: 1000,
            token: async () => "tok-full",
            onMessage: () => {},
          });
          await settleFast(fullClient.start(), "full start");
          const wsFull0 = sockets.at(-1)!;
          assert(wsFull0.headers["User-Agent"] === "erga-bridge/9.8.7", "explicit version in User-Agent");
          const fullHello0 = JSON.parse(wsFull0.sentText[0]!) as Record<string, unknown>;
          assert(
            fullHello0.version === "9.8.7" &&
              fullHello0.doc === "d0" &&
              fullHello0.sessionId === "s0" &&
              fullHello0.threadId === "t0" &&
              fullHello0.cwd === "/work" &&
              fullHello0.model === "m0" &&
              fullHello0.attached === true &&
              fullHello0.reconnect === true,
            "full hello includes all optional fields and initialReconnect"
          );
          // Selective updateSession: updating only sessionId preserves threadId & model; updating only threadId preserves sessionId; null/unbound doc leaves bindings intact
          fullClient.bind("d1", { sessionId: "bs1", threadId: "bt1" });
          fullClient.updateSession({ sessionId: "s1" }, "d1");
          fullClient.updateSession({ threadId: "t1" }, null);
          fullClient.updateSession({ threadId: "bt2" }, "d1");
          fullClient.updateSession({ model: "m1" }, "unbound-doc");
          wsFull0.serverClose(1006, "drop-1");
          assert(intervals.count() === 0, "close clears pinger");
          timers.fireNext();
          await flushTurns(6);
          const wsFull1 = sockets.at(-1)!;
          const sentFull1 = wsFull1.sentText.map((s) => JSON.parse(s) as Record<string, unknown>);
          const h1 = sentFull1.find((f) => f.type === "hello")!;
          const b1 = sentFull1.find((f) => f.type === "bind" && f.doc === "d1")!;
          assert(
            h1.sessionId === "s1" &&
              h1.threadId === "bt2" &&
              h1.model === "m1" &&
              b1.sessionId === "s1" &&
              b1.threadId === "bt2" &&
              !sentFull1.some((f) => f.type === "bind" && f.doc === "unbound-doc"),
            "selective updateSession preserves untouched fields on opts and binding"
          );
          // Closing again & stopping clears active reconnect timer
          wsFull1.serverClose(1006, "drop-2");
          assert(timers.count() === 1, "drop-2 schedules timer");
          fullClient.stop();
          assert(timers.count() === 0, "stop clears reconnect timer");

          // Explicit null optional hello fields ARE sent (checks !== undefined vs truthy)
          const nullClient = new ErgaBridgeClient({
            origin: "https://erga.example.com",
            id: "c-null",
            agent: "stub",
            label: "Null",
            doc: null,
            sessionId: null,
            threadId: null,
            cwd: null,
            model: null,
            token: async () => "tok-null",
            onMessage: () => {},
          });
          await settleFast(nullClient.start(), "null-fields start");
          const nullHello = JSON.parse(sockets.at(-1)!.sentText[0]!) as Record<string, unknown>;
          assert(
            nullHello.doc === null &&
              nullHello.sessionId === null &&
              nullHello.threadId === null &&
              nullHello.cwd === null &&
              nullHello.model === null,
            "explicit null optional fields included in hello"
          );
          nullClient.stop();

          // 3. Mid-turn disconnect buffering, busy replay, dedup, clearQueued, send failure & partial flushQueued
          const logs: string[] = [];
          const statuses: boolean[] = [];
          const receivedMsgs: unknown[] = [];
          const bufClient = new ErgaBridgeClient({
            origin: "https://erga.example.com",
            id: "c-buf",
            agent: "stub",
            label: "Buf",
            reconnectMs: 1000,
            token: async () => "tok-buf",
            onMessage: (m) => receivedMsgs.push(m),
            onStatus: (ok) => statuses.push(ok),
            log: (l) => logs.push(l),
          });
          await settleFast(bufClient.start(), "buf start");
          const wsBuf0 = sockets.at(-1)!;
          // PONG must be ignored (not passed to onMessage)
          wsBuf0.serverSendText(PONG);
          assert(receivedMsgs.length === 0, "PONG ignored by onMessage");
          bufClient.bind("d1", { label: "D1" });
          bufClient.bind("d2", { label: "D2" });
          bufClient.bind("d3", { label: "D3" });
          // d1, d2, and null doc become busy; d3 becomes busy then NOT busy before drop!
          bufClient.sendEvent("d1", { t: "busy", busy: true });
          bufClient.sendEvent("d2", { t: "busy", busy: true });
          bufClient.sendEvent(null, { t: "busy", busy: true });
          bufClient.sendEvent("d3", { t: "busy", busy: true });
          bufClient.sendEvent("d3", { t: "busy", busy: false });
          // Also verify clearQueued(null) clears null busy & queued frames while preserving d1
          wsBuf0.serverClose(1006, "mid-turn-0");
          bufClient.sendEvent(null, { t: "text", delta: "clear-null" });
          bufClient.clearQueued(null);
          timers.fireNext();
          await flushTurns(6);
          const wsBuf0b = sockets.at(-1)!;
          assert(
            !wsBuf0b.sentText.some((s) => s.includes("clear-null")) && !wsBuf0b.sentText.some((s) => s.includes('"doc":null')),
            "clearQueued(null) clears null doc busy and queued frames"
          );
          // Re-mark d1, d2, null busy; turnDone(null) clears null busy before drop, then re-mark null busy for replay
          bufClient.sendEvent("d1", { t: "busy", busy: true });
          bufClient.sendEvent("d2", { t: "busy", busy: true });
          bufClient.sendEvent(null, { t: "busy", busy: true });
          bufClient.turnDone(null);
          bufClient.sendEvent(null, { t: "busy", busy: true });

          // Drop socket -> busyDocs (d1, d2, "") copied to reconnectBusyDocs; d3 NOT in reconnectBusyDocs!
          wsBuf0b.serverClose(1006, "mid-turn");
          // While offline: d1 gets coalesced text + turn_done; d2 starts with explicit busy:true (must NOT duplicate!); null gets text; d3 gets text then cleared via unbind!
          bufClient.sendEvent("d1", { t: "text", delta: "part1-" });
          bufClient.sendEvent("d1", { t: "text", delta: "part2" });
          bufClient.turnDone("d1");
          bufClient.sendEvent("d2", { t: "busy", busy: true });
          bufClient.sendEvent("d2", { t: "text", delta: "d2-msg" });
          bufClient.sendEvent(null, { t: "text", delta: "null-msg" });
          bufClient.sendEvent("d3", { t: "text", delta: "drop-me" });
          bufClient.clearQueued("d3");

          // Reconnect fails once (logs error + schedules backoff 2000ms), then succeeds!
          failNext = true;
          assert(timers.delays()[0] === 1000, "first reconnect delay 1000ms");
          timers.fireNext();
          await flushTurns(6);
          assert(
            logs.some((l) => l.includes("bridge reconnect failed:")),
            "logs reconnect failure"
          );
          assert(timers.delays()[0] === 2000, "second reconnect delay doubles to 2000ms");
          // Reconnect fails 3 more times to verify cap at 5000ms (1000*2^2=4000, 1000*2^3=5000 cap)
          failNext = true;
          timers.fireNext();
          await flushTurns(6);
          assert(timers.delays()[0] === 4000, "third reconnect delay 4000ms");
          failNext = true;
          timers.fireNext();
          await flushTurns(6);
          assert(timers.delays()[0] === 5000, "backoff capped at 5000ms");

          // Now succeed!
          timers.fireNext();
          await flushTurns(6);
          const wsBuf1 = sockets.at(-1)!;
          const frames1 = wsBuf1.sentText.map((s) => JSON.parse(s) as Record<string, unknown>);
          // hello & binds come BEFORE flushed events
          const lastBindIdx = frames1.reduce((acc, f, i) => (f.type === "bind" ? i : acc), -1);
          const firstEventIdx = frames1.findIndex((f) => f.type === "event");
          assert(lastBindIdx >= 0 && firstEventIdx > lastBindIdx, "hello & bind flushed before queued events");
          const evs = frames1.slice(firstEventIdx);
          // d1 got synthetic busy:true, then coalesced text "part1-part2", then turn_done
          const d1Evs = evs.filter((f) => f.doc === "d1");
          assert(
            d1Evs.length === 3 &&
              (d1Evs[0]!.ev as { t: string; busy?: boolean }).t === "busy" &&
              (d1Evs[0]!.ev as { busy?: boolean }).busy === true &&
              (d1Evs[1]!.ev as { delta?: string }).delta === "part1-part2" &&
              d1Evs[2]!.type === "turn_done",
            "d1 replayed busy:true + coalesced text + turn_done"
          );
          // d2 did NOT duplicate busy:true (only 1 busy:true + 1 text)
          const d2Evs = evs.filter((f) => f.doc === "d2");
          assert(
            d2Evs.filter((f) => f.type === "event" && (f.ev as { t: string }).t === "busy").length === 1 && d2Evs.length === 2,
            "d2 deduplicated leading busy:true"
          );
          // null doc replayed busy:true with doc:null + text
          const nullEvs = evs.filter((f) => f.doc === null);
          assert(
            nullEvs.length === 2 &&
              (nullEvs[0]!.ev as { t: string; busy?: boolean }).t === "busy" &&
              (nullEvs[1]!.ev as { delta?: string }).delta === "null-msg",
            "null doc replayed busy:true + text"
          );
          // d3 had no busy:true and cleared text
          assert(evs.filter((f) => f.doc === "d3").length === 0, "d3 cleared & not busy");

          // 4. Stale socket close ignored (isCurrent === false)
          const statusesBeforeStale = statuses.length;
          wsBuf0.serverClose(1006, "stale-late-close");
          assert(
            statuses.length === statusesBeforeStale && bufClient.connected === true && timers.count() === 0,
            "stale socket close ignored"
          );

          // 5. send() returning false when throwing; sendOrQueue on turnDone(wasBusy=true) records reconnectBusyDocs; partial flushQueued preserves unsent tail!
          bufClient.sendEvent("d1", { t: "busy", busy: true });
          throwSendAt = sendCount + 1;
          assert(bufClient.send({ type: "unbind", doc: "no-such" }) === false, "send returns false when ws.send throws");
          throwSendAt = sendCount + 1;
          assert(bufClient.turnDone("d1") === true, "failed turnDone queues frame & records wasBusy");
          // Next send while queue non-empty also queues instead of skipping ahead (must NOT appear on wsBuf1!)
          const sentBeforeQueued = wsBuf1.sentText.length;
          bufClient.sendEvent("d1", { t: "text", delta: "failed-send-tail" });
          assert(wsBuf1.sentText.length === sentBeforeQueued, "sendEvent while queue non-empty does not bypass queue");
          // Drop socket & fail the flushed text frame on reconnect -> keeps unsent tail for next reconnect!
          wsBuf1.serverClose(1006, "drop-for-partial-flush");
          // On reconnect: hello (1), bind d1 (2), bind d2 (3), bind d3 (4), busy d1 (5), busy d2 (6), busy null (7), turn_done d1 (8), text d1 (9) -> fail send #9!
          throwSendAt = sendCount + 9;
          timers.fireNext();
          await flushTurns(6);
          const wsBuf2 = sockets.at(-1)!;
          assert(
            wsBuf2.sentText.some((s) => s.includes('"doc":"d1"') && s.includes('"busy":true')) &&
              !wsBuf2.sentText.some((s) => s.includes("failed-send-tail")),
            "failed turnDone replayed busy:true & partial flushQueued stopped at throwing frame"
          );
          // Drop again & reconnect cleanly -> unsent tail now delivered!
          wsBuf2.serverClose(1006, "drop-after-partial");
          timers.fireNext();
          await flushTurns(6);
          const wsBuf3 = sockets.at(-1)!;
          assert(
            wsBuf3.sentText.some((s) => s.includes("failed-send-tail")),
            "remaining queued tail delivered after next reconnect"
          );
          bufClient.stop();
          assert(bufClient.send({ type: "unbind", doc: "d1" }) === false, "send while closed returns false");

          // Also test non-Error token rejection on reconnect logged via String(e)
          let rejectNonErr = false;
          const nonErrLogs: string[] = [];
          const nonErrClient = new ErgaBridgeClient({
            origin: "https://erga.example.com",
            id: "c-nonerr",
            agent: "stub",
            label: "NE",
            reconnectMs: 50,
            token: async () => {
              if (rejectNonErr) throw "plain-token-err";
              return "tok";
            },
            onMessage: () => {},
            log: (l) => nonErrLogs.push(l),
          });
          await settleFast(nonErrClient.start(), "nonErr start");
          const wsNe = sockets.at(-1)!;
          rejectNonErr = true;
          wsNe.serverClose(1006, "drop");
          timers.fireNext();
          await flushTurns(6);
          assert(
            nonErrLogs.some((l) => l === "bridge reconnect failed: plain-token-err"),
            "reconnect logs non-Error rejection"
          );
          nonErrClient.stop();

          // 6. stop() while token() pending, and stop() while WS connecting (then open / then close)
          let resolveTok!: (t: string) => void;
          const pendingTokClient = new ErgaBridgeClient({
            origin: "https://erga.example.com",
            id: "c-tok",
            agent: "stub",
            label: "Tok",
            token: () => new Promise<string>((r) => (resolveTok = r)),
            onMessage: () => {},
          });
          const tokP = pendingTokClient.start();
          pendingTokClient.stop();
          resolveTok("late-tok");
          const beforeTokSockets = sockets.length;
          await settleFast(tokP, "stop during token");
          assert(sockets.length === beforeTokSockets, "stop during token() skips WebSocket creation");

          // stop() while WS is connecting (not yet open) -> open closes socket cleanly & resolves!
          const connectingSockets: VirtualWebSocket[] = [];
          await withVirtualWebSocket(
            {
              onConnect: (ws) => {
                connectingSockets.push(ws);
              },
            },
            async () => {
              const race1 = new ErgaBridgeClient({
                origin: "https://erga.example.com",
                id: "c-race1",
                agent: "stub",
                label: "R1",
                token: async () => "t",
                onMessage: () => {},
              });
              const p1 = race1.start();
              await flushTurns(3);
              race1.stop();
              // Even if open fires after stop, socket closes cleanly
              connectingSockets[0]!.serverOpen();
              const r1 = await settleFast(p1, "stop before open");
              assert("value" in r1 && connectingSockets[0]!.closeCode === 1000, "stop before open resolves cleanly");

              // Double-error/close before open: does NOT call onStatus(false), rejects once with URL
              const race2Statuses: boolean[] = [];
              const race2 = new ErgaBridgeClient({
                origin: "https://erga.example.com",
                id: "c-race2",
                agent: "stub",
                label: "R2",
                token: async () => "t",
                onMessage: () => {},
                onStatus: (ok) => race2Statuses.push(ok),
              });
              const p2 = race2.start();
              await flushTurns(3);
              connectingSockets[1]!.serverClose(1006, "close-before-open");
              connectingSockets[1]!.serverError();
              const r2 = await settleFast(p2, "close before open");
              assert(
                "error" in r2 && String(r2.error).includes("Could not connect to") && race2Statuses.length === 0 && timers.count() === 0,
                "close before open rejects with URL, skips onStatus(false) & skips reconnect"
              );
              // error-first before close also rejects with URL
              const race3 = new ErgaBridgeClient({
                origin: "https://erga.example.com",
                id: "c-race3",
                agent: "stub",
                label: "R3",
                token: async () => "t",
                onMessage: () => {},
              });
              const p3 = race3.start();
              await flushTurns(3);
              connectingSockets[2]!.serverError();
              const r3 = await settleFast(p3, "error before close");
              assert("error" in r3 && String(r3.error).includes("Could not connect to"), "error event alone rejects start()");
              assert(PONG === "pong", "PONG constant sanity");
            }
          );
        }
      );
    });
  });
}
