// A Codex that runs in a terminal, joined on its own app server (bridge/attach/codex-join.ts), against a scripted
// app server: the bridge is one more client of it, and no terminal app is asked anything.
// - It joins with the conversation's id alone, and refuses one that the server doesn't hold.
// - A turn typed in the terminal shows once, and the pane's own turn once. An approval that the terminal answered
//   leaves the pane. A correction names the turn that runs. A turn that ran before the join is taken up.
// - The server going away is the exit, unless it is back with the conversation in time.
// - The daemon: a connect command whose environment names a finished Herdr tab stays connected and gets the pane's
//   message (the bug that began this: the bridge asked Herdr about that tab, and disconnected a Codex that ran).
//   (What comes back after a restart: dev/oracles/bridge/daemon-lifecycle-checks.ts.)
// - `erga-bridge wait` rides through the bridge's restart, and gives up at its own --timeout.

import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAttachCommand } from "../../../bridge/attach/cli-ops.ts";
import { joinCodex } from "../../../bridge/attach/codex-join.ts";
import { decideConnectCaller, type AttachTarget } from "../../../bridge/attach/detect.ts";
import type { AttachIO } from "../../../bridge/attach/driver.ts";
import { pidStartedAt } from "../../../bridge/core/daemon-io.ts";
import { ErgaDaemon } from "../../../bridge/core/daemon.ts";
import type { CodexPort } from "../../../bridge/drivers/codex-app.ts";
import type { AgentDriver, DriverEvent } from "../../../bridge/drivers/stdio.ts";
import { bridgeHome, docOf, fakeErga, noopWatch } from "../../helpers/erga-doc.ts";
import { until } from "../../helpers/until.ts";

type Msg = Record<string, unknown>;
const TARGET: AttachTarget = { agent: "codex", delivery: "codex", sessionId: "th-1", cwd: "/tmp/work", label: "Codex (work)" };
const NO_SERVER = /no shared server to join/;
const approval = (itemId: string, command: string) => ({ itemId, command });

/** An app server that holds the threads `held`; `running` is the id of the turn that runs. `exit()`: it goes away. */
function appServer(held: string[] = ["th-1"]) {
  const sent: Msg[] = [];
  let deliver: (msg: Msg) => void = () => {};
  let end = () => {};
  const app = { held, onDisk: [] as string[], running: "", asks: null as Msg | null, turns: 0, closed: false };
  const later = (msg: Msg) => queueMicrotask(() => deliver(msg));
  const port: CodexPort = {
    send(msg) {
      sent.push(msg);
      const p = (msg.params ?? {}) as Msg;
      if (msg.id === undefined || msg.method === undefined) return;
      const ok = (result: object) => later({ id: msg.id, result });
      const no = (message: string) => later({ id: msg.id, error: { code: -32600, message } });
      const thread = { id: p.threadId, status: { type: app.running ? "active" : "idle" } };
      const has = app.held.includes(String(p.threadId));
      // (A conversation that is only a file on disk reads fine, as "notLoaded", and a resume would load it.)
      const onDisk = app.onDisk.includes(String(p.threadId));
      if (msg.method == "initialize") ok({});
      else if (msg.method == "thread/read")
        has ? ok({ thread }) : onDisk ? ok({ thread: { id: p.threadId, status: { type: "notLoaded" } } }) : no("invalid thread id");
      else if (msg.method == "thread/resume") {
        has || onDisk ? ok({ thread }) : no("no rollout found");
        // (An approval that waits is asked of the new client too, at once.)
        if (app.asks) later({ id: 6, method: "item/commandExecution/requestApproval", params: { threadId: p.threadId, ...app.asks } });
      } else if (msg.method == "thread/turns/list") ok({ data: app.running ? [{ id: app.running, status: "inProgress" }] : [] });
      else if (msg.method == "turn/start") {
        app.running = `turn-${++app.turns}`;
        ok({ turn: { id: app.running } });
        later({ method: "turn/started", params: { threadId: "th-1", turn: { id: app.running } } });
      } else if (msg.method == "turn/steer")
        p.expectedTurnId == app.running ? ok({ turnId: app.running }) : no(`expected turn ${app.running}`);
    },
    listen(onMessage, onEnd) {
      deliver = onMessage;
      end = onEnd;
    },
    close() {
      app.closed = true;
    },
  };
  return {
    port,
    sent,
    app,
    from: (method: string, params: Msg, id?: number) =>
      deliver({ method, params: { threadId: "th-1", ...params }, ...(id == null ? {} : { id }) }),
    exit: () => end(),
    method: (m: string) => sent.filter((s) => s.method == m),
  };
}

const userItem = (text: string, clientId: string | null = null) => ({
  item: { type: "userMessage", id: `u-${text}`, clientId, content: [{ type: "text", text, text_elements: [] }] },
});
const done = (id: string) => ({ turn: { id, status: "completed" } });

async function joined(codex = appServer()) {
  const h = await joinCodex(TARGET, { port: () => codex.port });
  const events: DriverEvent[] = [];
  h.onEvent((e) => events.push(e));
  return { h, codex, events };
}

test("Codex is joined by its conversation's id alone; a conversation its server doesn't hold, or no server, is refused", async () => {
  const { h, codex } = await joined();
  expect(h.sessionId).toBe("th-1");
  // Nothing of the conversation's settings changes, and nothing is started or loaded.
  expect(codex.sent.map((m) => m.method)).toEqual(["initialize", "initialized", "thread/read", "thread/resume"]);
  expect(codex.method("thread/resume")[0].params).toEqual({ threadId: "th-1", excludeTurns: true });
  await h.close();
  expect(codex.app.closed).toBe(true);

  // A Codex started without the shared server runs its conversation in its own process: the server has no such one.
  const other = appServer(["th-9"]);
  await expect(joinCodex(TARGET, { port: () => other.port })).rejects.toThrow(NO_SERVER);
  expect(other.sent.map((m) => m.method)).toEqual(["initialize", "initialized", "thread/read"]);
  expect(other.app.closed).toBe(true);
  // Its file is in the same home, so the server can read it: still not joined, and never loaded.
  other.app.onDisk = ["th-1"];
  await expect(joinCodex(TARGET, { port: () => other.port })).rejects.toThrow(NO_SERVER);
  expect(other.method("thread/resume")).toEqual([]);
  await expect(joinCodex(TARGET, { port: () => null })).rejects.toThrow(NO_SERVER);
  // A socket that a dead server left behind is no server; one that goes away later says so.
  const goesAt = (method: string) => {
    const { port, exit } = appServer();
    return { ...port, send: (m: Msg) => (m.method == method ? exit() : port.send(m)) };
  };
  await expect(joinCodex(TARGET, { port: () => goesAt("initialize") })).rejects.toThrow(NO_SERVER);
  await expect(joinCodex(TARGET, { port: () => goesAt("thread/read") })).rejects.toThrow(/couldn't join this Codex's server: Codex exited/);
});

test("a turn typed in the terminal shows once in the pane, and the pane's own turn once", async () => {
  const { h, codex, events } = await joined();
  // Typed in the terminal: the server tells every client.
  codex.app.running = "turn-t";
  codex.from("turn/started", { turn: { id: "turn-t" } });
  codex.from("item/started", userItem("Fix the typo in step 3."));
  codex.from("item/completed", userItem("Fix the typo in step 3."));
  codex.from("item/agentMessage/delta", { itemId: "a1", delta: "Fixed." });
  codex.from("turn/completed", done("turn-t"));
  codex.app.running = "";
  expect(events).toEqual([
    { t: "busy", busy: true },
    { t: "user", text: "Fix the typo in step 3." },
    { t: "text", delta: "Fixed." },
    { t: "busy", busy: false },
    { t: "turn_done" },
  ]);

  // The pane's message goes into the conversation marked as the pane's, with an id that Codex gives back.
  events.length = 0;
  let answered = false;
  const shot = { name: "shot.png", type: "image/png", kind: "image", data: "", path: "/tmp/work/.erga-attachments/shot.png" } as const;
  void h.prompt({ text: "Make the intro shorter.", rawText: "Make the intro shorter.", attachments: [shot] }).then(() => (answered = true));
  await until(() => codex.method("turn/start").length == 1);
  const start = codex.method("turn/start")[0].params as { input: Msg[]; clientUserMessageId: string };
  // Its image goes as an image, by the path of its file.
  expect(start.input).toEqual([
    { type: "text", text: "[erga-pane] Make the intro shorter.", text_elements: [] },
    { type: "localImage", path: shot.path },
  ]);
  await until(() => codex.app.running == "turn-1");
  // The pane showed it when it was sent: its echo adds nothing. The same words typed in the terminal are another message.
  codex.from("item/completed", userItem("[erga-pane] Make the intro shorter.", start.clientUserMessageId));
  codex.from("item/completed", userItem("[erga-pane] Make the intro shorter."));
  codex.from("turn/completed", done("turn-1"));
  await until(() => answered);
  expect(events).toEqual([
    { t: "busy", busy: true },
    { t: "user", text: "[erga-pane] Make the intro shorter." },
    { t: "busy", busy: false },
    { t: "turn_done" },
  ]);

  // A problem of the page's code is the bridge's own message, not the pane's.
  void h.notify!("[erga] index.html: a is not defined");
  await until(() => codex.method("turn/start").length == 2);
  expect(codex.method("turn/start")[1].params).toMatchObject({ input: [{ text: "[erga] index.html: a is not defined" }] });
  await h.close();
});

test("an approval goes to the pane and the terminal: the first answer settles it, and the pane's question goes", async () => {
  // One that waited before the join is asked in the pane too.
  const waits = appServer();
  waits.app.running = "turn-old";
  waits.app.asks = approval("call-0", "git push");
  const { h, codex, events } = await joined(waits);
  expect(events[0]).toMatchObject({ t: "tool", id: "call-0", path: "git push", status: "asking" });
  codex.from("item/commandExecution/requestApproval", approval("call-1", "npm test"), 7);
  expect(events.at(-1)).toMatchObject({ t: "tool", id: "call-1", name: "shell", status: "asking" });
  // Answered in the terminal.
  codex.from("serverRequest/resolved", { requestId: 7 });
  expect(events.at(-1)).toEqual({ t: "tool", id: "call-1", name: "shell", path: "npm test", status: "running" });
  expect(await h.answer("call-1", true)).toBe(false);
  // Answered in the pane: Codex hears it once, and its own word that it is settled changes nothing.
  codex.from("item/fileChange/requestApproval", { itemId: "call-2" }, 8);
  expect(await h.answer("call-2", false)).toBe(true);
  const n = events.length;
  codex.from("serverRequest/resolved", { requestId: 8 });
  expect(events.length).toBe(n);
  expect(codex.sent.filter((m) => m.id === 7 || m.id === 8)).toEqual([{ id: 8, result: { decision: "decline" } }]);
  // A question of another kind, or of another conversation on the same server, is not this bridge's to answer.
  codex.from("item/tool/requestUserInput", { itemId: "q-1" }, 9);
  codex.from("item/commandExecution/requestApproval", { threadId: "th-other", ...approval("call-3", "rm -rf x") }, 10);
  expect(codex.sent.filter((m) => m.id === 9 || m.id === 10)).toEqual([]);
  expect(events.length).toBe(n);
  await h.close();
});

test("a correction goes into the turn that runs, by its id: also one typed in the terminal, and one that ran before the join", async () => {
  const before = appServer();
  before.app.running = "turn-old";
  const { h, codex, events } = await joined(before);
  // The turn that ran already is this connection's turn: the pane is busy, and its end is the turn's.
  expect(codex.method("thread/turns/list")[0].params).toEqual({
    threadId: "th-1",
    limit: 1,
    sortDirection: "desc",
    itemsView: "notLoaded",
  });
  expect(await h.steer!({ id: "m-1", text: "Shorter." })).toEqual({ ok: true, waiting: true });
  expect(codex.method("turn/steer")[0].params).toMatchObject({ expectedTurnId: "turn-old", clientUserMessageId: "m-1" });
  expect((codex.method("turn/steer")[0].params as { input: { text: string }[] }).input[0].text).toBe("[erga-pane] Shorter.");
  codex.from("item/completed", userItem("[erga-pane] Shorter.", "m-1"));
  codex.from("turn/completed", done("turn-old"));
  codex.app.running = "";
  // Its echo says that the turn has read it, and adds no message.
  expect(events).toEqual([{ t: "busy", busy: true }, { t: "read", id: "m-1" }, { t: "busy", busy: false }, { t: "turn_done" }]);
  // No turn runs: refused, and nothing goes to Codex.
  expect(await h.steer!({ id: "m-2", text: "Too late" })).toEqual({ ok: false, reason: "the turn has ended" });
  expect(await h.steer!({ id: "m-3", text: " " })).toEqual({ ok: false, reason: "say something" });
  expect(codex.method("turn/steer")).toHaveLength(1);
  await h.close();
});

test("the server going away is the exit, unless it is back with the conversation in time", async () => {
  let codex: ReturnType<typeof appServer> | null = appServer();
  const first = codex;
  const h = await joinCodex(TARGET, { port: () => codex?.port ?? null, rejoinMs: 400 });
  const events: DriverEvent[] = [];
  let closed = false;
  h.onEvent((e) => events.push(e));
  h.onClose(() => (closed = true));
  first.app.running = "turn-t";
  first.from("turn/started", { turn: { id: "turn-t" } });

  // Codex restarts its server (to update itself): the turn that ran is over for the pane, and the session goes on.
  // A message that the pane sends meanwhile waits for the server, and goes to the conversation.
  const second = appServer();
  codex = null;
  first.exit();
  const sentWhileAway = h.prompt({ text: "Hi" });
  codex = second;
  await until(() => second.method("turn/start").length == 1);
  expect((second.method("turn/start")[0].params as { input: { text: string }[] }).input[0].text).toBe("[erga-pane] Hi");
  second.from("turn/completed", done("turn-1"));
  await sentWhileAway;
  const idle: DriverEvent[] = [{ t: "busy", busy: false }, { t: "turn_done" }];
  expect(events).toEqual([{ t: "busy", busy: true }, ...idle, { t: "busy", busy: true }, ...idle]);
  expect(closed).toBe(false);
  second.from("item/completed", userItem("Still here?"));
  expect(events.at(-1)).toEqual({ t: "user", text: "Still here?" });

  // It goes away for good: the pane's chat disconnects.
  codex = null;
  second.exit();
  await until(() => closed, 3_000);
  expect(h.closed).toBe(true);
});

test("the server is the private socket of the session's own Codex home: none, or one that others may read, is refused before Codex is asked", async () => {
  const home = mkdtempSync(join(tmpdir(), "cx-"));
  const socket = join(home, "s");
  const methods: string[] = [];
  const server = Bun.serve({
    unix: socket,
    fetch(req, s) {
      if (!s.upgrade(req)) return new Response(null, { status: 400 });
    },
    websocket: {
      message(ws, data) {
        const { id, method, params } = JSON.parse(String(data)) as { id?: number; method: string; params?: { threadId?: string } };
        methods.push(method);
        if (id !== undefined) ws.send(JSON.stringify({ id, result: { thread: { id: params?.threadId, status: { type: "idle" } } } }));
      },
    },
  });
  const join_ = () => joinCodex({ ...TARGET, codexHome: home });
  try {
    await expect(join_()).rejects.toThrow(NO_SERVER);
    // Codex keeps a link at its home's fixed place, to a socket with a short path.
    mkdirSync(join(home, "app-server-control"), { mode: 0o700 });
    symlinkSync(socket, join(home, "app-server-control", "app-server-control.sock"));
    chmodSync(socket, 0o640);
    await expect(join_()).rejects.toThrow(NO_SERVER);
    expect(methods).toEqual([]);
    chmodSync(socket, 0o600);
    const h = await join_();
    expect(methods).toEqual(["initialize", "initialized", "thread/read", "thread/resume"]);
    await h.close();
  } finally {
    await server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- the daemon

/** An Erga that takes the bridge's sockets, and a daemon with a sign-in for it. */
function erga() {
  const { origin, fromBridge, bridges: sockets, stop } = fakeErga({ doc1: docOf({ "index.html": "<h1>Notes</h1>" }) });
  const { root, home, close } = bridgeHome(origin);
  let spawned = 0;
  const neverSpawn = (): AgentDriver => ({
    id: "codex",
    label: "Codex",
    async open() {
      spawned++;
      throw new Error("An attached session never starts an agent");
    },
  });
  return {
    fromBridge,
    sockets,
    root,
    home,
    origin,
    spawned: () => spawned,
    daemon: (opts: { codex?: () => CodexPort | null; io?: Partial<AttachIO> }) =>
      new ErgaDaemon({
        version: "v1",
        home,
        defaultOrigin: origin,
        driverFactory: neverSpawn,
        codexPort: opts.codex ?? (() => null),
        attachIO: {
          async sendAntigravity() {},
          checkAntigravity: async () => "idle",
          isPidAlive: () => true,
          pidStartedAt: () => "then",
          ...opts.io,
        },
        attachPollMs: 25,
        attachLivenessMs: 20,
        watch: noopWatch,
        pollEveryMs: 40,
      }),
    stop() {
      stop();
      close();
    },
  };
}

test("a Codex whose connect command names a finished Herdr tab stays connected, shows the turn it connected in, and gets the pane's message", async () => {
  const e = erga();
  const codex = appServer();
  let server = codex;
  const daemon = e.daemon({ codex: () => server.port });
  try {
    // Codex runs its commands in its shared server, which hands every one the tab that the server started in.
    const caller = decideConnectCaller({
      env: { CODEX_THREAD_ID: "th-1", HC_TERMINAL_ID: "t-finished", HC_TERMINAL_SOCKET: "/tmp/herdr.sock", HC_SCOPE: "s" },
      cwd: e.root,
      flags: {},
    });
    if (caller.kind != "attach") throw new Error("Codex's own session attaches");
    // The connection is the agent and its conversation: no tab is in it.
    expect(Object.keys(caller.target).sort()).toEqual(["agent", "cwd", "delivery", "label", "sessionId"]);
    await daemon.start();
    // Codex runs the connect command inside a turn: the pane shows that turn as running, until it ends.
    codex.app.running = "turn-0";
    const res = await daemon.agents.connect({ origin: e.origin, document: "/d/doc1", attach: caller.target });
    expect(res.ok && [res.attached, res.delivery, res.agent, res.sessionId]).toEqual([true, "codex", "codex", "th-1"]);
    await until(() => e.fromBridge.some((m) => m.type == "hello" && m.attached === true && m.steer === true));
    await until(() => e.fromBridge.some((m) => m.type == "event" && (m.ev as Msg).t == "busy" && (m.ev as Msg).busy === true));
    codex.from("turn/completed", done("turn-0"));
    codex.app.running = "";
    await until(() => e.fromBridge.some((m) => m.type == "turn_done"));

    // The pane's message arrives, and the chat is still connected well after the old check's three seconds would
    // have ended it (here: 20 ms).
    e.sockets.at(-1)!.send(JSON.stringify({ type: "prompt", doc: "doc1", text: "Make it shorter", context: null }));
    await until(() => codex.method("turn/start").length == 1);
    expect((codex.method("turn/start")[0].params as { input: { text: string }[] }).input[0].text).toBe("[erga-pane] Make it shorter");
    codex.from("item/agentMessage/delta", { itemId: "a1", delta: "Shorter now." });
    codex.from("turn/completed", done("turn-1"));
    await until(() => e.fromBridge.filter((m) => m.type == "turn_done").length == 2);

    // A problem of the page goes to every agent on it at once: Codex takes it as a turn, and the other doesn't wait for that.
    const claude: AttachTarget = { agent: "claude-code", delivery: "waiter", sessionId: "cc-1", cwd: e.root, label: "Claude Code" };
    const other = await daemon.agents.connect({ origin: e.origin, document: "/d/doc1", attach: claude });
    const otherId = other.ok ? other.id : "";
    void daemon.agents.notice(e.origin, "doc1", "[erga] index.html: a is not defined");
    expect(await daemon.agents.wait(otherId, { timeoutMs: 2_000 })).toMatchObject({ text: "[erga] index.html: a is not defined" });
    await until(() => codex.method("turn/start").length == 2);
    await daemon.agents.disconnect(otherId);

    // A second connect that is refused leaves the connection there was.
    server = appServer([]);
    await expect(daemon.agents.connect({ origin: e.origin, attach: caller.target })).rejects.toThrow(NO_SERVER);
    expect(daemon.status().connections.map((c) => [c.agent, c.attached, c.delivery])).toEqual([["codex", true, "codex"]]);
    expect(codex.app.closed).toBe(false);
    expect(e.spawned()).toBe(0);
  } finally {
    await daemon.stop().catch(() => {});
    e.stop();
  }
});

test("a Claude Code session's `erga-bridge wait` rides through the bridge's restart, and gets the pane's next message", async () => {
  const e = erga();
  const said: string[] = [];
  const log = console.log;
  let second: ErgaDaemon | null = null;
  try {
    const attach: AttachTarget = {
      agent: "claude-code",
      delivery: "waiter",
      sessionId: "cc-1",
      cwd: e.root,
      label: "Claude Code",
      transcriptPath: join(e.root, "none.jsonl"),
      pid: 4242,
      pidStartedAt: "then",
    };
    const first = e.daemon({});
    expect(first.startSocket()).toBe(true);
    await first.start();
    const res = await first.agents.connect({ origin: e.origin, attach });
    const id = res.ok ? res.id : "";
    await until(() => e.sockets.length == 1);
    console.log = (line: unknown) => void said.push(String(line));
    const waiting = runAttachCommand("wait", [id], {}, e.origin);
    // The bridge stops to update itself, and the next one starts: the same command waits on.
    await first.stop({ exiting: true, updating: true });
    second = e.daemon({});
    expect(second.startSocket()).toBe(true);
    await second.start();
    await until(() => e.sockets.length == 2);
    // Two wait: one takes the other's place, which ends and is not run again.
    const other = runAttachCommand("wait", [id], {}, e.origin);
    await Promise.race([waiting, other]);
    expect(JSON.parse(said[0]!)).toMatchObject({ kind: "replaced", next: expect.stringContaining("Don't run this one again") });
    e.sockets.at(-1)!.send(JSON.stringify({ type: "prompt", doc: "doc1", text: "Still there?", context: null }));
    await Promise.all([waiting, other]);
    expect(JSON.parse(said[1]!)).toEqual({
      ok: true,
      kind: "prompt",
      text: "[erga-pane] Still there?",
      rawText: "Still there?",
      id,
      next: "Answer this message here, then run this command again in the background.",
    });
  } finally {
    console.log = log;
    await second?.stop().catch(() => {});
    e.stop();
  }
});

test("`erga-bridge wait --timeout` with no bridge running ends at its timeout", async () => {
  const e = erga();
  try {
    const t0 = Date.now();
    await expect(runAttachCommand("wait", ["attach-none"], { timeout: "0.2" }, e.origin)).rejects.toThrow(/not running/);
    expect(Date.now() - t0).toBeLessThan(5_000);
  } finally {
    e.stop();
  }
});

test("a process's start time reads the same in the command's time zone and the daemon's", () => {
  const prev = { tz: process.env.TZ, lc: process.env.LC_ALL };
  try {
    process.env.TZ = "Asia/Tokyo";
    process.env.LC_ALL = "de_DE.UTF-8";
    const there = pidStartedAt(process.pid);
    process.env.TZ = "America/Los_Angeles";
    process.env.LC_ALL = "C";
    expect(there).toBeTruthy();
    expect(pidStartedAt(process.pid)).toBe(there);
  } finally {
    if (prev.tz === undefined) delete process.env.TZ;
    else process.env.TZ = prev.tz;
    if (prev.lc === undefined) delete process.env.LC_ALL;
    else process.env.LC_ALL = prev.lc;
  }
});
