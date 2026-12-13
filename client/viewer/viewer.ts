// The viewer's post-frame behaviour on a document's page (server/pages/viewer.ts): one cached module for the bars,
// a drag that selects text, page navigation, the Document LLM API, the band and canvas, full screen, zoom, going into the editor, comments,
// the pages tree and live reloads.

import { decodeFromPage } from "../../contracts/page/messages";
import { isMac } from "../../shared/browser/app-keys";
import { mountBars } from "../common/bars";
import type { LlmOp } from "../../contracts/page/llm";
import { llmFetch } from "../common/page-llm";
import { watchViewport } from "../../shared/browser/viewport";
import { keepOffline, rememberOrigin } from "../../shared/browser/offline";
import { mountBand } from "./band";
import { mountComment, type Commenter } from "./comment";
import { mountEditBoot } from "./edit-boot";
import { mountExport } from "./export";
import { mountFind } from "./find";
import { mountFull } from "./full";
import { mountHeader } from "./header";
import { viewerLive } from "./live";
import { mountNav } from "./nav";
import { mountTree } from "./tree";
import { mountZoom } from "./zoom";

export interface ViewerConfig {
  iconBase?: string;
  edit?: { scripts: string[]; built: Record<string, string> };
  commenter?: Commenter;
  tree?: { script: string; address: string; query: string };
}

function mountViewerBars(): void {
  mountBars(document, document.body);
  // Print (⌘P; Ctrl+P off a Mac): the page in the frame prints itself, whole and without Erga's bars (reader.ts).
  window.addEventListener("keydown", (e) => {
    if (!(isMac ? e.metaKey : e.ctrlKey) || e.shiftKey || e.altKey || e.key.toLowerCase() != "p") return;
    e.preventDefault();
    ergaFrames.send({ type: "erga-print" });
  });
}

function mountLlm(doc: string): void {
  // Signed out: the page's token, for a page whose owner lets all viewers call its model.
  const token = document.querySelector<HTMLMetaElement>('meta[name="erga-llm-token"]')?.content || undefined;
  window.addEventListener("message", async (e) => {
    if (!ergaFrames.from(e)) return;
    const m = decodeFromPage(e.data);
    if (m?.type != "erga-llm") return;
    const answer = await llmFetch(doc, { ...m.raw, op: m.op } as LlmOp, ergaPageAddress() + location.search + location.hash, token);
    ergaFrames.send({ type: "erga-llm-answer", id: m.id, answer });
  });
}

/**
 * A drag that selects text in this window (an agent's message). The page's frame is in a process of its own: over it,
 * the frame takes the pointer and its release, so the drag has no end here. While the button is down the frame takes
 * no pointer (.shell-selecting: client/inline/viewer.css). And a press in the page clears what is selected here, as a
 * press in this window does.
 */
function mountSelect(): void {
  const body = document.body;
  const end = () => body.classList.remove("shell-selecting");
  window.addEventListener(
    "pointerdown",
    (e) => {
      if (e.button == 0 && e.pointerType == "mouse" && getComputedStyle(e.target as Element).userSelect != "none")
        body.classList.add("shell-selecting");
    },
    true
  );
  window.addEventListener("pointerup", end, true);
  window.addEventListener("pointercancel", end, true);
  window.addEventListener("blur", () => {
    end();
    if (document.activeElement?.id == "frame") getSelection()?.removeAllRanges();
  });
}

export function mountViewer(): void {
  const el = document.getElementById("erga-viewer");
  const config: ViewerConfig = el?.dataset.config ? JSON.parse(el.dataset.config) : {};
  const docId = document.querySelector<HTMLMetaElement>('meta[name="erga-doc"]')?.content ?? "";

  watchViewport();
  window.addEventListener("resize", () => {
    // (Until the agent's script has the layout, client/agent/layout.ts; a page without that script, for good.)
    if (!window.ergaLayout) window.ergaLayoutEarly?.();
  });
  mountViewerBars();
  mountHeader();
  mountSelect();
  mountNav(config.iconBase);
  mountLlm(docId);
  mountBand();
  mountFull();
  mountZoom();
  mountExport();
  mountFind();
  if (config.edit) mountEditBoot(config.edit.scripts, config.edit.built);
  if (config.commenter) mountComment(`/d/${docId}`, config.commenter);
  if (config.tree) {
    rememberOrigin(ergaFrames.pages);
    void keepOffline(location.href);
    mountTree(config.tree.script, docId, config.tree.address, config.tree.query);
  }
  if (document.querySelector('meta[name="erga-ver"]')) viewerLive(`/d/${docId}`);
  // If the page in the frame was up before this module loaded, ask it to send its band, canvas, seat, head and zoom state again.
  ergaFrames.send({ type: "erga-sync" });
}

if (typeof document != "undefined") mountViewer();
