// The keys of a document's pages tree (client/pages/pages-tree.ts), on its rows: ↑ ↓ move, → opens a folder (or goes
// into it), ← closes it (or goes up), Home and End, Enter opens a page or a folder, F2 renames, Delete deletes, and
// Shift-F10 (or the context-menu key) opens a row's menu.

import { parentOf } from "../../document/model/pages";
import { ROOT, type EntryType } from "./pages-tree-model";

export function treeKeys(
  rows: HTMLElement,
  on: {
    canEdit(): boolean;
    isOpen(folder: string): boolean;
    /** The row that Tab comes to. */
    setRoving(row: HTMLElement): void;
    toggle(folder: string, open?: boolean): void;
    go(path: string, newTab: boolean): void;
    rename(path: string): void;
    remove(path: string): void;
    more(anchor: HTMLElement, path: string): void;
  }
): void {
  rows.addEventListener("keydown", (e) => {
    const r = (e.target as HTMLElement).closest<HTMLElement>(".et-row[data-path]");
    if (!r || (e.target as HTMLElement).closest(".et-input, .et-btn")) return;
    const all = [...rows.querySelectorAll<HTMLElement>(".et-row[data-path]")];
    const i = all.indexOf(r),
      path = r.dataset.path!,
      type = r.dataset.type as EntryType;
    const to = (t: HTMLElement | undefined) => {
      if (!t) return;
      e.preventDefault();
      on.setRoving(t);
      t.focus();
    };
    switch (e.key) {
      case "ArrowDown":
        return to(all[i + 1]);
      case "ArrowUp":
        return to(all[i - 1]);
      case "Home":
        return to(all[0]);
      case "End":
        return to(all.at(-1));
      case "ArrowRight":
        e.preventDefault();
        if (type == "folder" && !on.isOpen(path)) on.toggle(path, true);
        else if (type == "folder" && all[i + 1] && parentOf(all[i + 1].dataset.path!) == path) to(all[i + 1]);
        return;
      case "ArrowLeft": {
        e.preventDefault();
        if (type == "folder" && on.isOpen(path)) {
          on.toggle(path, false);
          return;
        }
        const up = parentOf(path);
        const parent = up ? all.find((x) => x.dataset.path == up) : undefined;
        return to(parent);
      }
      case "Enter":
      case " ":
        e.preventDefault();
        if (type == "folder") on.toggle(path);
        else on.go(path, e.key == "Enter" && (e.metaKey || e.ctrlKey));
        return;
      case "F2":
        if (on.canEdit()) {
          e.preventDefault();
          on.rename(path);
        }
        return;
      case "Delete":
      case "Backspace":
        if (on.canEdit() && path != ROOT) {
          e.preventDefault();
          on.remove(path);
        }
        return;
      case "ContextMenu":
      case "F10": {
        if (e.key == "F10" && !e.shiftKey) return;
        const more = r.querySelector<HTMLElement>('[data-act="more"], [data-act="rename"]');
        if (!more || !on.canEdit()) return;
        e.preventDefault();
        if (more.dataset.act == "rename") on.rename(path);
        else on.more(more, path);
        return;
      }
    }
  });
}
