// The viewer's scripts and styles (documents/view.ts puts them on the page): the band
// above the document, the editor's boot, the steps, the glass bars and their buttons.
//
// The document's page is in the viewer's frame (#frame), on the document's own pages
// origin (pages/reader.ts tells this page what it needs from inside it), for readers and
// editors alike. Going into the editor loads the editor's half into that same page
// (editBoot, client/shell/main.ts, client/shell/page-frame.ts): the page loads once. Every script here
// hears the frame through `ergaFrames` (framesScript).

import { FAVICON_LINK } from "../../shared/logo/logo.ts";
import { WEB_APP_HEAD } from "../../shared/logo/web-app.ts";
import { viewerTitle } from "../../document/model/pages.ts";
import { headUrl, type PageHead } from "../../shared/page-head.ts";
import type { Session } from "../platform.ts";
import { asset, assetScripts, editorShell, styleTag } from "./assets.ts";
import { inlineCall, inlineFunction, inlineScript, inlineStyle } from "./inline.ts";
import { crumbsFont, link } from "./chrome.ts";
import { barsHtml, BARS_STYLE } from "./bars.ts";
import { agentPanel } from "./agent.ts";
import { esc } from "../../shared/html.ts";
import { EDITOR_ALLOW, PAGE_ALLOW, PAGE_SANDBOX } from "./reader.ts";
import { NEW_DOC_STYLE } from "./templates.ts";
import { scratchSave } from "./scratch.ts";

/** The viewer's pencil (Edit, the editor at `href`), blue while editing: also a published site's. */
export const editButton = (href: string, editing: boolean) =>
  `<a href="${esc(href)}" class="erga-view-button erga-edit-button" id="btn-edit" aria-label="Edit" aria-pressed="${editing}" data-tip="Edit  ⌘⇧E"><svg viewBox="0 0 24 24" aria-hidden="true"><g transform="translate(12 12) scale(1.0512) translate(-11.885 -13.365)" stroke-width="1.5221"><g transform="translate(0 1.25)"><path d="M4.75 19.25l1-4L15.6 5.4a1.4 1.4 0 0 1 2 0l1 1a1.4 1.4 0 0 1 0 2L8.75 18.25zM13.75 7.25l3 3"/></g></g></svg></a>`;

/** What a page kept for its reload (client/live/restore.ts, RESTORE_KEY: the same, which tests/unit/client/restore-key.test.ts checks). */
export const RESTORE_KEY = "erga:live:restore";

/** The editor's shell, inert in the page until someone edits: its styles, then its controls. */
export const shellTemplate = () => {
  const s = editorShell();
  return `<template id="erga-shell"><style>${s.style}</style>${s.body}</template>`;
};

/** For whoever may edit, at the top of a document's page: the editor's start, at ?edit as the page parses (client/inline/viewer-editing-head.ts). */
export const editingHead = () => inlineCall("viewer-editing-head", assetScripts("page.js"), RESTORE_KEY);

/** The editor's layout as this browser keeps it, as the page's body starts (client/inline/viewer-layout-early.ts). */
export const LAYOUT_EARLY = inlineCall("viewer-layout-early");

/** The same, viewing, for someone with an agent: the agent, the page and the bars where the editor has them, from the
 *  first frame; again each time the agent opens or closes (window.ergaLayoutEarly: client/inline/agent-toggle.ts). */
const AGENT_LAYOUT = `window.ergaLayoutEarly = ${inlineFunction("viewer-layout-early")}; ergaLayoutEarly();`;

/** ... and as its body starts: editing from the first frame, with the editor's controls and layout (client/inline/viewer-editing-body.ts). */
export const EDITING_BODY = inlineCall("viewer-editing-body");

/** The frame's address, with the page's place (#3), and opened with ?edit the editor's half (client/inline/viewer-frame-src.ts). */
export const frameSrc = (editing: boolean) => inlineCall("viewer-frame-src", editing);

/** The document's frame and the address with ?edit or without, for every script on the page (client/inline/viewer-frames.ts). */
export const framesScript = (pages: string) => inlineCall("viewer-frames", pages);

/**
 * The band at the top of a document's page (viewDocument), where the
 * controls are: the document's frame starts below it, so they never cover
 * the document, and it takes the document's own background, so it reads as
 * part of the page: its colour, and over that its gradient or image
 * (.erga-canvas, which has the frame's box; client/viewer/band.ts paints it). --band-h is the controls' row
 * (34px, at max(12px, the notch)) and a 10px gap; the editor's client/styles/editor.css
 * keeps the frame there too. Until the frame says, the colour
 * is the one this document had last time on this browser, and the
 * controls' tone (light or dark text) with it.
 */
export const BAND_STYLE = inlineStyle("viewer-band");

/** The page's own files of Erga's that don't load: Live.missed recovers them (client/inline/own-files.ts). */
const OWN_FILES = inlineCall("own-files");

/** Sets the band's colour (ergaBand(id, colour)), or the one remembered for document `id` (ergaBand(id)): client/inline/viewer-band-head.ts. */
export const BAND_HEAD = inlineCall("viewer-band-head");

const zoomItem = (l: number | "fit") =>
  `<button type="button" role="menuitemradio" aria-checked="false" data-level="${l}">${l == "fit" ? "Fit" : `${Math.round(l * 100)}%`}</button>`;
/** The levels the zoom menu offers. */
const ZOOM_LEVELS = [0.5, 0.75, 0.9, 1, 1.25, 1.5, 2];

/**
 * The zoom's menu (client/viewer/zoom.ts), which the level opens: in the bar (#btn-zoom), or on a phone in the
 * corner (#zoom-pill), while the document is zoomed: 100%, Fit, then the levels. And what a screen reader hears of
 * each level.
 */
const ZOOM_PARTS = `<div class="erga-new-menu zoom-menu" id="zoom-menu" role="menu" aria-label="Zoom" hidden><div class="zm-list">${zoomItem(1)}${zoomItem("fit")}</div><hr class="erga-new-sep"><div class="zm-list">${ZOOM_LEVELS.map(zoomItem).join("")}</div></div><button type="button" class="zoom-pill" id="zoom-pill" aria-haspopup="menu" aria-controls="zoom-menu" aria-expanded="false" hidden></button><p class="zm-said" id="zoom-said" aria-live="polite"></p>`;

/**
 * Export menu (client/viewer/export.ts), opened from #btn-export in the top bar: each item named for what it does (the
 * first opens the system's print dialog, where a PDF is one choice; the second downloads), and Print's key only where a
 * keyboard is likely (client/inline/bars.css hides a menu's keys under a finger alone).
 */
const exportParts = (docId: string, session: Session | null) =>
  `<div class="erga-new-menu export-menu" id="export-menu" role="menu" aria-label="Export" hidden>` +
  `<button type="button" class="ex-item" role="menuitem" data-export="pdf">` +
  `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 9V4.5h11V9"/><rect x="4.5" y="9" width="15" height="7.5" rx="1.5"/><path d="M7.5 14h9v5.5h-9z"/></svg>` +
  `<b>Print or save as PDF</b><kbd class="ex-key">⌘P</kbd>` +
  `<span>Opens the print dialog for this page, without Erga's bars</span>` +
  `</button>` +
  `<a class="ex-item" role="menuitem" data-export="zip" href="${esc(link(`/d/${docId}/export.zip`, session))}" download>` +
  `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 7.5A1.5 1.5 0 0 1 6 6h4l2 2h6a1.5 1.5 0 0 1 1.5 1.5v8A1.5 1.5 0 0 1 18 19H6a1.5 1.5 0 0 1-1.5-1.5z"/><path d="M12 10.5v5M9.8 13.5 12 15.7l2.2-2.2"/></svg>` +
  `<b>Download as ZIP</b>` +
  `<span>Every page and its files, to open offline</span>` +
  `</a></div>`;

/** The controls and the breadcrumbs on the band (client/inline/viewer.css). */
export const VIEW_STYLE = `<style>${inlineStyle("viewer")}</style>`;

/**
 * The viewer's page around a document's frame (documents/view.ts decides what goes in: who may edit, the frame's address
 * with its token, the metas), in two parts: `before` ends with the frame, `after` before </body>. The document shows in
 * the frame, on its pages origin; editing is loaded into it (editBoot) only when someone goes into it, by the pencil or
 * at ?edit (`editing`: opened so).
 */
export function viewerPage(o: {
  title: string;
  titleSet: boolean;
  /** The page's head's details, from its own <head> (shared/page-head.ts). */
  head: PageHead;
  /** The page's file, which the head's relative addresses are relative to. */
  file: string;
  /** Same-origin base for the viewer tab's favicon (`/d/<id>/doc/` signed in, `/<owner>/<slug>/` public; ends in "/"). */
  iconFiles: string;
  /** Pass-free public base for `og:image` (`https://<host>/<owner>/<slug>/`; ends in "/"). */
  imageFiles: string;
  docId: string;
  pages: string;
  meta: string;
  session: Session | null;
  editable: boolean;
  /** The person's agent: everyone signed in who may open the document has theirs (documents/view.ts). */
  agent: boolean;
  editing: boolean;
  /** Your own copy's address: the New menu's last item. */
  clone: string;
  /** The pencil, for whoever may edit (editButton), else nothing. */
  edit: string;
  /** Who you are (server/pages/account-menu.ts, accountHtml): at the right of the buttons' bar. */
  corner: string;
  /**
   * The version the page shows, for someone signed in: it follows each change (client/viewer/live.ts). In a meta,
   * never in a script: the page's build (server/live.ts) is its scripts, and one that changed reloads an open editor.
   */
  live?: string;
  /** Someone who may comment and not edit: who they are, for the comments on the page (client/viewer/comment.ts). */
  commenter?: { user: string; name: string; color: string; avatar?: string };
  /**
   * For someone signed in: the document's address (its crumb always opens its file tree:
   * client/viewer/tree.ts).
   */
  tree?: { address: string };
  /** A scratch document, for its owner, who may save it: unsaved, it goes `hours` after it's made (null: never). */
  scratch?: { hours: number | null };
}): { before: string; after: string } {
  // Opened with ?edit, for whoever may edit: the page is the editor's from its first moment (editingHead, EDITING_BODY),
  // the page in the frame starts on its half of the editor at once (frameSrc), and the editor's files are fetched as the
  // page parses, rather than one after another once its script runs (editBoot).
  const editing = o.editable && o.editing;
  const opening = o.editable ? `${shellTemplate()}<script>${editingHead()}</script>` : "";
  const editingBody = o.editable ? `<script>${EDITING_BODY}</script>` : "";
  // The app's stylesheet (the agent's panel and the editor's shell). In the page's HTML, the scripts after it wait for it:
  // someone who reads gets it from a script (client/inline/viewer-style.ts), so the document's frame starts at once, and
  // the editor's parts after the frame.
  const style = !(o.agent || o.editable)
    ? ""
    : editing
      ? styleTag()
      : `<link rel="preload" as="style" href="${asset("style.css")}">${inlineScript("viewer-style", asset("style.css"))}`;
  // The page on its own origin, connected to from the start; it may play media only on the editor's say (EDITOR_ALLOW).
  const frame = `<iframe id="frame" class="erga-view" title="${esc(o.title)}" sandbox="${PAGE_SANDBOX}" allow="${editing ? EDITOR_ALLOW : PAGE_ALLOW}"></iframe>`;
  // The band above the document (and, editing, the room the agent opens) takes the page's background: remembered from this
  // document's last visit, before anything has loaded, then as the frame tells it (client/viewer/band.ts). With none remembered, the
  // page waits for its own (BAND_WAIT).
  const backdrop = `<script>${BAND_HEAD}ergaBand(${JSON.stringify(o.docId)});${BAND_WAIT}</script>`;
  const viewerPreloads = assetScripts("viewer.js")
    .map((href) => `<link rel="modulepreload" href="${href}">`)
    .join("");
  const session = o.session;
  const before = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">
${headTags(o.head, o.title, o.titleSet, o.file, o.iconFiles, o.imageFiles, !!o.session)}
<link rel="preconnect" href="${esc(o.pages)}">${viewerPreloads}
<meta name="erga-doc" content="${esc(o.docId)}">
${o.meta}<script>${framesScript(o.pages)}${OWN_FILES}</script>${backdrop}${crumbsFont(session, true)}${style}<style>${BAND_STYLE}</style>${editing ? opening : ""}
<body>${o.agent ? `<script>${AGENT_LAYOUT}</script>` : ""}${editing ? editingBody : ""}
<div class="erga-canvas" aria-hidden="true"><div></div></div>${frame}<script>${frameSrc(editing)}</script>`;
  const bars = barsHtml({
    session,
    title: o.title,
    tree: !!o.tree,
    full: true,
    edit: o.edit,
    clone: o.clone,
    corner: o.corner,
    editor: o.editable,
  });
  const viewerConfig = {
    iconBase: o.iconFiles,
    ...(o.editable
      ? { edit: { scripts: assetScripts("page.js"), built: { "editor.html": asset("editor.html"), "frame.js": asset("frame.js") } } }
      : {}),
    ...(o.commenter ? { commenter: o.commenter } : {}),
    ...(o.tree && session
      ? {
          tree: {
            script: asset("pages-tree.js"),
            address: o.tree.address,
            query: session.as ? `?user=${encodeURIComponent(session.as)}` : "",
          },
        }
      : {}),
  };
  const viewerScript = `<script id="erga-viewer" type="module" src="${asset("viewer.js")}" data-config="${esc(JSON.stringify(viewerConfig))}"></script>`;
  // The bars' sheets come before the bars. After them, a slow page painted the bars without them first, and their own
  // transitions then moved the bars into place (the buttons' bar from 14px to 8px from the edge, your avatar by 2px).
  const after = `
${editing ? "" : opening + editingBody}${VIEW_STYLE}${NEW_DOC_STYLE}${BARS_STYLE}${bars}${o.agent ? agentPanel(session) : ""}${o.scratch ? scratchSave(o.docId, o.scratch.hours) : ""}${ZOOM_PARTS}${exportParts(o.docId, session)}${o.live ? `<meta name="erga-ver" content="${esc(o.live)}">` : ""}${viewerScript}
`;
  return { before, after };
}

/**
 * The viewer's own head, from the page's: the tab's title (viewerTitle), its icon (Erga's,
 * unless the page names one), and what a link's preview reads (description, og:*). The page is in a frame, so a browser
 * and a link's preview see only these. `erga-title` is the document's title, with its override flag
 * (client/viewer/nav.ts follows the page's head as it changes).
 */
function headTags(
  head: PageHead,
  docTitle: string,
  titleSet: boolean,
  file: string,
  iconFiles: string,
  imageFiles: string,
  signedIn: boolean
): string {
  const title = viewerTitle(file, head, docTitle, titleSet);
  const icon = head.icon ? headUrl(head.icon, file, iconFiles) : null;
  const image = head.image ? headUrl(head.image, file, imageFiles) : null;
  return [
    `<title>${esc(title)}</title>`,
    `<meta name="erga-title" content="${esc(docTitle)}" data-set="${titleSet}">`,
    icon ? `<link rel="icon" href="${esc(icon)}">` : FAVICON_LINK,
    ...(signedIn ? [WEB_APP_HEAD] : []),
    `<meta property="og:title" content="${esc(title)}">`,
    ...(head.description
      ? [
          `<meta name="description" content="${esc(head.description)}">`,
          `<meta property="og:description" content="${esc(head.description)}">`,
        ]
      : []),
    ...(image ? [`<meta property="og:image" content="${esc(image)}">`, `<meta name="twitter:card" content="summary_large_image">`] : []),
  ].join("\n");
}

/** With no colour remembered for the document, its page waits out of sight for the band's own (client/inline/viewer-band-wait.ts). */
export const BAND_WAIT = inlineCall("viewer-band-wait");
