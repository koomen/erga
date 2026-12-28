// A message sent while the agent works, on the bridge.
// - Codex through its app server (bridge/drivers/codex-app.ts), against a scripted app server: a steer goes into the
//   turn that runs, by that turn's id and with the pane's message id, and is ok only on the app server's answer with
//   exactly that turn's id; a turn that moved on refuses it. Its thread's start and resume, prompts held for the turn's
//   end, failed turns, streamed text, reasoning, tools, errors, approvals and its exit, too.
// - The daemon (bridge/core/deliveries.ts): one message id reaches the agent once; one that comes as the turn ends starts
//   the next. (What the server keeps until then: tests/unit/agents/waiting.test.ts.)

import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openCodexApp, type CodexPort } from "../../../bridge/drivers/codex-app";
import { Deliveries, deliverPrompt, deliveryStep, type DeliveryEffect, type Sent } from "../../../bridge/core/deliveries";
import type { AgentConnection } from "../../../bridge/core/daemon-types";
import type { DriverEvent, Outcome } from "../../../bridge/drivers/stdio";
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
  expect(await h.steer!({ id: "m-2", text: "Keep the first sentence exactly as it is." })).toEqual({ ok: true, waiting: true });
  expect(codex.method("turn/steer").at(-1)?.params).toEqual({
    threadId: "th-1",
    input: [{ type: "text", text: "Keep the first sentence exactly as it is.", text_elements: [] }],
    expectedTurnId: "turn-1",
    clientUserMessageId: "m-2",
  });
  // The step under way ends, and the turn reads the message.
  const read = { type: "userMessage", id: "item-2", clientId: "m-2", content: [] };
  codex.from({ method: "item/completed", params: { threadId: "th-1", turnId: "turn-1", item: read } });
  expect(events.splice(1)).toEqual([{ t: "read", id: "m-2" }]);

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

test("the daemon gives one message id to its agent once, into the turn or as the next one, and says when the agent can't take it", async () => {
  const answers: ((r: Outcome) => void)[] = [];
  const prompts: string[] = [];
  const steered: Record<string, unknown>[] = [];
  const agent = {
    steer: () => new Promise<Outcome>((r) => answers.push(r)),
    prompt: async ({ text }: { text: string }) => void prompts.push(text),
  };
  const conn = {
    id: "cx",
    label: "Codex",
    docId: "doc1",
    cwd: mkdtempSync(join(tmpdir(), "erga-deliver-")),
    attached: true,
    busy: true,
    handle: agent,
    delivered: new Deliveries(),
    client: { working: ["doc1"], send: (m: Record<string, unknown>) => steered.push(m) },
  } as unknown as AgentConnection;
  const io = { mount: () => undefined, event: () => {}, log: () => {} };
  const files = [{ kind: "text" as const, name: "notes.txt", mimeType: "text/plain", data: "Notes", size: 5 }];
  const saved = () => readdirSync(join(conn.cwd, ".erga-attachments")).filter((f) => f.endsWith(".txt")).length;
  const give = (id: string, on = conn) =>
    deliverPrompt(on, { type: "prompt", doc: "doc1", text: `Text ${id}`, context: null, files, id, steer: true }, io);
  const heard = () => steered.splice(0).map((m) => [m.id, m.ok, m.unconfirmed ?? m.waiting ?? (m.busy && "busy")]);

  // It works and refuses: Erga keeps the message, and offers it again. A retry on its way shares the answer.
  const twice = [give("m1"), give("m1")];
  await until(() => answers.length == 1);
  answers[0]({ ok: false, reason: "the turn is starting" });
  await Promise.all(twice);
  expect(saved()).toBe(0);
  expect(heard()).toEqual([
    ["m1", false, "busy"],
    ["m1", false, "busy"],
  ]);
  const again = give("m1");
  await until(() => answers.length == 2);
  answers[1]({ ok: true, waiting: true });
  await again;
  await give("m1");
  expect(heard()).toEqual([
    ["m1", true, true],
    ["m1", true, true],
  ]);

  // A lost answer: the agent may have it, so a second copy never goes.
  const lost = give("m2");
  await until(() => answers.length == 3);
  answers[2]({ ok: false, unconfirmed: true, reason: "connection lost" });
  await lost;
  await give("m2");
  expect(heard()).toEqual([
    ["m2", false, true],
    ["m2", false, true],
  ]);
  expect([answers.length, prompts]).toEqual([3, []]);

  // The turn ends before the agent has it: it starts the next one, once.
  const late = give("m3");
  await until(() => answers.length == 4);
  conn.busy = false;
  answers[3]({ ok: false, reason: "the turn has ended" });
  await late;
  await give("m3");
  expect(prompts).toEqual(["Text m3"]);
  expect(saved()).toBe(3);
  expect(heard()).toEqual([
    ["m3", true, undefined],
    ["m3", true, undefined],
  ]);

  // An agent that takes nothing during its turn: not now, and then as the next turn.
  const plain = { ...conn, busy: true, handle: { prompt: agent.prompt } } as unknown as AgentConnection;
  await give("m4", plain);
  expect(heard()).toEqual([["m4", false, "busy"]]);
  plain.busy = false;
  await give("m4", plain);
  expect([prompts, heard()]).toEqual([["Text m3", "Text m4"], [["m4", true, undefined]]]);

  // An agent with no document of its own, at work for doc1: a message from doc2 goes into that turn, so doc2 shows it.
  const events: unknown[] = [];
  const client = { ...conn.client, sendEvent: (...ev: unknown[]) => events.push(ev) };
  const all = { ...conn, docId: null, activeDocId: "doc1", busy: true, client } as unknown as AgentConnection;
  const other = deliverPrompt(all, { type: "prompt", doc: "doc2", text: "Hi", context: null, id: "m5", steer: true }, io);
  await until(() => answers.length == 5);
  answers[4]({ ok: true });
  await other;
  expect([all.activeDocId, events]).toEqual(["doc2", [["doc2", { t: "busy", busy: true }]]]);
  rmSync(conn.cwd, { recursive: true });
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

  // (Asked in another thread of the bridge's own server, a subagent's: nobody else can answer it.)
  codex.from({ id: "r8", method: "item/fileChange/requestApproval", params: { threadId: "th-sub", itemId: "f1" } });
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
