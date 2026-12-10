// Sibling oracle for `worker/render.ts` (imported by worker-render.oracle.test.ts):
//   `worker.render.orchestrator`: validates viewport clamping, frame/time/preview-editor limits,
//   in-process Fetch interception (app-origin document-scoped identity, strayed-window downgrade,
//   pages-origin doc-file parent-fetch rewrite + badRel 403 + x-erga-redirect + x-erga-frame-csp +
//   headIn/pageAgain live HTML swap + set-cookie/ASK stripping, SSRF private-address blocking,
//   missing postData refusal, and 8 MiB MAX_ANSWER cancellation), Storage.setCookies SIGNED_OUT on dev,
//   evaluate (single/multi-frame, shell CSP bypass, step ok/note/error), screenshot (grow/clip/jpeg/parts),
//   editor wait & viewer fallback, missing frame, goto timeout, and render telemetry log.

import { Arbitrary, Schema } from "effect";
import { ASK } from "../../../gate/core.ts";
import { base64 } from "../../../shared/bytes.ts";
import { PICTURE } from "../../../shared/picture.ts";
import { server } from "../../../tests/helpers/app.ts";
import type { BrowserBinding } from "../../../worker/cdp.ts";
import { rendering } from "../../../worker/render.ts";
import { defineOracle, differs, pass } from "../index.ts";

interface FakeRenderSock {
  accepted: boolean;
  closed: boolean;
  addEventListener: (type: string, fn: (e: { data?: unknown }) => void) => void;
  send: (msg: string) => void;
  close: () => void;
  accept: () => void;
  emit: (type: string, e?: { data?: unknown }) => void;
}

function makeFakeRenderBinding(opts: {
  framePresent: boolean;
  editing: boolean;
  failGoto?: boolean;
  failLaunch?: boolean;
  largePng?: boolean;
  tallNeed?: number;
  clipBox?: { x: number; y: number; width: number; height: number } | null;
  stepAnswer?: { index: number; total: number } | { note: string } | string;
  evalFail?: boolean;
  holdError?: boolean;
  separateProcessFrame?: boolean;
  pausedProbes?: {
    requestId: string;
    frameId: string;
    resourceType: string;
    url: string;
    method: string;
    headers?: Record<string, string>;
    hasPostData?: boolean;
    postData?: string;
    postDataEntries?: { bytes?: string }[];
    strayBefore?: boolean;
  }[];
}) {
  const cdpCalls: { method: string; params: Record<string, unknown>; sessionId?: string }[] = [];
  const fulfilled: { requestId: string; responseCode: number; headers: Record<string, string>; body: string }[] = [];
  const failedReqs: { requestId: string; errorReason: string }[] = [];
  const continuedReqs: string[] = [];
  let pendingProbes = (opts.pausedProbes?.length ?? 0) + (opts.separateProcessFrame ? 1 : 0);
  let fireLoad: (() => void) | null = null;
  const probeDone = () => {
    pendingProbes--;
    if (pendingProbes === 0 && fireLoad) {
      const f = fireLoad;
      fireLoad = null;
      queueMicrotask(f);
    }
  };

  const binding: BrowserBinding = {
    async fetch(input, init) {
      const u = new URL(input);
      if (u.pathname == "/v1/sessions") return Response.json({ sessions: [] });
      if (u.pathname == "/v1/devtools/browser" && init?.method == "POST") {
        if (opts.failLaunch) return new Response("browser unavailable", { status: 503 });
        return Response.json({ sessionId: "rs-1" });
      }
      if (u.pathname.startsWith("/v1/devtools/browser/")) {
        const listeners = new Map<string, ((e: { data?: unknown }) => void)[]>();
        const sock: FakeRenderSock = {
          accepted: false,
          closed: false,
          addEventListener(t, fn) {
            let arr = listeners.get(t);
            if (!arr) listeners.set(t, (arr = []));
            arr.push(fn);
          },
          emit(t, e = {}) {
            for (const fn of [...(listeners.get(t) ?? [])]) fn(e);
          },
          accept() {
            sock.accepted = true;
          },
          close() {
            sock.closed = true;
            sock.emit("close");
          },
          send(raw: string) {
            const req = JSON.parse(raw) as { id: number; method: string; params: Record<string, unknown>; sessionId?: string };
            cdpCalls.push({ method: req.method, params: req.params, sessionId: req.sessionId });
            const reply = (result: unknown = {}) =>
              queueMicrotask(() => sock.emit("message", { data: JSON.stringify({ id: req.id, result }) }));

            if (req.method == "Target.createBrowserContext") return reply({ browserContextId: "rctx-1" });
            if (req.method == "Target.createTarget") return reply({ targetId: "rtgt-1" });
            if (req.method == "Target.attachToTarget") return reply({ sessionId: "rps-1" });
            if (req.method == "Page.getFrameTree") {
              return reply({
                frameTree: {
                  frame: { id: "f-main", securityOrigin: "http://localhost" },
                  childFrames: opts.framePresent ? [{ frame: { id: "f-child" } }] : [],
                },
              });
            }
            if (req.method == "Fetch.fulfillRequest") {
              const hdrs: Record<string, string> = {};
              for (const h of (req.params.responseHeaders as { name: string; value: string }[]) ?? []) {
                hdrs[h.name.toLowerCase()] = h.value;
              }
              fulfilled.push({
                requestId: String(req.params.requestId),
                responseCode: Number(req.params.responseCode),
                headers: hdrs,
                body: Buffer.from(String(req.params.body ?? ""), "base64").toString("utf8"),
              });
              probeDone();
              return reply({});
            }
            if (req.method == "Fetch.failRequest") {
              failedReqs.push({
                requestId: String(req.params.requestId),
                errorReason: String(req.params.errorReason),
              });
              probeDone();
              return reply({});
            }
            if (req.method == "Fetch.continueRequest") {
              continuedReqs.push(String(req.params.requestId));
              probeDone();
              return reply({});
            }
            if (req.method == "Runtime.runIfWaitingForDebugger" && opts.separateProcessFrame) {
              probeDone();
              return reply({});
            }
            if (req.method == "Page.navigate") {
              if (opts.failGoto) return reply({ errorText: "net::ERR_TIMED_OUT" });
              // Emit frame context (and optionally separate-process iframe target) + fetch probes before load completes
              if (opts.separateProcessFrame) {
                sock.emit("message", {
                  data: JSON.stringify({
                    method: "Target.attachedToTarget",
                    sessionId: "rps-1",
                    params: {
                      sessionId: "rchild-1",
                      targetInfo: { targetId: "t-child", type: "iframe", url: "http://docid123-alice.localhost/alice/demo/" },
                    },
                  }),
                });
              } else {
                sock.emit("message", {
                  data: JSON.stringify({
                    method: "Runtime.executionContextCreated",
                    sessionId: "rps-1",
                    params: {
                      context: {
                        id: 42,
                        origin: "http://docid123-alice.localhost",
                        auxData: { isDefault: true, frameId: "f-child" },
                      },
                    },
                  }),
                });
              }
              // Emit non-stray probes first, then defer strayBefore probes so earlier windowOrigin() calls settle first
              const emitPaused = (p: NonNullable<typeof opts.pausedProbes>[number]) => {
                if (p.strayBefore) {
                  sock.emit("message", {
                    data: JSON.stringify({
                      method: "Page.frameNavigated",
                      sessionId: "rps-1",
                      params: { frame: { id: "f-main", securityOrigin: "https://evil.example" } },
                    }),
                  });
                }
                sock.emit("message", {
                  data: JSON.stringify({
                    method: "Fetch.requestPaused",
                    sessionId: "rps-1",
                    params: {
                      requestId: p.requestId,
                      frameId: p.frameId,
                      resourceType: p.resourceType,
                      request: {
                        url: p.url,
                        method: p.method,
                        headers: p.headers ?? {},
                        ...(p.hasPostData != null ? { hasPostData: p.hasPostData } : {}),
                        ...(p.postData != null ? { postData: p.postData } : {}),
                        ...(p.postDataEntries != null ? { postDataEntries: p.postDataEntries } : {}),
                      },
                    },
                  }),
                });
              };
              const normalProbes = (opts.pausedProbes ?? []).filter((p) => !p.strayBefore);
              const strayProbes = (opts.pausedProbes ?? []).filter((p) => p.strayBefore);
              for (const p of normalProbes) emitPaused(p);
              if (strayProbes.length) {
                queueMicrotask(() => {
                  for (const p of strayProbes) emitPaused(p);
                });
              }
              reply({ loaderId: "ld-render" });
              const emitLoad = () =>
                sock.emit("message", {
                  data: JSON.stringify({
                    method: "Page.lifecycleEvent",
                    sessionId: "rps-1",
                    params: { name: "load", loaderId: "ld-render" },
                  }),
                });
              if (pendingProbes > 0) fireLoad = emitLoad;
              else queueMicrotask(emitLoad);
              return;
            }
            if (req.method == "Runtime.evaluate") {
              const expr = String(req.params.expression ?? "");
              if (expr.includes(".erga-crumbs")) {
                return reply({
                  result: { value: { editing: opts.editing, bars: true, frame: opts.framePresent } },
                });
              }
              if (expr.includes("data-erga-editing")) return reply({ result: { value: true } });
              if (expr.includes("getBoundingClientRect")) return reply({ result: { value: { x: 10, y: 40, height: 760 } } });
              if (expr.includes("requestAnimationFrame")) return reply({ result: { value: undefined } });
              if (!expr.includes("globalThis.__ergaRender")) return reply({ result: { value: undefined } });
              if (expr.includes('r["settle"]')) return reply({ result: { value: { value: ["font-a"] } } });
              if (expr.includes('r["step"]')) return reply({ result: { value: { value: opts.stepAnswer ?? { index: 1, total: 3 } } } });
              if (expr.includes('r["need"]')) return reply({ result: { value: { value: opts.tallNeed ?? 0 } } });
              if (expr.includes('r["hold"]')) {
                if (opts.holdError) return reply({ result: { value: { value: { at: 0, error: "selector not found" } } } });
                return reply({
                  result: {
                    value: {
                      value: {
                        at: 100,
                        ...(opts.clipBox ? { clip: opts.clipBox } : {}),
                        note: "held-note",
                      },
                    },
                  },
                });
              }
              if (expr.includes('r["release"]')) return reply({ result: { value: { value: undefined } } });
              if (expr.includes('r["fonts"]'))
                return reply({ result: { value: { value: [{ family: "Inter", elements: 3, tags: ["h1"] }] } } });
              if (expr.includes('r["evaluate"]')) {
                if (opts.evalFail) return reply({ result: { value: { value: { at: 50, error: "ReferenceError: x" } } } });
                return reply({ result: { value: { value: { at: 50, value: "42", note: "eval-note" } } } });
              }
              return reply({ result: { value: { value: null } } });
            }
            if (req.method == "Page.captureScreenshot") {
              const fmt = String(req.params.format ?? "png");
              const data = opts.largePng && fmt == "png" ? "A".repeat(PICTURE.data + 10) : `shot-${fmt}`;
              return reply({ data });
            }
            return reply({});
          },
        };
        const r = new Response(null, { status: 101 });
        Object.defineProperty(r, "webSocket", { value: sock });
        return r;
      }
      return new Response("nope", { status: 404 });
    },
  };
  return { binding, cdpCalls, fulfilled, failedReqs, continuedReqs };
}

const RenderOrchSchema = Schema.Struct({
  scenario: Schema.Literals([
    "shots-full-and-probes",
    "evaluate-shell-and-frames",
    "shots-large-jpeg-and-parts",
    "editor-and-viewer-fallback",
    "validation-and-errors",
  ]),
  separateProcess: Schema.Boolean,
});
type RenderOrchCase = typeof RenderOrchSchema.Type;

interface RenderOrchObs {
  failed: string[];
  telemetryLogged: boolean;
}

async function runRenderOrchestrator(c: RenderOrchCase): Promise<RenderOrchObs> {
  const srv = server();
  const p = srv.platform;
  const now = 1_700_000_000_000;
  srv.sql.db.query("INSERT INTO users (login, name, role, created) VALUES ('alice', 'Alice', 'admin', ?1)").run(now);
  srv.sql.db.query("INSERT INTO documents (id, owner, slug, title, created) VALUES ('docid123', 'alice', 'demo', 'Demo', ?1)").run(now);

  const logs: string[] = [];
  const origLog = console.log;
  console.log = (...a: unknown[]) => logs.push(a.map(String).join(" "));
  const ergaSeen: { url: string; method: string; caller: unknown; parentFetch: string | null; pageHdr: string | null }[] = [];

  const fakeErga = async (req: Request): Promise<Response> => {
    const u = new URL(req.url);
    const sess = await p.sessionOf(req);
    ergaSeen.push({
      url: req.url,
      method: req.method,
      caller: sess,
      parentFetch: req.headers.get("x-erga-parent-fetch"),
      pageHdr: req.headers.get("x-erga-page"),
    });
    if (u.pathname.endsWith("/redir.html")) {
      return new Response("", { status: 200, headers: { "x-erga-redirect": "target.html" } });
    }
    if (u.pathname.endsWith("/huge.bin")) {
      const big = new Uint8Array(8 * 1024 * 1024 + 64);
      return new Response(big, { status: 200 });
    }
    if (u.pathname.endsWith("/index.html")) {
      const html =
        '<!doctype html><html><head><script data-erga>{"prefix":"/alice/demo/","src":"old"}</script></head><body>old</body></html>';
      return new Response(html, {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          etag: '"v1"',
          "set-cookie": "secret=1",
          [ASK]: "1",
          "x-erga-frame-csp": "default-src 'self'",
        },
      });
    }
    return new Response("app-ok", {
      status: 200,
      headers: { "set-cookie": "should-strip=1", [ASK]: "strip-me", "x-kept": "yes" },
    });
  };

  const failed: string[] = [];
  const check = (name: string, cond: boolean) => {
    if (!cond) failed.push(name);
  };
  try {
    const baseJob = {
      origin: "http://localhost",
      id: "docid123",
      owner: "alice",
      by: "alice",
      path: "index.html",
      html: "<!doctype html><html><head></head><body>UPDATED-LIVE</body></html>",
    };

    if (c.scenario == "shots-full-and-probes") {
      const pagesOrigin = `http://docid123-alice.${p.pagesDomain(new URL("http://localhost"))}`;
      const mock = makeFakeRenderBinding({
        framePresent: true,
        editing: false,
        separateProcessFrame: c.separateProcess,
        pausedProbes: [
          // 1. App-origin document request from viewer main frame -> document-scoped person, strips set-cookie & ASK
          { requestId: "r-app", frameId: "f-main", resourceType: "XHR", url: "http://localhost/d/docid123/files/app.css", method: "GET" },
          // 2. Pages-origin doc prefix missing trailing slash -> 302 redirect
          { requestId: "r-slash", frameId: "f-child", resourceType: "Document", url: `${pagesOrigin}/alice/demo`, method: "GET" },
          // 3. Pages-origin badRel backslash (%5c survives URL parsing and trips badRel) -> 403 Forbidden
          { requestId: "r-badrel", frameId: "f-child", resourceType: "Fetch", url: `${pagesOrigin}/alice/demo/sub%5cevil`, method: "GET" },
          // 4. Pages-origin doc HTML -> rewritten to /d/docid123/files/index.html, injects job.html, applies frame CSP
          {
            requestId: "r-doc",
            frameId: "f-child",
            resourceType: "Document",
            url: `${pagesOrigin}/alice/demo/index.html`,
            method: "GET",
            headers: { cookie: "evil=1", authorization: "Bearer bad", "if-none-match": '"v1"' },
          },
          // 5. Pages-origin x-erga-redirect -> 302
          {
            requestId: "r-redir",
            frameId: "f-child",
            resourceType: "Document",
            url: `${pagesOrigin}/alice/demo/redir.html`,
            method: "GET",
          },
          // 6. Oversized > 8 MiB -> Fetch.failRequest
          { requestId: "r-huge", frameId: "f-child", resourceType: "Fetch", url: `${pagesOrigin}/alice/demo/huge.bin`, method: "GET" },
          // 7. SSRF private address -> AddressUnreachable
          { requestId: "r-ssrf", frameId: "f-child", resourceType: "Fetch", url: "http://169.254.169.254/latest", method: "GET" },
          // 8. Public external URL -> Fetch.continueRequest
          { requestId: "r-pub", frameId: "f-child", resourceType: "Script", url: "https://cdn.example.com/lib.js", method: "GET" },
          // 9. Missing postData bytes on app POST -> Fetch.failRequest
          {
            requestId: "r-nopost",
            frameId: "f-main",
            resourceType: "XHR",
            url: "http://localhost/api/upload",
            method: "POST",
            hasPostData: true,
          },
          // 10. Strayed window -> subsequent app-origin document request has NO caller (nobody)
          {
            requestId: "r-strayed",
            frameId: "f-main",
            resourceType: "XHR",
            url: "http://localhost/d/docid123/files/after-stray",
            method: "POST",
            postDataEntries: [{ bytes: base64(new TextEncoder().encode("hi")) }],
            strayBefore: true,
          },
        ],
      });
      const render = rendering(mock.binding, { platform: p, erga: fakeErga, allow: ["http://127.0.0.1:9999"] });
      const res = await render({ ...baseJob, req: { width: 100, height: 9999, colorScheme: "dark", selectors: ["#hero"] } });

      const fApp = mock.fulfilled.find((x) => x.requestId == "r-app");
      const fSlash = mock.fulfilled.find((x) => x.requestId == "r-slash");
      const fBad = mock.fulfilled.find((x) => x.requestId == "r-badrel");
      const fDoc = mock.fulfilled.find((x) => x.requestId == "r-doc");
      const fRedir = mock.fulfilled.find((x) => x.requestId == "r-redir");
      const appCall = ergaSeen.find((x) => x.url.endsWith("/files/app.css"));
      const docCall = ergaSeen.find((x) => x.url.includes("/d/docid123/files/index.html"));
      const strayCall = ergaSeen.find((x) => x.url.endsWith("/files/after-stray"));

      check("noErr", !res.error);
      check("vpClamp", res.viewport?.width === 320 && res.viewport?.height === 4000);
      check("schemeAndShown", res.colorScheme === "dark" && res.shown === "viewer");
      check("shotAndFont", (res.shots?.length ?? 0) >= 1 && res.shots![0]!.selector === "#hero" && res.fonts?.[0]?.family === "Inter");
      check(
        "signedOutCookie",
        mock.cdpCalls.some((x) => x.method == "Storage.setCookies")
      );
      check(
        "fApp",
        fApp?.responseCode === 200 &&
          fApp.headers["set-cookie"] === undefined &&
          fApp.headers[ASK] === undefined &&
          fApp.headers["x-kept"] === "yes"
      );
      const appSess = appCall?.caller as { login?: string; admin?: boolean } | null | undefined;
      check("appCaller", appSess?.login === "alice" && !appSess?.admin);
      check("fSlash", fSlash?.responseCode === 302 && fSlash.headers.location === `${pagesOrigin}/alice/demo/`);
      check("fBad", fBad?.responseCode === 403);
      check(
        "fDoc",
        fDoc?.responseCode === 200 &&
          fDoc.body.includes("UPDATED-LIVE") &&
          fDoc.headers["content-security-policy"] === "default-src 'self'" &&
          fDoc.headers["x-erga-frame-csp"] === undefined &&
          fDoc.headers.etag === undefined &&
          fDoc.headers["cache-control"] === "private, no-store"
      );
      check("docHdrs", docCall?.parentFetch === "1" && docCall?.pageHdr === "1");
      check("fRedir", fRedir?.responseCode === 302 && fRedir.headers.location === `${pagesOrigin}/alice/demo/target.html`);
      check(
        "hugeFail",
        mock.failedReqs.some((x) => x.requestId == "r-huge" && x.errorReason == "Failed")
      );
      check(
        "ssrfFail",
        mock.failedReqs.some((x) => x.requestId == "r-ssrf" && x.errorReason == "AddressUnreachable")
      );
      check(
        "noPostFail",
        mock.failedReqs.some((x) => x.requestId == "r-nopost" && x.errorReason == "Failed")
      );
      check("pubContinue", mock.continuedReqs.includes("r-pub"));
      check("strayedNoCaller", strayCall?.caller === null);
    } else if (c.scenario == "evaluate-shell-and-frames") {
      const mock = makeFakeRenderBinding({
        framePresent: true,
        editing: false,
        separateProcessFrame: c.separateProcess,
        stepAnswer: { note: "step-note" },
      });
      const render = rendering(mock.binding, { platform: p, erga: fakeErga, allow: null });
      const res = await render({
        ...baseJob,
        req: { evaluate: "1+1", shell: true, frames: [0, 200], steps: ["#s1"] },
      });
      const bypassCspCalled = mock.cdpCalls.some((x) => x.method == "Page.setBypassCSP" && x.params.enabled === true);

      const mockErr = makeFakeRenderBinding({ framePresent: true, editing: false, evalFail: true });
      const resErr = await rendering(mockErr.binding, { platform: p, erga: fakeErga, allow: null })({
        ...baseJob,
        req: { evaluate: "x", frames: [50] },
      });
      check("evalOk", !res.error && bypassCspCalled && res.value === '[{"at_ms":50,"value":42},{"at_ms":50,"value":42}]');
      check("evalNotes", (res.note ?? "").includes("step-note") && (res.note ?? "").includes("Still loading"));
      check("evalErr", resErr.error === "At 50 ms: ReferenceError: x" && resErr.value === undefined);
    } else if (c.scenario == "shots-large-jpeg-and-parts") {
      const mock = makeFakeRenderBinding({
        framePresent: true,
        editing: false,
        separateProcessFrame: c.separateProcess,
        largePng: true,
        tallNeed: 3600,
        clipBox: { x: 0, y: 0, width: 1200, height: 3200 },
      });
      const render = rendering(mock.binding, { platform: p, erga: fakeErga, allow: null });
      const res = await render({ ...baseJob, req: { fullPage: true, steps: ["2"] } });
      const vpCount = mock.cdpCalls.filter((x) => x.method == "Emulation.setDeviceMetricsOverride").length;
      check("noErr", !res.error);
      check("grewAndRestored", vpCount >= 3);
      check("multiParts", (res.shots?.length ?? 0) >= 2);
      check(
        "jpegAll",
        (res.shots ?? []).every((s) => s.type === "image/jpeg" && s.data === "shot-jpeg")
      );
      check("partMeta", res.shots?.[0]?.part?.index === 1 && res.shots?.[0]?.part?.count === res.shots?.length);
      check("stepMeta", res.shots?.[0]?.step?.index === 1);
    } else if (c.scenario == "editor-and-viewer-fallback") {
      const mFallback = makeFakeRenderBinding({ framePresent: true, editing: false });
      const rFallback = await rendering(mFallback.binding, { platform: p, erga: fakeErga, allow: null })({
        ...baseJob,
        req: { editor: true },
      });
      const mEdit = makeFakeRenderBinding({ framePresent: true, editing: true });
      const rEdit = await rendering(mEdit.binding, { platform: p, erga: fakeErga, allow: null })({
        ...baseJob,
        req: { editor: true },
      });
      check("fallbackViewer", !rFallback.error && rFallback.shown === "viewer");
      check("fallbackNote", (rFallback.note ?? "").includes("person may not edit"));
      check("editShown", !rEdit.error && rEdit.shown === "editor");
    } else {
      const m = makeFakeRenderBinding({ framePresent: false, editing: false });
      const ren = rendering(m.binding, { platform: p, erga: fakeErga, allow: null });
      const badTimes = await ren({ ...baseJob, req: { frames: [0, 1, 2, 3, 4, 5, 6] } });
      const badEditPrev = await ren({ ...baseJob, req: { editor: true, preview: { edits: [] } } });
      const noFrame = await ren({ ...baseJob, req: {} });

      const mTooMany = makeFakeRenderBinding({ framePresent: true, editing: false });
      const tooMany = await rendering(mTooMany.binding, { platform: p, erga: fakeErga, allow: null })({
        ...baseJob,
        req: { selectors: ["#a", "#b", "#c", "#d"], frames: [0, 100] },
      });

      const mGoto = makeFakeRenderBinding({ framePresent: true, editing: false, failGoto: true });
      const gotoErr = await rendering(mGoto.binding, { platform: p, erga: fakeErga, allow: null })({
        ...baseJob,
        req: {},
      });

      const mLaunch = makeFakeRenderBinding({ framePresent: true, editing: false, failLaunch: true });
      const launchErr = await rendering(mLaunch.binding, { platform: p, erga: fakeErga, allow: null })({
        ...baseJob,
        req: {},
      });

      const mHold = makeFakeRenderBinding({ framePresent: true, editing: false, holdError: true });
      const holdErr = await rendering(mHold.binding, { platform: p, erga: fakeErga, allow: null })({
        ...baseJob,
        req: { selectors: ["#missing"] },
      });

      const mStepErr = makeFakeRenderBinding({ framePresent: true, editing: false, stepAnswer: "No such step 99" });
      const stepErr = await rendering(mStepErr.binding, { platform: p, erga: fakeErga, allow: null })({
        ...baseJob,
        req: { steps: ["99"] },
      });

      check("badTimes", (badTimes.error ?? "").includes("at most 6 times"));
      check("badEditPrev", (badEditPrev.error ?? "").includes("preview shows in the viewer only"));
      check("noFrame", (noFrame.error ?? "").includes("viewer didn't open the page"));
      check("tooMany", (tooMany.error ?? "").includes("at most 6"));
      check("gotoErr", (gotoErr.error ?? "").includes("more than 10 s to load"));
      check("launchErr", (launchErr.error ?? "").includes("couldn't render the page"));
      check("holdErr", holdErr.error === "selector not found");
      check("stepErr", stepErr.error === "No such step 99");
    }
  } finally {
    console.log = origLog;
  }

  const telemetryLogged = logs.some((l) => {
    try {
      const parsed = JSON.parse(l) as { render?: { doc?: string; page?: string } };
      return parsed.render?.doc === "docid123" && parsed.render?.page === "index.html";
    } catch {
      return false;
    }
  });

  return { failed, telemetryLogged };
}

const renderOrchFixed: readonly { name: string; enters: string[]; history: RenderOrchCase }[] = [
  {
    name: "ro-shots-probes-sameproc",
    enters: ["render:orchestrator"],
    history: { scenario: "shots-full-and-probes", separateProcess: false },
  },
  {
    name: "ro-shots-probes-outofproc",
    enters: ["render:orchestrator"],
    history: { scenario: "shots-full-and-probes", separateProcess: true },
  },
  {
    name: "ro-eval-shell-frames",
    enters: ["render:orchestrator"],
    history: { scenario: "evaluate-shell-and-frames", separateProcess: false },
  },
  {
    name: "ro-large-jpeg-parts",
    enters: ["render:orchestrator"],
    history: { scenario: "shots-large-jpeg-and-parts", separateProcess: true },
  },
  {
    name: "ro-editor-fallback",
    enters: ["render:orchestrator"],
    history: { scenario: "editor-and-viewer-fallback", separateProcess: false },
  },
  { name: "ro-validation-errors", enters: ["render:orchestrator"], history: { scenario: "validation-and-errors", separateProcess: false } },
];

defineOracle({
  id: "worker.render.orchestrator",
  owns: ["worker/render.ts"],
  law: {
    id: "worker-render-orchestrator-invariants",
    statement:
      "rendering() validates frame/time/editor-preview/picture limits, clamps viewport dimensions, sets SIGNED_OUT on dev, intercepts Erga app and pages-origin requests in process with document-scoped identity (downgrading to nobody if main frame strays), strips set-cookie/ASK, enforces badRel 403, x-erga-redirect, x-erga-frame-csp, headIn/pageAgain HTML swap, 8 MiB MAX_ANSWER cancellation, missing postData refusal, and SSRF private-address blocking, executes evaluate/screenshot/editor/step flows cleanly, and logs render JSON telemetry.",
    authority: "worker/render.ts",
  },
  arbitrary: Arbitrary.schema(RenderOrchSchema),
  histories: { fixedSeeds: [5901], runs: 10, fixed: renderOrchFixed },
  states: ["render:orchestrator"],
  model: () => ({ failed: [] as string[], telemetryLogged: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const obs = await runRenderOrchestrator(h);
        if (obs.failed.length === 0 && obs.telemetryLogged) observe("reach", "render:orchestrator");
        observe("ro", obs);
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "ro")?.value;
    return differs("worker-render-orchestrator-invariants", "ro", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "strayed-window-keeps-person-identity-caught",
      law: "worker-render-orchestrator-invariants",
      history: "ro-shots-probes-sameproc",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint == "ro" ? { ...o, value: { ...(o.value as RenderOrchObs), failed: ["strayedNoCaller"] } } : o)),
    },
  ],
});
