// A change from elsewhere that the page can't show in place (page-runtime/room/mirror.ts, plan; render.ts,
// applyChanges): a page with no <head> gets one, with a title (an agent's set_head). The browser makes no <head>,
// <body> or <html> from its tag alone, so the page can't put one in: it must say that it lacks the change (it loads
// again), and its text blocks must be where the new text has them. Before, the change stopped half way: the page
// said it was up to date with the blocks where the old text had them, and a key typed at a paragraph's end went into
// the file as many characters before its place as the head is long ('<p id="bod&nbsp;y">', live). Imported by
// editor-file-sync-laws.ts.

import { ChangeSet } from "@codemirror/state";
import { Arbitrary, Schema } from "effect";
import { mountSimEditor } from "../page/input-sim.ts";
import { defineOracle, differs, pass } from "../index.ts";

const PAGE = '<!doctype html>\n<h1>Live page</h1>\n<p id="body">Ready to edit.</p>\n<p>Last line.</p>\n';
const HEAD = "<head>\n<title>New title</title>\n</head>\n";
const AT = PAGE.indexOf("<h1>");

/**
 * `insert` goes into PAGE at `at`. `shown`: the page shows it in place, and stays up to date. `held`: the page loads
 * again at once, and takes no key meanwhile (the key waits for the page that comes).
 */
const CASES = {
  "a-head-before-the-heading": { at: AT, insert: HEAD, shown: false },
  // (The same new text: a diff may name the head one character later, "<|head>…<|h1>".)
  "a-head-named-one-character-later": { at: AT + 1, insert: `${HEAD.slice(1)}<`, shown: false },
  "a-head-and-a-body-tag": { at: AT, insert: `${HEAD}<body>\n`, shown: false },
  "an-html-tag": { at: AT, insert: '<html lang="en">\n', shown: false },
  // (Any other change that stops half way: the browser makes an <img> of an <image>, which the page does not expect.)
  "an-image-tag": { at: AT, insert: '<image src="a.png">\n', shown: false, held: true },
  "a-paragraph-before-the-heading": { at: AT, insert: "<p>New.</p>\n", shown: true },
  // (A picture's own elements are no blocks that end the paragraph's text: it was locked until the page loaded again,
  // core.ts, textNodes. An agent's mock with an icon before a label, in a design board.)
  "a-paragraph-with-a-drawn-picture-before-its-words": {
    at: AT,
    insert: '<p><svg viewBox="0 0 24 24"><circle r="9"/></svg> New.</p>\n',
    shown: true,
  },
} as const;
type Name = keyof typeof CASES;
const held = (name: Name) => "held" in CASES[name];
const NAMES = Object.keys(CASES) as Name[];
/**
 * `lacks`: the page says that it lacks the change (unshown: it takes no blind edit if its reload is refused, page.ts,
 * keepAsIs), `reload`: why it asked to load again at once (before the key), `key`: where the key typed at the paragraph's end
 * is, `open`: no block of the page is locked.
 */
type Seen = { lacks: boolean; reload: string | null; key: "at the caret" | "not in the file" | "elsewhere"; open: boolean };

function drive(name: Name): Seen {
  const { at, insert } = CASES[name];
  const now = PAGE.slice(0, at) + insert + PAGE.slice(at);
  const sim = mountSimEditor(PAGE);
  const say = console.error;
  console.error = () => {};
  try {
    sim.page.applyExternal(ChangeSet.of({ from: at, to: at, insert }, PAGE.length));
  } catch {
    // (As in the room: a change that throws is logged, and the page goes on, collab.ts.)
  } finally {
    console.error = say;
  }
  const lacks = !sim.page.upToDate && sim.page.core.unshown;
  const open = !sim.doc.querySelector(".erga-locked");
  const reload = sim.reloads.at(-1) ?? null;
  const text = sim.doc.querySelector("#body")?.firstChild as { nodeValue: string } | null | undefined;
  if (text) {
    sim.doc.getSelection().collapse(text as never, text.nodeValue.length);
    sim.doc.dispatch({ type: "selectionchange", target: sim.doc.body, cancelable: false });
    sim.browserInput({ inputType: "insertText", data: "Z", cancelable: true });
  }
  const src = sim.page.state.doc.toString();
  return {
    lacks,
    reload,
    open,
    key: src == now.replace("edit.</p>", "edit.Z</p>") ? "at the caret" : src == now ? "not in the file" : "elsewhere",
  };
}

defineOracle<{ name: Name }, { name: Name }, Seen>({
  id: "composition.editor-change-from-elsewhere",
  owns: ["page-runtime/room/mirror.ts", "page-runtime/room/render.ts", "page-runtime/room/core.ts"],
  law: {
    id: "editor-key-at-the-caret-after-a-change-from-elsewhere",
    statement:
      "A change from elsewhere that the page can't show in place (a <head>, a <body> or an <html> tag put into a page that has none) leaves a page that says it lacks the change, and a key typed at a paragraph's end goes at that paragraph's end in the file; a change that it can show (a new paragraph) leaves it up to date, and the key goes there too, and no block is locked, also not a paragraph that it puts in with a drawn picture (an <svg> with elements in it) before its words. A change that stops half way leaves a page that loads again, and no key goes into the file at another place.",
    authority: "page-runtime/room/mirror.ts; page-runtime/room/render.ts; page-runtime/room/core.ts",
  },
  arbitrary: Arbitrary.schema(Schema.Struct({ name: Schema.Literals(NAMES) })),
  histories: { fixedSeeds: [0], runs: 4, fixed: NAMES.map((name) => ({ name, history: { name } })) },
  targets: [{ name: "real", kind: "real", drive: (h, observe) => observe("typed", drive(h.name)) }],
  model: (h) => ({
    lacks: !CASES[h.name].shown,
    reload: held(h.name) ? "mismatch" : null,
    key: held(h.name) ? "not in the file" : "at the caret",
    open: true,
  }),
  check: (_p, trace, expected) =>
    differs(
      "editor-key-at-the-caret-after-a-change-from-elsewhere",
      "typed",
      trace.find((o) => o.checkpoint === "typed")?.value,
      expected
    ) ?? pass,
});
