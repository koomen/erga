// Document settings' Versions section (client/pages/settings.ts mounts it): the latest ten, each with its number, the
// model's five-word description (a quiet placeholder until it arrives), when and who; the published one marked. A
// published version older than the latest ten shows in its own place: the latest five, a gap, then five around it (two
// newer, it, two older); only those five are read. Show older versions loads the ten before the oldest one shown.
//   - Restore, on hover or focus, makes a copy of a version the current one (restore_version). Then "Restored v3. Undo"
//     shows for 10 seconds: Undo puts back the document as it was (a restore of the version from just before).
//   - Get text shows the words of the open page as they were in a version; the ones selected go into the page.
// A read that failed says so under the list, and the line goes once a read works. Which versions show, for each answer
// of the server, is versions.ts's.

import { EDITORS_READ_VERSIONS } from "../../document/model/content";
import { esc } from "../../shared/html";
import { analyzeHtml } from "../../shared/manuscript";
import { timeAgo } from "../../shared/time";
import { runTool } from "../common/tools";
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

export const VERSIONS_CSS = `.ds-desc-none { color: var(--chrome); font-style: italic; }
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
.ds-n { flex: none; font: 600 12px/1.3 var(--font-mono); color: var(--soft); font-feature-settings: "tnum"; }
.ds-list .ds-n { grid-row: span 2; }
.ds-list .ds-desc { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--fg-strong, var(--fg)); font-size: 13px; }
.ds-list .ds-meta { grid-column: 2 / span 2; font-size: 11.5px; color: var(--chrome); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ds-tags { display: flex; gap: 4px; }
.ds-tag.live { color: #1f7a45; background: #e5f4ea; }
html.page-dark body .ds-tag.live { color: #7fd6a0; background: color-mix(in srgb, #2f9e5b 22%, transparent); }
.ds-list li.ds-gap { display: block; padding: 3px 0 3px 42px; font-size: 11.5px; color: var(--chrome); }
.ds-foot { display: flex; align-items: baseline; gap: 10px; margin: 6px 0 0; font-size: 11.5px; color: var(--chrome); }
.ds-skel { height: 12px; border-radius: 6px; background: var(--code-bg); margin: 10px 0; animation: ds-pulse 1.1s ease-in-out infinite alternate; }
@keyframes ds-pulse { from { opacity: 0.5; } to { opacity: 1; } }
`;

export const VERSIONS_HTML = `    <section class="ds-history" aria-labelledby="ds-history-title">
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

export interface VersionsHost {
  /** The settings popover. */
  pop: HTMLElement;
  docId: string;
  /** The document's published version, if it has one. */
  published(): number | null;
  /** The page shown now. */
  page(): string | undefined;
  /** The versions were read: what else shows the current one draws again. */
  changed(): void;
  /** Closes the popover. */
  close(): void;
}

export function versionsSection(host: VersionsHost) {
  const { pop, docId } = host;
  const $ = <T extends HTMLElement = HTMLElement>(id: string) => pop.querySelector<T>(`#${id}`)!;
  const list = $("ds-list"),
    totalEl = $("ds-total"),
    foot = $("ds-foot"),
    footText = $("ds-foot-text"),
    olderBtn = $("ds-older"),
    histError = $("ds-hist-error");
  let vstate: VersionsList = EMPTY_VERSIONS;
  let loadError: string | null = null;
  let loadSeq = 0;

  async function load() {
    const seq = ++loadSeq;
    try {
      const d = await runTool("versions", { document: docId, limit: refreshLimit(vstate) });
      if (seq != loadSeq || !("versions" in d)) return;
      vstate = applyRefresh(vstate, d, host.published());
      loadError = null;
      // (A line from a read that failed before is old news now.)
      histError.textContent = "";
      render();
      host.changed();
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
    const r = await runTool("versions", { document: docId, before: oldest.id, limit: RECENT }).catch((e: Error) => {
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
    const r = await runTool("versions", { document: docId, before: `v${d + 3}`, limit: 5 }).catch((e: Error) => {
      histError.textContent = `Couldn't load the published version: ${e.message}`;
      return null;
    });
    if (!r || !("versions" in r) || seq != aroundSeq) return;
    vstate = applyAround(vstate, d, r.versions);
    render();
  }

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
      const r = await runTool("restore_version", { document: docId, version: id });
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
        vstate = applyRefresh(vstate, next, host.published());
      }
      render();
      list.querySelector<HTMLElement>("li")?.scrollIntoView({ block: "nearest" });
      load();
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
    const path = host.page();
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
      const items = await runTool("read", { document: docId, path, version, selector: "body" });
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
            host.close();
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
      const tags = v.n == host.published() ? `<span class="ds-tag live">Published</span>` : "";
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

  return {
    load,
    render,
    /** The current version's number, once the versions are read. */
    current: () => vstate.data?.current.n ?? null,
    /** The document's published version may be another now. */
    publishedChanged() {
      vstate = syncPublished(vstate, host.published());
      if (vstate.data) render();
      loadAround();
    },
    /** The popover opens. */
    opened() {
      // (A refresh that failed while it was closed says so.)
      histError.textContent = loadError && vstate.data ? `Couldn't refresh the versions: ${loadError}` : "";
      render();
      if (!vstate.data) load();
    },
    closed: closePassage,
  };
}
