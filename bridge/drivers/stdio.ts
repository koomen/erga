// Shared driver contract and JSON-lines stdio helpers for local ACP agents.
// Every standalone agent runs as a subprocess speaking JSON-RPC 2.0 over
// stdin/stdout; stderr is forwarded to the bridge log without touching stdout.

import type { Subprocess } from "bun";
import type { LogEvent } from "../../contracts/http/agent-log.ts";

export type AgentProcess = Subprocess<"pipe", "pipe", "pipe">;

/**
 * Normalized stream event emitted by a local agent handle: a LogEvent, turn_done (the turn ended), or held (the
 * agent refused a message while it worked, and the handle keeps it for the turn's end).
 */
export type DriverEvent = LogEvent | { readonly t: "turn_done" } | { readonly t: "held" };

/** Attachment forwarded from Erga's chat panel to a local ACP session. */
export interface LocalAttachment {
  readonly name: string;
  readonly type: string;
  readonly kind: "image" | "text";
  readonly data: string;
  /** Optional local file path saved inside the workspace (.erga-attachments/). */
  readonly path?: string;
}

/**
 * A delivery's answer (a steer's, bridge/core/deliveries.ts): the agent has it (`waiting`: it reads it later, at its
 * `read` event), or why not (`busy`: it works, and may take it later).
 */
export type Outcome =
  | { readonly ok: true; readonly waiting?: true }
  | { readonly ok: false; readonly reason: string; readonly unconfirmed?: true; readonly busy?: true };

export interface ModelOption {
  readonly id: string;
  readonly label: string;
}

/** Stdio MCP server injected into an ACP session via standard `mcpServers`. */
export interface McpServerSpec {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Record<string, string>;
}

export interface OpenSessionOptions {
  /** Working directory for the agent session (the Yjs-synced document folder, or user's --cwd). */
  readonly cwd: string;
  /** Extra directories to grant when the agent supports --add-dir (e.g. synced doc folder alongside a repo cwd). */
  readonly addDirs?: readonly string[];
  /** Existing session id to resume via ACP session/load or session/resume. */
  readonly resumeId?: string;
  /** Optional model id to select once the session opens. */
  readonly model?: string;
  /** Optional ACP mode id to select once the session opens. */
  readonly mode?: string;
  /** Auto-approve tool permissions for this session. */
  readonly autoApprove?: boolean;
  /** Optional system prompt appended to the agent's context when supported. */
  readonly systemPrompt?: string;
  /** Stdio MCP servers passed to the ACP agent on session/new and session/load. */
  readonly mcpServers?: readonly McpServerSpec[];
  /** Optional abort signal that cancels startup and kills the child process immediately. */
  readonly signal?: AbortSignal;
}

export interface AgentHandle {
  readonly sessionId: string;
  readonly models: readonly ModelOption[];
  readonly model: string | null;
  readonly closed: boolean;
  /** A message; while the agent works it steers the turn, or waits for its end (`held`). Ends when the agent answered it. */
  prompt(input: { text: string; rawText?: string; attachments?: readonly LocalAttachment[] }): Promise<void>;
  /**
   * The pane's message `id` into the turn that runs now, or not at all: ok only once the agent confirmed it has it.
   * Codex and agents advertising ACP steering confirm directly. Other ACP agents may answer only at the turn's end
   * (bridge/drivers/acp.ts). For a handle without this, Erga keeps the message until the turn ends (agents/person/waiting.ts).
   */
  steer?(input: { id: string; text: string; attachments?: readonly LocalAttachment[] }): Promise<Outcome>;
  /** Delivers a direct Erga system notice (e.g. `[erga] path:line ...`) into the session without pane wrapping. */
  notify?(text: string): Promise<void>;
  answer(callId: string, approve: boolean, choice?: string): Promise<boolean>;
  setModel?(modelId: string): Promise<boolean>;
  onEvent(listener: (ev: DriverEvent) => void): () => void;
  onClose(listener: () => void): () => void;
  close(): Promise<void>;
}

export interface AgentDriver {
  readonly id: string;
  readonly label: string;
  open(opts: OpenSessionOptions): Promise<AgentHandle>;
}

/** Extracts a concise path or command label from a tool call's arguments for Erga's tool line UI. */
export function extractToolPath(name: string, args: Record<string, unknown> | undefined): string | null {
  if (!args) return null;
  for (const key of [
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
  ]) {
    const v = args[key];
    if (typeof v == "string" && v.trim()) return v.trim().slice(0, 140);
  }
  for (const key of ["command", "CommandLine", "cmd", "query", "Query", "pattern", "Pattern"]) {
    const v = args[key];
    if (typeof v == "string" && v.trim()) return v.trim().slice(0, 100);
  }
  if (name == "call_mcp_tool" && typeof args.toolName == "string") return args.toolName.slice(0, 100);
  return null;
}

/** Starts an agent's subprocess with piped stdin, stdout and stderr. */
export function spawnAgent(command: readonly string[], cwd: string, env?: Record<string, string | undefined>): AgentProcess {
  return Bun.spawn([...command], { cwd, ...(env ? { env } : {}), stdin: "pipe", stdout: "pipe", stderr: "pipe" });
}

/** A text or image attachment formatted as a prompt note for the agent. */
export function attachmentNote(att: LocalAttachment): string {
  if (att.kind == "image") {
    return att.path ? `Attached image: ${att.name} (saved at ${att.path})` : `Attached image: ${att.name}`;
  }
  return att.path ? `Attached file ${att.name} (saved at ${att.path}):\n${att.data}` : `Attached file ${att.name}:\n${att.data}`;
}

/** One agent session's events, and its end: each listener hears it once, at once when it has ended already. */
export class DriverEvents {
  private listeners = new Set<(ev: DriverEvent) => void>();
  private closeListeners = new Set<() => void>();
  private ended = false;
  private early: DriverEvent[] | null = null;

  get closed(): boolean {
    return this.ended;
  }

  /** A session that runs already: what it says from now on waits for the first listener. */
  protected keepEarly(): void {
    this.early = [];
  }

  onEvent(listener: (ev: DriverEvent) => void): () => void {
    this.listeners.add(listener);
    const early = this.early ?? [];
    this.early = null;
    for (const ev of early) listener(ev);
    return () => this.listeners.delete(listener);
  }

  onClose(listener: () => void): () => void {
    if (this.ended) {
      listener();
      return () => {};
    }
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  protected emit(ev: DriverEvent): void {
    this.early?.push(ev);
    for (const fn of [...this.listeners]) fn(ev);
  }

  /** The session is closed from now on: `last` runs, then each listener. False: it was closed before. */
  protected markClosed(last?: () => void): boolean {
    if (this.ended) return false;
    this.ended = true;
    last?.();
    for (const fn of [...this.closeListeners]) fn();
    this.closeListeners.clear();
    return true;
  }
}

/**
 * A JSON-RPC client's requests on their way: their ids, the answers they wait for, their timeouts, and their failure
 * when the session ends. The wire format (ACP's `jsonrpc` field, Codex's plain envelope) stays the caller's.
 */
export class RpcRequests {
  private nextId = 1;
  private pending = new Map<number, { resolve: (r: unknown) => void; reject: (e: Error) => void }>();

  /** An id for a message whose answer nobody waits for. */
  takeId(): number {
    return this.nextId++;
  }

  /** Sends request `id` with `send`: its answer, or `timedOut` once `timeoutMs` (if any) passes without one. */
  request<T>(send: (id: number) => void, timeoutMs: number | undefined, timedOut: string): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs == null ? null : setTimeout(() => this.pending.delete(id) && reject(new Error(timedOut)), timeoutMs);
      const settle = (fn: () => void) => {
        if (timer) clearTimeout(timer);
        fn();
      };
      this.pending.set(id, { resolve: (r) => settle(() => resolve(r as T)), reject: (e) => settle(() => reject(e)) });
      try {
        send(id);
      } catch (e) {
        this.pending.delete(id);
        settle(() => reject(e instanceof Error ? e : new Error(String(e))));
      }
    });
  }

  /** The answer to request `id`: its `error`, else its result. One that nobody waits for (late, unknown) is dropped. */
  answer(id: number, error: Error | null, result: unknown): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    if (error) p.reject(error);
    else p.resolve(result);
  }

  /** Fails each request on its way with `message` (the session closed, or its process exited). */
  rejectAll(message: string): void {
    for (const p of this.pending.values()) p.reject(new Error(message));
    this.pending.clear();
  }
}

/** Writes one JSON line to a process's stdin. */
export function writeLine(proc: AgentProcess, msg: object): void {
  proc.stdin.write(JSON.stringify(msg) + "\n");
}

/** Reads `stream` to its end: each line that has words, the last one too when no newline ends it. */
export async function eachLine(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let buf = "";
  while (true) {
    const { value, done } = await reader.read();
    buf += done ? dec.decode() : dec.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = done ? "" : lines.pop()!;
    for (const line of lines) if (line.trim()) onLine(line);
    if (done) return;
  }
}

/** Reads a process's stdout as JSON lines until it ends, and sends its stderr to the log under `name`. */
export function readLines(
  proc: AgentProcess,
  name: string,
  onMessage: (msg: Record<string, unknown>) => void,
  onEnd: () => void,
  log?: (line: string) => void
): void {
  void (async () => {
    const reader = proc.stderr.getReader();
    const dec = new TextDecoder();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const text = dec.decode(value, { stream: true }).trim();
      if (text) log?.(`[${name} stderr] ${text.slice(0, 400)}`);
    }
    const tail = dec.decode().trim();
    if (tail) log?.(`[${name} stderr] ${tail.slice(0, 400)}`);
  })().catch(() => {});

  void eachLine(proc.stdout, (line) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (parsed && typeof parsed == "object" && !Array.isArray(parsed)) onMessage(parsed as Record<string, unknown>);
  })
    .finally(onEnd)
    .catch(() => {});
}

/** Ends a process: closes its stdin and kills it. */
export function endProcess(proc: AgentProcess): void {
  try {
    proc.stdin.end();
  } catch {
    /* ignore */
  }
  try {
    proc.kill();
  } catch {
    /* ignore */
  }
}
