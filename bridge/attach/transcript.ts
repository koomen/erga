// Pure JSONL transcript mirror state machine (`mirrorStep`) for Claude Code,
// Antigravity, and Codex, plus an O(new-bytes) incremental file tailer
// (`TranscriptTailer`).
//
// Mirrors BOTH turns started from Erga's browser pane (deduplicating the user
// bubble that Erga already displayed) AND turns typed directly in the terminal
// (emitting `{ t: "user", text }` so the full conversation appears in the pane).
// A steer's echo is the moment the agent read it (`{ t: "read", id }`): the pane shows it as waiting until then.

import { closeSync, existsSync, openSync, readSync, statSync, watch, type FSWatcher } from "node:fs";
import { dirname } from "node:path";
import { extractToolPath, type DriverEvent } from "../drivers/stdio.ts";
import type { AttachedAgentKind } from "./detect.ts";

export interface TrackedTool {
  readonly name: string;
  readonly path: string | null;
}

/** A pane message sent into a running turn, until its echo. Only its full tagged text is its echo. */
export interface Steer {
  readonly id: string;
  readonly text: string;
}

export interface MirrorState {
  /** A turn seen on the attached Codex rollout, with the pane's tagged steers still awaiting an echo. */
  readonly codexTurn?: { readonly id: string; readonly steers: readonly Steer[] };
  /** The other agents' steers. One that came too late for its turn starts the next: the turn's end keeps it. */
  readonly steers: readonly Steer[];
  readonly finished: number;
  /** Normalized keys of prompts injected from Erga's browser pane, awaiting their transcript echo. */
  readonly pendingPanePrompts: readonly string[];
  /** True while a mirrored turn is running in the attached session. */
  readonly busy: boolean;
  /** Active tool calls keyed by id so tool_result records preserve the tool's name and path. */
  readonly tools: Readonly<Record<string, TrackedTool>>;
  /** True once assistant text has been emitted in the current turn (prevents Codex task_complete duplication). */
  readonly emittedText: boolean;
  /** True right after a Claude Code compact_boundary so its synthetic summary prompt isn't mirrored. */
  readonly afterCompact: boolean;
  /** Pending Antigravity tool call ids from the most recent PLANNER_RESPONSE awaiting GENERIC tool results. */
  readonly agyPendingTools: readonly string[];
  /** Last processed Antigravity step_index (prevents re-emitting on step updates). */
  readonly agyLastStep: number;
}

export const INITIAL_MIRROR_STATE: MirrorState = {
  steers: [],
  finished: 0,
  pendingPanePrompts: [],
  busy: false,
  tools: {},
  emittedText: false,
  afterCompact: false,
  agyPendingTools: [],
  agyLastStep: -1,
};

export type MirrorInput =
  | { readonly on: "codex_active"; readonly id: string | undefined }
  | { readonly on: "pane_prompt"; readonly deliveredText: string; readonly rawText: string }
  | { readonly on: "line"; readonly agent: AttachedAgentKind; readonly raw: string }
  | { readonly on: "explicit_reply"; readonly text: string }
  | { readonly on: "idle_check" };

export interface MirrorStepResult {
  readonly state: MirrorState;
  readonly events: readonly DriverEvent[];
}

const PANE_TAG = "[erga-pane]";

const CLAUDE_TOOL_NAMES: Readonly<Record<string, string>> = {
  Read: "read",
  Edit: "edit",
  MultiEdit: "edit",
  Write: "write",
  Bash: "run_command",
  Grep: "grep",
  Glob: "find_by_name",
  LS: "ls",
  WebFetch: "read_url_content",
  WebSearch: "search_web",
};

const CODEX_TOOL_NAMES: Readonly<Record<string, string>> = {
  exec: "run_command",
  exec_command: "run_command",
  shell: "run_command",
  shell_command: "run_command",
  apply_patch: "edit",
  read_file: "read_file",
  write_file: "write_file",
  list_dir: "list_dir",
  grep_files: "grep",
};

function normalizeToolName(agent: AttachedAgentKind, raw: string): string {
  if (agent == "claude-code") return CLAUDE_TOOL_NAMES[raw] ?? raw;
  if (agent == "codex") return CODEX_TOOL_NAMES[raw] ?? raw;
  return raw;
}

/** Normalizes prompt text for pane-echo matching (strips [erga-pane] prefix and collapses whitespace). */
function normPrompt(s: string): string {
  return s
    .replace(/^\s*\[erga-pane\]\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Checks if `userText` from the transcript is the echo of a queued pane-originated prompt. */
function consumePanePrompt(pending: readonly string[], userText: string): { matched: boolean; remaining: readonly string[] } {
  const n = normPrompt(userText);
  if (!n || !pending.length) return { matched: false, remaining: pending };
  const hasPaneTag = /^\s*\[erga-pane\]/i.test(userText);
  const idx = pending.findIndex((p) => {
    if (!p) return false;
    if (n == p) return true;
    // Match when the terminal CLI wrapped the prompt with extra framing (e.g. attachment note or <USER_REQUEST>),
    // without allowing short prompts like "ok" to falsely match unrelated terminal sentences.
    if (hasPaneTag && (n.startsWith(`${p} `) || p.startsWith(`${n} `))) return true;
    if (p.length >= 24 && n.includes(p)) return true;
    if (n.length >= 24 && p.includes(n)) return true;
    const head = p.slice(0, 100);
    return head.length >= 24 && n.includes(head);
  });
  if (idx < 0) return { matched: false, remaining: pending };
  return { matched: true, remaining: [...pending.slice(0, idx), ...pending.slice(idx + 1)] };
}

/** Unwraps Antigravity's <USER_REQUEST>...</USER_REQUEST> wrapper and drops trailing system/metadata tags. */
export function unwrapAntigravityUserText(raw: string): string {
  const req = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(raw);
  if (req) return req[1].trim();
  // Also unwrap agentapi send-message XML envelope if present.
  const body = raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
    .trim();
  return body;
}

/** Unwraps Antigravity's JSON-stringified tool arg values (e.g. `"\"/path/foo.ts\""` -> `"/path/foo.ts"`). */
function unwrapAgyArgs(args: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!args) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (typeof v == "string" && v.startsWith('"') && v.endsWith('"')) {
      try {
        out[k] = JSON.parse(v);
        continue;
      } catch {
        /* keep raw */
      }
    }
    out[k] = v;
  }
  return out;
}

/** Extracts a concise path/command from Codex custom_tool_call `input` or JSON `arguments`. */
function codexToolPath(name: string, payload: Record<string, unknown>): string | null {
  if (typeof payload.arguments == "string" && payload.arguments.trim()) {
    try {
      const parsed = JSON.parse(payload.arguments) as Record<string, unknown>;
      const found = extractToolPath(name, parsed);
      if (found) return found;
    } catch {
      /* fall through */
    }
  }
  if (typeof payload.input == "string" && payload.input.trim()) {
    const raw = payload.input.trim();
    const cmd = /\b(?:cmd|command|path|file_path)\s*:\s*["']([^"']{1,120})["']/.exec(raw);
    if (cmd) return cmd[1].trim();
    const patch = /^\*\*\* (?:Update|Add|Delete) File:\s*(.+)$/m.exec(raw);
    if (patch) return patch[1].trim().slice(0, 140);
    return raw.split("\n")[0].slice(0, 100);
  }
  return null;
}

/** True for synthetic Claude Code local-command / compaction meta messages that should not be mirrored as user chat. */
function isSyntheticClaudeUser(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  if (t.startsWith("This session is being continued from a previous conversation")) return true;
  if (/^<(?:local-command-caveat|command-name|local-command-stdout|system-reminder|task-notification)\b/i.test(t)) return true;
  return false;
}

/** True for Codex bootstrap instruction / environment-context user messages that should not be mirrored. */
function isSyntheticCodexUser(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  if (t.startsWith("# AGENTS.md instructions") || t.includes("<INSTRUCTIONS>")) return true;
  if (/^<environment_context>[\s\S]*<\/environment_context>$/.test(t)) return true;
  return false;
}

/** The agent read a steer, in its turn or as the start of the next. */
function handleSteerEcho(state: MirrorState, echo: Steer): MirrorStepResult {
  return {
    state: { ...state, steers: state.steers.filter((s) => s !== echo), busy: true, emittedText: false },
    events: [{ t: "read", id: echo.id }, ...(state.busy ? [] : [{ t: "busy", busy: true } as const])],
  };
}

function handleUserPrompt(state: MirrorState, text: string): MirrorStepResult {
  const cleaned = text.trim();
  if (!cleaned) return { state, events: [] };
  const echo = state.steers.find((s) => s.text === cleaned);
  if (echo) return handleSteerEcho(state, echo);
  const match = consumePanePrompt(state.pendingPanePrompts, cleaned);
  if (match.matched) {
    // Erga's pane already showed the user bubble when Pete clicked Send.
    const events: DriverEvent[] = state.busy ? [] : [{ t: "busy", busy: true }];
    return {
      state: { ...state, pendingPanePrompts: match.remaining, busy: true, emittedText: false },
      events,
    };
  }
  // If this prompt was prefixed with [erga-pane] by our bridge, strip the tag if it somehow missed the queue.
  const display = cleaned.startsWith(PANE_TAG) ? cleaned.slice(PANE_TAG.length).trim() : cleaned;
  if (!display) return { state, events: [] };
  const events: DriverEvent[] = [{ t: "user", text: display }];
  if (!state.busy) events.push({ t: "busy", busy: true });
  return {
    state: { ...state, busy: true, emittedText: false },
    events,
  };
}

function finishTurn(state: MirrorState, events: DriverEvent[]): MirrorStepResult {
  if (state.busy) {
    events.push({ t: "busy", busy: false }, { t: "turn_done" });
  }
  return {
    state: {
      ...state,
      // Count an end even when the tailer attached after a silent turn started.
      finished: state.finished + 1,
      busy: false,
      emittedText: false,
      tools: {},
      agyPendingTools: [],
      codexTurn: undefined,
    },
    events,
  };
}

function stepClaudeLine(state: MirrorState, obj: Record<string, unknown>): MirrorStepResult {
  const type = obj.type;
  if (type == "system") {
    const sub = obj.subtype;
    if (sub == "compact_boundary") return { state: { ...state, afterCompact: true }, events: [] };
    if (sub == "turn_duration") return finishTurn(state, []);
    return { state, events: [] };
  }

  // What Claude Code read in the middle of a turn, from the pane or typed in the terminal.
  if (type == "attachment") {
    const { type: kind, prompt, commandMode } = (obj.attachment ?? {}) as Record<string, unknown>;
    if (kind != "queued_command" || commandMode != "prompt" || typeof prompt != "string" || isSyntheticClaudeUser(prompt))
      return { state, events: [] };
    return handleUserPrompt(state, prompt);
  }

  if (type == "user") {
    if (obj.isMeta) return { state, events: [] };
    if (obj.isCompactSummary) return { state: { ...state, afterCompact: false }, events: [] };
    const msg = obj.message as { content?: unknown } | undefined;
    const content = msg?.content;

    if (typeof content == "string") {
      if (state.afterCompact || isSyntheticClaudeUser(content)) {
        return { state: { ...state, afterCompact: false }, events: [] };
      }
      return handleUserPrompt({ ...state, afterCompact: false }, content);
    }

    if (Array.isArray(content)) {
      const events: DriverEvent[] = [];
      let tools = state.tools;
      const userTexts: string[] = [];
      for (const block of content) {
        if (!block || typeof block != "object") continue;
        const b = block as Record<string, unknown>;
        if (b.type == "tool_result" && typeof b.tool_use_id == "string") {
          const tracked = tools[b.tool_use_id];
          if (tracked) {
            events.push({
              t: "tool",
              id: b.tool_use_id,
              name: tracked.name,
              path: tracked.path,
              status: b.is_error ? "error" : "done",
            });
            const next = { ...tools };
            delete next[b.tool_use_id];
            tools = next;
          }
        } else if (b.type == "text" && typeof b.text == "string" && !isSyntheticClaudeUser(b.text)) {
          userTexts.push(b.text);
        }
      }
      // Esc in the terminal: the turn is over.
      if (userTexts[0]?.startsWith("[Request interrupted by user")) return finishTurn(state, events);
      if (userTexts.length && !state.afterCompact) {
        const merged = handleUserPrompt({ ...state, tools, afterCompact: false }, userTexts.join("\n"));
        return { state: merged.state, events: [...events, ...merged.events] };
      }
      return { state: { ...state, tools, afterCompact: false }, events };
    }
    return { state: { ...state, afterCompact: false }, events: [] };
  }

  if (type == "assistant") {
    const msg = obj.message as { content?: unknown; stop_reason?: unknown } | undefined;
    const content = msg?.content;
    if (!Array.isArray(content)) return { state, events: [] };

    const events: DriverEvent[] = [];
    let busy = state.busy;
    let tools = state.tools;
    let emittedText = state.emittedText;
    let sawToolUse = false;

    const ensureBusy = () => {
      if (!busy) {
        busy = true;
        events.push({ t: "busy", busy: true });
      }
    };

    for (const block of content) {
      if (!block || typeof block != "object") continue;
      const b = block as Record<string, unknown>;
      if (b.type == "thinking" && typeof b.thinking == "string" && b.thinking.trim()) {
        ensureBusy();
        events.push({ t: "thinking", delta: b.thinking });
      } else if (b.type == "tool_use" && typeof b.id == "string" && typeof b.name == "string") {
        sawToolUse = true;
        ensureBusy();
        const name = normalizeToolName("claude-code", b.name);
        const input = b.input && typeof b.input == "object" ? (b.input as Record<string, unknown>) : undefined;
        const path = extractToolPath(name, input);
        tools = { ...tools, [b.id]: { name, path } };
        events.push({ t: "tool", id: b.id, name, path, status: "running" });
      } else if (b.type == "text" && typeof b.text == "string" && b.text.trim()) {
        ensureBusy();
        const prefix = emittedText ? "\n\n" : "";
        emittedText = true;
        events.push({ t: "text", delta: `${prefix}${b.text}` });
      }
    }

    const nextState: MirrorState = { ...state, busy, tools, emittedText, afterCompact: false };
    if (msg?.stop_reason == "end_turn" && !sawToolUse) {
      return finishTurn(nextState, events);
    }
    return { state: nextState, events };
  }

  return { state, events: [] };
}

function stepAntigravityLine(state: MirrorState, obj: Record<string, unknown>): MirrorStepResult {
  const stepIdx = typeof obj.step_index == "number" ? obj.step_index : -1;
  const status = typeof obj.status == "string" ? obj.status : "";
  if (stepIdx >= 0 && stepIdx <= state.agyLastStep) return { state, events: [] };
  if (status && status != "DONE" && status != "ERROR") return { state, events: [] };

  const type = obj.type;
  const source = obj.source;
  const agyLastStep = stepIdx >= 0 ? stepIdx : state.agyLastStep;

  if (type == "USER_INPUT" && typeof obj.content == "string") {
    // Mirror explicit user turns and agentapi-delivered user/message prompts (pane prompts dedup via pendingPanePrompts).
    const text = unwrapAntigravityUserText(obj.content);
    if (!text) return { state: { ...state, agyLastStep }, events: [] };
    return handleUserPrompt({ ...state, agyLastStep }, text);
  }

  // `agy agentapi send-message` without --as-user may log as SYSTEM_MESSAGE or AGENT_MESSAGE containing our prompt.
  if ((type == "SYSTEM_MESSAGE" || source == "AGENT") && typeof obj.content == "string") {
    const { content } = obj;
    const echo = state.steers.find((s) => content.includes(s.text));
    if (echo) return handleSteerEcho({ ...state, agyLastStep }, echo);
    const match = consumePanePrompt(state.pendingPanePrompts, content);
    if (match.matched) {
      const events: DriverEvent[] = state.busy ? [] : [{ t: "busy", busy: true }];
      return { state: { ...state, pendingPanePrompts: match.remaining, busy: true, emittedText: false, agyLastStep }, events };
    }
    return { state: { ...state, agyLastStep }, events: [] };
  }

  if (type == "GENERIC") {
    if (!state.agyPendingTools.length) return { state: { ...state, agyLastStep }, events: [] };
    const [toolId, ...restPending] = state.agyPendingTools;
    const tracked = state.tools[toolId];
    const events: DriverEvent[] = [];
    const tools = { ...state.tools };
    if (tracked) {
      delete tools[toolId];
      events.push({
        t: "tool",
        id: toolId,
        name: tracked.name,
        path: tracked.path,
        status: status == "ERROR" ? "error" : "done",
      });
    }
    return { state: { ...state, tools, agyPendingTools: restPending, agyLastStep }, events };
  }

  if (type == "PLANNER_RESPONSE") {
    const events: DriverEvent[] = [];
    let busy = state.busy;
    let tools = { ...state.tools };
    let emittedText = state.emittedText;

    // Close any leftover pending tools from a previous planner step.
    for (const oldId of state.agyPendingTools) {
      const tracked = tools[oldId];
      if (tracked) {
        delete tools[oldId];
        events.push({ t: "tool", id: oldId, name: tracked.name, path: tracked.path, status: "done" });
      }
    }

    const ensureBusy = () => {
      if (!busy) {
        busy = true;
        events.push({ t: "busy", busy: true });
      }
    };

    if (typeof obj.thinking == "string" && obj.thinking.trim()) {
      ensureBusy();
      events.push({ t: "thinking", delta: obj.thinking.trim() });
    }

    const rawCalls = Array.isArray(obj.tool_calls) ? (obj.tool_calls as Array<{ name?: string; args?: Record<string, unknown> }>) : [];
    const nextPending: string[] = [];
    rawCalls.forEach((tc, idx) => {
      ensureBusy();
      const name = normalizeToolName("antigravity", tc.name || "tool");
      const id = `agy-${agyLastStep}-${idx}`;
      const path = extractToolPath(name, unwrapAgyArgs(tc.args));
      tools[id] = { name, path };
      nextPending.push(id);
      events.push({ t: "tool", id, name, path, status: "running" });
    });

    if (typeof obj.content == "string" && obj.content.trim()) {
      ensureBusy();
      const prefix = emittedText ? "\n\n" : "";
      emittedText = true;
      events.push({ t: "text", delta: `${prefix}${obj.content.trim()}` });
    }

    const nextState: MirrorState = { ...state, busy, tools, emittedText, agyPendingTools: nextPending, agyLastStep };
    if (rawCalls.length == 0) {
      return finishTurn(nextState, events);
    }
    return { state: nextState, events };
  }

  return { state: { ...state, agyLastStep }, events: [] };
}

function codexStarted(state: MirrorState, id: unknown): MirrorStepResult {
  if (state.codexTurn && state.codexTurn.id === id) return { state, events: [] };
  const codexTurn = typeof id == "string" && id ? { id, steers: [] } : undefined;
  return {
    state: { ...state, busy: true, codexTurn },
    events: state.busy ? [] : [{ t: "busy", busy: true }],
  };
}

function stepCodexLine(state: MirrorState, obj: Record<string, unknown>): MirrorStepResult {
  const type = obj.type;
  const payload = obj.payload && typeof obj.payload == "object" ? (obj.payload as Record<string, unknown>) : null;
  if (!payload) return { state, events: [] };

  if (type == "event_msg") {
    const pt = payload.type;
    if (pt == "task_started") return codexStarted(state, payload.turn_id);
    if (pt == "agent_reasoning" && typeof payload.text == "string" && payload.text.trim()) {
      const events: DriverEvent[] = state.busy ? [] : [{ t: "busy", busy: true }];
      events.push({ t: "thinking", delta: payload.text.trim() });
      return { state: { ...state, busy: true }, events };
    }
    if (pt == "task_complete") {
      const events: DriverEvent[] = [];
      if (!state.emittedText && typeof payload.last_agent_message == "string" && payload.last_agent_message.trim()) {
        if (!state.busy) events.push({ t: "busy", busy: true });
        events.push({ t: "text", delta: payload.last_agent_message.trim() });
        return finishTurn({ ...state, busy: true, emittedText: true }, events);
      }
      return finishTurn(state, events);
    }
    if (pt == "turn_aborted" || pt == "error") {
      const events: DriverEvent[] = [];
      const msg = typeof payload.message == "string" ? payload.message.trim() : "";
      if (msg) events.push({ t: "error", text: msg });
      return finishTurn(state, events);
    }
    return { state, events: [] };
  }

  if (type == "response_item") {
    const pt = payload.type;
    if (pt == "message") {
      const role = payload.role;
      const content = Array.isArray(payload.content) ? (payload.content as Array<Record<string, unknown>>) : [];
      if (role == "user") {
        const texts = content
          .filter((b) => (b.type == "input_text" || b.type == "text") && typeof b.text == "string")
          .map((b) => String(b.text))
          .filter((t) => !isSyntheticCodexUser(t));
        if (!texts.length) return { state, events: [] };
        const text = texts.join("\n");
        const turn = state.codexTurn;
        const echo = turn?.steers.find((s) => s.text == text);
        if (turn && echo) {
          // Only the full tagged pane text matches. An identical untagged terminal message still belongs in the log.
          const steers = turn.steers.filter((s) => s !== echo);
          return { state: { ...state, emittedText: false, codexTurn: { ...turn, steers } }, events: [{ t: "read", id: echo.id }] };
        }
        return handleUserPrompt(state, text);
      }
      if (role == "assistant") {
        const texts = content
          .filter((b) => (b.type == "output_text" || b.type == "text") && typeof b.text == "string")
          .map((b) => String(b.text).trim())
          .filter(Boolean);
        if (!texts.length) return { state, events: [] };
        const events: DriverEvent[] = state.busy ? [] : [{ t: "busy", busy: true }];
        const prefix = state.emittedText ? "\n\n" : "";
        events.push({ t: "text", delta: `${prefix}${texts.join("\n\n")}` });
        return { state: { ...state, busy: true, emittedText: true }, events };
      }
      return { state, events: [] };
    }

    if (pt == "reasoning" && Array.isArray(payload.summary)) {
      const texts = (payload.summary as Array<Record<string, unknown>>)
        .map((s) => (typeof s.text == "string" ? s.text.trim() : ""))
        .filter(Boolean);
      if (!texts.length) return { state, events: [] };
      const events: DriverEvent[] = state.busy ? [] : [{ t: "busy", busy: true }];
      events.push({ t: "thinking", delta: texts.join("\n") });
      return { state: { ...state, busy: true }, events };
    }

    if (pt == "function_call" || pt == "custom_tool_call") {
      const id = String(payload.call_id || payload.id || `codex-${Date.now()}`);
      const rawName = typeof payload.name == "string" ? payload.name : "tool";
      const name = normalizeToolName("codex", rawName);
      const path = codexToolPath(name, payload);
      const events: DriverEvent[] = state.busy ? [] : [{ t: "busy", busy: true }];
      events.push({ t: "tool", id, name, path, status: "running" });
      return {
        state: { ...state, busy: true, tools: { ...state.tools, [id]: { name, path } } },
        events,
      };
    }

    if (pt == "function_call_output" || pt == "custom_tool_call_output") {
      const id = String(payload.call_id || payload.id || "");
      const tracked = state.tools[id];
      if (!tracked) return { state, events: [] };
      const tools = { ...state.tools };
      delete tools[id];
      return {
        state: { ...state, tools },
        events: [{ t: "tool", id, name: tracked.name, path: tracked.path, status: "done" }],
      };
    }
  }

  return { state, events: [] };
}

/** Pure state transition for the attached-session JSONL transcript mirror. */
export function mirrorStep(state: MirrorState, input: MirrorInput): MirrorStepResult {
  if (input.on == "codex_active") {
    // A live start or end always wins over the snapshot taken at attachment.
    return state.codexTurn || state.finished ? { state, events: [] } : codexStarted(state, input.id);
  }
  if (input.on == "pane_prompt") {
    const key = normPrompt(input.rawText) || normPrompt(input.deliveredText);
    const pendingPanePrompts = key ? [...state.pendingPanePrompts, key].slice(-16) : state.pendingPanePrompts;
    return {
      state: { ...state, pendingPanePrompts, busy: true, emittedText: false },
      events: state.busy ? [] : [{ t: "busy", busy: true }],
    };
  }

  if (input.on == "explicit_reply") {
    const text = input.text.trim();
    if (!text) return finishTurn(state, []);
    const events: DriverEvent[] = [];
    if (!state.busy) events.push({ t: "busy", busy: true });
    events.push({ t: "text", delta: text });
    return finishTurn({ ...state, busy: true, emittedText: true }, events);
  }

  if (input.on == "idle_check") {
    return finishTurn(state, []);
  }

  const trimmed = input.raw.trim();
  if (!trimmed) return { state, events: [] };
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return { state, events: [] };
  }
  if (!obj || typeof obj != "object") return { state, events: [] };

  if (input.agent == "claude-code") return stepClaudeLine(state, obj);
  if (input.agent == "antigravity") return stepAntigravityLine(state, obj);
  return stepCodexLine(state, obj);
}

// ---------------------------------------------------------------- thin IO: O(new-bytes) JSONL tailer

export interface TailerOptions {
  /** Resolves the transcript path (re-called while waiting for a newly created rollout/session file). */
  resolvePath: () => string | null;
  onLine: (line: string) => void;
  /** Poll interval in ms (default 300). */
  pollMs?: number;
  /** Optional fs.watch override for deterministic testing. */
  watch?: typeof watch;
}

/**
 * Tails a live JSONL transcript incrementally from its current end (never replaying
 * old history, and reading only newly appended bytes so multi-megabyte transcripts
 * cost sub-millisecond per tick).
 */
export class TranscriptTailer {
  private path: string | null = null;
  private offset = 0;
  private initialized = false;
  private remainder = "";
  private decoder = new TextDecoder();
  private watcher: FSWatcher | null = null;
  private poller: ReturnType<typeof setInterval> | null = null;
  private stopped = false;

  constructor(private readonly opts: TailerOptions) {}

  start(): void {
    this.attachPath(true);
    this.poller = setInterval(() => this.tick(), this.opts.pollMs ?? 300);
  }

  /** Forces an immediate incremental read (useful in tests or after a send). */
  poke(): void {
    this.tick();
  }

  stop(): void {
    this.stopped = true;
    this.watcher?.close();
    this.watcher = null;
    if (this.poller) clearInterval(this.poller);
    this.poller = null;
  }

  private attachPath(skipExisting: boolean): void {
    const resolved = this.opts.resolvePath();
    if (!resolved) return;
    this.path = resolved;
    if (existsSync(resolved)) {
      if (skipExisting) {
        try {
          this.offset = statSync(resolved).size;
        } catch {
          this.offset = 0;
        }
      }
      this.initialized = true;
    }
    this.startWatch(resolved);
  }

  private startWatch(filePath: string): void {
    this.watcher?.close();
    this.watcher = null;
    const dir = dirname(filePath);
    if (!existsSync(dir)) return;
    try {
      this.watcher = (this.opts.watch ?? watch)(dir, (_ev, name) => {
        if (!name || filePath.endsWith(String(name))) this.tick();
      });
    } catch {
      /* fallback poller handles it */
    }
  }

  private tick(): void {
    if (this.stopped) return;
    if (!this.path || !existsSync(this.path)) {
      // File did not exist at start; once it appears, read from byte 0 so the first turn isn't skipped.
      const found = this.opts.resolvePath();
      if (found && existsSync(found)) {
        this.path = found;
        this.offset = 0;
        this.remainder = "";
        this.decoder = new TextDecoder();
        this.initialized = true;
        this.startWatch(found);
      } else {
        return;
      }
    }
    if (!this.initialized) {
      this.offset = 0;
      this.initialized = true;
    }

    let size: number;
    try {
      size = statSync(this.path).size;
    } catch {
      return;
    }
    if (size < this.offset) {
      this.offset = 0;
      this.remainder = "";
      this.decoder = new TextDecoder();
    }
    if (size == this.offset) return;

    const toRead = size - this.offset;
    const buf = Buffer.allocUnsafe(toRead);
    let fd: number | null = null;
    try {
      fd = openSync(this.path, "r");
      const n = readSync(fd, buf, 0, toRead, this.offset);
      this.offset += n;
      const chunk = this.remainder + this.decoder.decode(buf.subarray(0, n), { stream: true });
      const lines = chunk.split("\n");
      this.remainder = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim()) this.opts.onLine(line);
      }
    } catch {
      /* retry on next tick */
    } finally {
      if (fd != null) {
        try {
          closeSync(fd);
        } catch {
          /* ignore */
        }
      }
    }
  }
}
