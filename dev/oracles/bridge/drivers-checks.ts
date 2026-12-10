// Deep checks for bridge/drivers/{stdio,presets,acp}.ts:
//   - stdio.ts: extractToolPath (all 18 keys + truncation + whitespace), spawnAgent (with/without env),
//     attachmentNote, DriverEvents (multi-listener + re-entrant unsub), writeLine, readLines (stderr/stdout), endProcess.
//   - presets.ts: AGENT_PRESETS sessionMeta, parseCommandString, detectAgents (direct/bunx/missing), resolveAgentPreset.
//   - acp.ts: createAcpDriver spawn flags/addDirs/abort, initTimeoutMs, resumeId fallback chain (load->resume->new),
//     _meta/mcpServers forwarding, mode/model filtering, then delegates live-session checks to drivers-acp-checks.ts.

import { createAcpDriver } from "../../../bridge/drivers/acp.ts";
import { AGENT_PRESETS, detectAgents, parseCommandString, resolveAgentPreset } from "../../../bridge/drivers/presets.ts";
import {
  type AgentProcess,
  attachmentNote,
  DriverEvents,
  type DriverEvent,
  endProcess,
  extractToolPath,
  readLines,
  spawnAgent,
  writeLine,
} from "../../../bridge/drivers/stdio.ts";
import { runAcpLiveChecks, settleFast, waitUntil } from "./drivers-acp-checks.ts";
import { withVirtualAcpSpawn } from "./helpers.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

export async function runBridgeDriversChecks(): Promise<void> {
  // ================================================================ 1. stdio.ts
  assert(extractToolPath("any", undefined) === null, "undefined args -> null");
  const pathKeys = [
    "path",
    "Path",
    "file_path",
    "filePath",
    "TargetFile",
    "AbsolutePath",
    "SearchPath",
    "DirectoryPath",
    "document",
    "url",
  ];
  for (const k of pathKeys) {
    assert(extractToolPath("t", { [k]: "  /a/b.ts  " }) === "/a/b.ts", `extractToolPath trims ${k}`);
    assert(extractToolPath("t", { [k]: "x".repeat(200) })?.length === 140, `extractToolPath caps ${k} at 140`);
  }
  assert(extractToolPath("t", { path: "   ", file_path: "real.ts" }) === "real.ts", "blank path falls through to next key");
  const cmdKeys = ["command", "CommandLine", "cmd", "query", "Query", "pattern", "Pattern"];
  for (const k of cmdKeys) {
    assert(extractToolPath("t", { [k]: "  echo hi  " }) === "echo hi", `extractToolPath trims ${k}`);
    assert(extractToolPath("t", { [k]: "y".repeat(150) })?.length === 100, `extractToolPath caps ${k} at 100`);
  }
  assert(extractToolPath("t", { command: "   ", cmd: "ls" }) === "ls", "blank command falls through");
  assert(extractToolPath("call_mcp_tool", { toolName: "z".repeat(130) })?.length === 100, "call_mcp_tool caps toolName at 100");
  assert(extractToolPath("other_tool", { toolName: "read" }) === null, "toolName ignored for non-call_mcp_tool");
  assert(extractToolPath("call_mcp_tool", { toolName: 42 }) === null, "non-string toolName ignored");

  // spawnAgent forwards cmd, cwd, pipe stdio, optional env
  const origSpawn = Bun.spawn;
  const spawnCalls: { cmd: string[]; opts: Record<string, unknown> }[] = [];
  (Bun as unknown as { spawn: unknown }).spawn = (cmd: string[], opts: Record<string, unknown>) => {
    spawnCalls.push({ cmd: [...cmd], opts });
    return { stdin: { write() {}, end() {} }, stdout: new ReadableStream(), stderr: new ReadableStream(), kill() {} };
  };
  try {
    spawnAgent(["bin", "--a"], "/work");
    spawnAgent(["bin", "--b"], "/work2", { FOO: "1" });
  } finally {
    (Bun as unknown as { spawn: unknown }).spawn = origSpawn;
  }
  assert(
    JSON.stringify(spawnCalls[0]!.cmd) === JSON.stringify(["bin", "--a"]) &&
      spawnCalls[0]!.opts.cwd === "/work" &&
      spawnCalls[0]!.opts.stdin === "pipe" &&
      spawnCalls[0]!.opts.stdout === "pipe" &&
      spawnCalls[0]!.opts.stderr === "pipe" &&
      !("env" in spawnCalls[0]!.opts) &&
      (spawnCalls[1]!.opts.env as Record<string, string>).FOO === "1",
    `spawnAgent options mismatch: ${JSON.stringify(spawnCalls)}`
  );

  // attachmentNote exact formats
  assert(
    attachmentNote({ name: "i.png", type: "image/png", kind: "image", data: "b64", path: "/p/i.png" }) ===
      "Attached image: i.png (saved at /p/i.png)" &&
      attachmentNote({ name: "i.png", type: "image/png", kind: "image", data: "b64" }) === "Attached image: i.png" &&
      attachmentNote({ name: "f.txt", type: "text/plain", kind: "text", data: "abc", path: "/p/f.txt" }) ===
        "Attached file f.txt (saved at /p/f.txt):\nabc" &&
      attachmentNote({ name: "f.txt", type: "text/plain", kind: "text", data: "abc" }) === "Attached file f.txt:\nabc",
    "attachmentNote formats image/text with and without path"
  );

  // DriverEvents: multi-listener, re-entrant unsubscribe, normal unsubscribe
  class TestEmitter extends DriverEvents {
    fire(ev: DriverEvent) {
      this.emit(ev);
    }
  }
  const em = new TestEmitter();
  const seen1: string[] = [];
  const seen2: string[] = [];
  let unsub1 = () => {};
  unsub1 = em.onEvent((e) => {
    seen1.push(e.t);
    unsub1();
  });
  const unsub2 = em.onEvent((e) => seen2.push(e.t));
  em.fire({ t: "held" });
  em.fire({ t: "turn_done" });
  unsub2();
  em.fire({ t: "held" });
  assert(
    JSON.stringify(seen1) === JSON.stringify(["held"]) && JSON.stringify(seen2) === JSON.stringify(["held", "turn_done"]),
    "DriverEvents handles re-entrant & explicit unsub"
  );

  // writeLine, readLines (stderr multi-chunk/blank/400-cap/tail, stdout split-chunk/blank/bad-json/primitives/array/unterminated-final/EOF), endProcess
  const written: string[] = [];
  let stdinEnded = 0;
  let procKilled = 0;
  let outCtrl!: ReadableStreamDefaultController<Uint8Array>;
  let errCtrl!: ReadableStreamDefaultController<Uint8Array>;
  const fakeProc = {
    stdin: {
      write(s: string) {
        written.push(s);
        return s.length;
      },
      end() {
        stdinEnded++;
      },
    },
    stdout: new ReadableStream<Uint8Array>({
      start(c) {
        outCtrl = c;
      },
    }),
    stderr: new ReadableStream<Uint8Array>({
      start(c) {
        errCtrl = c;
      },
    }),
    kill() {
      procKilled++;
    },
  } as unknown as AgentProcess;
  writeLine(fakeProc, { a: 1 });
  assert(written[0] === '{"a":1}\n', "writeLine serializes JSON + newline");

  const msgs: Record<string, unknown>[] = [];
  const errLogs: string[] = [];
  let ended = 0;
  readLines(
    fakeProc,
    "mytag",
    (m) => msgs.push(m),
    () => ended++,
    (l) => errLogs.push(l)
  );
  const enc = new TextEncoder();
  errCtrl.enqueue(enc.encode("   \n  "));
  errCtrl.enqueue(enc.encode(`  ${"E".repeat(450)}  `));
  errCtrl.enqueue(new Uint8Array([0xc3]));
  errCtrl.close();
  outCtrl.enqueue(enc.encode('\n   \nnot-json\nnull\n123\n[1,2]\n{"first":'));
  outCtrl.enqueue(enc.encode('1}\n{"second":2}'));
  outCtrl.close();
  await waitUntil(() => ended === 1 && errLogs.length >= 2, "readLines processed stdout & stderr");
  assert(
    JSON.stringify(msgs) === JSON.stringify([{ first: 1 }, { second: 2 }]) &&
      errLogs[0] === `[mytag stderr] ${"E".repeat(400)}` &&
      errLogs[1] === "[mytag stderr] \uFFFD" &&
      ended === 1,
    `readLines output mismatch: msgs=${JSON.stringify(msgs)} errLogs=${JSON.stringify(errLogs)}`
  );
  endProcess(fakeProc);
  assert(stdinEnded === 1 && procKilled === 1, "endProcess ends stdin and kills proc");
  endProcess({
    stdin: {
      end() {
        throw new Error("end-boom");
      },
    },
    kill() {
      throw new Error("kill-boom");
    },
  } as unknown as AgentProcess);

  // ================================================================ 2. presets.ts
  const agyPreset = AGENT_PRESETS.find((p) => p.id === "antigravity")!;
  assert(
    JSON.stringify(agyPreset.sessionMeta?.({ cwd: "/d", systemPrompt: "sys" })) ===
      JSON.stringify({ antigravity: { systemPrompt: "sys" } }) && agyPreset.sessionMeta?.({ cwd: "/d" }) === undefined,
    "antigravity sessionMeta includes systemPrompt only when set"
  );

  assert(parseCommandString("").length === 0 && parseCommandString("   \t\n  ").length === 0, "empty/whitespace command -> []");
  assert(
    JSON.stringify(parseCommandString(`a 'x \\"y\\"' "z \\"w\\" \\\\"  b`)) === JSON.stringify(["a", 'x \\"y\\"', 'z "w" \\', "b"]),
    "parseCommandString handles single vs double quote backslash rules"
  );
  assert(
    JSON.stringify(parseCommandString(`"trail\\`)) === JSON.stringify(["trail\\"]),
    "parseCommandString handles trailing backslash at end of input"
  );

  // detectAgents & resolveAgentPreset full matrix (killing L121, L124, L163, L165, L166, L181!)
  const mkWhich = (m: Record<string, string>) => (b: string) => m[b] ?? null;
  const detAllMissing = detectAgents(mkWhich({}));
  assert(
    detAllMissing.length === AGENT_PRESETS.length &&
      detAllMissing.every((d) => !d.available && d.via === "missing") &&
      detAllMissing.find((d) => d.id === "claude-code")!.command === "bunx" &&
      detAllMissing.find((d) => d.id === "claude-code")!.args[0] === "@agentclientprotocol/claude-agent-acp" &&
      detAllMissing.find((d) => d.id === "gemini")!.command === "gemini" &&
      detAllMissing.find((d) => d.id === "gemini")!.args[0] === "--acp",
    "detectAgents missing presets report bunx or bin defaults"
  );
  const detBunxOnly = detectAgents(mkWhich({ bunx: "/usr/bin/bunx" }));
  assert(
    detBunxOnly.every((d) => !d.available),
    "bunx without detectBin does not mark claude/codex/pi available"
  );
  const detBunxAvail = detectAgents(mkWhich({ claude: "/bin/claude", bunx: "/usr/bin/bunx" }));
  const claudeBunx = detBunxAvail.find((d) => d.id === "claude-code")!;
  assert(
    claudeBunx.available === true &&
      claudeBunx.via === "bunx" &&
      claudeBunx.command === "/usr/bin/bunx" &&
      JSON.stringify(claudeBunx.args) === JSON.stringify(["@agentclientprotocol/claude-agent-acp"]),
    "detectAgents bunx fallback sets available:true and package args (kills L124!)"
  );
  const detDirect = detectAgents(mkWhich({ agy: "/bin/agy", "claude-agent-acp": "/bin/ca" }));
  const agyDirect = detDirect.find((d) => d.id === "antigravity")!;
  assert(
    agyDirect.available === true &&
      agyDirect.via === "direct" &&
      agyDirect.command === "/bin/agy" &&
      JSON.stringify(agyDirect.args) === JSON.stringify(["acp"]) &&
      detDirect.find((d) => d.id === "claude-code")!.via === "direct",
    "detectAgents prefers direct binary with exact args (kills L121!)"
  );

  // resolveAgentPreset --acp
  let acpEmptyErr = "";
  try {
    resolveAgentPreset({ acp: "   " }, mkWhich({}));
  } catch (e) {
    acpEmptyErr = e instanceof Error ? e.message : String(e);
  }
  assert(acpEmptyErr === "Empty --acp command.", `empty --acp error: ${acpEmptyErr}`);
  const winAcp = resolveAgentPreset({ acp: `'C:\\Tools\\My Agent.exe' --stdio` }, mkWhich({}));
  const slashAcp = resolveAgentPreset({ acp: `/`, label: "Custom" }, mkWhich({}));
  assert(
    winAcp.id === "my-agent.exe" &&
      winAcp.label === "My Agent.exe" &&
      winAcp.command === "C:\\Tools\\My Agent.exe" &&
      JSON.stringify(winAcp.args) === JSON.stringify(["--stdio"]) &&
      slashAcp.id === "acp" &&
      slashAcp.label === "Custom",
    `resolveAgentPreset --acp edge cases: ${JSON.stringify({ winAcp, slashAcp })}`
  );

  // resolveAgentPreset --agent: direct hit (L163/L165/L166), aliases, bunx fallback, missing bin+args fallback, unknown error
  const byAliasAgy = resolveAgentPreset({ agent: "AGY", label: "My Agy" }, mkWhich({ agy: "/bin/agy", gemini: "/bin/gemini" }));
  const byDirectGemini = resolveAgentPreset({ agent: "gemini" }, mkWhich({ agy: "/bin/agy", gemini: "/bin/gemini" }));
  const byMissingGemini = resolveAgentPreset({ agent: "gemini" }, mkWhich({}));
  const byAliasClaudeAgent = resolveAgentPreset({ agent: "CLAUDE-AGENT" }, mkWhich({ bunx: "/bin/bunx" }));
  const byMissingNoBunx = resolveAgentPreset({ agent: "claude-code" }, mkWhich({}));
  assert(
    byAliasAgy.id === "antigravity" &&
      byAliasAgy.label === "My Agy" &&
      byAliasAgy.command === "/bin/agy" &&
      JSON.stringify(byAliasAgy.args) === JSON.stringify(["acp"]) &&
      byAliasAgy.addDirFlag === "--add-dir" &&
      byAliasAgy.autoApproveFlag === "--dangerously-skip-permissions" &&
      typeof byAliasAgy.sessionMeta === "function" &&
      byDirectGemini.command === "/bin/gemini" &&
      JSON.stringify(byDirectGemini.args) === JSON.stringify(["--acp"]) &&
      byMissingGemini.command === "gemini" &&
      JSON.stringify(byMissingGemini.args) === JSON.stringify(["--acp"]) &&
      byAliasClaudeAgent.id === "claude-code" &&
      byAliasClaudeAgent.command === "/bin/bunx" &&
      byAliasClaudeAgent.args[0] === "@agentclientprotocol/claude-agent-acp" &&
      byMissingNoBunx.command === "claude-agent-acp" &&
      byMissingNoBunx.args.length === 0,
    "resolveAgentPreset --agent handles direct, aliases, bunx fallback, and missing fallback with args"
  );
  let unknownAgentErr = "";
  try {
    resolveAgentPreset({ agent: "ghost" }, mkWhich({}));
  } catch (e) {
    unknownAgentErr = e instanceof Error ? e.message : String(e);
  }
  assert(
    unknownAgentErr.includes('Unknown agent "ghost"') && unknownAgentErr.includes("antigravity, claude-code, codex, pi, gemini, opencode"),
    `unknown agent error: ${unknownAgentErr}`
  );

  // resolveAgentPreset auto-detect (available vs none)
  const autoAgy = resolveAgentPreset({ label: "Auto" }, mkWhich({ opencode: "/bin/opencode" }));
  const autoDefaultLabel = resolveAgentPreset({}, mkWhich({ opencode: "/bin/opencode" }));
  assert(
    autoAgy.id === "opencode" && autoAgy.label === "Auto" && autoAgy.command === "/bin/opencode" && autoDefaultLabel.label === "OpenCode",
    "resolveAgentPreset auto-detect picks first available"
  );
  let noneErr = "";
  try {
    resolveAgentPreset({}, mkWhich({}));
  } catch (e) {
    noneErr = e instanceof Error ? e.message : String(e);
  }
  assert(
    noneErr.includes("No standalone ACP agent detected on PATH (antigravity, claude-code, codex, pi, gemini, opencode)"),
    `no agent detected error: ${noneErr}`
  );

  // ================================================================ 3. acp.ts: open/init/spawn/resume/timeout/abort
  // 3a. Pre-aborted signal rejects before spawning
  await withVirtualAcpSpawn(
    () => {},
    async (server) => {
      const drv = createAcpDriver({ id: "a", label: "A", command: "agent", args: ["acp"], initTimeoutMs: 120 });
      const ac = new AbortController();
      ac.abort();
      const r = await settleFast(drv.open({ cwd: "/work", signal: ac.signal }), "pre-aborted open");
      assert(!r.ok && String(r.error).includes("ACP session closed") && server.spawnedArgs.length === 0, "pre-aborted open skips spawn");
    }
  );

  // 3b. Init timeout closes & kills process WITHOUT sending session/close (kills L434!)
  await withVirtualAcpSpawn(
    () => {
      /* never respond to initialize */
    },
    async (server) => {
      const drv = createAcpDriver({ id: "t", label: "T", command: "agent", args: [], initTimeoutMs: 30 });
      const r = await settleFast(drv.open({ cwd: "/work" }), "init timeout", 300);
      assert(
        !r.ok &&
          String(r.error).includes("ACP initialize timed out after 30ms") &&
          server.killed &&
          !server.received.some((m) => m.method === "session/close"),
        `init timeout error & kill without session/close: ${JSON.stringify(r)} killed=${server.killed}`
      );
    }
  );

  // 3c. Mid-init abort kills process & rejects
  await withVirtualAcpSpawn(
    () => {
      /* hold initialize */
    },
    async (server) => {
      const drv = createAcpDriver({ id: "ab", label: "AB", command: "agent", args: [], initTimeoutMs: 250 });
      const ac = new AbortController();
      const p = drv.open({ cwd: "/work", signal: ac.signal });
      await waitUntil(() => server.received.some((m) => m.method === "initialize"), "init sent before abort");
      ac.abort();
      const r = await settleFast(p, "mid-init abort");
      assert(
        !r.ok && r.error instanceof Error && r.error.message === "ACP session closed" && server.killed,
        `mid-init abort kills proc and rejects with exact closed message: ${JSON.stringify(r)}`
      );
    }
  );

  // 3d. Spawn flags (extraArgs, autoApproveFlag only when autoApprove:true, addDirFlag skips cwd & empty) + resumeId fallback chain!
  for (const mode of ["load-no-id", "resume-fallback", "new-fallback"] as const) {
    const logs: string[] = [];
    await withVirtualAcpSpawn(
      (msg, server) => {
        if (msg.method === "initialize") {
          server.send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
          return;
        }
        if (msg.method === "session/load") {
          if (mode === "load-no-id") {
            server.send({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                models: { currentModelId: "m1", availableModels: [{ modelId: "m1", name: "Model One" }, { modelId: "m2" }] },
                modes: { availableModes: [{ id: "auto" }, { id: "code" }] },
              },
            });
          } else {
            server.send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "no load" } });
          }
          return;
        }
        if (msg.method === "session/resume") {
          if (mode === "resume-fallback") {
            server.send({
              jsonrpc: "2.0",
              id: msg.id,
              result: { sessionId: "resumed-sid", models: { availableModels: [{ modelId: "m1" }] } },
            });
          } else {
            server.send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000 } });
          }
          return;
        }
        if (msg.method === "session/new") {
          server.send({ jsonrpc: "2.0", id: msg.id, result: {} });
          return;
        }
        if (msg.method === "session/set_mode" || msg.method === "session/set_model") {
          server.send({ jsonrpc: "2.0", id: msg.id, error: { message: "use config" } });
          return;
        }
        if (msg.method === "session/set_config_option") {
          server.send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
        }
      },
      async (server) => {
        const drv = createAcpDriver(
          {
            id: "acp-chain",
            label: "Chain",
            command: "mybin",
            args: ["acp"],
            extraArgs: ["--sandbox"],
            autoApproveFlag: "--yolo",
            addDirFlag: "--add-dir",
            sessionMeta: (o) => (o.systemPrompt ? { sp: o.systemPrompt } : undefined),
            initTimeoutMs: 200,
          },
          (l) => logs.push(l)
        );
        const hR = await settleFast(
          drv.open({
            cwd: "/repo",
            addDirs: mode === "load-no-id" ? ["", "/repo", "/doc"] : undefined,
            autoApprove: mode === "load-no-id",
            resumeId: "orig-resume",
            systemPrompt: mode === "load-no-id" ? "be nice" : undefined,
            mcpServers: [
              { name: "erga", command: "eb", args: ["mcp"], env: { K: "V" } },
              { name: "noenv", command: "eb2", args: ["a"] },
            ],
            mode: mode === "load-no-id" ? "code" : "missing-mode",
            model: mode === "load-no-id" ? "m2" : "missing-model",
          }),
          `open ${mode}`,
          300
        );
        assert(hR.ok, `open ${mode} failed: ${hR.ok ? "" : String(hR.error)}`);
        const h = hR.value;
        try {
          if (mode === "load-no-id") {
            assert(
              JSON.stringify(server.spawnedArgs[0]) === JSON.stringify(["mybin", "acp", "--sandbox", "--yolo", "--add-dir", "/doc"]) &&
                h.sessionId === "orig-resume" &&
                h.model === "m2" &&
                JSON.stringify(h.models) ===
                  JSON.stringify([
                    { id: "m1", label: "Model One" },
                    { id: "m2", label: "m2" },
                  ]),
              `load-no-id mismatch: args=${JSON.stringify(server.spawnedArgs[0])} sid=${h.sessionId} model=${h.model}`
            );
            const loadReq = server.received.find((m) => m.method === "session/load")!;
            const lp = loadReq.params as {
              _meta?: { sp: string };
              mcpServers: { args: string[]; env: { name: string; value: string }[] }[];
            };
            assert(
              lp._meta?.sp === "be nice" &&
                JSON.stringify(lp.mcpServers[0]!.args) === JSON.stringify(["mcp"]) &&
                lp.mcpServers[0]!.env[0]!.name === "K" &&
                lp.mcpServers[0]!.env[0]!.value === "V" &&
                lp.mcpServers[1]!.env.length === 0 &&
                server.received.some(
                  (m) => m.method === "session/set_config_option" && (m.params as { configId: string }).configId === "mode"
                ) &&
                server.received.some(
                  (m) => m.method === "session/set_config_option" && (m.params as { configId: string }).configId === "model"
                ),
              "load forwarded _meta, mcpServers args+env, and fell back to set_config_option for mode & model"
            );
          } else if (mode === "resume-fallback") {
            assert(
              !server.spawnedArgs[0]!.includes("--yolo") &&
                h.sessionId === "resumed-sid" &&
                !server.received.some((m) => m.method === "session/new") &&
                !server.received.some((m) => m.method === "session/set_mode") &&
                !server.received.some((m) => m.method === "session/set_model"),
              "resume fallback skips --yolo, skips missing mode/model, and skips session/new"
            );
            const loadReq = server.received.find((m) => m.method === "session/load")!;
            assert(!("_meta" in (loadReq.params as Record<string, unknown>)), "undefined sessionMeta omits _meta");
          } else {
            assert(
              h.sessionId === "orig-resume" &&
                server.received.some((m) => m.method === "session/new") &&
                logs.some((l) => l.includes("session resume orig-resume failed") && l.includes("ACP error -32000")),
              `new fallback logs error & opens fresh session: logs=${JSON.stringify(logs)}`
            );
          }
        } finally {
          await h.close();
        }
      }
    );
  }

  // 3e. Fresh session/new (no resumeId -> skips session/load, forwards _meta when set, omits when unset, skips addDirs without addDirFlag, dedups autoApproveFlag)
  await withVirtualAcpSpawn(
    (msg, server) => {
      if (msg.method === "initialize") server.send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
      else if (msg.method === "session/new") server.send({ jsonrpc: "2.0", id: msg.id, result: {} });
    },
    async (server) => {
      const drv = createAcpDriver({
        id: "dup",
        label: "Dup",
        command: "b",
        args: ["--yolo"],
        autoApproveFlag: "--yolo",
        sessionMeta: (o) => (o.systemPrompt ? { sp: o.systemPrompt } : undefined),
        initTimeoutMs: 150,
      });
      const h1R = await settleFast(drv.open({ cwd: "/c", addDirs: ["/other"], autoApprove: true, systemPrompt: "hi" }), "open h1");
      assert(h1R.ok, "h1 opened");
      const new1 = server.received.find((m) => m.method === "session/new")!;
      assert(
        server.spawnedArgs[0]!.filter((a) => a === "--yolo").length === 1 &&
          !server.spawnedArgs[0]!.includes("/other") &&
          !server.received.some((m) => m.method === "session/load") &&
          (new1.params as { _meta?: { sp: string } })._meta?.sp === "hi" &&
          h1R.value.sessionId.length > 10 &&
          h1R.value.model === null,
        "fresh session/new forwards _meta, dedups autoApproveFlag, skips addDirs when no addDirFlag, generates UUID"
      );
      await h1R.value.close();

      const h2R = await settleFast(drv.open({ cwd: "/c" }), "open h2");
      assert(h2R.ok, "h2 opened");
      const new2 = server.received.filter((m) => m.method === "session/new").at(-1)!;
      assert(!("_meta" in (new2.params as Record<string, unknown>)), "session/new omits _meta when sessionMeta returns undefined");
      await h2R.value.close();
    }
  );

  // ================================================================ 4. acp.ts live session checks
  await runAcpLiveChecks();
}
