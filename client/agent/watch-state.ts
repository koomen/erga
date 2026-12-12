// One pending check per paragraph or posted comment. The change itself identifies its timer and reply:
// even retyping identical words creates a fresh change. A verdict consumes it before any IO runs.
import type { WatchPosition } from "../../contracts/page/reader";

export interface Change {
  key: string;
  page: string;
  kind: "edit" | "comment";
  before: string;
  removed: string;
  added: string;
  after: string;
}
type Move = { from: number; offset: number; to: WatchPosition | null };
type Job = { ticket: Change; at: "typing" | "checking" | "unfinished"; change: Change };
export type WatchState = { at: "off" } | { at: "on"; jobs: ReadonlyMap<string, Job> };
export const initial: WatchState = { at: "off" };
export type WatchEvent =
  | { type: "on" }
  | { type: "off" }
  | { type: "undo" }
  | { type: "moved"; page: string; moves: Move[] }
  | { type: "change" | "pause" | "expire"; change: Change }
  | { type: "answer"; change: Change; verdict: "done" | "ambiguous" | "more" | "ignore" | "failed" };
type Effect = { type: "wait" | "keep" | "check" | "send" | "optional" | "failed"; change: Change };

// Join insertions and corrections inside our pending text only. Never turn the surrounding document into a request.
// The editor renders a space at the caret as NBSP until the next letter.
const plain = (s: string) => s.replaceAll("\u00a0", " ");
// Only this block participates in the diff. A save can change either neighbor.
function suffix(after: string) {
  const end = after.lastIndexOf("\n");
  return end < 0 ? after : after.slice(0, end);
}
function join(old: Change, c: Change): Change | undefined {
  if (old.kind != "edit" || c.kind != "edit" || c.page != old.page) return;
  const start = c.before.indexOf("\n") + 1;
  const prefix = old.before.slice(old.before.indexOf("\n") + 1);
  const left = c.before.slice(start);
  const right = suffix(c.after);
  const tail = suffix(old.after);
  const offset = left.length - prefix.length;
  const end = offset + c.removed.length;
  if (offset < 0 || end > old.added.length || plain(left + c.removed + right) !== plain(prefix + old.added + tail)) return;
  return {
    ...old,
    key: c.key,
    before: c.before.slice(0, start) + prefix,
    after: tail + c.after.slice(right.length),
    added: old.added.slice(0, offset) + c.added + old.added.slice(end),
  };
}

// Follow the caret recorded for this edit, never adding words from a remote change.
// If the exact addition no longer straddles that position, withdraw the pending request.
function relocate(c: Change, { offset, to }: Move): Change | undefined {
  if (!to) return;
  const split = offset - c.before.slice(c.before.indexOf("\n") + 1).length;
  if (split < 0 || split > c.added.length) return;
  const { before, after, line } = to;
  if (!plain(before).endsWith(plain(c.added.slice(0, split))) || !plain(after).startsWith(plain(c.added.slice(split)))) return;
  return {
    ...c,
    key: "paragraph " + (line + 1),
    before: before.slice(0, before.length - split),
    after: after.slice(c.added.length - split),
  };
}

// A pause after a connector can fool the judge. Posted comments and one-word answers are already settled.
// A space after “that” can lead into another clause. Keep “please do that” as a complete answer.
const trailsOff = (text: string) =>
  /\S\s+(?:for|when|while|and|or|because|if|with|the|of|to)\s*$/i.test(text) ||
  (/\S\s+that\s+$/i.test(text) && !/\bdo that\s+$/i.test(text));

export function step(s: WatchState, e: WatchEvent): { state: WatchState; effects: Effect[] } {
  const effects: Effect[] = [];
  if (e.type == "off") return { state: initial, effects };
  if (e.type == "on") return { state: s.at == "on" ? s : { at: "on", jobs: new Map() }, effects };
  if (s.at == "off") return { state: s, effects };
  if (e.type == "undo") return { state: { at: "on", jobs: new Map([...s.jobs].filter(([, j]) => j.change.kind == "comment")) }, effects };
  const jobs = new Map(s.jobs);
  if (e.type == "moved") {
    // Read all old positions before assigning new ones. An inserted paragraph can shift several jobs at once.
    const moved: Job[] = [];
    for (const move of e.moves) {
      const key = "paragraph " + (move.from + 1);
      const job = s.jobs.get(key);
      if (!job || job.change.page !== e.page) continue;
      jobs.delete(key);
      const change = relocate(job.change, move);
      if (change) moved.push({ ...job, change });
    }
    for (const job of moved) jobs.set(job.change.key, job);
  } else if (e.type == "change") {
    const { key } = e.change;
    const job = jobs.get(key);
    let change = job && join(job.change, e.change);
    // A save above the block can renumber it. Only resume an unambiguous match for the same page and text.
    if (!change && e.change.kind == "edit") {
      let found: Change | undefined;
      for (const { change: old } of jobs.values()) {
        if (old.key == key || !join(old, e.change)) continue;
        if (found) {
          found = undefined;
          break;
        }
        found = old;
      }
      if (found) {
        change = join(found, e.change);
        jobs.delete(found.key);
      }
    }
    change ??= e.change;
    jobs.delete(key);
    if (change.added.length && change.added.length <= 2000) {
      const posted = change.kind == "comment";
      jobs.set(key, { ticket: change, at: posted ? "checking" : "typing", change });
      effects.push({ type: posted ? "check" : "wait", change });
    }
  } else {
    // A save moves the context, but the outstanding timer or checker still holds its original ticket.
    const job = [...jobs.values()].find((j) => j.ticket === e.change);
    if (!job) return { state: s, effects };
    const { change } = job;
    const { key } = change;
    if (e.type == "expire" && job.at == "unfinished") jobs.delete(key);
    else if (e.type == "pause" && job.at == "typing") {
      jobs.set(key, { ticket: change, at: "checking", change });
      effects.push({ type: "check", change });
    } else if (e.type == "answer" && job.at == "checking") {
      jobs.delete(key);
      // An ignored fragment gets no turn and no retry. Keep it briefly in case the person continues typing.
      const keep =
        e.verdict == "more" ||
        (e.verdict == "ignore" && !/[.!?]\s*$/.test(change.added)) ||
        ((e.verdict == "done" || e.verdict == "ambiguous") && trailsOff(change.added) && !suffix(change.after).trim());
      if (change.kind == "edit" && keep) {
        jobs.set(key, { ticket: change, at: "unfinished", change });
        effects.push({ type: "keep", change });
      } else if (e.verdict == "done") effects.push({ type: "send", change });
      else if (e.verdict == "ambiguous") effects.push({ type: "optional", change });
      if (e.verdict == "failed") effects.push({ type: "failed", change });
    }
  }
  return { state: { at: "on", jobs }, effects };
}
