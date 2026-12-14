// An agent's view of a large document's editor (eval_in_page, editor: true): the editor's start comes in about 25
// answers of /api/start and took 9–11 s in all, so the render's fixed 8 s wait gave "The editor didn't start in 8 s"
// on a first try (Erga Development, 2026-12-14 UTC). The render waits while the start keeps getting answers; a start with
// no answer for EDITOR_MS stops the wait. The whole render stays within RENDER_MS.

import { expect, test } from "bun:test";
import { EDITOR_MS, editorWaitOver } from "../../../worker/render.ts";

test("the wait for the editor goes on while its start gets answers, and ends once none came for EDITOR_MS", () => {
  const began = 1_000;
  // The start's last answer so far came 12 s after the wait began: EDITOR_MS from then, the editor may still start.
  const last = began + 12_000;
  expect(editorWaitOver(last + EDITOR_MS, began, last)).toBe(false);
  expect(editorWaitOver(last + EDITOR_MS + 1, began, last)).toBe(true);
  // No answer at all: EDITOR_MS from the wait's start.
  expect(editorWaitOver(began + EDITOR_MS, began, 0)).toBe(false);
  expect(editorWaitOver(began + EDITOR_MS + 1, began, 0)).toBe(true);
});
