// Each person's agent, as a Durable Object (one per person, named by their login): the Cloudflare side of
// agents/person/sessions.ts. It gives the agent its SQLite and the Platform, forwards the calls the Worker makes
// (RPC), accepts panel and bridge WebSockets via the hibernation API so idle sockets do not hold the object awake,
// and wakes a run a restart cut off (its alarm). Each thread's conversation (one for each document, scope
// "thread:<doc>:<login>", and one for the rest of Erga, scope "you:<login>") is kept step by step
// (agents/checkpoint.ts, in agents/chat-store.ts's tables).
//
// (Before the one agent, it kept each person's conversations with a document's own agent, scope "doc:<id>": rows that
// stay, and that nothing wakes.)
//
// Trap: this Durable Object runs in its own isolate apart from the Worker (on both Cloudflare and AWS celld), so
// server/app.ts's loadAssets() does not populate assetManifest() here. Load it via ensureAssets() before bridge
// frames or embedded agent turns read the manifest (bridge auto-update offers, shared parts).

import { DurableObject } from "cloudflare:workers";
import { STALE_MS } from "../../agents/chat-store";
import type { PromptBody } from "../../contracts/http/agent.ts";
import { PersonAgents, type PersonAgentObject } from "../../agents/person/sessions.ts";
import type { AgentSocketAttachment, BridgeInfo, BridgeSocketEntry, PanelSocketEntry } from "../../agents/person/sockets.ts";
import type { DeliveredProblem, PendingProblem } from "../../shared/problem-hold.ts";
import { PING, PONG } from "../../contracts/room/socket.ts";
import { assetManifest, loadAssets } from "../../server/pages/index.ts";
import type { Platform } from "../../server/platform.ts";
import { blobsOf } from "../blobs";
import { directoryOf } from "../d1";
import type { Env } from "../env";
import { platform } from "../platform";
import { traced } from "../agent-trace";
import { documentOf } from "./document-stub";

const dec = new TextDecoder();

export class PersonAgent extends DurableObject<Env> implements PersonAgentObject {
  private sql = {
    exec: <T>(query: string, ...params: (string | number | null)[]) => this.ctx.storage.sql.exec(query, ...params).toArray() as T[],
    transaction: <R>(f: () => R) => this.ctx.storage.transactionSync(f),
  };
  private p: Platform;
  private agents: PersonAgents;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Panel and bridge pings are answered at the edge without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
    this.p = platform(this.env);
    this.agents = new PersonAgents({
      sql: this.sql,
      platform: this.p,
      blobs: blobsOf(this.env),
      watch: () => void this.watch(),
      sockets: {
        panels: () =>
          this.ctx.getWebSockets().flatMap((ws): PanelSocketEntry[] => {
            const att = ws.deserializeAttachment() as AgentSocketAttachment | null;
            return att?.kind == "panel"
              ? [{ ...att, send: (text) => ws.send(text), close: (code, reason) => this.closeSocket(ws, code, reason) }]
              : [];
          }),
        bridges: () =>
          this.ctx.getWebSockets().flatMap((ws): BridgeSocketEntry[] => {
            const att = ws.deserializeAttachment() as AgentSocketAttachment | null;
            return att?.kind == "bridge" ? [this.bridgeEntry(ws, att.sockId, att.info)] : [];
          }),
      },
    });
    // Local development only: a line as each call of the agent panel's routes ends here (worker/agent-trace.ts).
    this.agents = traced(env, "PersonAgents", this.agents, [
      "agentState",
      "agentPrompt",
      "agentControl",
      "disconnectAgent",
      "connectedAgents",
      "conversation",
      "clearConversation",
    ]);
  }

  private closeSocket(ws: WebSocket, code = 1000, reason = "closed"): void {
    try {
      ws.close(code, reason);
    } catch {
      /* already closed, or a code that can't be sent back */
    }
  }

  private bridgeEntry(ws: WebSocket, sockId: string, info: BridgeInfo): BridgeSocketEntry {
    return {
      sockId,
      info,
      send: (text) => ws.send(text),
      close: (code, reason) => this.closeSocket(ws, code, reason),
    };
  }

  private ensureAssets(origin?: string): Promise<void> {
    return loadAssets(this.p, origin).catch(() => {});
  }

  async agentState(login: string, doc: string | null, origin: string, name?: string, fresh?: boolean) {
    await this.ensureAssets(origin);
    return this.agents.agentState(login, doc, origin, name, fresh);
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
    steer?: boolean,
    retry?: PromptBody["retry"]
  ) {
    await this.ensureAssets(origin);
    return this.agents.agentPrompt(login, origin, text, context, attached, doc, name, id, page, steer, retry);
  }
  agentControl(login: string, doc: string | null, op: "reset" | "model" | "approve" | "deny", model?: string, choice?: string) {
    return this.agents.agentControl(login, doc, op, model, choice);
  }
  disconnectAgent(login: string, doc: string | null, choice: string) {
    return this.agents.disconnectAgent(login, doc, choice);
  }
  connectedAgents(login: string) {
    return this.agents.connectedAgents(login);
  }
  conversation(login: string, doc: string | null) {
    return this.agents.conversation(login, doc);
  }
  clearConversation(login: string, doc: string | null) {
    return this.agents.clearConversation(login, doc);
  }
  async trackRoom(login: string, docId: string, grantId: string | null): Promise<void> {
    this.agents.trackRoom(login, docId, grantId);
  }
  async untrackRoom(login: string, docId: string, grantId: string | null): Promise<void> {
    this.agents.untrackRoom(login, docId, grantId);
  }
  async reportProblem(login: string, problem: DeliveredProblem): Promise<void> {
    this.agents.reportProblem(login, problem);
  }
  async clearProblems(login: string, docId: string, paths: readonly string[], grantId?: string): Promise<void> {
    this.agents.clearProblems(login, docId, paths, grantId);
  }
  async takeProblems(login: string, grantId: string): Promise<PendingProblem[]> {
    return this.agents.takeProblems(login, grantId);
  }
  /** Evicts live bridge, panel (on removal), and tracked document room sockets for `login` (or one `grantId`). */
  async evict(login: string, grantId?: string): Promise<number> {
    const who = login.toLowerCase();
    if (grantId == null) {
      const dir = directoryOf(this.env);
      dir.users.forget(who);
      dir.forgetAccess(who);
    }
    let closed = await this.agents.evict(who, grantId);
    const docs = this.agents.openRooms(who, grantId);
    const done: string[] = [];
    await Promise.all(
      docs.map(async (docId) => {
        for (let tries = 0; tries < 2; tries++) {
          try {
            closed += await documentOf(this.env, docId).evict(who, grantId);
            done.push(docId);
            return;
          } catch {
            /* retry once on transient RPC failure */
          }
        }
      })
    );
    this.agents.clearRooms(who, done, grantId);
    return closed;
  }
  /** The panel's events or a local agent bridge socket (both hibernatable WebSockets). */
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.headers.get("Upgrade")?.toLowerCase() != "websocket") return new Response("Upgrade required", { status: 426 });
    if (url.pathname == "/api/agent/bridge") {
      const origin = request.headers.get("x-erga-origin") || url.origin;
      await this.ensureAssets(origin);
      const { 0: client, 1: server } = new WebSocketPair();
      this.ctx.acceptWebSocket(server);
      const info: BridgeInfo = {
        login: request.headers.get("x-erga-login") ?? "",
        grantId: request.headers.get("x-erga-grant-id") ?? "",
        label: request.headers.get("x-erga-grant-label") || "Agent",
        onlyDoc: request.headers.get("x-erga-only-doc") || null,
        origin,
      };
      server.serializeAttachment({ kind: "bridge", sockId: crypto.randomUUID(), info } satisfies AgentSocketAttachment);
      return new Response(null, { status: 101, webSocket: client });
    }
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(this.agents.panelAttachment(request) satisfies AgentSocketAttachment);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const raw = typeof message == "string" ? message : dec.decode(message);
    if (raw == PING) {
      try {
        ws.send(PONG);
      } catch {
        /* closing */
      }
      return;
    }
    const att = ws.deserializeAttachment() as AgentSocketAttachment | null;
    if (att?.kind == "bridge") {
      if (!assetManifest()) await this.ensureAssets(att.info.origin);
      await this.agents.bridgeMessage(this.bridgeEntry(ws, att.sockId, att.info), raw);
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    const att = ws.deserializeAttachment() as AgentSocketAttachment | null;
    if (att?.kind == "bridge") await this.agents.bridgeClosed(att.sockId, code);
    this.closeSocket(ws, code, reason);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    const att = ws.deserializeAttachment() as AgentSocketAttachment | null;
    if (att?.kind == "bridge") await this.agents.bridgeClosed(att.sockId);
  }

  /** While a run goes: the alarm looks again a little after its checkpoints should have come. */
  private async watch(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) == null) await this.ctx.storage.setAlarm(Date.now() + STALE_MS + 5_000);
  }

  /** A run with no checkpoint for a while: it goes on from its last checkpoint, if it isn't running. */
  async alarm(): Promise<void> {
    await this.ensureAssets();
    if (await this.agents.wake()) await this.ctx.storage.setAlarm(Date.now() + STALE_MS);
  }
}
