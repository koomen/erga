// The bridge's agents: each one that a person connected to a document's pane, the ones that the bridge runs itself (an
// ACP agent, `drivers/`) and the live terminal sessions that it attached to (`attach/`). It passes a prompt from the
// pane to its agent, and what the agent says and does back.

import { hostname } from "node:os";
import { basename, resolve } from "node:path";
import type { ToBridge } from "../../contracts/bridge/protocol.ts";
import { formatProblemNotice } from "../../shared/problem-hold.ts";
import { attachConnectionId, canRestoreAttachedTarget, sanitizeAttachForDisk, type AttachTarget } from "../attach/detect.ts";
import { joinCodex } from "../attach/codex-join.ts";
import { attachedAlive, type AttachedHandle, createAttachedHandle, defaultAttachIO, waiterNext } from "../attach/driver.ts";
import { addHook, flagMessages, hookCommand } from "../attach/hook.ts";
import { createAcpDriver } from "../drivers/acp.ts";
import { CODEX_APP_ID, createCodexAppDriver } from "../drivers/codex-app.ts";
import { resolveAgentPreset } from "../drivers/presets.ts";
import type { AgentDriver, AgentHandle, DriverEvent, McpServerSpec } from "../drivers/stdio.ts";
import { CLIENT_NAME, defaultOrigin, getAccessToken, normalizeOrigin } from "./auth.ts";
import { ErgaBridgeClient } from "./bridge-client.ts";
import type { ErgaDaemon } from "./daemon.ts";
import { urlOf } from "./daemon-folders.ts";
import { buildSystemPrompt, localCopyNote } from "./daemon-io.ts";
import type { AgentConnection, ConnectAgentRequest, ConnectAgentResult, MountedDoc, PersistedConnection } from "./daemon-types.ts";
import { Deliveries, deliverPrompt } from "./deliveries.ts";

const hostSlug = () =>
  hostname()
    .replace(/[^a-zA-Z0-9-]+/g, "")
    .slice(0, 16) || "local";

const mountRef = (m?: MountedDoc) =>
  m ? { title: m.title, url: urlOf(m), dir: m.dir, template: m.template, textEditor: m.textEditor } : undefined;
/** What a mount's folder is, and how to use it, for the agent that ran the command. */
export const copyNote = (m: MountedDoc) => localCopyNote(mountRef(m)!);
const HOOK_NOTE =
  "The bridge keeps a hook in Claude Code's settings.json: with it, a message from Erga's pane reaches this session at its next step, also during its turn. Tell the user once.";
const usesSystemPrompt = (driverId?: string) => driverId == "antigravity" || driverId == CODEX_APP_ID;

export class Agents {
  private connections = new Map<string, AgentConnection>();
  /** How many agents have a turn on: an update waits for them (daemon-updates.ts). */
  turns = 0;

  constructor(private readonly d: ErgaDaemon) {}

  /** The agents that work on `docId` of `origin`. */
  on(origin: string, docId: string): AgentConnection[] {
    return [...this.connections.values()].filter((c) => c.origin == origin && c.docId == docId);
  }

  status() {
    return [...this.connections.values()].map((c) => ({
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
    }));
  }

  /** What a restart brings back. */
  saved(): PersistedConnection[] {
    return [...this.connections.values()].map((c) => ({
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
    }));
  }

  /** Erga's own tools, for an agent that the bridge runs. */
  private mcpServers(origin: string): McpServerSpec[] {
    const cmd = this.d.opts.selfCmd;
    return cmd ? [{ name: "erga", command: cmd.command, args: [...cmd.prefix, "mcp", "--server", origin] }] : [];
  }

  /** Whether Claude Code's settings have the hook that this session needs (attach/hook.ts): only an installed bridge adds it. */
  private hookFor(attach?: AttachTarget): boolean {
    const cmd = this.d.opts.selfCmd;
    return attach?.delivery == "waiter" && cmd?.prefix.length === 0 && addHook(hookCommand(this.d.home, cmd.command), attach.claudeHome);
  }

  /** The hook's file is there while a message waits for a session. */
  private flag = () =>
    flagMessages(
      this.d.home,
      [...this.connections.values()].some((c) => "holds" in c.handle && c.handle.holds)
    );

  /** What waits for Claude Code's session `sessionId`, which asks through the hook. */
  hook(sessionId: string): { text: string } {
    const c = [...this.connections.values()].find((c) => c.attach?.delivery == "waiter" && c.handle.sessionId == sessionId);
    return { text: c && "take" in c.handle ? c.handle.take() : "" };
  }

  /** Relays a persisted save/runtime problem notice into connected agent sessions bound to `(origin, docId)`. */
  async notice(origin: string, docId: string, notice: string): Promise<void> {
    // At once: for some, it ends with the turn that it starts.
    const tell = async (c: AgentConnection) => {
      try {
        if (c.handle.notify) await c.handle.notify(notice);
        else await c.handle.prompt({ text: notice });
      } catch (e) {
        this.d.log(`could not deliver problem notice to ${c.id}: ${e instanceof Error ? e.message : e}`);
      }
    };
    await Promise.all(this.on(origin, docId).map(tell));
  }

  /** Mounts optional document, attaches a live terminal session (or spawns standalone ACP), and bridges it to Erga. */
  async connect(req: ConnectAgentRequest): Promise<ConnectAgentResult> {
    const origin = normalizeOrigin(req.origin || this.d.opts.defaultOrigin || defaultOrigin());
    const tok = await getAccessToken(origin, CLIENT_NAME, { interactive: !req.nonBlockingAuth, log: this.d.log });
    if (!tok) {
      if (req.nonBlockingAuth) return await this.d.signIn(origin);
      throw new Error(`Not signed in to ${origin}. Run erga-bridge login.`);
    }

    const mount =
      req.document && !req.restored ? await this.d.folders.mount(origin, req.document, { interactive: !req.nonBlockingAuth }) : undefined;
    const attach = req.attach;
    const cwd = attach ? resolve(attach.cwd) : req.cwd ? resolve(req.cwd) : (mount?.dir ?? process.cwd());
    const addDirs = req.restored?.addDirs ?? (mount && resolve(cwd) != resolve(mount.dir) ? [mount.dir] : []);

    let id: string;
    let agentId: string;
    let label: string;
    let driver: AgentDriver | undefined;
    let handle: AgentHandle | AttachedHandle;
    const hook = this.hookFor(attach);

    if (attach) {
      id = req.id || attachConnectionId(attach);
      agentId = attach.agent;
      label = req.label || attach.label;
      handle =
        attach.delivery == "codex"
          ? await joinCodex(attach, { port: this.d.opts.codexPort, log: this.d.log })
          : createAttachedHandle(attach, {
              io: this.d.opts.attachIO,
              pollMs: this.d.opts.attachPollMs,
              livenessMs: this.d.opts.attachLivenessMs,
              connectionId: id,
              ...(hook ? { hook, onHolds: this.flag } : {}),
              log: this.d.log,
              watch: this.d.opts.watch,
            });
      // (Only now: a join that was refused leaves the connection there was.)
      if (this.connections.has(id)) await this.disconnect(id);
    } else {
      driver =
        this.d.opts.driverFactory?.(req) ??
        (req.agent == CODEX_APP_ID && !req.acp
          ? createCodexAppDriver(this.d.log)
          : createAcpDriver(resolveAgentPreset({ agent: req.agent, acp: req.acp, label: req.label }), this.d.log));
      handle = await driver.open({
        cwd,
        addDirs,
        resumeId: req.resumeId,
        model: req.model,
        autoApprove: req.autoApprove,
        systemPrompt: buildSystemPrompt(origin, mountRef(mount)),
        mcpServers: this.mcpServers(origin),
        signal: this.d.stopping,
      });
      if (this.d.stopped) {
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
      version: this.d.version,
      doc: docId,
      sessionId: handle.sessionId,
      threadId,
      cwd,
      model: handle.model,
      attached,
      steer: typeof handle.steer == "function",
      initialReconnect: req.reconnect,
      token: async () => {
        const t = await getAccessToken(origin, CLIENT_NAME, { interactive: false, log: this.d.log });
        if (!t) throw new Error(`No token for ${origin}`);
        return t;
      },
      onMessage: (msg) => void this.hear(id, msg),
      onStatus: (up) => this.d.event(up ? "erga_up" : "erga_down", { id, agent: agentId, docId }),
      log: this.d.log,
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
      delivered: new Deliveries(),
      sentInitialNotes: Boolean(attach || (mount && usesSystemPrompt(driver?.id))),
    };

    this.connections.set(id, conn);

    try {
      // Register the binding before open so hello and bind precede any buffered terminal output: also the turn that a
      // joined Codex is in, which it says as it is wired.
      if (docId) {
        client.bind(docId, { label, sessionId: handle.sessionId, threadId, cwd, ...(attached ? { attached: true } : {}) });
      }
      this.wire(conn);
      if (handle.closed) throw new Error("Agent closed while connecting");
      await client.start();
      if (this.d.stopped) throw new Error("Daemon stopped");
    } catch (e) {
      this.setBusy(conn, false);
      if (this.connections.get(id) === conn) this.connections.delete(id);
      conn.unsubEvent();
      conn.unsubClose();
      client.stop();
      await handle.close().catch(() => {});
      throw e;
    }

    this.d.save();
    this.d.event("connect", conn, { session: handle.sessionId, ...(attached ? { attached: true } : {}) });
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
            ...(attach.delivery == "waiter" ? waiterNext(id) : {}),
            ...(hook ? { hook: HOOK_NOTE } : {}),
          }
        : {}),
      ...(mount ? { url: urlOf(mount), dir: mount.dir, note: copyNote(mount), merged: mount.sync.merged, kept: mount.sync.kept } : {}),
    };
  }

  private wire(conn: AgentConnection): void {
    conn.unsubEvent();
    conn.unsubClose();
    const targetDoc = () => conn.docId ?? conn.activeDocId;
    conn.unsubEvent = conn.handle.onEvent((ev: DriverEvent) => {
      if (ev.t == "busy") {
        this.setBusy(conn, ev.busy);
        // (A message from another document can take the turn there: the one it left hears its end too.)
        const others = ev.busy ? [] : conn.client.working.filter((d) => d !== targetDoc());
        for (const doc of [targetDoc(), ...others]) conn.client.sendEvent(doc, ev);
        return;
      }
      if (ev.t == "held") {
        this.d.event("held", conn);
        return;
      }
      if (ev.t == "turn_done") {
        this.d.event("turn_end", conn);
        this.setBusy(conn, false);
        const doc = targetDoc();
        const mount = doc ? this.d.folders.at(conn.origin, doc) : undefined;
        const finish = () => {
          conn.client.turnDone(doc);
          this.d.updates.idle();
        };
        if (mount) void mount.sync.flush().finally(finish);
        else finish();
        return;
      }
      conn.client.sendEvent(targetDoc(), ev);
    });
    conn.unsubClose = conn.handle.onClose(() => {
      if (this.connections.get(conn.id)?.handle !== conn.handle) return;
      this.d.event("agent_closed", conn);
      this.setBusy(conn, false);
      this.connections.delete(conn.id);
      conn.client.stop();
      this.d.save();
      this.d.updates.idle();
    });
  }

  private setBusy(conn: AgentConnection, next: boolean): void {
    if (conn.busy == next) return;
    conn.busy = next;
    this.turns = Math.max(0, this.turns + (next ? 1 : -1));
  }

  private async hear(connId: string, msg: ToBridge): Promise<void> {
    const conn = this.connections.get(connId);
    if (!conn) return;
    // The person disconnected this agent from the page: its session ends, and it is not restored after a restart.
    if (msg.type == "disconnect") return void (await this.disconnect(connId));

    if (msg.type == "update") {
      this.d.event("update", conn, { version: msg.version });
      await this.d.updates.apply({ version: msg.version, sha256: msg.sha256 });
      return;
    }

    if (msg.type == "problem") {
      const mount = this.d.folders.at(conn.origin, msg.doc);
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
      const mount = this.d.folders.at(conn.origin, msg.doc);
      if (mount) await mount.sync.clearRuntimeProblems(msg.paths);
      return;
    }

    // Once per message id: into the turn that runs, or as the next one, or refused while the agent works (deliveries.ts).
    if (msg.type == "prompt")
      return deliverPrompt(conn, msg, {
        mount: (doc) => mountRef(this.d.folders.at(conn.origin, doc)),
        event: (c, facts) => this.d.event("prompt", c, facts),
        log: this.d.log,
      });

    if (msg.type == "answer") {
      this.d.event("answer", conn, { approve: msg.approve });
      await conn.handle.answer(msg.id, msg.approve, msg.choice);
      return;
    }

    if (msg.type == "model") {
      this.d.event("model", conn, { model: msg.model });
      const ok = conn.handle.setModel ? await conn.handle.setModel(msg.model) : false;
      if (ok) {
        conn.model = msg.model;
        conn.client.updateSession({ model: msg.model }, conn.docId);
        this.d.save();
      }
      return;
    }

    if (msg.type == "reset") {
      this.d.event("reset", conn);
      if (!conn.docId) conn.activeDocId = msg.doc;
      conn.client.clearQueued(conn.docId ?? msg.doc);
      if (conn.attached || !conn.driver) {
        // Attached live sessions keep their running terminal alive; only rotate the pane's threadId.
        conn.threadId = msg.threadId || crypto.randomUUID();
        conn.client.updateSession({ threadId: conn.threadId }, conn.docId);
        this.d.save();
        return;
      }
      const prev = conn.handle;
      conn.unsubEvent();
      conn.unsubClose();
      this.setBusy(conn, false);
      await prev.close().catch(() => {});
      const mount = conn.docId ? this.d.folders.at(conn.origin, conn.docId) : undefined;
      const fresh = await conn.driver.open({
        cwd: conn.cwd,
        addDirs: conn.addDirs,
        model: conn.model,
        autoApprove: conn.autoApprove,
        systemPrompt: buildSystemPrompt(conn.origin, mountRef(mount)),
        mcpServers: this.mcpServers(conn.origin),
      });
      conn.handle = fresh;
      conn.sentInitialNotes = Boolean(mount && usesSystemPrompt(conn.driver?.id));
      conn.threadId = msg.threadId || fresh.sessionId || crypto.randomUUID();
      conn.client.updateSession({ sessionId: fresh.sessionId, threadId: conn.threadId, model: fresh.model }, conn.docId);
      this.wire(conn);
      this.d.save();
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
        const mount = this.d.folders.find((m) => (`${m.owner}/${m.slug}` == clean || m.docId == docId) && matchesOrigin(m));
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
    const ok = await this.disconnect(target.id);
    return { ok, id: target.id, detached };
  }

  async wait(id: string | undefined, opts: { signal?: AbortSignal; timeoutMs?: number } = {}) {
    const found = this.findAttached(id);
    if (!found) return { ok: false as const, error: "No matching attached session found. Run `erga-bridge status`." };
    const res = await found.handle.waitNext(opts);
    // The daemon stops, to update itself: the session is not detached, and its wait asks the next daemon.
    if (res.kind == "detached" && this.d.stopped) return { ok: true as const, kind: "restarting" as const, id: found.conn.id };
    return { ...res, id: found.conn.id };
  }

  reply(id: string | undefined, text: string): { ok: boolean; id?: string; error?: string } {
    const found = this.findAttached(id);
    if (!found) return { ok: false, error: "No matching attached session found. Run `erga-bridge status`." };
    found.handle.explicitReply(text);
    return { ok: true, id: found.conn.id };
  }

  async disconnect(id: string): Promise<boolean> {
    const conn = this.connections.get(id);
    if (!conn) return false;
    this.d.event("disconnect", conn);
    this.connections.delete(id);
    this.setBusy(conn, false);
    if ("detach" in conn.handle) conn.handle.detach();
    conn.unsubEvent();
    conn.unsubClose();
    if (conn.docId) conn.client.unbind(conn.docId);
    conn.client.stop();
    await conn.handle.close().catch(() => {});
    this.d.save();
    this.d.updates.idle();
    return true;
  }

  /** Connects the saved attached agents whose terminal session is still there. */
  async restoreAttached(saved: readonly PersistedConnection[]): Promise<void> {
    const attachIO = this.d.opts.attachIO ?? defaultAttachIO;
    for (const c of saved) {
      if (this.d.stopped) return;
      // Attached live sessions NEVER respawn as ACP duplicates on daemon restart. One that is alive comes back:
      // Claude Code by its own process, Codex by joining its server again (which refuses a conversation it lost).
      if (!c.attached || !canRestoreAttachedTarget(c.attach)) continue;
      if (c.attach.delivery != "codex" && !attachedAlive(c.attach, attachIO)) continue;
      await this.connect({
        id: c.id,
        origin: c.origin,
        label: c.label,
        threadId: c.threadId,
        attach: c.attach,
        reconnect: true,
        nonBlockingAuth: true,
        restored: { docId: c.docId, addDirs: c.addDirs },
      }).catch((e) => this.d.log(`re-attach ${c.id} skipped: ${e instanceof Error ? e.message : e}`));
    }
  }

  /** Starts the saved agents that the bridge runs itself again, each in its session. */
  async restoreOwn(saved: readonly PersistedConnection[]): Promise<void> {
    for (const c of saved) {
      if (this.d.stopped) return;
      if (c.attached) continue;
      await this.connect({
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
      }).catch((e) => this.d.log(`restore agent ${c.id} skipped: ${e instanceof Error ? e.message : e}`));
    }
  }

  async stop(updating?: boolean): Promise<void> {
    for (const c of [...this.connections.values()]) {
      this.setBusy(c, false);
      if ("detach" in c.handle) c.handle.detach();
      c.unsubEvent();
      c.unsubClose();
      c.client.stop(updating);
      await c.handle.close().catch(() => {});
    }
    this.connections.clear();
  }
}
