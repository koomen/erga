// A document's breadcrumbs fit their room from the first paint (client/common/quick.ts): this runs as the page parses,
// right after its bars (server/pages/bars.ts, barsHtml), before the viewer's module, which would come a frame or more
// late: a trail that doesn't fit would show whole for a moment, then drop.

import { mountQuick } from "../common/quick";

export default function crumbs(): void {
  const bar = document.currentScript?.previousElementSibling as HTMLElement | null,
    nav = document.querySelector<HTMLElement>(".erga-crumbs");
  if (nav && bar?.matches(".erga-view-buttons")) mountQuick({ nav, bar });
}
