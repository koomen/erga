// A start at the scale of a large document (Erga Development, 2026-12-13: 654 text files of its 1,757, 20.7 M
// characters; a 22 MB start in one answer, which an agent's view of the page refuses past 8 MiB: worker/render.ts).
// The start comes in answers of about START_ANSWER, each in parts of about a page, and the reader gets every file back.

import { expect, test } from "bun:test";
import * as Y from "yjs";
import {
  applyStart,
  nextDocsStart,
  readVectors,
  startParts,
  START_ANSWER,
  STATE_PAGE,
  wholeStart,
} from "../../../contracts/room/socket.ts";
import { DocSet, putText, texts } from "../../../document/model/content.ts";

test("a 21 MB start comes in answers of about 1 MB, in parts of about a page, and the reader gets every file", async () => {
  const doc = new DocSet();
  const line = "Ω a line of a report, with words in it — ".repeat(30);
  doc.transact(() => {
    for (let i = 0; i < 1757; i++) {
      const t = new Y.Text();
      t.insert(0, `${i} ${line}`.repeat(9));
      putText(doc, `projects/p${i % 90}/report-${i}.md`, t);
    }
  });
  const answers: number[] = [];
  let largest = 0;
  const ask = (have: Uint8Array) => {
    const { parts, next } = nextDocsStart(doc.all(), readVectors(have));
    const out = [...startParts(have.length ? {} : { type: "hello" }, parts, next)];
    largest = Math.max(largest, ...out.map((p) => p.length));
    const all = new Uint8Array(out.reduce((n, p) => n + p.length, 0));
    out.reduce((at, p) => (all.set(p, at), at + p.length), 0);
    answers.push(all.length);
    return all;
  };
  const { parts } = await wholeStart(ask(new Uint8Array()), async (next) => ask(next));
  expect(answers.reduce((a, b) => a + b)).toBeGreaterThan(20_000_000);
  expect(answers.length).toBeGreaterThan(16);
  // At most one struct (a file's text here, about 12 KB) past each budget.
  expect(Math.max(...answers)).toBeLessThan(START_ANSWER + (64 << 10));
  expect(largest).toBeLessThan(STATE_PAGE + (64 << 10));
  const reader = new DocSet();
  applyStart(reader, parts);
  expect(texts(reader).length).toBe(1757);
  expect(new Map(texts(reader).map(([p, t]) => [p, t.toString()]))).toEqual(new Map(texts(doc).map(([p, t]) => [p, t.toString()])));
});

// A start of a room that counted its own bytes and gave fewer docs than it has (document/api/http.ts: the texts it does
// not hold are read one at a time) asks for the rest even when those it gave all fit.
test("a start cut short by its caller has a next answer, which names what the first gave", () => {
  const doc = new DocSet();
  doc.transact(() => putText(doc, "a.md", new Y.Text("A")));
  const { parts, next } = nextDocsStart(doc.all(), new Map(), START_ANSWER, STATE_PAGE, true);
  expect([...parts].length).toBeGreaterThan(0);
  expect([...readVectors(next()).keys()].sort()).toEqual([...doc.all()].map(([key]) => key).sort());
});
