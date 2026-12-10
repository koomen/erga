// Erga Oracle for Drivers, Attach Subsystem, and OAuth Auth:
//   - bridge/drivers/acp.ts, bridge/drivers/presets.ts, bridge/drivers/stdio.ts
//   - bridge/attach/transcript.ts, bridge/attach/driver.ts (dual real <-> toy for waiterStep), bridge/attach/detect.ts
//   - bridge/core/auth.ts (corrupt auth.json, unified OAuth 2.1 + PKCE discovery for Erga & Access, remote code paste, getAccessToken custom fetch, loopback XSS & concurrency)

import { Arbitrary, Schema } from "effect";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  attachConnectionId,
  canRestoreAttachedTarget,
  decideConnectCaller,
  formatAttachLabel,
  sanitizeAttachForDisk,
} from "../../../bridge/attach/detect.ts";
import {
  type AttachIO,
  createAttachedHandle,
  formatPanePrompt,
  INITIAL_WAITER_STATE,
  type WaiterEffect,
  type WaiterEvent,
  type WaiterState,
  waiterStep,
} from "../../../bridge/attach/driver.ts";
import { INITIAL_MIRROR_STATE, mirrorStep } from "../../../bridge/attach/transcript.ts";
import {
  cachedToken,
  discoverAuth,
  getAccessToken,
  isRemoteSession,
  oauthRemote,
  saveToken,
  shouldOpenBrowser,
  startOAuthLoopback,
} from "../../../bridge/core/auth.ts";
import { ALLOW_SESSION_CHOICE, createAcpDriver, permissionChoices } from "../../../bridge/drivers/acp.ts";
import { detectAgents, parseCommandString, resolveAgentPreset } from "../../../bridge/drivers/presets.ts";
import { attachmentNote, type DriverEvent, extractToolPath } from "../../../bridge/drivers/stdio.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { runAttachDriverDetectChecks } from "./attach-driver-detect-checks.ts";
import { runAttachTranscriptChecks } from "./attach-transcript-checks.ts";
import { settleFast } from "./drivers-acp-checks.ts";
import { runBridgeDriversChecks } from "./drivers-checks.ts";
import { createVirtualWatcher, flushTurns, withEnv, withFetchStub, withTempDir, withVirtualAcpSpawn } from "./helpers.ts";
import { TOY_WAITER_INIT, toyWaiterStep } from "./toy.ts";

// ================================================================ 1. ACP driver, presets & stdio helpers (D1, D2, D3)

defineOracle({
  id: "bridge-acp-and-presets",
  owns: ["bridge/drivers/acp.ts", "bridge/drivers/presets.ts", "bridge/drivers/stdio.ts"],
  law: {
    id: "bridge.drivers.acp_and_presets",
    statement:
      "AcpHandle.answer(id, true, 'reject') emits status 'error' matching permissionChoices deny classification; prompt on closed handle emits no orphan busy:true; parseCommandString preserves empty quoted args; resolveAgentPreset/detectAgents/extractToolPath/attachmentNote follow documented rules.",
    authority: "bridge/drivers/acp.ts; bridge/drivers/presets.ts; bridge/drivers/stdio.ts",
  },
  states: ["acp-permissions-and-close", "presets-and-stdio"],
  histories: {
    fixed: [{ name: "acp-presets-stdio-all", history: "run", enters: ["acp-permissions-and-close", "presets-and-stdio"] }],
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (_h, observe) => {
        let rejectChoiceEmitsErrorStatus = false;
        let closedPromptRejected = false;
        let closedPromptNoOrphanBusy = false;
        let closeListenerFired = false;

        await withVirtualAcpSpawn(
          (msg, server) => {
            if (msg.method === "initialize") server.send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
            else if (msg.method === "session/new") server.send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1" } });
            else if (msg.id !== undefined) server.send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unexpected" } });
          },
          async (server) => {
            const drv = createAcpDriver({ id: "fake", label: "Fake", command: "fake", args: [], initTimeoutMs: 150 });
            const openR = await settleFast(drv.open({ cwd: "/doc" }), "acp-and-presets open", 250);
            if (!openR.ok) throw openR.error;
            const handle = openR.value;
            const evs: DriverEvent[] = [];
            handle.onEvent((e) => evs.push(e));
            handle.onClose(() => {
              closeListenerFired = true;
            });

            server.send({
              jsonrpc: "2.0",
              id: 500,
              method: "session/request_permission",
              params: {
                toolCall: { toolCallId: "p-rej", name: "bash", args: { command: "rm -rf" } },
                options: [{ optionId: "reject" }, { optionId: "allow", kind: "allow_once" }],
              },
            });
            await flushTurns(3);
            await handle.answer("p-rej", true, "reject");
            const ansEv = evs.filter((e) => e.t === "tool" && e.id === "p-rej").at(-1);
            rejectChoiceEmitsErrorStatus = Boolean(ansEv && ansEv.t === "tool" && ansEv.status === "error");

            await handle.close();
            const beforeClosed = evs.length;
            const postClosePrompt = await settleFast(handle.prompt({ text: "after close" }), "closed prompt", 200);
            closedPromptRejected = !postClosePrompt.ok;
            const afterEvs = evs.slice(beforeClosed);
            closedPromptNoOrphanBusy = !afterEvs.some((e) => e.t === "busy");
          }
        );

        const choices = permissionChoices([
          { optionId: "allow_always", kind: "allow_always" },
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "deny", kind: "reject_always" },
          { optionId: "reject" },
        ]);
        const denyOnlyChoices = permissionChoices([{ optionId: "deny", kind: "reject_once" }]);
        const parsedEmpty = parseCommandString(`cmd "" '' "two \\"quoted\\" words" arg`);
        const fakeWhich = (bins: Record<string, string>) => (b: string) => bins[b] ?? null;
        const detected = detectAgents(fakeWhich({ claude: "/bin/claude", bunx: "/bin/bunx" }));
        const preset = resolveAgentPreset({ agent: "claude" }, fakeWhich({ claude: "/bin/claude", bunx: "/bin/bunx" }));
        const custom = resolveAgentPreset({ acp: `my-acp "" --flag` }, fakeWhich({}));
        const toolPath = extractToolPath("edit", { file_path: "src/app.ts" });
        const cmdPath = extractToolPath("bash", { command: "bun test" });
        const mcpPath = extractToolPath("call_mcp_tool", { toolName: "read" });
        const emptyPath = extractToolPath("noop", {});
        const noteWithPath = attachmentNote({
          name: "a.txt",
          type: "text/plain",
          kind: "text",
          data: "hi",
          path: ".erga-attachments/a.txt",
        });
        const noteNoPath = attachmentNote({ name: "b.txt", type: "text/plain", kind: "text", data: "yo" });
        const imgNoteWithPath = attachmentNote({ name: "p.png", type: "image/png", kind: "image", data: "b64", path: "/w/p.png" });
        const imgNoteNoPath = attachmentNote({ name: "p.png", type: "image/png", kind: "image", data: "b64" });

        observe("reach", "acp-permissions-and-close");
        observe("reach", "presets-and-stdio");
        observe("result", {
          rejectChoiceEmitsErrorStatus,
          closedPromptRejected,
          closedPromptNoOrphanBusy,
          closeListenerFired,
          choicesSummary: choices.map((c) => [c.id, c.label, c.kind]),
          denyOnlyNoSessionAll: denyOnlyChoices.length === 1 && denyOnlyChoices[0]!.label === "Deny",
          parsedEmpty,
          claudeViaBunx: detected.find((d) => d.id === "claude-code")?.via === "bunx" && preset.command === "/bin/bunx",
          customArgs: custom.args,
          toolPath,
          cmdPath,
          mcpPath,
          emptyPath,
          noteWithPathIncludesPath: noteWithPath.includes(".erga-attachments/a.txt"),
          noteNoPathText: noteNoPath,
          imgNoteWithPath,
          imgNoteNoPath,
        });
      },
    },
  ],
  model: () => ({
    rejectChoiceEmitsErrorStatus: true,
    closedPromptRejected: true,
    closedPromptNoOrphanBusy: true,
    closeListenerFired: true,
    choicesSummary: [
      ["deny", "Always deny", "deny"],
      ["reject", "Deny", "deny"],
      ["allow", "Allow once", "allow"],
      ["allow_always", "Always allow", "always"],
      [ALLOW_SESSION_CHOICE, "Allow all (session)", "always"],
    ],
    denyOnlyNoSessionAll: true,
    parsedEmpty: ["cmd", "", "", 'two "quoted" words', "arg"],
    claudeViaBunx: true,
    customArgs: ["", "--flag"],
    toolPath: "src/app.ts",
    cmdPath: "bun test",
    mcpPath: "read",
    emptyPath: null,
    noteWithPathIncludesPath: true,
    noteNoPathText: "Attached file b.txt:\nyo",
    imgNoteWithPath: "Attached image: p.png (saved at /w/p.png)",
    imgNoteNoPath: "Attached image: p.png",
  }),
  check: (_h, trace, expected) => {
    const obs = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("bridge.drivers.acp_and_presets", "result", obs, expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-reject-choice-marked-running",
      law: "bridge.drivers.acp_and_presets",
      history: "acp-presets-stdio-all",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result" ? { ...o, value: { ...(o.value as Record<string, unknown>), rejectChoiceEmitsErrorStatus: false } } : o
        ),
    },
  ],
});

// ================================================================ 2. Dual-target waiterStep (bridge/attach/driver.ts)

const WaiterOpSchema = Schema.Union([
  Schema.Struct({ op: Schema.Literal("prompt"), text: Schema.Literals(["p1", "p2", "p3"]) }),
  Schema.Struct({ op: Schema.Literal("wait_start") }),
  Schema.Struct({ op: Schema.Literal("wait_cancel") }),
  Schema.Struct({ op: Schema.Literal("detach") }),
]);

const WaiterHistorySchema = Schema.Struct({
  ops: Schema.Array(WaiterOpSchema).check(Schema.isBetweenLength(1, 10)),
});

type WaiterHistory = typeof WaiterHistorySchema.Type;
type WaiterStepFn = (s: WaiterState, ev: WaiterEvent) => { readonly state: WaiterState; readonly effect: WaiterEffect | null };

function driveWaiter(init: WaiterState, step: WaiterStepFn, h: WaiterHistory, observe: (cp: string, val: unknown) => void): void {
  let state = init;
  const delivered: string[] = [];
  const pushed: string[] = [];
  let detachedSignals = 0;

  for (const op of h.ops) {
    const before = state;
    const ev: WaiterEvent =
      op.op === "prompt" ? { on: "prompt", item: { text: `[erga-pane] ${op.text}`, rawText: op.text } } : { on: op.op };
    if (op.op === "prompt" && before.at === "open") pushed.push(op.text);
    const res = step(state, ev);
    state = res.state;
    if (res.effect?.do === "deliver") {
      delivered.push(res.effect.item.rawText);
      observe("reach", before.at === "open" && before.waiting ? "immediate-deliver" : "queue-deliver");
    } else if (res.effect?.do === "resolve_detached") {
      detachedSignals++;
      observe("reach", "detached-resolve");
    } else if (op.op === "wait_cancel") {
      observe("reach", "wait-cancel");
    }
  }
  observe("summary", {
    pushed,
    delivered,
    remainingQueue: state.at === "open" ? state.queue.map((q) => q.rawText) : [],
    finalAt: state.at,
    detachedSignals,
  });
}

defineOracle({
  id: "bridge-attach-waiter-machine",
  owns: ["bridge/attach/driver.ts"],
  law: {
    id: "bridge.attach.waiter",
    statement:
      "waiterStep delivers queued prompts in strict FIFO order without loss or duplication while open, wakes an active waiter immediately, and resolves detached once closed.",
    authority: "bridge/attach/driver.ts",
  },
  arbitrary: Arbitrary.schema(WaiterHistorySchema),
  states: ["immediate-deliver", "queue-deliver", "wait-cancel", "detached-resolve"],
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    fixed: [
      {
        name: "fifo-queue-cancel-immediate-detach",
        history: {
          ops: [
            { op: "prompt", text: "p1" },
            { op: "prompt", text: "p2" },
            { op: "wait_start" },
            { op: "wait_start" },
            { op: "wait_start" },
            { op: "wait_cancel" },
            { op: "wait_start" },
            { op: "prompt", text: "p3" },
            { op: "wait_start" },
            { op: "detach" },
          ],
        },
        enters: ["immediate-deliver", "queue-deliver", "wait-cancel", "detached-resolve"],
      },
    ],
  },
  targets: [
    { name: "real", kind: "real", drive: (h, obs) => driveWaiter(INITIAL_WAITER_STATE, waiterStep, h, obs) },
    { name: "toy", kind: "toy", drive: (h, obs) => driveWaiter(TOY_WAITER_INIT, toyWaiterStep, h, obs) },
  ],
  model: () => null,
  check: (_h, trace) => {
    const s = trace.find((o) => o.checkpoint === "summary")?.value as {
      pushed: string[];
      delivered: string[];
      remainingQueue: string[];
      finalAt: string;
    };
    const expectedPrefix = s.pushed.slice(0, s.delivered.length);
    const diff = differs("bridge.attach.waiter", "fifo-prefix", s.delivered, expectedPrefix);
    if (diff) return diff;
    if (s.finalAt === "open") {
      return differs("bridge.attach.waiter", "conservation", [...s.delivered, ...s.remainingQueue], s.pushed) ?? pass;
    }
    return pass;
  },
  differential: { against: ["real", "toy"] },
  determinism: true,
  calibrations: [
    {
      name: "rejects-fifo-reversal",
      law: "bridge.attach.waiter",
      history: "fifo-queue-cancel-immediate-detach",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "summary" ? { ...o, value: { ...(o.value as Record<string, unknown>), delivered: ["p2", "p1", "p3"] } } : o
        ),
    },
  ],
});

// ================================================================ 3. Transcript mirrorStep & AttachedHandle.waitNext (F4, AT1-AT5)

defineOracle({
  id: "bridge-attach-mirror-and-handle",
  owns: ["bridge/attach/transcript.ts", "bridge/attach/driver.ts"],
  law: {
    id: "bridge.attach.mirror_and_handle",
    statement:
      "mirrorStep emits busy:true on idle pane_prompt, avoids short-substring false matches in consumePanePrompt, preserves afterCompact across isMeta, clears orphaned tools in finishTurn, emits no orphan busy:false on empty explicit_reply while idle; aborted waitNext preserves queued prompts.",
    authority: "bridge/attach/transcript.ts; bridge/attach/driver.ts",
  },
  states: ["mirror-invariants", "aborted-wait-preserves-queue"],
  histories: {
    fixed: [
      { name: "all-attach-mirror-and-waiter-invariants", history: "run", enters: ["mirror-invariants", "aborted-wait-preserves-queue"] },
    ],
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (_h, observe) => {
        // 1. pane_prompt emits busy:true on idle, and consumePanePrompt doesn't over-match short substrings
        const rPane = mirrorStep(INITIAL_MIRROR_STATE, { on: "pane_prompt", rawText: "ok", deliveredText: "[erga-pane] ok" });
        const paneEmitsBusyTrue = rPane.events.some((e) => e.t === "busy" && e.busy);
        const rUnrelated = mirrorStep(rPane.state, {
          on: "line",
          agent: "claude-code",
          raw: JSON.stringify({ type: "user", message: { content: "Look at the book please" } }),
        });
        const unrelatedTerminalPromptMirrored = rUnrelated.events.some((e) => e.t === "user");

        // 2. compact_boundary + isMeta still suppresses compaction summary
        const s2a = mirrorStep(INITIAL_MIRROR_STATE, {
          on: "line",
          agent: "claude-code",
          raw: JSON.stringify({ type: "system", subtype: "compact_boundary" }),
        }).state;
        const s2b = mirrorStep(s2a, {
          on: "line",
          agent: "claude-code",
          raw: JSON.stringify({ type: "user", isMeta: true, message: { content: "meta" } }),
        }).state;
        const r2 = mirrorStep(s2b, {
          on: "line",
          agent: "claude-code",
          raw: JSON.stringify({ type: "user", message: { content: "Compacted summary..." } }),
        });
        const summarySuppressedAfterIsMeta = !r2.events.some((e) => e.t === "user");

        // 3. finishTurn clears orphaned tools
        const s3a = mirrorStep(INITIAL_MIRROR_STATE, {
          on: "line",
          agent: "claude-code",
          raw: JSON.stringify({
            type: "assistant",
            message: { content: [{ type: "tool_use", id: "orphan-1", name: "Bash", input: { command: "ls" } }] },
          }),
        }).state;
        const s3b = mirrorStep(s3a, {
          on: "line",
          agent: "claude-code",
          raw: JSON.stringify({ type: "system", subtype: "turn_duration" }),
        }).state;
        const toolsClearedOnTurnEnd = Object.keys(s3b.tools).length === 0;

        // 4. Empty explicit_reply while idle emits no orphan busy:false
        const r4 = mirrorStep(INITIAL_MIRROR_STATE, { on: "explicit_reply", text: "   " });
        const emptyReplyNoOrphanBusyFalse = !r4.events.some((e) => e.t === "busy");

        // 5. Aborted waitNext preserves queued prompt
        let abortedWaitPreservesQueuedPrompt = false;
        let deliveryChecks: Record<string, unknown> = {};
        await withTempDir("erga-wait-", async (dir) => {
          const io: AttachIO = {
            async sendHc() {},
            async sendAntigravity() {},
            async sendCodex() {},
            async probeHc() {
              return null;
            },
            async checkAntigravity() {
              return "idle";
            },
            isPidAlive: () => true,
          };
          const handle = createAttachedHandle(
            { agent: "claude-code", delivery: "waiter", sessionId: "s1", cwd: dir, label: "C", transcriptPath: join(dir, "t.jsonl") },
            { io, pollMs: 60_000, livenessMs: 60_000, watch: createVirtualWatcher().watch }
          );
          try {
            await handle.prompt({ text: "x", rawText: "important prompt" });
            const ac = new AbortController();
            ac.abort();
            const w1 = await handle.waitNext({ signal: ac.signal, timeoutMs: 50 });
            const w2 = await handle.waitNext({ timeoutMs: 50 });
            abortedWaitPreservesQueuedPrompt = w1.kind === "timeout" && w2.kind === "prompt" && w2.rawText === "important prompt";
          } finally {
            await handle.close();
          }

          // 6. Delivery modes (hc, antigravity, codex), formatPanePrompt attachments, explicitReply, closed prompt error & post-close waitNext
          const sentCalls: string[] = [];
          const deliveryIo: AttachIO = {
            async sendHc(tid, text) {
              sentCalls.push(`hc:${tid}:${text}`);
            },
            async sendAntigravity(t, text) {
              sentCalls.push(`agy:${t.sessionId}:${text}`);
            },
            async sendCodex(t, text) {
              sentCalls.push(`codex:${t.sessionId}:${text}`);
            },
            async probeHc() {
              return null;
            },
            async checkAntigravity() {
              return "idle";
            },
            isPidAlive: () => true,
          };
          const hHc = createAttachedHandle(
            {
              agent: "claude-code",
              delivery: "hc",
              sessionId: "s-hc",
              hcTerminalId: "t-1",
              cwd: dir,
              label: "H",
              transcriptPath: join(dir, "h.jsonl"),
            },
            { io: deliveryIo, pollMs: 60_000, livenessMs: 0, watch: createVirtualWatcher().watch }
          );
          const hAgy = createAttachedHandle(
            {
              agent: "antigravity",
              delivery: "antigravity",
              sessionId: "s-agy",
              cwd: dir,
              label: "A",
              transcriptPath: join(dir, "a.jsonl"),
            },
            { io: deliveryIo, pollMs: 60_000, livenessMs: 0, watch: createVirtualWatcher().watch }
          );
          const hCodex = createAttachedHandle(
            { agent: "codex", delivery: "codex", sessionId: "s-cdx", cwd: dir, label: "X", transcriptPath: join(dir, "x.jsonl") },
            { io: deliveryIo, pollMs: 60_000, livenessMs: 0, watch: createVirtualWatcher().watch }
          );
          const evs: string[] = [];
          hHc.onEvent((e) => evs.push(e.t === "text" ? `text:${e.delta}` : e.t));
          await hHc.prompt({ text: "hi hc" });
          hHc.explicitReply("explicit answer");
          await hAgy.prompt({ text: "hi agy" });
          await hCodex.prompt({ text: "hi codex" });
          await hHc.close();
          await hAgy.close();
          await hCodex.close();
          let closedPromptThrew = false;
          try {
            await hHc.prompt({ text: "after close" });
          } catch {
            closedPromptThrew = true;
          }
          const detachedWait = await hHc.waitNext({ timeoutMs: 50 });
          const formatted = formatPanePrompt({
            rawText: "  hello  ",
            attachments: [
              { name: "a.txt", type: "text/plain", kind: "text", data: "body" },
              { name: "p.png", type: "image/png", kind: "image", data: "b64", path: "/w/.erga-attachments/p.png" },
              { name: "q.png", type: "image/png", kind: "image", data: "b64" },
            ],
          });
          const formattedImgOnly = formatPanePrompt({
            rawText: "   ",
            attachments: [{ name: "shot.png", type: "image/png", kind: "image", data: "b64", path: "/w/shot.png" }],
          });
          deliveryChecks = {
            sentCount:
              sentCalls.length === 3 &&
              sentCalls[0]!.startsWith("hc:t-1:[erga-pane] hi hc") &&
              sentCalls[1]!.startsWith("agy:s-agy:") &&
              sentCalls[2]!.startsWith("codex:s-cdx:"),
            explicitEmitted: evs.includes("text:explicit answer") && evs.includes("turn_done"),
            closedPromptThrew,
            detachedWaitKind: detachedWait.kind === "detached",
            formattedExact:
              formatted ===
              "[erga-pane] hello\n\nAttached file a.txt:\nbody\n\nAttached image: p.png (saved at /w/.erga-attachments/p.png)\n\nAttached image: q.png",
            formattedImgOnlyExact: formattedImgOnly === "[erga-pane]\n\nAttached image: shot.png (saved at /w/shot.png)",
          };
        });

        observe("reach", "mirror-invariants");
        observe("reach", "aborted-wait-preserves-queue");
        observe("result", {
          paneEmitsBusyTrue,
          unrelatedTerminalPromptMirrored,
          summarySuppressedAfterIsMeta,
          toolsClearedOnTurnEnd,
          emptyReplyNoOrphanBusyFalse,
          abortedWaitPreservesQueuedPrompt,
          deliveryChecks,
        });
      },
    },
  ],
  model: () => ({
    paneEmitsBusyTrue: true,
    unrelatedTerminalPromptMirrored: true,
    summarySuppressedAfterIsMeta: true,
    toolsClearedOnTurnEnd: true,
    emptyReplyNoOrphanBusyFalse: true,
    abortedWaitPreservesQueuedPrompt: true,
    deliveryChecks: {
      sentCount: true,
      explicitEmitted: true,
      closedPromptThrew: true,
      detachedWaitKind: true,
      formattedExact: true,
      formattedImgOnlyExact: true,
    },
  }),
  check: (_h, trace, expected) => {
    const obs = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("bridge.attach.mirror_and_handle", "result", obs, expected) ?? pass;
  },
  determinism: false,
  calibrations: [
    {
      name: "rejects-swallowed-terminal-prompt",
      law: "bridge.attach.mirror_and_handle",
      history: "all-attach-mirror-and-waiter-invariants",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result"
            ? { ...o, value: { ...(o.value as Record<string, unknown>), unrelatedTerminalPromptMirrored: false } }
            : o
        ),
    },
  ],
});

// ================================================================ 4. Attach detection & persistence safety (AT6, AT7)

defineOracle({
  id: "bridge-attach-detect",
  owns: ["bridge/attach/detect.ts"],
  law: {
    id: "bridge.attach.detect",
    statement:
      "decideConnectCaller treats whitespace-only env vars as unset (spawn), honors explicit --agent in dual-agent environments, refuses mismatched --agent without --new, and sanitizeAttachForDisk strips csrfToken so Antigravity/waiter never respawn on restart.",
    authority: "bridge/attach/detect.ts",
  },
  states: ["detect-all-cases"],
  histories: {
    fixed: [{ name: "detect-whitespace-dual-and-sanitize", history: "run", enters: ["detect-all-cases"] }],
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (_h, observe) => {
        const dWs = decideConnectCaller({ env: { CLAUDECODE: "   " }, cwd: "/doc", flags: {} });
        const dDual = decideConnectCaller({
          env: {
            ANTIGRAVITY_AGENT: "1",
            ANTIGRAVITY_CONVERSATION_ID: "c1",
            ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:4100",
            ANTIGRAVITY_CSRF_TOKEN: "secret-tok",
            CLAUDECODE: "1",
            CLAUDE_CODE_SESSION_ID: "cs1",
          },
          cwd: "/doc",
          flags: { agent: "claude" },
        });
        const dAgy = decideConnectCaller({
          env: {
            ANTIGRAVITY_AGENT: "1",
            ANTIGRAVITY_CONVERSATION_ID: "c1",
            ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:4100",
            ANTIGRAVITY_CSRF_TOKEN: "secret-tok",
          },
          cwd: "/doc",
          flags: {},
        });
        const dMismatch = decideConnectCaller({
          env: { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "cs1" },
          cwd: "/doc",
          flags: { agent: "codex" },
        });
        const dNew = decideConnectCaller({
          env: { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "cs1" },
          cwd: "/doc",
          flags: { new: true },
        });

        const sanitized = dAgy.kind === "attach" ? sanitizeAttachForDisk(dAgy.target) : null;
        const label = formatAttachLabel("claude-code", { hcName: "pane-1", cwd: "/work/repo" });
        const labelExplicit = formatAttachLabel("claude-code", { label: "My Custom", cwd: "/work/repo" });
        const labelNoQual = formatAttachLabel("codex", { cwd: "" });
        const id1 = dDual.kind === "attach" ? attachConnectionId(dDual.target) : "";
        const id2 = dDual.kind === "attach" ? attachConnectionId(dDual.target) : "";
        const dFalseEnv = decideConnectCaller({ env: { CLAUDECODE: "0", ANTIGRAVITY_AGENT: "false" }, cwd: "/doc", flags: {} });
        const dCodex = decideConnectCaller({
          env: { CODEX_THREAD_ID: "th-1" },
          cwd: "/work/proj",
          flags: {},
        });
        const idCwdFallback = attachConnectionId({ agent: "codex", sessionId: "", cwd: "/work/a" });
        const idHcFallback = attachConnectionId({ agent: "claude-code", sessionId: "", hcTerminalId: "hc-9", cwd: "/work/a" });
        const noCsrfSanitized = sanitizeAttachForDisk({ agent: "codex", delivery: "codex", sessionId: "s1", cwd: "/w", label: "X" });

        observe("reach", "detect-all-cases");
        observe("result", {
          whitespaceSpawns: dWs.kind === "spawn",
          falseEnvSpawns: dFalseEnv.kind === "spawn",
          dualHonorsClaude: dDual.kind === "attach" && dDual.target.agent === "claude-code",
          codexDetected: dCodex.kind === "attach" && dCodex.target.agent === "codex" && dCodex.target.delivery === "codex",
          mismatchRefused: dMismatch.kind === "refuse",
          newSpawns: dNew.kind === "spawn",
          csrfStripped: sanitized !== null && sanitized.csrfToken === undefined,
          noCsrfKept: noCsrfSanitized.sessionId === "s1" && noCsrfSanitized.csrfToken === undefined,
          agyNotRestorable: sanitized !== null && !canRestoreAttachedTarget(sanitized),
          restoreChecks: {
            nullFalse: !canRestoreAttachedTarget(undefined),
            hcTrue: canRestoreAttachedTarget({
              agent: "claude-code",
              delivery: "hc",
              sessionId: "s",
              hcTerminalId: "t1",
              cwd: "/w",
              label: "C",
            }),
            hcNoTermFalse: !canRestoreAttachedTarget({ agent: "claude-code", delivery: "hc", sessionId: "s", cwd: "/w", label: "C" }),
            codexTrue: canRestoreAttachedTarget({ agent: "codex", delivery: "codex", sessionId: "s", cwd: "/w", label: "X" }),
            codexNoSessFalse: !canRestoreAttachedTarget({ agent: "codex", delivery: "codex", sessionId: "", cwd: "/w", label: "X" }),
            waiterFalse: !canRestoreAttachedTarget({ agent: "claude-code", delivery: "waiter", sessionId: "s", cwd: "/w", label: "C" }),
          },
          label,
          labelExplicit,
          labelNoQual,
          stableId: id1.startsWith("attach-claude-code-") && id1 === id2 && idCwdFallback !== idHcFallback,
        });
      },
    },
  ],
  model: () => ({
    whitespaceSpawns: true,
    falseEnvSpawns: true,
    dualHonorsClaude: true,
    codexDetected: true,
    mismatchRefused: true,
    newSpawns: true,
    csrfStripped: true,
    noCsrfKept: true,
    agyNotRestorable: true,
    restoreChecks: {
      nullFalse: true,
      hcTrue: true,
      hcNoTermFalse: true,
      codexTrue: true,
      codexNoSessFalse: true,
      waiterFalse: true,
    },
    label: "Claude Code (pane-1)",
    labelExplicit: "My Custom",
    labelNoQual: "Codex",
    stableId: true,
  }),
  check: (_h, trace, expected) => {
    const obs = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("bridge.attach.detect", "result", obs, expected) ?? pass;
  },
  determinism: true,
  calibrations: [
    {
      name: "rejects-leaked-csrf-token",
      law: "bridge.attach.detect",
      history: "detect-whitespace-dual-and-sanitize",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result" ? { ...o, value: { ...(o.value as Record<string, unknown>), csrfStripped: false } } : o
        ),
    },
  ],
});

// ================================================================ 5. Unified OAuth 2.1 + PKCE auth flows, discovery, remote code paste, refresh & loopback (A1-A5)

defineOracle({
  id: "bridge-auth-flows",
  owns: ["bridge/core/auth.ts"],
  law: {
    id: "bridge.auth.flows",
    statement:
      "cachedToken tolerates corrupt {'tokens': null}; discoverAuth resolves both standard Erga and 302 Cloudflare Access via RFC 8414/9728; oauthRemote uses /oauth/device/done PKCE code paste and persists tokenEndpoint; getAccessToken forwards custom fetch on proactive refresh; startOAuthLoopback HTML-escapes error/clientName and guards concurrent callbacks.",
    authority: "bridge/core/auth.ts",
  },
  states: ["auth-core-flows", "loopback-xss-and-race"],
  histories: {
    fixed: [{ name: "all-auth-invariants", history: "run", enters: ["auth-core-flows", "loopback-xss-and-race"] }],
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (_h, observe) => {
        const origin = "https://erga.example.com";
        const teamAs = "https://team.example.com";
        await withTempDir("erga-auth-", async (home) => {
          await withEnv({ ERGA_HOME: home, ERGA_TOKEN: undefined }, async () => {
            // A1: corrupt {"tokens": null}
            saveToken({ origin, clientName: "tmp", clientId: "c", accessToken: "t", expiresAt: Date.now() + 1000 });
            writeFileSync(join(home, "state", "auth.json"), '{"tokens": null}\n');
            let nullTokensSafe = true;
            try {
              cachedToken(origin, "erga-bridge");
            } catch {
              nullTokensSafe = false;
            }
            writeFileSync(join(home, "state", "auth.json"), '{"tokens": {}}\n');

            // A2: discoverAuth on 302 redirect (Cloudflare Access), 401 WWW-Authenticate resource_metadata, direct 200 (standard Erga), and 404 rejection
            const d302 = await discoverAuth(origin, async (url) => {
              if (url === `${origin}/.well-known/oauth-authorization-server`) {
                return new Response("", { status: 302, headers: { Location: `${teamAs}/cdn-cgi/access/login` } });
              }
              if (url === `${origin}/.well-known/oauth-protected-resource`) {
                return new Response(JSON.stringify({ resource: origin, authorization_servers: [teamAs] }), { status: 200 });
              }
              if (url === `${teamAs}/.well-known/oauth-authorization-server`) {
                return new Response(
                  JSON.stringify({
                    issuer: teamAs,
                    authorization_endpoint: `${teamAs}/auth`,
                    token_endpoint: `${teamAs}/token`,
                    registration_endpoint: `${teamAs}/reg`,
                  }),
                  { status: 200 }
                );
              }
              return new Response("404", { status: 404 });
            });
            const d200 = await discoverAuth(origin, async (url) => {
              if (url === `${origin}/.well-known/oauth-authorization-server`) {
                return new Response(
                  JSON.stringify({
                    issuer: origin,
                    authorization_endpoint: `${origin}/oauth/authorize`,
                    token_endpoint: `${origin}/oauth/token`,
                    registration_endpoint: `${origin}/oauth/register`,
                  }),
                  { status: 200 }
                );
              }
              return new Response("404", { status: 404 });
            });
            const d401 = await discoverAuth(origin, async (url) => {
              if (url === `${origin}/.well-known/oauth-authorization-server`) {
                return new Response("", {
                  status: 401,
                  headers: { "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/custom-pr"` },
                });
              }
              if (url === `${origin}/.well-known/custom-pr`) {
                return new Response(JSON.stringify({ resource: origin, authorization_servers: [teamAs] }), { status: 200 });
              }
              if (url === `${teamAs}/.well-known/oauth-authorization-server`) {
                return new Response(
                  JSON.stringify({
                    issuer: teamAs,
                    authorization_endpoint: `${teamAs}/auth`,
                    token_endpoint: `${teamAs}/token`,
                    registration_endpoint: `${teamAs}/reg`,
                  }),
                  { status: 200 }
                );
              }
              return new Response("404", { status: 404 });
            });
            const d404Err = await discoverAuth(origin, async () => new Response("Not found", { status: 404 })).then(
              () => "",
              (e: Error) => e.message
            );

            // A3: oauthRemote (SSH/remote PKCE code paste via /oauth/device/done) persists tokenEndpoint
            let remoteRedirectUsed = "";
            const remoteTok = await oauthRemote(
              origin,
              "erga-bridge",
              {
                issuer: origin,
                authorization_endpoint: `${origin}/oauth/authorize`,
                token_endpoint: `${origin}/custom/token`,
                registration_endpoint: `${origin}/oauth/register`,
                resource: origin,
              },
              {
                save: false,
                handleSignals: false,
                show: () => {},
                readCode: async () => "pkce-pasted-code",
                fetch: async (url, init) => {
                  if (url === `${origin}/oauth/register`) {
                    const body = JSON.parse(String(init?.body ?? "{}")) as { redirect_uris?: string[] };
                    remoteRedirectUsed = body.redirect_uris?.[0] ?? "";
                    return new Response(JSON.stringify({ client_id: "Erga-Bridge.abc123" }), { status: 201 });
                  }
                  const params = new URLSearchParams(String(init?.body ?? ""));
                  if (params.get("code") === "pkce-pasted-code" && params.get("redirect_uri") === `${origin}/oauth/device/done`) {
                    return new Response(JSON.stringify({ access_token: "acc", refresh_token: "ref", expires_in: 3600 }), { status: 200 });
                  }
                  return new Response("bad", { status: 400 });
                },
              }
            );

            // A4: getAccessToken forwards custom fetch on proactive refresh
            saveToken({
              origin,
              clientName: "erga-bridge",
              clientId: "cid",
              accessToken: "expiring-soon",
              refreshToken: "ref-1",
              expiresAt: Date.now() + 5_000,
              tokenEndpoint: `${origin}/oauth/token`,
            });
            let customFetchCalls = 0;
            let refreshedTok: string | null = null;
            await withFetchStub(
              () => new Response("global fetch hit", { status: 500 }),
              async () => {
                refreshedTok = await getAccessToken(origin, "erga-bridge", {
                  interactive: false,
                  fetch: async () => {
                    customFetchCalls++;
                    return new Response(JSON.stringify({ access_token: "refreshed-tok", expires_in: 3600 }), { status: 200 });
                  },
                });
              }
            );

            // A5: startOAuthLoopback HTML-escapes XSS in clientName & guards concurrent callbacks
            let exchangeCalls = 0;
            let onFirstExchange!: () => void;
            const firstExchangeStarted = new Promise<void>((r) => {
              onFirstExchange = r;
            });
            let releaseExchange!: () => void;
            const exchangeGate = new Promise<void>((r) => {
              releaseExchange = r;
            });
            const loopback = await startOAuthLoopback(
              origin,
              "<script>alert(1)</script>",
              {
                issuer: teamAs,
                authorization_endpoint: `${teamAs}/auth`,
                token_endpoint: `${teamAs}/token`,
                registration_endpoint: `${teamAs}/reg`,
                resource: origin,
              },
              {
                save: false,
                handleSignals: false,
                fetch: async (url) => {
                  if (url === `${teamAs}/reg`) return new Response(JSON.stringify({ client_id: "cid-1" }), { status: 200 });
                  exchangeCalls++;
                  onFirstExchange();
                  await exchangeGate;
                  return new Response(JSON.stringify({ access_token: "acc-1", expires_in: 900 }), { status: 200 });
                },
              }
            );
            const stateParam = new URL(loopback.authUrl).searchParams.get("state")!;
            const loopbackOrigin = new URL(loopback.redirectUri).origin;
            const loopbackNoExpiresForAccess = !new URL(loopback.authUrl).searchParams.has("expires");
            const loopback404OtherPath = (await fetch(`${loopbackOrigin}/other`)).status === 404;
            const loopback400BadState = (await fetch(`${loopback.redirectUri}?state=wrong&code=x`)).status === 400;
            const loopback400MissingCode = (await fetch(`${loopback.redirectUri}?state=${encodeURIComponent(stateParam)}`)).status === 400;
            const cbUrl = `${loopback.redirectUri}?state=${encodeURIComponent(stateParam)}&code=code-1`;
            const p1 = fetch(cbUrl);
            await firstExchangeStarted;
            const res2 = await fetch(cbUrl);
            const body2 = await res2.text();
            releaseExchange();
            const res1 = await p1;
            const body1 = await res1.text();
            await loopback.wait();

            const loopbackDeny = await startOAuthLoopback(
              origin,
              "Erga Bridge",
              {
                issuer: origin,
                authorization_endpoint: `${origin}/oauth/authorize`,
                token_endpoint: `${origin}/oauth/token`,
                registration_endpoint: `${origin}/oauth/register`,
                resource: origin,
              },
              {
                save: false,
                handleSignals: false,
                fetch: async () => new Response(JSON.stringify({ client_id: "Erga-Bridge.abc123" }), { status: 201 }),
              }
            );
            const denyAuth = new URL(loopbackDeny.authUrl);
            const loopbackHasExpiresForErga = denyAuth.searchParams.has("expires");
            const denyWait = loopbackDeny.wait().then(
              () => "",
              (e: Error) => e.message
            );
            const denyRes = await fetch(
              `${loopbackDeny.redirectUri}?state=${encodeURIComponent(denyAuth.searchParams.get("state")!)}&error=access_denied`
            );
            const denyHtml = await denyRes.text();
            const loopbackDenyRejects = denyHtml.includes("Denied") && (await denyWait) === "Denied on the page: not signed in.";

            const remoteFlag = isRemoteSession({ SSH_TTY: "/dev/pts/0" }, "darwin");
            const openFlag = shouldOpenBrowser({ open: true, env: {}, platform: "darwin" });

            observe("reach", "auth-core-flows");
            observe("reach", "loopback-xss-and-race");
            observe("result", {
              nullTokensSafe,
              discover302FoundAccess: d302.issuer === teamAs && d302.token_endpoint === `${teamAs}/token`,
              discover200FoundErga: d200.issuer === origin && d200.authorization_endpoint === `${origin}/oauth/authorize`,
              discover401FollowedHeader: d401.issuer === teamAs && d401.registration_endpoint === `${teamAs}/reg`,
              discover404Rejected: d404Err.includes("has no sign-in for apps"),
              remoteUsedDeviceDone: remoteRedirectUsed === `${origin}/oauth/device/done`,
              remoteSavedTokenEndpoint: remoteTok.tokenEndpoint === `${origin}/custom/token` && remoteTok.accessToken === "acc",
              proactiveRefreshUsedCustomFetch: customFetchCalls === 1 && refreshedTok === "refreshed-tok",
              loopbackEscapedXss: !body1.includes("<script>") && body1.includes("&lt;script&gt;"),
              loopbackSingleExchange: exchangeCalls === 1 && body2.includes("Already handled"),
              loopbackNoExpiresForAccess,
              loopbackHasExpiresForErga,
              loopback404OtherPath,
              loopback400BadState,
              loopback400MissingCode,
              loopbackDenyRejects,
              remoteFlag,
              openFlag,
            });
          });
        });
      },
    },
  ],
  model: () => ({
    nullTokensSafe: true,
    discover302FoundAccess: true,
    discover200FoundErga: true,
    discover401FollowedHeader: true,
    discover404Rejected: true,
    remoteUsedDeviceDone: true,
    remoteSavedTokenEndpoint: true,
    proactiveRefreshUsedCustomFetch: true,
    loopbackEscapedXss: true,
    loopbackSingleExchange: true,
    loopbackNoExpiresForAccess: true,
    loopbackHasExpiresForErga: true,
    loopback404OtherPath: true,
    loopback400BadState: true,
    loopback400MissingCode: true,
    loopbackDenyRejects: true,
    remoteFlag: true,
    openFlag: true,
  }),
  check: (_h, trace, expected) => {
    const obs = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("bridge.auth.flows", "result", obs, expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-unescaped-xss-in-loopback",
      law: "bridge.auth.flows",
      history: "all-auth-invariants",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result" ? { ...o, value: { ...(o.value as Record<string, unknown>), loopbackEscapedXss: false } } : o
        ),
    },
  ],
});

// ================================================================ 5. Deep ACP, presets & stdio contracts

defineOracle({
  id: "bridge-drivers-deep",
  owns: ["bridge/drivers/acp.ts", "bridge/drivers/presets.ts", "bridge/drivers/stdio.ts"],
  law: {
    id: "bridge.drivers.deep_contracts",
    statement:
      "ACP driver, presets, and stdio JSON-lines helpers enforce spawn flags, resume fallbacks, timeout/abort cleanup, turn steering/holding, update translation, permission choices/auto-approve, model/mode fallbacks, and clean EOF teardown.",
    authority: "bridge/drivers/acp.ts; bridge/drivers/presets.ts; bridge/drivers/stdio.ts",
  },
  states: ["drivers-deep"],
  histories: {
    fixed: [{ name: "all-drivers-deep", history: "run", enters: ["drivers-deep"] }],
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (_h, observe) => {
        await runBridgeDriversChecks();
        observe("reach", "drivers-deep");
        observe("res", { ok: true });
      },
    },
  ],
  model: () => ({ ok: true }),
  check: (_h, trace, expected) =>
    differs("bridge.drivers.deep_contracts", "res", trace.find((o) => o.checkpoint === "res")?.value, expected) ?? pass,
  determinism: false,
  calibrations: [
    {
      name: "rejects-drivers-deep-failure",
      law: "bridge.drivers.deep_contracts",
      history: "all-drivers-deep",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "res" ? { ...o, value: { ok: false } } : o)),
    },
  ],
});

// ================================================================ 6. Deep attach transcript, driver & detect contracts

defineOracle({
  id: "bridge-attach-deep",
  owns: ["bridge/attach/transcript.ts", "bridge/attach/driver.ts", "bridge/attach/detect.ts"],
  law: {
    id: "bridge.attach.deep_contracts",
    statement:
      "Attach transcript mirroring (Claude/Antigravity/Codex + tailer), caller detection/transcript path lookup, and live attached handle delivery/liveness/waiter lifecycles enforce every documented contract.",
    authority: "bridge/attach/transcript.ts; bridge/attach/driver.ts; bridge/attach/detect.ts",
  },
  states: ["attach-deep"],
  histories: {
    fixed: [{ name: "all-attach-deep", history: "run", enters: ["attach-deep"] }],
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (_h, observe) => {
        await runAttachTranscriptChecks();
        await runAttachDriverDetectChecks();
        observe("reach", "attach-deep");
        observe("res", { ok: true });
      },
    },
  ],
  model: () => ({ ok: true }),
  check: (_h, trace, expected) =>
    differs("bridge.attach.deep_contracts", "res", trace.find((o) => o.checkpoint === "res")?.value, expected) ?? pass,
  determinism: false,
  calibrations: [
    {
      name: "rejects-attach-deep-failure",
      law: "bridge.attach.deep_contracts",
      history: "all-attach-deep",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "res" ? { ...o, value: { ok: false } } : o)),
    },
  ],
});
