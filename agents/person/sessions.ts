// One object per person. Each document has a thread, and the rest of Erga shares one.
// A turn runs on when its tab closes. Local bridges use their own threads.

import { systemPrompt } from "./prompt.ts";
import { createSessionGuides } from "./session-guides.ts";
import { startAgent, type AgentSession } from "./agent.ts";
import {
  agentRows,
  allowsDoc,
  bridgeKey,
  bridgeStep,
  bridgeThreadId,
  EMPTY_BRIDGES,
  localScopeOf,
  panelOptions,
  selected,
  type BridgeState,
  type ConnectedBridge,
} from "./bridge.ts";
import { ChatTables, tableStore, wakeRuns, type ChatSql } from "../chat-store.ts";
import { restoredLog } from "../checkpoint.ts";
import { agentTools, opsOf, toolsFor } from "../tools.ts";
import { turnDone, type Caller } from "../../server/operations/index.ts";
import { roleMay, type Directory, type Route as DocRoute } from "../../server/directory/index.ts";
import { assetManifest, loadAssets } from "../../server/pages/index.ts";
import { isModelChoice, type AgentSettings } from "../models.ts";
import type { PromptBody } from "../../contracts/http/agent.ts";
import { emptyLog, reduce, sameConversation, stamp, waits, type Log, type LogEvent } from "../../contracts/http/agent-log.ts";
import { checkAttachments, fileRefs } from "../../shared/attach.ts";
import { VIA } from "../../shared/attribution.ts";
import {
  bridgeIdOf,
  EMBEDDED_THREAD,
  isLocalChoice,
  localChoice,
  localThreadKey,
  parseFromBridge,
  type PanelOption,
  type ToBridge,
} from "../../contracts/bridge/protocol.ts";
import { PING, PONG } from "../../contracts/room/socket.ts";
import { authOps } from "../../server/identity/index.ts";
import type { Platform } from "../../server/platform.ts";
import * as Effect from "effect/Effect";
import { Base64 } from "effect/encoding";
import * as Result from "effect/Result";
import { storeBlob, type BlobStore } from "../../document/store/blobs.ts";
import type * as Cause from "effect/Cause";
import * as Cache from "effect/Cache";
import * as Exit from "effect/Exit";
import type { DeliveredProblem, PendingProblem } from "../../shared/problem-hold.ts";
import { PersonProblems } from "./problems.ts";
import { OpenRooms } from "./rooms.ts";
import type { AgentSockets, BridgeInfo, BridgeSocketEntry, PanelSocketAttachment } from "./sockets.ts";
import { loadBridges, saveBridges } from "./bridge-store.ts";
import { Waiting, type AgentThread } from "./waiting.ts";

/** The model menu's state: the model it's on, and the models the person can use now (with whose key runs each). */
const modelState = (agent: AgentSession) => ({
  model: agent.model,
  choice: agent.modelChoice,
  models: agent.models.map((u) => ({ id: u.choice, label: u.label, key: u.key })),
});

export interface PersonAgentsDeps {
  sql: ChatSql;
  platform: Platform;
  watch?: () => void;
  blobs?: BlobStore;
  sockets: AgentSockets;
}

export async function dailyLimit(dir: Directory, login: string, now = Date.now()): Promise<string | null> {
  const most = await dir.config.get("agent_daily_tokens");
  if (most === null) return null;
  const used = await dir.activity.serverTokens(login, now);
  const n = (v: number) => v.toLocaleString("en-US");
  return used < most
    ? null
    : `Your agent used ${n(used)} tokens on the server's keys today, and the limit for one day is ${n(most)}. It works again after midnight UTC, or now with your own API key (Settings, Agent).`;
}

const SETTINGS_KEPT = "5 seconds";
const BRIDGE_CHECK_MS = 3_000;

export const docOf = (url: URL): string | null => {
  const doc = url.searchParams.get("doc");
  return doc && /^[a-z0-9-]{1,64}$/.test(doc) ? doc : null;
};

const scopeOf = (login: string, doc: string | null) => (doc ? `thread:${doc}:${login}` : `you:${login}`);

interface BridgeSocket extends BridgeSocketEntry {
  /** The bridge's id, as its hello gave it. */
  readonly id: string;
  /** The process that connected before is still the one that runs. */
  readonly kept?: boolean;
}

interface Thread {
  agent: AgentSession;
  origin: string;
  page: unknown;
  resetGuides: () => void;
}

export class PersonAgents {
  private agents = new Map<string, Thread>();
  private bridgeStates = new Map<string, BridgeState>();
  private bridgeSockets = new Map<string, BridgeSocket>();
  private sockToBridge = new Map<string, { login: string; id: string }>();
  private bridgeGates = new Map<string, Promise<void>>();
  private bridgeCheckedAt = new Map<string, number>();
  private bridgesHydrated = false;
  private localLogs = new Map<string, Log>();
  private panelSeqs = new Map<string, number>();
  private origins = new Map<string, string>();
  private waiting: Waiting;
  private chats: ChatTables;
  private problems: PersonProblems;
  private rooms: OpenRooms;
  private settings: Cache.Cache<string, AgentSettings, Cause.UnknownError>;

  constructor(private deps: PersonAgentsDeps) {
    this.waiting = new Waiting(deps.sql, {
      log: (t) => this.localLogOf(t.login, t.doc, t.bridge, t.tid),
      tell: (t, ev) => this.tell(t, ev),
      send: (t, msg) => this.sendBridge(t.login, t.bridge, msg),
      socket: (t) => this.bridgeSockets.get(bridgeKey(t.login, t.bridge)),
      agent: (t) => this.agentOf(t),
    });
    this.chats = new ChatTables(deps.sql);
    this.problems = new PersonProblems(deps.sql);
    this.rooms = new OpenRooms(deps.sql);
    deps.sql.exec(
      "CREATE TABLE IF NOT EXISTS bridge_sessions (sock_id TEXT PRIMARY KEY, login TEXT NOT NULL, bridge_id TEXT NOT NULL, origin TEXT NOT NULL, bridge TEXT NOT NULL)"
    );
    deps.sql.exec("CREATE TABLE IF NOT EXISTS bridge_state (login TEXT PRIMARY KEY, picks TEXT NOT NULL, disconnected TEXT NOT NULL)");
    // The bridges a person disconnected from the page (bridge.ts, dismissed), in the order they did.
    deps.sql.exec(
      "CREATE TABLE IF NOT EXISTS bridge_dismissed (login TEXT NOT NULL, bridge_id TEXT NOT NULL, PRIMARY KEY (login, bridge_id))"
    );
    this.settings = Effect.runSync(
      Cache.makeWith((login: string) => Effect.tryPromise(() => deps.platform.agentSettings(login)), {
        capacity: 64,
        timeToLive: (exit) => (Exit.isSuccess(exit) ? SETTINGS_KEPT : 0),
      })
    );
  }

  private get platform() {
    return this.deps.platform;
  }

  private async session(login: string, doc: string | null, origin: string, name?: string, kept = false): Promise<Thread | string> {
    const cfg = await Effect.runPromise(
      (kept ? Cache.get : Cache.refresh)(this.settings, login).pipe(
        Effect.catch(({ cause: e }) =>
          Effect.succeed({
            missing: `the agent's settings couldn't be read (${e instanceof Error ? e.message : String(e)}); try again in a moment`,
          })
        )
      )
    );
    if ("missing" in cfg) return cfg.missing;
    const scope = scopeOf(login, doc);
    let s = this.agents.get(scope);
    if (s) {
      s.origin = origin;
      s.agent.configure(cfg);
      return s;
    }
    const state: { origin: string; name: string; turn: string | null; page: unknown } = {
      origin,
      name: name ?? login,
      turn: null,
      page: null,
    };
    const touched = new Map<string, DocRoute>();
    const role = () => this.platform.directory.users.isAdmin(login, { fresh: true });
    let admin = await role();
    const as = (isAdmin = admin): Caller => ({
      dir: this.platform.directory,
      who: { login, ...(isAdmin ? { admin: true } : {}), via: VIA.agent },
      name: state.name,
      origin: state.origin,
      ...(doc ? { here: doc } : {}),
      page: state.page,
      platform: this.platform,
      auth: authOps(this.platform, state.origin),
      ranIn: (d) => touched.set(d.id, d),
      turn: (state.turn ??= crypto.randomUUID()),
    });
    const store = tableStore(this.chats, scope, (running) => {
      if (running) this.deps.watch?.();
    });
    let [curTools, guides] = await Promise.all([toolsFor(as(), true), createSessionGuides(this.platform, doc)]);
    const live = this.agents.get(scope);
    if (live) return live;
    const mkTools = (t: typeof curTools) => agentTools(t, as, undefined, guides.afterTool);
    const hasFb = (t: typeof curTools) => t.some((x) => opsOf(x).includes("send_feedback"));
    const agent = startAgent({
      cfg,
      owner: login,
      admin,
      feedback: hasFb(curTools),
      docGuide: guides.current(),
      tools: mkTools(curTools),
      refresh: async (side) => {
        const [next, changed] = await Promise.all([role(), guides.refresh()]);
        if (next === admin && !changed) return;
        if (next !== admin) {
          admin = next;
          curTools = await toolsFor(as(admin), true);
          side.tools = mkTools(curTools);
        }
        side.systemPrompt = systemPrompt(login, admin, hasFb(curTools), guides.current());
      },
      store,
      stored: this.chats.load(scope),
      meta: { origin, name: state.name },
      modelChanged: () => {
        if (selected(this.bridgesOf(login), doc).on == "embedded") {
          const models = panelOptions(this.bridgesOf(login), doc, modelState(agent).models);
          this.event({ type: "model", enabled: true, thread: EMBEDDED_THREAD, ...modelState(agent), steer: true, models }, login, scope);
        }
      },
      limit: () => dailyLimit(this.platform.directory, login),
      used: (t) =>
        void this.platform.directory.activity
          .add(login, t.own ? { "in:own": t.input, "out:own": t.output } : { "in:server": t.input, "out:server": t.output })
          .catch((e: unknown) => console.log(`couldn't count ${login}'s tokens: ${e}`)),
    });
    agent.subscribe((ev) => {
      if (ev.t != "busy" || ev.busy) return;
      for (const d of touched.values()) void turnDone(as(), d);
      touched.clear();
      state.turn = null;
    });
    agent.subscribe((ev) => {
      if (selected(this.bridgesOf(login), doc).on == "embedded") this.event({ type: "agent", thread: EMBEDDED_THREAD, ev }, login, scope);
    });
    s = Object.assign(state, { agent, resetGuides: guides.reset });
    this.agents.set(scope, s);
    agent.resume().catch((e: unknown) => console.log(`couldn't resume ${login}'s agent: ${e}`));
    return s;
  }

  private ensureBridges(): void {
    if (this.bridgesHydrated) return;
    this.bridgesHydrated = true;
    const live = new Map<string, BridgeSocketEntry>();
    for (const s of this.deps.sockets.bridges()) live.set(s.sockId, s);
    const kept = loadBridges(this.deps.sql, live);
    for (const { login, id, entry } of kept.socks) {
      this.bridgeSockets.set(bridgeKey(login, id), { ...entry, id });
      this.sockToBridge.set(entry.sockId, { login, id });
    }
    for (const [login, origin] of kept.origins) this.origins.set(login, origin);
    for (const [login, state] of kept.states) this.bridgeStates.set(login, state);
  }

  private setBridgeState(login: string, state: BridgeState): void {
    this.bridgeStates.set(login, state);
    saveBridges(this.deps.sql, login, state, (id) => {
      const sock = this.bridgeSockets.get(bridgeKey(login, id));
      return sock ? { sockId: sock.sockId, origin: sock.info.origin || this.origins.get(login) || "" } : null;
    });
  }

  private originOf(login: string): string {
    const known = this.origins.get(login);
    if (known) return known;
    const { panels, bridges } = this.deps.sockets;
    const origin =
      [...panels()].find((p) => p.login == login && p.origin)?.origin ??
      [...bridges()].find((b) => b.info.login == login && b.info.origin)?.info.origin;
    if (origin) this.origins.set(login, origin);
    return origin ?? "http://localhost";
  }

  private bridgesOf(login: string): BridgeState {
    this.ensureBridges();
    return this.bridgeStates.get(login) ?? EMPTY_BRIDGES;
  }

  private localLogOf(login: string, doc: string | null, bridgeId: string, threadId: string): Log {
    const scope = localScopeOf(login, doc, bridgeId, threadId);
    let log = this.localLogs.get(scope);
    if (!log) {
      const stored = this.chats.load(scope);
      const live = this.bridgesOf(login).bridges.some((b) => b.id == bridgeId);
      log = !stored ? emptyLog() : live ? { items: stored.log, busy: stored.state.meta.busy == "1", undoable: 0 } : restoredLog(stored);
      this.localLogs.set(scope, log);
    }
    return log;
  }

  private saveLocalLog(login: string, doc: string | null, bridgeId: string, threadId: string, log: Log, from = 0): void {
    const scope = localScopeOf(login, doc, bridgeId, threadId);
    this.localLogs.set(scope, log);
    const start = Math.max(0, Math.min(from, log.items.length));
    this.chats.save(scope, {
      messages: { from: 0, items: [] },
      log: { from: start, items: start == 0 ? log.items : log.items.slice(start) },
      state: {
        running: false,
        queued: [],
        calls: {},
        model: localChoice(bridgeId),
        bound: null,
        stable: log.items.length,
        meta: { login, bridge: bridgeId, thread: threadId, ...(doc ? { doc } : {}), ...(log.busy ? { busy: "1" } : {}) },
        at: Date.now(),
      },
    });
  }

  private clearLocalBusy(login: string, doc: string | null, bridgeId: string, threadId: string): void {
    const log = this.localLogOf(login, doc, bridgeId, threadId);
    if (!log.busy) return;
    const from = reduce(log, { t: "busy", busy: false });
    this.saveLocalLog(login, doc, bridgeId, threadId, log, from < 0 ? log.items.length : from);
  }

  /** The bridge goes: none of its threads shows it at work. (Before its state goes: localLogOf.) */
  private clearBusy(login: string, bridgeId: string): void {
    for (const { meta } of this.chats.states(`local:${bridgeId}`))
      if (meta.login == login && meta.busy) this.clearLocalBusy(login, meta.doc ?? null, bridgeId, meta.thread);
  }

  private disconnectBridge(login: string, bridgeId: string, sockId?: string, code?: number, reason?: string): Promise<void> {
    this.ensureBridges();
    const key = bridgeKey(login, bridgeId);
    const current = this.bridgeSockets.get(key);
    if (sockId && current?.sockId != sockId) return Promise.resolve();
    this.bridgeSockets.delete(key);
    if (current) this.sockToBridge.delete(current.sockId);
    try {
      current?.close(code, reason);
    } catch {
      /* already closed */
    }
    this.clearBusy(login, bridgeId);
    const res = bridgeStep(this.bridgesOf(login), { on: "disconnect", id: bridgeId, now: Date.now(), code });
    this.setBridgeState(login, res.state);
    return res.notify ? this.notifyPanels(login, res.notify) : Promise.resolve();
  }

  private sendBridge(login: string, bridgeId: string, msg: ToBridge): boolean {
    this.ensureBridges();
    const sock = this.bridgeSockets.get(bridgeKey(login, bridgeId));
    if (!sock) return false;
    try {
      sock.send(JSON.stringify(msg));
      return true;
    } catch {
      queueMicrotask(() => void this.disconnectBridge(login, bridgeId, sock.sockId));
      return false;
    }
  }

  /** Combined panel state for `doc`, merging connected local agents (above) with embedded models (below). */
  private async panelState(login: string, doc: string | null, origin: string, name?: string, fresh = false) {
    this.origins.set(login, origin);
    const s = await this.session(login, doc, origin, name, !fresh);
    const embedded = typeof s == "string" ? null : s;
    const embeddedModels = embedded ? modelState(embedded.agent).models : [];
    const bState = this.bridgesOf(login);
    const models: PanelOption[] = panelOptions(bState, doc, embeddedModels);
    const now = selected(bState, doc);
    if (now.on != "embedded") {
      return {
        enabled: true as const,
        model: now.label,
        choice: localChoice(now.id),
        thread: now.thread,
        ...(now.on == "away" ? { disconnected: true as const, updating: now.bridge.updating } : now.bridge.steer ? { steer: true } : {}),
        models,
        log: this.localLogOf(login, doc, now.id, now.threadId),
      };
    }
    if (embedded) {
      // (Erga's own agent steers: a message during a run is the model's at its next turn, agents/run.ts.)
      return {
        enabled: true as const,
        ...modelState(embedded.agent),
        thread: EMBEDDED_THREAD,
        steer: true,
        models,
        log: embedded.agent.log(),
      };
    }
    return { enabled: false as const, reason: typeof s == "string" ? s : "the agent is off", ...(models.length ? { models } : {}) };
  }

  /** Pushes updated model/agent options and active thread log to open browser tabs for `targets` ("*" = all). */
  private notifyPanels(login: string, targets: readonly (string | "*")[]): Promise<void> {
    const all = targets.includes("*");
    const wanted = new Set<string | null>();
    for (const who of this.deps.sockets.panels()) if (who.login == login && (all || targets.includes(who.doc ?? ""))) wanted.add(who.doc);
    const origin = this.originOf(login);
    const sends: Promise<void>[] = [];
    for (const doc of wanted) {
      const seqKey = `${login}\n${doc ?? ""}`;
      const seq = (this.panelSeqs.get(seqKey) ?? 0) + 1;
      this.panelSeqs.set(seqKey, seq);
      sends.push(
        this.panelState(login, doc, origin).then((state) => {
          if (this.panelSeqs.get(seqKey) !== seq) return;
          this.event({ type: "model", ...state }, login, scopeOf(login, doc));
        })
      );
    }
    return Promise.all(sends).then(() => {});
  }

  async agentState(login: string, doc: string | null, origin: string, name?: string, fresh = false) {
    return this.panelState(login, doc, origin, name, fresh);
  }

  /** The connected agent that has this thread now. */
  private agentOf({ login, doc, bridge, tid }: AgentThread): ConnectedBridge | null {
    const b = this.bridgesOf(login).bridges.find((b) => b.id == bridge);
    return b && allowsDoc(b, doc) && bridgeThreadId(b, doc) == tid ? b : null;
  }

  /** The pages show this thread, also with its agent away. */
  private shows({ login, doc, bridge, tid }: AgentThread): boolean {
    const now = selected(this.bridgesOf(login), doc);
    return now.on != "embedded" && now.id == bridge && now.threadId == tid;
  }

  /** Puts an event in a connected agent's thread, and tells the pages. */
  private tell({ login, doc, bridge, tid }: AgentThread, event: LogEvent): void {
    const log = this.localLogOf(login, doc, bridge, tid);
    // Each line's time is this server's, never the bridge's clock.
    const ev = stamp(log, event);
    const touched = reduce(log, ev);
    this.saveLocalLog(login, doc, bridge, tid, log, ev.t == "reset" ? 0 : touched >= 0 ? touched : log.items.length);
    if (this.shows({ login, doc, bridge, tid }))
      this.event({ type: "agent", thread: localThreadKey(bridge, tid), ev }, login, scopeOf(login, doc));
  }

  async agentPrompt(
    login: string,
    origin: string,
    text: string,
    context: string | null,
    attached?: unknown,
    doc?: string | null,
    name?: string,
    id?: string,
    page?: unknown,
    retry?: PromptBody["retry"]
  ): Promise<{ ok: boolean; reason?: string }> {
    const targetDoc = doc ?? null;
    const ctx = context?.slice(0, 4000) || null;
    this.origins.set(login, origin);
    const changed = { ok: false, reason: "the conversation changed" };
    if (retry && !id) return changed;
    const at = selected(this.bridgesOf(login), targetDoc);
    if (at.on == "away") return { ok: false, reason: `${at.label} is disconnected` };
    if (at.on == "connected") {
      const { bridge, thread, threadId: tid } = at;
      const t = { login, doc: targetDoc, bridge: bridge.id, tid };
      const route = targetDoc ? await this.platform.directory.route(targetDoc).catch(() => null) : null;
      // It goes to the thread it was sent to, also with another agent picked meanwhile; one that has begun anew is another.
      const agent = this.agentOf(t);
      if (!agent && !this.shows(t)) return changed;
      const log = this.localLogOf(login, targetDoc, bridge.id, tid);
      if (id && log.items.some((i) => i.kind == "user" && i.id == id)) return { ok: true };
      if (retry && !sameConversation(retry, thread, localChoice(bridge.id), log)) return changed;
      const files = checkAttachments(attached);
      if (typeof files == "string") return { ok: false, reason: files };
      if (!text.trim() && !files.length) return { ok: false, reason: "say something" };
      const refs = fileRefs(files);
      const later = !agent || log.busy || log.items.some(waits);
      const mine = id ?? (later ? crypto.randomUUID() : undefined);
      const user = {
        t: "user" as const,
        text: text.slice(0, 20000),
        ...(refs.length ? { files: refs } : {}),
        ...(mine ? { id: mine } : {}),
      };
      const prompt = {
        type: "prompt" as const,
        doc: targetDoc,
        docAddress: route ? `/d/${route.id}` : null,
        text: user.text,
        context: ctx,
        ...(files.length ? { files } : {}),
        ...(mine ? { id: mine } : {}),
      };
      if (later && mine) {
        this.waiting.add(t, { ...user, id: mine }, prompt);
        return { ok: true };
      }
      this.tell(t, user);
      this.tell(t, { t: "busy", busy: true });
      if (this.sendBridge(login, bridge.id, prompt)) return { ok: true };
      this.tell(t, { t: "error", text: `${at.label} disconnected.` });
      this.tell(t, { t: "busy", busy: false });
      return { ok: false, reason: `${at.label} disconnected` };
    }
    const s = await this.session(login, targetDoc, origin, name);
    if (typeof s == "string") return { ok: false, reason: `the agent is off: ${s}` };
    const moved = () =>
      retry && !sameConversation(retry, selected(this.bridgesOf(login), targetDoc).thread, s.agent.modelChoice, s.agent.log());
    if (moved()) return changed;
    if (id && s.agent.log().items.some((i) => i.kind == "user" && i.id == id)) return { ok: true };
    // (While a run goes, prompt() steers it: agents/turn.ts.)
    const files = checkAttachments(attached);
    if (typeof files == "string") return { ok: false, reason: files };
    if (!text.trim() && !files.length) return { ok: false, reason: "say something" };
    const blobs = this.deps.blobs;
    if (blobs)
      for (const f of files)
        if (f.kind == "image") {
          const bytes = Base64.decode(f.data);
          if (Result.isSuccess(bytes)) f.blob = (await Effect.runPromise(storeBlob(blobs, bytes.success))).hash;
        }
    if (moved()) return changed;
    s.page = page ?? null;
    s.agent.prompt(text.slice(0, 20000), ctx, files, id ?? crypto.randomUUID());
    return { ok: true };
  }

  async conversation(login: string, doc: string | null): Promise<Log> {
    const now = selected(this.bridgesOf(login), doc);
    if (now.on != "embedded") return this.localLogOf(login, doc, now.id, now.threadId);
    const scope = scopeOf(login, doc);
    const live = this.agents.get(scope)?.agent.log();
    if (live) return live;
    const stored = this.chats.load(scope);
    return stored ? restoredLog(stored) : emptyLog();
  }

  async wake(): Promise<boolean> {
    return wakeRuns(this.chats, async (scope, state) => {
      const [, doc, login] = /^(?:you|thread:([a-z0-9-]+)):(.+)$/.exec(scope) ?? [];
      if (login && state.meta.origin) await this.session(login, doc ?? null, state.meta.origin, state.meta.name);
    });
  }

  async clearConversation(login: string, doc: string | null): Promise<Log> {
    const bState = this.bridgesOf(login);
    const now = selected(bState, doc);
    if (now.on == "away") return this.localLogOf(login, doc, now.id, now.threadId);
    if (now.on == "connected") {
      const lScope = localScopeOf(login, doc, now.id, now.threadId);
      this.localLogs.set(lScope, emptyLog());
      this.chats.clear(lScope);
      this.waiting.forget({ login, doc, bridge: now.id, tid: now.threadId });
      const nextThreadId = crypto.randomUUID();
      const res = bridgeStep(bState, { on: "reset", id: now.id, doc, nextThreadId });
      this.setBridgeState(login, res.state);
      this.sendBridge(login, now.id, { type: "reset", doc, threadId: nextThreadId });
      this.event({ type: "agent", thread: now.thread, ev: { t: "reset" } }, login, scopeOf(login, doc));
      if (res.notify) void this.notifyPanels(login, res.notify);
      return emptyLog();
    }
    const scope = scopeOf(login, doc);
    const s = this.agents.get(scope);
    if (s) {
      s.resetGuides();
      await s.agent.reset();
    } else {
      this.chats.clear(scope);
      this.event({ type: "agent", thread: EMBEDDED_THREAD, ev: { t: "reset" } }, login, scope);
    }
    return emptyLog();
  }

  async agentControl(login: string, doc: string | null, op: "reset" | "model" | "approve" | "deny", model?: string, choice?: string) {
    const scope = scopeOf(login, doc);
    if (op == "model") {
      const origin = this.originOf(login);
      const wasThread = selected(this.bridgesOf(login), doc).thread;
      if (!isLocalChoice(model) && model !== EMBEDDED_THREAD) {
        const s = this.agents.get(scope) ?? (await this.session(login, doc, origin));
        if (typeof s == "string") return { ok: false, reason: "the embedded agent isn't configured" };
        if (!model || !isModelChoice(model) || !s.agent.setModel(model))
          return { ok: false, reason: "that model isn't one you can use now" };
      }
      const res = bridgeStep(this.bridgesOf(login), { on: "select", doc, choice: model });
      if (!res.ok) return { ok: false, reason: "that connected agent isn't available" };
      this.setBridgeState(login, res.state);
      const state = await this.panelState(login, doc, origin);
      const payload = wasThread == selected(res.state, doc).thread ? { ...state, log: undefined } : state;
      this.event({ type: "model", ...payload }, login, scope);
      return { ok: true, ...payload };
    }
    const now = selected(this.bridgesOf(login), doc);
    if (now.on == "away") return { ok: false, reason: `${now.label} is disconnected` };
    if (now.on == "connected") {
      if (op == "reset") {
        await this.clearConversation(login, doc);
        return { ok: true };
      }
      if (!model) return { ok: false, reason: "missing call id" };
      const approve = op == "approve";
      const sent = this.sendBridge(login, now.id, { type: "answer", doc, id: model, approve, ...(choice ? { choice } : {}) });
      return sent ? { ok: true } : { ok: false, reason: "the connected agent disconnected" };
    }
    let s = this.agents.get(scope);
    if (!s && op != "reset") {
      const meta = this.chats.load(scope)?.state.meta;
      if (meta?.origin) {
        const opened = await this.session(login, doc, meta.origin, meta.name);
        if (typeof opened == "string") return { ok: false, reason: opened };
        s = opened;
      }
    }
    if (!s) {
      if (op == "reset") await this.clearConversation(login, doc);
      return { ok: op == "reset", reason: "the agent hasn't started" };
    }
    if (op == "approve" || op == "deny") {
      if (!s.agent.answer(model ?? "", op == "approve")) return { ok: false, reason: "that call no longer waits for your answer" };
    } else if (op == "reset") await this.clearConversation(login, doc);
    return { ok: true, ...modelState(s.agent) };
  }

  /**
   * The person disconnects a connected agent (`choice`), from the panel or Connected agents: its bridge ends the session
   * and forgets it (one away now is told when it comes back), and each thread on it goes to the next connected agent,
   * else the built-in one. The answer is the panel's state after it.
   */
  async disconnectAgent(login: string, doc: string | null, choice: string) {
    const id = bridgeIdOf(choice);
    const prev = this.bridgesOf(login);
    const res = id ? bridgeStep(prev, { on: "dismiss", id }) : null;
    if (!id || !res?.ok) return { ok: false as const, reason: "that connected agent isn't there" };
    this.clearBusy(login, id);
    this.waiting.drop(login, id);
    this.sendBridge(login, id, { type: "disconnect" });
    const sock = this.bridgeSockets.get(bridgeKey(login, id));
    this.bridgeSockets.delete(bridgeKey(login, id));
    if (sock) {
      this.sockToBridge.delete(sock.sockId);
      try {
        sock.close();
      } catch {
        /* already closed */
      }
    }
    this.setBridgeState(login, res.state);
    await this.notifyPanels(login, ["*"]);
    return { ok: true as const, ...(await this.panelState(login, doc, this.originOf(login))) };
  }

  /** The person's agents (bridge.ts, agentRows), each connected one with its machine. */
  async connectedAgents(login: string) {
    return agentRows(this.bridgesOf(login), (id) => this.bridgeSockets.get(bridgeKey(login, id))?.info.label ?? null);
  }

  // -- live room registry & revocation eviction

  trackRoom(login: string, docId: string, grantId: string | null): void {
    this.rooms.track(login, docId, grantId);
  }
  untrackRoom(login: string, docId: string, grantId: string | null): void {
    this.rooms.untrack(login, docId, grantId);
  }
  openRooms(login: string, grantId?: string): string[] {
    return this.rooms.list(login, grantId);
  }
  clearRooms(login: string, docIds: readonly string[], grantId?: string): void {
    this.rooms.clear(login, docIds, grantId);
  }

  reportProblem(login: string, p: DeliveredProblem): { deliveredToBridge: boolean } {
    this.ensureBridges();
    return this.problems.report(login, p, this.bridgesOf(login.toLowerCase()), (u, id, m) => this.sendBridge(u, id, m));
  }
  clearProblems(login: string, docId: string, paths: readonly string[], grantId?: string): void {
    this.ensureBridges();
    this.problems.clear(login, docId, paths, grantId, this.bridgesOf(login.toLowerCase()), (u, id, m) => this.sendBridge(u, id, m));
  }
  takeProblems(login: string, grantId: string): PendingProblem[] {
    return this.problems.take(login, grantId);
  }

  private clearLiveBridgeChecks(): void {
    for (const [k, at] of this.bridgeCheckedAt) if (at >= 0) this.bridgeCheckedAt.delete(k);
  }

  /** Evicts live and hibernated bridge (and, on removal, panel) sockets with 4401 ("revoked"). */
  async evict(login: string, grantId?: string): Promise<number> {
    this.ensureBridges();
    const who = login.toLowerCase();
    const matches = (info: BridgeInfo) => info.login.toLowerCase() == who && (grantId == null || info.grantId == grantId);
    const closedSocks = new Set<string>();
    const tasks: Promise<void>[] = [];
    for (const sock of [...this.bridgeSockets.values()]) {
      if (!matches(sock.info)) continue;
      closedSocks.add(sock.sockId);
      tasks.push(this.disconnectBridge(sock.info.login, sock.id, sock.sockId, 4401, "revoked"));
    }
    for (const b of this.deps.sockets.bridges()) {
      if (closedSocks.has(b.sockId) || !matches(b.info)) continue;
      closedSocks.add(b.sockId);
      try {
        b.close(4401, "revoked");
      } catch {}
    }
    if (grantId == null) {
      for (const p of this.deps.sockets.panels()) {
        if (p.login.toLowerCase() != who) continue;
        try {
          p.close?.(4401, "revoked");
        } catch {}
      }
    }
    this.clearLiveBridgeChecks();
    for (const sockId of closedSocks) this.bridgeCheckedAt.set(sockId, -1);
    await Promise.all(tasks);
    return closedSocks.size;
  }

  private gateBridge(sockId: string, step: () => Promise<{ done: Promise<void> }>): Promise<void> {
    const prev = this.bridgeGates.get(sockId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((r) => void (release = r));
    this.bridgeGates.set(sockId, gate);
    return prev
      .catch(() => {})
      .then(async () => {
        let done: Promise<void>;
        try {
          ({ done } = await step());
        } finally {
          release();
          if (this.bridgeGates.get(sockId) === gate) this.bridgeGates.delete(sockId);
        }
        return await done;
      });
  }

  private async bridgeAllowed(info: BridgeInfo): Promise<boolean> {
    const { grants, directory } = this.platform;
    if (info.grantId && grants?.live && !(await grants.live(info.login, info.grantId).catch(() => false))) return false;
    if (directory?.users?.allowed && !(await directory.users.allowed(info.login).catch(() => false))) return false;
    return true;
  }

  // -- local agent bridge sockets (/api/agent/bridge)

  /** Attachment metadata for a hibernatable panel WebSocket (/api/agent/events). */
  panelAttachment(request: Request): PanelSocketAttachment {
    const url = new URL(request.url);
    const login = request.headers.get("x-erga-login") ?? "";
    const doc = docOf(url);
    return { kind: "panel", login, doc, scope: scopeOf(login, doc), origin: url.origin };
  }

  /** Handles one frame from a local bridge WebSocket in strict per-socket FIFO order (before and after DO hibernation). */
  bridgeMessage(entry: BridgeSocketEntry, raw: string): Promise<void> {
    const parsed = raw == PING || raw == PONG ? null : parseFromBridge(raw);
    const fresh = parsed?.type != "event";
    const hasAuth = typeof this.platform.grants?.live == "function" || typeof this.platform.directory?.users?.allowed == "function";
    const fast = this.bridgeCheckedAt.get(entry.sockId);
    if (!this.bridgeGates.has(entry.sockId)) {
      if (fast === -1) return Promise.resolve();
      if (!hasAuth || (!fresh && fast != null && Date.now() - fast < BRIDGE_CHECK_MS)) return this.handleBridgeFrame(entry, raw, parsed);
    }
    return this.gateBridge(entry.sockId, async () => {
      const at = this.bridgeCheckedAt.get(entry.sockId);
      if (at === -1) return { done: Promise.resolve() };
      const now = Date.now();
      if (hasAuth && (fresh || at == null || now - at >= BRIDGE_CHECK_MS)) {
        if (!(await this.bridgeAllowed(entry.info))) {
          this.bridgeCheckedAt.set(entry.sockId, -1);
          try {
            entry.close(4401, "revoked");
          } catch {}
          await this.evict(entry.info.login, entry.info.grantId || undefined);
          return { done: Promise.resolve() };
        }
        if (this.bridgeCheckedAt.get(entry.sockId) === -1) return { done: Promise.resolve() };
        if (this.bridgeCheckedAt.size > 1_000) this.clearLiveBridgeChecks();
        this.bridgeCheckedAt.set(entry.sockId, now);
      }
      return { done: this.handleBridgeFrame(entry, raw, parsed) };
    });
  }

  private handleBridgeFrame(entry: BridgeSocketEntry, raw: string, parsed?: ReturnType<typeof parseFromBridge>): Promise<void> {
    this.ensureBridges();
    const { info, sockId, send, close } = entry;
    if (info.origin) this.origins.set(info.login, info.origin);
    const current = this.sockToBridge.get(sockId);
    let bridgeId = current?.id ?? null;

    if (raw == PING) {
      try {
        send(PONG);
      } catch {
        if (bridgeId) return this.disconnectBridge(info.login, bridgeId, sockId);
      }
      return Promise.resolve();
    }
    if (raw == PONG) return Promise.resolve();
    const msg = parsed !== undefined ? parsed : parseFromBridge(raw);
    if (!msg) return Promise.resolve();

    const applyAndNotify = (res: ReturnType<typeof bridgeStep>): Promise<void> => {
      this.setBridgeState(info.login, res.state);
      return res.notify ? this.notifyPanels(info.login, res.notify) : Promise.resolve();
    };

    if (msg.type == "hello") {
      const doc = msg.doc ?? null;
      if (info.onlyDoc && doc && doc != info.onlyDoc) return Promise.resolve();
      // Disconnected from the page, and back by itself (a restart, a machine that was away): it is told to stop.
      if (msg.reconnect && this.bridgesOf(info.login).dismissed.includes(msg.id)) {
        try {
          send(JSON.stringify({ type: "disconnect" } satisfies ToBridge));
          close();
        } catch {
          /* already closed */
        }
        return Promise.resolve();
      }
      const tasks: Promise<void>[] = [];
      if (bridgeId && bridgeId != msg.id) tasks.push(this.disconnectBridge(info.login, bridgeId, sockId));
      bridgeId = msg.id;
      const sock: BridgeSocket = { ...entry, id: bridgeId, kept: msg.kept };
      const prev = this.bridgeSockets.get(bridgeKey(info.login, bridgeId));
      if (prev && prev.sockId != sockId) {
        this.sockToBridge.delete(prev.sockId);
        try {
          prev.close();
        } catch {
          /* already closed */
        }
      }
      this.bridgeSockets.set(bridgeKey(info.login, bridgeId), sock);
      this.sockToBridge.set(sockId, { login: info.login, id: bridgeId });
      tasks.push(
        applyAndNotify(
          bridgeStep(this.bridgesOf(info.login), {
            on: "connect",
            fallbackThreadId: crypto.randomUUID(),
            ...(msg.reconnect ? { reconnect: true } : {}),
            bridge: {
              id: msg.id,
              agent: msg.agent,
              label: msg.label,
              version: msg.version ?? "dev",
              grantId: info.grantId,
              onlyDoc: info.onlyDoc,
              doc: doc ?? info.onlyDoc,
              sessionId: msg.sessionId ?? null,
              threadId: msg.threadId ?? null,
              cwd: msg.cwd ?? null,
              ...(msg.attached ? { attached: true } : {}),
              ...(msg.steer ? { steer: true } : {}),
              connectedAt: Date.now(),
            },
          })
        )
      );
      this.waiting.bridge(info.login, bridgeId);
      if (msg.version && msg.version != "dev") {
        const offer = () => {
          const b = assetManifest()?.bridge;
          if (b && msg.version != b.version) this.sendBridge(info.login, msg.id, { type: "update", version: b.version, sha256: b.sha256 });
        };
        if (assetManifest()) offer();
        else tasks.push(loadAssets(this.platform, info.origin).then(offer));
      }
      return Promise.all(tasks).then(() => {});
    }

    if (!bridgeId || (info.onlyDoc && msg.doc != info.onlyDoc)) return Promise.resolve();

    if (msg.type == "bind") {
      const bound = applyAndNotify(
        bridgeStep(this.bridgesOf(info.login), {
          on: "bind",
          id: bridgeId,
          doc: msg.doc,
          label: msg.label,
          sessionId: msg.sessionId,
          threadId: msg.threadId,
          fallbackThreadId: crypto.randomUUID(),
          cwd: msg.cwd,
          ...(msg.attached !== undefined ? { attached: msg.attached } : {}),
          ...(msg.reconnect ? { reconnect: true } : {}),
        })
      );
      this.waiting.bridge(info.login, bridgeId);
      return bound;
    }

    if (msg.type == "unbind") {
      const prev = this.bridgesOf(info.login);
      const had = prev.bridges.find((b) => b.id == bridgeId);
      if (had && had.docs.includes(msg.doc)) this.clearLocalBusy(info.login, msg.doc, bridgeId, bridgeThreadId(had, msg.doc));
      return applyAndNotify(bridgeStep(prev, { on: "unbind", id: bridgeId, doc: msg.doc, now: Date.now() }));
    }

    if (msg.type == "steered") {
      const got = msg.ok ? (msg.waiting ? "later" : "yes") : msg.unconfirmed ? "maybe" : msg.busy ? "busy" : "no";
      this.waiting.answer(info.login, bridgeId, msg.doc, { id: msg.id, got, why: msg.reason });
      return Promise.resolve();
    }

    const b = this.bridgesOf(info.login).bridges.find((x) => x.id == bridgeId);
    if (!b) return Promise.resolve();
    const t = { login: info.login, doc: msg.doc, bridge: bridgeId, tid: bridgeThreadId(b, msg.doc) };

    if (msg.type == "event") {
      const { ev } = msg;
      this.tell(t, ev);
      if (ev.t == "read" || ev.t == "reset") this.waiting.forget(t);
      if (ev.t == "read" || (ev.t == "busy" && !ev.busy) || (ev.t == "tool" && (ev.status == "done" || ev.status == "error")))
        this.waiting.bridge(info.login, bridgeId);
      return Promise.resolve();
    }

    if (msg.type == "log") {
      const waiting = this.localLogOf(t.login, t.doc, t.bridge, t.tid).items.filter(waits);
      const next: Log = { items: [...msg.log.items, ...waiting], busy: msg.log.busy, undoable: msg.log.undoable };
      this.saveLocalLog(info.login, msg.doc, bridgeId, t.tid, next);
      if (this.shows(t))
        this.event({ type: "log", thread: localThreadKey(bridgeId, t.tid), log: next }, info.login, scopeOf(info.login, msg.doc));
      return Promise.resolve();
    }

    if (msg.type == "turn_done") {
      if (!msg.doc) return Promise.resolve();
      const who = { login: info.login, ...(info.onlyDoc ? { onlyDoc: info.onlyDoc } : {}), via: VIA.token(info.label) };
      return this.platform.directory
        .openAs(who, "d", msg.doc)
        .then((found) => {
          if (!found || !roleMay(found.role, "edit")) return;
          const caller: Caller = {
            dir: this.platform.directory,
            who,
            name: info.login,
            origin: info.origin,
            platform: this.platform,
            auth: authOps(this.platform, info.origin),
          };
          const route: DocRoute = { id: found.doc.id, owner: found.doc.owner };
          return turnDone(caller, route);
        })
        .catch(() => {});
    }

    return Promise.resolve();
  }

  /** Handles close/error on a hibernatable bridge WebSocket. */
  bridgeClosed(sockId: string, code?: number): Promise<void> {
    const run = () => {
      this.ensureBridges();
      this.bridgeCheckedAt.delete(sockId);
      const found = this.sockToBridge.get(sockId);
      return found ? this.disconnectBridge(found.login, found.id, sockId, code) : Promise.resolve();
    };
    return this.bridgeGates.has(sockId) ? this.gateBridge(sockId, async () => ({ done: run() })) : run();
  }

  // -- live updates: the event stream of one person's pages

  private event(data: Record<string, unknown>, login: string, scope?: string) {
    const text = JSON.stringify(data);
    for (const p of this.deps.sockets.panels()) {
      if (p.login != login || (scope && p.scope != scope)) continue;
      try {
        p.send(text);
      } catch {
        /* gone: its close comes */
      }
    }
  }
}

export type PersonAgentObject = Pick<
  PersonAgents,
  "agentState" | "agentPrompt" | "agentControl" | "disconnectAgent" | "connectedAgents" | "conversation" | "clearConversation" | "evict"
> & {
  trackRoom(login: string, docId: string, grantId: string | null): Promise<void>;
  untrackRoom(login: string, docId: string, grantId: string | null): Promise<void>;
  reportProblem?(login: string, problem: DeliveredProblem): Promise<void>;
  clearProblems?(login: string, docId: string, paths: readonly string[], grantId?: string): Promise<void>;
  takeProblems?(login: string, grantId: string): Promise<PendingProblem[]>;
  fetch(request: Request): Promise<Response>;
};

declare module "../../server/platform.ts" {
  interface Platform {
    /** A person's agent: their own object, named by their login. */
    personAgent(login: string): PersonAgentObject;
  }
}
