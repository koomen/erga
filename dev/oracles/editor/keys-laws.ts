// The Editor oracle's central law, in Pete's words: any sequence of keys in the browser editor (typing, Enter,
// Backspace, joins, formatting, paste, undo) leaves a rendered page that looks identical to the page rendered again
// from the edited source files.
//
// This is its first level, with no browser: a real Page and text editor on the simulated DOM (../page/input-sim.ts),
// a person's keys one after the other from where the caret is, and after each key the live page beside a new page
// made of the source the editor holds, compared by the editor's own check (page-runtime/room/check.ts, `differ`:
// elements, attributes, text). A key that throws is a failure too.
//
// A double or triple click on a block that shows no text (a new document's grey "Untitled") is a click there: the
// caret at the block's start, nothing selected. Pete, 10 December 2026: "Double-click should behave the same way that
// single click does for that template text." (A browser's own double click there selected into the next block, or
// lost the caret.)
//
// Survivors (bun dev/oracles/gaps.ts, the double click's lines of templates/shared/text/ui/input.ts's mousedown):
// - `e.detail > 1` as `>= 1`, or dropped: a single click on a block with no text then takes the caret to the same
//   place that the browser's own click puts it; here the two are alike.
// - the placeholder <br>'s place or the block's start: in a block with only a <br> they are one place.
// - `ours`, `h.readOnly`, `h.verify`, `editableAt`, the focus and the "select" event's name: the histories press only
//   on editable text of a page with the focus, which a reader's page and a block the editor leaves alone are not.
//
// What it does not see: a key that changes the page and the source alike, in the wrong way (the laws of
// ../page/input-laws.ts hold what a key does). Alone it caught 236 of the 1,618 planted faults that its histories run,
// in the ten files of the editor's keys, its history and its binding of page to source (10 December 2026).
//
// Trap: the new page here is parsed by the editor's own parser (SimDocument uses shared/manuscript.ts), so a fault of
// the parser that the editor and this page share is not seen. The second level, in a real browser, sees it.

import { Arbitrary, Schema } from "effect";
import { differ } from "../../../page-runtime/room/check.ts";
import { elOf, shows, textNodes } from "../../../page-runtime/room/core.ts";
import { isMac } from "../../../shared/browser/app-keys.ts";
import { placeholderBr } from "../../../contracts/page/source.ts";
import * as M from "../../../shared/manuscript.ts";
import { defineOracle, type Observation, pass, violation } from "../index.ts";
import { mountSimEditor, SimDocument, type SimElement, type SimNode } from "../page/input-sim.ts";

// Pasted HTML is read with DOMParser (shared/browser/clipboard-read.ts): the simulated DOM's parser stands in for it.
(globalThis as { DOMParser?: unknown }).DOMParser ??= class {
  parseFromString(html: string) {
    return new SimDocument(html);
  }
};

const page = (body: string) => `<!doctype html>\n<html>\n<head><title>Keys</title></head>\n<body>\n${body}\n</body>\n</html>\n`;

/** The pages a history starts from: plain blocks; blocks with formatting and lists; blocks beside what the editor leaves alone. */
const PAGES = [
  page("<h1>Title</h1>\n<p>One two three.</p>\n<p>Four five.</p>\n<p><br></p>"),
  page(
    [
      "<h2>Plan</h2>",
      '<p>Some <strong>bold</strong> and <em>slanted</em> words, <code>code</code> and a <a href="https://example.com/">link</a>.</p>',
      "<ul>\n<li>Milk</li>\n<li>Bread<ul>\n<li>Rye</li>\n</ul>\n</li>\n</ul>",
      "<ol>\n<li>First</li>\n<li>Second</li>\n</ol>",
      "<blockquote><p>Said so.</p></blockquote>",
      "<p>Last line<br>and its second.</p>",
    ].join("\n")
  ),
  page(
    [
      '<div class="card" id="card"><p id="in-card">Inside a card.</p><button>Press</button></div>',
      "<p>Before the rule.</p>",
      "<hr>",
      '<p class="note" data-kind="note">After the rule, with a class.</p>',
      "<pre><code>let x = 1;\nlet y = 2;</code></pre>",
      "<script>const n = 1;</script>",
    ].join("\n")
  ),
  // A new document from the template (templates/doc/index.html): a title and a first line that show no text yet.
  page('<main class="erga-prose">\n  <h1></h1>\n  <p></p>\n</main>'),
] as const;

const KeySchema = Schema.Union([
  // A click: the caret at one of the page's places, or a selection from there on.
  Schema.Struct({
    kind: Schema.Literal("click"),
    at: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 400 }))),
    extend: Schema.Literals([0, 0, 0, 1, 3, 9, 40]),
  }),
  // A double or triple click in one of the blocks, with Shift or not.
  Schema.Struct({
    kind: Schema.Literal("multi-click"),
    at: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 9 }))),
    count: Schema.Literals([2, 3]),
    shift: Schema.Boolean,
  }),
  Schema.Struct({ kind: Schema.Literal("type"), text: Schema.Literals(["a", " ", "W", "é", "<", "&", "*", "`", "#", "-", "1", "."]) }),
  Schema.Struct({ kind: Schema.Literal("enter"), shift: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("backspace"), word: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("delete"), word: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("tab"), shift: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("style"), key: Schema.Literals(["b", "i", "e", "u", "x"]) }),
  Schema.Struct({ kind: Schema.Literal("paste"), what: Schema.Literals(["words", "lines", "html", "list"]) }),
  Schema.Struct({ kind: Schema.Literal("cut") }),
  Schema.Struct({ kind: Schema.Literal("undo") }),
  Schema.Struct({ kind: Schema.Literal("redo") }),
]);
type Key = typeof KeySchema.Type;

const KeysHistorySchema = Schema.Struct({
  page: Schema.Literals([0, 1, 2, 3]),
  keys: Schema.Array(KeySchema).check(Schema.isMinLength(1), Schema.isMaxLength(24)),
});
type KeysHistory = typeof KeysHistorySchema.Type;

const PASTES: Record<Extract<Key, { kind: "paste" }>["what"], Record<string, string>> = {
  words: { "text/plain": "two words" },
  lines: { "text/plain": "first line\nsecond line\n\nnew paragraph" },
  html: {
    "text/html": '<p style="color: red">A <b>bold</b> and <i>slanted</i> paste.</p><p>Second.</p>',
    "text/plain": "A bold and slanted paste.\n\nSecond.",
  },
  list: { "text/html": "<ul><li>One</li><li>Two</li></ul>", "text/plain": "- One\n- Two" },
};

interface Failure {
  readonly step: number;
  readonly key: string;
  readonly reason: string;
}
interface KeysObservation {
  readonly failures: Failure[];
  readonly steps: number;
}

type Sim = ReturnType<typeof mountSimEditor>;

/** The places a click can put the caret: each offset of each text the editor shows, and each block with no text. */
function places(sim: Sim): { node: SimNode; offset: number }[] {
  const core = sim.page.core;
  const out: { node: SimNode; offset: number }[] = [];
  for (const u of core.units) {
    if (u.runs.length && !u.runs.some((r) => r.editable)) continue;
    const el = elOf(core, u);
    if (!el) continue;
    const texts = textNodes(core, el);
    if (!texts.length) out.push({ node: el as unknown as SimNode, offset: 0 });
    for (const t of texts) for (let i = 0; i <= (t.nodeValue ?? "").length; i++) out.push({ node: t as unknown as SimNode, offset: i });
  }
  return out;
}

/** What a browser does with a key: keydown, and if the page did not take it, the input it stands for. */
function press(
  sim: Sim,
  key: string,
  mods: { mod?: boolean; shift?: boolean; word?: boolean },
  input?: { inputType: string; data: string | null }
) {
  const ev = sim.doc.dispatch({
    type: "keydown",
    target: sim.doc.body,
    cancelable: true,
    key,
    ctrlKey: (!!mods.mod && !isMac) || (!!mods.word && !isMac),
    metaKey: !!mods.mod && isMac,
    altKey: !!mods.word && isMac,
    shiftKey: !!mods.shift,
  });
  if (!ev.defaultPrevented && input) sim.browserInput({ ...input, cancelable: true });
}

const clipboard = (init: Record<string, string>) => {
  const data = new Map(Object.entries(init));
  return { files: [], setData: (t: string, v: string) => void data.set(t, v), getData: (t: string) => data.get(t) ?? "" };
};

/** The editable blocks: whether each shows no text, and the place a click puts the caret in one that doesn't (its placeholder <br>, else its start). */
function blocks(sim: Sim): { el: SimElement; empty: boolean; at: number }[] {
  const core = sim.page.core,
    src = sim.page.state.doc.toString();
  return core.units.flatMap((u) => {
    const el = elOf(core, u) as unknown as SimElement | undefined;
    if (!el || !u.runs.every((r) => r.editable)) return [];
    return [{ el, empty: el.classList.contains("erga-empty"), at: placeholderBr(src, u)?.from ?? M.textStart(u) }];
  });
}

/** Whether a key went wrong by itself, beside the page: what went wrong; null: nothing. */
type KeyResult = string | null;

function doKey(sim: Sim, k: Key, observe: (cp: string, v: unknown) => void): KeyResult {
  const sel = sim.doc.getSelection();
  const target = () => sel.anchorNode?.parentNode ?? sim.doc.body;
  switch (k.kind) {
    case "click": {
      const all = places(sim);
      if (!all.length) return null;
      const a = all[k.at % all.length]!;
      const f = all[Math.min(all.length - 1, (k.at % all.length) + k.extend)]!;
      sel.setBaseAndExtent(a.node, a.offset, f.node, f.offset);
      sim.doc.dispatch({ type: "selectionchange", target: sim.doc.body, cancelable: false });
      if (f !== a) observe("reach", "selected");
      return null;
    }
    case "multi-click": {
      const all = blocks(sim);
      if (!all.length) return null;
      const b = all[k.at % all.length]!;
      let taken = false;
      // The press's own click first: a person's double click is two presses, the first a click (detail 1).
      for (let d = 1; d <= k.count; d++) {
        const ev = sim.doc.dispatch({
          type: "mousedown",
          target: b.el,
          button: 0,
          detail: d,
          shiftKey: k.shift,
          clientX: 1,
          clientY: 1,
          cancelable: true,
        });
        if (d > 1 && ev.defaultPrevented) taken = true;
        if (ev.defaultPrevented) continue;
        // What a browser does with a press that the page left alone: the first puts the caret there; a second or third
        // selects the "word" or the line, which in a block with no text reaches into the next block (Chromium).
        const at = places(sim),
          i = at.findIndex((p) => b.el.contains(p.node));
        const after = d > 1 && i >= 0 ? at.slice(i).find((p) => !b.el.contains(p.node)) : undefined;
        sel.setBaseAndExtent(b.el, 0, after?.node ?? b.el, after?.offset ?? 0);
        sim.doc.dispatch({ type: "selectionchange", target: sim.doc.body, cancelable: false });
      }
      observe("reach", "multi-clicked");
      // A block with text, or a press with Shift: the browser's to select a word, a line or up to there.
      if (!b.empty || k.shift)
        return taken
          ? `the editor took a press ${k.count} on a block ${b.empty ? "with Shift" : "with text"}: the browser selects there`
          : null;
      const main = sim.page.state.selection.main;
      return main.empty && main.head == b.at
        ? null
        : `the ${k.count} presses on a block with no text left the selection at ${main.from}-${main.to}, not the caret at ${b.at}`;
    }
    case "type":
      press(sim, k.text, {}, { inputType: "insertText", data: k.text });
      observe("reach", "typed");
      return null;
    case "enter":
      press(sim, "Enter", { shift: k.shift }, { inputType: k.shift ? "insertLineBreak" : "insertParagraph", data: null });
      observe("reach", k.shift ? "line-broken" : "split");
      return null;
    case "backspace":
      press(sim, "Backspace", { word: k.word }, { inputType: k.word ? "deleteWordBackward" : "deleteContentBackward", data: null });
      observe("reach", "deleted-back");
      return null;
    case "delete":
      press(sim, "Delete", { word: k.word }, { inputType: k.word ? "deleteWordForward" : "deleteContentForward", data: null });
      observe("reach", "deleted-forward");
      return null;
    case "tab":
      press(sim, "Tab", { shift: k.shift });
      observe("reach", "tabbed");
      return null;
    case "style":
      press(sim, k.key, { mod: true, shift: k.key == "x" });
      observe("reach", "styled");
      return null;
    case "paste":
      sim.doc.dispatch({ type: "paste", target: target(), cancelable: true, clipboardData: clipboard(PASTES[k.what]) } as never);
      observe("reach", "pasted");
      return null;
    case "cut": {
      const ev = sim.doc.dispatch({ type: "cut", target: target(), cancelable: true, clipboardData: clipboard({}) } as never);
      if (!ev.defaultPrevented) sim.browserInput({ inputType: "deleteByCut", data: null, cancelable: true });
      observe("reach", "cut");
      return null;
    }
    case "undo":
      press(sim, "z", { mod: true }, { inputType: "historyUndo", data: null });
      observe("reach", "undone");
      return null;
    case "redo":
      press(sim, "z", { mod: true, shift: true }, { inputType: "historyRedo", data: null });
      observe("reach", "redone");
      return null;
  }
}

/** The first difference between the page as it is and a new page of the source the editor holds; null: none. */
function differsFromItsFiles(sim: Sim): string | null {
  const fresh = new SimDocument(sim.page.state.doc.toString());
  const d = differ(
    sim.doc.body as unknown as Element,
    fresh.body as unknown as Element,
    () => false,
    () => false,
    () => false,
    (n) => !!sim.page.core.mirror?.sourceOf(n)
  );
  return d ? d.message : null;
}

/** A fault for the calibrations: a change of the page that no key made, after the first key. */
type Spoil = (sim: Sim) => void;
const firstBlock = (sim: Sim) => elOf(sim.page.core, sim.page.core.units[0]!) as unknown as SimElement;
const SPOILS: Record<string, Spoil> = {
  "a-text-the-files-lack": (sim) => {
    const t = textNodes(sim.page.core, firstBlock(sim) as unknown as Element)[0]!;
    t.nodeValue += "!";
  },
  "an-attribute-the-files-lack": (sim) => firstBlock(sim).setAttribute("data-stray", "1"),
  "an-element-the-files-lack": (sim) => void firstBlock(sim).appendChild(sim.doc.createElement("span")),
  "a-block-gone-from-the-page": (sim) => void firstBlock(sim).parentNode!.removeChild(firstBlock(sim)),
};

function driveKeys(plan: KeysHistory, observe: (cp: string, v: unknown) => void, spoil?: Spoil): void {
  let sim = mountSimEditor(PAGES[plan.page]);
  const failures: Failure[] = [];
  for (let i = 0; i < plan.keys.length; i++) {
    const k = plan.keys[i]!;
    const name = JSON.stringify(k);
    try {
      const wrong = doKey(sim, k, observe);
      if (wrong) {
        failures.push({ step: i, key: name, reason: wrong });
        break;
      }
    } catch (e) {
      failures.push({ step: i, key: name, reason: `the key threw: ${e instanceof Error ? e.message : String(e)}` });
      break;
    }
    if (i == 0) spoil?.(sim);
    // (A page that asked to load again is the next page: a browser makes it of the source, as here.)
    if (sim.reloads.length) {
      sim = mountSimEditor(sim.page.state.doc.toString());
      observe("reach", "loaded-again");
      continue;
    }
    if (sim.page.core.unshown) {
      failures.push({
        step: i,
        key: name,
        reason: "the page is not what its files render: it lacks the key's change, and did not load again",
      });
      break;
    }
    const diff = differsFromItsFiles(sim);
    if (diff) {
      failures.push({ step: i, key: name, reason: `the page is not what its files render: ${diff}` });
      break;
    }
    const core = sim.page.core;
    const off = core.units.find((u) => {
      const el = elOf(core, u);
      return el && !shows(core, u, el);
    });
    if (off) {
      failures.push({ step: i, key: name, reason: `a block does not show its source (unit ${off.id})` });
      break;
    }
  }
  observe("out", { failures, steps: plan.keys.length } satisfies KeysObservation);
}

const click = (at: number, extend: 0 | 1 | 3 | 9 | 40 = 0): Key => ({ kind: "click", at, extend });
const type = (s: string): Key[] => [...s].map((c) => ({ kind: "type", text: c as Extract<Key, { kind: "type" }>["text"] }));

defineOracle<KeysHistory, KeysHistory, null>({
  id: "editor.keys-leave-the-files-page",
  owns: ["templates/shared/text/ui/input.ts", "templates/shared/text/ui/space.ts", "page-runtime/room/render.ts"],
  law: {
    id: "editor-keys-leave-the-page-its-files-render",
    statement:
      "A double or triple click on a block that shows no text puts the caret at its start, with nothing selected, as a click does. After each key of any sequence of clicks, double and triple clicks, typing, Enter, Shift-Enter, Backspace, Delete, word deletes, Tab, formatting keys, pastes, cuts, undo and redo, the page the editor shows has the same elements, attributes and text as a new page made of the source the editor holds; no key throws.",
    authority: "Pete, 10 December 2026: the Editor oracle's central law; page-runtime/room/check.ts",
  },
  arbitrary: Arbitrary.schema(KeysHistorySchema),
  states: [
    "typed",
    "split",
    "line-broken",
    "deleted-back",
    "deleted-forward",
    "styled",
    "pasted",
    "cut",
    "undone",
    "redone",
    "selected",
    "tabbed",
    "multi-clicked",
  ],
  measured: ["loaded-again"],
  histories: {
    fixedSeeds: [3, 11, 29],
    runs: 60,
    constructed: [
      {
        name: "type-split-join-undo",
        enters: ["typed", "split", "deleted-back", "undone", "redone"],
        build: (): KeysHistory => ({
          page: 0,
          keys: [
            click(9),
            ...type("a W"),
            { kind: "enter", shift: false },
            ...type("é"),
            { kind: "backspace", word: false },
            { kind: "backspace", word: false },
            { kind: "undo" },
            { kind: "undo" },
            { kind: "redo" },
          ],
        }),
      },
      {
        name: "format-paste-cut-in-lists",
        enters: ["selected", "styled", "pasted", "cut", "tabbed", "line-broken", "deleted-forward"],
        build: (): KeysHistory => ({
          page: 1,
          keys: [
            click(12, 9),
            { kind: "style", key: "b" },
            { kind: "style", key: "i" },
            click(70),
            { kind: "paste", what: "html" },
            click(90, 3),
            { kind: "cut" },
            { kind: "tab", shift: false },
            { kind: "enter", shift: true },
            { kind: "delete", word: true },
            { kind: "paste", what: "list" },
            { kind: "tab", shift: true },
          ],
        }),
      },
      {
        name: "keys-beside-what-the-editor-leaves-alone",
        enters: ["typed", "split", "deleted-back", "pasted", "undone"],
        build: (): KeysHistory => ({
          page: 2,
          keys: [
            click(3),
            ...type("<&"),
            { kind: "enter", shift: false },
            click(40, 40),
            { kind: "backspace", word: false },
            { kind: "paste", what: "lines" },
            click(120),
            { kind: "enter", shift: false },
            { kind: "backspace", word: true },
            { kind: "undo" },
            { kind: "undo" },
          ],
        }),
      },
      {
        name: "double-and-triple-click-on-the-grey-title",
        enters: ["multi-clicked", "typed", "split"],
        build: (): KeysHistory => ({
          page: 3,
          keys: [
            { kind: "multi-click", at: 0, count: 2, shift: false },
            { kind: "multi-click", at: 1, count: 3, shift: false },
            { kind: "multi-click", at: 0, count: 3, shift: false },
            { kind: "multi-click", at: 1, count: 2, shift: true },
            ...type("W"),
            { kind: "multi-click", at: 0, count: 2, shift: false },
            { kind: "enter", shift: false },
            { kind: "multi-click", at: 1, count: 2, shift: false },
            ...type("a"),
          ],
        }),
      },
    ],
  },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: driveKeys }],
  check: (_plan, trace: readonly Observation[]) => {
    const out = trace.find((o) => o.checkpoint === "out")?.value as KeysObservation;
    const f = out.failures[0];
    if (f)
      return violation("editor-keys-leave-the-page-its-files-render", `key[${f.step}] ${f.key}`, f.reason, { actual: f, expected: null });
    return pass;
  },
  calibrations: Object.entries(SPOILS).map(([name, spoil]) => ({
    name: `sees-${name}`,
    law: "editor-keys-leave-the-page-its-files-render",
    difference: /not what its files render/,
    history: "type-split-join-undo",
    driver: (plan: KeysHistory, observe: (cp: string, v: unknown) => void) => driveKeys(plan, observe, spoil),
  })),
  determinism: true,
});
