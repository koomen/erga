// The tags of a page's HTML text, for the merge (merge.ts): the tags around a place, and how many tags are loose.

export const VOID = /^(area|base|br|col|embed|hr|img|input|link|meta|source|track|wbr)$/i;

/** Whether any range in `ourRanges` overlaps an open or close tag enclosing `[from, to]` in `base`. */
export function enclosingTagTouched(
  base: string,
  tags: readonly { from: number; to: number }[],
  from: number,
  to: number,
  ourRanges: readonly [number, number][]
): boolean {
  const stack: { from: number; to: number; name: string; inner?: boolean }[] = [];
  const enclosing: { from: number; to: number }[] = [];
  for (const t of tags) {
    const raw = base.slice(t.from, t.to);
    const m = /^<(\/?)([a-z][^\s/>]*)/i.exec(raw);
    if (!m) continue;
    const close = !!m[1],
      name = m[2].toLowerCase();
    if (VOID.test(name) || raw.endsWith("/>")) continue;
    if (t.to <= from) {
      if (!close) stack.push({ ...t, name });
      else if (stack.length && stack[stack.length - 1].name == name) stack.pop();
    } else if (t.from >= to) {
      if (!close) stack.push({ ...t, name, inner: true });
      else if (stack.length && stack[stack.length - 1].name == name) {
        const open = stack.pop()!;
        if (!open.inner) enclosing.push(open, t);
      }
    }
  }
  for (const open of stack) if (!open.inner) enclosing.push(open);
  return enclosing.some((t) => ourRanges.some(([cf, ct]) => cf < t.to && ct > t.from));
}

/** The innermost element of `base` around `from`..`to`: its opening and closing tags, or null. */
export function innermost(
  base: string,
  tags: readonly { from: number; to: number }[],
  from: number,
  to: number
): { open: { from: number; to: number }; close: { from: number; to: number } } | null {
  const stack: { from: number; to: number }[] = [];
  let depth = 0;
  for (const t of tags) {
    const raw = base.slice(t.from, t.to);
    const m = /^<(\/?)([a-z][^\s/>]*)/i.exec(raw);
    if (!m || VOID.test(m[2]) || raw.endsWith("/>")) continue;
    if (t.to <= from) {
      if (!m[1]) stack.push(t);
      else stack.pop();
    } else if (t.from >= to) {
      const open = stack[stack.length - 1];
      if (!open) return null;
      if (!m[1]) depth++;
      else if (depth) depth--;
      else return { open, close: t };
    }
  }
  return null;
}

/** The elements that hold words and no block: a paragraph and a heading. */
const WORDS_ONLY = /^(p|h[1-6])$/;
/** The blocks: the elements that HTML allows in no paragraph and no heading (the start of one ends an open paragraph). */
const BLOCK =
  /^(address|article|aside|blockquote|details|div|dl|fieldset|figcaption|figure|footer|form|h[1-6]|header|li|main|nav|ol|p|pre|section|table|ul)$/;

/**
 * How many tags of a text are loose: one that closes nothing that is open, one that never closes, a bracket that is
 * part of no tag ("<hr/h2>" is two, and so is "</p more>": a tag that closes holds its name alone). The number says
 * nothing alone (a doctype, a comment and a ">" in a script count too): the merge compares it with the texts it
 * merges. With `blocks`, each block that starts in a paragraph or a heading is one more: HTML allows none there, and
 * a browser ends the paragraph of `<p>one <p>two</p>three</p>` at the second one's start.
 */
export function looseTags(text: string, blocks = false): number {
  const open: string[] = [];
  let n = 0;
  for (const [tag, opens, closes] of text.matchAll(/<(?:([a-z][^\s/<>]*)(?:\s[^<>]*?)?\/?|\/([a-z][^\s/<>]*)\s*)>|[<>]/gi)) {
    const name = (opens ?? closes)?.toLowerCase();
    if (!name) n++;
    else if (VOID.test(name) || tag.endsWith("/>")) continue;
    else if (opens) {
      if (blocks && BLOCK.test(name) && open.some((o) => WORDS_ONLY.test(o))) n++;
      open.push(name);
    } else if (open.at(-1) == name) open.pop();
    else n++;
  }
  return n + open.length;
}
