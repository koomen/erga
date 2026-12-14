// A start at the scale of a large document (Erga Development, 2026-12-13: 654 text files of its 1,757, 20.7 M
// characters; its start, made in one buffer, put its document's object over 128 MB and no editor started). The start
// goes out in parts of about a page each, and the reader gets every file back.

import { expect, test } from "bun:test";
import * as Y from "yjs";
import { applyStart, decodeStart, startParts, statePages, STATE_PAGE } from "../../../contracts/room/socket.ts";
import { putText, texts } from "../../../document/model/content.ts";

test("a 21 MB start goes out in parts of about a page, and the reader gets every file", () => {
  const doc = new Y.Doc();
  const line = "Ω a line of a report, with words in it — ".repeat(30);
  doc.transact(() => {
    for (let i = 0; i < 1757; i++) {
      const t = new Y.Text();
      t.insert(0, `${i} ${line}`.repeat(9));
      putText(doc, `projects/p${i % 90}/report-${i}.md`, t);
    }
  });
  const parts = [...startParts({ type: "hello" }, statePages(doc))];
  const sent = parts.reduce((n, p) => n + p.length, 0);
  expect(sent).toBeGreaterThan(20_000_000);
  expect(Math.max(...parts.map((p) => p.length))).toBeLessThan(3 * STATE_PAGE);
  const all = new Uint8Array(sent);
  parts.reduce((at, p) => (all.set(p, at), at + p.length), 0);
  const reader = new Y.Doc();
  applyStart(reader, decodeStart(all).parts);
  expect(texts(reader).length).toBe(1757);
  expect(new Map(texts(reader).map(([p, t]) => [p, t.toString()]))).toEqual(new Map(texts(doc).map(([p, t]) => [p, t.toString()])));
});
