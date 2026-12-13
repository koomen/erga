// What the shell hears of the caret in the editor (erga-context): its line, the selection and the page's HTML near it,
// for the agent's context and feedback. At most once in CONTEXT_MS while the selection moves; at once when asked.

import type { EditorState } from "@codemirror/state";
import { sourceNear } from "../../shared/feedback-context";

const CONTEXT_MS = 150;

/** The caret's context for `tell`, from the editor's `state` in the document at `path` (none: nothing to say). */
export function caretContext(tell: (m: unknown) => void, state: () => EditorState | undefined, path: () => string | undefined) {
  let timer = 0,
    at = 0;
  function stop() {
    clearTimeout(timer);
    timer = 0;
  }
  /** Says it now. */
  function send(s = state()) {
    stop();
    const p = path();
    if (!s || p === undefined) return;
    at = Date.now();
    const sel = s.selection.main,
      startLine = s.doc.lineAt(sel.from),
      endLine = s.doc.lineAt(sel.to);
    tell({
      type: "erga-context",
      path: p,
      context: {
        line: startLine.number,
        endLine: endLine.number,
        ...(sel.empty ? {} : { selected: s.sliceDoc(sel.from, sel.to).slice(0, 4001) }),
        lineText: startLine.text.slice(0, 401),
        near: sourceNear(s.doc.toString(), sel.head),
      },
    });
  }
  /** Says it soon: CONTEXT_MS after it was last said. */
  function queue(s?: EditorState) {
    if (timer) return;
    const wait = CONTEXT_MS - (Date.now() - at);
    if (wait <= 0) send(s);
    else timer = window.setTimeout(() => send(), wait);
  }
  return {
    send,
    queue,
    /** The editor stopped: nothing waits, and the next queue says it at once. */
    reset() {
      stop();
      at = 0;
    },
  };
}
