// The sockets of a person's agent object (agents/person/sessions.ts): the panels' event streams and the local
// bridges', each with what its hibernated WebSocket keeps as its attachment (worker/objects/person-agent.ts).

/** A panel event socket's metadata (kept as a hibernated WebSocket attachment). */
export interface PanelSocketAttachment {
  readonly kind: "panel";
  readonly login: string;
  readonly doc: string | null;
  readonly scope: string;
  readonly origin: string;
}

/** A local bridge socket's metadata (kept as a hibernated WebSocket attachment; bounded size). */
export interface BridgeSocketAttachment {
  readonly kind: "bridge";
  readonly sockId: string;
  readonly info: BridgeInfo;
}

export type AgentSocketAttachment = PanelSocketAttachment | BridgeSocketAttachment;

export interface PanelSocketEntry extends PanelSocketAttachment {
  send(text: string): void;
  close?(code?: number, reason?: string): void;
}

export interface BridgeSocketEntry {
  readonly sockId: string;
  readonly info: BridgeInfo;
  send(text: string): void;
  close(code?: number, reason?: string): void;
}

/** Hibernatable WebSockets owned by the host (Cloudflare DO `ctx.getWebSockets()` + attachments). */
export interface AgentSockets {
  panels(): Iterable<PanelSocketEntry>;
  bridges(): Iterable<BridgeSocketEntry>;
}

export interface BridgeInfo {
  login: string;
  grantId: string;
  label: string;
  onlyDoc: string | null;
  origin: string;
}
