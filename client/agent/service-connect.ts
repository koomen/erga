// The service pane's connection to its agent service, as one state (AGENTS.md, rule 6): who the browser is at the
// service, and the one window that the pane opens on a page of the service: its sign-in page, or the connect address
// of a connection that a run asked for. Pure: client/agent/service-panel.ts keeps the state, opens and closes the
// window, and asks the service again each second while the window is open.
//
// The person leaves Erga only for a question that is the service's to ask, in a small window; when the service has
// its answer (it knows the person; its run goes on), the pane goes on. Its "close" of the window does nothing in a
// browser: the window has no opener, for the tab's safety, so only the person or the service's own page can close it
// (service-panel.ts, openServiceWindow).

import type { LogItem } from "../../contracts/http/agent-log";
import { qmKeychain, type AgentServiceConnection, type AgentServiceIdentity } from "./service-adapter";

export type ConnectState =
  | { readonly at: "checking" }
  | { readonly at: "connected"; readonly user: string }
  /** The service gave no answer: Try again. */
  | { readonly at: "unreachable"; readonly reason: string }
  /**
   * Not signed in at the service: the Connect card, where the service names its sign-in page. With `other`, signed
   * in there as that account, which is not the Erga person's: the Switch account card.
   */
  | { readonly at: "signed-out"; readonly reason: string; readonly signIn?: string; readonly other?: string }
  /** The sign-in window is open. */
  | { readonly at: "connecting"; readonly reason: string; readonly signIn: string; readonly other?: string }
  /** Connected, and the window is open on a connection's page (`url`). */
  | { readonly at: "adding"; readonly user: string; readonly url: string };

export type ConnectEvent =
  /** The service's answer to "who is this browser?". */
  | { readonly t: "identity"; readonly id: AgentServiceIdentity }
  /** The person pressed Connect. */
  | { readonly t: "connect" }
  /** The person pressed a connection card's Connect. */
  | { readonly t: "card"; readonly url: string }
  /** The service went on in the thread (it runs again, or it has said more): it has the connection. */
  | { readonly t: "went-on" }
  /** The person closed the window (or the browser opened none). */
  | { readonly t: "window-closed" };

/** `open` and `close` the window; `load` the conversation of the person the service now knows; `reload` the thread. */
export type ConnectEffect = "open" | "close" | "load" | "reload";

export function connectStep(s: ConnectState, ev: ConnectEvent): { state: ConnectState; effects: ConnectEffect[] } {
  switch (ev.t) {
    case "identity": {
      if (ev.id.ok)
        return s.at == "adding"
          ? { state: s, effects: [] }
          : { state: { at: "connected", user: ev.id.user }, effects: s.at == "connecting" ? ["close", "load"] : ["load"] };
      // While the window is open the service says "not signed in" until the person is: the window stays.
      if (s.at == "connecting") return { state: s, effects: [] };
      return {
        state: ev.id.unreachable
          ? { at: "unreachable", reason: ev.id.reason }
          : {
              at: "signed-out",
              reason: ev.id.reason,
              ...(ev.id.signInUrl ? { signIn: ev.id.signInUrl } : {}),
              ...(ev.id.other ? { other: ev.id.other } : {}),
            },
        effects: s.at == "adding" ? ["close"] : [],
      };
    }
    case "connect":
      return s.at == "signed-out" && s.signIn
        ? { state: { ...s, at: "connecting", signIn: s.signIn }, effects: ["open"] }
        : { state: s, effects: [] };
    case "card":
      return s.at == "connected" ? { state: { at: "adding", user: s.user, url: ev.url }, effects: ["open"] } : { state: s, effects: [] };
    case "went-on":
      return s.at == "adding" ? { state: { at: "connected", user: s.user }, effects: ["close", "reload"] } : { state: s, effects: [] };
    case "window-closed":
      return s.at == "connecting"
        ? { state: { ...s, at: "signed-out" }, effects: [] }
        : s.at == "adding"
          ? { state: { at: "connected", user: s.user }, effects: [] }
          : { state: s, effects: [] };
  }
}

/**
 * One person on both sides: the service's answer, as the pane takes it. The pane talks to the service as the browser,
 * and the service works in Erga as its own account's person, so the two must be one person: an account at the
 * service that is none of the Erga person's verified addresses is not signed in, for this pane. `page` is where the
 * person changes the account. Not compared (the answer stands): a person with no verified address, and an account
 * that is no address.
 */
export function asPerson(id: AgentServiceIdentity, emails: readonly string[], name: string, page: string): AgentServiceIdentity {
  if (!id.ok || !emails.length || !id.user.includes("@") || emails.includes(id.user.toLowerCase())) return id;
  return { ok: false, reason: `${name} is signed in as someone else`, signInUrl: page, other: id.user };
}

/**
 * First Connect gives access: with the admin's connect address (the service's page that signs a person in and gives
 * the service its access to their documents here), a person who is not signed in goes to it, not to the service's
 * plain sign-in page: one window for both.
 */
export const viaConnect = (id: AgentServiceIdentity, connect: string): AgentServiceIdentity =>
  id.ok || id.unreachable || !connect ? id : { ...id, signInUrl: connect };

/**
 * The admin's test of the service (/admin/agents, client/admin/agents.ts), in words: what answered the admin's
 * browser (which asks as the pane does), then the one thing that is missing for the first Connect to give the
 * service its access. `site`: this Erga's address; `connectSet`: the admin set a connect address (`s.connect` is
 * the one the pane gets: none, when it is not a page of the service); `trusted`: the deploy trusts an app's return
 * address, so Erga's approval page can be skipped for it.
 */
export function serviceTestLine(
  s: { readonly name: string; readonly url: string; readonly connect: string },
  id: AgentServiceIdentity,
  o: { readonly site: string; readonly connectSet: boolean; readonly trusted: boolean }
): string {
  if (!id.ok && id.unreachable)
    return `No answer from ${s.url}. Either nothing answers there, or it does not allow ${o.site} to call it with a person's sign-in.`;
  const answers = id.ok
    ? `${s.name} answers, allows this Erga, and knows you as ${id.user}.`
    : id.signInUrl
      ? `${s.name} answers, allows this Erga, and signs people in.`
      : `${s.name} answers and allows this Erga, but it has a problem: ${id.reason}.`;
  const missing = !o.connectSet
    ? `No connect address is set: a person signs in first, and gives ${s.name} its access when a run asks.`
    : !s.connect
      ? "The connect address is not a page of the service, so the pane does not use it."
      : !o.trusted
        ? `This Erga's deploy trusts no app, so Erga asks each person to approve ${s.name}.`
        : "";
  return missing ? `${answers} ${missing}` : answers;
}

/** The Connect card's id in the pane's log: its button's answer is the person's press (service-panel.ts, connect). */
export const CONNECT_CARD = "service-connect";

/**
 * The card a person who is not signed in at the service sees, in place of a conversation: one button. `access`: its
 * window also gives the service its access (viaConnect), and the card says so: the press is the person's consent.
 */
export const connectCard = (name: string, access: boolean): LogItem => ({
  kind: "tool",
  id: CONNECT_CARD,
  name: "connect",
  path: null,
  status: "asking",
  detail: `To use ${name} here, connect it once.\nA window opens for you to sign in. ${
    access
      ? `This also lets ${name} read and edit your documents as you, until you end it in Settings.`
      : `Then ${name} works in your documents as you.`
  }`,
  choices: [{ id: "connect", label: `Connect ${name}`, kind: "allow" }],
});

/** The card in place of a conversation when the service knows the browser as `theirs`, not as the Erga person (`mine`). */
export const switchCard = (name: string, theirs: string, mine: string): LogItem => ({
  kind: "tool",
  id: CONNECT_CARD,
  name: "connect",
  path: null,
  status: "asking",
  detail: `${name} is signed in as someone else.\n${name}: ${theirs}. Erga: ${mine}.`,
  choices: [{ id: "connect", label: "Switch account", kind: "allow" }],
});

type ToolItem = Extract<LogItem, { kind: "tool" }>;

/** The person may already be signed in to the service when it first asks for Erga access. */
export function connectionCard(name: string, c: AgentServiceConnection, connect: string): ToolItem {
  const configured = connect ? new URL(connect) : null;
  const key = configured && qmKeychain(configured);
  const link = new URL(c.url);
  const erga = c.url == connect || (key && configured.origin == link.origin && key == qmKeychain(link));
  return {
    kind: "tool",
    id: `connect:${c.url}`,
    name: "connect",
    path: null,
    status: "asking",
    detail: erga ? `Connect your Erga account so ${name} can read and edit documents as you.` : `${name} asks to connect:\n${c.what}`,
    choices: [
      { id: "later", label: "Not now", kind: "deny" },
      { id: "connect", label: erga ? "Connect Erga" : "Connect", kind: "allow" },
    ],
  };
}

/** The card's line once it is answered: "Connected Google", or "Not connected Google". */
export const connectionLine = (id: string, c: AgentServiceConnection, connected: boolean): ToolItem => ({
  kind: "tool",
  id,
  name: connected ? "Connected" : "Not connected",
  path: null,
  status: "done",
  detail: c.what,
});
