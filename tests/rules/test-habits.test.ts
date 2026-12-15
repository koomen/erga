// Four habits that tests must not pick up again, each checked in the tests' own text:
//
// - a fixed pause (`await sleep(150)`): it is slow when the code is fast and fails when the machine is busy. Wait for a
//   state: a loop with a condition (`until`, `expect.poll`). A pause of 0 ms (a tick) and a loop's own pause don't count.
// - `toMatchObject` with `expect.any(...)`: Bun 1.4.2 writes the matcher into the object it checks, and a later read
//   of that field gets `{}`. Check the fields with `toEqual` on a list.
// - a press at a place (`page.mouse.click(x, y)`, `mouse.down()`) on an element whose place was read before: on a busy
//   machine the element has moved by then, and the press lands beside it. Press the element: `pressOn` or `clickOn`
//   (tests/e2e/helpers/press.ts). The ones listed press a place on purpose (text, a point of the page, a press held down).
// - a route that the test takes away again (`page.unroute(...)`, `unrouteAll()`): as the last one goes, a request that
//   the tab starts in that moment gets no answer, ever. Hold the request in the tab: `hold` (tests/e2e/helpers/hold.ts).
// - a test's server on a port with no `hostname` (`Bun.serve({ port: 0 })`): it listens on every address, and another
//   server can still take 127.0.0.1 at the same port and answer for it (2026-12-11: "runner 400" in the merger's gate).
//   Name it: `hostname: "127.0.0.1"`, and ask that address. This one is checked in tests/ and dev/, with no list.
//
// The files that have one today are listed with their count. A listed file may not get more, and no other file may
// get one. When you take one out, lower its number.

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");

const PAUSE =
  /\bawait (?:Bun\.)?sleep\(\s*([\d_]+)\s*\)|\bawait new Promise(?:<\w+>)?\(\((\w+)\) => setTimeout\(\2, ([\d_]+)\)\)|\.waitForTimeout\(/g;

/** The fixed pauses of a test file's text: not a pause of 0 ms, and not one on a loop's own line. */
export function pauses(text: string): number {
  let n = 0;
  for (const line of text.split("\n")) {
    if (/\b(for|while) \(/.test(line)) continue;
    for (const m of line.matchAll(PAUSE)) if (Number((m[1] ?? m[3] ?? "1").replaceAll("_", "")) > 0) n++;
  }
  return n;
}

/** The `toMatchObject(...)` calls of the text that hold an `expect.any(`. */
export function matcherBugs(text: string): number {
  let n = 0;
  for (let at = text.indexOf(".toMatchObject("); at >= 0; at = text.indexOf(".toMatchObject(", at + 1)) {
    let depth = 0;
    let end = at + ".toMatchObject".length;
    do {
      if (text[end] == "(") depth++;
      else if (text[end] == ")") depth--;
      end++;
    } while (depth > 0 && end < text.length);
    if (text.slice(at, end).includes("expect.any(")) n++;
  }
  return n;
}

/** The presses at a place of a test file's text. */
export const presses = (text: string): number => text.match(/\bmouse\.(click|down)\(/g)?.length ?? 0;

const PRESSES: Record<string, number> = {
  "tests/e2e/access/tokens.e2e.ts": 1,
  "tests/e2e/agent/tools.e2e.ts": 1,
  // (A drag that starts between the controls, where there is no element to press, and is held over the page.)
  "tests/e2e/agent/turn.e2e.ts": 1,
  "tests/e2e/comments/comments.ts": 1,
  "tests/e2e/documents/list.e2e.ts": 1,
  // (One more: a press held on a row's button while the tree's news comes.)
  "tests/e2e/documents/tree.e2e.ts": 6,
  "tests/e2e/editor/format.e2e.ts": 1,
  // (A button on a file's badge, in a shadow root of the page's frame: pressOn reaches the tab's own document.)
  "tests/e2e/editor/steady-helpers.ts": 1,
  "tests/e2e/editor/steady.e2e.ts": 1,
  "tests/e2e/helpers/editor.ts": 2,
  "tests/e2e/helpers/press.ts": 2,
  "tests/e2e/publishing/publishing.e2e.ts": 1,
  "tests/e2e/page-model/page-model.e2e.ts": 1,
  "tests/e2e/shell/open.e2e.ts": 1,
  "tests/e2e/shell/panels.e2e.ts": 1,
  // (A drag on a canvas: it draws a box, pulls an arrow out of a dot, moves the camera.)
  "tests/e2e/templates/canvas.e2e.ts": 1,
  // (deckPress, moved here from tests/e2e/agent/samples.ts: a control in the deck editor's shadow root, in the page's frame.)
  "tests/e2e/templates/slides-deck.e2e.ts": 1,
  // (Presses and drags on a design board, in the page's frame, at points with no element of their own: a frame's
  // ground, its corner, half off the frame, the gap between two frames.)
  "tests/e2e/templates/board.e2e.ts": 1,
  // (Drags on a 3D scene's canvas, which look around and slide an object, and clicks on an object in it and on its
  // ground, which select and let go; and drags of its ring's knob and of a corner's square to points with no element.)
  "tests/e2e/templates/scene.e2e.ts": 8,
  "tests/e2e/templates/templates.e2e.ts": 3,
  // (A click on a block of a paper under the document's zoom, in a shadow root of the page's frame: the viewer draws
  // the frame larger, and a locator's box is where the frame is at 100%.)
  "tests/e2e/templates/typst-paper.ts": 1,
  // (One more, dragTo, moved here from talk.e2e.ts for its two files: drags on the talk, in the page's frame, on a
  // stop off its text, on an image of a stop, and on a chip of its strip, in a shadow root of that frame: pressOn
  // reaches the tab's own document.)
  "tests/e2e/templates/templates.ts": 3,
  "tests/e2e/versions/versions.e2e.ts": 1,
  // (A drag of the agent pane's grip, held while the pointer moves: the step waits until the page says it resizes.)
  "tests/e2e/viewer/live.e2e.ts": 1,
  "tests/e2e/viewer/reader.e2e.ts": 1,
};
const PAUSES: Record<string, number> = {
  "tests/e2e/helpers/editor.ts": 1,
  "tests/e2e/helpers/fixtures.ts": 1,
  "tests/e2e/helpers/server.ts": 2,
  "tests/unit/agents/agent-turn.test.ts": 1,
  "tests/unit/document/document.test.ts": 1,
  "tests/unit/shared/shared-helpers.test.ts": 1,
};
const MATCHERS: Record<string, number> = {
  "tests/unit/server/comments.test.ts": 1,
};

/** The routes that a test file's text takes away again. */
export const unroutes = (text: string): number => text.match(/\.unroute(All)?\(/g)?.length ?? 0;

/** The `Bun.serve(...)` calls of the text that listen on a port and name no hostname (a unix socket has none). */
export function wildServers(text: string): number {
  let n = 0;
  for (let at = text.indexOf("Bun.serve("); at >= 0; at = text.indexOf("Bun.serve(", at + 1)) {
    let depth = 0;
    let end = at + "Bun.serve".length;
    for (; end < text.length; end++) {
      if (text[end] == "(") depth++;
      else if (text[end] == ")" && --depth == 0) break;
    }
    const call = text.slice(at, end + 1);
    if (!/\bhostname\s*:/.test(call) && !/\bunix\s*[:,}]/.test(call)) n++;
  }
  return n;
}

const files = () =>
  Bun.spawnSync(["git", "ls-files", "--cached", "--others", "--exclude-standard", "tests"], { cwd: ROOT })
    .stdout.toString()
    .trim()
    .split("\n")
    .filter((f) => /\.ts$/.test(f) && !f.startsWith("tests/e2e/fixtures/") && f != "tests/rules/test-habits.test.ts");

function over(count: (text: string) => number, listed: Record<string, number>): string[] {
  const wrong: string[] = [];
  for (const f of files()) {
    let text: string;
    try {
      text = readFileSync(join(ROOT, f), "utf8");
    } catch {
      continue; // deleted in the working tree
    }
    const n = count(text);
    if (n > (listed[f] ?? 0)) wrong.push(`${f}: ${n}, and its limit is ${listed[f] ?? 0}`);
  }
  return wrong;
}

test("the counters see a fixed pause and the matcher bug, and not a loop's pause or a tick", () => {
  expect(
    pauses("await sleep(150);\n  await Bun.sleep(20);\nawait new Promise((r) => setTimeout(r, 50));\nawait page.waitForTimeout(100);")
  ).toBe(4);
  expect(
    pauses("for (let i = 0; i < 9 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));\nawait sleep(0);\nawait until(() => ok());")
  ).toBe(0);
  expect(matcherBugs("expect(a).toMatchObject({ id: expect.any(String) });\nexpect(a).toMatchObject({ n: fn(1) });")).toBe(1);
});

test("no test gets a new fixed pause: wait for a state", () => {
  expect(over(pauses, PAUSES)).toEqual([]);
});

test("no test gets a new press at a place: press the element (tests/e2e/helpers/press.ts)", () => {
  expect(presses("await page.mouse.click(r.x, r.y);\nawait mouse.down();\nawait pressOn(page, sel);")).toBe(2);
  expect(over(presses, PRESSES)).toEqual([]);
});

test("no test takes a route away again: hold the request in the tab (tests/e2e/helpers/hold.ts)", () => {
  expect(unroutes('await page.unroute(API);\nawait tab.page.context().unrouteAll({ behavior: "wait" });\nawait calls.end();')).toBe(2);
  expect(over(unroutes, {})).toEqual([]);
});

test("no test gets a new toMatchObject with expect.any: use toEqual on a list", () => {
  expect(over(matcherBugs, MATCHERS)).toEqual([]);
});

test("no test's server listens on every address: name its hostname", () => {
  expect(
    wildServers(
      'Bun.serve({ port: 0, fetch: () => new Response("") });\nBun.serve({ hostname: "127.0.0.1", port: 0, fetch });\nBun.serve({ unix: sock, fetch });\nBun.serve({ unix, fetch });'
    )
  ).toBe(1);
  const wrong: string[] = [];
  for (const f of Bun.spawnSync(["git", "ls-files", "--cached", "--others", "--exclude-standard", "tests", "dev"], { cwd: ROOT })
    .stdout.toString()
    .split("\n")
    .filter((f) => f.endsWith(".ts") && f != "tests/rules/test-habits.test.ts")) {
    let text: string;
    try {
      text = readFileSync(join(ROOT, f), "utf8");
    } catch {
      continue;
    }
    const n = wildServers(text);
    if (n) wrong.push(`${f}: ${n}`);
  }
  expect(wrong).toEqual([]);
});
