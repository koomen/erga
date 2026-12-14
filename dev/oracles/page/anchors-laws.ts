// The oracle of a comment's anchor (`contracts/page/anchors.ts`): where a thread's text is after edits, deletions,
// undos and a rename. (Apart from ./contracts-laws.ts for the file-size rule.)
// Owned module: contracts/page/anchors.ts.
//
// Survivors: 11 of the 155 faults planted in contracts/page/anchors.ts (2026-12-14: 142 caught, 91.6%; two of the 13
//   left then have a check now). Each of the 11 gives the code's own answer in every history:
//   1  anchorOfQuote: `indexOf(quote, at + 1) >= 0` as `> 0`: it is never 0.
//   2  resolveAnchor: `from == null || to == null` as `&&`, or one side alone (3 faults): a comment's two positions are
//      in one text, and are lost together.
//   3  `from + spaces <= back` as `<`: when they are equal, the place after the spaces is `back`, looked at already.
//   4  place: Yjs's followUndoneDeletions as true: no history here undoes with Y.UndoManager (the editor's undo puts
//      new characters in); tests/unit/contracts/comment-anchors.test.ts holds it ("Y.UndoManager's undo").
//   5  deletedBefore: `return 0` as `return undefined` for a live character: no place is NaN, and the next rule finds
//      the same text.
//   6  covering: `i <= from` as `<`, `i <= back` as `<`, `again < 0` as `<= 0`, `again > back` as `>=` (4 faults): the
//      places `from` and `back` are looked at before, and a second copy is never at 0.

import { Arbitrary, Schema } from "effect";
import * as Y from "yjs";
import { anchorFromJSON, anchorOf, anchorOfQuote, anchorToJSON, resolveAnchor } from "../../../contracts/page/anchors.ts";
import { emptyLine } from "../../../shared/agent-tag.ts";
import { defineOracle, differs, pass } from "../index.ts";

const AnchorScenarioSchema = Schema.Struct({
  token: Schema.Literals(["cd", "abc", "Lisbon", "notes"]),
  mode: Schema.Literals([
    "edit-last-with-dup",
    "edit-mid-with-dup",
    "edit-first-with-dup",
    "edit-last-before-dup",
    "partial-delete-undo",
    "whole-delete-undo",
    // A deletion that begins before the comment's text, as Backspace on a paragraph's last word (it takes the space
    // before the word, and leaves "&nbsp;") or on everything selected.
    "wide-delete-undo",
    "older-wide-delete-undo",
    "all-delete-undo",
    "wide-delete-further",
    // The comment's text stands twice, or characters deleted earlier stand before it.
    "dup-wide-delete-undo",
    "older-first-delete-undo",
    // A deletion from before the comment's text to inside it.
    "wide-partial-delete-undo",
    "wide-partial-delete-before-dup",
    "wide-delete-gone-before-dup",
    "wide-delete-gone-next-dup",
    "older-wider-delete-undo",
    "older-wider-dup-delete-undo",
    "older-dup-wide-delete-undo",
    "delete-gone-before-spaced-dup",
    "rename",
    "rename-deleted",
    // A comment on an empty line: on the line's element in the source, its quote the line's name, no text of the page.
    "line-delete-undo",
    "line-cut-undo",
    "line-wide-delete-undo",
    "line-in-block-delete-undo",
    "line-older-delete-undo",
    "line-delete-gone",
    "line-delete-words",
    "line-delete-styled-words",
    "line-wide-delete-gone-before-empty",
    "line-cut-next-empty",
    "line-delete-elsewhere",
    "text-delete-by-empty-line",
  ]),
});

type AnchorScenario = typeof AnchorScenarioSchema.Type;

/** The empty line of a "line-" scenario, as the page's source has one: plain, in a style's tags, of another kind. */
const EMPTY_LINES: Record<AnchorScenario["token"], string> = {
  cd: "<p><b><br></b></p>",
  abc: '<h2 class="t"><br/></h2>',
  Lisbon: "<p><br></p>",
  notes: "<li><i><b><br></b></i></li>",
};

/**
 * The "dup", "older" and "partial" scenarios: the page, the comment's place, where a word was typed and deleted before
 * the comment was made (-1: none), and the deletion that an undo puts back; or that stays (`gone`), and the comment's text then (`left`). `lost`: not found.
 */
const DUPS: Record<
  string,
  (tok: string) => {
    doc: string;
    at: number;
    older: number;
    cut: number;
    text: string;
    gone?: true;
    left?: { from: number; text: string };
    lost?: boolean;
  }
> = {
  "dup-wide-delete-undo": (tok) => ({ doc: `${tok} ${tok} end`, at: tok.length + 1, older: -1, cut: 0, text: `${tok} ${tok}` }),
  // (After its space, as it was: the first of the two within reach is it.)
  "older-dup-wide-delete-undo": (tok) => ({ doc: `x ${tok} ${tok}`, at: 2, older: 2, cut: 1, text: ` ${tok}` }),
  // (Its text alone deleted: the same text after the space after it is no further on than nothing.)
  "delete-gone-before-spaced-dup": (tok) => ({ doc: `pre ${tok} ${tok}`, at: 4, older: -1, cut: 4, text: tok, gone: true }),
  "older-first-delete-undo": (tok) => ({ doc: `${tok} end`, at: 0, older: 0, cut: 0, text: tok }),
  "wide-partial-delete-undo": (tok) => ({ doc: `pre ${tok} end`, at: 4, older: -1, cut: 3, text: ` ${tok.slice(0, -1)}` }),
  // (The same text right after it: the comment stays on what is left of its own.)
  "wide-partial-delete-before-dup": (tok) => ({
    doc: `pre ${tok}${tok}`,
    at: 4,
    older: -1,
    cut: 3,
    text: ` ${tok.slice(0, -1)}`,
    gone: true,
    left: { from: 3, text: tok.slice(-1) },
  }),
  // (The same text after it, nearer than the deletion began before it.)
  "wide-delete-gone-before-dup": (tok) => ({
    doc: `pre ${tok}, ${tok}`,
    at: 4,
    older: -1,
    cut: 1,
    text: `re ${tok}`,
    gone: true,
    left: { from: 3, text: tok },
  }),
  // (The same text right after it, after a space as it was: it stands where an undo would put the comment's.)
  "wide-delete-gone-next-dup": (tok) => ({
    doc: `pre ${tok} ${tok}`,
    at: 4,
    older: -1,
    cut: 3,
    text: ` ${tok}`,
    gone: true,
    left: { from: 4, text: tok },
  }),
  // (Put back after more than the space before it, with characters deleted earlier among them: it is there one time.)
  "older-wider-delete-undo": (tok) => ({ doc: `pre ${tok} end`, at: 4, older: 4, cut: 0, text: `pre ${tok}` }),
  // (The same, with the same text after it: two of them within reach when the text is short, and neither is taken.)
  "older-wider-dup-delete-undo": (tok) => ({
    doc: `pre ${tok},${tok}`,
    at: 4,
    older: 4,
    cut: 1,
    text: `re ${tok},${tok}`,
    lost: tok.length <= 3,
  }),
};

defineOracle({
  id: "page.anchors",
  owns: ["contracts/page/anchors.ts"],
  law: {
    id: "anchor-stability-and-recovery",
    statement:
      "Editing inside or at the edge of a live anchor updates or narrows it in place without teleporting to an unrelated duplicate, also when a deletion from before it left a part of it; an undo of a deletion brings the comment back, on a text and on an empty line alike, also when the deletion began before the comment's place: the undo's new characters start where the deletion did, so the comment's are looked for as far after the place as deleted characters stand before its first, or as the spaces at the place are long, or (a text's) nearer than the first of these, where the text stands one time only (characters deleted earlier just before the place count too, so the first alone does not find it); further on than that the same text is not it, nor is one of two within that; text or an empty line that stands at one of these places with no undo (made there by hand, or the same again after the deleted one) counts as the undo's; an empty line found again keeps the line's name, and no words there, no empty line further on and no text's comment has it; permanent deletion resolves to deleted; JSON round-trips cleanly; lost positions recover via quote or delete.",
    authority: "contracts/page/anchors.ts",
  },
  arbitrary: Arbitrary.schema(AnchorScenarioSchema),
  states: [
    "in-place-no-teleport",
    "partial-undo-recovered",
    "whole-undo-recovered",
    "wide-undo-recovered",
    "line-undo-recovered",
    "taken-with-no-undo",
    "rename-recovered",
    "deleted-cleanly",
  ],
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      {
        name: "dup-in-place-edit-never-teleports",
        enters: ["in-place-no-teleport"],
        build: (): AnchorScenario => ({ token: "abc", mode: "edit-last-with-dup" }),
      },
      {
        name: "edit-in-place-never-teleports-to-the-same-text-after-it",
        enters: ["in-place-no-teleport"],
        build: (): AnchorScenario => ({ token: "abc", mode: "edit-last-before-dup" }),
      },
      {
        name: "partial-delete-then-undo-recovers",
        enters: ["partial-undo-recovered"],
        build: (): AnchorScenario => ({ token: "Lisbon", mode: "partial-delete-undo" }),
      },
      {
        name: "whole-delete-then-undo-recovers",
        enters: ["whole-undo-recovered"],
        build: (): AnchorScenario => ({ token: "Lisbon", mode: "whole-delete-undo" }),
      },
      {
        name: "last-word-deleted-with-its-space-then-undo-recovers",
        enters: ["wide-undo-recovered"],
        build: (): AnchorScenario => ({ token: "Lisbon", mode: "wide-delete-undo" }),
      },
      {
        name: "last-word-deleted-with-its-space-after-a-word-deleted-before-it-then-undo-recovers",
        enters: ["wide-undo-recovered"],
        build: (): AnchorScenario => ({ token: "Lisbon", mode: "older-wide-delete-undo" }),
      },
      {
        name: "everything-deleted-then-undo-recovers",
        enters: ["wide-undo-recovered"],
        build: (): AnchorScenario => ({ token: "abc", mode: "all-delete-undo" }),
      },
      {
        name: "the-second-of-the-same-text-twice-deleted-with-the-first-then-undo-recovers",
        enters: ["wide-undo-recovered"],
        build: (): AnchorScenario => ({ token: "abc", mode: "dup-wide-delete-undo" }),
      },
      {
        name: "the-page's-first-word-deleted-after-a-word-before-it-then-undo-recovers",
        enters: ["wide-undo-recovered"],
        build: (): AnchorScenario => ({ token: "Lisbon", mode: "older-first-delete-undo" }),
      },
      {
        name: "deleted-from-before-it-to-inside-it-then-undo-recovers",
        enters: ["wide-undo-recovered"],
        build: (): AnchorScenario => ({ token: "Lisbon", mode: "wide-partial-delete-undo" }),
      },
      {
        name: "deleted-from-before-it-to-inside-it-never-teleports-to-the-same-text-after-it",
        enters: ["in-place-no-teleport"],
        build: (): AnchorScenario => ({ token: "abc", mode: "wide-partial-delete-before-dup" }),
      },
      {
        name: "the-same-text-within-reach-after-a-deletion-from-before-the-comment's-is-taken",
        enters: ["taken-with-no-undo"],
        build: (): AnchorScenario => ({ token: "abc", mode: "wide-delete-gone-before-dup" }),
      },
      {
        name: "the-same-text-right-after-a-deleted-one-and-its-space-is-at-its-place",
        enters: ["taken-with-no-undo"],
        build: (): AnchorScenario => ({ token: "abc", mode: "wide-delete-gone-next-dup" }),
      },
      {
        name: "put-back-after-more-than-its-space-with-a-word-deleted-before-it-then-undo-recovers",
        enters: ["wide-undo-recovered"],
        build: (): AnchorScenario => ({ token: "Lisbon", mode: "older-wider-delete-undo" }),
      },
      {
        name: "the-same-text-twice-within-reach-of-an-undo-with-a-word-deleted-before-it-is-not-found",
        enters: ["deleted-cleanly"],
        build: (): AnchorScenario => ({ token: "abc", mode: "older-wider-dup-delete-undo" }),
      },
      {
        name: "the-first-of-the-same-text-twice-deleted-with-its-space-after-a-word-deleted-before-it-then-undo-recovers",
        enters: ["wide-undo-recovered"],
        build: (): AnchorScenario => ({ token: "abc", mode: "older-dup-wide-delete-undo" }),
      },
      {
        name: "the-same-text-after-a-space-is-not-it-when-the-comment's-text-alone-was-deleted",
        enters: ["deleted-cleanly"],
        build: (): AnchorScenario => ({ token: "abc", mode: "delete-gone-before-spaced-dup" }),
      },
      {
        name: "the-text-further-on-than-an-undo-puts-it-is-not-it",
        enters: ["deleted-cleanly"],
        build: (): AnchorScenario => ({ token: "Lisbon", mode: "wide-delete-further" }),
      },
      {
        name: "empty-line-deleted-from-the-line-before-then-undo-recovers",
        enters: ["line-undo-recovered"],
        build: (): AnchorScenario => ({ token: "Lisbon", mode: "line-wide-delete-undo" }),
      },
      {
        name: "styled-empty-line-deleted-after-a-line-deleted-before-it-then-undo-recovers",
        enters: ["line-undo-recovered"],
        build: (): AnchorScenario => ({ token: "notes", mode: "line-older-delete-undo" }),
      },
      {
        name: "empty-line-deleted-then-undo-recovers",
        enters: ["line-undo-recovered"],
        build: (): AnchorScenario => ({ token: "Lisbon", mode: "line-delete-undo" }),
      },
      {
        name: "empty-line-cut-then-undo-recovers",
        enters: ["line-undo-recovered"],
        build: (): AnchorScenario => ({ token: "abc", mode: "line-cut-undo" }),
      },
      {
        name: "styled-empty-line-deleted-then-undo-recovers",
        enters: ["line-undo-recovered"],
        build: (): AnchorScenario => ({ token: "cd", mode: "line-delete-undo" }),
      },
      {
        name: "empty-item-cut-then-undo-recovers",
        enters: ["line-undo-recovered"],
        build: (): AnchorScenario => ({ token: "notes", mode: "line-cut-undo" }),
      },
      {
        name: "empty-line-deleted-stays-deleted",
        enters: ["deleted-cleanly"],
        build: (): AnchorScenario => ({ token: "Lisbon", mode: "line-delete-gone" }),
      },
      {
        name: "words-where-the-empty-line-was-are-not-it",
        enters: ["deleted-cleanly"],
        build: (): AnchorScenario => ({ token: "Lisbon", mode: "line-delete-words" }),
      },
      {
        name: "words-after-a-styled-break-where-the-empty-line-was-are-not-it",
        enters: ["deleted-cleanly"],
        build: (): AnchorScenario => ({ token: "Lisbon", mode: "line-delete-styled-words" }),
      },
      {
        name: "an-empty-line-further-on-than-a-deletion-from-before-the-comment's-is-not-it",
        enters: ["deleted-cleanly"],
        build: (): AnchorScenario => ({ token: "Lisbon", mode: "line-wide-delete-gone-before-empty" }),
      },
      {
        name: "the-empty-line-after-a-cut-one-is-at-its-place",
        enters: ["taken-with-no-undo"],
        build: (): AnchorScenario => ({ token: "Lisbon", mode: "line-cut-next-empty" }),
      },
      {
        name: "empty-line-alone-in-a-block-deleted-then-undo-recovers",
        enters: ["line-undo-recovered"],
        build: (): AnchorScenario => ({ token: "cd", mode: "line-in-block-delete-undo" }),
      },
      {
        name: "an-empty-line-elsewhere-is-not-it",
        enters: ["deleted-cleanly"],
        build: (): AnchorScenario => ({ token: "Lisbon", mode: "line-delete-elsewhere" }),
      },
      {
        name: "deleted-text-is-not-on-an-empty-line-there",
        enters: ["deleted-cleanly"],
        build: (): AnchorScenario => ({ token: "Lisbon", mode: "text-delete-by-empty-line" }),
      },
      {
        name: "rename-recovers-by-quote",
        enters: ["rename-recovered"],
        build: (): AnchorScenario => ({ token: "notes", mode: "rename" }),
      },
    ],
  },
  model: (h) => {
    const n = h.token.length;
    if (h.mode === "edit-last-with-dup") {
      return { kind: "found", from: n, text: h.token.slice(0, -1), jsonOk: true, uniqueQuoteOk: true };
    }
    if (h.mode === "edit-mid-with-dup") {
      const mid = Math.floor(n / 2);
      const expected = n >= 3 ? h.token.slice(0, mid) + "X" + h.token.slice(mid + 1) : h.token.slice(0, -1);
      return { kind: "found", from: n, text: expected, jsonOk: true, uniqueQuoteOk: true };
    }
    if (h.mode === "edit-first-with-dup") {
      return { kind: "found", from: 0, text: "X" + h.token.slice(1), jsonOk: true, uniqueQuoteOk: true };
    }
    if (h.mode === "edit-last-before-dup") {
      return { kind: "found", from: 4, text: h.token.slice(0, -1), jsonOk: true, uniqueQuoteOk: true };
    }
    if (h.mode.startsWith("line-") && (h.mode.endsWith("-undo") || h.mode === "line-cut-next-empty")) {
      // (Deleted from the line before it on: that line is an empty one too, and the comment is not on it.)
      const from =
        `<p>${h.token}</p>\n`.length +
        (h.mode === "line-wide-delete-undo" ? EMPTY_LINES[h.token].length + 1 : 0) +
        (h.mode === "line-in-block-delete-undo" ? "<div>".length : 0);
      return { kind: "found", from, text: `${EMPTY_LINES[h.token]} as ${emptyLine(h.token)}`, jsonOk: true, uniqueQuoteOk: true };
    }
    const d = DUPS[h.mode]?.(h.token);
    if (d?.left) return { kind: "found", from: d.left.from, text: d.left.text, jsonOk: true, uniqueQuoteOk: true };
    if (d?.lost) return { kind: "deleted", from: -1, text: "", jsonOk: true, uniqueQuoteOk: true };
    if (h.mode !== "rename" && !h.mode.endsWith("-undo")) {
      return { kind: "deleted", from: -1, text: "", jsonOk: true, uniqueQuoteOk: true };
    }
    return { kind: "found", from: d?.at ?? 4, text: h.token, jsonOk: true, uniqueQuoteOk: true };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        const doc = new Y.Doc();
        const t = doc.getText("p");
        const n = h.token.length;
        const uniqueDoc = new Y.Doc();
        const ut = uniqueDoc.getText("u");
        ut.insert(0, `pre ${h.token} post`);
        const byQ = anchorOfQuote(ut, h.token);
        const dupQ = anchorOfQuote(ut, " ");
        const missQ = anchorOfQuote(ut, "not-present");
        const emptyQ = anchorOfQuote(ut, "");
        const exactMatch = !("error" in byQ) ? resolveAnchor(ut, byQ) : null;
        // Partial delete from start keeps quote (endsWith) with anchor: null; edit inside updates anchor.quote.
        const partDoc = new Y.Doc();
        const pt = partDoc.getText("pt");
        pt.insert(0, "hello world");
        const pa = anchorOf(pt, 0, 5)!;
        const pb = anchorOf(pt, 6, 11)!;
        pt.delete(9, 2); // "wor" (startsWith)
        const pStarts = resolveAnchor(pt, pb);
        pt.delete(0, 2); // "llo" (endsWith)
        const pEnds = resolveAnchor(pt, pa);
        pt.insert(1, "Z"); // "lZlo" (neither startsWith nor endsWith -> updated quote)
        const pMid = resolveAnchor(pt, pa);
        // An edit inside that leaves the quote at the range's start: the whole range is the text now.
        const gt = new Y.Doc().getText("g");
        gt.insert(0, "hello world");
        const ga = anchorOf(gt, 0, 5)!;
        gt.insert(1, "elloh");
        const grown = resolveAnchor(gt, ga);
        // The same after text before it, with the quote at the range's end: no deleted character, so no other place.
        const lt = new Y.Doc().getText("l");
        lt.insert(0, "pre hello end");
        const la = anchorOf(lt, 4, 9)!;
        lt.insert(7, "hel");
        const grownLate = resolveAnchor(lt, la);
        // The text deleted, and its end typed again after the letter before it: the text that covers the place, at the page's start.
        const rt = new Y.Doc().getText("r");
        rt.insert(0, "aab end");
        const ra = anchorOf(rt, 1, 3)!;
        rt.delete(1, 2);
        rt.insert(1, "b");
        const retyped = resolveAnchor(rt, ra);
        // The same text one time within reach of the deleted characters, and again further on: the near one.
        const ft = new Y.Doc().getText("f");
        ft.insert(0, "axb tok,tok and tok");
        const fa = anchorOf(ft, 4, 7)!;
        ft.delete(1, 6);
        const far = resolveAnchor(ft, fa);
        // The text deleted, with no quote; the positions lost (the doc's other text; another doc, the quote at its start).
        const et = doc.getText("e"),
          other2 = doc.getText("o");
        et.insert(0, "one two");
        other2.insert(0, "two one");
        const ea = anchorOf(et, 4, 7)!;
        const elsewhere = resolveAnchor(other2, ea);
        const atStart = !("error" in byQ) ? resolveAnchor(other2.doc!.getText("x"), byQ) : null;
        const renamed = new Y.Doc().getText("r");
        renamed.insert(0, "two three");
        const first = resolveAnchor(renamed, ea);
        const lostNoQuote = resolveAnchor(renamed, { ...ea, quote: "" });
        // A position at the text's end names no character.
        const tail = Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(et, et.length, 0));
        const noChar = resolveAnchor(et, { start: tail, end: tail, quote: "zz" });
        et.delete(3, 4);
        const goneNoQuote = resolveAnchor(et, { ...ea, quote: "" });
        const uniqueQuoteOk =
          !("error" in byQ) &&
          !("error" in anchorOfQuote(ut, "pre")) &&
          "error" in dupQ &&
          !!dupQ.error &&
          "error" in missQ &&
          !!missQ.error &&
          "error" in emptyQ &&
          emptyQ.error === "isn't on the page" &&
          pStarts.kind === "found" &&
          pStarts.anchor === null &&
          grown.kind === "found" &&
          grown.anchor?.quote === "hellohello" &&
          grownLate.kind === "found" &&
          grownLate.anchor?.quote === "helhello" &&
          retyped.kind === "found" &&
          retyped.from === 0 &&
          elsewhere.kind === "found" &&
          elsewhere.from === 0 &&
          atStart?.kind === "deleted" &&
          first.kind === "found" &&
          first.from === 0 &&
          lostNoQuote.kind === "deleted" &&
          noChar.kind === "deleted" &&
          far.kind === "found" &&
          far.from === 2 &&
          goneNoQuote.kind === "deleted" &&
          exactMatch?.kind === "found" &&
          exactMatch.anchor === null &&
          anchorOf(ut, 1, 1) === null &&
          anchorOf(ut, -1, 2) === null &&
          anchorOf(ut, 0, ut.length + 1) === null &&
          pEnds.kind === "found" &&
          pEnds.anchor === null &&
          pMid.kind === "found" &&
          pMid.anchor?.quote === "lZlo";

        if (h.mode === "edit-last-with-dup") {
          t.insert(0, h.token + h.token);
          const a = anchorFromJSON(anchorToJSON(anchorOf(t, n, n * 2)!));
          t.delete(n * 2 - 1, 1);
          t.insert(n * 2 - 1, "X");
          const r = resolveAnchor(t, a);
          if (r.kind === "found" && r.from === n) observe("reach", "in-place-no-teleport");
          observe("out", {
            kind: r.kind,
            from: r.kind === "found" ? r.from : -1,
            text: r.kind === "found" ? t.toString().slice(r.from, r.to) : "",
            jsonOk: true,
            uniqueQuoteOk,
          });
          return;
        }
        if (h.mode === "edit-mid-with-dup") {
          t.insert(0, h.token + h.token);
          const a = anchorOf(t, n, n * 2)!;
          const idx = n >= 3 ? n + Math.floor(n / 2) : n * 2 - 1;
          t.delete(idx, 1);
          t.insert(idx, "X");
          const r = resolveAnchor(t, a);
          if (r.kind === "found" && r.from === n) observe("reach", "in-place-no-teleport");
          observe("out", {
            kind: r.kind,
            from: r.kind === "found" ? r.from : -1,
            text: r.kind === "found" ? t.toString().slice(r.from, r.to) : "",
            jsonOk: true,
            uniqueQuoteOk,
          });
          return;
        }
        if (h.mode === "edit-first-with-dup") {
          t.insert(0, h.token + h.token);
          const a = anchorOf(t, 0, n)!;
          t.delete(0, 1);
          t.insert(0, "X");
          const r = resolveAnchor(t, a);
          if (r.kind === "found" && r.from === 0) observe("reach", "in-place-no-teleport");
          observe("out", {
            kind: r.kind,
            from: r.kind === "found" ? r.from : -1,
            text: r.kind === "found" ? t.toString().slice(r.from, r.to) : "",
            jsonOk: true,
            uniqueQuoteOk,
          });
          return;
        }
        if (h.mode === "edit-last-before-dup") {
          // The comment's text is live, and the same text stands after it, nearer than the text before it is long.
          // (Characters deleted earlier stand before it: they count only for a deleted comment's text.)
          t.insert(0, `pre ${h.token}${h.token}`);
          t.insert(4, "an older word ");
          t.delete(4, 14);
          const a = anchorOf(t, 4, 4 + n)!;
          t.delete(4 + n - 1, 1);
          t.insert(4 + n - 1, "X");
          const r = resolveAnchor(t, a);
          if (r.kind === "found" && r.from === 4) observe("reach", "in-place-no-teleport");
          observe("out", {
            kind: r.kind,
            from: r.kind === "found" ? r.from : -1,
            text: r.kind === "found" ? t.toString().slice(r.from, r.to) : "",
            jsonOk: true,
            uniqueQuoteOk,
          });
          return;
        }
        if (h.mode === "partial-delete-undo") {
          t.insert(0, `pre ${h.token} end`);
          const a = anchorOf(t, 4, 4 + n)!;
          const cut = Math.max(1, Math.floor(n / 2));
          const removed = h.token.slice(cut);
          t.delete(4 + cut, removed.length);
          t.insert(4 + cut, removed);
          const r = resolveAnchor(t, a);
          if (r.kind === "found" && r.from === 4 && r.to === 4 + n) observe("reach", "partial-undo-recovered");
          observe("out", {
            kind: r.kind,
            from: r.kind === "found" ? r.from : -1,
            text: r.kind === "found" ? t.toString().slice(r.from, r.to) : "",
            jsonOk: true,
            uniqueQuoteOk,
          });
          return;
        }
        if (h.mode === "whole-delete-undo") {
          t.insert(0, `pre ${h.token} end`);
          const a = anchorOf(t, 4, 4 + n)!;
          t.delete(4, n);
          t.insert(4, h.token);
          const r = resolveAnchor(t, a);
          if (r.kind === "found" && r.from === 4 && r.to === 4 + n) observe("reach", "whole-undo-recovered");
          observe("out", {
            kind: r.kind,
            from: r.kind === "found" ? r.from : -1,
            text: r.kind === "found" ? t.toString().slice(r.from, r.to) : "",
            jsonOk: true,
            uniqueQuoteOk,
          });
          return;
        }
        if (["wide-delete-undo", "older-wide-delete-undo", "all-delete-undo", "wide-delete-further"].includes(h.mode)) {
          // (Typed in two parts, so the deleted characters before the comment's are more than one run of them.)
          const all = `pre ${h.token} end`;
          t.insert(0, all.slice(4));
          t.insert(0, "pre ");
          if (h.mode === "older-wide-delete-undo") {
            // A word that stood before it, deleted earlier: its deleted characters stand before the comment's too.
            t.insert(4, "big ");
            t.delete(4, 4);
          }
          const a = anchorOf(t, 4, 4 + n)!;
          const cut = h.mode === "all-delete-undo" ? { at: 0, text: all } : { at: 3, text: ` ${h.token}` };
          t.delete(cut.at, cut.text.length);
          if (h.mode === "wide-delete-further") {
            // One character further on than a deletion of one character before it can put it.
            t.insert(5, h.token);
          } else {
            // The editor's own text in its place, then the undo: that text out, the deleted text in, as new characters.
            t.insert(cut.at, "&nbsp;");
            t.delete(cut.at, 6);
            t.insert(cut.at, cut.text);
          }
          const r = resolveAnchor(t, a);
          if (r.kind === "found" && r.from === 4 && r.to === 4 + n) observe("reach", "wide-undo-recovered");
          if (r.kind === "deleted") observe("reach", "deleted-cleanly");
          observe("out", {
            kind: r.kind,
            from: r.kind === "found" ? r.from : -1,
            text: r.kind === "found" ? t.toString().slice(r.from, r.to) : "",
            jsonOk: true,
            uniqueQuoteOk,
          });
          return;
        }
        if (DUPS[h.mode]) {
          const d = DUPS[h.mode](h.token);
          t.insert(0, d.doc);
          if (d.older >= 0) {
            t.insert(d.older, "zzzz ");
            t.delete(d.older, 5);
          }
          const a = anchorOf(t, d.at, d.at + n)!;
          t.delete(d.cut, d.text.length);
          if (!d.gone) t.insert(d.cut, d.text);
          const r = resolveAnchor(t, a);
          if (r.kind === "found" && r.from === d.at && r.to === d.at + n) observe("reach", "wide-undo-recovered");
          if (r.kind === "found" && d.left && r.from === d.left.from)
            observe("reach", d.left.text === h.token ? "taken-with-no-undo" : "in-place-no-teleport");
          if (r.kind === "deleted") observe("reach", "deleted-cleanly");
          observe("out", {
            kind: r.kind,
            from: r.kind === "found" ? r.from : -1,
            text: r.kind === "found" ? t.toString().slice(r.from, r.to) : "",
            jsonOk: true,
            uniqueQuoteOk,
          });
          return;
        }
        if (h.mode.startsWith("line-")) {
          const line = EMPTY_LINES[h.token],
            // (Alone in a block: an opening tag stands before it, and closing tags follow the line's own.)
            inBlock = h.mode === "line-in-block-delete-undo",
            first = `<p>${h.token}</p>\n${inBlock ? "<div>" : ""}`.length,
            wide = h.mode === "line-wide-delete-undo",
            // (An empty line after it too: with the comment's line cut, it stands at the place.)
            next = h.mode === "line-cut-next-empty",
            // (An empty line further on, nearer than the deletion began before the comment's line.)
            far = h.mode === "line-wide-delete-gone-before-empty",
            at = first + (wide ? line.length + 1 : 0),
            name = emptyLine(h.token);
          t.insert(
            0,
            `<p>${h.token}</p>\n${inBlock ? "<div>" : ""}${wide || next ? `${line}\n` : ""}${line}${far ? `\n<p>Hi!</p>\n${line}` : ""}${inBlock ? "</div>" : "\n<p>end</p>"}`
          );
          if (h.mode === "line-older-delete-undo") {
            // A line that stood before it, deleted earlier: its deleted characters stand before the empty line's too.
            t.insert(at, "<p>x</p>\n");
            t.delete(at, 9);
          }
          const a = anchorFromJSON(anchorToJSON({ ...anchorOf(t, at, at + line.length)!, quote: name }));
          // The line goes with the line break before it (Backspace on it), with the one after it (a cut), or with the
          // empty line before it (a selection from there). An undo puts the same characters back there, as new ones.
          const cut =
            h.mode === "line-cut-undo" || next
              ? { at, text: `${line}\n` }
              : wide
                ? { at: first, text: `${line}\n${line}` }
                : far
                  ? { at: 0, text: `<p>${h.token}</p>\n${line}` }
                  : inBlock
                    ? { at, text: line }
                    : { at: at - 1, text: `\n${line}` };
          t.delete(cut.at, cut.text.length);
          if (h.mode.endsWith("-undo")) t.insert(cut.at, cut.text);
          if (h.mode === "line-delete-words") t.insert(cut.at, "\n<p><br>words</p>");
          if (h.mode === "line-delete-styled-words") t.insert(cut.at, "\n<p><b><br></b>words</p>");
          if (h.mode === "line-delete-elsewhere") t.insert(t.length, `\n${line}`);
          const r = resolveAnchor(t, a);
          if (r.kind === "found" && r.from === at && r.to === at + line.length)
            observe("reach", next ? "taken-with-no-undo" : "line-undo-recovered");
          if (r.kind === "deleted") observe("reach", "deleted-cleanly");
          observe("out", {
            kind: r.kind,
            from: r.kind === "found" ? r.from : -1,
            text: r.kind === "found" ? `${t.toString().slice(r.from, r.to)} as ${r.anchor?.quote}` : "",
            jsonOk: true,
            uniqueQuoteOk,
          });
          return;
        }
        if (h.mode === "text-delete-by-empty-line") {
          // Deleted text with an empty line where it was: a comment on text is never on a line.
          t.insert(0, `<p>${h.token}</p>\n<p><br></p>`);
          const a = anchorOf(t, 0, `<p>${h.token}</p>\n`.length)!;
          t.delete(0, `<p>${h.token}</p>\n`.length);
          const r = resolveAnchor(t, a);
          if (r.kind === "deleted") observe("reach", "deleted-cleanly");
          observe("out", { kind: r.kind, from: r.kind === "found" ? r.from : -1, text: "", jsonOk: true, uniqueQuoteOk });
          return;
        }
        t.insert(0, `pre ${h.token} end`);
        const a = anchorOf(t, 4, 4 + n)!;
        const other = new Y.Doc().getText("p2");
        other.insert(0, h.mode === "rename-deleted" ? "unrelated text" : `pre ${h.token} end`);
        const r = resolveAnchor(other, a);
        if (r.kind === "found" && r.from === 4) observe("reach", "rename-recovered");
        if (r.kind === "deleted") observe("reach", "deleted-cleanly");
        observe("out", {
          kind: r.kind,
          from: r.kind === "found" ? r.from : -1,
          text: r.kind === "found" ? other.toString().slice(r.from, r.to) : "",
          jsonOk: true,
          uniqueQuoteOk,
        });
      },
    },
  ],
  check: (_h, trace, exp) =>
    differs("anchor-stability-and-recovery", "out", trace.find((o) => o.checkpoint === "out")?.value, exp, "anchor resolution diverged") ??
    pass,
  calibrations: [
    {
      name: "anchor-teleport-caught",
      law: "anchor-stability-and-recovery",
      difference: "diverged",
      history: "dup-in-place-edit-never-teleports",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out" ? { checkpoint: o.checkpoint, value: { ...(o.value as object), from: 0, text: "abc" } } : o
        ),
    },
  ],
  determinism: true,
});
