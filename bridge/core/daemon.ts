// Local Erga bridge daemon (~/.erga/state/bridge.sock): a single lightweight process
// managing shared YjsDiskSync document mirrors (~/.erga/docs/...) and standalone
// ACP agent sessions connected to Erga's native embedded chat pane.
//
// This file holds what is one for the daemon: its lock, its start and stop, its event log and what it saves. Its parts
// share it: the folders (daemon-folders.ts), the agents (daemon-agents.ts), its update of itself (daemon-updates.ts),
// and the socket that takes the commands (daemon-socket.ts).
//
// It saves the mounts and the agents in ~/.erga/state/bindings.json (mode 0600), so that the daemon after it (a restart,
// an update) brings them back: an agent resumes its session (`session/load`, `session/resume`, with `reconnect: true`).
// The event log (~/.erga/state/bridge.log) has each message, turn end, connect and disconnect, with its time and no
// message text.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  CLIENT_NAME,
  defaultOrigin,
  discoverAuth,
  ergaFetch,
  ergaHome,
  getAccessToken,
  isRemoteSession,
  normalizeOrigin,
  type PendingOAuthLoopback,
  startOAuthLoopback,
  stateDir,
} from "./auth.ts";
import { flagMessages } from "../attach/hook.ts";
import { Agents, copyNote } from "./daemon-agents.ts";
import { Folders, urlOf } from "./daemon-folders.ts";
import { acquireDaemonLock, appendEvent, copyIntoManaged, type DaemonLockHandle, unlinkSocketIfOwned } from "./daemon-io.ts";
import { type CommandServer, serveCommands } from "./daemon-socket.ts";
import type {
  AgentConnection,
  DaemonOptions,
  NeedsAuthResult,
  OpenDocumentRequest,
  OpenDocumentResult,
  PersistedState,
} from "./daemon-types.ts";
import { Updates } from "./daemon-updates.ts";
import { BRIDGE_VERSION, markCurrentHealthy } from "./updater.ts";

export class ErgaDaemon {
  readonly version: string;
  readonly home: string;
  readonly log: (line: string) => void;
  readonly folders: Folders;
  readonly agents: Agents;
  readonly updates: Updates;
  private pendingAuth = new Map<string, PendingOAuthLoopback>();
  private commands: CommandServer | null = null;
  private lock: DaemonLockHandle | null = null;
  private healthyTimer: ReturnType<typeof setTimeout> | null = null;
  private stopPromise: Promise<void> | null = null;
  private stopAbort = new AbortController();
  /** It stops because its process ends (stop). */
  exiting = false;

  constructor(readonly opts: DaemonOptions = {}) {
    this.version = opts.version ?? BRIDGE_VERSION;
    this.home = opts.home ?? ergaHome();
    this.log = opts.log ?? ((line) => console.error(`[erga-bridge] ${line}`));
    this.folders = new Folders(this);
    this.agents = new Agents(this);
    this.updates = new Updates(this);
  }

  /** It stops, or has: what waits ends, and nothing starts any more. */
  get stopping(): AbortSignal {
    return this.stopAbort.signal;
  }

  get stopped(): boolean {
    return this.stopping.aborted;
  }

  private bindingsPath(): string {
    return join(stateDir(this.home), "bindings.json");
  }

  /** Adds an event to the log (daemon-io.ts): what happened to which agent, never what a message says. */
  event(ev: string, conn?: Pick<AgentConnection, "id" | "agent" | "docId">, facts: Record<string, string | number | boolean> = {}): void {
    if (!this.ownsHome()) return;
    appendEvent(this.home, { ev, ...(conn ? { conn: conn.id, agent: conn.agent, doc: conn.docId } : {}), ...facts });
  }

  /**
   * True while the home is this daemon's: it holds the lock there. A daemon whose home moved away, or went to another
   * daemon, writes no state there (the log, bindings.json): a new daemon at that place keeps its own.
   */
  private ownsHome(): boolean {
    return this.lock?.isOwned() ?? false;
  }

  /** Acquires the exclusive single-instance daemon lock for `ERGA_HOME` (idempotent per instance). */
  acquireLock(): boolean {
    if (this.lock) {
      if (this.lock.isOwned()) return true;
      this.lock = null;
    }
    this.lock = acquireDaemonLock(this.home);
    return this.lock != null;
  }

  /** Marks startup healthy after 5 s and restores saved mounts & ACP connections; false if another daemon holds the lock. */
  async start(): Promise<boolean> {
    if (!this.acquireLock()) return false;
    this.healthyTimer = setTimeout(() => {
      if (this.ownsHome()) markCurrentHealthy(this.home);
    }, 5_000);
    this.event("start", undefined, { version: this.version, pid: process.pid });
    flagMessages(this.home, false);
    await this.restoreBindings();
    return true;
  }

  /** Takes commands on the local socket (daemon-socket.ts); false if another daemon holds the lock. */
  startSocket(): boolean {
    if (!this.acquireLock()) return false;
    this.commands ??= serveCommands(this);
    return true;
  }

  status() {
    return {
      ok: true,
      pid: process.pid,
      version: this.version,
      activeTurns: this.agents.turns,
      updateState: this.updates.state,
      connections: this.agents.status(),
      ...this.folders.status(),
    };
  }

  /** Opens/creates an Erga document and mounts its local Yjs room clone (optionally binding a standalone agent). */
  async openDocument(req: OpenDocumentRequest): Promise<OpenDocumentResult> {
    const origin = normalizeOrigin(req.origin || this.opts.defaultOrigin || defaultOrigin());
    if (!(await getAccessToken(origin, CLIENT_NAME, { interactive: false }))) {
      if (req.nonBlockingAuth) return await this.signIn(origin);
    }

    let docRef = req.document;
    if (req.create || !docRef) {
      const res = await ergaFetch(
        origin,
        CLIENT_NAME,
        "/api/tools/create_document",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...(req.title ? { title: req.title } : {}),
            ...(req.slug ? { slug: req.slug } : {}),
            ...(req.template ? { template: req.template } : {}),
          }),
        },
        { interactive: !req.nonBlockingAuth, log: this.log }
      );
      if (!res.ok) throw new Error(`Could not create Erga document (${res.status}): ${await res.text()}`);
      const created = (await res.json()) as { result?: { id?: string; address?: string } };
      docRef = created.result?.address || created.result?.id;
      if (!docRef) throw new Error("Server returned no document id.");
    }

    const mount = await this.folders.mount(origin, docRef, { interactive: !req.nonBlockingAuth });
    if (req.fromDir) {
      await copyIntoManaged(req.fromDir, mount.dir);
      await mount.sync.flush();
    }
    this.save();

    let connection: Extract<OpenDocumentResult, { ok: true }>["connection"];
    if (req.connect) {
      const bound = await this.agents.connect({
        origin,
        document: `/d/${mount.docId}`,
        agent: req.agent,
        acp: req.acp,
        label: req.label,
        cwd: req.cwd,
        model: req.model,
        autoApprove: req.autoApprove,
        attach: req.attach,
        nonBlockingAuth: req.nonBlockingAuth,
      });
      if (!bound.ok) return bound;
      const { id, agent, label, sessionId, threadId, waitCommand, next, hook } = bound;
      connection = { id, agent, label, sessionId, threadId, waitCommand, next, hook };
    }

    return {
      ok: true,
      origin,
      docId: mount.docId,
      url: urlOf(mount),
      dir: mount.dir,
      note: copyNote(mount),
      merged: mount.sync.merged,
      kept: mount.sync.kept,
      title: mount.title,
      files: mount.sync.paths(),
      ...(req.fromDir ? { copiedFrom: req.fromDir } : {}),
      ...(connection ? { connection } : {}),
    };
  }

  /** Starts a sign-in to `origin` in the person's browser, and says where: the command that asked does not wait for it. */
  async signIn(origin: string): Promise<NeedsAuthResult> {
    const auth = await discoverAuth(origin);
    if (isRemoteSession()) {
      return {
        ok: false,
        needsAuth: true,
        origin,
        verificationUri: origin,
        verificationUriComplete: origin,
        userCode: "",
        message: `Run \`erga-bridge login ${origin}\` in your terminal to sign in in your browser and paste the one-time code.`,
      };
    }
    let pending = this.pendingAuth.get(origin);
    if (!pending || pending.expiresAt <= Date.now() + 15_000) {
      pending?.close();
      pending = await startOAuthLoopback(origin, CLIENT_NAME, auth);
      this.pendingAuth.set(origin, pending);
      void pending
        .wait()
        .catch((e) => this.log(`oauth sign-in failed: ${e instanceof Error ? e.message : e}`))
        .finally(() => {
          if (this.pendingAuth.get(origin) === pending) this.pendingAuth.delete(origin);
        });
    }
    return {
      ok: false,
      needsAuth: true,
      origin,
      verificationUri: pending.authUrl,
      verificationUriComplete: pending.authUrl,
      userCode: "",
      message: `Open ${pending.authUrl} in your browser, approve sign-in, then retry.`,
    };
  }

  /** Synchronously unlinks bridge.sock and daemon.lock only if this daemon instance still owns them. */
  cleanupOwnedFiles(): void {
    const socket = this.commands?.identity;
    if (socket) unlinkSocketIfOwned(socket.path, socket);
    const lock = this.lock;
    this.lock = null;
    lock?.release();
  }

  /** `updating`: it stops to start again on a new version: Erga's panels say "Updating … connection…" meanwhile. */
  async stop(opts: { exiting?: boolean; updating?: boolean } = {}): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = (async () => {
      this.exiting = Boolean(opts.exiting);
      this.stopAbort.abort();
      this.event("stop");
      if (this.healthyTimer) {
        clearTimeout(this.healthyTimer);
        this.healthyTimer = null;
      }
      await this.agents.stop(opts.updating);
      await this.folders.stop(opts);
      for (const p of this.pendingAuth.values()) p.close();
      this.pendingAuth.clear();
      this.commands?.server.stop(true);
      this.cleanupOwnedFiles();
      this.commands = null;
    })();
    return this.stopPromise;
  }

  /** Saves what a restart brings back (bindings.json). */
  save(): void {
    if (!this.ownsHome()) return;
    const p = this.bindingsPath();
    try {
      mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
      const data: PersistedState = { mounts: this.folders.saved(), connections: this.agents.saved() };
      const tmp = `${p}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
      renameSync(tmp, p);
    } catch {
      /* best effort */
    }
  }

  /**
   * Brings back what the daemon before saved: first the attached agents (the person's agent pane says "Disconnected"
   * until each is back), then the mounts, then the agents that the bridge runs itself, which work in their mounts.
   */
  private async restoreBindings(): Promise<void> {
    const p = this.bindingsPath();
    if (!existsSync(p)) return;
    let saved: Partial<PersistedState> | null = null;
    try {
      saved = JSON.parse(readFileSync(p, "utf8")) as Partial<PersistedState>;
    } catch {
      return;
    }
    const agents = saved?.connections ?? [];
    this.folders.expect(saved?.mounts ?? []);
    await this.agents.restoreAttached(agents);
    if (this.stopped) return;
    await this.folders.restore();
    await this.agents.restoreOwn(agents);
  }
}
