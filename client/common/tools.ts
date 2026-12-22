// The front end's one API: an operation, run over POST /api/tools/<name> (server/api.ts) as the person signed in. The
// operations are server/operations/'s, the same ones every agent has as tools; their argument and answer types come
// from contracts/tools/ (type-only import, so zero bytes of Effect enter the browser bundles). And who a tab is in
// local development (`asUser`), for every request of the front end.

import type { DocumentToolArgs, DocumentHostToolSpecs, ToolArgs, ToolName, ToolResult } from "../../contracts/tools/index";

/**
 * `path` as whoever this tab is. In local development the page's ?user= says who is signed in (only the dev server
 * honours it): every request the page makes carries it too. This is the one place that reads it.
 */
export function asUser(path: string): string {
  const user = new URLSearchParams(location.search).get("user")?.trim();
  return user ? `${path}${path.includes("?") ? "&" : "?"}user=${encodeURIComponent(user)}` : path;
}

/** For list_documents, where a page needs the person's whole list: it gives 20 if not told how many. */
export const WHOLE_LIST = { limit: 1000 };

/** The front end's typed tool runner (matches `runTool`). */
export type ToolRunner = <K extends ToolName>(
  name: K,
  ...args: Record<string, never> extends ToolArgs<K> ? [args?: ToolArgs<K>] : [args: ToolArgs<K>]
) => Promise<ToolResult<K>>;

/** Runs operation `name` with `args`: its result; the server's error (with its HTTP `status`), or a line about the network, as an Error. */
export function runTool(
  name: "read",
  args: DocumentToolArgs<"read"> & { document: string }
): Promise<DocumentHostToolSpecs["read"]["result"]["Type"]>;
export function runTool<K extends ToolName>(
  name: K,
  ...rest: Record<string, never> extends ToolArgs<K> ? [args?: ToolArgs<K>] : [args: ToolArgs<K>]
): Promise<ToolResult<K>>;
export async function runTool(name: ToolName | "read", ...rest: unknown[]): Promise<unknown> {
  const args = rest[0] ?? {};
  const r = await fetch(asUser("/api/tools/" + encodeURIComponent(name)), {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(args),
  }).catch(() => null);
  const body = r ? await r.json().catch(() => ({})) : {};
  if (!r || !r.ok || body.ok === false)
    throw Object.assign(new Error(body.error || "Couldn't reach the server: try again."), {
      status: r?.status ?? 0,
      // A page's button that does it another way (server/operations/operation.ts, OperationError).
      ...(body.offer ? { offer: String(body.offer) } : {}),
    });
  return body.result;
}

/** How long ago another part's `ls` may have gone out for a part to share it: the parts of one page mount a few ms apart. */
const SAME_MOMENT_MS = 50;
let asked: { document: string; at: number; answer: Promise<ToolResult<"ls">> } | null = null;

/**
 * `ls` of a document, for a part of the page's first read as it mounts (the pages' tree, the share list, the
 * settings): they ask at the same moment, and one request answers them all, each with its own copy. Only then: a
 * read after a change, an event or a hover asks with runTool, alone, or it could show the document from before.
 */
export function lsAtMount(document: string): Promise<ToolResult<"ls">> {
  if (asked?.document != document || Date.now() - asked.at >= SAME_MOMENT_MS)
    asked = { document, at: Date.now(), answer: runTool("ls", { document }) };
  return asked.answer.then((a) => structuredClone(a));
}

/** The site’s one optional external comment handle. */
export const commentHandle = () => document.querySelector<HTMLMetaElement>('meta[name="erga-agent-handle"]')?.content;
