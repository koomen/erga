// CLI helpers for attaching a running terminal session (`resolveConnectAttach`)
// and running attach-specific subcommands (`disconnect`, `wait`, `reply`).
// Kept outside bridge/core/cli.ts so cli.ts stays small and merge-friendly.

import { readFileSync } from "node:fs";
import { daemonRpc, parseDocumentRef, pidStartedAt } from "../core/daemon-io.ts";
import { attachConnectionId, decideConnectCaller, resolveTranscriptPath, type AttachTarget, type ConnectFlags } from "./detect.ts";

/** How long `erga-bridge wait` waits for a bridge that restarts, and for its saved session to come back. */
const RESTART_MS = 60_000;

export type CliAttachResolution =
  | { readonly kind: "spawn" }
  | { readonly kind: "attach"; readonly target: AttachTarget }
  | { readonly kind: "refuse"; readonly error: string };

/** Resolves whether `erga-bridge connect` (or `open --connect`) attaches this session, spawns ACP, or refuses. */
export async function resolveConnectAttach(
  flags: Record<string, string | boolean>,
  env: Readonly<Record<string, string | undefined>> = process.env,
  cwd: string = process.cwd()
): Promise<CliAttachResolution> {
  const cf: ConnectFlags = {
    new: Boolean(flags.new),
    agent: typeof flags.agent == "string" ? flags.agent : undefined,
    acp: typeof flags.acp == "string" ? flags.acp : undefined,
    resume: typeof flags.resume == "string" ? flags.resume : undefined,
    label: typeof flags.label == "string" ? flags.label : undefined,
    cwd: typeof flags.cwd == "string" ? flags.cwd : undefined,
  };
  const decision = decideConnectCaller({ env, cwd, flags: cf, startedAt: pidStartedAt });
  if (decision.kind == "spawn") return { kind: "spawn" };
  if (decision.kind == "refuse") return { kind: "refuse", error: decision.error };
  const transcriptPath = resolveTranscriptPath(decision.target);
  return {
    kind: "attach",
    target: { ...decision.target, ...(transcriptPath ? { transcriptPath } : {}) },
  };
}

/** Resolves the connection id for `disconnect` / `wait` / `reply` when omitted by the caller. */
function inferredConnectionId(env: Readonly<Record<string, string | undefined>> = process.env, cwd = process.cwd()): string | undefined {
  const decision = decideConnectCaller({ env, cwd, flags: {} });
  if (decision.kind != "attach") return undefined;
  return attachConnectionId(decision.target);
}

/** Runs `erga-bridge disconnect`, `erga-bridge wait`, or `erga-bridge reply` against the running daemon. */
export async function runAttachCommand(
  cmd: "disconnect" | "wait" | "reply",
  pos: readonly string[],
  flags: Record<string, string | boolean>,
  server: string
): Promise<void> {
  if (cmd == "disconnect") {
    const arg = pos[0];
    const idFlag = typeof flags.id == "string" ? flags.id : undefined;
    const isDoc = Boolean(arg && (/^https?:\/\//i.test(arg) || arg.includes("/")));
    const body = idFlag
      ? { id: idFlag }
      : isDoc
        ? { origin: parseDocumentRef(arg!, server).origin, doc: parseDocumentRef(arg!, server).ref }
        : arg
          ? { id: arg }
          : { id: inferredConnectionId() };
    const res = await daemonRpc<{ ok?: boolean; id?: string; detached?: boolean; error?: string }>("/disconnect", body, 10_000);
    if (!res) throw new Error("Local Erga bridge daemon is not running.");
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exit(1);
    return;
  }

  if (cmd == "wait") {
    const id = (typeof flags.id == "string" ? flags.id : pos[0]) || inferredConnectionId();
    const timeoutMs = typeof flags.timeout == "string" && Number(flags.timeout) > 0 ? Number(flags.timeout) * 1_000 : 0;
    const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : 0;
    let restartUntil = 0;
    while (true) {
      const asked = Date.now();
      const chunkMs = deadline > 0 ? Math.min(300_000, Math.max(1_000, deadline - Date.now())) : 300_000;
      const res = await daemonRpc<{ ok?: boolean; kind?: string; text?: string; rawText?: string; id?: string; error?: string }>(
        "/wait",
        { ...(id ? { id } : {}), timeoutMs: chunkMs },
        chunkMs + 10_000
      );
      // The bridge restarts to update itself, and a saved session comes back: wait for it, then ask again.
      const away = !res || res.kind == "restarting";
      if (away || (!res.ok && Date.now() < restartUntil)) {
        // (A bridge that held this call for a while was back: this is another restart. No longer than --timeout.)
        if (away && Date.now() - asked > 5_000) restartUntil = 0;
        if (away) restartUntil ||= Math.min(Date.now() + RESTART_MS, deadline || Infinity);
        if (away && Date.now() >= restartUntil) throw new Error("Local Erga bridge daemon is not running.");
        await new Promise((r) => setTimeout(r, Math.min(1_000, Math.max(0, restartUntil - Date.now()))));
        continue;
      }
      restartUntil = 0;
      if (!res.ok) {
        console.log(JSON.stringify(res, null, 2));
        process.exit(1);
      }
      if (res.kind == "timeout") {
        if (deadline > 0 && Date.now() >= deadline) {
          console.log(JSON.stringify(res, null, 2));
          return;
        }
        continue;
      }
      // The agent that ran this reads it: the page's chat reaches it only while this command runs.
      const next =
        res.kind == "prompt"
          ? { next: "Answer this message here, then run this command again in the background." }
          : res.kind == "replaced"
            ? { next: "Another `erga-bridge wait` runs for this session now. Don't run this one again." }
            : {};
      console.log(JSON.stringify({ ...res, ...next }, null, 2));
      return;
    }
  }

  // `erga-bridge reply [--id <conn-id>] <text>` (or `-` to read text from stdin).
  const idFlag = typeof flags.id == "string" ? flags.id : undefined;
  let text = pos.join(" ").trim();
  let id = idFlag;
  if (!id && pos.length >= 2 && pos[0].startsWith("attach-")) {
    id = pos[0];
    text = pos.slice(1).join(" ").trim();
  }
  if (text == "-") text = readFileSync(0, "utf8").trim();
  if (!text) throw new Error('Provide reply text: `erga-bridge reply "<message>"` (or `-` for stdin).');
  const resolvedId = id || inferredConnectionId();
  const res = await daemonRpc<{ ok?: boolean; id?: string; error?: string }>(
    "/reply",
    { ...(resolvedId ? { id: resolvedId } : {}), text },
    10_000
  );
  if (!res) throw new Error("Local Erga bridge daemon is not running.");
  console.log(JSON.stringify(res, null, 2));
  if (!res.ok) process.exit(1);
}
