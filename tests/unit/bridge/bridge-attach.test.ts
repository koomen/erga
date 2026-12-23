// Unit tests for attach-self (connecting a running terminal agent to Erga):
// - Pure caller detection, refusal (never silent duplicate), --new escape hatch, truthful naming
// - Pure JSONL transcript mirror (mirrorStep) for Claude Code, Antigravity, and Codex,
//   mirroring BOTH pane-originated turns (deduped) and terminal-typed turns (with user bubble)
// - Pure waiter state machine (waiterStep) and explicit `erga-bridge reply` fallback
// - ErgaDaemon end-to-end: live JSONL tailing, hc/antigravity/codex/waiter delivery,
//   terminal-typed turn mirroring, detach without killing terminal, terminal exit detection,
//   daemon restart never respawning ACP duplicates, and CLI --help / refusal exit code 1.

import { expect, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import {
  attachConnectionId,
  canRestoreAttachedTarget,
  decideConnectCaller,
  encodeClaudeProjectDir,
  findAntigravityTranscript,
  findClaudeTranscript,
  findCodexTranscript,
  formatAttachLabel,
  sanitizeAttachForDisk,
  type AttachTarget,
} from "../../../bridge/attach/detect.ts";
import {
  createAttachedHandle,
  defaultAttachIO,
  hcSendEnv,
  INITIAL_WAITER_STATE,
  waiterStep,
  type AttachIO,
} from "../../../bridge/attach/driver.ts";
import { INITIAL_MIRROR_STATE, mirrorStep, type MirrorState } from "../../../bridge/attach/transcript.ts";
import { TestAgents } from "../../helpers/person-agents.ts";
import { ErgaDaemon } from "../../../bridge/core/daemon.ts";
import { HC_TERMINAL_IDENTITY_VARS, saveAttachmentsToDisk, withoutHcTerminalIdentity } from "../../../bridge/core/daemon-io.ts";
import type { AgentDriver, DriverEvent } from "../../../bridge/drivers/stdio.ts";
import { bridgeHome, docOf, fakeErga, noopWatch } from "../../helpers/erga-doc.ts";
import { objectSql } from "../../helpers/memory-sql.ts";
import { fakePlatform } from "../../helpers/platform.ts";
import { until } from "../../helpers/until.ts";

// ---------------------------------------------------------------- 1. Caller detection, refusal, truthful naming

test("decideConnectCaller attaches Claude Code, Antigravity, and Codex by default, respects --new, and never spawns silent duplicates", () => {
  const cwd = "/tmp/erga-repo";

  // Plain human shell -> spawn standalone ACP as before.
  expect(decideConnectCaller({ env: {}, cwd, flags: {} })).toEqual({ kind: "spawn" });

  // Claude Code inside hc -> attaches via hc with truthful hc terminal name.
  const ccHc = decideConnectCaller({
    env: {
      CLAUDECODE: "1",
      CLAUDE_CODE_SESSION_ID: "cc-sess-1",
      CLAUDE_PID: "4242",
      HC_TERMINAL_ID: "t1",
      HC_TERMINAL_SOCKET: "/tmp/hc.sock",
    },
    cwd,
    flags: {},
    hcInfo: { address: "t1", name: "manager", state: "live", exitCode: null, pid: 4242 },
  });
  expect(ccHc.kind).toBe("attach");
  if (ccHc.kind == "attach") {
    expect([ccHc.target.agent, ccHc.target.delivery, ccHc.target.label, ccHc.target.hcTerminalId, ccHc.target.hcSocket]).toEqual([
      "claude-code",
      "hc",
      "Claude Code (manager)",
      "t1",
      "/tmp/hc.sock",
    ]);
  }

  // Claude Code outside hc -> falls back to waking background waiter with folder name; --label overrides.
  const ccWaiter = decideConnectCaller({
    env: { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "cc-sess-2" },
    cwd,
    flags: {},
  });
  expect(ccWaiter.kind == "attach" && [ccWaiter.target.delivery, ccWaiter.target.label]).toEqual(["waiter", "Claude Code (erga-repo)"]);

  const ccLabeled = decideConnectCaller({
    env: { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "cc-sess-2" },
    cwd,
    flags: { label: "Chief" },
  });
  expect(ccLabeled.kind == "attach" && ccLabeled.target.label).toBe("Chief");

  // --new inside Claude Code explicitly spawns a separate ACP agent.
  expect(decideConnectCaller({ env: { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "cc-sess-1" }, cwd, flags: { new: true } })).toEqual({
    kind: "spawn",
  });

  // Mismatched --agent inside Claude Code without --new -> refuse (never silent duplicate).
  const mismatch = decideConnectCaller({
    env: { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "cc-sess-1" },
    cwd,
    flags: { agent: "antigravity" },
  });
  expect(mismatch.kind).toBe("refuse");
  if (mismatch.kind == "refuse") expect(mismatch.error).toContain("--new");

  // Matching --agent claude inside Claude Code -> attaches cleanly.
  expect(decideConnectCaller({ env: { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "cc-sess-1" }, cwd, flags: { agent: "claude" } }).kind).toBe(
    "attach"
  );

  // Claude Code with stripped env (no session id, no hc, no pid) -> refuses instead of spawning duplicate.
  expect(decideConnectCaller({ env: { CLAUDECODE: "1" }, cwd, flags: {} }).kind).toBe("refuse");

  // Antigravity with full env -> attaches natively; missing CSRF token -> refuses.
  const agy = decideConnectCaller({
    env: {
      ANTIGRAVITY_AGENT: "1",
      ANTIGRAVITY_CONVERSATION_ID: "conv-abc",
      ANTIGRAVITY_LS_ADDRESS: "localhost:60033",
      ANTIGRAVITY_CSRF_TOKEN: "secret-tok",
      HC_TERMINAL_ID: "t9",
    },
    cwd,
    flags: {},
    hcInfo: { address: "t9", name: "attach-self", state: "live" },
  });
  expect(agy.kind == "attach" && [agy.target.agent, agy.target.delivery, agy.target.label]).toEqual([
    "antigravity",
    "antigravity",
    "Antigravity (attach-self)",
  ]);
  expect(
    decideConnectCaller({
      env: { ANTIGRAVITY_AGENT: "1", ANTIGRAVITY_CONVERSATION_ID: "conv-abc", ANTIGRAVITY_LS_ADDRESS: "localhost:60033" },
      cwd,
      flags: {},
    }).kind
  ).toBe("refuse");

  // Codex with thread id -> attaches via codex queue; sandbox without thread id -> refuses.
  const codex = decideConnectCaller({
    env: { CODEX_THREAD_ID: "01a23255-thread" },
    cwd,
    flags: {},
  });
  expect(codex.kind == "attach" && [codex.target.agent, codex.target.delivery, codex.target.label]).toEqual([
    "codex",
    "codex",
    "Codex (erga-repo)",
  ]);
  expect(decideConnectCaller({ env: { CODEX_SANDBOX: "read-only" }, cwd, flags: {} }).kind).toBe("refuse");

  // Persistence safety: csrfToken stripped from disk; Antigravity/waiter never respawn on restart.
  if (agy.kind == "attach" && ccHc.kind == "attach" && ccWaiter.kind == "attach" && codex.kind == "attach") {
    expect(sanitizeAttachForDisk(agy.target).csrfToken).toBeUndefined();
    expect(canRestoreAttachedTarget(sanitizeAttachForDisk(agy.target))).toBe(false);
    expect(canRestoreAttachedTarget(ccWaiter.target)).toBe(false);
    expect(canRestoreAttachedTarget(ccHc.target)).toBe(true);
    expect(canRestoreAttachedTarget(codex.target)).toBe(true);
    expect(attachConnectionId(ccHc.target)).toBe(attachConnectionId(ccHc.target));
    expect(formatAttachLabel("claude-code", { hcName: "manager", cwd })).toBe("Claude Code (manager)");
  }
});

test("transcript path helpers locate Claude Code, Antigravity, and Codex JSONL files", () => {
  const root = mkdtempSync("/tmp/erga-attach-paths-");
  try {
    const cwd = join(root, "my.project");
    mkdirSync(cwd, { recursive: true });
    const claudeHome = join(root, ".claude");
    const claudeFile = join(claudeHome, "projects", encodeClaudeProjectDir(cwd), "sess-123.jsonl");
    mkdirSync(join(claudeHome, "projects", encodeClaudeProjectDir(cwd)), { recursive: true });
    writeFileSync(claudeFile, "");
    expect(findClaudeTranscript("sess-123", cwd, claudeHome)).toBe(claudeFile);

    const agyHome = join(root, ".agy");
    const agyDir = join(agyHome, "brain", "conv-77", ".system_generated", "logs");
    mkdirSync(agyDir, { recursive: true });
    writeFileSync(join(agyDir, "transcript.jsonl"), "");
    expect(findAntigravityTranscript("conv-77", agyHome)).toBe(join(agyDir, "transcript.jsonl"));
    writeFileSync(join(agyDir, "transcript_full.jsonl"), "");
    expect(findAntigravityTranscript("conv-77", agyHome)).toBe(join(agyDir, "transcript_full.jsonl"));

    const codexHome = join(root, ".codex");
    const codexDir = join(codexHome, "sessions", "2026", "12", "02");
    mkdirSync(codexDir, { recursive: true });
    const rollout = join(codexDir, "rollout-2026-12-02T08-00-00-thread-xyz.jsonl");
    writeFileSync(rollout, "");
    expect(findCodexTranscript("thread-xyz", codexHome)).toBe(rollout);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 2. Pure JSONL mirror (pane turns AND terminal-typed turns)

function runLines(agent: "claude-code" | "antigravity" | "codex", start: MirrorState, lines: unknown[]) {
  let state = start;
  const events = [];
  for (const obj of lines) {
    const res = mirrorStep(state, { on: "line", agent, raw: typeof obj == "string" ? obj : JSON.stringify(obj) });
    state = res.state;
    events.push(...res.events);
  }
  return { state, events };
}

test("mirrorStep (Claude Code): deduplicates pane prompt, mirrors terminal-typed turns, tracks tools, and skips compaction meta", () => {
  // Turn 1: pane-originated prompt -> user bubble NOT duplicated; tools normalized; ends on end_turn; turn_duration idempotent.
  const s0 = mirrorStep(INITIAL_MIRROR_STATE, {
    on: "pane_prompt",
    rawText: "What's our codename?",
    deliveredText: "[erga-pane] What's our codename?",
  }).state;

  const t1 = runLines("claude-code", s0, [
    { type: "user", message: { role: "user", content: "[erga-pane] What's our codename?" } },
    { type: "assistant", message: { stop_reason: "tool_use", content: [{ type: "thinking", thinking: "Checking file" }] } },
    {
      type: "assistant",
      message: {
        stop_reason: "tool_use",
        content: [{ type: "tool_use", id: "tu-1", name: "Edit", input: { file_path: "index.html" } }],
      },
    },
    { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-1", is_error: false }] } },
    {
      type: "assistant",
      message: { stop_reason: "end_turn", content: [{ type: "text", text: "Codename is CORAL-742." }] },
    },
    { type: "system", subtype: "turn_duration", durationMs: 1200 },
  ]);
  expect(t1.events).toEqual([
    { t: "thinking", delta: "Checking file" },
    { t: "tool", id: "tu-1", name: "edit", path: "index.html", status: "running" },
    { t: "tool", id: "tu-1", name: "edit", path: "index.html", status: "done" },
    { t: "text", delta: "Codename is CORAL-742." },
    { t: "busy", busy: false },
    { t: "turn_done" },
  ]);

  // Compaction boundary + synthetic continuation message -> ignored cleanly.
  const comp = runLines("claude-code", t1.state, [
    { type: "system", subtype: "compact_boundary" },
    { type: "user", message: { role: "user", content: "This session is being continued from a previous conversation..." } },
    { type: "user", isMeta: true, message: { role: "user", content: "<local-command-caveat>x</local-command-caveat>" } },
  ]);
  expect(comp.events).toEqual([]);

  // Turn 2: typed directly in the terminal -> user bubble IS mirrored into the document's pane!
  const t2 = runLines("claude-code", comp.state, [
    { type: "user", message: { role: "user", content: "Run the tests too" } },
    {
      type: "assistant",
      message: {
        stop_reason: "tool_use",
        content: [{ type: "tool_use", id: "tu-2", name: "Bash", input: { command: "bun run check" } }],
      },
    },
    { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-2", is_error: true }] } },
    // Typed in the terminal while the turn ran.
    { type: "attachment", attachment: { type: "queued_command", commandMode: "prompt", prompt: "Only the unit tests" } },
    { type: "assistant", message: { stop_reason: "end_turn", content: [{ type: "text", text: "One test failed." }] } },
  ]);
  expect(t2.events).toEqual([
    { t: "user", text: "Run the tests too" },
    { t: "busy", busy: true },
    { t: "tool", id: "tu-2", name: "run_command", path: "bun run check", status: "running" },
    { t: "tool", id: "tu-2", name: "run_command", path: "bun run check", status: "error" },
    { t: "user", text: "Only the unit tests" },
    { t: "text", delta: "One test failed." },
    { t: "busy", busy: false },
    { t: "turn_done" },
  ]);

  // Esc in the terminal ends the turn: it is no message, and what waits for the turn's end can go.
  const t3 = runLines("claude-code", t2.state, [
    { type: "user", message: { role: "user", content: "Again" } },
    { type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } },
  ]);
  expect(t3.events.slice(2)).toEqual([{ t: "busy", busy: false }, { t: "turn_done" }]);
});

test("mirrorStep (Antigravity): mirrors terminal-typed turns, unwraps USER_REQUEST and quoted tool args, deduplicates pane prompts", () => {
  // Terminal-typed turn wrapped in <USER_REQUEST>
  const t1 = runLines("antigravity", INITIAL_MIRROR_STATE, [
    {
      step_index: 10,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      content: "<USER_REQUEST>\nUpdate the title\n</USER_REQUEST>\n<ADDITIONAL_METADATA>now</ADDITIONAL_METADATA>",
    },
    {
      step_index: 11,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      thinking: "Inspecting index.html",
      tool_calls: [{ name: "edit_file", args: { Path: '"index.html"' } }],
    },
    { step_index: 12, source: "MODEL", type: "GENERIC", status: "DONE", content: "Made 1 replacement" },
    {
      step_index: 13,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      content: "Updated the title.",
    },
  ]);
  expect(t1.events).toEqual([
    { t: "user", text: "Update the title" },
    { t: "busy", busy: true },
    { t: "thinking", delta: "Inspecting index.html" },
    { t: "tool", id: "agy-11-0", name: "edit_file", path: "index.html", status: "running" },
    { t: "tool", id: "agy-11-0", name: "edit_file", path: "index.html", status: "done" },
    { t: "text", delta: "Updated the title." },
    { t: "busy", busy: false },
    { t: "turn_done" },
  ]);

  // Pane-originated turn delivered via `agy agentapi send-message` -> deduped (no duplicate user bubble).
  const s1 = mirrorStep(t1.state, {
    on: "pane_prompt",
    rawText: "Check status",
    deliveredText: "[erga-pane] Check status",
  }).state;
  // A second message, into the turn: the agent has read it when its echo comes.
  const s2 = { ...s1, steers: [{ id: "m-2", text: "[erga-pane] And the title" }] };
  const t2 = runLines("antigravity", s2, [
    { step_index: 14, source: "AGENT", type: "SYSTEM_MESSAGE", status: "DONE", content: "[erga-pane] Check status" },
    { step_index: 15, source: "AGENT", type: "SYSTEM_MESSAGE", status: "DONE", content: "[erga-pane] And the title" },
    { step_index: 16, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "All green." },
  ]);
  expect(t2.events).toEqual([{ t: "read", id: "m-2" }, { t: "text", delta: "All green." }, { t: "busy", busy: false }, { t: "turn_done" }]);
});

test("mirrorStep (Codex): mirrors terminal-typed turns, normalizes exec tool calls, skips AGENTS.md bootstrap, handles fallback last_agent_message", () => {
  // Terminal-typed turn with tool call + response_item assistant reply + task_complete (no duplicate text).
  const t1 = runLines("codex", INITIAL_MIRROR_STATE, [
    { type: "event_msg", payload: { type: "task_started" } },
    {
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "# AGENTS.md instructions\n<INSTRUCTIONS>..." }] },
    },
    {
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Check git status" }] },
    },
    {
      type: "response_item",
      payload: { type: "custom_tool_call", call_id: "c1", name: "exec", input: 'text(await tools.exec_command({cmd:"git status"}))' },
    },
    { type: "response_item", payload: { type: "custom_tool_call_output", call_id: "c1" } },
    {
      type: "response_item",
      payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Working tree is clean." }] },
    },
    { type: "event_msg", payload: { type: "task_complete", last_agent_message: "Working tree is clean." } },
  ]);
  expect(t1.events).toEqual([
    { t: "busy", busy: true },
    { t: "user", text: "Check git status" },
    { t: "tool", id: "c1", name: "run_command", path: "git status", status: "running" },
    { t: "tool", id: "c1", name: "run_command", path: "git status", status: "done" },
    { t: "text", delta: "Working tree is clean." },
    { t: "busy", busy: false },
    { t: "turn_done" },
  ]);

  // Pane prompt with fallback last_agent_message when response_item text wasn't present.
  const s1 = mirrorStep(t1.state, {
    on: "pane_prompt",
    rawText: "What is the codename?",
    deliveredText: "[erga-pane] What is the codename?",
  }).state;
  const t2 = runLines("codex", s1, [
    { type: "event_msg", payload: { type: "task_started" } },
    {
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "[erga-pane] What is the codename?" }] },
    },
    { type: "event_msg", payload: { type: "task_complete", last_agent_message: "AMBER-911" } },
  ]);
  expect(t2.events).toEqual([{ t: "text", delta: "AMBER-911" }, { t: "busy", busy: false }, { t: "turn_done" }]);

  // Explicit `erga-bridge reply` fallback works regardless of transcript schema.
  const rep = mirrorStep(INITIAL_MIRROR_STATE, { on: "explicit_reply", text: "Fallback answer" });
  expect(rep.events).toEqual([
    { t: "busy", busy: true },
    { t: "text", delta: "Fallback answer" },
    { t: "busy", busy: false },
    { t: "turn_done" },
  ]);
});

// ---------------------------------------------------------------- 3. Pure waiter state machine

test("waiterStep queues prompts FIFO, wakes active waiter immediately, and resolves detached on detach", () => {
  // Prompt arrives before waiter -> queued; waiter pops immediately.
  let s = waiterStep(INITIAL_WAITER_STATE, { on: "prompt", item: { text: "[erga-pane] first", rawText: "first" } });
  expect(s.effect).toBeNull();
  s = waiterStep(s.state, { on: "wait_start" });
  expect(s.effect).toEqual({ do: "deliver", item: { text: "[erga-pane] first", rawText: "first" } });

  // Waiter starts first -> prompt delivers immediately.
  s = waiterStep(s.state, { on: "wait_start" });
  expect(s.effect).toBeNull();
  s = waiterStep(s.state, { on: "prompt", item: { text: "[erga-pane] second", rawText: "second" } });
  expect(s.effect).toEqual({ do: "deliver", item: { text: "[erga-pane] second", rawText: "second" } });

  // Detach while waiting -> wakes waiter with resolve_detached; subsequent waits also return resolve_detached.
  s = waiterStep(s.state, { on: "wait_start" });
  const det = waiterStep(s.state, { on: "detach" });
  expect(det.effect).toEqual({ do: "resolve_detached" });
  expect(waiterStep(det.state, { on: "wait_start" }).effect).toEqual({ do: "resolve_detached" });
});

// ---------------------------------------------------------------- 4. ErgaDaemon end-to-end attach-self

test("ErgaDaemon attaches live sessions, mirrors pane & terminal-typed turns, supports wait/reply/detach, and never respawns ACP on restart", async () => {
  const erga = fakeErga({ doc1: docOf({ "index.html": "<h1>Initial</h1>" }) });
  const { origin, fromBridge, bridges } = erga;
  const { root, home, close } = bridgeHome(origin);

  const ccTranscript = join(root, "cc-session.jsonl");
  // Pre-existing history must NOT be replayed on attach.
  writeFileSync(
    ccTranscript,
    JSON.stringify({ type: "user", message: { role: "user", content: "Old turn before attach" } }) +
      "\n" +
      JSON.stringify({ type: "assistant", message: { stop_reason: "end_turn", content: [{ type: "text", text: "Old reply" }] } }) +
      "\n"
  );

  const hcSent: Array<{ terminalId: string; text: string }> = [];
  let hcAlive = true;
  let starting = true;
  let acpSpawned = 0;

  const mockIO: AttachIO = {
    async sendHc(terminalId, text, _socket, working) {
      expect(Boolean(working)).toBe(hcSent.length > 0);
      if (working && starting) {
        starting = false;
        throw Error('{"error":{"kind":"unavailable","message":"t1 is still starting","hint":"nothing was typed"}}');
      }
      hcSent.push({ terminalId, text });
    },
    async sendAntigravity() {},
    async sendCodex() {},
    async probeHc(terminalId) {
      return hcAlive
        ? { address: terminalId, name: "manager", state: "live", exitCode: null, pid: 1234, statusState: "working", turn: 1 }
        : { address: terminalId, state: "exited", exitCode: 0 };
    },
    async checkAntigravity() {
      return "idle";
    },
    isPidAlive: () => true,
  };

  const refuseAcpFactory = (): AgentDriver => ({
    id: "antigravity",
    label: "Antigravity",
    async open() {
      acpSpawned++;
      throw new Error("Should never spawn ACP for an attached session");
    },
  });

  const daemon = new ErgaDaemon({
    version: "v1",
    home,
    defaultOrigin: origin,
    driverFactory: refuseAcpFactory,
    attachIO: mockIO,
    attachPollMs: 25,
    attachLivenessMs: 50,
    watch: noopWatch,
    pollEveryMs: 40,
  });

  try {
    await daemon.start();

    // 1. Attach live Claude Code (hc) session — must emit attached: true and NEVER spawn ACP.
    const hcTarget: AttachTarget = {
      agent: "claude-code",
      delivery: "hc",
      sessionId: "cc-live-1",
      cwd: root,
      label: "Claude Code (manager)",
      transcriptPath: ccTranscript,
      hcTerminalId: "t1",
    };
    const res = await daemon.agents.connect({ origin, document: "/d/doc1", attach: hcTarget });
    expect(res.ok && [res.attached, res.delivery, res.label, res.agent]).toEqual([true, "hc", "Claude Code (manager)", "claude-code"]);
    expect(acpSpawned).toBe(0);
    await until(() => fromBridge.some((m) => m.type == "bind" && m.doc == "doc1" && m.attached === true));
    expect(fromBridge.some((m) => m.type == "hello" && m.attached === true && m.label == "Claude Code (manager)")).toBe(true);

    // 2. Pane prompt -> delivered via hc send, transcript reply mirrored WITHOUT duplicating user bubble, turn_done emitted.
    const ws = bridges.at(-1)!;
    ws.send(JSON.stringify({ type: "prompt", doc: "doc1", text: "What's our codename?", context: null }));
    await until(() => hcSent.length == 1);
    expect(hcSent[0]).toEqual({ terminalId: "t1", text: "[erga-pane] What's our codename?" });

    const steer = { type: "prompt", doc: "doc1", text: "In capitals", context: null, id: "s1", steer: true };
    ws.send(JSON.stringify(steer));
    await until(() => fromBridge.some((m) => m.type === "steered"));
    expect(fromBridge.find((m) => m.type === "steered")).toMatchObject({ id: "s1", ok: true, waiting: true });
    expect(starting).toBe(false);
    expect(hcSent.slice(1)).toEqual([{ terminalId: "t1", text: "[erga-pane] In capitals" }]);
    // This one comes too late for the turn, and starts the next.
    ws.send(JSON.stringify({ ...steer, text: "And bold", id: "s2" }));
    await until(() => fromBridge.filter((m) => m.type === "steered").length == 2);

    appendFileSync(
      ccTranscript,
      JSON.stringify({ type: "user", message: { role: "user", content: "[erga-pane] What's our codename?" } }) +
        "\n" +
        JSON.stringify({
          type: "attachment",
          attachment: { type: "queued_command", commandMode: "prompt", prompt: "[erga-pane] In capitals" },
        }) +
        "\n" +
        JSON.stringify({ type: "assistant", message: { stop_reason: "end_turn", content: [{ type: "text", text: "CORAL-742" }] } }) +
        "\n" +
        JSON.stringify({ type: "user", message: { role: "user", content: "[erga-pane] And bold" } }) +
        "\n" +
        JSON.stringify({ type: "assistant", message: { stop_reason: "end_turn", content: [{ type: "text", text: "**CORAL-742**" }] } }) +
        "\n"
    );
    await until(() => fromBridge.filter((m) => m.type == "turn_done" && m.doc == "doc1").length == 2);
    const paneEvents = fromBridge.filter((m) => m.type == "event").map((m) => m.ev as Record<string, unknown>);
    expect(paneEvents.some((e) => e.t == "user")).toBe(false);
    expect(paneEvents.filter((e) => e.t == "busy" || e.t == "read").slice(1)).toEqual([
      { t: "read", id: "s1" },
      { t: "busy", busy: false },
      { t: "read", id: "s2" },
      { t: "busy", busy: true },
      { t: "busy", busy: false },
    ]);
    expect(paneEvents.some((e) => e.t == "text" && e.delta == "CORAL-742")).toBe(true);
    expect(paneEvents.some((e) => e.t == "text" && e.delta == "Old reply")).toBe(false);

    // 3. Terminal-typed turn -> mirrored into Erga's pane WITH its user bubble, tool call, and reply!
    const beforeCount = fromBridge.length;
    appendFileSync(
      ccTranscript,
      JSON.stringify({ type: "user", message: { role: "user", content: "Also polish the footer" } }) +
        "\n" +
        JSON.stringify({
          type: "assistant",
          message: {
            stop_reason: "tool_use",
            content: [{ type: "tool_use", id: "t-foot", name: "Edit", input: { file_path: "index.html" } }],
          },
        }) +
        "\n" +
        JSON.stringify({
          type: "user",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t-foot", is_error: false }] },
        }) +
        "\n" +
        JSON.stringify({ type: "assistant", message: { stop_reason: "end_turn", content: [{ type: "text", text: "Footer polished." }] } }) +
        "\n"
    );
    await until(() => fromBridge.slice(beforeCount).some((m) => m.type == "turn_done"));
    const termEvents = fromBridge
      .slice(beforeCount)
      .filter((m) => m.type == "event")
      .map((m) => m.ev as Record<string, unknown>);
    expect(termEvents).toEqual([
      { t: "user", text: "Also polish the footer" },
      { t: "busy", busy: true },
      { t: "tool", id: "t-foot", name: "edit", path: "index.html", status: "running" },
      { t: "tool", id: "t-foot", name: "edit", path: "index.html", status: "done" },
      { t: "text", delta: "Footer polished." },
      { t: "busy", busy: false },
    ]);

    // 4. Reset from pane rotates thread without closing/killing live terminal session.
    const prevThread = daemon.status().connections[0].threadId;
    ws.send(JSON.stringify({ type: "reset", doc: "doc1" }));
    await until(() => daemon.status().connections[0]?.threadId != prevThread);
    expect(daemon.status().connections.length).toBe(1);

    // 5. Waiter mode + explicit `reply` fallback + Detach wakes waiter with `detached`!
    const waiterTarget: AttachTarget = {
      agent: "claude-code",
      delivery: "waiter",
      sessionId: "cc-waiter-1",
      cwd: root,
      label: "Claude Code (shell)",
      transcriptPath: join(root, "nonexistent.jsonl"),
    };
    const wRes = await daemon.agents.connect({ origin, document: "/d/doc1", attach: waiterTarget });
    expect(wRes.ok && [wRes.delivery, Boolean(wRes.waitCommand?.startsWith("erga-bridge wait "))]).toEqual(["waiter", true]);
    const wId = wRes.ok ? wRes.id : "";
    await until(() => bridges.length >= 2);
    const wWs = bridges.at(-1)!;

    const waiting = daemon.agents.wait(wId, { timeoutMs: 5_000 });
    wWs.send(JSON.stringify({ type: "prompt", doc: "doc1", text: "Ping waiter", context: null }));
    expect(await waiting).toEqual({
      ok: true,
      kind: "prompt",
      text: "[erga-pane] Ping waiter",
      rawText: "Ping waiter",
      id: wId,
    });

    const beforeReply = fromBridge.length;
    expect(daemon.agents.reply(wId, "Explicit fallback reply")).toEqual({ ok: true, id: wId });
    await until(() => fromBridge.slice(beforeReply).some((m) => m.type == "turn_done"));
    expect(
      fromBridge
        .slice(beforeReply)
        .some((m) => m.type == "event" && (m.ev as { t?: string; delta?: string }).delta == "Explicit fallback reply")
    ).toBe(true);

    // Detach while waiter is waiting -> resolves waiter with `detached`.
    const waiting2 = daemon.agents.wait(wId, { timeoutMs: 5_000 });
    const disc = await daemon.agents.disconnectByFilter({ id: wId });
    expect(disc).toEqual({ ok: true, id: wId, detached: true });
    expect(await waiting2).toEqual({ ok: true, kind: "detached", id: wId });

    // 6. Persist bindings and restart daemon:
    //    - Antigravity CSRF token must NOT be written to bindings.json
    //    - Dead hc terminal stays detached (never respawns ACP duplicate!)
    const agyTarget: AttachTarget = {
      agent: "antigravity",
      delivery: "antigravity",
      sessionId: "agy-live-1",
      cwd: root,
      label: "Antigravity (work)",
      lsAddress: "localhost:60033",
      csrfToken: "SUPER_SECRET_CSRF",
    };
    await daemon.agents.connect({ origin, document: "/d/doc1", attach: agyTarget });
    const sent: string[] = [];
    let running = false;
    const agy = createAttachedHandle(
      { ...agyTarget, transcriptPath: join(root, "unused.jsonl") },
      {
        io: {
          ...mockIO,
          checkAntigravity: async () => (running ? "running" : "idle"),
          sendAntigravity: async (_, text) => {
            if (sent.length === 2) throw Error("lost");
            sent.push(text);
          },
        },
        livenessMs: 0,
        watch: noopWatch,
      }
    );
    try {
      await agy.prompt({ text: "draft" });
      const steer = (text: string) => agy.steer!({ id: text, text });
      expect(await steer("idle")).toEqual({ ok: false, reason: "no turn is running" });
      running = true;
      expect(await steer("shorter")).toEqual({ ok: true, waiting: true });
      expect(await steer("lost")).toMatchObject({ ok: false, unconfirmed: true });
      expect(sent).toEqual(["[erga-pane] draft", "[erga-pane] shorter"]);
    } finally {
      await agy.close();
    }
    const bindingsText = readFileSync(join(home, "state", "bindings.json"), "utf8");
    expect(bindingsText).not.toContain("SUPER_SECRET_CSRF");

    await daemon.stop();
    hcAlive = false;
    const daemon2 = new ErgaDaemon({
      version: "v2",
      home,
      defaultOrigin: origin,
      driverFactory: refuseAcpFactory,
      attachIO: mockIO,
      attachPollMs: 25,
      attachLivenessMs: 50,
      watch: noopWatch,
      pollEveryMs: 40,
    });
    await daemon2.start();
    expect(daemon2.status().connections).toEqual([]);
    expect(acpSpawned).toBe(0);
    await daemon2.stop();
  } finally {
    await daemon.stop().catch(() => {});
    close();
    erga.stop();
  }
});

test("AttachedHandle ends a turn that hc says is over, though the transcript doesn't; it detects terminal exit (hc exit / Antigravity gone) and closes cleanly", async () => {
  let state: "live" | "exited" = "live";
  let closed = false;
  const h = createAttachedHandle(
    {
      agent: "claude-code",
      delivery: "hc",
      sessionId: "cc-exit-1",
      cwd: "/tmp",
      label: "Claude Code (worker)",
      hcTerminalId: "t7",
      transcriptPath: "/tmp/erga-does-not-exist-attach-test.jsonl",
    },
    {
      livenessMs: 20,
      pollMs: 50,
      io: {
        async sendHc() {},
        async sendAntigravity() {},
        async sendCodex() {},
        async probeHc(id) {
          return { address: id, state, statusState: "idle", exitCode: state == "live" ? null : 0 };
        },
        async checkAntigravity() {
          return "idle";
        },
        isPidAlive: () => true,
      },
    }
  );
  h.onClose(() => (closed = true));
  const events: DriverEvent[] = [];
  h.onEvent((ev) => events.push(ev));
  await h.prompt({ text: "Hi" });
  await until(() => events.some((e) => e.t == "busy" && !e.busy), 2_000);
  state = "exited";
  await until(() => closed, 2_000);
  expect(h.closed).toBe(true);
});

test("CLI --help lists --label and --new, and connect refuses mismatched agent caller with exit 1", async () => {
  const cli = join(import.meta.dir, "../../../bridge/core/cli.ts");
  const helpProc = Bun.spawn([process.execPath, cli, "--help"], { stdout: "pipe", stderr: "pipe" });
  const [helpOut, helpCode] = await Promise.all([new Response(helpProc.stdout).text(), helpProc.exited]);
  expect(helpCode).toBe(0);
  expect(helpOut).toContain("--label <name>");
  expect(helpOut).toContain("--new");
  expect(helpOut).toContain("erga-bridge disconnect");
  expect(helpOut).toContain("erga-bridge wait");
  expect(helpOut).toContain("erga-bridge reply");

  const refProc = Bun.spawn([process.execPath, cli, "connect", "--agent", "antigravity"], {
    env: { PATH: process.env.PATH ?? "", CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "cc-1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [refOut, refCode] = await Promise.all([new Response(refProc.stdout).text(), refProc.exited]);
  expect(refCode).toBe(1);
  const parsed = JSON.parse(refOut) as { ok: boolean; error: string };
  expect(parsed.ok).toBe(false);
  expect(parsed.error).toContain("--new");
});

test("a terminal turn ending during delivery never receives a retry, and a lost receipt is uncertain", async () => {
  const root = mkdtempSync("/tmp/erga-attach-turn-");
  const transcriptPath = join(root, "turn.jsonl");
  let turn = 1,
    sends = 0;
  const handle = createAttachedHandle(
    { agent: "claude-code", delivery: "hc", sessionId: "s1", label: "Claude", cwd: root, hcTerminalId: "t1", transcriptPath },
    {
      livenessMs: 0,
      io: {
        ...defaultAttachIO,
        probeHc: async (address) => ({ address, pid: 1234, turn, statusState: "working" }),
        async sendHc() {
          if (++sends === 1) {
            turn++;
            throw Error('{"error":{"message":"still starting","hint":"nothing was typed"}}');
          }
          throw Error("Lost terminal connection");
        },
      },
    }
  );
  try {
    const steer = () => handle.steer!({ id: "a", text: "Shorter" });
    expect((await steer()).ok).toBe(false);
    appendFileSync(transcriptPath, JSON.stringify({ type: "user", message: { content: "Start" } }) + "\n");
    handle.pokeTranscript();
    expect(await steer()).toEqual({ ok: false, reason: "the terminal declined the message" });
    expect(sends).toBe(1);
    expect(await steer()).toMatchObject({ ok: false, unconfirmed: true });
    expect(sends).toBe(2);
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("hcSendEnv and defaultAttachIO.sendHc strip inherited hc terminal identity while keeping HC_TERMINAL_SOCKET", async () => {
  const base = {
    PATH: "/usr/bin:/bin",
    HC_TERMINAL_ID: "t1",
    HC_SCOPE: "scope-t1",
    OSC7577_TOKEN: "tok-t1",
    HC_TERMINAL_SOCKET: "/tmp/inherited.sock",
    HC_SESSION: "custom",
  };
  const cleaned = hcSendEnv(base);
  for (const key of HC_TERMINAL_IDENTITY_VARS) expect(key in cleaned).toBe(false);
  expect(cleaned.HC_TERMINAL_SOCKET).toBe("/tmp/inherited.sock");
  expect(cleaned.HC_SESSION).toBe("custom");

  const overridden = hcSendEnv(base, "/tmp/target.sock");
  for (const key of HC_TERMINAL_IDENTITY_VARS) expect(key in overridden).toBe(false);
  expect(overridden.HC_TERMINAL_SOCKET).toBe("/tmp/target.sock");

  const daemonEnv = withoutHcTerminalIdentity(base, { ERGA_BUN_BIN: "/bin/bun" });
  for (const key of HC_TERMINAL_IDENTITY_VARS) expect(key in daemonEnv).toBe(false);
  expect(daemonEnv.ERGA_BUN_BIN).toBe("/bin/bun");

  // Subprocess check: even when process.env holds t1's terminal identity, `hc send` never receives it.
  const root = mkdtempSync("/tmp/erga-hc-send-env-");
  const outFile = join(root, "capture.json");
  const fakeHc = join(root, "hc");
  writeFileSync(
    fakeHc,
    `#!${process.execPath}\n` +
      `import { writeFileSync } from "node:fs";\n` +
      `writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({\n` +
      `  argv: process.argv.slice(2),\n` +
      `  hasId: "HC_TERMINAL_ID" in process.env,\n` +
      `  hasScope: "HC_SCOPE" in process.env,\n` +
      `  hasOsc: "OSC7577_TOKEN" in process.env,\n` +
      `  socket: process.env.HC_TERMINAL_SOCKET ?? null,\n` +
      `}));\n`
  );
  chmodSync(fakeHc, 0o755);

  const saved = {
    PATH: process.env.PATH,
    HC_TERMINAL_ID: process.env.HC_TERMINAL_ID,
    HC_SCOPE: process.env.HC_SCOPE,
    OSC7577_TOKEN: process.env.OSC7577_TOKEN,
    HC_TERMINAL_SOCKET: process.env.HC_TERMINAL_SOCKET,
  };
  try {
    process.env.PATH = `${root}:${saved.PATH ?? ""}`;
    process.env.HC_TERMINAL_ID = "t1";
    process.env.HC_SCOPE = "scope-t1";
    process.env.OSC7577_TOKEN = "tok-t1";
    process.env.HC_TERMINAL_SOCKET = "/tmp/inherited.sock";

    await defaultAttachIO.sendHc("t2", "[erga-pane] hi there", "/tmp/target.sock");
    expect(JSON.parse(readFileSync(outFile, "utf8"))).toEqual({
      argv: ["send", "t2", "[erga-pane] hi there"],
      hasId: false,
      hasScope: false,
      hasOsc: false,
      socket: "/tmp/target.sock",
    });

    await defaultAttachIO.sendHc("t2", "[erga-pane] second");
    expect(JSON.parse(readFileSync(outFile, "utf8"))).toEqual({
      argv: ["send", "t2", "[erga-pane] second"],
      hasId: false,
      hasScope: false,
      hasOsc: false,
      socket: "/tmp/inherited.sock",
    });
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("attached images reach a bridge-connected terminal agent as readable local files with absolute paths", async () => {
  // Valid 1x1 PNG (67 bytes) and minimal JPEG bytes (for scaled-down screenshot with .png name).
  const pngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const pngBytes = Buffer.from(pngB64, "base64");
  const jpegBytes = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
  const jpegB64 = Buffer.from(jpegBytes).toString("base64");

  const platform = fakePlatform({
    agentSettings: async () => ({ missing: "no API keys configured" }),
    directory: {
      route: async (id: string) => ({ id, owner: "ada", test: false }),
      openAs: async () => null,
      users: { isAdmin: async () => false },
    },
  });
  const agents = new TestAgents({ sql: objectSql(), platform });
  const handles = new Map<Bun.ServerWebSocket<undefined>, ReturnType<TestAgents["joinBridge"]>>();

  const server = Bun.serve<undefined>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname == "/api/agent/bridge" && srv.upgrade(req, { data: undefined })) return undefined;
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(ws) {
        const origin = `http://127.0.0.1:${server.port}`;
        handles.set(
          ws,
          agents.joinBridge(
            { login: "ada", grantId: "g1", label: "Erga Bridge", onlyDoc: null, origin },
            (text) => ws.send(text),
            (code, reason) => ws.close(code, reason)
          )
        );
      },
      message(ws, data) {
        if (typeof data == "string") void handles.get(ws)?.message(data);
      },
      close(ws) {
        void handles.get(ws)?.close();
        handles.delete(ws);
      },
    },
  });

  const origin = `http://127.0.0.1:${server.port}`;
  const { root, home, close } = bridgeHome(origin);
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });

  // Initialize a git repo in `repo` so we verify staged attachments never dirty `git status`.
  const gitInit = Bun.spawnSync(["git", "-C", repo, "init", "-q"]);
  expect(gitInit.exitCode).toBe(0);

  const ccTranscript = join(root, "cc.jsonl");
  writeFileSync(ccTranscript, "");
  const hcSent: Array<{ terminalId: string; text: string }> = [];
  const daemon = new ErgaDaemon({
    version: "v1",
    home,
    defaultOrigin: origin,
    attachPollMs: 25,
    attachLivenessMs: 0,
    watch: noopWatch,
    pollEveryMs: 40,
    attachIO: {
      async sendHc(terminalId, text) {
        hcSent.push({ terminalId, text });
      },
      async sendAntigravity() {},
      async sendCodex() {},
      async probeHc(id) {
        return { address: id, name: "dev", state: "live", exitCode: null, pid: 1 };
      },
      async checkAntigravity() {
        return "idle";
      },
      isPidAlive: () => true,
    },
  });

  try {
    await daemon.start();
    const conn = await daemon.agents.connect({
      origin,
      attach: {
        agent: "claude-code",
        delivery: "hc",
        sessionId: "cc-img-1",
        cwd: repo,
        label: "Claude Code (dev)",
        transcriptPath: ccTranscript,
        hcTerminalId: "t1",
      },
    });
    expect(conn.ok).toBe(true);
    await until(async () => (await agents.agentState("ada", null, origin, "Ada")).enabled);

    // 1. Text + screenshot attachment (exact CleanShot filename pattern from bug report).
    const res1 = await agents.agentPrompt(
      "ada",
      origin,
      "What is in this screenshot?",
      null,
      [{ name: "CleanShot 2026-12-09 at 8.12.57 AM@2x.png", kind: "image", mimeType: "image/png", data: pngB64, size: pngBytes.length }],
      null,
      "Ada",
      "m-img-1"
    );
    expect(res1).toEqual({ ok: true });
    await until(() => hcSent.length == 1);

    const delivered1 = hcSent[0]!.text;
    expect(delivered1).toContain("[erga-pane] What is in this screenshot?");
    const match1 = /Attached image: CleanShot 2026-12-09 at 8\.12\.57 AM@2x\.png \(saved at ([^)]+)\)/.exec(delivered1);
    expect(match1).not.toBeNull();
    const savedPath1 = match1![1]!;
    expect(isAbsolute(savedPath1)).toBe(true);
    expect(savedPath1.endsWith(".png")).toBe(true);
    expect(existsSync(savedPath1)).toBe(true);
    expect(new Uint8Array(readFileSync(savedPath1))).toEqual(new Uint8Array(pngBytes));

    const end = { type: "assistant", message: { stop_reason: "end_turn", content: [{ type: "text", text: "A chart." }] } };
    appendFileSync(
      ccTranscript,
      JSON.stringify({ type: "user", message: { role: "user", content: delivered1 } }) + "\n" + JSON.stringify(end) + "\n"
    );
    await until(async () => !(await agents.conversation("ada", null)).busy);

    // 2. Image-only message (empty text) with scaled-down JPEG carrying original .png filename -> saved with .jpg extension.
    const res2 = await agents.agentPrompt(
      "ada",
      origin,
      "",
      null,
      [{ name: "CleanShot 2026-12-09 at 8.12.57 AM@2x.png", kind: "image", mimeType: "image/jpeg", data: jpegB64, size: jpegBytes.length }],
      null,
      "Ada",
      "m-img-2"
    );
    expect(res2).toEqual({ ok: true });
    await until(() => hcSent.length == 2);

    const delivered2 = hcSent[1]!.text;
    const match2 = /Attached image: CleanShot 2026-12-09 at 8\.12\.57 AM@2x\.png \(saved at ([^)]+)\)/.exec(delivered2);
    expect(match2).not.toBeNull();
    const savedPath2 = match2![1]!;
    expect(isAbsolute(savedPath2)).toBe(true);
    expect(savedPath2.endsWith(".jpg")).toBe(true);
    expect(new Uint8Array(readFileSync(savedPath2))).toEqual(jpegBytes);

    // 3. Staged attachments in a git repo never dirty `git status`.
    const gitStatus = Bun.spawnSync(["git", "-C", repo, "status", "--porcelain"]);
    expect(gitStatus.stdout.toString().trim()).toBe("");

    // 4. Transcript echo for both text+image and image-only pane prompts is deduped (no duplicate user bubble).
    const beforeLog = (await agents.conversation("ada", null)).items.filter((i) => i.kind == "user").length;
    appendFileSync(
      ccTranscript,
      JSON.stringify({ type: "user", message: { role: "user", content: delivered2 } }) +
        "\n" +
        JSON.stringify({ type: "assistant", message: { stop_reason: "end_turn", content: [{ type: "text", text: "Saw both images." }] } }) +
        "\n"
    );
    await until(async () =>
      (await agents.conversation("ada", null)).items.some((i) => i.kind == "assistant" && i.text.includes("Saw both images."))
    );
    expect((await agents.conversation("ada", null)).items.filter((i) => i.kind == "user").length).toBe(beforeLog);

    // 5. A message from a document takes the turn there: the panel that it left hears its end too.
    await agents.agentPrompt("ada", origin, "First", null, [], null, "Ada", "m-3");
    await until(() => hcSent.length == 3);
    await agents.agentPrompt("ada", origin, "Second", null, [], "doc1", "Ada", "m-4");
    await until(() => hcSent.length == 4);
    const busy = async () => [(await agents.conversation("ada", null)).busy, (await agents.conversation("ada", "doc1")).busy];
    expect(await busy()).toEqual([true, true]);
    const typed = hcSent.slice(2).map(({ text }) => JSON.stringify({ type: "user", message: { role: "user", content: text } }) + "\n");
    appendFileSync(ccTranscript, typed.join("") + JSON.stringify(end) + "\n");
    await until(async () => !(await busy()).includes(true));

    // 6. Direct unit checks on saveAttachmentsToDisk: long filename preserves image extension, relative cwd resolves to absolute path.
    const longSaved = saveAttachmentsToDisk(repo, [
      { name: `${"x".repeat(120)}.png`, kind: "image", mimeType: "image/png", data: pngB64, size: pngBytes.length },
    ]);
    expect(longSaved[0]?.path && isAbsolute(longSaved[0].path) && longSaved[0].path.endsWith(".png")).toBe(true);
  } finally {
    await daemon.stop().catch(() => {});
    server.stop(true);
    close();
  }
});
