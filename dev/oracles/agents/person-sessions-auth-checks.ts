// Targeted checks for PersonAgents bridge protocol (onlyDoc, update offer, event/log/turn_done), rooms, problems, eviction, and auth gating.
import { ChatTables } from "../../../agents/chat-store.ts";
import { localScopeOf } from "../../../agents/person/bridge.ts";
import { PersonAgents } from "../../../agents/person/sessions.ts";
import { TestAgents } from "../../../tests/helpers/person-agents.ts";
import type { BridgeSocketEntry, PanelSocketEntry } from "../../../agents/person/sockets.ts";
import type { FromBridge } from "../../../contracts/bridge/protocol.ts";
import { PING, PONG } from "../../../contracts/room/socket.ts";
import { assetManifest, useAssets } from "../../../server/pages/index.ts";
import type { AssetManifest } from "../../../shared/assets.ts";
import { objectSql } from "../../../tests/helpers/memory-sql.ts";
import type { FixedHistory } from "../index.ts";
import { check, makeBridgePlatform } from "./person-sessions-bridge-checks.ts";

export type AuthSessionsCase = "bridge-protocol-onlydoc-update-event-log-turndone" | "rooms-problems-evict-and-bridge-auth-gate";

export const PERSON_SESSIONS_AUTH_CASES: readonly FixedHistory<AuthSessionsCase>[] = [
  { name: "bridge-protocol-onlydoc-update-event-log-turndone", history: "bridge-protocol-onlydoc-update-event-log-turndone" },
  { name: "rooms-problems-evict-and-bridge-auth-gate", history: "rooms-problems-evict-and-bridge-auth-gate" },
];

export async function runAuthSessionsCase(kind: AuthSessionsCase): Promise<boolean> {
  const sendFrame = (pa: PersonAgents, entry: BridgeSocketEntry, raw: string, label: string): Promise<void> => {
    const p = pa.bridgeMessage(entry, raw);
    check(p instanceof Promise, `${label} returns Promise`);
    return p;
  };
  if (kind === "bridge-protocol-onlydoc-update-event-log-turndone") {
    const sql = objectSql();
    const chats = new ChatTables(sql);
    let assetsFetchCount = 0;
    const openAsCalls: Array<{ who: Record<string, unknown>; kind: string; id: string }> = [];
    let openAsMode: "editor" | "viewer" | "null" | "throw" = "editor";
    let turnDoneCount = 0;
    let turnDoneDone = 0;

    const platform = makeBridgePlatform({
      assetsFn: async () => {
        assetsFetchCount++;
        const manifest: AssetManifest = {
          files: {},
          deps: {},
          frame: [],
          integrity: {},
          fonts: { preload: "", css: "" },
          shell: { style: "", body: "" },
          bridge: { file: "bridge.js", version: "2.0.0", sha256: "sha-200", size: 100 },
        };
        return new Response(JSON.stringify(manifest), { status: 200, headers: { "content-type": "application/json" } });
      },
      openAsFn: async (who, k, id) => {
        openAsCalls.push({ who, kind: k, id });
        if (openAsMode === "throw") throw new Error("db-down");
        if (openAsMode === "null") return null;
        return { doc: { id, owner: "ada", slug: "notes" }, role: openAsMode };
      },
      onTurnDone: async () => {
        turnDoneCount++;
        await Promise.resolve();
        turnDoneDone++;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    const panelEvs: Record<string, unknown>[] = [];
    const pa = new PersonAgents({
      sql,
      platform,
      sockets: {
        panels: () => [
          {
            kind: "panel",
            login: "ada",
            doc: "doc1",
            scope: "thread:doc1:ada",
            origin: "https://erga.example",
            send: (t) => panelEvs.push(JSON.parse(t)),
          },
        ],
        bridges: () => [],
      },
    });

    const pPong = pa.bridgeMessage(
      {
        sockId: "sp0",
        info: { login: "ada", grantId: "g1", label: "P", onlyDoc: null, origin: "" },
        send: () => {
          throw new Error("broken");
        },
        close: () => {},
      },
      PING
    );
    check(pPong instanceof Promise, "PING returns Promise");
    await pPong;
    check(
      pa.bridgeMessage(
        { sockId: "sp0", info: { login: "ada", grantId: "g1", label: "P", onlyDoc: null, origin: "" }, send: () => {}, close: () => {} },
        PONG
      ) instanceof Promise,
      "PONG returns Promise"
    );
    check(
      pa.bridgeMessage(
        { sockId: "sp0", info: { login: "ada", grantId: "g1", label: "P", onlyDoc: null, origin: "" }, send: () => {}, close: () => {} },
        "{bad"
      ) instanceof Promise,
      "bad json returns Promise"
    );

    let pingThrow = false;
    let pingClosed = 0;
    const sPing: BridgeSocketEntry = {
      sockId: "s-ping",
      info: { login: "ada", grantId: "g1", label: "P", onlyDoc: null, origin: "https://erga.example" },
      send: () => {
        if (pingThrow) throw new Error("pong-fail");
      },
      close: () => pingClosed++,
    };
    await sendFrame(
      pa,
      sPing,
      JSON.stringify({ type: "hello", id: "bp", agent: "claude", label: "P", doc: "doc1" } satisfies FromBridge),
      "hello sPing"
    );
    pingThrow = true;
    await sendFrame(pa, sPing, PING, "PING throw on bound");
    check(pingClosed === 1, "PING send failure disconnects bound bridge");

    // Pre-hello frame returns Promise and is ignored (kills L1032 return-nullish & branch-false)
    await sendFrame(
      pa,
      { sockId: "s-pre", info: { login: "ada", grantId: "g1", label: "Pre", onlyDoc: null, origin: "" }, send: () => {}, close: () => {} },
      JSON.stringify({ type: "bind", doc: "doc1" } satisfies FromBridge),
      "pre-hello bind"
    );
    check(sql.exec("SELECT sock_id FROM bridge_sessions WHERE sock_id = ?", "s-pre").length === 0, "pre-hello bind ignored");

    // info.origin persisted into this.origins on handleBridgeFrame (kills L949 branch-false)
    await sendFrame(
      pa,
      {
        sockId: "s-fo1",
        info: { login: "origu", grantId: "g1", label: "O1", onlyDoc: null, origin: "https://from-frame.example" },
        send: () => {},
        close: () => {},
      },
      JSON.stringify({ type: "hello", id: "bfo1", agent: "claude", label: "O1", doc: "doc1" } satisfies FromBridge),
      "hello origin seed"
    );
    await sendFrame(
      pa,
      { sockId: "s-fo2", info: { login: "origu", grantId: "g1", label: "O2", onlyDoc: null, origin: "" }, send: () => {}, close: () => {} },
      JSON.stringify({ type: "hello", id: "bfo2", agent: "claude", label: "O2", doc: "doc2" } satisfies FromBridge),
      "hello origin reuse"
    );
    check(
      sql.exec<{ origin: string }>("SELECT origin FROM bridge_sessions WHERE sock_id = ?", "s-fo2")[0]?.origin ===
        "https://from-frame.example",
      "handleBridgeFrame saved info.origin"
    );

    // hello with omitted optionals persists defaults ("dev", null, no attached), and explicit version "1.2.3" persists "1.2.3"
    const sDef: BridgeSocketEntry = {
      sockId: "s-def",
      info: { login: "ada", grantId: "g1", label: "Def", onlyDoc: null, origin: "https://erga.example" },
      send: () => {},
      close: () => {},
    };
    await sendFrame(
      pa,
      sDef,
      JSON.stringify({ type: "hello", id: "b-def", agent: "claude", label: "Def", doc: "doc8" } satisfies FromBridge),
      "hello defaults"
    );
    const parsedDef = JSON.parse(sql.exec<{ bridge: string }>("SELECT bridge FROM bridge_sessions WHERE sock_id = ?", "s-def")[0]!.bridge);
    check(
      parsedDef.version === "dev" && parsedDef.sessionId === null && parsedDef.cwd === null && parsedDef.attached === undefined,
      "hello defaults persisted"
    );
    const sVer: BridgeSocketEntry = {
      sockId: "s-ver",
      info: { login: "ada", grantId: "g1", label: "Ver", onlyDoc: null, origin: "https://erga.example" },
      send: () => {},
      close: () => {},
    };
    await sendFrame(
      pa,
      sVer,
      JSON.stringify({
        type: "hello",
        id: "b-ver",
        agent: "claude",
        label: "Ver",
        doc: "doc7",
        version: "1.2.3",
        threadId: "t-v1",
      } satisfies FromBridge),
      "hello explicit version"
    );
    const parsedVer = JSON.parse(sql.exec<{ bridge: string }>("SELECT bridge FROM bridge_sessions WHERE sock_id = ?", "s-ver")[0]!.bridge);
    check(parsedVer.version === "1.2.3", "hello explicit version persisted");
    await pa.bridgeClosed("s-ver");
    // Reconnect preserves threadId "t-v1" (kills L1003 msg.reconnect ternary-else -> {})
    await sendFrame(
      pa,
      sVer,
      JSON.stringify({ type: "hello", id: "b-ver", agent: "claude", label: "Ver", doc: "doc7", reconnect: true } satisfies FromBridge),
      "hello reconnect preserves threadId"
    );
    const parsedReconn = JSON.parse(
      sql.exec<{ bridge: string }>("SELECT bridge FROM bridge_sessions WHERE sock_id = ?", "s-ver")[0]!.bridge
    );
    check(parsedReconn.docThreads.doc7 === "t-v1", "hello reconnect preserved doc7 threadId");

    // Dismissed bridge reconnect returns Promise (kills L981 return-nullish)
    await pa.disconnectAgent("ada", "doc7", "local:b-ver");
    await sendFrame(
      pa,
      sVer,
      JSON.stringify({ type: "hello", id: "b-ver", agent: "claude", label: "Ver", doc: "doc7", reconnect: true } satisfies FromBridge),
      "dismissed reconnect"
    );

    const sOnly: BridgeSocketEntry = {
      sockId: "s-only",
      info: { login: "ada", grantId: "g1", label: "Only", onlyDoc: "doc1", origin: "https://erga.example" },
      send: () => {},
      close: () => {},
    };
    await sendFrame(
      pa,
      sOnly,
      JSON.stringify({ type: "hello", id: "b-only", agent: "claude", label: "Only", doc: "doc2" } satisfies FromBridge),
      "onlyDoc wrong doc hello"
    );
    check(
      sql.exec("SELECT sock_id FROM bridge_sessions WHERE sock_id = ?", "s-only").length === 0,
      "onlyDoc wrong doc never registers socket"
    );
    // Explicit matching doc:"doc1" succeeds (kills L972 doc != info.onlyDoc -> ==)
    await sendFrame(
      pa,
      sOnly,
      JSON.stringify({ type: "hello", id: "b-only", agent: "claude", label: "Only", doc: "doc1" } satisfies FromBridge),
      "onlyDoc explicit matching doc hello"
    );
    check(sql.exec("SELECT sock_id FROM bridge_sessions WHERE sock_id = ?", "s-only").length === 1, "onlyDoc matching doc connects");
    await pa.bridgeClosed("s-only");
    // Omitted doc defaults to info.onlyDoc ("doc1")
    await sendFrame(
      pa,
      sOnly,
      JSON.stringify({
        type: "hello",
        id: "b-only",
        agent: "claude",
        label: "Only",
        version: "dev",
        sessionId: "sess-1",
        threadId: "thr-1",
        cwd: "/tmp/p",
        attached: true,
      } satisfies FromBridge),
      "onlyDoc omitted doc hello"
    );
    const rowOnly = sql.exec<{ bridge: string }>("SELECT bridge FROM bridge_sessions WHERE sock_id = ?", "s-only")[0];
    const parsedOnly = JSON.parse(rowOnly!.bridge);
    check(
      parsedOnly.docs.includes("doc1") &&
        !parsedOnly.global &&
        parsedOnly.version === "dev" &&
        parsedOnly.sessionId === "sess-1" &&
        parsedOnly.threadId === "thr-1" &&
        parsedOnly.cwd === "/tmp/p" &&
        parsedOnly.attached === true,
      "hello persists all fields and defaults doc to onlyDoc"
    );
    await sendFrame(pa, sOnly, JSON.stringify({ type: "bind", doc: "doc2" } satisfies FromBridge), "onlyDoc wrong bind");
    await sendFrame(
      pa,
      sOnly,
      JSON.stringify({ type: "event", doc: "doc2", ev: { t: "text", delta: "nope" } } satisfies FromBridge),
      "onlyDoc wrong event"
    );
    await sendFrame(
      pa,
      sOnly,
      JSON.stringify({
        type: "log",
        doc: "doc2",
        log: { items: [{ kind: "assistant", text: "nope" }], busy: false, undoable: 0 },
      } satisfies FromBridge),
      "onlyDoc wrong log"
    );
    await sendFrame(pa, sOnly, JSON.stringify({ type: "turn_done", doc: "doc2" } satisfies FromBridge), "onlyDoc wrong turn_done");
    check(openAsCalls.length === 0, "onlyDoc rejected turn_done for doc2");
    check(chats.load(localScopeOf("ada", "doc2", "b-only", "thr-1")) === null, "onlyDoc rejected event/log for doc2");

    await sendFrame(pa, sOnly, JSON.stringify({ type: "turn_done", doc: null } satisfies FromBridge), "turn_done null doc");
    check(openAsCalls.length === 0, "turn_done with null doc ignored");
    openAsMode = "null";
    await sendFrame(pa, sOnly, JSON.stringify({ type: "turn_done", doc: "doc1" } satisfies FromBridge), "turn_done null openAs");
    openAsMode = "viewer";
    await sendFrame(pa, sOnly, JSON.stringify({ type: "turn_done", doc: "doc1" } satisfies FromBridge), "turn_done viewer");
    openAsMode = "throw";
    await sendFrame(pa, sOnly, JSON.stringify({ type: "turn_done", doc: "doc1" } satisfies FromBridge), "turn_done throw");
    check(turnDoneCount === 0, "turn_done skipped for null/viewer/throw");
    openAsMode = "editor";
    turnDoneDone = 0;
    await sendFrame(pa, sOnly, JSON.stringify({ type: "turn_done", doc: "doc1" } satisfies FromBridge), "turn_done editor");
    check(turnDoneCount === 1 && turnDoneDone === 1, "turn_done ran and awaited completion for editor");
    check(openAsCalls.at(-1)?.kind === "d" && openAsCalls.at(-1)?.who.onlyDoc === "doc1", "turn_done passed kind='d' and who.onlyDoc");

    await sendFrame(
      pa,
      sOnly,
      JSON.stringify({ type: "bind", doc: "doc1", attached: false, reconnect: true } satisfies FromBridge),
      "bind attached false"
    );
    const parsedAfterBindFalse = JSON.parse(
      sql.exec<{ bridge: string }>("SELECT bridge FROM bridge_sessions WHERE sock_id = ?", "s-only")[0]!.bridge
    );
    check(parsedAfterBindFalse.attached === undefined, "bind attached:false cleared attached");
    await sendFrame(
      pa,
      sOnly,
      JSON.stringify({ type: "bind", doc: "doc1", attached: true, reconnect: true } satisfies FromBridge),
      "bind attached true"
    );
    const parsedAfterBindTrue = JSON.parse(
      sql.exec<{ bridge: string }>("SELECT bridge FROM bridge_sessions WHERE sock_id = ?", "s-only")[0]!.bridge
    );
    check(parsedAfterBindTrue.attached === true, "bind attached:true persisted");

    let sBgClosed = 0;
    const sBg: BridgeSocketEntry = {
      sockId: "s-bg",
      info: { login: "ada", grantId: "g1", label: "BG", onlyDoc: null, origin: "https://erga.example" },
      send: () => {},
      close: () => sBgClosed++,
    };
    await sendFrame(
      pa,
      sBg,
      JSON.stringify({ type: "hello", id: "b-bg", agent: "claude", label: "BG", doc: "doc1", threadId: "t-bg" } satisfies FromBridge),
      "hello b-bg"
    );
    // Re-hello with SAME id on same socket must NOT disconnect/close sBg (kills L984 branch-true & logic-swap)
    await sendFrame(
      pa,
      sBg,
      JSON.stringify({ type: "hello", id: "b-bg", agent: "claude", label: "BG", doc: "doc1", threadId: "t-bg" } satisfies FromBridge),
      "re-hello same id"
    );
    check(sBgClosed === 0, "re-hello with same id does not close socket");
    await pa.agentControl("ada", "doc1", "model", "local:b-only");
    panelEvs.length = 0;

    await sendFrame(
      pa,
      sOnly,
      JSON.stringify({ type: "event", doc: "doc1", ev: { t: "text", delta: "hi" } } satisfies FromBridge),
      "event text 1"
    );
    await sendFrame(
      pa,
      sOnly,
      JSON.stringify({ type: "event", doc: "doc1", ev: { t: "text", delta: " there" } } satisfies FromBridge),
      "event text 2"
    );
    const scopeOnly = localScopeOf("ada", "doc1", "b-only", "thr-1");
    const savedMerge = chats.load(scopeOnly);
    check(
      savedMerge?.log.length === 1 && savedMerge.log[0]!.kind === "assistant" && savedMerge.log[0]!.text === "hi there",
      "touched===0 merged text saved to SQLite"
    );
    check(panelEvs.filter((m) => m.type === "agent").length === 2, "active bridge events emitted to panel");
    await sendFrame(
      pa,
      sOnly,
      JSON.stringify({ type: "event", doc: "doc1", ev: { t: "busy", busy: false } } satisfies FromBridge),
      "event busy false"
    );
    check(chats.load(scopeOnly)?.log.length === 1, "touched===-1 keeps existing log items");
    await sendFrame(pa, sOnly, JSON.stringify({ type: "event", doc: "doc1", ev: { t: "reset" } } satisfies FromBridge), "event reset");
    check(chats.load(scopeOnly)?.log.length === 0, "reset event clears SQLite log from 0");

    await sendFrame(
      pa,
      sOnly,
      JSON.stringify({
        type: "log",
        doc: "doc1",
        log: { items: [{ kind: "user", text: "snap" }], busy: true, undoable: 1 },
      } satisfies FromBridge),
      "log active"
    );
    check(
      panelEvs.some((m) => m.type === "log" && (m.log as { undoable?: number })?.undoable === 1),
      "active bridge log frame emitted"
    );
    check(chats.load(scopeOnly)?.log.length === 1, "active bridge log frame persisted");

    const panelCountBeforeBg = panelEvs.length;
    await sendFrame(
      pa,
      sBg,
      JSON.stringify({ type: "event", doc: "doc1", ev: { t: "busy", busy: true } } satisfies FromBridge),
      "event bg"
    );
    await sendFrame(
      pa,
      sBg,
      JSON.stringify({
        type: "log",
        doc: "doc1",
        log: { items: [{ kind: "assistant", text: "bg-only" }], busy: true, undoable: 0 },
      } satisfies FromBridge),
      "log bg"
    );
    check(panelEvs.length === panelCountBeforeBg, "inactive bridge event/log NOT emitted to panel");
    check(chats.load(localScopeOf("ada", "doc1", "b-bg", "t-bg"))?.log.length === 1, "inactive bridge log still persisted");

    await sendFrame(pa, sBg, JSON.stringify({ type: "unbind", doc: "doc9" } satisfies FromBridge), "unbind unbound doc");
    await sendFrame(pa, sBg, JSON.stringify({ type: "unbind", doc: "doc1" } satisfies FromBridge), "unbind doc1");
    check(chats.load(localScopeOf("ada", "doc1", "b-bg", "t-bg"))?.state.meta.busy === undefined, "unbind cleared b-bg busy");
    check(chats.load(scopeOnly)?.state.meta.busy === "1", "unbind did not clear other bridge b-only busy");

    await pa.bridgeMessage(
      sBg,
      JSON.stringify({ type: "hello", id: "b-bg2", agent: "claude", label: "BG2", doc: "doc3" } satisfies FromBridge)
    );
    check(
      sql.exec("SELECT bridge_id FROM bridge_sessions WHERE bridge_id = ?", "b-bg").length === 0,
      "re-hello with new id disconnected old id"
    );

    const prevManifest = assetManifest();
    try {
      useAssets(null);
      assetsFetchCount = 0;
      const updSent: Record<string, unknown>[] = [];
      const mkUpd = (sid: string): BridgeSocketEntry => ({
        sockId: sid,
        info: { login: "upd", grantId: "g1", label: "U", onlyDoc: null, origin: "https://erga.example" },
        send: (t) => updSent.push(JSON.parse(t)),
        close: () => {},
      });
      await pa.bridgeMessage(mkUpd("u0"), JSON.stringify({ type: "hello", id: "u0", agent: "claude", label: "U" } satisfies FromBridge));
      await pa.bridgeMessage(
        mkUpd("u1"),
        JSON.stringify({ type: "hello", id: "u1", agent: "claude", label: "U", version: "dev" } satisfies FromBridge)
      );
      check(assetsFetchCount === 0 && updSent.length === 0, "dev/omitted version skips update check");
      await pa.bridgeMessage(
        mkUpd("u2"),
        JSON.stringify({ type: "hello", id: "u2", agent: "claude", label: "U", version: "1.0.0" } satisfies FromBridge)
      );
      check(
        assetsFetchCount === 1 &&
          updSent.length === 1 &&
          updSent[0]!.type === "update" &&
          updSent[0]!.version === "2.0.0" &&
          updSent[0]!.sha256 === "sha-200",
        "older version loads manifest and sends update"
      );
      await pa.bridgeMessage(
        mkUpd("u3"),
        JSON.stringify({ type: "hello", id: "u3", agent: "claude", label: "U", version: "1.1.0" } satisfies FromBridge)
      );
      check(assetsFetchCount === 1 && updSent.length === 2, "cached manifest reused");
      await pa.bridgeMessage(
        mkUpd("u4"),
        JSON.stringify({ type: "hello", id: "u4", agent: "claude", label: "U", version: "2.0.0" } satisfies FromBridge)
      );
      check(updSent.length === 2, "matching version sends no update");
    } finally {
      useAssets(prevManifest);
    }
    return true;
  }

  // rooms-problems-evict-and-bridge-auth-gate
  const sql = objectSql();
  let grantOk: boolean | "throw" = true;
  let userOk: boolean | "throw" = true;
  let grantCalls = 0;
  let deferGrant: (() => void) | null = null;
  let holdNextGrant = false;

  const closedSocks = new Set<string>();
  const closedLog: Array<{ id: string; code?: number; reason?: string }> = [];
  const bridgeSent: Record<string, Record<string, unknown>[]> = {};
  const mkBridge = (sockId: string, login: string, grantId: string, opts: { throwClose?: boolean } = {}): BridgeSocketEntry => {
    bridgeSent[sockId] = [];
    return {
      sockId,
      info: { login, grantId, label: sockId, onlyDoc: null, origin: "https://erga.example" },
      send: (t) => bridgeSent[sockId]!.push(JSON.parse(t)),
      close: (code, reason) => {
        closedSocks.add(sockId);
        closedLog.push({ id: sockId, code, reason });
        if (opts.throwClose) throw new Error("already-closed");
      },
    };
  };

  const bAdaG1 = mkBridge("live-1", "ada", "g1");
  const bAdaG2 = mkBridge("live-2", "ada", "g2");
  const bBobG1 = mkBridge("bob-1", "bob", "g1");
  const bHibAdaG1 = mkBridge("hib-1", "ada", "g1", { throwClose: true });
  const bHibBobG1 = mkBridge("bob-hib", "bob", "g1");
  const panelAda: PanelSocketEntry = {
    kind: "panel",
    login: "ada",
    doc: "doc1",
    scope: "thread:doc1:ada",
    origin: "https://erga.example",
    send: () => {},
    close: (code, reason) => closedLog.push({ id: "panel-ada", code, reason }),
  };
  const panelAdaThrow: PanelSocketEntry = {
    kind: "panel",
    login: "ada",
    doc: "doc2",
    scope: "thread:doc2:ada",
    origin: "https://erga.example",
    send: () => {},
    close: () => {
      throw new Error("panel-closed");
    },
  };
  const panelBob: PanelSocketEntry = {
    kind: "panel",
    login: "bob",
    doc: "doc1",
    scope: "thread:doc1:bob",
    origin: "https://erga.example",
    send: () => {},
    close: (code, reason) => closedLog.push({ id: "panel-bob", code, reason }),
  };

  const platform = makeBridgePlatform({
    grantsLive: async () => {
      grantCalls++;
      if (holdNextGrant) {
        holdNextGrant = false;
        await new Promise<void>((r) => {
          deferGrant = r;
        });
      }
      if (grantOk === "throw") throw new Error("grants-down");
      return grantOk;
    },
    usersAllowed: async () => {
      if (userOk === "throw") throw new Error("users-down");
      return userOk;
    },
  });
  const pa = new PersonAgents({
    sql,
    platform,
    sockets: {
      panels: () => [panelAda, panelAdaThrow, panelBob],
      bridges: () => [bAdaG1, bAdaG2, bBobG1, bHibAdaG1, bHibBobG1].filter((b) => !closedSocks.has(b.sockId)),
    },
  });

  pa.trackRoom("ada", "doc1", "g1");
  pa.trackRoom("ada", "doc2", null);
  check(pa.openRooms("ada").length === 2 && pa.openRooms("ada", "g1").join(",") === "doc1", "trackRoom & openRooms");
  pa.untrackRoom("ada", "doc1", "g1");
  check(pa.openRooms("ada", "g1").length === 0 && pa.openRooms("ada").join(",") === "doc2", "untrackRoom");
  pa.clearRooms("ada", ["doc2"]);
  check(pa.openRooms("ada").length === 0, "clearRooms");

  await pa.bridgeMessage(
    bAdaG1,
    JSON.stringify({ type: "hello", id: "b1", agent: "claude", label: "B1", doc: "doc1" } satisfies FromBridge)
  );
  await pa.bridgeMessage(
    bAdaG2,
    JSON.stringify({ type: "hello", id: "b2", agent: "claude", label: "B2", doc: "doc2" } satisfies FromBridge)
  );
  await pa.bridgeMessage(
    bBobG1,
    JSON.stringify({ type: "hello", id: "b3", agent: "claude", label: "B3", doc: "doc1" } satisfies FromBridge)
  );

  const prob1 = {
    login: "ada",
    via: "token:g1",
    docId: "doc1",
    grant: "g1",
    path: "index.md",
    line: 3,
    message: "err1",
    source: "syntax" as const,
    savedAt: 100,
  };
  const prob2 = {
    login: "ada",
    via: "token:g1",
    docId: "doc9",
    grant: "g1",
    path: "a.md",
    line: 1,
    message: "err2",
    source: "syntax" as const,
    savedAt: 100,
  };
  check(pa.reportProblem("ADA", prob1).deliveredToBridge === true, "reportProblem delivered to live bridge");
  check(
    bridgeSent["live-1"]!.some((m) => m.type === "problem" && m.path === "index.md"),
    "bridge got problem frame"
  );
  check(pa.reportProblem("ADA", prob2).deliveredToBridge === false, "reportProblem queued when no matching bridge");
  check(pa.takeProblems("ada", "g1").length === 1, "takeProblems returns queued problem");
  pa.clearProblems("ADA", "doc1", ["index.md"], "g1");
  check(
    bridgeSent["live-1"]!.some((m) => m.type === "problems_clear"),
    "clearProblems notified bridge"
  );

  const origNow = Date.now;
  let fakeNow = origNow();
  Date.now = () => fakeNow;
  try {
    const gBefore = grantCalls;
    await pa.bridgeMessage(
      bAdaG2,
      JSON.stringify({ type: "hello", id: "b2", agent: "claude", label: "B2", doc: "doc2" } satisfies FromBridge)
    );
    const gAfterHello = grantCalls;
    check(gAfterHello === gBefore + 1, "hello always checks auth");
    await pa.bridgeMessage(bAdaG2, JSON.stringify({ type: "event", doc: "doc2", ev: { t: "text", delta: "cached" } } satisfies FromBridge));
    check(grantCalls === gAfterHello, "event within 3000ms uses fast path");
    fakeNow += 2999;
    await pa.bridgeMessage(
      bAdaG2,
      JSON.stringify({ type: "event", doc: "doc2", ev: { t: "text", delta: "still-cached" } } satisfies FromBridge)
    );
    check(grantCalls === gAfterHello, "event at +2999ms still cached");
    fakeNow += 1;
    await pa.bridgeMessage(
      bAdaG2,
      JSON.stringify({ type: "event", doc: "doc2", ev: { t: "text", delta: "recheck" } } satisfies FromBridge)
    );
    check(grantCalls === gAfterHello + 1, "event at +3000ms re-checks auth");
    await pa.bridgeMessage(bAdaG2, JSON.stringify({ type: "bind", doc: "doc2" } satisfies FromBridge));
    check(grantCalls === gAfterHello + 2, "bind always re-checks auth");

    closedLog.length = 0;
    const nEvictedGrant = await pa.evict("ADA", "g1");
    check(nEvictedGrant === 2, `grant evict closed 2 sockets, got ${nEvictedGrant}`);
    check(
      closedLog.some((c) => c.id === "live-1" && c.code === 4401 && c.reason === "revoked"),
      "live-1 evicted 4401"
    );
    check(
      closedLog.some((c) => c.id === "hib-1" && c.code === 4401 && c.reason === "revoked"),
      "hib-1 evicted 4401"
    );
    check(
      !closedLog.some((c) => c.id === "live-2" || c.id === "bob-1" || c.id === "panel-ada" || c.id === "panel-bob"),
      "other sockets/panels untouched"
    );

    const gBeforeTomb = grantCalls;
    await sendFrame(
      pa,
      bAdaG1,
      JSON.stringify({ type: "hello", id: "b1", agent: "claude", label: "B1", doc: "doc1" } satisfies FromBridge),
      "tombstone drop"
    );
    check(grantCalls === gBeforeTomb, "revoked tombstone drops frame without calling auth");
    // Tombstone also drops cached-type event without processing (kills L922 branch-false & return-nullish)
    const stB1Before = await pa.conversation("ada", "doc1");
    await sendFrame(
      pa,
      bAdaG1,
      JSON.stringify({ type: "event", doc: "doc1", ev: { t: "text", delta: "tomb-ev" } } satisfies FromBridge),
      "tombstone event"
    );
    check((await pa.conversation("ada", "doc1")).items.length === stB1Before.items.length, "tombstone drops event frame");

    // evict with sockets that the host does not list exercises bridgeSockets loop (L854-855) + SQL cleanup + at === 0 boundary (L844 at >= 0)
    const sqlMem = objectSql();
    let memAuthCalls = 0;
    const paMem = new TestAgents({
      sql: sqlMem,
      platform: makeBridgePlatform({ grantsLive: async () => (++memAuthCalls, true) }),
    });
    let memClosed1 = 0;
    let memClosed2 = 0;
    const m1: BridgeSocketEntry = {
      sockId: "m1",
      info: { login: "ada", grantId: "g1", label: "M1", onlyDoc: null, origin: "" },
      send: () => {},
      close: () => memClosed1++,
    };
    const m2: BridgeSocketEntry = {
      sockId: "m2",
      info: { login: "ada", grantId: "g2", label: "M2", onlyDoc: null, origin: "" },
      send: () => {},
      close: () => memClosed2++,
    };
    const savedNow = fakeNow;
    fakeNow = 0; // timestamp 0 tests clearLiveBridgeChecks `at >= 0` (kills >= -> >)
    await paMem.bridgeMessage(
      m1,
      JSON.stringify({ type: "hello", id: "bm1", agent: "claude", label: "M1", doc: "doc1" } satisfies FromBridge)
    );
    await paMem.bridgeMessage(
      m2,
      JSON.stringify({ type: "hello", id: "bm2", agent: "claude", label: "M2", doc: "doc2" } satisfies FromBridge)
    );
    const nMem = await paMem.evict("ada", "g1");
    check(nMem === 1 && memClosed1 === 1 && memClosed2 === 0, "in-memory evict uses bridgeSockets loop and filters by grant");
    check(sqlMem.exec("SELECT sock_id FROM bridge_sessions WHERE sock_id = ?", "m1").length === 0, "evict deleted m1 session");
    check(sqlMem.exec("SELECT sock_id FROM bridge_sessions WHERE sock_id = ?", "m2").length === 1, "evict kept m2 session");
    const memCallsBefore = memAuthCalls;
    await paMem.bridgeMessage(m2, JSON.stringify({ type: "event", doc: "doc2", ev: { t: "busy", busy: false } } satisfies FromBridge));
    check(memAuthCalls === memCallsBefore + 1, "evict cleared timestamp-0 cache entry (at >= 0)");
    fakeNow = savedNow;
    const gBeforeLive2 = grantCalls;
    await pa.bridgeMessage(
      bAdaG2,
      JSON.stringify({ type: "event", doc: "doc2", ev: { t: "text", delta: "after-evict" } } satisfies FromBridge)
    );
    check(grantCalls === gBeforeLive2 + 1, "evict cleared live auth cache for remaining bridges");

    closedLog.length = 0;
    const nEvictedAll = await pa.evict("ADA");
    check(nEvictedAll === 1, "full user evict closed remaining live-2");
    check(
      closedLog.some((c) => c.id === "live-2" && c.code === 4401 && c.reason === "revoked"),
      "live-2 closed 4401"
    );
    check(
      closedLog.some((c) => c.id === "panel-ada" && c.code === 4401 && c.reason === "revoked"),
      "panel-ada closed 4401"
    );
    check(!closedLog.some((c) => c.id === "bob-1" || c.id === "panel-bob"), "bob untouched");

    const bRace = mkBridge("race-1", "dana", "gr");
    holdNextGrant = true;
    const f1 = pa.bridgeMessage(
      bRace,
      JSON.stringify({ type: "hello", id: "br", agent: "claude", label: "R", doc: "doc1", threadId: "t-r1" } satisfies FromBridge)
    );
    const f2 = pa.bridgeMessage(bRace, JSON.stringify({ type: "event", doc: "doc1", ev: { t: "text", delta: "A" } } satisfies FromBridge));
    const f3 = pa.bridgeMessage(bRace, JSON.stringify({ type: "bind", doc: "doc1", reconnect: true } satisfies FromBridge));
    const fClose = pa.bridgeClosed("race-1");
    for (let i = 0; i < 20 && !deferGrant; i++) await Promise.resolve();
    check(deferGrant !== null, "bRace entered grantsLive under gate");
    const gAfterF1Enter = grantCalls;
    const rel1 = deferGrant!;
    deferGrant = null;
    // Hold f3's bind auth check too so we can enqueue a cached event behind f3 while gate is busy!
    holdNextGrant = true;
    rel1();
    for (let i = 0; i < 40 && !deferGrant; i++) await Promise.resolve();
    check(deferGrant !== null, "f3 bind entered grantsLive under gate");
    // f2 was cached (entered gateBridge L929 with fresh=false & now-at < 3000) so it did NOT increment grantCalls (only f3 incremented it)!
    check(grantCalls === gAfterF1Enter + 1, "queued cached event inside gateBridge skipped re-auth (kills L929 branch-true & now+at)");
    // Release f3 and wait for f1, f2, f3, fClose
    const rel3 = deferGrant!;
    deferGrant = null;
    rel3();
    await Promise.all([f1, f2, f3, fClose]);
    const stDana = await pa.agentState("dana", "doc1", "https://erga.example");
    check(
      stDana.enabled && "disconnected" in stDana && stDana.log.items.length === 1,
      "gateBridge preserved hello -> event -> bind -> close FIFO order"
    );

    // Sync fast-path verification: after gate finishes, bridgeGates deleted (kills L895 branch-false & L923 fast!=null / Date.now()+fast)
    const bFast = mkBridge("fast-1", "dana", "gr");
    await pa.bridgeMessage(
      bFast,
      JSON.stringify({ type: "hello", id: "bfast", agent: "claude", label: "F", doc: "doc2", threadId: "t-fast" } satisfies FromBridge)
    );
    const fastScope = localScopeOf("dana", "doc2", "bfast", "t-fast");
    const chatsAuth = new ChatTables(sql);
    const pFastEv = pa.bridgeMessage(
      bFast,
      JSON.stringify({ type: "event", doc: "doc2", ev: { t: "user", text: "sync-fast" } } satisfies FromBridge)
    );
    // Fast path executes handleBridgeFrame SYNCHRONOUSLY before awaiting!
    check(chatsAuth.load(fastScope)?.log.length === 1, "ungated cached event took synchronous fast path");
    await pFastEv;

    const bRace2 = mkBridge("race-2", "eve", "ge");
    const paRace = new PersonAgents({
      sql: objectSql(),
      platform,
      sockets: { panels: () => [], bridges: () => [bRace2] },
    });
    holdNextGrant = true;
    const r1 = paRace.bridgeMessage(
      bRace2,
      JSON.stringify({ type: "hello", id: "be", agent: "claude", label: "E", doc: "doc1" } satisfies FromBridge)
    );
    const r2 = paRace.bridgeMessage(
      bRace2,
      JSON.stringify({ type: "event", doc: "doc1", ev: { t: "text", delta: "must-drop" } } satisfies FromBridge)
    );
    for (let i = 0; i < 20 && !deferGrant; i++) await Promise.resolve();
    check(deferGrant !== null, "bRace2 entered grantsLive under gate");
    const rel2 = deferGrant!;
    deferGrant = null;
    const gBeforeEvictRace = grantCalls;
    await paRace.evict("eve", "ge");
    rel2();
    await Promise.all([r1, r2]);
    check(grantCalls === gBeforeEvictRace, "queued r2 saw tombstone at L927 without calling auth");
    const stEveRace = await paRace.agentState("eve", "doc1", "https://erga.example");
    check(!stEveRace.enabled || stEveRace.choice !== "local:be", "in-flight r1 dropped at L938 after evict");

    // Connect a healthy bridge for frank on grant "gf-keep" -> auth failure on "gf" MUST NOT evict "gf-keep"! (kills L935 grantId && undefined)
    const bKeepFrank = mkBridge("frank-keep", "frank", "gf-keep");
    await pa.bridgeMessage(
      bKeepFrank,
      JSON.stringify({ type: "hello", id: "bf-keep", agent: "claude", label: "FK", doc: "doc9" } satisfies FromBridge)
    );
    grantOk = false;
    const bFailG = mkBridge("fail-g", "frank", "gf");
    closedLog.length = 0;
    await pa.bridgeMessage(
      bFailG,
      JSON.stringify({ type: "hello", id: "bf", agent: "claude", label: "F", doc: "doc1" } satisfies FromBridge)
    );
    check(
      closedLog.some((c) => c.id === "fail-g" && c.code === 4401 && c.reason === "revoked"),
      "grants.live false closes 4401"
    );
    check(!closedLog.some((c) => c.id === "frank-keep"), "grant failure evicts only failing grantId, not frank-keep");
    grantOk = "throw";
    const bThrowG = mkBridge("throw-g", "frank", "gf2");
    await pa.bridgeMessage(
      bThrowG,
      JSON.stringify({ type: "hello", id: "bf2", agent: "claude", label: "F", doc: "doc1" } satisfies FromBridge)
    );
    check(
      closedLog.some((c) => c.id === "throw-g" && c.code === 4401),
      "grants.live throw closes 4401"
    );
    grantOk = true;
    userOk = false;
    const bFailU = mkBridge("fail-u", "frank", "gf3");
    await pa.bridgeMessage(
      bFailU,
      JSON.stringify({ type: "hello", id: "bf3", agent: "claude", label: "F", doc: "doc1" } satisfies FromBridge)
    );
    check(
      closedLog.some((c) => c.id === "fail-u" && c.code === 4401),
      "users.allowed false closes 4401"
    );
    userOk = "throw";
    const bThrowU = mkBridge("throw-u", "frank", "");
    const gBeforeEmptyGrant = grantCalls;
    await pa.bridgeMessage(
      bThrowU,
      JSON.stringify({ type: "hello", id: "bf4", agent: "claude", label: "F", doc: "doc1" } satisfies FromBridge)
    );
    check(
      grantCalls === gBeforeEmptyGrant && closedLog.some((c) => c.id === "throw-u" && c.code === 4401),
      "falsy grantId skips grants.live and fails on users.allowed throw"
    );
    userOk = true;

    let onlyGrantCalls = 0;
    const paOnlyG = new TestAgents({
      sql: objectSql(),
      platform: makeBridgePlatform({ grantsLive: async () => (++onlyGrantCalls, true) }),
    });
    await paOnlyG.bridgeMessage(mkBridge("og1", "ada", "g1"), PONG);
    check(onlyGrantCalls === 1, "only grants.live triggers auth");
    let onlyUserCalls = 0;
    const paOnlyU = new TestAgents({
      sql: objectSql(),
      platform: makeBridgePlatform({ usersAllowed: async () => (++onlyUserCalls, true) }),
    });
    await paOnlyU.bridgeMessage(mkBridge("ou1", "ada", "g1"), PONG);
    check(onlyUserCalls === 1, "only users.allowed triggers auth");

    let capAuthCalls = 0;
    let allowCap = true;
    const paCap = new TestAgents({
      sql: objectSql(),
      platform: makeBridgePlatform({ grantsLive: async () => (++capAuthCalls, allowCap) }),
    });
    allowCap = false;
    const revokedSock = mkBridge("tomb-0", "ada", "g0");
    await paCap.bridgeMessage(revokedSock, PONG); // size = 1
    allowCap = true;
    const liveSock1 = mkBridge("cap-1", "ada", "g1");
    await paCap.bridgeMessage(liveSock1, PONG); // size = 2
    for (let i = 2; i <= 1000; i++) {
      await paCap.bridgeMessage(mkBridge(`cap-${i}`, "ada", "g1"), PONG);
    }
    // Before cap-1000, size was 1000 (NOT > 1000), so liveSock1 MUST still be cached! (kills L939 > -> >= and if (true))
    const callsAt1000 = capAuthCalls;
    await paCap.bridgeMessage(
      liveSock1,
      JSON.stringify({ type: "event", doc: "doc1", ev: { t: "busy", busy: false } } satisfies FromBridge)
    );
    check(capAuthCalls === callsAt1000, "size === 1000 did NOT clear live cache (strict > 1000)");
    // Now size is 1001 > 1000 -> cap-1001 triggers clearLiveBridgeChecks()!
    await paCap.bridgeMessage(mkBridge("cap-1001", "ada", "g1"), PONG);
    const callsAfterCap = capAuthCalls;
    await paCap.bridgeMessage(revokedSock, PONG);
    check(capAuthCalls === callsAfterCap, "clearLiveBridgeChecks preserved -1 tombstone");
    await paCap.bridgeMessage(
      liveSock1,
      JSON.stringify({ type: "event", doc: "doc1", ev: { t: "busy", busy: false } } satisfies FromBridge)
    );
    check(capAuthCalls === callsAfterCap + 1, "size > 1000 cleared live cache entries");
  } finally {
    Date.now = origNow;
  }

  return true;
}
