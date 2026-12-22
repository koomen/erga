// Protocol boundary and pure state machine for embedding an outside agent service in Erga's sidebar pane.
//
// Design:
// - `AgentServiceAdapter` is the small IO boundary (identify, listRuns, loadThread, startRun, streamRun, sendReply,
//   cancelRun). Runs execute on the remote service so closing the browser tab never cancels an active run.
// - `AgentServiceEvent` is intentionally close to the AG-UI event model (`RUN_STARTED`, `TEXT_MESSAGE_*`,
//   `REASONING_MESSAGE_CONTENT`, `TOOL_CALL_*`, `RUN_ERROR`, `RUN_FINISHED`, plus `APPROVAL_REQUEST`), so an AG-UI
//   adapter can plug in later without touching the sidebar pane or `serviceRunStep`.
// - Quartermaster's web API is the first adapter (`client/agent/quartermaster.ts`), using the pure translators below.
// - Zero DOM, zero network, zero Effect: fully unit-testable in isolation.

import type { LogEvent, LogItem } from "../../contracts/http/agent-log";
import type { AgentServiceKind } from "../../shared/agent-service";

/** Summary of a past conversation/run on the external agent service. */
export interface AgentServiceThreadSummary {
  readonly id: string;
  readonly threadRef: string;
  readonly title?: string;
  readonly updatedAt?: number;
}

/** A pending human-in-the-loop approval requested by the service. */
export interface AgentServiceApproval {
  readonly requestId: string;
  readonly command?: string;
  readonly summary?: string;
  readonly reason?: string;
}

/**
 * Result of checking who the browser is signed in as at the external service. `unreachable`: the service gave no
 * answer at all (it is down, or the network is), so asking again may work: the pane offers Try again. `other`: the
 * service knows the browser as this account, which is not the Erga person's (service-connect.ts, asPerson).
 */
export type AgentServiceIdentity =
  | { readonly ok: true; readonly user: string; readonly displayName?: string }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly signInUrl?: string;
      readonly unreachable?: true;
      readonly other?: string;
    };

/**
 * A connection that a run needs and only the person can make, on a page of the service (its connect address): an
 * account at another product, or the service's own access to this Erga. The pane shows it as a card.
 */
export interface AgentServiceConnection {
  readonly url: string;
  /** What gets connected, as the card names it ("Google"). */
  readonly what: string;
}

/** Loaded state of one thread: transcript items, any active run still executing, pending approvals and connections. */
export interface AgentServiceThreadState {
  readonly items: LogItem[];
  readonly activeRunId: string | null;
  readonly pendingApprovals: AgentServiceApproval[];
  /** The connections that the thread's last answer asked for; none while a run is active. */
  readonly connections: readonly AgentServiceConnection[];
}

/** Inputs to start a run (or send a follow-up/steering message) on a thread. */
export interface AgentServiceStartInput {
  readonly threadRef: string;
  readonly text: string;
  readonly page: string | null;
  readonly origin: string;
  readonly connect: string;
  readonly idempotencyKey: string;
}

/** Result of starting a run or answering a pending approval: either an async runId to stream, or terminal events. */
export type AgentServiceStartResult =
  | { readonly ok: true; readonly runId: string }
  | { readonly ok: true; readonly events: AgentServiceEvent[] }
  | { readonly ok: false; readonly reason: string; readonly unauthorized?: boolean; readonly unconfirmed?: true };

/** Normalized AG-UI-aligned event stream emitted by any AgentServiceAdapter. */
export type AgentServiceEvent =
  | { readonly type: "RUN_STARTED"; readonly runId: string }
  | { readonly type: "TEXT_MESSAGE_START"; readonly messageId: string }
  | { readonly type: "TEXT_MESSAGE_CONTENT"; readonly messageId?: string; readonly delta: string; readonly offset?: number }
  | { readonly type: "TEXT_MESSAGE_END"; readonly messageId: string }
  | { readonly type: "REASONING_MESSAGE_CONTENT"; readonly delta: string }
  | {
      readonly type: "TOOL_CALL_START";
      readonly toolCallId: string;
      readonly toolCallName: string;
      readonly args?: Record<string, unknown>;
    }
  | { readonly type: "TOOL_CALL_ARGS"; readonly toolCallId: string; readonly delta: string }
  | { readonly type: "TOOL_CALL_END"; readonly toolCallId: string }
  | { readonly type: "TOOL_CALL_RESULT"; readonly toolCallId: string; readonly content: string; readonly isError?: boolean }
  | { readonly type: "APPROVAL_REQUEST"; readonly approval: AgentServiceApproval }
  | { readonly type: "CONNECT_REQUEST"; readonly connection: AgentServiceConnection }
  | { readonly type: "RUN_ERROR"; readonly message: string; readonly code?: string }
  | { readonly type: "RUN_FINISHED"; readonly runId: string };

/** Handle to an active event stream; closing detaches the tab without cancelling the remote run. */
export interface AgentServiceStream {
  close(): void;
}

/** Adapter contract implemented by each external agent service protocol (Quartermaster first, AG-UI next). */
export interface AgentServiceAdapter {
  readonly kind: AgentServiceKind;
  readonly baseUrl: string;
  readonly name: string;

  /** Identifies the signed-in browser user at the service, or returns a reason and optional sign-in URL. */
  identify(): Promise<AgentServiceIdentity>;
  /** Lists past conversations/runs for the signed-in user, newest first. */
  listRuns(limit?: number): Promise<AgentServiceThreadSummary[]>;
  /** Loads transcript history, any currently active runId, and pending approvals for `threadRef`. */
  loadThread(threadRef: string): Promise<AgentServiceThreadState>;
  /** Starts a new run (or sends a follow-up message) on `input.threadRef`. */
  startRun(input: AgentServiceStartInput): Promise<AgentServiceStartResult>;
  /** Subscribes to live AG-UI-aligned events for `runId`. */
  streamRun(runId: string, onEvent: (ev: AgentServiceEvent) => void, onLost: (reason?: string) => void): AgentServiceStream;
  /** Sends a reply to a pending approval/interrupt request. */
  sendReply(requestId: string, approved: boolean, idempotencyKey: string): Promise<AgentServiceStartResult>;
  /** Cancels an in-flight run on the service. */
  cancelRun(runId: string): Promise<void>;
}

// ---------------------------------------------------------------- pure run state machine

/** A tool call as the panel shows it: what it does, the file it works on, optional one-line detail, and streamed args. */
export interface ServiceToolCall {
  readonly rawName: string;
  readonly name: string;
  readonly path: string | null;
  readonly detail?: string;
  readonly argsBuf: string;
}

/** Explicit state of one active run as the panel follows its AG-UI-aligned event stream. */
export interface ServiceRunState {
  readonly status: "idle" | "running" | "done";
  readonly textLen: number;
  readonly tools: Record<string, ServiceToolCall>;
}

export const newServiceRun = (): ServiceRunState => ({ status: "idle", textLen: 0, tools: {} });

const str = (v: unknown) => (typeof v == "string" ? v : "");

const obj = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v == "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

/** A tool call's one-line detail from its arguments (path, document, command, query, url, title), truncated. */
function detailOf(args: Record<string, unknown> | undefined): string | undefined {
  if (!args) return undefined;
  for (const k of ["path", "document", "doc", "command", "query", "url", "title"]) {
    const v = args[k];
    if (typeof v == "string" && v.trim()) return v.trim().slice(0, 120);
  }
  return undefined;
}

/** Strips an MCP server namespace prefix (e.g. `erga__edit` -> `edit`). */
const toolName = (name: string) => name.replace(/^.*__/, "");

/**
 * Extracts what a tool call does from its tool name and arguments:
 * - MCP tools may wrap arguments under `args`;
 * - catalog connectors (`operation: "search" | "describe" | "invoke"`) unwrap `arguments`;
 * - Erga multi-op tools promote `op` as the display verb and `path` as the target file (for retry collapsing).
 */
export function serviceCallOf(tool: string, body: Record<string, unknown> | undefined): Omit<ServiceToolCall, "rawName" | "argsBuf"> {
  const args = obj(body?.args) ?? body;
  const op = str(args?.operation);
  if (op == "search") return { name: "search", path: null, detail: str(args?.query) || undefined };
  if (op == "describe") return { name: "describe", path: null, detail: str(args?.tool) || undefined };
  const inner = op == "invoke" ? obj(args?.arguments) : args;
  const path = str(inner?.path) || null;
  return {
    name: str(inner?.op) || (op == "invoke" && str(args?.tool)) || toolName(tool),
    path,
    detail: path ? str(inner?.document) || undefined : detailOf(inner),
  };
}

/** Text of `s` strictly past `have` characters when `s` starts at `from` (deduplicates replayed SSE offsets). */
function past(have: number, from: number, s: string): string {
  const end = from + s.length;
  return end <= have ? "" : s.slice(Math.max(0, have - from));
}

/** Turns a pending approval into a LogEvent asking the user to Approve or Deny. */
export const approvalAskEvent = (a: AgentServiceApproval): LogEvent => ({
  t: "tool",
  id: a.requestId,
  name: "approval",
  path: null,
  status: "asking",
  detail: a.summary || a.command || a.reason || "The agent asks to go on",
});

/** Pure state machine: reduces one AG-UI-aligned AgentServiceEvent into the next run state and panel LogEvents. */
export function serviceRunStep(run: ServiceRunState, ev: AgentServiceEvent): { run: ServiceRunState; out: LogEvent[] } {
  if (run.status == "done") return { run, out: [] };
  switch (ev.type) {
    case "RUN_STARTED":
      return { run: { ...run, status: "running" }, out: [{ t: "busy", busy: true }] };
    case "TEXT_MESSAGE_START":
    case "TEXT_MESSAGE_END":
      return { run: run.status == "idle" ? { ...run, status: "running" } : run, out: [] };
    case "TEXT_MESSAGE_CONTENT": {
      const delta = ev.offset === undefined ? ev.delta : past(run.textLen, ev.offset, ev.delta);
      if (!delta) return { run, out: [] };
      return {
        run: { ...run, status: "running", textLen: run.textLen + delta.length },
        out: [{ t: "text", delta }],
      };
    }
    case "REASONING_MESSAGE_CONTENT":
      return ev.delta ? { run: { ...run, status: "running" }, out: [{ t: "thinking", delta: ev.delta }] } : { run, out: [] };
    case "TOOL_CALL_START": {
      const call = serviceCallOf(ev.toolCallName, ev.args);
      const entry: ServiceToolCall = { rawName: ev.toolCallName, ...call, argsBuf: "" };
      return {
        run: { ...run, status: "running", tools: { ...run.tools, [ev.toolCallId]: entry } },
        out: [{ t: "tool", id: ev.toolCallId, name: call.name, path: call.path, status: "running", detail: call.detail }],
      };
    }
    case "TOOL_CALL_ARGS": {
      const prev = run.tools[ev.toolCallId];
      if (!prev) return { run, out: [] };
      const next: ServiceToolCall = { ...prev, argsBuf: prev.argsBuf + ev.delta };
      return { run: { ...run, tools: { ...run.tools, [ev.toolCallId]: next } }, out: [] };
    }
    case "TOOL_CALL_END": {
      const prev = run.tools[ev.toolCallId];
      if (!prev || !prev.argsBuf) return { run, out: [] };
      try {
        const parsed = obj(JSON.parse(prev.argsBuf));
        if (!parsed) return { run, out: [] };
        const call = serviceCallOf(prev.rawName, parsed);
        const next: ServiceToolCall = { ...prev, ...call };
        return {
          run: { ...run, tools: { ...run.tools, [ev.toolCallId]: next } },
          out: [{ t: "tool", id: ev.toolCallId, name: call.name, path: call.path, status: "running", detail: call.detail }],
        };
      } catch {
        return { run, out: [] };
      }
    }
    case "TOOL_CALL_RESULT": {
      const call = run.tools[ev.toolCallId] ?? { name: "tool", path: null, detail: undefined };
      return {
        run: { ...run, status: "running" },
        out: [
          {
            t: "tool",
            id: ev.toolCallId,
            name: call.name,
            path: call.path,
            status: ev.isError ? "error" : "done",
            detail: ev.isError ? ev.content.slice(0, 200) : call.detail,
          },
        ],
      };
    }
    case "APPROVAL_REQUEST":
      return { run: { ...run, status: "running" }, out: [approvalAskEvent(ev.approval)] };
    // (The panel shows a connection's card itself: it keeps the address for the card's button.)
    case "CONNECT_REQUEST":
      return { run, out: [] };
    case "RUN_ERROR":
      return {
        run: { ...run, status: "done" },
        out: [
          { t: "error", text: ev.message || "The agent stopped" },
          { t: "busy", busy: false },
        ],
      };
    case "RUN_FINISHED":
      return { run: { ...run, status: "done" }, out: [{ t: "busy", busy: false }] };
  }
}

/** Tell the service which page is open and which connector works as the person. */
export function serviceBriefing(origin: string, page: string | null, connector?: string) {
  return {
    name: "Erga agent panel",
    ...(page ? { state: page.slice(0, 20_000) } : {}),
    instructions: [
      `You are the agent panel of Erga, a collaborative document editor, at ${origin}. The person reads and edits documents there, and talks to you beside them.`,
      `"This" and "here" mean the page in the state above. Your edits appear live in the person's editor under their name.`,
      connector
        ? `For Erga documents use only MCP server "${connector}". Search for that server ID with tool_search. If it offers sign_in, call that first. Show any Connect link it returns and wait for the person to connect. Keep using the same server for every mcp_call.`
        : `Read and change documents only with the Erga tools at ${origin}/mcp. If they are missing, ask an administrator to add that MCP connector.`,
    ].join("\n"),
  };
}

// ---------------------------------------------------------------- Quartermaster wire translators (pure)

/** What Quartermaster's /api/turn, /api/approvals/:id, and final run snapshot return. */
export interface QmTurn {
  status: string;
  runId?: string;
  reply?: string;
  reason?: string;
  stopped?: boolean;
  pendingApprovals?: AgentServiceApproval[];
}

export interface QmSnapshot {
  status: string;
  result: QmTurn | null;
  partial?: string;
}

/** Wire events emitted by Quartermaster's GET /api/runs/:id/events SSE stream. */
export type QmEvent =
  | { type: "RUN_STARTED"; runId: string }
  | { type: "CUSTOM"; name: "delta"; value: { offset: number; delta: string } }
  | { type: "CUSTOM"; name: "run"; value: QmSnapshot }
  | { type: "TOOL_CALL_START"; toolCallId: string; toolCallName: string; args?: Record<string, unknown> }
  | { type: "TOOL_CALL_RESULT"; toolCallId: string; content: string; isError?: boolean }
  | { type: "RUN_FINISHED"; runId: string };

/** One item of a Quartermaster session transcript (GET /api/sessions/:id). */
export interface QmItem {
  seq: number;
  kind: string;
  text?: string | null;
  tool?: string | null;
  callId?: string | null;
  isError?: boolean | null;
  hidden?: boolean | null;
  variant?: string | null;
  body?: Record<string, unknown>;
}

/** Translates a terminal Quartermaster turn payload into normalized AG-UI-aligned AgentServiceEvents. */
export function qmTurnToServiceEvents(t: QmTurn, runId = ""): AgentServiceEvent[] {
  const out: AgentServiceEvent[] = [];
  if (t.reply) out.push({ type: "TEXT_MESSAGE_CONTENT", delta: t.reply, offset: 0 });
  for (const a of t.pendingApprovals ?? []) out.push({ type: "APPROVAL_REQUEST", approval: a });
  if (t.status == "failed" || t.status == "error") out.push({ type: "RUN_ERROR", message: t.reason || "The agent stopped" });
  else out.push({ type: "RUN_FINISHED", runId });
  return out;
}

/** Translates one Quartermaster SSE event into zero or more normalized AgentServiceEvents. */
export function qmEventToServiceEvents(ev: QmEvent, runId = ""): AgentServiceEvent[] {
  switch (ev.type) {
    case "RUN_STARTED":
      return [{ type: "RUN_STARTED", runId: ev.runId }];
    case "CUSTOM": {
      if (ev.name == "delta") return [{ type: "TEXT_MESSAGE_CONTENT", delta: ev.value.delta, offset: ev.value.offset }];
      const snap = ev.value;
      if (snap.result || snap.status == "done" || snap.status == "failed")
        return qmTurnToServiceEvents(snap.result ?? { status: snap.status }, runId);
      return snap.partial ? [{ type: "TEXT_MESSAGE_CONTENT", delta: snap.partial, offset: 0 }] : [];
    }
    case "TOOL_CALL_START":
      return [{ type: "TOOL_CALL_START", toolCallId: ev.toolCallId, toolCallName: ev.toolCallName, args: ev.args }];
    case "TOOL_CALL_RESULT":
      return [{ type: "TOOL_CALL_RESULT", toolCallId: ev.toolCallId, content: ev.content, isError: ev.isError }];
    case "RUN_FINISHED":
      return [{ type: "RUN_FINISHED", runId: ev.runId }];
  }
}

/** The Keychain row for one connector, with or without a final slash. */
export const qmKeychain = (url: URL) => /^\/keychain\/([^/]+)\/?$/.exec(url.pathname)?.[1];

/**
 * The connect addresses in `text`, known by their shape: a page of the service at `base` that connects an account
 * (`/connect/redeem/<link>?p=<provider>`), or the person's sign-in to one of the service's connectors
 * (`/keychain/<connector>`, which Quartermaster writes as a Markdown link, "Connect <Name>"). One per address.
 * (Quartermaster has no event for "this run needs a connection": it writes the address in a tool's result, and its
 * model repeats it in the answer.)
 */
export function qmConnections(base: string, text: string): AgentServiceConnection[] {
  const found = new Map<string, AgentServiceConnection>();
  const named = new Map<string, string>();
  for (const m of text.matchAll(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g)) named.set(m[2], m[1].replace(/^Connect\s+/i, "").trim());
  const title = (w: string) => w.replace(/[-_]+/g, " ").replace(/^./, (c) => c.toUpperCase());
  for (const m of text.matchAll(/https?:\/\/[^\s)"'<>\\]+/g)) {
    const url = m[0].replace(/[.,;:!?]+$/, "");
    if (found.has(url) || !URL.canParse(url)) continue;
    const at = new URL(url);
    if (at.origin != base || at.username || at.password) continue;
    const [, kind, a, b] = at.pathname.split("/");
    const key = qmKeychain(at);
    const what =
      kind == "connect" && a == "redeem" && b ? title(at.searchParams.get("p") || "an account") : key ? named.get(url) || title(key) : "";
    if (what) found.set(url, { url, what });
  }
  return [...found.values()];
}

/**
 * Follows one run's events, and gives them back with a CONNECT_REQUEST, before the run's end, for each connect
 * address that its tools' results or its answer named. A run that failed asks for none.
 */
export function qmConnectionFinder(base: string): (events: readonly AgentServiceEvent[]) => AgentServiceEvent[] {
  let results = "";
  let text = "";
  return (events) =>
    events.flatMap((ev): AgentServiceEvent[] => {
      if (ev.type == "TOOL_CALL_RESULT") results += `\n${ev.content}`;
      else if (ev.type == "TEXT_MESSAGE_CONTENT") text = ev.offset === undefined ? text + ev.delta : text.slice(0, ev.offset) + ev.delta;
      else if (ev.type == "RUN_FINISHED")
        return [...qmConnections(base, `${text}\n${results}`).map((connection) => ({ type: "CONNECT_REQUEST" as const, connection })), ev];
      return [ev];
    });
}

/**
 * The connections that a thread's history ends on: those of its last answer and of the tool results before it, back
 * to the message before. An answer after them (the run that went on once the person connected) ends them.
 */
export function qmHistoryConnections(base: string, all: readonly QmItem[]): AgentServiceConnection[] {
  const shown = [...all].sort((a, b) => b.seq - a.seq).filter((it) => it.hidden !== true && it.body?.hidden !== true);
  const says = (it: QmItem) =>
    (it.kind == "AgentMessage" || it.kind == "UserMessage" || it.kind == "SteeringMessage") && !!str(it.text).trim();
  // Newest first: the last thing said, and what the tools gave before it, back to the message before.
  const last = shown.findIndex(says);
  if (last < 0 || shown[last].kind != "AgentMessage") return [];
  const before = shown.findIndex((it, i) => i > last && says(it));
  const text = shown
    .slice(last, before < 0 ? undefined : before)
    .flatMap((it) => (it.kind == "AgentMessage" || it.kind == "ToolResult" ? [str(it.text)] : []))
    .join("\n");
  return qmConnections(base, text);
}

/** Translates Quartermaster session history items (plus any pending approvals) into Erga LogItems. */
export function qmHistoryToLogItems(all: readonly QmItem[], pendingApprovals: readonly AgentServiceApproval[] = []): LogItem[] {
  const items: LogItem[] = [];
  const tools = new Map<string, Extract<LogItem, { kind: "tool" }>>();
  for (const it of [...all].sort((a, b) => a.seq - b.seq)) {
    const body = it.body ?? {};
    if (it.hidden === true || body.hidden === true) continue;
    switch (it.kind) {
      case "UserMessage":
      case "SteeringMessage": {
        if (body.overheard === true) break;
        const text = str(body.display) || str(it.text);
        if (text.trim()) items.push({ kind: "user", text, id: `history:${it.seq}` });
        break;
      }
      case "AgentMessage": {
        const text = str(it.text);
        const last = items[items.length - 1];
        if (it.variant == "files_delivered" || body.retracted || !text.trim() || text.trim() == "(stopped)") break;
        if (last?.kind == "assistant" && last.text.trim() == text.trim()) break;
        items.push({ kind: "assistant", text });
        break;
      }
      case "Reasoning":
        if (str(it.text).trim()) items.push({ kind: "thinking", text: str(it.text) });
        break;
      case "ToolCall": {
        const id = str(it.callId);
        if (!id || tools.has(id)) break;
        const call = serviceCallOf(str(it.tool) || "tool", body);
        const item = { kind: "tool" as const, id, name: call.name, path: call.path, status: "running" as const, detail: call.detail };
        tools.set(id, item);
        items.push(item);
        break;
      }
      case "ToolResult": {
        const item = tools.get(str(it.callId));
        if (item) Object.assign(item, { status: it.isError === true ? "error" : "done" });
        break;
      }
      case "Error":
        items.push({ kind: "error", text: str(it.text) || "The agent stopped" });
        break;
    }
  }
  for (const a of pendingApprovals) {
    if (!a.requestId || tools.has(a.requestId)) continue;
    items.push({
      kind: "tool",
      id: a.requestId,
      name: "approval",
      path: null,
      status: "asking",
      detail: a.summary || a.command || a.reason || "The agent asks to go on",
    });
  }
  return items;
}
