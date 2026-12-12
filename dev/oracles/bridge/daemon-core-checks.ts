// Deep checks for ErgaDaemon (`bridge/core/daemon.ts`): lock/ownsHome, start/healthyTimer, startSocket RPC routes + 404/500/rollback,
// openDocument/create/fromDir/connect, connectAgent (ACP + attached waiter & hc), wireHandle (busy/held/turn_done flush/onClose),
// handleBridgeMessage (all message types), deliverProblemNotice & syncProblem (delete_refused + mount_lost + doc isolation),
// findAttached/wait/reply, disconnectByFilter/disconnectAgent, and idempotent stop.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AttachTarget } from "../../../bridge/attach/detect.ts";
import { saveToken } from "../../../bridge/core/auth.ts";
import { ErgaDaemon } from "../../../bridge/core/daemon.ts";
import { acquireDaemonLock, daemonLockPath, daemonSocketPath } from "../../../bridge/core/daemon-io.ts";
import { PROBLEMS_FILE } from "../../../bridge/core/problems.ts";
import { bridgeDir } from "../../../bridge/core/updater.ts";
import type { AgentDriver, AgentHandle, DriverEvent } from "../../../bridge/drivers/stdio.ts";
import { runDaemonLifecycleChecks } from "./daemon-lifecycle-checks.ts";
import {
  makeBridgeRouter,
  makeMockAttachIO,
  readJsonl,
  settleTurns,
  waitUntil,
  withFakeUnixServe,
} from "./daemon-unmount-update-checks.ts";
import {
  createVirtualWatcher,
  flushTurns,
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

export async function runDaemonCoreChecks(): Promise<void> {
  const origin = "https://erga.example.com";
  const otherOrigin = "https://other.example.com";

  await withTempDir("erga-daemon-core-", async (home) => {
    await withEnv({ ERGA_HOME: home, SSH_TTY: undefined, SSH_CONNECTION: undefined, SSH_CLIENT: undefined }, async () => {
      const room1 = new VirtualYjsRoom("doc-1");
      room1.setText("index.html", "<p>hello</p>");
      const room2 = new VirtualYjsRoom("doc-2");
      room2.setText("a.md", "A");
      room2.setText("b.md", "B");
      room2.setText("c.md", "C");
      const rooms = new Map([
        ["doc-1", room1],
        ["doc-2", room2],
      ]);

      saveToken({ origin, clientName: "Erga Bridge", clientId: "c1", accessToken: "tok-core", expiresAt: Date.now() + 3_600_000 });
      saveToken({
        origin: otherOrigin,
        clientName: "Erga Bridge",
        clientId: "c1",
        accessToken: "tok-other",
        expiresAt: Date.now() + 3_600_000,
      });

      let createMode: "ok" | "id-only" | "http-err" | "no-id" | "throw-raw" = "ok";
      const createBodies: Record<string, unknown>[] = [];
      let startRequestsForDoc1 = 0;
      let failBridgeWs = false;

      const fetchHandler = (input: string | URL | Request, init?: RequestInit): Response => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
        if (url.pathname === "/api/tools/create_document") {
          if (createMode === "throw-raw") throw "raw-rpc-boom";
          if (createMode === "http-err") return new Response("denied", { status: 403 });
          if (createMode === "no-id") return Response.json({ ok: true, result: {} });
          const h = new Headers(init?.headers);
          assert(init?.method === "POST" && h.get("content-type") === "application/json", "create_document POST + JSON header");
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          createBodies.push(body);
          if (createMode === "id-only") return Response.json({ ok: true, result: { id: "doc-1" } });
          return Response.json({ ok: true, result: { id: "doc-1", address: "/ada/created" } });
        }
        if (url.pathname === "/ada/created/api/doc" || url.pathname === "/d/doc-1/api/doc") {
          return Response.json({ docName: { id: "doc-1", owner: "ada", slug: "created", title: "Created" } });
        }
        if (url.pathname === "/d/doc-2/api/doc" || url.pathname === "/ada/two/api/doc") {
          return Response.json({ docName: { id: "doc-2", owner: "ada", slug: "two", title: "Two" } });
        }
        if (url.pathname === "/.well-known/oauth-authorization-server") {
          return Response.json({
            issuer: url.origin,
            authorization_endpoint: `${url.origin}/oauth/authorize`,
            token_endpoint: `${url.origin}/oauth/token`,
            registration_endpoint: `${url.origin}/oauth/register`,
          });
        }
        const m = url.pathname.match(/^\/d\/([^/]+)\//);
        if (m) {
          if (m[1] === "doc-1" && url.pathname.endsWith("/api/start")) startRequestsForDoc1++;
          const r = rooms.get(m[1]!);
          if (r) return r.handleFetch(input, init);
        }
        return new Response("not found", { status: 404 });
      };

      await withControlledTimers(async (timers) => {
        await withFakeUnixServe(async (srv) => {
          await withFetchStub(fetchHandler, async () => {
            const router = makeBridgeRouter(rooms, { failBridgeWs: () => failBridgeWs });
            await withVirtualWebSocket({ onConnect: router.onConnect, onSend: router.onSend }, async () => {
              // A. Contended lock blocks acquireLock(), start(), and startSocket()
              const blocker = acquireDaemonLock(home)!;
              const blockedDaemon = new ErgaDaemon({ home, version: "1.0.0", defaultOrigin: origin, log: () => {} });
              assert(
                blockedDaemon.acquireLock() === false && (await blockedDaemon.start()) === false && blockedDaemon.startSocket() === false,
                "contended lock blocks acquireLock, start, and startSocket"
              );
              await blockedDaemon.stop();
              blocker.release();

              // B. Main daemon: start(), healthyTimer writing .healthy, startSocket() rollback + idempotency + all RPC routes!
              const logs: string[] = [];
              const vw = createVirtualWatcher();
              const notifyCalls: string[] = [];
              let notifyThrows = false;
              let setModelOk = true;
              const customHandles: {
                sessionId: string;
                prompts: Parameters<AgentHandle["prompt"]>[0][];
                answers: { callId: string; approve: boolean; choice?: string }[];
                emit: (ev: DriverEvent) => void;
                close: () => void;
                closed: boolean;
                openOpts: {
                  cwd: string;
                  addDirs: string[];
                  autoApprove?: boolean;
                  systemPrompt?: string;
                  mcpServers?: { name: string; command: string; args: string[] }[];
                };
              }[] = [];
              let handleHasNotify = true;
              let handleHasSetModel = true;
              let openSeq = 0;
              const customDriver: AgentDriver = {
                id: "custom",
                label: "Custom Agent",
                async open(openOpts): Promise<AgentHandle> {
                  const sessionId = openOpts.resumeId ?? `cs-${++openSeq}`;
                  const evL = new Set<(e: DriverEvent) => void>();
                  const clL = new Set<() => void>();
                  const rec = {
                    sessionId,
                    prompts: [] as Parameters<AgentHandle["prompt"]>[0][],
                    answers: [] as { callId: string; approve: boolean; choice?: string }[],
                    emit: (e: DriverEvent) => {
                      for (const fn of [...evL]) fn(e);
                    },
                    close: () => {
                      if (rec.closed) return;
                      rec.closed = true;
                      for (const fn of [...clL]) fn();
                    },
                    closed: false,
                    openOpts: openOpts as {
                      cwd: string;
                      addDirs: string[];
                      autoApprove?: boolean;
                      systemPrompt?: string;
                      mcpServers?: { name: string; command: string; args: string[] }[];
                    },
                  };
                  customHandles.push(rec);
                  return {
                    get sessionId() {
                      return sessionId;
                    },
                    models: [],
                    model: openOpts.model ?? null,
                    get closed() {
                      return rec.closed;
                    },
                    async prompt(input) {
                      rec.prompts.push(input);
                    },
                    async answer(callId, approve, choice) {
                      rec.answers.push({ callId, approve, choice });
                      return true;
                    },
                    ...(handleHasNotify
                      ? {
                          async notify(text: string) {
                            if (notifyThrows) throw new Error("notify-boom");
                            notifyCalls.push(text);
                          },
                        }
                      : {}),
                    ...(handleHasSetModel
                      ? {
                          async setModel() {
                            return setModelOk;
                          },
                        }
                      : {}),
                    onEvent(fn) {
                      evL.add(fn);
                      return () => evL.delete(fn);
                    },
                    onClose(fn) {
                      clL.add(fn);
                      return () => clL.delete(fn);
                    },
                    async close() {
                      rec.close();
                    },
                  };
                },
              };

              const daemon = new ErgaDaemon({
                home,
                version: "1.0.0",
                defaultOrigin: origin,
                selfCmd: { command: "erga-bridge", prefix: ["pre"] },
                driverFactory: () => customDriver,
                attachIO: makeMockAttachIO(),
                attachPollMs: 10_000,
                attachLivenessMs: 10_000,
                watch: vw.watch,
                problemHoldMs: 50,
                log: (l) => logs.push(l),
              });

              const readEvents = () => readJsonl(home);

              try {
                assert((await daemon.start()) === true, "daemon.start() succeeds");
                assert(
                  readEvents().some((e) => e.ev === "start" && e.version === "1.0.0" && e.pid === process.pid),
                  "start event logged"
                );
                assert(daemon.acquireLock() === true, "acquireLock() idempotent while owned");
                assert(daemon.status().updateState.at === "idle", "initial updateState is idle");

                // healthyTimer fires at 5000ms and writes current/.healthy (kills L337 branch-false!)
                assert(timers.delays().includes(5_000), "start() arms 5s healthyTimer");
                mkdirSync(join(bridgeDir(home), "current"), { recursive: true });
                timers.fireAll();
                assert(existsSync(join(bridgeDir(home), "current", ".healthy")), "healthyTimer marks current/.healthy when owned");

                // startSocket rollback when Bun.serve throws, then clean startSocket + idempotent 2nd call (kills L347!)
                srv.setThrowOnServe(new Error("bind-boom"));
                let bindErr = "";
                try {
                  daemon.startSocket();
                } catch (e) {
                  bindErr = e instanceof Error ? e.message : String(e);
                }
                assert(bindErr === "bind-boom", "startSocket rethrows serve error");
                srv.setThrowOnServe(null);
                assert(daemon.startSocket() === true && existsSync(daemonSocketPath(home)), "startSocket creates socket");
                const firstFetch = srv.getFetch()!;
                assert(daemon.startSocket() === true && srv.getFetch() === firstFetch, "startSocket idempotent (kills L347!)");

                // Bounded rpcFast prevents ANY route logic-swap mutant (like L380 /wait || POST) from timing out!
                const rpcFast = async (req: Request, label = req.url): Promise<Response> => {
                  const r = await settleTurns(Promise.resolve(firstFetch(req)), label);
                  if ("error" in r) throw r.error;
                  return r.value;
                };
                const postJson = <T>(path: string, body?: unknown) =>
                  rpcFast(
                    new Request(`http://localhost${path}`, {
                      method: "POST",
                      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
                    })
                  ).then((r) => r.json() as Promise<T>);

                // Method guards on /wait, /update, /stop, unknown /nope -> exact 404 { ok: false, error: "Not found" }!
                for (const p of ["/nope", "/wait", "/update", "/stop"]) {
                  const res = await rpcFast(new Request(`http://localhost${p}`));
                  const body = (await res.json()) as { ok: boolean; error: string };
                  assert(res.status === 404 && body.ok === false && body.error === "Not found", `404 guard on ${p}`);
                }
                const stRes = (await (await rpcFast(new Request("http://localhost/status"))).json()) as {
                  ok: boolean;
                  version: string;
                  pid: number;
                };
                assert(stRes.ok === true && stRes.version === "1.0.0" && stRes.pid === process.pid, "GET /status");
                const agRes = (await (await rpcFast(new Request("http://localhost/agents"))).json()) as { ok: boolean; agents: unknown[] };
                assert(agRes.ok === true && Array.isArray(agRes.agents), "GET /agents");
                const err500 = await rpcFast(new Request("http://localhost/open", { method: "POST", body: "{bad-json" }));
                assert(err500.status === 500 && ((await err500.json()) as { ok: boolean }).ok === false, "bad JSON returns 500");

                // Non-Error throw inside RPC -> String(e) (kills L407!)
                createMode = "throw-raw";
                const rawErrRes = await rpcFast(
                  new Request("http://localhost/open", { method: "POST", body: JSON.stringify({ create: true }) })
                );
                const rawErrBody = (await rawErrRes.json()) as { ok: boolean; error: string };
                assert(rawErrRes.status === 500 && rawErrBody.error === "raw-rpc-boom", "non-Error RPC throw formatted via String(e)");

                // openDocument error branches + id-only create (no document, no create flag, no title/slug/template!)
                createMode = "http-err";
                let errCreate = "";
                try {
                  await daemon.openDocument({ create: true });
                } catch (e) {
                  errCreate = e instanceof Error ? e.message : String(e);
                }
                assert(errCreate.includes("Could not create Erga document (403)"), "create 403 error");
                createMode = "no-id";
                let errNoId = "";
                try {
                  await daemon.openDocument({ create: true });
                } catch (e) {
                  errNoId = e instanceof Error ? e.message : String(e);
                }
                assert(errNoId === "Server returned no document id.", "missing id error");

                // Create with NO create flag & NO document & id-only server response (kills L539, L548-550, L557, L597, L598!)
                createMode = "id-only";
                const idOnlyOpen = await daemon.openDocument({});
                assert(
                  idOnlyOpen.ok === true &&
                    idOnlyOpen.docId === "doc-1" &&
                    !("copiedFrom" in idOnlyOpen) &&
                    !("connection" in idOnlyOpen) &&
                    Object.keys(createBodies[0]!).length === 0,
                  "openDocument({}) creates doc with empty body & id-only fallback, omitting copiedFrom/connection"
                );
                createMode = "ok";

                // POST /open with create + title/slug/template + fromDir + connect + custom cwd + acp + autoApprove + model!
                const seedDir = join(home, "seed-from");
                const customCwd = join(home, "my-workspace");
                mkdirSync(seedDir, { recursive: true });
                mkdirSync(customCwd, { recursive: true });
                writeFileSync(join(seedDir, "seeded.md"), "seeded-content");

                const openRes = await postJson<{
                  ok: boolean;
                  docId: string;
                  dir: string;
                  copiedFrom?: string;
                  files: string[];
                  connection?: { id: string; label: string; sessionId: string };
                }>("/open", {
                  create: true,
                  title: "Created",
                  slug: "created",
                  template: "blank",
                  fromDir: seedDir,
                  connect: true,
                  acp: "my-acp",
                  cwd: customCwd,
                  autoApprove: true,
                  model: "m1",
                });
                assert(
                  openRes.ok === true &&
                    openRes.docId === "doc-1" &&
                    openRes.copiedFrom === seedDir &&
                    openRes.files.includes("seeded.md") &&
                    room1.snapshotTexts()["seeded.md"] === "seeded-content" &&
                    openRes.connection?.label === 'Custom Agent ("my-workspace")' &&
                    createBodies[1]?.title === "Created" &&
                    createBodies[1]?.slug === "created" &&
                    createBodies[1]?.template === "blank",
                  `POST /open created, copied, flushed, and bound ACP agent: ${JSON.stringify(openRes)}`
                );
                const h0 = customHandles[0]!;
                assert(
                  h0.openOpts.addDirs.length === 1 &&
                    h0.openOpts.addDirs[0] === openRes.dir &&
                    h0.openOpts.autoApprove === true &&
                    h0.openOpts.systemPrompt?.includes("Created") &&
                    h0.openOpts.systemPrompt.includes(openRes.dir) &&
                    h0.openOpts.mcpServers?.[0]?.name === "erga" &&
                    JSON.stringify(h0.openOpts.mcpServers[0].args) === JSON.stringify(["pre", "mcp", "--server", origin]),
                  "connectAgent passes addDirs, autoApprove, mounted systemPrompt & exact mcpServers"
                );
                const connId1 = openRes.connection!.id;
                const wsBridge1 = router.bridgeSockets.at(-1)!;

                // Verify bindings.json persists acp, addDirs, autoApprove, model AND omits attached!
                const bindFile = join(home, "state", "bindings.json");
                const b1 = JSON.parse(readFileSync(bindFile, "utf8")) as { connections: Record<string, unknown>[] };
                const bc1 = b1.connections.find((c) => c.id === connId1)!;
                assert(
                  bc1.acp === "my-acp" &&
                    Array.isArray(bc1.addDirs) &&
                    bc1.autoApprove === true &&
                    bc1.model === "m1" &&
                    !("attached" in bc1),
                  `bindings.json exact ACP fields: ${JSON.stringify(bc1)}`
                );
                // Verify connect & erga_up events + bind frame without attached!
                const evsAfterConn = readEvents();
                assert(
                  evsAfterConn.some(
                    (e) => e.ev === "connect" && e.conn === connId1 && e.agent === "custom" && e.doc === "doc-1" && !("attached" in e)
                  ) && evsAfterConn.some((e) => e.ev === "erga_up" && e.conn === connId1),
                  "connect & erga_up events recorded with conn metadata"
                );
                const bind1 = router.bridgeSent.find((m) => m.type === "bind" && m.doc === "doc-1");
                assert(bind1 != null && !("attached" in bind1), "ACP bind omits attached flag");

                // WS drop records erga_down event (kills L684!)
                wsBridge1.serverClose(1006, "drop-check");
                assert(
                  readEvents().some((e) => e.ev === "erga_down" && e.conn === connId1),
                  "WS drop logs erga_down"
                );
                timers.fireNext();
                await flushTurns(6);
                const wsBridge1Live = router.bridgeSockets.at(-1)!;

                // Cached mount skips /api/start!
                const startsBeforeCache = startRequestsForDoc1;
                const openAgain = await daemon.openDocument({ document: "/d/doc-1" });
                assert(openAgain.ok === true && startRequestsForDoc1 === startsBeforeCache, "cached mount skips /api/start");

                // Connect plain ACP to doc-1 (no req.cwd -> uses mount.dir, label without basename, addDirs=[], returns mount url/dir/note, explicit threadId!)
                const plainDocConn = await daemon.connectAgent({ id: "plain-doc", document: "/d/doc-1", threadId: "th-explicit" });
                assert(
                  plainDocConn.ok === true &&
                    plainDocConn.cwd === openRes.dir &&
                    plainDocConn.label === "Custom Agent" &&
                    plainDocConn.threadId === "th-explicit" &&
                    plainDocConn.dir === openRes.dir &&
                    plainDocConn.url === `${origin}/ada/created` &&
                    Boolean(plainDocConn.note),
                  "plain doc connect uses mount.dir, plain label, explicit threadId, and returns mount metadata"
                );
                const bPlain = (JSON.parse(readFileSync(bindFile, "utf8")) as { connections: Record<string, unknown>[] }).connections.find(
                  (c) => c.id === "plain-doc"
                )!;
                assert(
                  !("acp" in bPlain) && !("addDirs" in bPlain) && !("autoApprove" in bPlain) && !("model" in bPlain),
                  "optional fields omitted when absent"
                );
                await daemon.disconnectAgent("plain-doc");

                // wireHandle: busy, held (logged, not sent), turn_done (flushes mount disk file BEFORE/BY turn_done & logs turn_end!)
                h0.emit({ t: "busy", busy: true });
                h0.emit({ t: "busy", busy: true });
                assert(daemon.status().activeTurns === 1, "activeTurns incremented once");
                const sentBeforeHeld = router.bridgeSent.length;
                h0.emit({ t: "held" });
                assert(
                  router.bridgeSent.length === sentBeforeHeld && readEvents().some((e) => e.ev === "held"),
                  "held logged without WS send"
                );
                writeFileSync(join(openRes.dir, "flushed-on-done.md"), "flushed-val");
                h0.emit({ t: "turn_done" });
                await waitUntil(() => router.bridgeSent.some((m) => m.type === "turn_done"), "turn_done sent after flush");
                assert(
                  daemon.status().activeTurns === 0 &&
                    room1.snapshotTexts()["flushed-on-done.md"] === "flushed-val" &&
                    readEvents().some((e) => e.ev === "turn_end" && e.conn === connId1),
                  "turn_done flushes mount sync, clears busy, and logs turn_end"
                );

                // handleBridgeMessage: prompt, answer, model (true/false), problem + problems_clear (clears .erga-problems.json!), ACP reset (checks mcpServers & systemPrompt & ignores stale h0 close!)
                h0.emit({ t: "busy", busy: true });
                wsBridge1Live.serverSendText(
                  JSON.stringify({
                    type: "prompt",
                    doc: "doc-1",
                    text: "fix bug",
                    context: "Watch Mode sent an edit on line 5",
                    files: [
                      { name: "clip.txt", kind: "text", mimeType: "text/plain", data: "abc", size: 3 },
                      { name: "shot.png", kind: "image", mimeType: "image/png", data: Buffer.from([9, 8]).toString("base64"), size: 2 },
                    ],
                  })
                );
                await waitUntil(() => h0.prompts.length === 1, "prompt delivered to ACP handle");
                assert(
                  h0.prompts[0]!.text.includes("Watch Mode sent an edit on line 5") &&
                    !h0.prompts[0]!.context &&
                    h0.prompts[0]!.text.includes("fix bug") &&
                    h0.prompts[0]!.attachments?.length === 2 &&
                    readEvents().some((e) => e.ev === "prompt" && e.steer === true),
                  "ACP gets Watch Mode context only in the prompt, with attachments and steer:true"
                );

                wsBridge1Live.serverSendText(
                  JSON.stringify({ type: "answer", doc: "doc-1", id: "call-1", approve: true, choice: "allow" })
                );
                await waitUntil(() => h0.answers.length === 1, "answer forwarded");
                assert(
                  h0.answers[0]!.callId === "call-1" &&
                    h0.answers[0]!.approve === true &&
                    h0.answers[0]!.choice === "allow" &&
                    readEvents().some((e) => e.ev === "answer" && e.approve === true),
                  "answer forwarded and logged"
                );

                setModelOk = false;
                wsBridge1Live.serverSendText(JSON.stringify({ type: "model", doc: "doc-1", model: "bad-model" }));
                await flushTurns(6);
                assert(!readFileSync(bindFile, "utf8").includes('"bad-model"'), "setModel=false does not persist model");
                setModelOk = true;
                wsBridge1Live.serverSendText(JSON.stringify({ type: "model", doc: "doc-1", model: "m2" }));
                await waitUntil(() => readFileSync(bindFile, "utf8").includes('"m2"'), "model persisted");
                assert(
                  readEvents().some((e) => e.ev === "model" && e.model === "m2"),
                  "model event logged"
                );

                // problem & problems_clear on mounted doc-1 -> delivers to doc-1 ONLY (not doc-2!), catches notify error, then problems_clear removes file!
                // Trap: the agent's notify fails from before the problem comes. The notice goes out as soon as the file is
                // written, and on a loaded machine before a look sees the file: set after that look, it came too late,
                // and the notice went through with no error to catch (the gate, 2026-12-10).
                notifyThrows = true;
                const doc2Unrelated = await daemon.connectAgent({ id: "doc2-agent", document: "/d/doc-2" });
                assert(doc2Unrelated.ok === true, "doc-2 agent connected for isolation check");
                wsBridge1Live.serverSendText(
                  JSON.stringify({
                    type: "problem",
                    doc: "doc-1",
                    path: "index.html",
                    line: 1,
                    message: "runtime err",
                    source: "runtime",
                    savedAt: Date.now(),
                  })
                );
                await waitUntil(() => existsSync(join(openRes.dir, PROBLEMS_FILE)), "mounted problem writes .erga-problems.json");
                timers.fireAll();
                await waitUntil(
                  () => logs.some((l) => l.includes("could not deliver problem notice") && l.includes("notify-boom")),
                  "deliverProblemNotice catches error"
                );
                assert(
                  !logs.some((l) => l.includes("could not deliver problem notice to doc2-agent")),
                  "deliverProblemNotice filters by docId (does not deliver doc-1 notice to doc-2 agent)"
                );
                notifyThrows = false;
                wsBridge1Live.serverSendText(JSON.stringify({ type: "problems_clear", doc: "doc-1", paths: ["index.html"] }));
                await waitUntil(
                  () =>
                    !existsSync(join(openRes.dir, PROBLEMS_FILE)) ||
                    !readFileSync(join(openRes.dir, PROBLEMS_FILE), "utf8").includes("runtime err"),
                  "problems_clear removes cleared runtime problem"
                );

                // Also test deliverProblemNotice prompt fallback (handle without notify!) on mounted doc-1
                handleHasNotify = false;
                const noNotifyDoc1 = await daemon.connectAgent({ id: "no-notify-doc1", document: "/d/doc-1" });
                assert(noNotifyDoc1.ok === true, "no-notify doc1 agent connected");
                const hNoNotif = customHandles.at(-1)!;
                wsBridge1Live.serverSendText(
                  JSON.stringify({
                    type: "problem",
                    doc: "doc-1",
                    path: "index.html",
                    line: 4,
                    message: "prompt-fallback-mounted",
                    source: "runtime",
                    savedAt: Date.now(),
                  })
                );
                await waitUntil(() => existsSync(join(openRes.dir, PROBLEMS_FILE)), "2nd mounted problem written");
                timers.fireAll();
                await waitUntil(
                  () => hNoNotif.prompts.some((p) => p.text.includes("prompt-fallback-mounted")),
                  "deliverProblemNotice falls back to prompt()"
                );
                await daemon.disconnectAgent("no-notify-doc1");
                handleHasNotify = true;

                // ACP reset: closes h0, opens fresh hFresh with exact mcpServers & systemPrompt; stale h0.close() ignored (kills L785, L875-877!)
                const handlesBeforeReset = customHandles.length;
                wsBridge1Live.serverSendText(JSON.stringify({ type: "reset", doc: "doc-1", threadId: "th-reset" }));
                await waitUntil(() => customHandles.length > handlesBeforeReset, "ACP reset opens fresh handle");
                const hFresh = customHandles.at(-1)!;
                h0.close(); // stale handle close must NOT remove connId1!
                const stAfterReset = daemon.status().connections.find((c) => c.id === connId1);
                assert(
                  h0.closed &&
                    daemon.status().activeTurns === 0 &&
                    stAfterReset?.threadId === "th-reset" &&
                    stAfterReset.sessionId === hFresh.sessionId &&
                    hFresh.openOpts.systemPrompt?.includes("Created") &&
                    hFresh.openOpts.mcpServers?.[0]?.name === "erga" &&
                    JSON.stringify(hFresh.openOpts.mcpServers[0].args) === JSON.stringify(["pre", "mcp", "--server", origin]) &&
                    readEvents().some((e) => e.ev === "reset" && e.conn === connId1),
                  "ACP reset passes mcpServers & systemPrompt, logs reset, and ignores stale handle close"
                );

                // Unbound global agents: cwd === process.cwd(), NO bind frame, NO unbind on disconnect, problem notify vs prompt fallback, model no-op, WS disconnect & onClose!
                const bindsBeforeUnbound = router.bridgeSent.filter((m) => m.type === "bind").length;
                const unbound1 = await daemon.connectAgent({ id: "unbound-notify" });
                assert(
                  unbound1.ok === true &&
                    unbound1.cwd === process.cwd() &&
                    !("url" in unbound1) &&
                    router.bridgeSent.filter((m) => m.type === "bind").length === bindsBeforeUnbound,
                  "unbound agent uses process.cwd(), omits mount props, and sends no bind"
                );
                const hUn1 = customHandles.at(-1)!;
                const wsUn1 = router.bridgeSockets.at(-1)!;
                wsUn1.serverSendText(
                  JSON.stringify({
                    type: "problem",
                    doc: "no-mount",
                    path: "x.js",
                    line: 2,
                    message: "unmounted-err",
                    source: "runtime",
                    savedAt: 1,
                  })
                );
                await waitUntil(() => notifyCalls.some((n) => n.includes("unmounted-err")), "unmounted problem uses handle.notify");

                handleHasNotify = false;
                handleHasSetModel = false;
                const unbound2 = await daemon.connectAgent({ id: "unbound-prompt" });
                assert(unbound2.ok === true, "unbound prompt connected");
                const hUn2 = customHandles.at(-1)!;
                const wsUn2 = router.bridgeSockets.at(-1)!;
                wsUn2.serverSendText(
                  JSON.stringify({
                    type: "problem",
                    doc: "no-mount",
                    path: "y.js",
                    line: 3,
                    message: "fallback-prompt-err",
                    source: "runtime",
                    savedAt: 1,
                  })
                );
                await waitUntil(
                  () => hUn2.prompts.some((p) => p.text.includes("fallback-prompt-err")),
                  "unmounted problem falls back to prompt"
                );
                wsUn2.serverSendText(JSON.stringify({ type: "problems_clear", doc: "doc-unmounted", paths: ["x.js"] }));
                wsUn2.serverSendText(JSON.stringify({ type: "model", doc: null, model: "ignored" }));
                await flushTurns(4);
                assert(
                  !router.bridgeSent.some((m) => m.type === "session" && m.model === "ignored"),
                  "model on handle without setModel does not updateSession (kills L850!)"
                );
                // Reset on unbound agent sets activeDocId & opens fresh handle (kills L861!)
                const handlesBeforeUnReset = customHandles.length;
                wsUn2.serverSendText(JSON.stringify({ type: "reset", doc: "doc-reset-u", threadId: "u-res-th" }));
                await waitUntil(() => customHandles.length > handlesBeforeUnReset, "unbound reset opens fresh handle");
                customHandles.at(-1)!.emit({ t: "text", delta: "after-un-reset" });
                assert(
                  router.bridgeSent.some(
                    (m) => m.type === "event" && m.doc === "doc-reset-u" && (m.ev as { delta?: string })?.delta === "after-un-reset"
                  ),
                  "unbound reset updates activeDocId"
                );
                const unbindsBeforeUnboundDisc = router.bridgeSent.filter((m) => m.type === "unbind").length;
                wsUn2.serverSendText(JSON.stringify({ type: "disconnect" }));
                await waitUntil(() => !daemon.status().connections.some((c) => c.id === "unbound-prompt"), "WS disconnect removes agent");
                assert(
                  router.bridgeSent.filter((m) => m.type === "unbind").length === unbindsBeforeUnboundDisc &&
                    readEvents().some((e) => e.ev === "disconnect" && e.conn === "unbound-prompt"),
                  "unbound disconnect logs disconnect and sends no unbind"
                );
                hUn1.close();
                assert(
                  !daemon.status().connections.some((c) => c.id === "unbound-notify") &&
                    readEvents().some((e) => e.ev === "agent_closed" && e.conn === "unbound-notify"),
                  "handle onClose removes live connection and logs agent_closed"
                );
                handleHasNotify = true;
                handleHasSetModel = true;

                // Attached waiter and hc sessions use different delivery paths.
                const waiterTarget: AttachTarget = {
                  agent: "claude-code",
                  delivery: "waiter",
                  sessionId: "wait-sess-1",
                  cwd: customCwd,
                  label: "Waiter Claude",
                };
                const attRes = await postJson<{ ok: boolean; id: string; label: string; attached?: boolean; waitCommand?: string }>(
                  "/connect",
                  { document: "/d/doc-1", attach: waiterTarget, agent: "wrong-agent", cwd: home, label: "Custom Waiter" }
                );
                assert(
                  attRes.ok === true &&
                    attRes.attached === true &&
                    attRes.label === "Custom Waiter" &&
                    attRes.waitCommand === `erga-bridge wait ${attRes.id}`,
                  "attached waiter connect uses explicit label & returns waitCommand"
                );
                const stAtt = daemon.status().connections.find((c) => c.id === attRes.id);
                assert(
                  stAtt?.attached === true && stAtt.delivery === "waiter" && stAtt.agent === "claude-code" && stAtt.cwd === customCwd,
                  "status exposes attached, delivery, attach.agent, attach.cwd"
                );
                assert(
                  router.bridgeSent.some((m) => m.type === "bind" && m.doc === "doc-1" && m.attached === true) &&
                    readEvents().some((e) => e.ev === "connect" && e.conn === attRes.id && e.attached === true),
                  "attached connect sends bind attached:true and logs connect attached:true"
                );
                assert(readFileSync(bindFile, "utf8").includes('"attached": true'), "bindings.json persists attached");

                const wsAtt = router.bridgeSockets.at(-1)!;
                const context =
                  'Watch Mode sent the person’s paragraph 6 on index.html.\n{"before":"When?","removed":"May","added":"Friday","after":""}';
                wsAtt.serverSendText(JSON.stringify({ type: "prompt", doc: "doc-1", text: "Friday", context }));
                await flushTurns(4);
                const waitRes = await postJson<{ ok: boolean; kind: string; text: string; rawText: string; id: string }>("/wait", {
                  id: attRes.id,
                  timeoutMs: 500,
                });
                assert(
                  waitRes.ok === true &&
                    waitRes.kind === "prompt" &&
                    waitRes.rawText === "Friday" &&
                    waitRes.text === "[erga-pane] Friday\n\n" + context &&
                    !waitRes.text.includes("has a live copy on this disk") &&
                    waitRes.id === attRes.id,
                  "attached waiter keeps Watch Mode location and diff"
                );
                const replyRes = await postJson<{ ok: boolean; id: string }>("/reply", { id: attRes.id, text: "waiter reply!" });
                assert(
                  replyRes.ok === true &&
                    replyRes.id === attRes.id &&
                    router.bridgeSent.some((m) => m.type === "event" && (m.ev as { delta?: string })?.delta === "waiter reply!"),
                  "POST /reply sends explicit text"
                );
                // Omitted body.text sends empty string "" (not "undefined"!)
                const sentBeforeEmptyReply = router.bridgeSent.length;
                const emptyReplyRes = await postJson<{ ok: boolean }>("/reply", { id: attRes.id });
                assert(
                  emptyReplyRes.ok === true &&
                    !router.bridgeSent.slice(sentBeforeEmptyReply).some((m) => JSON.stringify(m).includes("undefined")),
                  "POST /reply with omitted text defaults to empty string"
                );

                // A single attached agent needs no id.
                const impRep = daemon.replyAttached(undefined, "implicit reply");
                assert(impRep.ok === true && impRep.id === attRes.id, "implicit replyAttached picks single attached");
                wsAtt.serverSendText(
                  JSON.stringify({ type: "prompt", doc: "doc-1", text: "implicit wait", context: "Selected paragraph on page 2" })
                );
                await flushTurns(4);
                const impWaitR = await settleTurns(daemon.waitAttachedPrompt(undefined, { timeoutMs: 200 }), "impWait", 250);
                assert(
                  "value" in impWaitR && impWaitR.value.ok && impWaitR.value.id === attRes.id,
                  "implicit waitAttachedPrompt picks single attached"
                );
                assert(
                  impWaitR.value.kind === "prompt" && impWaitR.value.text === "[erga-pane] implicit wait",
                  "plain attached chat excludes page context"
                );

                // Second attached session (hc delivery -> NO waitCommand!) makes implicit wait/reply ambiguous!
                const hcTarget: AttachTarget = {
                  agent: "claude-code",
                  delivery: "hc",
                  sessionId: "hc-sess-2",
                  cwd: customCwd,
                  label: "HC Claude",
                  hcTerminalId: "t99",
                };
                const hcRes = await daemon.connectAgent({ id: "hc-att-2", document: "/d/doc-1", attach: hcTarget });
                assert(
                  hcRes.ok === true && !("waitCommand" in hcRes) && hcRes.label === "HC Claude",
                  "hc attach omits waitCommand & uses attach.label"
                );
                const ambigWaitR = await settleTurns(daemon.waitAttachedPrompt(undefined, { timeoutMs: 100 }), "ambigWait", 200);
                const ambigRep = daemon.replyAttached(undefined, "nope");
                const badIdWait = await daemon.waitAttachedPrompt("missing-att");
                const badIdReply = daemon.replyAttached("missing-att", "hi");
                assert(
                  "value" in ambigWaitR &&
                    !ambigWaitR.value.ok &&
                    !ambigRep.ok &&
                    !badIdWait.ok &&
                    badIdWait.error === "No matching attached session found. Run `erga-bridge status`." &&
                    !badIdReply.ok &&
                    badIdReply.error === "No matching attached session found. Run `erga-bridge status`.",
                  "ambiguous & unknown attached id return exact error message"
                );
                await daemon.disconnectAgent("hc-att-2");

                // Attached reset rotates threadId; re-attaching same id unbinds previous!
                wsAtt.serverSendText(JSON.stringify({ type: "reset", doc: "doc-1", threadId: "att-th-2" }));
                await flushTurns(4);
                assert(
                  daemon.status().connections.find((c) => c.id === attRes.id)?.threadId === "att-th-2",
                  "attached reset rotates threadId"
                );
                const unbindsBeforeReatt = router.bridgeSent.filter((m) => m.type === "unbind").length;
                const attRe = await daemon.connectAgent({ id: attRes.id, document: "/d/doc-1", attach: waiterTarget });
                assert(
                  attRe.ok === true &&
                    daemon.status().connections.filter((c) => c.id === attRes.id).length === 1 &&
                    router.bridgeSent.filter((m) => m.type === "unbind").length > unbindsBeforeReatt,
                  "re-attaching same id disconnects & unbinds previous connection first"
                );

                // disconnectByFilter matrix: implicit single attached, explicit id, /d/<id>, owner/slug, ambiguous 2-ACP error, implicit single ACP!
                const discImplicitAtt = await postJson<{ ok: boolean; id?: string; detached?: boolean }>("/disconnect", {});
                assert(
                  discImplicitAtt.ok === true && discImplicitAtt.id === attRes.id && discImplicitAtt.detached === true,
                  "implicit disconnect picks single attached"
                );
                // Now 2 ACP connections exist (connId1 on doc-1, doc2-agent on doc-2) -> implicit disconnect is ambiguous!
                const discAmbig = await daemon.disconnectByFilter({});
                assert(
                  !discAmbig.ok && discAmbig.error === "No matching connection found. Run `erga-bridge status` to list connections.",
                  "ambiguous implicit disconnect returns exact error"
                );
                const discByDPath = await daemon.disconnectByFilter({ doc: "doc-2" });
                assert(discByDPath.ok === true && discByDPath.id === "doc2-agent", "disconnectByFilter matches bare docId");
                // Re-attach doc2-agent, test origin mismatch & explicit id, then owner/slug, then implicit single ACP!
                await daemon.connectAgent({ id: "by-id-test", document: "/d/doc-2" });
                const discWrongOrig = await daemon.disconnectByFilter({ id: "by-id-test", origin: otherOrigin });
                const discWrongSlug = await daemon.disconnectByFilter({ doc: "ada/created", origin: otherOrigin });
                assert(!discWrongOrig.ok && !discWrongSlug.ok, "disconnectByFilter respects origin filter");
                const discById = await daemon.disconnectByFilter({ id: "by-id-test" });
                assert(discById.ok === true && discById.id === "by-id-test", "disconnectByFilter matches explicit id");
                // Only connId1 remains -> test owner/slug!
                const discBySlug = await daemon.disconnectByFilter({ doc: "ada/created" });
                assert(
                  discBySlug.ok === true && discBySlug.id === connId1 && discBySlug.detached === false,
                  "disconnectByFilter matches owner/slug"
                );
                // Reconnect single ACP and disconnect implicitly (0 attached, 1 pool!)
                await daemon.connectAgent({ id: "solo-acp" });
                const discSolo = await daemon.disconnectByFilter({});
                assert(discSolo.ok === true && discSolo.id === "solo-acp", "implicit disconnect removes solo ACP agent");
                assert((await daemon.disconnectAgent("nope")) === false, "disconnectAgent unknown id returns false");

                // POST /auth/start: omitted origin uses defaultOrigin; explicit body.origin overrides defaultOrigin!
                await withEnv({ SSH_TTY: "/dev/pts/0" }, async () => {
                  const aDef = await postJson<{ ok: boolean; needsAuth: boolean; origin: string; message: string }>("/auth/start", {});
                  const aExp = await postJson<{ ok: boolean; needsAuth: boolean; origin: string }>("/auth/start", { origin: otherOrigin });
                  assert(
                    aDef.ok === false &&
                      aDef.needsAuth &&
                      aDef.origin === origin &&
                      aDef.message.includes("erga-bridge login") &&
                      aExp.origin === otherOrigin,
                    "POST /auth/start supports defaultOrigin and explicit origin"
                  );
                });

                // client.start() failure cleans up connection & closes handle!
                failBridgeWs = true;
                const handlesBeforeFail = customHandles.length;
                let wsFailErr = "";
                try {
                  await daemon.connectAgent({ id: "ws-fail-agent" });
                } catch (e) {
                  wsFailErr = e instanceof Error ? e.message : String(e);
                }
                failBridgeWs = false;
                assert(
                  wsFailErr.length > 0 &&
                    customHandles.length === handlesBeforeFail + 1 &&
                    customHandles.at(-1)!.closed &&
                    !daemon.status().connections.some((c) => c.id === "ws-fail-agent"),
                  "failed client.start() rolls back connection & closes handle"
                );

                // POST /stop returns ok:true
                const stopRpc = await postJson<{ ok: boolean }>("/stop");
                assert(stopRpc.ok === true, "POST /stop returns ok:true");
              } finally {
                await Promise.all([daemon.stop(), daemon.stop()]);
                const stopEvents = readEvents().filter((e) => e.ev === "stop");
                assert(
                  srv.stopCalls() === 1 &&
                    stopEvents.length === 1 &&
                    !existsSync(daemonSocketPath(home)) &&
                    !existsSync(daemonLockPath(home)),
                  "idempotent stop() stops server once, logs stop once, and cleans owned socket & lock"
                );
              }
            });
          });
        });
      });
    });
  });

  await runDaemonLifecycleChecks();
}
