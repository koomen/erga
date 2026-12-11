// The re-render law's judge (dev/oracles/rerender/law.ts) on records made by hand: what it allows, what it names.
import { describe, expect, test } from "bun:test";
import { judge, type Ran, type Seen, type Step } from "../../../dev/oracles/rerender/law";

const at = (y = 900, top = "Paragraph 13.") => ({ y, top });
const ran = (step: Step, from: number, seen: Seen[] = [], more: Partial<Ran> = {}): Ran => ({
  step,
  from,
  to: from + 1000,
  seen,
  blank: 0,
  before: at(),
  after: at(),
  keys: [],
  ...more,
});
const tab = (t: number): Seen => ({ e: "load", t, where: "shell", nav: "reload", path: "/a?edit", keep: false });
const page = (t: number): Seen => ({ e: "load", t, where: "page", nav: "navigate", path: "/a/index.html?erga-keep=1", keep: true });

describe("the re-render law", () => {
  test("typing, zoom and the panel may not reload anything", () => {
    const b = judge([
      ran({ k: "type", text: "x" }, 0, [page(500)]),
      ran({ k: "zoom", dir: "in" }, 1000, [tab(1500)]),
      ran({ k: "panel" }, 2000),
    ]);
    expect(b.map((x) => [x.at, x.kind])).toEqual([
      [0, "page reload"],
      [1, "tab reload"],
    ]);
  });

  test("a script change may reload the page, but not lose the place or flash", () => {
    expect(judge([ran({ k: "agentScript" }, 0, [page(300)])])).toEqual([]);
    const b = judge([ran({ k: "agentScript" }, 0, [page(300)], { blank: 2, after: at(100, "Paragraph 1.") })]);
    expect(b.map((x) => x.kind)).toEqual(["blank flash", "lost place"]);
  });

  test("a release reloads the tab once, later, only at a quiet moment", () => {
    const quiet = [
      ran({ k: "release" }, 0),
      ran({ k: "type", text: "x" }, 1000, [], { keys: [1500] }),
      ran({ k: "idle" }, 2000, [tab(4500)], { to: 5000, keys: [1500], blank: 3 }),
    ];
    expect(judge(quiet)).toEqual([]);
    const typing = [ran({ k: "release" }, 0), ran({ k: "dictate", text: "x" }, 1000, [tab(1600)], { keys: [1590] })];
    expect(judge(typing).map((x) => [x.law, x.kind, x.detail])).toEqual([
      ["rerender.release-waits-for-the-person", "tab reload", "a release's reload 10 ms after the person's input"],
    ]);
    // (A second reload for the same release is not allowed.)
    const twice = [ran({ k: "release" }, 0, [tab(3000)]), ran({ k: "idle" }, 4000, [tab(4500)])];
    expect(judge(twice).map((x) => [x.at, x.kind])).toEqual([[1, "tab reload"]]);
  });

  test("a large replacement in place is named, unless the page loaded at that moment", () => {
    const nodes: Seen = { e: "nodes", t: 400, where: "page", removed: 120, path: "/a/index.html" };
    expect(judge([ran({ k: "agentText" }, 0, [nodes])]).map((x) => x.kind)).toEqual(["page replaced in place"]);
    expect(judge([ran({ k: "agentScript" }, 0, [page(300), nodes])])).toEqual([]);
  });
});
