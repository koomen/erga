// The connected agent: the one outside agent that an admin or the deploy chose for everyone here (the setting
// embedded_agent). Its access to a person's documents is a grant with no end of its own (server/identity/grants.ts), so
// what ends one is here: another choice, for everyone; and an admin who removes the person (Users.unlist), which holds
// under single sign-on too, where no list says who signs in. An open Settings page shows the end when it is next opened;
// the access itself ends at once.
//
// Not behind Cloudflare Access: its own OAuth makes the agent's token, so the grant (Grants.forAccessClient) is as any
// other agent's there, with an end. Revoke and Access's own policy end it; what is here does not.

import type { Statement } from "./model.ts";
import type { ServerConfig } from "./settings.ts";
import { quartermasterCallback } from "../../shared/agent-service.ts";

/** The settings that say which agent is the connected one: a change of any of them is another agent. */
export const CHOOSE_AGENT = ["embedded_agent", "agent_service_url", "agent_service_connector"];

/**
 * The connected agent, as the one address where it takes its access to a person's documents: its OAuth redirect. A
 * grant keeps it, and is good only while it is this one. Null: Erga's built-in agent, or a service with no address.
 */
export async function connectedAgent(config: ServerConfig, o: { fresh?: boolean } = {}): Promise<string | null> {
  if ((await config.get("embedded_agent", o)) == "builtin") return null;
  const url = await config.get("agent_service_url");
  return url ? quartermasterCallback(url, await config.get("agent_service_connector")) : null;
}

/** The statement that ends the connected agent's access to `login`'s documents, or (null) to everyone's: it runs in the batch of the change. */
export const endConnected = (login: string | null): Statement => [
  "UPDATE agent_grants SET revoked = ?1 WHERE agent_service IS NOT NULL AND revoked IS NULL AND (?2 IS NULL OR login = ?2)",
  Date.now(),
  login,
];
