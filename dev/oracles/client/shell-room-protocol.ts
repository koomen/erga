// Protocol oracle for ShellRoom (client/shell/shell-room.ts) and PortSocket/CommentBridge (page-runtime/room/port-socket.ts).
// Imported by dev/oracles/client/client-editor-socket.oracle.test.ts so `gaps.ts` measures both oracles together on both files.

import { type EarlySocket, ShellRoom, type ShellPresence } from "../../../client/shell/shell-room.ts";
import type { Hello } from "../../../contracts/http/document.ts";
import { encodeStart, PING, PONG } from "../../../contracts/room/socket.ts";
import { makeCommentBridge, makePortSocket } from "../../../page-runtime/room/port-socket.ts";
import { defineOracle, pass, violation } from "../index.ts";

const PAGE = "index.html";
const LAW = "client.shell-room-and-port-protocol";

const SAMPLE_HELLO: Hello = {
  type: "hello",
  info: { name: PAGE, path: PAGE, dir: "ada", user: "Ada", userId: "ada", writeDelay: 400, canEdit: true } as Hello["info"],
  tree: { entries: [{ path: PAGE, type: "page" }], canEdit: true, moved: [], pages: 1 },
  epoch: "ep-1",
};

type ProtoScenario =
  | "startValidationAndPersist"
  | "earlySocketAndPresence"
  | "statusGoneReloadAndSignedOut"
  | "pingTimeoutAndTitleProblem"
  | "relayDetachReattachAndLastStored"
  | "portSocketWireContract"
  | "commentBridgeSecurityBoundary";
type ProtoPlan = { scenario: ProtoScenario };

class RawSocket {
  readyState = 0;
  binaryType = "blob";
  sent: unknown[] = [];
  early?: (string | ArrayBuffer)[];
  throwOnSend = false;
  closed = 0;
  onopen: ((e: Event) => void) | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;
  onclose: ((e: CloseEvent) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  constructor(readonly url: string) {}
  send(d: unknown): void {
    if (this.throwOnSend) throw new Error("send failed");
    this.sent.push(d);
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.(new Event("open"));
  }
  recv(d: unknown): void {
    this.onmessage?.({ data: d } as MessageEvent);
  }
  close(code = 1000): void {
    this.closed++;
    if (this.readyState == 3) return;
    this.readyState = 3;
    this.onclose?.({ code } as CloseEvent);
  }
}

class SyncPort {
  heard: unknown[] = [];
  closed = 0;
  onmessage: ((e: MessageEvent) => void) | null = null;
  postMessage(d: unknown): void {
    this.heard.push(d);
  }
  sendToShell(d: unknown): void {
    this.onmessage?.({ data: d } as MessageEvent);
  }
  close(): void {
    this.closed++;
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 32; i++) await Promise.resolve();
}

type Tracked<T> = { state: "pending" } | { state: "ok"; value: T } | { state: "err"; err: string };

function track<T>(p: Promise<T>): () => Tracked<T> {
  let out: Tracked<T> = { state: "pending" };
  void p.then(
    (value) => (out = { state: "ok", value }),
    (e: unknown) => (out = { state: "err", err: e instanceof Error ? e.message : String(e) })
  );
  return () => out;
}

function fakeClock() {
  const g = globalThis as unknown as Record<string, unknown>;
  const real = { setTimeout: g.setTimeout, clearTimeout: g.clearTimeout, setInterval: g.setInterval, clearInterval: g.clearInterval };
  let now = 0,
    ids = 0;
  const timers = new Map<number, { at: number; every: number; run: () => void }>();
  const set =
    (every: boolean) =>
    (run: (...a: unknown[]) => void, ms = 0, ...args: unknown[]) => {
      const delay = Number.isFinite(ms) ? ms : 0;
      if (every && delay <= 0) throw new Error(`non-positive interval ${ms}`);
      timers.set(++ids, { at: now + Math.max(0, delay), every: every ? delay : 0, run: () => run(...args) });
      return ids;
    };
  const clear = (id: unknown) => void (typeof id == "number" && timers.delete(id));
  Object.assign(g, { setTimeout: set(false), setInterval: set(true), clearTimeout: clear, clearInterval: clear });
  return {
    async pass(ms: number): Promise<void> {
      const until = now + ms;
      let ticks = 0;
      for (;;) {
        const due = [...timers].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        if (++ticks > 500) throw new Error("fakeClock exceeded 500 ticks");
        const [id, t] = due;
        now = t.at;
        if (t.every) t.at += t.every;
        else timers.delete(id);
        t.run();
        await settle();
      }
      now = until;
    },
    restore: () => void Object.assign(g, real),
  };
}

defineOracle<ProtoPlan, ProtoPlan, null>({
  id: LAW,
  owns: ["client/shell/shell-room.ts", "page-runtime/room/port-socket.ts"],
  law: {
    id: LAW,
    statement:
      "ShellRoom rejects start payloads without epoch or valid header, persists cached hello only when persist() is enabled and not signed out, adopts open early sockets and closes stale ones, clears doc cache before reload/gone/signedOut, drops silent/unjoined sockets on ping timeout, preserves port re-attach across detach while clearing lastStored/earlyBinary on socket close, and makeCommentBridge enforces the list/resolve/reopen allowlist before postMessage.",
    authority: "client/shell/shell-room.ts, page-runtime/room/port-socket.ts",
  },
  histories: {
    fixed: [
      { name: "start-validation-and-persist", history: { scenario: "startValidationAndPersist" } },
      { name: "early-socket-and-presence", history: { scenario: "earlySocketAndPresence" } },
      { name: "status-gone-reload-and-signed-out", history: { scenario: "statusGoneReloadAndSignedOut" } },
      { name: "ping-timeout-and-title-problem", history: { scenario: "pingTimeoutAndTitleProblem" } },
      { name: "relay-detach-reattach-and-last-stored", history: { scenario: "relayDetachReattachAndLastStored" } },
      { name: "port-socket-wire-contract", history: { scenario: "portSocketWireContract" } },
      { name: "comment-bridge-security-boundary", history: { scenario: "commentBridgeSecurityBoundary" } },
    ],
  },
  model: () => null,
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const g = globalThis as unknown as Record<string, unknown>;
        const saved = {
          window: g.window,
          localStorage: g.localStorage,
          indexedDB: g.indexedDB,
          location: g.location,
          addEventListener: g.addEventListener,
          random: Math.random,
        };
        const offlineListeners = new Set<() => void>();
        g.addEventListener = (type: string, fn: () => void, opts?: { signal?: AbortSignal }) => {
          if (type != "offline") return;
          offlineListeners.add(fn);
          opts?.signal?.addEventListener("abort", () => offlineListeners.delete(fn), { once: true });
        };
        const fireOffline = () => {
          for (const fn of [...offlineListeners]) fn();
        };
        const time = fakeClock();
        const store = new Map<string, string>();
        let signedOutIdb = false;
        let raceSignOutOnSet = false;
        let locReloads = 0;
        let docCacheClears = 0;
        let finishClear!: () => void;
        let holdClear = false;
        let postThrows = false;
        const parentPosted: { msg: unknown; origin: string }[] = [];
        g.localStorage = {
          getItem: (k: string) => store.get(k) ?? null,
          setItem: (k: string, v: string) => {
            store.set(k, v);
            if (raceSignOutOnSet) {
              raceSignOutOnSet = false;
              signedOutIdb = true;
            }
          },
          removeItem: (k: string) => void store.delete(k),
        };
        g.indexedDB = { databases: async () => (signedOutIdb ? [{ name: "erga-signed-out" }] : []) };
        g.location = { reload: () => void locReloads++ };
        g.window = {
          ergaFrames: {
            clearDocCache: () => {
              docCacheClears++;
              return holdClear ? new Promise<void>((r) => (finishClear = r)) : Promise.resolve();
            },
          },
          parent: {
            postMessage(msg: unknown, origin: string) {
              if (postThrows) throw new Error("gone");
              parentPosted.push({ msg, origin });
            },
          },
        };
        Math.random = () => 0.5;

        const ok = (passCond: boolean, detail: string) => observe("check", { ok: passCond, detail: passCond ? "ok" : detail });
        const startBuf = (h: Hello) => {
          const b = encodeStart(h, new Uint8Array([1, 2]));
          return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
        };

        try {
          if (plan.scenario == "startValidationAndPersist") {
            const noEpochHello: Hello = { ...SAMPLE_HELLO, epoch: "" };
            const socks1: RawSocket[] = [];
            const r1 = new ShellRoom({
              url: () => "ws://erga.test/d/1/api/room",
              start: Promise.resolve(startBuf(noEpochHello)),
              relay: true,
              keep: "k1",
              onEvent() {},
              onPresence() {},
              onStatus() {},
              createSocket: (u) => {
                const s = new RawSocket(u);
                socks1.push(s);
                return s as unknown as WebSocket;
              },
            });
            let g1 = false;
            void r1.hello.then(() => (g1 = true));
            const p1 = new SyncPort();
            r1.attachRoomPort(p1 as unknown as MessagePort);
            await settle();
            const g1BeforeSock = g1;
            const rBad = new ShellRoom({
              url: () => "ws://erga.test/d/1/api/room",
              start: Promise.resolve(new Uint8Array([9, 9, 9]).buffer),
              relay: true,
              onEvent() {},
              onPresence() {},
              onStatus() {},
              createSocket: (u) => new RawSocket(u) as unknown as WebSocket,
            });
            let gBad = false;
            void rBad.hello.then(() => (gBad = true));
            await settle();
            const r2 = new ShellRoom({
              url: () => "ws://erga.test/d/1/api/room",
              start: Promise.resolve(startBuf(SAMPLE_HELLO)),
              relay: true,
              keep: "k2",
              onEvent() {},
              onPresence() {},
              onStatus() {},
              createSocket: (u) => new RawSocket(u) as unknown as WebSocket,
            });
            r2.persist();
            await settle();
            const persistedFromStart = store.has("erga:hello:k2");
            store.set("erga:hello:bad", "{not-json");
            store.set("erga:hello:shape", JSON.stringify({ type: "hello", info: SAMPLE_HELLO.info }));
            store.set("erga:hello:type", JSON.stringify({ type: "other", info: SAMPLE_HELLO.info, tree: SAMPLE_HELLO.tree }));
            const rBadCache = new ShellRoom({
              url: () => "ws://erga.test/d/1/api/room",
              keep: "bad",
              onEvent() {},
              onPresence() {},
              onStatus() {},
              createSocket: (u) => new RawSocket(u) as unknown as WebSocket,
            });
            const sShape: RawSocket[] = [];
            const rShapeCache = new ShellRoom({
              url: () => "ws://erga.test/d/1/api/room",
              keep: "shape",
              onEvent() {},
              onPresence() {},
              onStatus() {},
              createSocket: (u) => {
                const s = new RawSocket(u);
                sShape.push(s);
                return s as unknown as WebSocket;
              },
            });
            let shapeGreeted = false;
            void rShapeCache.hello.then(() => (shapeGreeted = true));
            sShape[0]!.close(1006);
            const sType: RawSocket[] = [];
            const rTypeCache = new ShellRoom({
              url: () => "ws://erga.test/d/1/api/room",
              keep: "type",
              onEvent() {},
              onPresence() {},
              onStatus() {},
              createSocket: (u) => {
                const s = new RawSocket(u);
                sType.push(s);
                return s as unknown as WebSocket;
              },
            });
            let typeGreeted = false;
            void rTypeCache.hello.then(() => (typeGreeted = true));
            sType[0]!.close(1006);
            // Room with keep but persist() NEVER called must not write localStorage on start or socket hello.
            const sNoP: RawSocket[] = [];
            const rNoPersist = new ShellRoom({
              url: () => "ws://erga.test/d/1/api/room",
              start: Promise.resolve(startBuf(SAMPLE_HELLO)),
              keep: "no-persist",
              onEvent() {},
              onPresence() {},
              onStatus() {},
              createSocket: (u) => {
                const s = new RawSocket(u);
                sNoP.push(s);
                return s as unknown as WebSocket;
              },
            });
            // Offline event while connecting (not connected) must NOT close the pending socket.
            fireOffline();
            const offlineIgnoredWhileConnecting = sNoP[0]!.closed == 0;
            // Settle start before socket hello so started() runs with !greeted and proves canPersist=false guards it.
            await settle();
            const notPersistedOnStart = !store.has("erga:hello:no-persist");
            sNoP[0]!.open();
            sNoP[0]!.recv(JSON.stringify(SAMPLE_HELLO));
            await settle();
            const badShapeNotGreeted = !shapeGreeted && !typeGreeted;
            const notPersistedWithoutOptIn = notPersistedOnStart && !store.has("erga:hello:no-persist");
            // Offline event while connected DOES drop the socket.
            fireOffline();
            const offlineDroppedWhenOpen = sNoP[0]!.readyState == 3;
            const socks3: RawSocket[] = [];
            const r3 = new ShellRoom({
              url: () => "ws://erga.test/d/1/api/room",
              keep: "k2",
              relay: true,
              onEvent() {},
              onPresence() {},
              onStatus() {},
              createSocket: (u) => {
                const s = new RawSocket(u);
                socks3.push(s);
                return s as unknown as WebSocket;
              },
            });
            const cachedHello = track(r3.hello);
            socks3[0]!.close(1006);
            await settle();
            const ch = cachedHello();
            const cachedHelloOk = ch.state == "ok" && ch.value.epoch == "ep-1";
            socks1[0]!.open();
            r1.persist();
            socks1[0]!.recv(JSON.stringify(SAMPLE_HELLO));
            await settle();
            const persistedFromSock = store.has("erga:hello:k1");
            socks1[0]!.close(1006);
            await time.pass(500);
            const qSepOk = socks1[1]?.url == "ws://erga.test/d/1/api/room?epoch=ep-1";
            // Sign-out racing localStorage write drops the key via keepWrite's rollback callback!
            store.delete("erga:hello:k1");
            raceSignOutOnSet = true;
            r1.persist();
            await settle();
            const clearedOnSignOutRace = !store.has("erga:hello:k1");
            // Explicitly signedOut() room refuses to persist at all.
            signedOutIdb = false;
            r1.signedOut();
            r1.persist();
            await settle();
            const blockedAfterSignedOut = !store.has("erga:hello:k1");
            r1.close();
            rBad.close();
            r2.close();
            rBadCache.close();
            rShapeCache.close();
            rTypeCache.close();
            rNoPersist.close();
            r3.close();
            const startMsg = p1.heard[0] as { type: string; bytes: unknown };
            ok(
              !g1BeforeSock &&
                startMsg?.type == "start" &&
                startMsg.bytes === null &&
                !gBad &&
                badShapeNotGreeted &&
                notPersistedWithoutOptIn &&
                offlineIgnoredWhileConnecting &&
                offlineDroppedWhenOpen &&
                persistedFromStart &&
                cachedHelloOk &&
                persistedFromSock &&
                qSepOk &&
                clearedOnSignOutRace &&
                blockedAfterSignedOut,
              `start/persist failed: g1=${g1BeforeSock} gBad=${gBad} shape=${badShapeNotGreeted} noP=${notPersistedWithoutOptIn} off=${offlineIgnoredWhileConnecting}/${offlineDroppedWhenOpen} pStart=${persistedFromStart} pSock=${persistedFromSock} qSep=${qSepOk} race=${clearedOnSignOutRace} blk=${blockedAfterSignedOut}`
            );
          } else if (plan.scenario == "earlySocketAndPresence") {
            const early = new RawSocket("ws://erga.test/d/1/api/room");
            early.readyState = 1;
            const list: ShellPresence[] = [
              { client: 1, user: { user: "ada", name: "Ada", color: "#111", kind: "person" }, activeAt: 50 },
              { client: 8, user: { user: "bo", name: "Bo", color: "#222", kind: "person" }, activeAt: 10, cursorPath: "a.html" },
              { client: 3, user: { user: "bo", name: "Bo", color: "#222", kind: "person" }, activeAt: 20, cursorPath: "b.html" },
              { client: 9, user: { user: "bo", name: "Bo", color: "#222", kind: "person" }, activeAt: 5, cursorPath: "z.html" },
              { client: 9, user: { user: "cy", name: "Cy", color: "#333", kind: "person" }, cursorPath: "c.html" },
              { client: 4, user: { user: "cy", name: "Cy", color: "#333", kind: "person" } },
              { client: 10, user: { user: "ada", name: "Bot", color: "#444", kind: "agent" }, busy: true },
            ];
            early.early = [
              new Uint8Array([0, 1]).buffer,
              PONG,
              "{bad-json",
              JSON.stringify({ type: "presence", list: "not-array" }),
              JSON.stringify({ type: "presence", list }),
              JSON.stringify(SAMPLE_HELLO),
            ];
            const socks1: RawSocket[] = [];
            let presCount = 0;
            const events: unknown[] = [];
            const statuses: string[] = [];
            const r = new ShellRoom({
              url: () => "ws://erga.test/d/1/api/room",
              early: early as unknown as EarlySocket,
              relay: false,
              onEvent: (e) => events.push(e),
              onPresence: () => presCount++,
              onStatus: (s) => statuses.push(s),
              createSocket: (u) => {
                const s = new RawSocket(u);
                socks1.push(s);
                return s as unknown as WebSocket;
              },
            });
            const earlyUpImmediate = r.connected && r.status == "up" && early.binaryType == "blob";
            const hTrack = track(r.hello);
            await settle();
            const hRes = hTrack();
            const hOk = hRes.state == "ok" && hRes.value.epoch == "ep-1";
            const shown = r.shown("ada").map((p) => [p.user.user, p.user.kind, p.client]);
            const others = r.others("ada").map((p) => p.client);
            const allOthers = r.others().length;
            const caretOk = r.hasCaret(list[2]!, "b.html") && !r.hasCaret(list[2]!, "x.html");
            early.recv(JSON.stringify({ type: "comments" }));
            early.close(1006);
            const presCleared = r.presence.length == 0 && presCount == 2 && statuses.join(",") == "up,down";
            // Reconnect on relay:false must NOT append ?epoch=...; closing empty presence must not re-fire onPresence.
            await time.pass(500);
            const nonRelayUrlOk = socks1.length == 1 && socks1[0]!.url == "ws://erga.test/d/1/api/room";
            const presBeforeEmptyClose = presCount;
            socks1[0]!.close(1006);
            const noSpuriousPresOrDown = presCount == presBeforeEmptyClose && statuses.join(",") == "up,down";
            // Closing while in backoff cancels the retry timer so no further socket is created.
            r.close();
            await time.pass(10_000);
            const backoffCancelled = socks1.length == 1;
            const staleEarly = new RawSocket("ws://erga.test/d/1/api/room");
            staleEarly.readyState = 2;
            const socks2: RawSocket[] = [];
            const events2: unknown[] = [];
            const r2 = new ShellRoom({
              url: () => "ws://erga.test/d/1/api/room",
              early: staleEarly as unknown as EarlySocket,
              relay: true,
              onEvent: (e) => events2.push(e),
              onPresence() {},
              onStatus() {},
              createSocket: (u) => {
                const s = new RawSocket(u);
                socks2.push(s);
                return s as unknown as WebSocket;
              },
            });
            socks2[0]!.open();
            socks2[0]!.recv(12345);
            socks2[0]!.recv(PONG);
            const nonStrAndPongIgnored = events2.length == 0;
            const binaryTypeOk = socks2[0]!.binaryType == "arraybuffer";
            r2.close();
            // After close() shuts the socket, firing events on it must be completely ignored.
            socks2[0]!.recv(JSON.stringify({ type: "comments" }));
            const shutDetachedHandlers = events2.length == 0;
            ok(
              earlyUpImmediate &&
                hOk &&
                events.length == 3 &&
                allOthers == 7 &&
                others.join(",") == "8,3,9,9,4,10" &&
                JSON.stringify(shown) ==
                  JSON.stringify([
                    ["bo", "person", 3],
                    ["cy", "person", 9],
                    ["ada", "agent", 10],
                  ]) &&
                caretOk &&
                presCleared &&
                nonRelayUrlOk &&
                noSpuriousPresOrDown &&
                backoffCancelled &&
                staleEarly.closed == 1 &&
                socks2.length == 1 &&
                nonStrAndPongIgnored &&
                binaryTypeOk &&
                shutDetachedHandlers,
              `early/presence failed: imm=${earlyUpImmediate} ev=${events.length} shown=${JSON.stringify(shown)} url=${nonRelayUrlOk} nop=${noSpuriousPresOrDown} bo=${backoffCancelled} ns=${nonStrAndPongIgnored}`
            );
          } else if (plan.scenario == "statusGoneReloadAndSignedOut") {
            const sGone: RawSocket[] = [];
            const stGone: string[] = [];
            const rGone = new ShellRoom({
              url: () => "ws://erga.test/d/1/api/room",
              onEvent() {},
              onPresence() {},
              onStatus: (s) => stGone.push(s),
              createSocket: (u) => {
                const s = new RawSocket(u);
                sGone.push(s);
                return s as unknown as WebSocket;
              },
            });
            let goneErr = "";
            void rGone.hello.catch((e: Error) => (goneErr = e.message));
            const initialStatus: string = rGone.status;
            sGone[0]!.open();
            sGone[0]!.close(4404);
            await settle();
            const goneOk =
              initialStatus == "down" &&
              String(rGone.status) == "gone" &&
              !rGone.connected &&
              stGone.join(",") == "up,gone" &&
              goneErr.includes("deleted") &&
              docCacheClears == 1;
            holdClear = true;
            const s403: RawSocket[] = [];
            const st403: string[] = [];
            const r403 = new ShellRoom({
              url: () => "ws://erga.test/d/1/api/room",
              onEvent() {},
              onPresence() {},
              onStatus: (s) => st403.push(s),
              createSocket: (u) => {
                const s = new RawSocket(u);
                s403.push(s);
                return s as unknown as WebSocket;
              },
            });
            s403[0]!.open();
            s403[0]!.close(4403);
            await settle();
            const waitedBeforeReload = locReloads == 0 && docCacheClears == 2 && st403.join(",") == "up,down" && r403.status == "down";
            finishClear();
            await settle();
            const reloadedAfterClear = locReloads == 1;
            holdClear = false;
            // 4403 before socket ever opened must NOT emit spurious onStatus("down").
            const s403Closed: RawSocket[] = [];
            const st403Closed: string[] = [];
            const r403Closed = new ShellRoom({
              url: () => "ws://erga.test/d/1/api/room",
              onEvent() {},
              onPresence() {},
              onStatus: (s) => st403Closed.push(s),
              createSocket: (u) => {
                const s = new RawSocket(u);
                s403Closed.push(s);
                return s as unknown as WebSocket;
              },
            });
            s403Closed[0]!.close(4403);
            await settle();
            const closed403NoDown = st403Closed.length == 0 && locReloads == 2;
            const sOut: RawSocket[] = [];
            const stOut: string[] = [];
            const rOut = new ShellRoom({
              url: () => "ws://erga.test/d/1/api/room",
              onEvent() {},
              onPresence() {},
              onStatus: (s) => stOut.push(s),
              createSocket: (u) => {
                const s = new RawSocket(u);
                sOut.push(s);
                return s as unknown as WebSocket;
              },
            });
            sOut[0]!.open();
            sOut[0]!.recv(JSON.stringify(SAMPLE_HELLO));
            rOut.signedOut();
            const stayedUp = rOut.connected;
            sOut[0]!.close(1006);
            await time.pass(5000);
            const outOk =
              stayedUp &&
              !rOut.connected &&
              rOut.status == "down" &&
              sOut.length == 1 &&
              locReloads == 2 &&
              docCacheClears == 4 &&
              stOut.join(",") == "up,down";
            // Refused after repeated never-opened closes rejects hello and stops retrying.
            const sRef: RawSocket[] = [];
            const rRef = new ShellRoom({
              url: () => "ws://erga.test/d/1/api/room",
              onEvent() {},
              onPresence() {},
              onStatus() {},
              createSocket: (u) => {
                const s = new RawSocket(u);
                sRef.push(s);
                return s as unknown as WebSocket;
              },
            });
            let refErr = "";
            void rRef.hello.catch((e: Error) => (refErr = e.message));
            for (let i = 0; i < 3; i++) {
              sRef[i]!.close(1006);
              await time.pass(2500);
            }
            const refOk = refErr.includes("refused") && sRef.length == 3 && rRef.status == "down";
            // Once greeted (even without keep cache), 3 never-opened closes MUST keep retrying (known = greeted || cached).
            const sKnown: RawSocket[] = [];
            const rKnown = new ShellRoom({
              url: () => "ws://erga.test/d/1/api/room",
              onEvent() {},
              onPresence() {},
              onStatus() {},
              createSocket: (u) => {
                const s = new RawSocket(u);
                sKnown.push(s);
                return s as unknown as WebSocket;
              },
            });
            sKnown[0]!.open();
            sKnown[0]!.recv(JSON.stringify(SAMPLE_HELLO));
            for (let i = 0; i < 4; i++) {
              sKnown[i]!.close(1006);
              await time.pass(3000);
            }
            const knownKeepsRetrying = sKnown.length >= 5;
            rGone.close();
            r403.close();
            r403Closed.close();
            rOut.close();
            rRef.close();
            rKnown.close();
            ok(
              goneOk && waitedBeforeReload && reloadedAfterClear && closed403NoDown && outOk && refOk && knownKeepsRetrying,
              `gone=${goneOk} wait=${waitedBeforeReload} rel=${reloadedAfterClear} c403=${closed403NoDown} out=${outOk} ref=${refOk}:${refErr} known=${knownKeepsRetrying}`
            );
          } else if (plan.scenario == "pingTimeoutAndTitleProblem") {
            const socks: RawSocket[] = [];
            const events: unknown[] = [];
            const r = new ShellRoom({
              url: () => "ws://erga.test/d/1/api/room",
              relay: true,
              onEvent: (e) => events.push(e),
              onPresence() {},
              onStatus() {},
              createSocket: (u) => {
                const s = new RawSocket(u);
                socks.push(s);
                return s as unknown as WebSocket;
              },
            });
            const preTitleT = track(r.sendTitle("Before"));
            const preProb = r.sendProblem({ kind: "script", path: PAGE, line: 1, message: "e", page: PAGE });
            socks[0]!.open();
            const primedPing = socks[0]!.sent[0] == PING;
            socks[0]!.recv(PONG);
            await time.pass(30_000);
            const unjoinedDropped = socks[0]!.readyState == 3;
            await time.pass(1000);
            socks[1]!.open();
            socks[1]!.recv(JSON.stringify(SAMPLE_HELLO));
            const t1 = track(r.sendTitle("Good"));
            const sentTitleMsg = JSON.parse(String(socks[1]!.sent.at(-1))) as { type?: string; id?: number; title?: string };
            // Non-title-ack event carrying a numeric id must NOT resolve titleWaits and MUST reach onEvent.
            socks[1]!.recv(JSON.stringify({ type: "custom", id: 1, ok: false }));
            const customPassed = events.some((e) => (e as { type?: string }).type == "custom") && t1().state == "pending";
            socks[1]!.recv(JSON.stringify({ type: "title-ack", id: "bad", ok: true }));
            socks[1]!.recv(JSON.stringify({ type: "title-ack", id: 999, ok: true }));
            socks[1]!.recv(JSON.stringify({ type: "title-ack", id: 1, ok: true }));
            const t2 = track(r.sendTitle("Bad"));
            socks[1]!.recv(JSON.stringify({ type: "title-ack", id: 2, ok: false }));
            const probOk = r.sendProblem({ kind: "resource", path: "a.png", line: 0, message: "404", page: PAGE });
            const sentProbMsg = JSON.parse(String(socks[1]!.sent.at(-1))) as { type?: string; path?: string };
            // When connected but underlying ws.readyState != 1 (closing), sendTitle/sendProblem must fail closed.
            socks[1]!.readyState = 2;
            const closingTitleT = track(r.sendTitle("Closing"));
            const closingProb = r.sendProblem({ kind: "script", path: PAGE, line: 1, message: "c", page: PAGE });
            socks[1]!.readyState = 1;
            socks[1]!.throwOnSend = true;
            const titleThrowT = track(r.sendTitle("Throw"));
            const probThrow = r.sendProblem({ kind: "script", path: PAGE, line: 2, message: "x", page: PAGE });
            socks[1]!.throwOnSend = false;
            // Healthy ping/pong cycle keeps socket alive past PONG_WITHIN.
            await time.pass(30_000);
            socks[1]!.recv(PONG);
            await time.pass(8_000);
            const aliveAfterPong = socks[1]!.readyState == 1;
            const tDrop = track(r.sendTitle("Drop"));
            await time.pass(22_000);
            const stillOpenAtPing = socks[1]!.readyState == 1 && socks[1]!.sent.at(-1) == PING;
            await time.pass(8_000);
            await settle();
            const preTitleRes = preTitleT();
            const closingTitleRes = closingTitleT();
            const t1Res = t1();
            const t2Res = t2();
            const titleThrowRes = titleThrowT();
            const tDropRes = tDrop();
            const droppedNoPong = socks[1]!.readyState == 3 && tDropRes.state == "ok" && tDropRes.value === false;
            r.close();
            ok(
              preTitleRes.state == "ok" &&
                preTitleRes.value === false &&
                preProb === false &&
                primedPing &&
                unjoinedDropped &&
                socks.length >= 2 &&
                sentTitleMsg.type == "title" &&
                sentTitleMsg.title == "Good" &&
                customPassed &&
                t1Res.state == "ok" &&
                t1Res.value === true &&
                t2Res.state == "ok" &&
                t2Res.value === false &&
                probOk === true &&
                sentProbMsg.type == "problem" &&
                closingTitleRes.state == "ok" &&
                closingTitleRes.value === false &&
                closingProb === false &&
                titleThrowRes.state == "ok" &&
                titleThrowRes.value === false &&
                probThrow === false &&
                aliveAfterPong &&
                stillOpenAtPing &&
                droppedNoPong,
              `ping/title failed: ping=${primedPing} unj=${unjoinedDropped} custom=${customPassed} close=${closingProb} pong=${aliveAfterPong} noPong=${droppedNoPong}`
            );
          } else if (plan.scenario == "relayDetachReattachAndLastStored") {
            const socks: RawSocket[] = [];
            const r = new ShellRoom({
              url: () => "ws://erga.test/d/1/api/room?events=1",
              relay: true,
              onEvent() {},
              onPresence() {},
              onStatus() {},
              createSocket: (u) => {
                const s = new RawSocket(u);
                socks.push(s);
                return s as unknown as WebSocket;
              },
            });
            const p1 = new SyncPort();
            const p2 = new SyncPort();
            r.attachRoomPort(p1 as unknown as MessagePort);
            const savedP1Handler = p1.onmessage;
            r.attachRoomPort(p2 as unknown as MessagePort);
            const p1Closed = p1.closed == 1;
            // Socket closed BEFORE ever opening sends only close (no open) to roomPort.
            p2.heard.length = 0;
            socks[0]!.close(1006);
            const neverOpenCloseOnly = p2.heard.length == 1 && (p2.heard[0] as { type?: string })?.type == "close";
            await time.pass(500);
            socks[1]!.open();
            const stored1 = new Uint8Array([4, 9, 9]).buffer;
            socks[1]!.recv(stored1);
            for (let i = 0; i < 135; i++) socks[1]!.recv(new Uint8Array([0, i & 255]).buffer);
            p2.sendToShell(new Uint8Array([0, 77]).buffer);
            const preJoinBlocked = socks[1]!.sent.filter((m) => m instanceof ArrayBuffer).length == 0;
            p2.heard.length = 0;
            socks[1]!.close(1006);
            // Socket that opened then closed before hello reports open then close on port.
            const unheardOpenClose =
              (p2.heard[0] as { type?: string })?.type == "open" &&
              (p2.heard[1] as { type?: string; code?: number })?.type == "close" &&
              (p2.heard[1] as { code?: number })?.code == 1006;
            await time.pass(500);
            p2.heard.length = 0;
            socks[2]!.open();
            // Buffer 135 pre-hello binary frames on socket 2 and prove earlyBinary caps at 128 on join (without stale stored1).
            for (let i = 0; i < 135; i++) socks[2]!.recv(new Uint8Array([0, i & 255]).buffer);
            socks[2]!.recv(JSON.stringify(SAMPLE_HELLO));
            const flushedBins = p2.heard.filter((m) => m instanceof ArrayBuffer);
            const cappedEarlyBin = flushedBins.length == 128;
            const noStaleStored = !flushedBins.some((m) => new Uint8Array(m as ArrayBuffer)[0] == 4);
            // Duplicate hello on an already-joined socket must not re-open the port.
            const opensBeforeDup = p2.heard.filter((m) => (m as { type?: string })?.type == "open").length;
            socks[2]!.recv(JSON.stringify(SAMPLE_HELLO));
            const noDupOpen = p2.heard.filter((m) => (m as { type?: string })?.type == "open").length == opensBeforeDup;
            // Invoking the stale port's captured handler directly (binary or detach/attach) must be ignored by livePort != port.
            savedP1Handler?.({ data: new Uint8Array([0, 88]).buffer } as MessageEvent);
            savedP1Handler?.({ data: { type: "detach" } } as MessageEvent);
            savedP1Handler?.({ data: { type: "attach" } } as MessageEvent);
            const stalePortIgnored = socks[2]!.sent.filter((m) => m instanceof ArrayBuffer).length == 0;
            // Unknown non-detach port message must NOT detach roomPort.
            p2.sendToShell({ type: "other" });
            socks[2]!.recv(JSON.stringify({ type: "comments" }));
            const commentRelayed = p2.heard.some((m) => (m as { type?: string }).type == "text");
            // Receiving a non-MSG_STORED binary frame after MSG_STORED must NOT overwrite lastStored.
            const stored2 = new Uint8Array([4, 1, 2]).buffer;
            socks[2]!.recv(stored2);
            socks[2]!.recv(new Uint8Array([0, 9, 9]).buffer);
            p2.sendToShell({ type: "detach" });
            p2.heard.length = 0;
            p2.sendToShell(new Uint8Array([0, 66]).buffer);
            socks[2]!.recv(JSON.stringify({ type: "comments" }));
            const pausedWhileDetached = p2.heard.length == 0 && socks[2]!.sent.filter((m) => m instanceof ArrayBuffer).length == 0;
            p2.sendToShell({ type: "attach" });
            const reattachedOk =
              (p2.heard[0] as { type?: string })?.type == "open" &&
              p2.heard[1] instanceof ArrayBuffer &&
              new Uint8Array(p2.heard[1])[0] == 4 &&
              new Uint8Array(p2.heard[1])[1] == 1 &&
              socks[2]!.sent.some((m) => m instanceof Uint8Array && m[0] == 3);
            p2.sendToShell(new Uint8Array([0, 55]).buffer);
            const postReattachSend = socks[2]!.sent.some((m) => m instanceof ArrayBuffer && new Uint8Array(m)[1] == 55);
            // Reconnect after hello appends &epoch=... when url already has query string.
            socks[2]!.close(1006);
            await time.pass(1000);
            const ampSepOk = socks[3]?.url == "ws://erga.test/d/1/api/room?events=1&epoch=ep-1";
            r.close();
            const p2ClosedOnRoomClose = p2.closed == 1 && p2.onmessage === null;
            ok(
              p1Closed &&
                neverOpenCloseOnly &&
                preJoinBlocked &&
                unheardOpenClose &&
                cappedEarlyBin &&
                noStaleStored &&
                noDupOpen &&
                stalePortIgnored &&
                commentRelayed &&
                pausedWhileDetached &&
                reattachedOk &&
                postReattachSend &&
                ampSepOk &&
                p2ClosedOnRoomClose,
              `relay failed: p1=${p1Closed} nev=${neverOpenCloseOnly} pre=${preJoinBlocked} unh=${unheardOpenClose} cap=${cappedEarlyBin} noStale=${noStaleStored} dup=${noDupOpen} stale=${stalePortIgnored} cmt=${commentRelayed} pause=${pausedWhileDetached} reat=${reattachedOk} send=${postReattachSend} amp=${ampSepOk} p2c=${p2ClosedOnRoomClose}`
            );
          } else if (plan.scenario == "portSocketWireContract") {
            const p = new SyncPort();
            const relay = makePortSocket(p as unknown as MessagePort);
            let startVal: ArrayBuffer | null | undefined;
            void relay.start.then((v) => (startVal = v));
            const s1 = relay.create();
            const firstNoAttach = p.heard.length == 0 && s1.binaryType == "arraybuffer";
            s1.send("ignored");
            const droppedBeforeOpen = p.heard.length == 0;
            const evs: string[] = [];
            s1.onopen = (e) => evs.push(e.type);
            s1.onmessage = (e) =>
              evs.push(`${e.type}:${typeof e.data == "string" ? `str:${e.data}` : `bin:${new Uint8Array(e.data).join(",")}`}`);
            s1.onclose = (e) => evs.push(`close:${e.code}`);
            p.sendToShell({ type: "text", data: "early" });
            p.sendToShell(new Uint8Array([9, 8]).buffer);
            // Second binary frame after open must not re-fire onopen; unknown type with string data must be ignored.
            p.sendToShell(new Uint8Array([4]).buffer);
            p.sendToShell({ type: "other", data: "ignored" });
            s1.send(PING);
            s1.send("hello");
            const backing = new Uint8Array([99, 7, 6, 99]);
            s1.send(backing.subarray(1, 3));
            s1.send(new Uint8Array([5]).buffer);
            p.sendToShell({ type: "text", data: "cmt" });
            await settle();
            const postedText =
              (p.heard[0] as { type?: string; data?: string })?.type == "text" && (p.heard[0] as { data?: string }).data == "hello";
            const postedSub = p.heard[1] instanceof ArrayBuffer && [...new Uint8Array(p.heard[1])].join(",") == "7,6";
            const postedBuf = p.heard[2] instanceof ArrayBuffer && [...new Uint8Array(p.heard[2])].join(",") == "5";
            p.sendToShell({ type: "close", code: "bad" });
            // Binary frame arriving after remote close while port.onmessage is still attached must be dropped.
            p.sendToShell(new Uint8Array([1, 2]).buffer);
            p.sendToShell({ type: "close", code: 4409 });
            s1.close();
            p.heard.length = 0;
            const s2 = relay.create();
            const secondAttached = (p.heard[0] as { type?: string })?.type == "attach";
            const evs2: string[] = [];
            s2.onopen = (e) => evs2.push(e.type);
            s2.onclose = (e) => evs2.push(`close:${e.code}`);
            p.sendToShell({ type: "open" });
            p.sendToShell({ type: "open" });
            s2.close();
            s2.close();
            const detachCount = p.heard.filter((m) => (m as { type?: string })?.type == "detach").length;
            const s3 = relay.create();
            const s3Evs: string[] = [];
            s3.onopen = (e) => s3Evs.push(e.type);
            s3.onmessage = (e) => s3Evs.push(`msg:${e.data}`);
            s3.onclose = (e) => s3Evs.push(`close:${e.code}`);
            p.sendToShell({ type: "open" });
            s3.send(PING);
            p.sendToShell({ type: "close", code: 4409 });
            p.sendToShell({ type: "close", code: 4409 });
            await settle();
            // Separate relay verifies ArrayBuffer vs non-ArrayBuffer `start` payloads.
            const pStart = new SyncPort();
            const rStart = makePortSocket(pStart as unknown as MessagePort);
            const sbT = track(rStart.start);
            rStart.create();
            pStart.sendToShell({ type: "start", bytes: new Uint8Array([3, 4]).buffer });
            const pNull = new SyncPort();
            const rNull = makePortSocket(pNull as unknown as MessagePort);
            const snT = track(rNull.start);
            rNull.create();
            pNull.sendToShell({ type: "start", bytes: "bad" });
            await settle();
            const sbRes = sbT();
            const snRes = snT();
            ok(
              firstNoAttach &&
                droppedBeforeOpen &&
                startVal === null &&
                evs.join("|") == "open|message:bin:9,8|message:bin:4|message:str:cmt|message:str:pong|close:1006" &&
                postedText &&
                postedSub &&
                postedBuf &&
                secondAttached &&
                evs2.join("|") == "open" &&
                detachCount == 1 &&
                s3Evs.join("|") == "open|close:4409" &&
                sbRes.state == "ok" &&
                sbRes.value instanceof ArrayBuffer &&
                new Uint8Array(sbRes.value).join(",") == "3,4" &&
                snRes.state == "ok" &&
                snRes.value === null,
              `portSocket failed: evs=${evs.join("|")} txt=${postedText} sub=${postedSub} buf=${postedBuf} det=${detachCount} s3=${s3Evs.join("|")}`
            );
          } else {
            const bridge = makeCommentBridge("https://app.example");
            const badCalls = [
              track(bridge.call("comment", { action: "add", thread: "t1" })),
              track(bridge.call("comment", { action: "reply", thread: "t1" })),
              track(bridge.call("comment", { action: "edit", thread: "t1" })),
              track(bridge.call("comment", { action: "resolve", thread: "" })),
              track(bridge.call("comment", { action: "reopen", thread: 42 })),
            ];
            await settle();
            const badRejected = badCalls.every((t) => {
              const r = t();
              return r.state == "err" && r.err.includes("Unsupported");
            });
            const noLeakOnBad = parentPosted.length == 0;
            const pList = track(bridge.call("comments", {}));
            const pRes = track(bridge.call("comment", { action: "resolve", thread: "t1" }));
            const pReo = track(bridge.call("comment", { action: "reopen", thread: "t2" }));
            const postedOk =
              parentPosted.length == 3 &&
              parentPosted.every((x) => x.origin == "https://app.example" && (x.msg as { type?: string }).type == "erga-comment-op") &&
              (parentPosted[0]!.msg as { op: string }).op == "list" &&
              (parentPosted[1]!.msg as { op: string; thread: string }).op == "resolve" &&
              (parentPosted[1]!.msg as { thread: string }).thread == "t1" &&
              (parentPosted[2]!.msg as { op: string; thread: string }).op == "reopen";
            bridge.receive({ id: "x", ok: true, result: 1 });
            bridge.receive({ id: 999, ok: true, result: 1 });
            bridge.receive({ id: (parentPosted[0]!.msg as { id: number }).id, ok: true, result: ["t1"] });
            bridge.receive({ id: (parentPosted[1]!.msg as { id: number }).id, ok: false, error: "Forbidden" });
            bridge.receive({ id: (parentPosted[2]!.msg as { id: number }).id, ok: false, error: "" });
            await settle();
            const listRes = pList();
            const resErr = pRes();
            const reoErr = pReo();
            const pTo = track(bridge.call("comments", {}));
            await time.pass(15_000);
            const toErr = pTo();
            postThrows = true;
            const throwErrT = track(bridge.call("comments", {}));
            await settle();
            const throwErr = throwErrT();
            postThrows = false;
            const pStop = track(bridge.call("comments", {}));
            bridge.stop();
            await settle();
            const stopErr = pStop();
            ok(
              badRejected &&
                noLeakOnBad &&
                postedOk &&
                listRes.state == "ok" &&
                JSON.stringify(listRes.value) == '["t1"]' &&
                resErr.state == "err" &&
                resErr.err == "Forbidden" &&
                reoErr.state == "err" &&
                reoErr.err.includes("didn't answer") &&
                toErr.state == "err" &&
                toErr.err.includes("didn't answer") &&
                throwErr.state == "err" &&
                throwErr.err.includes("gone") &&
                stopErr.state == "err" &&
                stopErr.err.includes("stopped"),
              `commentBridge failed: bad=${badRejected} noLeak=${noLeakOnBad} post=${postedOk} res=${JSON.stringify(resErr)} to=${JSON.stringify(toErr)}`
            );
          }
        } finally {
          time.restore();
          Math.random = saved.random;
          for (const k of ["window", "localStorage", "indexedDB", "location", "addEventListener"] as const) {
            if (saved[k] === undefined) delete g[k];
            else g[k] = saved[k];
          }
        }
      },
    },
  ],
  check: (_plan, trace) => {
    const c = trace.find((o) => o.checkpoint == "check")?.value as { ok: boolean; detail: string } | undefined;
    if (!c) return violation(LAW, "check", "missing check observation");
    return c.ok ? pass : violation(LAW, "check", c.detail, { actual: c, expected: { ok: true } });
  },
  calibrations: [
    {
      name: "catches-comment-bridge-allowing-write",
      law: LAW,
      history: "comment-bridge-security-boundary",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "check" ? { ...o, value: { ok: false, detail: "write leaked" } } : o)),
    },
  ],
  determinism: true,
});
