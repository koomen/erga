// Deep boundary checks for client/shell/shell-room.ts,
// imported by dev/oracles/client/doc-files-cache-laws.ts.

import { type EarlySocket, type ShellPresence, ShellRoom } from "../../../client/shell/shell-room.ts";
import type { Hello } from "../../../contracts/http/document.ts";
import { encodeStart, PING, PONG } from "../../../contracts/room/socket.ts";
import { SIGNED_OUT } from "../../../shared/offline.ts";

const fail = (msg: string) => msg;
const eq = (a: unknown, b: unknown) => a === b;
const flush = async (n = 14) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};
async function mustResolve<T>(p: Promise<T>): Promise<{ ok: true; val: T } | { ok: false }> {
  let out: { ok: true; val: T } | { ok: false } | null = null;
  p.then(
    (val) => {
      out = { ok: true, val };
    },
    () => {
      out = { ok: false };
    }
  );
  await flush(20);
  return out ?? { ok: false };
}
async function mustReject(p: Promise<unknown>): Promise<Error | null> {
  let err: Error | null = null;
  p.then(
    () => {},
    (e) => {
      err = e instanceof Error ? e : new Error(String(e));
    }
  );
  await flush(20);
  return err;
}
const makePortPair = () => {
  const mk = () => {
    const p: any = {
      closed: false,
      onmessage: null as ((ev: { data: unknown }) => void) | null,
      transfers: [] as (Transferable[] | undefined)[],
      peer: null as any,
      postMessage(data: unknown, transfer?: Transferable[]) {
        if (p.closed || p.peer?.closed) return;
        p.transfers.push(transfer);
        const target = p.peer;
        queueMicrotask(() => {
          if (!target.closed) target.onmessage?.({ data });
        });
      },
      close() {
        p.closed = true;
      },
    };
    return p;
  };
  const port1 = mk();
  const port2 = mk();
  port1.peer = port2;
  port2.peer = port1;
  return {
    port1: port1 as MessagePort & { closed: boolean; transfers: (Transferable[] | undefined)[] },
    port2: port2 as MessagePort & { closed: boolean; transfers: (Transferable[] | undefined)[] },
  };
};

/** Covers ShellRoom: start/early/relay/port/lastStored/persist/offline/ping-pong/title/problem/presence/4403-4404-4409/refused/signedOut. */
export async function checkShellRoomDocCacheBoundaries(): Promise<string | null> {
  const keys = [
    "window",
    "location",
    "WebSocket",
    "localStorage",
    "indexedDB",
    "addEventListener",
    "removeEventListener",
    "setTimeout",
    "clearTimeout",
    "setInterval",
    "clearInterval",
  ] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));

  const storage = new Map<string, string>();
  const winListeners = new Map<string, ((e: any) => void)[]>();
  const timers = new Map<number, { fn: () => void; ms: number; interval: boolean }>();
  let tSeq = 1;
  const c = { signedOutMark: false, clearCalls: 0, locReloads: 0, presCount: 0, hasClearFn: true };
  const clearOrder: string[] = [];
  const defaultSockets: FakeWS[] = [];

  class FakeWS {
    readyState = 0;
    binaryType = "blob";
    onopen: (() => void) | null = null;
    onclose: ((e: { code: number }) => void) | null = null;
    onmessage: ((e: { data: unknown }) => void) | null = null;
    onerror: (() => void) | null = null;
    sent: unknown[] = [];
    closed = false;
    throwSend = false;
    early?: (string | ArrayBuffer)[];
    constructor(readonly url: string) {
      defaultSockets.push(this);
    }
    send(d: unknown) {
      if (this.throwSend) throw new Error("send fail");
      this.sent.push(d);
    }
    close() {
      this.closed = true;
      this.readyState = 3;
    }
  }

  Object.defineProperty(globalThis, "WebSocket", { value: FakeWS, configurable: true, writable: true });
  Object.defineProperty(globalThis, "localStorage", {
    value: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => void storage.set(k, v),
      removeItem: (k: string) => void storage.delete(k),
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "indexedDB", {
    value: { databases: async () => (c.signedOutMark ? [{ name: SIGNED_OUT }] : []) },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "location", {
    value: { reload: () => c.locReloads++ },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "window", {
    value: {
      get ergaFrames() {
        return c.hasClearFn
          ? {
              clearDocCache: async () => {
                c.clearCalls++;
                clearOrder.push("clear");
              },
            }
          : {};
      },
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "addEventListener", {
    value: (t: string, fn: (e: any) => void, opts?: { signal?: AbortSignal }) => {
      winListeners.set(t, [...(winListeners.get(t) ?? []), fn]);
      opts?.signal?.addEventListener("abort", () => {
        winListeners.set(
          t,
          (winListeners.get(t) ?? []).filter((x) => x !== fn)
        );
      });
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "removeEventListener", {
    value: (t: string, fn: (e: any) => void) =>
      winListeners.set(
        t,
        (winListeners.get(t) ?? []).filter((x) => x !== fn)
      ),
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "setTimeout", {
    value: (fn: () => void, ms = 0) => {
      const id = tSeq++;
      timers.set(id, { fn, ms, interval: false });
      return id;
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "clearTimeout", {
    value: (id: number) => void timers.delete(id),
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "setInterval", {
    value: (fn: () => void, ms = 0) => {
      const id = tSeq++;
      timers.set(id, { fn, ms, interval: true });
      return id;
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "clearInterval", {
    value: (id: number) => void timers.delete(id),
    configurable: true,
    writable: true,
  });

  const mkHello = (epoch: string, canEdit = true): Hello =>
    ({
      type: "hello",
      epoch,
      info: { id: "d1", title: "Doc" },
      tree: { canEdit, files: [] },
    }) as unknown as Hello;

  try {
    // 1. Relay mode + deferred start bytes + port attached BEFORE start resolves + persist before start + earlyBinary cap 128 + MSG_STORED + live binary + detach/noop/attach + comments + presence/others/shown/hasCaret + title/problem + ping/pong + offline + 4403
    const sockets: FakeWS[] = [];
    const events: unknown[] = [];
    const statuses: string[] = [];
    const startHello = mkHello("ep1", true);
    const startBytes = encodeStart(startHello, ["", new Uint8Array([1, 2, 3])]).slice().buffer;
    let resolveStart!: (b: ArrayBuffer | null) => void;
    const startP = new Promise<ArrayBuffer | null>((r) => {
      resolveStart = r;
    });
    const room = new ShellRoom({
      url: () => "wss://erga.example/d/d1/api/room?events=1&shell=1",
      start: startP,
      keep: "d1",
      relay: true,
      onEvent: (m) => events.push(m),
      onPresence: () => c.presCount++,
      onStatus: (s) => statuses.push(s),
      createSocket: (u) => {
        const s = new FakeWS(u);
        sockets.push(s);
        return s as unknown as WebSocket;
      },
      onReload: () => clearOrder.push("reload"),
    });

    // Offline before connected must NOT drop socket; sendTitle/sendProblem before open return false; persist before hello writes nothing yet
    const ws1 = sockets[0]!;
    for (const fn of [...(winListeners.get("offline") ?? [])]) fn({});
    if (ws1.closed) return fail("offline while disconnected must not drop");
    const preTitle = await mustResolve(room.sendTitle("Pre"));
    if (
      !preTitle.ok ||
      preTitle.val !== false ||
      room.sendProblem({ kind: "script", path: "a", line: 1, message: "m", page: "p" }) !== false
    )
      return fail("sendTitle/sendProblem while disconnected return false");
    room.persist();
    await flush();
    if (storage.has("erga:hello:d1")) return fail("persist before hello must not write localStorage");

    // Attach port BEFORE startKnown: receives NOTHING until startP resolves!
    const ch1 = makePortPair();
    const portMsgs: any[] = [];
    ch1.port2.onmessage = (e) => portMsgs.push(e.data);
    room.attachRoomPort(ch1.port1);
    await flush();
    if (portMsgs.length !== 0) return fail("attachRoomPort before startKnown must wait");
    resolveStart(startBytes);
    const hFromStart = await mustResolve(room.hello);
    if (!hFromStart.ok || hFromStart.val.epoch !== "ep1") return fail("ShellRoom start hello");
    if (!storage.has("erga:hello:d1")) return fail("started() persists when canPersist=true");
    if (portMsgs[0]?.type !== "start" || !(portMsgs[0]?.bytes instanceof ArrayBuffer) || ch1.port1.transfers[0]?.length !== 1)
      return fail("started() sends start bytes with transfer to waiting roomPort");

    // Socket opens -> sends PING; buffers up to 128 early binary frames before hello (129th dropped); MSG_STORED saved (non-MSG_STORED does not overwrite); hello opens port & flushes 128 with transfers
    if (ws1.binaryType !== "arraybuffer") return fail("relay sets binaryType=arraybuffer");
    ws1.readyState = 1;
    ws1.onopen?.();
    if (room.status !== "up" || !room.connected || ws1.sent[0] !== PING || statuses.at(-1) !== "up")
      return fail("open status & initial PING");
    ws1.onmessage?.({ data: new Uint8Array([4, 9, 8]).buffer });
    for (let i = 0; i < 128; i++) ws1.onmessage?.({ data: new Uint8Array([0, i]).buffer });
    ws1.onmessage?.({ data: PONG });
    ws1.onmessage?.({ data: 123 });
    ws1.onmessage?.({ data: "{bad-json" });
    ws1.onmessage?.({ data: JSON.stringify({ type: "presence", list: "not-array" }) });
    ws1.onmessage?.({ data: JSON.stringify({ type: "title-ack", id: "bad", ok: true }) });
    ws1.onmessage?.({ data: JSON.stringify({ type: "title-ack", id: 999, ok: true }) });
    ws1.onmessage?.({ data: JSON.stringify({ type: "tree" }) });
    if (c.presCount !== 0 || events.length !== 3 || (events.at(-1) as { type?: string })?.type !== "tree")
      return fail(`ignored invalid presence/title-ack, delivered tree: events=${events.length}`);
    ws1.onmessage?.({ data: JSON.stringify(startHello) });
    await flush();
    const flushedBins = portMsgs.filter((m) => m instanceof ArrayBuffer);
    if (!portMsgs.some((m) => m?.type === "open") || flushedBins.length !== 128)
      return fail(`earlyBinary flush count=${flushedBins.length}`);
    // Live binary frame while joined forwards immediately!
    const liveBin = new Uint8Array([0, 42]).buffer;
    ws1.onmessage?.({ data: liveBin });
    await flush();
    if (!(portMsgs.at(-1) instanceof ArrayBuffer) || new Uint8Array(portMsgs.at(-1))[1] !== 42)
      return fail("live binary frame forwards immediately");

    // Port binary frame relays to ws1; unknown control msg does NOT detach; detach pauses; attach re-sends lastStored (tag 4, NOT 0!) + MSG_QUERY_AWARENESS
    ch1.port2.postMessage({ type: "noop" });
    await flush();
    const clientBin = new Uint8Array([0, 7]).buffer;
    ch1.port2.postMessage(clientBin, [clientBin]);
    await flush();
    if (!ws1.sent.some((x) => x instanceof ArrayBuffer && new Uint8Array(x)[1] === 7)) return fail("port ArrayBuffer relays to ws");
    ch1.port2.postMessage({ type: "detach" });
    await flush();
    const sentBeforeDetach = ws1.sent.length;
    ch1.port2.postMessage(new Uint8Array([0, 9]).buffer);
    await flush();
    if (ws1.sent.length !== sentBeforeDetach) return fail("detached port must not relay");
    const msgsBeforeReattach = portMsgs.length;
    const xfersBefore = ch1.port1.transfers.length;
    ch1.port2.postMessage({ type: "attach" });
    await flush();
    const reattachSlice = portMsgs.slice(msgsBeforeReattach);
    const storedReply = reattachSlice.find((m) => m instanceof ArrayBuffer);
    if (
      !storedReply ||
      new Uint8Array(storedReply)[0] !== 4 ||
      !ch1.port1.transfers.slice(xfersBefore).some((x) => x && x.length === 1) ||
      !ws1.sent.some((x) => x instanceof Uint8Array && x[0] === 3)
    )
      return fail("re-attach sends lastStored (tag 4) with transfer and MSG_QUERY_AWARENESS");

    // Comments text frame relays to port; presence + others/shown/hasCaret (including undefined activeAt & tie-break)
    ws1.onmessage?.({ data: JSON.stringify({ type: "comments", items: [] }) });
    await flush();
    if (!portMsgs.some((m) => m?.type === "text")) return fail("comments relays to port");
    const list: ShellPresence[] = [
      { client: 1, user: { kind: "person", user: "ada", name: "Ada", color: "#111" }, activeAt: 10, cursorPath: "a.html" },
      { client: 2, user: { kind: "person", user: "bob", name: "Bob", color: "#222" }, activeAt: 5, cursorPath: "b.html" },
      { client: 4, user: { kind: "person", user: "bob", name: "Bob", color: "#222" }, activeAt: 5, cursorPath: "c.html" },
      { client: 9, user: { kind: "person", user: "bob", name: "Bob", color: "#222" }, activeAt: 1, cursorPath: "d.html" },
      { client: 6, user: { kind: "person", user: "cora", name: "Cora", color: "#444" } },
      { client: 7, user: { kind: "person", user: "cora", name: "Cora", color: "#444" } },
      { client: 5, user: { kind: "agent", user: "ada", name: "Bot", color: "#333" }, activeAt: 2 },
    ];
    ws1.onmessage?.({ data: JSON.stringify({ type: "presence", list }) });
    const shown = room.shown("ada");
    const othersAda = room.others("ada");
    if (
      !eq(c.presCount, 1) ||
      room.others().length !== 7 ||
      othersAda.length !== 6 ||
      !othersAda.some((p) => p.client === 5) ||
      shown.length !== 3 ||
      shown[0]!.client !== 4 ||
      shown[1]!.client !== 7 ||
      shown[2]!.client !== 5 ||
      !room.hasCaret(list[0]!, "a.html") ||
      room.hasCaret(list[0]!, "b.html")
    )
      return fail("presence/others/shown/hasCaret");

    // sendTitle & sendProblem payload types + readyState!=1 guard + throw guard
    const t1 = room.sendTitle("New");
    const titleMsg = JSON.parse(ws1.sent.at(-1) as string);
    if (titleMsg.type !== "title" || titleMsg.title !== "New") return fail("sendTitle payload");
    ws1.onmessage?.({ data: JSON.stringify({ type: "title-ack", id: titleMsg.id, ok: true }) });
    const t1r = await mustResolve(t1);
    if (!t1r.ok || t1r.val !== true) return fail("sendTitle ack true");
    if (room.sendProblem({ kind: "script", path: "a.js", line: 1, message: "err", page: "index.html" }) !== true)
      return fail("sendProblem");
    const probMsg = JSON.parse(ws1.sent.at(-1) as string);
    if (probMsg.type !== "problem" || probMsg.path !== "a.js") return fail("sendProblem payload");
    ws1.readyState = 2;
    const tClosed = await mustResolve(room.sendTitle("NotOpen"));
    if (
      !tClosed.ok ||
      tClosed.val !== false ||
      room.sendProblem({ kind: "resource", path: "x", line: 0, message: "m", page: "p" }) !== false
    )
      return fail("sendTitle/sendProblem readyState!=1");
    ws1.readyState = 1;
    ws1.throwSend = true;
    const tFail = await mustResolve(room.sendTitle("Fail"));
    if (!tFail.ok || tFail.val !== false || room.sendProblem({ kind: "resource", path: "x", line: 0, message: "m", page: "p" }) !== false)
      return fail("sendTitle/sendProblem send throw returns false");
    ws1.throwSend = false;

    // Ping/pong: first ping sends PING, PONG arrives -> ponger does NOT drop; second ping with NO PONG -> ponger drops & sends status "down"
    const pinger = [...timers.values()].find((t) => t.interval);
    if (!pinger) return fail("missing ping interval");
    const sentBeforePing = ws1.sent.length;
    pinger.fn();
    if (ws1.sent.length !== sentBeforePing + 1 || ws1.sent.at(-1) !== PING) return fail("ping sends PING");
    const pong1 = [...timers.entries()].find(([, t]) => !t.interval && t.ms === 8_000);
    if (!pong1) return fail("missing ponger 1");
    ws1.onmessage?.({ data: PONG });
    timers.delete(pong1[0]);
    pong1[1].fn();
    if (!room.connected) return fail("PONG prevents drop");

    pinger.fn();
    const pong2 = [...timers.entries()].find(([, t]) => !t.interval && t.ms === 8_000);
    if (!pong2) return fail("missing ponger 2");
    timers.delete(pong2[0]);
    pong2[1].fn(); // no pong -> drops -> closes -> status "down" & clears presence
    if (room.presence.length !== 0 || !eq(c.presCount, 2) || statuses.at(-1) !== "down") return fail("ping drop clears presence & down");
    const retryEntry = [...timers.entries()].find(([, t]) => !t.interval);
    if (!retryEntry) return fail("missing retry timer");
    timers.delete(retryEntry[0]);
    retryEntry[1].fn();
    if (sockets.length !== 2 || !sockets[1]!.url.includes("&epoch=ep1")) return fail("reconnect appends &epoch=");

    // Stale ws1 events ignored after ws2 becomes active; replacing livePort closes ch1.port1; unheard offline drop sends open+close without redundant onPresence
    const eventsBeforeStale = events.length;
    ws1.onmessage?.({ data: JSON.stringify({ type: "tree" }) });
    ws1.onclose?.({ code: 4404 });
    if (events.length !== eventsBeforeStale || eq(room.status, "gone")) return fail("stale socket events ignored");
    const ch2 = makePortPair();
    const port2Msgs: any[] = [];
    ch2.port2.onmessage = (e) => port2Msgs.push(e.data);
    room.attachRoomPort(ch2.port1);
    if (!ch1.port1.closed) return fail("attachRoomPort closes previous livePort");
    const ws2 = sockets[1]!;
    ws2.readyState = 1;
    ws2.onopen?.();
    const pendingTitle = room.sendTitle("DropMe");
    for (const fn of [...(winListeners.get("offline") ?? [])]) fn({});
    await flush();
    const ptRes = await mustResolve(pendingTitle);
    if (!ptRes.ok || ptRes.val !== false) return fail("drop fails pending sendTitle");
    if (!eq(c.presCount, 2)) return fail("empty presence close does not fire onPresence");
    if (
      port2Msgs.findIndex((m) => m?.type === "open") < 0 ||
      port2Msgs.findIndex((m) => m?.type === "close") <= port2Msgs.findIndex((m) => m?.type === "open")
    )
      return fail("unheard close sends open then close to roomPort");

    // Reconnect -> 4403 while open emits status "down" and awaits clearDocCache BEFORE onReload
    const retry2 = [...timers.entries()].find(([, t]) => !t.interval);
    timers.delete(retry2![0]);
    retry2![1].fn();
    const ws3 = sockets[2]!;
    ws3.readyState = 1;
    ws3.onopen?.();
    ws3.onclose?.({ code: 4403 });
    await flush();
    if (c.clearCalls !== 1 || clearOrder.join(",") !== "clear,reload" || statuses.at(-1) !== "down" || !eq(room.status, "down"))
      return fail(`4403 order=${clearOrder} status=${room.status}`);
    room.close();
    ch1.port2.close();
    ch2.port2.close();

    // 2. Start epoch mismatch -> drops with 4409 -> clears doc cache + location.reload(); URL without `?` appends `?epoch=` on relay reconnect!
    const mSockets: FakeWS[] = [];
    c.locReloads = 0;
    const mismatchRoom = new ShellRoom({
      url: () => "wss://erga.example/d/d1/api/room",
      start: Promise.resolve(encodeStart(mkHello("epA", true), ["", new Uint8Array()]).slice().buffer),
      onEvent: () => {},
      onPresence: () => {},
      onStatus: () => {},
      createSocket: (u) => {
        const s = new FakeWS(u);
        mSockets.push(s);
        return s as unknown as WebSocket;
      },
    });
    const mh = await mustResolve(mismatchRoom.hello);
    if (!mh.ok || mh.val.epoch !== "epA") return fail("mismatchRoom start hello");
    if (mSockets[0]!.binaryType !== "blob") return fail("non-relay leaves binaryType=blob");
    // Binary received when !relay is ignored
    const chNoRelay = makePortPair();
    const nrMsgs: any[] = [];
    chNoRelay.port2.onmessage = (e) => nrMsgs.push(e.data);
    mismatchRoom.attachRoomPort(chNoRelay.port1);
    mSockets[0]!.readyState = 1;
    mSockets[0]!.onopen?.();
    mSockets[0]!.onmessage?.({ data: new Uint8Array([4, 1]).buffer });
    await flush();
    if (nrMsgs.some((m) => m instanceof ArrayBuffer)) return fail("!relay ignores binary");
    mSockets[0]!.onmessage?.({ data: JSON.stringify(mkHello("epB", true)) });
    await flush();
    if (!eq(c.locReloads, 1) || !eq(c.clearCalls, 2)) return fail(`epoch mismatch 4409 reload=${c.locReloads} clear=${c.clearCalls}`);
    mismatchRoom.close();
    chNoRelay.port2.close();

    // Relay reconnect URL without `?` uses `?epoch=` + non-editable start sends null start bytes with empty transfer!
    const qSockets: FakeWS[] = [];
    const rQuery = new ShellRoom({
      url: () => "wss://erga.example/d/d1/api/room",
      start: Promise.resolve(encodeStart(mkHello("epNE", false), ["", new Uint8Array()]).slice().buffer),
      relay: true,
      onEvent: () => {},
      onPresence: () => {},
      onStatus: () => {},
      createSocket: (u) => {
        const s = new FakeWS(u);
        qSockets.push(s);
        return s as unknown as WebSocket;
      },
    });
    await flush();
    const chNE = makePortPair();
    const neMsgs: any[] = [];
    chNE.port2.onmessage = (e) => neMsgs.push(e.data);
    rQuery.attachRoomPort(chNE.port1);
    await flush();
    if (neMsgs[0]?.type !== "start" || neMsgs[0]?.bytes !== null || chNE.port1.transfers[0]?.length !== 0)
      return fail("non-editable start sends null bytes with empty transfer");
    // Close while connecting (NOT open) sends close without synthetic open
    qSockets[0]!.onclose?.({ code: 1006 });
    await flush();
    if (neMsgs.some((m) => m?.type === "open")) return fail("connecting close must not send open to port");
    const rtQ = [...timers.entries()].find(([, t]) => !t.interval);
    timers.delete(rtQ![0]);
    rtQ![1].fn();
    qSockets[1]!.readyState = 1;
    qSockets[1]!.onopen?.();
    qSockets[1]!.onmessage?.({ data: JSON.stringify(mkHello("epQ", true)) });
    qSockets[1]!.onclose?.({ code: 1006 });
    const rtQ2 = [...timers.entries()].find(([, t]) => !t.interval);
    timers.delete(rtQ2![0]);
    rtQ2![1].fn();
    if (!qSockets[2]!.url.endsWith("?epoch=epQ")) return fail(`relay ?epoch= url=${qSockets[2]!.url}`);
    rQuery.close();
    chNE.port2.close();

    // 3. Adopted early socket (readyState=1 with buffered hello) + default WebSocket constructor + cached hello validation (bad vs valid)
    const earlyOk = new FakeWS("wss://erga.example/early");
    earlyOk.readyState = 1;
    earlyOk.early = [JSON.stringify(mkHello("epE", true))];
    const rEarly = new ShellRoom({
      url: () => "wss://erga.example/d/d1/api/room",
      early: earlyOk as unknown as EarlySocket,
      onEvent: () => {},
      onPresence: () => {},
      onStatus: () => {},
    });
    const eh = await mustResolve(rEarly.hello);
    if (!eh.ok || eh.val.epoch !== "epE") return fail("adopted early socket");
    rEarly.close();

    // Bad cached hello values ignored on retry; valid cached hello greets on first retry!
    for (const badCached of [
      JSON.stringify({ type: "nope", info: {}, tree: {} }),
      JSON.stringify({ type: "hello", info: {} }),
      JSON.stringify({ type: "hello", tree: {} }),
    ]) {
      storage.set("erga:hello:bad", badCached);
      const bSockets: FakeWS[] = [];
      const rBad = new ShellRoom({
        url: () => "wss://erga.example/d/d1/api/room",
        keep: "bad",
        onEvent: () => {},
        onPresence: () => {},
        onStatus: () => {},
        createSocket: (u) => {
          const s = new FakeWS(u);
          bSockets.push(s);
          return s as unknown as WebSocket;
        },
      });
      bSockets[0]!.onclose?.({ code: 1006 });
      const bh = await mustResolve(rBad.hello);
      if (bh.ok) return fail(`invalid cached hello accepted: ${badCached}`);
      rBad.close();
    }

    // Valid cached hello greets on retry + stale early socket closed & replaced via default WebSocket!
    const defBefore = defaultSockets.length;
    const earlyDead = new FakeWS("wss://erga.example/dead");
    earlyDead.readyState = 2;
    const rDead = new ShellRoom({
      url: () => "wss://erga.example/d/d1/api/room",
      early: earlyDead as unknown as EarlySocket,
      keep: "d1",
      onEvent: () => {},
      onPresence: () => {},
      onStatus: () => {},
    });
    if (!earlyDead.closed || defaultSockets.length <= defBefore + 1) return fail("stale early socket closed & replaced via default WS");
    defaultSockets.at(-1)!.onclose?.({ code: 1006 });
    const dh = await mustResolve(rDead.hello);
    if (!dh.ok || dh.val.epoch !== "ep1") return fail("retry greets from valid cached hello");
    rDead.close();

    // 4. 4404 gone exact error & status; 3 refusals exact error; signedOut blocks persist & clears cache without reload; 4403 without clearDocCache calls onReload directly
    const gSockets: FakeWS[] = [];
    const gStatuses: string[] = [];
    const rGone = new ShellRoom({
      url: () => "wss://erga.example/d/d1/api/room",
      start: Promise.reject(new Error("no start")),
      onEvent: () => {},
      onPresence: () => {},
      onStatus: (s) => gStatuses.push(s),
      createSocket: (u) => {
        const s = new FakeWS(u);
        gSockets.push(s);
        return s as unknown as WebSocket;
      },
    });
    await flush();
    gSockets[0]!.onclose?.({ code: 4404 });
    const goneErr = await mustReject(rGone.hello);
    if (!goneErr || goneErr.message !== "the document was deleted" || rGone.status !== "gone" || gStatuses.at(-1) !== "gone")
      return fail("4404 gone status & exact hello rejection");
    rGone.close();

    const refSockets: FakeWS[] = [];
    const rRef = new ShellRoom({
      url: () => "wss://erga.example/d/d1/api/room",
      onEvent: () => {},
      onPresence: () => {},
      onStatus: () => {},
      createSocket: (u) => {
        const s = new FakeWS(u);
        refSockets.push(s);
        return s as unknown as WebSocket;
      },
    });
    for (let i = 0; i < 3; i++) {
      refSockets.at(-1)!.onclose?.({ code: 1006 });
      const rt = [...timers.entries()].find(([, t]) => !t.interval);
      if (rt) {
        timers.delete(rt[0]);
        rt[1].fn();
      }
    }
    const refErr = await mustReject(rRef.hello);
    if (!refErr || refErr.message !== "the host refused the connection") return fail("3 refused connects exact hello rejection");
    rRef.close();

    // signedOut while open -> close calls clearDocCache (no reload), status stays "down" (not "gone"), persist() blocked!
    const soSockets: FakeWS[] = [];
    c.signedOutMark = true;
    const beforeClear = c.clearCalls;
    const beforeReload = c.locReloads;
    storage.delete("erga:hello:so");
    const rOut = new ShellRoom({
      url: () => "wss://erga.example/d/d1/api/room",
      keep: "so",
      onEvent: () => {},
      onPresence: () => {},
      onStatus: () => {},
      createSocket: (u) => {
        const s = new FakeWS(u);
        soSockets.push(s);
        return s as unknown as WebSocket;
      },
    });
    soSockets[0]!.readyState = 1;
    soSockets[0]!.onopen?.();
    soSockets[0]!.onmessage?.({ data: JSON.stringify(mkHello("epSO", true)) });
    rOut.signedOut();
    rOut.persist();
    await flush();
    if (storage.has("erga:hello:so")) return fail("persist after signedOut must not write");
    soSockets[0]!.onclose?.({ code: 1006 });
    await flush();
    if (c.clearCalls !== beforeClear + 1 || c.locReloads !== beforeReload || rOut.status !== "down")
      return fail("signedOut close calls clearDocCache without reload and status=down");
    rOut.close();

    // 4403 when ergaFrames has no clearDocCache still calls onReload directly!
    c.hasClearFn = false;
    let directReloads = 0;
    const dSockets: FakeWS[] = [];
    const rDirect = new ShellRoom({
      url: () => "wss://erga.example/d/d1/api/room",
      onEvent: () => {},
      onPresence: () => {},
      onStatus: () => {},
      createSocket: (u) => {
        const s = new FakeWS(u);
        dSockets.push(s);
        return s as unknown as WebSocket;
      },
      onReload: () => directReloads++,
    });
    dSockets[0]!.onclose?.({ code: 4403 });
    if (!eq(directReloads, 1)) return fail("4403 without clearDocCache calls onReload directly");
    rDirect.close();
  } finally {
    for (const k of keys) {
      const d = saved[k];
      if (d) Object.defineProperty(globalThis, k, d);
      else delete (globalThis as Record<string, unknown>)[k];
    }
  }
  return null;
}
