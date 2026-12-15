// The agent's layout as this browser keeps it, put on the page as its body starts (viewing, for someone with an agent:
// server/pages/viewer.ts; opened with ?edit, viewer-editing-body.ts), so the first frame already has the document where
// it stays: the agent open or not on this document (client/common/agent-panel.ts, panelOpen), its side and width
// (client/agent/layout.ts), and the page's zoom (client/viewer/zoom.ts), which the frame takes
// (client/inline/viewer-band.css, html.erga-zoomed).

import { layoutVars, load, NARROW, sideOf, windowView } from "../agent/layout";
import { pageDoc, panelOpen } from "../common/agent-panel";
import { keptZoom, PHONE, zoomPlace } from "../../shared/browser/zoom";
import { TOP_ROOM } from "../../shared/browser/top-room";

export default function viewerLayoutEarly(): void {
  try {
    const root = document.documentElement,
      body = document.body;
    const layout = load(localStorage);
    const view = windowView();
    const narrow = view.width < NARROW;
    const hasAgent = typeof window != "undefined" && !!window.ergaAgent;
    // (On a phone the agent starts closed: open, it covers the page. On resize after load, keep the user's open state.)
    const open = hasAgent ? window.ergaAgent!.open() : panelOpen(pageDoc()) && !narrow;
    const vars = layoutVars(layout, view, { agent: open });
    for (const k in vars) root.style.setProperty(k, `${Math.round(vars[k])}px`);
    body.classList.toggle("agent-open", open);
    body.classList.toggle("agent-right", sideOf(layout.order, "agent") == "right");
    body.classList.toggle("layout-narrow", narrow);
  } catch {}
  if (typeof window == "undefined" || !window.ergaAgent)
    try {
      // (Within the zoom's limits, whatever the browser kept — first paint only, never clobber live zoom on resize.)
      // (Fit: the level it had last.)
      const meta = (name: string) => document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`)?.content;
      const z = keptZoom(localStorage.getItem(zoomPlace(meta("erga-doc")!, meta("erga-page")))).level;
      // (A phone keeps no level: client/viewer/zoom.ts.)
      if (z != 1 && !matchMedia(PHONE).matches) {
        // (As a column page, as most are: its 100% width, magnified around its middle, its top under the bars below
        // 100%: shared/browser/zoom.ts.)
        const s = document.documentElement.style;
        s.setProperty("--erga-zoom", String(z));
        s.setProperty("--erga-lay-w", "1");
        s.setProperty("--erga-x", `${((1 - z) / 2) * 100}%`);
        s.setProperty("--erga-lay-h", String(Math.min(1, z)));
        if (z < 1) s.setProperty("--erga-y", `${TOP_ROOM * (1 - z)}px`);
        document.documentElement.classList.add("erga-zoomed");
      }
    } catch {}
}
