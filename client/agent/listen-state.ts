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
export type ListenState = { at: "off" } | { at: "on"; jobs: ReadonlyMap<string, Job> };
export const initial: ListenState = { at: "off" };
export type ListenEvent =
  | { type: "on" }
  | { type: "off" }
  | { type: "undo" }
  | { type: "change" | "pause"; change: Change }
  | { type: "answer"; change: Change; verdict: "done" | "more" | "ignore" | "failed" };
type Effect = { type: "wait" | "check" | "send" | "failed"; change: Change };

// Join insertions and corrections inside our pending text only. Never turn the surrounding document into a request.
// The editor renders a space at the caret as NBSP until the next letter.
const plain = (s: string) => s.replaceAll("\u00a0", " ");
function join(old: Change | undefined, c: Change): Change {
  if (!old || old.kind != "edit" || c.page != old.page) return c;
  const offset = c.before.length - old.before.length;
  const end = offset + c.removed.length;
  if (offset < 0 || end > old.added.length || plain(c.before + c.removed + c.after) !== plain(old.before + old.added + old.after)) return c;
  return { ...old, added: old.added.slice(0, offset) + c.added + old.added.slice(end) };
}

export function step(s: ListenState, e: ListenEvent): { state: ListenState; effects: Effect[] } {
  const effects: Effect[] = [];
  if (e.type == "off") return { state: initial, effects };
  if (e.type == "on") return { state: s.at == "on" ? s : { at: "on", jobs: new Map() }, effects };
  if (s.at == "off") return { state: s, effects };
  if (e.type == "undo") return { state: { at: "on", jobs: new Map([...s.jobs].filter(([, j]) => j.change.kind == "comment")) }, effects };
  const { key } = e.change;
  const jobs = new Map(s.jobs);
  const job = jobs.get(key);
  if (e.type == "change") {
    const change = join(job?.change, e.change);
    jobs.delete(key);
    if (change.added.length && change.added.length <= 2000) {
      const posted = change.kind == "comment";
      jobs.set(key, { at: posted ? "checking" : "typing", change });
      effects.push({ type: posted ? "check" : "wait", change });
    }
  } else if (job?.change === e.change) {
    const { change } = e;
    if (e.type == "pause" && job.at == "typing") {
      jobs.set(key, { at: "checking", change });
      effects.push({ type: "check", change });
    } else if (e.type == "answer" && job.at == "checking") {
      jobs.delete(key);
      if (e.verdict == "more" && change.kind == "edit") jobs.set(key, { at: "unfinished", change });
      if (e.verdict == "done") effects.push({ type: "send", change });
      if (e.verdict == "failed") effects.push({ type: "failed", change });
    }
  }
  return { state: { at: "on", jobs }, effects };
}
