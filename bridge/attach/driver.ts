// Live attached-session driver (`createAttachedHandle`): implements `AgentHandle`
// against an ALREADY-RUNNING terminal agent (Claude Code, Antigravity, or Codex)
// without spawning an ACP subprocess.
//
// - Inbound delivery: `hc send` (Claude Code in hc), `agy agentapi send-message`
//   (Antigravity), `codex queue --thread` (Codex), or `erga-bridge wait` fallback
//   (Claude Code outside hc). A busy Codex steer goes only to its owning local app server.
// - Outbound mirror: live O(new-bytes) JSONL transcript tailer (`transcript.ts`)
//   mirroring BOTH pane-originated turns and terminal-typed turns, plus explicit
//   `erga-bridge reply` fallback.
// - Detach (`close()`): stops tailer + liveness poller + wakes any waiter with
//   `detached`, NEVER kills the running terminal process.

import type { watch } from "node:fs";
import { isPidAlive, withoutHcTerminalIdentity } from "../core/daemon-io.ts";
import { attachmentNote, DriverEvents, type AgentHandle, type LocalAttachment } from "../drivers/stdio.ts";
import { probeHcTerminal, resolveTranscriptPath, type AttachTarget, type HcTerminalInfo } from "./detect.ts";
import { codexControl, codexStillOpen } from "./codex-steer.ts";
import { INITIAL_MIRROR_STATE, mirrorStep, TranscriptTailer, type MirrorState, type MirrorInput } from "./transcript.ts";

// ---------------------------------------------------------------- pure waiter state machine

export interface QueuedPanePrompt {
  readonly text: string;
  readonly rawText: string;
}

export type WaiterState =
  | { readonly at: "open"; readonly queue: readonly QueuedPanePrompt[]; readonly waiting: boolean }
  | { readonly at: "detached" };

export type WaiterEvent =
  | { readonly on: "prompt"; readonly item: QueuedPanePrompt }
  | { readonly on: "wait_start" }
  | { readonly on: "wait_cancel" }
  | { readonly on: "detach" };

export type WaiterEffect = { readonly do: "deliver"; readonly item: QueuedPanePrompt } | { readonly do: "resolve_detached" };

export const INITIAL_WAITER_STATE: WaiterState = { at: "open", queue: [], waiting: false };

/** Pure state machine coordinating pane prompts with `erga-bridge wait` long-poll callers. */
export function waiterStep(state: WaiterState, ev: WaiterEvent): { readonly state: WaiterState; readonly effect: WaiterEffect | null } {
  if (state.at == "detached") {
    return { state, effect: ev.on == "wait_start" ? { do: "resolve_detached" } : null };
  }
  switch (ev.on) {
    case "prompt":
      if (state.waiting) {
        return { state: { at: "open", queue: state.queue, waiting: false }, effect: { do: "deliver", item: ev.item } };
      }
      return { state: { at: "open", queue: [...state.queue, ev.item], waiting: false }, effect: null };
    case "wait_start":
      if (state.queue.length) {
        const [item, ...rest] = state.queue;
        return { state: { at: "open", queue: rest, waiting: false }, effect: { do: "deliver", item } };
      }
      return { state: { at: "open", queue: [], waiting: true }, effect: null };
    case "wait_cancel":
      return { state: { at: "open", queue: state.queue, waiting: false }, effect: null };
    case "detach":
      return { state: { at: "detached" }, effect: state.waiting ? { do: "resolve_detached" } : null };
  }
}

export type WaitResult =
  | { readonly ok: true; readonly kind: "prompt"; readonly text: string; readonly rawText: string }
  | { readonly ok: true; readonly kind: "detached" }
  | { readonly ok: true; readonly kind: "timeout" };

// ---------------------------------------------------------------- prompt formatting

/** Formats a pane message concisely for delivery into a live interactive terminal session. */
export function formatPanePrompt(input: { rawText: string; attachments?: readonly LocalAttachment[] }): string {
  const body = input.rawText.trim();
  const parts: string[] = [body ? `[erga-pane] ${body}` : "[erga-pane]"];
  if (input.attachments?.length) {
    for (const att of input.attachments) {
      parts.push(attachmentNote(att));
    }
  }
  return parts.join("\n\n");
}

// ---------------------------------------------------------------- injectable IO

export interface AttachIO {
  sendHc(terminalId: string, text: string, hcSocket?: string, working?: boolean): Promise<void>;
  sendAntigravity(target: AttachTarget, text: string): Promise<void>;
  sendCodex(target: AttachTarget, text: string): Promise<void>;
  probeHc(terminalId: string, hcSocket?: string): Promise<HcTerminalInfo | null>;
  checkAntigravity(target: AttachTarget): Promise<"running" | "idle" | "gone">;
  isPidAlive(pid: number): boolean;
}

/** Environment for `hc send`: strips inherited terminal identity so `hc` never labels pane messages `<hc from="...">`. */
export function hcSendEnv(baseEnv: Readonly<Record<string, string | undefined>> = process.env, hcSocket?: string): Record<string, string> {
  return withoutHcTerminalIdentity(baseEnv, hcSocket ? { HC_TERMINAL_SOCKET: hcSocket } : undefined);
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

// hc send can fail after pasting. Only an explicit refusal proves nothing reached Claude.
function hcFailure(err: unknown): "starting" | "refused" | "unknown" {
  if (!(err instanceof Error)) return "unknown";
  try {
    const { error } = JSON.parse(err.message);
    if (error.kind === "status_mismatch" || error.kind === "blocked") return "refused";
    if (error.hint?.startsWith("nothing was typed")) return error.message?.includes("still starting") ? "starting" : "refused";
  } catch {
    /* No structured receipt. */
  }
  return "unknown";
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
  async sendHc(terminalId, text, hcSocket, working) {
    await runCliSend(
      ["hc", "send", ...(working ? ["--if", "working"] : []), terminalId, text],
      process.cwd(),
      hcSendEnv(process.env, hcSocket)
    );
  },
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
  async sendCodex(target, text) {
    const bin = process.env.CODEX_BIN || "codex";
    await runCliSend(
      [bin, "queue", "--thread", target.sessionId, "--message", text],
      target.cwd,
      withoutHcTerminalIdentity(process.env, target.codexHome ? { CODEX_HOME: target.codexHome } : undefined)
    );
  },
  probeHc: (terminalId, hcSocket) => probeHcTerminal(terminalId, { hcSocket }),
  checkAntigravity: (target) => checkLiveAntigravityState(target),
  isPidAlive,
};

// ---------------------------------------------------------------- AttachedHandle

export interface AttachedHandle extends AgentHandle {
  readonly attached: true;
  readonly target: AttachTarget;
  recoverTurn(): Promise<void>;
  /** Long-polls for the next pane prompt (for `erga-bridge wait` fallback mode). */
  waitNext(opts?: { signal?: AbortSignal; timeoutMs?: number }): Promise<WaitResult>;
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
  private sawBlocked = false;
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
      onLine: (raw) => this.apply({ on: "line", agent: target.agent, raw }),
      watch: opts.watch,
    });
    this.tailer.start();
    if (
      (target.agent == "claude-code" && target.delivery == "hc" && target.hcTerminalId) ||
      (target.agent == "antigravity" && target.delivery == "antigravity")
    ) {
      this.steer = async ({ id, text, attachments }) => {
        if (!text.trim() && !attachments?.length) return { ok: false, reason: "say something" };
        const turn = this.mirror.finished;
        const running = () => {
          this.pokeTranscript();
          return !this.closed && this.mirror.busy && turn === this.mirror.finished;
        };
        const idle = { ok: false, reason: "no turn is running" } as const;
        if (!running()) return idle;
        const hc = target.delivery === "hc" ? target.hcTerminalId : undefined;
        const probe = () => (hc ? this.io.probeHc(hc, target.hcSocket) : null);
        const before = await probe();
        if (hc ? before?.statusState !== "working" : (await this.io.checkAntigravity(target)) !== "running") return idle;
        if (!running()) return idle;
        const pending = { id, text: formatPanePrompt({ rawText: text, attachments }) };
        this.mirror = { ...this.mirror, steers: [...this.mirror.steers, pending].slice(-16) };
        try {
          if (hc) {
            const send = () => this.io.sendHc(hc, pending.text, target.hcSocket, true);
            try {
              await send();
            } catch (e) {
              // hc refuses an animating terminal during startup. Retry only its explicit no-input verdict,
              // and only if both hc and the transcript still name the same running turn.
              if (hcFailure(e) !== "starting") throw e;
              const now = await probe();
              if (
                before?.turn == null ||
                before.pid == null ||
                now?.turn !== before.turn ||
                now.pid !== before.pid ||
                now.statusState !== "working" ||
                !running()
              )
                throw e;
              await send();
            }
          } else await this.io.sendAntigravity(target, pending.text);
          return { ok: true, ...(this.mirror.steers.includes(pending) ? { waiting: true } : {}) };
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          if (!hc || hcFailure(err) === "unknown") return { ok: false, unconfirmed: true, reason };
          this.mirror = { ...this.mirror, steers: this.mirror.steers.filter((s) => s !== pending) };
          return { ok: false, reason: "the terminal declined the message" };
        }
      };
    }
    if (target.agent == "codex" && target.delivery == "codex") {
      this.steer = async ({ id, text, attachments }) => {
        const turn = this.mirror.codexTurn;
        if (this.closed || !turn) return { ok: false, reason: "no attached Codex turn to steer. Try again when the turn ends" };
        if (!text.trim() && !attachments?.length) return { ok: false, reason: "say something" };
        const delivered = formatPanePrompt({ rawText: text, attachments });
        // Register before sending so an immediate echo is hidden. A refusal releases only its own entry.
        const pending = { id, text: delivered };
        const result = await codexControl(target, {
          op: "steer",
          turn: turn.id,
          id,
          text: delivered,
          beforeSend: () => {
            const active = this.mirror.codexTurn;
            if (this.closed || active?.id != turn.id) return false;
            this.mirror = { ...this.mirror, codexTurn: { ...active, steers: [...active.steers, pending] } };
            return true;
          },
        });
        const current = this.mirror.codexTurn;
        if (!result.ok && !result.unconfirmed && current?.id == turn.id) {
          this.mirror = { ...this.mirror, codexTurn: { ...current, steers: current.steers.filter((s) => s !== pending) } };
        }
        return result.ok && current?.steers.includes(pending) ? { ok: true, waiting: true } : result;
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

  /** The tailer skips existing history, including the start of a turn already in progress. */
  async recoverTurn(): Promise<void> {
    if (this.target.delivery != "codex") return;
    await codexControl(this.target, {
      op: "inspect",
      active: (id) => {
        this.pokeTranscript();
        this.apply({ on: "codex_active", id });
      },
    });
  }

  private apply(input: MirrorInput): void {
    if (this.closed) return;
    this.idleChecks = 0;
    const res = mirrorStep(this.mirror, input);
    this.mirror = res.state;
    for (const ev of res.events) this.emit(ev);
  }

  pokeTranscript(): void {
    this.tailer.poke();
  }

  explicitReply(text: string): void {
    if (this.closed) return;
    const res = mirrorStep(this.mirror, { on: "explicit_reply", text });
    this.mirror = res.state;
    for (const ev of res.events) this.emit(ev);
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
    const next = mirrorStep(this.mirror, { on: "pane_prompt", deliveredText, rawText });
    this.mirror = next.state;
    for (const ev of next.events) this.emit(ev);
    this.idleChecks = 0;

    if (this.target.delivery == "waiter") {
      const step = waiterStep(this.waiter, { on: "prompt", item: { text: deliveredText, rawText } });
      this.waiter = step.state;
      if (step.effect?.do == "deliver") {
        this.clearWaiterWarn();
        this.resolveWaiter({ ok: true, kind: "prompt", text: step.effect.item.text, rawText: step.effect.item.rawText });
      } else {
        this.scheduleWaiterWarn();
      }
      return;
    }

    try {
      if (this.target.delivery == "hc") {
        if (!this.target.hcTerminalId) throw new Error("Missing hc terminal id.");
        await this.io.sendHc(this.target.hcTerminalId, deliveredText, this.target.hcSocket);
      } else if (this.target.delivery == "antigravity") {
        await this.io.sendAntigravity(this.target, deliveredText);
      } else if (this.target.delivery == "codex") {
        await this.io.sendCodex(this.target, deliveredText);
      }
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      this.opts.log?.(`attach prompt delivery failed (${this.target.delivery}): ${detail}`);
      this.emit({ t: "error", text: `Could not deliver message to ${this.target.label}: ${detail}` });
      const done = mirrorStep(this.mirror, { on: "idle_check" });
      this.mirror = done.state;
      for (const ev of done.events) this.emit(ev);
      // Verify whether the terminal actually exited so the pane flips to the disconnected banner promptly.
      await this.checkAlive();
    }
  }

  waitNext(opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<WaitResult> {
    if (this.closed) return Promise.resolve({ ok: true, kind: "detached" });
    if (opts.signal?.aborted) return Promise.resolve({ ok: true, kind: "timeout" });
    this.clearWaiterWarn();
    // Replace any stale previous waiter so only one active waiter listens at a time.
    if (this.waiterResolve) {
      this.resolveWaiter({ ok: true, kind: "timeout" });
    }
    const step = waiterStep(this.waiter, { on: "wait_start" });
    this.waiter = step.state;
    if (step.effect?.do == "resolve_detached") return Promise.resolve({ ok: true, kind: "detached" });
    if (step.effect?.do == "deliver") {
      return Promise.resolve({ ok: true, kind: "prompt", text: step.effect.item.text, rawText: step.effect.item.rawText });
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
    this.markClosed(() => {
      this.clearWaiterWarn();
      this.tailer.stop();
      if (this.livenessTimer) clearInterval(this.livenessTimer);
      this.livenessTimer = null;
      const step = waiterStep(this.waiter, { on: "detach" });
      this.waiter = step.state;
      if (step.effect?.do == "resolve_detached") this.resolveWaiter({ ok: true, kind: "detached" });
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
    let idle = false;
    if (this.target.hcTerminalId) {
      const info = await this.io.probeHc(this.target.hcTerminalId, this.target.hcSocket);
      if (this.closed) return;
      if (!info || info.state != "live" || info.exitCode != null) {
        if (!(await codexStillOpen(this.target))) await this.close();
        return;
      }
      if (info.statusState == "blocked") {
        if (!this.sawBlocked) {
          this.sawBlocked = true;
          this.emit({ t: "thinking", delta: "Waiting for approval in terminal…" });
        }
      } else {
        this.sawBlocked = false;
      }
      idle = this.target.delivery == "hc" && (info.statusState == "idle" || info.statusState == "done");
    }

    if (this.target.delivery == "antigravity") {
      const st = await this.io.checkAntigravity(this.target);
      if (this.closed) return;
      if (st == "gone") {
        await this.close();
        return;
      }
      idle = st == "idle";
    }
    // A turn whose end the transcript didn't tell: a message for the agent would wait for it.
    this.idleChecks = idle && this.mirror.busy ? this.idleChecks + 1 : 0;
    if (this.idleChecks >= 2) {
      this.tailer.poke();
      if (this.mirror.busy) {
        const done = mirrorStep(this.mirror, { on: "idle_check" });
        this.mirror = done.state;
        for (const ev of done.events) this.emit(ev);
      }
      this.idleChecks = 0;
    }
    if (this.target.delivery == "antigravity") return;

    if (this.target.pid && !this.io.isPidAlive(this.target.pid) && (!this.target.hcTerminalId || !(await codexStillOpen(this.target)))) {
      await this.close();
    }
  }
}

export function createAttachedHandle(target: AttachTarget, opts: AttachedHandleOptions = {}): AttachedHandle {
  return new LiveAttachedHandle(target, opts);
}
