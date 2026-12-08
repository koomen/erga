// The editor in the page, as the shell decides it: one state, and `step`, the one function that says what the page is
// told (edit or standby, or view). The page's editor runs only while editing, out of full screen (there the page's own
// keys work: a deck's arrows). Otherwise it stands by: in the room over the shell's relayed MessagePort, off the page,
// so the pencil finds it there immediately (contracts/page/mode.ts). No IO here: client/shell/editor.ts does what
// `step` returns.
//
// Trap: the frame has its own history. Back after a link in the frame loads the frame's old address again, with its
// `?erga-edit` if the editor was on then, and that page asks for the editor by itself. Only this state decides
// "editing"; the frame's address never does.

/** What the page is told: view, edit, or standby. */
export type Word = { mode: "view" | "edit" | "standby" };

export interface EditorState {
  /** The editor's controls are up (the pencil; the eye ends it). */
  editing: boolean;
  /** The page is full screen. */
  full: boolean;
  /** What the page was told last. */
  told: Word;
}

export type EditorEvent = { type: "editing"; on: boolean } | { type: "full"; on: boolean } | { type: "sync" };

export interface Effects {
  /** Tell the page this. */
  say?: Word;
}

export const initial = (editing: boolean, full: boolean): EditorState => ({
  editing,
  full,
  told: { mode: "view" },
});

/** The page's editor should run. */
export const runs = (s: EditorState) => s.editing && !s.full;

export function step(s: EditorState, e: EditorEvent): { state: EditorState; effects: Effects } {
  if (e.type == "editing") s = { ...s, editing: e.on };
  else if (e.type == "full") s = { ...s, full: e.on };
  const w: Word = { mode: runs(s) ? "edit" : "standby" };
  if (w.mode != s.told.mode) return { state: { ...s, told: w }, effects: { say: w } };
  return { state: s, effects: {} };
}
