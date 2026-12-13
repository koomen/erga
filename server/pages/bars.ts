// The header of every page Erga serves: two glass bars at the top (client/inline/bars.css), the same on a document's
// page (the viewer and the editor), a published site, Documents, Settings, the admin pages, sign-in and the error pages.
// Upper left the breadcrumbs (erga › where you are); upper right the page's quick actions, then your avatar and its
// menu. Each bar is one element, viewing and editing: the editor's own parts of it are in it for whoever may edit, out
// of sight until they edit (client/inline/viewer.css).

import { WORDMARK } from "../../shared/logo/logo.ts";
import type { Session } from "../platform.ts";
import { esc } from "../../shared/html.ts";
import { appPage, type Crumb, link } from "./chrome.ts";
import { html, NO_STORE } from "../http.ts";
import { inlineScript, inlineStyle } from "./inline.ts";
import { ACCOUNT_SLOT } from "./account-menu.ts";
import { agentPanel } from "./agent.ts";

/** Connect an agent's icon, as the editor's (client/editor.html, #btn-agent-share): a robot drawn on Share's person (EDIT_GROUP's #btn-share), its head, body and plus in the same places. */
export const AGENT_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><g transform="translate(12 12) scale(1.0714) translate(-12.5 -12)" stroke-width="1.4933"><rect class="head" x="6" y="5" width="7" height="7" rx="2"/><path d="M9.5 5V3.6"/><circle cx="9.5" cy="2.9" r=".95" fill="currentColor" stroke="none"/><circle cx="8.1" cy="8.5" r=".85" fill="currentColor" stroke="none"/><circle cx="10.9" cy="8.5" r=".85" fill="currentColor" stroke="none"/><path class="body" d="M3.5 19v-2.5a2.5 2.5 0 0 1 2.5-2.5h7a2.5 2.5 0 0 1 2.5 2.5V19"/><path class="plus" d="M18.5 8v6M15.5 11h6"/></g></svg>`;

/** Connect an agent, as the editor's (client/editor.html, #btn-agent-share): its dialog (client/common/connect-dialog.ts), with the bridge's and the MCP prompt for anyone who can read the page, and a prompt with a token for someone signed in. */
export const AGENT_SHARE_BUTTON = `<button type="button" class="erga-view-button erga-agent-share" aria-label="Connect an agent" data-tip="Connect an agent">${AGENT_ICON}</button>`;

/** Documents, as the editor's (client/editor.html, #btn-documents), at `href`: for someone signed in who has documents. */
export const documentsButton = (href: string) =>
  `<a href="${esc(href)}" class="erga-view-button erga-documents-button" draggable="false" aria-label="Documents" data-tip="Documents"><svg viewBox="0 0 24 24" aria-hidden="true"><g stroke-width="1.5"><rect x="4.75" y="4.75" width="5.75" height="5.75" rx="1.25"/><rect x="13.5" y="4.75" width="5.75" height="5.75" rx="1.25"/><rect x="4.75" y="13.5" width="5.75" height="5.75" rx="1.25"/><rect x="13.5" y="13.5" width="5.75" height="5.75" rx="1.25"/></g></svg></a>`;

/** The default homepage (/_home: document/model/names.ts), at `href`: on Documents, in the Documents button's place. */
export const homeButton = (href: string) =>
  `<a href="${esc(href)}" class="erga-view-button erga-home-button" draggable="false" aria-label="Home page" data-tip="Home page"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.75 10.5 12 4.75l7.25 5.75v8a1 1 0 0 1-1 1h-4v-5.5h-4.5v5.5h-4a1 1 0 0 1-1-1z"/></svg></a>`;

/** The bars' look (client/inline/bars.css). */
export const BARS_STYLE = `<style>${inlineStyle("bars")}</style>`;

/** The caret between two steps: outside both, so a step's hover, focus ring and click are its word's alone. */
const SEP = `<span class="erga-sep" aria-hidden="true">›</span>`;
/** A caret that shows only while someone edits (client/inline/viewer.css, .edit-only). */
const SEP_EDIT = `<span class="erga-sep edit-only" aria-hidden="true">›</span>`;

/**
 * The breadcrumbs' bar: the wordmark, then each step (`steps`, made already), a caret before each. The wordmark goes
 * to your documents at `home` (someone signed out: to its homepage). There is one bar, viewing and editing (.chrome,
 * .chrome-nav and the ids: the editor's names for it and its parts). `editor`: with the editor's own title too.
 */
const crumbsBar = (session: Session | null, home: string, steps: string[], editor = false, editOnly = false, last = "", grip = "") =>
  `<nav class="erga-crumbs erga-bar erga-bar-l${editor ? ' chrome chrome-nav" id="nav-documents' : ""}" aria-label="Breadcrumbs">${grip}<a class="erga-brand${editor ? ' nav-brand" id="nav-brand' : ""}" href="${esc(link(`${home}${session ? "/documents" : "/"}`, session))}" draggable="false"><span>${WORDMARK}</span></a>${steps.map((s) => (editOnly ? SEP_EDIT : SEP) + s).join("")}${editor ? (editOnly ? SEP_EDIT : "") + EDITOR_TITLE : ""}${last}</nav>`;

/** The breadcrumbs fit their room from the first paint, on a document's page (client/inline/crumbs.ts): after the bars. */
const CRUMBS_FIT = inlineScript("crumbs");

/** The caret of the crumb that opens the document's pages. */
const CARET = `<svg class="erga-caret" viewBox="0 0 24 24" aria-hidden="true"><path d="m8 10 4 4 4-4"/></svg>`;

/**
 * The last crumb, out of sight until the frame shows a page of the document other than its own: that page's name. Where
 * the document's pages open (`tree`), they open from it, as from the document's crumb on its own page.
 */
const subCrumb = (tree: boolean) =>
  `<span class="erga-sep erga-sub-sep" aria-hidden="true" hidden>›</span>${
    tree
      ? `<button type="button" class="erga-sub erga-tree-btn" aria-current="page" aria-expanded="false" aria-controls="erga-tree" hidden><span></span>${CARET}</button>`
      : `<span class="erga-sub" aria-current="page" hidden><span></span></span>`
  }`;

/**
 * The editor's title, in the place of the page's own while someone edits (client/inline/viewer.css): it opens the
 * document's pages, where the document is renamed too (client/shell/naming.ts).
 */
const EDITOR_TITLE = `<button type="button" class="nav-title" id="doc-title" aria-haspopup="dialog" aria-expanded="false" aria-controls="pages" hidden><span id="doc-title-text"></span><svg class="nav-caret" viewBox="0 0 24 24" aria-hidden="true"><path d="m8 10 4 4 4-4"/></svg></button>`;

/**
 * The buttons' bar: the quick actions (on a phone, they open out of the avatar), then who you are (`corner`). There is
 * one bar, viewing and editing (.chrome, .chrome-top: the editor's names for it, client/style.css). `editor`: the
 * editor's own parts of it, for whoever may edit, out of sight until they edit (client/inline/viewer.css): who else is
 * here, left of the bar, the save mark between them and the bar, and their own avatar's slot, which the editor fills
 * (client/shell/people.ts).
 */
const buttonsBar = (actions: string, corner: string, editor = false, save = editor, fold = false) =>
  `<div class="erga-view-buttons erga-bar erga-bar-r chrome chrome-top">${editor ? `<div class="people" id="people" aria-label="Who's here"></div>` : ""}${save ? SAVE_MARK : ""}${fold ? grip("Expand") : ""}<div class="quick" id="quick"><div class="quick-inner">${actions}</div></div><div class="me-slot">${corner}</div>${editor ? `<div class="me-slot" id="me" aria-label="You"></div>` : ""}${fold ? ACCOUNT_ARROW : ""}</div>`;

/**
 * The save mark, left of the buttons' bar and touching it, outside its glass: a gray circle that turns (saving; three
 * dots where the person asked for no motion), a gray check (saved) that fades away after a few seconds, or a red x (not
 * saved), and the card that says what failed (shared/browser/save-mark.ts draws it; its look: client/inline/bars.css).
 * Gone until the first save.
 */
const SAVE_MARK = `<div class="save-state gone" id="save-state" data-at="saved"><button type="button" class="save-mark" aria-label="Saved" aria-expanded="false" aria-controls="save-card"><svg viewBox="0 0 16 16" aria-hidden="true"><path class="save-check" d="m3.5 8.5 3 3 6-7"/><g class="save-ring"><circle class="save-track" cx="8" cy="8" r="5"/><path d="M8 3a5 5 0 0 1 5 5"/></g><g class="save-dots"><circle cx="3.5" cy="8" r="1.3"/><circle cx="8" cy="8" r="1.3"/><circle cx="12.5" cy="8" r="1.3"/></g><path class="save-x" d="m4.25 4.25 7.5 7.5m0-7.5-7.5 7.5"/></svg></button><div class="save-card" id="save-card" role="status"></div></div>`;

/** The document's zoom, right of Full screen: its level (100%, or Fit), which opens the zoom's menu (client/viewer/zoom.ts). */
const ZOOM_BUTTON = `<button type="button" class="erga-view-button icon-btn zoom-btn" id="btn-zoom" aria-haspopup="menu" aria-controls="zoom-menu" aria-expanded="false" aria-label="Zoom 100%" data-tip="Zoom">100%</button>`;

/** Export (Print / Save as PDF and Download as ZIP), right of Zoom: visible to all readers (client/viewer/export.ts). */
const EXPORT_BUTTON = `<button type="button" class="erga-view-button icon-btn erga-export-button" id="btn-export" aria-haspopup="menu" aria-controls="export-menu" aria-expanded="false" aria-label="Export" data-tip="Export"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4.5v10.5M8 11.5l4 4 4-4"/><path d="M5 17.5v1a1.5 1.5 0 0 0 1.5 1.5h11a1.5 1.5 0 0 0 1.5-1.5v-1"/></svg></button>`;

/** The editor's own page actions (Document settings, then Share): they fade in to the right of the pencil. */
const EDIT_GROUP = `<div class="edit-group" id="edit-group"><div class="edit-group-inner"><button type="button" class="icon-btn" id="btn-settings" aria-label="Document settings" data-tip="Document settings" aria-haspopup="dialog" aria-expanded="false" aria-controls="doc-settings"><svg viewBox="0 0 24 24" aria-hidden="true"><g transform="translate(12 12) scale(0.96) translate(-12 -11.55)" stroke-width="1.6667"><path d="M12.22 2.75h-.44a1.75 1.75 0 0 0-1.75 1.75v.16a1.75 1.75 0 0 1-.88 1.51l-.38.22a1.75 1.75 0 0 1-1.75 0l-.13-.07a1.75 1.75 0 0 0-2.39.64l-.22.38a1.75 1.75 0 0 0 .64 2.39l.13.09a1.75 1.75 0 0 1 .88 1.5v.45a1.75 1.75 0 0 1-.88 1.52l-.13.08a1.75 1.75 0 0 0-.64 2.39l.22.38a1.75 1.75 0 0 0 2.39.64l.13-.07a1.75 1.75 0 0 1 1.75 0l.38.22a1.75 1.75 0 0 1 .88 1.51v.16a1.75 1.75 0 0 0 1.75 1.75h.44a1.75 1.75 0 0 0 1.75-1.75v-.16a1.75 1.75 0 0 1 .88-1.51l.38-.22a1.75 1.75 0 0 1 1.75 0l.13.07a1.75 1.75 0 0 0 2.39-.64l.22-.39a1.75 1.75 0 0 0-.64-2.39l-.13-.07a1.75 1.75 0 0 1-.88-1.52v-.44a1.75 1.75 0 0 1 .88-1.52l.13-.08a1.75 1.75 0 0 0 .64-2.39l-.22-.38a1.75 1.75 0 0 0-2.39-.64l-.13.07a1.75 1.75 0 0 1-1.75 0l-.38-.22a1.75 1.75 0 0 1-.88-1.51V4.5a1.75 1.75 0 0 0-1.75-1.75Z"/><circle cx="12" cy="12" r="2.75"/></g></svg></button><button type="button" class="icon-btn" id="btn-share" aria-label="Share this page" data-tip="Share" aria-haspopup="dialog" aria-expanded="false" aria-controls="sharing"><svg viewBox="0 0 24 24" aria-hidden="true"><g transform="translate(12 12) scale(1.0714) translate(-12.5 -13.5)" stroke-width="1.4933"><g transform="translate(0 1.5)"><circle class="head" cx="9.5" cy="8.5" r="3.5"/><path class="body" d="M3.5 19c.6-3.2 3-5 6-5s5.4 1.8 6 5"/><path class="plus" d="M18.5 8v6M15.5 11h6"/></g></g></svg></button></div></div>`;

/**
 * A document's two bars, in the viewer and on a published site, as the editor's and in the same places: erga › Documents ›
 * the document (signed out: erga › the document; a published site: erga), and the buttons with who you are (`corner`).
 * Full screen only where there's a frame to fill the screen (`full`). The editor's own actions (Document settings,
 * Share) are folded into the pencil until someone edits, and open out to its right; someone who can't edit has Clone
 * (`clone`: their own copy) in the pencil's place. With more than one page, the title opens them
 * (the card after the bars: client/viewer/tree.ts). An agent sees no breadcrumbs.
 */
export function barsHtml(o: {
  session: Session | null;
  title: string | null;
  tree: boolean;
  full: boolean;
  edit: string;
  /** /new?from=<the document>: Clone, for someone with no pencil. */
  clone?: string;
  corner: string;
  /** The editor can open in this page: the bar has its parts too. */
  editor?: boolean;
}): string {
  const s = o.session;
  const mine = !!s && !s.agent;
  const tree = o.tree && !!s && o.title != null;
  const crumb = tree
    ? `<button type="button" class="erga-here erga-tree-btn" aria-expanded="false" aria-controls="erga-tree" aria-label="${esc(o.title ?? "")}: its pages"><span>${esc(o.title ?? "")}</span>${CARET}</button>`
    : `<span class="erga-here" aria-current="page"><span>${esc(o.title ?? "")}</span></span>`;
  const documents = (only = "") =>
    `<a class="erga-crumb${o.editor ? ` nav-back${only}" id="nav-back` : ""}" href="${esc(link("/documents", s))}">${o.editor ? "<span>Documents</span>" : "Documents"}</a>`;
  // (A published site has no steps; editing, the editor's own: Documents and its title, .edit-only.)
  const steps = o.title != null ? [...(mine ? [documents()] : []), crumb] : o.editor ? [documents(" edit-only")] : [];
  // A page of the document other than its own: its name, last, viewing and editing (client/viewer/nav.ts shows it).
  const sub = o.title != null ? subCrumb(tree) : "";
  const card = tree ? `<div id="erga-tree" class="erga-tree-card" role="dialog" aria-label="Pages" hidden></div>` : "";
  const editor = !!o.editor;
  // On a document's page each button has the id the editor knows it by (client/shell/), and its class there too
  // (.icon-btn, client/style.css): editing, it takes the editor's focus ring and its look while its menu is open.
  const id = (button: string, name: string) =>
    button.replace(/^<(button|a) /, `<$1 id="${name}" `).replace('class="erga-view-button', 'class="erga-view-button icon-btn');
  const pencil = o.edit
    ? o.edit.replace('class="erga-view-button', 'class="erga-view-button icon-btn')
    : o.clone
      ? cloneButton(o.clone)
      : "";
  const actions = `${o.full ? id(FULL_BUTTON, "btn-full") : ""}${ZOOM_BUTTON}${o.full ? EXPORT_BUTTON : ""}${pencil}${editor ? EDIT_GROUP : ""}${id(AGENT_SHARE_BUTTON, "btn-agent-share")}${mine ? id(documentsButton(link("/documents", s)), "btn-documents") : ""}`;
  return `${s?.agent ? "" : crumbsBar(s, "", steps, editor, o.title == null, sub, o.full ? grip("Collapse") : "")}${card}${buttonsBar(actions, o.corner, editor, editor, o.full)}${s?.agent ? "" : CRUMBS_FIT}`;
}

/** Clone, at `href` (/new?from=<id>, which asks someone signed out to sign in first): your own copy of the document. */
const cloneButton = (href: string) =>
  `<a href="${esc(href)}" class="erga-view-button erga-clone-button" draggable="false" aria-label="Clone" data-tip="Clone: your own copy"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8.75" y="8.75" width="10.5" height="10.5" rx="2"/><path d="M15.25 8.75v-2a2 2 0 0 0-2-2h-6.5a2 2 0 0 0-2 2v6.5a2 2 0 0 0 2 2h2"/></svg></a>`;

const grip = (action: "Collapse" | "Expand") =>
  `<button type="button" class="erga-grip" aria-label="${action} header" title="Drag ${action == "Collapse" ? "right" : "left"} or press Enter to ${action.toLowerCase()}"${action == "Expand" ? " hidden" : ""}><svg width="10" height="18" viewBox="0 0 10 18" aria-hidden="true"><path d="M2.5 3h0m0 6h0m0 6h0M7.5 3h0m0 6h0m0 6h0" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"/></svg></button>`;
const ACCOUNT_ARROW = `<button type="button" class="erga-view-button erga-account-arrow" aria-label="Account menu" aria-haspopup="true" hidden>${CARET}</button>`;

/** The viewer's Full screen button, as the editor's (client/editor.html, #btn-full): the page's frame fills the screen (client/viewer/full.ts), where it can. */
export const FULL_BUTTON = `<button type="button" class="erga-view-button erga-full-button" aria-label="Full screen" data-tip="Full screen"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4H5.5A1.5 1.5 0 0 0 4 5.5V9M15 4h3.5A1.5 1.5 0 0 1 20 5.5V9M20 15v3.5a1.5 1.5 0 0 1-1.5 1.5H15M9 20H5.5A1.5 1.5 0 0 1 4 18.5V15"/></svg></button>`;

/**
 * The header of the app's own pages (appPage: Documents, Settings, the admin pages, the start page, sign-in, the error
 * pages): erga › each step of `trail` (the last is this page, in a `here` tag: the admin
 * pages' is their <h1>), and the quick actions: the page's own (`actions`), Documents (`documents` puts
 * another button in its place: Documents itself has Home page there), then who you are. `save`: with the save mark left
 * of the buttons' bar, for a page whose settings save by themselves (the admin pages). Connect an agent is on every page, before
 * Documents (`share`: a page's own, as the admin pages' with its admin token). The account corner goes in `corner`, or where the
 * Worker puts it (ACCOUNT_SLOT: withAccount). Your agent comes with them (server/pages/agent.ts), except where
 * `agent` is false: a page where the person grants access (/oauth/authorize), which the agent must not see or act on.
 */
export function pageBars(
  session: Session | null,
  trail: Crumb[],
  o: { here?: string; actions?: string; share?: string; documents?: string; corner?: string; agent?: false; save?: boolean } = {}
): string {
  const here = o.here ?? "span";
  const steps = trail.map((c) =>
    c.href
      ? `<a class="erga-crumb" href="${esc(link(c.href, session))}">${esc(c.label)}</a>`
      : `<${here} class="erga-here" aria-current="page"><span>${esc(c.label)}</span></${here}>`
  );
  const mine = !!session && !session.agent;
  const at = (path: string) => link(path, session);
  const actions = `${o.actions ?? ""}${o.share ?? AGENT_SHARE_BUTTON}${mine ? (o.documents ?? documentsButton(at("/documents"))) : ""}`;
  // (The sheets before the bars, as on a document's page: server/pages/viewer.ts.)
  return `<script>${PAGE_TONE}</script>${BARS_STYLE}${crumbsBar(session, "", steps)}${buttonsBar(actions, o.corner ?? ACCOUNT_SLOT, false, !!o.save)}${inlineScript("page-bars")}${o.agent === false ? "" : agentPanel(session)}`;
}

/**
 * The app's pages follow the system's light or dark mode (client/style.css): the bars and the agent take that tone, as
 * they take a document's (client/inline/viewer-band-head.ts), before they paint, and again when the mode changes. Light,
 * the app's pages are white (--bg): their glass is the editor's on a white document (page-white).
 */
const PAGE_TONE = `(()=>{const m=matchMedia("(prefers-color-scheme: dark)"),tone=()=>{const c=document.documentElement.classList;c.toggle("page-dark",m.matches);c.toggle("page-light",!m.matches);c.toggle("page-white",!m.matches)};tone();m.addEventListener("change",tone)})();`;

/** The plain page's HTML. Sign-in supplies its own heading and the lines around it. */
const plainPage = (title: string, body: string, intro = `<h1>${title}</h1>`) =>
  appPage(title, inlineStyle("plain"), `${pageBars(null, [{ label: title }])}<main class="plain">${intro}<p>${body}</p></main>`);

/**
 * A small page for when there's nothing to show, or something about signing in goes wrong: the app's look (its type and
 * colours, light or dark with the system), a title and a few lines, in a column. It needs no session: the stylesheet and
 * the typeface are the app's own files (pages/assets.ts).
 */
export const page = (title: string, body: string, status: number, intro?: string) => html(plainPage(title, body, intro), status, NO_STORE);

/** The page for an address with nothing at it. */
export const notFound = () => page("Not found", 'There\'s nothing here. <a href="/">Back to the start</a>.', 404);

/**
 * For an action another site may not take on someone's behalf: asks them to
 * confirm it with a button, which posts back from this site.
 */
export const confirmAction = (title: string, button: string, action: string) =>
  page(title, `<form method="post" action="${esc(action)}"><button class="new">${esc(button)}</button></form>`, 200);
