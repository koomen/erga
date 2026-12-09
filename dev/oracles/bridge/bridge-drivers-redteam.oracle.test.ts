// Red-team & mutation-hardening Erga Oracle for Bridge core, drivers, attach tailer, MCP proxy, and auth:
//   - bridge/drivers/stdio.ts: partial UTF-8 chunks, trailing EOF JSON without newline, non-object JSON resilience, stderr streaming
//   - bridge/drivers/acp.ts: deny-only permission options, empty options cancellation, autoApprove, resume fallback, setModel/setMode, tool updates, prompt steering/attachments, close cleanup
//   - bridge/core/bridge-client.ts: error+close initial failure no zombie reconnect, stale socket close isolation, PING/PONG, updateSession, stop
//   - bridge/core/mcp-server.ts: non-object JSON -32600, EOF trailing line, initialize/ping/tools/list/erga_api/skill/unknown method/error paths
//   - bridge/attach/transcript.ts: multi-byte UTF-8 split across chunks, truncation reset, late file creation, Claude/Codex/Antigravity mirror transitions
//   - bridge/core/auth.ts: concurrent saveToken tmp uniqueness, corrupt null token entries, discoverAuth/oauthRefresh/oauthRemote/ergaFetch/login

import { closeSync, openSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { INITIAL_MIRROR_STATE, mirrorStep, TranscriptTailer } from "../../../bridge/attach/transcript.ts";
import { ALLOW_SESSION_CHOICE, createAcpDriver, permissionChoices } from "../../../bridge/drivers/acp.ts";
import { detectAgents, parseCommandString, resolveAgentPreset } from "../../../bridge/drivers/presets.ts";
import {
  type AgentProcess,
  attachmentNote,
  DriverEvents,
  endProcess,
  extractToolPath,
  readLines,
  writeLine,
} from "../../../bridge/drivers/stdio.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { createVirtualWatcher, flushTurns, withTempDir, withVirtualAcpSpawn } from "./helpers.ts";

// ================================================================ 1. stdio.ts framing, UTF-8 split, non-object JSON & EOF flush

function makeStreamProc(
  stdoutChunks: Uint8Array[],
  stderrChunks: Uint8Array[] = []
): {
  proc: AgentProcess;
  written: string[];
  ended: boolean;
  killed: boolean;
} {
  const written: string[] = [];
  let ended = false;
  let killed = false;
  const makeStream = (chunks: Uint8Array[]) =>
    new ReadableStream<Uint8Array>({
      start(ctrl) {
        for (const c of chunks) ctrl.enqueue(c);
        ctrl.close();
      },
    });
  const proc = {
    stdin: {
      write(s: string) {
        written.push(s);
        return s.length;
      },
      end() {
        ended = true;
      },
    },
    stdout: makeStream(stdoutChunks),
    stderr: makeStream(stderrChunks),
    kill() {
      killed = true;
    },
  } as unknown as AgentProcess;
  return {
    proc,
    written,
    get ended() {
      return ended;
    },
    get killed() {
      return killed;
    },
  };
}

defineOracle<string>({
  id: "bridge-stdio-framing-and-helpers",
  owns: ["bridge/drivers/stdio.ts", "bridge/drivers/presets.ts"],
  law: {
    id: "bridge.stdio.framing_and_presets",
    statement:
      "readLines preserves split multi-byte UTF-8 across chunks, flushes a final JSON object without trailing newline at EOF, skips non-object JSON literals without aborting or skipping onEnd, streams stderr UTF-8 cleanly; extractToolPath, attachmentNote, DriverEvents, endProcess, parseCommandString, detectAgents, and resolveAgentPreset honor all precedence and error contracts.",
    authority: "bridge/drivers/stdio.ts; bridge/drivers/presets.ts",
  },
  states: ["stdio-framing", "presets-resolution"],
  histories: {
    fixed: [{ name: "stdio-and-presets-all", history: "all", enters: ["stdio-framing", "presets-resolution"] }],
  },
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(_h, observe) {
        // 1. Split 4-byte emoji UTF-8 across chunks + non-object JSON ("null", "42", "[1]") + final JSON without trailing \n
        const enc = new TextEncoder();
        const line1 = enc.encode('{"k":"hi 🚀"}\n');
        const splitAt = line1.indexOf(0xf0) + 2; // right inside the 4-byte 🚀 UTF-8 sequence!
        const nonObj = enc.encode("null\n42\n[1,2]\nnot-json\n   \n");
        const tailNoNl = enc.encode('{"tail":"ok"}'); // no trailing \n!
        const stderrBytes = enc.encode("warn 🚀");
        const errSplit = stderrBytes.indexOf(0xf0) + 2;

        const sp = makeStreamProc(
          [line1.slice(0, splitAt), line1.slice(splitAt), nonObj, tailNoNl],
          [stderrBytes.slice(0, errSplit), stderrBytes.slice(errSplit)]
        );
        const msgs: Record<string, unknown>[] = [];
        const logs: string[] = [];
        let endCount = 0;
        let onDone!: () => void;
        const doneP = new Promise<void>((r) => {
          onDone = r;
        });
        readLines(
          sp.proc,
          "test",
          (m) => {
            // Accessing property like AcpHandle.handleMessage does must never receive null/primitive
            if (typeof m.k === "string" || typeof m.tail === "string") msgs.push(m);
            else msgs.push({ unexpected: m });
          },
          () => {
            endCount++;
            onDone();
          },
          (l) => logs.push(l)
        );
        await doneP;
        await flushTurns(3);

        // 2. writeLine, endProcess, DriverEvents, extractToolPath, attachmentNote
        writeLine(sp.proc, { ping: 1 });
        endProcess(sp.proc);
        class TestEv extends DriverEvents {
          fire(t: string) {
            this.emit({ t: "text", delta: t });
          }
        }
        const ev = new TestEv();
        const seen: string[] = [];
        const unsub = ev.onEvent((e) => {
          if (e.t === "text") seen.push(e.delta);
        });
        ev.fire("a");
        unsub();
        ev.fire("b");

        const pathChecks = {
          undefNull: extractToolPath("Read", undefined) === null,
          filePathTrimmed: extractToolPath("Read", { file_path: "  /a/b.ts  " }) === "/a/b.ts",
          pathTrunc140: extractToolPath("Read", { path: "x".repeat(200) })?.length === 140,
          cmdTrunc100: extractToolPath("Bash", { command: "y".repeat(150) })?.length === 100,
          mcpToolName: extractToolPath("call_mcp_tool", { toolName: "z".repeat(120) })?.length === 100,
          nonMcpToolNameNull: extractToolPath("other", { toolName: "abc" }) === null,
          attWithPath:
            attachmentNote({ name: "a.txt", type: "text/plain", kind: "text", data: "hi", path: "/tmp/a.txt" }) ===
            "Attached file a.txt (saved at /tmp/a.txt):\nhi",
          attNoPath: attachmentNote({ name: "a.txt", type: "text/plain", kind: "text", data: "hi" }) === "Attached file a.txt:\nhi",
        };
        observe("reach", "stdio-framing");

        // 3. presets.ts: parseCommandString, detectAgents, resolveAgentPreset
        const parsedCmd = parseCommandString(`  my-bin --flag "hello \\"world\\"" 'single \\\\ keep' ""  `);
        const emptyAcpThrew = (() => {
          try {
            resolveAgentPreset({ acp: "   " });
            return false;
          } catch {
            return true;
          }
        })();
        const customAcp = resolveAgentPreset({ acp: "/usr/local/bin/My_Agent! --serve", label: "Custom" });
        const customDefaultLabel = resolveAgentPreset({ acp: "/usr/local/bin/my-agent --serve" });
        const unknownThrew = (() => {
          try {
            resolveAgentPreset({ agent: "nonexistent-xyz" }, () => null);
            return false;
          } catch (e) {
            return e instanceof Error && e.message.includes("Unknown agent");
          }
        })();
        const noDetectThrew = (() => {
          try {
            resolveAgentPreset({}, () => null);
            return false;
          } catch (e) {
            return e instanceof Error && e.message.includes("No standalone ACP agent detected");
          }
        })();
        // bunx fallback when detectBin exists but direct bin missing
        const detBunx = detectAgents((b) => (b === "bunx" ? "/bin/bunx" : b === "claude" ? "/bin/claude" : null));
        const claudeDet = detBunx.find((d) => d.id === "claude-code");
        const resolvedAlias = resolveAgentPreset({ agent: "CLAUDE" }, (b) => (b === "bunx" ? "/bin/bunx" : null));
        const resolvedAuto = resolveAgentPreset({}, (b) => (b === "agy" ? "/bin/agy" : null));
        const agyMetaWithPrompt = resolvedAuto.sessionMeta?.({ cwd: "/tmp", systemPrompt: "sys" });
        const agyMetaWithoutPrompt = resolvedAuto.sessionMeta?.({ cwd: "/tmp" });
        observe("reach", "presets-resolution");

        observe("result", {
          msgs,
          endCount,
          stderrHasEmoji: logs.some((l) => l.includes("warn")) && logs.some((l) => l.includes("🚀")) && !logs.join("").includes("\uFFFD"),
          writtenLine: sp.written[0] === '{"ping":1}\n',
          endedAndKilled: sp.ended && sp.killed,
          evSeen: seen,
          pathChecks,
          parsedCmd,
          emptyAcpThrew,
          customAcp: { id: customAcp.id, label: customAcp.label, command: customAcp.command, args: customAcp.args },
          customDefaultLabel: customDefaultLabel.label,
          unknownThrew,
          noDetectThrew,
          claudeBunx: claudeDet?.available === true && claudeDet.via === "bunx" && claudeDet.command === "/bin/bunx",
          resolvedAlias: { id: resolvedAlias.id, command: resolvedAlias.command, args: resolvedAlias.args },
          resolvedAuto: {
            id: resolvedAuto.id,
            command: resolvedAuto.command,
            hasMetaWith: Boolean(agyMetaWithPrompt),
            hasMetaWithout: Boolean(agyMetaWithoutPrompt),
          },
        });
      },
    },
  ],
  model: () => ({
    msgs: [{ k: "hi 🚀" }, { tail: "ok" }],
    endCount: 1,
    stderrHasEmoji: true,
    writtenLine: true,
    endedAndKilled: true,
    evSeen: ["a"],
    pathChecks: {
      undefNull: true,
      filePathTrimmed: true,
      pathTrunc140: true,
      cmdTrunc100: true,
      mcpToolName: true,
      nonMcpToolNameNull: true,
      attWithPath: true,
      attNoPath: true,
    },
    parsedCmd: ["my-bin", "--flag", 'hello "world"', "single \\\\ keep", ""],
    emptyAcpThrew: true,
    customAcp: { id: "my_agent-", label: "Custom", command: "/usr/local/bin/My_Agent!", args: ["--serve"] },
    customDefaultLabel: "my-agent",
    unknownThrew: true,
    noDetectThrew: true,
    claudeBunx: true,
    resolvedAlias: { id: "claude-code", command: "/bin/bunx", args: ["@agentclientprotocol/claude-agent-acp"] },
    resolvedAuto: { id: "antigravity", command: "/bin/agy", hasMetaWith: true, hasMetaWithout: false },
  }),
  check: (_h, trace, expected) => {
    const obs = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("bridge.stdio.framing_and_presets", "result", obs, expected) ?? pass;
  },
  determinism: true,
  calibrations: [
    {
      name: "rejects-dropped-eof-line",
      law: "bridge.stdio.framing_and_presets",
      history: "stdio-and-presets-all",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result" ? { ...o, value: { ...(o.value as Record<string, unknown>), msgs: [{ k: "hi 🚀" }] } } : o
        ),
    },
  ],
});

// ================================================================ 2. acp.ts permission safety, resume fallback, setModel, tool updates

defineOracle<string>({
  id: "bridge-acp-permission-and-session-safety",
  owns: ["bridge/drivers/acp.ts"],
  law: {
    id: "bridge.acp.permission_and_session",
    statement:
      "pickAllowOption never selects a deny option; cancelled/empty permission outcomes emit status:'error' (never 'running') in both answer() and autoApproveSession; session/load falls back to session/resume then session/new; setModel falls back to session/set_config_option; streaming chunks, tool updates, ask_question completion, and close cleanup work deterministically.",
    authority: "bridge/drivers/acp.ts",
  },
  states: ["acp-deny-only-and-empty", "acp-resume-and-streaming"],
  histories: {
    fixed: [{ name: "acp-safety-all", history: "all", enters: ["acp-deny-only-and-empty", "acp-resume-and-streaming"] }],
  },
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(_h, observe) {
        // 1. permissionChoices exact labels & ordering
        const choices = permissionChoices([
          { optionId: "allow_always", kind: "allow_always" },
          { optionId: "deny", kind: "reject_once" },
          { optionId: "deny_all", kind: "reject_always" },
          { optionId: "allow_once", name: "Allow", kind: "allow_once" },
          { optionId: "custom", name: "Run safe", kind: "allow_once" },
        ]);
        const denyOnlyChoices = permissionChoices([{ optionId: "deny", kind: "reject_once" }]);

        // 2. Full ACP session: resume fallback (load fails -> resume fails -> new succeeds), setModel fallback,
        //    deny-only permission answered with approve:true -> MUST cancel & emit status:'error',
        //    empty-options permission under autoApprove -> MUST cancel & emit status:'error',
        //    streaming text/thinking/tool_call/ask_question/close cleanup
        const events: Record<string, unknown>[] = [];
        const outcomes: Record<string, unknown>[] = [];
        const methods: string[] = [];
        let spawnCmd: string[] = [];

        await withVirtualAcpSpawn(
          (msg, server) => {
            if (typeof msg.method === "string") {
              methods.push(msg.method);
              if (msg.method === "initialize") {
                server.send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
              } else if (msg.method === "session/load" || msg.method === "session/resume") {
                server.send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "not found" } });
              } else if (msg.method === "session/new") {
                server.send({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    sessionId: "sess-new-1",
                    models: { currentModelId: "m1", availableModels: [{ modelId: "m1", name: "M1" }, { modelId: "m2" }] },
                    modes: { currentModeId: "ask", availableModes: [{ id: "ask" }, { id: "auto" }] },
                  },
                });
              } else if (msg.method === "session/set_model") {
                server.send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unsupported" } });
              } else if (msg.method === "session/set_config_option" || msg.method === "session/set_mode") {
                server.send({ jsonrpc: "2.0", id: msg.id, result: {} });
              } else if (msg.method === "session/prompt") {
                // Stream thinking, text, ask_question pending, tool_call running -> completed, failed tool, and 2 permissions
                server.send({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: { update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hmm" } } },
                });
                server.send({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } } },
                });
                server.send({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: { update: { sessionUpdate: "tool_call", toolCallId: "aq-1", name: "ask_question", status: "pending" } },
                });
                server.send({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: {
                    update: {
                      sessionUpdate: "tool_call",
                      toolCallId: "t-1",
                      name: "Edit",
                      args: { path: "a.md" },
                      status: "in_progress",
                    },
                  },
                });
                server.send({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: { update: { sessionUpdate: "tool_call_update", toolCallId: "t-1", status: "completed" } },
                });
                server.send({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: {
                    update: {
                      sessionUpdate: "tool_call",
                      toolCallId: "t-2",
                      name: "Bash",
                      status: "failed",
                      rawOutput: { error: "boom" },
                    },
                  },
                });
                // Permission 1: ONLY a deny option! Approving it MUST cancel (never select deny & emit running!)
                server.send({
                  jsonrpc: "2.0",
                  id: "p-deny-only",
                  method: "session/request_permission",
                  params: {
                    toolCall: { toolCallId: "perm-1", name: "Bash", args: { command: "rm -rf /" } },
                    options: [{ optionId: "deny", kind: "reject_once" }],
                  },
                });
                // Permission 2: ALLOW_SESSION_CHOICE enables autoApproveSession
                server.send({
                  jsonrpc: "2.0",
                  id: "p-allow-sess",
                  method: "session/request_permission",
                  params: {
                    toolCall: { toolCallId: "perm-2", name: "Read", args: { path: "x.md" } },
                    options: [
                      { optionId: "allow", kind: "allow_once" },
                      { optionId: "deny", kind: "reject_once" },
                    ],
                  },
                });
                server.send({ jsonrpc: "2.0", id: msg.id, result: {} });
              }
            } else if (msg.id === "p-deny-only" || msg.id === "p-allow-sess" || msg.id === "p-auto-empty") {
              outcomes.push({ id: msg.id, outcome: (msg.result as { outcome?: unknown })?.outcome });
              if (msg.id === "p-allow-sess") {
                // Now autoApproveSession is true; send a permission with ONLY a deny option -> MUST cancel & emit error!
                server.send({
                  jsonrpc: "2.0",
                  id: "p-auto-empty",
                  method: "session/request_permission",
                  params: {
                    toolCall: { toolCallId: "perm-3", name: "Write", args: { path: "y.md" } },
                    options: [{ optionId: "deny", kind: "reject_once" }],
                  },
                });
              }
            }
          },
          async (server) => {
            const driver = createAcpDriver({
              id: "test",
              label: "Test",
              command: "fake-acp",
              args: ["--acp"],
              addDirFlag: "--add-dir",
              autoApproveFlag: "--yolo",
              extraArgs: ["--extra"],
            });
            const handle = await driver.open({
              cwd: "/repo",
              addDirs: ["/repo", "/docs"],
              resumeId: "old-sess",
              model: "m2",
              mode: "ask",
              mcpServers: [{ name: "erga", command: "bun", args: ["mcp"], env: { FOO: "bar" } }],
            });
            spawnCmd = [...(server.spawnedArgs[0] ?? [])];
            handle.onEvent((e) => events.push(e as unknown as Record<string, unknown>));
            let closedCalled = 0;
            handle.onClose(() => closedCalled++);
            await handle.prompt({
              text: "go",
              attachments: [
                { name: "img.png", type: "image/png", kind: "image", data: "abc" },
                { name: "f.txt", type: "text/plain", kind: "text", data: "txt" },
              ],
            });
            // Answer unknown callId -> false
            const unknownAns = await handle.answer("nope", true);
            // Answer deny-only permission with approve:true -> MUST cancel & emit error
            const ansDenyOnly = await handle.answer("perm-1", true);
            // Answer perm-2 with ALLOW_SESSION_CHOICE -> selects allow & triggers perm-3 auto-check
            const ansAllowSess = await handle.answer("perm-2", true, ALLOW_SESSION_CHOICE);
            await flushTurns(4);
            // Empty prompt is a no-op
            await handle.prompt({ text: "" });
            await handle.close();
            // onClose after closed fires immediately
            let postCloseCalled = 0;
            handle.onClose(() => postCloseCalled++);
            observe("reach", "acp-deny-only-and-empty");
            observe("reach", "acp-resume-and-streaming");

            const perm1Ev = events.filter((e) => e.t === "tool" && e.id === "perm-1").at(-1);
            const perm3Ev = events.filter((e) => e.t === "tool" && e.id === "perm-3").at(-1);
            const aqDone = events.some((e) => e.t === "tool" && e.id === "aq-1" && e.status === "done");
            const t1Done = events.some((e) => e.t === "tool" && e.id === "t-1" && e.status === "done");
            const t2Err = events.some((e) => e.t === "tool" && e.id === "t-2" && e.status === "error" && e.detail === "boom");
            observe("result", {
              choiceKinds: choices.map((c) => [c.id, c.label, c.kind]),
              denyOnlyHasNoAllowSession: !denyOnlyChoices.some((c) => c.id === ALLOW_SESSION_CHOICE),
              spawnArgs: spawnCmd,
              sessionId: handle.sessionId,
              modelAfterFallback: handle.model,
              resumeTriedAll: methods.includes("session/load") && methods.includes("session/resume") && methods.includes("session/new"),
              unknownAns,
              ansDenyOnly,
              ansAllowSess,
              outcomes,
              perm1Status: perm1Ev?.status ?? null,
              perm3Status: perm3Ev?.status ?? null,
              aqDone,
              t1Done,
              t2Err,
              closedCalled,
              postCloseCalled,
              isClosed: handle.closed,
            });
          }
        );
      },
    },
  ],
  model: () => ({
    choiceKinds: [
      ["deny", "Deny", "deny"],
      ["deny_all", "Always deny", "deny"],
      ["allow_once", "Allow once", "allow"],
      ["custom", "Run safe", "allow"],
      ["allow_always", "Always allow", "always"],
      [ALLOW_SESSION_CHOICE, "Allow all (session)", "always"],
    ],
    denyOnlyHasNoAllowSession: true,
    spawnArgs: ["fake-acp", "--acp", "--extra", "--add-dir", "/docs"],
    sessionId: "sess-new-1",
    modelAfterFallback: "m2",
    resumeTriedAll: true,
    unknownAns: false,
    ansDenyOnly: true,
    ansAllowSess: true,
    outcomes: [
      { id: "p-deny-only", outcome: { outcome: "cancelled" } },
      { id: "p-allow-sess", outcome: { outcome: "selected", optionId: "allow" } },
      { id: "p-auto-empty", outcome: { outcome: "cancelled" } },
    ],
    perm1Status: "error",
    perm3Status: "error",
    aqDone: true,
    t1Done: true,
    t2Err: true,
    closedCalled: 1,
    postCloseCalled: 1,
    isClosed: true,
  }),
  check: (_h, trace, expected) => {
    const obs = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("bridge.acp.permission_and_session", "result", obs, expected) ?? pass;
  },
  determinism: true,
  calibrations: [
    {
      name: "rejects-deny-option-marked-running",
      law: "bridge.acp.permission_and_session",
      history: "acp-safety-all",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result" ? { ...o, value: { ...(o.value as Record<string, unknown>), perm1Status: "running" } } : o
        ),
    },
  ],
});

// ================================================================ 4. transcript.ts TranscriptTailer split UTF-8 + truncation + mirror

defineOracle<string>({
  id: "bridge-transcript-tailer-utf8-and-mirror",
  owns: ["bridge/attach/transcript.ts"],
  law: {
    id: "bridge.transcript.utf8_and_mirror",
    statement:
      "TranscriptTailer decodes multi-byte UTF-8 split across read ticks losslessly, resets cleanly on truncation, and tails files created after start; mirrorStep handles Claude, Codex, and Antigravity streaming, tools, errors, and compaction.",
    authority: "bridge/attach/transcript.ts",
  },
  states: ["tailer-utf8-and-truncate", "mirror-all-agents"],
  histories: {
    fixed: [{ name: "tailer-and-mirror-all", history: "all", enters: ["tailer-utf8-and-truncate", "mirror-all-agents"] }],
  },
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(_h, observe) {
        const lines: string[] = [];
        await withTempDir("erga-tail-", async (dir) => {
          const p = join(dir, "session.jsonl");
          const vw = createVirtualWatcher();
          const tailer = new TranscriptTailer({
            resolvePath: () => p,
            pollMs: 60_000,
            watch: vw.watch,
            onLine: (l) => lines.push(l),
          });
          tailer.start();
          try {
            // File created AFTER start: write first half of a 4-byte UTF-8 emoji 🚀
            const fullLine = Buffer.from('{"text":"hello 🚀 world"}\n', "utf8");
            const emojiIdx = fullLine.indexOf(0xf0);
            const fd = openSync(p, "w");
            writeSync(fd, fullLine.subarray(0, emojiIdx + 2));
            closeSync(fd);
            tailer.poke();
            // Now append the remaining 2 bytes of 🚀 + rest of line
            const fd2 = openSync(p, "a");
            writeSync(fd2, fullLine.subarray(emojiIdx + 2));
            closeSync(fd2);
            vw.emit("change", "session.jsonl");
            // Truncate file to a shorter new line -> must reset offset to 0 & emit!
            writeFileSync(p, '{"after":"trunc"}\n', "utf8");
            tailer.poke();
          } finally {
            tailer.stop();
          }
        });
        observe("reach", "tailer-utf8-and-truncate");

        // Exercise mirrorStep across Claude, Codex, Antigravity
        let cs = INITIAL_MIRROR_STATE;
        const c1 = mirrorStep(cs, {
          on: "line",
          agent: "claude-code",
          raw: JSON.stringify({ type: "user", message: { content: "hi claude" } }),
        });
        cs = c1.state;
        const c2 = mirrorStep(cs, {
          on: "line",
          agent: "claude-code",
          raw: JSON.stringify({
            type: "assistant",
            message: {
              content: [
                { type: "thinking", thinking: "plan" },
                { type: "tool_use", id: "tu1", name: "Read", input: { file_path: "a.ts" } },
                { type: "text", text: "done!" },
              ],
            },
          }),
        });
        cs = c2.state;
        const c3 = mirrorStep(cs, {
          on: "line",
          agent: "claude-code",
          raw: JSON.stringify({
            type: "user",
            message: { content: [{ type: "tool_result", tool_use_id: "tu1", is_error: true, content: "err" }] },
          }),
        });
        cs = c3.state;

        let xs = INITIAL_MIRROR_STATE;
        const x1 = mirrorStep(xs, {
          on: "line",
          agent: "codex",
          raw: JSON.stringify({
            type: "response_item",
            payload: { type: "message", role: "user", content: [{ type: "input_text", text: "hi codex" }] },
          }),
        });
        xs = x1.state;
        const x2 = mirrorStep(xs, {
          on: "line",
          agent: "codex",
          raw: JSON.stringify({
            type: "response_item",
            payload: { type: "function_call", call_id: "fc1", name: "shell", arguments: JSON.stringify({ command: "ls" }) },
          }),
        });
        xs = x2.state;
        const x3 = mirrorStep(xs, {
          on: "line",
          agent: "codex",
          raw: JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "fc1", output: "ok" } }),
        });
        xs = x3.state;
        const x4 = mirrorStep(xs, {
          on: "line",
          agent: "codex",
          raw: JSON.stringify({
            type: "response_item",
            payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "codex reply" }] },
          }),
        });
        xs = x4.state;
        const x5 = mirrorStep(xs, {
          on: "line",
          agent: "codex",
          raw: JSON.stringify({ type: "event_msg", payload: { type: "task_complete" } }),
        });
        xs = x5.state;

        let as = INITIAL_MIRROR_STATE;
        const a1 = mirrorStep(as, {
          on: "line",
          agent: "antigravity",
          raw: JSON.stringify({ step: 1, status: "DONE", type: "USER_INPUT", content: "hi agy" }),
        });
        as = a1.state;
        const a2 = mirrorStep(as, {
          on: "line",
          agent: "antigravity",
          raw: JSON.stringify({
            step: 2,
            status: "DONE",
            type: "PLANNER_RESPONSE",
            thinking: "think",
            content: "agy reply",
            tool_calls: [],
          }),
        });
        observe("reach", "mirror-all-agents");

        observe("result", {
          tailLines: lines,
          claudeToolErr: c3.events.some((e) => e.t === "tool" && e.id === "tu1" && e.status === "error"),
          codexTurnEnded: x5.events.some((e) => e.t === "turn_done") && x4.events.some((e) => e.t === "text" && e.delta === "codex reply"),
          agyUserAndReply: a1.events.some((e) => e.t === "user") && a2.events.some((e) => e.t === "text" && e.delta === "agy reply"),
        });
      },
    },
  ],
  model: () => ({
    tailLines: ['{"text":"hello 🚀 world"}', '{"after":"trunc"}'],
    claudeToolErr: true,
    codexTurnEnded: true,
    agyUserAndReply: true,
  }),
  check: (_h, trace, expected) => {
    const obs = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("bridge.transcript.utf8_and_mirror", "result", obs, expected) ?? pass;
  },
  determinism: true,
  calibrations: [
    {
      name: "rejects-corrupted-utf8-split",
      law: "bridge.transcript.utf8_and_mirror",
      history: "tailer-and-mirror-all",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result"
            ? {
                ...o,
                value: { ...(o.value as Record<string, unknown>), tailLines: ['{"text":"hello \uFFFD\uFFFD world"}', '{"after":"trunc"}'] },
              }
            : o
        ),
    },
  ],
});
