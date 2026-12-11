// Shared constants and pure validators for embedding an outside agent service in Erga's sidebar pane.
// Zero imports from the rest of the repository so contracts, server, deploy, and browser code all share one source of truth.

/** Whether the sidebar agent pane runs Erga's built-in agent or connects to an external agent service. */
export const EMBEDDED_AGENT_MODES = ["builtin", "service"] as const;
export type EmbeddedAgentMode = (typeof EMBEDDED_AGENT_MODES)[number];

/** Protocol adapters implemented by Erga's embedded agent pane. Quartermaster is the first; AG-UI can be added here later. */
export const AGENT_SERVICE_KINDS = ["quartermaster"] as const;
export type AgentServiceKind = (typeof AGENT_SERVICE_KINDS)[number];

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

/**
 * Validates the service's connect address: its page that signs a person in and gives the service its access to
 * their documents here ("https://host/path", or http://localhost / http://127.0.0.1 for local testing), or "" for none.
 */
export function validAgentServiceConnect(raw: string): { value: string } | { problem: string } {
  const s = raw.trim();
  if (!s) return { value: "" };
  if (s.length > 300) return { problem: "must be at most 300 characters" };
  const url = URL.canParse(s) ? new URL(s) : null;
  const loopback = url?.protocol == "http:" && (url.hostname == "localhost" || url.hostname == "127.0.0.1");
  if (!url || (url.protocol != "https:" && !loopback) || url.username || url.password)
    return { problem: "must be a page's address: https://host/path (or http://localhost / http://127.0.0.1)" };
  return { value: s };
}

/** The connect address that the pane gets: `connect` when it is a page of the service at `url`, else none (""). */
export const agentServiceConnect = (url: string, connect: string): string =>
  URL.canParse(connect) && new URL(connect).origin == url ? connect : "";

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
