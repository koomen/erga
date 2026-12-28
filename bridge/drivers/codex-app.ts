// Codex, run by the bridge through its app server (`codex app-server`: JSON-RPC over stdio, one JSON object a line,
// with no "jsonrpc" field): `erga-bridge connect --agent codex-app-server`. A Codex that runs in a terminal is a
// client of an app server too, and the bridge joins that server as a second client (`joinCodexApp`, over the
// server's socket: attach/codex-join.ts). Either way one session carries everything: the bridge knows each turn's
// id, so the pane's message can go into the turn that runs: `turn/steer` with that id as `expectedTurnId` and the
// pane's message id as `clientUserMessageId`. The app server answers with the turn's id, or refuses (no turn runs,
// or another one does): only an answer with exactly that id makes a steer ok (AgentHandle.steer).
//
// The app server tells every client of a thread about every turn. A user message that another client sent (typed in
// the terminal) shows in the pane; one that this bridge sent comes back with the id it gave (`clientId`), and the
// pane has it already. An approval goes to every client: the first answer settles it (`serverRequest/resolved`).
//
// A prompt (not a steer: a notice) that comes while a turn runs is held for the turn's end (`held`),
// as ACP's are (./turn.ts).

import { BRIDGE_VERSION } from "../core/updater.ts";
import {
  attachmentNote,
  DriverEvents,
  endProcess,
  extractToolPath,
  readLines,
  RpcRequests,
  spawnAgent,
  writeLine,
  type AgentDriver,
  type AgentHandle,
  type LocalAttachment,
  type OpenSessionOptions,
  type Outcome,
} from "./stdio.ts";

export const CODEX_APP_ID = "codex-app-server";
/** How long a steer waits for the app server's answer (the message waits meanwhile: agents/person/waiting.ts). */
const STEER_MS = 10_000;

// ---------------------------------------------------------------- the turn, a pure state machine

/** The turn: none, one asked for (`turn/start` sent, no id yet), or one that runs with its id; and the prompts held. */
type CodexTurn<P> =
  | { readonly at: "idle"; readonly held: readonly P[] }
  | { readonly at: "starting"; readonly held: readonly P[] }
  | { readonly at: "running"; readonly turnId: string; readonly held: readonly P[] };

type CodexTurnEvent<P> =
  | { readonly on: "prompt"; readonly prompt: P }
  /** `turn/start`'s answer, or `turn/started`: the turn's id. */
  | { readonly on: "started"; readonly turnId: string }
  /** `turn/completed`, or a `turn/start` that failed. */
  | { readonly on: "completed" };

type CodexTurnEffect<P> =
  | { readonly do: "start"; readonly prompt: P }
  | { readonly do: "busy"; readonly busy: boolean }
  | { readonly do: "held" }
  | { readonly do: "turn_done" };

const CODEX_IDLE: CodexTurn<never> = { at: "idle", held: [] };

function codexTurnStep<P>(s: CodexTurn<P>, ev: CodexTurnEvent<P>): [CodexTurn<P>, CodexTurnEffect<P>[]] {
  switch (ev.on) {
    case "prompt":
      if (s.at == "idle")
        return [
          { at: "starting", held: s.held },
          [
            { do: "busy", busy: true },
            { do: "start", prompt: ev.prompt },
          ],
        ];
      return [{ ...s, held: [...s.held, ev.prompt] }, [{ do: "held" }]];
    case "started":
      // (A turn that the app server started by itself, a resumed one: it runs too.)
      return [{ at: "running", turnId: ev.turnId, held: s.held }, s.at == "idle" ? [{ do: "busy", busy: true }] : []];
    case "completed": {
      if (s.at == "idle") return [s, []];
      const [next, ...rest] = s.held;
      // The next held prompt starts the next turn: the pane stays busy (no flicker that would send its queue).
      if (next !== undefined)
        return [{ at: "starting", held: rest }, [{ do: "turn_done" }, { do: "busy", busy: true }, { do: "start", prompt: next }]];
      return [{ at: "idle", held: [] }, [{ do: "busy", busy: false }, { do: "turn_done" }]];
    }
  }
}

/** The turn a steer can go into now, or why none. */
const steerTarget = <P>(s: CodexTurn<P>): { turnId: string } | { reason: string } =>
  s.at == "running" ? { turnId: s.turnId } : { reason: s.at == "starting" ? "the turn is starting" : "the turn has ended" };

// ---------------------------------------------------------------- the handle

/** The app server's stdio, as JSON messages (tests give a scripted one). */
export interface CodexPort {
  send(msg: Record<string, unknown>): void;
  listen(onMessage: (msg: Record<string, unknown>) => void, onEnd: () => void): void;
  close(): void;
}

type Input = Record<string, unknown>[];
interface Sent {
  readonly input: Input;
  readonly done: () => void;
}

/** A text input item, in the app server's v2 shape (`UserInput::Text`, with its `text_elements`). */
const textItem = (text: string) => ({ type: "text", text, text_elements: [] });

/**
 * A message as the app server's input items: its text, an image by its path, or a file's note. The one shape for
 * `turn/start` and `turn/steer`.
 */
function codexInput(text: string, attachments: readonly LocalAttachment[] = []): Input {
  const items: Input = text ? [textItem(text)] : [];
  for (const att of attachments) {
    if (att.kind == "image" && att.path) items.push({ type: "localImage", path: att.path });
    else items.push(textItem(attachmentNote(att)));
  }
  return items;
}

const str = (v: unknown): string => (typeof v == "string" ? v : "");

/** An item of the app server's as a tool line of the pane's, or null (a message, reasoning). */
function toolOf(item: Record<string, unknown>): { name: string; path: string | null } | null {
  switch (item.type) {
    case "commandExecution":
      return { name: "shell", path: str(item.command).slice(0, 100) || null };
    case "fileChange": {
      const changes = Array.isArray(item.changes) ? (item.changes as { path?: unknown }[]) : [];
      return { name: "edit", path: str(changes[0]?.path).slice(0, 140) || null };
    }
    case "mcpToolCall": {
      const name = str(item.tool) || "tool";
      return { name, path: extractToolPath(name, item.arguments as Record<string, unknown> | undefined) };
    }
    case "webSearch":
      return { name: "web_search", path: str(item.query).slice(0, 100) || null };
    default:
      return null;
  }
}

class CodexRefusal extends Error {}
/** The app server runs no such thread (`joinCodexApp`). */
export class CodexNotHeld extends Error {}

class CodexAppHandle extends DriverEvents implements AgentHandle {
  readonly models = [] as const;
  readonly model = null;
  private rpc = new RpcRequests();
  /** Approvals asked, by the item's id: the app server's request id to answer. */
  private approvals = new Map<string, { rpcId: string | number; name: string; path: string | null }>();
  /** Messages whose text came as deltas: their completed item adds nothing. */
  private streamed = new Set<string>();
  /**
   * The user messages of this bridge's own, by the id it gave them, and whether each is a steer: Codex names them when it
   * tells every client about one.
   */
  private mine = new Map<string, "prompt" | "steer">();
  private turn: CodexTurn<Sent> = CODEX_IDLE;
  private threadId = "";
  /** This bridge joined a thread that the app server runs for another client. */
  private joined = false;

  constructor(
    private readonly port: CodexPort,
    private readonly log?: (line: string) => void
  ) {
    super();
  }

  get sessionId(): string {
    return this.threadId;
  }

  private request<T>(method: string, params: unknown, timeoutMs = 30_000): Promise<T> {
    if (this.closed) return Promise.reject(new Error("Codex is closed"));
    return this.rpc.request<T>((id) => this.port.send({ id, method, params }), timeoutMs, `Codex ${method} timed out`);
  }

  async init(opts: OpenSessionOptions): Promise<void> {
    // (The daemon stops while Codex starts: it closes, as ACP's does.)
    if (opts.signal?.aborted) throw new Error("Codex closed");
    const onAbort = () => void this.close();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      await this.open(opts);
    } finally {
      opts.signal?.removeEventListener("abort", onAbort);
    }
  }

  private async hello(): Promise<void> {
    this.port.listen(
      (msg) => this.handle(msg),
      () => {
        this.rpc.rejectAll("Codex exited");
        this.end();
      }
    );
    await this.request("initialize", { clientInfo: { name: "erga-bridge", title: "Erga", version: BRIDGE_VERSION } });
    this.port.send({ method: "initialized" });
  }

  private async open(opts: OpenSessionOptions): Promise<void> {
    await this.hello();
    const config: Record<string, unknown> = {};
    for (const s of opts.mcpServers ?? []) {
      config[`mcp_servers.${s.name}.command`] = s.command;
      config[`mcp_servers.${s.name}.args`] = [...s.args];
      if (s.env && Object.keys(s.env).length) config[`mcp_servers.${s.name}.env`] = { ...s.env };
    }
    const params = {
      cwd: opts.cwd,
      approvalPolicy: opts.autoApprove ? "never" : "on-request",
      ...(opts.model ? { model: opts.model } : {}),
      ...(opts.systemPrompt ? { developerInstructions: opts.systemPrompt } : {}),
      ...(Object.keys(config).length ? { config } : {}),
    };
    const res = opts.resumeId
      ? await this.request<{ thread?: { id?: string } }>("thread/resume", { threadId: opts.resumeId, ...params }).catch((e) => {
          this.log?.(`codex thread/resume ${opts.resumeId} failed, starting a new thread: ${e instanceof Error ? e.message : e}`);
          return null;
        })
      : null;
    const thread = res ?? (await this.request<{ thread?: { id?: string } }>("thread/start", params));
    this.threadId = str(thread.thread?.id) || opts.resumeId || "";
    if (!this.threadId) throw new Error("Codex started no thread.");
  }

  /**
   * Joins the thread that this app server runs for another client (a terminal), by its id alone: no setting of the
   * thread's changes. Never loads or starts one: a thread the server doesn't hold is refused, since it may run in
   * another process. A turn that runs already is taken up by its id.
   *
   * Trap: `thread/read` succeeds for a thread that is only a file on disk, with the status "notLoaded", and
   * `thread/resume` would then load it. The status is the check.
   */
  async join(threadId: string): Promise<void> {
    this.joined = true;
    this.keepEarly();
    // (A socket whose server is gone closes before it answers.)
    await this.hello().catch((e) => Promise.reject(this.closed ? new CodexNotHeld("no server answers") : e));
    const read = await this.request<{ thread?: { status?: { type?: unknown } } }>("thread/read", { threadId, includeTurns: false }).catch(
      (e) => Promise.reject(e instanceof CodexRefusal ? new CodexNotHeld(e.message) : e)
    );
    const held = str(read.thread?.status?.type);
    if (!held || held == "notLoaded") throw new CodexNotHeld(`the server doesn't hold thread ${threadId}`);
    this.threadId = threadId;
    const res = await this.request<{ thread?: { status?: { type?: unknown } } }>("thread/resume", { threadId, excludeTurns: true });
    if (res.thread?.status?.type != "active" || this.turn.at != "idle") return;
    const last = await this.request<{ data?: { id?: unknown; status?: unknown }[] }>("thread/turns/list", {
      threadId,
      limit: 1,
      sortDirection: "desc",
      itemsView: "notLoaded",
    });
    const turn = last.data?.[0];
    if (turn?.status == "inProgress" && str(turn.id) && this.turn.at == "idle") this.go({ on: "started", turnId: str(turn.id) });
  }

  async prompt(input: { text: string; attachments?: readonly LocalAttachment[] }): Promise<void> {
    if (this.closed) throw new Error("Codex is closed");
    const items = codexInput(input.text, input.attachments);
    if (!items.length) return;
    await new Promise<void>((done) => this.go({ on: "prompt", prompt: { input: items, done } }));
  }

  async steer(input: { id: string; text: string; attachments?: readonly LocalAttachment[] }): Promise<Outcome> {
    if (this.closed) return { ok: false, reason: "Codex is closed" };
    const target = steerTarget(this.turn);
    if ("reason" in target) return { ok: false, reason: target.reason };
    const items = codexInput(input.text, input.attachments);
    if (!items.length) return { ok: false, reason: "say something" };
    this.mine.set(input.id, "steer");
    try {
      // Into turn `expectedTurnId` of the thread only, as the pane's message `clientUserMessageId`.
      const params = { threadId: this.threadId, input: items, expectedTurnId: target.turnId, clientUserMessageId: input.id };
      const res = await this.request<{ turnId?: unknown } | null>("turn/steer", params, STEER_MS);
      // Only the app server's word that the turn it took it into is this one: no answer, or another turn, is no receipt.
      const turnId = str(res?.turnId);
      if (turnId !== target.turnId)
        return { ok: false, unconfirmed: true, reason: `Codex answered for turn ${turnId || "(none)"}, not ${target.turnId}` };
      return { ok: true, waiting: true };
    } catch (e) {
      if (e instanceof CodexRefusal) return { ok: false, reason: `Codex refused it: ${e.message}` };
      return { ok: false, unconfirmed: true, reason: e instanceof Error ? e.message : String(e) };
    }
  }

  private go(ev: CodexTurnEvent<Sent>): void {
    const [next, effects] = codexTurnStep(this.turn, ev);
    this.turn = next;
    for (const fx of effects) {
      if (fx.do == "busy") this.emit({ t: "busy", busy: fx.busy });
      else if (fx.do == "held") this.emit({ t: "held" });
      else if (fx.do == "turn_done") this.emit({ t: "turn_done" });
      else this.start(fx.prompt);
    }
  }

  /** Each prompt's promise ends with its turn (or with the session). */
  private active?: Sent;

  private start(prompt: Sent): void {
    this.active = prompt;
    const clientUserMessageId = `erga-${crypto.randomUUID()}`;
    this.mine.set(clientUserMessageId, "prompt");
    this.request<{ turn?: { id?: unknown } }>("turn/start", { threadId: this.threadId, input: prompt.input, clientUserMessageId }).then(
      (r) => {
        const id = str(r?.turn?.id);
        if (this.active === prompt && id && this.turn.at == "starting") this.go({ on: "started", turnId: id });
      },
      (e) => {
        if (this.active !== prompt) return;
        this.emit({ t: "error", text: `Codex didn't start the turn: ${e instanceof Error ? e.message : String(e)}` });
        this.finishTurn();
      }
    );
  }

  private finishTurn(): void {
    this.active?.done();
    this.active = undefined;
    this.go({ on: "completed" });
  }

  async answer(callId: string, approve: boolean): Promise<boolean> {
    const a = this.approvals.get(callId);
    if (!a) return false;
    this.approvals.delete(callId);
    this.port.send({ id: a.rpcId, result: { decision: approve ? "accept" : "decline" } });
    this.emit({
      t: "tool",
      id: callId,
      name: a.name,
      path: a.path,
      status: approve ? "running" : "error",
      ...(approve ? {} : { detail: "Denied" }),
    });
    return true;
  }

  /** Closed: each prompt ends with the session. */
  private end(): boolean {
    return this.markClosed(() => {
      this.active?.done();
      this.active = undefined;
      for (const p of this.turn.held) p.done();
      this.turn = CODEX_IDLE;
    });
  }

  async close(): Promise<void> {
    if (!this.end()) return;
    this.rpc.rejectAll("Codex closed");
    this.port.close();
  }

  private handle(msg: Record<string, unknown>): void {
    const params = (msg.params ?? {}) as Record<string, unknown>;
    // An answer to one of ours.
    if (msg.method === undefined && typeof msg.id == "number") {
      const err = msg.error as { message?: string } | undefined;
      this.rpc.answer(msg.id, err ? new CodexRefusal(err.message || "Codex error") : null, msg.result);
      return;
    }
    // A request of the app server's: an approval, or one this bridge doesn't serve.
    if (typeof msg.method == "string" && (typeof msg.id == "number" || typeof msg.id == "string")) {
      // (A shared app server: another thread's request is its own clients'.)
      if (this.joined && params.threadId && params.threadId !== this.threadId) return;
      if (msg.method == "item/commandExecution/requestApproval" || msg.method == "item/fileChange/requestApproval") {
        const command = msg.method == "item/commandExecution/requestApproval";
        const itemId = str(params.itemId) || `approval-${msg.id}`;
        const name = command ? "shell" : "edit";
        const path = command ? str(params.command).slice(0, 100) || null : null;
        this.approvals.set(itemId, { rpcId: msg.id, name, path });
        const detail = str(params.reason) || (command ? str(params.command) : "Change files");
        this.emit({
          t: "tool",
          id: itemId,
          name,
          path,
          status: "asking",
          detail,
          call: { tool: name, args: command ? { command: str(params.command) } : {} },
        });
      } else if (!this.joined) this.port.send({ id: msg.id, error: { code: -32601, message: `erga-bridge does not serve ${msg.method}` } });
      // (Joined: the terminal serves it. A refusal from here would settle it for the terminal too.)
      return;
    }
    if (params.threadId && params.threadId !== this.threadId) return;
    const turn = (params.turn ?? {}) as { id?: unknown; status?: unknown; error?: { message?: unknown } | null };
    const item = (params.item ?? {}) as Record<string, unknown>;
    switch (msg.method) {
      case "turn/started":
        if (str(turn.id)) this.go({ on: "started", turnId: str(turn.id) });
        return;
      case "turn/completed":
        if (this.turn.at !== "running" || turn.id !== this.turn.turnId) return;
        if (turn.status == "failed") this.emit({ t: "error", text: str(turn.error?.message) || "Codex's turn failed." });
        this.finishTurn();
        return;
      case "item/agentMessage/delta":
        if (str(params.itemId)) this.streamed.add(str(params.itemId));
        if (str(params.delta)) this.emit({ t: "text", delta: str(params.delta) });
        return;
      case "item/reasoning/summaryTextDelta":
        if (str(params.delta)) this.emit({ t: "thinking", delta: str(params.delta) });
        return;
      case "item/started": {
        const tool = toolOf(item);
        if (tool && str(item.id)) this.emit({ t: "tool", id: str(item.id), ...tool, status: "running" });
        return;
      }
      case "serverRequest/resolved": {
        // Another client answered the approval: the pane's question goes.
        for (const [itemId, a] of this.approvals) {
          if (a.rpcId !== params.requestId) continue;
          this.approvals.delete(itemId);
          this.emit({ t: "tool", id: itemId, name: a.name, path: a.path, status: "running" });
        }
        return;
      }
      case "item/completed": {
        if (item.type == "userMessage") {
          const id = str(item.clientId);
          const own = this.mine.get(id);
          this.mine.delete(id);
          // The turn has read the pane's message: this comes when the step under way has ended.
          if (own == "steer") this.emit({ t: "read", id });
          if (own) return;
          // A message another client sent (typed in the terminal).
          const text = (Array.isArray(item.content) ? (item.content as { type?: unknown; text?: unknown }[]) : [])
            .map((c) => (c.type == "text" ? str(c.text) : ""))
            .filter(Boolean)
            .join("\n");
          if (text) this.emit({ t: "user", text });
          return;
        }
        if (item.type == "agentMessage" && !this.streamed.delete(str(item.id)) && str(item.text)) {
          this.emit({ t: "text", delta: str(item.text) });
          return;
        }
        const tool = toolOf(item);
        if (!tool || !str(item.id)) return;
        const failed = item.status == "failed" || item.status == "declined";
        this.emit({ t: "tool", id: str(item.id), ...tool, status: failed ? "error" : "done", ...(failed ? { detail: "Failed" } : {}) });
        return;
      }
      case "error": {
        const e = (params.error ?? {}) as { message?: unknown };
        if (!params.willRetry && str(e.message)) this.emit({ t: "error", text: str(e.message) });
        return;
      }
    }
  }
}

/** The app server of the `codex` on PATH (or CODEX_BIN), over its stdio. */
function spawnPort(cwd: string, log?: (line: string) => void): CodexPort {
  const proc = spawnAgent([process.env.CODEX_BIN || "codex", "app-server"], cwd);
  return {
    send: (msg) => writeLine(proc, msg),
    listen: (onMessage, onEnd) => readLines(proc, "codex", onMessage, onEnd, log),
    close: () => endProcess(proc),
  };
}

/** An app server that listens on a socket (`codex app-server --listen unix://`), as one more client of it. */
export function socketPort(path: string): CodexPort {
  const ws = new WebSocket(`ws+unix://${path}`);
  const waiting: string[] = [];
  let ended = false;
  let end = () => {};
  const finish = () => {
    if (ended) return;
    ended = true;
    end();
  };
  ws.onopen = () => {
    for (const line of waiting.splice(0)) ws.send(line);
  };
  ws.onclose = ws.onerror = finish;
  return {
    send(msg) {
      const line = JSON.stringify(msg);
      if (ws.readyState == WebSocket.OPEN) ws.send(line);
      else if (ws.readyState == WebSocket.CONNECTING) waiting.push(line);
    },
    listen(onMessage, onEnd) {
      end = onEnd;
      ws.onmessage = (event) => {
        let msg: unknown;
        try {
          msg = JSON.parse(String(event.data));
        } catch {}
        if (msg && typeof msg == "object" && !Array.isArray(msg)) onMessage(msg as Record<string, unknown>);
      };
      if (ended || ws.readyState >= WebSocket.CLOSING) queueMicrotask(onEnd);
    },
    close: () => ws.close(),
  };
}

/** Joins thread `threadId` on the app server at `port`, which runs it for another client (CodexAppHandle.join). */
export async function joinCodexApp(port: CodexPort, threadId: string, log?: (line: string) => void): Promise<AgentHandle> {
  const handle = new CodexAppHandle(port, log);
  try {
    await handle.join(threadId);
    return handle;
  } catch (e) {
    await handle.close();
    throw e;
  }
}

/** Opens a Codex session on the app server's `port` (tests give theirs). */
export async function openCodexApp(port: CodexPort, opts: OpenSessionOptions, log?: (line: string) => void): Promise<AgentHandle> {
  const handle = new CodexAppHandle(port, log);
  try {
    await handle.init(opts);
    return handle;
  } catch (e) {
    await handle.close();
    throw e;
  }
}

export function createCodexAppDriver(log?: (line: string) => void): AgentDriver {
  return {
    id: CODEX_APP_ID,
    label: "Codex",
    open: (opts) => openCodexApp(spawnPort(opts.cwd, log), opts, log),
  };
}
