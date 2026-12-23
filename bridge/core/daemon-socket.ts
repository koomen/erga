// The bridge's local command server, on a socket of this user's alone (~/.erga/state/bridge.sock, mode 0600): what
// `erga-bridge`'s commands (cli.ts) and its MCP server ask of the daemon.

import { chmodSync, lstatSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { detectAgents } from "../drivers/presets.ts";
import { defaultOrigin, normalizeOrigin } from "./auth.ts";
import type { ErgaDaemon } from "./daemon.ts";
import { daemonSocketPath, type FileIdentity } from "./daemon-io.ts";
import type { ConnectAgentRequest, OpenDocumentRequest } from "./daemon-types.ts";

export interface CommandServer {
  server: ReturnType<typeof Bun.serve>;
  /** The socket's file, so that a stop removes only its own. */
  identity: { path: string } & FileIdentity;
}

export function serveCommands(d: ErgaDaemon): CommandServer {
  const sock = daemonSocketPath(d.home);
  mkdirSync(dirname(sock), { recursive: true, mode: 0o700 });
  // Only this user reads the bridge's folder: it holds the sign-ins, and the documents' copies.
  for (const dir of [d.home, dirname(sock)]) {
    try {
      chmodSync(dir, 0o700);
    } catch {
      /* best effort */
    }
  }
  // Bind a private temp socket path, chmod 0600, then atomically rename into place so
  // Bun's internal server.stop() unlink can never unlink another daemon's live bridge.sock.
  const tmpSock = join(dirname(sock), `.s${crypto.randomUUID().slice(0, 8)}`);
  let server: ReturnType<typeof Bun.serve> | null = null;
  try {
    server = Bun.serve({
      unix: tmpSock,
      fetch: async (req) => {
        const url = new URL(req.url);
        try {
          if (url.pathname == "/status") return Response.json(d.status());
          if (url.pathname == "/agents") return Response.json({ ok: true, agents: detectAgents() });
          if (url.pathname == "/open" && req.method == "POST") {
            return Response.json(await d.openDocument((await req.json()) as OpenDocumentRequest));
          }
          if (url.pathname == "/connect" && req.method == "POST") {
            return Response.json(await d.agents.connect((await req.json()) as ConnectAgentRequest));
          }
          if (url.pathname == "/disconnect" && req.method == "POST") {
            const body = (await req.json().catch(() => ({}))) as { id?: string; doc?: string; origin?: string };
            return Response.json(await d.agents.disconnectByFilter(body));
          }
          if (url.pathname == "/wait" && req.method == "POST") {
            const body = (await req.json().catch(() => ({}))) as { id?: string; timeoutMs?: number };
            return Response.json(await d.agents.wait(body.id, { signal: req.signal, timeoutMs: body.timeoutMs }));
          }
          if (url.pathname == "/hook" && req.method == "POST") {
            const body = (await req.json()) as { sessionId?: string };
            return Response.json(d.agents.hook(String(body.sessionId ?? "")));
          }
          if (url.pathname == "/reply" && req.method == "POST") {
            const body = (await req.json()) as { id?: string; text?: string };
            return Response.json(d.agents.reply(body.id, String(body.text ?? "")));
          }
          if (url.pathname == "/unmount" && req.method == "POST") {
            const body = (await req.json()) as { origin?: string; docId: string };
            return Response.json(await d.folders.unmount(body.docId, body.origin));
          }
          if (url.pathname == "/auth/start" && req.method == "POST") {
            const body = (await req.json()) as { origin?: string };
            const origin = normalizeOrigin(body.origin || d.opts.defaultOrigin || defaultOrigin());
            return Response.json(await d.signIn(origin));
          }
          if (url.pathname == "/update" && req.method == "POST") {
            const body = (await req.json().catch(() => ({}))) as { checkOnly?: boolean };
            return Response.json(await d.updates.check(Boolean(body.checkOnly)));
          }
          if (url.pathname == "/stop" && req.method == "POST") {
            setTimeout(() => void d.stop({ exiting: true }).then(() => process.exit(0)), 50);
            return Response.json({ ok: true });
          }
          return Response.json({ ok: false, error: "Not found" }, { status: 404 });
        } catch (e) {
          return Response.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, { status: 500 });
        }
      },
    });
    try {
      chmodSync(tmpSock, 0o600);
    } catch {
      /* best effort */
    }
    const st = lstatSync(tmpSock);
    renameSync(tmpSock, sock);
    return { server, identity: { path: sock, dev: st.dev, ino: st.ino } };
  } catch (e) {
    server?.stop(true);
    rmSync(tmpSock, { force: true });
    throw e;
  }
}
