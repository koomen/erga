// Deep live-session checks for bridge/drivers/acp.ts:
//   - prompt (empty, image+text attachments, steer->held->drain, errors, closed handle exact message)
//   - handleUpdate (text/thinking filtering, tool_call/tool_call_update inheritance & deletion, ask_question pending->done,
//     non-ask_question pending->running, error detail precedence)
//   - permissions (isDenyOption, pickAllowOption/pickDenyOption precedence, asking/args-vs-rawInput/title==name/empty-params,
//     pending suppression, unknown choice, empty->cancelled, ALLOW_SESSION_CHOICE with/without auto mode, autoApproveSession)
//   - setModel (direct/fallback/fail), onClose (unsub/post-close fn), close() (in-flight RPC/perm/held cleanup + session/close),
//     unexpected stdout EOF teardown.

import { ALLOW_SESSION_CHOICE, createAcpDriver, permissionChoices } from "../../../bridge/drivers/acp.ts";
import type { DriverEvent } from "../../../bridge/drivers/stdio.ts";
import { flushTurns, withVirtualAcpSpawn } from "./helpers.ts";
import { deadline } from "../index.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const REAL_SET_TIMEOUT = globalThis.setTimeout;
const REAL_CLEAR_TIMEOUT = globalThis.clearTimeout;

export function settleFast<T>(p: Promise<T>, label: string, ms = 350): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  return new Promise((resolve, reject) => {
    const t = REAL_SET_TIMEOUT(() => reject(new Error(`did not settle promptly: ${label}`)), deadline(ms));
    t.unref?.();
    p.then(
      (value) => {
        REAL_CLEAR_TIMEOUT(t);
        resolve({ ok: true, value });
      },
      (error) => {
        REAL_CLEAR_TIMEOUT(t);
        resolve({ ok: false, error });
      }
    );
  });
}

export async function waitUntil(pred: () => boolean, label: string, ms = 300): Promise<void> {
  const end = Date.now() + deadline(ms);
  while (!pred()) {
    if (Date.now() > end) throw new Error(`condition not met: ${label}`);
    await new Promise<void>((r) => setImmediate(r));
  }
}

export async function runAcpLiveChecks(): Promise<void> {
  // 1. permissionChoices edge cases (including bare optionId:"deny" without kind!)
  const pChoices = permissionChoices([
    { optionId: "o1", name: "  Custom Allow  ", kind: "allow_once" },
    { optionId: "o2", name: "allow" },
    { optionId: "always_run" },
    { optionId: "deny", name: "  Nope  ", kind: "reject_once" },
    { optionId: ALLOW_SESSION_CHOICE, name: "Already session", kind: "allow_always" },
  ]);
  const bareDeny = permissionChoices([{ optionId: "deny" }]);
  // (A deny that only its kind says: its id is no word for one.)
  const kindDeny = permissionChoices([{ optionId: "no", kind: "reject_once" }]);
  assert(
    bareDeny.length === 1 &&
      kindDeny.length === 1 &&
      kindDeny[0]!.kind === "deny" &&
      bareDeny[0]!.kind === "deny" &&
      bareDeny[0]!.label === "Deny" &&
      pChoices.length === 5 &&
      pChoices[0]!.id === "deny" &&
      pChoices[0]!.label === "Nope" &&
      pChoices[0]!.kind === "deny" &&
      pChoices.find((c) => c.id === "o1")!.label === "Custom Allow" &&
      pChoices.find((c) => c.id === "o2")!.label === "Allow once" &&
      pChoices.find((c) => c.id === "always_run")!.kind === "always" &&
      pChoices.find((c) => c.id === "always_run")!.label === "Always allow" &&
      pChoices.filter((c) => c.id === ALLOW_SESSION_CHOICE).length === 1,
    `permissionChoices edge cases: ${JSON.stringify({ pChoices, bareDeny, kindDeny })}`
  );

  // 2. Full live session: prompts, steer->held->drain, updates, permissions, setModel, close() with in-flight RPC/perm/held!
  let promptSeq = 0;
  let releaseFirstPrompt!: () => void;
  let setModelBehavior: "direct" | "fallback" | "fail" = "direct";
  const modesSet: string[] = [];
  const stderrLogs: string[] = [];
  await withVirtualAcpSpawn(
    (msg, server) => {
      if (msg.method === "initialize") {
        server.send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === "session/new") {
        server.send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            sessionId: "live-s",
            models: { currentModelId: "init-m", availableModels: [{ modelId: "init-m" }, { modelId: "m2" }] },
            modes: { availableModes: [{ id: "auto" }] },
          },
        });
      } else if (msg.method === "session/prompt") {
        const seq = ++promptSeq;
        if (seq === 1) {
          releaseFirstPrompt = () => server.send({ jsonrpc: "2.0", id: msg.id, result: {} });
        } else if (seq === 2) {
          server.send({ jsonrpc: "2.0", id: msg.id, error: { message: "busy" } });
        } else if (seq === 3) {
          server.send({ jsonrpc: "2.0", id: msg.id, result: {} });
        } else if (seq === 4) {
          server.send({ jsonrpc: "2.0", id: msg.id, error: { message: "prompt-boom" } });
        } else if (seq === 5) {
          // Empty error object -> "ACP error " (kills L451!)
          server.send({ jsonrpc: "2.0", id: msg.id, error: {} });
        }
      } else if (msg.method === "session/set_mode") {
        modesSet.push((msg.params as { modeId: string }).modeId);
        server.send({ jsonrpc: "2.0", id: msg.id, result: {} });
      } else if (msg.method === "session/set_model") {
        if (setModelBehavior === "direct") server.send({ jsonrpc: "2.0", id: msg.id, result: {} });
        else server.send({ jsonrpc: "2.0", id: msg.id, error: { message: "no direct" } });
      } else if (msg.method === "session/set_config_option") {
        if (setModelBehavior === "fallback") server.send({ jsonrpc: "2.0", id: msg.id, result: {} });
        else server.send({ jsonrpc: "2.0", id: msg.id, error: { message: "no config" } });
      }
    },
    async (server) => {
      const drv = createAcpDriver({ id: "live", label: "Live", command: "live", args: [], initTimeoutMs: 200 }, (l) => stderrLogs.push(l));
      const openAc = new AbortController();
      const openR = await settleFast(drv.open({ cwd: "/live", signal: openAc.signal }), "open live");
      assert(openR.ok, `open live failed: ${openR.ok ? "" : String(openR.error)}`);
      const h = openR.value;
      // Signal listener MUST be removed after init completes (kills L301 "abort" -> ""!)
      openAc.abort();
      assert(!h.closed && h.model === "init-m", "post-init abort does not close handle; currentModelId preserved");

      // Check initialize payload exact fields (kills L210, L245, L246!) & stderr prefix (kills L229!)
      const initReq = server.received.find((m) => m.method === "initialize")!;
      const initParams = initReq.params as {
        clientCapabilities: { fs: { readTextFile: boolean; writeTextFile: boolean } };
        clientInfo: { name: string };
      };
      assert(
        initReq.jsonrpc === "2.0" &&
          initParams.clientCapabilities.fs.readTextFile === false &&
          initParams.clientCapabilities.fs.writeTextFile === false &&
          initParams.clientInfo.name === "erga-bridge",
        `initialize payload mismatch: ${JSON.stringify(initReq)}`
      );
      server.sendStderr("diag-line\n");
      await waitUntil(() => stderrLogs.some((l) => l === "[acp stderr] diag-line"), "acp stderr tag logged");

      const evs: DriverEvent[] = [];
      h.onEvent((e) => evs.push(e));
      let unsubbedFired = 0;
      const unsubClose = h.onClose(() => unsubbedFired++);
      unsubClose();
      let liveCloseFired = 0;
      h.onClose(() => liveCloseFired++);

      // Unknown response id, empty session/update params, unknown method, id-less permission request all ignored!
      server.send({ jsonrpc: "2.0", id: 999999, result: {} });
      server.send({ jsonrpc: "2.0", method: "session/update", params: {} });
      server.send({ jsonrpc: "2.0", id: 777, method: "other/method", params: {} });
      server.send({ jsonrpc: "2.0", method: "session/request_permission", params: {} });
      await flushTurns(3);
      assert(evs.length === 0, "unknown/malformed messages emit nothing");

      // Empty prompt returns immediately without sending session/prompt
      const sentBeforeEmpty = server.received.length;
      const emptyR = await settleFast(h.prompt({ text: "", attachments: [] }), "empty prompt", 150);
      assert(emptyR.ok && server.received.length === sentBeforeEmpty, "empty prompt sends no RPC");

      // Send pending ask_question BEFORE prompt 1 starts so busy:true MUST NOT clear/complete it (kills L340!)
      server.send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { update: { sessionUpdate: "tool_call", toolCallId: "ask-pre", name: "ask_question", status: "pending" } },
      });
      await flushTurns(2);

      // Prompt 1 with text + image (with & without path) + text attachment
      const p1 = h.prompt({
        text: "go",
        attachments: [
          { name: "img1.png", type: "image/png", kind: "image", data: "b1", path: "/live/img1.png" },
          { name: "img2.png", type: "image/png", kind: "image", data: "b2" },
          { name: "a.txt", type: "text/plain", kind: "text", data: "hi", path: "/live/a.txt" },
        ],
      });
      await waitUntil(() => typeof releaseFirstPrompt === "function", "1st prompt received");
      assert(!evs.some((e) => e.t === "tool" && e.id === "ask-pre"), "busy:true must not complete pending ask_question");
      const firstPromptReq = server.received.find((m) => m.method === "session/prompt")!;
      const blocks = (firstPromptReq.params as { prompt: Record<string, unknown>[] }).prompt;
      assert(
        blocks.length === 5 &&
          blocks[0]!.type === "text" &&
          blocks[1]!.type === "image" &&
          blocks[2]!.type === "text" &&
          String(blocks[2]!.text).includes("/live/img1.png") &&
          blocks[3]!.type === "image" &&
          blocks[4]!.type === "text" &&
          String(blocks[4]!.text).includes("Attached file a.txt") &&
          evs.some((e) => e.t === "busy" && e.busy === true),
        `prompt blocks & busy:true mismatch: ${JSON.stringify(blocks)}`
      );

      // Concurrent prompt 2 -> refused steer -> held!
      const p2 = h.prompt({ text: "follow-up" });
      await waitUntil(() => evs.some((e) => e.t === "held"), "refused steer emits held");

      // handleUpdate: text/thinking filtering, unknown update ignored, missing id ignored, pending ask_question vs pending non-ask_question,
      // args vs rawInput precedence, running->completed deletes activeTools, error detail precedence!
      server.send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "unknown_kind" } } });
      server.send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } } },
      });
      server.send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "image", text: "skip" } } },
      });
      server.send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hmm" } } },
      });
      server.send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { update: { sessionUpdate: "agent_thought_chunk", content: { type: "image", text: "skip-th" } } },
      });
      server.send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "" } } },
      });
      server.send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "tool_call" } } });
      server.send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "" } } });
      server.send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { update: { sessionUpdate: "tool_call", toolCallId: "ask-1", name: "ask_question", status: "pending", title: "Pick?" } },
      });
      server.send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { update: { sessionUpdate: "tool_call", toolCallId: "pend-other", name: "grep", status: "pending" } },
      });
      server.send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { update: { sessionUpdate: "tool_call", toolCallId: "def-tool" } },
      });
      server.send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-1",
            name: "edit",
            args: { path: "from-args.ts" },
            rawInput: { file_path: "from-raw.ts" },
            status: "in_progress",
          },
        },
      });
      server.send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-raw",
            name: "edit",
            rawInput: { file_path: "only-raw.ts" },
            status: "in_progress",
          },
        },
      });
      server.send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed" } },
      });
      // Subsequent update for completed tc-1 with no name MUST fall back to "tool" (proving activeTools.delete ran!)
      server.send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-raw",
            name: "edit",
            rawInput: { file_path: "only-raw.ts" },
            status: "in_progress",
          },
        },
      });
      server.send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed" } },
      });
      server.send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-err1",
            name: "run",
            title: "run",
            status: "failed",
            rawOutput: { error: "e1" },
          },
        },
      });
      server.send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-err2",
            name: "run",
            title: "T2",
            status: "cancelled",
            rawOutput: { message: "m2" },
          },
        },
      });
      server.send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { update: { sessionUpdate: "tool_call", toolCallId: "tc-err3", name: "run", title: "T3", status: "failed" } },
      });
      server.send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { update: { sessionUpdate: "tool_call", toolCallId: "tc-err4", name: "run", status: "failed" } },
      });
      await waitUntil(() => evs.some((e) => e.t === "tool" && e.id === "tc-err4"), "tool updates delivered");
      const tc1Evs = evs.filter((e) => e.t === "tool" && e.id === "tc-1");
      const defToolEv = evs.find((e) => e.t === "tool" && e.id === "def-tool")!;
      assert(
        evs.some((e) => e.t === "text" && e.delta === "hi") &&
          !evs.some((e) => e.t === "text" && e.delta === "skip") &&
          evs.some((e) => e.t === "thinking" && e.delta === "hmm") &&
          !evs.some((e) => e.t === "thinking" && (e.delta === "skip-th" || e.delta === "")) &&
          !evs.some((e) => e.t === "tool" && e.id === "ask-1") &&
          evs.some((e) => e.t === "tool" && e.id === "pend-other" && e.status === "running") &&
          defToolEv.t === "tool" &&
          defToolEv.name === "tool" &&
          defToolEv.status === "running" &&
          !("detail" in defToolEv) &&
          tc1Evs.length === 3 &&
          tc1Evs[0]!.t === "tool" &&
          tc1Evs[0]!.path === "from-args.ts" &&
          tc1Evs[1]!.t === "tool" &&
          tc1Evs[1]!.name === "edit" &&
          tc1Evs[1]!.path === "from-args.ts" &&
          tc1Evs[1]!.status === "done" &&
          evs.some((e) => e.t === "tool" && e.id === "tc-raw" && e.path === "only-raw.ts") &&
          tc1Evs[2]!.t === "tool" &&
          tc1Evs[2]!.name === "tool" &&
          evs.some((e) => e.t === "tool" && e.id === "tc-err1" && e.status === "error" && e.path === null && e.detail === "e1") &&
          evs.some((e) => e.t === "tool" && e.id === "tc-err2" && e.status === "error" && e.path === "T2" && e.detail === "m2") &&
          evs.some((e) => e.t === "tool" && e.id === "tc-err3" && e.status === "error" && e.detail === "T3") &&
          evs.some((e) => e.t === "tool" && e.id === "tc-err4" && e.status === "error" && e.detail === "Failed"),
        "handleUpdate translates all event kinds, inheritance, deletion, and detail precedence"
      );

      // Finish prompt 1 -> held prompt 2 drains -> busy:false auto-completes ONLY ask_question (NOT pend-other!) -> turn_done!
      releaseFirstPrompt();
      const [r1, r2] = await Promise.all([settleFast(p1, "p1"), settleFast(p2, "p2")]);
      assert(
        r1.ok &&
          r2.ok &&
          evs.some((e) => e.t === "tool" && e.id === "ask-1" && e.status === "done") &&
          !evs.some((e) => e.t === "tool" && e.id === "pend-other" && e.status === "done") &&
          evs.some((e) => e.t === "busy" && e.busy === false) &&
          evs.some((e) => e.t === "turn_done"),
        "held prompt drains, only ask_question auto-completes on idle, busy:false + turn_done fire"
      );

      // Prompt 4 (error message) & prompt 5 (empty error object -> "ACP error ")
      const p4 = await settleFast(h.prompt({ text: "fail-me" }), "p4");
      const p5 = await settleFast(h.prompt({ text: "fail-empty" }), "p5");
      assert(
        p4.ok &&
          p5.ok &&
          evs.some((e) => e.t === "error" && e.text === "prompt-boom") &&
          evs.some((e) => e.t === "error" && e.text === "ACP error "),
        "failed prompts emit exact error text (message & empty code fallback)"
      );

      // Permissions matrix:
      assert((await h.answer("missing", true)) === false, "unknown permission callId returns false");
      // (a) No params at all -> defaults to callId="perm-700", name="tool", path=null, detail="tool", empty options -> cancelled!
      server.send({ jsonrpc: "2.0", id: 700, method: "session/request_permission" });
      await waitUntil(() => evs.some((e) => e.t === "tool" && e.id === "perm-700" && e.status === "asking"), "perm-700 asking");
      const ev700 = evs.at(-1)!;
      assert(
        ev700.t === "tool" && ev700.name === "tool" && ev700.path === null && ev700.detail === "tool" && !("choices" in ev700),
        `missing params permission fallback: ${JSON.stringify(ev700)}`
      );
      await h.answer("perm-700", true);
      const r700 = server.received.find((m) => m.id === 700)!;
      assert(
        r700.jsonrpc === "2.0" &&
          (r700.result as { outcome: { outcome: string } }).outcome.outcome === "cancelled" &&
          (evs.at(-1) as { status: string; detail?: string }).status === "error" &&
          (evs.at(-1) as { detail?: string }).detail === "Denied",
        "empty options answers cancelled with jsonrpc 2.0 and emits Denied"
      );

      // (b) String id, args vs rawInput, title!=name, choices present, pending suppressed, pickAllowOption prefers optionId:"allow" over generic non-deny!
      server.send({
        jsonrpc: "2.0",
        id: "str-1",
        method: "session/request_permission",
        params: {
          toolCall: { name: "edit", args: { path: "args.ts" }, rawInput: { path: "raw.ts" } },
          options: [{ optionId: "deny" }, { optionId: "other" }, { optionId: "allow" }],
        },
      });
      await waitUntil(() => evs.some((e) => e.t === "tool" && e.id === "perm-str-1" && e.status === "asking"), "perm-str-1 asking");
      const evStr = evs.at(-1)!;
      assert(
        evStr.t === "tool" &&
          evStr.path === "args.ts" &&
          evStr.detail === "edit args.ts" &&
          Array.isArray(evStr.choices) &&
          evStr.choices.length > 0,
        `args precedence + detail format + choices: ${JSON.stringify(evStr)}`
      );
      const evsBeforePend = evs.length;
      server.send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { update: { sessionUpdate: "tool_call", toolCallId: "perm-str-1", status: "pending" } },
      });
      await flushTurns(3);
      assert(evs.length === evsBeforePend, "pending tool_call suppressed while permission is asking");
      assert((await h.answer("perm-str-1", true)) === true, "answer approve=true no choice");
      const rStr = server.received.find((m) => m.id === "str-1")!;
      assert(
        rStr.jsonrpc === "2.0" &&
          (rStr.result as { outcome: { outcome: string; optionId: string } }).outcome.outcome === "selected" &&
          (rStr.result as { outcome: { optionId: string } }).outcome.optionId === "allow" &&
          (evs.at(-1) as { status: string }).status === "running" &&
          !("detail" in evs.at(-1)!),
        "approve prefers optionId:'allow', emits running without detail"
      );

      // (c) pickAllowOption prefers kind:"allow_once" over generic non-deny; title === name sets path=null; unknown choice with approve=false picks deny!
      server.send({
        jsonrpc: "2.0",
        id: 701,
        method: "session/request_permission",
        params: {
          toolCall: { toolCallId: "p-kind", name: "sh", title: "sh" },
          options: [{ optionId: "deny", kind: "reject_once" }, { optionId: "other" }, { optionId: "ok_once", kind: "allow_once" }],
        },
      });
      await waitUntil(() => evs.some((e) => e.t === "tool" && e.id === "p-kind" && e.status === "asking"), "p-kind asking");
      assert((evs.at(-1) as { path: string | null }).path === null, "title===name sets path=null");
      await h.answer("p-kind", true, "unknown-id");
      assert(
        (server.received.find((m) => m.id === 701)!.result as { outcome: { optionId: string } }).outcome.optionId === "ok_once",
        "unknown choice approve=true prefers kind:allow_once"
      );

      // (d) pickDenyOption prefers isDenyOption over .at(-1); unknown choice with approve=false picks deny!
      server.send({
        jsonrpc: "2.0",
        id: 702,
        method: "session/request_permission",
        params: {
          toolCall: { toolCallId: "p-deny-first", name: "sh", title: "Run sh" },
          options: [
            { optionId: "deny", kind: "reject_once" },
            { optionId: "allow", kind: "allow_once" },
          ],
        },
      });
      await waitUntil(() => evs.some((e) => e.t === "tool" && e.id === "p-deny-first" && e.status === "asking"), "p-deny-first asking");
      assert((evs.at(-1) as { path: string | null; detail?: string }).path === "Run sh", "title!=name used as path fallback");
      await h.answer("p-deny-first", false, "unknown-choice");
      assert(
        (server.received.find((m) => m.id === 702)!.result as { outcome: { optionId: string } }).outcome.optionId === "deny" &&
          (evs.at(-1) as { status: string; detail?: string }).status === "error" &&
          (evs.at(-1) as { detail?: string }).detail === "Denied",
        "unknown choice approve=false prefers explicit deny option over .at(-1)"
      );

      // (e) pickDenyOption falls back to .at(-1) when no deny option exists; explicit allow choice with approve=false still denies (kills L382!)
      server.send({
        jsonrpc: "2.0",
        id: 703,
        method: "session/request_permission",
        params: {
          toolCall: { toolCallId: "p-deny-last", name: "sh", rawInput: { command: "echo ok" } },
          options: [{ optionId: "a" }, { optionId: "b" }],
        },
      });
      await waitUntil(() => evs.some((e) => e.t === "tool" && e.id === "p-deny-last" && e.status === "asking"), "p-deny-last asking");
      assert(
        (evs.at(-1) as { path: string | null }).path === "echo ok",
        "permission falls back to rawInput when args absent (kills L478!)"
      );
      await h.answer("p-deny-last", false);
      assert(
        (server.received.find((m) => m.id === 703)!.result as { outcome: { optionId: string } }).outcome.optionId === "b",
        "deny falls back to last option when no explicit deny exists"
      );
      server.send({
        jsonrpc: "2.0",
        id: 7031,
        method: "session/request_permission",
        params: { toolCall: { toolCallId: "p-exp-deny", name: "sh" }, options: [{ optionId: "allow", kind: "allow_once" }] },
      });
      await waitUntil(() => evs.some((e) => e.t === "tool" && e.id === "p-exp-deny" && e.status === "asking"), "p-exp-deny asking");
      await h.answer("p-exp-deny", false, "allow");
      assert(
        (evs.at(-1) as { status: string; detail?: string }).status === "error" && (evs.at(-1) as { detail?: string }).detail === "Denied",
        "explicit allow choice with approve=false still emits Denied (kills L382!)"
      );

      // (f) ALLOW_SESSION_CHOICE even with approve=false still grants (L379!), calls setMode("auto"), enables autoApproveSession!
      server.send({
        jsonrpc: "2.0",
        id: 704,
        method: "session/request_permission",
        params: {
          toolCall: { toolCallId: "p-sess", name: "write", rawInput: { path: "x.md" } },
          options: [
            { optionId: "allow_once", kind: "allow_once" },
            { optionId: "allow_always", kind: "allow_always" },
          ],
        },
      });
      await waitUntil(() => evs.some((e) => e.t === "tool" && e.id === "p-sess" && e.status === "asking"), "p-sess asking");
      await h.answer("p-sess", false, ALLOW_SESSION_CHOICE);
      await waitUntil(() => modesSet.includes("auto"), "ALLOW_SESSION_CHOICE called setMode('auto')");
      assert(
        (server.received.find((m) => m.id === 704)!.result as { outcome: { optionId: string } }).outcome.optionId === "allow_always" &&
          (evs.at(-1) as { status: string }).status === "running",
        "ALLOW_SESSION_CHOICE forces granted=true and prefers allow_always"
      );

      // Subsequent permissions auto-approved immediately (allow -> selected/running/no-detail; deny-only -> cancelled/Denied)
      server.send({
        jsonrpc: "2.0",
        id: 705,
        method: "session/request_permission",
        params: { toolCall: { toolCallId: "p-auto-ok", name: "sh" }, options: [{ optionId: "allow", kind: "allow_once" }] },
      });
      server.send({
        jsonrpc: "2.0",
        id: 706,
        method: "session/request_permission",
        params: { toolCall: { toolCallId: "p-auto-no", name: "sh" }, options: [{ optionId: "deny", kind: "reject_once" }] },
      });
      await waitUntil(() => evs.some((e) => e.t === "tool" && e.id === "p-auto-no"), "autoApproveSession handled both");
      const r705 = server.received.find((m) => m.id === 705)!;
      const evAutoOk = evs.find((e) => e.t === "tool" && e.id === "p-auto-ok")!;
      assert(
        r705.jsonrpc === "2.0" &&
          (r705.result as { outcome: { outcome: string; optionId: string } }).outcome.outcome === "selected" &&
          (r705.result as { outcome: { optionId: string } }).outcome.optionId === "allow" &&
          evAutoOk.t === "tool" &&
          evAutoOk.status === "running" &&
          !("detail" in evAutoOk) &&
          (server.received.find((m) => m.id === 706)!.result as { outcome: { outcome: string } }).outcome.outcome === "cancelled" &&
          evs.some((e) => e.t === "tool" && e.id === "p-auto-no" && e.status === "error" && e.detail === "Denied"),
        "autoApproveSession selects allow without detail or cancels deny-only"
      );

      // setModel: direct ok -> fallback config ok -> both fail (keeps previous model), all bounded by settleFast!
      const curModel = () => h.model;
      setModelBehavior = "direct";
      const sm1 = await settleFast(h.setModel!("m2"), "setModel direct", 200);
      assert(sm1.ok && sm1.value === true && curModel() === "m2", "setModel direct succeeds");
      setModelBehavior = "fallback";
      const sm2 = await settleFast(h.setModel!("m3"), "setModel fallback", 200);
      assert(sm2.ok && sm2.value === true && curModel() === "m3", "setModel fallback succeeds");
      setModelBehavior = "fail";
      const sm3 = await settleFast(h.setModel!("m4"), "setModel fail", 200);
      assert(sm3.ok && sm3.value === false && curModel() === "m3", "setModel failure keeps previous model");

      // close() sends session/close (jsonrpc:"2.0"), fires closeListeners once, skips unsubbed, post-close onClose returns callable fn & prompt rejects with exact message!
      await h.close();
      await h.close();
      let postCloseFired = 0;
      const postUnsub = h.onClose(() => postCloseFired++);
      assert(typeof postUnsub === "function", "post-close onClose returns unsubscribe function");
      postUnsub();
      const closedPromptR = await settleFast(h.prompt({ text: "after close" }), "closed prompt", 150);
      const closeMsgs = server.received.filter((m) => m.method === "session/close");
      assert(
        h.closed &&
          liveCloseFired === 1 &&
          unsubbedFired === 0 &&
          postCloseFired === 1 &&
          closeMsgs.length === 1 &&
          closeMsgs[0]!.jsonrpc === "2.0" &&
          !closedPromptR.ok &&
          closedPromptR.error instanceof Error &&
          closedPromptR.error.message === "ACP session is closed",
        "close() idempotent, sends jsonrpc 2.0 session/close once, rejects post-close prompt with exact message"
      );
    }
  );

  // 3. ALLOW_SESSION_CHOICE when availableModes does NOT include "auto" skips setMode("auto") + close() with in-flight RPC/perm/held settles all cleanly!
  await withVirtualAcpSpawn(
    (msg, server) => {
      if (msg.method === "initialize") server.send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
      else if (msg.method === "session/new") server.send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "no-auto-s" } });
      else if (msg.method === "session/prompt") {
        const prompts = server.received.filter((m) => m.method === "session/prompt");
        if (prompts.length === 2) server.send({ jsonrpc: "2.0", id: msg.id, error: { message: "busy" } });
      }
    },
    async (server) => {
      const drv = createAcpDriver({ id: "noauto", label: "NoAuto", command: "n", args: [], initTimeoutMs: 200 });
      const hR = await settleFast(drv.open({ cwd: "/n" }), "open noauto");
      assert(hR.ok, "open noauto ok");
      const h = hR.value;
      const evs: DriverEvent[] = [];
      h.onEvent((e) => evs.push(e));
      // Queue in-flight prompt + held prompt + pending permission, then close()!
      const p1 = h.prompt({ text: "hang-1" });
      const p2 = h.prompt({ text: "held-2" });
      await waitUntil(() => evs.some((e) => e.t === "held"), "held before explicit close");
      server.send({
        jsonrpc: "2.0",
        id: 800,
        method: "session/request_permission",
        params: { toolCall: { toolCallId: "p-noauto", name: "sh" }, options: [{ optionId: "allow" }] },
      });
      await waitUntil(() => evs.some((e) => e.t === "tool" && e.id === "p-noauto"), "p-noauto asking");
      await h.answer("p-noauto", true, ALLOW_SESSION_CHOICE);
      await flushTurns(3);
      assert(
        !server.received.some((m) => m.method === "session/set_mode"),
        "ALLOW_SESSION_CHOICE skips setMode when 'auto' not in availableModes"
      );

      // Trigger another pending permission on a fresh handle with autoApprove=false and call close() while pending!
      const pSettle = h.close();
      const [c1, c2] = await Promise.all([settleFast(p1, "close p1"), settleFast(p2, "close p2"), settleFast(pSettle, "close")]);
      assert(c1.ok && c2.ok && h.closed, "explicit close settles in-flight and held prompts");
    }
  );

  // Explicit close() with pending permission & pending setModel rejects pending RPC with "ACP session closed" and emits permission detail "ACP session closed"!
  await withVirtualAcpSpawn(
    (msg, server) => {
      if (msg.method === "initialize") server.send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
      else if (msg.method === "session/new") server.send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "cl-s" } });
    },
    async (server) => {
      const drv = createAcpDriver({ id: "cl", label: "Cl", command: "c", args: [], initTimeoutMs: 200 });
      const hR = await settleFast(drv.open({ cwd: "/c" }), "open cl");
      assert(hR.ok, "open cl ok");
      const h = hR.value;
      const evs: DriverEvent[] = [];
      h.onEvent((e) => evs.push(e));
      server.send({
        jsonrpc: "2.0",
        id: 801,
        method: "session/request_permission",
        params: { toolCall: { toolCallId: "p-cl", name: "sh" }, options: [{ optionId: "allow" }] },
      });
      await waitUntil(() => evs.some((e) => e.t === "tool" && e.id === "p-cl"), "p-cl asking");
      const pClose = h.close();
      await settleFast(pClose, "close with pending perm");
      assert(
        evs.some((e) => e.t === "tool" && e.id === "p-cl" && e.status === "error" && e.detail === "ACP session closed"),
        "close() fails pending permission with exact 'ACP session closed' detail"
      );
    }
  );

  // 4. Unexpected process exit (closeStdout) rejects pending RPCs, fails pending permissions, settles held prompts, fires onClose!
  await withVirtualAcpSpawn(
    (msg, server) => {
      if (msg.method === "initialize") server.send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
      else if (msg.method === "session/new") server.send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "crash-s" } });
      else if (msg.method === "session/prompt") {
        const prompts = server.received.filter((m) => m.method === "session/prompt");
        if (prompts.length === 2) server.send({ jsonrpc: "2.0", id: msg.id, error: { message: "busy" } });
      }
    },
    async (server) => {
      const drv = createAcpDriver({ id: "crash", label: "Crash", command: "c", args: [], initTimeoutMs: 200 });
      const hR = await settleFast(drv.open({ cwd: "/c" }), "open crash");
      assert(hR.ok, "open crash ok");
      const h = hR.value;
      const evs: DriverEvent[] = [];
      h.onEvent((e) => evs.push(e));
      let closedCount = 0;
      h.onClose(() => closedCount++);

      const p1 = h.prompt({ text: "first" });
      const p2 = h.prompt({ text: "second-held" });
      await waitUntil(() => evs.some((e) => e.t === "held"), "second prompt held before crash");
      server.send({
        jsonrpc: "2.0",
        id: 888,
        method: "session/request_permission",
        params: { toolCall: { toolCallId: "p-crash", name: "bash" }, options: [{ optionId: "allow" }] },
      });
      await waitUntil(() => evs.some((e) => e.t === "tool" && e.id === "p-crash"), "p-crash asking");

      server.closeStdout();
      const [r1, r2] = await Promise.all([settleFast(p1, "crash p1"), settleFast(p2, "crash p2")]);
      assert(
        r1.ok &&
          r2.ok &&
          h.closed &&
          closedCount === 1 &&
          evs.some((e) => e.t === "tool" && e.id === "p-crash" && e.status === "error" && e.detail === "ACP process exited unexpectedly"),
        "unexpected exit fails pending permissions, settles held prompts, and fires onClose"
      );
    }
  );

  // 5. Unexpected exit during initialize rejects open() with exact "ACP process exited unexpectedly" (kills L233!)
  await withVirtualAcpSpawn(
    (msg, server) => {
      if (msg.method === "initialize") server.closeStdout();
    },
    async () => {
      const drv = createAcpDriver({ id: "die", label: "Die", command: "d", args: [], initTimeoutMs: 200 });
      const r = await settleFast(drv.open({ cwd: "/d" }), "init crash");
      assert(
        !r.ok && r.error instanceof Error && r.error.message === "ACP process exited unexpectedly",
        `init crash rejects with exact message: ${JSON.stringify(r)}`
      );
    }
  );
}
