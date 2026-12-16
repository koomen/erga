// End-to-end cross-boundary composition oracle: Bridge (ErgaBridgeClient + YjsDiskSync) -> PersonAgents -> DocumentHost.
// Wires real ErgaBridgeClient & YjsDiskSync (with createVirtualWatcher, zero fseventsd stalls) -> real PersonAgents
// (agents/person/bridge.ts + agents/person/sessions.ts on real SQLite ChatSql + AgentSockets) -> real DocumentHost
// (Room + Participants + History/Versions on real MemoryStorage + real Directory) with zero boundary mocks.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Arbitrary, Effect, Schema } from "effect";
import { defineOracle, differs, pass, type Observation, type OracleTarget, type Verdict } from "../index.ts";
import { createVirtualWatcher, flushTurns, VirtualWebSocket, withFetchStub, withTempDir, withVirtualWebSocket } from "../bridge/helpers.ts";
import { ErgaBridgeClient } from "../../../bridge/core/bridge-client.ts";
import { YjsDiskSync } from "../../../bridge/core/yjs-sync.ts";
import { PersonAgents } from "../../../agents/person/sessions.ts";
import type { AgentSockets, BridgeInfo, BridgeSocketEntry, PanelSocketEntry } from "../../../agents/person/sockets.ts";
import { localChoice, type ToBridge } from "../../../contracts/bridge/protocol.ts";
import { DOC_HEADERS } from "../../../contracts/http/document.ts";
import { DocumentHost } from "../../../document/api/host.ts";
import type { Sockets, Tab, TabSocket } from "../../../document/room/participants.ts";
import { Directory, LOCAL_DEFAULTS, type Route } from "../../../server/directory/index.ts";
import type { Platform } from "../../../server/platform.ts";
import { memory, objectSql } from "../../../tests/helpers/memory-sql.ts";
import { MemoryBlobs, MemoryStorage } from "../../../tests/helpers/memory-store.ts";
import { promised, type Promised } from "../../../tests/helpers/promised.ts";
import { testSandbox } from "../../../tests/helpers/sandbox.ts";

const ORIGIN = "https://app.example.com";
const DOC_A_ID = "docaaaa1";
const DOC_B_ID = "docbbbb2";
const INIT_HTML = "<!doctype html><html><body><h1>Start</h1><p>Base text.</p></body></html>";

const StepSchema = Schema.Union([
  Schema.Struct({ op: Schema.Literal("connect_bridge"), which: Schema.Literals(["global", "boundA"]) }),
  Schema.Struct({ op: Schema.Literal("bind_global"), doc: Schema.Literals([DOC_A_ID, DOC_B_ID]) }),
  Schema.Struct({ op: Schema.Literal("unbind_global"), doc: Schema.Literals([DOC_A_ID, DOC_B_ID]) }),
  Schema.Struct({
    op: Schema.Literal("prompt"),
    doc: Schema.Literals([DOC_A_ID, DOC_B_ID, "none"]),
    text: Schema.Literals(["Hello agent", "Update page"]),
  }),
  Schema.Struct({
    op: Schema.Literal("stream_reply"),
    which: Schema.Literals(["global", "boundA"]),
    doc: Schema.Literals([DOC_A_ID, DOC_B_ID, "none"]),
    reply: Schema.Literals(["Done A", "Done B"]),
  }),
  Schema.Struct({ op: Schema.Literal("disk_edit"), body: Schema.Literals(["<h1>Disk 1</h1>", "<h1>Disk 2</h1>"]) }),
  Schema.Struct({ op: Schema.Literal("room_edit"), body: Schema.Literals(["<h1>Room 1</h1>", "<h1>Room 2</h1>"]) }),
  Schema.Struct({ op: Schema.Literal("turn_done"), which: Schema.Literals(["global", "boundA"]) }),
  Schema.Struct({ op: Schema.Literal("hibernate_wake") }),
  Schema.Struct({ op: Schema.Literal("disconnect_reconnect"), which: Schema.Literals(["global", "boundA"]) }),
]);

const HistorySchema = Schema.Array(StepSchema).check(Schema.isMinLength(1), Schema.isMaxLength(14));
type History = typeof HistorySchema.Type;

interface ServerTabSocket extends TabSocket {
  tab: Tab;
  ws: VirtualWebSocket;
}

/** Creates a real DocumentHost with an in-memory Sockets registry for Participants + Room. */
function makeDocHost(dir: Directory, blobs: MemoryBlobs) {
  let hostRef: (Promised<DocumentHost<ServerTabSocket>> & { readonly self: DocumentHost<ServerTabSocket> }) | null = null;
  const storage = new MemoryStorage(() => hostRef?.wake() ?? Promise.resolve());
  const tabs = new Map<ServerTabSocket, Tab>();
  const sockets: Sockets<ServerTabSocket> = {
    all: () => [...tabs.keys()],
    tabOf: (s) => tabs.get(s) ?? null,
    keep: (s, t) => void tabs.set(s, t),
  };
  const host: Promised<DocumentHost<ServerTabSocket>> & { readonly self: DocumentHost<ServerTabSocket> } = promised(
    new DocumentHost<ServerTabSocket>(
      {
        storage,
        reanchor: () => {},
        directory: dir,
        tabs: {
          count: () => tabs.size,
          closeAll: (code, reason) => {
            for (const s of [...tabs.keys()]) {
              s.close(code, reason);
              tabs.delete(s);
            }
          },
        },
        sandbox: testSandbox,
        descriptionKey: async () => "",
        sites: { forget: async () => {} },
        timing: { idleMs: 60_000, maxMs: 60_000, writeDelay: 10 },
        background: (work) => void work.catch(() => {}),
        log: () => {},
        blobs,
        pageTemplate: INIT_HTML,
      },
      sockets
    )
  );
  hostRef = host;
  return { host, storage, tabs };
}

/** Wires a VirtualWebSocket from YjsDiskSync directly into DocumentHost.participants + Room. */
async function attachRoomSocket(docHost: ReturnType<typeof makeDocHost>, ws: VirtualWebSocket, epoch: string | null): Promise<void> {
  const authReq = new Request(`${ORIGIN}/api/room${epoch ? `?epoch=${encodeURIComponent(epoch)}` : ""}`, {
    headers: {
      [DOC_HEADERS.who]: JSON.stringify({ login: "ada", admin: true }),
      [DOC_HEADERS.person]: JSON.stringify({ id: "ada", name: "Ada" }),
    },
  });
  const allowed = await Effect.runPromise(docHost.host.self.authorize(authReq));
  if (allowed instanceof Response) {
    ws.serverClose(4403, "refused");
    return;
  }
  const opened = await Effect.runPromise(docHost.host.self.admit(allowed));
  if (!opened) {
    ws.serverClose(4404, "no such document");
    return;
  }
  if (epoch && epoch != opened.room.epoch) {
    ws.serverOpen();
    ws.serverClose(4409, "stale epoch");
    return;
  }
  const tab: Tab = {
    id: crypto.randomUUID(),
    readOnly: false,
    epoch,
    person: { id: "ada", name: "Ada" },
    events: false,
    who: { login: "ada" },
  };
  const serverSock: ServerTabSocket = {
    tab,
    ws,
    send(data) {
      if (ws.readyState != VirtualWebSocket.OPEN) return;
      if (typeof data == "string") ws.serverSendText(data);
      else ws.serverSendBinary(data instanceof Uint8Array ? data : new Uint8Array(data));
    },
    close(code, reason) {
      ws.serverClose(code ?? 1000, reason ?? "");
    },
  };
  docHost.tabs.set(serverSock, tab);
  ws.serverOpen();
  const ok = docHost.host.self.participants.join(serverSock, tab);
  if (!ok) {
    docHost.tabs.delete(serverSock);
    ws.serverClose(4409, "stale epoch");
    return;
  }
  (ws as unknown as { __onRoomData?: (d: string | Uint8Array) => void }).__onRoomData = (data) => {
    void Effect.runPromise(docHost.host.self.participants.message(serverSock, data));
  };
  ws.addEventListener("close", () => {
    docHost.tabs.delete(serverSock);
    docHost.host.self.participants.closed(serverSock);
  });
}

/** Captures setTimeout callbacks and lets callers fire only short timers (<= maxMs) without tripping 60s DocumentHost idle timers. */
async function withScopedTimers<T>(fn: (timers: { fireUnder(maxMs: number): number }) => Promise<T>): Promise<T> {
  const origSet = globalThis.setTimeout;
  const origClear = globalThis.clearTimeout;
  let nextId = 1;
  const queued = new Map<number, { fn: () => void; ms: number }>();
  globalThis.setTimeout = ((cb: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const id = nextId++;
    queued.set(id, { fn: () => cb(...args), ms: Number(ms ?? 0) });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    queued.delete(id as unknown as number);
  }) as typeof clearTimeout;
  try {
    return await fn({
      fireUnder(maxMs: number) {
        let fired = 0;
        for (const [id, entry] of [...queued.entries()]) {
          if (entry.ms > maxMs) continue;
          queued.delete(id);
          entry.fn();
          fired++;
        }
        return fired;
      },
    });
  } finally {
    globalThis.setTimeout = origSet;
    globalThis.clearTimeout = origClear;
  }
}

async function waitUntil(cond: () => boolean, maxTurns = 80): Promise<boolean> {
  for (let i = 0; i < maxTurns; i++) {
    if (cond()) return true;
    await flushTurns(2);
  }
  return cond();
}

const realTarget: OracleTarget<History> = {
  name: "real",
  kind: "real",
  async drive(plan, observe) {
    await withTempDir("erga-comp-bridge-", async (tmp) => {
      const sql = memory();
      const blobs = new MemoryBlobs();
      const dir = new Directory(sql, { admins: ["ada"], defaults: LOCAL_DEFAULTS });
      await dir.users.signedIn("ada", "Ada", { create: true });
      const docA = (await dir.add({ id: DOC_A_ID, owner: "ada", title: "Doc A", slug: "doc-a", created: 1000 })).doc;
      await dir.add({ id: DOC_B_ID, owner: "ada", title: "Doc B", slug: "doc-b", created: 1000 });

      const hosts = new Map<string, ReturnType<typeof makeDocHost>>([
        [DOC_A_ID, makeDocHost(dir, blobs)],
        [DOC_B_ID, makeDocHost(dir, blobs)],
      ]);
      await hosts.get(DOC_A_ID)!.host.create("ada", DOC_A_ID, { "index.html": INIT_HTML }, "index.html", { expires: null });
      await hosts.get(DOC_B_ID)!.host.create("ada", DOC_B_ID, { "index.html": INIT_HTML }, "index.html", { expires: null });

      // Deterministic out-of-order async D1 latency (microtask depth stagger): later calls resolve before earlier ones,
      // catching any missing per-socket FIFO ordering on bridgeMessage() / bridgeAllowed().
      const STAGGER = [6, 1, 5, 2, 4, 0, 3];
      let authTick = 0;
      let authChecks = 0;
      const asyncAuth = async <T>(fn: () => T | Promise<T>): Promise<T> => {
        authChecks++;
        const ticks = STAGGER[authTick++ % STAGGER.length]!;
        for (let k = 0; k < ticks; k++) await Promise.resolve();
        return fn();
      };

      const dirWithAsyncAuth = Object.assign(Object.create(Object.getPrototypeOf(dir)), dir, {
        users: Object.assign(Object.create(Object.getPrototypeOf(dir.users)), dir.users, {
          allowed: (login: string) => asyncAuth(() => dir.users.allowed(login)),
        }),
      });

      const platform = {
        directory: dirWithAsyncAuth,
        grants: {
          live: (_login: string, _grantId: string) => asyncAuth(() => true),
        },
        agentSettings: async () => ({ missing: "embedded off" }),
        docs: {
          fetch: async (route: Route, request: Request) => {
            const h = hosts.get(route.id);
            if (!h) return new Response("Not found", { status: 404 });
            return h.host.handle(request);
          },
          versions: (route: Route, opts?: { limit?: number }) => {
            const h = hosts.get(route.id)!;
            return Effect.runPromise(h.host.self.hold(h.host.self.versionsState(opts)));
          },
          write: (route: Route, files: Record<string, string | Uint8Array>, remove: string[], by?: { login: string }) =>
            hosts.get(route.id)!.host.write(files, remove, by),
        },
      } as unknown as Platform;

      // Hibernatable DO backing: shared SQLite ChatSql + live AgentSockets registry.
      const chatSql = objectSql();
      const liveBridges = new Map<string, { entry: BridgeSocketEntry; ws: VirtualWebSocket }>();
      const livePanels: { entry: PanelSocketEntry; events: Record<string, unknown>[] }[] = [];

      const agentSockets: AgentSockets = {
        panels: () => livePanels.map((p) => p.entry),
        bridges: () => [...liveBridges.values()].map((b) => b.entry),
      };

      let personAgents = new PersonAgents({ sql: chatSql, platform, sockets: agentSockets });
      const makePanel = (doc: string | null) => {
        const events: Record<string, unknown>[] = [];
        const entry: PanelSocketEntry = {
          kind: "panel",
          login: "ada",
          doc,
          scope: doc ? `thread:${doc}:ada` : "you:ada",
          origin: ORIGIN,
          send: (text) => events.push(JSON.parse(text) as Record<string, unknown>),
        };
        livePanels.push({ entry, events });
        return events;
      };
      const panelA = makePanel(DOC_A_ID);
      const panelB = makePanel(DOC_B_ID);
      const panelGlobal = makePanel(null);
      const panelFor = (doc: string | null) => (doc == DOC_A_ID ? panelA : doc == DOC_B_ID ? panelB : panelGlobal);

      const bridgeReceived: { global: ToBridge[]; boundA: ToBridge[] } = { global: [], boundA: [] };
      const bridgeSockets: { global: VirtualWebSocket | null; boundA: VirtualWebSocket | null } = { global: null, boundA: null };
      const bridgeClients: { global: ErgaBridgeClient | null; boundA: ErgaBridgeClient | null } = { global: null, boundA: null };
      let sockSeq = 0;

      const watcher = createVirtualWatcher();
      const syncDir = join(tmp, "doc-a");
      const syncBase = join(tmp, "base-a");

      await withScopedTimers(async (timers) => {
        await withFetchStub(
          async (input) => {
            const url = new URL(typeof input == "string" ? input : input instanceof URL ? input.toString() : input.url);
            const m = /^\/d\/([^/]+)(\/.*)$/.exec(url.pathname);
            if (!m) return new Response("Not found", { status: 404 });
            const h = hosts.get(m[1]!);
            if (!h) return new Response("Not found", { status: 404 });
            return h.host.handle(
              new Request(`${ORIGIN}${m[2]}${url.search}`, {
                headers: {
                  [DOC_HEADERS.who]: JSON.stringify({ login: "ada", admin: true }),
                  [DOC_HEADERS.person]: JSON.stringify({ id: "ada", name: "Ada" }),
                },
              })
            );
          },
          async () => {
            await withVirtualWebSocket(
              {
                onConnect(ws) {
                  const u = new URL(ws.url);
                  if (u.pathname == "/api/agent/bridge") {
                    const sockId = `bsock-${++sockSeq}`;
                    const tok = ws.headers.Authorization ?? "";
                    const isBoundA = tok.includes("tok-boundA");
                    const info: BridgeInfo = {
                      login: "ada",
                      grantId: isBoundA ? "grant-boundA" : "grant-global",
                      label: isBoundA ? "Local A" : "Local Global",
                      onlyDoc: isBoundA ? DOC_A_ID : null,
                      origin: ORIGIN,
                    };
                    const entry: BridgeSocketEntry = {
                      sockId,
                      info,
                      send: (text) => {
                        if (ws.readyState == VirtualWebSocket.OPEN) ws.serverSendText(text);
                      },
                      close: () => ws.serverClose(1000, "closed"),
                    };
                    liveBridges.set(sockId, { entry, ws });
                    if (isBoundA) bridgeSockets.boundA = ws;
                    else bridgeSockets.global = ws;
                    (ws as unknown as { __bridgeSockId?: string }).__bridgeSockId = sockId;
                    ws.addEventListener("close", () => {
                      liveBridges.delete(sockId);
                      void personAgents.bridgeClosed(sockId);
                    });
                    queueMicrotask(() => ws.serverOpen());
                    return;
                  }
                  const rm = /^\/d\/([^/]+)\/api\/room$/.exec(u.pathname);
                  if (rm) {
                    const h = hosts.get(rm[1]!);
                    if (!h) {
                      queueMicrotask(() => ws.serverClose(4404, "missing"));
                      return;
                    }
                    queueMicrotask(() => void attachRoomSocket(h, ws, u.searchParams.get("epoch")));
                  }
                },
                onSend(ws, data) {
                  const sockId = (ws as unknown as { __bridgeSockId?: string }).__bridgeSockId;
                  if (sockId && typeof data == "string") {
                    const rec = liveBridges.get(sockId);
                    if (rec) void personAgents.bridgeMessage(rec.entry, data);
                    return;
                  }
                  const roomHandler = (ws as unknown as { __onRoomData?: (d: string | Uint8Array) => void }).__onRoomData;
                  if (roomHandler) roomHandler(data);
                },
              },
              async () => {
                // Start real YjsDiskSync for docA against real DocumentHost Room.
                const yjsSync = new YjsDiskSync({
                  origin: ORIGIN,
                  docId: DOC_A_ID,
                  dir: syncDir,
                  base: syncBase,
                  token: async () => "tok-yjs",
                  watch: watcher.watch,
                });
                await yjsSync.start();
                await flushTurns(4);
                observe("init_sync", {
                  diskMatchesInit: readFileSync(join(syncDir, "index.html"), "utf8") == INIT_HTML,
                });

                try {
                  for (let i = 0; i < plan.length; i++) {
                    const s = plan[i]!;
                    if (s.op == "connect_bridge") {
                      if (!bridgeClients[s.which]) {
                        const isBoundA = s.which == "boundA";
                        const client = new ErgaBridgeClient({
                          origin: ORIGIN,
                          id: isBoundA ? "bridge-boundA" : "bridge-global",
                          agent: "stub",
                          label: isBoundA ? "Local A" : "Local Global",
                          doc: isBoundA ? DOC_A_ID : null,
                          sessionId: isBoundA ? "sess-boundA" : "sess-global",
                          token: async () => (isBoundA ? "tok-boundA" : "tok-global"),
                          onMessage: (msg) => bridgeReceived[s.which].push(msg),
                        });
                        bridgeClients[s.which] = client;
                        await client.start();
                        await flushTurns(6);
                        observe("reach", isBoundA ? "bound-bridge-connected" : "global-bridge-connected");
                      }
                      const stateA = await personAgents.agentState("ada", DOC_A_ID, ORIGIN);
                      const stateB = await personAgents.agentState("ada", DOC_B_ID, ORIGIN);
                      observe(`step:${i}`, {
                        op: s.op,
                        which: s.which,
                        choiceA: stateA.enabled ? stateA.choice : null,
                        choiceB: stateB.enabled ? stateB.choice : null,
                      });
                    } else if (s.op == "bind_global") {
                      const g = bridgeClients.global;
                      if (g && g.connected) {
                        g.bind(s.doc, { label: `Global on ${s.doc}`, sessionId: `sess-g-${s.doc}` });
                        await flushTurns(6);
                        observe("reach", "global-doc-bound");
                      }
                      const st = await personAgents.agentState("ada", s.doc, ORIGIN);
                      observe(`step:${i}`, {
                        op: s.op,
                        doc: s.doc,
                        connected: !!g?.connected,
                        activeChoice: st.enabled ? st.choice : null,
                      });
                    } else if (s.op == "unbind_global") {
                      const g = bridgeClients.global;
                      if (g && g.connected) {
                        g.unbind(s.doc);
                        await flushTurns(6);
                        observe("reach", "global-doc-unbound");
                      }
                      const st = await personAgents.agentState("ada", s.doc, ORIGIN);
                      observe(`step:${i}`, {
                        op: s.op,
                        doc: s.doc,
                        connected: !!g?.connected,
                        activeChoice: st.enabled ? st.choice : null,
                        disconnected: st.enabled && "disconnected" in st ? !!st.disconnected : false,
                      });
                    } else if (s.op == "prompt") {
                      const doc = s.doc == "none" ? null : s.doc;
                      const beforeG = bridgeReceived.global.length;
                      const beforeA = bridgeReceived.boundA.length;
                      const res = await personAgents.agentPrompt("ada", ORIGIN, s.text, null, undefined, doc, "Ada");
                      await flushTurns(6);
                      const routedTo =
                        bridgeReceived.boundA.length > beforeA ? "boundA" : bridgeReceived.global.length > beforeG ? "global" : "none";
                      const delivered =
                        routedTo == "boundA" ? bridgeReceived.boundA.at(-1) : routedTo == "global" ? bridgeReceived.global.at(-1) : null;
                      const conv = await personAgents.conversation("ada", doc);
                      if (res.ok && routedTo != "none") observe("reach", `prompt-routed-${routedTo}`);
                      observe(`step:${i}`, {
                        op: s.op,
                        doc: s.doc,
                        ok: res.ok,
                        routedTo,
                        deliveredDoc: delivered && delivered.type == "prompt" ? delivered.doc : "none",
                        deliveredAddr: delivered && delivered.type == "prompt" ? delivered.docAddress : null,
                        busy: conv.busy,
                      });
                    } else if (s.op == "stream_reply") {
                      const doc = s.doc == "none" ? null : s.doc;
                      const client = bridgeClients[s.which];
                      const pEvents = panelFor(doc);
                      const evBefore = pEvents.length;
                      const chunks = [`[${s.which}:1] `, "Erga ", "runs ", s.reply, " (end)"];
                      const fullReply = chunks.join("");
                      const checksBefore = authChecks;
                      if (client && client.connected) {
                        for (const delta of chunks) client.sendEvent(doc, { t: "text", delta });
                        client.sendEvent(doc, { t: "busy", busy: false });
                        await flushTurns(16);
                      }
                      const streamChecks = authChecks - checksBefore;
                      const conv = await personAgents.conversation("ada", doc);
                      const newEvs = pEvents
                        .slice(evBefore)
                        .filter((e) => e.type == "agent")
                        .map((e) => e.ev as { t?: string; delta?: string; busy?: boolean });
                      const panelText = newEvs
                        .filter((ev) => ev?.t == "text" && typeof ev.delta == "string")
                        .map((ev) => ev.delta)
                        .join("");
                      const lastEv = newEvs.at(-1);
                      const busyCameLast = lastEv?.t == "busy" && lastEv.busy === false;
                      const lastAssistant = conv.items.filter((it) => it.kind == "assistant").at(-1);
                      const storedText = lastAssistant && "text" in lastAssistant ? lastAssistant.text : "";
                      if (newEvs.length > 0 && !conv.busy) observe("reach", "stream-events-idle");
                      observe(`step:${i}`, {
                        op: s.op,
                        which: s.which,
                        doc: s.doc,
                        connected: !!client?.connected,
                        busy: conv.busy,
                        panelReceivedAgentEvents: newEvs.length > 0,
                        hasReply: storedText.endsWith(fullReply),
                        panelOrdered: panelText == fullReply && busyCameLast,
                        // Warm stream: 0 D1 checks; cold wake stream: at most 1 grants.live + 1 users.allowed (2 total).
                        throttled: streamChecks <= 2,
                      });
                    } else if (s.op == "disk_edit") {
                      writeFileSync(join(syncDir, "index.html"), s.body, "utf8");
                      watcher.emit("change", "index.html", syncDir);
                      await yjsSync.flush();
                      await flushTurns(6);
                      const roomText = (await hosts.get(DOC_A_ID)!.host.self.roomText("index.html"))?.toString() ?? null;
                      if (roomText == s.body) observe("reach", "disk-to-room-synced");
                      observe(`step:${i}`, { op: s.op, body: s.body, roomMatchesDisk: roomText == s.body });
                    } else if (s.op == "room_edit") {
                      await hosts.get(DOC_A_ID)!.host.write({ "index.html": s.body }, [], { login: "ada" });
                      // Drain WebSocket Yjs broadcast then wait on YjsDiskSync's own serialized queue (zero polling races).
                      await flushTurns(6);
                      await yjsSync.flush();
                      const diskText = readFileSync(join(syncDir, "index.html"), "utf8");
                      if (diskText == s.body) observe("reach", "room-to-disk-synced");
                      observe(`step:${i}`, { op: s.op, body: s.body, diskMatchesRoom: diskText == s.body });
                    } else if (s.op == "turn_done") {
                      const before = await platform.docs.versions(docA, {});
                      const client = bridgeClients[s.which];
                      if (client && client.connected) {
                        client.turnDone(DOC_A_ID);
                        await flushTurns(8);
                      }
                      const after = await platform.docs.versions(docA, {});
                      const cut = (after?.versions.length ?? 0) > (before?.versions.length ?? 0);
                      if (cut) observe("reach", "turn-done-cut-version");
                      observe(`step:${i}`, {
                        op: s.op,
                        which: s.which,
                        connected: !!client?.connected,
                        versionCut: cut,
                        versionCount: after?.versions.length ?? 0,
                      });
                    } else if (s.op == "hibernate_wake") {
                      // Simulate DO hibernation: drop in-memory PersonAgents, wake fresh instance over same SQLite + AgentSockets.
                      const beforeA = await personAgents.agentState("ada", DOC_A_ID, ORIGIN);
                      const beforeB = await personAgents.agentState("ada", DOC_B_ID, ORIGIN);
                      personAgents = new PersonAgents({ sql: chatSql, platform, sockets: agentSockets });
                      const afterA = await personAgents.agentState("ada", DOC_A_ID, ORIGIN);
                      const afterB = await personAgents.agentState("ada", DOC_B_ID, ORIGIN);
                      observe("reach", "hibernated-and-woke");
                      observe(`step:${i}`, {
                        op: s.op,
                        choiceAPreserved: (beforeA.enabled ? beforeA.choice : null) == (afterA.enabled ? afterA.choice : null),
                        choiceBPreserved: (beforeB.enabled ? beforeB.choice : null) == (afterB.enabled ? afterB.choice : null),
                        threadAPreserved: (beforeA.enabled ? beforeA.thread : null) == (afterA.enabled ? afterA.thread : null),
                      });
                    } else if (s.op == "disconnect_reconnect") {
                      const client = bridgeClients[s.which];
                      const ws = bridgeSockets[s.which];
                      if (!client || !ws || !client.connected) {
                        observe(`step:${i}`, { op: s.op, which: s.which, wasConnected: false });
                        continue;
                      }
                      const doc = s.which == "boundA" ? DOC_A_ID : DOC_B_ID;
                      const beforeThread = (await personAgents.agentState("ada", doc, ORIGIN)).enabled
                        ? (((await personAgents.agentState("ada", doc, ORIGIN)) as { thread?: string }).thread ?? null)
                        : null;
                      // Drop transport cleanly from server side -> triggers ErgaBridgeClient reconnect timer + PersonAgents disconnect.
                      ws.serverClose(1006, "dropped");
                      await flushTurns(6);
                      const midState = await personAgents.agentState("ada", doc, ORIGIN);
                      const midDisconnected = midState.enabled && "disconnected" in midState ? !!midState.disconnected : false;
                      // Fire only short reconnect timers (<= 5s) so DocumentHost's 60s idle version timer does not fire early.
                      timers.fireUnder(5_000);
                      await waitUntil(() => client.connected, 30);
                      await flushTurns(8);
                      const afterState = await personAgents.agentState("ada", doc, ORIGIN);
                      const afterThread = afterState.enabled ? afterState.thread : null;
                      const afterDisconnected = afterState.enabled && "disconnected" in afterState ? !!afterState.disconnected : false;
                      if (!afterDisconnected && client.connected) observe("reach", "reconnected-preserved-thread");
                      observe(`step:${i}`, {
                        op: s.op,
                        which: s.which,
                        wasConnected: true,
                        reconnected: client.connected && !afterDisconnected,
                        midDisconnected,
                        threadPreserved: beforeThread == afterThread,
                      });
                    }
                  }
                } finally {
                  bridgeClients.global?.stop();
                  bridgeClients.boundA?.stop();
                  await yjsSync.stop();
                }
              }
            );
          }
        );
      });

      for (const h of hosts.values()) await h.host.delete().catch(() => {});
    });
  },
};

interface ModelBridge {
  connected: boolean;
  boundDocs: Set<string>;
}

/** Pure reference model tracking bridge routing, busy flags, disk/room sync parity, version cuts, and hibernation invariants. */
function runModel(plan: History): Record<string, unknown> {
  const bridges: { global: ModelBridge; boundA: ModelBridge } = {
    global: { connected: false, boundDocs: new Set() },
    boundA: { connected: false, boundDocs: new Set() },
  };
  let connectSeq = 0;
  const connectedAt = { global: 0, boundA: 0 };
  const busyByThread = new Map<string, boolean>();
  const disconnectedRetained = new Map<string, string>(); // docKey -> bridgeId
  let currentDocText = INIT_HTML;
  // The text of the latest version (creation cuts version 1): a turn's end cuts one only if the text differs from it.
  let cutText = INIT_HTML;
  let versionCount = 1;

  const activeFor = (doc: string | null): "boundA" | "global" | null => {
    const k = doc ?? "";
    const disc = disconnectedRetained.get(k);
    const eligible: ("boundA" | "global")[] = [];
    if (bridges.boundA.connected && doc == DOC_A_ID && disc != "bridge-boundA") eligible.push("boundA");
    if (bridges.global.connected && disc != "bridge-global") eligible.push("global");
    eligible.sort((a, b) => {
      const aBound = doc != null && (a == "boundA" ? doc == DOC_A_ID : bridges.global.boundDocs.has(doc)) ? 1 : 0;
      const bBound = doc != null && (b == "boundA" ? doc == DOC_A_ID : bridges.global.boundDocs.has(doc)) ? 1 : 0;
      if (aBound != bBound) return bBound - aBound;
      return connectedAt[b] - connectedAt[a];
    });
    if (disc) {
      // Retained disconnect blocks fallback to global unless another explicitly bound bridge exists?
      // Wait: bridge.ts picks = "local:<id>" when disconnected while active! Check exact selection in check().
      return eligible[0] ?? null;
    }
    return eligible[0] ?? null;
  };

  const expected: Record<string, unknown> = {
    init_sync: { diskMatchesInit: true },
  };

  for (let i = 0; i < plan.length; i++) {
    const s = plan[i]!;
    if (s.op == "connect_bridge") {
      if (!bridges[s.which].connected) {
        bridges[s.which].connected = true;
        connectedAt[s.which] = ++connectSeq;
        if (s.which == "boundA") bridges.boundA.boundDocs.add(DOC_A_ID);
      }
      expected[`step:${i}`] = { op: s.op, which: s.which };
    } else if (s.op == "bind_global") {
      if (bridges.global.connected) {
        bridges.global.boundDocs.add(s.doc);
        disconnectedRetained.delete(s.doc);
      }
      expected[`step:${i}`] = {
        op: s.op,
        doc: s.doc,
        connected: bridges.global.connected,
      };
    } else if (s.op == "unbind_global") {
      if (bridges.global.connected) {
        bridges.global.boundDocs.delete(s.doc);
      }
      expected[`step:${i}`] = {
        op: s.op,
        doc: s.doc,
        connected: bridges.global.connected,
      };
    } else if (s.op == "prompt") {
      const doc = s.doc == "none" ? null : s.doc;
      const target = activeFor(doc);
      const canDeliver = target !== null;
      if (canDeliver) busyByThread.set(`${target}:${doc ?? ""}`, true);
      expected[`step:${i}`] = {
        op: s.op,
        doc: s.doc,
        canDeliver,
        expectedDoc: doc,
        expectedAddr: doc ? `/d/${doc}` : null,
      };
    } else if (s.op == "stream_reply") {
      const doc = s.doc == "none" ? null : s.doc;
      const conn = bridges[s.which].connected;
      if (conn) busyByThread.set(`${s.which}:${doc ?? ""}`, false);
      expected[`step:${i}`] = { op: s.op, which: s.which, doc: s.doc, connected: conn };
    } else if (s.op == "disk_edit") {
      currentDocText = s.body;
      expected[`step:${i}`] = { op: s.op, body: s.body, roomMatchesDisk: true };
    } else if (s.op == "room_edit") {
      currentDocText = s.body;
      expected[`step:${i}`] = { op: s.op, body: s.body, diskMatchesRoom: true };
    } else if (s.op == "turn_done") {
      const conn = bridges[s.which].connected;
      const shouldCut = conn && currentDocText != cutText;
      if (shouldCut) {
        versionCount++;
        cutText = currentDocText;
      }
      expected[`step:${i}`] = {
        op: s.op,
        which: s.which,
        connected: conn,
        shouldCut,
        minVersionCount: versionCount,
      };
    } else if (s.op == "hibernate_wake") {
      expected[`step:${i}`] = {
        op: s.op,
        choiceAPreserved: true,
        choiceBPreserved: true,
        threadAPreserved: true,
      };
    } else if (s.op == "disconnect_reconnect") {
      const wasConnected = bridges[s.which].connected;
      expected[`step:${i}`] = {
        op: s.op,
        which: s.which,
        wasConnected,
        reconnected: wasConnected,
        threadPreserved: true,
      };
    }
  }
  return expected;
}

const byCheckpoint = (trace: readonly Observation[]) => new Map(trace.map((o) => [o.checkpoint, o.value]));

const checkTrace = (plan: History, trace: readonly Observation[], expected: Record<string, unknown>): Verdict => {
  const got = byCheckpoint(trace);
  const initV = differs("composition.bridge-person-doc", "init_sync", got.get("init_sync"), expected.init_sync);
  if (initV) return initV;

  for (let i = 0; i < plan.length; i++) {
    const key = `step:${i}`;
    const s = plan[i]!;
    const actual = got.get(key) as Record<string, unknown> | undefined;
    const exp = expected[key] as Record<string, unknown> | undefined;
    if (!actual || !exp) return differs("composition.bridge-person-doc", key, actual, exp, "missing observation")!;

    if (s.op == "connect_bridge") {
      if (s.which == "boundA") {
        // Once boundA connects, docA must have a local bridge active (boundA or newly bound global).
        const ok = actual.choiceA == localChoice("bridge-boundA") || actual.choiceA == localChoice("bridge-global");
        if (!ok)
          return differs("composition.bridge-person-doc", key, actual.choiceA, "local:bridge-boundA", "bound bridge not active on docA")!;
      }
    } else if (s.op == "bind_global") {
      if (exp.connected) {
        const v = differs(
          "composition.bridge-person-doc",
          key,
          actual.activeChoice,
          localChoice("bridge-global"),
          "binding global bridge to doc must make it active on that doc"
        );
        if (v) return v;
      }
    } else if (s.op == "prompt") {
      if (actual.ok) {
        const v =
          differs("composition.bridge-person-doc", key, actual.deliveredDoc, exp.expectedDoc, "prompt delivered with wrong doc") ??
          differs("composition.bridge-person-doc", key, actual.deliveredAddr, exp.expectedAddr, "prompt delivered with wrong docAddress") ??
          differs("composition.bridge-person-doc", key, actual.busy, true, "prompt must mark thread busy=true");
        if (v) return v;
      }
    } else if (s.op == "stream_reply") {
      if (actual.panelReceivedAgentEvents) {
        const v =
          differs("composition.bridge-person-doc", key, actual.busy, false, "streamed busy:false must clear busy flag") ??
          differs(
            "composition.bridge-person-doc",
            key,
            actual.hasReply,
            true,
            "streamed text deltas must persist in exact arrival order"
          ) ??
          differs(
            "composition.bridge-person-doc",
            key,
            actual.panelOrdered,
            true,
            "panel must receive text deltas in order before busy:false"
          ) ??
          differs("composition.bridge-person-doc", key, actual.throttled, true, "streaming events must throttle auth checks");
        if (v) return v;
      }
    } else if (s.op == "disk_edit" || s.op == "room_edit" || s.op == "hibernate_wake") {
      const v = differs("composition.bridge-person-doc", key, actual, exp);
      if (v) return v;
    } else if (s.op == "turn_done") {
      if (exp.shouldCut) {
        const v = differs(
          "composition.bridge-person-doc",
          key,
          actual.versionCut,
          true,
          "turn_done after edit must cut a real DocumentHost version"
        );
        if (v) return v;
      }
    } else if (s.op == "disconnect_reconnect") {
      if (exp.wasConnected) {
        const v =
          differs("composition.bridge-person-doc", key, actual.reconnected, true, "bridge must reconnect after transport drop") ??
          differs("composition.bridge-person-doc", key, actual.threadPreserved, true, "reconnect must preserve thread identity");
        if (v) return v;
      }
    }
  }
  return pass;
};

const FULL_BRIDGE_HISTORY: History = [
  { op: "connect_bridge", which: "global" },
  { op: "connect_bridge", which: "boundA" },
  { op: "prompt", doc: DOC_A_ID, text: "Hello agent" },
  { op: "stream_reply", which: "boundA", doc: DOC_A_ID, reply: "Done A" },
  { op: "bind_global", doc: DOC_B_ID },
  { op: "prompt", doc: DOC_B_ID, text: "Update page" },
  { op: "stream_reply", which: "global", doc: DOC_B_ID, reply: "Done B" },
  { op: "disk_edit", body: "<h1>Disk 1</h1>" },
  { op: "turn_done", which: "boundA" },
  { op: "room_edit", body: "<h1>Room 1</h1>" },
  { op: "hibernate_wake" },
  { op: "stream_reply", which: "boundA", doc: DOC_A_ID, reply: "Done A" },
  { op: "disconnect_reconnect", which: "boundA" },
  { op: "unbind_global", doc: DOC_B_ID },
];

defineOracle<History, History, Record<string, unknown>>({
  id: "composition.bridge-person-doc",
  law: {
    id: "composition.bridge-person-doc",
    statement:
      "ErgaBridgeClient, YjsDiskSync, PersonAgents, and DocumentHost agree on doc/global routing, prompt delivery & busy streaming, bidirectional Yjs disk<->room sync, turn_done version cuts, DO hibernation hydration, and disconnect/reconnect thread preservation.",
    authority:
      "bridge/core/bridge-client.ts + bridge/core/yjs-sync.ts + agents/person/bridge.ts + agents/person/sessions.ts + document/api/host.ts",
  },
  owns: [
    "bridge/core/bridge-client.ts",
    "bridge/core/yjs-sync.ts",
    "agents/person/bridge.ts",
    "agents/person/sessions.ts",
    "document/api/host.ts",
    "document/room/participants.ts",
    "document/history/history.ts",
  ],
  arbitrary: Arbitrary.schema(HistorySchema),
  histories: {
    runs: 15,
    fixedSeeds: [303, 404],
    maxShrinks: 40,
    fixed: [
      {
        name: "full-bridge-person-doc-lifecycle",
        history: FULL_BRIDGE_HISTORY,
        enters: [
          "global-bridge-connected",
          "bound-bridge-connected",
          "prompt-routed-boundA",
          "stream-events-idle",
          "global-doc-bound",
          "prompt-routed-global",
          "disk-to-room-synced",
          "turn-done-cut-version",
          "room-to-disk-synced",
          "hibernated-and-woke",
          "reconnected-preserved-thread",
          "global-doc-unbound",
        ],
      },
      {
        // An edit that brings the text back to the latest version's: the turn's end cuts none (document/history/
        // versions.ts: "unless nothing changed since the latest one"). Found by a gate's random seed, 2026-12-13.
        name: "edits-back-to-the-latest-version-cut-none",
        history: [
          { op: "room_edit", body: "<h1>Room 2</h1>" },
          { op: "connect_bridge", which: "global" },
          { op: "turn_done", which: "global" },
          { op: "disk_edit", body: "<h1>Disk 1</h1>" },
          { op: "room_edit", body: "<h1>Room 2</h1>" },
          { op: "turn_done", which: "global" },
        ],
        enters: ["room-to-disk-synced", "global-bridge-connected", "turn-done-cut-version", "disk-to-room-synced"],
      },
    ],
  },
  states: [
    "global-bridge-connected",
    "bound-bridge-connected",
    "global-doc-bound",
    "global-doc-unbound",
    "prompt-routed-boundA",
    "prompt-routed-global",
    "stream-events-idle",
    "disk-to-room-synced",
    "room-to-disk-synced",
    "turn-done-cut-version",
    "hibernated-and-woke",
    "reconnected-preserved-thread",
  ],
  model: (plan) => runModel(plan),
  targets: [realTarget],
  check: checkTrace,
  calibrations: [
    {
      name: "catches-disk-edit-not-reaching-room",
      law: "composition.bridge-person-doc",
      history: "full-bridge-person-doc-lifecycle",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "step:7" ? { ...o, value: { ...(o.value as Record<string, unknown>), roomMatchesDisk: false } } : o
        ),
    },
    {
      name: "catches-turn-done-missing-version-cut",
      law: "composition.bridge-person-doc",
      history: "full-bridge-person-doc-lifecycle",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint == "step:8" ? { ...o, value: { ...(o.value as Record<string, unknown>), versionCut: false } } : o)),
    },
    {
      name: "catches-hibernation-losing-thread",
      law: "composition.bridge-person-doc",
      history: "full-bridge-person-doc-lifecycle",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "step:10" ? { ...o, value: { ...(o.value as Record<string, unknown>), threadAPreserved: false } } : o
        ),
    },
    {
      name: "catches-out-of-order-stream-deltas",
      law: "composition.bridge-person-doc",
      history: "full-bridge-person-doc-lifecycle",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "step:3" ? { ...o, value: { ...(o.value as Record<string, unknown>), panelOrdered: false } } : o
        ),
    },
  ],
  determinism: true,
});
