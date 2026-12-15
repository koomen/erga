// Pure executable toy models for Erga System 4 stateful subsystems:
//   1. client/shell/editor-state.ts
//   2. document/model/pages.ts
//   3. document/model/merge.ts
//   4. page-runtime/room/comments-state.ts
//   5. page-runtime/room/replica-state.ts
//   6. page-runtime/room/history.ts
// ZERO production runtime imports (`import type` only) and ZERO IO.

import type { EditorEvent, EditorState, Effects, Word } from "../../../client/shell/editor-state.ts";
import type { TreeEntry } from "../../../document/model/pages.ts";
import type {
  Box as CommentBox,
  CommentEvent,
  Effect as CommentEffect,
  State as CommentState,
  Thread as CommentThread,
} from "../../../page-runtime/room/comments-state.ts";
import type { Replica, ReplicaDo, ReplicaEvent } from "../../../page-runtime/room/replica-state.ts";

// --- 1. Editor state machine (client/shell/editor-state.ts) ---

const editorRuns = (s: EditorState) => s.editing && !s.full;

export const toyEditorInitial = (editing: boolean, full: boolean): EditorState => ({
  editing,
  full,
  told: { mode: "view" },
});

export function toyEditorStep(state: EditorState, event: EditorEvent): { state: EditorState; effects: Effects } {
  const s = event.type === "editing" ? { ...state, editing: event.on } : event.type === "full" ? { ...state, full: event.on } : state;
  const w: Word = { mode: editorRuns(s) ? "edit" : "standby" };
  if (w.mode !== s.told.mode) return { state: { ...s, told: w }, effects: { say: w } };
  return { state: s, effects: {} };
}

// --- 2. Document pages & tree (document/model/pages.ts) ---

const PAGE_EXT = /\.html$/i;
const RESERVED_TOP = new Set(["api", "doc"]);
const IGNORED = (seg: string) => seg.startsWith(".") || seg === "node_modules";

export const toyIsPage = (path: string) => PAGE_EXT.test(path);
export const toyCleanPath = (raw: string): string | null => {
  const parts = raw.split(/[\\/]/).filter((s) => s && s !== ".");
  return parts.includes("..") ? null : parts.join("/");
};
export const toyCleanTreePath = (raw: unknown): string | null => {
  const cleaned = typeof raw === "string" ? toyCleanPath(raw) : null;
  const parts = cleaned ? cleaned.split("/") : [];
  const bad = (s: string) => IGNORED(s) || s.length > 120 || /[\x00-\x1f\x7f<>:"|?*#%]/.test(s) || /^ |[ .]$/.test(s);
  return cleaned && parts.length <= 20 && !parts.some(bad) ? cleaned : null;
};
export const toyCheckNewName = (path: string, type: "page" | "folder" | "file"): boolean => {
  const [top = "", ...rest] = path.split("/");
  if (rest.length) return !RESERVED_TOP.has(top.toLowerCase());
  const stem = type === "page" ? top.replace(PAGE_EXT, "") : top;
  return (type === "file" && top.includes(".")) || !RESERVED_TOP.has(stem.toLowerCase());
};
export const toyPageAddress = (file: string): string => {
  if (!file.endsWith(".html")) return file;
  const stem = file.slice(0, -5);
  return stem === "index" ? "" : stem.endsWith("/index") ? stem.slice(0, -6) : stem;
};
function decodeAddr(address: string): string | null {
  try {
    const parts = decodeURIComponent(address).split(/[\\/]/).filter(Boolean);
    return parts.some((p) => p === ".." || p === "." || IGNORED(p)) ? null : parts.join("/");
  } catch {
    return null;
  }
}
export function toyPageCandidates(address: string, index = "index.html"): string[] {
  const rest = decodeAddr(address);
  if (rest === null) return [];
  if (!rest) return index === "index.html" ? ["index.html"] : [index, "index.html"];
  const out = toyIsPage(rest) ? [`${rest}.html`, `${rest}/index.html`, rest] : [`${rest}.html`, `${rest}/index.html`];
  if (rest.endsWith("/index.html")) out.push(`${rest.slice(0, -"/index.html".length)}.html`);
  else if (rest.endsWith("/index")) out.push(`${rest.slice(0, -"/index".length)}.html`);
  else if ((rest === "index" || rest === "index.html") && index !== "index.html") out.push(index);
  return out;
}
export function toyResolvePage(has: (p: string) => boolean, address: string, index = "index.html") {
  const rest = decodeAddr(address);
  if (rest === null) return null;
  const byRule = (r: string) => (!r ? [index, "index.html"] : [`${r}.html`, `${r}/index.html`]).find(has) ?? null;
  let file = byRule(rest) ?? (toyIsPage(rest) && has(rest) ? rest : null);
  if (!file && (rest === "index" || rest.endsWith("/index"))) {
    const cand = `${rest.slice(0, -5)}index.html`;
    file = has(cand) ? cand : null;
  }
  if (!file) return null;
  const own = toyPageAddress(file);
  return { file, canonical: byRule(own) === file ? own : rest };
}

export function toyTreeEntries(files: Iterable<string>, folders: Iterable<string> = []): TreeEntry[] {
  const dirs = new Set<string>();
  const addParents = (p: string) =>
    p
      .split("/")
      .slice(0, -1)
      .forEach((_, i, a) => dirs.add(a.slice(0, i + 1).join("/")));
  const out: TreeEntry[] = [...files].map((path) => (addParents(path), { path, type: toyIsPage(path) ? "page" : "file" }));
  for (const d of folders) dirs.add(d), addParents(d);
  for (const d of dirs) out.push({ path: d, type: "folder" });
  return out.sort((a, b) => {
    const [pa, pb] = [a.path.split("/"), b.path.split("/")];
    for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
      if (pa[i] === pb[i]) continue;
      const fa = i < pa.length - 1 || a.type === "folder";
      const fb = i < pb.length - 1 || b.type === "folder";
      if (fa !== fb) return fa ? -1 : 1;
      return pa[i]!.localeCompare(pb[i]!, "en", { numeric: true, sensitivity: "base" }) || (pa[i]! < pb[i]! ? -1 : 1);
    }
    return pa.length - pb.length;
  });
}

// --- 3. HTML-aware diff & 3-way merge (document/model/changes.ts, merge.ts) ---

export type ToyHunk = { readonly from: number; readonly to: number; readonly insert: string };

export function toyChangesBetween(a: string, b: string): readonly ToyHunk[] {
  if (a === b) return [];
  let [s, e] = [0, 0];
  for (const max = Math.min(a.length, b.length); s < max && a.charCodeAt(s) === b.charCodeAt(s); s++);
  for (const max = Math.min(a.length, b.length) - s; e < max && a.charCodeAt(a.length - 1 - e) === b.charCodeAt(b.length - 1 - e); e++);
  return [{ from: s, to: a.length - e, insert: b.slice(s, b.length - e) }];
}
export const toyApply = (doc: string, hunks: readonly ToyHunk[]): string =>
  hunks.reduce((a, h) => ({ out: a.out + doc.slice(a.pos, h.from) + h.insert, pos: h.to }), { out: "", pos: 0 }).out +
  doc.slice(hunks.at(-1)?.to ?? 0);
function mergeSpan(base: string, cur: string, inc: string, dedup = false): string {
  if (cur === base) return inc;
  if (inc === base || (dedup && cur === inc)) return cur;
  const re = /^<([a-z][a-z0-9]*)([^<>]*)>([\s\S]*)<\/\1>$/i;
  const [mb, mc, mi] = [re.exec(base), re.exec(cur), re.exec(inc)];
  if (mb && mc && mi) {
    const tag = mc[1] === mb[1] ? mi[1]! : mc[1]!;
    return `<${tag}${mc[2] === mb[2] ? mi[2]! : mc[2]!}>${mergeSpan(mb[3]!, mc[3]!, mi[3]!, dedup)}</${tag}>`;
  }
  const [[hc], [hi]] = [toyChangesBetween(base, cur), toyChangesBetween(base, inc)];
  if (dedup && hc!.from === hi!.from && hc!.to === hi!.to && hc!.insert && hi!.insert) {
    if (hc!.insert.startsWith(hi!.insert)) return cur;
    if (hi!.insert.startsWith(hc!.insert)) return inc;
    return base.slice(0, hc!.from) + hc!.insert + hi!.insert + base.slice(hc!.to);
  }
  if (hc!.to <= hi!.from) return base.slice(0, hc!.from) + hc!.insert + base.slice(hc!.to, hi!.from) + hi!.insert + base.slice(hi!.to);
  if (hi!.to <= hc!.from) return base.slice(0, hi!.from) + hi!.insert + base.slice(hi!.to, hc!.from) + hc!.insert + base.slice(hc!.to);
  return cur;
}
function mergeDoc(base: string, cur: string, inc: string, dedup: boolean): string {
  if (cur === base) return inc;
  if (inc === base || (dedup && cur === inc)) return cur;
  const [b, c, i] = [base.split("\n"), cur.split("\n"), inc.split("\n")];
  let [pre, suf] = [0, 0];
  const minLen = Math.min(b.length, c.length, i.length);
  while (pre < minLen && b[pre] === c[pre] && b[pre] === i[pre]) pre++;
  while (suf < minLen - pre && b.at(-1 - suf) === c.at(-1 - suf) && b.at(-1 - suf) === i.at(-1 - suf)) suf++;
  const [bM, cM, iM] = [b.slice(pre, b.length - suf), c.slice(pre, c.length - suf), i.slice(pre, i.length - suf)];
  const eq = (x: string[], y: string[]) => x.length === y.length && x.every((v, k) => v === y[k]);
  let mid = [...cM.filter((l) => !bM.includes(l) || iM.includes(l)), ...iM.filter((l) => !bM.includes(l) && !cM.includes(l))];
  if (eq(cM, bM)) mid = iM;
  else if (eq(iM, bM) || (dedup && eq(cM, iM))) mid = cM;
  else if (bM.length && !cM.length) mid = iM.filter((l) => !bM.includes(l));
  else if (bM.length && !iM.length) mid = cM.filter((l) => !bM.includes(l));
  else if (bM.length === cM.length && bM.length === iM.length) mid = bM.map((l, k) => mergeSpan(l, cM[k]!, iM[k]!, dedup));
  return [...b.slice(0, pre), ...mid, ...b.slice(b.length - suf)].join("\n");
}
export const toyRebase = (base: string, cur: string, inc: string): string => mergeDoc(base, cur, inc, false);
export const toyRebaseOnce = (base: string, cur: string, inc: string): string => mergeDoc(base, cur, inc, true);

// --- 4. Page comments state machine (page-runtime/room/comments-state.ts) ---

export const toyCommentsInitial = (shown = true): CommentState => ({
  threads: [],
  shown,
  active: null,
  draft: null,
  editing: null,
  sending: {},
  after: null,
  errors: {},
  words: false,
  asking: null,
  resolved: null,
  resolveSeq: 0,
  asked: {},
});

const toyEditKey = (c: string) => `e:${c}`;
const omitKey = <T>(r: Record<string, T>, k: string) => {
  const { [k]: _, ...rest } = r;
  return rest;
};
const upsertThread = (list: CommentThread[], t: CommentThread) =>
  list.some((x) => x.id === t.id) ? list.map((x) => (x.id === t.id ? t : x)) : [...list, t];

export function toyCommentsBoxOf(s: CommentState): CommentBox | null {
  if (s.editing) return { card: toyEditKey(s.editing.comment), act: "edit", comment: s.editing.comment };
  if (s.draft)
    return {
      card: "",
      act: "add",
      anchor: s.draft.anchor,
      ...(s.draft.about ? { about: s.draft.about } : {}),
      ...(s.draft.tag ? { tag: true as const } : {}),
    };
  if (s.active) return { card: s.active, act: "reply", thread: s.active };
  return null;
}

export function toyCommentsAgentOf(s: CommentState, t: CommentThread): { reason?: string } | null {
  const a = s.asked[t.id];
  if (!a) return null;
  const idx = t.comments.findIndex((c) => c.id === a.after);
  if (idx >= 0 && t.comments.slice(idx + 1).some((c) => c.via)) return null;
  return a.reason == null ? {} : { reason: a.reason };
}

function toyPressed(s: CommentState, after: NonNullable<CommentState["after"]>, thread: string, comment: string | undefined) {
  if (after.act === "open")
    return toyCommentsStep(
      s,
      after.id !== null && after.edit !== null
        ? { type: "edit", thread: after.id, comment: after.edit }
        : { type: "activate", id: after.id }
    );
  if (after.act === "resolve") return toyCommentsStep(s, { type: "resolve", id: thread });
  return comment === undefined ? { state: s, effects: [] } : toyCommentsStep(s, { type: "edit", thread, comment });
}

type ToyStep = { state: CommentState; effects: CommentEffect[] };
type ToyMove = Exclude<CommentEvent, { type: "words" | "keep" | "discard" }>;
const toyOut = (state: CommentState, effects: CommentEffect[] = []): ToyStep => ({ state, effects });

/** Whether a press closes the open box, or gives its place to another card's: its words that are not sent would go. */
function toyLoses(s: CommentState, e: ToyMove): e is NonNullable<CommentState["asking"]> {
  const onItsWay = s.draft !== null && "" in s.sending;
  switch (e.type) {
    case "cancel":
      return s.editing !== null || (s.draft !== null ? !onItsWay : s.active !== null);
    case "compose": {
      if (onItsWay) return false;
      const same =
        s.draft !== null &&
        JSON.stringify(s.draft.anchor) === JSON.stringify(e.anchor) &&
        (s.draft.tag === undefined) === (e.tag === undefined);
      return s.editing !== null || !same;
    }
    case "edit": {
      const exists = s.threads.find((t) => t.id === e.thread)?.comments.some((c) => c.id === e.comment);
      if (e.comment === "" || !exists || onItsWay || toyEditKey(e.comment) in s.sending) return false;
      return s.editing?.comment !== e.comment;
    }
    case "activate":
      if (onItsWay) return false;
      if (s.editing) return s.editing.thread !== e.id;
      if (s.draft) return e.id !== null || s.draft.tag !== undefined;
      return s.active !== e.id;
    default:
      return false;
  }
}

export function toyCommentsStep(was: CommentState, e: CommentEvent): ToyStep {
  let r: ToyStep;
  if (e.type === "words")
    r = toyOut(toyCommentsBoxOf(was) === null || was.words === e.on ? was : { ...was, words: e.on, asking: e.on ? was.asking : null });
  else if (e.type === "keep") r = toyOut(was.asking ? { ...was, asking: null } : was);
  else if (e.type === "discard") r = was.asking ? toyMove({ ...was, words: false, asking: null }, was.asking) : toyOut(was);
  else if (was.words && toyLoses(was, e))
    // The press waits for the person's answer. Esc again keeps the words; a click elsewhere leaves the box open.
    r = toyOut(
      e.type === "cancel" && was.asking ? { ...was, asking: null } : e.type === "activate" && e.id === null ? was : { ...was, asking: e }
    );
  else r = toyMove(was, e);
  // Another box has no words yet; a new comment's box that is its thread's now is the same one.
  const a = toyCommentsBoxOf(was),
    b = toyCommentsBoxOf(r.state);
  const its = a?.card === "" && b?.act === "reply" && !was.threads.some((t) => t.id === b.thread);
  if (its || JSON.stringify(a) === JSON.stringify(b)) return r;
  return r.state.words || r.state.asking ? toyOut({ ...r.state, words: false, asking: null }, r.effects) : r;
}

function toyMove(was: CommentState, e: ToyMove): ToyStep {
  const out = toyOut;
  // The newest press wins over one that waits.
  const press = e.type === "compose" || e.type === "cancel" || e.type === "edit" || e.type === "activate" || e.type === "resolve";
  const s = press && was.after !== null ? { ...was, after: null } : was;
  switch (e.type) {
    case "listed": {
      const threads = e.threads.filter((t) => t.id !== s.resolved?.thread.id);
      const has = (id?: string | null) => !!id && threads.some((t) => t.id === id);
      // A sent comment that its thread has now, and had not before, is no longer on its way.
      const arrived = (t: CommentThread, text: string) => {
        const before = new Set((s.threads.find((x) => x.id === t.id)?.comments ?? []).map((c) => c.id));
        return t.comments.find((c) => !c.via && c.text === text && !before.has(c.id));
      };
      const known = new Set(s.threads.map((t) => t.id));
      const draftText = s.draft ? s.sending[""] : undefined;
      const added = draftText === undefined ? undefined : threads.find((t) => !known.has(t.id) && arrived(t, draftText));
      const sending: Record<string, string> = {};
      for (const [card, text] of Object.entries(s.sending)) {
        const shown = card === "" ? !!added : threads.some((t) => t.id === card && arrived(t, text));
        if (!shown) sending[card] = text;
      }
      const next: CommentState = {
        ...s,
        threads,
        sending,
        draft: added ? null : s.draft,
        active: added ? added.id : has(s.active) ? s.active : null,
        editing: has(s.editing?.thread) ? s.editing : null,
      };
      const asked: CommentState["asked"] = {};
      for (const [id, entry] of Object.entries(s.asked)) {
        const t = threads.find((x) => x.id === id);
        if (!t || !toyCommentsAgentOf(next, t)) continue;
        const { ending, ...rest } = entry;
        asked[id] = ending && rest.reason == null ? { ...rest, reason: ending } : rest;
      }
      // What was pressed on a sent comment that is no longer on its way: on it, as its thread has it.
      const after = s.after && !(s.after.card in sending) ? s.after : null;
      const its = !after ? undefined : after.card === "" ? added : threads.find((t) => t.id === after.card);
      if (!after || !its) return out({ ...next, asked });
      return toyPressed({ ...next, asked, after: null }, after, its.id, arrived(its, s.sending[after.card]!)?.id);
    }
    case "show":
      return out({ ...s, shown: e.on, active: e.on ? s.active : null });
    case "compose":
      if (s.draft && "" in s.sending) return out(s);
      return out({
        ...s,
        draft: { anchor: e.anchor, ...(e.about ? { about: e.about } : {}), ...(e.tag ? { tag: e.tag } : {}) },
        errors: omitKey(s.errors, ""),
        active: null,
        editing: null,
      });
    case "cancel": {
      if (s.editing) return out({ ...s, editing: null, errors: omitKey(s.errors, toyEditKey(s.editing.comment)) });
      // A new comment on its way keeps its card until it has come.
      if (s.draft)
        return "" in s.sending
          ? out({ ...s, after: { card: "", act: "open", id: null, edit: null } })
          : out({ ...s, draft: null, errors: omitKey(s.errors, "") }, [{ do: "focus" }]);
      if (s.active) return out({ ...s, active: null }, [{ do: "focus" }]);
      return out(s);
    }
    case "sent": {
      const text = e.text.trim();
      if (!text || e.card in s.sending) return out(s);
      if (e.card.startsWith("e:") && (!s.editing || toyEditKey(s.editing.comment) !== e.card)) return out(s);
      if (!e.card && !s.draft) return out(s);
      // An edit sent closes its box; a new comment sent gives the page the focus, after the typed tag that started it
      // went out of the text, or (one on a selection) after the caret went to the end of its text.
      const untag: CommentEffect[] = e.card === "" && s.draft?.tag ? [{ do: "untag", tag: s.draft.tag }] : [];
      // (A comment on a thing with no text has no anchor: no caret to move.)
      const caret: CommentEffect[] =
        e.card === "" && s.draft?.anchor && !("tag" in s.draft) ? [{ do: "caret", after: s.draft.anchor }] : [];
      return out(
        {
          ...s,
          editing: e.card.startsWith("e:") ? null : s.editing,
          sending: { ...s.sending, [e.card]: text },
          errors: omitKey(s.errors, e.card),
          // (The box is empty again.)
          words: false,
          asking: null,
        },
        e.card === "" ? [...untag, ...caret, { do: "focus" }] : []
      );
    }
    case "edit": {
      // On a comment on its way (a card's, or an edit's): at its answer.
      const waits = e.comment === "" ? e.thread : toyEditKey(e.comment);
      const exists = s.threads.find((t) => t.id === e.thread)?.comments.some((c) => c.id === e.comment);
      if (e.comment === "") return out(waits in s.sending ? { ...s, after: { card: waits, act: "edit" } } : s);
      if (!exists) return out(s);
      // While a new comment is on its way: when it has come.
      if (s.draft && "" in s.sending) return out({ ...s, after: { card: "", act: "open", id: e.thread, edit: e.comment } });
      if (waits in s.sending) return out({ ...s, after: { card: waits, act: "edit" } });
      return out({ ...s, active: e.thread, draft: null, editing: { thread: e.thread, comment: e.comment } });
    }
    case "activate":
      if (s.draft && "" in s.sending) return out({ ...s, after: { card: "", act: "open", id: e.id, edit: null } });
      // A click elsewhere closes the new comment that a typed tag started; any other stays open.
      return out({
        ...s,
        active: e.id,
        draft: e.id || (s.draft !== null && s.draft.tag) ? null : s.draft,
        editing: s.editing?.thread === e.id ? s.editing : null,
      });
    case "resolve": {
      if (e.id === "") return out("" in s.sending ? { ...s, after: { card: "", act: "resolve" } } : s);
      const t = s.threads.find((x) => x.id === e.id);
      if (!t) return out(s);
      const n = s.resolveSeq + 1;
      return out(
        {
          ...s,
          threads: s.threads.filter((x) => x.id !== e.id),
          active: s.active === e.id ? null : s.active,
          editing: s.editing?.thread === e.id ? null : s.editing,
          resolved: { thread: t, n },
          resolveSeq: n,
        },
        [{ do: "call", action: "resolve", thread: t }, { do: "timer", n }, { do: "focus" }]
      );
    }
    case "undo":
      if (!s.resolved) return out(s);
      return out({ ...s, threads: upsertThread(s.threads, s.resolved.thread), resolved: null }, [
        { do: "call", action: "reopen", thread: s.resolved.thread },
      ]);
    case "expired":
      return out(s.resolved?.n === e.n ? { ...s, resolved: null } : s);
    case "answered": {
      if (e.action === "resolve" || !e.thread) return out(s);
      const written = e.thread.comments.at(-1);
      const last = e.agent ? written : undefined;
      const asked = last
        ? {
            ...s.asked,
            [e.thread.id]: { after: last.id, ...("reason" in e.agent! ? { reason: `It didn't start: ${e.agent.reason}.` } : {}) },
          }
        : s.asked;
      const tid = e.thread.id;
      const listed =
        (e.action === "add" || e.action === "reply") &&
        written !== undefined &&
        s.threads.some((t) => t.id === tid && t.comments.some((c) => c.id === written.id));
      if (listed) return out({ ...s, asked });
      const threads = upsertThread(s.threads, e.thread);
      let card: string | undefined;
      let next: CommentState = { ...s, threads };
      if (e.action === "add") {
        card = "";
        next = { ...next, asked, draft: null, active: e.thread.id };
      } else if (e.action === "reply") {
        card = e.card ?? e.thread.id;
        next = { ...next, asked };
      } else if (e.action === "edit") card = e.card;
      if (card == null) return out(next);
      const open = next.editing && toyEditKey(next.editing.comment) === card;
      next = { ...next, editing: open ? null : next.editing, sending: omitKey(next.sending, card) };
      if (s.after?.card !== card) return out(next);
      // What was pressed on the comment while it was on its way.
      return toyPressed({ ...next, after: null }, s.after, tid, e.action === "edit" ? card.slice(2) : written?.id);
    }
    case "ended": {
      const waiting = Object.entries(s.asked).filter(([, a]) => a.reason == null);
      if (!waiting.length) return out(s);
      const asked = { ...s.asked, ...Object.fromEntries(waiting.map(([id, a]) => [id, { ...a, ending: e.why }])) };
      return out({ ...s, asked }, [{ do: "refresh" }]);
    }
    case "failed": {
      const explain: CommentEffect = { do: "explain", message: e.message };
      if ((e.action === "add" || e.action === "reply" || e.action === "edit") && e.card != null) {
        // A refused edit's box opens again, when the person writes nowhere else.
        const comment = e.action === "edit" ? e.card.slice(2) : "";
        const thread = s.threads.find((t) => comment && t.comments.some((c) => c.id === comment))?.id;
        const busy = s.draft !== null || s.editing !== null || s.words || (s.active !== null && s.active !== thread);
        const reopen = thread !== undefined && !busy;
        return out(
          {
            ...s,
            ...(reopen ? { active: thread, editing: { thread, comment } } : {}),
            sending: omitKey(s.sending, e.card),
            after: s.after?.card === e.card ? null : s.after,
            errors: { ...s.errors, [e.card]: e.message },
          },
          e.action === "edit" && !reopen ? [explain] : []
        );
      }
      if (e.action === "resolve" && e.thread)
        return out(
          { ...s, threads: upsertThread(s.threads, e.thread), resolved: s.resolved?.thread.id === e.thread.id ? null : s.resolved },
          [explain]
        );
      if (e.action === "reopen" && e.thread) return out({ ...s, threads: s.threads.filter((t) => t.id !== e.thread!.id) }, [explain]);
      return out(s, [explain]);
    }
  }
}

// --- 5. Replica startup state machine (page-runtime/room/replica-state.ts) ---

export const TOY_STARTING: Replica = { at: "starting", synced: false, failed: false };
export const toyHoldsState = (r: Replica) => r.at === "room" || r.at === "kept" || (r.at === "starting" && r.synced);

export function toyReplicaStep(r: Replica, e: ReplicaEvent): { state: Replica; effects: ReplicaDo[] } {
  const stay = { state: r, effects: [] as ReplicaDo[] };
  if (e.type === "started") {
    if (r.at !== "starting") return stay;
    const m: ReplicaDo[] = e.kept ? ["merge"] : [];
    if (e.got) return { state: { at: "room" }, effects: [...m, "greet", ...(r.synced ? [] : (["ready"] as const)), "ask"] };
    if (r.synced) return { state: { at: "room" }, effects: [...m, "ask"] };
    if (r.failed && e.kept && e.connecting) return { state: { at: "kept" }, effects: ["openKept", "ready"] };
    return { state: { at: "empty", kept: e.kept, failed: r.failed }, effects: e.kept && e.fresh ? ["ask", "wait"] : ["ask"] };
  }
  if (e.type === "slow") return r.at === "empty" && r.kept ? { state: { at: "kept" }, effects: ["openKept", "ready"] } : stay;
  if (e.type === "failed") {
    if (r.at === "starting") return r.synced ? stay : { state: { ...r, failed: true }, effects: [] };
    if (r.at !== "empty") return stay;
    return r.kept ? { state: { at: "kept" }, effects: ["openKept", "ready"] } : { state: { ...r, failed: true }, effects: [] };
  }
  if (r.at === "starting") return r.synced ? stay : { state: { ...r, synced: true }, effects: ["ready"] };
  if (r.at === "empty") return { state: { at: "room" }, effects: [...(r.kept ? (["merge"] as const) : []), "ready"] };
  return r.at === "kept" ? { state: { at: "room" }, effects: [] } : stay;
}

// --- 6. Lean undo/redo history model (page-runtime/room/history.ts) ---

export interface ToyHistEntry {
  readonly beforeDoc: string;
  readonly afterDoc: string;
  readonly beforeSel: number;
  readonly afterSel: number;
  readonly lastRange: readonly [number, number];
}

export interface ToyHistState {
  readonly doc: string;
  readonly sel: number;
  readonly done: readonly ToyHistEntry[];
  readonly undone: readonly ToyHistEntry[];
  readonly prevTime: number;
  readonly prevGroup: string | null;
  readonly delay: number;
}

const toyEventGroup = (ev?: string): string | null => {
  if (!ev) return "";
  if (/^input\.type($|\.)/.test(ev)) return "input.type";
  if (/^delete($|\.)/.test(ev)) return ev;
  return null;
};

export const toyHistInitial = (doc: string, sel: number, delay = 500): ToyHistState => ({
  doc,
  sel,
  done: [],
  undone: [],
  prevTime: 0,
  prevGroup: null,
  delay,
});

export function toyHistEdit(
  s: ToyHistState,
  from: number,
  to: number,
  insert: string,
  time: number,
  userEvent?: string,
  isolate?: "before" | "after" | "full"
): ToyHistState {
  const nextDoc = s.doc.slice(0, from) + insert + s.doc.slice(to);
  const nextSel = from + insert.length;
  if (from === to && !insert) return s;
  const group = toyEventGroup(userEvent);
  const basePrevTime = isolate === "before" || isolate === "full" ? 0 : s.prevTime;
  const last = s.done.at(-1);
  const adjacent = !!last && to >= last.lastRange[0] && from <= last.lastRange[1];
  const join = !!last && basePrevTime > 0 && group !== null && group === s.prevGroup && time - basePrevTime < s.delay && adjacent;
  const newRange: [number, number] = [from, from + insert.length];
  let done: ToyHistEntry[];
  if (join) {
    if (last!.beforeDoc === nextDoc) {
      return { ...s, doc: nextDoc, sel: nextSel, done: s.done.slice(0, -1), undone: [], prevTime: 0, prevGroup: null };
    }
    done = [
      ...s.done.slice(0, -1),
      { beforeDoc: last!.beforeDoc, afterDoc: nextDoc, beforeSel: last!.beforeSel, afterSel: nextSel, lastRange: newRange },
    ];
  } else {
    done = [...s.done, { beforeDoc: s.doc, afterDoc: nextDoc, beforeSel: s.sel, afterSel: nextSel, lastRange: newRange }];
  }
  const keepTime = isolate === "after" || isolate === "full" ? 0 : time;
  return { ...s, doc: nextDoc, sel: nextSel, done, undone: [], prevTime: keepTime, prevGroup: keepTime ? group : null };
}

export const toyHistSelect = (s: ToyHistState, sel: number): ToyHistState => ({ ...s, sel, prevTime: 0, prevGroup: null });

export function toyHistUndo(s: ToyHistState): { ok: boolean; state: ToyHistState } {
  if (!s.done.length) return { ok: false, state: s };
  const top = s.done.at(-1)!;
  return {
    ok: true,
    state: {
      ...s,
      doc: top.beforeDoc,
      sel: top.beforeSel,
      done: s.done.slice(0, -1),
      undone: [...s.undone, top],
      prevTime: 0,
      prevGroup: null,
    },
  };
}

export function toyHistRedo(s: ToyHistState): { ok: boolean; state: ToyHistState } {
  if (!s.undone.length) return { ok: false, state: s };
  const top = s.undone.at(-1)!;
  return {
    ok: true,
    state: {
      ...s,
      doc: top.afterDoc,
      sel: top.afterSel,
      done: [...s.done, top],
      undone: s.undone.slice(0, -1),
      prevTime: 0,
      prevGroup: null,
    },
  };
}
