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

/** Whether a keydown event is an undo or redo shortcut (platform-aware). */
export function historyKey(e: Keys): "undo" | "redo" | null {
  if (!followMod(e)) return null;
  const k = e.key.toLowerCase();
  if (k == "z") return e.shiftKey ? "redo" : "undo";
  if (k == "y" && !e.shiftKey && !isMac) return "redo";
  return null;
}

/** Whether a key is one of the viewer's shortcuts (client/shell/main.ts, appShortcut). */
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
