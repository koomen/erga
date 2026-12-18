// Unit tests for the generic ACP stdio driver (bridge/drivers/acp.ts) and
// declarative standalone agent presets (bridge/drivers/presets.ts).

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ALLOW_SESSION_CHOICE, createAcpDriver, permissionChoices } from "../../../bridge/drivers/acp.ts";
import { detectAgents, parseCommandString, resolveAgentPreset } from "../../../bridge/drivers/presets.ts";
import type { DriverEvent } from "../../../bridge/drivers/stdio.ts";
import { ACP_IDLE, acpTurnStep, type AcpTurn, type AcpTurnEvent } from "../../../bridge/drivers/turn.ts";
import { until } from "../../helpers/until.ts";

function writeFakeAcpServer(dir: string, mode: "load" | "resume" | "steering" = "load"): string {
  const script = join(dir, `fake-acp-${mode}.mjs`);
  writeFileSync(
    script,
    `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const out = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
let permCount = 0;
let pendingPerm = null;
let pendingPromptId = null;
// A turn that goes on until the test ends it: "long" starts it. "join" (a second prompt) joins it, and its first
// request is answered at once, as Antigravity does; "finish" (a third) ends it. "refuse" is refused while it goes
// on; session/set_model ends it.
let longId = null;
let joinId = null;
const say = (text) => out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
const end = (id) => out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method == "initialize") {
    return out({ jsonrpc: "2.0", id: msg.id, result: { _meta: { steering: { supported: ${mode == "steering"} } }, protocolVersion: 1, serverInfo: { name: "fake-acp", version: "1.0" } } });
  }
  if (msg.method == "session/load") {
    if (${JSON.stringify(mode)} == "resume") {
      return out({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "session/load not supported" } });
    }
    return out({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId } });
  }
  if (msg.method == "session/resume") {
    return out({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId } });
  }
  if (msg.method == "session/new") {
    const mcpNames = (msg.params?.mcpServers ?? []).map((s) => s.name).join(",");
    return out({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "sess-1:" + mcpNames,
        models: { currentModelId: "m1", availableModels: [{ modelId: "m1", name: "Model One" }, { modelId: "m2", name: "Model Two" }] },
        modes: { currentModeId: "ask", availableModes: [{ id: "ask", name: "Ask" }, { id: "auto", name: "Auto" }] },
      },
    });
  }
  if (msg.method == "session/set_model") {
    if (longId != null) {
      say("Long done");
      end(longId);
      longId = null;
    }
    return out({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
  if (msg.method == "session/set_mode") {
    return out({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
  if (msg.method == "_session/steering") {
    const {sessionId, prompt, _meta} = msg.params;
    if (sessionId !== "sess-1:" || _meta?.steering?.idleBehavior !== "promptRequired" || !longId) return end(msg.id);
    const outcome = prompt[0].text;
    if (outcome === "injected") say("steered");
    return out({ jsonrpc:"2.0", id: msg.id, result:{ outcome } });
  }
  if (msg.method == "session/prompt") {
    const text = (msg.params?.prompt ?? []).map((b) => (b.type == "image" ? "[image:" + b.mimeType + "]" : b.text || "")).join(" ");
    if (text.includes("long")) return void (longId = msg.id);
    if (text == "exit") return process.exit(0);
    if (text == "empty") return out({ jsonrpc: "2.0", id: msg.id, result: {} });
    if (text == "cancel") return out({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled" } });
    if (longId != null && text.includes("join")) {
      end(longId);
      longId = null;
      return void (joinId = msg.id);
    }
    if (joinId != null && text.includes("finish")) {
      say("Joined");
      end(joinId);
      joinId = null;
      return end(msg.id);
    }
    if (longId != null && text.includes("refuse")) {
      return out({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "A prompt is already running" } });
    }
    out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking..." } } } });
    if (text.includes("need-perm")) {
      permCount++;
      const callId = "call-" + permCount;
      pendingPromptId = msg.id;
      pendingPerm = { id: "perm-rpc-" + permCount, callId };
      out({
        jsonrpc: "2.0",
        id: pendingPerm.id,
        method: "session/request_permission",
        params: {
          toolCall: { toolCallId: callId, name: "run_command", title: "Run checks", args: { command: "bun run check" } },
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        },
      });
      return;
    }
    out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "t1", name: "edit_file", args: { path: "index.html" }, status: "in_progress" } } });
    out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" } } });
    out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Echo: " + text } } } });
    return out({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
  if (msg.method === undefined && pendingPerm && msg.id == pendingPerm.id) {
    const outcome = msg.result?.outcome;
    const callId = pendingPerm.callId;
    const pid = pendingPromptId;
    pendingPerm = null;
    pendingPromptId = null;
    out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "tool_call_update", toolCallId: callId, status: outcome?.outcome == "selected" && outcome?.optionId != "deny" ? "completed" : "failed" } } });
    out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Perm:" + (outcome?.optionId || outcome?.outcome) } } } });
    if (pid != null) out({ jsonrpc: "2.0", id: pid, result: { stopReason: "end_turn" } });
    return;
  }
  if (msg.method == "session/close") {
    out({ jsonrpc: "2.0", id: msg.id, result: {} });
    process.exit(0);
  }
});
`
  );
  return script;
}

test("ACP driver handles initialize, mcpServers, streaming, permission choices, allow-all-session, setModel, and session/load + session/resume", async () => {
  const dir = mkdtempSync(join(tmpdir(), "erga-acp-test-"));
  const loadScript = writeFakeAcpServer(dir, "load");
  const resumeScript = writeFakeAcpServer(dir, "resume");

  try {
    const driver = createAcpDriver({ id: "fake", label: "Fake ACP", command: process.execPath, args: [loadScript] });
    const handle = await driver.open({
      cwd: dir,
      mcpServers: [{ name: "erga", command: "erga-bridge", args: ["mcp"] }],
    });
    expect(handle.sessionId).toBe("sess-1:erga");
    expect(handle.model).toBe("m1");
    expect(handle.models.map((m) => m.id)).toEqual(["m1", "m2"]);

    const events: DriverEvent[] = [];
    handle.onEvent((ev) => events.push(ev));

    // Normal streaming turn: thought + tool_call + tool_call_update + text + busy + turn_done.
    await handle.prompt({ text: "hello world" });
    expect(events.some((e) => e.t == "thinking" && e.delta == "Thinking...")).toBe(true);
    expect(events.some((e) => e.t == "tool" && e.name == "edit_file" && e.path == "index.html" && e.status == "done")).toBe(true);
    expect(events.some((e) => e.t == "text" && e.delta == "Echo: hello world")).toBe(true);
    expect(events.at(-1)).toEqual({ t: "turn_done" });

    // Image attachment sends inline image block AND saved file path note when path is present.
    events.length = 0;
    await handle.prompt({
      text: "check",
      attachments: [{ name: "shot.png", type: "image/png", kind: "image", data: "QUFB", path: "/tmp/shot.png" }],
    });
    expect(
      events.some((e) => e.t == "text" && e.delta == "Echo: check [image:image/png] Attached image: shot.png (saved at /tmp/shot.png)")
    ).toBe(true);

    // Permission prompt -> structured choices including Allow all (session).
    events.length = 0;
    const p1 = handle.prompt({ text: "need-perm 1" });
    await until(() => events.some((e) => e.t == "tool" && e.status == "asking"));
    const ask = events.find((e) => e.t == "tool" && e.status == "asking");
    expect(ask?.t == "tool" && ask.choices?.map((c) => c.label)).toEqual(["Deny", "Allow once", "Allow all (session)"]);
    expect(await handle.answer(ask!.t == "tool" ? ask!.id : "", true, ALLOW_SESSION_CHOICE)).toBe(true);
    await p1;
    expect(events.some((e) => e.t == "text" && e.delta == "Perm:allow_once")).toBe(true);

    // Subsequent permission in the same session auto-approves immediately without emitting asking.
    events.length = 0;
    await handle.prompt({ text: "need-perm 2" });
    expect(events.some((e) => e.t == "tool" && e.status == "asking")).toBe(false);
    expect(events.some((e) => e.t == "text" && e.delta == "Perm:allow_once")).toBe(true);

    // Model switch updates current model.
    expect(await handle.setModel?.("m2")).toBe(true);
    expect(handle.model).toBe("m2");

    await handle.close();

    // Standard ACP session/load restores the exact sessionId.
    const loaded = await driver.open({ cwd: dir, resumeId: "saved-session-99" });
    expect(loaded.sessionId).toBe("saved-session-99");
    await loaded.close();

    // Fallback to session/resume when an agent does not implement session/load.
    const resumeDriver = createAcpDriver({ id: "fake-r", label: "Fake Resume", command: process.execPath, args: [resumeScript] });
    const resumed = await resumeDriver.open({ cwd: dir, resumeId: "agy-session-42" });
    expect(resumed.sessionId).toBe("agy-session-42");
    await resumed.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a message during a turn steers it: the agent stays at work until the last prompt is answered", async () => {
  const dir = mkdtempSync(join(tmpdir(), "erga-acp-steer-"));
  try {
    const driver = createAcpDriver({ id: "fake", label: "Fake ACP", command: process.execPath, args: [writeFakeAcpServer(dir)] });
    const handle = await driver.open({ cwd: dir });
    const events: DriverEvent[] = [];
    handle.onEvent((ev) => events.push(ev));
    const kinds = () =>
      events.flatMap((e) =>
        e.t == "busy" ? [`busy ${e.busy}`] : e.t == "text" ? [e.delta] : e.t == "thinking" || e.t == "tool" ? [] : [e.t]
      );
    let answered = 0;
    const count = () => void answered++;

    // The agent answers the first prompt's request the moment the second comes: the turn has not ended.
    void handle.prompt({ text: "long" }).then(count);
    void handle.prompt({ text: "join" }).then(count);
    await until(() => answered == 1);
    expect(kinds()).toEqual(["busy true"]);
    await handle.prompt({ text: "finish" });
    await until(() => answered == 2);
    expect(kinds()).toEqual(["busy true", "Joined", "busy false", "turn_done"]);

    // An agent that refuses a prompt while it works: the handle keeps it, with no error, and sends it at the turn's end.
    events.length = 0;
    void handle.prompt({ text: "long" });
    const kept = handle.prompt({ text: "refuse this" });
    await until(() => events.some((e) => e.t == "held"));
    expect(kinds()).toEqual(["busy true", "held"]);
    expect(await handle.setModel?.("m2")).toBe(true);
    await kept;
    expect(kinds()).toEqual(["busy true", "held", "Long done", "Echo: refuse this", "busy false", "turn_done"]);
    await handle.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an ACP agent advertising steering gets only a running-turn request, never another prompt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "erga-acp-native-"));
  const handle = await createAcpDriver({
    id: "fake",
    label: "Fake",
    command: process.execPath,
    args: [writeFakeAcpServer(dir, "steering")],
  }).open({ cwd: dir });
  const events: DriverEvent[] = [];
  handle.onEvent((e) => events.push(e));
  const steer = (text: string) => handle.steer!({ id: text, text });
  try {
    const first = handle.prompt({ text: "long" });
    expect((await steer("promptRequired")).ok).toBe(false);
    expect((await steer("failed")).ok).toBe(false);
    expect(await steer("unexpected")).toMatchObject({ ok: false, unconfirmed: true });
    expect(await steer("injected")).toEqual({ ok: true });
    expect(events).toEqual([
      { t: "busy", busy: true },
      { t: "text", delta: "steered" },
    ]);
    await handle.setModel?.("m2");
    await first;
    expect(events.filter((e) => e.t === "turn_done")).toHaveLength(1);
  } finally {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an explicit ACP steer goes now, waits for its own answer and never replays a refusal", async () => {
  const dir = mkdtempSync(join(tmpdir(), "erga-acp-send-"));
  const driver = createAcpDriver({ id: "fake", label: "Fake ACP", command: process.execPath, args: [writeFakeAcpServer(dir)] });
  const handle = await driver.open({ cwd: dir });
  const events: DriverEvent[] = [];
  handle.onEvent((e) => events.push(e));
  const steer = (text: string) => handle.steer!({ id: text, text });
  try {
    expect((await steer("idle")).ok).toBe(false);
    const first = handle.prompt({ text: "long" });
    let confirmed = false;
    const join = steer("join").then((answer) => {
      confirmed = true;
      return answer;
    });
    await first; // The fake answers the first request only when the steer reaches it.
    expect(confirmed).toBe(false);
    expect(events).toEqual([{ t: "busy", busy: true }]);
    const finish = await steer("finish");
    expect(finish.ok).toBe(true);
    expect(await join).toEqual(finish);
    expect(events).toEqual([{ t: "busy", busy: true }, { t: "text", delta: "Joined" }, { t: "busy", busy: false }, { t: "turn_done" }]);

    events.length = 0;
    const next = handle.prompt({ text: "long" });
    expect(await steer("refuse")).toEqual({ ok: false, reason: "A prompt is already running" });
    expect(await steer("empty")).toMatchObject({ ok: false, unconfirmed: true });
    expect(await steer("cancel")).toMatchObject({ ok: false, unconfirmed: true });
    expect(events).toEqual([{ t: "busy", busy: true }]);
    await handle.setModel?.("m2");
    await next;
    expect(events).toEqual([{ t: "busy", busy: true }, { t: "text", delta: "Long done" }, { t: "busy", busy: false }, { t: "turn_done" }]);

    // A normal prompt is already waiting. The explicit steer still reaches the agent now, and sees it disconnect.
    const pending = handle.prompt({ text: "long" });
    const held = handle.prompt({ text: "refuse this" });
    await until(() => events.some((e) => e.t == "held"));
    expect(await steer("exit")).toEqual({ ok: false, reason: "ACP process exited unexpectedly", unconfirmed: true });
    await Promise.all([pending, held]);
    expect((await steer("after exit")).ok).toBe(false);
  } finally {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the ACP turn: prompts in flight are counted, a refused one waits for the turn's end, and a failed one alone is an error", () => {
  type P = string;
  const walk = (events: AcpTurnEvent<P>[]) => {
    let t: AcpTurn<P> = ACP_IDLE;
    return events.map((ev) => {
      const [n, fx] = acpTurnStep(t, ev);
      t = n;
      const state = n.at == "idle" ? "idle" : `working ${n.inFlight}${n.held.length ? ` held ${n.held.join(",")}` : ""}`;
      return [
        state,
        ...fx.map((f) => (f.do == "send" ? `send ${f.prompt}${f.alone ? "" : " steer"}` : f.do == "busy" ? `busy ${f.busy}` : f.do)),
      ].join(" | ");
    });
  };
  const prompt = (p: P): AcpTurnEvent<P> => ({ on: "prompt", prompt: p });
  const ok = (p: P, alone = false): AcpTurnEvent<P> => ({ on: "answered", prompt: p, error: null, alone });
  const failed = (p: P, alone = false): AcpTurnEvent<P> => ({ on: "answered", prompt: p, error: "no", alone });
  expect(walk([prompt("a"), prompt("b"), ok("a", true), ok("b")])).toEqual([
    "working 1 | busy true | send a",
    "working 2 | send b steer",
    "working 1 | settled",
    "idle | settled | busy false | turn_done",
  ]);
  // Refused while the agent works: kept, with the prompts sent after it, in order; each goes alone at a turn's end.
  expect(walk([prompt("a"), prompt("b"), failed("b"), prompt("c"), ok("a", true), ok("b", true), ok("c", true)])).toEqual([
    "working 1 | busy true | send a",
    "working 2 | send b steer",
    "working 1 held b | held",
    "working 1 held b,c | held",
    "working 1 held c | settled | send b",
    "working 1 | settled | send c",
    "idle | settled | busy false | turn_done",
  ]);
  // The refusal came after the turn ended: the prompt goes at once.
  expect(walk([prompt("a"), prompt("b"), ok("a", true), failed("b")])).toEqual([
    "working 1 | busy true | send a",
    "working 2 | send b steer",
    "working 1 | settled",
    "working 1 | held | send b",
  ]);
  // A prompt that fails alone is an error, and the turn ends.
  expect(walk([prompt("a"), failed("a", true), ok("a")])).toEqual([
    "working 1 | busy true | send a",
    "idle | error | settled | busy false | turn_done",
    "idle",
  ]);
});

test("permissionChoices orders Deny, Allow, Always and appends Allow all (session)", () => {
  const choices = permissionChoices([
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "always", name: "Always allow", kind: "allow_always" },
    { optionId: "deny", name: "Deny", kind: "reject_once" },
  ]);
  expect(choices.map((c) => [c.id, c.label, c.kind])).toEqual([
    ["deny", "Deny", "deny"],
    ["allow", "Allow once", "allow"],
    ["always", "Always allow", "always"],
    [ALLOW_SESSION_CHOICE, "Allow all (session)", "always"],
  ]);
});

test("presets resolve direct binaries, bunx adapters, aliases, and custom --acp commands", () => {
  expect(parseCommandString(`my-agent --flag "two words" 'three words'`)).toEqual(["my-agent", "--flag", "two words", "three words"]);

  const fakeWhich = (bins: Record<string, string>) => (b: string) => bins[b] ?? null;

  const agy = resolveAgentPreset({ agent: "agy" }, fakeWhich({ agy: "/usr/local/bin/agy" }));
  expect(agy).toMatchObject({
    id: "antigravity",
    label: "Antigravity",
    command: "/usr/local/bin/agy",
    args: ["acp"],
    addDirFlag: "--add-dir",
  });

  const claude = resolveAgentPreset({ agent: "claude" }, fakeWhich({ claude: "/bin/claude", bunx: "/bin/bunx" }));
  expect(claude).toMatchObject({ id: "claude-code", command: "/bin/bunx", args: ["@agentclientprotocol/claude-agent-acp"] });

  const detected = detectAgents(fakeWhich({ codex: "/bin/codex", bunx: "/bin/bunx", opencode: "/bin/opencode" }));
  expect(detected.filter((d) => d.available).map((d) => [d.id, d.via])).toEqual([
    ["codex", "bunx"],
    ["opencode", "direct"],
  ]);

  const custom = resolveAgentPreset({ acp: `"/opt/my agent" --acp --verbose` }, fakeWhich({}));
  expect(custom).toMatchObject({ command: "/opt/my agent", args: ["--acp", "--verbose"] });
});
