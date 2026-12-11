// The re-render law's judge (dev/rerender/law.ts) on records made by hand: what it allows, what it names.
import { describe, expect, test } from "bun:test";
import { judge, type Look, QUIET_MS, type Ran, type Seen, type Step, unlike } from "../../../dev/rerender/law";

const at = (y = 900, top = "Paragraph 13. The ri") => ({ y, top });
const ran = (step: Step, from: number, seen: Seen[] = [], more: Partial<Ran> = {}): Ran => ({
  step,
  from,
  to: from + 1000,
  seen,
  blank: 0,
  frames: 10,
  before: at(),
  after: at(),
  keys: [],
  ...more,
});
const tab = (t: number): Seen => ({ e: "load", t, where: "shell", nav: "reload", path: "/a?edit", keep: false });
const page = (t: number, script?: number, path = "/a/index.html?erga-keep=1"): Seen => ({
  e: "load",
  t,
  where: "page",
  nav: "navigate",
  path,
  keep: true,
  ...(script == null ? {} : { script }),
});
const updated = (t: number): Seen => ({ e: "note", t, text: "Erga was updated" });
const kinds = (b: ReturnType<typeof judge>) => b.map((x) => [x.at, x.kind]);
const EVERY: Step[] = [
  { k: "type", text: "x" },
  { k: "dictate", text: "x" },
  { k: "compose", text: "x" },
  { k: "select", n: 1 },
  { k: "enter" },
  { k: "agentText" },
  { k: "agentStyle" },
  { k: "otherText" },
  { k: "diskText" },
  { k: "releaseStyle" },
  { k: "hide" },
  { k: "show" },
  { k: "zoom", dir: "in" },
  { k: "panel" },
  { k: "restart" },
  { k: "offline" },
  { k: "online" },
  { k: "away" },
  { k: "idle" },
];

describe("the re-render law", () => {
  test("no step but the person's reload and a script's change may reload anything, flash or lose the place", () => {
    for (const s of EVERY) {
      expect(kinds(judge([ran(s, 0, [page(500)])])), s.k).toEqual([[0, "page reload"]]);
      expect(kinds(judge([ran(s, 0, [tab(500)])])), s.k).toEqual([[0, "tab reload"]]);
      expect(kinds(judge([ran(s, 0, [], { blank: 1 })])), s.k).toEqual([[0, "blank flash"]]);
      expect(kinds(judge([ran(s, 0, [], { after: at(900, "Paragraph 1. The riv") })])), s.k).toEqual([[0, "lost place"]]);
    }
  });

  test("the place: by its scroll and by its text; for a step that scrolls (zoom, the panel, typing), by its text alone", () => {
    expect(kinds(judge([ran({ k: "idle" }, 0, [], { after: at(400) })]))).toEqual([[0, "lost place"]]);
    expect(judge([ran({ k: "zoom", dir: "in" }, 0, [], { after: at(1300) })])).toEqual([]);
    expect(kinds(judge([ran({ k: "zoom", dir: "in" }, 0, [], { after: at(1300, "Paragraph 1. The riv") })]))).toEqual([[0, "lost place"]]);
    expect(kinds(judge([ran({ k: "panel" }, 0, [], { after: null })]))).toEqual([[0, "lost place"]]);
    // (Zoomed in, the next paragraph is at the top; the one that was is still in the window.)
    const zoomed = { y: 931, top: "Paragraph 14. The ri", shown: ["Paragraph 13. The ri", "Paragraph 14. The ri"] };
    expect(judge([ran({ k: "zoom", dir: "in" }, 0, [], { after: zoomed })])).toEqual([]);
    expect(kinds(judge([ran({ k: "idle" }, 0, [], { after: zoomed })]))).toEqual([[0, "lost place"]]);
    // (Reading takes the place where the person scrolls; a reload or a lost document in it is still named.)
    expect(judge([ran({ k: "read" }, 0, [], { after: at(3824, "Paragraph 56. The ri") })])).toEqual([]);
    expect(kinds(judge([ran({ k: "read" }, 0, [], { after: null })]))).toEqual([[0, "lost place"]]);
    expect(kinds(judge([ran({ k: "read" }, 0, [tab(500)], { after: at(3824) })]))).toEqual([[0, "tab reload"]]);
  });

  test("the person's reload reloads the tab one time, and puts them back where they were", () => {
    expect(judge([ran({ k: "reload" }, 0, [tab(300), page(600)], { blank: 3 })])).toEqual([]);
    expect(kinds(judge([ran({ k: "reload" }, 0, [tab(300), tab(900)])]))).toEqual([[0, "tab reload"]]);
    const b = judge([ran({ k: "reload" }, 0, [tab(300)], { after: at(0, "Field notes") })]);
    expect(b.map((x) => [x.kind, x.detail.startsWith("after a tab reload")])).toEqual([["lost place", true]]);
  });

  test("a script's change reloads the page one time, with the new script, and no blank frame", () => {
    expect(judge([ran({ k: "agentScript" }, 0, [page(300, 1)])])).toEqual([]);
    expect(kinds(judge([ran({ k: "agentScript" }, 0, [page(300, 1), page(900, 1, "/a/index.html?erga-keep=2")])]))).toEqual([
      [0, "page reload"],
    ]);
    const b = judge([ran({ k: "agentScript" }, 0, [page(300, 1)], { blank: 2, after: at(100, "Paragraph 1. The riv") })]);
    expect(b.map((x) => x.kind)).toEqual(["blank flash", "lost place"]);
    // (A late reload that comes in the next script step with the script the page had: not that step's.)
    expect(kinds(judge([ran({ k: "agentScript" }, 0, [page(300, 1)]), ran({ k: "agentScript" }, 1000, [page(1200, 1)])]))).toEqual([
      [1, "page reload"],
    ]);
  });

  test("a release the page's code can talk to: no reload while the tab is shown; once hidden, one, and the page says why", () => {
    const shown = [ran({ k: "release" }, 0), ran({ k: "idle" }, 1000, [tab(4500), updated(4600)], { to: 5000 })];
    expect(judge(shown).map((x) => [x.law, x.kind])).toEqual([["rerender.release-waits-for-the-person", "tab reload"]]);
    const away = [
      ran({ k: "type", text: "x" }, 0, [], { keys: [500] }),
      ran({ k: "release" }, 1000, [], { keys: [500] }),
      ran({ k: "hide" }, 2000, [{ e: "nav", t: 2100 }, tab(2300)], { keys: [500], blank: 3 }),
      ran({ k: "show" }, 3000, [updated(3100)], { keys: [500] }),
    ];
    expect(judge(away)).toEqual([]);
    // (It says nothing: no word why.)
    expect(kinds(judge(away.map((r, i) => (i == 3 ? { ...r, seen: [] } : r))))).toEqual([[2, "no word why"]]);
    // (The history ends with the tab hidden: no person back to say it to.)
    expect(judge(away.slice(0, 3))).toEqual([]);
    // (A show before the hide is no coming back.)
    const before = [ran({ k: "hide" }, -3000), ran({ k: "show" }, -2000), ...away.slice(0, 3)];
    expect(judge(before)).toEqual([]);
    // (Hidden, and it never came.)
    expect(kinds(judge([...away.slice(0, 2), ran({ k: "hide" }, 2000, [], { to: 6000 }), ran({ k: "show" }, 6000)]))).toEqual([
      [3, "no reload"],
    ]);
    // (A reload that began while the tab was hidden, its document there as the person came back.)
    const back = [
      ran({ k: "release" }, 0),
      ran({ k: "hide" }, 1000, [{ e: "nav", t: 2900 }], { to: 3000 }),
      ran({ k: "show" }, 3000, [tab(3200), updated(3300)]),
    ];
    expect(judge(back)).toEqual([]);
    // (Away: no input for the away time, the tab shown: it may reload, and must.)
    const idle = [ran({ k: "release" }, 0), ran({ k: "idle" }, 1000, [tab(65_000), updated(65_100)], { to: 70_000 })];
    expect(judge(idle, { awayMs: 60_000, lookMs: 3000 })).toEqual([]);
    expect(
      kinds(judge([ran({ k: "release" }, 0), ran({ k: "idle" }, 1000, [], { to: 70_000 })], { awayMs: 60_000, lookMs: 3000 }))
    ).toEqual([[1, "no reload"]]);
    // (Shown all along, and nothing came: as the law says.)
    expect(judge([ran({ k: "release" }, 0), ran({ k: "idle" }, 1000)])).toEqual([]);
  });

  test("one the page's code can't talk to reloads the tab, only once the person is quiet, and it must come", () => {
    const quiet = [
      ran({ k: "releaseWire" }, 0),
      ran({ k: "type", text: "x" }, 1000, [], { keys: [1500] }),
      ran({ k: "idle" }, 2000, [{ e: "nav", t: 1500 + QUIET_MS + 10 }, tab(4500), updated(4600)], { to: 5000, keys: [1500], blank: 3 }),
    ];
    expect(judge(quiet)).toEqual([]);
    // (The reload began with its request, just inside the quiet time, though its document came later.)
    const begun = quiet.map((r, i) =>
      i == 2 ? { ...r, seen: [{ e: "nav", t: 1500 + QUIET_MS - 10 } as Seen, tab(4500), updated(4600)] } : r
    );
    expect(judge(begun).map((x) => x.detail)).toEqual([`a release's reload ${QUIET_MS - 10} ms after the person's input`]);
    const typing = [
      ran({ k: "releaseWire" }, 0),
      ran({ k: "dictate", text: "x" }, 1000, [tab(1600), updated(1700)], { keys: [1590, 1800] }),
    ];
    expect(judge(typing).map((x) => [x.law, x.kind, x.detail])).toEqual([
      ["rerender.release-waits-for-the-person", "tab reload", "a release's reload 10 ms after the person's input"],
    ]);
    expect(kinds(judge([ran({ k: "releaseWire" }, 0), ran({ k: "idle" }, 1000, [], { to: 6000 })]))).toEqual([[1, "no reload"]]);
    // (Not when the history ended before the reload could come: the release last, typing to the end, the delay of a tab
    // that reloaded a moment ago, a tab hidden at the very end.)
    expect(judge([ran({ k: "type", text: "x" }, 0), ran({ k: "releaseWire" }, 1000)])).toEqual([]);
    expect(judge([ran({ k: "releaseWire" }, 0), ran({ k: "type", text: "x" }, 1000, [], { to: 5000, keys: [4500] })])).toEqual([]);
    const soon = [
      ran({ k: "releaseWire" }, 0),
      ran({ k: "idle" }, 1000, [tab(3000), updated(3100)], { to: 4000 }),
      ran({ k: "releaseWire" }, 4000),
      ran({ k: "idle" }, 5000, [], { to: 12_000 }),
    ];
    expect(judge(soon)).toEqual([]);
    expect(judge([ran({ k: "release" }, 0), ran({ k: "hide" }, 1000)])).toEqual([]);
    // (A release the page can talk to after one it can't: still the one it can't.)
    const both = [
      ran({ k: "releaseWire" }, 0),
      ran({ k: "release" }, 1000),
      ran({ k: "idle" }, 2000, [tab(4500), updated(4600)], { to: 5000 }),
    ];
    expect(judge(both)).toEqual([]);
    // (A line from before the reload began is not its word.)
    const old = [ran({ k: "releaseWire" }, 0, [updated(100)]), ran({ k: "idle" }, 1000, [{ e: "nav", t: 3000 }, tab(3200)], { to: 5000 })];
    expect(kinds(judge(old))).toEqual([[1, "no word why"]]);
    // (A second reload for the same release has no cause.)
    const twice = [ran({ k: "releaseWire" }, 0, [tab(3000), updated(3100)]), ran({ k: "idle" }, 4000, [tab(4500)])];
    expect(kinds(judge(twice))).toEqual([[1, "tab reload"]]);
  });

  test("a script's change and the person's reload: their place by its scroll too; the reload's page reload alone has no cause", () => {
    expect(kinds(judge([ran({ k: "agentScript" }, 0, [page(300, 1)], { after: at(1200) })]))).toEqual([[0, "lost place"]]);
    expect(kinds(judge([ran({ k: "reload" }, 0, [tab(300)], { after: at(1200) })]))).toEqual([[0, "lost place"]]);
    expect(kinds(judge([ran({ k: "reload" }, 0, [page(300)])]))).toEqual([[0, "page reload"]]);
  });

  test("the person's own reload takes the release with it: a later reload has no cause", () => {
    const b = judge([ran({ k: "releaseWire" }, 0), ran({ k: "reload" }, 1000, [tab(1300)]), ran({ k: "idle" }, 2000, [tab(2500)])]);
    expect(kinds(b)).toEqual([[2, "tab reload"]]);
  });

  test("with no input, the person's time away counts from the page's load", () => {
    const viewer = [ran({ k: "release" }, 100_000), ran({ k: "idle" }, 101_000), ran({ k: "idle" }, 104_000)];
    expect(judge(viewer, { awayMs: 60_000, lookMs: 3000 })).toEqual([]);
    // (A quiet release that reloads the shown tab at once breaks the law, with no input too.)
    const atOnce = [ran({ k: "release" }, 100_000), ran({ k: "idle" }, 101_000, [tab(102_000), updated(102_100)])];
    expect(kinds(judge(atOnce, { awayMs: 60_000, lookMs: 3000 }))).toEqual([[1, "tab reload"]]);
    const long = [...viewer, ran({ k: "idle" }, 170_000)];
    expect(kinds(judge(long, { awayMs: 60_000, lookMs: 3000 }))).toEqual([[3, "no reload"]]);
  });

  test("a release's reload, judged from the person's input and the tab's own loads", () => {
    const o = { awayMs: 60_000, lookMs: 3000 };
    // (An urgent release, no input ever: a reload a moment after the page's load is no reload under the person's keys.)
    const soon = [ran({ k: "releaseWire" }, 0), ran({ k: "idle" }, 1000, [tab(1500), updated(1600)])];
    expect(judge(soon, o)).toEqual([]);
    // (A tab the person left: an urgent release goes at once, though they typed a moment before.)
    const left = [
      ran({ k: "type", text: "x" }, 0, [], { keys: [500] }),
      ran({ k: "releaseWire" }, 1000, [], { keys: [500] }),
      ran({ k: "hide" }, 1500, [{ e: "nav", t: 2000 }, tab(2300), updated(2400)], { keys: [500] }),
    ];
    expect(judge(left, o)).toEqual([]);
    // (The person's own reload starts the time away again: a quiet release that reloads the shown tab soon after it is
    // a break, though the history began long before.)
    const mine = [
      ran({ k: "idle" }, 0),
      ran({ k: "reload" }, 70_000, [tab(70_000)]),
      ran({ k: "release" }, 71_000),
      ran({ k: "idle" }, 72_000, [tab(73_000), updated(73_100)]),
    ];
    expect(kinds(judge(mine, o))).toEqual([[3, "tab reload"]]);
  });

  test("a break carries what Erga said, and names the release that never came", () => {
    const shown = [ran({ k: "release" }, 0), ran({ k: "idle" }, 1000, [{ e: "said", t: 1200, reason: "stale" }, tab(4500), updated(4600)])];
    expect(judge(shown, { awayMs: 60_000, lookMs: 3000 }).map((b) => b.said)).toEqual([["stale"]]);
    const never = (k: "release" | "releaseWire") =>
      judge([ran({ k: "hide" }, 0), ran({ k }, 1000, [], { to: 90_000 })], { awayMs: 60_000, lookMs: 3000 }).map((b) => b.detail);
    expect(never("releaseWire")).toEqual(["a release the page's code can't talk to never reloaded the tab"]);
    expect(never("release")).toEqual(["the tab was hidden, or the person away, and it never reloaded for the release"]);
  });

  test("a hidden tab's due time starts when the release is heard, not at the hide before it; a recent reload delays it", () => {
    const o = { awayMs: 60_000, lookMs: 3000 };
    const hiddenFirst = [ran({ k: "hide" }, 0), ran({ k: "release" }, 10_000, [], { to: 13_000 })];
    expect(judge(hiddenFirst, o)).toEqual([]);
    // (A reload for a release 5 s before: the next waits 20 s from it.)
    const T = 1_000_000;
    const again = (end: number) => [
      ran({ k: "releaseWire" }, T),
      ran({ k: "idle" }, T + 100, [tab(T + 500), updated(T + 600)], { to: T + 1000 }),
      ran({ k: "releaseWire" }, T + 5500, [], { to: end }),
    ];
    const none = (h: Ran[]) => kinds(judge(h, o)).filter(([, k]) => k == "no reload").length;
    expect(none(again(T + 14_000))).toBe(0);
    expect(none(again(T + 30_000))).toBe(1);
  });

  test("a reader's last scroll may reach the tab up to READ_MS before it ends (oracle-layout's N11)", () => {
    const o = { awayMs: 60_000, lookMs: 3000, readMs: 500 };
    const K = { keys: [500, 72_000, 75_000] };
    const read = (reload: number) => [
      ran({ k: "release" }, 0, [], { keys: [500] }),
      ran({ k: "read" }, 1000, [], { ...K, to: 76_000 }),
      ran({ k: "away" }, 76_000, [{ e: "nav", t: reload }, tab(reload + 300), updated(reload + 400)], { ...K, to: 140_000 }),
    ];
    expect(judge(read(134_600), o)).toEqual([]);
    expect(kinds(judge(read(134_400), o))).toEqual([[2, "tab reload"]]);
  });

  test("the due time of a release that never came: each of its parts", () => {
    const o = { awayMs: 60_000, lookMs: 3000 };
    const noReload = (h: Ran[], opts: Parameters<typeof judge>[1] = o) => kinds(judge(h, opts)).filter(([, k]) => k == "no reload").length;
    // (The page hears of it on its next poll: an urgent one, the history ending before it could, is no break.)
    const urgent = (end: number) => [ran({ k: "idle" }, 0), ran({ k: "releaseWire" }, 10_000, [], { to: end })];
    expect(noReload(urgent(13_900))).toBe(0);
    expect(noReload(urgent(14_100))).toBe(1);
    // (A quiet one waits the away time and then a look, from the last input.)
    const quiet = (end: number) => [
      ran({ k: "type", text: "x" }, 0, [], { keys: [0] }),
      ran({ k: "release" }, 1000, [], { keys: [0], to: end }),
    ];
    expect(noReload(quiet(64_000))).toBe(0);
    expect(noReload(quiet(66_000))).toBe(1);
    // (Without options, Erga's own times: ten minutes away, and a look.)
    expect(noReload(quiet(600_000 + 30_000 + 2000), {})).toBe(0);
    expect(noReload(quiet(600_000 + 30_000 + 3000), {})).toBe(1);
    // (The person's own reload of the tab, later than any input: the time away counts from it.)
    const reloaded = [
      ran({ k: "idle" }, 0),
      ran({ k: "reload" }, 50_000, [tab(50_000)]),
      ran({ k: "release" }, 100_000, [], { to: 115_000 }),
    ];
    expect(noReload(reloaded)).toBe(0);
    // (A hide too short for a reload is no moment for it; a later hide that lasts is.)
    const shortHide = [
      ran({ k: "type", text: "x" }, 0, [], { keys: [0] }),
      ran({ k: "release" }, 1000, [], { keys: [0] }),
      ran({ k: "hide" }, 5000, [], { keys: [0] }),
      ran({ k: "show" }, 6000, [], { keys: [0], to: 20_000 }),
    ];
    expect(noReload(shortHide)).toBe(0);
    const laterHide = [
      ran({ k: "type", text: "x" }, 0, [], { keys: [0] }),
      ran({ k: "release" }, 1000, [], { keys: [0] }),
      ran({ k: "idle" }, 2000, [], { keys: [0] }),
      ran({ k: "hide" }, 10_000, [], { keys: [0], to: 20_000 }),
    ];
    expect(noReload(laterHide)).toBe(1);
    // (A tab that reloaded for a release a moment ago waits longer; one that reloaded long ago doesn't.)
    const before = (ago: number[]) =>
      ago.flatMap((a, i) => [
        ran({ k: "releaseWire" }, 1_000_000 - a - 500, [], { keys: [] }),
        ran({ k: "idle" }, 1_000_000 - a - 400, [tab(1_000_000 - a), updated(1_000_000 - a + 50)], { to: 1_000_000 - a + 100 + i }),
      ]);
    const urgentAfter = (ago: number[]) => [...before(ago), ran({ k: "releaseWire" }, 1_000_000, [], { to: 1_009_000 })];
    expect(noReload(urgentAfter([1_200_000, 30_000]))).toBe(1);
    expect(noReload(urgentAfter([30_000]))).toBe(1);
    // (The wait grows no longer than ten minutes.)
    const many = [60_000, 50_000, 40_000, 30_000, 20_000, 10_000];
    expect(noReload([...before(many), ran({ k: "releaseWire" }, 1_000_000, [], { to: 1_600_000 })])).toBe(1);
  });

  test("a release's note counts only before the tab's next load", () => {
    const h = [
      ran({ k: "release" }, 0),
      ran({ k: "hide" }, 1000, [{ e: "nav", t: 1100 }, tab(1200)]),
      ran({ k: "reload" }, 2000, [tab(2100), updated(2200)]),
      ran({ k: "show" }, 3000),
    ];
    expect(kinds(judge(h))).toEqual([[1, "no word why"]]);
  });

  test("the edges: the quiet time, the frame's blank start, a page's documents, a second release, the tab shown again", () => {
    const at1500 = [ran({ k: "releaseWire" }, 0), ran({ k: "idle" }, 1000, [tab(3000), updated(3100)], { keys: [1500] })];
    expect(judge(at1500).map((x) => x.detail)).toEqual(["a release's reload 1500 ms after the person's input"]);
    expect(judge([ran({ k: "agentText" }, 0, [page(300, undefined, "blank")])])).toEqual([]);
    expect(judge([ran({ k: "agentScript" }, 0, [page(300, 1), page(500, 1)])])).toEqual([]);
    expect(kinds(judge([ran({ k: "agentScript" }, 0, [page(300, 1), page(900, 2, "/a/index.html?erga-keep=2")])]))).toEqual([
      [0, "page reload"],
    ]);
    const again = [
      ran({ k: "release" }, 0),
      ran({ k: "hide" }, 1000, [tab(1300)]),
      ran({ k: "show" }, 2000, [updated(2100)]),
      ran({ k: "release" }, 3000),
      ran({ k: "idle" }, 4000),
    ];
    expect(judge(again)).toEqual([]);
    const shownAgain = [
      ran({ k: "hide" }, 0),
      ran({ k: "show" }, 1000),
      ran({ k: "release" }, 2000),
      ran({ k: "idle" }, 3000, [tab(3300), updated(3400)]),
    ];
    expect(kinds(judge(shownAgain))).toEqual([[3, "tab reload"]]);
  });

  test("a large replacement in place is named, unless the page loaded at that moment, also across two steps", () => {
    const nodes = (t: number): Seen => ({ e: "nodes", t, where: "page", removed: 120, path: "/a/index.html" });
    expect(kinds(judge([ran({ k: "agentText" }, 0, [nodes(400)])]))).toEqual([[0, "page replaced in place"]]);
    expect(judge([ran({ k: "agentScript" }, 0, [page(300, 1), nodes(400)])])).toEqual([]);
    expect(judge([ran({ k: "agentScript" }, 0, [page(950, 1)]), ran({ k: "idle" }, 1000, [nodes(1050)])])).toEqual([]);
  });

  test("the page as shown and loaded fresh: the same text, elements, colour and script, or what differs first", () => {
    const fresh: Look = { text: "Field notes Disk line D2.", shape: ["h1", "p#disk.d2"], color: "rgb(21, 20, 20)", script: 1 };
    expect(unlike(fresh, { ...fresh, shape: [...fresh.shape] })).toBeNull();
    expect(unlike({ ...fresh, text: "Field notes Disk line D1." }, fresh)).toBe(
      'the text at 23: "ld notes Disk line D1.", loaded fresh "ld notes Disk line D2."'
    );
    expect(unlike({ ...fresh, shape: ["h1", "p#disk.d1"] }, fresh)).toBe("element 1: p#disk.d1, loaded fresh p#disk.d2");
    expect(unlike({ ...fresh, shape: ["h1"] }, fresh)).toBe("element 1: none, loaded fresh p#disk.d2");
    expect(unlike(fresh, { ...fresh, shape: ["h1"] })).toBe("element 1: p#disk.d2, loaded fresh none");
    expect(unlike({ ...fresh, color: "rgb(20, 20, 20)" }, fresh)).toBe("the text's colour: rgb(20, 20, 20), loaded fresh rgb(21, 20, 20)");
    expect(unlike({ ...fresh, script: 0 }, fresh)).toBe("the page's script: 0, loaded fresh 1");
    expect(unlike({ ...fresh, shape: ["h2", "p#disk.d2"] }, fresh)).toBe("element 0: h2, loaded fresh h1");
    // (Twenty characters before the first difference, and forty from it.)
    const long = "x".repeat(30) + "A" + "y".repeat(50);
    expect(unlike({ ...fresh, text: long }, { ...fresh, text: long.replace("A", "B") })).toBe(
      `the text at 30: "${"x".repeat(20)}A${"y".repeat(39)}", loaded fresh "${"x".repeat(20)}B${"y".repeat(39)}"`
    );
    expect(unlike({ ...fresh, text: "Field" }, fresh)).toBe('the text at 5: "Field", loaded fresh "Field notes Disk line D2."');
  });
});
