// Unit tests for attach-self (connecting a running terminal agent to Erga). Codex is joined on its own server:
// bridge-codex-join.test.ts. Here: Claude Code and Antigravity, whose path is limited.
// - Pure caller detection, refusal (never silent duplicate), --new escape hatch, truthful naming
// - Pure JSONL transcript mirror (mirrorStep) for Claude Code and Antigravity,
//   mirroring BOTH pane-originated turns (deduped) and terminal-typed turns (with user bubble)
// - Pure waiter state machine (waiterStep) and explicit `erga-bridge reply` fallback
// - ErgaDaemon end-to-end: live JSONL tailing, waiter/antigravity delivery,
//   terminal-typed turn mirroring, detach without killing terminal, agent exit detection,
//   daemon restart never respawning ACP duplicates, and CLI --help / refusal exit code 1.

import { expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import {
  attachConnectionId,
  decideConnectCaller,
  encodeClaudeProjectDir,
  findAntigravityTranscript,
  findClaudeTranscript,
  formatAttachLabel,
  sanitizeAttachForDisk,
  type AttachTarget,
} from "../../../bridge/attach/detect.ts";
import { createAttachedHandle, INITIAL_WAITER_STATE, waiterStep, type AttachIO } from "../../../bridge/attach/driver.ts";
import { INITIAL_MIRROR_STATE, mirrorStep, type MirrorState } from "../../../bridge/attach/transcript.ts";
import { TestAgents } from "../../helpers/person-agents.ts";
import { ErgaDaemon } from "../../../bridge/core/daemon.ts";
import { saveAttachmentsToDisk } from "../../../bridge/core/daemon-io.ts";
import type { AgentDriver } from "../../../bridge/drivers/stdio.ts";
import { bridgeHome, docOf, fakeErga, noopWatch } from "../../helpers/erga-doc.ts";
import { objectSql } from "../../helpers/memory-sql.ts";
import { fakePlatform } from "../../helpers/platform.ts";
import { until } from "../../helpers/until.ts";

// ---------------------------------------------------------------- 1. Caller detection, refusal, truthful naming

test("decideConnectCaller attaches Claude Code, Antigravity, and Codex by default, respects --new, and never spawns silent duplicates", () => {
  const cwd = "/tmp/erga-repo";

  // Plain human shell -> spawn standalone ACP as before.
  expect(decideConnectCaller({ env: {}, cwd, flags: {} })).toEqual({ kind: "spawn" });

  // Claude Code -> collects the pane's messages itself (waiter), named for its folder; its own process says when it
  // is gone. A terminal app's variables change nothing: the connection is the agent, never a terminal.
  const ccWaiter = decideConnectCaller({
    env: {
      CLAUDECODE: "1",
      CLAUDE_CODE_SESSION_ID: "cc-sess-2",
      CLAUDE_PID: "4242",
      HC_TERMINAL_ID: "t1",
      HC_TERMINAL_SOCKET: "/tmp/hc.sock",
    },
    cwd,
    flags: {},
    startedAt: () => "Mon Dec 21 09:00:00 2026",
  });
  expect(ccWaiter.kind == "attach" && ccWaiter.target).toEqual({
    agent: "claude-code",
    delivery: "waiter",
    sessionId: "cc-sess-2",
    cwd,
    label: "Claude Code (erga-repo)",
    pid: 4242,
    pidStartedAt: "Mon Dec 21 09:00:00 2026",
  });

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

  // Claude Code with stripped env (no session id, no pid) -> refuses instead of spawning duplicate.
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
  });
  expect(agy.kind == "attach" && [agy.target.agent, agy.target.delivery, agy.target.label]).toEqual([
    "antigravity",
    "antigravity",
    "Antigravity (erga-repo)",
  ]);
  expect(
    decideConnectCaller({
      env: { ANTIGRAVITY_AGENT: "1", ANTIGRAVITY_CONVERSATION_ID: "conv-abc", ANTIGRAVITY_LS_ADDRESS: "localhost:60033" },
      cwd,
      flags: {},
    }).kind
  ).toBe("refuse");

  // Codex with thread id -> joined on its own server; sandbox without thread id -> refuses.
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

  // Persistence safety: csrfToken stripped from disk.
  if (agy.kind == "attach" && ccWaiter.kind == "attach" && ccLabeled.kind == "attach" && codex.kind == "attach") {
    expect(sanitizeAttachForDisk(agy.target).csrfToken).toBeUndefined();
    expect(attachConnectionId(ccWaiter.target)).toBe(attachConnectionId({ ...ccWaiter.target, cwd: "/elsewhere" }));
    expect(formatAttachLabel("claude-code", { cwd: "/" })).toBe("Claude Code");
  }
});

test("transcript path helpers locate Claude Code and Antigravity JSONL files", () => {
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
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 2. Pure JSONL mirror (pane turns AND terminal-typed turns)

function runLines(agent: "claude-code" | "antigravity", start: MirrorState, lines: unknown[]) {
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

test("an explicit `erga-bridge reply` is a whole turn, whatever the transcript holds", () => {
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

  let alive = true;
  let acpSpawned = 0;

  const mockIO: AttachIO = {
    async sendAntigravity() {},
    async checkAntigravity() {
      return "idle";
    },
    isPidAlive: () => alive,
    pidStartedAt: () => (alive ? "then" : null),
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

    // 1. Attach live Claude Code session — must emit attached: true and NEVER spawn ACP.
    const ccTarget: AttachTarget = {
      agent: "claude-code",
      delivery: "waiter",
      sessionId: "cc-live-1",
      cwd: root,
      label: "Claude Code (manager)",
      transcriptPath: ccTranscript,
      pid: 1234,
      pidStartedAt: "then",
    };
    const res = await daemon.agents.connect({ origin, document: "/d/doc1", attach: ccTarget });
    expect(res.ok && [res.attached, res.delivery, res.label, res.agent]).toEqual([true, "waiter", "Claude Code (manager)", "claude-code"]);
    const ccId = res.ok ? res.id : "";
    // The connect tells the session how it gets the pane's messages: nothing else does.
    expect(res.ok && res.waitCommand).toBe(`erga-bridge wait ${ccId}`);
    expect(res.ok && res.next).toContain(`Run \`erga-bridge wait ${ccId}\` in the background now.`);
    expect(acpSpawned).toBe(0);
    await until(() => fromBridge.some((m) => m.type == "bind" && m.doc == "doc1" && m.attached === true));
    expect(fromBridge.some((m) => m.type == "hello" && m.attached === true && m.label == "Claude Code (manager)")).toBe(true);

    // 2. Pane prompt -> collected by its `erga-bridge wait`; transcript reply mirrored WITHOUT duplicating the user bubble,
    //    turn_done emitted.
    const ws = bridges.at(-1)!;
    ws.send(JSON.stringify({ type: "prompt", doc: "doc1", text: "What's our codename?", context: null }));
    expect(await daemon.agents.wait(ccId, { timeoutMs: 5_000 })).toMatchObject({
      kind: "prompt",
      text: "[erga-pane] What's our codename?",
    });
    // During the turn, a `wait` that is on takes a message; with none on (and no hook), the pane keeps it.
    const second = daemon.agents.wait(ccId, { timeoutMs: 5_000 });
    const steer = { type: "prompt", doc: "doc1", text: "In capitals", context: null, id: "s1", steer: true };
    ws.send(JSON.stringify(steer));
    expect(await second).toMatchObject({ kind: "prompt", text: "[erga-pane] In capitals" });
    ws.send(JSON.stringify({ ...steer, text: "And bold", id: "s2" }));
    await until(() => fromBridge.filter((m) => m.type === "steered").length == 2);
    expect(fromBridge.filter((m) => m.type === "steered").map((m) => [m.id, m.ok, m.busy])).toEqual([
      ["s1", true, undefined],
      ["s2", false, true],
    ]);

    appendFileSync(
      ccTranscript,
      JSON.stringify({ type: "user", message: { role: "user", content: "[erga-pane] What's our codename?" } }) +
        "\n" +
        JSON.stringify({ type: "assistant", message: { stop_reason: "end_turn", content: [{ type: "text", text: "CORAL-742" }] } }) +
        "\n"
    );
    await until(() => fromBridge.some((m) => m.type == "turn_done" && m.doc == "doc1"));
    const paneEvents = fromBridge.filter((m) => m.type == "event").map((m) => m.ev as Record<string, unknown>);
    expect(paneEvents.some((e) => e.t == "user")).toBe(false);
    expect(paneEvents.filter((e) => e.t == "busy" || e.t == "read")).toEqual([
      { t: "busy", busy: true },
      { t: "read", id: "s1" },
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
    //    - A Claude Code that quit stays detached (never respawns ACP duplicate!)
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
    alive = false;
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
  const daemon = new ErgaDaemon({
    version: "v1",
    home,
    defaultOrigin: origin,
    attachPollMs: 25,
    attachLivenessMs: 0,
    watch: noopWatch,
    pollEveryMs: 40,
    attachIO: {
      async sendAntigravity() {},
      async checkAntigravity() {
        return "idle";
      },
      isPidAlive: () => true,
      pidStartedAt: () => "then",
    },
  });
  // What the session's `erga-bridge wait` collects.
  const collect = async (id: string) => {
    const got = await daemon.agents.wait(id, { timeoutMs: 5_000 });
    return got.ok && got.kind == "prompt" ? got.text : "";
  };

  try {
    await daemon.start();
    const conn = await daemon.agents.connect({
      origin,
      attach: {
        agent: "claude-code",
        delivery: "waiter",
        sessionId: "cc-img-1",
        cwd: repo,
        label: "Claude Code (dev)",
        transcriptPath: ccTranscript,
      },
    });
    const ccId = conn.ok ? conn.id : "";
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
    const delivered1 = await collect(ccId);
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
    const delivered2 = await collect(ccId);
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
    const sent = [await collect(ccId)];
    const next = collect(ccId);
    await agents.agentPrompt("ada", origin, "Second", null, [], "doc1", "Ada", "m-4");
    sent.push(await next);
    const busy = async () => [(await agents.conversation("ada", null)).busy, (await agents.conversation("ada", "doc1")).busy];
    expect(await busy()).toEqual([true, true]);
    const typed = sent.map((text) => JSON.stringify({ type: "user", message: { role: "user", content: text } }) + "\n");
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
