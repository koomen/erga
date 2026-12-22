// Shared daemon test harness helpers + deep unmount/removeMountedFolder and auto-update lifecycle checks
// for ErgaDaemon's folders and updates (`bridge/core/daemon-folders.ts`, `daemon-updates.ts`).

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AttachIO } from "../../../bridge/attach/driver.ts";
import { saveToken } from "../../../bridge/core/auth.ts";
import { ErgaDaemon } from "../../../bridge/core/daemon.ts";
import { eventLogPath } from "../../../bridge/core/daemon-io.ts";
import { PROBLEMS_FILE } from "../../../bridge/core/problems.ts";
import { writePinnedOrigin } from "../../../bridge/core/updater.ts";
import { managedBaseDir } from "../../../bridge/core/doc-paths.ts";
import { withSpawnStub } from "./daemon-io-checks.ts";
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
import { deadline } from "../index.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const REAL_SET_TIMEOUT = globalThis.setTimeout;
const REAL_CLEAR_TIMEOUT = globalThis.clearTimeout;

export function settleTurns<T>(
  p: Promise<T>,
  label: string,
  ms = 400
): Promise<{ settled: true; value: T } | { settled: true; error: unknown }> {
  return new Promise((resolve, reject) => {
    const t = REAL_SET_TIMEOUT(() => reject(new Error(`did not settle promptly: ${label}`)), deadline(ms));
    t.unref?.();
    p.then(
      (value) => {
        REAL_CLEAR_TIMEOUT(t);
        resolve({ settled: true, value });
      },
      (error) => {
        REAL_CLEAR_TIMEOUT(t);
        resolve({ settled: true, error });
      }
    );
  });
}

export async function waitUntil(pred: () => boolean, label: string, ms = 400): Promise<void> {
  const end = Date.now() + deadline(ms);
  while (!pred()) {
    if (Date.now() > end) throw new Error(`condition not met: ${label}`);
    await new Promise<void>((r) => setImmediate(r));
  }
}

/** Stubs Bun.serve({ unix, fetch }) in-memory so startSocket() runs 100% deterministically without real Unix sockets. */
export async function withFakeUnixServe<T>(
  fn: (ctx: {
    getFetch(): ((req: Request) => Promise<Response> | Response) | null;
    stopCalls(): number;
    setThrowOnServe(err: Error | null): void;
  }) => Promise<T>
): Promise<T> {
  const origServe = Bun.serve;
  let capturedFetch: ((req: Request) => Promise<Response> | Response) | null = null;
  let stops = 0;
  let throwErr: Error | null = null;
  (Bun as unknown as { serve: unknown }).serve = (opts: {
    unix?: string;
    port?: number;
    fetch: (req: Request) => Promise<Response> | Response;
  }) => {
    if (opts.unix) {
      if (throwErr) throw throwErr;
      writeFileSync(opts.unix, "");
      capturedFetch = opts.fetch;
      return {
        stop() {
          stops++;
        },
      };
    }
    return origServe(opts as Parameters<typeof Bun.serve>[0]);
  };
  try {
    return await fn({
      getFetch: () => capturedFetch,
      stopCalls: () => stops,
      setThrowOnServe: (e) => {
        throwErr = e;
      },
    });
  } finally {
    (Bun as unknown as { serve: unknown }).serve = origServe;
  }
}

export function makeMockAttachIO(overrides: Partial<AttachIO> = {}): AttachIO {
  return {
    sendHc: async () => {},
    sendAntigravity: async () => {},
    sendCodex: async () => {},
    probeHc: async () => null,
    checkAntigravity: async () => "idle",
    isPidAlive: () => true,
    ...overrides,
  };
}

/** Captures bridge WS messages for an in-memory Erga server alongside one or more VirtualYjsRooms. */
export function makeBridgeRouter(rooms: Map<string, VirtualYjsRoom>, opts: { failBridgeWs?: () => boolean } = {}) {
  const bridgeSockets: VirtualWebSocket[] = [];
  const bridgeSent: Record<string, unknown>[] = [];
  return {
    bridgeSockets,
    bridgeSent,
    onConnect: (ws: VirtualWebSocket) => {
      const u = new URL(ws.url);
      if (u.pathname.endsWith("/api/agent/bridge")) {
        bridgeSockets.push(ws);
        if (opts.failBridgeWs?.()) queueMicrotask(() => ws.serverError());
        else queueMicrotask(() => ws.serverOpen());
        return;
      }
      const m = u.pathname.match(/^\/d\/([^/]+)\/api\/room$/);
      if (m) rooms.get(m[1]!)?.onWsConnect(ws);
    },
    onSend: (ws: VirtualWebSocket, data: string | Uint8Array) => {
      const u = new URL(ws.url);
      if (u.pathname.endsWith("/api/agent/bridge") && typeof data === "string") {
        bridgeSent.push(JSON.parse(data) as Record<string, unknown>);
        return;
      }
      const m = u.pathname.match(/^\/d\/([^/]+)\/api\/room$/);
      if (m) rooms.get(m[1]!)?.onWsSend(ws, data);
    },
  };
}

export function readJsonl(home: string): Record<string, unknown>[] {
  const p = eventLogPath(home);
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

function fakeLsofSpawn(stdoutLines: () => string): typeof Bun.spawn {
  return (() => ({
    stdout: new Blob([stdoutLines()]).stream(),
    exited: Promise.resolve(0),
    exitCode: 0,
  })) as unknown as typeof Bun.spawn;
}

export async function runDaemonUnmountUpdateChecks(): Promise<void> {
  const origin = "https://erga.example.com";
  const otherOrigin = "https://other.example.com";

  // 1. Unmount & removeMountedFolder: unknown/wrong-origin, unsynced=null, ended=false skips retry timers, unrelated agent
  //    untouched, ended=true multi-pid [200,800] retries + early break, kept partial trash, chdir from inside mount.dir
  //    vs outside dir, .erga-problems.json cleanup, mount.base removal, POST /unmount RPC, and unmount events.
  const suiteCwd = process.cwd();
  try {
    await withTempDir("erga-daemon-unmount-", async (home) => {
      await withEnv({ ERGA_HOME: home, SSH_TTY: "/dev/pts/1" }, async () => {
        saveToken({ origin, clientName: "Erga Bridge", clientId: "c1", accessToken: "tok-um", expiresAt: Date.now() + 3_600_000 });
        const room1 = new VirtualYjsRoom("doc-1");
        room1.setText("one.md", "hello one");
        const room2 = new VirtualYjsRoom("doc-2");
        room2.setText("two.md", "hello two");
        room2.setText("a.md", "A");
        room2.setText("b.md", "B");
        const rooms = new Map([
          ["doc-1", room1],
          ["doc-2", room2],
        ]);
        let failStartForDoc: string | null = null;

        await withFetchStub(
          (input, init) => {
            const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
            if (url.pathname === "/d/doc-1/api/doc") {
              return Response.json({ docName: { id: "doc-1", owner: "ada", slug: "one", title: "One" } });
            }
            if (url.pathname === "/d/doc-2/api/doc") {
              return Response.json({ docName: { id: "doc-2", owner: "ada", slug: "two", title: "Two" } });
            }
            if (failStartForDoc && url.pathname === `/d/${failStartForDoc}/api/start`) {
              return new Response("down", { status: 500 });
            }
            const m = url.pathname.match(/^\/d\/([^/]+)\//);
            if (m && rooms.has(m[1]!)) return rooms.get(m[1]!)!.handleFetch(input, init);
            return new Response("missing", { status: 404 });
          },
          async () => {
            const router = makeBridgeRouter(rooms);
            await withVirtualWebSocket({ onConnect: router.onConnect, onSend: router.onSend }, async () => {
              await withControlledTimers(async (timers) => {
                await withFakeUnixServe(async (srv) => {
                  let lsofOut = "";
                  let lsofCalls = 0;
                  await withSpawnStub(
                    fakeLsofSpawn(() => {
                      lsofCalls++;
                      return lsofOut;
                    }),
                    async () => {
                      const vw = createVirtualWatcher();
                      const stub = createStubDriver("stub", "Stub");
                      const daemon = new ErgaDaemon({
                        home,
                        version: "1.0.0",
                        defaultOrigin: origin,
                        driverFactory: () => stub.driver,
                        watch: vw.watch,
                        log: () => {},
                      });
                      const fastUnmount = async (docId: string, rawOrigin?: string) => {
                        const r = await settleTurns(daemon.folders.unmount(docId, rawOrigin), `unmount ${docId}`, 250);
                        if ("error" in r) throw r.error;
                        return r.value;
                      };
                      try {
                        assert((await daemon.start()) === true && daemon.startSocket() === true, "unmount daemon started");
                        timers.fireAll();
                        const m1 = await daemon.openDocument({ document: "/d/doc-1" });
                        assert(
                          m1.ok === true && !readJsonl(home).some((e) => e.ev === "mount_offline"),
                          "clean mount emits no mount_offline"
                        );

                        // (a) Unknown doc via POST /unmount RPC & mismatched rawOrigin return { ok: false } without removing doc-1
                        const rpcRes = await settleTurns(
                          Promise.resolve(
                            srv.getFetch()!(
                              new Request("http://localhost/unmount", { method: "POST", body: JSON.stringify({ docId: "nope" }) })
                            )
                          ),
                          "POST /unmount"
                        );
                        assert("value" in rpcRes, "POST /unmount settled");
                        const uMiss = (await rpcRes.value.json()) as { ok: boolean };
                        const uWrongOrig = await fastUnmount("doc-1", otherOrigin);
                        assert(
                          uMiss.ok === false && uWrongOrig.ok === false && daemon.status().mounts.length === 1,
                          "unmount unknown doc (via RPC) or wrong origin returns ok:false"
                        );

                        // (b) unsynced() returning null (server /api/start 500) keeps folder with exact reason & trashed:false
                        failStartForDoc = "doc-1";
                        const uNull = await fastUnmount("doc-1", origin);
                        failStartForDoc = null;
                        assert(
                          uNull.ok === true &&
                            !uNull.trash &&
                            uNull.kept.length === 0 &&
                            uNull.why === "Erga did not confirm that it holds the folder's files: the folder stays." &&
                            existsSync(m1.dir) &&
                            readJsonl(home).some((e) => e.ev === "unmount" && e.doc === "doc-1" && e.trashed === false && e.kept === 0),
                          `unsynced=null stays with exact reason: ${JSON.stringify(uNull)}`
                        );

                        // (c) ended=false with busy cwdUsers skips [200,800] retry timers completely (only 1 lsof call!) & does not chdir!
                        const m1b = await daemon.openDocument({ document: "/d/doc-1" });
                        assert(m1b.ok === true, "remounted doc-1");
                        const real1 = realpathSync(m1b.dir);
                        lsofOut = `p4242\nn${real1}\n`;
                        lsofCalls = 0;
                        const uNoEnd = await fastUnmount("doc-1", origin);
                        assert(
                          uNoEnd.ok === true &&
                            lsofCalls === 1 &&
                            !uNoEnd.trash &&
                            realpathSync(process.cwd()) === realpathSync(suiteCwd) &&
                            uNoEnd.why === "A process works in the folder (pid 4242): the folder stays.",
                          `ended=false with busy pid skips retries & keeps cwd: calls=${lsofCalls} res=${JSON.stringify(uNoEnd)}`
                        );

                        // (d) ended=true with 2 busy pids + kept file: schedules 200ms then 800ms retries, disconnects ONLY doc-2 agent, joins pids with ", ", preserves kept!
                        const m1c = await daemon.openDocument({ document: "/d/doc-1", connect: true });
                        const m2a = await daemon.openDocument({ document: "/d/doc-2", connect: true });
                        assert(
                          m1c.ok === true && m1c.connection != null && m2a.ok === true && m2a.connection != null,
                          "mounted doc-1 & doc-2 with agents"
                        );
                        const keptBusy = "keep-busy.md.offline-20261209-120000";
                        writeFileSync(join(m2a.dir, keptBusy), "busy kept");
                        const real2 = realpathSync(m2a.dir);
                        lsofOut = `p4242\nn${real2}\np4243\nn${real2}/sub\n`;
                        lsofCalls = 0;
                        const pRetry = daemon.folders.unmount("doc-2", origin);
                        await waitUntil(() => lsofCalls === 1 && timers.delays().includes(200), "200ms cwdUsers retry scheduled");
                        assert(!timers.delays().includes(800), "800ms not scheduled yet");
                        timers.fireAll();
                        await waitUntil(() => lsofCalls === 2 && timers.delays().includes(800), "800ms cwdUsers retry scheduled");
                        timers.fireAll();
                        const uBusy2Res = await settleTurns(pRetry, "uBusy2", 250);
                        assert("value" in uBusy2Res, "uBusy2 settled");
                        const uBusy2 = uBusy2Res.value;
                        assert(
                          uBusy2.ok === true &&
                            lsofCalls === 3 &&
                            !uBusy2.trash &&
                            uBusy2.kept.includes(keptBusy) &&
                            uBusy2.why === "A process works in the folder (pid 4242, 4243): the folder stays." &&
                            daemon.status().connections.some((c) => c.id === m1c.connection!.id) &&
                            !daemon.status().connections.some((c) => c.id === m2a.connection!.id),
                          `ended=true retries [200,800], formats multi-pid, preserves kept, isolates agents: ${JSON.stringify(uBusy2)}`
                        );

                        // (e) ended=true early break when pid clears after 200ms + kept offline file -> partial trash, keeps mount.base!
                        const m2b = await daemon.openDocument({ document: "/d/doc-2", connect: true });
                        assert(m2b.ok === true, "remounted doc-2 for partial trash");
                        const keptName = "two.md.offline-20261209-120000";
                        writeFileSync(join(m2b.dir, keptName), "kept offline copy");
                        lsofCalls = 0;
                        lsofOut = `p4242\nn${real2}\n`;
                        const pPartial = daemon.folders.unmount("doc-2", origin);
                        await waitUntil(() => lsofCalls === 1 && timers.delays().includes(200), "partial trash 200ms retry");
                        lsofOut = "";
                        timers.fireAll();
                        const uPartialRes = await settleTurns(pPartial, "uPartial", 250);
                        assert("value" in uPartialRes, "uPartial settled");
                        const uPartial = uPartialRes.value;
                        const base2 = managedBaseDir(home, origin, "ada", "two");
                        assert(
                          uPartial.ok === true &&
                            lsofCalls === 2 &&
                            uPartial.trash != null &&
                            uPartial.trash.includes("/trash/") &&
                            uPartial.trash.endsWith("/ada/two") &&
                            uPartial.kept.includes(keptName) &&
                            uPartial.why === "Erga does not hold these files as they are here: they stay in the folder." &&
                            existsSync(join(m2b.dir, keptName)) &&
                            existsSync(base2) &&
                            readJsonl(home).some((e) => e.ev === "unmount" && e.doc === "doc-2" && e.trashed === true && e.kept === 2),
                          `partial trash breaks early, keeps offline file & base: ${JSON.stringify(uPartial)}`
                        );

                        // (f) Clean unmount (no rawOrigin fallback) when process.cwd() IS inside mount.dir: chdirs to home, removes .erga-problems.json & mount.base!
                        const subInMount = join(m1c.dir, "nested");
                        mkdirSync(subInMount, { recursive: true });
                        writeFileSync(join(m1c.dir, PROBLEMS_FILE), JSON.stringify([{ path: "one.md" }]));
                        const base1 = managedBaseDir(home, origin, "ada", "one");
                        lsofOut = "";
                        try {
                          process.chdir(subInMount);
                          const uClean = await fastUnmount("doc-1");
                          assert(
                            uClean.ok === true &&
                              realpathSync(process.cwd()) === realpathSync(home) &&
                              uClean.trash != null &&
                              uClean.trash.includes("/trash/") &&
                              !uClean.trash.includes("/docs/") &&
                              uClean.trash.endsWith("/ada/one") &&
                              uClean.kept.length === 0 &&
                              uClean.why === undefined &&
                              !existsSync(m1c.dir) &&
                              !existsSync(join(uClean.trash, PROBLEMS_FILE)) &&
                              !existsSync(base1) &&
                              readJsonl(home).some((e) => e.ev === "unmount" && e.doc === "doc-1" && e.trashed === true && e.kept === 0),
                            `clean unmount chdirs out of mount, deletes problems file & base: ${JSON.stringify(uClean)}`
                          );
                        } finally {
                          process.chdir(suiteCwd);
                        }

                        // (g) Clean unmount when process.cwd() is OUTSIDE mount.dir must NOT change process.cwd() to home!
                        const outsideDir = join(home, "outside-cwd");
                        mkdirSync(outsideDir, { recursive: true });
                        const m1d = await daemon.openDocument({ document: "/d/doc-1" });
                        assert(m1d.ok === true, "remounted doc-1 for outside cwd test");
                        try {
                          process.chdir(outsideDir);
                          const uOut = await fastUnmount("doc-1", origin);
                          assert(
                            uOut.ok === true && realpathSync(process.cwd()) === realpathSync(outsideDir),
                            "unmount does not chdir when process.cwd() is outside mount.dir"
                          );
                        } finally {
                          process.chdir(suiteCwd);
                        }

                        // (h) folders.problem: delete_refused + mount_lost, verifying doc-1 agent is NOT touched when doc-2 fails!
                        const d1Guard = await daemon.openDocument({ document: "/d/doc-1", connect: true });
                        const open2 = await daemon.openDocument({ document: "/d/doc-2", connect: true });
                        assert(
                          d1Guard.ok === true && d1Guard.connection != null && open2.ok === true && open2.connection != null,
                          "doc-1 guard + doc-2 opened"
                        );
                        const sentBeforeProb = router.bridgeSent.length;
                        rmSync(join(open2.dir, "a.md"));
                        rmSync(join(open2.dir, "b.md"));
                        vw.emit("change", "a.md");
                        vw.emit("change", "b.md");
                        timers.fireAll();
                        await waitUntil(
                          () =>
                            router.bridgeSent
                              .slice(sentBeforeProb)
                              .some((m) => m.type === "event" && m.doc === "doc-2" && (m.ev as { t?: string })?.t === "error"),
                          "delete_refused error sent to doc-2 agent"
                        );
                        assert(
                          !router.bridgeSent.slice(sentBeforeProb).some((m) => m.type === "event" && m.doc === "doc-1") &&
                            readJsonl(home).some((e) => e.ev === "delete_refused" && e.doc === "doc-2") &&
                            daemon.status().mounts.some((m) => m.docId === "doc-2"),
                          "delete_refused isolates to doc-2, logs event, keeps mount"
                        );
                        renameSync(open2.dir, join(home, "doc-2-moved"));
                        mkdirSync(open2.dir, { recursive: true });
                        vw.emit("change", "two.md");
                        timers.fireAll();
                        await waitUntil(
                          () =>
                            !daemon.status().mounts.some((m) => m.docId === "doc-2") &&
                            !daemon.status().connections.some((c) => c.id === open2.connection!.id),
                          "mount_lost removes doc-2 mount and disconnects doc-2 agent"
                        );
                        assert(
                          daemon.status().connections.some((c) => c.id === d1Guard.connection!.id) &&
                            readJsonl(home).some((e) => e.ev === "mount_lost" && e.doc === "doc-2"),
                          "mount_lost logs event and leaves doc-1 agent intact"
                        );
                      } finally {
                        await daemon.stop();
                      }
                    }
                  );
                });
              });
            });
          }
        );
      });
    });
  } finally {
    process.chdir(suiteCwd);
  }

  // 2. Auto-update lifecycle: unpinned no-op, checkOnly, up-to-date, manifest 500, bundle 500, activeTurns===2
  //    pending_restart (duplicate updates.check & updates.apply ignored, WS update event logged, 1st turn_done does
  //    NOT restart, 2nd turn_done DOES restart!).
  await withTempDir("erga-daemon-update-", async (home) => {
    await withEnv({ ERGA_HOME: home, SSH_TTY: "/dev/pts/1" }, async () => {
      saveToken({ origin, clientName: "Erga Bridge", clientId: "c1", accessToken: "tok-upd", expiresAt: Date.now() + 3_600_000 });
      const bundleV2 = new TextEncoder().encode("// bridge v2\n");
      const shaV2 = createHash("sha256").update(bundleV2).digest("hex");
      let latestMode: "ok-2" | "same-1" | "fail-manifest" | "fail-bundle" = "ok-2";
      let manifestFetches = 0;
      let bundleFetches = 0;

      await withFetchStub(
        (input) => {
          const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
          if (url.pathname === "/bridge/latest.json") {
            manifestFetches++;
            if (latestMode === "fail-manifest") return new Response("err", { status: 500 });
            if (latestMode === "same-1") return Response.json({ version: "1.0.0", sha256: shaV2 });
            return Response.json({ version: "2.0.0", sha256: shaV2 });
          }
          if (url.pathname === "/bridge/bridge.js") {
            bundleFetches++;
            if (latestMode === "fail-bundle") return new Response("err", { status: 500 });
            return new Response(bundleV2, { status: 200 });
          }
          return new Response("missing", { status: 404 });
        },
        async () => {
          const router = makeBridgeRouter(new Map());
          await withVirtualWebSocket({ onConnect: router.onConnect, onSend: router.onSend }, async () => {
            await withFakeUnixServe(async (srv) => {
              const stub = createStubDriver("stub", "Stub");
              const restarts: string[] = [];
              const daemon = new ErgaDaemon({
                home,
                version: "1.0.0",
                defaultOrigin: origin,
                driverFactory: () => stub.driver,
                log: () => {},
                onRestart: (v) => restarts.push(v),
              });
              try {
                assert((await daemon.start()) === true && daemon.startSocket() === true, "update daemon started");
                // Unpinned: both POST /update & updates.apply are no-ops
                const unpinRpc = await settleTurns(
                  Promise.resolve(
                    srv.getFetch()!(new Request("http://localhost/update", { method: "POST", body: JSON.stringify({ checkOnly: false }) }))
                  ),
                  "POST /update unpinned"
                );
                assert("value" in unpinRpc, "POST /update settled");
                const unpin1 = (await unpinRpc.value.json()) as { ok: boolean; updated?: boolean; version?: string };
                const unpin2 = await daemon.updates.apply({ version: "2.0.0", sha256: shaV2 });
                assert(
                  unpin1.ok === true &&
                    unpin1.updated === false &&
                    unpin1.version === "1.0.0" &&
                    unpin2.ok === true &&
                    unpin2.updated === false &&
                    manifestFetches === 0 &&
                    bundleFetches === 0,
                  "unpinned POST /update & updates.apply do nothing"
                );

                writePinnedOrigin(origin, home);
                // POST /update checkOnly & up-to-date
                const chkRpc = await settleTurns(
                  Promise.resolve(
                    srv.getFetch()!(new Request("http://localhost/update", { method: "POST", body: JSON.stringify({ checkOnly: true }) }))
                  ),
                  "POST /update checkOnly"
                );
                assert("value" in chkRpc, "POST /update checkOnly settled");
                const chkOnly = (await chkRpc.value.json()) as { ok: boolean; updated?: boolean; latest?: string };
                assert(
                  chkOnly.ok === true && chkOnly.updated === false && chkOnly.latest === "2.0.0" && bundleFetches === 0,
                  `checkOnly returns latest without downloading: ${JSON.stringify(chkOnly)}`
                );
                latestMode = "same-1";
                const upToDate = await daemon.updates.check(false);
                assert(
                  upToDate.ok === true && upToDate.updated === false && upToDate.latest === "1.0.0" && bundleFetches === 0,
                  "same version returns up-to-date without downloading"
                );

                // Manifest 500 error & bundle 500 error (both transition to failed so subsequent check succeeds!)
                latestMode = "fail-manifest";
                const mFail = await daemon.updates.check(false);
                assert(mFail.ok === false && mFail.version === "1.0.0" && Boolean(mFail.error), "manifest 500 returns ok:false");
                latestMode = "fail-bundle";
                const bFail = await daemon.updates.apply({ version: "2.0.0", sha256: shaV2 });
                assert(bFail.ok === false && bFail.version === "1.0.0" && Boolean(bFail.error), "bundle 500 returns ok:false");
                latestMode = "ok-2";

                // Connect 2 ACP agents and make BOTH busy (activeTurns === 2)
                const c1 = await daemon.agents.connect({ id: "upd-1" });
                const c2 = await daemon.agents.connect({ id: "upd-2" });
                assert(c1.ok === true && c2.ok === true, "connected 2 agents for busy update test");
                stub.handles[0]!.emit({ t: "busy", busy: true });
                stub.handles[1]!.emit({ t: "busy", busy: true });
                assert(daemon.status().activeTurns === 2, "activeTurns === 2");

                // Direct updates.apply while busy -> pendingRestart: true, persists bindings, no restart yet!
                const beforeBind = existsSync(join(home, "state", "bindings.json"))
                  ? readFileSync(join(home, "state", "bindings.json"), "utf8")
                  : "";
                const busyUpd = await daemon.updates.apply({ version: "2.0.0", sha256: shaV2 });
                assert(
                  busyUpd.ok === true &&
                    busyUpd.updated === true &&
                    busyUpd.pendingRestart === true &&
                    busyUpd.version === "1.0.0" &&
                    busyUpd.latest === "2.0.0" &&
                    restarts.length === 0 &&
                    beforeBind.includes("upd-1"),
                  `busy updates.apply sets pendingRestart: ${JSON.stringify(busyUpd)}`
                );

                // Duplicate updates.check & updates.apply while pending_restart -> updated:false, pendingRestart:true, no fetch!
                const mfBefore = manifestFetches;
                const bfBefore = bundleFetches;
                const dupCheck = await daemon.updates.check(false);
                const dupOffer = await daemon.updates.apply({ version: "2.0.0", sha256: shaV2 });
                assert(
                  dupCheck.ok === true &&
                    dupCheck.updated === false &&
                    dupCheck.pendingRestart === true &&
                    dupOffer.ok === true &&
                    dupOffer.updated === false &&
                    dupOffer.pendingRestart === true &&
                    dupOffer.latest === "2.0.0" &&
                    manifestFetches === mfBefore &&
                    bundleFetches === bfBefore,
                  "duplicate update calls during pending_restart return pendingRestart:true without refetch"
                );

                // WS "update" message logs update event
                router.bridgeSockets[0]!.serverSendText(JSON.stringify({ type: "update", version: "2.0.0", sha256: shaV2 }));
                await waitUntil(() => readJsonl(home).some((e) => e.ev === "update" && e.version === "2.0.0"), "WS update event logged");

                // Ending 1st turn leaves activeTurns === 1 -> MUST NOT restart yet!
                stub.handles[0]!.emit({ t: "turn_done" });
                await flushTurns(4);
                assert(daemon.status().activeTurns === 1 && restarts.length === 0, "1st turn_done with 2nd still busy does not restart");

                // Closing 2nd busy agent drops activeTurns === 0 (kills L787!) & triggers onRestart("2.0.0")!
                stub.handles[1]!.triggerClose();
                await waitUntil(() => restarts.length === 1, "2nd busy agent close completes pending restart");
                assert(daemon.status().activeTurns === 0 && restarts[0] === "2.0.0", `restarted with 2.0.0: ${JSON.stringify(restarts)}`);
              } finally {
                await daemon.stop();
              }
            });
          });
        }
      );
    });
  });
}
