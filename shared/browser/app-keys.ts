// The viewer's own shortcuts, as a key pressed in the page must be known there: the page's first script
// (page-runtime/reader/reader.ts) passes them on to the viewer while editing, and the editor in the page leaves them be.

/** A Mac, an iPhone or an iPad: its shortcuts take ⌘, the others' Ctrl. */
export const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

/** The parts of a keydown the shortcuts look at. */
export interface Keys {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

/** Whether the platform's follow-link modifier is held (⌘ on Mac, Ctrl elsewhere), without Alt. */
export const followMod = (e: Pick<Keys, "metaKey" | "ctrlKey" | "altKey">, mac = isMac): boolean =>
  (mac ? e.metaKey : e.ctrlKey) && !e.altKey;

/** The number row for lists. Shift produces different characters on different layouts. */
export function listKey(e: Keys & { code: string }, mac = isMac): "ol" | "ul" | null {
  if (!e.shiftKey || !followMod(e, mac) || (mac ? e.ctrlKey : e.metaKey)) return null;
  return e.code == "Digit7" ? "ol" : e.code == "Digit8" ? "ul" : null;
}

/**
 * ⌘⌥0 to ⌘⌥3 (Ctrl+Alt elsewhere): the block becomes text, or a heading 1 to 3, as in Google Docs and Notion. On a Mac by
 * the key's code (Option changes e.key); elsewhere only when the key still gives its digit (AltGr+0 types "}" on some
 * layouts: that stays typing).
 */
export function typeKey(e: Keys & { code: string }, mac = isMac): "p" | "h1" | "h2" | "h3" | null {
  if (!e.altKey || e.shiftKey || !(mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey)) return null;
  const n = /^Digit([0-3])$/.exec(e.code)?.[1];
  if (!n || (!mac && e.key != n)) return null;
  return n == "0" ? "p" : (`h${n}` as "h1" | "h2" | "h3");
}

/** ⌘⌥M: a comment on the selection (the Option key changes e.key: the key's code). */
export const commentKey = (e: Keys & { code: string }, mac = isMac): boolean =>
  (mac ? e.metaKey : e.ctrlKey) && e.altKey && !e.shiftKey && (e.code == "KeyM" || e.key.toLowerCase() == "m");

/** A key held during a render or reload, including the physical key for list shortcuts. */
export const heldKey = (e: KeyboardEvent) => ({
  key: e.key,
  code: e.code,
  shift: e.shiftKey,
  alt: e.altKey,
  ctrl: e.ctrlKey,
  meta: e.metaKey,
});

/** Whether a keydown event is an undo or redo shortcut (platform-aware). */
export function historyKey(e: Keys): "undo" | "redo" | null {
  if (!followMod(e)) return null;
  const k = e.key.toLowerCase();
  if (k == "z") return e.shiftKey ? "redo" : "undo";
  if (k == "y" && !e.shiftKey && !isMac) return "redo";
  return null;
}

/** Whether a key is one of the viewer's shortcuts (client/shell/shortcuts.ts, appShortcut). */
export function isAppShortcut(e: Keys, isMac: boolean): boolean {
  const mod = isMac ? e.metaKey : e.ctrlKey,
    key = e.key.toLowerCase();
  if (e.key == "Escape") return true;
  if (!mod) return false;
  // The page's zoom (client/viewer/zoom.ts): the viewer sets it.
  if (!e.altKey && ["=", "+", "-", "_", "0"].includes(e.key)) return true;
  if (e.shiftKey) return key == "p";
  return key == "j" || key == "k" || key == "/" || key == "?" || key == "s";
}
