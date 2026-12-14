// A timed-out render must stop using the caller's browser context. Releasing a delayed CDP answer
// must neither start work as that person nor leave their page open on the shared connection.
// Server-side PDF export (`worker/render-pdf.ts`) enforces strict Fetch isolation, dev signed-out cookies,
// snapshot/blob size caps, `window.ergaPdf()` hook dispatch, CDP `Page.printToPDF`, and abort cleanup.
//
// Survivors: two, in worker/render.ts's wait for the editor. Its rule is tested by itself (editorWaitOver,
// tests/unit/worker/render-editor-wait.test.ts). What feeds it is not: the time of each answer to /api/start, and passing
// that time to the wait. No law here drives a page whose editor starts. If either line goes, a large document's editor
// gets 8 s again, as before the fix. Checked by hand: with each answer slowed by 400 ms and EDITOR_MS at 1 s, the
// editor started on both tries; with the time not recorded, the second try failed.
import { jest } from "bun:test";
import { pagesOrigin } from "../../../server/documents/index.ts";
import { base64, fromBase64, sha256Hex } from "../../../shared/bytes.ts";
import { server } from "../../../tests/helpers/app.ts";
import { binding } from "../../../tests/helpers/browser-binding.ts";
import { connect, type BrowserBinding } from "../../../worker/cdp.ts";
import { rendering } from "../../../worker/render.ts";
import { pdfRenderer } from "../../../worker/render-pdf.ts";
import { defineOracle, differs, pass } from "../index.ts";

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const deadline = { errors: [], error: "The render took more than 60 s: the page's script may never yield." };
const refused = { errors: [], error: "The server's browser couldn't render the page: no Target.setAutoAttach" };
const navigation = "Navigation timeout of 300 ms exceeded";
const cases = [
  { name: "navigation-load", pause: "", ms: 300, result: navigation },
  { name: "navigation-late-answer", pause: "Page.navigate", ms: 300, result: navigation },
  { name: "print-to-pdf", pause: "", ms: 0, result: "PDF_OK" },
  { name: "late-connection", pause: "connect", ms: 60_000, result: deadline },
  { name: "late-context", pause: "Target.createBrowserContext", ms: 60_000, result: deadline },
  { name: "late-page", pause: "Target.createTarget", ms: 60_000, result: deadline },
  { name: "stalled-close", pause: "Target.closeTarget", ms: 5_000, result: refused },
  { name: "browser-failure", pause: "", ms: 0, result: refused },
];
type Case = (typeof cases)[number];

async function drive({ name, pause, ms }: Case, observe: (point: string, value: unknown) => void) {
  if (name == "print-to-pdf") {
    const sent: { method: string; params: Record<string, unknown> }[] = [];
    const b: BrowserBinding = {
      fetch: async (input) => {
        const url = new URL(input);
        if (url.pathname == "/v1/sessions") return Response.json({ sessions: [] });
        if (url.pathname == "/v1/devtools/browser") return Response.json({ sessionId: "p0" });
        const listeners: Record<string, ((e: { data: string }) => void)[]> = {};
        const ws = {
          accept() {},
          addEventListener(type: string, f: (e: { data: string }) => void) {
            (listeners[type] ??= []).push(f);
          },
          send(text: string) {
            const m = JSON.parse(text);
            sent.push({ method: m.method, params: m.params ?? {} });
            const result = m.method == "Page.printToPDF" ? { data: "PDF_OK" } : { targetId: "t1", sessionId: "s1", browserContextId: "c1" };
            queueMicrotask(() => {
              for (const f of listeners.message ?? []) f({ data: JSON.stringify({ id: m.id, result }) });
            });
          },
          close() {
            for (const f of listeners.close ?? []) f({ data: "" });
          },
        };
        return Object.assign(new Response(null), { webSocket: ws });
      },
    };
    const page = await (await connect(b, "p0")).newPage();
    const out = await page.printToPDF();
    const call = sent.find((s) => s.method == "Page.printToPDF");
    observe("answer", out);
    observe("pdfParams", call?.params ?? null);
    return;
  }

  const nav = name.startsWith("navigation");
  const { b, calls, release } = binding(["Target.setAutoAttach"], pause);
  jest.useFakeTimers();
  try {
    const page = nav ? await (await connect(b, "s1")).newPage() : null;
    const run = page
      ? page.goto("https://example.com", ms)
      : rendering(b, {
          platform: server().platform,
          allow: null,
          erga: async () => {
            throw new Error("unexpected request");
          },
        })({
          origin: "https://example.com",
          owner: "ada",
          id: "doc1",
          path: "index.html",
          html: "",
          by: "ada",
          req: {},
        });
    let answer: unknown = "pending";
    void run.then(
      (v) => {
        answer = v;
      },
      (e) => {
        answer = e.message;
      }
    );
    await turn();
    if (ms) {
      jest.advanceTimersByTime(ms - 1);
      await turn();
      observe("before", answer);
      jest.advanceTimersByTime(1);
      await turn();
    }
    observe("answer", answer);
    if (pause) observe("paused", calls.includes(pause));
    release();
    await turn();
    // The caller has already timed out, so its promise cannot tell us whether the page kept its waiter.
    if (page) observe("waiting", Reflect.get(page, "waiting") !== null);
    else {
      observe("context", calls.includes("Target.createBrowserContext"));
      observe("opened", calls.includes("Target.createTarget"));
      observe("closed", calls.filter((m) => m === "Target.closeTarget").length);
      observe("rendered", calls.includes("Target.setAutoAttach"));
    }
  } finally {
    jest.useRealTimers();
  }
}

defineOracle({
  id: "worker.render-deadlines",
  owns: ["worker/cdp.ts", "worker/render.ts"],
  law: {
    id: "render-lifetime",
    statement:
      "Navigation, printToPDF, render and close finish at their deadlines with exact CDP options. Late answers cannot revive a wait or render. A browser failure reaches the caller as an error answer.",
    authority: "worker/cdp.ts, worker/render.ts",
  },
  histories: { fixed: cases.map((history) => ({ name: history.name, history })) },
  model: ({ name, pause, ms, result }: Case) => ({
    ...(ms ? { before: "pending" } : {}),
    answer: result,
    ...(pause ? { paused: true } : {}),
    ...(name == "print-to-pdf"
      ? { pdfParams: { printBackground: true, preferCSSPageSize: true } }
      : name.startsWith("navigation")
        ? { waiting: false }
        : {
            context: name !== "late-connection",
            opened: name !== "late-connection" && name !== "late-context",
            closed: name === "late-connection" || name === "late-context" ? 0 : 1,
            rendered: name === "stalled-close" || name === "browser-failure",
          }),
  }),
  targets: [{ name: "real", kind: "real", drive }],
  check: (_, trace, expected) =>
    differs("render-lifetime", "browser", Object.fromEntries(trace.map((o) => [o.checkpoint, o.value])), expected) ?? pass,
});

// ============================================================================
// Oracle: Server-side PDF renderer (`worker/render-pdf.ts`) Fetch isolation,
// hook dispatch, dev signed-out cookie, blob size guard, and timeout cleanup.
// ============================================================================

type PdfRenderCase =
  | { name: "fetch-isolation-and-cdp-fallback"; mode: "cdp" }
  | { name: "hook-custom-filename"; mode: "hook-obj" }
  | { name: "hook-bare-bytes"; mode: "hook-bare" }
  | { name: "hook-empty-rejected"; mode: "hook-empty" }
  | { name: "timeout-late-connect-disconnects"; mode: "timeout-connect" }
  | { name: "timeout-late-page-closes"; mode: "timeout-page" };

const PDF_RENDER_CASES: PdfRenderCase[] = [
  { name: "fetch-isolation-and-cdp-fallback", mode: "cdp" },
  { name: "hook-custom-filename", mode: "hook-obj" },
  { name: "hook-bare-bytes", mode: "hook-bare" },
  { name: "hook-empty-rejected", mode: "hook-empty" },
  { name: "timeout-late-connect-disconnects", mode: "timeout-connect" },
  { name: "timeout-late-page-closes", mode: "timeout-page" },
];

async function drivePdfRender(c: PdfRenderCase, observe: (point: string, value: unknown) => void) {
  const s = server();
  const origin = "http://localhost:8787";
  const pages = pagesOrigin("ada", "doc1", new URL(origin), s.platform);
  const blobBytes = new Uint8Array([1, 2, 3, 4]);
  const blobHash = await sha256Hex(blobBytes);
  await s.blobs.put(blobHash, blobBytes, blobBytes.length);
  const bigReads = { count: 0 };
  const origBytes = s.blobs.bytes.bind(s.blobs);
  s.blobs.bytes = async (hash: string) => {
    if (hash == "blob-huge") bigReads.count++;
    return origBytes(hash);
  };

  const ergaSeen: { path: string; cookie: string | null; auth: string | null }[] = [];
  const erga = async (req: Request) => {
    const u = new URL(req.url);
    ergaSeen.push({ path: u.pathname, cookie: req.headers.get("cookie"), auth: req.headers.get("authorization") });
    return new Response("body{color:black}", {
      status: 200,
      headers: { "Content-Type": "text/css", "Set-Cookie": "secret=1" },
    });
  };

  if (c.mode == "timeout-connect" || c.mode == "timeout-page") {
    const pause = c.mode == "timeout-connect" ? "connect" : "Target.createTarget";
    const { b, made, release } = binding([], pause);
    jest.useFakeTimers();
    try {
      let errMsg = "";
      const p = pdfRenderer(b, { platform: s.platform, erga, allow: [] })({
        id: "doc1",
        owner: "ada",
        address: "/ada/doc",
        path: "index.html",
        index: "index.html",
        files: { "index.html": "<h1>Hi</h1>" },
        origin,
      }).catch((e: Error) => {
        errMsg = e.message;
      });
      await turn();
      jest.advanceTimersByTime(45_000);
      await turn();
      await p;
      release();
      await turn();
      observe("result", {
        timedOut: errMsg == "PDF export timed out after 45 s.",
        wsClosed: made.every((w) => w.closed),
      });
    } finally {
      jest.useRealTimers();
    }
    return;
  }

  const fulfilled = new Map<string, { code: number; body: string; headers: { name: string; value: string }[] }>();
  const failed = new Map<string, string>();
  const continued: string[] = [];
  let cookiesSet: unknown[] = [];
  let printCalled = false;

  const b: BrowserBinding = {
    fetch: async (input) => {
      const url = new URL(input);
      if (url.pathname == "/v1/sessions") return Response.json({ sessions: [] });
      if (url.pathname == "/v1/devtools/browser") return Response.json({ sessionId: "r0" });
      const listeners: Record<string, ((e: { data: string }) => void)[]> = {};
      const emit = (msg: object) => {
        for (const f of listeners.message ?? []) f({ data: JSON.stringify(msg) });
      };
      const ws = {
        accept() {},
        addEventListener(type: string, f: (e: { data: string }) => void) {
          (listeners[type] ??= []).push(f);
        },
        send(text: string) {
          const m = JSON.parse(text);
          const reply = (result: object = {}) => queueMicrotask(() => emit({ id: m.id, result }));
          if (m.method == "Storage.setCookies") {
            cookiesSet = m.params.cookies ?? [];
            return reply();
          }
          if (m.method == "Fetch.fulfillRequest") {
            fulfilled.set(m.params.requestId, {
              code: m.params.responseCode,
              body: new TextDecoder().decode(fromBase64(m.params.body)),
              headers: m.params.responseHeaders,
            });
            return reply();
          }
          if (m.method == "Fetch.failRequest") {
            failed.set(m.params.requestId, m.params.errorReason);
            return reply();
          }
          if (m.method == "Fetch.continueRequest") {
            continued.push(m.params.requestId);
            return reply();
          }
          if (m.method == "Page.navigate") {
            reply({ loaderId: "l1" });
            queueMicrotask(() => {
              const reqs = [
                { id: "doc-main", rt: "Document", method: "GET", url: `${pages}/ada/doc/sub/page.html`, headers: {} },
                { id: "sub-fetch", rt: "Fetch", method: "GET", url: `${pages}/ada/doc/sub/page.html`, headers: {} },
                { id: "dot-index", rt: "Document", method: "GET", url: `${pages}/ada/doc/`, headers: {} },
                { id: "bin-file", rt: "Image", method: "GET", url: `${pages}/ada/doc/pic.bin`, headers: {} },
                { id: "blob-ok", rt: "Image", method: "GET", url: `${pages}/ada/doc/ok.bin`, headers: {} },
                { id: "blob-big", rt: "Image", method: "GET", url: `${pages}/ada/doc/huge.bin`, headers: {} },
                { id: "bad-rel", rt: "Fetch", method: "GET", url: `${pages}/ada/doc/..%2fsecret`, headers: {} },
                { id: "post-doc", rt: "Fetch", method: "POST", url: `${pages}/ada/doc/index.html`, headers: {} },
                {
                  id: "shared-ok",
                  rt: "Stylesheet",
                  method: "GET",
                  url: `${pages}/erga/erga.css`,
                  headers: { cookie: "s=secret", authorization: "Bearer tok" },
                },
                { id: "erga-api", rt: "Fetch", method: "GET", url: `${origin}/api/me`, headers: {} },
                { id: "priv-ip", rt: "Fetch", method: "GET", url: "http://127.0.0.1:9000/secret", headers: {} },
                { id: "pub-ext", rt: "Image", method: "GET", url: "https://example.com/a.png", headers: {} },
              ];
              for (const r of reqs) {
                emit({
                  sessionId: "s1",
                  method: "Fetch.requestPaused",
                  params: { requestId: r.id, resourceType: r.rt, request: { url: r.url, method: r.method, headers: r.headers } },
                });
              }
              emit({ sessionId: "s1", method: "Page.lifecycleEvent", params: { name: "load", loaderId: "l1" } });
            });
            return;
          }
          if (m.method == "Runtime.evaluate") {
            const expr = String(m.params?.expression ?? "");
            if (expr.includes("window.ergaPdf")) {
              if (c.mode == "cdp") return reply({ result: { value: null } });
              if (c.mode == "hook-obj")
                return reply({ result: { value: { base64: base64(new Uint8Array([1, 2, 3])), filename: "Thesis.pdf" } } });
              if (c.mode == "hook-bare") return reply({ result: { value: { base64: base64(new Uint8Array([4, 5])) } } });
              return reply({ exceptionDetails: { exception: { description: "window.ergaPdf returned no PDF bytes." } } });
            }
            return reply({ result: { value: true } });
          }
          if (m.method == "Page.printToPDF") {
            printCalled = true;
            return reply({ data: base64(new TextEncoder().encode("%PDF-cdp")) });
          }
          reply({ targetId: "t1", sessionId: "s1", browserContextId: "c1" });
        },
        close() {
          for (const f of listeners.close ?? []) f({ data: "" });
        },
      };
      return Object.assign(new Response(null), { webSocket: ws });
    },
  };

  let out: { bytes?: Uint8Array; filename?: string } | null = null;
  let error = "";
  try {
    out = await pdfRenderer(b, { platform: s.platform, erga, allow: [] })({
      id: "doc1",
      owner: "ada",
      address: "/ada/doc",
      path: "sub/page.html",
      index: "index.html",
      files: {
        "index.html": "<!doctype html><html><body><h1>Home</h1></body></html>",
        "sub/page.html": "<!doctype html><html><head></head><body><h1>Sub</h1></body></html>",
        "pic.bin": new Uint8Array([9, 8, 7]),
        "ok.bin": { hash: blobHash, size: blobBytes.length, at: 1 },
        "huge.bin": { hash: "blob-huge", size: 9 * 1024 * 1024, at: 1 },
      },
      origin,
    });
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  await turn();

  observe("result", {
    devCookieSet: cookiesSet.some((ck) => (ck as { name?: string; value?: string }).value == "1"),
    docInjected: fulfilled.get("doc-main")?.body.includes("<script data-erga>") ?? false,
    subFetchRaw: !(fulfilled.get("sub-fetch")?.body.includes("<script data-erga>") ?? true),
    dotIndexResolvedToIndex: fulfilled.get("dot-index")?.body.includes("<h1>Home</h1>") ?? false,
    binServed: fulfilled.get("bin-file")?.code == 200,
    blobServed: fulfilled.get("blob-ok")?.code == 200,
    bigBlobSkippedFetch: failed.get("blob-big") == "Failed" && bigReads.count == 0,
    badRel403: fulfilled.get("bad-rel")?.code == 403,
    postDenied: failed.get("post-doc") == "AccessDenied",
    sharedStrippedAuthAndSetCookie:
      ergaSeen.length == 1 &&
      ergaSeen[0].cookie == null &&
      ergaSeen[0].auth == null &&
      !(fulfilled.get("shared-ok")?.headers.some((h) => h.name.toLowerCase() == "set-cookie") ?? true),
    ergaApiDenied: failed.get("erga-api") == "AccessDenied",
    privateIpDenied: failed.get("priv-ip") == "AddressUnreachable",
    publicContinued: continued.includes("pub-ext"),
    printCalled,
    filename: out?.filename ?? null,
    bytesLen: out?.bytes?.byteLength ?? 0,
    error,
  });
}

defineOracle({
  id: "worker.render-pdf-isolation",
  owns: ["worker/render-pdf.ts"],
  law: {
    id: "render-pdf-isolation",
    statement:
      "pdfRenderer sets the local-dev signed-out cookie, injects window.erga only on Document loads of job.path, resolves ./ against job.index, refuses non-GET/HEAD, non-/erga/ Erga URLs, path traversals, oversized blobs before fetching R2, and private external IPs, strips auth/cookies on /erga/*, dispatches window.ergaPdf() or falls back to Page.printToPDF, and disconnects/closes cleanly on timeout.",
    authority: "worker/render-pdf.ts (pdfRenderer)",
  },
  histories: { fixed: PDF_RENDER_CASES.map((history) => ({ name: history.name, history })) },
  model: (c: PdfRenderCase) =>
    c.mode == "timeout-connect" || c.mode == "timeout-page"
      ? { timedOut: true, wsClosed: true }
      : {
          devCookieSet: true,
          docInjected: true,
          subFetchRaw: true,
          dotIndexResolvedToIndex: true,
          binServed: true,
          blobServed: true,
          bigBlobSkippedFetch: true,
          badRel403: true,
          postDenied: true,
          sharedStrippedAuthAndSetCookie: true,
          ergaApiDenied: true,
          privateIpDenied: true,
          publicContinued: true,
          printCalled: c.mode == "cdp",
          filename: c.mode == "hook-obj" ? "Thesis.pdf" : null,
          bytesLen: c.mode == "cdp" ? 8 : c.mode == "hook-obj" ? 3 : c.mode == "hook-bare" ? 2 : 0,
          error: c.mode == "hook-empty" ? "window.ergaPdf returned no PDF bytes." : "",
        },
  targets: [{ name: "real", kind: "real", drive: drivePdfRender }],
  check: (_, trace, expected) =>
    differs("render-pdf-isolation", "result", trace.find((o) => o.checkpoint == "result")?.value, expected) ?? pass,
});
