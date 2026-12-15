// Server-side PDF export (`GET /d/<id>/export.pdf`, `server/documents/export-pdf.ts`): opens one page of a document
// directly as the top-level frame in the server's headless Chrome (no viewer chrome, no iframe clipping, no cookies, no
// user credentials). Serves the document's own snapshot files and blobs in process, serves `/erga/*` and `/_erga/*`
// anonymously (a pinned typeface over 8 MiB: the browser gets it from the network, render.ts fromNetwork), refuses
// every other Erga URL and private external IP, runs `window.ergaPdf()` if declared (e.g. Typst),
// and otherwise falls back to CDP `Page.printToPDF` with print media and `@page` sizing.

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { mimeOf } from "../document/api/view.ts";
import { encodePath, resolvePage } from "../document/model/pages.ts";
import { isBlobRef } from "../document/store/blobs.ts";
import { ASK } from "../gate/core.ts";
import { pagesOrigin } from "../server/documents/index.ts";
import { cookieName, SIGNED_OUT, viewRequest } from "../server/identity/index.ts";
import { inlineCall, loadAssets } from "../server/pages/index.ts";
import type { PdfJob, PdfResult } from "../server/platform.ts";
import { base64, fromBase64 } from "../shared/bytes.ts";
import { badRel } from "../shared/offline.ts";
import { pageOf } from "../shared/page-html.ts";
import { isOwn, type OwnAddresses } from "../shared/view-page.ts";
import { closed, openBrowser } from "./browser.ts";
import type { Browser, BrowserBinding, Page } from "./cdp.ts";
import { reachable } from "./private-address.ts";
import { fromNetwork, MAX_ANSWER, type RenderServer } from "./render.ts";
import { renderTools } from "./render-tools.ts";

const LOAD_MS = 12_000;
const PDF_MS = 45_000;
const ENC = new TextEncoder();

interface Paused {
  requestId: string;
  resourceType: string;
  request: { url: string; method: string; headers: Record<string, string> };
}

/** Evaluates `window.ergaPdf()` inside the page if declared; returns `{ base64, filename }` or `null`. */
const HOOK_EVAL = `(async () => {
  if (typeof window.ergaPdf !== "function") return null;
  const out = await window.ergaPdf();
  const bytes = out instanceof Uint8Array ? out : out && out.bytes;
  if (!(bytes instanceof Uint8Array) || !bytes.byteLength) throw new Error("window.ergaPdf returned no PDF bytes.");
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return { base64: btoa(bin), filename: out instanceof Uint8Array ? undefined : out.filename };
})()`;

const safeDecode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** Builds a `Platform["renderPdf"]` backed by `binding` and in-process `server`. */
export function pdfRenderer(binding: BrowserBinding, server: RenderServer): (job: PdfJob) => Promise<PdfResult> {
  return async (job) => {
    const p = server.platform;
    const app = new URL(job.origin);
    await loadAssets(p, app);
    const pages = pagesOrigin(job.owner, job.id, app, p);
    const at = new URL(pages);
    const prefix = `${job.address.replace(/\/+$/, "")}/`;
    const own: OwnAddresses = { app: app.origin, scheme: at.protocol, port: at.port, domain: `.${p.pagesDomain(app)}` };
    const patterns = server.allow ? ["*"] : [`${app.origin}/*`, `${at.protocol}//*${own.domain}${at.port && `:${at.port}`}/*`];
    const docUrl = `${pages}${prefix}${encodePath(job.path)}`;
    const publicAddress = `${app.origin}${job.address}`;
    const blobs = p.blobs?.() ?? null;
    // Local dev auto-signs-in requests without erga_signed_out=1 (worker/render.ts); mark the context signed out.
    const signedOutCookie = p.dev(app)
      ? { name: cookieName(app, SIGNED_OUT), value: "1", url: `${app.origin}/`, path: "/", httpOnly: true, secure: false, sameSite: "Lax" }
      : null;

    let browser: Browser | null = null;
    let page: Page | null = null;

    const work = Effect.tryPromise(async (signal) => {
      const opened = (await openBrowser(binding)).browser;
      if (signal.aborted) {
        opened.disconnect();
        throw new Error("PDF export aborted before browser connected.");
      }
      browser = opened;
      const context = await browser.newContext();
      if (signedOutCookie) await browser.send("Storage.setCookies", { cookies: [signedOutCookie], browserContextId: context });
      signal.throwIfAborted();
      const made = await browser.newPage(context);
      if (signal.aborted) {
        await closed(made);
        throw new Error("PDF export aborted before page opened.");
      }
      page = made;

      const fulfil = (code: number, headers: [string, string][], body: Uint8Array) => ({
        responseCode: code,
        responseHeaders: headers.map(([name, value]) => ({ name, value })),
        body: base64(body),
      });

      const answer = async (target: Page, e: Paused): Promise<unknown> => {
        const u = new URL(e.request.url);
        const method = e.request.method;
        if (isOwn(own, u)) {
          if (fromNetwork(method, u.pathname)) return target.send("Fetch.continueRequest", { requestId: e.requestId });
          if (method != "GET" && method != "HEAD")
            return target.send("Fetch.failRequest", { requestId: e.requestId, errorReason: "AccessDenied" });

          // 1. Document's own snapshot files and blobs under `${pages}${prefix}<rel>`.
          if (u.origin == pages && u.pathname.startsWith(prefix)) {
            const relRaw = u.pathname.slice(prefix.length);
            if (badRel(relRaw))
              return target.send("Fetch.fulfillRequest", { requestId: e.requestId, ...fulfil(403, [], new Uint8Array()) });
            const decoded = safeDecode(relRaw);
            const has = (k: string) => Object.hasOwn(job.files, k);
            const resolved = has(decoded) ? decoded : (resolvePage(has, decoded.replace(/\/+$/, ""), job.index)?.file ?? null);
            const data = resolved != null ? job.files[resolved] : undefined;
            if (resolved == null || data == null)
              return target.send("Fetch.fulfillRequest", {
                requestId: e.requestId,
                ...fulfil(404, [["Content-Type", "text/plain; charset=utf-8"]], ENC.encode("Not found")),
              });
            const mime = mimeOf(resolved) ?? "application/octet-stream";
            let bytes: Uint8Array;
            if (typeof data == "string") {
              const inject = e.resourceType == "Document" && resolved == job.path && /\.html?$/i.test(resolved);
              const html = inject ? pageOf(data, `<script data-erga>${inlineCall("pdf-page", publicAddress, job.path)}</script>`) : data;
              bytes = ENC.encode(html);
            } else if (data instanceof Uint8Array) {
              if (data.byteLength > MAX_ANSWER) return target.send("Fetch.failRequest", { requestId: e.requestId, errorReason: "Failed" });
              bytes = data;
            } else if (isBlobRef(data)) {
              if (data.size > MAX_ANSWER) return target.send("Fetch.failRequest", { requestId: e.requestId, errorReason: "Failed" });
              const got = await blobs?.bytes(data.hash);
              if (!got || got.byteLength > MAX_ANSWER)
                return target.send("Fetch.failRequest", { requestId: e.requestId, errorReason: "Failed" });
              bytes = got;
            } else {
              return target.send("Fetch.failRequest", { requestId: e.requestId, errorReason: "Failed" });
            }
            return target.send("Fetch.fulfillRequest", {
              requestId: e.requestId,
              ...fulfil(
                200,
                [
                  ["Content-Type", mime],
                  ["Cache-Control", "private, no-store"],
                ],
                method == "HEAD" ? new Uint8Array() : bytes
              ),
            });
          }

          // 2. Public static shared assets (`/erga/*`, `/_erga/*`), answered anonymously in process.
          if (u.pathname.startsWith("/erga/") || u.pathname.startsWith("/_erga/")) {
            const reqHeaders = new Headers(e.request.headers);
            for (const h of ["cookie", "authorization"]) reqHeaders.delete(h);
            const res = await server.erga(viewRequest(u.href, { method, headers: reqHeaders }, null));
            const chunks: Uint8Array<ArrayBuffer>[] = [];
            let size = 0;
            for await (const chunk of (res.body ?? []) as AsyncIterable<Uint8Array<ArrayBuffer>>) {
              if ((size += chunk.length) > MAX_ANSWER) {
                await res.body?.cancel().catch(() => {});
                return target.send("Fetch.failRequest", { requestId: e.requestId, errorReason: "Failed" });
              }
              chunks.push(chunk);
            }
            const body = new Uint8Array(await new Blob(chunks).arrayBuffer());
            const outHeaders = [...res.headers].filter(([name]) => name != "set-cookie" && name != ASK);
            return target.send("Fetch.fulfillRequest", { requestId: e.requestId, ...fulfil(res.status, outHeaders, body) });
          }

          // 3. Any other Erga origin URL (/api/*, another doc, auth, etc.) is strictly refused.
          return target.send("Fetch.failRequest", { requestId: e.requestId, errorReason: "AccessDenied" });
        }

        if (server.allow && !reachable(e.request.url, server.allow))
          return target.send("Fetch.failRequest", { requestId: e.requestId, errorReason: "AddressUnreachable" });
        return target.send("Fetch.continueRequest", { requestId: e.requestId });
      };

      const pause = (target: Page) => {
        target.on((method, e) => {
          if (method != "Fetch.requestPaused") return;
          answer(target, e as Paused).catch(() =>
            target.send("Fetch.failRequest", { requestId: e.requestId, errorReason: "Failed" }).catch(() => {})
          );
        });
        return target.send("Fetch.enable", { patterns: patterns.map((urlPattern) => ({ urlPattern, requestStage: "Request" })) });
      };

      const each = async (target: Page): Promise<void> => {
        await Promise.all([pause(target).catch(() => {}), target.onFrames(async () => {}, each)]).catch(() => {});
      };

      await Promise.all([made.setViewport(1280, 800), made.colorScheme("light"), pause(made), made.onFrames(async () => {}, each)]);

      await made.goto(docUrl, LOAD_MS);
      const run = <T>(expr: string) => made.evaluate<T>(expr);
      await renderTools(run)("settle").catch(() => {});

      const hookOut = await run<{ base64: string; filename?: string } | null>(HOOK_EVAL);
      if (hookOut) {
        return { bytes: fromBase64(hookOut.base64), ...(hookOut.filename ? { filename: hookOut.filename } : {}) };
      }

      const b64 = await made.printToPDF();
      return { bytes: fromBase64(b64) };
    });

    try {
      const result = await Effect.runPromise(
        work.pipe(
          Effect.mapError((e) => e.cause),
          Effect.timeoutOption(PDF_MS)
        )
      );
      if (Option.isNone(result)) throw new Error(`PDF export timed out after ${PDF_MS / 1000} s.`);
      return result.value;
    } finally {
      if (page) await closed(page);
      if (browser) (browser as Browser).disconnect();
    }
  };
}
