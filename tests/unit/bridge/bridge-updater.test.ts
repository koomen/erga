// Unit tests for bridge auto-updater:
// - Pure updateStep state machine
// - Pinned-origin security boundary (HTTPS required)
// - SHA-256 verification and atomic current/previous symlink swap
// - 5-second crash rollback in the POSIX launcher (~/.erga/bridge/erga-bridge)
// - The server's installer (/bridge/install.sh), run for real against /bridge/latest.json and /bridge/bridge.js

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as Y from "yjs";
import { saveToken } from "../../../bridge/core/auth.ts";
import { daemonRpc, daemonSocketPath, isPidAlive, readDaemonLock } from "../../../bridge/core/daemon-io.ts";
import {
  bridgeDir,
  downloadAndSwap,
  markCurrentHealthy,
  pinnedUrl,
  readPinnedOrigin,
  sha256Hex,
  updateStep,
  writePinnedOrigin,
} from "../../../bridge/core/updater.ts";
import { DocSet, roomInfo, putText } from "../../../document/model/content.ts";
import { respond } from "../../../server/http.ts";
import { serveBridgeBundle, serveBridgeInstaller, serveBridgeLatest, useAssets } from "../../../server/pages/index.ts";
import { launcherScript } from "../../../shared/bridge-install.ts";
import { encodeStart } from "../../../contracts/room/socket.ts";
import { Decoder, Encoder, readSyncMessage, writeSyncStep1 } from "../../../contracts/room/yjs.ts";
import { fakePlatform } from "../../helpers/platform.ts";
import { until } from "../../helpers/until.ts";

const CLI = join(import.meta.dir, "../../..", "bridge", "core", "cli.ts");

/** Waits for a stopped daemon to unlink bridge.sock, release daemon.lock, and exit (not merely drop /status). */
async function waitDaemonStopped(home: string, prevPid?: number): Promise<void> {
  const sock = daemonSocketPath(home);
  const pid = prevPid ?? readDaemonLock(home)?.pid;
  await until(async () => {
    if (existsSync(sock)) return false;
    if (readDaemonLock(home)) return false;
    if (pid != null && isPidAlive(pid)) return false;
    return !(await daemonRpc("/status", undefined, 500, home));
  }, 10_000);
}

/** Stops any daemon using `home`, kills lingering test subprocesses/PIDs, waits for exit, then removes `home`. */
async function cleanupTestHome(
  home: string,
  trackedPids: Set<number>,
  launcherPids: Set<number>,
  activeProcs: Set<ReturnType<typeof Bun.spawn>>,
  stopFn: () => Promise<unknown>
): Promise<void> {
  for (const proc of activeProcs) {
    try {
      proc.kill("SIGKILL");
    } catch {
      /* exited */
    }
  }
  activeProcs.clear();
  const lockPid = readDaemonLock(home)?.pid;
  if (lockPid) trackedPids.add(lockPid);
  await stopFn().catch(() => {});
  const afterStopPid = readDaemonLock(home)?.pid;
  if (afterStopPid) trackedPids.add(afterStopPid);
  await waitDaemonStopped(home, afterStopPid ?? lockPid).catch(() => {});
  const allPids = () => [...new Set([...launcherPids, ...trackedPids])];
  await until(() => allPids().every((pid) => !isPidAlive(pid)), 2_000).catch(() => {});
  // Escalate: SIGTERM daemons first (exits 0 so launcher does not roll back), then SIGKILL launchers before daemons.
  for (const pid of trackedPids) {
    if (isPidAlive(pid)) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        /* exited */
      }
    }
  }
  await until(() => allPids().every((pid) => !isPidAlive(pid)), 2_000).catch(() => {});
  for (const pid of [...launcherPids, ...trackedPids]) {
    if (isPidAlive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* exited */
      }
    }
  }
  await until(() => allPids().every((pid) => !isPidAlive(pid)), 2_000).catch(() => {});
  rmSync(home, { recursive: true, force: true });
}

/** Writes the launcher where the installer puts it (~/.erga/bridge/erga-bridge). Its path. */
function writeLauncher(home: string): string {
  const path = join(bridgeDir(home), "erga-bridge");
  writeFileSync(path, launcherScript(), { mode: 0o755 });
  return path;
}

let baseBridgeBundle: string | null = null;
async function buildBridgeBundle(version: string): Promise<Uint8Array> {
  if (!baseBridgeBundle) {
    const built = await Bun.build({
      entrypoints: [CLI],
      target: "bun",
      format: "esm",
      minify: false,
      splitting: false,
      define: { "process.env.ERGA_BRIDGE_VERSION": JSON.stringify("__ERGA_TEST_BRIDGE_VER__") },
    });
    if (!built.success) throw new Error(built.logs.map((l) => l.message).join("\n"));
    baseBridgeBundle = await built.outputs[0].text();
  }
  return new TextEncoder().encode(baseBridgeBundle.replaceAll("__ERGA_TEST_BRIDGE_VER__", version));
}

function writeMinimalAcpScript(dir: string): string {
  const p = join(dir, "fake-acp.mjs");
  writeFileSync(
    p,
    `import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const out = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method == "initialize") return out({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  if (msg.method == "session/new") return out({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-connect-1" } });
  if (msg.method == "session/close") { out({ jsonrpc: "2.0", id: msg.id, result: {} }); process.exit(0); }
  if (msg.id != null) return out({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
});
`
  );
  return p;
}

test("updateStep transitions cleanly across check, manifest, swapped, and fail", () => {
  const s0 = { at: "idle" as const, version: "v1" };
  const c1 = updateStep(s0, { on: "check" });
  expect(c1.state).toEqual({ at: "checking", version: "v1" });
  expect(c1.effects).toEqual([{ do: "fetch_manifest" }]);

  // Same version returns to idle with no download effect.
  const same = updateStep(c1.state, { on: "manifest", manifest: { version: "v1", sha256: "abc" } });
  expect(same.state).toEqual({ at: "idle", version: "v1" });
  expect(same.effects).toEqual([]);

  // Newer version starts download_and_swap.
  const dl = updateStep(c1.state, { on: "manifest", manifest: { version: "v2", sha256: "def" } });
  expect(dl.state.at).toBe("downloading");
  expect(dl.effects).toEqual([{ do: "download_and_swap", manifest: { version: "v2", sha256: "def" } }]);

  // Swapped while idle requests restart immediately.
  const done = updateStep(dl.state, { on: "swapped", nextVersion: "v2", bundlePath: "/tmp/bridge.js", busy: false });
  expect(done.state.at).toBe("ready");
  expect(done.effects).toEqual([{ do: "restart", nextVersion: "v2" }]);

  // Swapped during an active turn enters pending_restart and waits for turn_idle.
  const deferred = updateStep(dl.state, { on: "swapped", nextVersion: "v2", bundlePath: "/tmp/bridge.js", busy: true });
  expect(deferred.state.at).toBe("pending_restart");
  expect(deferred.effects).toEqual([]);
  const resumed = updateStep(deferred.state, { on: "turn_idle" });
  expect(resumed.state.at).toBe("ready");
  expect(resumed.effects).toEqual([{ do: "restart", nextVersion: "v2" }]);

  const err = updateStep(dl.state, { on: "fail", message: "sha256 mismatch" });
  expect(err.state).toEqual({ at: "error", version: "v1", message: "sha256 mismatch" });
});

test("pinnedUrl names a path of the pinned server, and refuses a server that is not HTTPS (but this machine's own)", () => {
  expect(pinnedUrl("https://erga.dev", "/bridge/bridge.js")).toBe("https://erga.dev/bridge/bridge.js");
  expect(pinnedUrl("http://127.0.0.1:4400", "/bridge/bridge.js")).toBe("http://127.0.0.1:4400/bridge/bridge.js");
  expect(() => pinnedUrl("http://erga.example", "/bridge/bridge.js")).toThrow(/non-HTTPS/i);
});

test("downloadAndSwap verifies SHA-256, flips symlinks, and the launcher rolls back a fast-crashing bundle", async () => {
  const goodV1 = new TextEncoder().encode('console.log("ok-v1:" + process.argv.slice(2).join(","));\n');
  const badV2 = new TextEncoder().encode('console.error("crash-v2"); process.exit(1);\n');
  const shaV1 = sha256Hex(goodV1);
  const shaV2 = sha256Hex(badV2);

  let served = goodV1;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const p = new URL(req.url).pathname;
      if (p == "/bridge/bridge.js") return new Response(new Uint8Array(served));
      return new Response("not found", { status: 404 });
    },
  });

  const home = mkdtempSync(join(tmpdir(), "erga-updater-"));
  const origin = `http://127.0.0.1:${server.port}`;

  try {
    expect(readPinnedOrigin(home)).toBe(null);
    writePinnedOrigin(origin, home);
    expect(readPinnedOrigin(home)).toBe(origin);

    // Bad SHA-256 must be rejected without touching current symlink.
    await expect(downloadAndSwap(origin, { version: "v1", sha256: "0000000000000000" }, home)).rejects.toThrow(/SHA-256 mismatch/);

    // Valid v1 installs and runs cleanly through the launcher.
    const r1 = await downloadAndSwap(origin, { version: "v1", sha256: shaV1 }, home);
    expect(readFileSync(r1.bundlePath, "utf8")).toContain("ok-v1");
    markCurrentHealthy(home);
    const shim = writeLauncher(home);

    const run1 = Bun.spawnSync([shim, "hello"], {
      env: { ...process.env, ERGA_HOME: home, ERGA_BUN_BIN: process.execPath },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(run1.exitCode).toBe(0);
    expect(run1.stdout.toString().trim()).toBe("ok-v1:hello");

    // Upgrade to crashing v2: the launcher catches exit != 0 in <5 s without .healthy, rolls back to v1, and re-execs!
    served = badV2;
    await downloadAndSwap(origin, { version: "v2", sha256: shaV2 }, home);
    expect(readlinkSync(join(bridgeDir(home), "current"))).toContain("v2");
    expect(readlinkSync(join(bridgeDir(home), "previous"))).toContain("v1");

    const run2 = Bun.spawnSync([shim, "after-rollback"], {
      env: { ...process.env, ERGA_HOME: home, ERGA_BUN_BIN: process.execPath },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(run2.exitCode).toBe(0);
    expect(run2.stdout.toString().trim()).toBe("ok-v1:after-rollback");
    expect(readlinkSync(join(bridgeDir(home), "current"))).toContain("v1");
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);

test("the server's installer installs the bridge: the program, its launcher, the server it updates from, and the command on PATH", async () => {
  const bundleText = 'console.log("bridge-test:" + process.argv.slice(2).join(","));\n';
  const sha256 = sha256Hex(new TextEncoder().encode(bundleText));
  const platform = fakePlatform({
    assets: async (req: Request) =>
      new URL(req.url).pathname == "/_erga/bridge-abc1234567.js" ? new Response(bundleText) : new Response("not found", { status: 404 }),
  });
  const bridge = { file: "/_erga/bridge-abc1234567.js", version: "abc1234567", sha256, size: bundleText.length };
  const assets = (b: typeof bridge) =>
    useAssets({
      files: { "page.js": "/_erga/main-1.js", "style.css": "/_erga/style-1.css" },
      deps: {},
      frame: [],
      integrity: {},
      fonts: { css: "", preload: "" },
      bridge: b,
    });
  const routes = {
    "/bridge/install.sh": serveBridgeInstaller,
    "/bridge/latest.json": serveBridgeLatest,
    "/bridge/bridge.js": serveBridgeBundle,
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const route = routes[new URL(req.url).pathname as keyof typeof routes];
      return route ? respond(route, req, platform) : new Response("not found", { status: 404 });
    },
  });
  const origin = `http://127.0.0.1:${server.port}`;
  // A person's home folder, with nothing in it: the installer writes only there.
  const userHome = mkdtempSync(join(tmpdir(), "erga-install-"));
  const bin = join(userHome, ".local", "bin");
  const tools = `${dirname(process.execPath)}:/usr/bin:/bin`;
  const install = async (path: string, home = userHome) => {
    const script = await (await fetch(`${origin}/bridge/install.sh`)).text();
    // (Not spawnSync: the server that the script asks is in this process.)
    const run = Bun.spawn(["sh", "-c", script], { env: { HOME: home, PATH: path }, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
    return { code, out: out.trim().split("\n"), err: err.trim() };
  };

  try {
    assets(bridge);
    expect(await (await fetch(`${origin}/bridge/latest.json`)).json()).toEqual({ version: "abc1234567", sha256, size: bundleText.length });

    // ~/.local/bin is not on PATH: the installer says so, with the command's full path.
    expect(await install(tools)).toEqual({
      code: 0,
      out: ["Installed erga-bridge abc1234567", `${bin} is not on your PATH. Run: ${bin}/erga-bridge connect <document-url>`],
      err: "",
    });
    const home = join(userHome, ".erga");
    expect(readFileSync(join(bridgeDir(home), "versions", "abc1234567", "bridge.js"), "utf8")).toBe(bundleText);
    expect(readlinkSync(join(bridgeDir(home), "current"))).toBe(join(bridgeDir(home), "versions", "abc1234567"));
    expect(readFileSync(join(bridgeDir(home), "erga-bridge"), "utf8")).toBe(launcherScript());
    expect(readlinkSync(join(bin, "erga-bridge"))).toBe(join(bridgeDir(home), "erga-bridge"));
    expect(readPinnedOrigin(home)).toBe(origin);

    // With ~/.local/bin on PATH, the command runs the installed version by its name alone.
    const ran = Bun.spawnSync(["sh", "-c", "erga-bridge hello"], { env: { HOME: userHome, PATH: `${bin}:${tools}` }, stdout: "pipe" });
    expect(ran.stdout.toString().trim()).toBe("bridge-test:hello");
    expect((await install(`${bin}:${tools}`)).out).toEqual(["Installed erga-bridge abc1234567", "Run: erga-bridge connect <document-url>"]);

    // A download that is not the version the server names: nothing of it is installed.
    assets({ ...bridge, version: "bad0000000", sha256: "0".repeat(64) });
    const refused = await install(tools);
    expect(refused.code).toBe(1);
    expect(refused.err).toBe(`The download's SHA-256 is ${sha256}, not ${"0".repeat(64)}. Nothing was installed.`);
    expect(existsSync(join(bridgeDir(home), "versions", "bad0000000", "bridge.js"))).toBe(false);
    expect(readlinkSync(join(bridgeDir(home), "current"))).toBe(join(bridgeDir(home), "versions", "abc1234567"));

    // A machine with no Bun: the installer stops before it writes anything.
    const bare = mkdtempSync(join(tmpdir(), "erga-install-"));
    const noBun = await install("/usr/bin:/bin", bare);
    rmSync(bare, { recursive: true, force: true });
    expect(noBun).toEqual({ code: 1, out: [""], err: "erga-bridge needs Bun. Install it (https://bun.sh), then run this again." });
  } finally {
    useAssets(null);
    server.stop(true);
    rmSync(userHome, { recursive: true, force: true });
  }
});

test("erga-bridge connect starts daemon when stopped, replaces stale legacy daemon, and never returns ok without a connection", async () => {
  const serverDoc = new DocSet();
  serverDoc.transact(() => {
    roomInfo(serverDoc).set("epoch", "ep-1");
    const t = new Y.Text();
    t.insert(0, "<h1>Connect</h1>");
    putText(serverDoc, "index.html", t);
  });

  let rejectBridgeWs = false;
  const server = Bun.serve<{ path: string }>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname == "/d/doc1/api/doc") return Response.json({ docName: { id: "doc1", owner: "ada", slug: "demo", title: "Demo" } });
      if (url.pathname == "/d/doc1/api/start") {
        return new Response(new Uint8Array(encodeStart({ type: "hello", epoch: "ep-1" }, ["", Y.encodeStateAsUpdate(serverDoc.tree)])));
      }
      if (url.pathname == "/api/agent/bridge" && rejectBridgeWs) return new Response("unauthorized", { status: 401 });
      if (
        (url.pathname == "/d/doc1/api/room" || url.pathname == "/api/agent/bridge") &&
        srv.upgrade(req, { data: { path: url.pathname } })
      ) {
        return undefined;
      }
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(ws) {
        if (ws.data.path != "/d/doc1/api/room") return;
        const e = new Encoder();
        e.writeUint(0);
        writeSyncStep1(e, serverDoc.tree);
        ws.send(e.toBytes());
      },
      message(ws, data) {
        if (typeof data == "string") return;
        const d = new Decoder(new Uint8Array(data));
        if (d.readUint() != 0) return;
        const reply = new Encoder();
        reply.writeUint(0);
        readSyncMessage(d, reply, serverDoc.tree, ws);
        if (reply.length > 1) ws.send(reply.toBytes());
      },
    },
  });

  const home = mkdtempSync("/tmp/erga-cli-conn-");
  const acpScript = writeMinimalAcpScript(home);
  const origin = `http://127.0.0.1:${server.port}`;
  const prevHome = process.env.ERGA_HOME;
  const prevTok = process.env.ERGA_TOKEN;
  process.env.ERGA_HOME = home;
  delete process.env.ERGA_TOKEN;
  saveToken({ origin, clientName: "Erga Bridge", clientId: "c1", accessToken: "tok", expiresAt: Date.now() + 60_000 });

  const env = {
    ...process.env,
    ERGA_HOME: home,
    ERGA_TOKEN: "",
    ERGA_BRIDGE_VERSION: "v-new",
    ERGA_DAEMON_PARENT_PID: String(process.pid),
  };
  const trackedPids = new Set<number>();
  const activeProcs = new Set<ReturnType<typeof Bun.spawn>>();
  const trackLockPid = () => {
    const pid = readDaemonLock(home)?.pid;
    if (pid) trackedPids.add(pid);
    return pid;
  };
  const runCli = async (args: string[]) => {
    const proc = Bun.spawn([process.execPath, CLI, ...args], { env, stdout: "pipe", stderr: "pipe" });
    activeProcs.add(proc);
    try {
      const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      return { code, stdout: stdout.trim(), stderr: stderr.trim() };
    } finally {
      activeProcs.delete(proc);
    }
  };

  let legacyServer: ReturnType<typeof Bun.serve> | null = null;
  const sock = daemonSocketPath(home);
  try {
    // 1. When a stale legacy daemon returns `{"ok": true, "origin": ...}` without creating a connection,
    //    `erga-bridge connect` must replace it (when idle) and establish a real connection.
    let legacyStopped = false;
    legacyServer = Bun.serve({
      unix: sock,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p == "/status") return Response.json({ ok: true, pid: 999999, version: "old-legacy", mounts: [] });
        if (p == "/connect") return Response.json({ ok: true, origin });
        if (p == "/stop") {
          legacyStopped = true;
          setTimeout(() => {
            legacyServer?.stop(true);
            legacyServer = null;
            rmSync(sock, { force: true });
          }, 10);
          return Response.json({ ok: true });
        }
        return Response.json({ ok: false, error: "Not found" }, { status: 404 });
      },
    });

    const replaced = await runCli(["connect", `${origin}/d/doc1`, "--acp", `${process.execPath} ${acpScript}`]);
    expect(legacyStopped).toBe(true);
    expect(replaced.code).toBe(0);
    const replacedJson = JSON.parse(replaced.stdout) as Record<string, unknown>;
    expect(replacedJson.ok).toBe(true);
    expect(typeof replacedJson.id).toBe("string");
    expect(replacedJson.sessionId).toBe("sess-connect-1");
    expect(replacedJson.docId).toBe("doc1");
    trackLockPid();
    expect((await runCli(["disconnect", String(replacedJson.id)])).code).toBe(0);

    const stopAndWait = async () => {
      const pid = trackLockPid();
      expect((await runCli(["stop"])).code).toBe(0);
      await waitDaemonStopped(home, pid);
      const res = await runCli(["status"]);
      expect(res.code).toBe(0);
      expect((JSON.parse(res.stdout) as { running?: boolean }).running).toBe(false);
    };

    // Stop the daemon and verify `erga-bridge connect` starts it from `running: false`.
    await stopAndWait();

    // 2. When connecting fails (bridge WS rejects), `erga-bridge connect` must exit non-zero and never return ok: true.
    rejectBridgeWs = true;
    const failed = await runCli(["connect", `${origin}/d/doc1`, "--acp", `${process.execPath} ${acpScript}`]);
    expect(failed.code).not.toBe(0);
    const failedJson = JSON.parse(failed.stdout) as Record<string, unknown>;
    expect(failedJson.ok).toBe(false);

    // 3. With bridge WS healthy and daemon stopped, `erga-bridge connect` starts the daemon and creates a connection.
    await stopAndWait();
    rejectBridgeWs = false;
    const connected = await runCli(["connect", `${origin}/d/doc1`, "--acp", `${process.execPath} ${acpScript}`]);
    expect(connected.code).toBe(0);
    const connectedJson = JSON.parse(connected.stdout) as Record<string, unknown>;
    expect(connectedJson.ok).toBe(true);
    expect(typeof connectedJson.id).toBe("string");
    expect(connectedJson.sessionId).toBe("sess-connect-1");

    const st = JSON.parse((await runCli(["status"])).stdout) as { ok?: boolean; connections?: Array<{ id: string }> };
    expect(st.ok).toBe(true);
    expect(st.connections?.length).toBe(1);

    // 4. Even if a daemon refuses `/stop` and returns `{"ok": true, "origin": ...}` with no connection,
    //    `erga-bridge connect` must NEVER silently return ok: true.
    await stopAndWait();
    legacyServer = Bun.serve({
      unix: sock,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p == "/status") return Response.json({ ok: true, pid: 999998, version: "v-new", activeTurns: 1, connections: [], mounts: [] });
        if (p == "/connect") return Response.json({ ok: true, origin });
        return Response.json({ ok: false }, { status: 404 });
      },
    });
    const silent = await runCli(["connect", `${origin}/d/doc1`, "--acp", `${process.execPath} ${acpScript}`]);
    expect(silent.code).not.toBe(0);
    expect((JSON.parse(silent.stdout) as Record<string, unknown>).ok).toBe(false);
  } finally {
    if (legacyServer) {
      legacyServer.stop(true);
      legacyServer = null;
      rmSync(sock, { force: true });
    }
    await cleanupTestHome(home, trackedPids, new Set(), activeProcs, () => runCli(["stop"]));
    if (prevHome === undefined) delete process.env.ERGA_HOME;
    else process.env.ERGA_HOME = prevHome;
    if (prevTok === undefined) delete process.env.ERGA_TOKEN;
    else process.env.ERGA_TOKEN = prevTok;
    server.stop(true);
    serverDoc.destroy();
  }
  expect(existsSync(home)).toBe(false);
  for (const pid of trackedPids) expect(isPidAlive(pid)).toBe(false);
}, 20_000);

test("erga-bridge update restarts an idle running older daemon onto the new bundle version", async () => {
  const [v1Bytes, v2Bytes] = await Promise.all([buildBridgeBundle("v1"), buildBridgeBundle("v2")]);
  const v1Sha = sha256Hex(v1Bytes);
  const v2Sha = sha256Hex(v2Bytes);
  let served: { version: string; sha256: string; bytes: Uint8Array } = { version: "v1", sha256: v1Sha, bytes: v1Bytes };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const p = new URL(req.url).pathname;
      if (p == "/bridge/latest.json") return Response.json({ version: served.version, sha256: served.sha256, size: served.bytes.length });
      if (p == "/bridge/bridge.js") return new Response(new Uint8Array(served.bytes));
      return new Response("not found", { status: 404 });
    },
  });

  const home = mkdtempSync("/tmp/erga-cli-upd-");
  const origin = `http://127.0.0.1:${server.port}`;
  const env = {
    ...process.env,
    ERGA_HOME: home,
    ERGA_BUN_BIN: process.execPath,
    ERGA_SERVER: origin,
    ERGA_DAEMON_PARENT_PID: String(process.pid),
  };
  const trackedPids = new Set<number>();
  const launcherPids = new Set<number>();
  const activeProcs = new Set<ReturnType<typeof Bun.spawn>>();

  const runShim = async (shim: string, args: string[]) => {
    const proc = Bun.spawn([shim, ...args], { env, stdout: "pipe", stderr: "pipe" });
    activeProcs.add(proc);
    try {
      const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      return { code, stdout: stdout.trim(), stderr: stderr.trim() };
    } finally {
      activeProcs.delete(proc);
    }
  };

  let shim = "";
  try {
    writePinnedOrigin(origin, home);
    await downloadAndSwap(origin, { version: "v1", sha256: v1Sha }, home);
    markCurrentHealthy(home);
    shim = writeLauncher(home);

    // Start v1 daemon in background via the real launcher (so process.argv[1] resolves into versions/v1).
    const daemonProc = Bun.spawn([shim, "daemon", "--server", origin], { env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    launcherPids.add(daemonProc.pid);
    daemonProc.unref();
    await until(async () => {
      const s = await daemonRpc<{ ok?: boolean; version?: string }>("/status", undefined, 500, home);
      return s?.ok === true && s.version == "v1";
    }, 10_000);
    const before = JSON.parse((await runShim(shim, ["status"])).stdout) as { pid: number; version: string };
    trackedPids.add(before.pid);
    expect(before.version).toBe("v1");

    // Publish v2 on the server and run `erga-bridge update`.
    served = { version: "v2", sha256: v2Sha, bytes: v2Bytes };
    const upd = await runShim(shim, ["update"]);
    expect(upd.code).toBe(0);
    const updJson = JSON.parse(upd.stdout) as { ok?: boolean; updated?: boolean; latest?: string };
    expect(updJson.ok).toBe(true);
    expect(updJson.updated).toBe(true);
    expect(updJson.latest).toBe("v2");

    // Subsequent status command must talk to the restarted v2 daemon, not stale v1!
    const after = JSON.parse((await runShim(shim, ["status"])).stdout) as { ok?: boolean; pid?: number; version?: string };
    expect(after.ok).toBe(true);
    expect(after.version).toBe("v2");
    expect(after.pid).not.toBe(before.pid);
    if (after.pid) trackedPids.add(after.pid);

    // Stop v2 daemon and verify fallback handoff when an older idle daemon lacks /update (404),
    // and verify a busy daemon (activeTurns > 0) is NOT killed mid-turn.
    const v2Pid = readDaemonLock(home)?.pid;
    if (v2Pid) trackedPids.add(v2Pid);
    expect((await runShim(shim, ["stop"])).code).toBe(0);
    await waitDaemonStopped(home, v2Pid);
    const stoppedRes = await runShim(shim, ["status"]);
    expect(stoppedRes.code).toBe(0);
    expect((JSON.parse(stoppedRes.stdout) as { running?: boolean }).running).toBe(false);

    const sock = daemonSocketPath(home);
    let stoppedStale = false;
    let busyMode = true;
    let mockDaemon: ReturnType<typeof Bun.serve> | null = Bun.serve({
      unix: sock,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p == "/status") {
          return Response.json({
            ok: true,
            pid: 888888,
            version: "v1",
            activeTurns: busyMode ? 1 : 0,
            connections: [],
            mounts: [],
          });
        }
        if (p == "/stop") {
          stoppedStale = true;
          setTimeout(() => {
            mockDaemon?.stop(true);
            mockDaemon = null;
            rmSync(sock, { force: true });
          }, 10);
          return Response.json({ ok: true });
        }
        return Response.json({ ok: false, error: "Not found" }, { status: 404 });
      },
    });
    try {
      const busyUpd = await runShim(shim, ["update"]);
      expect(busyUpd.code).toBe(0);
      const busyJson = JSON.parse(busyUpd.stdout) as { ok?: boolean; pendingRestart?: boolean };
      expect(busyJson.ok).toBe(true);
      expect(busyJson.pendingRestart).toBe(true);
      expect(stoppedStale).toBe(false);

      busyMode = false;
      const handoff = await runShim(shim, ["update"]);
      expect(handoff.code).toBe(0);
      expect(stoppedStale).toBe(true);
      const afterHandoff = JSON.parse((await runShim(shim, ["status"])).stdout) as { ok?: boolean; pid?: number; version?: string };
      expect(afterHandoff.ok).toBe(true);
      expect(afterHandoff.version).toBe("v2");
      if (afterHandoff.pid) trackedPids.add(afterHandoff.pid);
    } finally {
      if (mockDaemon) {
        mockDaemon.stop(true);
        mockDaemon = null;
        rmSync(sock, { force: true });
      }
    }
  } finally {
    await cleanupTestHome(home, trackedPids, launcherPids, activeProcs, () => (shim ? runShim(shim, ["stop"]) : Promise.resolve()));
    server.stop(true);
  }
  expect(existsSync(home)).toBe(false);
  for (const pid of [...launcherPids, ...trackedPids]) expect(isPidAlive(pid)).toBe(false);
}, 20_000);

test("waitDaemonStopped waits for bridge.sock to be unlinked after /status stops answering", async () => {
  const home = mkdtempSync("/tmp/erga-cli-sock-");
  const sock = daemonSocketPath(home);
  mkdirSync(dirname(sock), { recursive: true });
  let rebound: ReturnType<typeof Bun.serve> | null = null;
  try {
    // Mirror ErgaDaemon.startSocket(): bind a temp socket and rename it into place so
    // server.stop(true) stops answering /status while bridge.sock still exists on disk until unlinked.
    const tmpSock = join(dirname(sock), ".tmp.sock");
    const first = Bun.serve({ unix: tmpSock, fetch: () => Response.json({ ok: true }) });
    renameSync(tmpSock, sock);
    first.stop(true);
    expect(existsSync(sock)).toBe(true);
    expect(await daemonRpc("/status", undefined, 500, home)).toBeNull();

    let settled = false;
    const waiting = waitDaemonStopped(home).then(() => {
      settled = true;
    });
    // Even after /status returns null again, waitDaemonStopped must still hold until bridge.sock is unlinked.
    expect(await daemonRpc("/status", undefined, 500, home)).toBeNull();
    expect(settled).toBe(false);

    rmSync(sock, { force: true });
    await waiting;
    expect(settled).toBe(true);
    rebound = Bun.serve({ unix: sock, fetch: () => Response.json({ ok: true }) });
    expect(await daemonRpc<{ ok?: boolean }>("/status", undefined, 500, home)).toEqual({ ok: true });
  } finally {
    rebound?.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
});

test("detached daemon exits cleanly when ERGA_DAEMON_PARENT_PID dies, and stop aborts in-flight ACP startup", async () => {
  const home = mkdtempSync("/tmp/erga-cli-clean-");
  const trackedPids = new Set<number>();
  const dummyParent = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 10_000)"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  let hangingAcpPid = 0;
  const acpPidFile = join(home, "acp.pid");
  const hangingAcp = join(home, "hanging-acp.mjs");
  writeFileSync(
    hangingAcp,
    `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(acpPidFile)}, String(process.pid));
setInterval(() => {}, 10_000);
`
  );
  try {
    // 1. Detached daemon with ERGA_DAEMON_PARENT_PID exits and unlinks socket/lock when its parent is hard-killed.
    const daemonProc = Bun.spawn([process.execPath, CLI, "daemon", "--server", "http://127.0.0.1:1"], {
      env: { ...process.env, ERGA_HOME: home, ERGA_DAEMON_PARENT_PID: String(dummyParent.pid) },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      detached: true,
    });
    daemonProc.unref();
    trackedPids.add(daemonProc.pid);
    await until(async () => (await daemonRpc<{ ok?: boolean }>("/status", undefined, 500, home))?.ok === true, 10_000);
    const lockPid = readDaemonLock(home)?.pid;
    expect(lockPid).toBe(daemonProc.pid);

    dummyParent.kill("SIGKILL");
    await dummyParent.exited;
    await waitDaemonStopped(home, daemonProc.pid);
    expect(isPidAlive(daemonProc.pid)).toBe(false);
    expect(existsSync(daemonSocketPath(home))).toBe(false);
    expect(readDaemonLock(home)).toBeNull();

    // 2. Stopping a daemon while ACP startup is hung aborts open() immediately and kills the ACP child process.
    const { ErgaDaemon } = await import("../../../bridge/core/daemon.ts");
    const prevHome = process.env.ERGA_HOME;
    const prevTok = process.env.ERGA_TOKEN;
    process.env.ERGA_HOME = home;
    delete process.env.ERGA_TOKEN;
    saveToken({
      origin: "http://127.0.0.1:1",
      clientName: "Erga Bridge",
      clientId: "c1",
      accessToken: "tok",
      expiresAt: Date.now() + 60_000,
    });
    const daemon = new ErgaDaemon({ home, defaultOrigin: "http://127.0.0.1:1" });
    try {
      expect(await daemon.start()).toBe(true);
      const pendingConnect = daemon.connectAgent({ origin: "http://127.0.0.1:1", acp: `${process.execPath} ${hangingAcp}` }).then(
        () => "resolved",
        (e: unknown) => (e instanceof Error ? e.message : String(e))
      );
      await until(() => existsSync(acpPidFile) && Number(readFileSync(acpPidFile, "utf8").trim()) > 0, 5_000);
      hangingAcpPid = Number(readFileSync(acpPidFile, "utf8").trim());
      trackedPids.add(hangingAcpPid);
      expect(isPidAlive(hangingAcpPid)).toBe(true);

      await daemon.stop();
      const outcome = await pendingConnect;
      expect(outcome).not.toBe("resolved");
      await until(() => !isPidAlive(hangingAcpPid), 5_000);
      expect(isPidAlive(hangingAcpPid)).toBe(false);
    } finally {
      await daemon.stop().catch(() => {});
      if (prevHome === undefined) delete process.env.ERGA_HOME;
      else process.env.ERGA_HOME = prevHome;
      if (prevTok === undefined) delete process.env.ERGA_TOKEN;
      else process.env.ERGA_TOKEN = prevTok;
    }
  } finally {
    try {
      dummyParent.kill("SIGKILL");
    } catch {
      /* exited */
    }
    await cleanupTestHome(home, trackedPids, new Set(), new Set(), () => Promise.resolve());
  }
  expect(existsSync(home)).toBe(false);
  for (const pid of trackedPids) expect(isPidAlive(pid)).toBe(false);
}, 20_000);
