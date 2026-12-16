// Deep network, WebSocket, awareness, runtime-problem & epoch re-adopt checks for bridge/core/yjs-sync.ts.

import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stat as statAsync } from "node:fs/promises";
import { join } from "node:path";
import * as Y from "yjs";
import { YjsDiskSync, type SyncStatus } from "../../../bridge/core/yjs-sync.ts";
import { encodeStart, PING, PONG } from "../../../contracts/room/socket.ts";
import {
  Awareness,
  Decoder,
  Encoder,
  MSG_AWARENESS,
  MSG_QUERY_AWARENESS,
  MSG_STORED,
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
} from "../../../contracts/room/yjs.ts";
import { DocSet, roomInfo, putText, textAt } from "../../../document/model/content.ts";
import { BRIDGE_GENERATED_MARKER } from "../../../shared/instructions.ts";
import {
  createVirtualWatcher,
  flushTurns,
  type VirtualWebSocket,
  VirtualYjsRoom,
  withControlledTimers,
  withFetchStub,
  withTempDir,
  withVirtualWebSocket,
} from "./helpers.ts";
import { deadline } from "../index.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const REAL_SET_TIMEOUT = globalThis.setTimeout;
const REAL_CLEAR_TIMEOUT = globalThis.clearTimeout;

/** Bounds an async promise with a short real-clock deadline (cleared immediately on settle) so hung mutants kill fast instead of timing out. */
export function settleTurns<T>(
  p: Promise<T>,
  label: string,
  ms = 400
): Promise<{ settled: true; value: T } | { settled: true; error: unknown }> {
  return new Promise((resolve, reject) => {
    const t = REAL_SET_TIMEOUT(() => reject(new Error(`did not settle promptly: ${label}`)), deadline(ms));
    t.unref?.();
    p.then(
      (value) => {
        REAL_CLEAR_TIMEOUT(t);
        resolve({ settled: true, value });
      },
      (error) => {
        REAL_CLEAR_TIMEOUT(t);
        resolve({ settled: true, error });
      }
    );
  });
}

/** Captures setInterval/clearInterval deterministically without wall-clock waits. */
export async function withControlledIntervals<T>(
  fn: (intervals: { count(): number; delays(): number[]; fireMatching(ms: number): number; fireAll(): number }) => Promise<T>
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
      fireMatching: (ms: number) => {
        let n = 0;
        for (const entry of [...active.values()]) {
          if (entry.ms === ms) {
            entry.fn();
            n++;
          }
        }
        return n;
      },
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

/** Runs 6 sequential libuv stat hops (~1 ms, zero fixed pause) to let in-flight async FS passes complete deterministically. */
export async function waitFsHops(path: string, hops = 6): Promise<void> {
  for (let i = 0; i < hops; i++) await statAsync(path).catch(() => {});
}

/** Polls a predicate across setImmediate turns (bounded by 400 ms safety deadline) for libuv-backed async transitions. */
async function waitUntil(pred: () => boolean, label: string, ms = 400): Promise<void> {
  const end = Date.now() + deadline(ms);
  while (!pred()) {
    if (Date.now() > end) throw new Error(`condition not met: ${label}`);
    await new Promise<void>((r) => setImmediate(r));
  }
}

/** Decodes a MSG_AWARENESS binary frame into a fresh Awareness map. */
function decodeAwarenessFrame(frame: Uint8Array): Map<number, Record<string, unknown>> {
  const d = new Decoder(frame);
  const type = d.readUint();
  assert(type === MSG_AWARENESS, `expected MSG_AWARENESS (${MSG_AWARENESS}), got ${type}`);
  const tmpDoc = new Y.Doc();
  const tmpAw = new Awareness(tmpDoc);
  applyAwarenessUpdate(tmpAw, d.readBytes(), "decode");
  const states = new Map(tmpAw.getStates());
  tmpAw.destroy();
  tmpDoc.destroy();
  return states;
}

export async function runSyncNetworkAndEpochChecks(): Promise<void> {
  const origin = "http://erga.example.com";

  // 1. connectSocket headers, http->ws URL, ?epoch=, binaryType, status dedup, PING/PONG, awareness, handleBinary, DocProblemTracker.onFrame, stop({exiting}), 4404 gone, error reject, backoff cap, stale close & closed cleanup
  await withTempDir("erga-sync-net-", async (home) => {
    const dir = join(home, "docs");
    const base = join(home, "base");
    const room = new VirtualYjsRoom("doc-net", "ep-init");
    room.setText("app.js", "const x = 1;\n");

    await withControlledTimers(async (timers) => {
      await withControlledIntervals(async (intervals) => {
        const startHeaders: Record<string, string>[] = [];
        let startOverride: (() => Response | Promise<Response>) | null = null;
        await withFetchStub(
          (input, init) => {
            if (String(input).includes("/api/start")) {
              const h = new Headers(init?.headers);
              startHeaders.push({ auth: h.get("authorization") ?? "", ua: h.get("user-agent") ?? "" });
              if (startOverride) return startOverride();
            }
            return room.handleFetch(input, init);
          },
          async () => {
            const sockets: VirtualWebSocket[] = [];
            let openMode: "normal" | "error" | "4404" | "manual" = "normal";
            await withVirtualWebSocket(
              {
                onConnect: (ws) => {
                  sockets.push(ws);
                  if (openMode === "normal") room.onWsConnect(ws);
                  else if (openMode === "error") queueMicrotask(() => ws.serverError());
                  else if (openMode === "4404") queueMicrotask(() => ws.serverClose(4404, "gone"));
                },
                onSend: (ws, data) => room.onWsSend(ws, data),
              },
              async () => {
                const logs: string[] = [];
                const statuses: SyncStatus[] = [];
                const codeProblems: { source: string; path: string; line: number; column?: number; message: string; savedAt: string }[] =
                  [];
                let resolveTwoProbs!: () => void;
                const twoProbs = new Promise<void>((r) => (resolveTwoProbs = r));
                const vw = createVirtualWatcher();
                let watcherClosed = 0;
                const trackingWatch = ((...a: Parameters<typeof vw.watch>) => {
                  const h = vw.watch(...a);
                  const origClose = h.close.bind(h);
                  h.close = () => {
                    watcherClosed++;
                    origClose();
                  };
                  return h;
                }) as typeof vw.watch;

                const sync = new YjsDiskSync({
                  origin,
                  docId: "doc-net",
                  dir,
                  base,
                  pollEveryMs: 777,
                  problemHoldMs: 50,
                  token: async () => "tok-net",
                  watch: trackingWatch,
                  onStatus: (s) => statuses.push(s),
                  onCodeProblem: (_n, entry) => {
                    codeProblems.push(entry);
                    if (codeProblems.length >= 2) resolveTwoProbs();
                  },
                  log: (l) => logs.push(l),
                });

                try {
                  const s = await settleTurns(sync.start(), "net start");
                  assert("value" in s, "net start succeeded");
                  const ws0 = sockets[0]!;
                  assert(
                    statuses.length === 1 && statuses[0] === "synced",
                    `setStatus deduplicates synced on start, got ${JSON.stringify(statuses)}`
                  );
                  assert(
                    startHeaders[0]!.auth === "Bearer tok-net" && startHeaders[0]!.ua === "erga-bridge",
                    "askStart sends Bearer & erga-bridge UA"
                  );
                  assert(
                    ws0.url === "ws://erga.example.com/d/doc-net/api/room?epoch=ep-init" &&
                      ws0.headers.Authorization === "Bearer tok-net" &&
                      ws0.headers["User-Agent"] === "erga-bridge" &&
                      ws0.binaryType === "arraybuffer",
                    "connectSocket converts http->ws, attaches epoch, headers & arraybuffer binaryType"
                  );
                  assert(
                    intervals.delays().includes(777) && intervals.delays().includes(15_000),
                    "pollEveryMs override and 15s pinger scheduled"
                  );

                  // Initial open with localState === null sends ONLY MSG_SYNC (no MSG_AWARENESS!), and MSG_QUERY_AWARENESS does NOT reply!
                  const initSent = ws0.sentBinary.length;
                  const qEmpty = new Encoder();
                  qEmpty.writeUint(MSG_QUERY_AWARENESS);
                  ws0.serverSendBinary(qEmpty.toBytes());
                  assert(
                    !ws0.sentBinary.some((f) => f[0] === MSG_AWARENESS) && ws0.sentBinary.length === initSent,
                    `null localState skips awareness on open and query (sent=${ws0.sentBinary.length})`
                  );

                  // Remote Yjs update applied with REMOTE origin does NOT echo back on ws AND empty MSG_SYNC reply is NOT sent!
                  const binBeforeRemoteUpdate = ws0.sentBinary.length;
                  room.setText("app.js", "const x = 2;\n");
                  assert(
                    ws0.sentBinary.length === binBeforeRemoteUpdate,
                    `remote update must not echo or send empty 1-byte sync reply (${binBeforeRemoteUpdate} -> ${ws0.sentBinary.length})`
                  );

                  // Pinger sends PING while open; skips when not OPEN (spy ws.send!); sendBytes skips when not OPEN; PONG ignored cleanly
                  intervals.fireMatching(15_000);
                  assert(ws0.sentText.length === 1 && ws0.sentText[0] === PING, "pinger sends PING while open");
                  let rawSendCalls = 0;
                  const origWs0Send = ws0.send.bind(ws0);
                  ws0.send = (data: string | Uint8Array | ArrayBuffer) => {
                    rawSendCalls++;
                    origWs0Send(data);
                  };
                  ws0.readyState = ws0.CLOSING;
                  intervals.fireMatching(15_000);
                  assert(rawSendCalls === 0, "pinger does not call ws.send when socket not OPEN");
                  sync.doc.transact(() => textAt(sync.doc, "app.js")!.insert(0, "// "), "local-test");
                  assert(rawSendCalls === 0, "sendBytes does not call ws.send when socket not OPEN");
                  ws0.send = origWs0Send;
                  ws0.readyState = ws0.OPEN;
                  ws0.serverSendText(PONG);

                  // Empty awareness update ({ added: [], updated: [], removed: [] }) sends nothing
                  const binBeforeEmptyAw = ws0.sentBinary.length;
                  sync.awareness.emit("update", { added: [], updated: [], removed: [] }, "local");
                  assert(ws0.sentBinary.length === binBeforeEmptyAw, "empty awareness client list sends no frame");

                  // Awareness: local state change sends MSG_AWARENESS; remote MSG_AWARENESS updates without echo; MSG_QUERY_AWARENESS replies with encoded local state!
                  const binBefore = ws0.sentBinary.length;
                  sync.awareness.setLocalState({ user: { name: "bridge" } });
                  assert(ws0.sentBinary.length > binBefore, "local awareness update sends MSG_AWARENESS");

                  const remoteDoc = new Y.Doc();
                  const remoteAw = new Awareness(remoteDoc);
                  remoteAw.setLocalState({ user: { name: "browser" } });
                  const awEnc = new Encoder();
                  awEnc.writeUint(MSG_AWARENESS);
                  awEnc.writeBytes(encodeAwarenessUpdate(remoteAw, [remoteDoc.clientID]));
                  const binBeforeRemoteAw = ws0.sentBinary.length;
                  ws0.serverSendBinary(awEnc.toBytes());
                  assert(
                    sync.awareness.getStates().has(remoteDoc.clientID) && ws0.sentBinary.length === binBeforeRemoteAw,
                    "remote MSG_AWARENESS applied without echo"
                  );
                  remoteAw.destroy();
                  remoteDoc.destroy();

                  // MSG_QUERY_AWARENESS replies with actual local clientID state; unknown binary frame type sends nothing
                  const qEnc = new Encoder();
                  qEnc.writeUint(MSG_QUERY_AWARENESS);
                  const binBeforeQuery = ws0.sentBinary.length;
                  ws0.serverSendBinary(qEnc.toBytes());
                  assert(ws0.sentBinary.length === binBeforeQuery + 1, "MSG_QUERY_AWARENESS replies with local awareness");
                  const decodedQ = decodeAwarenessFrame(ws0.sentBinary.at(-1)!);
                  assert(
                    (decodedQ.get(sync.doc.clientID)?.user as { name?: string } | undefined)?.name === "bridge",
                    "MSG_QUERY_AWARENESS reply encodes doc.clientID local state"
                  );

                  // Unknown message type (77) while localState is set must NOT trigger awareness reply!
                  const binBeforeUnknown = ws0.sentBinary.length;
                  ws0.serverSendBinary(new Uint8Array([77]));
                  assert(ws0.sentBinary.length === binBeforeUnknown, "unknown binary message type sends no reply");

                  // MSG_STORED & malformed binary frame (logged, does not crash)
                  const stEnc = new Encoder();
                  stEnc.writeUint(MSG_STORED);
                  ws0.serverSendBinary(stEnc.toBytes());
                  ws0.serverSendBinary(new Uint8Array([MSG_AWARENESS, 100]));
                  assert(
                    logs.some((l) => l.includes("ignored malformed frame:")),
                    "malformed binary logged"
                  );

                  // DocProblemTracker.onFrame: bad JSON, non-object JSON, invalid problem / invalid clear frames, valid problem (savedAt/syntax/column vs defaults), problems-clear
                  ws0.serverSendText("not-json");
                  ws0.serverSendText("null");
                  ws0.serverSendText(JSON.stringify({ type: "problem" })); // missing message
                  ws0.serverSendText(JSON.stringify({ type: "other", message: "ignore-me" })); // wrong type
                  ws0.serverSendText(
                    JSON.stringify({
                      type: "problem",
                      path: "app.js",
                      line: 3,
                      column: 5,
                      message: "bad syntax",
                      source: "syntax",
                      savedAt: 1000,
                    })
                  );
                  ws0.serverSendText(JSON.stringify({ type: "problem", message: "boom runtime" }));
                  await settleTurns(twoProbs, "two problem frames");
                  assert(
                    codeProblems.length === 2 &&
                      codeProblems[0]!.source === "syntax" &&
                      codeProblems[0]!.path === "app.js" &&
                      codeProblems[0]!.line === 3 &&
                      codeProblems[0]!.column === 5 &&
                      codeProblems[0]!.savedAt === new Date(1000).toISOString() &&
                      codeProblems[1]!.source === "runtime" &&
                      codeProblems[1]!.path === "" &&
                      codeProblems[1]!.line === 0 &&
                      !("column" in codeProblems[1]!) &&
                      Date.parse(codeProblems[1]!.savedAt) > 1_000_000_000_000,
                    "problem frames parse syntax/runtime/column/savedAt/defaults and reject malformed frames"
                  );
                  const probFile = join(dir, ".erga-problems.json");
                  await sync.recordRuntimeProblem({ path: "direct.js", line: 1, message: "direct-rt", source: "runtime", savedAt: 2000 });
                  assert(existsSync(probFile), "problem frame writes .erga-problems.json");
                  // Non-matching problems-clear frames must NOT clear app.js! Drain writeQueue via noop clear first so disk read is never premature!
                  ws0.serverSendText(JSON.stringify({ type: "problems-clear" }));
                  ws0.serverSendText(JSON.stringify({ type: "other", paths: ["app.js"] }));
                  await sync.clearRuntimeProblems(["noop.js"]);
                  const probJson = readFileSync(probFile, "utf8");
                  assert(
                    probJson.includes("bad syntax") &&
                      probJson.includes("boom runtime") &&
                      probJson.includes("direct-rt") &&
                      !probJson.includes("ignore-me"),
                    "problem frames written and invalid problems-clear ignored"
                  );
                  ws0.serverSendText(JSON.stringify({ type: "problems-clear", paths: ["app.js", 123, ""] }));
                  await sync.clearRuntimeProblems(["direct.js"]);
                  assert(
                    !existsSync(probFile) || !readFileSync(probFile, "utf8").includes("bad syntax"),
                    "problems-clear removes cleared path"
                  );

                  // Live MSG_SYNC roomInfo epoch update updates this.epoch; empty epoch does NOT clear it!
                  room.epoch = "ep-live";
                  room.doc.transact(() => roomInfo(room.doc).set("epoch", "ep-live"), "server");
                  room.doc.transact(() => roomInfo(room.doc).set("epoch", ""), "server");

                  // Normal close -> sets "reconnecting", clears pinger, nulls this.ws, deduplicates scheduleReconnect, exponential backoff (250..5000 cap)
                  openMode = "error";
                  ws0.serverClose(1006, "net-drop");
                  assert(
                    statuses.at(-1) === "reconnecting" && intervals.delays().filter((d) => d === 15_000).length === 0,
                    "ws close sets reconnecting and clears 15s pinger interval"
                  );
                  // Even if ws0.readyState were still OPEN, this.ws was nulled so sendBytes must NOT send on ws0!
                  ws0.readyState = ws0.OPEN;
                  const ws0BinAfterClose = ws0.sentBinary.length;
                  sync.doc.transact(() => textAt(sync.doc, "app.js")!.insert(0, "//q\n"), "local-null-check");
                  assert(ws0.sentBinary.length === ws0BinAfterClose, "close nulls this.ws so sendBytes skips closed socket");
                  ws0.readyState = ws0.CLOSED;

                  // First retry -> tries=2 (500ms); re-firing close on ws0 while reconnectTimer is armed must NOT schedule a 2nd timer (L466)!
                  timers.fireAll();
                  await flushTurns(4);
                  assert(timers.count() === 1 && timers.delays()[0] === 500, `expected 500ms after first retry, got ${timers.delays()}`);
                  ws0.readyState = ws0.OPEN;
                  ws0.serverClose(1006, "dup-close");
                  assert(timers.count() === 1, "scheduleReconnect deduplicates when reconnectTimer already armed");
                  for (const expectedDelay of [1000, 2000, 4000, 5000, 5000]) {
                    timers.fireNext();
                    await flushTurns(4);
                    assert(timers.delays()[0] === expectedDelay, `expected backoff ${expectedDelay}ms, got ${timers.delays()[0]}`);
                  }

                  // Reconnect succeeds -> uses live epoch ep-live, resets tries & sends initial awareness containing doc.clientID!
                  openMode = "normal";
                  timers.fireNext();
                  await flushTurns(6);
                  const wsRec = sockets.at(-1)!;
                  assert(wsRec.url.endsWith("/api/room?epoch=ep-live"), `reconnect uses live MSG_SYNC epoch ep-live, got ${wsRec.url}`);
                  const recAwFrame = wsRec.sentBinary.find((f) => f[0] === MSG_AWARENESS);
                  assert(statuses.at(-1) === "synced" && recAwFrame != null, "reconnect sends sync step1 + awareness");
                  const decodedRecAw = decodeAwarenessFrame(recAwFrame);
                  assert(
                    (decodedRecAw.get(sync.doc.clientID)?.user as { name?: string } | undefined)?.name === "bridge",
                    "reconnect awareness frame carries doc.clientID local state"
                  );

                  // Second open event replaces existing pinger without leaking a duplicate 15s interval (L413)!
                  wsRec.readyState = wsRec.CONNECTING;
                  wsRec.serverOpen();
                  assert(intervals.delays().filter((d) => d === 15_000).length === 1, "re-open clears prior pinger interval");

                  // Stale socket close (ws0 firing close while wsRec is live!) does NOT null live wsRec (kills L436 if (true)!)
                  assert(intervals.count() >= 2, "poller + pinger active before stale close");
                  ws0.readyState = ws0.OPEN;
                  ws0.serverClose(1006, "stale");
                  const wsRecBinBefore = wsRec.sentBinary.length;
                  sync.doc.transact(() => textAt(sync.doc, "app.js")!.insert(0, "//still-live\n"), "local-stale-check");
                  assert(wsRec.sentBinary.length > wsRecBinBefore, "stale socket close leaves live this.ws intact");

                  // Track EVERY awareness removal event & origin on stop() (L270 removeAwarenessStates emits first, before destroy!)
                  const removedEvents: { removed: number[]; origin: unknown }[] = [];
                  sync.awareness.on("update", ({ removed }: { removed: number[] }, orig: unknown) => {
                    removedEvents.push({ removed, origin: orig });
                  });
                  // Arm a debounce timer before stop({ exiting: true })
                  vw.emit("change", "app.js");
                  assert(timers.count() >= 1 && intervals.count() >= 1, "timers + poller active before stop");
                  await sync.stop({ exiting: true });
                  assert(
                    watcherClosed === 0 &&
                      statuses.at(-1) === "closed" &&
                      wsRec.closeCode === 1000 &&
                      wsRec.closeReason === "closed" &&
                      timers.count() === 0 &&
                      intervals.count() === 0 &&
                      removedEvents.length >= 2 &&
                      removedEvents[0]!.removed.includes(sync.doc.clientID) &&
                      removedEvents[0]!.origin === "local",
                    "stop({exiting:true}) clears timers/intervals, closes ws(1000,'closed'), removes awareness with 'local', skips watcher.close"
                  );
                  // Second stop() is a clean no-op; close event actually firing after stop() schedules 0 reconnect timers (L466)!
                  const closedCount = statuses.filter((st) => st === "closed").length;
                  await sync.stop();
                  assert(statuses.filter((st) => st === "closed").length === closedCount, "second stop() is a no-op");
                  wsRec.readyState = wsRec.OPEN;
                  wsRec.serverClose(1006, "post-stop");
                  assert(timers.count() === 0, "close after stop schedules no reconnect");
                } finally {
                  await sync.stop();
                }

                // 1b. stop() while pinger + poller + debounce active (clears all!), AND while reconnectTimer is armed, AND default pollEveryMs (1000ms)!
                openMode = "normal";
                const syncDefPoll = new YjsDiskSync({
                  origin,
                  docId: "doc-net",
                  dir: join(home, "docs-defpoll"),
                  base: join(home, "base-defpoll"),
                  token: async () => "tok",
                  watch: trackingWatch,
                });
                try {
                  await settleTurns(syncDefPoll.start(), "defpoll start");
                  assert(
                    intervals.delays().includes(1000) && intervals.delays().includes(15_000),
                    "default pollEveryMs 1000ms + 15s pinger"
                  );
                  watcherClosed = 0;
                  let docDestroys = 0;
                  const origDocDestroy = syncDefPoll.doc.destroy.bind(syncDefPoll.doc);
                  syncDefPoll.doc.destroy = () => {
                    docDestroys++;
                    origDocDestroy();
                  };
                  // Make ws.close throw so ONLY stop()'s own clearInterval(this.pinger) clears pinger (kills L264!)
                  const wsDef = sockets.at(-1)!;
                  wsDef.close = () => {
                    throw new Error("ws-close-boom");
                  };
                  await syncDefPoll.stop();
                  assert(
                    intervals.count() === 0 && watcherClosed === 1 && docDestroys === 1,
                    "stop clears pinger + poller even when ws.close throws, closes watcher & destroys doc once"
                  );
                  await syncDefPoll.stop();
                  assert(watcherClosed === 1 && docDestroys === 1, "second stop() returns early before doc.destroy (L256)");
                } finally {
                  await syncDefPoll.stop();
                }

                // 1b2. stop() while reconnectTimer is armed clears reconnectTimer!
                const syncRecStop = new YjsDiskSync({
                  origin,
                  docId: "doc-net",
                  dir: join(home, "docs-recstop"),
                  base: join(home, "base-recstop"),
                  token: async () => "tok",
                  watch: vw.watch,
                });
                try {
                  await settleTurns(syncRecStop.start(), "recstop start");
                  sockets.at(-1)!.serverClose(1006, "drop-for-stop");
                  assert(timers.count() === 1, "reconnectTimer armed");
                  await syncRecStop.stop();
                  assert(timers.count() === 0 && intervals.count() === 0, "stop clears reconnectTimer & poller");
                } finally {
                  await syncRecStop.stop();
                }

                // 1c. Epoch resolution precedence on fetchStart: (i) hello.epoch absent -> roomInfo epoch; (ii) hello.epoch wins over roomInfo; (iii) neither -> no ?epoch= param!
                const makeStartRes = (hello: Record<string, unknown>, docEpoch?: string) => {
                  const d = new DocSet();
                  if (docEpoch !== undefined) roomInfo(d).set("epoch", docEpoch);
                  const state = Y.encodeStateAsUpdate(d.tree);
                  d.destroy();
                  return new Response(new Uint8Array(encodeStart(hello, ["", state])), { status: 200 });
                };
                for (const tc of [
                  { name: "doc-fallback", hello: {}, docEpoch: "ep-doc", expectEpoch: "ep-doc" },
                  { name: "hello-wins", hello: { epoch: "ep-hello" }, docEpoch: "ep-doc", expectEpoch: "ep-hello" },
                  { name: "no-epoch", hello: {}, docEpoch: undefined, expectEpoch: null },
                ]) {
                  startOverride = () => makeStartRes(tc.hello, tc.docEpoch);
                  const syncEp = new YjsDiskSync({
                    origin,
                    docId: "doc-net",
                    dir: join(home, `docs-ep-${tc.name}`),
                    base: join(home, `base-ep-${tc.name}`),
                    token: async () => "tok",
                    watch: vw.watch,
                  });
                  try {
                    await settleTurns(syncEp.start(), `epoch ${tc.name}`);
                    const wsEp = sockets.at(-1)!;
                    if (tc.expectEpoch === null) {
                      assert(!wsEp.url.includes("epoch="), `expected no epoch param for ${tc.name}, got ${wsEp.url}`);
                    } else {
                      assert(wsEp.url.endsWith(`/api/room?epoch=${tc.expectEpoch}`), `expected ${tc.expectEpoch}, got ${wsEp.url}`);
                    }
                  } finally {
                    await syncEp.stop();
                  }
                }
                startOverride = null;

                // 2. 4404 gone on initial connect -> status "gone" & rejects "Document was deleted." (and normal stop() closes watcher!)
                openMode = "4404";
                watcherClosed = 0;
                const goneStatuses: SyncStatus[] = [];
                const syncGone = new YjsDiskSync({
                  origin,
                  docId: "doc-net",
                  dir: join(home, "docs-gone"),
                  base: join(home, "base-gone"),
                  token: async () => "tok",
                  watch: trackingWatch,
                  onStatus: (s) => goneStatuses.push(s),
                });
                const rGone = await settleTurns(syncGone.start(), "4404 start");
                assert(
                  "error" in rGone &&
                    String(rGone.error).includes("Document was deleted.") &&
                    goneStatuses.includes("gone") &&
                    watcherClosed === 1,
                  "4404 sets gone, rejects, and catch calls stop() closing watcher"
                );

                // 3. Initial WS error rejects "Could not open room WebSocket."
                openMode = "error";
                const syncErr = new YjsDiskSync({
                  origin,
                  docId: "doc-net",
                  dir: join(home, "docs-err"),
                  base: join(home, "base-err"),
                  token: async () => "tok",
                  watch: vw.watch,
                });
                const rErr = await settleTurns(syncErr.start(), "ws error start");
                assert("error" in rErr && String(rErr.error).includes("Could not open room WebSocket."), "WS error rejects start");

                // 4. stop() while WS connecting -> subsequent open closes socket (1000, "closed"), sends NO MSG_SYNC, and starts NO pinger (kills L397!)
                openMode = "manual";
                const syncStopConn = new YjsDiskSync({
                  origin,
                  docId: "doc-net",
                  dir: join(home, "docs-sc"),
                  base: join(home, "base-sc"),
                  token: async () => "tok",
                  watch: vw.watch,
                });
                const socksBeforeSc = sockets.length;
                const pSc = syncStopConn.start();
                await waitUntil(() => sockets.length > socksBeforeSc, "manual ws constructed");
                const wsManual = sockets.at(-1)!;
                await syncStopConn.stop();
                wsManual.readyState = wsManual.CONNECTING;
                wsManual.serverOpen();
                const rSc = await settleTurns(pSc, "stop before ws open");
                assert(
                  "value" in rSc &&
                    wsManual.closeCode === 1000 &&
                    wsManual.closeReason === "closed" &&
                    wsManual.sentBinary.length === 0 &&
                    intervals.count() === 0,
                  "open after stop closes socket cleanly without syncing or starting pinger"
                );
                openMode = "normal";
              }
            );
          }
        );
      });
    });
  });

  // 2. reAdoptEpoch edge cases: resurrect edited deleted file, drop unchanged deleted file, preserve keep.md & keep.bin, clean stale disk file,
  //    base==null local file in new epoch (L513), log stale epoch (L448), needsReAdopt reset (L517), 4409 retry Error vs string (L522) without stale WS (L449/L470),
  //    hello vs roomInfo vs null epoch precedence in reAdoptEpoch (L499), and stop() while reAdoptEpoch askStart is pending (resolve L483 & reject L523) or during syncRemoteToDisk (L376)
  await withTempDir("erga-sync-readopt-", async (home) => {
    const dir = join(home, "docs");
    const base = join(home, "base");
    const room = new VirtualYjsRoom("doc-ep", "ep-1");
    room.setText("edited-deleted.md", "base-ed");
    room.setText("unchanged-deleted.md", "base-un");
    room.setText("keep.md", "line1\n");
    room.setAsset("keep.bin", new Uint8Array([4, 5, 6, 7]));

    await withControlledTimers(async (timers) => {
      let startCalls = 0;
      let startMode: "room" | "err-error" | "err-string" | "hello-override" | "doc-only" | "no-epoch" | "defer-resolve" | "defer-reject" =
        "room";
      let resolveDeferredStart: ((r: Response) => void) | null = null;
      let rejectDeferredStart: ((e: unknown) => void) | null = null;
      let assetFetchHook: (() => Promise<void>) | null = null;

      await withFetchStub(
        async (input, init) => {
          const url = String(input);
          if (url.includes("/doc/late-stop.bin") && assetFetchHook) {
            const hook = assetFetchHook;
            assetFetchHook = null;
            await hook();
          }
          // (A start's first answer: a start may ask for more, POST.)
          if (url.includes("/api/start") && init?.method != "POST") {
            startCalls++;
            if (startMode === "err-error") throw new Error("err-boom");
            if (startMode === "err-string") throw "raw-boom";
            if (startMode === "defer-resolve" || startMode === "defer-reject") {
              return new Promise<Response>((res, rej) => {
                resolveDeferredStart = res;
                rejectDeferredStart = rej;
              });
            }
            if (startMode === "hello-override" || startMode === "doc-only" || startMode === "no-epoch") {
              const d = new DocSet();
              putText(d, "keep.md", new Y.Text("line1\n"));
              if (startMode !== "no-epoch") roomInfo(d).set("epoch", "ep-from-doc");
              const hello = startMode === "hello-override" ? { epoch: "ep-from-hello" } : {};
              const state = Y.encodeStateAsUpdate(d.tree);
              d.destroy();
              return new Response(new Uint8Array(encodeStart(hello, ["", state])), { status: 200 });
            }
          }
          return room.handleFetch(input, init);
        },
        async () => {
          const sockets: VirtualWebSocket[] = [];
          await withVirtualWebSocket(
            {
              onConnect: (ws) => {
                sockets.push(ws);
                room.onWsConnect(ws);
              },
              onSend: (ws, data) => room.onWsSend(ws, data),
            },
            async () => {
              const logs: string[] = [];
              const statuses: SyncStatus[] = [];
              let tokenCalls = 0;
              const sync = new YjsDiskSync({
                origin: "https://erga.example.com",
                docId: "doc-ep",
                dir,
                base,
                token: async () => {
                  tokenCalls++;
                  return "tok";
                },
                watch: createVirtualWatcher().watch,
                onStatus: (s) => statuses.push(s),
                log: (l) => logs.push(l),
              });
              try {
                await settleTurns(sync.start(), "readopt start");
                await settleTurns(sync.flush(), "readopt init flush");

                // Locally edit edited-deleted.md & add local-both.md via disk flush (leaves remoteBase="base-ed" for edited-deleted.md, undefined for local-both.md, and 0 remoteCoalescer timers!), plus the agent's new unread-extra.md right before resetEpoch (it stays, and reaches the document)
                writeFileSync(join(dir, "edited-deleted.md"), "locally-edited");
                writeFileSync(join(dir, "local-both.md"), "local-created");
                await settleTurns(sync.flush(), "readopt pre-edit flush");
                writeFileSync(join(dir, "unread-extra.md"), "keep-me");

                // First two reAdoptEpoch askStart attempts fail (once Error, once raw string) -> verifies L448, L449, L470, L522!
                const socketsBefore4409 = sockets.length;
                startMode = "err-error";
                room.resetEpoch("ep-2", { "keep.md": "line1\nremote2", "local-both.md": "remote-created" });
                room.setAsset("keep.bin", new Uint8Array([4, 5, 6, 7]));
                await waitUntil(
                  () => logs.some((l) => l.includes("epoch re-adopt failed: err-boom")) && timers.count() >= 1,
                  "4409 err-boom logged"
                );
                assert(
                  logs.some((l) => l.includes("stale epoch, adopting local edits onto fresh room state")) &&
                    sockets.length === socketsBefore4409,
                  "4409 logs stale epoch, logs Error re-adopt failure, and did not open stale WS"
                );

                // Fire reconnect timer -> hits err-string (must call reAdoptEpoch, NOT connectSocket!)
                startMode = "err-string";
                timers.fireAll();
                await waitUntil(
                  () => logs.some((l) => l.includes("epoch re-adopt failed: raw-boom")) && timers.count() >= 1,
                  "4409 raw-boom logged"
                );
                assert(
                  sockets.length === socketsBefore4409,
                  "reconnect after 4409 retries reAdoptEpoch (not connectSocket) and logs non-Error failure"
                );

                // Next retry succeeds!
                startMode = "room";
                const startsBeforeOk = startCalls;
                timers.fireAll();
                await waitUntil(
                  () => sockets.length > socketsBefore4409 && sockets.at(-1)!.readyState === sockets.at(-1)!.OPEN,
                  "reAdopt recovered WS"
                );
                await settleTurns(sync.flush(), "readopt post flush");
                await flushTurns(6);
                assert(startCalls === startsBeforeOk + 1, "retry fetched /api/start once on recovery");

                const snap = room.snapshotTexts();
                assert(
                  snap["edited-deleted.md"] === "locally-edited" &&
                    !("unchanged-deleted.md" in snap) &&
                    snap["keep.md"] === "line1\nremote2" &&
                    snap["local-both.md"] === "remote-created" &&
                    existsSync(join(dir, "keep.md")) &&
                    existsSync(join(dir, "keep.bin")) &&
                    snap["unread-extra.md"] === "keep-me" &&
                    readFileSync(join(dir, "unread-extra.md"), "utf8") === "keep-me",
                  "reAdoptEpoch resurrects edited deleted, drops unchanged deleted, keeps text+asset on disk, keeps an unread new file, handles base==null"
                );

                // Verify needsReAdopt was reset to false (L517): normal 1006 disconnect reconnects via connectSocket WITHOUT calling /api/start!
                const startsBefore1006 = startCalls;
                const socksBefore1006 = sockets.length;
                sockets.at(-1)!.serverClose(1006, "normal-drop");
                timers.fireNext();
                await waitUntil(() => sockets.length > socksBefore1006, "normal 1006 reconnect opened");
                await flushTurns(4);
                assert(startCalls === startsBefore1006, "normal reconnect after reAdoptEpoch does NOT re-call /api/start");

                // Test reAdoptEpoch epoch precedence (L499): hello wins, doc fallback, null!
                for (const mode of ["doc-only", "hello-override", "no-epoch"] as const) {
                  startMode = mode;
                  room.epoch = mode === "doc-only" ? "ep-from-doc" : mode === "hello-override" ? "ep-from-hello" : "ep-2";
                  const prevSocks = sockets.length;
                  sockets.at(-1)!.serverClose(4409, "stale");
                  await waitUntil(
                    () => sockets.length > prevSocks && sockets.at(-1)!.readyState === sockets.at(-1)!.OPEN,
                    `reAdopt ${mode} ws opened`
                  );
                  const url = sockets.at(-1)!.url;
                  if (mode === "doc-only") assert(url.endsWith("?epoch=ep-from-doc"), `reAdopt doc fallback: ${url}`);
                  else if (mode === "hello-override") assert(url.endsWith("?epoch=ep-from-hello"), `reAdopt hello wins: ${url}`);
                  else assert(!url.includes("epoch="), `reAdopt no epoch: ${url}`);
                }
                startMode = "room";

                // Stop during syncRemoteToDisk right before connectSocket() (kills L376 connectSocket closed guard!)
                room.sockets.clear();
                room.setAsset("late-stop.bin", new Uint8Array([8, 9, 10]));
                let tokensAtStop = 0;
                let hookRan = false;
                assetFetchHook = async () => {
                  await sync.stop();
                  tokensAtStop = tokenCalls;
                  hookRan = true;
                };
                sockets.at(-1)!.serverClose(4409, "stale-stop-mid-sync");
                await waitUntil(() => hookRan && existsSync(join(dir, "late-stop.bin")), "assetFetchHook & disk write ran");
                await waitFsHops(dir, 8);
                assert(tokenCalls === tokensAtStop, "connectSocket returns immediately without calling token() when closed");
              } finally {
                await sync.stop();
              }

              // Stop while reAdoptEpoch askStart is pending -> both resolve (L483) and reject (L523) keep closed, preserve disk, and schedule 0 timers!
              for (const mode of ["defer-resolve", "defer-reject"] as const) {
                startMode = "room";
                const stList: SyncStatus[] = [];
                const dStop = join(home, `docs-${mode}`);
                const syncStop = new YjsDiskSync({
                  origin: "https://erga.example.com",
                  docId: "doc-ep",
                  dir: dStop,
                  base: join(home, `base-${mode}`),
                  token: async () => "tok",
                  watch: createVirtualWatcher().watch,
                  onStatus: (s) => stList.push(s),
                });
                try {
                  await settleTurns(syncStop.start(), `start ${mode}`);
                  startMode = mode;
                  resolveDeferredStart = null;
                  rejectDeferredStart = null;
                  const sockCount = sockets.length;
                  sockets.at(-1)!.serverClose(4409, "stale");
                  await waitUntil(() => resolveDeferredStart != null, `deferred start reached (${mode})`);
                  await syncStop.stop();
                  if (mode === "defer-resolve") {
                    writeFileSync(join(dStop, "keep-after-stop.md"), "untouched");
                    resolveDeferredStart!(room.handleFetch("https://erga.example.com/d/doc-ep/api/start"));
                  } else {
                    rejectDeferredStart!(new Error("late-fail"));
                  }
                  await waitFsHops(dStop, 8);
                  assert(
                    sockets.length === sockCount &&
                      stList.at(-1) === "closed" &&
                      timers.count() === 0 &&
                      (mode !== "defer-resolve" || existsSync(join(dStop, "keep-after-stop.md"))),
                    `stop during pending reAdoptEpoch (${mode}) leaves status closed with no new WS, disk sync, or timer`
                  );
                } finally {
                  await syncStop.stop();
                }
              }
            }
          );
        }
      );
    });
  });

  // 3. askStart HTTP 500 failure rejects start() cleanly
  await withTempDir("erga-sync-start-fail-", async (home) => {
    await withFetchStub(
      async () => new Response("server error", { status: 500 }),
      async () => {
        const sync = new YjsDiskSync({
          origin: "https://erga.example.com",
          docId: "doc-fail",
          dir: join(home, "docs"),
          base: join(home, "base"),
          token: async () => "tok",
          watch: createVirtualWatcher().watch,
        });
        let errMsg = "";
        try {
          await sync.start();
        } catch (e) {
          errMsg = e instanceof Error ? e.message : String(e);
        }
        assert(errMsg.includes("/d/doc-fail/api/start failed (500): server error"), "askStart 500 rejects with status & body");
      }
    );
  });

  // 4. Bridge-generated AGENTS.md never syncs, remote user AGENTS.md overwrites it cleanly without conflict, and both it and a local index.html edit fire onText
  await withTempDir("erga-sync-guides-", async (home) => {
    const dir = join(home, "docs");
    const base = join(home, "base");
    const room = new VirtualYjsRoom("doc-g", "ep-1");
    room.setText("index.html", "<!doctype html><h1>Start</h1>");
    let guideInputs = 0;
    const vw = createVirtualWatcher();
    await withControlledTimers(async (timers) => {
      await withFetchStub(
        (input, init) => room.handleFetch(input, init),
        async () => {
          await withVirtualWebSocket(
            { onConnect: (ws) => room.onWsConnect(ws), onSend: (ws, data) => room.onWsSend(ws, data) },
            async () => {
              const sync = new YjsDiskSync({
                origin: "https://erga.example.com",
                docId: "doc-g",
                dir,
                base,
                token: async () => "tok",
                watch: vw.watch,
                onText: (rel) => void (rel == "index.html" || rel == "AGENTS.md" ? guideInputs++ : 0),
              });
              try {
                await settleTurns(sync.start(), "guides start");
                await settleTurns(sync.flush(), "guides init flush");
                for (const name of ["AGENTS.md", "AGENTS.override.md"]) {
                  writeFileSync(join(dir, name), `${BRIDGE_GENERATED_MARKER}\n# Generated\n`);
                  vw.emit("change", name);
                }
                timers.fireNext();
                await settleTurns(sync.flush(), "skip bridge-generated guides");
                const synced = room.snapshotTexts();
                assert(!("AGENTS.md" in synced) && !("AGENTS.override.md" in synced), "bridge-generated guides never sync");
                const atStart = guideInputs;
                room.setText("AGENTS.md", "# Real remote AGENTS\n");
                await settleTurns(sync.flush(), "remote AGENTS.md overwrite");
                assert(
                  readFileSync(join(dir, "AGENTS.md"), "utf8") === "# Real remote AGENTS\n" &&
                    !("AGENTS (agent copy).md" in room.snapshotTexts()) &&
                    guideInputs > atStart,
                  "remote AGENTS.md overwrites bridge-generated AGENTS.md without conflict, and fires onText"
                );
                const before = guideInputs;
                writeFileSync(join(dir, "index.html"), "<!doctype html><h1>Local</h1>");
                vw.emit("change", "index.html");
                timers.fireNext();
                await settleTurns(sync.flush(), "local index.html edit");
                assert(guideInputs > before, "local index.html fires onText");
                const edited = guideInputs;
                writeFileSync(join(dir, "AGENTS.md"), "# Real local AGENTS\n");
                vw.emit("change", "AGENTS.md");
                timers.fireNext();
                await settleTurns(sync.flush(), "local AGENTS.md edit");
                const deleted = guideInputs;
                rmSync(join(dir, "AGENTS.md"));
                vw.emit("rename", "AGENTS.md");
                timers.fireNext();
                await settleTurns(sync.flush(), "local AGENTS.md delete");
                assert(
                  deleted > edited && guideInputs > deleted && !("AGENTS.md" in room.snapshotTexts()),
                  "a local AGENTS.md edit and its delete each fire onText"
                );
              } finally {
                await sync.stop();
              }
            }
          );
        }
      );
    });
  });
}
