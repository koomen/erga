// The methods of the agents' discovery metadata (RFC 9728, RFC 8414), for each gate that serves it: the core
// (agents.ts) and the PrivateLink listener (private.ts). The metadata is fixed, public JSON, read and never written.
// It imports nothing, so private.ts stays a file that a reviewer reads whole.
//
// Trap: only the metadata's own addresses get this answer. A preflight's yes here says that any site's page may read
// the address: at an address that knows who calls, that is the app's to say, never the gate's.

/** The methods that the metadata answers (RFC 9110 15.5.6: a 405 names them in Allow). */
const METADATA_METHODS = "GET, HEAD, OPTIONS";

/** A preflight's answer: any site's page may read the metadata, with the headers that MCP's clients send on a read. */
const PREFLIGHT = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": METADATA_METHODS,
  "access-control-allow-headers": "authorization, content-type, mcp-protocol-version",
  "access-control-max-age": "86400",
};

/** The answer to a method that reads nothing: a preflight's (204, no body) or a refusal's (405). Null: GET or HEAD. */
export function metadataMethod(method: string): { status: number; body: string; headers: Record<string, string> } | null {
  if (method == "GET" || method == "HEAD") return null;
  if (method == "OPTIONS") return { status: 204, body: "", headers: PREFLIGHT };
  return { status: 405, body: "GET only", headers: { allow: METADATA_METHODS } };
}
