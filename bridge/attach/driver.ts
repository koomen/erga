// Live attached-session driver (`createAttachedHandle`): implements `AgentHandle`
// against a Claude Code or Antigravity session that ALREADY RUNS in a terminal,
// without spawning an ACP subprocess. Neither offers a way for a second program
// to join its session, so this path is limited (Codex's is whole: codex-join.ts).
//
// - Inbound delivery: `agy agentapi send-message` (Antigravity), or the pane's messages wait for Claude Code: its
//   hook takes them during a turn (`hook.ts`), and its background `erga-bridge wait` between turns.
// - Outbound mirror: live O(new-bytes) JSONL transcript tailer (`transcript.ts`)
//   mirroring BOTH pane-originated turns and terminal-typed turns, plus explicit
//   `erga-bridge reply` fallback.
// - Alive: the agent says so itself. Antigravity's local server answers; Claude
//   Code's own process runs (`isPidAlive`; after a restart of the bridge,
//   `attachedAlive`). No terminal app is asked.
// - Detach (`close()`): stops tailer + liveness poller + wakes any waiter with
//   `detached`, NEVER kills the running terminal process.

import type { watch } from "node:fs";
import { isPidAlive, pidStartedAt, withoutHcTerminalIdentity } from "../core/daemon-io.ts";
import { attachmentNote, DriverEvents, type AgentHandle, type LocalAttachment } from "../drivers/stdio.ts";
import { resolveTranscriptPath, type AttachTarget } from "./detect.ts";
import { HOOK_MAX } from "./hook.ts";
import { INITIAL_MIRROR_STATE, mirrorStep, PANE_TAG, TranscriptTailer, type MirrorInput, type MirrorState } from "./transcript.ts";

// ---------------------------------------------------------------- pure waiter state machine

export interface QueuedPanePrompt {
  readonly text: string;
  readonly rawText: string;
  /** A message sent during a turn: the pane hears when the agent reads it. */
  readonly id?: string;
}

export type WaiterState =
  | { readonly at: "open"; readonly queue: readonly QueuedPanePrompt[]; readonly waiting: boolean }
  | { readonly at: "detached" };

export type WaiterEvent =
  | { readonly on: "prompt"; readonly item: QueuedPanePrompt }
  /** Sent during a turn: the hook takes it at the next step, and `wait` only if the turn ends before. */
  | { readonly on: "steer"; readonly item: QueuedPanePrompt }
  | { readonly on: "take" }
  | { readonly on: "turn_end" }
  | { readonly on: "wait_start" }
  | { readonly on: "wait_cancel" }
  | { readonly on: "detach" };

export type WaiterEffect =
  | { readonly do: "deliver"; readonly item: QueuedPanePrompt }
  | { readonly do: "hand"; readonly items: readonly QueuedPanePrompt[] }
  | { readonly do: "resolve_detached" };

/** What the hook gives for `queue`; "" when it is too long for it. */
function hookText(queue: readonly QueuedPanePrompt[]): string {
  const text = queue.map((m) => m.text).join("\n\n");
  return text.length > HOOK_MAX ? "" : text;
}

export const INITIAL_WAITER_STATE: WaiterState = { at: "open", queue: [], waiting: false };

/** Pure state machine coordinating pane prompts with `erga-bridge wait` long-poll callers. */
export function waiterStep(state: WaiterState, ev: WaiterEvent): { readonly state: WaiterState; readonly effect: WaiterEffect | null } {
  if (state.at == "detached") {
    return { state, effect: ev.on == "wait_start" ? { do: "resolve_detached" } : null };
  }
  /** The first of `queue` goes to the `wait` that is on. */
  const wake = (queue: readonly QueuedPanePrompt[], waiting: boolean): ReturnType<typeof waiterStep> =>
    waiting && queue.length
      ? { state: { at: "open", queue: queue.slice(1), waiting: false }, effect: { do: "deliver", item: queue[0]! } }
      : { state: { at: "open", queue, waiting }, effect: null };
  switch (ev.on) {
    case "prompt":
      return wake([...state.queue, ev.item], state.waiting);
    case "steer":
      return { state: { ...state, queue: [...state.queue, ev.item] }, effect: null };
    case "wait_start":
      return wake(state.queue, true);
    case "turn_end":
      return wake(state.queue, state.waiting);
    case "take":
      return hookText(state.queue)
        ? { state: { ...state, queue: [] }, effect: { do: "hand", items: state.queue } }
        : { state, effect: null };
    case "wait_cancel":
      return { state: { at: "open", queue: state.queue, waiting: false }, effect: null };
    case "detach":
      return { state: { at: "detached" }, effect: state.waiting ? { do: "resolve_detached" } : null };
  }
}

export type WaitResult =
  | { readonly ok: true; readonly kind: "prompt"; readonly text: string; readonly rawText: string }
  | { readonly ok: true; readonly kind: "detached" }
  | { readonly ok: true; readonly kind: "timeout" }
  /** A newer wait took this one's place: it ends here, and is not run again. */
  | { readonly ok: true; readonly kind: "replaced" };

/** What `connect` tells a session that collects the pane's messages itself: the command, and when to run it. */
export function waiterNext(id: string): { waitCommand: string; next: string } {
  const waitCommand = `erga-bridge wait ${id}`;
  return {
    waitCommand,
    next: `Run \`${waitCommand}\` in the background now. It ends when the page's chat sends this session a message: answer that message here, then run the command again. Stop when it says "detached".`,
  };
}

// ---------------------------------------------------------------- prompt formatting

/** Formats a pane message concisely for delivery into a live interactive terminal session. */
export function formatPanePrompt(input: { rawText: string; attachments?: readonly LocalAttachment[] }): string {
  const body = input.rawText.trim();
  const parts: string[] = [body ? `${PANE_TAG} ${body}` : PANE_TAG];
  if (input.attachments?.length) {
    for (const att of input.attachments) {
      parts.push(attachmentNote(att));
    }
  }
  return parts.join("\n\n");
}

// ---------------------------------------------------------------- injectable IO

export interface AttachIO {
  sendAntigravity(target: AttachTarget, text: string): Promise<void>;
  checkAntigravity(target: AttachTarget): Promise<"running" | "idle" | "gone">;
  isPidAlive(pid: number): boolean;
  /** When process `pid` started, or null if none runs. */
  pidStartedAt(pid: number): string | null;
}

/**
 * Whether a saved session's own process still runs: its id, started when the saved one did (an id is used again).
 * A running connection asks only `isPidAlive`: no id is given out again within one of its checks.
 */
export function attachedAlive(target: AttachTarget, io: Pick<AttachIO, "pidStartedAt">): boolean {
  return Boolean(target.pid && target.pidStartedAt && io.pidStartedAt(target.pid) == target.pidStartedAt);
}

async function runCliSend(cmd: string[], cwd: string, env: Record<string, string>): Promise<void> {
  const proc = Bun.spawn(cmd, {
    cwd,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code != 0) {
    const detail = (stderr || stdout).trim().slice(0, 260);
    throw new Error(detail || `${cmd[0]} exited with code ${code}`);
  }
}

/** Checks whether a live Antigravity CLI session is running, idle, or gone via its local language server. */
export async function checkLiveAntigravityState(
  target: Pick<AttachTarget, "lsAddress" | "csrfToken" | "sessionId">
): Promise<"running" | "idle" | "gone"> {
  if (!target.lsAddress || !target.csrfToken) return "gone";
  try {
    const res = await fetch(`http://${target.lsAddress}/product.v1.ConversationService/GetConversation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": target.csrfToken,
      },
      body: JSON.stringify({ conversationId: target.sessionId }),
      redirect: "error",
      signal: AbortSignal.timeout(3_000),
    });
    if (!res.ok) return "gone";
    const data = (await res.json()) as { state?: { runState?: string } };
    return data.state?.runState == "RUN_STATE_RUNNING" ? "running" : "idle";
  } catch {
    return "gone";
  }
}

export const defaultAttachIO: AttachIO = {
  async sendAntigravity(target, text) {
    const bin = target.agyBin || process.env.AGY_BIN || "agy";
    if (!target.lsAddress || !target.csrfToken) throw new Error("Missing Antigravity LS address or CSRF token.");
    await runCliSend(
      [bin, "agentapi", "send-message", "--title", "Erga pane", target.sessionId, text],
      target.cwd,
      withoutHcTerminalIdentity(process.env, {
        ANTIGRAVITY_LS_ADDRESS: target.lsAddress,
        ANTIGRAVITY_CSRF_TOKEN: target.csrfToken,
      })
    );
  },
  checkAntigravity: (target) => checkLiveAntigravityState(target),
  isPidAlive,
  pidStartedAt,
};

// ---------------------------------------------------------------- AttachedHandle

export interface AttachedHandle extends AgentHandle {
  readonly attached: true;
  readonly target: AttachTarget;
  /** Long-polls for the next pane prompt (for `erga-bridge wait`). */
  waitNext(opts?: { signal?: AbortSignal; timeoutMs?: number }): Promise<WaitResult>;
  /** What waits for Claude Code's hook, for the agent to read now; "" for nothing (hook.ts). */
  take(): string;
  /** Whether `take` has something. */
  readonly holds: boolean;
  /** The session goes. What still waits goes with it: the pane says so. */
  detach(): void;
  /** Fallback outbound reply (`erga-bridge reply`) when transcript mirroring is unavailable or drifts. */
  explicitReply(text: string): void;
  /** Forces an immediate incremental transcript scan (tests & post-send). */
  pokeTranscript(): void;
}

export interface AttachedHandleOptions {
  readonly io?: AttachIO;
  readonly pollMs?: number;
  readonly livenessMs?: number;
  readonly waiterWarnMs?: number;
  /** Claude Code's settings have the bridge's hook. */
  readonly hook?: boolean;
  /** Messages wait, or no longer do (`holds`). */
  readonly onHolds?: () => void;
  readonly connectionId?: string;
  readonly log?: (line: string) => void;
  readonly watch?: typeof watch;
}

class LiveAttachedHandle extends DriverEvents implements AttachedHandle {
  readonly attached = true as const;
  readonly steer?: AgentHandle["steer"];
  readonly models = [] as const;
  readonly model = null;

  private readonly io: AttachIO;
  private readonly tailer: TranscriptTailer;
  private mirror: MirrorState = INITIAL_MIRROR_STATE;
  private waiter: WaiterState = INITIAL_WAITER_STATE;
  private waiterResolve: ((res: WaitResult) => void) | null = null;
  private waiterWarnTimer: ReturnType<typeof setTimeout> | null = null;
  private livenessTimer: ReturnType<typeof setInterval> | null = null;
  private idleChecks = 0;

  constructor(
    readonly target: AttachTarget,
    private readonly opts: AttachedHandleOptions = {}
  ) {
    super();
    this.io = opts.io ?? defaultAttachIO;
    this.tailer = new TranscriptTailer({
      resolvePath: () => resolveTranscriptPath(this.target),
      pollMs: opts.pollMs ?? 250,
      onLine: (raw) => this.apply({ on: "line", agent: target.agent == "antigravity" ? "antigravity" : "claude-code", raw }),
      watch: opts.watch,
    });
    this.tailer.start();
    if (target.delivery == "antigravity") {
      this.steer = async ({ id, text, attachments }) => {
        if (!text.trim() && !attachments?.length) return { ok: false, reason: "say something" };
        const turn = this.mirror.finished;
        const running = () => {
          this.pokeTranscript();
          return !this.closed && this.mirror.busy && turn === this.mirror.finished;
        };
        const idle = { ok: false, reason: "no turn is running" } as const;
        if (!running() || (await this.io.checkAntigravity(target)) !== "running" || !running()) return idle;
        const pending = { id, text: formatPanePrompt({ rawText: text, attachments }) };
        this.mirror = { ...this.mirror, steers: [...this.mirror.steers, pending].slice(-16) };
        try {
          await this.io.sendAntigravity(target, pending.text);
          return { ok: true, ...(this.mirror.steers.includes(pending) ? { waiting: true } : {}) };
        } catch (err) {
          return { ok: false, unconfirmed: true, reason: err instanceof Error ? err.message : String(err) };
        }
      };
    }
    if (target.delivery == "waiter") {
      this.steer = async ({ id, text, attachments }) => {
        if (!text.trim() && !attachments?.length) return { ok: false, reason: "say something" };
        if (this.closed || !this.mirror.busy) return { ok: false, reason: "no turn is running" };
        const item = { id, text: formatPanePrompt({ rawText: text, attachments }), rawText: text };
        const hook = opts.hook && hookText([...this.queued, item]);
        // (Else nothing gives it to the agent before the turn's end: Erga keeps it.)
        if (!hook && (this.queued.length || !(this.waiter.at == "open" && this.waiter.waiting)))
          return { ok: false, reason: "the session takes it when its turn ends" };
        this.queue({ on: hook ? "steer" : "prompt", item });
        return { ok: true, ...(hook ? { waiting: true } : {}) };
      };
    }
    const livenessMs = opts.livenessMs ?? 3_000;
    if (livenessMs > 0) {
      this.livenessTimer = setInterval(() => void this.checkAlive(), livenessMs);
    }
  }

  get sessionId(): string {
    return this.target.sessionId;
  }

  private apply(input: MirrorInput): void {
    if (this.closed) return;
    this.idleChecks = 0;
    this.step(input);
  }

  private step(input: MirrorInput): void {
    const res = mirrorStep(this.mirror, input);
    this.mirror = res.state;
    for (const ev of res.events) this.emit(ev);
    if (!res.events.some((ev) => ev.t == "busy" && !ev.busy)) return;
    this.queue({ on: "turn_end" });
    if (this.queued.length) this.scheduleWaiterWarn();
  }

  private get queued(): readonly QueuedPanePrompt[] {
    return this.waiter.at == "open" ? this.waiter.queue : [];
  }

  get holds(): boolean {
    return Boolean(hookText(this.queued));
  }

  take(): string {
    const effect = this.queue({ on: "take" });
    return effect?.do == "hand" ? hookText(effect.items) : "";
  }

  detach(): void {
    const last = this.queued.at(-1);
    if (last?.id) this.emit({ t: "read", id: last.id });
    if (last) this.emit({ t: "error", text: "The agent was disconnected before it read your last message." });
    this.queue({ on: "detach" });
  }

  /** One event of the waiter's; the message that it delivers goes to the `wait` that is on. */
  private queue(ev: WaiterEvent): WaiterEffect | null {
    const { state, effect } = waiterStep(this.waiter, ev);
    this.waiter = state;
    if (!this.queued.length) this.clearWaiterWarn();
    for (const { id } of effect?.do == "deliver" ? [effect.item] : effect?.do == "hand" ? effect.items : [])
      if (id) this.emit({ t: "read", id });
    if (effect?.do == "deliver") this.resolveWaiter({ ok: true, kind: "prompt", text: effect.item.text, rawText: effect.item.rawText });
    if (effect?.do == "resolve_detached") this.resolveWaiter({ ok: true, kind: "detached" });
    this.opts.onHolds?.();
    return effect;
  }

  pokeTranscript(): void {
    this.tailer.poke();
  }

  explicitReply(text: string): void {
    if (!this.closed) this.step({ on: "explicit_reply", text });
  }

  async prompt(input: { text: string; rawText?: string; attachments?: readonly LocalAttachment[] }): Promise<void> {
    if (this.closed) throw new Error("Attached session is closed.");
    const rawText = input.rawText ?? input.text;
    const deliveredText = formatPanePrompt({ rawText, attachments: input.attachments });
    await this.deliver(deliveredText, rawText);
  }

  async notify(text: string): Promise<void> {
    if (this.closed) return;
    await this.deliver(text, text);
  }

  private async deliver(deliveredText: string, rawText: string): Promise<void> {
    // Record prompt BEFORE sending so fast transcripts never race and double-emit the user bubble.
    this.apply({ on: "pane_prompt", deliveredText, rawText });

    if (this.target.delivery == "waiter") {
      if (!this.queue({ on: "prompt", item: { text: deliveredText, rawText } })) this.scheduleWaiterWarn();
      return;
    }

    try {
      await this.io.sendAntigravity(this.target, deliveredText);
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      this.opts.log?.(`attach prompt delivery failed (${this.target.delivery}): ${detail}`);
      this.emit({ t: "error", text: `Could not deliver message to ${this.target.label}: ${detail}` });
      this.step({ on: "idle_check" });
      // Verify whether the session actually ended so the pane flips to the disconnected banner promptly.
      await this.checkAlive();
    }
  }

  waitNext(opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<WaitResult> {
    if (this.closed) return Promise.resolve({ ok: true, kind: "detached" });
    if (opts.signal?.aborted) return Promise.resolve({ ok: true, kind: "timeout" });
    this.clearWaiterWarn();
    // Only one waiter listens at a time: the older one ends, and its command with it. ("timeout" would have that
    // command ask again, and the two would replace each other without end.)
    if (this.waiterResolve) {
      this.resolveWaiter({ ok: true, kind: "replaced" });
    }
    const effect = this.queue({ on: "wait_start" });
    if (effect?.do == "resolve_detached") return Promise.resolve({ ok: true, kind: "detached" });
    if (effect?.do == "deliver") {
      return Promise.resolve({ ok: true, kind: "prompt", text: effect.item.text, rawText: effect.item.rawText });
    }

    return new Promise<WaitResult>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (res: WaitResult) => {
        if (timer) clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
        if (this.waiterResolve === finish) this.waiterResolve = null;
        resolve(res);
      };
      const onAbort = () => {
        this.waiter = waiterStep(this.waiter, { on: "wait_cancel" }).state;
        finish({ ok: true, kind: "timeout" });
      };
      this.waiterResolve = finish;
      if (opts.signal) {
        if (opts.signal.aborted) return onAbort();
        opts.signal.addEventListener("abort", onAbort, { once: true });
      }
      if (opts.timeoutMs && opts.timeoutMs > 0) {
        timer = setTimeout(() => {
          this.waiter = waiterStep(this.waiter, { on: "wait_cancel" }).state;
          finish({ ok: true, kind: "timeout" });
        }, opts.timeoutMs);
      }
    });
  }

  async answer(): Promise<boolean> {
    return false;
  }

  /** Detaches the bridge cleanly WITHOUT killing the running terminal session. */
  async close(): Promise<void> {
    this.detach();
    this.markClosed(() => {
      this.clearWaiterWarn();
      this.tailer.stop();
      if (this.livenessTimer) clearInterval(this.livenessTimer);
      this.livenessTimer = null;
    });
  }

  private resolveWaiter(res: WaitResult): void {
    const fn = this.waiterResolve;
    this.waiterResolve = null;
    fn?.(res);
  }

  private clearWaiterWarn(): void {
    if (this.waiterWarnTimer) {
      clearTimeout(this.waiterWarnTimer);
      this.waiterWarnTimer = null;
    }
  }

  private scheduleWaiterWarn(): void {
    if (this.waiterWarnTimer || this.closed) return;
    const delay = this.opts.waiterWarnMs ?? 4_000;
    this.waiterWarnTimer = setTimeout(() => {
      this.waiterWarnTimer = null;
      if (this.closed || this.waiter.at != "open" || this.waiter.waiting || !this.waiter.queue.length) return;
      const id = this.opts.connectionId ? ` ${this.opts.connectionId}` : "";
      this.emit({
        t: "thinking",
        delta: `Waiting for this session to run \`erga-bridge wait${id}\` in the background…`,
      });
    }, delay);
  }

  private async checkAlive(): Promise<void> {
    if (this.closed) return;
    if (this.target.delivery != "antigravity") {
      if (this.target.pid && !this.io.isPidAlive(this.target.pid)) await this.close();
      return;
    }
    const st = await this.io.checkAntigravity(this.target);
    if (this.closed) return;
    if (st == "gone") {
      await this.close();
      return;
    }
    // A turn whose end the transcript didn't tell: a message for the agent would wait for it.
    this.idleChecks = st == "idle" && this.mirror.busy ? this.idleChecks + 1 : 0;
    if (this.idleChecks < 2) return;
    this.tailer.poke();
    if (this.mirror.busy) this.step({ on: "idle_check" });
    this.idleChecks = 0;
  }
}

export function createAttachedHandle(target: AttachTarget, opts: AttachedHandleOptions = {}): AttachedHandle {
  return new LiveAttachedHandle(target, opts);
}
