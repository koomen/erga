// The note by the pencil while the editor loads (client/viewer/edit-boot.ts does what this says). The editor runs when
// its code has the room's hello (ergaShell.ready) and it is on the page (the page says erga-on). Asked for and not
// running after half a second, a quiet note says so, and nothing covers the page: the reader reads on. After a minute
// it offers a reload too. It goes the moment the editor runs, or when nobody asks for it any more. A start quicker than
// half a second shows nothing. (Until 2026-12-12 the editor covered the page after 3 s: Pete chose this.) No IO here.

/** How long an editor asked for may take before the note shows; and before it offers a reload. */
export const NOTE_MS = 500,
  STUCK_MS = 60_000;

/** Whether it's asked for, and how long it has waited: not, under half a second, the note, the note with a reload. */
export type Wait = "no" | "wait" | "note" | "stuck";

export type NoteState = { shell: boolean; page: boolean; wait: Wait };

export type NoteEvent =
  /** Editing on or off (the pencil, ⌘⇧E, the address, Back). */
  | { type: "need"; on: boolean }
  /** The editor's code has the room's hello. */
  | { type: "shell" }
  /** The editor on the page, or off it. */
  | { type: "page"; on: boolean }
  /** NOTE_MS, then STUCK_MS, since it was asked for. */
  | { type: "slow" }
  | { type: "stuck" };

/** Start the two timers; stop them; show the note; show it with its reload; take it away. */
export type NoteEffect = "time" | "untime" | "show" | "reload" | "hide";

export const initial: NoteState = { shell: false, page: false, wait: "no" };

/** The timers stop; the note goes, if it shows. */
const off = (s: NoteState): NoteEffect[] => (s.wait == "wait" ? ["untime"] : ["untime", "hide"]);

export function step(s: NoteState, e: NoteEvent): { state: NoteState; effects: NoteEffect[] } {
  const stay = { state: s, effects: [] };
  if (e.type == "need") {
    if (!e.on) return s.wait == "no" ? stay : { state: { ...s, wait: "no" }, effects: off(s) };
    return s.wait != "no" || (s.shell && s.page) ? stay : { state: { ...s, wait: "wait" }, effects: ["time"] };
  }
  if (e.type == "shell" || e.type == "page") {
    const next = e.type == "shell" ? { ...s, shell: true } : { ...s, page: e.on };
    return next.shell && next.page && s.wait != "no" ? { state: { ...next, wait: "no" }, effects: off(s) } : { state: next, effects: [] };
  }
  if (e.type == "slow") return s.wait == "wait" ? { state: { ...s, wait: "note" }, effects: ["show"] } : stay;
  return s.wait == "wait" || s.wait == "note" ? { state: { ...s, wait: "stuck" }, effects: ["reload"] } : stay;
}
