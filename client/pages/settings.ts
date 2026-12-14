// Document settings: the popover under the gear in the editor's top row
// (client/editor.html, #btn-settings). Built on its own, so it
// costs viewing the page nothing: the editor mounts it once it's idle. It reads what it shows
// as it mounts, keeps it fresh from the event channel (and again behind as the pointer comes
// to the gear), so a click opens it whole on the next frame, and nothing pops in after.
//
// A read that failed says so where it shows, and the line goes once a read works: the document's (ls) under the title,
// with Try again, what was shown staying; the versions' in their section.
//
// Readers always see the document as it is now. No line of help anywhere: what needs a word has a hover tip
// (data-tip, which tip() sets). Beside its title, for anyone who may edit it, Clone this document: their own copy
// (/new?from=<id>, as a reader's Clone in the bar: server/pages/bars.ts). It holds, top to bottom:
//   - Page details: the page shown now, with its icon, title and description, and Edit, which opens its details
//     (client/pages/page-head.ts: its title, description, icon and link picture, in its <head>).
//   - Sharing, for anyone who may edit it: whether its editors may share it with others (editors_share). The owner's
//     switch: for anyone else it is off, and a line says so. The Share card has it too (client/common/share-list.ts).
//   - Advanced, closed until its row is clicked: Template (settings-template.ts: Make this a
//     template; for who may, Add it to the standard templates), and Viewer settings.
//   - Viewer settings, for anyone who may edit it (their state from ls's access): the Document LLM API: whether its
//     script may call a model as its viewer, which, and for whom: signed-in viewers or all of them (llm_api,
//     llm_api_model, llm_api_who: window.ergaLLM). It holds in the viewer and on the published site. Where the
//     server's admin rules something out (the API, the chosen model, viewers who aren't signed in), a line says so.
//   - Publishing, for anyone who may edit it (settings-publishing.ts): the document's domain, its header bar there,
//     and Publish.
//   - Versions: the latest ten, each with its number, the model's five-word
//     description (a quiet placeholder until it arrives), when and who; the
//     published one marked. A published version older than the latest ten shows
//     in its own place: the latest five, a gap, then five around it (two newer, it, two older); only those five are
//     read. Show older versions loads the ten before the oldest one shown. Restore, on hover or
//     focus, makes a copy of a version the current one (restore_version). Then "Restored v3. Undo" shows for 10
//     seconds: Undo puts back the document as it was (a restore of the version from just before).
//
// It runs the operations (server/operations/: versions, restore_version, ls, set_publishing,
// publish_document, share_document; over POST /api/tools/<name>), and refreshes on the event channel's
// { type: "versions" }, { type: "publishing" }, { type: "tree" } and { type: "access" } (room.ts passes them on), open or not.
// Someone who can't edit sees it all read-only.

import { anchorOf } from "../common/more";
import type { ToolArgs, ToolResult } from "../../contracts/tools/index";
import {
  applyAround,
  applyOlder,
  applyRefresh,
  EMPTY_VERSIONS,
  RECENT,
  refreshLimit,
  syncPublished,
  type Version,
  type Versions,
  type VersionsList,
  visibleVersions,
} from "./versions";
import { lsAtMount, runTool } from "../common/tools";
import { analyzeHtml } from "../../shared/manuscript";
import { esc } from "../../shared/html";
import { timeAgo } from "../../shared/time";
import { EDITORS_READ_VERSIONS } from "../../document/model/content";
import { isModelChoice, MODELS, PROVIDER_LABEL } from "../../shared/models";
import { openPageHead } from "./page-head";
import { headUrl, tabTitle, type PageHead } from "../../shared/page-head";
import { PUBLISHING_CSS, PUBLISHING_HTML, publishingSection } from "./settings-publishing";
import { TEMPLATE_HTML, templatePart } from "./settings-template";

/** ls's answer, as far as this panel reads it. */
interface Tree {
  entries: { path: string; type: string; head?: PageHead }[];
  canEdit?: boolean;
  /** The document's own page; and its title. */
  index?: string;
  title?: string;
  /** Its owner's login. */
  owner?: string;
}
/** ls's access, as far as Viewer settings need it (for anyone who may edit it). */
type Access = NonNullable<ToolResult<"ls">["access"]>;

export interface SettingsHost {
  /** The document's id (its /d/<id>). */
  docId: string;
  /** Who looks at it (their login): the owner's switch is theirs to change only if they own it. */
  me(): string | undefined;
  /** What every request carries (a local tab's ?user=), or "". */
  query: string;
  /** The gear. */
  anchor: HTMLElement;
  /** The popover opened or closed. */
  onToggle(open: boolean): void;
}

export interface Settings {
  toggle(open?: boolean): void;
  isOpen(): boolean;
  /** Escape: closes the publishing menu or its question, else the popover. False if it wasn't open. */
  escape(): boolean;
  /** An event from the channel ("versions", "publishing", "tree", "access"). */
  event(type: string): void;
  /** Whether a node is part of the popover. */
  contains(node: Node): boolean;
}

declare global {
  interface Window {
    ergaSettings?: { mount(host: SettingsHost): Settings };
  }
}

const CSS = `
.help.ds:focus { outline: none; }
.ds [hidden] { display: none !important; }
.help.ds { width: min(380px, calc(100vw - 24px)); box-sizing: border-box; padding: 0; right: var(--ds-right, 16px); overflow-x: hidden; }
.ds section { padding: 14px 16px; }
.ds section + section { border-top: 1px solid var(--rule); }
.ds h2 { margin: 0; padding: 14px 16px 0; font: 600 14px/1.3 var(--font-text); color: var(--fg-strong, var(--fg)); }
.ds h3 { display: flex; align-items: baseline; gap: 8px; margin: 0 0 6px; font: 600 12px/1.3 var(--font-text); color: var(--soft); text-transform: uppercase; letter-spacing: 0.04em; }
.ds h3 small { font-weight: 500; text-transform: none; letter-spacing: 0; color: var(--chrome); }
.ds-n { flex: none; font: 600 12px/1.3 var(--font-mono); color: var(--soft); font-feature-settings: "tnum"; }
.ds-error:empty { display: none; }
#ds-doc-error { margin: 8px 16px 0; }
/* A hover tip: plain text in a small card, under the control, inside the panel. */
.ds [data-tip] { position: relative; }
.ds [data-tip]::after {
  content: attr(data-tip); position: absolute; left: 0; top: calc(100% + 6px); z-index: 5; width: max-content; max-width: 250px;
  padding: 6px 9px; border-radius: 7px; border: 1px solid var(--panel-border); background: var(--bg); box-shadow: 0 4px 14px rgba(0, 0, 0, 0.12);
  font: 400 12px/1.4 var(--font-text); color: var(--soft); text-align: left; white-space: normal; text-transform: none; letter-spacing: 0;
  opacity: 0; pointer-events: none; transition: opacity 80ms ease 250ms;
}
.ds :is(.ds-btn, .ds-select)[data-tip]::after { left: auto; right: 0; }
@media (hover: hover) { .ds [data-tip]:hover::after { opacity: 1; } }
.ds-error { margin: 8px 0 0; padding: 7px 10px; border-radius: 8px; font-size: 12.5px; line-height: 1.45; color: #b42318; background: color-mix(in srgb, #d0453a 10%, transparent); }
html.page-dark body .ds-error { color: #ff9d94; }
.ds-desc-none { color: var(--chrome); font-style: italic; }
.ds-restored { margin: 0 0 6px; padding: 6px 10px; border-radius: 8px; font-size: 12.5px; background: var(--code-bg); color: var(--fg); }
.ds-restored[hidden] { display: none; }
.ds-list { list-style: none; margin: 0; padding: 0; }
.ds-list li { display: grid; grid-template-columns: 34px 1fr auto; gap: 1px 8px; align-items: baseline; padding: 7px 0; border-top: 1px solid var(--rule); }
.ds-list li:first-child { border-top: 0; }
.ds-list li { position: relative; }
/* Restore: over the version's tags the moment the pointer is on it (or the keyboard reaches it), no fade. */
.ds-restore {
  position: absolute; right: 0; top: 50%; transform: translateY(-50%); opacity: 0; pointer-events: none;
  font: 600 12px var(--font-text); padding: 5px 11px; border-radius: 7px; cursor: pointer; white-space: nowrap;
  border: 1px solid var(--panel-border); background: var(--bg); color: var(--fg); box-shadow: 0 1px 3px rgba(0, 0, 0, 0.08);
}
.ds-get {right:80px}
#ds-words {width:100%;box-sizing:border-box;font:14px/1.45 var(--font-text);color:var(--fg);background:var(--bg);border:1px solid var(--panel-border);border-radius:7px;padding:8px;resize:vertical}
#ds-passage {margin:8px 0;font-size:13px;line-height:1.5}
.ds-list li:hover .ds-restore, .ds-restore:focus-visible, .ds-restore.busy { opacity: 1; pointer-events: auto; }
.ds-list li:hover .ds-restore:hover { border-color: color-mix(in srgb, var(--chrome) 45%, var(--panel-border)); }
.ds-restore:focus-visible { outline: 2px solid var(--caret); outline-offset: 1px; }
@media (hover: none) { .ds-restore { opacity: 1; pointer-events: auto; position: static; transform: none; grid-column: 3; grid-row: 1 / span 2; align-self: center; } .ds-list li:has(.ds-restore) .ds-tags { display: none; } .ds-list li .ds-get {grid-row:3;grid-column:2/4;justify-self:start} }
.ds-list .ds-n { grid-row: span 2; }
.ds-list .ds-desc { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--fg-strong, var(--fg)); font-size: 13px; }
.ds-list .ds-meta { grid-column: 2 / span 2; font-size: 11.5px; color: var(--chrome); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ds-tags { display: flex; gap: 4px; }
.ds-tag { font: 600 10.5px/1 var(--font-text); padding: 3px 6px; border-radius: 999px; color: var(--soft); background: var(--code-bg); white-space: nowrap; }
.ds-tag.live { color: #1f7a45; background: #e5f4ea; }
html.page-dark body .ds-tag.live { color: #7fd6a0; background: color-mix(in srgb, #2f9e5b 22%, transparent); }
.ds-list li.ds-gap { display: block; padding: 3px 0 3px 42px; font-size: 11.5px; color: var(--chrome); }
.ds-foot { display: flex; align-items: baseline; gap: 10px; margin: 6px 0 0; font-size: 11.5px; color: var(--chrome); }
.ds-skel { height: 12px; border-radius: 6px; background: var(--code-bg); margin: 10px 0; animation: ds-pulse 1.1s ease-in-out infinite alternate; }
@keyframes ds-pulse { from { opacity: 0.5; } to { opacity: 1; } }
/* Page details: the icon and the title on one line, the description under them, and Edit. */
.ds-page-row { display: grid; grid-template-columns: 1fr auto; gap: 2px 12px; align-items: center; margin-top: 8px; }
.ds-page-title { display: flex; align-items: center; gap: 8px; min-width: 0; font: 600 13px/1.35 var(--font-text); color: var(--fg-strong, var(--fg)); }
.ds-page-title span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ds-page-icon { flex: none; width: 16px; height: 16px; border-radius: 3px; object-fit: contain; }
span.ds-page-icon { background: color-mix(in srgb, var(--chrome) 35%, transparent); }
.ds-page-desc { grid-column: 1; margin: 0; font-size: 12.5px; line-height: 1.4; color: var(--soft); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.ds-page-desc:empty { display: none; }
.ds-page-row .ds-btn { grid-column: 2; grid-row: 1 / span 2; }
/* Advanced: a plain disclosure row, closed at first; under it Template, then Viewer settings. */
.ds-adv summary { cursor: pointer; font: 500 13px/1.3 var(--font-text); color: var(--fg-strong, var(--fg)); }
.ds-adv-part { margin-top: 14px; }
.ds-adv-part:not([hidden]) ~ .ds-adv-part { padding-top: 14px; border-top: 1px solid var(--rule); }
/* Viewer settings: the Document LLM API, for anyone who may edit it. */
.ds-llm-note { margin: 0 0 0 23px; font-size: 12.5px; line-height: 1.45; color: var(--soft); }
.ds-llm-note:empty { display: none; }
/* Template: under the box, what making one does. */
.ds .ds-template-note { margin: 4px 0 0 23px; font-size: 12.5px; line-height: 1.45; color: var(--soft); }
/* The question before a document joins the standard templates: under its box, with its two buttons. */
.ds-standard-ask { display: flex; flex-wrap: wrap; gap: 8px; margin: 8px 0 0 23px; padding: 10px 12px; border: 1px solid var(--rule); border-radius: 8px; }
.ds-standard-ask[hidden] { display: none; }
.ds .ds-standard-ask p { flex: 1 0 100%; margin: 0; font-size: 12.5px; line-height: 1.45; color: var(--fg); }
/* Sharing: under the owner's switch, for anyone else, whose it is. */
.ds .ds-owner-note { margin: -4px 0 0 23px; font-size: 12.5px; line-height: 1.45; color: var(--soft); }
.ds-checks { display: flex; flex-direction: column; align-items: flex-start; gap: 10px; margin-top: 10px; }
.ds-check { display: flex; align-items: center; gap: 8px; font-size: 13px; color: var(--fg); cursor: pointer; }
.ds-check input { margin: 0; width: 15px; height: 15px; accent-color: var(--caret); cursor: inherit; }
.ds-check:has(input:disabled) { color: var(--chrome); cursor: default; }
.ds-check input:disabled { opacity: 0.55; }
.ds-llm-opts { display: flex; flex-wrap: wrap; gap: 8px; margin: -2px 0 0 23px; }
.ds-llm-model { min-width: 150px; height: 28px; padding: 0 26px 0 9px; border: 1px solid var(--rule); border-radius: 7px; color: var(--fg); font: 12.5px var(--font-text); cursor: pointer;
  appearance: none; -webkit-appearance: none; background: var(--bg) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23a1a1a9' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m7 10 5 5 5-5'/%3E%3C/svg%3E") no-repeat right 7px center / 13px; }
.ds-llm-model:hover:not(:disabled) { border-color: color-mix(in srgb, var(--chrome) 55%, var(--rule)); }
.ds-llm-model:focus-visible { outline: 2px solid var(--caret); outline-offset: 1px; }
.ds-llm-model:disabled { opacity: 0.55; cursor: default; }
.ds-llm-model[hidden] { display: none; }
${PUBLISHING_CSS}.ds-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.ds-head > a.ds-btn { margin: 4px 16px -4px 0; text-decoration: none; }
.ds-head > [hidden] { display: none; }
.ds-btn { flex: none; font: 600 12.5px var(--font-text); border-radius: 7px; padding: 6px 11px; cursor: pointer; border: 1px solid var(--panel-border); background: var(--bg); color: var(--fg); white-space: nowrap; }
.ds-btn:hover { border-color: color-mix(in srgb, var(--chrome) 45%, var(--panel-border)); }
.ds-btn:focus-visible { outline: 2px solid var(--caret); outline-offset: 1px; }
.ds-btn[aria-disabled="true"] { color: var(--chrome); cursor: default; }
.ds-btn.newer { border-color: var(--caret); background: var(--caret); color: #fff; }
.ds-btn.newer:hover { border-color: var(--caret); background: color-mix(in srgb, var(--caret) 88%, #000); }
.ds-quiet { font: 500 12px var(--font-text); color: var(--soft); background: none; border: 0; padding: 4px 2px; cursor: pointer; text-decoration: underline; text-decoration-color: var(--rule); text-underline-offset: 0.2em; }
.ds-quiet:hover { color: var(--fg); }
@media (max-width: 520px) {
  .help.ds { z-index: 22; top: auto; left: 0; right: 0; bottom: 0; width: auto; max-height: min(82vh, calc(100% - var(--top-clear))); border-radius: 16px 16px 0 0; border-bottom: 0; padding-bottom: env(safe-area-inset-bottom); animation: ds-sheet 240ms var(--agent-ease, ease); }
  .ds section { padding: 14px 18px; }
  .ds-sheet-grip { display: block; width: 36px; height: 4px; margin: 8px auto -4px; border-radius: 2px; background: color-mix(in srgb, var(--chrome) 40%, transparent); }
}
.ds-sheet-grip { display: none; }
@keyframes ds-sheet { from { transform: translateY(40px); opacity: 0; } to { transform: none; opacity: 1; } }
@media (prefers-reduced-motion: reduce) { .ds-dot.publishing, .ds-skel { animation-duration: 3s; } .help.ds { animation: none; } }
`;

/** The Document LLM API's model menu's options, under their providers' names. */
function modelOptions(models: string[]): string {
  const known = models.filter(isModelChoice);
  return [...new Set(known.map((m) => MODELS[m].provider))]
    .map(
      (p) =>
        `<optgroup label="${PROVIDER_LABEL[p]}">${known
          .filter((m) => MODELS[m].provider == p)
          .map((m) => `<option value="${m}">${MODELS[m].label}</option>`)
          .join("")}</optgroup>`
    )
    .join("");
}

function mount(host: SettingsHost): Settings {
  if (!document.getElementById("ds-style"))
    document.head.append(Object.assign(document.createElement("style"), { id: "ds-style", textContent: CSS }));

  const pop = document.createElement("div");
  pop.id = "doc-settings";
  pop.className = "help ds";
  pop.hidden = true;
  pop.setAttribute("role", "dialog");
  pop.setAttribute("aria-labelledby", "ds-title");
  pop.innerHTML = `<div class="ds-sheet-grip" aria-hidden="true"></div>
    <div class="ds-head"><h2 id="ds-title">Document settings</h2><a class="ds-btn" id="ds-clone-link" hidden href="/new?from=${encodeURIComponent(host.docId)}${host.query ? `&${host.query.slice(1)}` : ""}">Clone this document</a></div>
    <p class="ds-error" id="ds-doc-error" role="alert" hidden><span id="ds-doc-error-text"></span> <button type="button" class="ds-quiet" id="ds-doc-retry">Try again</button></p>
    <section class="ds-page" id="ds-page" hidden aria-labelledby="ds-page-title">
      <h3 id="ds-page-title">Page details</h3>
      <div class="ds-page-row"><div class="ds-page-title" id="ds-page-tab"></div><p class="ds-page-desc" id="ds-page-desc"></p><button type="button" class="ds-btn" id="ds-page-edit" aria-label="Edit the page's details">Edit</button></div>
    </section>
    <section class="ds-sharing" id="ds-sharing" hidden aria-labelledby="ds-sharing-title">
      <h3 id="ds-sharing-title">Sharing</h3>
      <div class="ds-checks">
        <label class="ds-check"><input type="checkbox" id="ds-editors-share">Editors can share this document with others</label>
        <p class="ds-owner-note" id="ds-editors-note" hidden>Only the owner can change this.</p>
      </div>
      <p class="ds-error" id="ds-sharing-error" role="alert"></p>
    </section>
    <section class="ds-adv" id="ds-adv">
      <details id="ds-adv-more">
        <summary>Advanced</summary>
${TEMPLATE_HTML}        <div class="ds-adv-part ds-agent" id="ds-agent" hidden aria-labelledby="ds-agent-title">
      <h3 id="ds-agent-title">Viewer settings</h3>
      <div class="ds-checks">
        <label class="ds-check" id="ds-llm" data-tip="The document's script can ask this model for each viewer (window.ergaLLM). The server pays, with an hourly limit."><input type="checkbox" id="ds-llm-on">Viewers have access to the Document LLM API</label>
        <div class="ds-llm-opts">
          <select class="ds-llm-model" id="ds-llm-who" aria-label="Who may use it" hidden><option value="signed_in">Signed-in viewers</option><option value="all">All viewers</option></select>
          <select class="ds-llm-model" id="ds-llm-model" aria-label="The model"></select>
        </div>
        <p class="ds-llm-note" id="ds-llm-note" role="status"></p>
      </div>
      <p class="ds-error" id="ds-agent-error" role="alert"></p>
        </div>
      </details>
    </section>
${PUBLISHING_HTML}    <section class="ds-history" aria-labelledby="ds-history-title">
      <h3 id="ds-history-title">Versions <small id="ds-total"></small></h3>
      <p class="ds-restored" id="ds-restored" role="status" hidden><span></span> <button type="button" class="ds-quiet" id="ds-undo">Undo</button></p>
      <div id="ds-passage" hidden>
        <label for="ds-words" id="ds-from"></label>
        <textarea id="ds-words" rows="5" readonly aria-label="Earlier text"></textarea>
        <button type="button" class="ds-quiet" id="ds-insert">Insert selection at cursor</button>
        <button type="button" class="ds-quiet" id="ds-cancel">Cancel</button>
        <div role="status" id="ds-status-words"></div>
      </div>
      <ol class="ds-list" id="ds-list" aria-label="Recent versions"></ol>
      <p class="ds-error" id="ds-hist-error" role="alert"></p>
      <p class="ds-foot" id="ds-foot" hidden><span id="ds-foot-text"></span><button type="button" class="ds-quiet" id="ds-older">Show older versions</button></p>
    </section>`;
  document.body.append(pop);
  const $ = <T extends HTMLElement = HTMLElement>(id: string) => pop.querySelector<T>(`#${id}`)!;
  const list = $("ds-list"),
    totalEl = $("ds-total"),
    foot = $("ds-foot"),
    footText = $("ds-foot-text"),
    olderBtn = $("ds-older"),
    histError = $("ds-hist-error");
  const agentSec = $("ds-agent"),
    agentError = $("ds-agent-error"),
    llmOn = $<HTMLInputElement>("ds-llm-on"),
    llmModel = $<HTMLSelectElement>("ds-llm-model"),
    llmWho = $<HTMLSelectElement>("ds-llm-who"),
    llmNote = $("ds-llm-note");
  const sharingSec = $("ds-sharing"),
    sharingError = $("ds-sharing-error"),
    editorsShare = $<HTMLInputElement>("ds-editors-share"),
    editorsNote = $("ds-editors-note");

  /** A hover tip ("" removes it): the same words for a screen reader. */
  const tip = (el: Element, text: string) => {
    if (text) {
      el.setAttribute("data-tip", text);
      el.setAttribute("aria-description", text);
    } else {
      el.removeAttribute("data-tip");
      el.removeAttribute("aria-description");
    }
  };
  tip($("ds-llm"), $("ds-llm").dataset.tip!);

  // ------------------------------------------------------------ state

  let vstate: VersionsList = EMPTY_VERSIONS;
  let loadError: string | null = null;
  /** Publishing (settings-publishing.ts): it keeps ls's answer, and draws its section. */
  const publishing = publishingSection({
    pop,
    docId: host.docId,
    tip,
    current: () => vstate.data?.current.n ?? null,
    // The published version's tag in the list follows.
    changed: () => {
      vstate = syncPublished(vstate, published());
      if (vstate.data) render();
      loadAround();
    },
    reload: () => loadDoc(),
  });
  const renderPub = () => publishing.render();
  let loadSeq = 0,
    docSeq = 0;
  /** The tree as last read: its pages and whether you may change it. */
  let tree: Tree | null = null;
  /** Viewer settings, for anyone who may edit it (ls answers no one else): the Document LLM API. */
  let access: Access | null = null;
  let agentBusy = false;

  /** The document's published version, if it has one. */
  const published = () => publishing.get()?.version ?? null;
  async function loadVersions() {
    const seq = ++loadSeq;
    try {
      const d = await runTool("versions", { document: host.docId, limit: refreshLimit(vstate) });
      if (seq != loadSeq || !("versions" in d)) return;
      vstate = applyRefresh(vstate, d, published());
      loadError = null;
      // (A line from a read that failed before is old news now.)
      histError.textContent = "";
      render();
      renderPub();
      loadAround();
    } catch (e) {
      if (seq != loadSeq) return;
      loadError = (e as Error).message;
      // No longer theirs to read (they may only view now): what was shown goes.
      if (loadError == EDITORS_READ_VERSIONS) vstate = EMPTY_VERSIONS;
      // What was shown stays, saying it may be out of date.
      if (vstate.data) histError.textContent = `Couldn't refresh the versions: ${loadError}`;
      else render();
    }
  }
  /** Show older versions: the ten before the oldest one shown. */
  let loadingOlder = false;
  async function loadOlder() {
    const bridge = visibleVersions(vstate);
    const oldest = bridge.at(-1);
    if (!vstate.data || !oldest || oldest.n <= 1 || loadingOlder) return;
    const startedApart = vstate.apart;
    const startTotal = vstate.data.total;
    loadingOlder = true;
    render();
    const r = await runTool("versions", { document: host.docId, before: oldest.id, limit: RECENT }).catch((e: Error) => {
      histError.textContent = `Couldn't load older versions: ${e.message}`;
      return null;
    });
    loadingOlder = false;
    if (r && "versions" in r && vstate.data && vstate.apart == startedApart && vstate.data.total >= startTotal) {
      vstate = applyOlder(vstate, r.versions, bridge);
    }
    render();
  }
  olderBtn.addEventListener("click", () => loadOlder());
  /** The five around a published version that's apart: read only those, once. */
  let aroundSeq = 0;
  async function loadAround() {
    const d = vstate.apart;
    if (d == null || vstate.around.has(d)) return;
    const seq = ++aroundSeq;
    const r = await runTool("versions", { document: host.docId, before: `v${d + 3}`, limit: 5 }).catch((e: Error) => {
      histError.textContent = `Couldn't load the published version: ${e.message}`;
      return null;
    });
    if (!r || !("versions" in r) || seq != aroundSeq) return;
    vstate = applyAround(vstate, d, r.versions);
    render();
  }
  /** The document as ls answers it: its tree, and its publishing and access (for whoever may edit it). `ls`: the read, if not its own. */
  async function loadDoc(ls = runTool("ls", { document: host.docId })) {
    const seq = ++docSeq;
    const d = await ls.catch((e: Error) => e);
    if (seq != docSeq) return;
    // A read that failed says so, with Try again; what was shown stays.
    docError.hidden = !(d instanceof Error);
    if (d instanceof Error) {
      $("ds-doc-error-text").textContent = `Couldn't load the document's settings: ${d.message}`;
      return;
    }
    tree = { ...d, entries: d.entries.map((e) => ({ ...e })) };
    publishing.set(d.publishing ?? null);
    vstate = syncPublished(vstate, published());
    access = d.access ?? null;
    renderPub();
    renderAgent();
    renderPage();
    $("ds-clone-link").hidden = !d.canEdit;
    if (vstate.data) render();
    loadAround();
  }

  const docError = $("ds-doc-error");
  $("ds-doc-retry").addEventListener("click", () => loadDoc());

  /** The page shown now: its file, the tab's title, and Details. */
  const pageSec = $("ds-page");
  const meta = (name: string) => document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`)?.content ?? "";
  const shownPage = () => tree?.entries.find((e) => e.type == "page" && e.path == (meta("erga-page") || tree?.index));
  const docFiles = () => `/d/${host.docId}/doc/`;
  function renderPage() {
    const p = shownPage();
    pageSec.hidden = !p;
    if (!p) return;
    const head = p.head ?? {};
    const icon = head.icon ? headUrl(head.icon, p.path, docFiles()) : null;
    $("ds-page-tab").innerHTML =
      `${icon ? `<img class="ds-page-icon" alt="" src="${esc(icon)}">` : `<span class="ds-page-icon"></span>`}<span>${esc(tabTitle(head, tree?.title ?? ""))}</span>`;
    $("ds-page-desc").textContent = head.description ?? "";
  }
  $("ds-page-edit").addEventListener("click", () => {
    const p = shownPage();
    if (!p || !tree) return;
    toggle(false);
    openPageHead({
      docId: host.docId,
      page: p.path,
      head: p.head ?? {},
      docTitle: tree.title ?? "",
      images: tree.entries.filter((e) => e.type == "file" && /\.(png|jpe?g|gif|webp|svg|ico|avif)$/i.test(e.path)).map((e) => e.path),
      canEdit: !!tree.canEdit,
      files: docFiles(),
      onSaved: (head) => {
        p.head = head;
        renderPage();
        loadDoc();
      },
    });
  });

  /** Advanced: Template. It asks the server as its row opens, and as the popover opens with it open. */
  const advMore = $<HTMLDetailsElement>("ds-adv-more");
  const template = templatePart(pop, host.docId);
  advMore.addEventListener("toggle", () => {
    if (advMore.open) template.load();
  });
  function renderAgent() {
    agentSec.hidden = sharingSec.hidden = !access;
    if (!access) return;
    // Sharing: the owner's switch. Anyone else sees how it is, and that it isn't theirs.
    const owns = !!tree?.owner && tree.owner == host.me();
    editorsShare.checked = access.editorsShare;
    editorsShare.disabled = agentBusy || !owns;
    editorsNote.hidden = owns;
    const api = access.llmApi;
    llmOn.checked = api.on;
    // The choices, and the model chosen now even when the server no longer offers it.
    const { model, models } = api;
    const shown = models.includes(model) ? [...models] : [model, ...models];
    if ([...llmModel.options].map((o) => o.value).join() != shown.join()) llmModel.innerHTML = modelOptions(shown);
    llmModel.value = model;
    llmWho.value = api.who;
    // Who may call it: only while it's on. All viewers: only where the server lets those who aren't signed in.
    llmWho.hidden = !api.on;
    llmWho.querySelector<HTMLOptionElement>('option[value="all"]')!.disabled = !api.guests && api.who != "all";
    llmModel.disabled = llmWho.disabled = agentBusy;
    // The admin has the API off: nobody turns it on here (a document that has it on may turn it off).
    llmOn.disabled = agentBusy || (!api.enabled && !api.on);
    // Why it doesn't work now, in the server's words: the admin's switch, the chosen model, viewers who aren't signed in.
    llmNote.textContent = api.note ?? "";
  }
  /** One of the switches (share_document's options): the server's answer says what holds now. `error`: where a refusal shows. */
  async function setReader(
    options: Pick<ToolArgs<"share_document">, "editors_share" | "llm_api" | "llm_api_model" | "llm_api_who">,
    error = agentError
  ) {
    agentBusy = true;
    agentError.textContent = sharingError.textContent = "";
    renderAgent();
    try {
      access = await runTool("share_document", { document: host.docId, ...options });
    } catch (e) {
      error.textContent = `Couldn't change it: ${(e as Error).message}`;
    }
    agentBusy = false;
    renderAgent();
  }
  // Each sends only its own change: a model the server no longer offers stays chosen (share_document refuses it).
  editorsShare.addEventListener("change", () => setReader({ editors_share: editorsShare.checked }, sharingError));
  llmOn.addEventListener("change", () => setReader({ llm_api: llmOn.checked }));
  llmModel.addEventListener("change", () => setReader({ llm_api_model: llmModel.value as ToolArgs<"share_document">["llm_api_model"] }));
  llmWho.addEventListener("change", () => setReader({ llm_api_who: llmWho.value as ToolArgs<"share_document">["llm_api_who"] }));

  /** How long "Restored v3. Undo" stays. */
  const UNDO_MS = 10_000;
  const restoredNote = pop.querySelector<HTMLElement>("#ds-restored")!;
  /** After a restore: the version that was current before it, which Undo restores. */
  let undoTo: string | null = null,
    undoTimer = 0;
  function restored(n: number | null, back: string | null) {
    clearTimeout(undoTimer);
    undoTo = back;
    restoredNote.hidden = back == null;
    if (back == null) return;
    restoredNote.querySelector("span")!.textContent = `Restored v${n}.`;
    undoTimer = window.setTimeout(() => restored(null, null), UNDO_MS);
  }
  restoredNote.querySelector("button")!.addEventListener("click", () => {
    if (undoTo) void restore(undoTo, true);
  });

  /**
   * Restore on a version: a copy of it becomes the current version (the previous current one stays a version). `undo`:
   * the Undo of a restore, which restores the version from just before it, and offers no Undo of its own.
   */
  let restoring: string | null = null;
  async function restore(id: string, undo = false) {
    if (!vstate.data || restoring) return;
    const v = visibleVersions(vstate).find((x) => x.id == id);
    const before = vstate.data.current.n;
    restoring = id;
    histError.textContent = "";
    restored(null, null);
    render();
    try {
      const r = await runTool("restore_version", { document: host.docId, version: id });
      restoring = null;
      // (The restore cut a version of the document as it was, when it had edits since the last: the one before the new one.)
      if (!undo && v && r.current.n > before) restored(v.n, `v${r.current.n - 1}`);
      // Shown at once; the event channel's "versions" brings the rest (its description, the total).
      if (vstate.data && !vstate.data.versions.some((x) => x.id == r.current.id)) {
        const next: Versions = {
          ...vstate.data,
          current: r.current,
          versions: [r.current, ...vstate.data.versions],
          total: vstate.data.total + 1,
        };
        vstate = applyRefresh(vstate, next, published());
      }
      render();
      list.querySelector<HTMLElement>("li")?.scrollIntoView({ block: "nearest" });
      loadVersions();
    } catch (e) {
      restoring = null;
      histError.textContent = `Couldn't restore version ${v?.n ?? ""}: ${(e as Error).message}`;
      render();
    }
  }
  // Only send the words explicitly selected by the editor to the page. Never run an earlier page's scripts.
  const pane = $("ds-passage"),
    words = $<HTMLTextAreaElement>("ds-words"),
    status = $("ds-status-words"),
    insert = $<HTMLButtonElement>("ds-insert");
  let request = 0;
  function closePassage() {
    request++;
    pane.hidden = true;
    words.value = "";
  }
  $("ds-cancel").onclick = closePassage;
  insert.onmousedown = (e) => e.preventDefault();
  async function passage(version: string) {
    const path = shownPage()?.path;
    if (!path) {
      histError.textContent = "Open a page to get its earlier text.";
      return;
    }
    const seq = ++request;
    pane.hidden = false;
    $("ds-from").textContent = "Select words from " + version + " to insert here.";
    words.value = "";
    status.textContent = "Loading earlier text…";
    insert.disabled = true;
    try {
      const items = await runTool("read", { document: host.docId, path, version, selector: "body" });
      if (seq !== request) return;
      const body = items.find((i) => i.type === "text")?.text ?? "";
      words.value = analyzeHtml(body)
        .units.map((u) => u.runs.map((r) => r.text).join(""))
        .filter(Boolean)
        .join("\n\n");
      status.textContent = words.value ? "" : "No editable text on this page in that version.";
      insert.disabled = !words.value;
      words.focus();
      insert.onclick = () => {
        const text = words.value.slice(words.selectionStart, words.selectionEnd);
        if (!text) {
          status.textContent = "Select the words you want first.";
          return;
        }
        const { port1, port2 } = new MessageChannel();
        insert.disabled = true;
        const finish = (ok: boolean) => {
          port1.close();
          if (seq !== request) return;
          if (ok) {
            toggle(false);
            return;
          }
          status.textContent = "Click in an editable paragraph, then try again.";
          insert.disabled = false;
        };
        const timer = setTimeout(() => finish(false), 3000);
        port1.onmessage = (e) => {
          clearTimeout(timer);
          finish(e.data === true);
        };
        if (!window.ergaFrames.send({ type: "erga-passage", path, text }, [port2])) {
          clearTimeout(timer);
          finish(false);
        }
      };
    } catch (e) {
      if (seq === request) status.textContent = "Couldn't read this version. " + (e as Error).message;
    }
  }
  list.addEventListener("click", (e) => {
    const get = (e.target as Element).closest<HTMLElement>("[data-passage]");
    if (get) return void passage(get.dataset.passage!);
    const b = (e.target as Element).closest<HTMLElement>("[data-restore]");
    if (b) void restore(b.dataset.restore!);
  });

  // ------------------------------------------------------------ rendering

  const desc = (v: Version) => (v.description ? esc(v.description) : `<span class="ds-desc-none">Describing the changes…</span>`);
  const whoWhen = (v: Version) => [timeAgo(Date.parse(v.at)), v.authors.join(", ")].filter(Boolean).join(" · ");

  let lastListHtml = "";
  function render() {
    const data = vstate.data;
    if (!data) {
      closePassage();
      const hadListFocus = !!(document.activeElement as HTMLElement | null)?.closest?.("#ds-list");
      histError.textContent = loadError ? `Couldn't load the versions: ${loadError}` : "";
      const emptyHtml = loadError
        ? ""
        : `<li aria-hidden="true" style="display:block"><div class="ds-skel" style="width:70%"></div><div class="ds-skel" style="width:45%"></div><div class="ds-skel" style="width:60%"></div></li>`;
      list.innerHTML = emptyHtml;
      lastListHtml = emptyHtml;
      totalEl.textContent = "";
      foot.hidden = true;
      if (hadListFocus && !pop.hidden) pop.focus({ preventScroll: true });
      return;
    }
    const { current } = data;
    totalEl.textContent = data.total > 1 ? `${data.total} in all` : "";
    // A published version apart: the latest five, a gap, then what's loaded from two newer than it down.
    const vs = visibleVersions(vstate),
      d = vstate.apart;
    const row = (v: Version) => {
      const tags = v.n == published() ? `<span class="ds-tag live">Published</span>` : "";
      const edit =
        v.id == current.id || !data.canEdit
          ? ""
          : `<button type="button" class="ds-restore${restoring == v.id ? " busy" : ""}" data-restore="${esc(v.id)}" aria-label="Restore version ${v.n}: make a copy of it the current version" title="Make a copy of version ${v.n} the current version. The version of now stays in the list.">${restoring == v.id ? "Restoring…" : "Restore"}</button><button type="button" class="ds-restore ds-get" data-passage="${esc(v.id)}" aria-label="Get text from version ${v.n}">Get text</button>`;
      return `<li data-n="${v.n}"><span class="ds-n">v${v.n}</span><span class="ds-desc">${desc(v)}</span><span class="ds-tags">${tags}</span><span class="ds-meta" title="${esc(new Date(v.at).toLocaleString())}">${esc(whoWhen(v))}</span>${edit}</li>`;
    };
    const hidden = d == null || vs.length <= 5 ? 0 : vs[4].n - vs[5].n - 1;
    const html = vs
      .map(
        (v, i) => (i == 5 && hidden ? `<li class="ds-gap" aria-label="${hidden} versions not shown">… ${hidden} more</li>` : "") + row(v)
      )
      .join("");
    const older = (vs.at(-1)?.n ?? 1) > 1;
    const active = document.activeElement as HTMLElement | null;
    const focusedBtn = active?.closest?.("#ds-list [data-restore]");
    const focusedId = focusedBtn?.getAttribute("data-restore");
    const focusedIndex = focusedBtn ? [...list.querySelectorAll<HTMLElement>("[data-restore]")].indexOf(focusedBtn as HTMLElement) : -1;
    const focusedOlder = active == olderBtn;
    const scrollTop = pop.scrollTop;
    const changed = html != lastListHtml;
    if (changed) {
      list.innerHTML = html;
      lastListHtml = html;
    }
    foot.hidden = !older;
    footText.textContent = d == null ? `The latest ${vs.length} of ${data.total}.` : `${vs.length} of ${data.total}.`;
    olderBtn.textContent = loadingOlder ? "Loading…" : "Show older versions";
    if (loadingOlder) olderBtn.setAttribute("aria-disabled", "true");
    else olderBtn.removeAttribute("aria-disabled");
    // Keep scroll position and focus sane across list redraws.
    if (changed && focusedId) {
      const buttons = [...list.querySelectorAll<HTMLElement>("[data-restore]")];
      const keep =
        buttons.find((b) => b.dataset.restore == focusedId) ??
        buttons[Math.min(focusedIndex, buttons.length - 1)] ??
        (older ? olderBtn : pop);
      if (!pop.hidden) keep.focus({ preventScroll: true });
    } else if (focusedOlder && !older && !pop.hidden) {
      pop.focus({ preventScroll: true });
    }
    if (changed && !pop.hidden) pop.scrollTop = scrollTop;
  }

  // ------------------------------------------------------------ the popover

  // What it shows, read as it mounts (the editor's idle time, chrome.ts), kept fresh by the event channel and read
  // again behind as the pointer or focus comes to the gear: a click opens it whole, on the next frame.
  loadVersions();
  loadDoc(lsAtMount(host.docId));
  let readAt = 0;
  const again = () => {
    if (!pop.hidden || Date.now() - readAt < 2000) return;
    readAt = Date.now();
    loadVersions();
    loadDoc();
  };
  host.anchor.addEventListener("pointerenter", again);
  host.anchor.addEventListener("focus", again);

  let ticker = 0;
  function position() {
    const r = anchorOf(host.anchor).getBoundingClientRect();
    pop.style.setProperty("--ds-right", `${Math.max(12, Math.round(window.innerWidth - r.right - 4))}px`);
  }
  function toggle(force?: boolean) {
    const open = typeof force == "boolean" ? force : !!pop.hidden;
    if (open == !pop.hidden) return;
    pop.hidden = !open;
    host.anchor.setAttribute("aria-expanded", String(open));
    host.onToggle(open);
    if (!open) {
      closePassage();
      clearInterval(ticker);
      return;
    }
    position();
    publishing.reset();
    if (advMore.open) template.load();
    // (A refresh that failed while it was closed says so.)
    histError.textContent = loadError && vstate.data ? `Couldn't refresh the versions: ${loadError}` : "";
    agentError.textContent = "";
    render();
    renderPub();
    renderAgent();
    renderPage();
    if (!vstate.data) loadVersions();
    // Relative times ("4 minutes ago") move on while it's open, every 30 seconds.
    ticker = window.setInterval(() => {
      render();
      renderPub();
    }, 30_000);
    pop.tabIndex = -1;
    pop.focus();
  }
  const contains = (node: Node) => pop.contains(node);
  document.addEventListener(
    "pointerdown",
    (e) => {
      const t = e.target as Node;
      if (!pop.hidden && !contains(t) && !host.anchor.contains(t)) toggle(false);
    },
    true
  );
  // A click into the page (another document, out of reach of pointerdown here) closes it too: the shell's onPointer (main.ts).
  window.addEventListener("resize", () => {
    if (!pop.hidden) position();
  });

  const pending: Record<string, number> = {};
  return {
    toggle,
    isOpen: () => !pop.hidden,
    escape() {
      if (pop.hidden) return false;
      // First the publishing menu or its question, then the panel.
      if (publishing.escape()) return true;
      toggle(false);
      host.anchor.focus();
      return true;
    },
    event(type) {
      // Open or not, so that it opens with what holds now. A burst (a version cut, then its description) is one refresh.
      if (type != "publishing" && type != "versions" && type != "tree" && type != "access") return;
      const key = type == "versions" ? type : "doc";
      clearTimeout(pending[key]);
      pending[key] = window.setTimeout(() => (key == "doc" ? loadDoc() : loadVersions()), 120);
    },
    contains,
  };
}

window.ergaSettings = { mount };
