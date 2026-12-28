#!/usr/bin/env bun
// Local Erga bridge CLI (`erga-bridge`).
// Talks to a single background daemon (~/.erga/state/bridge.sock) that mirrors Erga
// documents via YjsDiskSync and connects standalone ACP agents (Antigravity,
// Claude Code, Codex, Pi, Gemini CLI, OpenCode, or custom `--acp "<cmd>"`) into
// Erga's native embedded chat pane.
//
// Subcommands:
//   erga-bridge connect [doc-url] [--agent <preset>] [--acp "<cmd>"] [--cwd <dir>] [--resume <id>] [--model <id>] [--auto-approve] [--server <url>]
//   erga-bridge open    [doc-url] [--connect] [--agent <preset>] [--create] [--title <t>] [--from <dir>] [--server <url>]
//   erga-bridge unmount <doc-id> [--server <url>]
//   erga-bridge agents
//   erga-bridge status
//   erga-bridge update  [--check]
//   erga-bridge login   [server-url] [--no-open] [--name <label>]
//   erga-bridge mcp     [--server <url>]
//   erga-bridge daemon  [--server <url>]
//   erga-bridge stop

import { existsSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { resolveConnectAttach, runAttachCommand } from "../attach/cli-ops.ts";
import { answerHook } from "../attach/hook.ts";
import { detectAgents } from "../drivers/presets.ts";
import { CLIENT_NAME, defaultOrigin, ergaHome, login, LoginCancelledError, normalizeOrigin } from "./auth.ts";
import { ErgaDaemon } from "./daemon.ts";
import type { UpdateResult } from "./daemon-types.ts";
import { daemonRpc, daemonSocketPath, isPidAlive, parseDocumentRef, readDaemonLock, withoutHcTerminalIdentity } from "./daemon-io.ts";
import { runMcpServer } from "./mcp-server.ts";
import { BRIDGE_VERSION, bridgeDir, downloadAndSwap, fetchUpdateManifest, readPinnedOrigin } from "./updater.ts";

interface DaemonStatus {
  ok?: boolean;
  pid?: number;
  version?: string;
  activeTurns?: number;
  connections?: unknown[];
  mounts?: unknown[];
}

/** A command's answer on stdout. */
const print = (answer: unknown) => console.log(JSON.stringify(answer, null, 2));

function realOrResolve(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/** The installed bridge's launcher (~/.erga/bridge/erga-bridge, which starts `current`), or null if not installed. */
export function installedCommand(home = ergaHome()): { command: string; prefix: string[] } | null {
  const launcher = join(bridgeDir(home), "erga-bridge");
  return existsSync(launcher) && existsSync(join(bridgeDir(home), "current", "bridge.js")) ? { command: launcher, prefix: [] } : null;
}

/** Resolves how to re-invoke this process: the installed launcher when it runs an installed version, else `bun cli.ts`. */
export function selfCommand(home = ergaHome()): { command: string; prefix: string[] } {
  const script = process.argv[1];
  const relRoot = `${realOrResolve(join(bridgeDir(home), "versions"))}${sep}`;
  if (realOrResolve(script).startsWith(relRoot)) {
    const installed = installedCommand(home);
    if (installed) return installed;
  }
  return { command: process.execPath, prefix: [script] };
}

const BOOL_FLAGS = new Set(["create", "connect", "help", "no-open", "check", "version", "foreground", "auto-approve", "new"]);

function parseFlags(argv: string[]): { cmd: string; pos: string[]; flags: Record<string, string | boolean> } {
  const flags: Record<string, string | boolean> = {};
  const pos: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next != null && !next.startsWith("--") && !BOOL_FLAGS.has(key)) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      pos.push(a);
    }
  }
  const [cmd = "help", ...rest] = pos;
  return { cmd, pos: rest, flags };
}

function isStaleDaemon(st: DaemonStatus): boolean {
  if (!Array.isArray(st.connections)) return true;
  if (BRIDGE_VERSION != "dev" && st.version != BRIDGE_VERSION) return true;
  return false;
}

async function stopRunningDaemon(prevPid?: number, timeoutMs = 5_000): Promise<boolean> {
  await daemonRpc<{ ok?: boolean }>("/stop", {}, 3_000);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const st = await daemonRpc<DaemonStatus>("/status", undefined, 500);
    const lock = readDaemonLock();
    const prevHoldsLock = prevPid != null && lock?.pid == prevPid && isPidAlive(prevPid);
    if (!st?.ok && !prevHoldsLock) return true;
    if (prevPid != null && st?.ok && st.pid != null && st.pid != prevPid) return true;
    await Bun.sleep(50);
  }
  return false;
}

/** Starts the daemon in the background: it outlives this process. */
function launchDaemon(cmd: { command: string; prefix: string[] }, server: string) {
  const child = Bun.spawn([cmd.command, ...cmd.prefix, "daemon", "--server", server], {
    cwd: process.cwd(),
    env: withoutHcTerminalIdentity(process.env, { ERGA_BUN_BIN: process.execPath }),
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    detached: true,
  });
  child.unref();
  return child;
}

async function spawnDaemon(cmd: { command: string; prefix: string[] }, server: string, timeoutMs = 8_000): Promise<DaemonStatus> {
  const child = launchDaemon(cmd, server);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await daemonRpc<DaemonStatus>("/status", undefined, 1_000);
    if (ok?.ok) return ok;
    // Exit code 0 means another daemon already won the single-instance lock; keep waiting for its socket.
    if (child.exitCode != null && child.exitCode != 0) {
      throw new Error(`Local Erga bridge daemon exited early (code ${child.exitCode}).`);
    }
    await Bun.sleep(60);
  }
  throw new Error("Timed out waiting for local Erga bridge daemon to start.");
}

/** Ctrl-C and a kill stop the daemon in order. The answer does the same. */
function stopOnSignal(daemon: ErgaDaemon): () => void {
  const shutdown = () => void daemon.stop({ exiting: true }).then(() => process.exit(0));
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  return shutdown;
}

async function claimDaemonSlot(daemon: ErgaDaemon): Promise<boolean> {
  if (!daemon.acquireLock()) return false;
  if (existsSync(daemonSocketPath())) {
    const live = await daemonRpc<DaemonStatus>("/status", undefined, 500);
    if (live?.ok && live.pid != process.pid) {
      await daemon.stop();
      return false;
    }
  }
  if (!daemon.startSocket()) {
    await daemon.stop();
    return false;
  }
  return true;
}

async function ensureDaemonRunning(server: string): Promise<void> {
  const alive = await daemonRpc<DaemonStatus>("/status", undefined, 2_000);
  if (alive?.ok) {
    if (!isStaleDaemon(alive) || (alive.activeTurns ?? 0) > 0) return;
    if (!(await stopRunningDaemon(alive.pid))) return;
  }
  await spawnDaemon(selfCommand(), server);
}

async function waitForDaemonVersion(targetVersion: string, prevPid?: number, timeoutMs = 2_500): Promise<DaemonStatus | null> {
  const deadline = Date.now() + timeoutMs;
  let last: DaemonStatus | null = null;
  while (Date.now() < deadline) {
    const st = await daemonRpc<DaemonStatus>("/status", undefined, 500);
    last = st;
    if (st?.ok && st.version == targetVersion && (prevPid == null || st.pid != prevPid)) return st;
    await Bun.sleep(60);
  }
  return last;
}

async function restartDaemonToCurrent(server: string, self: { command: string; prefix: string[] }): Promise<DaemonStatus> {
  const cur = await daemonRpc<DaemonStatus>("/status", undefined, 1_500);
  if (cur?.ok && !(await stopRunningDaemon(cur.pid))) {
    throw new Error(`Could not stop running bridge daemon (pid ${cur.pid ?? "unknown"}). Run \`erga-bridge stop\` and retry.`);
  }
  return await spawnDaemon(installedCommand() ?? self, server);
}

async function main(): Promise<void> {
  const { cmd, pos, flags } = parseFlags(process.argv.slice(2));
  const server = typeof flags.server == "string" ? normalizeOrigin(flags.server) : defaultOrigin();
  const log = (line: string) => console.error(line);

  if (flags.version || cmd == "version") {
    console.log(BRIDGE_VERSION);
    return;
  }

  if (cmd == "help" || flags.help) {
    console.log(`erga-bridge (${BRIDGE_VERSION}): live copies of Erga documents on this disk, and agents in Erga's chat pane

Usage:
  erga-bridge connect [doc-url] [--label <name>] [--new] [--agent <name>] [--acp "<cmd>"] [--cwd <dir>] [--resume <id>] [--model <id>] [--auto-approve]
      Mounts the document and connects this running agent session to its chat pane (pass --new to start a separate agent).
      Codex: whole. The bridge joins Codex's own server beside the terminal: the pane shows every turn, takes
        approvals, and a message sent during a turn goes into that turn. Not for a Codex started with --no-daemon,
        -c, --enable or --disable: it has no such server.
      Claude Code, Antigravity: limited. The pane shows the session's turns from its log, with no approvals. Claude
        Code gets the pane's messages at its next step (erga-bridge hook), or between its turns (erga-bridge wait:
        connect says how).
      --agent codex-app-server starts a Codex of the pane's own, also whole.
  erga-bridge open    [doc-url] [--connect] [--label <name>] [--new] [--agent <name>] [--create] [--title <t>] [--from <dir>]
      Mounts the document: a live copy of its files in ~/.erga/docs/<host>/<owner>/<slug>/. Prints the folder ("dir").
  erga-bridge disconnect [id|doc-url]
      Detaches an attached session (leaving its terminal alive) or disconnects a standalone agent.
  erga-bridge wait    [id] [--timeout <sec>]
      Waits for the next pane message: how a connected Claude Code session gets them. It runs it in the background.
  erga-bridge hook
      Claude Code runs this after each step, from the hook that connect adds to its settings.json: a message for its turn.
  erga-bridge reply   [id] <text>
      Sends an explicit reply and ends the current pane turn (if the pane does not show the session's own reply).
  erga-bridge unmount <doc-id>
      Ends the sync. After a last sync the folder moves to ~/.erga/trash/; what Erga does not hold stays, and is named.
  erga-bridge agents
  erga-bridge status
      The mounted documents, each with its folder, and the connected agents.
  erga-bridge update  [--check]
  erga-bridge login   [server-url] [--no-open] [--name <label>]
  erga-bridge mcp     [--server <url>]
      Erga's tools over MCP (stdio): the page, comments, versions, sharing.
  erga-bridge daemon  [--server <url>]
  erga-bridge stop

Edit a mounted document's files with any tool: each save syncs at once and merges with what others type.
A file you delete there is deleted for everyone. What changes while the bridge is down merges at the next mount.`);
    return;
  }

  if (cmd == "hook") {
    // (A hook that fails would show an error in the session: a message that it can't get waits.)
    const answer = await answerHook(await Bun.stdin.text()).catch(() => "");
    if (answer) console.log(answer);
    return;
  }

  const self = selfCommand();

  if (cmd == "login") {
    if ("token" in flags) throw new Error("--token was removed. Run `erga-bridge login` to sign in through your browser.");
    const target = pos[0] ? normalizeOrigin(pos[0]) : server;
    await login(target, CLIENT_NAME, {
      log,
      ...(flags["no-open"] ? { open: false } : {}),
      ...(typeof flags.name == "string" ? { grantName: flags.name } : {}),
    });
    console.log(`Signed in to ${target}.`);
    return;
  }

  if (cmd == "agents") {
    print({ ok: true, agents: detectAgents() });
    return;
  }

  if (cmd == "mcp") {
    await runMcpServer({
      clientName: CLIENT_NAME,
      defaultOrigin: typeof flags.server == "string" ? server : undefined,
      selfCmd: self,
      log,
    });
    return;
  }

  if (cmd == "daemon") {
    let restarting = false;
    const daemon = new ErgaDaemon({
      defaultOrigin: server,
      selfCmd: self,
      log,
      onRestart: () => {
        if (restarting) return;
        restarting = true;
        setTimeout(() => {
          void daemon.stop({ exiting: true, updating: true }).finally(() => {
            launchDaemon(installedCommand() ?? self, server);
            process.exit(0);
          });
        }, 50);
      },
    });
    if (!(await claimDaemonSlot(daemon))) return;
    process.on("exit", () => daemon.cleanupOwnedFiles());
    void daemon.start().catch((e) => log(`daemon startup error: ${e instanceof Error ? e.message : e}`));
    const shutdown = stopOnSignal(daemon);
    // Optional test-only parent watchdog so detached daemons never survive a hard-killed test runner.
    const parentPid = Number(process.env.ERGA_DAEMON_PARENT_PID);
    if (Number.isInteger(parentPid) && parentPid > 1) {
      const watch = setInterval(() => {
        if (!isPidAlive(parentPid)) {
          clearInterval(watch);
          shutdown();
        }
      }, 250);
      watch.unref();
    }
    await new Promise(() => {});
  }

  if (cmd == "connect" || cmd == "open") {
    const docArg = pos[0];
    const targetOrigin = docArg ? parseDocumentRef(docArg, server).origin : server;
    const resolved = cmd == "connect" || flags.connect ? await resolveConnectAttach(flags) : { kind: "spawn" as const };
    if (resolved.kind == "refuse") {
      print({ ok: false, error: resolved.error });
      process.exit(1);
    }
    const text = (flag: string) => {
      const value = flags[flag];
      return typeof value == "string" ? value : undefined;
    };
    const req = {
      origin: targetOrigin,
      document: docArg && parseDocumentRef(docArg, targetOrigin).ref,
      agent: text("agent"),
      acp: text("acp"),
      label: text("label"),
      cwd: text("cwd"),
      model: text("model"),
      autoApprove: flags["auto-approve"] ? true : undefined,
      attach: resolved.kind == "attach" ? resolved.target : undefined,
    };
    const connecting = { ...req, resumeId: text("resume") };
    const opening = {
      ...req,
      create: Boolean(flags.create),
      title: text("title"),
      slug: text("slug"),
      template: text("template"),
      fromDir: text("from"),
      connect: Boolean(flags.connect),
    };
    if (flags.foreground) {
      const daemon = new ErgaDaemon({ defaultOrigin: targetOrigin, selfCmd: self, log });
      if (!(await claimDaemonSlot(daemon))) {
        throw new Error("Another Erga bridge daemon is already running for this ERGA_HOME.");
      }
      process.on("exit", () => daemon.cleanupOwnedFiles());
      await daemon.start();
      const res = cmd == "connect" ? await daemon.agents.connect(connecting) : await daemon.openDocument(opening);
      print(res);
      if (!res.ok) {
        await daemon.stop({ exiting: true });
        process.exit(1);
      }
      stopOnSignal(daemon);
      await new Promise(() => {});
    }
    await ensureDaemonRunning(targetOrigin);
    const res = await daemonRpc<Record<string, unknown>>(`/${cmd}`, {
      ...(cmd == "connect" ? connecting : opening),
      nonBlockingAuth: true,
    });
    if (!res) throw new Error("Could not reach local Erga bridge daemon.");
    const said = (key: string) => typeof res[key] == "string" && res[key] != "";
    if (cmd == "connect" && res.ok && !(said("id") && said("sessionId"))) {
      print({
        ok: false,
        error: "Local Erga bridge daemon did not establish an agent connection. Run `erga-bridge stop` and retry.",
        response: res,
      });
      process.exit(1);
    }
    print(res);
    if (!res.ok && !res.needsAuth) process.exit(1);
    return;
  }

  if (cmd == "disconnect" || cmd == "wait" || cmd == "reply") {
    await runAttachCommand(cmd, pos, flags, server);
    return;
  }

  if (cmd == "unmount") {
    const docId = pos[0];
    if (!docId) throw new Error("Provide a document id to unmount (from `erga-bridge status`).");
    const body = typeof flags.server == "string" ? { origin: server, docId } : { docId };
    const res = await daemonRpc<{ ok?: boolean }>("/unmount", body, 60_000);
    print(res ?? { ok: false });
    if (!res?.ok) process.exit(1);
    return;
  }

  if (cmd == "update") {
    const checkOnly = Boolean(flags.check);
    const before = await daemonRpc<DaemonStatus>("/status", undefined, 2_000);
    if (before?.ok) {
      const res = await daemonRpc<UpdateResult>("/update", { checkOnly }, 25_000);
      if (checkOnly) {
        if (res && typeof res.ok == "boolean") {
          print(res);
          if (!res.ok) process.exit(1);
          return;
        }
      } else if (res?.ok) {
        if (res.pendingRestart) {
          print(res);
          return;
        }
        if (res.updated && res.latest) {
          const next = await waitForDaemonVersion(res.latest, before.pid);
          if (next?.ok && next.version == res.latest) {
            print({ ...res, restarted: true });
            return;
          }
          if (!next?.ok || (next.activeTurns ?? 0) == 0) {
            await restartDaemonToCurrent(server, self);
            print({ ...res, restarted: true });
            return;
          }
          print({ ...res, pendingRestart: true, restarted: false });
          return;
        }
        if (isStaleDaemon(before) && (before.activeTurns ?? 0) == 0) {
          const restarted = await restartDaemonToCurrent(server, self);
          print({ ...res, restarted: true, latest: restarted.version ?? res.latest });
          return;
        }
        print(res);
        return;
      }
    }

    const pinned = readPinnedOrigin();
    if (!pinned)
      throw new Error(
        `This bridge has no server to update from (~/.erga/bridge/origin). Install it: curl -fsSL ${server}/bridge/install.sh | sh`
      );
    const manifest = await fetchUpdateManifest(pinned);
    const currentVer = before?.ok && typeof before.version == "string" ? before.version : BRIDGE_VERSION;
    if (checkOnly || manifest.version == currentVer) {
      print({ ok: true, updated: false, version: currentVer, latest: manifest.version });
      return;
    }
    const swapped = await downloadAndSwap(pinned, manifest);
    if (before?.ok) {
      const after = await daemonRpc<DaemonStatus>("/status", undefined, 1_500);
      if (after?.ok && after.version == swapped.version) {
        print({ ok: true, updated: true, restarted: true, version: currentVer, latest: swapped.version });
        return;
      }
      if (after?.ok && (after.activeTurns ?? 0) > 0) {
        print({ ok: true, updated: true, pendingRestart: true, restarted: false, version: currentVer, latest: swapped.version });
        return;
      }
      await restartDaemonToCurrent(server, self);
      print({ ok: true, updated: true, restarted: true, version: currentVer, latest: swapped.version });
      return;
    }
    print({ ok: true, updated: true, version: BRIDGE_VERSION, latest: swapped.version });
    return;
  }

  if (cmd == "status") {
    const res = await daemonRpc("/status", undefined, 3_000);
    print(res ?? { running: false, version: BRIDGE_VERSION });
    return;
  }

  if (cmd == "stop") {
    const res = await daemonRpc<{ ok?: boolean }>("/stop", {}, 3_000);
    console.log(res?.ok ? "Stopped." : "Not running.");
    return;
  }

  throw new Error(`Unknown command "${cmd}". Run "erga-bridge help".`);
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(e instanceof LoginCancelledError ? 130 : 1);
  });
}
