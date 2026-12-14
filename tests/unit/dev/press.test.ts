// tests/e2e/helpers/press.ts: what the check of a press says in the page, of a press that the tab's document never heard.

import { expect, test } from "bun:test";
import { landed } from "../../e2e/helpers/press";

test("a press that the page never heard did not land, and is made again; a new page has no press to ask of", async () => {
  const g = globalThis as { window?: unknown };
  const press = { on: null as boolean | null, over: true, said: "at 9,9, the pointer did not come on it", stop() {} };
  g.window = { __press: press };
  try {
    // (The gates of 13 December: the pointer's move came to the button, the press went to the page under the bar.)
    expect(await landed(false)).toBe(false);
    expect(press.said).toContain("heard no press");
    press.on = true;
    expect(await landed(false)).toBe(true);
    press.on = false;
    expect(await landed(false)).toBe(false);
    // (A press on a link: the page that heard it is gone.)
    g.window = {};
    expect(await landed(false)).toBeNull();
  } finally {
    delete g.window;
  }
});
