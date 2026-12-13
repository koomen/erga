// ... and as its body starts: opened with ?edit, editing from the first frame, with the editor's controls (inert, and
// out of sight until its code is in: client/viewer/edit-boot.ts) and its layout (viewer-layout-early.ts), unmoving until
// it's ready; reloaded in the editor, shown as they were (viewer-editing-head.ts).
//
// Trap: a part kept across a reload is markup, and a release can change the bars' markup (the breadcrumbs lost
// erga › Documents ›). Put back over the new release's, the old one showed in the browser's own type and colours: the
// new release's styles had no rules for it any more. The parts go back only where the server made each in the same
// shape (`ergaMade`: its elements, ids and classes, which the styles go by), else the editor opens as at ?edit (once
// per release that changes the bars, its look may show for a frame before that).

import viewerLayoutEarly from "./viewer-layout-early";

/** The bars' parts that the editor fills in as it starts, and keeps across a reload (client/shell/main.ts). */
const PARTS = ["nav-documents", "people", "btn-documents", "btn-edit", "me"];
/** A part's shape: each of its elements, with its id and classes. */
const shape = (el: Element) =>
  [el, ...el.querySelectorAll("*")].map((e) => `${e.tagName}#${e.id}.${e.getAttribute("class") ?? ""}`).join(" ");

export default function viewerEditingBody(): void {
  // Right after the bars (server/pages/bars.ts), before any script changes them: each part's shape as the server made
  // it, then, reloaded in the editor, the kept ones, if the server made each of them in the same shape.
  window.ergaRestoreParts = () => {
    const made: Record<string, string> = (window.ergaMade = {});
    for (const id of PARTS) {
      const el = document.getElementById(id);
      if (el) made[id] = shape(el);
    }
    const kept = Object.entries(window.ergaRestored?.parts ?? {});
    // (Another release's: the editor opens as it does at ?edit, its parts filled in as it starts.)
    if (kept.some(([id, k]) => k.made != made[id])) {
      window.ergaRestored = undefined;
      document.body.classList.remove("erga-restored", "erga-editor-ready", "no-motion");
      return;
    }
    for (const [id, k] of kept) {
      const t = document.createElement("template");
      t.innerHTML = k.html;
      const was = document.getElementById(id),
        now = t.content.firstElementChild;
      if (was && now?.id == id) was.replaceWith(now);
    }
  };
  window.ergaControls = () => {
    let wrap = document.getElementById("erga-editor");
    if (wrap) return wrap;
    wrap = Object.assign(document.createElement("div"), { id: "erga-editor", inert: true });
    for (const el of (document.getElementById("erga-shell") as HTMLTemplateElement).content.children)
      if (el.tagName != "STYLE") wrap.append(document.importNode(el, true));
    document.body.append(wrap);
    return wrap;
  };
  if (!ergaEditAddress()) return;
  document.body.classList.add("erga-editing");
  const r = window.ergaRestored;
  ergaControls();
  viewerLayoutEarly();
  if (!r) return;
  document.body.classList.add(...r.body, "erga-restored", "erga-editor-ready", "no-motion");
}
