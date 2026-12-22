// A person's agents object (agents/person/sessions.ts) with its sockets in memory: `join` is a page's panel that
// listens, `joinBridge` a local agent's bridge that connects. In the product the sockets are the object's own
// hibernated ones (worker/objects/person-agent.ts; its sleep and wake: person-agent-hibernation.test.ts).

import { PersonAgents, type PersonAgentsDeps } from "../../agents/person/sessions.ts";
import type { BridgeInfo, BridgeSocketEntry, PanelSocketEntry } from "../../agents/person/sockets.ts";

export class TestAgents extends PersonAgents {
  readonly panels: Set<PanelSocketEntry>;
  readonly bridges: Map<string, BridgeSocketEntry>;

  constructor(deps: Omit<PersonAgentsDeps, "sockets">) {
    const panels = new Set<PanelSocketEntry>();
    const bridges = new Map<string, BridgeSocketEntry>();
    super({ ...deps, sockets: { panels: () => panels, bridges: () => bridges.values() } });
    this.panels = panels;
    this.bridges = bridges;
  }

  /** The answer ends it. */
  join(request: Request, send: (text: string) => void): () => void {
    const panel: PanelSocketEntry = { ...this.panelAttachment(request), send };
    this.panels.add(panel);
    return () => void this.panels.delete(panel);
  }

  joinBridge(info: BridgeInfo, send: (text: string) => void, close: BridgeSocketEntry["close"]) {
    const sockId = crypto.randomUUID();
    const entry: BridgeSocketEntry = {
      sockId,
      info,
      send,
      close: (code, reason) => {
        this.bridges.delete(sockId);
        close(code, reason);
      },
    };
    this.bridges.set(sockId, entry);
    return {
      message: (raw: string) => this.bridgeMessage(entry, raw),
      close: (code?: number) => {
        this.bridges.delete(sockId);
        return this.bridgeClosed(sockId, code);
      },
    };
  }
}
