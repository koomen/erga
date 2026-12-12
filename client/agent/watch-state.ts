// One pending check per paragraph or posted comment. The change itself identifies its timer and reply:
// even retyping identical words creates a fresh change. A verdict consumes it before any IO runs.
export interface Change {
  key: string;
  page: string;
  kind: "edit" | "comment";
  before: string;
  removed: string;
  added: string;
  after: string;
}
type Job = { at: "typing" | "checking" | "unfinished"; change: Change };
export type WatchState = { at: "off" } | { at: "on"; jobs: ReadonlyMap<string, Job> };
export const initial: WatchState = { at: "off" };
export type WatchEvent =
  | { type: "on" }
  | { type: "off" }
  | { type: "undo" }
  | { type: "change" | "pause" | "expire"; change: Change }
  | { type: "answer"; change: Change; verdict: "done" | "more" | "ignore" | "failed" };
type Effect = { type: "wait" | "keep" | "check" | "send" | "failed"; change: Change };

// Join insertions and corrections inside our pending text only. Never turn the surrounding document into a request.
// The editor renders a space at the caret as NBSP until the next letter.
const plain = (s: string) => s.replaceAll("\u00a0", " ");
// Only the text of this block participates in the diff. A save can change the preceding item.
function join(old: Change, c: Change): Change | undefined {
  if (old.kind != "edit" || c.kind != "edit" || c.page != old.page) return;
  const start = c.before.indexOf("\n") + 1;
  const prefix = old.before.slice(old.before.indexOf("\n") + 1);
  const left = c.before.slice(start);
  const offset = left.length - prefix.length;
  const end = offset + c.removed.length;
  if (offset < 0 || end > old.added.length || plain(left + c.removed + c.after) !== plain(prefix + old.added + old.after)) return;
  return {
    ...old,
    key: c.key,
    before: c.before.slice(0, start) + prefix,
    added: old.added.slice(0, offset) + c.added + old.added.slice(end),
  };
}

// A pause after a connector can fool the judge. Posted comments and one-word answers are already settled.
const trailsOff = (text: string) => /\S\s+(?:for|when|while|and|or|because|if|with|the|of|to)\s*$/i.test(text);

export function step(s: WatchState, e: WatchEvent): { state: WatchState; effects: Effect[] } {
  const effects: Effect[] = [];
  if (e.type == "off") return { state: initial, effects };
  if (e.type == "on") return { state: s.at == "on" ? s : { at: "on", jobs: new Map() }, effects };
  if (s.at == "off") return { state: s, effects };
  if (e.type == "undo") return { state: { at: "on", jobs: new Map([...s.jobs].filter(([, j]) => j.change.kind == "comment")) }, effects };
  const { key } = e.change;
  const jobs = new Map(s.jobs);
  const job = jobs.get(key);
  if (e.type == "change") {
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
      jobs.set(key, { at: posted ? "checking" : "typing", change });
      effects.push({ type: posted ? "check" : "wait", change });
    }
  } else if (job?.change === e.change) {
    const { change } = e;
    if (e.type == "expire" && job.at == "unfinished") jobs.delete(key);
    else if (e.type == "pause" && job.at == "typing") {
      jobs.set(key, { at: "checking", change });
      effects.push({ type: "check", change });
    } else if (e.type == "answer" && job.at == "checking") {
      jobs.delete(key);
      // An ignored fragment gets no turn and no retry. Keep it briefly in case the person continues typing.
      const keep =
        e.verdict == "more" ||
        (e.verdict == "ignore" && !/[.!?]\s*$/.test(change.added)) ||
        (e.verdict == "done" && trailsOff(change.added));
      if (change.kind == "edit" && keep) {
        jobs.set(key, { at: "unfinished", change });
        effects.push({ type: "keep", change });
      } else if (e.verdict == "done") effects.push({ type: "send", change });
      if (e.verdict == "failed") effects.push({ type: "failed", change });
    }
  }
  return { state: { at: "on", jobs }, effects };
}
