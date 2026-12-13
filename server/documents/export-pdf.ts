// Server-side PDF export (`GET|HEAD /d/<id>/export.pdf[?page=...]`): enforces the same read authorization as
// `export.zip` (signed-in readers, document tokens on their own doc, signed-out `/_home` and share links), resolves
// the requested HTML page, and invokes `platform.renderPdf` (which runs `window.ergaPdf()` if declared, else CDP
// `Page.printToPDF` with print media and `@page` sizing).

import { sanitizePdfFilename } from "../../contracts/page/pdf.ts";
import { addressOf } from "../../document/model/names.ts";
import { ignored, resolvePage, slugify } from "../../document/model/pages.ts";
import type { Platform, Session } from "../platform.ts";
import { authorizeExport, exportHeaders, exportPlain, folderSlug } from "./export-zip.ts";

const isHtml = (p: string) => /\.html?$/i.test(p);

/** Resolves an optional `page` query/arg against a snapshot's HTML files; returns `null` when no matching HTML page exists. */
export function resolveExportPage(files: Record<string, unknown>, asked: string | null | undefined, index: string): string | null {
  const has = (p: string) => Object.hasOwn(files, p);
  const raw = (asked ?? "").trim().replace(/^\.?\/+/, "");
  if (!raw) return isHtml(index) && has(index) ? index : null;
  if (isHtml(raw) && !ignored(raw) && has(raw)) return raw;
  const found = resolvePage(has, raw, index)?.file ?? null;
  return found && isHtml(found) ? found : null;
}

/** RFC 6266 Content-Disposition header value, always ByteString-safe with UTF-8 filename* when needed. */
export function pdfDisposition(filename: string): string {
  const ascii = filename
    .replace(/\.pdf$/i, "")
    .replace(/[^\x20-\x7e]+/g, "-")
    .replace(/["\\]/g, "")
    .replace(/-+/g, "-")
    .replace(/^[-.\s]+|[-.\s]+$/g, "");
  const safe = `${ascii || "document"}.pdf`;
  return safe == filename
    ? `attachment; filename="${safe}"`
    : `attachment; filename="${safe}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

/** Default `.pdf` attachment filename for a document's main page (`<slug>.pdf`) or subpage (`<slug>-<subpage>.pdf`). */
export function pdfFilename(slug: string, page: string, index: string): string {
  const base = folderSlug(slug);
  if (page == index) return `${base}.pdf`;
  const trimmed = page
    .replace(/\/index\.html?$/i, "")
    .replace(/\.html?$/i, "")
    .split("/")
    .filter(Boolean)
    .pop();
  const part = trimmed ? slugify(trimmed) : "";
  return part && part != base ? `${base}-${part}.pdf` : `${base}.pdf`;
}

/** `GET|HEAD /d/<id>/export.pdf[?page=...]`: renders one page of the document to PDF and returns it as an attachment. */
export async function serveExportPdf(
  request: Request,
  url: URL,
  id: string,
  session: Session | null,
  platform: Platform
): Promise<Response> {
  const auth = await authorizeExport(request, id, session, platform);
  if (auth instanceof Response) return auth;
  const { doc, snap } = auth;

  const page = resolveExportPage(snap.files, url.searchParams.get("page"), snap.index);
  if (!page) return exportPlain("Page not found", 404);

  if (!platform.renderPdf)
    return exportPlain("This server has no browser to render PDFs: it needs Cloudflare's browser binding (BROWSER).", 503);

  const defaultName = pdfFilename(doc.slug, page, snap.index);
  const headers = (filename: string) => exportHeaders("application/pdf", pdfDisposition(filename));
  if (request.method == "HEAD") return new Response(null, { status: 200, headers: headers(defaultName) });

  try {
    const out = await platform.renderPdf({
      id: doc.id,
      owner: doc.owner,
      address: addressOf(doc),
      path: page,
      index: snap.index,
      files: snap.files,
      origin: url.origin,
    });
    const filename = out.filename ? sanitizePdfFilename(out.filename, defaultName) : defaultName;
    const body = out.bytes.buffer.slice(out.bytes.byteOffset, out.bytes.byteOffset + out.bytes.byteLength) as ArrayBuffer;
    return new Response(body, { status: 200, headers: headers(filename) });
  } catch (err) {
    return exportPlain(`PDF export failed: ${err instanceof Error ? err.message : String(err)}`, 502);
  }
}
