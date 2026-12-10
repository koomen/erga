// The service pane's connection to its agent service, as one state (AGENTS.md, rule 6): who the browser is at the
// service, and the window that the pane opens for the person to sign in there. Pure: client/agent/service-panel.ts
// keeps the state, opens and closes the window, and asks the service again each second while the window is open.
//
// The person leaves Erga only for the service's own sign-in, in a small window; when the service knows them, the
// pane closes the window and goes on, with nothing for the person to do.

import type { LogItem } from "../../contracts/http/agent-log";
import type { AgentServiceIdentity } from "./service-adapter";

export type ConnectState =
  | { readonly at: "checking" }
  | { readonly at: "connected"; readonly user: string }
  /** The service gave no answer: Try again. */
  | { readonly at: "unreachable"; readonly reason: string }
  /** Not signed in at the service: the Connect card, where the service names its sign-in page. */
  | { readonly at: "signed-out"; readonly reason: string; readonly signIn?: string }
  /** The sign-in window is open. */
  | { readonly at: "connecting"; readonly reason: string; readonly signIn: string };

export type ConnectEvent =
  /** The service's answer to "who is this browser?". */
  | { readonly t: "identity"; readonly id: AgentServiceIdentity }
  /** The person pressed Connect. */
  | { readonly t: "connect" }
  /** The person closed the window (or the browser opened none). */
  | { readonly t: "window-closed" };

/** `open` and `close` the window; `load` the conversation of the person the service now knows. */
export type ConnectEffect = "open" | "close" | "load";

export function connectStep(s: ConnectState, ev: ConnectEvent): { state: ConnectState; effects: ConnectEffect[] } {
  switch (ev.t) {
    case "identity": {
      if (ev.id.ok) return { state: { at: "connected", user: ev.id.user }, effects: s.at == "connecting" ? ["close", "load"] : ["load"] };
      // While the window is open the service says "not signed in" until the person is: the window stays.
      if (s.at == "connecting") return { state: s, effects: [] };
      return {
        state: ev.id.unreachable
          ? { at: "unreachable", reason: ev.id.reason }
          : { at: "signed-out", reason: ev.id.reason, ...(ev.id.signInUrl ? { signIn: ev.id.signInUrl } : {}) },
        effects: [],
      };
    }
    case "connect":
      return s.at == "signed-out" && s.signIn
        ? { state: { at: "connecting", reason: s.reason, signIn: s.signIn }, effects: ["open"] }
        : { state: s, effects: [] };
    case "window-closed":
      return s.at == "connecting"
        ? { state: { at: "signed-out", reason: s.reason, signIn: s.signIn }, effects: [] }
        : { state: s, effects: [] };
  }
}

/** The Connect card's id in the pane's log: its button's answer is the person's press (service-panel.ts, connect). */
export const CONNECT_CARD = "service-connect";

/** The card a person who is not signed in at the service sees, in place of a conversation: one button. */
export const connectCard = (name: string): LogItem => ({
  kind: "tool",
  id: CONNECT_CARD,
  name: "connect",
  path: null,
  status: "asking",
  detail: `To use ${name} here, connect it once.\nA window opens for you to sign in. Then ${name} works in your documents as you.`,
  choices: [{ id: "connect", label: `Connect ${name}`, kind: "allow" }],
});
