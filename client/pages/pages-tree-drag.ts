// Drag and drop in a document's pages tree (client/pages/pages-tree.ts): a row onto a folder (into it), onto a page or
// file (beside it), or onto the foot (the top level); and files from the computer (client/shell/tree-files.ts).

import { parentOf } from "../../document/model/pages";
import type { TreeOptions } from "./pages-tree";
import { ROOT, under } from "./pages-tree-model";

export function treeDrag(
  root: HTMLElement,
  rows: HTMLElement,
  foot: HTMLElement,
  on: {
    canEdit(): boolean;
    files: TreeOptions["files"];
    started(): void;
    /** Dropped: `from` goes into the folder `dir`. */
    move(from: string, dir: string): void;
    ended(): void;
  }
) {
  const { files } = on;
  /** The row that is dragged. */
  let dragFrom: string | null = null;
  const dropDir = (target: HTMLElement): string | null => {
    if (target.closest(".et-foot")) return "";
    const r = target.closest<HTMLElement>(".et-row[data-path]");
    if (!r) return null;
    const p = r.dataset.path!;
    return r.dataset.type == "folder" ? p : parentOf(p);
  };
  const okDrop = (dir: string | null) => dir != null && !!dragFrom && dir != parentOf(dragFrom) && !under(dir, dragFrom);
  const clearDrop = () => root.querySelectorAll(".drop").forEach((x) => x.classList.remove("drop"));
  root.addEventListener("dragstart", (e) => {
    const r = (e.target as HTMLElement).closest<HTMLElement>(".et-row[data-path]");
    if (!r || !on.canEdit() || r.dataset.path == ROOT) return;
    dragFrom = r.dataset.path!;
    e.dataTransfer?.setData("text/plain", dragFrom);
    if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
    on.started();
    requestAnimationFrame(() => r.classList.add("dragging"));
  });
  /** Files from the computer, over a folder or dropped into it (`files`): true if the drag is one. */
  const ofFiles = (e: DragEvent, drop: boolean) => {
    if (!files || !on.canEdit() || !e.dataTransfer?.types.includes("Files")) return false;
    const dir = dropDir(e.target as HTMLElement);
    clearDrop();
    if (dir == null) return true;
    e.preventDefault();
    const at = dir ? rows.querySelector(`[data-path="${CSS.escape(dir)}"]`) : foot;
    if (drop) files.drop(dir, e);
    else at?.classList.add("drop"), files.over(dir, at, e);
    return true;
  };
  root.addEventListener("dragover", (e) => {
    if (ofFiles(e, false)) return;
    const dir = dropDir(e.target as HTMLElement);
    clearDrop();
    if (!okDrop(dir)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    const t = e.target as HTMLElement;
    const at = t.closest(".et-foot") ?? (dir ? rows.querySelector(`[data-path="${CSS.escape(dir)}"]`) : foot);
    at?.classList.add("drop");
  });
  root.addEventListener("dragleave", (e) => {
    if (!root.contains(e.relatedTarget as Node)) clearDrop();
  });
  root.addEventListener("drop", (e) => {
    if (ofFiles(e, true)) return;
    const dir = dropDir(e.target as HTMLElement);
    const from = dragFrom;
    clearDrop();
    if (!from || !okDrop(dir)) return;
    e.preventDefault();
    dragFrom = null;
    on.move(from, dir!);
  });
  root.addEventListener("dragend", () => {
    dragFrom = null;
    clearDrop();
    root.querySelectorAll(".dragging").forEach((x) => x.classList.remove("dragging"));
    on.ended();
  });

  return {
    /** A row is dragged now. */
    active: () => dragFrom != null,
  };
}
