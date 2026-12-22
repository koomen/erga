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
//   - Sharing, for anyone who may edit it (settings-access.ts): whether its editors may share it with others.
//   - Advanced, closed until its row is clicked: Template (settings-template.ts: Make this a
//     template; for who may, Add it to the standard templates), and Viewer settings, for anyone who may edit it
//     (settings-access.ts): the Document LLM API.
//   - Publishing, for anyone who may edit it (settings-publishing.ts): the document's domain, its header bar there,
//     and Publish.
//   - Versions (settings-versions.ts): the latest ten, and the published one, with Restore and Get text.
//
// It runs the operations (server/operations/: versions, restore_version, ls, set_publishing,
// publish_document, share_document; over POST /api/tools/<name>), and refreshes on the event channel's
// { type: "versions" }, { type: "publishing" }, { type: "tree" } and { type: "access" } (room.ts passes them on), open or not.
// Someone who can't edit sees it all read-only.

import { anchorOf } from "../common/more";
import { lsAtMount, runTool } from "../common/tools";
import { esc } from "../../shared/html";
import { openPageHead } from "./page-head";
import { headUrl, tabTitle, type PageHead } from "../../shared/page-head";
import { ACCESS_CSS, accessPart, SHARING_HTML, VIEWERS_HTML } from "./settings-access";
import { PUBLISHING_CSS, PUBLISHING_HTML, publishingSection } from "./settings-publishing";
import { TEMPLATE_HTML, templatePart } from "./settings-template";
import { VERSIONS_CSS, VERSIONS_HTML, versionsSection } from "./settings-versions";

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
${VERSIONS_CSS}.ds-tag { font: 600 10.5px/1 var(--font-text); padding: 3px 6px; border-radius: 999px; color: var(--soft); background: var(--code-bg); white-space: nowrap; }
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
/* Template: under the box, what making one does. */
.ds .ds-template-note { margin: 4px 0 0 23px; font-size: 12.5px; line-height: 1.45; color: var(--soft); }
/* The question before a document joins the standard templates: under its box, with its two buttons. */
.ds-standard-ask { display: flex; flex-wrap: wrap; gap: 8px; margin: 8px 0 0 23px; padding: 10px 12px; border: 1px solid var(--rule); border-radius: 8px; }
.ds-standard-ask[hidden] { display: none; }
.ds .ds-standard-ask p { flex: 1 0 100%; margin: 0; font-size: 12.5px; line-height: 1.45; color: var(--fg); }
.ds-checks { display: flex; flex-direction: column; align-items: flex-start; gap: 10px; margin-top: 10px; }
.ds-check { display: flex; align-items: center; gap: 8px; font-size: 13px; color: var(--fg); cursor: pointer; }
.ds-check input { margin: 0; width: 15px; height: 15px; accent-color: var(--caret); cursor: inherit; }
.ds-check:has(input:disabled) { color: var(--chrome); cursor: default; }
.ds-check input:disabled { opacity: 0.55; }
${ACCESS_CSS}${PUBLISHING_CSS}.ds-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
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
${SHARING_HTML}    <section class="ds-adv" id="ds-adv">
      <details id="ds-adv-more">
        <summary>Advanced</summary>
${TEMPLATE_HTML}${VIEWERS_HTML}      </details>
    </section>
${PUBLISHING_HTML}${VERSIONS_HTML}`;
  document.body.append(pop);
  const $ = <T extends HTMLElement = HTMLElement>(id: string) => pop.querySelector<T>(`#${id}`)!;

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

  /** Publishing (settings-publishing.ts): it keeps ls's answer, and draws its section. */
  const publishing = publishingSection({
    pop,
    docId: host.docId,
    tip,
    current: () => versions.current(),
    // The published version's tag in the list follows.
    changed: () => versions.publishedChanged(),
    reload: () => loadDoc(),
  });
  let docSeq = 0;
  /** The tree as last read: its pages and whether you may change it. */
  let tree: Tree | null = null;
  const access = accessPart({ pop, docId: host.docId, owns: () => !!tree?.owner && tree.owner == host.me() });
  const versions = versionsSection({
    pop,
    docId: host.docId,
    published: () => publishing.get()?.version ?? null,
    page: () => shownPage()?.path,
    // Publish is blue when the document is newer than the live version.
    changed: () => publishing.render(),
    close: () => toggle(false),
  });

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
    access.set(d.access ?? null);
    renderPage();
    $("ds-clone-link").hidden = !d.canEdit;
    versions.publishedChanged();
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

  // ------------------------------------------------------------ the popover

  // What it shows, read as it mounts (the editor's idle time, chrome.ts), kept fresh by the event channel and read
  // again behind as the pointer or focus comes to the gear: a click opens it whole, on the next frame.
  versions.load();
  loadDoc(lsAtMount(host.docId));
  let readAt = 0;
  const again = () => {
    if (!pop.hidden || Date.now() - readAt < 2000) return;
    readAt = Date.now();
    versions.load();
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
      versions.closed();
      clearInterval(ticker);
      return;
    }
    position();
    publishing.reset();
    if (advMore.open) template.load();
    versions.opened();
    publishing.render();
    access.opened();
    renderPage();
    // Relative times ("4 minutes ago") move on while it's open, every 30 seconds.
    ticker = window.setInterval(() => {
      versions.render();
      publishing.render();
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
      pending[key] = window.setTimeout(() => (key == "doc" ? loadDoc() : versions.load()), 120);
    },
    contains,
  };
}

window.ergaSettings = { mount };
