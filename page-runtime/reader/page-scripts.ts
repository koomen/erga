// Erga's own scripts into the page, with their chunks: the editor's (room sync), and its page tools.
//
// Room sync, into this page: at once when the viewer opened the page in the editor (?erga-edit), else when it asks.
// (Its chunks' integrity is the import map's, before this script: readerPage puts it there.) It imports the text
// editor itself, where the page takes typing (page-runtime/room/frame.ts): the text editor's chunks are fetched beside it
// here, so that they are there by then. A page with an editor of its own takes none, and says so as its script runs
// (ergaEditor.register: page-editing-api.ts): once the page is parsed, its scripts have run.

import type { ReaderConfig } from "../../shared/page-html";

/** `parsed`: the page's own scripts have run. */
export function pageScripts(C: ReaderConfig, parsed: () => boolean) {
  const head = () => document.head || document.documentElement;
  function link(rel: string, href: string, integrity?: string) {
    const l = document.createElement("link");
    l.rel = rel;
    l.href = href;
    l.crossOrigin = "anonymous";
    l.setAttribute("data-erga", "");
    if (integrity) l.integrity = integrity;
    head().append(l);
  }
  let loading = false;
  const takesText = () => (window as Window & { __ergaText?: () => boolean }).__ergaText?.() !== false;
  function loadEditor() {
    const editor = C.editor;
    if (loading || !editor) return;
    loading = true;
    addScript(editor);
    const text = () => takesText() && preload(editor.text);
    if (parsed()) text();
    else document.addEventListener("DOMContentLoaded", text, { once: true });
  }
  /** Erga's chunks, fetched ahead of the script that imports them (their integrity is the import map's, before this script). */
  function preload(hrefs: string[]) {
    const map = C.editor ? C.editor.map : {};
    for (const href of hrefs) link("modulepreload", href, map[href]);
  }
  /** One of Erga's scripts into this page, with its chunks. */
  function addScript(script: { src: string; integrity: string; preload: string[] }) {
    preload(script.preload);
    const s = document.createElement("script");
    s.type = "module";
    s.crossOrigin = "anonymous";
    s.src = script.src;
    s.setAttribute("data-erga", "");
    if (script.integrity) s.integrity = script.integrity;
    head().append(s);
  }

  return {
    add: addScript,
    loadEditor,
    /** The editor's files, fetched for later, while it has not started. */
    prefetchEditor() {
      const editor = C.editor;
      if (!editor || loading) return;
      for (const href of [editor.src, ...editor.preload, ...(takesText() ? editor.text : [])]) link("prefetch", href);
    },
  };
}
