// Unit tests for the chat-native Erga bridge:
// - Pure bridge registry state machine (agents/person/bridge.ts): per-session threadId isolation, reset, reconnect
// - PersonAgents chat-native streaming, permission answers, thread tagging, update push, and edit access on turn_done
// - Yjs room `via` attribution on agent WebSockets
// - YjsDiskSync bidirectional CRDT <-> filesystem sync & copyIntoManaged
// - ErgaDaemon end-to-end: connectAgent (fake ACP driver), openDocument, bindings.json restore, turn-safe update deferral, device-code auth

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, type watch } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import * as Y from "yjs";
import {
  activeBridge,
  bridgeStep,
  disconnectedBridge,
  EMPTY_BRIDGES,
  isLocalSelected,
  localScopeOf,
  panelOptions,
  selectedThreadKey,
  threadKeyFor,
} from "../../../agents/person/bridge.ts";
import { PersonAgents } from "../../../agents/person/sessions.ts";
import { cachedToken, saveToken } from "../../../bridge/core/auth.ts";
import { ErgaDaemon } from "../../../bridge/core/daemon.ts";
import { appendEvent, copyIntoManaged, eventLogPath } from "../../../bridge/core/daemon-io.ts";
import { LOCAL_BRIDGE_RULES } from "../../../shared/instructions.ts";
import { sha256Hex, writePinnedOrigin } from "../../../bridge/core/updater.ts";
import { YjsDiskSync } from "../../../bridge/core/yjs-sync.ts";
import { DriverEvents, type AgentDriver, type AgentHandle, type OpenSessionOptions } from "../../../bridge/drivers/stdio.ts";
import { DocSet, authors, roomInfo, putText, textAt } from "../../../document/model/content.ts";
import { Participants, type Tab, type TabSocket } from "../../../document/room/participants.ts";
import { Room } from "../../../document/room/room.ts";
import { FileStore, StateStore } from "../../../document/store/storage.ts";
import { useAssets } from "../../../server/pages/index.ts";
import { agentLabel, VIA } from "../../../shared/attribution.ts";
import { localChoice } from "../../../contracts/bridge/protocol.ts";
import { encodeStart } from "../../../contracts/room/socket.ts";
import { Decoder, Encoder, readSyncMessage, writeSyncStep1, writeUpdate } from "../../../contracts/room/yjs.ts";
import { fakePlatform } from "../../helpers/platform.ts";
import { objectSql as sqliteChat } from "../../helpers/memory-sql.ts";
import { until } from "../../helpers/until.ts";

class FakeAcpHandle extends DriverEvents implements AgentHandle {
  readonly models = [{ id: "m1", label: "Model 1" }];
  model: string | null = "m1";
  closed = false;
  prompts: string[] = [];
  answers: Array<{ id: string; approve: boolean; choice?: string }> = [];
  private closeFns = new Set<() => void>();
  private pendingFinish: (() => void) | null = null;

  constructor(
    readonly sessionId: string,
    readonly opts: OpenSessionOptions
  ) {
    super();
  }

  async prompt(input: { text: string }): Promise<void> {
    this.prompts.push(input.text);
    this.emit({ t: "busy", busy: true });
    if (input.text.includes("HOLD")) {
      await new Promise<void>((r) => {
        this.pendingFinish = r;
      });
    }
    this.emit({ t: "text", delta: `Reply: ${input.text}` });
    this.emit({ t: "busy", busy: false });
    this.emit({ t: "turn_done" });
  }

  releaseHeldTurn(): void {
    const fn = this.pendingFinish;
    this.pendingFinish = null;
    fn?.();
  }

  async answer(id: string, approve: boolean, choice?: string): Promise<boolean> {
    this.answers.push({ id, approve, choice });
    return true;
  }

  onClose(fn: () => void): () => void {
    this.closeFns.add(fn);
    return () => this.closeFns.delete(fn);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.releaseHeldTurn();
    for (const fn of [...this.closeFns]) fn();
  }
}

test("the event log is cut at its size: the log so far becomes bridge.log.1, and no third file is kept", () => {
  const home = mkdtempSync("/tmp/erga-event-log-");
  try {
    const sizes = () =>
      [eventLogPath(home), `${eventLogPath(home)}.1`].map((p) => (existsSync(p) ? readFileSync(p, "utf8").trim().split("\n").length : 0));
    for (let i = 0; i < 3; i++) appendEvent(home, { ev: "prompt", n: i }, 100);
    // (Each line is some 55 bytes: the third finds the log at its size.)
    expect(sizes()).toEqual([1, 2]);
    for (let i = 3; i < 6; i++) appendEvent(home, { ev: "prompt", n: i }, 100);
    expect(sizes()).toEqual([2, 2]);
    expect(JSON.parse(readFileSync(eventLogPath(home), "utf8").trim().split("\n").at(-1)!)).toMatchObject({ ev: "prompt", n: 5 });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 1. Bridge state machine & per-session thread isolation

// Was a flake of tests/e2e/agent/turn.e2e.ts (the pane's log was empty for a moment): a bridge that comes back says hello
// with no document, and binds its documents after. Between the two, each of its documents was on a new, empty thread.
test("a bridge that comes back with no document in its hello keeps each document's thread", () => {
  const hello = {
    id: "agy-local",
    agent: "antigravity",
    label: "Antigravity",
    version: "v",
    grantId: "g1",
    onlyDoc: null,
    sessionId: null,
    cwd: null,
  };
  let st = bridgeStep(EMPTY_BRIDGES, { on: "connect", fallbackThreadId: "conn-1", bridge: { ...hello, connectedAt: 1 } }).state;
  st = bridgeStep(st, { on: "bind", id: "agy-local", doc: "doc1", sessionId: "conv-1", fallbackThreadId: "fb-1" }).state;
  st = bridgeStep(st, { on: "disconnect", id: "agy-local", now: 2 }).state;
  expect(selectedThreadKey(st, "doc1")).toBe("local:agy-local:conv-1");
  st = bridgeStep(st, { on: "connect", fallbackThreadId: "conn-2", reconnect: true, bridge: { ...hello, connectedAt: 3 } }).state;
  expect(disconnectedBridge(st, "doc1")).toBeNull();
  expect(threadKeyFor(activeBridge(st, "doc1"), "doc1")).toBe("local:agy-local:conv-1");
  // Its bind names the same session: the same thread.
  st = bridgeStep(st, { on: "bind", id: "agy-local", doc: "doc1", sessionId: "conv-1", fallbackThreadId: "fb-2", reconnect: true }).state;
  expect(threadKeyFor(activeBridge(st, "doc1"), "doc1")).toBe("local:agy-local:conv-1");
});

test("bridgeStep isolates per-session and per-doc threads, handles embedded fallback, and preserves threadId on reconnect", () => {
  const embedded = [{ id: "sonnet", label: "Claude Sonnet", key: "server" as const }];
  let st = EMPTY_BRIDGES;
  expect(activeBridge(st, "doc1")).toBeNull();
  expect(panelOptions(st, "doc1", embedded)).toEqual([{ id: "sonnet", label: "Claude Sonnet", key: "server", group: "embedded" }]);

  const c1 = bridgeStep(st, {
    on: "connect",
    fallbackThreadId: "conn-1",
    bridge: {
      id: "agy-local",
      agent: "antigravity",
      label: "Antigravity",
      version: "abc123",
      grantId: "g1",
      onlyDoc: null,
      sessionId: null,
      cwd: null,
      connectedAt: 100,
    },
  });
  st = c1.state;
  expect(c1.notify).toEqual(["*"]);
  expect(activeBridge(st, "doc1")?.id).toBe("agy-local");
  expect(panelOptions(st, "doc1", embedded)).toEqual([
    { id: "local:agy-local", label: "Antigravity", group: "local", agent: "antigravity" },
    { id: "sonnet", label: "Claude Sonnet", key: "server", group: "embedded" },
  ]);

  st = bridgeStep(st, { on: "select", doc: "doc1", choice: "sonnet" }).state;
  expect(activeBridge(st, "doc1")).toBeNull();
  expect(activeBridge(st, "doc2")?.id).toBe("agy-local");

  st = bridgeStep(st, { on: "bind", id: "agy-local", doc: "doc1", sessionId: "conv-1", fallbackThreadId: "fb-1" }).state;
  st = bridgeStep(st, { on: "bind", id: "agy-local", doc: "doc2", sessionId: "conv-2", fallbackThreadId: "fb-2" }).state;
  expect(threadKeyFor(activeBridge(st, "doc1"), "doc1")).toBe("local:agy-local:conv-1");
  expect(threadKeyFor(activeBridge(st, "doc2"), "doc2")).toBe("local:agy-local:conv-2");

  // Reconnect with same session keeps doc1's thread.
  st = bridgeStep(st, { on: "bind", id: "agy-local", doc: "doc1", sessionId: "conv-1", fallbackThreadId: "fb-3", reconnect: true }).state;
  expect(threadKeyFor(activeBridge(st, "doc1"), "doc1")).toBe("local:agy-local:conv-1");

  // New local session binding doc1 gets a fresh thread without affecting doc2.
  st = bridgeStep(st, { on: "bind", id: "agy-local", doc: "doc1", sessionId: "conv-3", fallbackThreadId: "fb-4" }).state;
  expect(threadKeyFor(activeBridge(st, "doc1"), "doc1")).toBe("local:agy-local:conv-3");
  expect(threadKeyFor(activeBridge(st, "doc2"), "doc2")).toBe("local:agy-local:conv-2");

  // Reset rotates only doc1's thread.
  st = bridgeStep(st, { on: "reset", id: "agy-local", doc: "doc1", nextThreadId: "reset-1" }).state;
  expect(threadKeyFor(activeBridge(st, "doc1"), "doc1")).toBe("local:agy-local:reset-1");
  expect(threadKeyFor(activeBridge(st, "doc2"), "doc2")).toBe("local:agy-local:conv-2");

  // Disconnect keeps doc1 and doc2 pinned on the disconnected local agent (never auto-switching).
  st = bridgeStep(st, { on: "disconnect", id: "agy-local", now: 500 }).state;
  expect(activeBridge(st, "doc1")).toBeNull();
  expect(disconnectedBridge(st, "doc1")).toEqual({
    id: "agy-local",
    agent: "antigravity",
    label: "Antigravity",
    threadId: "reset-1",
    disconnectedAt: 500,
  });
  expect(isLocalSelected(st, "doc1")).toBe(true);
  expect(selectedThreadKey(st, "doc1")).toBe("local:agy-local:reset-1");
  expect(panelOptions(st, "doc1", embedded)).toEqual([
    { id: "local:agy-local", label: "Antigravity", group: "local", agent: "antigravity", disconnected: true },
    { id: "sonnet", label: "Claude Sonnet", key: "server", group: "embedded" },
  ]);

  // Reconnecting with reconnect: true restores the exact same threadId and clears disconnected state.
  st = bridgeStep(st, {
    on: "connect",
    fallbackThreadId: "fb-re",
    reconnect: true,
    bridge: {
      id: "agy-local",
      agent: "antigravity",
      label: "Antigravity",
      version: "abc123",
      grantId: "g1",
      onlyDoc: null,
      doc: "doc1",
      sessionId: null,
      cwd: null,
      connectedAt: 600,
    },
  }).state;
  expect(disconnectedBridge(st, "doc1")).toBeNull();
  expect(threadKeyFor(activeBridge(st, "doc1"), "doc1")).toBe("local:agy-local:reset-1");

  // Unbind keeps doc1 pinned as disconnected until user manually switches to an embedded model.
  st = bridgeStep(st, { on: "unbind", id: "agy-local", doc: "doc1", now: 700 }).state;
  expect(activeBridge(st, "doc1")).toBeNull();
  expect(disconnectedBridge(st, "doc1")?.threadId).toBe("reset-1");
  st = bridgeStep(st, { on: "select", doc: "doc1", choice: "sonnet" }).state;
  expect(disconnectedBridge(st, "doc1")).toBeNull();
  expect(isLocalSelected(st, "doc1")).toBe(false);
  expect(selectedThreadKey(st, "doc1")).toBe("embedded");
});

test("bridge enforces document-scoped grant onlyDoc", () => {
  const st = bridgeStep(EMPTY_BRIDGES, {
    on: "connect",
    fallbackThreadId: "t1",
    bridge: {
      id: "scoped",
      agent: "claude-code",
      label: "Claude Code",
      version: "v1",
      grantId: "g2",
      onlyDoc: "docA",
      sessionId: "s1",
      cwd: null,
      connectedAt: 10,
    },
  }).state;
  expect(activeBridge(st, "docA")?.id).toBe("scoped");
  expect(activeBridge(st, "docB")).toBeNull();
  const badBind = bridgeStep(st, { on: "bind", id: "scoped", doc: "docB", fallbackThreadId: "t2" });
  expect(badBind.ok).toBe(false);
});

test("bridgeStep and PersonAgents preserve attached flag in panelOptions", async () => {
  let st = bridgeStep(EMPTY_BRIDGES, {
    on: "connect",
    fallbackThreadId: "t1",
    bridge: {
      id: "attach-cc-1",
      agent: "claude-code",
      label: "Claude Code (manager)",
      version: "v1",
      grantId: "g1",
      onlyDoc: null,
      doc: "doc1",
      sessionId: "cc-1",
      cwd: "/tmp/work",
      attached: true,
      connectedAt: 10,
    },
  }).state;
  expect(panelOptions(st, "doc1", [])).toEqual([
    { id: "local:attach-cc-1", label: "Claude Code (manager)", group: "local", agent: "claude-code", attached: true },
  ]);
  st = bridgeStep(st, { on: "disconnect", id: "attach-cc-1", now: 20 }).state;
  expect(panelOptions(st, "doc1", [])).toEqual([
    { id: "local:attach-cc-1", label: "Claude Code (manager)", group: "local", agent: "claude-code", attached: true, disconnected: true },
  ]);

  const platform = fakePlatform({
    agentSettings: async () => ({ missing: "no API keys configured" }),
    directory: { route: async (id: string) => ({ id, owner: "ada", test: false }), users: { isAdmin: async () => false } },
  });
  const agents = new PersonAgents({ sql: sqliteChat(), platform });
  const b = agents.joinBridge(
    { login: "ada", grantId: "g1", label: "Erga Bridge", onlyDoc: null, origin: "http://localhost:4400" },
    () => {},
    () => {}
  );
  b.message(
    JSON.stringify({ type: "hello", id: "attach-cc-1", agent: "claude-code", label: "Claude Code (manager)", doc: "doc1", attached: true })
  );
  const state = await agents.agentState("ada", "doc1", "http://localhost:4400", "Ada");
  expect(state.enabled && state.models[0]).toEqual({
    id: "local:attach-cc-1",
    label: "Claude Code (manager)",
    group: "local",
    agent: "claude-code",
    attached: true,
  });
});

test("a bridge that the person disconnects from the page leaves each thread, and is not let back in by itself", () => {
  const bridge = (id: string, connectedAt: number) => ({
    id,
    agent: "claude-code",
    label: id,
    version: "v1",
    grantId: "g1",
    onlyDoc: null,
    doc: "doc1",
    sessionId: null,
    cwd: null,
    connectedAt,
  });
  let st = bridgeStep(EMPTY_BRIDGES, { on: "connect", fallbackThreadId: "t1", bridge: bridge("one", 1) }).state;
  st = bridgeStep(st, { on: "connect", fallbackThreadId: "t2", bridge: bridge("two", 2) }).state;
  expect(activeBridge(st, "doc1")?.id).toBe("two");

  // Another agent than the one in view: it leaves the list, and the thread stays where it is.
  let res = bridgeStep(st, { on: "dismiss", id: "one" });
  expect([res.ok, res.notify]).toEqual([true, ["*"]]);
  expect(panelOptions(res.state, "doc1", []).map((o) => o.id)).toEqual(["local:two"]);
  expect(activeBridge(res.state, "doc1")?.id).toBe("two");

  // The agent in view: the thread goes to the next connected agent; with none, to the built-in one, with no notice.
  res = bridgeStep(st, { on: "dismiss", id: "two" });
  expect(activeBridge(res.state, "doc1")?.id).toBe("one");
  res = bridgeStep(res.state, { on: "dismiss", id: "one" });
  expect([activeBridge(res.state, "doc1"), disconnectedBridge(res.state, "doc1"), selectedThreadKey(res.state, "doc1")]).toEqual([
    null,
    null,
    "embedded",
  ]);
  expect(res.state.dismissed).toEqual(["two", "one"]);
  expect(bridgeStep(res.state, { on: "dismiss", id: "one" }).ok).toBe(false);

  // It comes back by itself (a restart): refused. The person connects it again: let in, and off the list.
  expect(bridgeStep(res.state, { on: "connect", fallbackThreadId: "t3", reconnect: true, bridge: bridge("one", 3) })).toEqual({
    state: res.state,
    notify: null,
    ok: false,
  });
  const again = bridgeStep(res.state, { on: "connect", fallbackThreadId: "t3", bridge: bridge("one", 3) });
  expect([again.ok, again.state.dismissed, activeBridge(again.state, "doc1")?.id]).toEqual([true, ["two"], "one"]);

  // One that dropped by itself, kept on its thread (amber): removed, the thread moves on, and it stays out.
  st = bridgeStep(bridgeStep(EMPTY_BRIDGES, { on: "connect", fallbackThreadId: "t1", bridge: bridge("one", 1) }).state, {
    on: "disconnect",
    id: "one",
    now: 5,
  }).state;
  expect(disconnectedBridge(st, "doc1")?.id).toBe("one");
  res = bridgeStep(st, { on: "dismiss", id: "one" });
  expect([res.ok, disconnectedBridge(res.state, "doc1"), res.state.picks, res.state.dismissed]).toEqual([true, null, {}, ["one"]]);
});

// ---------------------------------------------------------------- 2. PersonAgents chat-native streaming, thread isolation & update push

test("PersonAgents streams native chat events, isolates local threads, relays permission answers, and pushes updates", async () => {
  useAssets({
    files: {},
    deps: {},
    frame: [],
    integrity: {},
    fonts: { css: "", preload: "" },
    bridge: { file: "/_erga/bridge-new999.js", version: "new999", sha256: "deadbeef", size: 1234 },
  });

  const platform = fakePlatform({
    agentSettings: async () => ({ missing: "no API keys configured" }),
    directory: {
      route: async (id: string) => ({ id, owner: "ada", test: false }),
      users: { isAdmin: async () => false },
    },
  });

  const agents = new PersonAgents({ sql: sqliteChat(), platform });
  const tabMsgs: Record<string, unknown>[] = [];
  const leave = agents.join(
    new Request("http://localhost:4400/api/agent/events?doc=doc1", { headers: { "x-erga-login": "ada" } }),
    (text) => tabMsgs.push(JSON.parse(text) as Record<string, unknown>)
  );

  const toBridge: Record<string, unknown>[] = [];
  const bridge = agents.joinBridge(
    { login: "ada", grantId: "g1", label: "Erga Bridge", onlyDoc: null, origin: "http://localhost:4400" },
    (text) => toBridge.push(JSON.parse(text) as Record<string, unknown>),
    () => {}
  );

  try {
    // Outdated bridge hello triggers an immediate update push.
    bridge.message(
      JSON.stringify({ type: "hello", id: "agy-1", agent: "antigravity", label: "Antigravity", version: "old111", doc: "doc1" })
    );
    expect(toBridge[0]).toEqual({ type: "update", version: "new999", sha256: "deadbeef" });

    bridge.message(JSON.stringify({ type: "bind", doc: "doc1", label: "Antigravity (repo)", sessionId: "conv-1" }));
    await until(() => tabMsgs.some((m) => m.type == "model" && m.thread == "local:agy-1:conv-1"));

    const st = await agents.agentState("ada", "doc1", "http://localhost:4400", "Ada");
    expect(st.enabled).toBe(true);
    if (st.enabled) {
      expect(st.choice).toBe(localChoice("agy-1"));
      expect(st.thread).toBe("local:agy-1:conv-1");
    }

    // Prompt forwarded to bridge, streamed events persisted under isolated thread scope.
    expect(await agents.agentPrompt("ada", "http://localhost:4400", "Fix intro", "Open: /ada/demo", [], "doc1", "Ada", "m1")).toEqual({
      ok: true,
    });
    expect(toBridge[1]).toMatchObject({ type: "prompt", doc: "doc1", text: "Fix intro", id: "m1" });

    bridge.message(JSON.stringify({ type: "event", doc: "doc1", ev: { t: "text", delta: "Done." } }));
    expect(tabMsgs.some((m) => m.type == "agent" && m.thread == "local:agy-1:conv-1")).toBe(true);
    expect(localScopeOf("ada", "doc1", "agy-1", "conv-1")).toBe("local:agy-1:conv-1:doc1:ada");

    // Permission answer forwarded with choice.
    expect(await agents.agentControl("ada", "doc1", "approve", "call-1", "__erga_allow_session__")).toEqual({ ok: true });
    expect(toBridge[2]).toEqual({ type: "answer", doc: "doc1", id: "call-1", approve: true, choice: "__erga_allow_session__" });

    // A new local session on the same bridgeId gets a clean empty thread.
    bridge.message(JSON.stringify({ type: "bind", doc: "doc1", label: "Antigravity (repo)", sessionId: "conv-2" }));
    await until(() => tabMsgs.some((m) => m.type == "model" && m.thread == "local:agy-1:conv-2"));
    expect((await agents.conversation("ada", "doc1")).items).toEqual([]);

    // Start a turn so busy=true, then disconnect: must stay selected (never auto-switch), clear stale busy, and reject prompts.
    expect(await agents.agentPrompt("ada", "http://localhost:4400", "Working...", null, [], "doc1", "Ada", "m2")).toEqual({ ok: true });
    expect((await agents.conversation("ada", "doc1")).busy).toBe(true);
    bridge.close();
    await until(() => tabMsgs.some((m) => m.type == "model" && m.disconnected === true));
    const after = await agents.agentState("ada", "doc1", "http://localhost:4400", "Ada");
    expect(after.enabled).toBe(true);
    if (after.enabled) {
      expect(after.choice).toBe(localChoice("agy-1"));
      expect(after.thread).toBe("local:agy-1:conv-2");
      expect("disconnected" in after && after.disconnected).toBe(true);
      expect(after.log.busy).toBe(false);
      expect(after.log.items.some((i) => i.kind == "user" && i.text == "Working...")).toBe(true);
    }
    expect(await agents.agentPrompt("ada", "http://localhost:4400", "Still there?", null, [], "doc1", "Ada", "m3")).toEqual({
      ok: false,
      reason: "Antigravity (repo) is disconnected",
    });
    expect(await agents.agentControl("ada", "doc1", "approve", "call-2")).toEqual({
      ok: false,
      reason: "Antigravity (repo) is disconnected",
    });
    leave();
  } finally {
    useAssets(null);
  }
});

test("PersonAgents disconnects an agent from the page: its bridge is told, the thread moves on, and a bridge that comes back is told again", async () => {
  const platform = fakePlatform({
    agentSettings: async () => ({ missing: "no API keys configured" }),
    directory: { route: async (id: string) => ({ id, owner: "ada", test: false }), users: { isAdmin: async () => false } },
  });
  const sql = sqliteChat();
  const agents = new PersonAgents({ sql, platform });
  const at = "http://localhost:4400";
  const info = { login: "ada", grantId: "g1", label: "Erga Bridge", onlyDoc: null, origin: at };
  const join = (id: string, label: string, extra: object = {}) => {
    const got: Record<string, unknown>[] = [];
    const sock = { got, closed: false };
    const b = agents.joinBridge(
      info,
      (text) => got.push(JSON.parse(text) as Record<string, unknown>),
      () => (sock.closed = true)
    );
    b.message(JSON.stringify({ type: "hello", id, agent: "claude-code", label, doc: "doc1", ...extra }));
    return { ...b, sock };
  };
  const options = async () => {
    const st = await agents.agentState("ada", "doc1", at, "Ada");
    return st.enabled
      ? [
          st.choice,
          st.models
            .map((o) => `${o.id}${o.disconnected ? " (disconnected)" : ""}`)
            .sort()
            .join(" "),
        ]
      : "off";
  };

  const one = join("one", "Claude Code");
  const two = join("two", "Gemini CLI");
  expect(await options()).toEqual(["local:two", "local:one local:two"]);
  expect(await agents.agentPrompt("ada", at, "Working...", null, [], "doc1", "Ada", "m1")).toEqual({ ok: true });

  // The agent in view, at work: its bridge is told and its socket closes; the panel goes to the other agent.
  const gone = await agents.disconnectAgent("ada", "doc1", "local:two");
  expect(gone.ok && gone.enabled && [gone.choice, gone.model, "disconnected" in gone]).toEqual(["local:one", "Claude Code", false]);
  expect([two.sock.got.at(-1), two.sock.closed, one.sock.got.some((m) => m.type == "disconnect")]).toEqual([
    { type: "disconnect" },
    true,
    false,
  ]);
  expect(await options()).toEqual(["local:one", "local:one"]);
  expect((await agents.disconnectAgent("ada", "doc1", "local:two")).ok).toBe(false);
  expect((await agents.disconnectAgent("ada", "doc1", "sonnet")).ok).toBe(false);

  // One that dropped by itself (kept on the thread, amber) is removed: with no agent and no key, the agent is off.
  one.close();
  expect(await options()).toEqual(["local:one", "local:one (disconnected)"]);
  expect((await agents.disconnectAgent("ada", "doc1", "local:one")).ok).toBe(true);
  expect(await options()).toBe("off");

  // Its bridge comes back by itself, also after this object restarted: told to stop, and not in the list.
  const later = new PersonAgents({ sql, platform, sockets: { panels: () => [], bridges: () => [] } });
  const back: Record<string, unknown>[] = [];
  let closed = false;
  later
    .joinBridge(
      info,
      (text) => back.push(JSON.parse(text) as Record<string, unknown>),
      () => (closed = true)
    )
    .message(JSON.stringify({ type: "hello", id: "one", agent: "claude-code", label: "Claude Code", doc: "doc1", reconnect: true }));
  expect([back, closed]).toEqual([[{ type: "disconnect" }], true]);
  const st = await later.agentState("ada", "doc1", at, "Ada");
  expect(st.enabled).toBe(false);
});

test("PersonAgents persists streaming bridge events incrementally instead of rewriting the whole transcript in SQLite", async () => {
  const platform = fakePlatform({
    agentSettings: async () => ({ missing: "no API keys configured" }),
    directory: { route: async (id: string) => ({ id, owner: "ada", test: false }), users: { isAdmin: async () => false } },
  });
  const baseSql = sqliteChat();
  let inserts = 0;
  const sql = {
    exec: <T = Record<string, unknown>>(q: string, ...params: (string | number | null)[]): T[] => {
      if (q.startsWith("INSERT INTO chat_parts")) inserts++;
      return baseSql.exec<T>(q, ...params);
    },
    transaction: <T>(f: () => T): T => baseSql.transaction(f),
  };
  const agents = new PersonAgents({ sql, platform });
  const b = agents.joinBridge(
    { login: "ada", grantId: "g1", label: "Bridge", onlyDoc: null, origin: "http://localhost:4400" },
    () => {},
    () => {}
  );
  await b.message(JSON.stringify({ type: "hello", id: "b1", agent: "claude-code", label: "Claude", doc: "doc1" }));
  // Seed a 200-item transcript.
  const seed = Array.from({ length: 200 }, (_, i) => ({
    kind: i % 2 == 0 ? "user" : "assistant",
    text: `Message ${i}`,
    at: 1_700_000_000_000 + i * 1000,
  }));
  await b.message(JSON.stringify({ type: "log", doc: "doc1", log: { items: seed, busy: true, undoable: 0 } }));

  // Stream 20 text deltas into the last item: each delta writes only the changed tail item + state row (2 inserts),
  // never deleting and re-inserting all 200 items (~4,000 inserts).
  inserts = 0;
  for (let i = 0; i < 20; i++) {
    await b.message(JSON.stringify({ type: "event", doc: "doc1", ev: { t: "text", delta: ` chunk${i}` } }));
  }
  await b.message(JSON.stringify({ type: "event", doc: "doc1", ev: { t: "busy", busy: false } }));
  expect(inserts).toBeLessThanOrEqual(50);

  const st = await agents.agentState("ada", "doc1", "http://localhost:4400", "Ada");
  expect(st.enabled && st.log.items.length).toBe(200);
  expect(st.enabled && st.log.items[199].kind == "assistant" && st.log.items[199].text).toContain("chunk19");
});

// ---------------------------------------------------------------- 3. Yjs room `via` attribution

test("Yjs room WebSocket preserves via attribution for local agent edits", async () => {
  const storeFiles = new Map<string, Uint8Array>([["index.html", new TextEncoder().encode("<p>Hello</p>")]]);
  const fileStore = FileStore.of({
    list: Effect.sync(() => [...storeFiles.keys()]),
    read: (p) => Effect.sync(() => storeFiles.get(p) ?? null),
    write: (p, b) => Effect.sync(() => void storeFiles.set(p, typeof b == "string" ? new TextEncoder().encode(b) : b)),
    remove: (p) => Effect.sync(() => storeFiles.delete(p)),
    folders: Effect.sync(() => []),
    mkdir: () => Effect.void,
    rmdir: () => Effect.void,
  });
  const stateStore = StateStore.of({
    lazyFiles: false,
    load: Effect.succeed(null),
    loadText: () => Effect.succeed([]),
    commit: () => Effect.void,
    compact: () => Effect.succeed(false),
    split: () => false,
  });

  const scope = Effect.runSync(Scope.make());
  const room = await Effect.runPromise(
    Room.make({ writeDelay: 50 }).pipe(
      Effect.provideService(FileStore, fileStore),
      Effect.provideService(StateStore, stateStore),
      Effect.provideService(Scope.Scope, scope)
    )
  );

  const tabs = new Map<TabSocket, Tab>();
  const participants = new Participants(
    {
      all: () => [...tabs.keys()],
      tabOf: (s) => tabs.get(s) ?? null,
      keep: (s, t) => tabs.set(s, t),
    },
    {
      isOpen: () => true,
      reopen: () => Effect.succeed(true),
      activity: () => {},
      viewed: () => Effect.succeed({ ver: "v1" }),
      greet: () => {},
      avatarOf: () => undefined,
      hello: async () => ({}),
      joined: () => {},
      left: () => {},
      cutVersion: async () => null,
      setTitle: async () => true,
    }
  );
  participants.opened(room, null);

  const agentSocket: TabSocket = { send: () => {}, close: () => {} };
  const via = VIA.token("Erga Bridge");
  const agentTab: Tab = { id: "t-agent", readOnly: false, epoch: null, person: { id: "ada", name: "Ada" }, via, events: false };
  tabs.set(agentSocket, agentTab);
  expect(participants.join(agentSocket, agentTab)).toBe(true);
  expect(participants.tabsOf("ada")).toEqual([]);

  const localDoc = new DocSet();
  Y.applyUpdate(localDoc.tree, Y.encodeStateAsUpdate(room.doc.tree));
  let updateBytes: Uint8Array | null = null;
  localDoc.tree.on("update", (u: Uint8Array) => (updateBytes = u));
  localDoc.transact(() => textAt(localDoc, "index.html")!.insert(3, "Bridge "));

  const enc = new Encoder();
  enc.writeUint(0);
  writeUpdate(enc, updateBytes!);
  await Effect.runPromise(participants.message(agentSocket, enc.toBytes()));

  expect(room.text("index.html")).toBe("<p>Bridge Hello</p>");
  const author = authors(room.doc.tree).get(String(localDoc.clientID));
  expect(author?.kind).toBe("agent");
  expect(agentLabel(author!, null, true).label).toBe("Ada’s Erga Bridge");

  localDoc.destroy();
  await Effect.runPromise(Scope.close(scope, Effect.runSyncExit(Effect.void)));
});

const noopWatch = (() => ({ close() {} })) as unknown as typeof watch;

// ---------------------------------------------------------------- 4. YjsDiskSync & copyIntoManaged

test("YjsDiskSync mirrors remote Yjs files to disk, rebases local disk edits back, and uploads binary assets", async () => {
  const serverDoc = new DocSet();
  serverDoc.transact(() => {
    roomInfo(serverDoc).set("epoch", "ep-1");
    const t = new Y.Text();
    t.insert(0, "<h1>Hello world</h1>\n<p>Keep me</p>");
    putText(serverDoc, "index.html", t);
  });

  const uploaded = new Map<string, Uint8Array>();
  const sockets = new Set<Bun.ServerWebSocket<unknown>>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname == "/d/doc1/api/start")
        return new Response(new Uint8Array(encodeStart({ type: "hello", epoch: "ep-1" }, ["", Y.encodeStateAsUpdate(serverDoc.tree)])));
      if (url.pathname == "/d/doc1/api/room" && srv.upgrade(req)) return undefined;
      if (req.method == "PUT" && url.pathname.startsWith("/d/doc1/api/files/")) {
        uploaded.set(decodeURIComponent(url.pathname.slice("/d/doc1/api/files/".length)), new Uint8Array(await req.arrayBuffer()));
        return Response.json({ ok: true });
      }
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(ws) {
        sockets.add(ws);
        const e = new Encoder();
        e.writeUint(0);
        writeSyncStep1(e, serverDoc.tree);
        ws.send(e.toBytes());
      },
      message(ws, data) {
        if (typeof data == "string") return;
        const d = new Decoder(new Uint8Array(data));
        if (d.readUint() != 0) return;
        const reply = new Encoder();
        reply.writeUint(0);
        readSyncMessage(d, reply, serverDoc.tree, ws);
        if (reply.length > 1) ws.send(reply.toBytes());
      },
      close(ws) {
        sockets.delete(ws);
      },
    },
  });
  serverDoc.tree.on("update", (u: Uint8Array, origin: unknown) => {
    const e = new Encoder();
    e.writeUint(0);
    writeUpdate(e, u);
    const bytes = e.toBytes();
    for (const s of sockets) if (s !== origin) s.send(bytes);
  });

  const syncRoot = mkdtempSync(join(tmpdir(), "erga-yjs-disk-"));
  const dir = join(syncRoot, "doc");
  const sync = new YjsDiskSync({
    origin: `http://127.0.0.1:${server.port}`,
    docId: "doc1",
    dir,
    base: join(syncRoot, "synced"),
    token: async () => "test-token",
    watch: noopWatch,
    pollEveryMs: 40,
  });
  try {
    await sync.start();
    expect(readFileSync(join(dir, "index.html"), "utf8")).toBe("<h1>Hello world</h1>\n<p>Keep me</p>");

    writeFileSync(join(dir, "index.html"), "<h1>Hello Erga</h1>\n<p>Keep me</p>");
    await sync.flush();
    await until(() => textAt(serverDoc, "index.html")?.toString() == "<h1>Hello Erga</h1>\n<p>Keep me</p>");

    serverDoc.transact(() => {
      const t = textAt(serverDoc, "index.html")!;
      t.insert(t.length, "\n<p>From browser</p>");
    }, "browser");
    await until(() => readFileSync(join(dir, "index.html"), "utf8").includes("From browser"));

    writeFileSync(join(dir, ".DS_Store"), "junk");
    writeFileSync(join(dir, "logo.png"), new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]));
    await sync.flush();
    await until(() => uploaded.has("logo.png"));
    expect(!!textAt(serverDoc, ".DS_Store")).toBe(false);
  } finally {
    await sync.stop();
    server.stop(true);
    serverDoc.destroy();
    rmSync(syncRoot, { recursive: true, force: true });
  }
});

test("YjsDiskSync coalesces rapid remote edits to a 100 KB file instead of rewriting disk on every keystroke", async () => {
  const serverDoc = new DocSet();
  const block = "<section><p>Paragraph with text for measuring bridge write coalescing on a large page.</p></section>\n";
  const initialHtml = `<!doctype html><html><body><p id="t">Start: </p>${block.repeat(Math.ceil(105_000 / block.length))}</body></html>`;
  serverDoc.transact(() => {
    roomInfo(serverDoc).set("epoch", "ep-1");
    const t = new Y.Text();
    t.insert(0, initialHtml);
    putText(serverDoc, "index.html", t);
    for (let i = 0; i < 20; i++) {
      const n = new Y.Text();
      n.insert(0, `# Note ${i}\n${"body text\n".repeat(100)}`);
      putText(serverDoc, `notes/n${i}.md`, n);
    }
  });

  const sockets = new Set<Bun.ServerWebSocket<unknown>>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname == "/d/doc1/api/start")
        return new Response(new Uint8Array(encodeStart({ type: "hello", epoch: "ep-1" }, ["", Y.encodeStateAsUpdate(serverDoc.tree)])));
      if (url.pathname == "/d/doc1/api/room" && srv.upgrade(req)) return undefined;
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(ws) {
        sockets.add(ws);
        const e = new Encoder();
        e.writeUint(0);
        writeSyncStep1(e, serverDoc.tree);
        ws.send(e.toBytes());
      },
      message(ws, data) {
        if (typeof data == "string") return;
        const d = new Decoder(new Uint8Array(data));
        if (d.readUint() != 0) return;
        const reply = new Encoder();
        reply.writeUint(0);
        readSyncMessage(d, reply, serverDoc.tree, ws);
        if (reply.length > 1) ws.send(reply.toBytes());
      },
      close(ws) {
        sockets.delete(ws);
      },
    },
  });
  serverDoc.tree.on("update", (u: Uint8Array, origin: unknown) => {
    const e = new Encoder();
    e.writeUint(0);
    writeUpdate(e, u);
    const bytes = e.toBytes();
    for (const s of sockets) if (s !== origin) s.send(bytes);
  });

  const syncRoot = mkdtempSync(join(tmpdir(), "erga-yjs-coalesce-"));
  const dir = join(syncRoot, "doc");
  const sync = new YjsDiskSync({
    origin: `http://127.0.0.1:${server.port}`,
    docId: "doc1",
    dir,
    base: join(syncRoot, "synced"),
    token: async () => "test-token",
    watch: noopWatch,
    pollEveryMs: 40,
  });
  try {
    await sync.start();
    let remoteWrites = 0;
    const priv = sync as unknown as { writeRemoteTexts: (p: Set<string>) => Promise<void> };
    const orig = priv.writeRemoteTexts.bind(sync);
    priv.writeRemoteTexts = async (paths) => {
      remoteWrites++;
      return orig(paths);
    };

    const sample = "The quick brown fox jumps over the lazy dog 12345.";
    const insertAt = initialHtml.indexOf("Start: ") + "Start: ".length;
    for (let i = 0; i < sample.length; i++) {
      serverDoc.transact(() => {
        textAt(serverDoc, "index.html")!.insert(insertAt + i, sample[i]!);
      }, "browser");
    }
    await until(() => textAt(sync.doc, "index.html")?.toString().includes(`Start: ${sample}`));
    await sync.flush();

    expect(readFileSync(join(dir, "index.html"), "utf8")).toContain(`Start: ${sample}`);
    expect(remoteWrites).toBeGreaterThanOrEqual(1);
    expect(remoteWrites).toBeLessThanOrEqual(5);
  } finally {
    await sync.stop();
    server.stop(true);
    serverDoc.destroy();
    rmSync(syncRoot, { recursive: true, force: true });
  }
});

test("copyIntoManaged copies project files into managed dir, skips ignored dirs, and leaves source untouched", async () => {
  const root = mkdtempSync(join(tmpdir(), "erga-copy-managed-"));
  const src = join(root, "project");
  const dst = join(root, "managed");
  mkdirSync(join(src, "styles"), { recursive: true });
  mkdirSync(join(src, ".git"), { recursive: true });
  mkdirSync(dst, { recursive: true });
  writeFileSync(join(src, "index.html"), "<h1>From Local Project</h1>");
  writeFileSync(join(src, "styles/main.css"), "body { color: navy; }");
  writeFileSync(join(src, ".git/HEAD"), "ref: refs/heads/main");
  try {
    await copyIntoManaged(src, dst);
    expect(readFileSync(join(dst, "index.html"), "utf8")).toBe("<h1>From Local Project</h1>");
    expect(readFileSync(join(dst, "styles/main.css"), "utf8")).toBe("body { color: navy; }");
    expect(existsSync(join(dst, ".git"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 5. ErgaDaemon end-to-end: ACP connect, turn-safe update, bindings.json restore

test("ErgaDaemon connects ACP agents, defers updates during active turns, and restores sessions from bindings.json", async () => {
  const serverDoc = new DocSet();
  serverDoc.transact(() => {
    roomInfo(serverDoc).set("epoch", "ep-1");
    const t = new Y.Text();
    t.insert(0, "<h1>Initial</h1>");
    putText(serverDoc, "index.html", t);
  });

  const v2Bytes = new TextEncoder().encode("console.log('bridge-v2');\n");
  const v2Sha = sha256Hex(v2Bytes);
  const fromBridge: Record<string, unknown>[] = [];
  let bridgeWs: Bun.ServerWebSocket<{ path: string }> | null = null;
  const server = Bun.serve<{ path: string }>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname == "/d/doc1/api/doc") return Response.json({ docName: { id: "doc1", owner: "ada", slug: "demo", title: "Demo" } });
      if (url.pathname == "/d/doc1/api/start") {
        return new Response(new Uint8Array(encodeStart({ type: "hello", epoch: "ep-1" }, ["", Y.encodeStateAsUpdate(serverDoc.tree)])));
      }
      if (url.pathname == "/bridge/bridge.js") return new Response(new Uint8Array(v2Bytes));
      if (url.pathname == "/d/doc1/api/room" || url.pathname == "/api/agent/bridge") {
        if (srv.upgrade(req, { data: { path: url.pathname } })) return undefined;
      }
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(ws) {
        if (ws.data.path == "/api/agent/bridge") return void (bridgeWs = ws);
        const e = new Encoder();
        e.writeUint(0);
        writeSyncStep1(e, serverDoc.tree);
        ws.send(e.toBytes());
      },
      message(ws, data) {
        if (typeof data == "string") {
          if (ws.data.path == "/api/agent/bridge" && data.startsWith("{")) fromBridge.push(JSON.parse(data) as Record<string, unknown>);
          return;
        }
        const d = new Decoder(new Uint8Array(data));
        if (d.readUint() != 0) return;
        const reply = new Encoder();
        reply.writeUint(0);
        readSyncMessage(d, reply, serverDoc.tree, ws);
        if (reply.length > 1) ws.send(reply.toBytes());
      },
    },
  });

  const root = mkdtempSync("/tmp/erga-daemon-e2e-");
  const home = join(root, "home");
  const prevHome = process.env.ERGA_HOME;
  const prevToken = process.env.ERGA_TOKEN;
  process.env.ERGA_HOME = home;
  delete process.env.ERGA_TOKEN;

  const origin = `http://127.0.0.1:${server.port}`;
  saveToken({ origin, clientName: "Erga Bridge", clientId: "c1", accessToken: "tok", expiresAt: Date.now() + 60_000 });
  writePinnedOrigin(origin, home);

  const openedHandles: FakeAcpHandle[] = [];
  const driverFactory = (): AgentDriver => ({
    id: "antigravity",
    label: "Antigravity",
    async open(opts) {
      const h = new FakeAcpHandle(opts.resumeId ?? `sess-${openedHandles.length + 1}`, opts);
      openedHandles.push(h);
      return h;
    },
  });

  const restarts: string[] = [];
  const daemon = new ErgaDaemon({
    version: "v1",
    home,
    defaultOrigin: origin,
    selfCmd: { command: "bun", prefix: ["bridge.js"] },
    driverFactory,
    watch: noopWatch,
    pollEveryMs: 40,
    onRestart: (v) => restarts.push(v),
  });

  try {
    await daemon.start();
    const connected = await daemon.connectAgent({ origin, document: "/d/doc1", agent: "antigravity" });
    expect(connected.ok).toBe(true);
    expect(openedHandles[0].opts.mcpServers?.[0]?.name).toBe("erga");
    // The document's copy on disk: what `connect` prints and the agent's system prompt name its folder and document notes.
    const copy = connected.ok ? connected.dir! : "";
    expect(connected.ok && [connected.merged, connected.kept]).toEqual([[], []]);
    expect(copy).toContain(join(home, "docs"));
    for (const said of [connected.ok ? connected.note : "", openedHandles[0].opts.systemPrompt]) {
      expect(said).toContain(`Mounted "Demo" (${origin}/ada/demo) at ${copy}.`);
      expect(said).toContain("# Erga text editor");
    }
    expect(openedHandles[0].opts.systemPrompt).toContain(LOCAL_BRIDGE_RULES);
    await until(() => bridgeWs != null && fromBridge.some((m) => m.type == "bind" && m.doc == "doc1"));

    // Start a held turn, then send a server update offer mid-turn: must defer until turn_done!
    bridgeWs!.send(JSON.stringify({ type: "prompt", doc: "doc1", text: "HOLD please", context: null }));
    await until(() => daemon.status().activeTurns == 1);
    // Antigravity gets the full system prompt at session start, so turn prompts stay clean without repeating the mount note.
    expect(openedHandles[0].prompts[0]).toBe("HOLD please");

    bridgeWs!.send(JSON.stringify({ type: "update", version: "v2", sha256: v2Sha }));
    await until(() => daemon.status().updateState.at == "pending_restart");
    expect(restarts).toEqual([]);

    // Finish the turn -> turn_done fires and triggers deferred restart!
    openedHandles[0].releaseHeldTurn();
    await until(() => restarts.length == 1 && fromBridge.some((m) => m.type == "turn_done" && m.doc == "doc1"));
    expect(restarts).toEqual(["v2"]);

    // Restarting daemon restores mounts and resumes ACP session via resumeId with reconnect: true!
    await daemon.stop();

    // The event log has each step with its time, and nothing of what the message says.
    const logText = readFileSync(eventLogPath(home), "utf8");
    const logged = logText
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(logged.every((e) => !Number.isNaN(Date.parse(String(e.at))))).toBe(true);
    expect(logged.map((e) => e.ev).filter((ev) => !String(ev).startsWith("erga_"))).toEqual([
      "start",
      "mount",
      "connect",
      "prompt",
      "update",
      "turn_end",
      "stop",
    ]);
    expect(logged.find((e) => e.ev == "prompt")).toMatchObject({
      conn: connected.ok ? connected.id : "",
      agent: "antigravity",
      doc: "doc1",
      chars: 11,
      files: 0,
      steer: false,
    });
    expect(logged.some((e) => e.ev == "erga_up")).toBe(true);
    expect(logText).not.toContain("HOLD");
    fromBridge.length = 0;
    const daemon2 = new ErgaDaemon({ version: "v2", home, defaultOrigin: origin, driverFactory, watch: noopWatch, pollEveryMs: 40 });
    try {
      await daemon2.start();
      expect(daemon2.status().mounts.map((m) => m.docId)).toEqual(["doc1"]);
      expect(daemon2.status().connections.length).toBe(1);
      expect(openedHandles[1].opts.resumeId).toBe("sess-1");
      await until(() => fromBridge.some((m) => m.type == "hello" && m.reconnect == true));

      // The person disconnects the agent from the page: its session ends, the document's folder stays, and a restart restores no agent.
      bridgeWs!.send(JSON.stringify({ type: "disconnect" }));
      await until(() => daemon2.status().connections.length == 0);
      expect([openedHandles[1].closed, daemon2.status().mounts.map((m) => m.docId)]).toEqual([true, ["doc1"]]);
    } finally {
      await daemon2.stop();
    }
    const daemon3 = new ErgaDaemon({ version: "v2", home, defaultOrigin: origin, driverFactory, watch: noopWatch, pollEveryMs: 40 });
    try {
      await daemon3.start();
      expect([daemon3.status().mounts.length, daemon3.status().connections.length, openedHandles.length]).toEqual([1, 0, 2]);
    } finally {
      await daemon3.stop();
    }
  } finally {
    await daemon.stop();
    if (prevHome === undefined) delete process.env.ERGA_HOME;
    else process.env.ERGA_HOME = prevHome;
    if (prevToken === undefined) delete process.env.ERGA_TOKEN;
    else process.env.ERGA_TOKEN = prevToken;
    server.stop(true);
    serverDoc.destroy();
    rmSync(root, { recursive: true, force: true });
  }
});

test("ErgaDaemon.openDocument with nonBlockingAuth returns OAuth approval URL and saves token in background when approved", async () => {
  let registerCalls = 0;
  let registeredRedirect = "";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname == "/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: url.origin,
          authorization_endpoint: `${url.origin}/oauth/authorize`,
          token_endpoint: `${url.origin}/oauth/token`,
          registration_endpoint: `${url.origin}/oauth/register`,
        });
      }
      if (url.pathname == "/oauth/register") {
        registerCalls++;
        const body = (await req.json()) as { redirect_uris?: string[] };
        registeredRedirect = body.redirect_uris?.[0] ?? "";
        return Response.json({ client_id: "Erga-Bridge.a1b2c3" }, { status: 201 });
      }
      if (url.pathname == "/oauth/token") {
        const body = new URLSearchParams(await req.text());
        if (body.get("code") == "signed-code-1" && body.get("code_verifier") && body.get("redirect_uri") == registeredRedirect) {
          return Response.json({ access_token: "tok-from-oauth", refresh_token: "ref-1", expires_in: 3600 });
        }
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const root = mkdtempSync(join(tmpdir(), "erga-daemon-oauth-"));
  const prevHome = process.env.ERGA_HOME;
  const prevToken = process.env.ERGA_TOKEN;
  process.env.ERGA_HOME = root;
  delete process.env.ERGA_TOKEN;

  const origin = `http://127.0.0.1:${server.port}`;
  const daemon = new ErgaDaemon({ home: root, watch: noopWatch, pollEveryMs: 40 });

  try {
    const first = await daemon.openDocument({ origin, document: "/d/doc1", nonBlockingAuth: true });
    expect(first.ok).toBe(false);
    let authUrl = "";
    if (!first.ok) {
      expect(first.needsAuth).toBe(true);
      authUrl = first.verificationUriComplete ?? "";
      expect(authUrl).toContain(`${origin}/oauth/authorize?`);
    }
    await daemon.openDocument({ origin, document: "/d/doc1", nonBlockingAuth: true });
    expect(registerCalls).toBe(1);

    const parsed = new URL(authUrl);
    const cb = new URL(parsed.searchParams.get("redirect_uri")!);
    cb.searchParams.set("code", "signed-code-1");
    cb.searchParams.set("state", parsed.searchParams.get("state")!);
    const cbRes = await fetch(cb.toString());
    expect(cbRes.status).toBe(200);
    await until(() => cachedToken(origin, "Erga Bridge")?.accessToken == "tok-from-oauth");
  } finally {
    await daemon.stop();
    if (prevHome === undefined) delete process.env.ERGA_HOME;
    else process.env.ERGA_HOME = prevHome;
    if (prevToken === undefined) delete process.env.ERGA_TOKEN;
    else process.env.ERGA_TOKEN = prevToken;
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
});
