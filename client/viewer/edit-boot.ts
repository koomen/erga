// Going into the editor and back, on a document's page (server/pages/viewer.ts), for those who may: the pencil, ⌘⇧E, the
// editor's eye, the browser's back and forward, or a page opened with ?edit. Only the address's ?edit changes
// (replaceState: no entry in the history, so one Back leaves the page), never the page. client/common/edit-phase.ts
// decides; this script does what it says. The first time in,
// the editor's controls and styles (client/editor.html, in the page already) go on, its socket opens (ergaConnect) and
// its code loads (`scripts`: it and its first chunks), which takes the socket over; it loads the editor's half into the
// page in the frame, which stays as it is (client/shell/page-frame.ts). The editor's controls fade in over the viewer's
// once it's ready (client/shell/main.ts calls ergaShell.ready), and out again on the way back; the editor keeps running
// meanwhile (its half in the page stops, and stays in the room: contracts/page/mode.ts, standby), so going back in is
// immediate and connects nothing more.
// Viewing, it fetches the editor's files while the browser is idle, and starts the editor, out of sight, as the pointer or
// the focus comes to the pencil: the click finds it running, or nearly. `built`: the
// editor's files this page uses that its elements don't name (client/live/live.ts compares them with the server's).

import { decodeFromPage } from "../../contracts/page/messages";
import { isMac } from "../../shared/browser/app-keys";
import { ms } from "../../shared/browser/timescale";
import { type EditEvent, type Effect, looks, next, start } from "../common/edit-phase";
import { initial, NOTE_MS, type NoteEffect, type NoteEvent, step as noteStep, STUCK_MS } from "../common/start-note";
import { asUser } from "../common/tools";

/** The editor, once it runs (client/shell/main.ts, window.ergaPage): what this script asks of it. */
type Editor = { pagePath: string; setEditing(on: boolean): void };

export function mountEditBoot(scripts: string[], built: Record<string, string>): void {
  const body = document.body;
  const editor = () => window.ergaPage as Editor | undefined;
  /** The page the viewer shows (client/viewer/nav.ts owns it). */
  const shown = () => document.querySelector<HTMLMetaElement>('meta[name="erga-page"]')?.content || "";
  // Viewing, its room is woken ahead (prefetch): asking for its details opens it.
  const base = document.querySelector<HTMLMetaElement>('meta[name="erga-base"]')!.content;
  const wake = () =>
    fetch(asUser(base + "/api/doc")).then(
      (r) => r.body?.cancel(),
      () => {}
    );
  // Into the editor, once: its socket (opening already, at ?edit), its styles and controls (in the page), then its code.
  const load = () => {
    window.ergaBuilt = built;
    ergaConnect();
    // (The page loads its half of the editor meanwhile: page-runtime/reader/page-scripts.ts.)
    ergaFrames.send({ type: "erga-warm" });
    for (const href of scripts.slice(1))
      document.head.append(Object.assign(document.createElement("link"), { rel: "modulepreload", href }));
    ergaShellStyle();
    // (Made and put in the page the first time, then left in place: moved, its parts would start again, and the editor's
    // own actions would not animate the next time in.)
    ergaControls();
    const script = Object.assign(document.createElement("script"), { type: "module", src: scripts[0] });
    script.onerror = () => dispatch({ type: "failed" });
    body.append(script);
  };
  let closing = 0;
  const run: Record<Effect, () => void> = {
    load,
    "editor-on": () => editor()?.setEditing(true),
    "editor-off": () => editor()?.setEditing(false),
    // Out: the title as the editor has it (renamed there meanwhile), so the viewer's breadcrumbs take over unmoved.
    "take-title": () => {
      const title = document.getElementById("doc-title-text")?.textContent;
      const here = document.querySelector(".erga-crumbs .erga-here > span");
      if (title && here) here.textContent = title;
    },
    // Out of the editor: its actions fade and the bar closes first (client/inline/viewer.css, .edit-group),
    // with the editor's row still up; then the viewer's, the same buttons in the same places, takes over.
    "close-later": () => {
      closing = window.setTimeout(() => dispatch({ type: "closed" }), 250);
    },
    "cancel-close": () => clearTimeout(closing),
    // Its controls run now; what moves moves again from the next frame.
    unrestore: () => requestAnimationFrame(() => requestAnimationFrame(() => body.classList.remove("erga-restored", "no-motion"))),
    "drop-edit": () => history.replaceState(history.state, "", ergaWithEdit(location.pathname, false) + location.hash),
    // (The address has ?edit already: the pencil put it there, or Back. A reload, as going to the same address with a hash
    // in it loads nothing.)
    retry: () => location.reload(),
  };
  let state = start(body.classList.contains("erga-editing"), !!window.ergaRestored);
  function render() {
    const l = looks(state.state);
    body.classList.toggle("erga-editing", l.editing);
    body.classList.toggle("erga-closing", l.closing);
    body.classList.toggle("erga-editor-ready", l.ready);
    const wrap = document.getElementById("erga-editor");
    if (wrap) wrap.inert = !l.live;
    // The pencil is one button, viewing and editing: blue while editing, when it goes back to the page.
    const pencil = document.querySelector<HTMLAnchorElement>(".erga-edit-button");
    const on = l.editing && !l.closing;
    pencil?.setAttribute("aria-pressed", String(on));
    pencil?.setAttribute("aria-label", on ? "Editing: stop, and view the page" : "Edit");
    // Its address, for a new tab: the page in the viewer while editing, else its editor.
    if (pencil) pencil.setAttribute("href", ergaWithEdit(new URL(pencil.href).pathname, !on));
    let note = document.querySelector(".erga-edit-failed");
    if (l.failed && !note) {
      note = Object.assign(document.createElement("p"), {
        className: "erga-edit-failed",
        textContent: "The editor didn't load. Click the pencil to try again.",
      });
      note.setAttribute("role", "alert");
      body.append(note);
    } else if (!l.failed) note?.remove();
  }
  function dispatch(e: EditEvent) {
    state = next(state.state, e);
    render();
    for (const effect of state.effects) run[effect]();
    needed();
  }
  // The note by the pencil while the editor loads (client/common/start-note.ts): under the controls, the page free.
  let note = initial;
  const say = (reload: boolean) => {
    let el = document.querySelector(".erga-start-note");
    if (!el) {
      el = Object.assign(document.createElement("p"), { className: "erga-start-note" });
      el.setAttribute("role", "status");
      body.append(el);
    }
    el.textContent = "Loading the editor...";
    if (!reload) return;
    const again = Object.assign(document.createElement("button"), { type: "button", textContent: "Reload" });
    again.addEventListener("click", () => location.reload());
    el.append(" It hasn't loaded in a minute. ", again);
  };
  const noted: Record<NoteEffect, () => void> = {
    time: () => {
      const run = note.run;
      setTimeout(() => tell({ type: "slow", run }), NOTE_MS);
      setTimeout(() => tell({ type: "stuck", run }), ms(STUCK_MS));
    },
    show: () => say(false),
    reload: () => say(true),
    hide: () => document.querySelector(".erga-start-note")?.remove(),
  };
  function tell(e: NoteEvent) {
    const n = noteStep(note, e);
    note = n.state;
    for (const effect of n.effects) noted[effect]();
  }
  /** Editing on or off, as the state says now: the note's word. */
  let need = false;
  function needed() {
    const now = state.state.phase == "booting" || state.state.phase == "editing";
    if (now != need) tell({ type: "need", on: (need = now) });
  }
  const edit = (on: boolean) => dispatch({ type: "edit", on, motion: !matchMedia("(prefers-reduced-motion: reduce)").matches });
  window.ergaShell = {
    ready: () => {
      tell({ type: "shell" });
      dispatch({ type: "ready" });
    },
    // (The editor's own welcome says the document is missing or refused: nothing loads any more.)
    ended: () => tell({ type: "need", on: false }),
  };
  // The pencil moves left to make room for the editor's actions (client/inline/viewer.css, .edit-group):
  // a press on it holds the pointer, so it is the pencil's click even when the pencil has moved from under it by the
  // time the button comes up.
  document.addEventListener("pointerdown", (e) => {
    const a = (e.target as Element | null)?.closest?.(".erga-edit-button");
    if (a && !e.button) a.setPointerCapture(e.pointerId);
  });
  document.addEventListener("click", (e) => {
    const a = (e.target as Element | null)?.closest?.(".erga-edit-button");
    if (!a || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    // Into the editor, or (editing, and not on the way out already) out of it.
    const on = !(looks(state.state).editing && !looks(state.state).closing);
    // The same entry, for the page shown (the page's place in its address, #3, stays: it is the same page): Back goes
    // to what came before this page, never through the editor's on and off.
    const page = shown() || editor()?.pagePath;
    history.replaceState(
      { ...history.state, ergaPage: page || undefined },
      "",
      ergaWithEdit(location.pathname == "/" ? "/" : ergaPageAddress(), on) + location.hash
    );
    // The editor running on another page (the viewer went to it since): that page's editor, loaded afresh.
    const at = editor()?.pagePath;
    if (on && at != null && page && page != at) location.reload();
    else edit(on);
  });
  // ⌘⇧E (Ctrl+Shift+E off a Mac) opens and closes the editor, as a click on the pencil does: pressed here, or in the page
  // (its first script says so: page-runtime/reader/reader.ts).
  const pencil = () => {
    const on = looks(state.state).editing && !looks(state.state).closing;
    document.querySelector<HTMLElement>(on ? "#btn-edit" : ".erga-edit-button")?.click();
  };
  window.addEventListener("keydown", (e) => {
    if (!(isMac ? e.metaKey : e.ctrlKey) || !e.shiftKey || e.altKey || e.key.toLowerCase() != "e" || e.isComposing) return;
    e.preventDefault();
    pencil();
  });
  addEventListener("message", (e) => {
    const m = ergaFrames.from(e) ? decodeFromPage(e.data) : null;
    if (m?.type == "erga-edit-key") pencil();
    else if (m?.type == "erga-on") tell({ type: "page", on: m.on });
    // If the one "on" was missed, a local change also proves this page is editing. A press or focus doesn't.
    else if (m?.type == "erga-activity" && m.kind == "edit" && note.wait != "no") tell({ type: "page", on: true });
  });
  // Back and forward: editing follows the address. The entry's page is the editor's to open, in place (client/shell/pages.ts,
  // popstate: it reads the entry's ergaPage), never the page shown, which the frame's own history may not have brought back yet.
  addEventListener("popstate", () => edit(ergaEditAddress()));
  // Viewing, the editor's files are fetched ahead, at low priority, and its room woken (its details asked for), once the
  // document has loaded (its frame and everything in it) and the browser is idle, so it never competes with the document
  // itself. The page fetches its half of the editor ahead too. The pointer or the focus on the pencil starts the editor.
  let fetched = false;
  const prefetch = () => {
    if (fetched) return;
    fetched = true;
    for (const href of scripts) document.head.append(Object.assign(document.createElement("link"), { rel: "prefetch", href }));
    ergaFrames.send({ type: "erga-prefetch" });
    wake();
  };
  for (const type of ["pointerover", "focusin"])
    document.addEventListener(type, (e) => {
      if (!(e.target as Element | null)?.closest?.(".erga-edit-button")) return;
      prefetch();
      dispatch({ type: "warm" });
    });
  render();
  for (const effect of state.effects) run[effect]();
  needed();
  // Reloaded in the editor, its controls are up already (viewer-editing-body.ts), shown as if it were ready (but inert)
  // until it is; its code not there in a while, the viewer's controls, with the pencil waiting, as on any way in.
  if (window.ergaRestored) setTimeout(() => dispatch({ type: "restore-timeout" }), 8000);
  if (state.state.phase == "viewing") {
    const idle = () => (window.requestIdleCallback ?? setTimeout)(prefetch);
    if (document.readyState == "complete") idle();
    else addEventListener("load", idle, { once: true });
  }
}
