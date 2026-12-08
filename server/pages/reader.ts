// A document's page, as everyone sees it: one frame on the viewer (pages/viewer.ts), which holds the page on the
// document's own pages origin (documents/pages-origin.ts), served with the source marks the editor needs
// (shared/page-html.ts). It loads once: reading it, and editing it. Going into the editor loads room sync into the
// page itself (page-runtime/room/frame.ts, pinned by its integrity), and with it, where the page takes typing, the text
// editor (templates/shared/text/ui/text.ts); going back out stops them, and the page stays as it is, its scripts and media carrying on.
//
// This script goes into the page first (before the page's own), and tells the viewer by postMessage what it needs:
// where the page is scrolled to and where the pointer is (the fade), its background (the band and the canvas around
// the frame), its steps, and which of the document's pages it shows. It follows the viewer's asks (a
// step, a step's picture, the editor), and sends links that leave the document to the viewer, which opens them.
//
// What it sends is the page's own word: the page's scripts can send the same (the viewer checks every message as
// coming from the page). It sends nothing secret, and to the viewer's origin only. The page's origin holds nothing but
// this one document: that's the boundary (PAGE_SANDBOX).

import { pageOf, type ReaderConfig } from "../../shared/page-html.ts";
import { asset, frameScripts } from "./assets.ts";
import { inlineCall } from "./inline.ts";
import { jsonInScript } from "../../shared/html.ts";

/** The page's problems, from before its first script (page-runtime/inline/page-problems.ts). */
const PROBLEM_WATCH = inlineCall("page-problems");
/** The text guard, while the editor is on the page (page-runtime/inline/page-text-guard.ts). */
const TEXT_GUARD = inlineCall("page-text-guard");
/** ergaEditor, for the page's own script (page-runtime/inline/page-editing-api.ts). */
const EDITING_API = inlineCall("page-editing-api");

/**
 * What a document's page may do in its frame, for readers and editors alike.
 *
 * allow-same-origin stays, with allow-scripts: the page keeps its pages origin, which holds nothing but this one
 * document, and the editor's half reaches into it there (typing and carets). So the page's script can remove its own
 * sandbox: Chrome warns about that, rightly, and it changes nothing. The boundary is the origin: the page can't reach
 * the app's origin, its cookies or another document's origin, and the viewer (viewer.ts, client/shell/page-frame.ts) treats every
 * message from it as the page's own. Its own storage is its own, as on any site.
 *
 * allow-downloads: a page gives the person a file that it made (a paper's PDF: templates/shared/typeset.js), as any
 * site can. Without it, every browser drops the file without a word.
 */
export const PAGE_SANDBOX = "allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-downloads";

/** What a reader's page may do beyond its sandbox: nothing. */
export const PAGE_ALLOW = "autoplay 'none'; fullscreen 'none'";

/**
 * What an editor's page may do beyond its sandbox: autoplay, for the agent's page_input (it gives no activation of its
 * own, so the page's media plays on the tab's). Never full screen: the agent can't use it, and a page in full screen
 * could pass for Erga. (The frame is the same one viewing and editing: what it may do is decided as the viewer loads,
 * opened in the editor or not.)
 */
export const EDITOR_ALLOW = "autoplay; fullscreen 'none'";

/** The script, as text (page-runtime/reader/reader.ts). */
export const readerScript = (config: ReaderConfig) => inlineCall("reader", config);

/** The live log's watch, from the page's first moment (page-runtime/inline/page-live-watch.ts). */
const LIVE_WATCH = inlineCall("page-live-watch");

/**
 * Erga's one inline script of a page: the reader and the problem watch for every viewer and editor, plus — for whoever
 * may edit — the scripts the editor needs from the page's first moment (its live log, the text guard, ergaEditor), in
 * that order. Each in a try of its own: one that throws never keeps the next from the page, and its error still shows
 * (thrown again, in a task of its own).
 */
const bootScript = (calls: string[]) => calls.map((call) => `try{${call}}catch(e){setTimeout(()=>{throw e})}`).join("");

/**
 * A page of the document as its pages origin serves it: its HTML as written with, first in its <head>, Erga's one
 * inline script (bootScript); for whoever may edit, before it, the editor's half's integrity (an import map: the
 * browser checks each of its modules against it, and it must come before any module loads). No typeface: a page
 * links the ones it uses (/erga/erga.css), and the editor brings its controls' own when it starts
 * (page-runtime/room/frame.ts).
 */
export function readerPage(
  html: string,
  o: { shell: string; prefix: string; address: string; src: string; editor: boolean; worker: boolean; parentFetch?: boolean }
): string {
  // Room sync loads with the pencil, and the text editor with it unless the page has an editor of its own: the page's
  // script says so as it runs (ergaEditor.register), which only the page knows (page-runtime/reader/reader.ts, load).
  const editor = o.editor ? frameScripts() : undefined;
  // Keep `prefix` immediately before `src` so shared/page-html.ts `pageAgain` updates `src` cleanly.
  const reader = readerScript({
    shell: o.shell,
    prefix: o.prefix,
    src: o.src,
    address: o.address,
    worker: o.worker,
    ...(o.parentFetch ? { parentFetch: true } : {}),
    ...(editor ? { editor } : {}),
  });
  const head =
    (editor ? `<script type="importmap" data-erga>${jsonInScript({ imports: {}, integrity: editor.map })}</script>` : "") +
    `<script data-erga>${bootScript(editor ? [reader, PROBLEM_WATCH, LIVE_WATCH, TEXT_GUARD, EDITING_API] : [reader, PROBLEM_WATCH])}</script>` +
    `<script type="module" src="${asset("clipboard.js")}" crossorigin data-erga></script>`;
  return pageOf(html, head);
}

/** The version of what the pages origin puts in a page: this script's and the editor's build's (frame.js, text.js and clipboard.js name it). */
export const readerVersion = () =>
  versionOf(
    readerScript({ shell: "", prefix: "", src: "", address: "", worker: true }) +
      PROBLEM_WATCH +
      TEXT_GUARD +
      EDITING_API +
      LIVE_WATCH +
      asset("frame.js") +
      asset("text.js") +
      asset("clipboard.js") +
      asset("inter.css")
  );

/** A digest of text (FNV-1a), which changes whenever it does. */
const versionOf = (text: string) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
};
