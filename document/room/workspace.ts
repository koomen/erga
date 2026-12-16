// A participant's workspace: what the document's operations (operations.ts)
// do to its text for one participant: read a file, and change it by exact
// edits. It works on the room's own text, with no copy: each change goes
// through the room's door (`room.as`) as that participant, and reaches every
// tab like a user's typing. It keeps the texts that the participant last
// read, which a write merges from.
//
// Edits aim by exact match against the *current* text at the moment they
// apply. If the text the participant read has since changed under it
// (someone typed there), the match fails cleanly and it reads again; that's
// what makes a stale picture of the file safe. Each operation is minimal
// deletes and inserts, landing at once in one transaction (one undo step),
// so concurrent edits anywhere else in the file survive. Others see it as
// typing: their editor plays it so, with the participant's caret (which goes
// to where its edit ends: `cursor`).
//
// Each operation is an Effect that fails with a WorkspaceError: its reason
// says what went wrong, its message says it to the model.

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Y from "yjs";
import { ChangeSet, Text } from "@codemirror/state";
import { changesBetween } from "../model/changes";
import { describeUnapplied, rebaseWithDrops, withShared, type DroppedChange } from "../model/merge";
import { applyChanges, assetAt, filePaths, folders, idAt, isTextFile, putText, textAt, type DocSet } from "../model/content";
import { movesIn } from "../model/moves";
import { cleanPath } from "../model/pages";
import { editorsOnly, forReaders } from "../model/editors-only";
import { aligned, type Change } from "./minimal";
import { diffLists } from "../../shared/diff";
import { aimEdits, type TextEdit } from "../../shared/text-edits";
import { EDITS } from "../../contracts/tools/types";
import { broke } from "./faults";
import { filesNote, nearestLine, nearestNote } from "./nearest";
import type { Participant, Room } from "./room";

export { EDITS };

/** Where an edit landed: the first changed position, for the agent's cursor. */
export interface EditResult {
  path: string;
  at: number;
  summary: string;
  unapplied?: DroppedChange[];
}

/** Puts the participant's caret (head null) or selection in a file, as positions that move with others' typing. */
export type Cursor = (path: string, anchor: Y.RelativePosition, head: Y.RelativePosition | null) => void;

/** How alike two lines are: the letters that they begin and end with alike. */
function like(x: string, y: string): number {
  let p = 0;
  while (p < x.length && x[p] == y[p]) p++;
  let q = 0;
  while (q < x.length - p && q < y.length - p && x.at(-1 - q) == y.at(-1 - q)) q++;
  return p + q;
}

export class WorkspaceError extends Schema.TaggedError<WorkspaceError>()("WorkspaceError", {
  reason: Schema.Literals([
    "outside",
    "noPath",
    "binary",
    "missing",
    "noEdits",
    "emptyEdit",
    "notFound",
    "changed",
    "ambiguous",
    "overlap",
    "selector",
    "readOnly",
    "locked",
    "single",
    "storage",
  ]),
  message: Schema.String,
}) {}

/** A change's summary, and under it what the change broke in the page's HTML (./faults.ts), if anything. */
const withFaults = (summary: string, path: string, before: string, t: Y.Text) =>
  [summary, broke(path, before, t.toString())].filter(Boolean).join("\n");

const fail = (reason: WorkspaceError["reason"], message: string) => Effect.fail(new WorkspaceError({ reason, message }));

/** A path the model gives (document/model/pages.ts cleanPath: a leading ./ or / is fine), refused if it leaves the folder or names nothing. */
export function modelPath(path: string): Effect.Effect<string, WorkspaceError> {
  const clean = cleanPath(path);
  if (clean == null) return fail("outside", `${path} is outside the document's folder`);
  if (!clean) return fail("noPath", "give a file path");
  return Effect.succeed(clean);
}

/** `text` with changes that are all in its positions and apart from each other. */
const applied = (text: string, changes: Change[]) =>
  ChangeSet.of(changes, text.length)
    .apply(Text.of(text.split("\n")))
    .toString();

export class Workspace {
  /**
   * Each file as the participant last saw it (read or wrote): the base `write` merges from. By the file's id
   * (document/model/content.ts), so what it saw of a file stays the file's when someone renames or moves it.
   */
  private seenText = new Map<string, string>();
  private seenWhen = new Map<string, number>();
  private readonly seen = {
    get: (path: string) => this.seenText.get(idAt(this.doc, path) ?? ""),
    set: (path: string, text: string) => {
      const id = idAt(this.doc, path);
      if (id != null) this.seenText.set(id, text);
    },
  };

  constructor(
    private room: Room,
    /** Whose workspace it is: each change is theirs, with their right to edit checked as it is made (room.as). */
    private p: Participant,
    /** A document that's a single file: the one path it holds (no other files can be made). */
    private only: string | null = null,
    /** Shows where each edit ends, as the participant's caret. */
    private cursor: Cursor = () => {}
  ) {}

  private get doc(): DocSet {
    return this.room.doc;
  }

  /** A file for editors only, to a participant who may not edit: no such file (document/model/editors-only.ts). */
  private hides(path: string): boolean {
    return editorsOnly(path) && !this.p.canEdit();
  }

  /** The file's text, loaded if the room does not hold it (lazy.ts). */
  private load(path: string): Effect.Effect<void, WorkspaceError> {
    return Effect.mapError(
      this.room.texts.needPaths([path]),
      (e) => new WorkspaceError({ reason: "storage", message: `couldn't read ${path}: ${e.message}` })
    );
  }

  private text(path: string): Effect.Effect<Y.Text, WorkspaceError> {
    return Effect.flatMap(this.load(path), () => this.held(path));
  }

  private held(path: string): Effect.Effect<Y.Text, WorkspaceError> {
    const t = this.hides(path) ? undefined : textAt(this.doc, path);
    if (t) return Effect.succeed(t);
    if (!this.hides(path) && assetAt(this.doc, path) != null)
      return fail(
        "binary",
        `${path} is a file kept whole (not text), so it can't be edited: read shows it, and write's content_base64 replaces it.`
      );
    return fail("missing", `${path} doesn't exist.${filesNote(this.paths())}`);
  }

  isText(path: string): boolean {
    return !this.hides(path) && isTextFile(this.doc, path);
  }

  /** When the participant last saw the file (read or wrote it), as a timestamp; null if it hasn't. */
  seenAt(path: string): number | null {
    return this.seenWhen.get(idAt(this.doc, path) ?? "") ?? null;
  }

  /** What the participant now believes the file says, and since when. */
  private see(path: string, text: string) {
    this.seen.set(path, text);
    const id = idAt(this.doc, path);
    if (id != null) this.seenWhen.set(id, Date.now());
  }

  /** Every path, text and binary, sorted. */
  paths(): string[] {
    return this.p.canEdit() ? filePaths(this.doc) : forReaders(filePaths(this.doc));
  }

  /** The folders made as such (empty ones too), sorted; folders holding files are in `paths` too. */
  folders(): string[] {
    const all = [...folders(this.doc).keys()].sort();
    return this.p.canEdit() ? all : forReaders(all);
  }

  read(path: string): Effect.Effect<string, WorkspaceError> {
    const self = this;
    return Effect.gen(function* () {
      const text = yield* self.peek(path);
      self.see(yield* modelPath(path), text);
      return text;
    });
  }

  /**
   * The participant was shown some lines of the file as it is now (`sees`: a line's number, from 1), each whole, and
   * no other line: a search's matches, a part of a read, the nearest line of an edit that failed. What it believes of
   * those lines is what they say now. (Of a file that it never saw it believes nothing yet: a part's read begins
   * with `read`.)
   */
  shown(path: string, sees: (line: number) => boolean) {
    if (this.doc.isUnloaded(idAt(this.doc, path) ?? "")) return;
    const t = textAt(this.doc, path),
      seen = this.seen.get(path);
    if (!t || seen == null || seen == t.toString()) return;
    const parts = diffLists(seen.split("\n"), t.toString().split("\n")) ?? [];
    const out: string[] = [];
    let at = 1;
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (!p.added && !p.removed) {
        out.push(...p.value);
        at += p.value.length;
        continue;
      }
      // A change: the lines that the participant believes are there (`gone`), and the lines that are there now.
      const gone = p.removed ? p.value : [];
      const came = p.added ? p.value : parts[i + 1]?.added ? parts[++i].value : [];
      const saw = came.map((_l, j) => sees(at + j));
      // Line for line: each shown line is as it is now. New lines only: the shown ones are there. Else the fewer
      // lines pair with the one run of the others most like them, where there is one (others changed a line and put
      // one in or took one out beside it): a shown line of a pair is as it is now, a shown new line is there, and a
      // line taken out is gone only if it was shown all of the change. With no such run, the lines do not pair: it has
      // seen the change only if it was shown all of it.
      const n = Math.min(gone.length, came.length);
      const scores = Array.from({ length: Math.abs(gone.length - came.length) + 1 }, (_x, o) =>
        Array.from({ length: n }, (_y, j) => like(gone[gone.length > n ? o + j : j], came[came.length > n ? o + j : j])).reduce(
          (x, y) => x + y,
          0
        )
      );
      const k = scores.indexOf(Math.max(...scores));
      const all = came.length > 0 && saw.every(Boolean);
      if (n && scores.lastIndexOf(scores[k]) != k) out.push(...(all ? came : gone));
      else if (gone.length <= came.length) out.push(...came.flatMap((l, j) => (saw[j] ? [l] : j >= k && j < k + n ? [gone[j - k]] : [])));
      else out.push(...gone.flatMap((l, g) => (g >= k && g < k + n ? [saw[g - k] ? came[g - k] : l] : all ? [] : [l])));
      at += came.length;
    }
    this.seen.set(path, out.join("\n"));
  }

  /** A file's text for an operation's own use (a search, a page's API): the participant is not shown it, so it has not seen it. */
  peek(path: string): Effect.Effect<string, WorkspaceError> {
    const self = this;
    return Effect.gen(function* () {
      return (yield* self.text(yield* modelPath(path))).toString();
    });
  }

  edit(path: string, edits: readonly TextEdit[]): Effect.Effect<EditResult, WorkspaceError> {
    const self = this;
    return Effect.gen(function* () {
      path = yield* modelPath(path);
      yield* self.mayEdit();
      const t = yield* self.text(path);
      const current = t.toString();
      const aimed = aimEdits(current, edits, path);
      if ("reason" in aimed) {
        if (aimed.reason != "notFound") return yield* fail(aimed.reason, aimed.message);
        // In the text the agent last saw, but not in the text now: the file changed under it (a restore, someone typing).
        const seen = self.seen.get(path),
          e = edits[aimed.index];
        if (seen != null && seen != current && seen.includes(e.oldText!))
          return yield* fail(
            "changed",
            `${aimed.label} isn't in the current text of ${path}: the file changed since the text your edit was based on (what you last read or wrote of it). Read ${path} again and retry.`
          );
        // (The error shows the nearest line: whole, it is a line that the participant has seen.)
        const near = nearestLine(current, e.oldText ?? "");
        if (near && near.text == current.split("\n")[near.line - 1]) self.shown(path, (n) => n == near.line);
        return yield* fail(
          "notFound",
          `${aimed.label} isn't in the current text of ${path}${seen == current ? ", which is the same as when you last read it" : ""}.${
            nearestNote(current, e.oldText ?? "") || (seen == current ? " Check oldText against it." : " Read the file again and retry.")
          }`
        );
      }
      const spans = aimed.spans;
      // Each as the smallest change that leaves tags whole: trim what old and new share at both ends.
      const minimal = aligned(current, spans);
      if (!minimal.length) return { path, at: spans[0].from, summary: `No change: the new text is the same as the old.` };
      const at = self.apply(path, t, minimal);
      self.believe(path, current, minimal);
      const done = { path, at, summary: `Edited ${path} (${minimal.length} change${minimal.length > 1 ? "s" : ""}).` };
      // An oldText found only with other white space: the agent learns the file's own.
      const which = aimed.loose.map((i) => (edits.length > 1 ? `edits[${i}]` : "oldText")).join(", ");
      const summary = which ? `${done.summary} (${which}: found with other white space than given.)` : done.summary;
      return { ...done, summary: withFaults(summary, path, current, t) };
    });
  }

  /**
   * Applies changes in one transaction (all in the current text's positions), and puts the participant's caret where
   * the last one ends; returns that place.
   */
  private apply(path: string, t: Y.Text, changes: Change[], asGiven = false): number {
    // As the diff of the texts, by lines and words: the text that the changes keep keeps its characters, and what is
    // anchored to them (a comment, a caret) stays on them. (A change as given may take out a paragraph and put it in again.)
    // `asGiven`: the changes themselves (a page's edit that moves lines: change).
    const text = t.toString(),
      given = ChangeSet.of(changes, text.length);
    this.room.as(
      this.p,
      () => void applyChanges(t, asGiven ? given : changesBetween(text, given.apply(Text.of(text.split("\n"))).toString()))
    );
    const last = changes[changes.length - 1];
    const shift = changes.slice(0, -1).reduce((n, c) => n + c.insert.length - (c.to - c.from), 0);
    const end = last.from + shift + last.insert.length;
    this.cursor(path, Y.createRelativePositionFromTypeIndex(t, end, -1), null);
    return end;
  }

  /**
   * Changes to a page's text, made by one of the page's edits (its own API, or templates/shared/text/api/edits.ts), against the
   * text as it is now (`was`: the text they were made from; if it changed since, nothing is changed). Returns where
   * they end.
   */
  change(path: string, was: string, changes: Change[]): Effect.Effect<EditResult, WorkspaceError> {
    const self = this;
    return Effect.gen(function* () {
      path = yield* modelPath(path);
      yield* self.mayEdit();
      const t = yield* self.text(path);
      const current = t.toString();
      if (current != was) return yield* fail("changed", `${path} changed while the edit was made (someone typed there): call it again.`);
      const sorted = [...changes].sort((a, b) => a.from - b.from);
      // An edit that takes lines out at one place and puts them in at another is made as the page gave it, as a tab
      // makes it: the doc then says the move, and what another person types in the element at that moment goes with
      // it (model/moves.ts). Its smallest form and the diff would write the element beside it as the one that moved,
      // word by word, and that typing would be in the wrong element. (Lines that one change takes out and puts in
      // again where they were have not moved: the diff keeps their characters, and what is anchored to them.) The
      // edit's other changes go with it in their smallest form, so a block that it changes elsewhere keeps the
      // characters of its other words; not one right beside the lines that go or come, which is one change with them.
      const given = ChangeSet.of(sorted, current.length),
        whole: Change[] = [];
      given.iterChanges((from, to, _fromB, _toB, ins) => void whole.push({ from, to, insert: ins.toString() }));
      const moves = movesIn(current, given).filter((m) => m.to <= whole[m.change].from || m.from >= whole[m.change].to);
      /** A move's own changes: the one that puts its lines in, and each that takes some of them out. */
      const moved = (c: Change) => moves.some((m) => whole[m.change] == c || (c.from < m.to && c.to > m.from));
      const others = whole.filter((c) => !moved(c));
      const minimal = moves.length
        ? [...whole.filter(moved), ...aligned(current, others)].sort((a, b) => a.from - b.from)
        : aligned(current, sorted);
      if (!minimal.length) return { path, at: 0, summary: `No change to ${path}.` };
      const at = self.apply(path, t, minimal, moves.length > 0);
      self.believe(path, current, minimal);
      return {
        path,
        at,
        summary: withFaults(`Edited ${path} (${minimal.length} change${minimal.length > 1 ? "s" : ""}).`, path, current, t),
      };
    });
  }
  /**
   * What the participant believes the file says after its own changes to the `current` text: what it saw, with those
   * changes. What others did since stays out (it has not seen that, so its next write must not take it out); so does a
   * change of its own to a text that it has not seen (an edit of every match).
   */
  private believe(path: string, current: string, changes: Change[]) {
    const seen = this.seen.get(path) ?? current;
    const unseen: Change[] = [];
    if (seen != current)
      changesBetween(current, seen).iterChanges((from, to, _fb, _tb, text) => unseen.push({ from, to, insert: text.toString() }));
    const mine = changes.filter((c) => !unseen.some((u) => c.from < u.to && c.to > u.from));
    this.see(path, applied(current, [...mine, ...unseen]));
  }

  write(path: string, content: string): Effect.Effect<EditResult, WorkspaceError> {
    const self = this;
    return Effect.gen(function* () {
      path = yield* modelPath(path);
      yield* self.mayEdit();
      if (assetAt(self.doc, path) != null)
        return yield* fail(
          "binary",
          `${path} is a file kept whole (not text): replace it with write's content_base64, or rm it first to make it a text file.`
        );
      if (self.only != null && path != self.only)
        return yield* fail("single", `This document is the single file ${self.only}: you can't make other files in it.`);
      return yield* self.merge(path, content);
    });
  }

  /** Creates the file, or merges the participant's version of it into the current text, at once. */
  private merge(path: string, content: string): Effect.Effect<EditResult, WorkspaceError> {
    const self = this;
    return Effect.gen(function* () {
      yield* self.load(path);
      let t = textAt(self.doc, path);
      if (!t) {
        self.room.as(self.p, () => {
          t = new Y.Text();
          t.insert(0, content);
          putText(self.doc, path, t);
        });
        self.see(path, content);
        self.cursor(path, Y.createRelativePositionFromTypeIndex(t!, content.length, -1), null);
        return { path, at: content.length, summary: withFaults(`Created ${path}.`, path, "", t!) };
      }
      // Never a wholesale replace. The participant's change is what it did to the
      // version it last saw, rebased over what others have done since (the
      // same merge the room uses for edits on disk), so their edits survive.
      // A change that it and others both made (it learned of theirs from a search's answer, not a read) is made
      // one time.
      const base = self.seen.get(path);
      const current = t.toString();
      const { changes, dropped } =
        base != null
          ? rebaseWithDrops(withShared(base, current, content, true), current, content, true)
          : { changes: changesBetween(current, content), dropped: [] as DroppedChange[] };
      let at = 0;
      changes.iterChanges((_fa, _ta, _fb, toB) => {
        at = toB;
      });
      if (!changes.empty) {
        self.room.as(self.p, () => void applyChanges(t!, changes));
        self.cursor(path, Y.createRelativePositionFromTypeIndex(t, at, -1), null);
      }
      // What the participant believes now is what it wrote, not the merged text: it has not seen what others did, so
      // its next write must not take that out.
      self.see(path, content);
      const note = dropped.length ? describeUnapplied(dropped.map((d) => ({ path, ...d }))) : "";
      const summary = dropped.length
        ? changes.empty
          ? note
          : withFaults(`Partially wrote ${path}. ${note}`, path, current, t)
        : changes.empty
          ? `No change to ${path}.`
          : withFaults(`Wrote ${path}.`, path, current, t);
      return { path, at, summary, ...(dropped.length ? { unapplied: dropped } : {}) };
    });
  }

  /** The room's door would refuse the change (room.refusal): said first, in the caller's words. */
  private mayEdit(): Effect.Effect<void, WorkspaceError> {
    const no = this.room.refusal(this.p);
    if (!no) return Effect.void;
    return fail("readOnly", "Your user can only view this document, so you can't change it.");
  }
}
