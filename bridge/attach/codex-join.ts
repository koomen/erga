// A Codex that runs in a terminal, joined on its own app server: the terminal is one client of that server, and the
// bridge is one more (bridge/drivers/codex-app.ts, joinCodexApp). One session carries the pane's messages, the turns
// typed in the terminal, corrections, approvals and the news that Codex is gone. No terminal app is asked anything.
//
// Never starts a server and never loads a thread: a conversation that the shared server doesn't hold (a Codex started
// with --no-daemon, which has no server to join) is refused. Closing the terminal's window is no exit: the server
// keeps the conversation, and says nothing. The socket closing is the exit, unless the server is back with the
// conversation within REJOIN_MS (Codex restarts its server to update itself).
//
// Trap: with no `port`, this joins the real Codex of this machine. A test's daemon gives one (`codexPort`); the tests'
// preload refuses the real socket (tests/helpers/no-network.ts).
import { lstatSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { joinCodexApp, socketPort, type CodexPort } from "../drivers/codex-app.ts";
import { DriverEvents, type AgentHandle, type DriverEvent, type LocalAttachment, type Outcome } from "../drivers/stdio.ts";
import type { AttachTarget } from "./detect.ts";
import { PANE_TAG } from "./transcript.ts";

const REJOIN_MS = 10_000;

/** Codex's home when the attached session names none (no CODEX_HOME). */
const defaultCodexHome = (): string => join(homedir(), ".codex");

// `codex app-server --listen unix://` (also the default for `app-server proxy`). Only the owner's private socket.
function controlSocket(home = defaultCodexHome()): string | null {
  if (!isAbsolute(home)) return null;
  try {
    // Codex uses a symlink to a shorter private socket for long home paths on macOS.
    const dir = join(home, "app-server-control");
    const path = join(dir, "app-server-control.sock");
    if (/[:%?#\\\s]/.test(path)) return null;
    const uid = process.getuid?.();
    const parent = lstatSync(dir);
    if (parent.uid != uid || !parent.isDirectory() || parent.mode & 0o077) return null;
    const sock = statSync(path);
    return sock.uid == uid && sock.isSocket() && !(sock.mode & 0o077) ? path : null;
  } catch {
    return null;
  }
}

/** The shared app server of the target's Codex home, as one more client; null when it has none. */
function codexServerPort(target: Pick<AttachTarget, "codexHome">): CodexPort | null {
  const path = controlSocket(target.codexHome);
  return path ? socketPort(path) : null;
}

export interface JoinCodexOptions {
  /** The app server to join (tests give a scripted one). */
  readonly port?: (target: AttachTarget) => CodexPort | null;
  readonly rejoinMs?: number;
  readonly log?: (line: string) => void;
}

const NO_SERVER =
  "This Codex has no shared server to join, so Erga can't connect to it. Start Codex without --no-daemon, or pass `--new` to start a separate agent.";

class JoinedCodex extends DriverEvents implements AgentHandle {
  readonly models = [] as const;
  readonly model = null;
  closed = false;
  private busy = false;
  /** Ends when the server that went away is back with the conversation, or the session has closed. */
  private back: Promise<void> = Promise.resolve();
  private stops: (() => void)[] = [];
  private closeListeners = new Set<() => void>();

  constructor(
    readonly target: AttachTarget,
    private session: AgentHandle,
    private readonly opts: JoinCodexOptions
  ) {
    super();
    this.wire();
  }

  get sessionId(): string {
    return this.target.sessionId;
  }

  private wire(): void {
    const session = this.session;
    this.stops = [
      session.onEvent((ev) => {
        if (ev.t == "busy") this.busy = ev.busy;
        this.emit(ev);
      }),
      session.onClose(() => void (this.back = this.lost(session))),
    ];
  }

  /** The server went away: the turn that ran is over for the pane, and the conversation is looked for once more. */
  private async lost(session: AgentHandle): Promise<void> {
    if (this.closed || session !== this.session) return;
    for (const stop of this.stops.splice(0)) stop();
    if (this.busy) {
      this.busy = false;
      this.emit({ t: "busy", busy: false });
      this.emit({ t: "turn_done" });
    }
    const until = Date.now() + (this.opts.rejoinMs ?? REJOIN_MS);
    while (!this.closed && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 250));
      const again = await openJoin(this.target, this.opts).catch(() => null);
      if (!again) continue;
      if (this.closed) return void again.close();
      this.session = again;
      this.wire();
      return;
    }
    await this.close();
  }

  /** A turn that runs already is news to a listener that comes after its start (the join is inside one, mostly). */
  override onEvent(listener: (ev: DriverEvent) => void): () => void {
    const stop = super.onEvent(listener);
    if (this.busy) listener({ t: "busy", busy: true });
    return stop;
  }

  /** A message sent while the server is away waits for it: it goes to the conversation, or fails with the session. */
  async prompt(input: { text: string; rawText?: string; attachments?: readonly LocalAttachment[] }): Promise<void> {
    await this.back;
    return this.session.prompt({ text: `${PANE_TAG} ${(input.rawText ?? input.text).trim()}`.trim(), attachments: input.attachments });
  }

  async notify(text: string): Promise<void> {
    await this.back;
    return this.session.prompt({ text });
  }

  steer(input: { id: string; text: string; attachments?: readonly LocalAttachment[] }): Promise<Outcome> {
    if (!input.text.trim() && !input.attachments?.length) return Promise.resolve({ ok: false, reason: "say something" });
    return this.session.steer!({ ...input, text: `${PANE_TAG} ${input.text.trim()}`.trim() });
  }

  answer(callId: string, approve: boolean): Promise<boolean> {
    return this.session.answer(callId, approve);
  }

  onClose(fn: () => void): () => void {
    this.closeListeners.add(fn);
    return () => this.closeListeners.delete(fn);
  }

  /** Leaves the conversation. Codex and its terminal run on. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const stop of this.stops.splice(0)) stop();
    await this.session.close().catch(() => {});
    for (const fn of [...this.closeListeners]) fn();
  }
}

async function openJoin(target: AttachTarget, opts: JoinCodexOptions): Promise<AgentHandle> {
  const port = (opts.port ?? codexServerPort)(target);
  if (!port) throw new Error(NO_SERVER);
  try {
    return await joinCodexApp(port, target.sessionId, opts.log);
  } catch (e) {
    opts.log?.(`codex join ${target.sessionId} refused: ${e instanceof Error ? e.message : e}`);
    throw new Error(NO_SERVER);
  }
}

/** Joins the target's conversation on its Codex's own app server, or refuses: never starts or loads anything. */
export async function joinCodex(target: AttachTarget, opts: JoinCodexOptions = {}): Promise<AgentHandle> {
  return new JoinedCodex(target, await openJoin(target, opts), opts);
}
