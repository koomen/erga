// A suggestion in a comment's card (page-runtime/room/comments-suggest.ts): its line, and where Accept puts it.

import { expect, test } from "bun:test";
import * as Y from "yjs";
import { anchorOfQuote } from "../../../contracts/page/anchors";
import { acceptAt, suggestHTML } from "../../../page-runtime/room/comments-suggest";

test("Accept puts a suggestion over its thread's words only while they are still what was quoted", () => {
  const doc = new Y.Doc();
  const text = doc.getText("t");
  text.insert(0, "= Trip\nWe fly to Lisbon.");
  const anchor = anchorOfQuote(text, "fly to Lisbon");
  if ("error" in anchor) throw new Error(anchor.error);
  expect(acceptAt(text, anchor, "fly to Lisbon")).toEqual({ from: 10, to: 23 });
  // Text before it moves it; it is the same words.
  text.insert(0, "// draft\n");
  expect(acceptAt(text, anchor, "fly to Lisbon")).toEqual({ from: 19, to: 32 });
  // Someone changed the words: not replaced. No text, or no anchor: nothing to replace.
  text.insert(22, "slowly ");
  expect(acceptAt(text, anchor, "fly to Lisbon")).toBeNull();
  expect([acceptAt(null, anchor, "fly to Lisbon"), acceptAt(text, null, "")]).toEqual([null, null]);
});

test("a suggestion's line shows its text as text, with Accept only for someone who can take it", () => {
  expect(suggestHTML(undefined, true)).toBe("");
  expect(suggestHTML("<b>x</b>", false)).toBe('<p class="sug"><ins>&lt;b&gt;x&lt;/b&gt;</ins></p>');
  expect(suggestHTML("", true)).toBe(
    '<p class="sug"><ins>(take these words out)</ins><button type="button" data-act="accept">Accept</button></p>'
  );
});
