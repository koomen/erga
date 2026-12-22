// Print / Save as PDF inside a document frame (page-runtime/reader/reader.ts): invokes `window.ergaPdf()` when a page
// declares it (downloading the returned PDF bytes), else falls back to browser `window.print()`. Also supplies print CSS
// stripping Erga's editor chrome and comment/find highlights from printed pages.

import { sanitizePdfFilename } from "../../contracts/page/pdf";

/** Print rules injected into every document frame so editor overlays and comment/find highlights never appear on paper. */
export const PAGE_PRINT_CSS =
  "@media print { erga-controls, erga-comments, erga-caret, erga-peers, erga-note, erga-slash, erga-draft, erga-drop-caret, erga-drop-image, erga-label { display: none !important; } ::highlight(erga-find), ::highlight(erga-find-current), ::highlight(erga-comment), ::highlight(erga-comment-on), ::highlight(erga-undo), ::highlight(erga-linked) { background-color: transparent !important; text-decoration: none !important; color: inherit !important; } }";

let busy = false;

/** The viewer's messages about PDF: ⌘P or Export's first item prints (erga-print), and Export, as it opens, asks whether
 * the page makes its own PDF (erga-pdf-ask), to name that item. */
export function pdfMessage(type: "erga-print" | "erga-pdf-ask", tell: (m: unknown) => void): void {
  if (type == "erga-print") printDocumentPage();
  else tell({ type: "erga-pdf", own: typeof window.ergaPdf == "function" });
}

/** Runs the page's `window.ergaPdf()` hook if declared, otherwise prints the document frame via `window.print()`. */
export function printDocumentPage(): void {
  const hook = window.ergaPdf;
  if (typeof hook != "function") {
    window.print();
    return;
  }
  if (busy) return;
  busy = true;
  Promise.resolve()
    .then(() => hook())
    .then((out) => {
      const bytes = out instanceof Uint8Array ? out : out?.bytes;
      if (!(bytes instanceof Uint8Array) || !bytes.byteLength) return;
      const name = sanitizePdfFilename(out instanceof Uint8Array ? undefined : out.filename, document.title || "document");
      const url = URL.createObjectURL(
        new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer], { type: "application/pdf" })
      );
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      a.style.display = "none";
      (document.body ?? document.documentElement).append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    })
    .catch((err) => console.error("window.ergaPdf failed:", err))
    .finally(() => {
      busy = false;
    });
}
