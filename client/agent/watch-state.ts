// Each paragraph has one pending pause or held fragment. An old timer never sends a newer edit.
// A posted comment is already settled. Only the main agent decides whether to answer.
import { asksAgent } from "../../shared/agent-tag";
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
type Job = { ticket: Change; at: "typing" | "unfinished"; change: Change };
export type WatchState = { at: "off" } | { at: "on"; jobs: ReadonlyMap<string, Job> };
export const initial: WatchState = { at: "off" };
export type WatchEvent =
  | { type: "on" }
  | { type: "off" }
  | { type: "undo" }
  | { type: "moved"; page: string; moves: Move[] }
  | { type: "change" | "pause" | "expire"; change: Change };
type Effect = { type: "wait" | "keep" | "send"; change: Change };

// Join insertions and corrections inside our pending text only. Never turn the surrounding document into a request.
// The editor renders a space at the caret as NBSP until the next letter.
const plain = (s: string) => s.replaceAll("\u00a0", " ");
// Only this block participates in the diff. A save can change either neighbor.
function suffix(after: string) {
  const end = after.lastIndexOf("\n");
  return end < 0 ? after : after.slice(0, end);
}
function join(old: Change, c: Change): Change | undefined {
  if (c.page != old.page) return;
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

// Hold obvious unfinished phrases without using a model. Existing text can complete a sentence.
// A space after “that” can lead into another clause. Keep “please do that” as a complete answer.
const trailsOff = (text: string) =>
  /\S\s+(?:for|when|while|and|or|because|if|with|the|of|to)\s*$/i.test(text) ||
  (/\S\s+that\s+$/i.test(text) && !/\bdo that\s+$/i.test(text));

export function step(s: WatchState, e: WatchEvent): { state: WatchState; effects: Effect[] } {
  const effects: Effect[] = [];
  if (e.type == "off") return { state: initial, effects };
  if (e.type == "on") return { state: s.at == "on" ? s : { at: "on", jobs: new Map() }, effects };
  if (s.at == "off") return { state: s, effects };
  if (e.type == "undo") return { state: { at: "on", jobs: new Map() }, effects };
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
    if (e.change.kind == "comment") {
      if (e.change.added.trim() && e.change.added.length <= 2000) effects.push({ type: "send", change: e.change });
      return { state: s, effects };
    }
    const { key } = e.change;
    const job = jobs.get(key);
    let change = job && join(job.change, e.change);
    // A save above the block can renumber it. Only resume an unambiguous match for the same page and text.
    if (!change) {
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
      jobs.set(key, { ticket: change, at: "typing", change });
      effects.push({ type: "wait", change });
    }
  } else {
    // Saves can move the paragraph while a timer holds the original change.
    const job = [...jobs.values()].find((j) => j.ticket === e.change);
    if (!job) return { state: s, effects };
    const { change } = job;
    const { key, added, before, after, removed } = change;
    // Each ticket has one timer. A pause consumes it and can only schedule an expiry.
    jobs.delete(key);
    if (e.type == "pause") {
      // Removing one of three identical letters is a spelling repair. A number can be an answer.
      const typo = /^\p{L}$/u.test(added) && removed === added + added && (before.endsWith(added) || after.startsWith(added));
      if (trailsOff(added) && !suffix(after).trim()) {
        jobs.set(key, { ticket: change, at: "unfinished", change });
        effects.push({ type: "keep", change });
      }
      // (Words with a tag never go from here: the tag starts a comment of its own, page-runtime/room/agent-tag.ts.)
      else if (added.trim() && !typo && !asksAgent(added)) effects.push({ type: "send", change });
    }
  }
  return { state: { at: "on", jobs }, effects };
}
