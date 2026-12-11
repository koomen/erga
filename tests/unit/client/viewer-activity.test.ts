// The viewer's handler of the page's messages (client/viewer/nav.ts) holds a release for what the person does in the
// page as activityDoes says: a key, an edit or reading, never a focus. Held because a release that reloads a tab in use
// loses what the person was doing (the dictation fix, client/live/live.ts); in the editor this handler hears the page
// too, so a focus that held would hold for nothing.

import { expect, test } from "bun:test";

test("the page's activity holds a release in the viewer as activityDoes says", async () => {
  const g = globalThis as unknown as Record<string, unknown>;
  let hear: ((e: { data: unknown }) => void) | undefined;
  let held = 0;
  g.window = g;
  g.document = { querySelector: () => null, querySelectorAll: () => [], head: { appendChild: (x: unknown) => x } };
  g.location = { origin: "https://example.com", pathname: "/", search: "", hash: "" };
  g.ergaFrames = { from: () => true, send: () => {} };
  g.ergaLive = { activity: () => held++ };
  g.addEventListener = (type: string, fn: (e: { data: unknown }) => void) => type == "message" && (hear = fn);
  const { mountNav } = await import("../../../client/viewer/nav");
  mountNav();
  const says = (kind: string) => hear!({ data: { type: "erga-activity", kind } });
  says("focus");
  expect(held).toBe(0);
  for (const kind of ["key", "edit", "read"]) says(kind);
  expect(held).toBe(3);
});
