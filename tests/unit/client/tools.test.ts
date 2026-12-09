// The front end's tool runner (client/common/tools.ts): the parts of a page that read a document's ls as they mount
// share one request, and a read a moment later asks again.

import { afterEach, expect, test } from "bun:test";
import { lsAtMount } from "../../../client/common/tools";

const real = { fetch: globalThis.fetch, now: Date.now, location: (globalThis as { location?: unknown }).location };
afterEach(() => {
  globalThis.fetch = real.fetch;
  Date.now = real.now;
  (globalThis as { location?: unknown }).location = real.location;
});

test("three parts that mount at the same moment share one ls, each with its own copy; a later read asks again", async () => {
  (globalThis as { location?: unknown }).location = { search: "" };
  let now = 1000;
  Date.now = () => now;
  const asked: string[] = [];
  globalThis.fetch = (async (url: string, init: { body: string }) => {
    asked.push(`${url} ${init.body}`);
    return Response.json({ ok: true, result: { id: "doc12345", canEdit: true, entries: [{ path: "index.html", type: "page" }] } });
  }) as unknown as typeof fetch;

  // The pages' tree, then the share list and the settings a few ms later.
  const tree = lsAtMount("doc12345");
  now += 3;
  const share = lsAtMount("doc12345");
  now += 2;
  const settings = lsAtMount("doc12345");
  const [a, b, c] = await Promise.all([tree, share, settings]);
  expect(asked).toEqual(['/api/tools/ls {"document":"doc12345"}']);
  // What one part does to its answer, the others don't see.
  (a.entries as unknown[]).push({ path: "about.html", type: "page" });
  expect([a.entries.length, b.entries.length, c.entries.length]).toEqual([2, 1, 1]);

  // Another document's parts ask for their own.
  await lsAtMount("other123");
  expect(asked.length).toBe(2);
  // And a read later than a moment asks again: the answer is as new as its own would be.
  await lsAtMount("other123");
  expect(asked.length).toBe(2);
  now += 60;
  await lsAtMount("other123");
  expect(asked.length).toBe(3);
});

test("a failed ls fails for each part that shared it", async () => {
  (globalThis as { location?: unknown }).location = { search: "" };
  let now = 5000;
  Date.now = () => now;
  let calls = 0;
  globalThis.fetch = (async () => (
    calls++, Response.json({ ok: false, error: "You can't open that document." }, { status: 403 })
  )) as unknown as typeof fetch;
  const all = await Promise.all(
    [lsAtMount("nodoc123"), lsAtMount("nodoc123")].map((p) =>
      p.then(
        () => "ok",
        (e: Error) => e.message
      )
    )
  );
  expect([calls, ...all]).toEqual([1, "You can't open that document.", "You can't open that document."]);
  now += 60;
});
