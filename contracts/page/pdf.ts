// window.ergaPdf, the document PDF hook contract: lets a page produce its own PDF bytes (for example, Typst compiling
// its source to paginated PDF in the browser) for ⌘P, the Export menu, and server-side export_document. Plain TypeScript.

export type ErgaPdfResult = Uint8Array | { readonly bytes: Uint8Array; readonly filename?: string };
export type ErgaPdfHook = () => ErgaPdfResult | Promise<ErgaPdfResult>;

declare global {
  interface Window {
    ergaPdf?: ErgaPdfHook;
  }
}

/** Sanitizes a PDF filename stem or name and guarantees a `.pdf` suffix. */
export function sanitizePdfFilename(name: string | undefined, fallback = "document"): string {
  const clean = (raw: string) =>
    raw
      .replace(/\.pdf$/i, "")
      .replace(/[\\/:*?"<>|\x00-\x1f\x7f]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^\.+/, "")
      .trim()
      .slice(0, 80);
  const stem = clean(name ?? "") || clean(fallback) || "document";
  return `${stem}.pdf`;
}
