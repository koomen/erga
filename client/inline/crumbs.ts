// A document's breadcrumbs fit their room from the first paint (client/common/quick.ts): this runs as the page parses,
// right after its bars (server/pages/bars.ts, barsHtml), before the viewer's module, which would come a frame or more
// late: a trail that doesn't fit would show whole for a moment, then drop.

import { mountQuick } from "../common/quick";
import { headerKey } from "../viewer/header-state";

export default function crumbs(): void {
  const bar = document.currentScript?.previousElementSibling as HTMLElement | null,
    nav = document.querySelector<HTMLElement>(".erga-crumbs");
  if (!nav || !bar?.matches(".erga-view-buttons")) return;
  mountQuick({ nav, bar });
  // Start folded even before the viewer module arrives.
  const person = document.querySelector<HTMLMetaElement>("meta[name=erga-person]")?.content,
    doc = document.querySelector<HTMLMetaElement>("meta[name=erga-doc]")?.content;
  if (!person || !doc) return;
  const key = headerKey(person, doc);
  bar.dataset.headerKey = key;
  try {
    if (localStorage.getItem(key) == "minimized") document.body.dataset.header = "minimized";
  } catch {}
}
