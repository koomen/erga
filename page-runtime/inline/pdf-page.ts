// Minimal synchronous `window.erga` contract for standalone PDF export (`worker/render-pdf.ts`).

import { makeErgaPage } from "../../contracts/page/address";

export default function pdfPage(base: string, page = "index.html"): void {
  window.erga = makeErgaPage(
    () => base,
    () => page
  );
}
