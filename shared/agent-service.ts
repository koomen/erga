// Shared constants and pure validators for embedding an outside agent service in Erga's sidebar pane.
// Zero imports from the rest of the repository so contracts, server, deploy, and browser code all share one source of truth.

/** Protocol adapters implemented by Erga's embedded agent pane. Quartermaster is the first; AG-UI can be added here later. */
export const AGENT_SERVICE_KINDS = ["quartermaster"] as const;
export type AgentServiceKind = (typeof AGENT_SERVICE_KINDS)[number];

/** Who answers in the sidebar agent pane: Erga's built-in agent, or an external agent service of one of the kinds. */
export const EMBEDDED_AGENT_MODES = ["builtin", ...AGENT_SERVICE_KINDS] as const;
export type EmbeddedAgentMode = (typeof EMBEDDED_AGENT_MODES)[number];

/** The page of the Quartermaster at `url` that signs a person in and starts its access to their Erga, which it has as `connector`. */
export const quartermasterConnect = (url: string, connector: string) => `${url}/connect/${connector}/self-connect`;

/** The OAuth redirect that ends it: the code for a person's access goes there, and to no other address. */
export const quartermasterCallback = (url: string, connector: string) => `${url}/v1/connectors/oauth/${connector}/callback`;

/** Validates an external agent service base origin ("https://host", or "http://localhost" / "http://127.0.0.1" for local testing). */
export function validAgentServiceUrl(raw: string): { value: string } | { problem: string } {
  const s = raw.trim().replace(/\/+$/, "");
  if (!s) return { value: "" };
  if (s.length > 300) return { problem: "must be at most 300 characters" };
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    return { problem: "must be an address: https://host" };
  }
  const loopback = url.protocol == "http:" && (url.hostname == "localhost" || url.hostname == "127.0.0.1");
  if (url.protocol != "https:" && !loopback) return { problem: "must start with https:// (or http://localhost / http://127.0.0.1)" };
  if (url.origin != s || url.username || url.password) return { problem: `must be the site's origin only, with no path: ${url.origin}` };
  return { value: s };
}

/** Validates the ID that Quartermaster has this Erga under (its connectors' IDs: 2-40 characters). */
export function validAgentServiceConnector(raw: string): { value: string } | { problem: string } {
  const s = raw.trim();
  if (!/^[a-z][a-z0-9-]{1,39}$/.test(s))
    return { problem: "must be only the ID, such as erga: 2 to 40 lowercase letters, digits and hyphens, a letter first" };
  return { value: s };
}

/** Validates an external agent service display name (trimmed, <= 60 chars, no control characters). */
export function validAgentServiceName(raw: string): { value: string } | { problem: string } {
  const s = raw.trim();
  if (s.length > 60) return { problem: "must be at most 60 characters" };
  if (/[\r\n\t\x00-\x1f]/.test(s)) return { problem: "must be a single line of plain text" };
  return { value: s };
}

/** Validates a custom logo URL for the agent button: an https:// image URL or safe data:image/... URL, or "" for Erga's mark. */
export function validAgentServiceLogo(raw: string): { value: string } | { problem: string } {
  const s = raw.trim();
  if (!s) return { value: "" };
  if (s.length > 200_000) return { problem: "must be at most 200,000 characters" };
  if (/^data:image\/(png|jpeg|webp|svg\+xml)(;base64)?,/.test(s) || /^https:\/\/\S+$/.test(s)) return { value: s };
  return { problem: "must be an https:// address of an image, or a data:image/... URL (PNG, JPEG, WebP or SVG)" };
}
