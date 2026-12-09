// `erga-bridge mcp`: a stdio MCP server that forwards to the Erga server's own MCP (`<origin>/mcp`). It holds no
// tool's logic: tools/list and tools/call go to the server as they are, so the server's tools (agents/tools.ts) are the
// only ones. What it adds: the bridge's sign-in (bridge/core/auth.ts), so a person signs in once for the local file
// sync (`erga-bridge open`) and for the tools, and its own lines of the manual, on the documents' copies on this disk
// (localInstructions: in `initialize`, and before the skill tool's answer). Before the
// sign-in it can't read the server's list: then it shows one tool, erga_api, which signs in and passes any call on.

import { homedir } from "node:os";
import { cachedToken, defaultOrigin, ergaFetch, getAccessToken, normalizeOrigin } from "./auth.ts";
import { daemonRpc, daemonSocketPath, LOCAL_COPY_RULES, withoutHcTerminalIdentity } from "./daemon-io.ts";

interface JsonRpcReq {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const FALLBACK_API_TOOL: McpToolDef = {
  name: "erga_api",
  description:
    "Call any Erga API tool (documents, read, edit, page, settings, people, skill). Automatically signs in via OAuth if needed and loads the full Erga toolset.",
  inputSchema: {
    type: "object",
    required: ["tool"],
    properties: {
      tool: { type: "string", description: "Erga tool name (e.g. documents, read, edit, page, settings, people, skill)." },
      args: { type: "object", description: "Arguments JSON object for the Erga tool (including op)." },
      server: { type: "string", description: "Optional Erga server origin." },
    },
  },
};

/** A mounted document, as the daemon's status lists it. */
interface Mounted {
  url: string;
  dir: string;
}

/**
 * The bridge's own lines of the manual, before the server's: the documents with a copy on this disk now, how to mount
 * one, and the rules (daemon-io.ts). `initialize` gives them, and the skill tool, for an MCP app that drops the instructions.
 */
const localInstructions = (mounts: readonly Mounted[]) =>
  `The Erga bridge runs on this machine. It keeps a live copy of each mounted document's files on this disk, in ~/.erga/docs/<host>/<owner>/<slug>/.
${mounts.length ? `Mounted now:\n${mounts.map((m) => `- ${m.url}: ${m.dir}`).join("\n")}` : "No document is mounted now."}
A document has a copy only while it is mounted. \`erga-bridge open <document URL>\` mounts it and prints its folder ("dir"); for a mounted one it only prints the folder. A new document: \`erga-bridge open --create --title "<title>"\`. \`erga-bridge status\` lists the mounted documents, each with its folder. \`erga-bridge connect <document URL>\` mounts it too, and attaches the running agent session to the document's chat pane (pass \`--new\` to start a separate agent).
If a command answers needsAuth: true, show your user its verificationUriComplete link (or follow its message); they approve in their browser; then run it again. With no shell or no file tools, use the tools below.
${LOCAL_COPY_RULES}
For a mounted document, this comes before edit and read below.`;

/** The documents the daemon has mounted now (none, when it doesn't run). */
const mounted = async () => (await daemonRpc<{ mounts?: Mounted[] }>("/status", undefined, 1_000))?.mounts ?? [];

function safeCwd(): string {
  try {
    return process.cwd();
  } catch {
    return homedir();
  }
}

export interface McpServerOptions {
  clientName: string;
  defaultOrigin?: string;
  selfCmd: { command: string; prefix: readonly string[] };
  log?: (line: string) => void;
}

/** Runs the stdio MCP proxy until stdin closes. */
export async function runMcpServer(opts: McpServerOptions): Promise<void> {
  let activeOrigin: string | null = opts.defaultOrigin ? normalizeOrigin(opts.defaultOrigin) : null;
  let remoteToolsCache: McpToolDef[] | null = null;
  let remoteCacheOrigin: string | null = null;
  let remoteInstructions = "";
  const log = opts.log ?? ((s) => console.error(`[erga-mcp] ${s}`));
  const currentOrigin = () => activeOrigin ?? defaultOrigin();

  const write = (msg: object) => {
    process.stdout.write(JSON.stringify(msg) + "\n");
  };

  const notifyToolsChanged = () => {
    write({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
  };

  async function ensureDaemon(origin: string): Promise<void> {
    const alive = await daemonRpc("/status", undefined, 2_000);
    if (alive?.ok) return;
    const child = Bun.spawn([opts.selfCmd.command, ...opts.selfCmd.prefix, "daemon", "--server", origin], {
      cwd: safeCwd(),
      env: withoutHcTerminalIdentity(process.env, { ERGA_BUN_BIN: process.execPath }),
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      detached: true,
    });
    child.unref();
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      const ok = await daemonRpc("/status", undefined, 1_000);
      if (ok?.ok) return;
      await Bun.sleep(100);
    }
    throw new Error(`Could not start local Erga daemon on ${daemonSocketPath()}`);
  }

  async function remoteMcp(
    origin: string,
    method: string,
    params: Record<string, unknown>,
    interactive: boolean
  ): Promise<Record<string, unknown> | null> {
    const res = await ergaFetch(
      origin,
      opts.clientName,
      "/mcp",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      },
      { interactive, log }
    );
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Erga /mcp ${method} failed (${res.status}): ${body.slice(0, 300)}`);
    }
    return (await res.json()) as Record<string, unknown>;
  }

  async function loadRemoteCatalog(origin: string, interactive = false): Promise<McpToolDef[]> {
    if (!interactive && !process.env.ERGA_TOKEN && !cachedToken(origin, opts.clientName)) return [];
    try {
      const init = await remoteMcp(
        origin,
        "initialize",
        { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: opts.clientName, version: "0.2.0" } },
        interactive
      );
      const instr = (init?.result as { instructions?: string } | undefined)?.instructions;
      if (typeof instr == "string" && instr) remoteInstructions = instr;
      const listed = await remoteMcp(origin, "tools/list", {}, interactive);
      const tools = (listed?.result as { tools?: McpToolDef[] } | undefined)?.tools ?? [];
      remoteToolsCache = tools;
      remoteCacheOrigin = origin;
      return tools;
    } catch (e) {
      log(`remote catalog load skipped: ${e instanceof Error ? e.message : e}`);
      return remoteCacheOrigin == origin ? (remoteToolsCache ?? []) : [];
    }
  }

  function originForArgs(args: Record<string, unknown>, remoteArgs?: Record<string, unknown>): string {
    if (typeof args.server == "string" && /^https?:\/\//i.test(args.server)) return normalizeOrigin(args.server);
    if (typeof args.document == "string" && /^https?:\/\//i.test(args.document)) return new URL(args.document).origin;
    if (remoteArgs && typeof remoteArgs.document == "string" && /^https?:\/\//i.test(remoteArgs.document)) {
      return new URL(remoteArgs.document).origin;
    }
    return currentOrigin();
  }

  async function handleRequest(req: JsonRpcReq): Promise<object | null> {
    if (req.id === undefined || req.id === null) return null;
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id: req.id, result });
    const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id: req.id, error: { code, message } });

    switch (req.method) {
      case "initialize": {
        await loadRemoteCatalog(currentOrigin(), false);
        const local = localInstructions(await mounted());
        const instructions = remoteInstructions ? `${local}\n\n${remoteInstructions}` : local;
        return ok({
          protocolVersion: String(req.params?.protocolVersion ?? "2025-06-18"),
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: "erga", title: "Erga", version: "0.2.0" },
          instructions,
        });
      }
      case "ping":
        return ok({});
      case "tools/list": {
        const origin = currentOrigin();
        const remote = remoteCacheOrigin == origin && remoteToolsCache?.length ? remoteToolsCache : await loadRemoteCatalog(origin, false);
        return ok({ tools: remote.length ? [...remote] : [FALLBACK_API_TOOL] });
      }
      case "tools/call": {
        const name = String(req.params?.name ?? "");
        const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
        try {
          const remoteName = name == "erga_api" ? String(args.tool ?? "") : name;
          const remoteArgs = name == "erga_api" ? ((args.args ?? {}) as Record<string, unknown>) : args;
          const origin = originForArgs(args, remoteArgs);
          if (activeOrigin !== origin) {
            activeOrigin = origin;
            if (remoteCacheOrigin !== origin) {
              remoteToolsCache = null;
              remoteCacheOrigin = null;
              remoteInstructions = "";
            }
          }
          const tok = await getAccessToken(origin, opts.clientName, { interactive: false });
          if (!tok) {
            await ensureDaemon(origin);
            const auth = await daemonRpc<Record<string, unknown>>("/auth/start", { origin });
            if (auth?.needsAuth) return ok({ content: [{ type: "text", text: JSON.stringify(auth, null, 2) }] });
          }
          const hadRemote = remoteCacheOrigin == origin && !!remoteToolsCache?.length;
          const answer = await remoteMcp(origin, "tools/call", { name: remoteName, arguments: remoteArgs }, false);
          if (!hadRemote) {
            const loaded = await loadRemoteCatalog(origin, false);
            if (loaded.length) notifyToolsChanged();
          }
          if (answer?.error) {
            const msg = (answer.error as { message?: string }).message ?? "Erga MCP error";
            return ok({ content: [{ type: "text", text: msg }], isError: true });
          }
          const result = (answer?.result ?? { content: [{ type: "text", text: "ok" }] }) as { content?: object[] };
          // The manual asked as a tool (an app that drops the instructions): the bridge's lines first, as in `initialize`.
          if (remoteName == "skill") {
            return ok({ ...result, content: [{ type: "text", text: localInstructions(await mounted()) }, ...(result.content ?? [])] });
          }
          return ok(result);
        } catch (e) {
          return ok({ content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }], isError: true });
        }
      }
      default:
        return fail(-32601, `Method not found: ${req.method}`);
    }
  }

  const reader = Bun.stdin.stream().getReader();
  const dec = new TextDecoder();
  const inFlight = new Set<Promise<void>>();
  let buf = "";
  const dispatchLine = (line: string) => {
    if (!line.trim()) return;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    if (!raw || typeof raw != "object" || Array.isArray(raw)) {
      write({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
      return;
    }
    const parsed = raw as JsonRpcReq;
    const task = handleRequest(parsed)
      .then((reply) => {
        if (reply) write(reply);
      })
      .catch((e) => {
        if (parsed.id !== undefined && parsed.id !== null) {
          write({ jsonrpc: "2.0", id: parsed.id, error: { code: -32603, message: e instanceof Error ? e.message : String(e) } });
        }
      })
      .finally(() => inFlight.delete(task));
    inFlight.add(task);
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) dispatchLine(line);
  }
  buf += dec.decode();
  if (buf.trim()) dispatchLine(buf);
  if (inFlight.size) await Promise.allSettled(inFlight);
}
