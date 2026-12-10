// Oracles for worker/ headless browser rendering stack (browser-hold, render-tools, cdp, browser, render-sockets):
//   1. `worker.render.browser-hold-and-tools`: full state-machine differential oracle on `step()`
//      (`worker/browser-hold.ts`) and `renderTools()` install/cache/reload-retry/error (`worker/render-tools.ts`).
//   2. `worker.render.cdp-and-browser`: CDP WebSocket RPC, sessions/launch/connect, Browser/Page lifecycle,
//      onFrames, onErrors, exceptionMessage/consoleText, setViewport, colorScheme, goto, evaluate, screenshot,
//      close (`worker/cdp.ts`), and browserBinding priority/chrome proxy/browsers pool/context caching (`worker/browser.ts`).
//   3. `worker.render.page-sockets`: in-process WebSocket bridge (`worker/render-sockets.ts`) enforcing
//      execution-context origin/frame, MAX=16 cap, non-101 refusal + body cancel, text/binary relay,
//      over-during-connect close, context destroyed/cleared teardown, and close fallback.

import { Arbitrary, Schema } from "effect";
import { base64 } from "../../../shared/bytes.ts";
import { type Hold, type HoldEffect, type HoldEvent, step } from "../../../worker/browser-hold.ts";
import { browserBinding, browsers } from "../../../worker/browser.ts";
import { type BrowserBinding, connect, launch, type Page, sessions } from "../../../worker/cdp.ts";
import { pageSockets, type SocketAsk } from "../../../worker/render-sockets.ts";
import { renderTools } from "../../../worker/render-tools.ts";
import { defineOracle, differs, pass } from "../index.ts";
import "./render-orchestrator.ts";

// ============================================================================
// Oracle 1: browser-hold state machine & renderTools
// ============================================================================

const HoldStateKind = Schema.Literals(["none", "starting", "in use", "held"]);
const HoldEventKind = Schema.Literals(["use-alive", "use-dead", "started", "failed", "done", "timer"]);

const HoldToolsSchema = Schema.Struct({
  stateKind: HoldStateKind,
  n: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })),
  eventKind: HoldEventKind,
  toolOutcome: Schema.Literals(["ok", "gone-then-ok", "gone-twice"]),
});
type HoldToolsCase = typeof HoldToolsSchema.Type;

function toyStep(s: Hold<string>, e: HoldEvent<string>): [Hold<string>, HoldEffect<string>[]] {
  if (e.type == "use") {
    if (s.at == "starting") return [{ at: "starting", n: s.n + 1 }, []];
    if (s.at == "none") return [{ at: "starting", n: s.n + 1 }, [{ do: "start" }]];
    const n = s.at == "held" ? 1 : s.n + 1;
    const fx: HoldEffect<string>[] = s.at == "held" ? [{ do: "disarm" }] : [];
    return e.alive ? [{ at: "in use", n, browser: s.browser }, fx] : [{ at: "starting", n }, [...fx, { do: "start" }]];
  }
  if (e.type == "started") {
    if (s.at != "starting") return [s, [{ do: "disconnect", browser: e.browser }]];
    return s.n == 0 ? [{ at: "held", browser: e.browser }, [{ do: "arm" }]] : [{ at: "in use", n: s.n, browser: e.browser }, []];
  }
  if (e.type == "failed") return s.at == "starting" ? [{ at: "none", n: s.n }, []] : [s, []];
  if (e.type == "done") {
    if (s.at == "held") return [s, []];
    if (s.at == "in use") return s.n <= 1 ? [{ at: "held", browser: s.browser }, [{ do: "arm" }]] : [{ ...s, n: s.n - 1 }, []];
    return [{ ...s, n: Math.max(0, s.n - 1) }, []];
  }
  return s.at == "held" ? [{ at: "none", n: 0 }, [{ do: "disconnect", browser: s.browser }]] : [s, []];
}

interface HoldToolsObs {
  holdMatchesToy: boolean;
  toolsBehaviorExact: boolean;
}

async function runHoldAndTools(c: HoldToolsCase): Promise<HoldToolsObs> {
  const s: Hold<string> =
    c.stateKind == "none"
      ? { at: "none", n: c.n }
      : c.stateKind == "starting"
        ? { at: "starting", n: c.n }
        : c.stateKind == "in use"
          ? { at: "in use", n: c.n, browser: "b-old" }
          : { at: "held", browser: "b-old" };
  const e: HoldEvent<string> =
    c.eventKind == "use-alive"
      ? { type: "use", alive: true }
      : c.eventKind == "use-dead"
        ? { type: "use", alive: false }
        : c.eventKind == "started"
          ? { type: "started", browser: "b-new" }
          : { type: c.eventKind };

  const realRes = step(s, e);
  const toyRes = toyStep(s, e);
  const holdMatchesToy = JSON.stringify(realRes) === JSON.stringify(toyRes);

  // renderTools: install once, reuse cached install, re-install on { gone: true }, throw on double gone
  let installs = 0;
  let calls = 0;
  const seenExprs: string[] = [];
  const tool = renderTools(async <T>(expr: string): Promise<T> => {
    seenExprs.push(expr);
    if (!expr.includes("globalThis.__ergaRender")) {
      installs++;
      return undefined as T;
    }
    calls++;
    if (c.toolOutcome == "gone-then-ok" && calls === 1) return { gone: true } as T;
    if (c.toolOutcome == "gone-twice") return { gone: true } as T;
    return { value: { ok: true, call: calls } } as T;
  });

  let toolsBehaviorExact = false;
  if (c.toolOutcome == "ok") {
    const r1 = (await tool("need", null, true)) as unknown as { ok: boolean; call: number };
    const r2 = (await tool("need", "#h1", false)) as unknown as { ok: boolean; call: number };
    toolsBehaviorExact =
      installs === 1 &&
      calls === 2 &&
      r1.ok &&
      r1.call === 1 &&
      r2.call === 2 &&
      seenExprs[0]!.includes("page-render") === false && // inlineCall produces IIFE JS code
      seenExprs[1]!.includes('r["need"]') &&
      seenExprs[2]!.includes('"#h1",false');
  } else if (c.toolOutcome == "gone-then-ok") {
    const r = (await tool("need", null, false)) as unknown as { ok: boolean; call: number };
    toolsBehaviorExact = installs === 2 && calls === 2 && r.ok && r.call === 2;
  } else {
    let errMsg = "";
    try {
      await tool("need", null, false);
    } catch (err) {
      errMsg = err instanceof Error ? err.message : "";
    }
    toolsBehaviorExact = installs === 2 && calls === 2 && errMsg === "The page loaded again while Erga looked at it. Try again.";
  }

  return { holdMatchesToy, toolsBehaviorExact };
}

const holdToolsFixed: readonly { name: string; enters: string[]; history: HoldToolsCase }[] = [
  {
    name: "ht-none-use-ok",
    enters: ["render:hold", "render:tools"],
    history: { stateKind: "none", n: 0, eventKind: "use-alive", toolOutcome: "ok" },
  },
  {
    name: "ht-held-use-dead-gone-ok",
    enters: ["render:hold", "render:tools"],
    history: { stateKind: "held", n: 1, eventKind: "use-dead", toolOutcome: "gone-then-ok" },
  },
  {
    name: "ht-starting-0-started-gone2",
    enters: ["render:hold", "render:tools"],
    history: { stateKind: "starting", n: 0, eventKind: "started", toolOutcome: "gone-twice" },
  },
  {
    name: "ht-inuse-1-done-ok",
    enters: ["render:hold", "render:tools"],
    history: { stateKind: "in use", n: 1, eventKind: "done", toolOutcome: "ok" },
  },
  {
    name: "ht-held-timer-ok",
    enters: ["render:hold", "render:tools"],
    history: { stateKind: "held", n: 0, eventKind: "timer", toolOutcome: "ok" },
  },
  {
    name: "ht-inuse-2-done-ok",
    enters: ["render:hold", "render:tools"],
    history: { stateKind: "in use", n: 2, eventKind: "done", toolOutcome: "ok" },
  },
  {
    name: "ht-starting-failed-ok",
    enters: ["render:hold", "render:tools"],
    history: { stateKind: "starting", n: 2, eventKind: "failed", toolOutcome: "ok" },
  },
  {
    name: "ht-held-started-disconnect",
    enters: ["render:hold", "render:tools"],
    history: { stateKind: "held", n: 0, eventKind: "started", toolOutcome: "ok" },
  },
];

defineOracle({
  id: "worker.render.browser-hold-and-tools",
  owns: ["worker/browser-hold.ts", "worker/render-tools.ts"],
  law: {
    id: "worker-render-browser-hold-and-tools-invariants",
    statement:
      "browser-hold step() matches the exact state-transition table across none/starting/in use/held and use/started/failed/done/timer (including n=0 arming, stale started disconnect, and non-negative done); renderTools installs page-render once, re-installs and retries once on { gone: true }, and throws on consecutive navigation.",
    authority: "worker/browser-hold.ts, worker/render-tools.ts",
  },
  arbitrary: Arbitrary.schema(HoldToolsSchema),
  histories: { fixedSeeds: [5801, 5802], runs: 48, fixed: holdToolsFixed },
  states: ["render:hold", "render:tools"],
  model: () => ({ holdMatchesToy: true, toolsBehaviorExact: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const obs = await runHoldAndTools(h);
        if (obs.holdMatchesToy) observe("reach", "render:hold");
        if (obs.toolsBehaviorExact) observe("reach", "render:tools");
        observe("ht", obs);
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "ht")?.value;
    return differs("worker-render-browser-hold-and-tools-invariants", "ht", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "stale-started-leaks-browser-caught",
      law: "worker-render-browser-hold-and-tools-invariants",
      history: "ht-held-started-disconnect",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint == "ht" ? { ...o, value: { ...(o.value as HoldToolsObs), holdMatchesToy: false } } : o)),
    },
  ],
});

// ============================================================================
// Oracle 2: CDP client & Browser pool (worker/cdp.ts, worker/browser.ts)
// ============================================================================

interface MockCdpSocket {
  accepted: boolean;
  closed: boolean;
  binaryType: string;
  sent: string[];
  addEventListener: (type: string, fn: (e: { data?: unknown; code?: number; reason?: string }) => void) => void;
  send: (msg: string | ArrayBuffer) => void;
  close: (code?: number, reason?: string) => void;
  accept: () => void;
  emit: (type: string, e?: { data?: unknown; code?: number; reason?: string }) => void;
}

function makeMockWs(onSend?: (msg: string | ArrayBuffer, ws: MockCdpSocket) => void, failCodedClose = false): MockCdpSocket {
  const listeners = new Map<string, ((e: { data?: unknown; code?: number; reason?: string }) => void)[]>();
  const ws: MockCdpSocket = {
    accepted: false,
    closed: false,
    binaryType: "",
    sent: [],
    addEventListener(type, fn) {
      let arr = listeners.get(type);
      if (!arr) listeners.set(type, (arr = []));
      arr.push(fn);
    },
    send(msg) {
      ws.sent.push(typeof msg == "string" ? msg : new TextDecoder().decode(msg));
      onSend?.(msg, ws);
    },
    close(code?: number, reason?: string) {
      if (failCodedClose && code !== undefined) throw new Error("invalid close code");
      ws.closed = true;
      ws.emit("close", { code: code ?? 1000, reason: reason ?? "" });
    },
    accept() {
      ws.accepted = true;
    },
    emit(type, e = {}) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn(e);
    },
  };
  return ws;
}

function makeFakeCdpBinding(opts: {
  idleSessions?: { sessionId: string; connectionId?: string }[];
  failAttach?: boolean;
  failEnable?: boolean;
  failNewContextOnce?: boolean;
  gotoMode?: "ok-async" | "ok-preloaded" | "error-text" | "timeout";
  binaryReply?: boolean;
}) {
  const fetchCalls: { url: string; method?: string }[] = [];
  const sockets: MockCdpSocket[] = [];
  const commands: { method: string; params: Record<string, unknown>; sessionId?: string }[] = [];
  let ctxCounter = 0;
  let newCtxFailed = false;
  let launchCounter = 0;

  const binding: BrowserBinding = {
    async fetch(input, init) {
      fetchCalls.push({ url: input, method: init?.method });
      const u = new URL(input);
      if (u.pathname == "/v1/sessions") return Response.json({ sessions: opts.idleSessions ?? [] });
      if (u.pathname == "/v1/devtools/browser" && init?.method == "POST") {
        launchCounter++;
        return Response.json({ sessionId: `sess-${launchCounter}` });
      }
      if (u.pathname.startsWith("/v1/devtools/browser/")) {
        const ws = makeMockWs((raw, sock) => {
          const req = JSON.parse(String(raw)) as { id: number; method: string; params: Record<string, unknown>; sessionId?: string };
          commands.push({ method: req.method, params: req.params, sessionId: req.sessionId });
          const reply = (payload: Record<string, unknown>) => {
            const text = JSON.stringify({ id: req.id, ...payload });
            queueMicrotask(() =>
              sock.emit("message", {
                data: opts.binaryReply ? new TextEncoder().encode(text).buffer : text,
              })
            );
          };
          if (req.method == "Target.createBrowserContext") {
            if (opts.failNewContextOnce && !newCtxFailed) {
              newCtxFailed = true;
              return reply({ error: { message: "ctx boom", data: "transient" } });
            }
            ctxCounter++;
            return reply({ result: { browserContextId: `ctx-${ctxCounter}` } });
          }
          if (req.method == "Target.createTarget") return reply({ result: { targetId: "tgt-1" } });
          if (req.method == "Target.attachToTarget") {
            if (opts.failAttach) return reply({ error: { message: "attach failed" } });
            return reply({ result: { sessionId: "ps-1" } });
          }
          if (req.method == "Log.enable" && opts.failEnable) return reply({ error: { message: "log enable failed" } });
          if (req.method == "Page.navigate") {
            if (opts.gotoMode == "error-text") return reply({ result: { errorText: "net::ERR_FAILED" } });
            if (opts.gotoMode == "ok-preloaded") {
              sock.emit("message", {
                data: JSON.stringify({
                  method: "Page.lifecycleEvent",
                  sessionId: req.sessionId,
                  params: { name: "load", loaderId: "ld-1" },
                }),
              });
              return reply({ result: { loaderId: "ld-1" } });
            }
            if (opts.gotoMode == "ok-async") {
              reply({ result: { loaderId: "ld-2" } });
              queueMicrotask(() =>
                sock.emit("message", {
                  data: JSON.stringify({
                    method: "Page.lifecycleEvent",
                    sessionId: req.sessionId,
                    params: { name: "load", loaderId: "ld-2" },
                  }),
                })
              );
              return;
            }
            return reply({ result: { loaderId: "ld-hang" } });
          }
          if (req.method == "Runtime.evaluate") {
            if (req.params.expression == "throwErr") {
              return reply({
                result: {
                  result: {},
                  exceptionDetails: {
                    text: "Uncaught",
                    exception: {
                      type: "object",
                      subtype: "error",
                      className: "TypeError",
                      description: "TypeError: bad input\n    at fn (a.js:1:1)",
                    },
                    stackTrace: { callFrames: [{ functionName: "fn" }] },
                  },
                },
              });
            }
            return reply({ result: { result: { value: `eval:${req.params.expression}:${req.params.contextId ?? "main"}` } } });
          }
          if (req.method == "Page.captureScreenshot") return reply({ result: { data: "base64img" } });
          return reply({ result: {} });
        });
        sockets.push(ws);
        const r = new Response(null, { status: 101 });
        Object.defineProperty(r, "webSocket", { value: ws });
        return r;
      }
      return new Response("nope", { status: 404 });
    },
  };
  return { binding, fetchCalls, sockets, commands };
}

const CdpBrowserSchema = Schema.Struct({
  gotoMode: Schema.Literals(["ok-async", "ok-preloaded", "error-text", "timeout"]),
  landscape: Schema.Boolean,
  shotFormat: Schema.Literals(["png", "jpeg"]),
  shotInWindow: Schema.Boolean,
  withClip: Schema.Boolean,
  binaryReply: Schema.Boolean,
  poolMode: Schema.Literals(["idle-connect", "busy-launch", "dead-reconnect"]),
  bindingSource: Schema.Literals(["browser", "chrome", "dev", "dev-no-secret", "none"]),
});
type CdpBrowserCase = typeof CdpBrowserSchema.Type;

interface CdpBrowserObs {
  cdpErrorsAndConnectOk: boolean;
  cdpPageLifecycleOk: boolean;
  cdpFramesAndConsoleOk: boolean;
  cdpViewportShotGotoOk: boolean;
  browserBindingExact: boolean;
  browsersPoolAndContextOk: boolean;
}

async function runCdpAndBrowser(c: CdpBrowserCase): Promise<CdpBrowserObs> {
  // ---- 1. CDP error paths (non-200 sessions, missing webSocket on connect, attach/enable failure) ----
  let sessionsErrOk = false;
  try {
    await sessions({ fetch: async () => new Response("down", { status: 502 }) });
  } catch (e) {
    sessionsErrOk = e instanceof Error && e.message.includes("Unable to fetch sessions: code: 502");
  }
  let connectErrOk = false;
  try {
    await connect({ fetch: async () => new Response("no ws", { status: 400 }) }, "s-bad");
  } catch (e) {
    connectErrOk = e instanceof Error && e.message.includes("Unable to connect to session s-bad: code: 400");
  }
  const failAttachMock = makeFakeCdpBinding({ failAttach: true });
  const bAttach = await launch(failAttachMock.binding, 60_000);
  let attachCleanupOk = false;
  try {
    await bAttach.newPage();
  } catch {
    attachCleanupOk = failAttachMock.commands.some((cmd) => cmd.method == "Target.closeTarget");
  }
  const failEnableMock = makeFakeCdpBinding({ failEnable: true });
  const bEnable = await launch(failEnableMock.binding, 60_000);
  let enableCleanupOk = false;
  try {
    await bEnable.newPage();
  } catch {
    enableCleanupOk = failEnableMock.commands.some((cmd) => cmd.method == "Target.closeTarget");
  }
  const cdpErrorsAndConnectOk = sessionsErrOk && connectErrOk && attachCleanupOk && enableCleanupOk;

  // ---- 2. CDP Browser + Page full lifecycle ----
  const mock = makeFakeCdpBinding({ gotoMode: c.gotoMode, binaryReply: c.binaryReply });
  const browser = await launch(mock.binding, 600_000);
  const sock = mock.sockets[0]!;
  const ctxId = await browser.newContext();
  const page = await browser.newPage(ctxId);

  // onFrames: iframe calls both each & f, worker calls only each, both call Runtime.runIfWaitingForDebugger
  const eachSeen: string[] = [];
  const iframeSeen: string[] = [];
  await page.onFrames(
    async (_frame, url) => {
      iframeSeen.push(url);
    },
    async (child) => {
      eachSeen.push(await child.evaluate<string>("1+1"));
    }
  );
  sock.emit("message", {
    data: JSON.stringify({
      method: "Target.attachedToTarget",
      sessionId: "ps-1",
      params: { sessionId: "child-if", targetInfo: { targetId: "t-if", type: "iframe", url: "https://frame.example.com/" } },
    }),
  });
  sock.emit("message", {
    data: JSON.stringify({
      method: "Target.attachedToTarget",
      sessionId: "ps-1",
      params: { sessionId: "child-wk", targetInfo: { targetId: "t-wk", type: "worker", url: "https://frame.example.com/sw.js" } },
    }),
  });
  // Flush microtasks for attachedToTarget async handlers (each -> f -> runIfWaitingForDebugger)
  for (let i = 0; i < 20; i++) await Promise.resolve();

  // onErrors: exceptionThrown (no exception, primitive, Error w/ stack), consoleAPICalled, Log.entryAdded
  const errs: string[] = [];
  const consoles: { level: string; text: string }[] = [];
  page.onErrors(
    (m) => errs.push(m),
    (level, text) => consoles.push({ level, text })
  );
  const emitPage = (method: string, params: Record<string, unknown>) =>
    sock.emit("message", { data: JSON.stringify({ method, sessionId: "ps-1", params }) });
  emitPage("Runtime.exceptionThrown", { exceptionDetails: { text: "plain err" } });
  emitPage("Runtime.exceptionThrown", { exceptionDetails: { text: "prim", exception: { type: "string", value: "oops" } } });
  emitPage("Runtime.exceptionThrown", {
    exceptionDetails: {
      text: "Uncaught",
      exception: {
        type: "object",
        subtype: "error",
        className: "RangeError",
        description: "RangeError: out of bounds\n    at f (x.js:1:1)",
      },
      stackTrace: { callFrames: [{ functionName: "f" }] },
    },
  });
  emitPage("Runtime.consoleAPICalled", {
    type: "warn",
    args: [
      { type: "string", value: "hi" },
      { type: "object", objectId: "obj-1", description: "Map(1)" },
      { type: "number", unserializableValue: "NaN" },
    ],
  });
  emitPage("Log.entryAdded", { entry: { level: "error", source: "network", text: "Failed to load", url: "https://a.example/x" } });
  emitPage("Log.entryAdded", { entry: { level: "info", source: "other", text: "note" } });

  const cdpFramesAndConsoleOk =
    eachSeen.length === 2 &&
    iframeSeen.length === 1 &&
    iframeSeen[0] === "https://frame.example.com/" &&
    mock.commands.filter((cmd) => cmd.method == "Runtime.runIfWaitingForDebugger").length === 2 &&
    errs.join("|") === "plain err|oops|out of bounds" &&
    consoles.length === 3 &&
    consoles[0]!.level === "warn" &&
    consoles[0]!.text === "hi Map(1) NaN" &&
    consoles[1]!.text === "Failed to load (https://a.example/x)" &&
    consoles[2]!.text === "note";

  // Viewport, colorScheme, evaluate (ok + throws), screenshot, goto
  const [vw, vh] = c.landscape ? [1200, 800] : [600, 900];
  await page.setViewport(vw, vh);
  await page.colorScheme("dark");
  const evalOk = (await page.evaluate<string>("hello", 7)) === "eval:hello:7";
  let evalThrowOk = false;
  try {
    await page.evaluate("throwErr");
  } catch (e) {
    evalThrowOk = e instanceof Error && e.message === "bad input";
  }
  const clip = c.withClip ? { x: 10.2, y: 20.4, width: 100.3, height: 50.3 } : undefined;
  const shot = await page.screenshot(clip, { format: c.shotFormat, inWindow: c.shotInWindow });
  const shotCmd = mock.commands.filter((cmd) => cmd.method == "Page.captureScreenshot").at(-1);
  const vpCmd = mock.commands.filter((cmd) => cmd.method == "Emulation.setDeviceMetricsOverride").at(-1);
  const vpOk =
    (vpCmd?.params.screenOrientation as { type?: string; angle?: number })?.type ===
      (c.landscape ? "landscapePrimary" : "portraitPrimary") &&
    (vpCmd?.params.screenOrientation as { angle?: number })?.angle === (c.landscape ? 90 : 0);
  const shotOk =
    shot === "base64img" &&
    shotCmd?.params.format === c.shotFormat &&
    (c.shotFormat == "jpeg" ? shotCmd?.params.quality === 85 : shotCmd?.params.quality === undefined) &&
    shotCmd?.params.captureBeyondViewport === (c.withClip ? !c.shotInWindow : false);

  let gotoOk = false;
  const origSetTimeout = globalThis.setTimeout;
  if (c.gotoMode == "timeout") {
    globalThis.setTimeout = ((fn: () => void) => {
      queueMicrotask(fn);
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
  }
  try {
    if (c.gotoMode == "ok-async" || c.gotoMode == "ok-preloaded") {
      await page.goto("https://erga.example.com/p", 5000);
      gotoOk = true;
    } else {
      try {
        await page.goto("https://erga.example.com/p", 123);
      } catch (e) {
        const msg = e instanceof Error ? e.message : "";
        gotoOk =
          c.gotoMode == "error-text"
            ? msg === "net::ERR_FAILED at https://erga.example.com/p"
            : msg === "Navigation timeout of 123 ms exceeded";
      }
    }
  } finally {
    globalThis.setTimeout = origSetTimeout;
  }
  const cdpViewportShotGotoOk = evalOk && evalThrowOk && vpOk && shotOk && gotoOk;

  // close & disconnect reject subsequent sends
  await page.close();
  const pendingSend = browser.send("Browser.getVersion");
  browser.disconnect();
  let disconnectRejectOk = false;
  try {
    await pendingSend;
  } catch (e) {
    disconnectRejectOk = e instanceof Error && e.message === "The browser's connection closed.";
  }
  let postCloseRejectOk = false;
  try {
    await browser.send("Browser.getVersion");
  } catch (e) {
    postCloseRejectOk = e instanceof Error && e.message === "The browser's connection closed.";
  }
  const cdpPageLifecycleOk = sock.accepted && sock.closed && !browser.connected && disconnectRejectOk && postCloseRejectOk;

  // ---- 3. browserBinding (worker/browser.ts) ----
  const origFetch = globalThis.fetch;
  const chromeFetches: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, _init?: RequestInit) => {
    const url = typeof input == "string" ? input : input instanceof URL ? input.href : input.url;
    chromeFetches.push(url);
    if (url.endsWith("/json/version")) return Response.json({ webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/abc" });
    if (url.includes("/__erga/browser")) return Response.json({ ws: "ws://127.0.0.1:9223/devtools/browser/dev1" });
    return new Response(null, { status: 101 });
  }) as unknown as typeof fetch;
  let browserBindingExact = false;
  try {
    const fakeDirect: BrowserBinding = { fetch: async () => new Response("direct") };
    if (c.bindingSource == "browser") {
      browserBindingExact = browserBinding({ BROWSER: fakeDirect, ERGA_CHROME: "http://127.0.0.1:9222" }) === fakeDirect;
    } else if (c.bindingSource == "none") {
      browserBindingExact = browserBinding({}) === null;
    } else if (c.bindingSource == "dev-no-secret") {
      browserBindingExact = browserBinding({ ERGA_DEV_ORIGIN: "http://127.0.0.1:4321" }) === null;
    } else {
      const b =
        c.bindingSource == "chrome"
          ? browserBinding({ ERGA_CHROME: "http://127.0.0.1:9222" })
          : browserBinding({ ERGA_DEV_ORIGIN: "http://127.0.0.1:4321", ERGA_LINK_SECRET: "sec" });
      if (b) {
        const sRes = await b.fetch("https://fake.host/v1/sessions");
        const cRes = await b.fetch("https://fake.host/v1/devtools/browser", { method: "POST" });
        const wsRes = await b.fetch("https://fake.host/v1/devtools/browser/local");
        const nfRes = await b.fetch("https://fake.host/v1/other");
        browserBindingExact =
          ((await sRes.json()) as { sessions: unknown[] }).sessions.length === 0 &&
          ((await cRes.json()) as { sessionId: string }).sessionId === "local" &&
          wsRes.status === 101 &&
          nfRes.status === 404 &&
          chromeFetches.some((u) =>
            c.bindingSource == "chrome"
              ? u == "http://127.0.0.1:9222/devtools/browser/abc"
              : u == "http://127.0.0.1:9223/devtools/browser/dev1"
          );
      }
    }
  } finally {
    globalThis.fetch = origFetch;
  }

  // ---- 4. browsers(binding) pool + hold timer + context caching & failure eviction ----
  const poolMock = makeFakeCdpBinding({
    idleSessions: c.poolMode == "idle-connect" ? [{ sessionId: "idle-1" }] : [{ sessionId: "busy-1", connectionId: "conn-other" }],
    failNewContextOnce: true,
  });
  let holdTimerFn: (() => void) | null = null;
  let holdTimerMs = 0;
  let clearedTimers = 0;
  const origST = globalThis.setTimeout;
  const origCT = globalThis.clearTimeout;
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    holdTimerFn = fn;
    holdTimerMs = ms ?? 0;
    return 77 as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  globalThis.clearTimeout = (() => {
    clearedTimers++;
  }) as unknown as typeof clearTimeout;

  let browsersPoolAndContextOk = false;
  try {
    const pool = browsers(poolMock.binding);
    const first = await pool.use();
    const expectedFirstHow = c.poolMode == "idle-connect" ? "connected" : "launched";
    // Reusing while in use returns "reused"
    const second = await pool.use();
    const reusedWhileActive = second.how === "reused" && second.browser === first.browser;

    // context() evicts failed newContext promise so retry succeeds, then caches per person
    let firstCtxFailed = false;
    try {
      await pool.context(first.browser, "alice");
    } catch {
      firstCtxFailed = true;
    }
    const aliceCtx1 = await pool.context(first.browser, "alice");
    const aliceCtx2 = await pool.context(first.browser, "alice");
    const bobCtx = await pool.context(first.browser, "bob");
    const ctxCacheOk = firstCtxFailed && aliceCtx1 === aliceCtx2 && aliceCtx1 !== bobCtx;

    // done() twice -> enters held & arms 30000 ms timer
    pool.done();
    pool.done();
    const armedOk = holdTimerMs === 30_000 && holdTimerFn != null;

    if (c.poolMode == "dead-reconnect") {
      first.browser.connected = false;
      const third = await pool.use();
      const reconnectedOk = third.browser !== first.browser && clearedTimers >= 1;
      pool.done();
      (holdTimerFn as (() => void) | null)?.();
      browsersPoolAndContextOk =
        first.how === expectedFirstHow && reusedWhileActive && ctxCacheOk && armedOk && reconnectedOk && !third.browser.connected;
    } else {
      // Firing hold timer disconnects the held browser
      (holdTimerFn as (() => void) | null)?.();
      browsersPoolAndContextOk = first.how === expectedFirstHow && reusedWhileActive && ctxCacheOk && armedOk && !first.browser.connected;
    }
  } finally {
    globalThis.setTimeout = origST;
    globalThis.clearTimeout = origCT;
  }

  return {
    cdpErrorsAndConnectOk,
    cdpPageLifecycleOk,
    cdpFramesAndConsoleOk,
    cdpViewportShotGotoOk,
    browserBindingExact,
    browsersPoolAndContextOk,
  };
}

const cdpFixed: readonly { name: string; enters: string[]; history: CdpBrowserCase }[] = [
  {
    name: "cdp-async-landscape-png-idle-browser",
    enters: ["render:cdp", "render:browser"],
    history: {
      gotoMode: "ok-async",
      landscape: true,
      shotFormat: "png",
      shotInWindow: true,
      withClip: true,
      binaryReply: false,
      poolMode: "idle-connect",
      bindingSource: "browser",
    },
  },
  {
    name: "cdp-preloaded-portrait-jpeg-chrome",
    enters: ["render:cdp", "render:browser"],
    history: {
      gotoMode: "ok-preloaded",
      landscape: false,
      shotFormat: "jpeg",
      shotInWindow: false,
      withClip: true,
      binaryReply: true,
      poolMode: "busy-launch",
      bindingSource: "chrome",
    },
  },
  {
    name: "cdp-error-text-noclip-dev-reconnect",
    enters: ["render:cdp", "render:browser"],
    history: {
      gotoMode: "error-text",
      landscape: true,
      shotFormat: "png",
      shotInWindow: false,
      withClip: false,
      binaryReply: false,
      poolMode: "dead-reconnect",
      bindingSource: "dev",
    },
  },
  {
    name: "cdp-timeout-dev-no-secret",
    enters: ["render:cdp", "render:browser"],
    history: {
      gotoMode: "timeout",
      landscape: false,
      shotFormat: "jpeg",
      shotInWindow: true,
      withClip: false,
      binaryReply: true,
      poolMode: "idle-connect",
      bindingSource: "dev-no-secret",
    },
  },
  {
    name: "cdp-none-binding",
    enters: ["render:cdp", "render:browser"],
    history: {
      gotoMode: "ok-async",
      landscape: false,
      shotFormat: "png",
      shotInWindow: false,
      withClip: false,
      binaryReply: false,
      poolMode: "busy-launch",
      bindingSource: "none",
    },
  },
];

const CDP_EXPECTED: CdpBrowserObs = {
  cdpErrorsAndConnectOk: true,
  cdpPageLifecycleOk: true,
  cdpFramesAndConsoleOk: true,
  cdpViewportShotGotoOk: true,
  browserBindingExact: true,
  browsersPoolAndContextOk: true,
};

defineOracle({
  id: "worker.render.cdp-and-browser",
  owns: ["worker/cdp.ts", "worker/browser.ts"],
  law: {
    id: "worker-render-cdp-and-browser-invariants",
    statement:
      "CDP sessions/launch/connect report HTTP errors, Browser multiplexes string/ArrayBuffer RPC and cleans up targets on attach/enable errors and disconnect, Page wires onFrames (iframe vs worker + debugger resume), onErrors (exceptionMessage/consoleText/network log URL), viewport orientation, colorScheme, goto (async/preloaded/errorText/timeout), evaluate, and screenshot (png/jpeg/clip/inWindow); browserBinding prioritizes BROWSER > ERGA_CHROME > ERGA_DEV_ORIGIN+ERGA_LINK_SECRET > null; browsers() connects idle sessions or launches, reuses/reconnects, caches contexts with failure eviction, and disconnects after 30 s hold.",
    authority: "worker/cdp.ts, worker/browser.ts",
  },
  arbitrary: Arbitrary.schema(CdpBrowserSchema),
  histories: { fixedSeeds: [5803], runs: 16, fixed: cdpFixed },
  states: ["render:cdp", "render:browser"],
  model: () => CDP_EXPECTED,
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const obs = await runCdpAndBrowser(h);
        if (obs.cdpErrorsAndConnectOk && obs.cdpPageLifecycleOk && obs.cdpFramesAndConsoleOk && obs.cdpViewportShotGotoOk)
          observe("reach", "render:cdp");
        if (obs.browserBindingExact && obs.browsersPoolAndContextOk) observe("reach", "render:browser");
        observe("cdp", obs);
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "cdp")?.value;
    return differs("worker-render-cdp-and-browser-invariants", "cdp", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "dev-origin-without-secret-accepted-caught",
      law: "worker-render-cdp-and-browser-invariants",
      history: "cdp-timeout-dev-no-secret",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint == "cdp" ? { ...o, value: { ...(o.value as CdpBrowserObs), browserBindingExact: false } } : o)),
    },
  ],
});

// ============================================================================
// Oracle 3: In-process WebSocket bridge (worker/render-sockets.ts)
// ============================================================================

const PageSocketsSchema = Schema.Struct({
  top: Schema.Boolean,
  scheme: Schema.Literals(["ws", "wss"]),
  connectOutcome: Schema.Literals(["ok", "non-101", "reject", "over-during-connect"]),
  failCodedClose: Schema.Boolean,
  clearMode: Schema.Literals(["destroyed", "cleared", "close-all"]),
});
type PageSocketsCase = typeof PageSocketsSchema.Type;

interface PageSocketsObs {
  watchSetupOk: boolean;
  nonDefaultAndBadIgnored: boolean;
  connectAndRelayExact: boolean;
  maxCap16Enforced: boolean;
  teardownExact: boolean;
}

async function runPageSockets(c: PageSocketsCase): Promise<PageSocketsObs> {
  const sentCdp: { method: string; params: Record<string, unknown> }[] = [];
  let onEvent: ((method: string, params: Record<string, unknown>) => void) | null = null;
  const fakeTarget = {
    async send(method: string, params: Record<string, unknown> = {}) {
      sentCdp.push({ method, params });
      return {};
    },
    on(fn: (method: string, params: Record<string, unknown>) => void) {
      onEvent = fn;
      return () => {
        onEvent = null;
      };
    },
  } as unknown as Page;

  const asks: SocketAsk[] = [];
  const acceptedSockets: MockCdpSocket[] = [];
  let releaseConnect: (() => void) | null = null;
  let cancelledBody = false;

  const bridge = pageSockets({ app: "https://erga.example.com", scheme: "https:", port: "", domain: ".pages.example.com" }, (ask) => {
    asks.push(ask);
    if (c.connectOutcome == "reject") return Promise.reject(new Error("connect failed"));
    if (c.connectOutcome == "non-101") {
      const r = new Response("denied", { status: 403 });
      Object.defineProperty(r, "body", {
        value: {
          cancel: async () => {
            cancelledBody = true;
          },
        },
      });
      return Promise.resolve(r);
    }
    const make101 = () => {
      const ws = makeMockWs(undefined, c.failCodedClose);
      acceptedSockets.push(ws);
      const r = new Response(null, { status: 101 });
      Object.defineProperty(r, "webSocket", { value: ws });
      return r;
    };
    if (c.connectOutcome == "over-during-connect") {
      return new Promise<Response>((resolve) => {
        releaseConnect = () => resolve(make101());
      });
    }
    return Promise.resolve(make101());
  });

  await bridge.watch(fakeTarget, c.top);
  const watchSetupOk =
    sentCdp.some((x) => x.method == "Page.enable") &&
    sentCdp.some((x) => x.method == "Runtime.enable") &&
    sentCdp.some((x) => x.method == "Runtime.addBinding" && x.params.name == "__ergaSocket") &&
    sentCdp.some((x) => x.method == "Page.addScriptToEvaluateOnNewDocument");

  const emit = (method: string, params: Record<string, unknown>) => onEvent?.(method, params);
  const callBinding = (ctxId: number, payload: unknown, name = "__ergaSocket") =>
    emit("Runtime.bindingCalled", { name, executionContextId: ctxId, payload: JSON.stringify(payload) });

  // Register default context 10, default context 20, and non-default isolated world 99
  emit("Runtime.executionContextCreated", {
    context: { id: 10, origin: "https://erga.example.com", auxData: { isDefault: true, frameId: "f-main" } },
  });
  emit("Runtime.executionContextCreated", {
    context: { id: 20, origin: "https://sub.pages.example.com", auxData: { isDefault: true, frameId: "f-sub" } },
  });
  emit("Runtime.executionContextCreated", {
    context: { id: 99, origin: "https://evil.example", auxData: { isDefault: false, frameId: "f-iso" } },
  });

  // Non-default context, wrong binding name, non-safe-integer id, unknown op -> all ignored!
  callBinding(99, { op: "open", id: 1, url: `${c.scheme}://erga.example.com/ws` });
  callBinding(10, { op: "open", id: 1, url: `${c.scheme}://erga.example.com/ws` }, "otherBinding");
  callBinding(10, { op: "open", id: "1", url: `${c.scheme}://erga.example.com/ws` });
  callBinding(10, { op: "bogus", id: 1 });
  for (let i = 0; i < 4; i++) await Promise.resolve();
  const nonDefaultAndBadIgnored = asks.length === 0;

  // Main connect/relay test
  const evalCalls = () => sentCdp.filter((x) => x.method == "Runtime.evaluate").map((x) => String(x.params.expression));
  callBinding(10, { op: "open", id: 1, url: `${c.scheme}://erga.example.com/room` });
  for (let i = 0; i < 6; i++) await Promise.resolve();

  let connectAndRelayExact = false;
  let maxCap16Enforced = true;
  let teardownExact = false;

  if (c.connectOutcome == "non-101" || c.connectOutcome == "reject") {
    connectAndRelayExact =
      asks.length === 1 &&
      asks[0]!.url.href === `${c.scheme == "wss" ? "https" : "http"}://erga.example.com/room` &&
      asks[0]!.frame === "f-main" &&
      asks[0]!.origin === "https://erga.example.com" &&
      asks[0]!.top === c.top &&
      evalCalls().some((e) => e === '__ergaSocketIn(1,"close",1006,"")') &&
      (c.connectOutcome == "non-101" ? cancelledBody : true);
    bridge.close();
    teardownExact = true;
  } else if (c.connectOutcome == "over-during-connect") {
    bridge.close();
    (releaseConnect as (() => void) | null)?.();
    for (let i = 0; i < 6; i++) await Promise.resolve();
    const ws = acceptedSockets[0];
    connectAndRelayExact = !!ws && ws.accepted && ws.closed;
    teardownExact = true;
  } else {
    const ws1 = acceptedSockets[0]!;
    // Duplicate open on same (ctx, id) ignored
    callBinding(10, { op: "open", id: 1, url: `${c.scheme}://erga.example.com/room` });
    // Send text and binary bytes to server socket
    callBinding(10, { op: "send", id: 1, text: "hello" });
    callBinding(10, { op: "send", id: 1, bytes: base64(new Uint8Array([65, 66])) });
    // Server sends text and binary ArrayBuffer back to page
    ws1.emit("message", { data: "reply-text" });
    ws1.emit("message", { data: new Uint8Array([67, 68]).buffer });
    for (let i = 0; i < 6; i++) await Promise.resolve();

    const exprs = evalCalls();
    const relayOk =
      ws1.accepted &&
      ws1.binaryType === "arraybuffer" &&
      ws1.sent.length === 2 &&
      ws1.sent[0] === "hello" &&
      ws1.sent[1] === "AB" &&
      exprs.includes('__ergaSocketIn(1,"open")') &&
      exprs.includes('__ergaSocketIn(1,"message","reply-text",false)') &&
      exprs.includes(`__ergaSocketIn(1,"message","${base64(new Uint8Array([67, 68]))}",true)`);

    // Explicit close op from page (tests failCodedClose fallback too!)
    callBinding(10, { op: "close", id: 1, code: 1000, reason: "done" });
    for (let i = 0; i < 6; i++) await Promise.resolve();
    connectAndRelayExact = relayOk && ws1.closed && evalCalls().some((e) => e.startsWith('__ergaSocketIn(1,"close",'));

    // Open 16 sockets across contexts 10 and 20 -> 17th must be refused with close(1006, "") without calling connect
    const asksBeforeCap = asks.length;
    for (let i = 1; i <= 16; i++) {
      callBinding(i <= 8 ? 10 : 20, { op: "open", id: 100 + i, url: `${c.scheme}://erga.example.com/s/${i}` });
    }
    for (let i = 0; i < 8; i++) await Promise.resolve();
    const asksAt16 = asks.length;
    callBinding(10, { op: "open", id: 999, url: `${c.scheme}://erga.example.com/overflow` });
    for (let i = 0; i < 4; i++) await Promise.resolve();
    maxCap16Enforced =
      asksAt16 === asksBeforeCap + 16 && asks.length === asksAt16 && evalCalls().includes('__ergaSocketIn(999,"close",1006,"")');

    // Teardown by destroyed / cleared / close-all
    const ctx10Sockets = acceptedSockets.slice(1, 9);
    const ctx20Sockets = acceptedSockets.slice(9, 17);
    if (c.clearMode == "destroyed") {
      emit("Runtime.executionContextDestroyed", { executionContextId: 10 });
      const only10Closed = ctx10Sockets.every((s) => s.closed) && ctx20Sockets.every((s) => !s.closed);
      bridge.close();
      teardownExact = only10Closed && ctx20Sockets.every((s) => s.closed);
    } else if (c.clearMode == "cleared") {
      emit("Runtime.executionContextsCleared", {});
      teardownExact = ctx10Sockets.every((s) => s.closed) && ctx20Sockets.every((s) => s.closed);
    } else {
      bridge.close();
      teardownExact = ctx10Sockets.every((s) => s.closed) && ctx20Sockets.every((s) => s.closed);
    }
  }

  return {
    watchSetupOk,
    nonDefaultAndBadIgnored,
    connectAndRelayExact,
    maxCap16Enforced,
    teardownExact,
  };
}

const pageSocketsFixed: readonly { name: string; enters: string[]; history: PageSocketsCase }[] = [
  {
    name: "ps-ok-destroyed-coded-close",
    enters: ["render:sockets-watch", "render:sockets-relay"],
    history: { top: true, scheme: "wss", connectOutcome: "ok", failCodedClose: false, clearMode: "destroyed" },
  },
  {
    name: "ps-ok-cleared-fallback-close",
    enters: ["render:sockets-watch", "render:sockets-relay"],
    history: { top: false, scheme: "ws", connectOutcome: "ok", failCodedClose: true, clearMode: "cleared" },
  },
  {
    name: "ps-non-101-body-cancel",
    enters: ["render:sockets-watch", "render:sockets-relay"],
    history: { top: true, scheme: "wss", connectOutcome: "non-101", failCodedClose: false, clearMode: "close-all" },
  },
  {
    name: "ps-reject-connect",
    enters: ["render:sockets-watch", "render:sockets-relay"],
    history: { top: false, scheme: "ws", connectOutcome: "reject", failCodedClose: false, clearMode: "close-all" },
  },
  {
    name: "ps-over-during-connect",
    enters: ["render:sockets-watch", "render:sockets-relay"],
    history: { top: true, scheme: "wss", connectOutcome: "over-during-connect", failCodedClose: true, clearMode: "close-all" },
  },
];

const PAGE_SOCKETS_EXPECTED: PageSocketsObs = {
  watchSetupOk: true,
  nonDefaultAndBadIgnored: true,
  connectAndRelayExact: true,
  maxCap16Enforced: true,
  teardownExact: true,
};

defineOracle({
  id: "worker.render.page-sockets",
  owns: ["worker/render-sockets.ts"],
  law: {
    id: "worker-render-page-sockets-invariants",
    statement:
      "pageSockets enables Page/Runtime, registers __ergaSocket binding and page-in-process script, accepts only default execution contexts with safe-integer ids, translates ws/wss to http/https carrying context frame/origin/top, enforces the 16-socket cap, cancels non-101 bodies and emits close(1006), relays text and base64 binary bidirectionally, closes sockets accepted after render end, and tears down per-context or globally on context destroy/clear/close.",
    authority: "worker/render-sockets.ts",
  },
  arbitrary: Arbitrary.schema(PageSocketsSchema),
  histories: { fixedSeeds: [5804], runs: 16, fixed: pageSocketsFixed },
  states: ["render:sockets-watch", "render:sockets-relay"],
  model: () => PAGE_SOCKETS_EXPECTED,
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const obs = await runPageSockets(h);
        if (obs.watchSetupOk && obs.nonDefaultAndBadIgnored) observe("reach", "render:sockets-watch");
        if (obs.connectAndRelayExact && obs.maxCap16Enforced && obs.teardownExact) observe("reach", "render:sockets-relay");
        observe("ps", obs);
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "ps")?.value;
    return differs("worker-render-page-sockets-invariants", "ps", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "page-sockets-exceeds-16-cap-caught",
      law: "worker-render-page-sockets-invariants",
      history: "ps-ok-destroyed-coded-close",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint == "ps" ? { ...o, value: { ...(o.value as PageSocketsObs), maxCap16Enforced: false } } : o)),
    },
  ],
});
