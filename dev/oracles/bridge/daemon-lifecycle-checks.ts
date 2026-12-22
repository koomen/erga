// Deep lifecycle checks for ErgaDaemon (`bridge/core/daemon.ts`): delegates unmount/update checks, then exercises
// concurrency & stopped races (openingMounts dedup, stopped mid-mount/driver.open/client.start/restoreBindings),
// ownsHome/stolen lock suppression, mount_offline (merged-only & kept-only), local loopback beginNonBlockingAuth,
// openDocument connect+nonBlockingAuth propagation, bindings.json optional fields, and full restoreBindings matrix.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { saveToken } from "../../../bridge/core/auth.ts";
import { ErgaDaemon } from "../../../bridge/core/daemon.ts";
import { acquireDaemonLock, daemonLockPath } from "../../../bridge/core/daemon-io.ts";
import { bridgeDir, writePinnedOrigin } from "../../../bridge/core/updater.ts";
import { managedBaseDir, managedDocDir } from "../../../bridge/core/doc-paths.ts";
import type { CodexPort } from "../../../bridge/drivers/codex-app.ts";
import type { AgentDriver, AgentHandle } from "../../../bridge/drivers/stdio.ts";
import {
  makeBridgeRouter,
  makeMockAttachIO,
  readJsonl,
  runDaemonUnmountUpdateChecks,
  settleTurns,
  waitUntil,
} from "./daemon-unmount-update-checks.ts";
import {
  createStubDriver,
  createVirtualWatcher,
  flushTurns,
  type VirtualWebSocket,
  VirtualYjsRoom,
  withControlledTimers,
  withEnv,
  withFetchStub,
  withTempDir,
  withVirtualWebSocket,
} from "./helpers.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

/** A Codex app server that holds the conversations `held`, for a daemon that joins one (bridge/attach/codex-join.ts). */
function codexServer(held: readonly string[]): CodexPort {
  let deliver: (msg: Record<string, unknown>) => void = () => {};
  return {
    send(msg) {
      if (msg.id === undefined) return;
      const threadId = String((msg.params as { threadId?: string } | undefined)?.threadId);
      const result = { thread: { id: threadId, status: { type: "idle" } } };
      const ok = msg.method === "initialize" || held.includes(threadId);
      queueMicrotask(() => deliver(ok ? { id: msg.id, result } : { id: msg.id, error: { code: -32600, message: "thread not loaded" } }));
    },
    listen(onMessage) {
      deliver = onMessage;
    },
    close() {},
  };
}

export async function runDaemonLifecycleChecks(): Promise<void> {
  await runDaemonUnmountUpdateChecks();

  const origin = "https://erga.example.com";

  // Concurrency, stopped races, stolen lock (!ownsHome), mount_offline (merged-only & kept-only),
  // openDocument(connect+nonBlockingAuth), bindings.json optional fields, local loopback beginNonBlockingAuth,
  // and full restoreBindings matrix (including stopped mid-restore).
  await withTempDir("erga-daemon-races-", async (home) => {
    const roomR = new VirtualYjsRoom("doc-r");
    roomR.setText("r.md", "line1\nline2-remote\n");
    const roomK = new VirtualYjsRoom("doc-k");
    roomK.setAsset("pic.bin", new Uint8Array([0, 1, 2, 3, 255]));
    // (doc-r2, doc-r3: with doc-r, the mounts that a restore starts at once: MOUNTS_AT_ONCE, daemon.ts.)
    const rooms = new Map([
      ["doc-r", roomR],
      ["doc-r2", new VirtualYjsRoom("doc-r2")],
      ["doc-r3", new VirtualYjsRoom("doc-r3")],
      ["doc-k", roomK],
    ]);
    const bundleBytes = new TextEncoder().encode("// v3\n");
    const bundleSha = createHash("sha256").update(bundleBytes).digest("hex");
    let dropTokenOnNextDocFetch = false;
    let registerCalls = 0;
    let docKFetches = 0;

    await withEnv({ ERGA_HOME: home, SSH_TTY: undefined, SSH_CONNECTION: undefined, SSH_CLIENT: undefined }, async () => {
      await withFetchStub(
        (input, init) => {
          const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
          if (url.pathname === "/.well-known/oauth-authorization-server") {
            return Response.json({
              issuer: origin,
              authorization_endpoint: `${origin}/oauth/authorize`,
              token_endpoint: `${origin}/oauth/token`,
              registration_endpoint: `${origin}/oauth/register`,
            });
          }
          if (url.pathname === "/oauth/register") {
            registerCalls++;
            return Response.json({ client_id: "c-loop" });
          }
          if (url.pathname === "/d/doc-r/api/doc") {
            if (dropTokenOnNextDocFetch) {
              dropTokenOnNextDocFetch = false;
              rmSync(join(home, "state", "auth.json"), { force: true });
            }
            return Response.json({ docName: { id: "doc-r", owner: "ada", slug: "rest", title: "Restored" } });
          }
          const more = url.pathname.match(/^\/d\/(doc-r[23])\/api\/doc$/)?.[1];
          if (more) return Response.json({ docName: { id: more, owner: "ada", slug: more, title: more } });
          if (url.pathname === "/d/doc-k/api/doc") {
            docKFetches++;
            return Response.json({ docName: { id: "doc-k", owner: "ada", slug: "kept", title: "Kept" } });
          }
          if (url.pathname === "/bridge/latest.json") return Response.json({ version: "3.0.0", sha256: bundleSha });
          if (url.pathname === "/bridge/bridge.js") return new Response(bundleBytes, { status: 200 });
          const m = url.pathname.match(/^\/d\/([^/]+)\//);
          if (m && rooms.has(m[1]!)) return rooms.get(m[1]!)!.handleFetch(input, init);
          return new Response("missing", { status: 404 });
        },
        async () => {
          let holdRoomOpen: (() => void) | null = null;
          let holdBridgeOpen: (() => void) | null = null;
          let roomWsOpens = 0;
          /** The room sockets that `holdRoomOpen` holds now. */
          let held = 0;
          const router = makeBridgeRouter(rooms);

          await withVirtualWebSocket(
            {
              onConnect: (ws: VirtualWebSocket) => {
                const u = new URL(ws.url);
                if (u.pathname.endsWith("/api/agent/bridge") && holdBridgeOpen) {
                  router.bridgeSockets.push(ws);
                  const prev = holdBridgeOpen;
                  holdBridgeOpen = () => {
                    prev();
                    ws.serverOpen();
                  };
                  return;
                }
                if (/^\/d\/doc-r[23]?\/api\/room/.test(u.pathname)) {
                  roomWsOpens++;
                  if (holdRoomOpen) {
                    held++;
                    const prev = holdRoomOpen;
                    holdRoomOpen = () => {
                      prev();
                      router.onConnect(ws);
                    };
                    return;
                  }
                }
                router.onConnect(ws);
              },
              onSend: router.onSend,
            },
            async () => {
              // (a) Local (non-SSH) beginNonBlockingAuth starts loopback server once, caches pendingAuth, stop() closes it!
              const dLoop = new ErgaDaemon({ home, version: "1.0.0", defaultOrigin: origin, log: () => {} });
              try {
                const nb1R = await settleTurns(dLoop.openDocument({ document: "/d/doc-r", nonBlockingAuth: true }), "nb1 open", 300);
                const nb2R = await settleTurns(dLoop.connectAgent({ document: "/d/doc-r", nonBlockingAuth: true }), "nb2 conn", 300);
                assert("value" in nb1R && "value" in nb2R, "nonBlockingAuth calls settle promptly (never block interactively)");
                const nb1 = nb1R.value;
                const nb2 = nb2R.value;
                assert(
                  !nb1.ok &&
                    nb1.needsAuth &&
                    nb1.verificationUri.startsWith(`${origin}/oauth/authorize?`) &&
                    nb1.message === `Open ${nb1.verificationUri} in your browser, approve sign-in, then retry.` &&
                    !nb2.ok &&
                    nb2.needsAuth &&
                    nb2.verificationUri === nb1.verificationUri &&
                    registerCalls === 1,
                  `local beginNonBlockingAuth caches loopback pendingAuth: reg=${registerCalls} nb1=${JSON.stringify(nb1)}`
                );
              } finally {
                await dLoop.stop();
              }

              // (b) SSH remote beginNonBlockingAuth returns remote login hint
              await withEnv({ SSH_TTY: "/dev/pts/1" }, async () => {
                const dRemote = new ErgaDaemon({ home, version: "1.0.0", defaultOrigin: origin, log: () => {} });
                const rOpenR = await settleTurns(dRemote.openDocument({ document: "/d/doc-r", nonBlockingAuth: true }), "remote open", 300);
                assert("value" in rOpenR, "remote nonBlockingAuth settles promptly");
                const rOpen = rOpenR.value;
                assert(
                  !rOpen.ok && rOpen.needsAuth && rOpen.verificationUri === origin && rOpen.message.includes("erga-bridge login"),
                  "remote beginNonBlockingAuth returns remote login hint"
                );
                await dRemote.stop();
              });

              // (c) Stolen lock (!ownsHome): suppresses healthyTimer .healthy, event(), persistBindings(); acquireLock() re-acquires after release!
              saveToken({ origin, clientName: "Erga Bridge", clientId: "c1", accessToken: "tok-race", expiresAt: Date.now() + 3_600_000 });
              mkdirSync(join(bridgeDir(home), "current"), { recursive: true });
              await withControlledTimers(async (timers) => {
                const dOwner = new ErgaDaemon({
                  home,
                  version: "1.0.0",
                  defaultOrigin: origin,
                  watch: createVirtualWatcher().watch,
                  log: () => {},
                });
                assert((await dOwner.start()) === true && dOwner.acquireLock() === true, "dOwner acquired lock idempotently");
                const evCountBeforeSteal = readJsonl(home).length;
                rmSync(daemonLockPath(home), { force: true });
                const thief = acquireDaemonLock(home);
                assert(thief != null, "thief acquired replacement lock");
                try {
                  timers.fireAll();
                  assert(!existsSync(join(bridgeDir(home), "current", ".healthy")), "stolen daemon must not markCurrentHealthy");
                  await dOwner.openDocument({ document: "/d/doc-r" });
                  assert(
                    readJsonl(home).length === evCountBeforeSteal && !existsSync(join(home, "state", "bindings.json")),
                    "stolen daemon writes neither events nor bindings.json"
                  );
                } finally {
                  thief.release();
                }
                assert(
                  dOwner.acquireLock() === true && existsSync(daemonLockPath(home)),
                  "acquireLock re-acquires after stale lock cleared"
                );
                await dOwner.openDocument({ document: "/d/doc-r" });
                assert(existsSync(join(home, "state", "bindings.json")), "re-acquired lock restores persistBindings");
                await dOwner.stop();
                rmSync(join(home, "state", "bindings.json"), { force: true });
              });

              // (d) stop() before 5000ms clears healthyTimer so .healthy is never written
              await withControlledTimers(async (timers) => {
                const dEarlyStop = new ErgaDaemon({ home, version: "1.0.0", defaultOrigin: origin, log: () => {} });
                assert((await dEarlyStop.start()) === true, "dEarlyStop started");
                await dEarlyStop.stop();
                timers.fireAll();
                assert(!existsSync(join(bridgeDir(home), "current", ".healthy")), "stop() clears healthyTimer before firing");
              });
              rmSync(join(bridgeDir(home), "current"), { recursive: true, force: true });

              // (e) Concurrent openingMounts dedup + mount_offline (merged-only AND kept-only) + openDocument connect+nonBlockingAuth propagation + cwd label + bindings.json optional fields
              const dirR = managedDocDir(home, origin, "ada", "rest");
              const baseR = managedBaseDir(home, origin, "ada", "rest");
              mkdirSync(dirR, { recursive: true });
              mkdirSync(baseR, { recursive: true });
              writeFileSync(join(baseR, "r.md"), "line1\nline2\n");
              writeFileSync(join(dirR, "r.md"), "line1-local\nline2\n");
              const dirK = managedDocDir(home, origin, "ada", "kept");
              mkdirSync(dirK, { recursive: true });
              writeFileSync(join(dirK, "pic.bin"), new Uint8Array([9, 8, 7, 6, 254]));

              const stub = createStubDriver("stub", "Stub");
              const dConc = new ErgaDaemon({
                home,
                version: "1.0.0",
                defaultOrigin: origin,
                driverFactory: () => stub.driver,
                watch: createVirtualWatcher().watch,
                log: () => {},
              });
              try {
                assert((await dConc.start()) === true, "dConc started");
                roomWsOpens = 0;
                holdRoomOpen = () => {};
                const pA = dConc.openDocument({ document: "/d/doc-r" });
                const pB = dConc.openDocument({ document: "/d/doc-r" });
                await waitUntil(() => roomWsOpens === 1, "single room WS opened for concurrent mount");
                const releaseRoom = holdRoomOpen;
                holdRoomOpen = null;
                releaseRoom();
                const [rA, rB] = await Promise.all([pA, pB]);
                assert(
                  rA.ok === true &&
                    rB.ok === true &&
                    roomWsOpens === 1 &&
                    rA.dir === rB.dir &&
                    rA.merged.includes("r.md") &&
                    rA.kept.length === 0 &&
                    readJsonl(home).some((e) => e.ev === "mount_offline" && e.doc === "doc-r" && e.merged === 1 && e.kept === 0),
                  `concurrent openingMounts dedup + merged-only mount_offline: opens=${roomWsOpens} rA=${JSON.stringify(rA)}`
                );

                // Kept-only mount_offline (merged === 0, kept === 1)
                const rK = await dConc.openDocument({ document: "/d/doc-k" });
                assert(
                  rK.ok === true &&
                    rK.merged.length === 0 &&
                    rK.kept.length === 1 &&
                    readJsonl(home).some((e) => e.ev === "mount_offline" && e.doc === "doc-k" && e.merged === 0 && e.kept === 1),
                  `kept-only mount_offline: ${JSON.stringify(rK)}`
                );

                // connectAgent with mount + explicit cwd (no label) -> label includes basename(cwd); bindings.json includes acp/addDirs/autoApprove/model
                const extraDir = join(home, "proj-alpha");
                mkdirSync(extraDir, { recursive: true });
                const cFull = await dConc.connectAgent({
                  id: "full-opt",
                  document: "/d/doc-r",
                  cwd: extraDir,
                  acp: "custom-acp --stdio",
                  autoApprove: true,
                  model: "m-custom",
                });
                const cMinimal = await dConc.connectAgent({ id: "min-opt" });
                assert(cFull.ok === true && cMinimal.ok === true, "connected full & minimal ACP agents");
                const stMin = dConc.status().connections.find((c) => c.id === "min-opt")!;
                assert(!("attached" in stMin) && !("delivery" in stMin), "ACP status omits attached/delivery");
                assert(cFull.label === `Stub ("${basename(extraDir)}")`, `mount+cwd label format: ${cFull.label}`);
                const savedBind = JSON.parse(readFileSync(join(home, "state", "bindings.json"), "utf8")) as {
                  connections: Record<string, unknown>[];
                };
                const bFull = savedBind.connections.find((c) => c.id === "full-opt")!;
                const bMin = savedBind.connections.find((c) => c.id === "min-opt")!;
                assert(
                  bFull.acp === "custom-acp --stdio" &&
                    JSON.stringify(bFull.addDirs) === JSON.stringify([rA.dir]) &&
                    bFull.autoApprove === true &&
                    bFull.model === "m-custom" &&
                    !("acp" in bMin) &&
                    !("addDirs" in bMin) &&
                    !("autoApprove" in bMin) &&
                    !("model" in bMin) &&
                    !("attached" in bMin),
                  `bindings.json persists optional fields only when set: full=${JSON.stringify(bFull)} min=${JSON.stringify(bMin)}`
                );
                assert(
                  !router.bridgeSent.some((m) => m.type === "bind" && m.id === "min-opt") &&
                    router.bridgeSent.some((m) => m.type === "bind" && m.doc === "doc-r" && m.attached === undefined),
                  "unbound agent skips bind; ACP bind omits attached"
                );

                // openDocument({ document: "/d/doc-r", connect: true, nonBlockingAuth: true }) propagates !bound.ok when token vanishes before connectAgent!
                await withEnv({ SSH_TTY: "/dev/pts/1" }, async () => {
                  dropTokenOnNextDocFetch = true;
                  const prop = await dConc.openDocument({ document: "/d/doc-r", connect: true, nonBlockingAuth: true });
                  assert(
                    !prop.ok && prop.needsAuth && prop.origin === origin,
                    `openDocument propagates !bound.ok: ${JSON.stringify(prop)}`
                  );
                });
              } finally {
                await dConc.stop();
              }

              // (f) stopped races: mid-ensureMount, mid-driver.open, mid-client.start
              saveToken({ origin, clientName: "Erga Bridge", clientId: "c1", accessToken: "tok-stop", expiresAt: Date.now() + 3_600_000 });
              const dStopMount = new ErgaDaemon({
                home,
                version: "1.0.0",
                defaultOrigin: origin,
                watch: createVirtualWatcher().watch,
                log: () => {},
              });
              holdRoomOpen = () => {};
              const pSm = dStopMount.openDocument({ document: "/d/doc-r" });
              await waitUntil(() => holdRoomOpen !== null, "stop-mount waiting on room WS");
              await flushTurns(4);
              const stopSmP = dStopMount.stop();
              const relSm = holdRoomOpen;
              holdRoomOpen = null;
              relSm();
              const smRes = await settleTurns(pSm, "stopped mid-ensureMount");
              await stopSmP;
              assert(
                "error" in smRes && String(smRes.error).includes("Daemon stopped") && dStopMount.status().mounts.length === 0,
                `stopped mid-ensureMount aborts cleanly: ${JSON.stringify(smRes)}`
              );

              let releaseOpen!: () => void;
              let slowHandleClosed = false;
              const slowDriver: AgentDriver = {
                id: "slow",
                label: "Slow",
                open: async () => {
                  await new Promise<void>((r) => {
                    releaseOpen = r;
                  });
                  const h: AgentHandle = {
                    sessionId: "slow-s",
                    model: "m",
                    models: [],
                    closed: false,
                    prompt: async () => {},
                    answer: async () => true,
                    onEvent: () => () => {},
                    onClose: () => () => {},
                    close: async () => {
                      slowHandleClosed = true;
                    },
                  };
                  return h;
                },
              };
              const wsCountBeforeSo = router.bridgeSockets.length;
              const dStopOpen = new ErgaDaemon({
                home,
                version: "1.0.0",
                defaultOrigin: origin,
                driverFactory: () => slowDriver,
                log: () => {},
              });
              const pSo = dStopOpen.connectAgent({ id: "slow-1" });
              await waitUntil(() => typeof releaseOpen === "function", "driver.open entered");
              const stopSoP = dStopOpen.stop();
              releaseOpen();
              const soRes = await settleTurns(pSo, "stopped mid-driver.open");
              await stopSoP;
              assert(
                "error" in soRes &&
                  String(soRes.error).includes("Daemon stopped") &&
                  slowHandleClosed &&
                  router.bridgeSockets.length === wsCountBeforeSo,
                `stopped mid-driver.open closes handle without starting bridge WS: closed=${slowHandleClosed}`
              );

              const stubCs = createStubDriver("stub", "Stub");
              const dStopCs = new ErgaDaemon({
                home,
                version: "1.0.0",
                defaultOrigin: origin,
                driverFactory: () => stubCs.driver,
                log: () => {},
              });
              holdBridgeOpen = () => {};
              const pSc = dStopCs.connectAgent({ id: "cs-1" });
              await waitUntil(() => stubCs.handles.length === 1, "driver.open finished before bridge WS open");
              await flushTurns(3);
              const stopScP = dStopCs.stop();
              const relCs = holdBridgeOpen;
              holdBridgeOpen = null;
              relCs();
              const scRes = await settleTurns(pSc, "stopped mid-client.start");
              await stopScP;
              assert(
                "error" in scRes && stubCs.handles[0]!.closed && dStopCs.status().connections.length === 0,
                `stopped mid-client.start closes handle & rolls back: ${JSON.stringify(scRes)}`
              );

              // (g) Corrupt bindings.json tolerated cleanly
              const bindPath = join(home, "state", "bindings.json");
              mkdirSync(join(home, "state"), { recursive: true });
              writeFileSync(bindPath, "{not-valid-json");
              const dCorrupt = new ErgaDaemon({ home, version: "1.0.0", defaultOrigin: origin, log: () => {} });
              assert((await dCorrupt.start()) === true && dCorrupt.status().mounts.length === 0, "corrupt bindings.json ignored");
              await dCorrupt.stop();

              // (h) Full restoreBindings matrix: a missing (404) mount forgotten, Claude Code with no process on record / a dead one /
              //     its id used again (all skipped!) vs its own process running (restored!), a Codex whose server lost the
              //     conversation skipped, one whose server holds it (docId:null) restored, unbound ACP
              //     (docId:null) + doc-bound ACP restored with reconnect:true & resumeId, plus idle update immediately restarts!
              writeFileSync(
                bindPath,
                JSON.stringify({
                  mounts: [
                    { origin, docId: "doc-r" },
                    { origin, docId: "doc-missing" },
                  ],
                  connections: [
                    {
                      id: "att-bad",
                      origin,
                      agent: "claude-code",
                      label: "Bad",
                      docId: null,
                      cwd: home,
                      sessionId: "s0",
                      threadId: "t0",
                      attached: true,
                    },
                    {
                      id: "att-cc-noproc",
                      origin,
                      agent: "claude-code",
                      label: "No process",
                      docId: "doc-r",
                      cwd: home,
                      sessionId: "s1",
                      threadId: "t1",
                      attached: true,
                      attach: {
                        agent: "claude-code",
                        delivery: "waiter",
                        sessionId: "s1",
                        cwd: home,
                        label: "No process",
                      },
                    },
                    {
                      id: "att-cc-dead",
                      origin,
                      agent: "claude-code",
                      label: "Dead",
                      docId: "doc-r",
                      cwd: home,
                      sessionId: "s2",
                      threadId: "t2",
                      attached: true,
                      attach: {
                        agent: "claude-code",
                        delivery: "waiter",
                        sessionId: "s2",
                        cwd: home,
                        label: "Dead",
                        pid: 4444,
                        pidStartedAt: "then",
                      },
                    },
                    {
                      id: "att-cc-reused",
                      origin,
                      agent: "claude-code",
                      label: "Reused id",
                      docId: "doc-r",
                      cwd: home,
                      sessionId: "s3",
                      threadId: "t3",
                      attached: true,
                      attach: {
                        agent: "claude-code",
                        delivery: "waiter",
                        sessionId: "s3",
                        cwd: home,
                        label: "Reused id",
                        pid: 5555,
                        pidStartedAt: "then",
                      },
                    },
                    {
                      id: "att-cc-live",
                      origin,
                      agent: "claude-code",
                      label: "Live",
                      docId: "doc-r",
                      cwd: home,
                      sessionId: "s4",
                      threadId: "t4",
                      attached: true,
                      attach: {
                        agent: "claude-code",
                        delivery: "waiter",
                        sessionId: "s4",
                        cwd: home,
                        label: "Live",
                        pid: 6666,
                        pidStartedAt: "then",
                      },
                    },
                    {
                      id: "att-codex-lost",
                      origin,
                      agent: "codex",
                      label: "Lost Codex",
                      docId: null,
                      cwd: home,
                      sessionId: "s5",
                      threadId: "t5",
                      attached: true,
                      attach: { agent: "codex", delivery: "codex", sessionId: "s5", cwd: home, label: "Lost Codex" },
                    },
                    {
                      id: "att-codex-unbound",
                      origin,
                      agent: "codex",
                      label: "Live Codex",
                      docId: null,
                      cwd: home,
                      sessionId: "s6",
                      threadId: "t6",
                      attached: true,
                      attach: { agent: "codex", delivery: "codex", sessionId: "s6", cwd: home, label: "Live Codex" },
                    },
                    {
                      id: "acp-bound",
                      origin,
                      agent: "stub",
                      label: "Bound ACP",
                      docId: "doc-r",
                      cwd: home,
                      sessionId: "prev-s",
                      threadId: "prev-t",
                    },
                    {
                      id: "acp-unbound",
                      origin,
                      agent: "stub",
                      label: "Unbound ACP",
                      docId: null,
                      cwd: home,
                      sessionId: "free-s",
                      threadId: "free-t",
                    },
                  ],
                })
              );

              const stubR = createStubDriver("stub", "Stub");
              const rLogs: string[] = [];
              const idleRestarts: string[] = [];
              const sentBeforeRestore = router.bridgeSent.length;
              const dRestore = new ErgaDaemon({
                home,
                version: "1.0.0",
                defaultOrigin: origin,
                driverFactory: () => stubR.driver,
                attachIO: makeMockAttachIO({
                  isPidAlive: (pid) => pid !== 4444,
                  pidStartedAt: (pid) => (pid === 5555 ? "later" : "then"),
                }),
                codexPort: () => codexServer(["s6"]),
                attachPollMs: 10_000,
                attachLivenessMs: 10_000,
                watch: createVirtualWatcher().watch,
                log: (l) => rLogs.push(l),
                onRestart: (v) => idleRestarts.push(v),
              });
              try {
                const sRes = await settleTurns(dRestore.start(), "restoreBindings start");
                assert("value" in sRes && sRes.value === true, "dRestore started");
                const st = dRestore.status();
                const ids = st.connections.map((c) => c.id).sort();
                const restoreSent = router.bridgeSent.slice(sentBeforeRestore);
                assert(
                  st.mounts.length === 1 &&
                    st.mounts[0]!.docId === "doc-r" &&
                    // A saved mount whose document answers 404 once is failing, and still saved: a server that starts answers 404
                    // for a moment; only the same answer a minute on forgets it (bridge-mount-retry.test.ts).
                    JSON.stringify(st.failing.map((f) => [f.docId, f.tries])) === JSON.stringify([["doc-missing", 1]]) &&
                    readFileSync(join(home, "state", "bindings.json"), "utf8").includes("doc-missing") &&
                    JSON.stringify(ids) === JSON.stringify(["acp-bound", "acp-unbound", "att-cc-live", "att-codex-unbound"]) &&
                    st.connections.find((c) => c.id === "att-codex-unbound")!.docId === null &&
                    st.connections.find((c) => c.id === "acp-unbound")!.docId === null &&
                    st.connections.find((c) => c.id === "acp-bound")!.docId === "doc-r" &&
                    stubR.handles.find((h) => h.openOpts.resumeId === "prev-s") != null &&
                    restoreSent.some((m) => m.type === "bind" && m.doc === "doc-r" && m.attached === true && m.reconnect === true),
                  `restoreBindings matrix: ids=${JSON.stringify(ids)}`
                );

                // Idle checkForUpdate swaps & triggers onRestart("3.0.0") immediately
                writePinnedOrigin(origin, home);
                const idleUpd = await dRestore.checkForUpdate(false);
                assert(
                  idleUpd.ok === true &&
                    idleUpd.updated === true &&
                    idleUpd.pendingRestart === undefined &&
                    idleUpd.latest === "3.0.0" &&
                    idleRestarts[0] === "3.0.0",
                  `idle update triggers onRestart immediately: ${JSON.stringify(idleUpd)}`
                );
              } finally {
                await dRestore.stop();
              }

              // (i) stopped mid-restoreBindings: (i1) mount loop stops before 2nd mount; (i2) connection loop stops before the 2nd session is joined!
              writeFileSync(
                bindPath,
                JSON.stringify({
                  mounts: [
                    { origin, docId: "doc-r" },
                    { origin, docId: "doc-r2" },
                    { origin, docId: "doc-r3" },
                    { origin, docId: "doc-k" },
                  ],
                  connections: [
                    {
                      id: "stop-hc-1",
                      origin,
                      agent: "claude-code",
                      label: "HC1",
                      docId: null,
                      cwd: home,
                      sessionId: "sh1",
                      threadId: "th1",
                      attached: true,
                      attach: { agent: "claude-code", delivery: "waiter", sessionId: "sh1", cwd: home, label: "HC1" },
                    },
                    {
                      id: "stop-hc-2",
                      origin,
                      agent: "claude-code",
                      label: "HC2",
                      docId: null,
                      cwd: home,
                      sessionId: "sh2",
                      threadId: "th2",
                      attached: true,
                      attach: { agent: "claude-code", delivery: "waiter", sessionId: "sh2", cwd: home, label: "HC2" },
                    },
                  ],
                })
              );
              // (The first MOUNTS_AT_ONCE mounts are held at their room's socket, each one truly started; a stop then
              // starts no other. It was a race: the wait ended at once, and the stop came before or after doc-k's start
              // as the machine's load had it: connected-agents' gate, 2026-12-11.)
              const docKBefore = docKFetches;
              held = 0;
              holdRoomOpen = () => {};
              const dStopRM = new ErgaDaemon({
                home,
                version: "1.0.0",
                defaultOrigin: origin,
                watch: createVirtualWatcher().watch,
                log: () => {},
              });
              const pStartRM = dStopRM.start();
              await waitUntil(() => held == 3, "restoreBindings holds its first three mounts");
              const pStopRM = dStopRM.stop();
              const relRM = holdRoomOpen;
              holdRoomOpen = null;
              relRM();
              await pStartRM;
              await pStopRM;
              assert(
                docKFetches === docKBefore,
                `stopped mid-restoreBindings starts no mount after its first three: docKFetches=${docKFetches - docKBefore}`
              );

              // Now pause during connection loop (mounts: []) so the 1st session's join runs and the 2nd MUST NOT run!
              writeFileSync(
                bindPath,
                JSON.stringify({
                  mounts: [],
                  connections: [
                    {
                      id: "stop-hc-1",
                      origin,
                      agent: "claude-code",
                      label: "HC1",
                      docId: null,
                      cwd: home,
                      sessionId: "sh1",
                      threadId: "th1",
                      attached: true,
                      attach: { agent: "codex", delivery: "codex", sessionId: "sh1", cwd: home, label: "HC1" },
                    },
                    {
                      id: "stop-hc-2",
                      origin,
                      agent: "claude-code",
                      label: "HC2",
                      docId: null,
                      cwd: home,
                      sessionId: "sh2",
                      threadId: "th2",
                      attached: true,
                      attach: { agent: "codex", delivery: "codex", sessionId: "sh2", cwd: home, label: "HC2" },
                    },
                  ],
                })
              );
              let joins = 0;
              let endJoin: (() => void) | null = null;
              const dStopRest = new ErgaDaemon({
                home,
                version: "1.0.0",
                defaultOrigin: origin,
                driverFactory: () => createStubDriver("stub", "Stub").driver,
                attachIO: makeMockAttachIO(),
                // A Codex server that answers nothing, until it goes away.
                codexPort: () => {
                  joins++;
                  return { send() {}, listen: (_onMessage, onEnd) => void (endJoin = onEnd), close() {} };
                },
                watch: createVirtualWatcher().watch,
                log: () => {},
              });
              const pStartR = dStopRest.start();
              await waitUntil(() => joins === 1 && endJoin !== null, "restoreBindings paused in the 1st session's join");
              const pStopR = dStopRest.stop();
              endJoin!();
              await pStartR;
              await pStopR;
              assert(joins === 1, `stopped mid-restoreBindings conn loop stops early: joins=${joins}`);
            }
          );
        }
      );
    });
  });
}
