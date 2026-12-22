// A message sent while the agent works steers that turn at once, or is refused unsent: never held for the next turn.
// - Codex through its app server (bridge/drivers/codex-app.ts), against a scripted app server: a steer goes into the
//   turn that runs, by that turn's id and with the pane's message id, and is ok only on the app server's answer with
//   exactly that turn's id; a turn that moved on refuses it. Its thread's start and resume, prompts held for the turn's
//   end, failed turns, streamed text, reasoning, tools, errors, approvals and its exit, too.
// - The daemon (bridge/core/deliveries.ts): one message id reaches the agent once.
// - PersonAgents (agents/person/sessions.ts): an agent that can't steer refuses it; an unconfirmed steer taken late is
//   recorded once where it was sent, and one refused late tells the pane once (the rest of its way:
//   tests/e2e/agent/bridge-journey.ts).

import { expect, test } from "bun:test";
import { PersonAgents } from "../../../agents/person/sessions";
import { TestAgents } from "../../helpers/person-agents.ts";
import { openCodexApp, type CodexPort } from "../../../bridge/drivers/codex-app";
import { Deliveries, deliverPrompt, deliveryStep, type DeliveryEffect, type Sent } from "../../../bridge/core/deliveries";
import type { AgentConnection } from "../../../bridge/core/daemon-types";
import type { DriverEvent, Outcome } from "../../../bridge/drivers/stdio";
import { objectSql as sqliteChat } from "../../helpers/memory-sql";
import { fakePlatform } from "../../helpers/platform";
import { until } from "../../helpers/until";

/**
 * An app server that starts a turn for each `turn/start`, and takes a steer only for the turn that runs (`running`).
 * `fail`: methods it answers with that error; `quiet`: a method it never answers; `exit()`: the process ends.
 */
function scripted() {
  const sent: Record<string, unknown>[] = [];
  let deliver: (msg: Record<string, unknown>) => void = () => {};
  let end = () => {};
  /** `answerTurn`: the turn id a steer's answer names, if not the one that runs (an app server that misreports). */
  const app = { running: "", turns: 0, answerTurn: null as string | null, closed: false, fail: {} as Record<string, string>, quiet: "" };
  const later = (msg: Record<string, unknown>) => queueMicrotask(() => deliver(msg));
  const port: CodexPort = {
    send(msg) {
      sent.push(msg);
      const params = (msg.params ?? {}) as Record<string, unknown>;
      const method = String(msg.method);
      if (msg.id === undefined || msg.method === undefined || method == app.quiet) return;
      if (app.fail[method]) later({ id: msg.id, error: { code: -32600, message: app.fail[method] } });
      else if (msg.method == "initialize") later({ id: msg.id, result: { userAgent: "codex-test" } });
      else if (msg.method == "thread/start") later({ id: msg.id, result: { thread: { id: "th-1" } } });
      else if (msg.method == "thread/resume") later({ id: msg.id, result: { thread: { id: params.threadId } } });
      else if (msg.method == "turn/start") {
        app.running = `turn-${++app.turns}`;
        later({ id: msg.id, result: { turn: { id: app.running, status: "inProgress", items: [] } } });
        later({ method: "turn/started", params: { threadId: "th-1", turn: { id: app.running } } });
      } else if (msg.method == "turn/steer")
        later(
          params.expectedTurnId == app.running
            ? { id: msg.id, result: { turnId: app.answerTurn ?? app.running } }
            : { id: msg.id, error: { code: -32600, message: `expected turn ${app.running}, not ${String(params.expectedTurnId)}` } }
        );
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
    from: (msg: Record<string, unknown>) => deliver(msg),
    exit: () => end(),
    method: (m: string) => sent.filter((s) => s.method == m),
  };
}

const CWD = "/tmp/erga-codex-test";
const completed = (id: string, extra: object = {}) => ({
  method: "turn/completed",
  params: { threadId: "th-1", turn: { id, status: "completed", ...extra } },
});

test("a steer goes into the running turn by its id with the pane's message id; only that turn's id back is a receipt", async () => {
  const codex = scripted();
  const h = await openCodexApp(codex.port, {
    cwd: "/tmp/erga-codex-test",
    mcpServers: [{ name: "erga", command: "erga-bridge", args: ["mcp"], env: { ERGA_ORIGIN: "https://erga.example" } }],
  });
  expect(h.sessionId).toBe("th-1");
  // The MCP server goes to Codex with its environment.
  expect((codex.method("thread/start")[0].params as { config?: unknown }).config).toEqual({
    "mcp_servers.erga.command": "erga-bridge",
    "mcp_servers.erga.args": ["mcp"],
    "mcp_servers.erga.env": { ERGA_ORIGIN: "https://erga.example" },
  });
  const events: DriverEvent[] = [];
  h.onEvent((e) => events.push(e));

  // No turn runs: refused, and nothing goes to Codex.
  expect(await h.steer!({ id: "m-0", text: "Too early" })).toEqual({ ok: false, reason: "the turn has ended" });
  expect(codex.method("turn/steer")).toEqual([]);

  let answered = false;
  void h.prompt({ text: "Tighten the opening of this draft." }).then(() => (answered = true));
  expect(codex.method("turn/start")).toHaveLength(1);
  expect(events).toEqual([{ t: "busy", busy: true }]);
  // The turn is asked for, and has no id yet: a steer has no turn to name.
  expect(await h.steer!({ id: "m-1", text: "Hold on" })).toEqual({ ok: false, reason: "the turn is starting" });
  // (A tick: the app server's answer and its turn/started, which name the turn.)
  await Bun.sleep(0);

  // The steer names the turn that runs and the pane's message; the app server's answer, with that turn's id, is the receipt.
  expect(await h.steer!({ id: "m-2", text: "Keep the first sentence exactly as it is." })).toEqual({ ok: true });
  expect(codex.method("turn/steer").at(-1)?.params).toEqual({
    threadId: "th-1",
    input: [{ type: "text", text: "Keep the first sentence exactly as it is.", text_elements: [] }],
    expectedTurnId: "turn-1",
    clientUserMessageId: "m-2",
  });

  // An answer that names another turn (or none) is no receipt.
  codex.app.answerTurn = "";
  expect(await h.steer!({ id: "m-3", text: "And the title" })).toEqual({
    ok: false,
    unconfirmed: true,
    reason: "Codex answered for turn (none), not turn-1",
  });
  codex.app.answerTurn = null;

  // The app server moved on to another turn before the bridge heard of it: the steer is refused, not delivered.
  codex.app.running = "turn-9";
  expect(await h.steer!({ id: "m-4", text: "And the last" })).toEqual({
    ok: false,
    reason: "Codex refused it: expected turn turn-9, not turn-1",
  });

  // The turn ends: the prompt is answered, the pane hears the end, and a steer has no turn to go into.
  codex.from({ method: "turn/completed", params: { threadId: "th-1", turn: { id: "turn-1", status: "completed" } } });
  await until(() => answered);
  expect(events).toEqual([{ t: "busy", busy: true }, { t: "busy", busy: false }, { t: "turn_done" }]);
  expect(await h.steer!({ id: "m-5", text: "Late" })).toEqual({ ok: false, reason: "the turn has ended" });
  expect(codex.method("turn/start")).toHaveLength(1);

  // A turn the app server starts by itself (a resumed one) while idle: the pane hears the agent is at work.
  events.length = 0;
  codex.from({ method: "turn/started", params: { threadId: "th-1", turn: { id: "turn-r" } } });
  expect(events).toEqual([{ t: "busy", busy: true }]);
  await h.close();
});

test("the daemon remembers the last 256 message ids: the 257th forgets the oldest", () => {
  let s: Sent = new Map();
  let fx: DeliveryEffect[] = [];
  for (let i = 0; i < 257; i++) [s, fx] = deliveryStep(s, { on: "send", id: `m${i}`, n: i + 1 });
  expect(fx).toEqual([{ do: "forget", id: "m0" }]);
  expect([s.size, s.has("m0"), s.has("m1"), s.has("m256")]).toEqual([256, false, true, true]);
});

test("the daemon steers one message id once: retries share its answer, a refusal is no prompt, and Try again sends it", async () => {
  const answers: ((r: Outcome) => void)[] = [];
  let steers = 0;
  const prompts: string[] = [];
  const steered: Record<string, unknown>[] = [];
  const paneEvents: [string, unknown][] = [];
  const handle = {
    steer: () => {
      steers++;
      if (steers == 3) return Promise.reject(new Error("Codex closed"));
      return new Promise<Outcome>((r) => answers.push(r));
    },
    prompt: async ({ text }: { text: string }) => {
      prompts.push(text);
      if (text == "Fails") throw new Error("agent gone");
    },
  };
  const conn = {
    id: "cx",
    label: "Codex",
    docId: "doc1",
    activeDocId: "doc1",
    cwd: "/tmp/erga-codex-test",
    attached: true,
    busy: true,
    handle,
    delivered: new Deliveries(),
    client: {
      send: (m: Record<string, unknown>) => steered.push(m),
      sendEvent: (doc: string, ev: unknown) => (paneEvents.push([doc, ev]), true),
    },
  } as unknown as AgentConnection;
  const io = { mount: () => undefined, event: () => {}, log: () => {} };
  const msg = (id: string, text = "Keep the first sentence", steer = true) =>
    deliverPrompt(conn, { type: "prompt", doc: "doc1", text, context: null, id, ...(steer ? { steer } : {}) }, io);

  // Two of the same steer at once (a retry while the first waits): one goes to Codex, and both get its refusal.
  const first = msg("m1");
  const retry = msg("m1");
  await until(() => answers.length == 1);
  answers[0]({ ok: false, reason: "the turn has ended" });
  await Promise.all([first, retry]);
  expect(steers).toBe(1);
  expect(steered.map((m) => [m.id, m.ok, m.reason])).toEqual([
    ["m1", false, "the turn has ended"],
    ["m1", false, "the turn has ended"],
  ]);
  // A refusal is no prompt that waits for the turn's end.
  expect(prompts).toEqual([]);

  // Try again: it goes again, is taken, and a later retry of it is answered as taken without a third send.
  const again = msg("m1");
  await until(() => answers.length == 2);
  answers[1]({ ok: true });
  await again;
  await msg("m1");
  expect(steers).toBe(2);
  expect(steered.slice(2).map((m) => [m.id, m.ok])).toEqual([
    ["m1", true],
    ["m1", true],
  ]);

  // A steer that throws is refused with its reason, and can be tried again.
  await msg("m2");
  expect(steered.at(-1)).toMatchObject({ id: "m2", ok: false, reason: "Codex closed" });
  const m2 = msg("m2");
  await until(() => answers.length == 3);
  answers[2]({ ok: true });
  await m2;
  expect(steered.at(-1)).toMatchObject({ id: "m2", ok: true });

  // No turn runs: refused unsent.
  conn.busy = false;
  await msg("m3");
  expect(steered.at(-1)).toMatchObject({ id: "m3", ok: false, reason: "no turn is running" });
  expect(steers).toBe(4);

  // A prompt that fails is not taken: its retry goes again; one that went is not sent twice.
  await msg("p1", "Fails", false);
  await msg("p1", "Fails", false);
  await msg("p2", "Tighten the opening", false);
  await msg("p2", "Tighten the opening", false);
  expect(prompts).toEqual(["Fails", "Fails", "Tighten the opening"]);

  // A prompt with the id of a steer on its way waits for it: taken, it is that message and goes no more (and if the
  // turn ended meanwhile, the pane hears the agent is idle); refused, it goes, once, however many copies of it waited.
  conn.busy = true;
  const s4 = msg("m4");
  await until(() => answers.length == 4);
  const p4 = msg("m4", "Keep the first sentence", false);
  conn.busy = false;
  const heard = paneEvents.length;
  answers[3]({ ok: true });
  await Promise.all([s4, p4]);
  expect(paneEvents.slice(heard)).toEqual([["doc1", { t: "busy", busy: false }]]);
  conn.busy = true;
  const s5 = msg("m5", "Then the title");
  await until(() => answers.length == 5);
  const p5 = [msg("m5", "Then the title", false), msg("m5", "Then the title", false)];
  answers[4]({ ok: false, reason: "the turn has ended" });
  await Promise.all([s5, ...p5]);
  expect(prompts.slice(3)).toEqual(["Then the title"]);

  // Losing the receipt must not let a second copy reach the agent.
  conn.busy = true;
  const lost = msg("lost");
  await until(() => answers.length === 6);
  answers[5]({ ok: false, unconfirmed: true, reason: "connection lost" });
  await lost;
  await msg("lost");
  expect(answers).toHaveLength(6);
  expect(steered.at(-1)).toMatchObject({ id: "lost", unconfirmed: true });
});

test("a daemon that stops while Codex starts closes it", async () => {
  const codex = scripted();
  const stop = new AbortController();
  stop.abort();
  await expect(openCodexApp(codex.port, { cwd: "/tmp/erga-codex-test", signal: stop.signal })).rejects.toThrow("Codex closed");
  expect(codex.app.closed).toBe(true);
  expect(codex.method("initialize")).toEqual([]);
});

test("Codex opens its thread: resumes the one asked for, starts a new one if that fails, and closes if none starts", async () => {
  const resumed = scripted();
  const h = await openCodexApp(resumed.port, { cwd: CWD, resumeId: "th-old", autoApprove: true, model: "m1", systemPrompt: "Be brief" });
  expect(h.sessionId).toBe("th-old");
  expect(resumed.sent.map((m) => m.method)).toEqual(["initialize", "initialized", "thread/resume"]);
  expect(resumed.method("thread/resume")[0].params).toEqual({
    threadId: "th-old",
    cwd: CWD,
    approvalPolicy: "never",
    model: "m1",
    developerInstructions: "Be brief",
  });
  await h.close();

  const lost = scripted();
  lost.app.fail["thread/resume"] = "no rollout";
  const logs: string[] = [];
  const fresh = await openCodexApp(lost.port, { cwd: CWD, resumeId: "th-old" }, (l) => logs.push(l));
  expect(fresh.sessionId).toBe("th-1");
  expect(lost.method("thread/start")[0].params).toEqual({ cwd: CWD, approvalPolicy: "on-request" });
  expect(logs).toEqual(["codex thread/resume th-old failed, starting a new thread: no rollout"]);
  await fresh.close();

  const broken = scripted();
  broken.app.fail["thread/start"] = "bad model";
  await expect(openCodexApp(broken.port, { cwd: CWD })).rejects.toThrow("bad model");
  expect(broken.app.closed).toBe(true);
});

test("a prompt while a turn runs waits for its end and starts the next turn; each prompt ends with its own turn", async () => {
  const codex = scripted();
  const h = await openCodexApp(codex.port, { cwd: CWD });
  const events: DriverEvent[] = [];
  h.onEvent((e) => events.push(e));
  const ended: string[] = [];
  void h.prompt({ text: "Tighten the opening" }).then(() => ended.push("first"));
  await Bun.sleep(0);
  void h.prompt({ text: "Then the title" }).then(() => ended.push("second"));
  expect(codex.method("turn/start")).toHaveLength(1);
  expect(events).toEqual([{ t: "busy", busy: true }, { t: "held" }]);

  codex.from(completed("another-turn"));
  codex.from({ method: "turn/completed", params: { threadId: "other", turn: { id: "turn-1" } } });
  expect(codex.method("turn/start")).toHaveLength(1);
  // The first turn ends: its prompt ends, and the held one starts the next turn with the pane still busy.
  codex.from(completed("turn-1"));
  await until(() => ended.length == 1);
  expect(ended).toEqual(["first"]);
  expect(codex.method("turn/start").map((m) => (m.params as { input: unknown }).input)).toEqual([
    [{ type: "text", text: "Tighten the opening", text_elements: [] }],
    [{ type: "text", text: "Then the title", text_elements: [] }],
  ]);
  await Bun.sleep(0);
  codex.from(completed("turn-2"));
  await until(() => ended.length == 2);
  expect(events.slice(2)).toEqual([{ t: "turn_done" }, { t: "busy", busy: true }, { t: "busy", busy: false }, { t: "turn_done" }]);
  await h.close();
});

test("a turn that fails to start, or fails, shows its error and ends its prompt", async () => {
  const codex = scripted();
  const h = await openCodexApp(codex.port, { cwd: CWD });
  const events: DriverEvent[] = [];
  h.onEvent((e) => events.push(e));
  codex.app.fail["turn/start"] = "thread is busy";
  await h.prompt({ text: "Tighten the opening" });
  expect(events).toEqual([
    { t: "busy", busy: true },
    { t: "error", text: "Codex didn't start the turn: thread is busy" },
    { t: "busy", busy: false },
    { t: "turn_done" },
  ]);

  delete codex.app.fail["turn/start"];
  events.length = 0;
  const done = h.prompt({ text: "Again" });
  await Bun.sleep(0);
  codex.from(completed("turn-1", { status: "failed", error: { message: "Out of context" } }));
  await done;
  expect(events).toEqual([
    { t: "busy", busy: true },
    { t: "error", text: "Out of context" },
    { t: "busy", busy: false },
    { t: "turn_done" },
  ]);
  await h.close();
});

test("Codex's message shows once whether it streams or comes whole; its reasoning, tools and errors show", async () => {
  const codex = scripted();
  const h = await openCodexApp(codex.port, { cwd: CWD });
  const events: DriverEvent[] = [];
  h.onEvent((e) => events.push(e));
  codex.from({ method: "item/agentMessage/delta", params: { itemId: "a1", delta: "Hel" } });
  codex.from({ method: "item/agentMessage/delta", params: { itemId: "a1", delta: "lo" } });
  codex.from({ method: "item/completed", params: { item: { type: "agentMessage", id: "a1", text: "Hello" } } });
  codex.from({ method: "item/completed", params: { item: { type: "agentMessage", id: "a2", text: "Whole" } } });
  codex.from({ method: "item/started", params: { item: { type: "commandExecution", id: "c1", command: "ls" } } });
  codex.from({ method: "item/completed", params: { item: { type: "commandExecution", id: "c1", command: "ls", status: "failed" } } });
  codex.from({ method: "item/reasoning/summaryTextDelta", params: { delta: "Checking" } });
  const started = (item: object) => codex.from({ method: "item/started", params: { item } });
  started({ type: "fileChange", id: "f1", changes: [{ path: "index.html" }] });
  started({ type: "mcpToolCall", id: "t1", tool: "read_doc", arguments: { path: "notes.md" } });
  started({ type: "webSearch", id: "w1", query: "erga" });
  // An error Codex retries by itself is no error of the turn's; one it doesn't, is.
  codex.from({ method: "error", params: { error: { message: "Reconnecting" }, willRetry: true } });
  codex.from({ method: "error", params: { error: { message: "Rate limited" }, willRetry: false } });
  expect(events).toEqual([
    { t: "text", delta: "Hel" },
    { t: "text", delta: "lo" },
    { t: "text", delta: "Whole" },
    { t: "tool", id: "c1", name: "shell", path: "ls", status: "running" },
    { t: "tool", id: "c1", name: "shell", path: "ls", status: "error", detail: "Failed" },
    { t: "thinking", delta: "Checking" },
    { t: "tool", id: "f1", name: "edit", path: "index.html", status: "running" },
    { t: "tool", id: "t1", name: "read_doc", path: "notes.md", status: "running" },
    { t: "tool", id: "w1", name: "web_search", path: "erga", status: "running" },
    { t: "error", text: "Rate limited" },
  ]);
  await h.close();
});

test("an approval Codex asks for is answered once by its request id; a request the bridge doesn't serve is refused", async () => {
  const codex = scripted();
  const h = await openCodexApp(codex.port, { cwd: CWD });
  const events: DriverEvent[] = [];
  h.onEvent((e) => events.push(e));
  codex.from({
    id: 7,
    method: "item/commandExecution/requestApproval",
    params: { itemId: "c1", command: "rm -rf build", reason: "Clean" },
  });
  expect(events).toEqual([
    {
      t: "tool",
      id: "c1",
      name: "shell",
      path: "rm -rf build",
      status: "asking",
      detail: "Clean",
      call: { tool: "shell", args: { command: "rm -rf build" } },
    },
  ]);
  expect(await h.answer("c1", false)).toBe(true);
  expect(codex.sent.at(-1)).toEqual({ id: 7, result: { decision: "decline" } });
  expect(events.at(-1)).toEqual({ t: "tool", id: "c1", name: "shell", path: "rm -rf build", status: "error", detail: "Denied" });
  expect(await h.answer("c1", true)).toBe(false);

  codex.from({ id: "r8", method: "item/fileChange/requestApproval", params: { itemId: "f1" } });
  expect(await h.answer("f1", true)).toBe(true);
  expect(codex.sent.at(-1)).toEqual({ id: "r8", result: { decision: "accept" } });

  codex.from({ id: 9, method: "item/tool/requestUserInput", params: {} });
  expect(codex.sent.at(-1)).toEqual({ id: 9, error: { code: -32601, message: "erga-bridge does not serve item/tool/requestUserInput" } });
  await h.close();
});

test("when Codex exits, its prompts end, a steer on its way is unconfirmed, and nothing more is sent", async () => {
  const codex = scripted();
  const h = await openCodexApp(codex.port, { cwd: CWD });
  let closed = 0;
  h.onClose(() => closed++);
  const ended: string[] = [];
  void h.prompt({ text: "Tighten the opening" }).then(() => ended.push("first"));
  await Bun.sleep(0);
  void h.prompt({ text: "Then the title" }).then(() => ended.push("held"));
  codex.app.quiet = "turn/steer";
  const steer = h.steer!({ id: "m1", text: "Keep the first sentence" });
  await until(() => codex.method("turn/steer").length);

  codex.exit();
  expect(await steer).toEqual({ ok: false, unconfirmed: true, reason: "Codex exited" });
  await until(() => ended.length == 2);
  expect(h.closed).toBe(true);
  expect(closed).toBe(1);
  expect(await h.steer!({ id: "m2", text: "Late" })).toEqual({ ok: false, reason: "Codex is closed" });
  await expect(h.prompt({ text: "Late" })).rejects.toThrow("Codex is closed");
  expect(codex.method("turn/start")).toHaveLength(1);
});

/** PersonAgents with a bridge for person `ada`, a Codex on doc1 (`hello`), and ada's pane on doc1 (`pane`). */
function personAgents(steerWaitMs?: number, beforeRoute?: () => Promise<void>, broken = false) {
  const platform = fakePlatform({
    agentSettings: async () => ({ missing: "no API keys configured" }),
    directory: {
      route: async (id: string) => {
        await beforeRoute?.();
        return { id, owner: "ada", test: false };
      },
      users: { isAdmin: async () => false },
    },
  });
  const sql = sqliteChat();
  const agents = new TestAgents({ sql, platform, steerWaitMs });
  const at = "http://localhost:4400";
  const got: Record<string, unknown>[] = [];
  const pane: Record<string, unknown>[] = [];
  agents.join(new Request(`${at}/?doc=doc1`, { headers: { "x-erga-login": "ada" } }), (text) =>
    pane.push(JSON.parse(text) as Record<string, unknown>)
  );
  const b = agents.joinBridge(
    { login: "ada", grantId: "g1", label: "Erga Bridge", onlyDoc: null, origin: at },
    (text) => {
      if (broken && JSON.parse(text).type == "prompt") throw Error("closed");
      got.push(JSON.parse(text) as Record<string, unknown>);
    },
    () => {}
  );
  // (The same session each time: the same thread.)
  const hello = (steer: boolean) =>
    b.message(
      JSON.stringify({
        type: "hello",
        id: "cx",
        agent: "codex-app-server",
        label: "Codex",
        doc: "doc1",
        sessionId: "s1",
        ...(steer ? { steer } : {}),
      })
    );
  const event = (ev: object) => b.message(JSON.stringify({ type: "event", doc: "doc1", ev }));
  const steered = (id: string, ok: boolean, reason?: string) =>
    b.message(JSON.stringify({ type: "steered", doc: "doc1", id, ok, ...(reason ? { reason } : {}) }));
  const users = async () => (await agents.conversation("ada", "doc1")).items.flatMap((i) => (i.kind == "user" ? [i.text] : []));
  const steer = (text: string, id: string) => agents.agentPrompt("ada", at, text, null, [], "doc1", "Ada", id, undefined, true);
  const sentToBridge = (id: string) => until(() => got.some((m) => m.type == "prompt" && m.id == id));
  return { agents, sql, platform, at, b, got, pane, hello, event, steered, users, steer, sentToBridge };
}

test("PersonAgents refuses a steer to an agent that can't take one, and marks a lost connection unconfirmed", async () => {
  const { agents, at, got, hello, users, steer } = personAgents();

  // An agent that can't steer: a message during its turn is refused, goes to no one, and is not in the transcript.
  await hello(false);
  expect(await agents.agentPrompt("ada", at, "Tighten the opening", null, [], "doc1", "Ada", "m1")).toEqual({ ok: true });
  expect(await steer("Keep the first sentence", "m2")).toEqual({ ok: false, reason: "Codex can't take a message during its turn" });
  expect(got.filter((m) => m.type == "prompt").map((m) => m.text)).toEqual(["Tighten the opening"]);
  expect(await users()).toEqual(["Tighten the opening"]);

  // The agent goes, by the person disconnecting it or by its bridge's socket closing, while a steer waits for its answer:
  // delivery is uncertain because the agent may have taken the message.
  const disconnects: ((f: ReturnType<typeof personAgents>) => Promise<unknown>)[] = [
    async (f) => expect((await f.agents.disconnectAgent("ada", "doc1", "local:cx")).ok).toBe(true),
    (f) => f.b.close(),
  ];
  for (const disconnect of disconnects) {
    const f = personAgents();
    await f.hello(true);
    await f.event({ t: "busy", busy: true });
    const waiting = f.steer("And the title", "m3");
    await f.sentToBridge("m3");
    await disconnect(f);
    expect(await waiting).toEqual({ ok: false, reason: "the agent disconnected", unconfirmed: true });
    expect(f.got.filter((m) => m.id == "m3")).toHaveLength(1);
  }
});

test("PersonAgents: unconfirmed steers the bridge takes late stay where and in the order sent; one it refuses late, the pane hears", async () => {
  // (A short wait for the bridge's answer: each steer below is unconfirmed before its answer comes.)
  const { agents, pane, hello, event, steered, users, steer, sentToBridge } = personAgents(5);
  const unconfirmed = { ok: false, unconfirmed: true, reason: "the agent hasn't confirmed it yet" } as const;
  await hello(true);
  await event({ t: "busy", busy: true });
  // (The thread the pane shows: its agent's events name it.)
  const thread = pane.find((m) => m.type == "agent")?.thread;
  expect(thread).toBeString();

  // Two taken late (ACP's receipts, after the answer they shaped): each in the transcript once, in the order sent,
  // before that answer; the second goes past the first, sent at the same place.
  const taken = steer("Keep the first sentence", "m2");
  await sentToBridge("m2");
  const takenToo = steer("Keep the examples", "m3");
  await sentToBridge("m3");
  expect(await taken).toEqual(unconfirmed);
  expect(await takenToo).toEqual(unconfirmed);
  expect(await users()).toEqual([]);
  await event({ t: "text", delta: "Kept it." });
  await steered("m2", true);
  await steered("m3", true);
  expect(await users()).toEqual(["Keep the first sentence", "Keep the examples"]);
  expect((await agents.conversation("ada", "doc1")).items.map((i) => i.kind)).toEqual(["user", "user", "assistant"]);

  // Refused late: the pane hears it, scoped to its thread and id; the transcript doesn't have it.
  const refused = steer("And the title", "m4");
  await sentToBridge("m4");
  expect(await refused).toEqual(unconfirmed);
  expect(pane.filter((m) => m.type == "steer-refused")).toEqual([]);
  await steered("m4", false, "the turn has ended");
  expect(pane.filter((m) => m.type == "steer-refused")).toEqual([
    { type: "steer-refused", thread, id: "m4", reason: "the turn has ended" },
  ]);
  expect(await users()).toEqual(["Keep the first sentence", "Keep the examples"]);
});

test("a turn ending during route lookup and a failed socket send both leave the steer unsent", async () => {
  const go = Promise.withResolvers<void>();
  const f = personAgents(20, () => go.promise);
  await f.hello(true);
  await f.event({ t: "busy", busy: true });
  const answer = f.steer("earlier", "old");
  await f.event({ t: "busy", busy: false });
  await f.event({ t: "busy", busy: true });
  go.resolve();
  expect(await answer).toEqual({ ok: false, reason: "no turn is running" });
  expect(f.got.some((m) => m.type == "prompt")).toBe(false);
  const broken = personAgents(20, undefined, true);
  await broken.hello(true);
  await broken.event({ t: "busy", busy: true });
  expect(await broken.steer("never sent", "broken")).toEqual({ ok: false, reason: "the agent is disconnected" });
});

test("late receipts survive hibernation and separate streamed text at the point of each steer", async () => {
  const f = personAgents(5);
  await f.hello(true);
  await f.event({ t: "busy", busy: true });
  await f.event({ t: "text", delta: "a" });
  expect(await f.steer("first", "x")).toMatchObject({ unconfirmed: true });
  await f.b.message(JSON.stringify({ type: "steered", doc: "other", id: "x", ok: true }));
  expect(await f.users()).toEqual([]);
  await f.event({ t: "text", delta: "b" });
  expect(await f.steer("second", "y")).toMatchObject({ unconfirmed: true });
  await f.event({ t: "text", delta: "c" });
  const refused = f.steer("refused", "z");
  await f.sentToBridge("z");
  await f.steered("z", false);
  expect(await refused).toMatchObject({ ok: false });
  const [{ sock_id }] = f.sql.exec<{ sock_id: string }>("SELECT sock_id FROM bridge_sessions");
  const entry = {
    sockId: sock_id,
    info: { login: "ada", grantId: "g1", label: "Erga Bridge", onlyDoc: null, origin: f.at },
    send() {},
    close() {},
  };
  const awake = new PersonAgents({ sql: f.sql, platform: f.platform, sockets: { panels: () => [], bridges: () => [entry] } });
  for (const id of ["x", "y"]) await awake.bridgeMessage(entry, JSON.stringify({ type: "steered", doc: "doc1", id, ok: true }));
  expect(f.sql.exec("SELECT state FROM bridge_steers")).toEqual([{ state: "late" }]);
  expect((await awake.conversation("ada", "doc1")).items.map((i) => "text" in i && i.text)).toEqual(["a", "first", "b", "second", "c"]);
});
