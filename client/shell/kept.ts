// What the editor keeps over a reload of its page, and how it comes back: its look, for the document's page to open with
// from its first frame, and what was open.

import { live } from "../live/client";
import { $, type Shell } from "./shell";

/** What the editor keeps of itself across a reload for a new release. */
export interface EditorKept {
  /** The page it was on: the rest applies only to the same one. */
  path: string;
  pages: boolean;
  settings: boolean;
}
/**
 * The editor's look, kept across a reload for the document's page to open with from its first frame (server/pages/viewer.ts,
 * editingHead): the window's size it was for, the classes on <html> and <body> that place things (of SHELL_HTML,
 * SHELL_BODY), <html>'s style (the layout's variables, layout.ts; the page's colour), and the controls this script fills
 * in as it starts (client/inline/viewer-editing-body.ts, PARTS: the title, the pencil, the avatars), as they were and as
 * the server made them, so none appears late and moves the others. (Only those this script sets afresh as it starts, never adds to: not the agent's conversation.)
 */
interface ShellKept {
  width: number;
  height: number;
  html: string[];
  body: string[];
  style: string;
  parts: NonNullable<ErgaRestored["parts"]>;
}
const SHELL_HTML = ["page-dark", "page-light", "page-white"],
  SHELL_BODY = ["agent-open", "agent-right", "layout-narrow"];

/**
 * The page reloads by itself for a new release of the editor, once the room has this tab's edits,
 * never while you drag or compose, and comes back as it was: the page and its caret, where it was
 * scrolled to, the cards that were open.
 * (The agent's panel keeps its own: its files, in person-agent.ts; its draft, the pane and its layout in this browser.) A reload by hand comes back
 * the same way, and so does the editor's look: the document's page opens with it from its first frame,
 * before this script has loaded.
 * `back`: what this page kept before the reload that opened it, if it did.
 */
export function keepEditor(shell: Shell, back: EditorKept | undefined): void {
  live((l) => {
    l.flush(() => shell.naming.flushTitle());
    l.keep(
      "editor",
      (): EditorKept => ({
        path: shell.pagePath,
        pages: !$("pages").hidden,
        settings: !!shell.docSettings?.isOpen(),
      }),
      { everyReload: true }
    );
    l.keep(
      "shell",
      (): ShellKept | null => {
        if (!shell.editor.state.editing) return null;
        const root = document.documentElement;
        return {
          width: innerWidth,
          height: innerHeight,
          html: SHELL_HTML.filter((c) => root.classList.contains(c)),
          body: SHELL_BODY.filter((c) => document.body.classList.contains(c)),
          style: root.style.cssText,
          parts: Object.fromEntries(
            Object.entries(window.ergaMade ?? {}).flatMap(([id, made]) => {
              const html = document.getElementById(id)?.outerHTML;
              return html ? [[id, { html, made }]] : [];
            })
          ),
        };
      },
      { everyReload: true }
    );
    // The first look at the editor's files: their builds, as it starts.
    l.check("the editor started");
  });
  if (back && back.path == shell.pagePath) {
    if (back.pages) requestAnimationFrame(() => shell.naming.togglePages(true));
    if (back.settings) void shell.chrome.loadSettings().then((s) => s?.toggle(true));
  }
}
