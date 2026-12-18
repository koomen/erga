// Executable pure toy models for Document Workspace, Comments, Access/Names, and Document Life.
// Zero production runtime imports (`import type` only) so every differential compares real code
// against an independent specification.

import type { Anchor, CommentAnswer, CommentCall, Thread } from "../../../document/api/comments.ts";
import type { Asker, Person, Role } from "../../../document/model/access.ts";
import type { NamedRow } from "../../../document/model/names.ts";
import type { DocName } from "../../../contracts/http/document.ts";
import type { TextEdit } from "../../../shared/text-edits.ts";

// ============================================================================
// 1. Pure helpers (zero production imports)
// ============================================================================

export function toyCleanPath(raw: string): string | null {
  const parts: string[] = [];
  for (const seg of raw.split(/[\\/]/)) {
    if (!seg || seg === ".") continue;
    if (seg === "..") return null;
    parts.push(seg);
  }
  return parts.join("/");
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function toyLooseMatch(text: string, old: string): { from: number; to: number } | null {
  const core = old.trim();
  if (!core) return null;
  const re = new RegExp(
    `${/^\s/.test(old) ? "[ \\t]*" : ""}${core.split(/\s+/).map(escapeRegExp).join("\\s+")}${/\s$/.test(old) ? "[ \\t]*\\n?" : ""}`,
    "g"
  );
  const found = [...text.matchAll(re)];
  return found.length === 1 ? { from: found[0]!.index, to: found[0]!.index + found[0]![0].length } : null;
}

/** Pure 3-way merge for disjoint single-region edits (base -> current and base -> next). */
function toyRebase(base: string, current: string, next: string): string {
  if (base === current) return next;
  if (base === next) return current;
  // Find single changed span in (base -> current) and (base -> next)
  const diffSpan = (a: string, b: string) => {
    let pre = 0;
    const minLen = Math.min(a.length, b.length);
    while (pre < minLen && a.charCodeAt(pre) === b.charCodeAt(pre)) pre++;
    let suf = 0;
    while (suf < minLen - pre && a.charCodeAt(a.length - 1 - suf) === b.charCodeAt(b.length - 1 - suf)) suf++;
    return { from: pre, to: a.length - suf, insert: b.slice(pre, b.length - suf) };
  };
  const c = diffSpan(base, current);
  // The writer made the others' change too (its text has that change whole): the change is made one time.
  const own = diffSpan(current, next);
  if (own.to < c.from || own.from > c.from + c.insert.length) return next;
  const n = diffSpan(base, next);
  if (c.to <= n.from) {
    // c before or at same insertion point as n (current comes first, matching rebase)
    return base.slice(0, c.from) + c.insert + base.slice(c.to, n.from) + n.insert + base.slice(n.to);
  }
  if (n.to <= c.from) {
    // n strictly before c
    return base.slice(0, n.from) + n.insert + base.slice(n.to, c.from) + c.insert + base.slice(c.to);
  }
  // Overlapping: prefer next over current when conflict (matches simple rebase projection when non-conflicting)
  return current;
}

/**
 * What the participant believes after its own changes to `current`: what it saw, with those changes. What others did
 * since (one span here) stays out, and so does a change of its own inside that span (a text that it has not seen).
 */
function toyBelieve(seen: string, current: string, changes: readonly { from: number; to: number; insert: string }[]): string {
  let all = [...changes];
  if (seen !== current) {
    let pre = 0;
    const min = Math.min(seen.length, current.length);
    while (pre < min && seen.charCodeAt(pre) === current.charCodeAt(pre)) pre++;
    let suf = 0;
    while (suf < min - pre && seen.charCodeAt(seen.length - 1 - suf) === current.charCodeAt(current.length - 1 - suf)) suf++;
    const unseen = { from: pre, to: current.length - suf, insert: seen.slice(pre, seen.length - suf) };
    all = [...all.filter((c) => !(c.from < unseen.to && c.to > unseen.from)), unseen];
  }
  all.sort((a, b) => a.from - b.from || a.to - b.to);
  let out = "";
  let pos = 0;
  for (const c of all) {
    out += current.slice(pos, c.from) + c.insert;
    pos = c.to;
  }
  return out + current.slice(pos);
}

function isValidBase64(s: string): boolean {
  const clean = s.replace(/\s+/g, "");
  if (clean.length % 4 === 1) return false;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) return false;
  try {
    atob(clean.length % 4 === 0 ? clean : clean + "=".repeat(4 - (clean.length % 4)));
    return true;
  } catch {
    return false;
  }
}

function canonicalBase64(s: string): string {
  const clean = s.replace(/\s+/g, "");
  const padded = clean.length % 4 === 0 ? clean : clean + "=".repeat(4 - (clean.length % 4));
  return btoa(atob(padded));
}

// ============================================================================
// 2. ToyWorkspace (models document/room/workspace.ts)
// ============================================================================

export type ToyWsOutcome =
  | { ok: true; kind: "read"; path: string; text: string }
  | { ok: true; kind: "edit"; path: string; changed: boolean; loose: number[]; text: string }
  | { ok: true; kind: "change"; path: string; changed: boolean; text: string }
  | { ok: true; kind: "write"; path: string; created: boolean; changed: boolean; text: string }
  | { ok: false; reason: string };

export class ToyWorkspace {
  readonly files = new Map<string, string>();
  readonly assets = new Set<string>();
  readonly folders = new Set<string>();
  readonly seen = new Map<string, string>();
  readonly seenWhen = new Map<string, boolean>();
  canEdit = true;
  only: string | null = null;
  lastCursor: { path: string; end: number } | null = null;

  constructor(init?: {
    files?: Record<string, string>;
    assets?: string[];
    folders?: string[];
    canEdit?: boolean;
    only?: string | null;
  }) {
    if (init?.files) for (const [k, v] of Object.entries(init.files)) this.files.set(k, v);
    if (init?.assets) for (const a of init.assets) this.assets.add(a);
    if (init?.folders) for (const f of init.folders) this.folders.add(f);
    if (init?.canEdit != null) this.canEdit = init.canEdit;
    if (init?.only !== undefined) this.only = init.only;
  }

  paths(): string[] {
    return [...this.files.keys(), ...this.assets.keys()].sort();
  }

  folderList(): string[] {
    return [...this.folders.keys()].sort();
  }

  isText(path: string): boolean {
    return this.files.has(path);
  }

  hasSeen(path: string): boolean {
    return this.seenWhen.has(path);
  }

  externalWrite(path: string, text: string): void {
    this.files.set(path, text);
  }

  private checkPath(raw: string): { ok: true; path: string } | { ok: false; reason: "outside" | "noPath" } {
    const clean = toyCleanPath(raw);
    if (clean == null) return { ok: false, reason: "outside" };
    if (!clean) return { ok: false, reason: "noPath" };
    return { ok: true, path: clean };
  }

  read(raw: string): ToyWsOutcome {
    const p = this.checkPath(raw);
    if (!p.ok) return p;
    const text = this.files.get(p.path);
    if (text == null) return { ok: false, reason: this.assets.has(p.path) ? "binary" : "missing" };
    this.seen.set(p.path, text);
    this.seenWhen.set(p.path, true);
    return { ok: true, kind: "read", path: p.path, text };
  }

  edit(raw: string, edits: readonly TextEdit[]): ToyWsOutcome {
    const p = this.checkPath(raw);
    if (!p.ok) return p;
    if (!this.canEdit) return { ok: false, reason: "readOnly" };
    const current = this.files.get(p.path);
    if (current == null) return { ok: false, reason: this.assets.has(p.path) ? "binary" : "missing" };
    if (!edits.length) return { ok: false, reason: "noEdits" };

    const spans: { from: number; to: number; insert: string }[] = [];
    const loose: number[] = [];
    for (let i = 0; i < edits.length; i++) {
      const e = edits[i]!;
      if (e.selector != null || e.cssRule != null) return { ok: false, reason: "selector" };
      if (!e.oldText) return { ok: false, reason: "emptyEdit" };
      const at = current.indexOf(e.oldText);
      const near = at < 0 && !e.replaceAll ? toyLooseMatch(current, e.oldText) : null;
      if (near) {
        spans.push({ ...near, insert: e.newText });
        loose.push(i);
        continue;
      }
      if (at < 0) {
        const seen = this.seen.get(p.path);
        if (seen != null && seen !== current && seen.includes(e.oldText)) {
          return { ok: false, reason: "changed" };
        }
        return { ok: false, reason: "notFound" };
      }
      if (e.replaceAll) {
        for (let from = at; from >= 0; from = current.indexOf(e.oldText, from + e.oldText.length)) {
          spans.push({ from, to: from + e.oldText.length, insert: e.newText });
        }
        continue;
      }
      if (current.indexOf(e.oldText, at + 1) >= 0) return { ok: false, reason: "ambiguous" };
      spans.push({ from: at, to: at + e.oldText.length, insert: e.newText });
    }
    spans.sort((a, b) => a.from - b.from);
    for (let i = 1; i < spans.length; i++) {
      if (spans[i]!.from < spans[i - 1]!.to) return { ok: false, reason: "overlap" };
    }

    let next = "";
    let pos = 0;
    for (const s of spans) {
      next += current.slice(pos, s.from) + s.insert;
      pos = s.to;
    }
    next += current.slice(pos);

    const changed = next !== current;
    if (!changed) return { ok: true, kind: "edit", path: p.path, changed: false, loose: [], text: current };

    this.files.set(p.path, next);
    this.seen.set(p.path, toyBelieve(this.seen.get(p.path) ?? current, current, spans));
    this.seenWhen.set(p.path, true);
    return { ok: true, kind: "edit", path: p.path, changed: true, loose, text: next };
  }

  change(raw: string, was: string, changes: readonly { from: number; to: number; insert: string }[]): ToyWsOutcome {
    const p = this.checkPath(raw);
    if (!p.ok) return p;
    if (!this.canEdit) return { ok: false, reason: "readOnly" };
    const current = this.files.get(p.path);
    if (current == null) return { ok: false, reason: this.assets.has(p.path) ? "binary" : "missing" };
    if (current !== was) return { ok: false, reason: "changed" };
    const sorted = [...changes].sort((a, b) => a.from - b.from);
    let next = "";
    let pos = 0;
    for (const c of sorted) {
      next += current.slice(pos, c.from) + c.insert;
      pos = c.to;
    }
    next += current.slice(pos);
    const changed = next !== current;
    if (changed) {
      this.files.set(p.path, next);
      this.seen.set(p.path, toyBelieve(this.seen.get(p.path) ?? current, current, sorted));
      this.seenWhen.set(p.path, true);
    }
    return { ok: true, kind: "change", path: p.path, changed, text: next };
  }

  write(raw: string, content: string): ToyWsOutcome {
    const p = this.checkPath(raw);
    if (!p.ok) return p;
    if (!this.canEdit) return { ok: false, reason: "readOnly" };
    if (this.assets.has(p.path)) return { ok: false, reason: "binary" };
    if (this.only != null && p.path !== this.only) return { ok: false, reason: "single" };
    const current = this.files.get(p.path);
    if (current == null) {
      this.files.set(p.path, content);
      this.seen.set(p.path, content);
      this.seenWhen.set(p.path, true);
      this.lastCursor = { path: p.path, end: content.length };
      return { ok: true, kind: "write", path: p.path, created: true, changed: true, text: content };
    }
    const base = this.seen.get(p.path);
    const merged = base != null ? toyRebase(base, current, content) : content;
    const changed = merged !== current;
    this.files.set(p.path, merged);
    // The participant believes what it wrote, not the merged text (which it has not seen).
    this.seen.set(p.path, content);
    this.seenWhen.set(p.path, true);
    return { ok: true, kind: "write", path: p.path, created: false, changed, text: merged };
  }
}

// ============================================================================
// 3. ToyComments (models document/api/comments.ts)
// ============================================================================

interface ToyThreadRow {
  id: string;
  rowid: number;
  page: string;
  anchor: Anchor | null;
  quote: string;
  hidden: boolean;
  resolved_at: number | null;
  resolved_by: string | null;
  created_at: number;
  created_by: string;
}

interface ToyCommentRow {
  id: string;
  rowid: number;
  thread_id: string;
  by: string;
  via: string | null;
  text: string;
  at: number;
  edited_at: number | null;
}

export class ToyComments {
  private threads = new Map<string, ToyThreadRow>();
  private comments = new Map<string, ToyCommentRow>();
  private threadSeq = 0;
  private commentSeq = 0;

  /** The document's pages: a thread is only made on one of them. */
  constructor(private pages: readonly string[]) {}

  setHidden(threadId: string, hidden: boolean): void {
    const t = this.threads.get(threadId);
    if (t) t.hidden = hidden;
  }

  /** Pure specification of placeQuote (without Y.Text). */
  placeQuote(call: CommentCall, pageText: string | null): CommentCall | CommentAnswer {
    if (call.op !== "add" || call.quote == null) return call;
    if (pageText == null) return { ok: false, status: 404, error: `There's no page "${call.page}" in this document.` };
    const at = call.quote ? pageText.indexOf(call.quote) : -1;
    if (at < 0) return { ok: false, status: 404, error: `The quote "${call.quote.slice(0, 80)}" isn't on the page.` };
    if (pageText.indexOf(call.quote, at + 1) >= 0) {
      return {
        ok: false,
        status: 409,
        error: `The quote "${call.quote.slice(0, 80)}" is on the page more than one time: give a longer quote.`,
      };
    }
    const { quote: _, ...rest } = call;
    return { ...rest, anchor: { start: btoa(`s:${at}`), end: btoa(`e:${at + call.quote.length}`), quote: call.quote } };
  }

  run(call: CommentCall, now: number): CommentAnswer {
    switch (call.op) {
      case "list": {
        const list = [...this.threads.values()]
          .filter((t) => (call.page == null || t.page === call.page) && (call.all || (t.resolved_at == null && !t.hidden)))
          .sort((a, b) => a.created_at - b.created_at || a.rowid - b.rowid);
        return { ok: true, threads: list.map((t) => this.materialize(t)) };
      }
      case "add": {
        if (!this.pages.includes(call.page)) return { ok: false, status: 404, error: `There's no page "${call.page}" in this document.` };
        let anchor: Anchor | null = null;
        if (call.anchor) {
          if (!isValidBase64(call.anchor.start) || !isValidBase64(call.anchor.end)) {
            return { ok: false, status: 400, error: "anchor's start and end are base64 (Y.encodeRelativePosition)." };
          }
          anchor = {
            start: canonicalBase64(call.anchor.start),
            end: canonicalBase64(call.anchor.end),
            quote: call.anchor.quote,
          };
        }
        const rowid = ++this.threadSeq;
        const id = `t${rowid}`;
        this.threads.set(id, {
          id,
          rowid,
          page: call.page,
          anchor,
          quote: call.anchor?.quote ?? "",
          hidden: false,
          resolved_at: null,
          resolved_by: null,
          created_at: now,
          created_by: call.by,
        });
        this.insertComment(id, call.by, call.via ?? null, call.text, now);
        return { ok: true, thread: this.materialize(this.threads.get(id)!) };
      }
      case "reply": {
        const t = this.threads.get(call.thread);
        if (!t) return { ok: false, status: 404, error: `There's no thread "${call.thread}".` };
        this.insertComment(t.id, call.by, call.via ?? null, call.text, now);
        return { ok: true, thread: this.materialize(t) };
      }
      case "resolve":
      case "reopen": {
        const t = this.threads.get(call.thread);
        if (!t) return { ok: false, status: 404, error: `There's no thread "${call.thread}".` };
        if (call.own && t.created_by !== call.by) return { ok: false, status: 403, error: `You can ${call.op} only your own threads.` };
        if (call.op === "resolve") {
          if (t.resolved_at == null) {
            t.resolved_at = now;
            t.resolved_by = call.by;
          }
        } else {
          t.resolved_at = null;
          t.resolved_by = null;
        }
        return { ok: true, thread: this.materialize(t) };
      }
      case "edit":
      case "delete": {
        const c = this.comments.get(call.comment);
        if (!c) return { ok: false, status: 404, error: `There's no comment "${call.comment}".` };
        if (c.by !== call.by) return { ok: false, status: 403, error: `You can ${call.op} only your own comments.` };
        if (call.op === "edit") {
          c.text = call.text;
          c.edited_at = now;
        } else {
          this.comments.delete(c.id);
          const left = [...this.comments.values()].filter((x) => x.thread_id === c.thread_id).length;
          if (left === 0) this.threads.delete(c.thread_id);
        }
        const t = this.threads.get(c.thread_id);
        return { ok: true, thread: t ? this.materialize(t) : null };
      }
      case "seen":
        throw new Error("Workspace histories do not mark replies seen.");
      // (Pictures are out of this model: no history here adds one.)
      case "image":
        return { ok: true, image: null };
    }
  }

  private insertComment(threadId: string, by: string, via: string | null, text: string, now: number): void {
    const rowid = ++this.commentSeq;
    const id = `c${rowid}`;
    this.comments.set(id, { id, rowid, thread_id: threadId, by, via, text, at: now, edited_at: null });
  }

  private materialize(t: ToyThreadRow): Thread {
    const iso = (n: number) => new Date(n).toISOString();
    const cs = [...this.comments.values()].filter((c) => c.thread_id === t.id).sort((a, b) => a.at - b.at || a.rowid - b.rowid);
    return {
      id: t.id,
      page: t.page,
      quote: t.quote,
      anchor: t.anchor ? { ...t.anchor } : null,
      state: t.resolved_at != null ? "resolved" : t.hidden ? "hidden" : "open",
      created_at: iso(t.created_at),
      created_by: t.created_by,
      ...(t.resolved_at != null ? { resolved_at: iso(t.resolved_at), resolved_by: t.resolved_by ?? "" } : {}),
      comments: cs.map((c) => ({
        id: c.id,
        by: c.by,
        ...(c.via ? { via: c.via } : {}),
        text: c.text,
        at: iso(c.at),
        ...(c.edited_at != null ? { edited_at: iso(c.edited_at) } : {}),
      })),
    };
  }
}

// ============================================================================
// 4. ToyAccess & ToyNames (models document/model/access.ts & names.ts)
// ============================================================================

export function toyAskerFrom(raw: string | null): Asker | null {
  if (raw == null) return null;
  try {
    const v = JSON.parse(raw);
    if (v && typeof v === "object" && !Array.isArray(v) && typeof (v as Record<string, unknown>).login === "string") {
      return v as Asker;
    }
  } catch {
    /* ignore */
  }
  return null;
}

export function toyPersonOf(raw: string | null): Person {
  if (raw != null) {
    try {
      const p = JSON.parse(raw) as Record<string, unknown> | null;
      if (p && typeof p === "object" && typeof p.id === "string" && typeof p.name === "string") {
        return { id: p.id, name: p.name, ...(typeof p.avatar === "string" ? { avatar: p.avatar } : {}) };
      }
    } catch {
      /* ignore */
    }
  }
  return { id: "anon", name: "Someone" };
}

export function toyViaOf(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  try {
    const v = JSON.parse(raw);
    if (typeof v === "string" && v.length > 0) return v;
  } catch {
    /* ignore */
  }
  return null;
}

export function toyAccessOf(role: Role | null): "edit" | "view" | null {
  if (role === "owner" || role === "editor") return "edit";
  if (role === "commenter" || role === "viewer") return "view";
  return null;
}

export const TOY_HOME_OWNER = "-home";
export const TOY_HOME_ADDRESS = "/_home";

export function toyAddressOf(d: { owner: string; slug: string }): string {
  return d.owner === TOY_HOME_OWNER ? TOY_HOME_ADDRESS : `/${d.owner}/${d.slug}`;
}

export function toyNameOf(d: NamedRow): DocName {
  return {
    id: d.id,
    owner: d.owner,
    title: d.title,
    slug: d.slug,
    address: toyAddressOf(d),
    titleSet: d.titleSet,
    slugSet: d.slugSet,
  };
}

// ============================================================================
// 5. ToyLater & ToyDocumentLife (models document/life/later.ts & document.ts)
// ============================================================================

export function toyLater(
  extensions: readonly number[],
  cancelAt: "none" | "before-first" | "during-ext"
): { fired: boolean; polls: number } {
  if (cancelAt === "before-first") return { fired: false, polls: 0 };
  let polls = 0;
  for (const w of extensions) {
    polls++;
    if (w <= 0) return { fired: true, polls };
    if (cancelAt === "during-ext") return { fired: false, polls };
  }
  return { fired: true, polls: polls + 1 };
}

export interface ToyDocState {
  exists: boolean;
  owner: string | null;
  index: string | null;
  diskPath: string | null;
  scratch: boolean;
  modified: boolean;
  alarmSet: boolean;
  open: boolean;
  keptCalls: number;
  removedCalls: number;
  sitesForgotten: number;
  tabsClosed: number;
}

export function initialToyDoc(): ToyDocState {
  return {
    exists: false,
    owner: null,
    index: null,
    diskPath: null,
    scratch: false,
    modified: false,
    alarmSet: false,
    open: false,
    keptCalls: 0,
    removedCalls: 0,
    sitesForgotten: 0,
    tabsClosed: 0,
  };
}

export function toyDocExpiry(s: ToyDocState): "scratch" | "unedited" | "kept" | "none" {
  if (!s.exists) return "none";
  if (s.diskPath != null) return "kept";
  if (s.scratch) return "scratch";
  return s.modified ? "kept" : "unedited";
}
