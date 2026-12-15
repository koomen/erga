// text.js: a source file's text, for typeset.js: typing with brackets in pairs, the engine's colours as HTML, the
// lines' indent, the difference of two texts, and the steps for undo. Only functions of text: no page, no engine.

import { esc } from "../local.js";

export { esc };

/** A bracket or a quote, and its other half. An engine adds its own (Typst: the dollar signs of math). */
export const PAIRS = { "(": ")", "[": "]", "{": "}", '"': '"' };

/**
 * One typed character at `sel`: { src, sel }. A bracket or a quote comes with its other half, and the caret goes
 * over a half that is there already: the file's brackets stay in pairs, so the rest of the page stays as it is while
 * someone types. `pairs`: the pairs to keep (PAIRS and the engine's).
 */
export function typeChar(src, sel, ch, pairs = PAIRS) {
  const next = src[sel] || "",
    before = src[sel - 1] || "";
  const closes = Object.values(pairs).includes(ch);
  if (closes && next == ch && before != "\\") return { src, sel: sel + 1 };
  // (A quote after a letter is an apostrophe or a closing quote; a character after a backslash is itself.)
  const alone = before == "\\" || ((ch == '"' || ch == "'") && /\w/.test(before));
  const pair = pairs[ch] && !alone && (!next || /[\s,;:.]/.test(next) || Object.values(pairs).includes(next));
  return { src: src.slice(0, sel) + ch + (pair ? pairs[ch] : "") + src.slice(sel), sel: sel + 1 };
}

/** Whether a typed character is one that typeChar treats (the rest goes to the browser as it is). */
export const paired = (ch, pairs = PAIRS) => ch in pairs || Object.values(pairs).includes(ch);

/** Whether the caret at `sel` is between the two halves of an empty pair (Backspace takes both). */
export const inEmptyPair = (src, sel, pairs = PAIRS) => sel > 0 && pairs[src[sel - 1]] == src[sel];

/** The block the caret is in (its index), or -1. */
export const blockAt = (blocks, at) => (at < 0 ? -1 : blocks.findIndex((b) => at >= b.from && at <= b.to));

/** The spaces at the start of the line that `at` is in. */
export function indentAt(src, at) {
  const start = src.lastIndexOf("\n", at - 1) + 1;
  return /^[ \t]*/.exec(src.slice(start, at))[0];
}

/**
 * Tab in a source box: { src, from, to } with the lines of the selection two spaces in (or out, with `back`); with no
 * selection, two spaces at the caret.
 */
export function indent(src, from, to, back) {
  if (from == to && !back) return { src: `${src.slice(0, from)}  ${src.slice(to)}`, from: from + 2, to: from + 2 };
  const start = src.lastIndexOf("\n", from - 1) + 1;
  const lines = src.slice(start, to).split("\n");
  let first = 0,
    all = 0;
  const out = lines.map((line, i) => {
    const d = back ? -Math.min(2, /^ */.exec(line)[0].length) : line || lines.length == 1 ? 2 : 0;
    if (i == 0) first = d;
    all += d;
    return d < 0 ? line.slice(-d) : " ".repeat(d) + line;
  });
  return { src: src.slice(0, start) + out.join("\n") + src.slice(to), from: Math.max(start, from + first), to: to + all };
}

/**
 * ⌘B or ⌘I in a source box: { src, from, to } with the selection between two of `mark` (Typst: a star, an
 * underscore), or without the two that are around it or at its ends already. With no selection, the caret is
 * between the two.
 */
export function wrap(src, from, to, mark) {
  const n = mark.length;
  if (to - from >= 2 * n && src.slice(from, from + n) == mark && src.slice(to - n, to) == mark)
    return { src: src.slice(0, from) + src.slice(from + n, to - n) + src.slice(to), from, to: to - 2 * n };
  if (src.slice(from - n, from) == mark && src.slice(to, to + n) == mark)
    return { src: src.slice(0, from - n) + src.slice(from, to) + src.slice(to + n), from: from - n, to: to - n };
  return { src: src.slice(0, from) + mark + src.slice(from, to) + mark + src.slice(to), from: from + n, to: to + n };
}

/**
 * The classes of each character of `src`, from the engine's colours ([[from, to, classes], …]) of `of`: the text one
 * key ago still fits the part before the change and the part after it, so the colours stay while the engine reads
 * the new text.
 */
export function classesOf(tokens, of, src) {
  const cls = new Array(src.length).fill("");
  if (!tokens.length) return cls;
  let pre = 0;
  const d = src.length - of.length;
  while (pre < of.length && pre < src.length && of[pre] == src[pre]) pre++;
  let post = 0;
  while (post < of.length - pre && post < src.length - pre && of[of.length - 1 - post] == src[src.length - 1 - post]) post++;
  for (const [from, to, c] of tokens) {
    const names = c
      .split(" ")
      .map((x) => `t-${x}`)
      .join(" ");
    for (let i = from; i < to; i++) {
      const j = i < pre ? i : i >= of.length - post ? i + d : -1;
      if (j < 0 || j >= cls.length) continue;
      // (A heading's line is bold, and each part of it keeps its own colour.)
      cls[j] = c == "h" ? `${cls[j]} t-h`.trim() : names + (cls[j].includes("t-h") ? " t-h" : "");
    }
  }
  return cls;
}

/** The part [from, to) of `src` as HTML, each run of one class in a span. */
export function paint(src, cls, from, to) {
  let out = "",
    run = from;
  const flush = (end) => {
    if (end > run) out += cls[run] ? `<span class="${cls[run]}">${esc(src.slice(run, end))}</span>` : esc(src.slice(run, end));
    run = end;
  };
  for (let i = from + 1; i < to; i++) if (cls[i] != cls[run]) flush(i);
  flush(to);
  return out;
}

/**
 * The address's word for the mode (#mode=side), or null for none, after a change of the mode or of the pencil. `asked`:
 * the word that it has; `ids`: the modes of the file in the editor; `first`: the file's first mode; `own`: the file is
 * the paper's own. A mode that the address gives already leaves its word: a chapter, which has no line mode, keeps the
 * paper's own there for the way back. Only the paper's own first mode has no word.
 */
export function modeWord(asked, ids, first, mode, own) {
  if (mode == (ids.includes(asked) ? asked : first)) return asked;
  return own && mode == first ? null : mode;
}

/** Painted source with a mark at each line's start that holds the line's number (Source shows it in its margin). */
export function numbered(html) {
  let n = 1;
  return `<i class="n" data-n="1"></i>${html.replace(/\n/g, () => `\n<i class="n" data-n="${++n}"></i>`)}`;
}

/** The character offset of the start of line `line` (1 is the first). */
export function lineStart(src, line) {
  let at = 0;
  for (let i = 1; i < line; i++) {
    const nl = src.indexOf("\n", at);
    if (nl < 0) return src.length;
    at = nl + 1;
  }
  return at;
}

/**
 * The one replacement that turns the text `a` into `b`: { from, to, insert }. `caret`: where the caret is in `b`
 * after the change. The text after the caret is the same as before, so the change ends at the caret: a space typed
 * before a space is that space, not the one after it. (Another person's text at the same place stays apart.)
 */
export function diff(a, b, caret = -1) {
  const most = Math.min(a.length, b.length);
  let s = 0;
  const tail = caret < 0 ? 0 : Math.min(most, b.length - caret);
  while (s < tail && a[a.length - 1 - s] == b[b.length - 1 - s]) s++;
  let p = 0;
  while (p < most - s && a[p] == b[p]) p++;
  while (s < most - p && a[a.length - 1 - s] == b[b.length - 1 - s]) s++;
  return { from: p, to: a.length - s, insert: b.slice(p, b.length - s) };
}

/**
 * Someone else's change of `src` into `text`, as replacements, each in the text after the ones before it (`list`):
 * the `changes` that were said; with none said (or some that do not give this text), the one replacement between
 * the two texts. `after(at)` is a place of `src` in `text`: after a replacement, moved with the text; in one, as
 * near as it can stay.
 */
export function changed(src, text, changes) {
  const made = (changes || []).reduce((t, c) => t.slice(0, c.from) + c.insert + t.slice(c.to), src);
  const list = changes && made == text ? changes : [diff(src, text)];
  const moved = (at, d) =>
    at > d.to ? at + d.insert.length - (d.to - d.from) : Math.min(at, Math.max(d.from, d.from + d.insert.length - (d.to - at)));
  return { list, after: (at) => list.reduce(moved, at) };
}

/**
 * Where a click on a typeset word lands in its block's source: the place in `src` of the character at `at` of `seen`,
 * the block's words as the page has them, down to the clicked line. The word (its letters and digits) is the same
 * one of its like in both: the second "the" on the page is the second "the" of the source. -1 when the source has no
 * such word (a number that Typst counted, a word that a rule made). A word after "#" is a function's name, and is
 * not counted; a word in an argument's name, a comment or a link's address is, and can put the caret a like word off.
 */
export function wordAt(seen, at, src) {
  const L = /[\p{L}\p{N}]/u;
  let a = at,
    z = at;
  while (a > 0 && L.test(seen[a - 1])) a--;
  while (z < seen.length && L.test(seen[z])) z++;
  if (a == z) return -1;
  const like = (text) => [...text.matchAll(new RegExp(`(?<![\\p{L}\\p{N}#])${seen.slice(a, z)}(?![\\p{L}\\p{N}])`, "gu"))];
  const found = like(src)[like(seen.slice(0, z)).length - 1];
  return found ? found.index + at - a : -1;
}

/** Blocks without an engine: the paragraphs between blank lines (only for the plain text before the engine comes). */
export function paragraphs(src) {
  const out = [];
  for (const m of src.matchAll(/[^\n]+(?:\n[^\n]+)*/g)) out.push({ from: m.index, to: m.index + m[0].length, item: 0 });
  return out;
}

/**
 * The person's own changes of the file, for undo and redo. Each is one replacement: at `from`, the text `del` became
 * `ins`. Typing joins the change before it while the keys follow each other (within `JOIN_MS`) and the caret goes on
 * from where it was; any other change is a step of its own. A change by someone else (`remote`) moves the steps that
 * are after it, and ends the steps that it touches: undo never takes another person's text.
 */
export function versions() {
  const JOIN_MS = 700,
    MAX = 400;
  /** The steps to undo (the newest last), and the steps to do again (the next one last). */
  let done = [],
    undone = [],
    last = 0,
    lastSel = -1,
    typing = false;
  // (A step is the same replacement that the file got, which ends at the caret: text typed beside text like it, as a
  // space before another person's space, is a step of its own characters, and their change beside it ends nothing.)
  const opOf = (a, b, sel) => {
    const d = diff(a, b, sel);
    return { from: d.from, del: a.slice(d.from, d.to), ins: d.insert };
  };
  const back = (text, op) => text.slice(0, op.from) + op.del + text.slice(op.from + op.ins.length);
  /**
   * Someone else's change goes through a list of steps, from the newest: `here` is the side of a step that is in the
   * text now, `there` its other side. A step after the change moves; a step that the change touches ends, with the
   * steps behind it.
   */
  const through = (steps, change, here, there) => {
    let { from, to } = change;
    const by = change.insert.length - (to - from);
    for (let i = steps.length - 1; i >= 0; i--) {
      const op = steps[i],
        end = op.from + op[here].length;
      if (to <= op.from) op.from += by;
      else if (from >= end) {
        from += op[there].length - op[here].length;
        to += op[there].length - op[here].length;
      } else return void steps.splice(0, i + 1);
    }
  };
  return {
    /** The person changed the text `was` into `now`, with the caret then at `sel`. `typed`: a key, which may join the keys before it. */
    push(was, now, sel, typed, at = Date.now()) {
      if (was != now) {
        // (Typing goes on from where the caret was: a key in another place is a step of its own.)
        const join = typed && typing && at - last < JOIN_MS && !undone.length && done.length && Math.abs(sel - lastSel) <= 2;
        done.push(opOf(join ? back(was, done.pop()) : was, now, sel));
        undone = [];
        if (done.length > MAX) done.shift();
        typing = !!typed;
        last = at;
      }
      lastSel = sel;
    },
    /** Someone else changed the text: { from, to, insert }, one replacement in the text as it was. */
    remote(change) {
      typing = false;
      through(done, change, "ins", "del");
      through(undone, change, "del", "ins");
    },
    /** The person's last step, taken back: one replacement in the text as it is now ({ from, to, insert }), or null with none. */
    undo() {
      typing = false;
      const op = done.pop();
      if (!op) return null;
      undone.push(op);
      return { from: op.from, to: op.from + op.ins.length, insert: op.del };
    },
    /** The step that undo took last, done again: one replacement in the text as it is now, or null with none. */
    redo() {
      typing = false;
      const op = undone.pop();
      if (!op) return null;
      done.push(op);
      return { from: op.from, to: op.from + op.del.length, insert: op.ins };
    },
  };
}

/** A number for a text, the same for the same text: what a template's page says of its new file (data-new). */
export function sum(text) {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) | 0;
  return h;
}
