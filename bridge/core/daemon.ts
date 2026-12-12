// Local Erga bridge daemon (~/.erga/state/bridge.sock): a single lightweight process
// managing shared YjsDiskSync document mirrors (~/.erga/docs/...) and standalone
// ACP agent sessions connected to Erga's native embedded chat pane.
//
// Responsibilities:
// 1. Mount Erga documents locally via YjsDiskSync (shared across all agents). Only `unmount` removes a mount's
//    folder, after a last sync, to ~/.erga/trash/ (`unmountDocument`); a stop, a crash or a lost connection leaves it.
//    A mount whose folder is gone, replaced or unreadable is lost (`syncProblem`; yjs-sync.ts, `rooted`): its sync
//    stops and says so, and nothing is removed: no file in the document, no folder, no record of the last sync.
// 2. Spawn and bridge any standalone ACP agent (Antigravity, Claude Code, Codex,
//    Pi, Gemini CLI, OpenCode, or custom `--acp "<cmd>"`) over /api/agent/bridge.
// 3. Inject `erga-bridge mcp` into every ACP session via standard `mcpServers`.
// 4. Persist active mounts & ACP sessions in ~/.erga/state/bindings.json (mode 0600)
//    so turn-safe <200 ms self-updates restart at idle and resume sessions via
//    `session/load` / `session/resume` with `reconnect: true`.
// 5. Keep the event log (~/.erga/state/bridge.log): each message, turn end, connect
//    and disconnect, with its time and no message text.

import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { realpath, rm } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import type { ToBridge } from "../../contracts/bridge/protocol.ts";
import { formatProblemNotice } from "../../shared/problem-hold.ts";
import { attachConnectionId, canRestoreAttachedTarget, sanitizeAttachForDisk } from "../attach/detect.ts";
import { createAttachedHandle, defaultAttachIO, type AttachedHandle } from "../attach/driver.ts";
import { createAcpDriver } from "../drivers/acp.ts";
import { detectAgents, resolveAgentPreset } from "../drivers/presets.ts";
import type { AgentDriver, AgentHandle, DriverEvent, McpServerSpec } from "../drivers/stdio.ts";
import {
  defaultOrigin,
  discoverAuth,
  ergaFetch,
  ergaHome,
  getAccessToken,
  isRemoteSession,
  normalizeOrigin,
  startOAuthLoopback,
  stateDir,
  type PendingOAuthLoopback,
} from "./auth.ts";
import { ErgaBridgeClient } from "./bridge-client.ts";
import {
  acquireDaemonLock,
  appendEvent,
  buildPromptText,
  buildSystemPrompt,
  copyIntoManaged,
  cwdUsers,
  daemonSocketPath,
  localCopyNote,
  moveToTrash,
  resolveDocument,
  safeCwd,
  saveAttachmentsToDisk,
  unlinkSocketIfOwned,
  type DaemonLockHandle,
  type FileIdentity,
} from "./daemon-io.ts";
import {
  BRIDGE_VERSION,
  downloadAndSwap,
  fetchUpdateManifest,
  markCurrentHealthy,
  readPinnedOrigin,
  updateStep,
  type UpdateManifest,
  type UpdateState,
} from "./updater.ts";
import { PROBLEMS_FILE } from "./problems.ts";
import type {
  AgentConnection,
  ConnectAgentRequest,
  ConnectAgentResult,
  DaemonOptions,
  MountedDoc,
  NeedsAuthResult,
  OpenDocumentRequest,
  OpenDocumentResult,
  PersistedMount,
  PersistedState,
  UnmountResult,
} from "./daemon-types.ts";
import { retryStep, type Failing, type RetryEvent } from "./mount-retry.ts";
import { stamp, YjsDiskSync, type SyncProblem } from "./yjs-sync.ts";
import { managedBaseDir, managedDocDir } from "./doc-paths.ts";

const CLIENT_NAME = "Erga Bridge";

const mountKey = (origin: string, docId: string) => `${origin}\n${docId}`;
/** How many saved mounts a start restores at once. */
const MOUNTS_AT_ONCE = 3;
const hostSlug = () =>
  hostname()
    .replace(/[^a-zA-Z0-9-]+/g, "")
    .slice(0, 16) || "local";

const urlOf = (m: MountedDoc) => `${m.origin}/${m.owner}/${m.slug}`;
const mountRef = (m?: MountedDoc) => (m ? { title: m.title, url: urlOf(m), dir: m.dir } : undefined);
/** What a mounted document's copy is and how to use it (daemon-io.ts, LOCAL_COPY_RULES), with its folder. */
const copyNote = (m: MountedDoc) => localCopyNote({ title: m.title, url: urlOf(m), dir: m.dir });

export class ErgaDaemon {
  private readonly version: string;
  private readonly home: string;
  private readonly log: (line: string) => void;
  private mounts = new Map<string, MountedDoc>();
  private openingMounts = new Map<string, Promise<MountedDoc>>();
  /** The saved mounts that a start still restores: they stay in bindings.json meanwhile (a restart then loses none). */
  private restoring: PersistedMount[] = [];
  /** The saved mounts that failed to come back (mount-retry.ts), by mountKey: each is tried again, and stays saved. */
  private failing = new Map<string, { mount: PersistedMount; state: Failing; timer?: ReturnType<typeof setTimeout> }>();
  private connections = new Map<string, AgentConnection>();
  private pendingAuth = new Map<string, PendingOAuthLoopback>();
  private updateState: UpdateState;
  private activeTurns = 0;
  private server: ReturnType<typeof Bun.serve> | null = null;
  private lock: DaemonLockHandle | null = null;
  private socketIdentity: ({ path: string } & FileIdentity) | null = null;
  private healthyTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private stopExiting = false;
  private stopPromise: Promise<void> | null = null;
  private stopAbort = new AbortController();

  constructor(private readonly opts: DaemonOptions = {}) {
    this.version = opts.version ?? BRIDGE_VERSION;
    this.home = opts.home ?? ergaHome();
    this.log = opts.log ?? ((line) => console.error(`[erga-bridge] ${line}`));
    this.updateState = { at: "idle", version: this.version };
  }

  private bindingsPath(): string {
    return join(stateDir(this.home), "bindings.json");
  }

  /** Adds an event to the log (daemon-io.ts): what happened to which agent, never what a message says. */
  private event(
    ev: string,
    conn?: Pick<AgentConnection, "id" | "agent" | "docId">,
    facts: Record<string, string | number | boolean> = {}
  ): void {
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
    await this.restoreBindings();
    return true;
  }

  /** Starts the local Unix socket RPC server (~/.erga/state/bridge.sock, mode 0600); false if another daemon holds the lock. */
  startSocket(): boolean {
    if (!this.acquireLock()) return false;
    if (this.server) return true;
    const sock = daemonSocketPath(this.home);
    mkdirSync(dirname(sock), { recursive: true, mode: 0o700 });
    // Only this user reads the bridge's folder: it holds the sign-ins, and the documents' copies.
    for (const dir of [this.home, dirname(sock)]) {
      try {
        chmodSync(dir, 0o700);
      } catch {
        /* best effort */
      }
    }
    // Bind a private temp socket path, chmod 0600, then atomically rename into place so
    // Bun's internal server.stop() unlink can never unlink another daemon's live bridge.sock.
    const tmpSock = join(dirname(sock), `.s${crypto.randomUUID().slice(0, 8)}`);
    let server: ReturnType<typeof Bun.serve> | null = null;
    try {
      server = Bun.serve({
        unix: tmpSock,
        fetch: async (req) => {
          const url = new URL(req.url);
          try {
            if (url.pathname == "/status") return Response.json(this.status());
            if (url.pathname == "/agents") return Response.json({ ok: true, agents: detectAgents() });
            if (url.pathname == "/open" && req.method == "POST") {
              return Response.json(await this.openDocument((await req.json()) as OpenDocumentRequest));
            }
            if (url.pathname == "/connect" && req.method == "POST") {
              return Response.json(await this.connectAgent((await req.json()) as ConnectAgentRequest));
            }
            if (url.pathname == "/disconnect" && req.method == "POST") {
              const body = (await req.json().catch(() => ({}))) as { id?: string; doc?: string; origin?: string };
              return Response.json(await this.disconnectByFilter(body));
            }
            if (url.pathname == "/wait" && req.method == "POST") {
              const body = (await req.json().catch(() => ({}))) as { id?: string; timeoutMs?: number };
              return Response.json(await this.waitAttachedPrompt(body.id, { signal: req.signal, timeoutMs: body.timeoutMs }));
            }
            if (url.pathname == "/reply" && req.method == "POST") {
              const body = (await req.json()) as { id?: string; text?: string };
              return Response.json(this.replyAttached(body.id, String(body.text ?? "")));
            }
            if (url.pathname == "/unmount" && req.method == "POST") {
              const body = (await req.json()) as { origin?: string; docId: string };
              return Response.json(await this.unmountDocument(body.docId, body.origin));
            }
            if (url.pathname == "/auth/start" && req.method == "POST") {
              const body = (await req.json()) as { origin?: string };
              const origin = normalizeOrigin(body.origin || this.opts.defaultOrigin || defaultOrigin());
              return Response.json(await this.beginNonBlockingAuth(origin));
            }
            if (url.pathname == "/update" && req.method == "POST") {
              const body = (await req.json().catch(() => ({}))) as { checkOnly?: boolean };
              return Response.json(await this.checkForUpdate(Boolean(body.checkOnly)));
            }
            if (url.pathname == "/stop" && req.method == "POST") {
              setTimeout(() => void this.stop({ exiting: true }).then(() => process.exit(0)), 50);
              return Response.json({ ok: true });
            }
            return Response.json({ ok: false, error: "Not found" }, { status: 404 });
          } catch (e) {
            return Response.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, { status: 500 });
          }
        },
      });
      try {
        chmodSync(tmpSock, 0o600);
      } catch {
        /* best effort */
      }
      const st = lstatSync(tmpSock);
      renameSync(tmpSock, sock);
      this.server = server;
      this.socketIdentity = { path: sock, dev: st.dev, ino: st.ino };
      return true;
    } catch (e) {
      server?.stop(true);
      rmSync(tmpSock, { force: true });
      throw e;
    }
  }

  status() {
    return {
      ok: true,
      pid: process.pid,
      version: this.version,
      activeTurns: this.activeTurns,
      updateState: this.updateState,
      connections: [...this.connections.values()].map((c) => ({
        id: c.id,
        origin: c.origin,
        agent: c.agent,
        label: c.label,
        docId: c.docId,
        cwd: c.cwd,
        sessionId: c.handle.sessionId,
        threadId: c.threadId,
        ...(c.attached ? { attached: true, delivery: c.attach?.delivery } : {}),
        connected: c.client.connected,
        busy: c.busy,
      })),
      mounts: [...this.mounts.values()].map((m) => ({
        origin: m.origin,
        docId: m.docId,
        url: urlOf(m),
        dir: m.dir,
        title: m.title,
        merged: m.sync.merged,
        kept: m.sync.kept,
      })),
      failing: [...this.failing.values()].map((f) => ({ origin: f.mount.origin, docId: f.mount.docId, ...f.state })),
    };
  }

  /** The agents that work on `docId` of `origin`. */
  private agentsOn(origin: string, docId: string): AgentConnection[] {
    return [...this.connections.values()].filter((c) => c.origin == origin && c.docId == docId);
  }

  /** An event of a saved mount that did not come back (mount-retry.ts): its new state, and what that asks for. */
  private retryMount(m: PersistedMount, ev: RetryEvent): void {
    if (this.stopped) return;
    const key = mountKey(m.origin, m.docId);
    const was = this.failing.get(key);
    clearTimeout(was?.timer);
    const { state, effects } = retryStep(was?.state ?? null, ev, this.opts.mountRetryMs);
    const now: { mount: PersistedMount; state: Failing; timer?: ReturnType<typeof setTimeout> } | undefined = state
      ? { mount: m, state }
      : undefined;
    if (now) this.failing.set(key, now);
    else this.failing.delete(key);
    for (const f of effects) {
      if (f.do == "retry") {
        this.event("mount_retry", undefined, { doc: m.docId, tries: state!.tries, waitMs: f.after, why: state!.why });
        now!.timer = setTimeout(() => {
          if (this.stopped) return;
          void this.ensureMount(m.origin, `/d/${m.docId}`, { interactive: false }).then(
            () => this.retryMount(m, { on: "mounted" }),
            (error) => this.retryMount(m, { on: "failed", error, at: Date.now() })
          );
        }, f.after);
      } else if (f.do == "tell") {
        for (const c of this.agentsOn(m.origin, m.docId)) c.client.sendEvent(m.docId, { t: "error", text: f.text });
      } else {
        this.event("mount_gone", undefined, { doc: m.docId, status: f.status });
        this.restoring = this.restoring.filter((r) => r != m);
        this.persistBindings();
      }
    }
  }

  private async ensureMount(origin: string, docRef: string, opts: { interactive?: boolean } = {}): Promise<MountedDoc> {
    const t0 = performance.now();
    const meta = await resolveDocument(origin, CLIENT_NAME, docRef, { interactive: opts.interactive ?? false });
    const key = mountKey(origin, meta.id);
    const existing = this.mounts.get(key);
    if (existing) return existing;
    let pending = this.openingMounts.get(key);
    if (!pending) {
      pending = (async () => {
        const dir = managedDocDir(this.home, origin, meta.owner, meta.slug);
        const base = managedBaseDir(this.home, origin, meta.owner, meta.slug);
        const sync = new YjsDiskSync({
          origin,
          docId: meta.id,
          dir,
          base,
          token: async () => {
            const t = await getAccessToken(origin, CLIENT_NAME, { interactive: opts.interactive ?? false, log: this.log });
            if (!t) throw new Error(`No token for ${origin}`);
            return t;
          },
          log: this.log,
          watch: this.opts.watch,
          problemHoldMs: this.opts.problemHoldMs,
          pollEveryMs: this.opts.pollEveryMs,
          onProblem: (problem) => void this.syncProblem(origin, meta.id, problem),
          onCodeProblem: (notice) => void this.deliverProblemNotice(origin, meta.id, notice),
        });
        await sync.start().catch((e) => {
          this.event("mount_failed", undefined, {
            doc: meta.id,
            ms: Math.round(performance.now() - t0),
            why: String(e instanceof Error ? e.message : e).slice(0, 200),
          });
          throw e;
        });
        // (How long each mount took, and where: the log is the only place it shows, the daemon's output goes nowhere.)
        this.event("mount", undefined, { doc: meta.id, ms: Math.round(performance.now() - t0), ...sync.took });
        if (this.stopped) {
          await sync.stop({ exiting: this.stopExiting }).catch(() => {});
          throw new Error("Daemon stopped");
        }
        if (sync.merged.length || sync.kept.length) {
          this.event("mount_offline", undefined, { doc: meta.id, merged: sync.merged.length, kept: sync.kept.length });
        }
        const m: MountedDoc = { origin, docId: meta.id, owner: meta.owner, slug: meta.slug, title: meta.title, dir, base, sync };
        this.mounts.set(key, m);
        return m;
      })().finally(() => this.openingMounts.delete(key));
      this.openingMounts.set(key, pending);
    }
    return pending;
  }

  /**
   * What a mount's sync did not do (yjs-sync.ts): the log and the panel say so. A lost mount is no unmount: it leaves
   * the list and its agents end (they work in the folder), and nothing is removed.
   */
  private async syncProblem(origin: string, docId: string, problem: SyncProblem): Promise<void> {
    this.event(problem.kind, undefined, { doc: docId });
    const agents = this.agentsOn(origin, docId);
    for (const c of agents) c.client.sendEvent(docId, { t: "error", text: problem.text });
    if (problem.kind != "mount_lost") return;
    this.mounts.delete(mountKey(origin, docId));
    for (const c of agents) await this.disconnectAgent(c.id);
    this.persistBindings();
  }

  /** Relays a persisted save/runtime problem notice into connected agent sessions bound to `(origin, docId)`. */
  private async deliverProblemNotice(origin: string, docId: string, notice: string): Promise<void> {
    const agents = this.agentsOn(origin, docId);
    for (const c of agents) {
      try {
        if (c.handle.notify) await c.handle.notify(notice);
        else await c.handle.prompt({ text: notice });
      } catch (e) {
        this.log(`could not deliver problem notice to ${c.id}: ${e instanceof Error ? e.message : e}`);
      }
    }
  }

  /** Opens/creates an Erga document and mounts its local Yjs room clone (optionally binding a standalone agent). */
  async openDocument(req: OpenDocumentRequest): Promise<OpenDocumentResult> {
    const origin = normalizeOrigin(req.origin || this.opts.defaultOrigin || defaultOrigin());
    if (!(await getAccessToken(origin, CLIENT_NAME, { interactive: false }))) {
      if (req.nonBlockingAuth) return await this.beginNonBlockingAuth(origin);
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

    const mount = await this.ensureMount(origin, docRef, { interactive: !req.nonBlockingAuth });
    if (req.fromDir) {
      await copyIntoManaged(req.fromDir, mount.dir);
      await mount.sync.flush();
    }
    this.persistBindings();

    let connection: { id: string; agent: string; label: string; sessionId: string; threadId: string } | undefined;
    if (req.connect) {
      const bound = await this.connectAgent({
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
      connection = { id: bound.id, agent: bound.agent, label: bound.label, sessionId: bound.sessionId, threadId: bound.threadId };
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

  /** Mounts optional document, attaches a live terminal session (or spawns standalone ACP), and bridges it to Erga. */
  async connectAgent(req: ConnectAgentRequest): Promise<ConnectAgentResult> {
    const origin = normalizeOrigin(req.origin || this.opts.defaultOrigin || defaultOrigin());
    const tok = await getAccessToken(origin, CLIENT_NAME, { interactive: !req.nonBlockingAuth, log: this.log });
    if (!tok) {
      if (req.nonBlockingAuth) return await this.beginNonBlockingAuth(origin);
      throw new Error(`Not signed in to ${origin}. Run erga-bridge login.`);
    }

    const mount =
      req.document && !req.restored ? await this.ensureMount(origin, req.document, { interactive: !req.nonBlockingAuth }) : undefined;
    const attach = req.attach;
    const cwd = attach ? resolve(attach.cwd) : req.cwd ? resolve(req.cwd) : (mount?.dir ?? process.cwd());
    const addDirs = req.restored?.addDirs ?? (mount && resolve(cwd) != resolve(mount.dir) ? [mount.dir] : []);

    let id: string;
    let agentId: string;
    let label: string;
    let driver: AgentDriver | undefined;
    let handle: AgentHandle | AttachedHandle;

    if (attach) {
      id = req.id || attachConnectionId(attach);
      if (this.connections.has(id)) await this.disconnectAgent(id);
      agentId = attach.agent;
      label = req.label || attach.label;
      handle = createAttachedHandle(attach, {
        io: this.opts.attachIO,
        pollMs: this.opts.attachPollMs,
        livenessMs: this.opts.attachLivenessMs,
        connectionId: id,
        log: this.log,
        watch: this.opts.watch,
      });
    } else {
      driver =
        this.opts.driverFactory?.(req) ??
        createAcpDriver(resolveAgentPreset({ agent: req.agent, acp: req.acp, label: req.label }), this.log);
      const mcpServers: McpServerSpec[] = this.opts.selfCmd
        ? [{ name: "erga", command: this.opts.selfCmd.command, args: [...this.opts.selfCmd.prefix, "mcp", "--server", origin] }]
        : [];
      handle = await driver.open({
        cwd,
        addDirs,
        resumeId: req.resumeId,
        model: req.model,
        autoApprove: req.autoApprove,
        systemPrompt: buildSystemPrompt(origin, mountRef(mount)),
        mcpServers,
        signal: this.stopAbort.signal,
      });
      if (this.stopped) {
        await handle.close().catch(() => {});
        throw new Error("Daemon stopped");
      }
      id = req.id || `${driver.id}-${hostSlug()}-${crypto.randomUUID().slice(0, 6)}`;
      agentId = driver.id;
      label = req.label || (mount && req.cwd ? `${driver.label} ("${basename(cwd)}")` : driver.label);
    }

    const threadId = req.threadId || handle.sessionId || crypto.randomUUID();
    const docId = req.restored ? req.restored.docId : (mount?.docId ?? null);
    const attached = Boolean(attach);

    const client = new ErgaBridgeClient({
      origin,
      id,
      agent: agentId,
      label,
      version: this.version,
      doc: docId,
      sessionId: handle.sessionId,
      threadId,
      cwd,
      model: handle.model,
      attached,
      initialReconnect: req.reconnect,
      token: async () => {
        const t = await getAccessToken(origin, CLIENT_NAME, { interactive: false, log: this.log });
        if (!t) throw new Error(`No token for ${origin}`);
        return t;
      },
      onMessage: (msg) => void this.handleBridgeMessage(id, msg),
      onStatus: (up) => this.event(up ? "erga_up" : "erga_down", { id, agent: agentId, docId }),
      log: this.log,
    });

    const conn: AgentConnection = {
      id,
      origin,
      agent: attach ? attach.agent : req.agent || agentId,
      acp: req.acp,
      label,
      docId,
      activeDocId: docId,
      cwd,
      addDirs,
      autoApprove: Boolean(req.autoApprove),
      model: req.model,
      threadId,
      ...(attach ? { attached: true, attach } : {}),
      driver,
      handle,
      unsubEvent: () => {},
      unsubClose: () => {},
      client,
      busy: false,
    };

    this.wireHandle(conn);
    this.connections.set(id, conn);

    try {
      await client.start();
      if (docId) {
        client.bind(
          docId,
          { label, sessionId: handle.sessionId, threadId, cwd, ...(attached ? { attached: true } : {}) },
          { reconnect: req.reconnect }
        );
      }
      if (this.stopped) throw new Error("Daemon stopped");
    } catch (e) {
      this.connections.delete(id);
      conn.unsubEvent();
      conn.unsubClose();
      client.stop();
      await handle.close().catch(() => {});
      throw e;
    }

    this.persistBindings();
    this.event("connect", conn, { session: handle.sessionId, ...(attached ? { attached: true } : {}) });
    return {
      ok: true,
      id,
      origin,
      agent: agentId,
      label,
      sessionId: handle.sessionId,
      threadId,
      cwd,
      docId,
      ...(attach
        ? {
            attached: true,
            delivery: attach.delivery,
            ...(attach.delivery == "waiter" ? { waitCommand: `erga-bridge wait ${id}` } : {}),
          }
        : {}),
      ...(mount ? { url: urlOf(mount), dir: mount.dir, note: copyNote(mount), merged: mount.sync.merged, kept: mount.sync.kept } : {}),
    };
  }

  private wireHandle(conn: AgentConnection): void {
    conn.unsubEvent();
    conn.unsubClose();
    const targetDoc = () => conn.docId ?? conn.activeDocId;
    conn.unsubEvent = conn.handle.onEvent((ev: DriverEvent) => {
      if (ev.t == "busy") {
        this.setConnBusy(conn, ev.busy);
        conn.client.sendEvent(targetDoc(), ev);
        return;
      }
      if (ev.t == "held") {
        this.event("held", conn);
        return;
      }
      if (ev.t == "turn_done") {
        this.event("turn_end", conn);
        this.setConnBusy(conn, false);
        const doc = targetDoc();
        const mount = doc ? this.mounts.get(mountKey(conn.origin, doc)) : undefined;
        const finish = () => {
          conn.client.turnDone(doc);
          this.maybeCompletePendingRestart();
        };
        if (mount) void mount.sync.flush().finally(finish);
        else finish();
        return;
      }
      conn.client.sendEvent(targetDoc(), ev);
    });
    conn.unsubClose = conn.handle.onClose(() => {
      if (this.connections.get(conn.id)?.handle !== conn.handle) return;
      this.event("agent_closed", conn);
      this.setConnBusy(conn, false);
      this.connections.delete(conn.id);
      conn.client.stop();
      this.persistBindings();
      this.maybeCompletePendingRestart();
    });
  }

  private setConnBusy(conn: AgentConnection, next: boolean): void {
    if (conn.busy == next) return;
    conn.busy = next;
    this.activeTurns = Math.max(0, this.activeTurns + (next ? 1 : -1));
  }

  private async handleBridgeMessage(connId: string, msg: ToBridge): Promise<void> {
    const conn = this.connections.get(connId);
    if (!conn) return;
    // The person disconnected this agent from the page: its session ends, and it is not restored after a restart.
    if (msg.type == "disconnect") return void (await this.disconnectAgent(connId));

    if (msg.type == "update") {
      this.event("update", conn, { version: msg.version });
      await this.applyUpdateOffer({ version: msg.version, sha256: msg.sha256 });
      return;
    }

    if (msg.type == "problem") {
      const mount = this.mounts.get(mountKey(conn.origin, msg.doc));
      if (mount) {
        await mount.sync.recordRuntimeProblem(msg);
      } else {
        const notice = formatProblemNotice(msg);
        if (conn.handle.notify) await conn.handle.notify(notice);
        else await conn.handle.prompt({ text: notice });
      }
      return;
    }

    if (msg.type == "problems_clear") {
      const mount = this.mounts.get(mountKey(conn.origin, msg.doc));
      if (mount) await mount.sync.clearRuntimeProblems(msg.paths);
      return;
    }

    if (msg.type == "prompt") {
      if (!conn.docId) conn.activeDocId = msg.doc;
      const mount = msg.doc ? this.mounts.get(mountKey(conn.origin, msg.doc)) : undefined;
      const attachments = saveAttachmentsToDisk(conn.cwd, msg.files);
      const text = conn.attached ? msg.text : buildPromptText(msg, mount);
      // (steer: the agent works, so the message joins its turn.)
      this.event("prompt", conn, { chars: msg.text.length, files: attachments.length, steer: conn.busy });
      // Attached terminals already have their own page context. Watch Mode carries a specific edit or comment.
      const context = conn.attached && msg.context?.startsWith("Watch Mode sent ") ? msg.context : null;
      await conn.handle.prompt({ text, rawText: msg.text, context, attachments });
      return;
    }

    if (msg.type == "answer") {
      this.event("answer", conn, { approve: msg.approve });
      await conn.handle.answer(msg.id, msg.approve, msg.choice);
      return;
    }

    if (msg.type == "model") {
      this.event("model", conn, { model: msg.model });
      const ok = conn.handle.setModel ? await conn.handle.setModel(msg.model) : false;
      if (ok) {
        conn.model = msg.model;
        conn.client.updateSession({ model: msg.model }, conn.docId);
        this.persistBindings();
      }
      return;
    }

    if (msg.type == "reset") {
      this.event("reset", conn);
      if (!conn.docId) conn.activeDocId = msg.doc;
      conn.client.clearQueued(conn.docId ?? msg.doc);
      if (conn.attached || !conn.driver) {
        // Attached live sessions keep their running terminal alive; only rotate the pane's threadId.
        conn.threadId = msg.threadId || crypto.randomUUID();
        conn.client.updateSession({ threadId: conn.threadId }, conn.docId);
        this.persistBindings();
        return;
      }
      const prev = conn.handle;
      conn.unsubEvent();
      conn.unsubClose();
      this.setConnBusy(conn, false);
      await prev.close().catch(() => {});
      const mount = conn.docId ? this.mounts.get(mountKey(conn.origin, conn.docId)) : undefined;
      const mcpServers: McpServerSpec[] = this.opts.selfCmd
        ? [{ name: "erga", command: this.opts.selfCmd.command, args: [...this.opts.selfCmd.prefix, "mcp", "--server", conn.origin] }]
        : [];
      const fresh = await conn.driver.open({
        cwd: conn.cwd,
        addDirs: conn.addDirs,
        model: conn.model,
        autoApprove: conn.autoApprove,
        systemPrompt: buildSystemPrompt(conn.origin, mountRef(mount)),
        mcpServers,
      });
      conn.handle = fresh;
      conn.threadId = msg.threadId || fresh.sessionId || crypto.randomUUID();
      conn.client.updateSession({ sessionId: fresh.sessionId, threadId: conn.threadId, model: fresh.model }, conn.docId);
      this.wireHandle(conn);
      this.persistBindings();
    }
  }

  private findAttached(id?: string): { conn: AgentConnection; handle: AttachedHandle } | null {
    const isAttached = (c: AgentConnection): c is AgentConnection & { handle: AttachedHandle } =>
      Boolean(c.attached && "waitNext" in c.handle);
    if (id) {
      const c = this.connections.get(id);
      return c && isAttached(c) ? { conn: c, handle: c.handle } : null;
    }
    const all = [...this.connections.values()].filter(isAttached);
    return all.length == 1 ? { conn: all[0], handle: all[0].handle } : null;
  }

  async disconnectByFilter(filter: { id?: string; doc?: string; origin?: string }): Promise<{
    ok: boolean;
    id?: string;
    detached?: boolean;
    error?: string;
  }> {
    const origin = filter.origin ? normalizeOrigin(filter.origin) : undefined;
    const matchesOrigin = (c: { origin: string }) => !origin || c.origin == origin;
    let target: AgentConnection | undefined;
    if (filter.id) {
      const c = this.connections.get(filter.id);
      if (c && matchesOrigin(c)) target = c;
    } else if (filter.doc) {
      const clean = filter.doc.replace(/^\/+|\/+$/g, "");
      const docId = clean.startsWith("d/") ? clean.slice(2) : clean;
      target = [...this.connections.values()].find((c) => c.docId == docId && matchesOrigin(c));
      if (!target) {
        const mount = [...this.mounts.values()].find((m) => (`${m.owner}/${m.slug}` == clean || m.docId == docId) && matchesOrigin(m));
        if (mount) target = [...this.connections.values()].find((c) => c.docId == mount.docId && c.origin == mount.origin);
      }
    } else {
      const pool = [...this.connections.values()].filter(matchesOrigin);
      const attached = pool.filter((c) => c.attached);
      if (attached.length == 1) target = attached[0];
      else if (pool.length == 1) target = pool[0];
    }
    if (!target) return { ok: false, error: "No matching connection found. Run `erga-bridge status` to list connections." };
    const detached = Boolean(target.attached);
    const ok = await this.disconnectAgent(target.id);
    return { ok, id: target.id, detached };
  }

  async waitAttachedPrompt(id: string | undefined, opts: { signal?: AbortSignal; timeoutMs?: number } = {}) {
    const found = this.findAttached(id);
    if (!found) return { ok: false as const, error: "No matching attached session found. Run `erga-bridge status`." };
    const res = await found.handle.waitNext(opts);
    return { ...res, id: found.conn.id };
  }

  replyAttached(id: string | undefined, text: string): { ok: boolean; id?: string; error?: string } {
    const found = this.findAttached(id);
    if (!found) return { ok: false, error: "No matching attached session found. Run `erga-bridge status`." };
    found.handle.explicitReply(text);
    return { ok: true, id: found.conn.id };
  }

  async disconnectAgent(id: string): Promise<boolean> {
    const conn = this.connections.get(id);
    if (!conn) return false;
    this.event("disconnect", conn);
    this.connections.delete(id);
    this.setConnBusy(conn, false);
    conn.unsubEvent();
    conn.unsubClose();
    if (conn.docId) conn.client.unbind(conn.docId);
    conn.client.stop();
    await conn.handle.close().catch(() => {});
    this.persistBindings();
    this.maybeCompletePendingRestart();
    return true;
  }

  /**
   * The person's own unmount, and the only way a mount's folder goes: the document's agents end (they work in the
   * folder), a last sync, and then the folder moves to the trash (`removeFolder`).
   */
  async unmountDocument(docId: string, rawOrigin?: string): Promise<UnmountResult> {
    const mount = rawOrigin
      ? this.mounts.get(mountKey(normalizeOrigin(rawOrigin), docId))
      : [...this.mounts.values()].find((m) => m.docId == docId);
    if (!mount) return this.unmountFailing(docId, rawOrigin);
    this.mounts.delete(mountKey(mount.origin, mount.docId));
    const agents = this.agentsOn(mount.origin, mount.docId);
    for (const c of agents) await this.disconnectAgent(c.id);
    const left = await mount.sync.unsynced().catch(() => null);
    await mount.sync.stop().catch(() => {});
    this.persistBindings();
    const result = await this.removeFolder(mount, left, agents.length > 0);
    this.event("unmount", undefined, { doc: docId, trashed: result.trash != null, kept: result.kept.length });
    return result;
  }

  /** An unmount of a saved mount that is failing to come back: it is tried no more, and not saved; its folder stays. */
  private async unmountFailing(docId: string, rawOrigin?: string): Promise<UnmountResult> {
    const f = [...this.failing.values()].find(
      (f) => f.mount.docId == docId && (!rawOrigin || f.mount.origin == normalizeOrigin(rawOrigin))
    );
    if (!f) return { ok: false };
    this.retryMount(f.mount, { on: "unmounted" });
    for (const c of this.agentsOn(f.mount.origin, docId)) await this.disconnectAgent(c.id);
    this.persistBindings();
    this.event("unmount", undefined, { doc: docId, trashed: false, kept: 0 });
    return { ok: true, kept: [], why: "It was not syncing (it failed since the bridge started): its folder stays where it was." };
  }

  /**
   * Moves an unmounted folder to ~/.erga/trash/<date>-<time>/<host>/<owner>/<slug>, never deletes it. `left`: its files
   * that Erga does not hold as they are (they stay in the folder), or null when Erga could not be asked (all stays).
   * A folder that is a process's working directory stays too: a move would take that process's files along. `ended`:
   * the unmount just ended agents that worked there, which may take a moment to go.
   */
  private async removeFolder(mount: MountedDoc, left: string[] | null, ended: boolean): Promise<Extract<UnmountResult, { ok: true }>> {
    const stays = (why: string) => ({ ok: true as const, dir: mount.dir, kept: left ?? [], why });
    if (!left) return stays("Erga did not confirm that it holds the folder's files: the folder stays.");
    // (The daemon itself may have been started in the folder.)
    const cwd = safeCwd();
    if (cwd && !relative(await realpath(mount.dir), cwd).startsWith("..")) process.chdir(this.home);
    let users = await cwdUsers(mount.dir);
    for (const wait of ended ? [200, 800] : []) {
      if (!users?.length) break;
      await new Promise((r) => setTimeout(r, wait));
      users = await cwdUsers(mount.dir);
    }
    if (!users) return stays("This machine can't say whether a process works in the folder: the folder stays.");
    if (users.length) return stays(`A process works in the folder (pid ${users.join(", ")}): the folder stays.`);
    await rm(join(mount.dir, PROBLEMS_FILE), { force: true }).catch(() => {});
    const trash = await moveToTrash(mount.dir, join(this.home, "trash", stamp(), relative(join(this.home, "docs"), mount.dir)), left);
    if (left.length) {
      return {
        ok: true,
        dir: mount.dir,
        trash,
        kept: left,
        why: "Erga does not hold these files as they are here: they stay in the folder.",
      };
    }
    await rm(mount.base, { recursive: true, force: true });
    return { ok: true, dir: mount.dir, trash, kept: [] };
  }

  /** Synchronously unlinks bridge.sock and daemon.lock only if this daemon instance still owns them. */
  cleanupOwnedFiles(): void {
    const sockId = this.socketIdentity;
    this.socketIdentity = null;
    if (sockId) unlinkSocketIfOwned(sockId.path, sockId);
    const lock = this.lock;
    this.lock = null;
    lock?.release();
  }

  /** `updating`: it stops to start again on a new version: Erga's panels say "Updating … connection…" meanwhile. */
  async stop(opts: { exiting?: boolean; updating?: boolean } = {}): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = (async () => {
      this.stopped = true;
      this.stopExiting = Boolean(opts.exiting);
      this.stopAbort.abort();
      this.event("stop");
      if (this.healthyTimer) {
        clearTimeout(this.healthyTimer);
        this.healthyTimer = null;
      }
      for (const f of this.failing.values()) clearTimeout(f.timer);
      for (const c of [...this.connections.values()]) {
        this.setConnBusy(c, false);
        c.unsubEvent();
        c.unsubClose();
        c.client.stop(opts.updating);
        await c.handle.close().catch(() => {});
      }
      this.connections.clear();
      for (const m of this.mounts.values()) {
        await m.sync.flush().catch(() => {});
        await m.sync.stop(opts).catch(() => {});
      }
      this.mounts.clear();
      for (const p of this.pendingAuth.values()) p.close();
      this.pendingAuth.clear();
      this.server?.stop(true);
      this.server = null;
      this.cleanupOwnedFiles();
    })();
    return this.stopPromise;
  }

  // ---------------------------------------------------------------- persistence & turn-safe auto-update

  private persistBindings(): void {
    if (!this.ownsHome()) return;
    const p = this.bindingsPath();
    try {
      mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
      const data: PersistedState = {
        mounts: [
          ...[...this.mounts.values()].map((m) => ({ origin: m.origin, docId: m.docId })),
          ...[...this.restoring, ...[...this.failing.values()].map((f) => f.mount)].filter(
            (r, i, all) => !this.mounts.has(mountKey(r.origin, r.docId)) && all.indexOf(r) == i
          ),
        ],
        connections: [...this.connections.values()].map((c) => ({
          id: c.id,
          origin: c.origin,
          agent: c.agent,
          ...(c.acp ? { acp: c.acp } : {}),
          label: c.label,
          docId: c.docId,
          cwd: c.cwd,
          ...(c.addDirs.length ? { addDirs: c.addDirs } : {}),
          ...(c.autoApprove ? { autoApprove: true } : {}),
          ...(c.model ? { model: c.model } : {}),
          sessionId: c.handle.sessionId,
          threadId: c.threadId,
          ...(c.attached && c.attach ? { attached: true, attach: sanitizeAttachForDisk(c.attach) } : {}),
        })),
      };
      const tmp = `${p}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
      renameSync(tmp, p);
    } catch {
      /* best effort */
    }
  }

  /**
   * Brings back what the daemon before saved: first the attached agents (the person's agent pane says "Disconnected"
   * until each is back), then the mounts, MOUNTS_AT_ONCE at a time (a large document's took up to 2 min, and held up
   * every other), then the agents that the bridge runs itself, which work in their mounts.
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
    const connections = saved?.connections ?? [];
    this.restoring = [...(saved?.mounts ?? [])];
    const attachIO = this.opts.attachIO ?? defaultAttachIO;
    for (const c of connections) {
      if (this.stopped) return;
      // Attached live sessions NEVER respawn as ACP duplicates on daemon restart.
      if (!c.attached || !canRestoreAttachedTarget(c.attach)) continue;
      const alive = c.attach.hcTerminalId
        ? await attachIO
            .probeHc(c.attach.hcTerminalId, c.attach.hcSocket)
            .then((i) => Boolean(i && i.state == "live" && i.exitCode == null))
        : !c.attach.pid || attachIO.isPidAlive(c.attach.pid);
      if (!alive) continue;
      await this.connectAgent({
        id: c.id,
        origin: c.origin,
        label: c.label,
        threadId: c.threadId,
        attach: c.attach,
        reconnect: true,
        nonBlockingAuth: true,
        restored: { docId: c.docId, addDirs: c.addDirs },
      }).catch((e) => this.log(`re-attach ${c.id} skipped: ${e instanceof Error ? e.message : e}`));
    }
    const queue = [...this.restoring];
    await Promise.all(
      Array.from({ length: MOUNTS_AT_ONCE }, async () => {
        for (let m = queue.shift(); m && !this.stopped; m = queue.shift()) {
          await this.ensureMount(m.origin, `/d/${m.docId}`, { interactive: false }).catch((error) =>
            this.retryMount(m, { on: "failed", error, at: Date.now() })
          );
          this.restoring = this.restoring.filter((r) => r != m);
        }
      })
    );
    this.restoring = [];
    for (const c of connections) {
      if (this.stopped) return;
      if (c.attached) continue;
      await this.connectAgent({
        id: c.id,
        origin: c.origin,
        ...(c.docId ? { document: `/d/${c.docId}` } : {}),
        agent: c.agent,
        acp: c.acp,
        label: c.label,
        cwd: c.cwd,
        resumeId: c.sessionId,
        threadId: c.threadId,
        model: c.model,
        autoApprove: c.autoApprove,
        reconnect: true,
        nonBlockingAuth: true,
      }).catch((e) => this.log(`restore agent ${c.id} skipped: ${e instanceof Error ? e.message : e}`));
    }
  }

  async checkForUpdate(
    checkOnly = false
  ): Promise<{ ok: boolean; updated?: boolean; pendingRestart?: boolean; version?: string; latest?: string; error?: string }> {
    const pinned = readPinnedOrigin(this.home);
    if (!pinned) return { ok: true, updated: false, version: this.version };
    const step1 = updateStep(this.updateState, { on: "check" });
    this.updateState = step1.state;
    if (!step1.effects.length) {
      return {
        ok: true,
        updated: false,
        pendingRestart: this.updateState.at == "pending_restart",
        version: this.version,
      };
    }
    try {
      const manifest = await fetchUpdateManifest(pinned);
      if (checkOnly || manifest.version == this.version) {
        this.updateState = updateStep(this.updateState, { on: "up_to_date" }).state;
        return { ok: true, updated: false, version: this.version, latest: manifest.version };
      }
      return await this.applyUpdateOffer(manifest);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.updateState = updateStep(this.updateState, { on: "fail", message: msg }).state;
      return { ok: false, version: this.version, error: msg };
    }
  }

  async applyUpdateOffer(
    manifest: UpdateManifest
  ): Promise<{ ok: boolean; updated?: boolean; pendingRestart?: boolean; version?: string; latest?: string; error?: string }> {
    const pinned = readPinnedOrigin(this.home);
    if (!pinned) return { ok: true, updated: false, version: this.version };
    const step = updateStep(this.updateState, { on: "manifest", manifest });
    this.updateState = step.state;
    if (!step.effects.length) {
      return {
        ok: true,
        updated: false,
        pendingRestart: this.updateState.at == "pending_restart",
        version: this.version,
        latest: manifest.version,
      };
    }
    try {
      const swapped = await downloadAndSwap(pinned, manifest, this.home);
      const done = updateStep(this.updateState, {
        on: "swapped",
        nextVersion: swapped.version,
        bundlePath: swapped.bundlePath,
        busy: this.activeTurns > 0,
      });
      this.updateState = done.state;
      this.persistBindings();
      if (done.state.at == "pending_restart") {
        this.log(`bridge update ${swapped.version} verified — waiting for active turn to finish before restarting`);
        return { ok: true, updated: true, pendingRestart: true, version: this.version, latest: swapped.version };
      }
      if (done.effects.some((ef) => ef.do == "restart")) {
        this.opts.onRestart?.(swapped.version);
      }
      return { ok: true, updated: true, version: this.version, latest: swapped.version };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.updateState = updateStep(this.updateState, { on: "fail", message: msg }).state;
      return { ok: false, version: this.version, error: msg };
    }
  }

  private maybeCompletePendingRestart(): void {
    if (this.activeTurns > 0 || this.updateState.at != "pending_restart") return;
    const step = updateStep(this.updateState, { on: "turn_idle" });
    this.updateState = step.state;
    const restart = step.effects.find((ef) => ef.do == "restart");
    if (restart) {
      this.persistBindings();
      this.opts.onRestart?.(restart.nextVersion);
    }
  }

  private async beginNonBlockingAuth(origin: string): Promise<NeedsAuthResult> {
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
}
