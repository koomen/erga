// The page as the shell served it (client/inline/viewer-frames.ts keeps the last one): the text it was made from. An
// edit can reach the room while the page loads, so the room's text is newer than the page's (reader.src). The editor
// starts from the page's own text, then takes the room's in place (frame.ts, edit): no page made again in a new frame.

import { textIn } from "../../shared/page-html";

let asked = 0;

/**
 * The text that the page at `path` (this window's pathname) was made from, if the shell served it and it has `digest`
 * (the page's: reader.src). Null if the shell has no such page, or doesn't answer in a second.
 */
export function servedText(shell: string, path: string, digest: string): Promise<string | null> {
  const id = ++asked;
  return new Promise((done) => {
    const end = (text: string | null) => {
      clearTimeout(timer);
      removeEventListener("message", heard);
      done(text);
    };
    const heard = (e: MessageEvent) => {
      if (e.source != window.parent || e.origin != shell || e.data?.type != "erga-served-text" || e.data.id !== id) return;
      end(typeof e.data.text == "string" ? textIn(e.data.text, digest) : null);
    };
    const timer = setTimeout(() => end(null), 1000);
    addEventListener("message", heard);
    window.parent?.postMessage({ type: "erga-served", id, path }, shell);
  });
}
