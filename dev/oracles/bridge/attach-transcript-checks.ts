// Deep checks for bridge/attach/transcript.ts:
//   - mirrorStep: pane_prompt (queue cap 16, rawText/deliveredText fallback), explicit_reply (idle/busy/blank),
//     idle_check, malformed/blank/non-object lines.
//   - consumePanePrompt & handleUserPrompt: exact, tagged prefix both directions, short untagged non-match,
//     >=24 char substring both directions, >100 char head match, unmatched [erga-pane] strip.
//   - Claude Code: system (compact_boundary, turn_duration), user (isMeta, isCompactSummary, synthetic filters,
//     tool_result done/error, text blocks), assistant (thinking, tool_use name normalization, text \n\n join, end_turn).
//   - Antigravity: unwrapAntigravityUserText, step_index dedup, status filter, USER_INPUT, SYSTEM_MESSAGE/AGENT dedup,
//     GENERIC done/error, PLANNER_RESPONSE (leftover close, thinking, unwrapAgyArgs, tool_calls, empty vs non-empty).
//   - Codex: event_msg (task_started, agent_reasoning, task_complete with/without emittedText, turn_aborted/error),
//     response_item (user/assistant/reasoning/function_call/custom_tool_call/codexToolPath/outputs).
//   - TranscriptTailer: skipExisting, split-line remainder, watcher filter, truncation reset, late file creation, stop().

import { appendFileSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  INITIAL_MIRROR_STATE,
  mirrorStep,
  type MirrorState,
  TranscriptTailer,
  unwrapAntigravityUserText,
} from "../../../bridge/attach/transcript.ts";
import { createVirtualWatcher, withTempDir } from "./helpers.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const line = (s: MirrorState, agent: "claude-code" | "antigravity" | "codex", obj: unknown) =>
  mirrorStep(s, { on: "line", agent, raw: typeof obj === "string" ? obj : JSON.stringify(obj) });

async function withIntervals<T>(fn: (iv: { delays: () => number[]; count: () => number }) => Promise<T> | T): Promise<T> {
  const origSet = globalThis.setInterval;
  const origClr = globalThis.clearInterval;
  let nextId = 1;
  const active = new Map<number, number>();
  (globalThis as unknown as { setInterval: unknown }).setInterval = (_cb: () => void, ms?: number) => {
    const id = nextId++;
    active.set(id, ms ?? 0);
    return id;
  };
  (globalThis as unknown as { clearInterval: unknown }).clearInterval = (id: unknown) => {
    active.delete(Number(id));
  };
  try {
    return await fn({ delays: () => [...active.values()], count: () => active.size });
  } finally {
    globalThis.setInterval = origSet;
    globalThis.clearInterval = origClr;
  }
}

export async function runAttachTranscriptChecks(): Promise<void> {
  // ================================================================ 1. Core mirrorStep: pane_prompt, explicit_reply, idle_check, malformed
  let s = INITIAL_MIRROR_STATE;
  // Blank / invalid / non-object JSON lines are no-ops
  for (const raw of ["", "   \n", "{bad", "null", "42", '"str"']) {
    const r = line(s, "claude-code", raw);
    assert(r.events.length === 0 && r.state === s, `ignored bad line: ${raw}`);
  }
  // idle_check when idle is no-op
  assert(mirrorStep(s, { on: "idle_check" }).events.length === 0, "idle_check while idle emits nothing");
  // pane_prompt uses rawText, falls back to deliveredText, caps queue at 16, emits busy:true once
  const rP0 = mirrorStep(s, { on: "pane_prompt", deliveredText: "[erga-pane] fallback", rawText: "   " });
  assert(
    rP0.state.busy && rP0.state.pendingPanePrompts[0] === "fallback" && rP0.events.length === 1 && rP0.events[0]!.t === "busy",
    "pane_prompt falls back to deliveredText & emits busy:true"
  );
  s = rP0.state;
  const rEmptyP = mirrorStep(s, { on: "pane_prompt", deliveredText: "   ", rawText: "" });
  assert(rEmptyP.events.length === 0 && rEmptyP.state.pendingPanePrompts.length === 1, "empty pane_prompt keeps queue unchanged");
  for (let i = 1; i <= 18; i++) s = mirrorStep(s, { on: "pane_prompt", deliveredText: `d${i}`, rawText: `msg-${i}` }).state;
  assert(
    s.pendingPanePrompts.length === 16 && s.pendingPanePrompts[0] === "msg-3" && s.pendingPanePrompts[15] === "msg-18",
    `pendingPanePrompts capped at 16: len=${s.pendingPanePrompts.length} first=${s.pendingPanePrompts[0]}`
  );
  // explicit_reply: blank finishes busy turn without text; non-blank from idle emits busy+text+busy(false)+turn_done; non-blank while busy skips duplicate busy(true)
  const rExpBlank = mirrorStep(s, { on: "explicit_reply", text: "   " });
  assert(
    !rExpBlank.state.busy && JSON.stringify(rExpBlank.events) === JSON.stringify([{ t: "busy", busy: false }, { t: "turn_done" }]),
    "blank explicit_reply finishes turn with no text"
  );
  const rExpIdle = mirrorStep(INITIAL_MIRROR_STATE, { on: "explicit_reply", text: "  done!  " });
  assert(
    JSON.stringify(rExpIdle.events) ===
      JSON.stringify([{ t: "busy", busy: true }, { t: "text", delta: "done!" }, { t: "busy", busy: false }, { t: "turn_done" }]),
    `idle explicit_reply events: ${JSON.stringify(rExpIdle.events)}`
  );
  const rExpBusy = mirrorStep(rP0.state, { on: "explicit_reply", text: "ans" });
  assert(
    JSON.stringify(rExpBusy.events) === JSON.stringify([{ t: "text", delta: "ans" }, { t: "busy", busy: false }, { t: "turn_done" }]),
    "busy explicit_reply skips duplicate busy:true"
  );

  // ================================================================ 2. consumePanePrompt & handleUserPrompt matching rules
  const long24 = "123456789012345678901234"; // exact 24 chars
  const short23 = "12345678901234567890123"; // 23 chars
  const long110 = `${"a".repeat(100)}TAIL_DIFF`;
  let q = INITIAL_MIRROR_STATE;
  q = mirrorStep(q, { on: "pane_prompt", deliveredText: "[erga-pane] hi", rawText: "hi" }).state;
  q = mirrorStep(q, { on: "pane_prompt", deliveredText: "[erga-pane] hi extra", rawText: "hi extra" }).state;
  q = mirrorStep(q, { on: "pane_prompt", deliveredText: long24, rawText: long24 }).state;
  q = mirrorStep(q, { on: "pane_prompt", deliveredText: short23, rawText: short23 }).state;
  q = mirrorStep(q, { on: "pane_prompt", deliveredText: long110, rawText: long110 }).state;
  q = { ...q, busy: false };

  // Short untagged sentence containing "hi" must NOT match queued "hi" (emits user bubble + busy:true!)
  const rShortMiss = line(q, "claude-code", { type: "user", message: { content: "hi there unrelated" } });
  assert(
    rShortMiss.events.some((e) => e.t === "user" && e.text === "hi there unrelated") &&
      rShortMiss.events.some((e) => e.t === "busy" && e.busy === true) &&
      rShortMiss.state.pendingPanePrompts.length === 5,
    "untagged short prefix does not falsely consume queued prompt"
  );
  // Tagged "[ERGA-PANE] hi wrapped" DOES match queued "hi" (case-insensitive tag, emits no user bubble!)
  const rTagMatch = line(q, "claude-code", { type: "user", message: { content: " [ERGA-PANE]  hi   wrapped " } });
  assert(
    !rTagMatch.events.some((e) => e.t === "user") &&
      rTagMatch.events.some((e) => e.t === "busy" && e.busy === true) &&
      rTagMatch.state.pendingPanePrompts.length === 4 &&
      !rTagMatch.state.pendingPanePrompts.includes("hi"),
    "tagged prompt matches queued prefix and consumes only matched entry"
  );
  // Reverse tagged prefix: queued "hi extra", transcript "[erga-pane] hi" matches! (Already busy -> NO duplicate busy:true! kills L194!)
  const rRevTag = line(rTagMatch.state, "claude-code", { type: "user", message: { content: "[erga-pane] hi" } });
  assert(
    rRevTag.events.length === 0 && rRevTag.state.pendingPanePrompts.length === 3,
    "reverse tagged prefix matches without duplicate busy when already busy"
  );
  // 23-char untagged wrapper does NOT match; 24-char untagged wrapper DOES match!
  const r23Miss = line(rRevTag.state, "claude-code", { type: "user", message: { content: `prefix ${short23} suffix` } });
  assert(r23Miss.events.some((e) => e.t === "user") && r23Miss.state.pendingPanePrompts.length === 3, "23-char substring does not match");
  const r24Hit = line(rRevTag.state, "claude-code", { type: "user", message: { content: `prefix ${long24} suffix` } });
  assert(!r24Hit.events.some((e) => e.t === "user") && r24Hit.state.pendingPanePrompts.length === 2, "24-char substring matches");
  // >100 char head-100 match (tail differs!)
  const rHeadHit = line(r24Hit.state, "claude-code", { type: "user", message: { content: `wrap ${"a".repeat(100)}OTHER` } });
  assert(!rHeadHit.events.some((e) => e.t === "user") && rHeadHit.state.pendingPanePrompts.length === 1, "head-100 matches");
  // Reverse >=24 char match (n.length >= 24 && p.includes(n))
  const qRev = mirrorStep(INITIAL_MIRROR_STATE, {
    on: "pane_prompt",
    deliveredText: `prefix ${long24} suffix`,
    rawText: `prefix ${long24} suffix`,
  }).state;
  const rRev24 = line(qRev, "claude-code", { type: "user", message: { content: long24 } });
  assert(!rRev24.events.some((e) => e.t === "user") && rRev24.state.pendingPanePrompts.length === 0, "reverse >=24 substring matches");
  // Unmatched [erga-pane] strips tag; bare "[erga-pane]   " emits nothing
  const rUnmTag = line(INITIAL_MIRROR_STATE, "claude-code", { type: "user", message: { content: "[erga-pane] solo msg" } });
  const rBareTag = line(INITIAL_MIRROR_STATE, "claude-code", { type: "user", message: { content: "[erga-pane]   " } });
  assert(
    rUnmTag.events.some((e) => e.t === "user" && e.text === "solo msg") && rBareTag.events.length === 0,
    "unmatched [erga-pane] strips tag and ignores empty remainder"
  );

  // ================================================================ 3. Claude Code transcript mirroring
  let cl = INITIAL_MIRROR_STATE;
  // Unknown type & unknown system subtype ignored
  assert(line(cl, "claude-code", { type: "progress" }).events.length === 0, "claude unknown type ignored");
  assert(line(cl, "claude-code", { type: "system", subtype: "other" }).events.length === 0, "claude unknown system subtype ignored");
  // compact_boundary sets afterCompact; next user string or array is suppressed and resets afterCompact!
  cl = line(cl, "claude-code", { type: "system", subtype: "compact_boundary" }).state;
  assert(cl.afterCompact === true, "compact_boundary sets afterCompact");
  const rPostComp = line(cl, "claude-code", { type: "user", message: { content: "summary prompt" } });
  assert(rPostComp.events.length === 0 && !rPostComp.state.afterCompact, "post-compact string user suppressed & clears flag");
  const rPostCompArr = line(cl, "claude-code", { type: "user", message: { content: [{ type: "text", text: "after-compact-arr" }] } });
  assert(rPostCompArr.events.length === 0 && !rPostCompArr.state.afterCompact, "post-compact array user suppressed & clears afterCompact");
  // isMeta & isCompactSummary (when afterCompact is FALSE so L232 is the only guard!) & synthetic user strings
  assert(
    line(INITIAL_MIRROR_STATE, "claude-code", { type: "user", isMeta: true, message: { content: "meta" } }).events.length === 0,
    "isMeta ignored"
  );
  const rCompSumIdle = line(INITIAL_MIRROR_STATE, "claude-code", {
    type: "user",
    isCompactSummary: true,
    message: { content: "sum-when-not-afterCompact" },
  });
  const rCompSum = line(cl, "claude-code", { type: "user", isCompactSummary: true, message: { content: "sum" } });
  assert(
    rCompSumIdle.events.length === 0 && rCompSum.events.length === 0 && !rCompSum.state.afterCompact,
    "isCompactSummary suppresses user text even when afterCompact is false and clears afterCompact"
  );
  // Unknown Claude type with message.content & unknown system subtype while busy do not act as assistant or turn_duration
  assert(
    line(INITIAL_MIRROR_STATE, "claude-code", {
      type: "progress",
      message: { content: [{ type: "text", text: "must-not-emit" }] },
    }).events.length === 0 &&
      line({ ...INITIAL_MIRROR_STATE, busy: true }, "claude-code", { type: "system", subtype: "other" }).state.busy === true,
    "unknown claude type with assistant-like content and unknown system subtype while busy are no-ops"
  );
  for (const syn of [
    "   ",
    "This session is being continued from a previous conversation...",
    "<local-command-caveat>x</local-command-caveat>",
    "<command-name>/clear</command-name>",
    "<local-command-stdout>ok</local-command-stdout>",
    "<system-reminder>rem</system-reminder>",
    "<task-notification>done</task-notification>",
  ]) {
    assert(
      line(INITIAL_MIRROR_STATE, "claude-code", { type: "user", message: { content: syn } }).events.length === 0,
      `synthetic ignored: ${syn}`
    );
  }
  // User non-string/non-array clears afterCompact
  assert(!line(cl, "claude-code", { type: "user", message: { content: 123 } }).state.afterCompact, "non-array/string clears afterCompact");

  // Assistant: non-array (non-iterable 123!) ignored; thinking + all CLAUDE_TOOL_NAMES + text + \n\n on 2nd text + end_turn with & without tool_use!
  assert(
    line(INITIAL_MIRROR_STATE, "claude-code", { type: "assistant", message: { content: 123 } }).events.length === 0,
    "non-array assistant ignored"
  );
  const claudeTools: [string, string][] = [
    ["Read", "read"],
    ["Edit", "edit"],
    ["MultiEdit", "edit"],
    ["Write", "write"],
    ["Bash", "run_command"],
    ["Grep", "grep"],
    ["Glob", "find_by_name"],
    ["LS", "ls"],
    ["WebFetch", "read_url_content"],
    ["WebSearch", "search_web"],
    ["CustomTool", "CustomTool"],
  ];
  let aSt = INITIAL_MIRROR_STATE;
  const rAsst1 = line(aSt, "claude-code", {
    type: "assistant",
    message: {
      stop_reason: "end_turn", // MUST NOT finishTurn because sawToolUse is true!
      content: [
        null,
        { type: "other", thinking: "wrong-type", id: "bad", name: "Read", text: "wrong-text" },
        { type: "thinking", thinking: 42 },
        { type: "thinking", thinking: "  " },
        { type: "thinking", thinking: "plan" },
        { type: "tool_use", id: "no-name" },
        { type: "tool_use", name: "Read" },
        { type: "tool_use", id: "null-in", name: "Read", input: null },
        ...claudeTools.map(([raw], i) => ({
          type: "tool_use",
          id: `t${i}`,
          name: raw,
          input: i === 0 ? { file_path: "a.ts" } : "not-obj",
        })),
        { type: "text", text: 42 },
        { type: "text", text: "   " },
        { type: "text", text: "part1" },
        { type: "text", text: "part2" },
      ],
    },
  });
  aSt = rAsst1.state;
  const busyEvs1 = rAsst1.events.filter((e) => e.t === "busy");
  assert(
    aSt.busy === true &&
      busyEvs1.length === 1 &&
      busyEvs1[0]!.t === "busy" &&
      busyEvs1[0]!.busy === true &&
      !rAsst1.events.some((e) => e.t === "turn_done") &&
      !rAsst1.events.some((e) => e.t === "thinking" && e.delta === "wrong-type") &&
      !rAsst1.events.some((e) => e.t === "text" && e.delta.includes("wrong-text")) &&
      !rAsst1.events.some((e) => e.t === "tool" && (e.id === "bad" || e.id === "no-name")) &&
      rAsst1.events.some((e) => e.t === "tool" && e.id === "null-in" && e.path === null) &&
      rAsst1.events.some((e) => e.t === "thinking" && e.delta === "plan") &&
      rAsst1.events.some((e) => e.t === "text" && e.delta === "part1") &&
      rAsst1.events.some((e) => e.t === "text" && e.delta === "\n\npart2") &&
      claudeTools.every(([, norm], i) =>
        rAsst1.events.some((e) => e.t === "tool" && e.id === `t${i}` && e.name === norm && e.status === "running")
      ),
    "claude assistant normalizes all tools, emits single busy:true, ignores malformed blocks, stays busy on end_turn+tool_use"
  );
  // User array content: tool_result done + error + unknown + wrong-type guards + whitespace middle block filtered (kills isSyntheticClaudeUser empty guard!) + real text mirrored WITHOUT duplicate busy!
  const rRes = line({ ...aSt, afterCompact: false }, "claude-code", {
    type: "user",
    message: {
      content: [
        null,
        { type: "text", tool_use_id: "t0", text: "hi" },
        { type: "tool_result" },
        { type: "tool_result", tool_use_id: "t0", is_error: false },
        { type: "tool_result", tool_use_id: "t1", is_error: true },
        { type: "tool_result", tool_use_id: "unknown" },
        { type: "other", text: "skip-other" },
        { type: "text", text: 99 },
        { type: "text", text: "   " },
        { type: "text", text: "<system-reminder>skip</system-reminder>" },
        { type: "text", text: "next-q" },
      ],
    },
  });
  assert(
    rRes.events.some((e) => e.t === "tool" && e.id === "t0" && e.name === "read" && e.path === "a.ts" && e.status === "done") &&
      rRes.events.some((e) => e.t === "tool" && e.id === "t1" && e.name === "edit" && e.status === "error") &&
      rRes.events.some((e) => e.t === "user" && e.text === "hi\nnext-q") &&
      !rRes.events.some((e) => e.t === "busy") &&
      !("t0" in rRes.state.tools) &&
      !("t1" in rRes.state.tools) &&
      !rRes.state.afterCompact,
    `claude user array emits tool_result done/error, filters whitespace/malformed blocks, skips duplicate busy: ${JSON.stringify(rRes.events)}`
  );
  // Assistant end_turn WITHOUT tool_use finishes turn & resets emittedText (next turn text has NO \n\n prefix!); turn_duration also finishes turn!
  const rEnd = line(rRes.state, "claude-code", {
    type: "assistant",
    message: { stop_reason: "end_turn", content: [{ type: "text", text: "final" }] },
  });
  const rNextTurn = line(rEnd.state, "claude-code", {
    type: "assistant",
    message: { content: [{ type: "text", text: "fresh" }] },
  });
  assert(
    !rEnd.state.busy &&
      !rEnd.state.emittedText &&
      rEnd.events.some((e) => e.t === "turn_done") &&
      rNextTurn.events.some((e) => e.t === "text" && e.delta === "fresh"),
    "end_turn finishes turn and resets emittedText"
  );
  const rDur = line({ ...INITIAL_MIRROR_STATE, busy: true }, "claude-code", { type: "system", subtype: "turn_duration" });
  assert(!rDur.state.busy && rDur.events.some((e) => e.t === "turn_done"), "turn_duration finishes turn");

  // ================================================================ 4. Antigravity transcript mirroring
  assert(unwrapAntigravityUserText("pre <USER_REQUEST>\n  hello  \n</USER_REQUEST> post") === "hello", "unwrap <USER_REQUEST>");
  assert(
    unwrapAntigravityUserText("hi<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA><USER_SETTINGS_CHANGE>y</USER_SETTINGS_CHANGE>") === "hi",
    "unwrap strips metadata/settings XML"
  );
  let agy = INITIAL_MIRROR_STATE;
  // Status filter ignores RUNNING; non-numeric step_index & non-string status handled; step_index:0 advances & deduplicates!
  assert(
    line(agy, "antigravity", { step_index: 0, status: "RUNNING", type: "USER_INPUT", content: "hi" }).events.length === 0 &&
      line(agy, "antigravity", { step_index: "bad", status: 123, type: "USER_INPUT", content: "non-num-step" }).state.agyLastStep === -1 &&
      line(agy, "antigravity", { step_index: 0, status: "DONE", type: "USER_INPUT", content: 123 }).events.length === 0,
    "RUNNING ignored, non-number step_index keeps agyLastStep, non-string USER_INPUT ignored"
  );
  // step_index: 0 with real USER_INPUT emits user + busy:true AND sets agyLastStep = 0 so duplicate step_index: 0 is ignored!
  const rAgyUser0 = line(agy, "antigravity", {
    step_index: 0,
    status: "DONE",
    type: "USER_INPUT",
    content: "<USER_REQUEST>hello agy</USER_REQUEST>",
  });
  assert(
    rAgyUser0.state.agyLastStep === 0 &&
      JSON.stringify(rAgyUser0.events) ===
        JSON.stringify([
          { t: "user", text: "hello agy" },
          { t: "busy", busy: true },
        ]) &&
      line(rAgyUser0.state, "antigravity", { step_index: 0, status: "DONE", type: "USER_INPUT", content: "dup0" }).events.length === 0,
    "step_index:0 real USER_INPUT emits user+busy and deduplicates"
  );
  agy = { ...rAgyUser0.state, busy: false };
  // USER_INPUT empty content advances step_index without events
  agy = line(agy, "antigravity", { step_index: 1, status: "DONE", type: "USER_INPUT", content: "<USER_REQUEST>  </USER_REQUEST>" }).state;
  assert(agy.agyLastStep === 1 && !agy.busy, "empty USER_INPUT advances agyLastStep only");
  // Duplicate step_index <= agyLastStep ignored!
  assert(
    line(agy, "antigravity", { step_index: 1, status: "DONE", type: "USER_INPUT", content: "dup" }).events.length === 0,
    "step_index dedup"
  );
  // SYSTEM_MESSAGE & source:"AGENT" match queued pane prompt (idle emits busy:true; already busy emits []!)
  agy = mirrorStep(agy, { on: "pane_prompt", deliveredText: "[erga-pane] from-pane", rawText: "from-pane" }).state;
  agy = mirrorStep(agy, { on: "pane_prompt", deliveredText: "[erga-pane] from-sys", rawText: "from-sys" }).state;
  agy = { ...agy, busy: false, emittedText: true };
  const rSysUnm = line(agy, "antigravity", { step_index: 2, status: "DONE", type: "SYSTEM_MESSAGE", content: "unrelated" });
  assert(rSysUnm.events.length === 0 && rSysUnm.state.agyLastStep === 2, "unmatched SYSTEM_MESSAGE ignored");
  const rSysHit = line(rSysUnm.state, "antigravity", { step_index: 3, status: "DONE", source: "AGENT", content: "[erga-pane] from-pane" });
  const rSysBusyHit = line(rSysHit.state, "antigravity", {
    step_index: 3.5,
    status: "DONE",
    type: "SYSTEM_MESSAGE",
    content: "[erga-pane] from-sys",
  });
  assert(
    rSysHit.state.busy &&
      !rSysHit.state.emittedText &&
      rSysHit.events.length === 1 &&
      rSysHit.events[0]!.t === "busy" &&
      rSysHit.events[0]!.busy === true &&
      rSysBusyHit.events.length === 0 &&
      rSysBusyHit.state.pendingPanePrompts.length === 0,
    "source:AGENT and SYSTEM_MESSAGE match queued prompts (idle emits busy:true, busy emits nothing)"
  );
  // GENERIC with no pending tools or ghost pending tool id is safe no-op; PLANNER_RESPONSE from idle emits single busy:true and normalizes antigravity tool names!
  assert(
    line(rSysBusyHit.state, "antigravity", { step_index: 4, status: "DONE", type: "GENERIC" }).events.length === 0 &&
      line({ ...INITIAL_MIRROR_STATE, agyPendingTools: ["ghost"] }, "antigravity", { step_index: 1, status: "DONE", type: "GENERIC" })
        .events.length === 0 &&
      line({ ...INITIAL_MIRROR_STATE, agyPendingTools: ["ghost"] }, "antigravity", {
        step_index: 1,
        status: "DONE",
        type: "PLANNER_RESPONSE",
      }).events.length === 0,
    "empty/ghost GENERIC & PLANNER_RESPONSE are safe"
  );
  const rPlanIdle = line({ ...INITIAL_MIRROR_STATE, agyLastStep: 4 }, "antigravity", {
    step_index: 5,
    status: "DONE",
    type: "PLANNER_RESPONSE",
    thinking: "  think1  ",
    content: "  say1  ",
    tool_calls: [
      { name: "read", args: { path: '"/p/a.ts"', bad: '"unclosed', num: 1 } },
      { name: "exec", args: { path: "123" } },
      { args: undefined },
    ],
  });
  const rPlan1 = rPlanIdle;
  const agyBusyEvs = rPlan1.events.filter((e) => e.t === "busy");
  assert(
    rPlan1.state.busy &&
      agyBusyEvs.length === 1 &&
      agyBusyEvs[0]!.t === "busy" &&
      agyBusyEvs[0]!.busy === true &&
      rPlan1.state.agyPendingTools.length === 3 &&
      rPlan1.events.some((e) => e.t === "thinking" && e.delta === "think1") &&
      rPlan1.events.some((e) => e.t === "text" && e.delta === "say1") &&
      rPlan1.events.some(
        (e) => e.t === "tool" && e.id === "agy-5-0" && e.name === "read" && e.path === "/p/a.ts" && e.status === "running"
      ) &&
      rPlan1.events.some((e) => e.t === "tool" && e.id === "agy-5-1" && e.name === "exec" && e.path === "123" && e.status === "running") &&
      rPlan1.events.some((e) => e.t === "tool" && e.id === "agy-5-2" && e.name === "tool" && e.path === null && e.status === "running"),
    "antigravity PLANNER_RESPONSE emits single busy:true, normalizes antigravity view_file->read, unwraps args, tracks pending tools"
  );
  // GENERIC with ERROR closes 1st tool as error; GENERIC with DONE closes 2nd as done; next PLANNER_RESPONSE with 0 calls closes leftover 3rd as done, prefixes \n\n, and finishes turn!
  const rGenErr = line(rPlan1.state, "antigravity", { step_index: 6, status: "ERROR", type: "GENERIC" });
  assert(
    rGenErr.events.some((e) => e.t === "tool" && e.id === "agy-5-0" && e.status === "error") && rGenErr.state.agyPendingTools.length === 2,
    "GENERIC ERROR closes 1st pending tool as error"
  );
  const rGenDone = line(rGenErr.state, "antigravity", { step_index: 6.5, status: "DONE", type: "GENERIC" });
  assert(
    rGenDone.events.some((e) => e.t === "tool" && e.id === "agy-5-1" && e.status === "done") && rGenDone.state.agyPendingTools.length === 1,
    "GENERIC DONE closes 2nd pending tool as done"
  );
  const rPlan2 = line(rGenDone.state, "antigravity", { step_index: 7, status: "DONE", type: "PLANNER_RESPONSE", content: "say2" });
  assert(
    !rPlan2.state.busy &&
      rPlan2.events.some((e) => e.t === "tool" && e.id === "agy-5-2" && e.status === "done") &&
      rPlan2.events.some((e) => e.t === "text" && e.delta === "\n\nsay2") &&
      rPlan2.events.some((e) => e.t === "turn_done"),
    "empty-calls PLANNER_RESPONSE closes leftover tools, prefixes \\n\\n, and finishes turn"
  );
  const rPlanBlank = line(rPlan2.state, "antigravity", { step_index: 7.5, status: "DONE", type: "PLANNER_RESPONSE", content: "   " });
  assert(!rPlanBlank.events.some((e) => e.t === "text"), "blank PLANNER_RESPONSE content emits no text");
  // Unknown agy type with PLANNER_RESPONSE-like content advances agyLastStep with NO events!
  const rAgyOther = line(rPlan2.state, "antigravity", { step_index: 8, status: "DONE", type: "OTHER", content: "ignored" });
  assert(rAgyOther.state.agyLastStep === 8 && rAgyOther.events.length === 0, "unknown agy type advances step with no events");

  // ================================================================ 5. Codex transcript mirroring
  let cx = INITIAL_MIRROR_STATE;
  assert(
    line(cx, "codex", { type: "event_msg" }).events.length === 0 &&
      line(cx, "codex", { type: "event_msg", payload: "not-obj" }).events.length === 0 &&
      line({ ...cx, busy: true }, "codex", { type: "event_msg", payload: { type: "other", text: "nope", message: "nope" } }).state.busy ===
        true &&
      line(cx, "codex", { type: "event_msg", payload: { type: "other", text: "nope" } }).events.length === 0,
    "missing/non-object payload and unknown event_msg (with text/message while busy) are no-ops"
  );
  // task_started emits busy:true once, no-op when already busy
  const rTs1 = line(cx, "codex", { type: "event_msg", payload: { type: "task_started" } });
  const rTs2 = line(rTs1.state, "codex", { type: "event_msg", payload: { type: "task_started" } });
  assert(
    rTs1.events.length === 1 &&
      rTs1.events[0]!.t === "busy" &&
      rTs1.events[0]!.busy === true &&
      !rTs1.state.emittedText &&
      rTs2.events.length === 0,
    "codex task_started emits busy:true once and is idempotent when busy"
  );
  // agent_reasoning: idle emits busy:true + thinking; busy skips duplicate busy:true!
  const rReas = line(INITIAL_MIRROR_STATE, "codex", { type: "event_msg", payload: { type: "agent_reasoning", text: "  hmm  " } });
  const rReasBusy = line(rReas.state, "codex", { type: "event_msg", payload: { type: "agent_reasoning", text: "more" } });
  assert(
    rReas.events.length === 2 &&
      rReas.events[0]!.t === "busy" &&
      rReas.events[0]!.busy === true &&
      rReas.events[1]!.t === "thinking" &&
      rReas.events[1]!.delta === "hmm" &&
      rReasBusy.events.length === 1 &&
      rReasBusy.events[0]!.t === "thinking",
    "codex agent_reasoning emits busy:true only when idle"
  );
  // task_complete when !emittedText & idle emits busy:true + text + busy:false + turn_done; when busy skips duplicate busy:true; when emittedText skips duplicate text!
  const rTcNoEmit = line(INITIAL_MIRROR_STATE, "codex", {
    type: "event_msg",
    payload: { type: "task_complete", last_agent_message: "  final msg  " },
  });
  const rTcBusyNoEmit = line({ ...INITIAL_MIRROR_STATE, busy: true }, "codex", {
    type: "event_msg",
    payload: { type: "task_complete", last_agent_message: "final2" },
  });
  assert(
    JSON.stringify(rTcNoEmit.events) ===
      JSON.stringify([{ t: "busy", busy: true }, { t: "text", delta: "final msg" }, { t: "busy", busy: false }, { t: "turn_done" }]) &&
      JSON.stringify(rTcBusyNoEmit.events) ===
        JSON.stringify([{ t: "text", delta: "final2" }, { t: "busy", busy: false }, { t: "turn_done" }]),
    "codex task_complete emits exact busy/text/turn_done sequence for idle vs busy"
  );
  const rTcAfterEmit = line({ ...INITIAL_MIRROR_STATE, busy: true, emittedText: true }, "codex", {
    type: "event_msg",
    payload: { type: "task_complete", last_agent_message: "dup" },
  });
  assert(
    !rTcAfterEmit.events.some((e) => e.t === "text") && rTcAfterEmit.events.some((e) => e.t === "turn_done"),
    "codex task_complete skips duplicate last_agent_message when emittedText is true"
  );
  // turn_aborted & error (with & without message)
  const rAbrt = line({ ...INITIAL_MIRROR_STATE, busy: true }, "codex", {
    type: "event_msg",
    payload: { type: "turn_aborted", message: "  stopped  " },
  });
  const rErrNoMsg = line({ ...INITIAL_MIRROR_STATE, busy: true }, "codex", { type: "event_msg", payload: { type: "error" } });
  assert(
    rAbrt.events.some((e) => e.t === "error" && e.text === "stopped") &&
      rAbrt.events.some((e) => e.t === "turn_done") &&
      !rErrNoMsg.events.some((e) => e.t === "error") &&
      rErrNoMsg.events.some((e) => e.t === "turn_done") &&
      line(INITIAL_MIRROR_STATE, "codex", {
        type: "unknown_top",
        payload: { type: "message", role: "assistant", content: [{ type: "text", text: "nope" }] },
      }).events.length === 0,
    "codex turn_aborted/error finish turn and unknown top type ignored"
  );
  // response_item: synthetic user filtered, real user mirrored (with middle whitespace filtered killing isSyntheticCodexUser!), assistant output_text + \n\n join, reasoning summary, tools & codexToolPath!
  for (const syn of ["# AGENTS.md instructions\n...", "foo <INSTRUCTIONS> bar", "<environment_context>\nx\n</environment_context>", "  "]) {
    assert(
      line(INITIAL_MIRROR_STATE, "codex", {
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: syn }] },
      }).events.length === 0,
      `codex synthetic user ignored: ${syn}`
    );
  }
  const rCxUser = line(INITIAL_MIRROR_STATE, "codex", {
    type: "response_item",
    payload: {
      type: "message",
      role: "user",
      content: [
        { type: "other", text: "skip-type" },
        { type: "input_text", text: 99 },
        { type: "input_text", text: "u1" },
        { type: "input_text", text: "   " },
        { type: "text", text: "u2" },
      ],
    },
  });
  assert(
    JSON.stringify(rCxUser.events) ===
      JSON.stringify([
        { t: "user", text: "u1\nu2" },
        { t: "busy", busy: true },
      ]),
    `codex real user events: ${JSON.stringify(rCxUser.events)}`
  );
  cx = rCxUser.state;
  const rCxAsstIdle = line(INITIAL_MIRROR_STATE, "codex", {
    type: "response_item",
    payload: {
      type: "message",
      role: "assistant",
      content: [
        { type: "output_text", text: "a0" },
        { type: "other", text: "skip" },
      ],
    },
  });
  const rCxAsst1 = line(cx, "codex", {
    type: "response_item",
    payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "a1" }] },
  });
  const rCxAsst2 = line(rCxAsst1.state, "codex", {
    type: "response_item",
    payload: { type: "message", role: "assistant", content: [{ type: "text", text: "a2" }] },
  });
  assert(
    JSON.stringify(rCxAsstIdle.events) ===
      JSON.stringify([
        { t: "busy", busy: true },
        { t: "text", delta: "a0" },
      ]) &&
      JSON.stringify(rCxAsst1.events) === JSON.stringify([{ t: "text", delta: "a1" }]) &&
      JSON.stringify(rCxAsst2.events) === JSON.stringify([{ t: "text", delta: "\n\na2" }]) &&
      line(cx, "codex", { type: "response_item", payload: { type: "message", role: "assistant", content: "not-array" } }).events.length ===
        0 &&
      line(cx, "codex", { type: "response_item", payload: { type: "message", role: "system", content: [{ type: "text", text: "nope" }] } })
        .events.length === 0,
    "codex assistant text emits busy only when idle, joins with \\n\\n, ignores non-user/assistant"
  );
  const rCxReas = line(INITIAL_MIRROR_STATE, "codex", {
    type: "response_item",
    payload: { type: "reasoning", summary: [{ text: "s1" }, { text: 123 }, { text: "  " }, { text: "s2" }] },
  });
  const rCxReasBusy = line(rCxReas.state, "codex", {
    type: "response_item",
    payload: { type: "reasoning", summary: [{ text: "s3" }] },
  });
  assert(
    JSON.stringify(rCxReas.events) ===
      JSON.stringify([
        { t: "busy", busy: true },
        { t: "thinking", delta: "s1\ns2" },
      ]) &&
      JSON.stringify(rCxReasBusy.events) === JSON.stringify([{ t: "thinking", delta: "s3" }]) &&
      line(INITIAL_MIRROR_STATE, "codex", { type: "response_item", payload: { type: "reasoning", summary: [{ text: " " }] } }).events
        .length === 0,
    "codex reasoning summary emits busy only when idle & joins with newline"
  );
  // Codex function_call / custom_tool_call + codexToolPath (valid JSON args, valid JSON with no path falling back to input!, bad JSON -> input cmd:, patch, plain first line, empty) + outputs!
  const cxCalls: Array<{ payload: Record<string, unknown>; wantName: string; wantPath: string | null }> = [
    {
      payload: { type: "function_call", call_id: "c1", name: "exec_command", arguments: JSON.stringify({ cmd: "ls -la" }) },
      wantName: "run_command",
      wantPath: "ls -la",
    },
    {
      payload: { type: "custom_tool_call", id: "c2", name: "apply_patch", arguments: "{}", input: 'cmd: "bun test"' },
      wantName: "edit",
      wantPath: "bun test",
    },
    {
      payload: {
        type: "custom_tool_call",
        call_id: "c3",
        name: "apply_patch",
        arguments: "{bad",
        input: "*** Begin Patch\n*** Update File: src/x.ts\n",
      },
      wantName: "edit",
      wantPath: "src/x.ts",
    },
    {
      payload: { type: "custom_tool_call", call_id: "c4", name: "shell", input: "first line\nsecond line" },
      wantName: "run_command",
      wantPath: "first line",
    },
    { payload: { type: "function_call", call_id: "c5" }, wantName: "tool", wantPath: null },
  ];
  let cxT = INITIAL_MIRROR_STATE;
  for (let i = 0; i < cxCalls.length; i++) {
    const tc = cxCalls[i]!;
    const r = line(cxT, "codex", { type: "response_item", payload: tc.payload });
    cxT = r.state;
    const ev = r.events.find((e) => e.t === "tool")!;
    assert(
      (i === 0 ? r.events[0]!.t === "busy" && r.events[0]!.busy === true : !r.events.some((e) => e.t === "busy")) &&
        ev.t === "tool" &&
        ev.name === tc.wantName &&
        ev.path === tc.wantPath &&
        ev.status === "running",
      `codex tool call mismatch: got=${JSON.stringify(r.events)} want=${JSON.stringify(tc)}`
    );
  }
  const rUnkResp = line(cxT, "codex", {
    type: "response_item",
    payload: { type: "unknown_resp", summary: [{ text: "nope" }], call_id: "c1" },
  });
  assert(
    rUnkResp.events.length === 0 && "c1" in rUnkResp.state.tools,
    "unknown response_item type with summary/call_id neither emits thinking nor closes tool"
  );
  const rOut1 = line(cxT, "codex", { type: "response_item", payload: { type: "function_call_output", call_id: "c1" } });
  const rOut2 = line(rOut1.state, "codex", { type: "response_item", payload: { type: "custom_tool_call_output", id: "c2" } });
  const rOutMiss = line(rOut2.state, "codex", { type: "response_item", payload: { type: "function_call_output", call_id: "nope" } });
  assert(
    rOut1.events[0]?.t === "tool" &&
      rOut1.events[0].status === "done" &&
      rOut2.events[0]?.t === "tool" &&
      rOut2.events[0].id === "c2" &&
      rOutMiss.events.length === 0,
    "codex tool outputs close tracked tools and ignore unknown ids"
  );

  // ================================================================ 6. TranscriptTailer
  await withTempDir("erga-tailer-", async (dir) => {
    await withIntervals(async (iv) => {
      // (a) Default pollMs (300) vs explicit pollMs (77); skips existing bytes, watcher ignores unrelated filename even with complete line, split UTF-8 stream decoding, truncation reset, stop() clears poller!
      const p1 = join(dir, "sess.jsonl");
      writeFileSync(p1, '{"old":1}\n');
      const seenDef: string[] = [];
      const vwDef = createVirtualWatcher();
      const tDef = new TranscriptTailer({ resolvePath: () => p1, onLine: (l) => seenDef.push(l), watch: vwDef.watch });
      tDef.start();
      assert(iv.delays().includes(300), "default pollMs is 300");
      tDef.stop();
      assert(iv.count() === 0, "stop() clears poller interval");

      const seen1: string[] = [];
      const vw = createVirtualWatcher();
      const t1 = new TranscriptTailer({ resolvePath: () => p1, onLine: (l) => seen1.push(l), pollMs: 77, watch: vw.watch });
      const count1 = () => seen1.length;
      t1.start();
      assert(iv.delays().includes(77), "explicit pollMs respected");
      t1.poke();
      assert(count1() === 0, "tailer skips existing bytes at start");
      appendFileSync(p1, '{"w":0}\n');
      vw.emit("change", "other.jsonl"); // unrelated file ignored EVEN with complete line on disk!
      assert(count1() === 0, "unrelated filename change does not trigger read");
      vw.emit("change", "sess.jsonl");
      assert(JSON.stringify(seen1) === JSON.stringify(['{"w":0}']), "matching filename triggers read");
      // Split multi-byte UTF-8 ("hé\n" = 0x68 0xc3 | 0xa9 0x0a) tests stream:true decoding + remainder!
      appendFileSync(p1, Buffer.from([0x68, 0xc3]));
      t1.poke();
      assert(count1() === 1, "incomplete UTF-8 line buffered");
      appendFileSync(p1, Buffer.from([0xa9, 0x0a, 0x20, 0x0a]));
      vw.emit("change", null); // null filename triggers tick!
      assert(JSON.stringify(seen1) === JSON.stringify(['{"w":0}', "hé"]), `UTF-8 split decoded cleanly: ${JSON.stringify(seen1)}`);
      // Truncation (size < offset) resets offset to 0 and reads new content!
      writeFileSync(p1, '{"t":3}\n');
      t1.poke();
      assert(seen1.at(-1) === '{"t":3}', "tailer resets offset on file truncation");
      // File deleted after start & resolvePath switches to a replacement file -> reads replacement from byte 0!
      const p3 = join(dir, "switched.jsonl");
      unlinkSync(p1);
      writeFileSync(p3, '{"sw":9}\n');
      let useSwitched = true;
      const tSw = new TranscriptTailer({
        resolvePath: () => (useSwitched ? p3 : p1),
        onLine: (l) => seen1.push(l),
        pollMs: 77,
        watch: vw.watch,
      });
      writeFileSync(p1, '{"orig":1}\n');
      useSwitched = false;
      tSw.start();
      unlinkSync(p1);
      useSwitched = true;
      tSw.poke();
      assert(seen1.at(-1) === '{"sw":9}', "deleted active file re-resolves and reads new path from byte 0");
      tSw.stop();
      t1.stop();
      assert(iv.count() === 0 && vw.entries[0]!.closed, "stop() clears timers and closes watcher");

      // (b) Late file creation: (1) non-existent dir at start skips watch() & reads from byte 0 via !this.initialized; (2) null->ready at start calls startWatch on discovery!
      const subDir = join(dir, "late");
      const p2 = join(subDir, "late.jsonl");
      const seen2: string[] = [];
      let watchCalls = 0;
      const getWatchCalls = () => watchCalls;
      const vwLate = createVirtualWatcher({ throwOnWatch: true });
      const countWatch = ((d: string, cb: (ev: string, f: string | null) => void) => {
        watchCalls++;
        return vwLate.watch(d, cb);
      }) as typeof vwLate.watch;
      const t2 = new TranscriptTailer({ resolvePath: () => p2, onLine: (l) => seen2.push(l), pollMs: 500, watch: countWatch });
      t2.start();
      t2.poke();
      assert(getWatchCalls() === 0 && seen2.length === 0, "non-existent dir skips watch() and missing file is no-op");
      mkdirSync(subDir, { recursive: true });
      writeFileSync(p2, '{"firstTurn":true}\n');
      t2.poke();
      assert(JSON.stringify(seen2) === JSON.stringify(['{"firstTurn":true}']), "late-created file read from byte 0");
      t2.stop();

      let ready2b = false;
      const seen2b: string[] = [];
      const t2b = new TranscriptTailer({
        resolvePath: () => (ready2b ? p2 : null),
        onLine: (l) => seen2b.push(l),
        pollMs: 500,
        watch: countWatch,
      });
      t2b.start();
      t2b.poke();
      ready2b = true;
      t2b.poke();
      assert(
        getWatchCalls() === 1 && JSON.stringify(seen2b) === JSON.stringify(['{"firstTurn":true}']),
        "null-then-ready tailer attaches watch and reads from byte 0"
      );
      t2b.stop();
    });
  });
}
