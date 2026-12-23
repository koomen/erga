// A document's pages, as a small tree: its folders, pages and
// other files, from the operation ls, changed through new,
// mv and rm (server/operations/editor.ts, over POST /api/tools/<name>). One component, in two places:
// the editor (a card under the document's title, top left: main.ts) and
// Documents (beneath a document's row: server/pages/documents.ts). It's built on its own
// and loaded only when someone opens it, so it costs the
// viewer nothing.
//
// The two places show the same tree: the same rows, in the same order, with the same
// look and keys. The tree shows every file: index.html first (the home page,
// which the headline above the tree opens too), then its
// folders, pages and other files (stylesheets, scripts, images, PDFs: each by its name,
// opened as itself in a new tab). The title opens it when the document has more than one
// page; with one, the title opens its name, whose card has New page. To an agent it is
// one folder of files. A page shows by its
// title when known, else by its name made readable ("spring-migration" is
// "Spring migration"; a folder's index is the folder's name), and its file's
// name quietly on the right (notes.html), titled or not. Clicking a page opens it,
// in the editor when you're editing, in the viewer otherwise, and the page
// you're on is marked. Editors add (New page, New folder: at the top level
// and in each folder), rename in place, move (drag and drop, or Move to…) and
// delete (a folder asks first); viewers only look. Errors from the server
// show where they happened, in its words.
//
// Here: what the tree holds, its changes and its menus. Beside it: the entries as a tree (pages-tree-model.ts), the rows
// as elements (pages-tree-rows.ts), the keys (pages-tree-keys.ts), and drag and drop (pages-tree-drag.ts).

import { baseName, encodePath, joinPath, pageUrl, parentOf, readable } from "../../document/model/pages";
import { afterPress } from "../common/pressed";
import { lsAtMount, runTool, type ToolRunner } from "../common/tools";
import { treeDrag } from "./pages-tree-drag";
import { treeKeys } from "./pages-tree-keys";
import { createTreeMenu, el, injectStyle, type MenuItem, svg } from "./pages-tree-menu";
import {
  ahead,
  buildTree,
  checkName,
  fileName,
  findNode,
  pageAt,
  ROOT,
  under,
  type Entry,
  type EntryType,
  type TreeNode,
} from "./pages-tree-model";
import { deleteRow, entryRow, messageRow, nameRow } from "./pages-tree-rows";
import { ICONS } from "./pages-tree-style";
import { templatePicker } from "./pages-tree-template";

export interface TreeOptions {
  /** The document's id: what the operations name it by. */
  id: string;
  /** Its address, /<owner>/<slug>: where its pages are (pageUrl). */
  base: string;
  /** Open pages in the editor (<address>?edit) rather than the viewer (<address>). */
  editing: boolean;
  /** Carried on every request and link (a local tab's ?user=). */
  query?: string;
  /** The document's title: index.html's name in the tree. */
  rootTitle?: string;
  /** A page's title, where the caller knows it (the editor reads them from the room). */
  titleOf?: (path: string) => string | null | undefined;
  /** The page you're on (its path), if any. */
  current?: string | null;
  /** Renaming the home page is renaming the document (its title and address): the caller's to do. */
  onRenameRoot?: () => void;
  /** Goes to a page (default: the browser goes there). `replace` when the page you were on moved; `path`, the page's, when one was picked. */
  navigate?: (url: string, opts: { replace?: boolean; path?: string }) => void;
  /** A file that the open page shows in its own editor (the editor's tree): the way to open it there; else null. */
  takes?: (path: string) => (() => void) | null;
  /** Whether a document links to other files by relative paths, where the caller knows: a move may break those (warnMoved). Unknown: assume it does. */
  hasRelativeLinks?: (path: string) => boolean | undefined;
  /** What the server answered last, for a caller that wants it (e.g. to count the pages). */
  onChange?: (answer: { entries: Entry[]; canEdit: boolean }) => void;
  /** The tree as the caller last saw it (Documents keeps each one's last answer): shown at once, then read again. */
  initial?: { entries: Entry[]; canEdit: boolean } | null;
  /** Runs an operation (Documents answers ls from what it read ahead); default runTool. */
  run?: ToolRunner;
  /** The label for the tree, for screen readers. */
  label?: string;
  /** Files dragged from the computer (the editor's: client/shell/tree-files.ts): over a folder (`row`), dropped into it; and those on their way. */
  files?: {
    over(dir: string, row: Element | null, e: DragEvent): void;
    drop(dir: string, e: DragEvent): void;
    /** `list`, with the files on their way that it lacks. */
    with(list: Entry[]): Entry[];
    /** Marks the row of a file on its way. */
    mark(row: HTMLElement, path: string): void;
  };
}

export interface TreeHandle {
  readonly element: HTMLElement;
  /**
   * Reads the tree again (another tab or an agent changed it). `quiet`: a change from elsewhere, which waits
   * while someone is naming, asking, dragging or in a menu here, so it never pulls the rug from under them.
   */
  refresh(opts?: { quiet?: boolean }): Promise<void>;
  setCurrent(path: string | null): void;
  setRootTitle(title: string): void;
  setBase(base: string): void;
  /** Titles changed (the caller's titleOf answers differently now). */
  retitle(): void;
  /** Focuses the page you're on, else the first row. */
  focus(): void;
  /** Starts a new page at the top level: its name to type, in place (New page). */
  newPage(): void;
  closeMenu(): void;
  destroy(): void;
}

/** Plain words for whatever went wrong talking to the server. */
const plain = (e: unknown) => {
  if (e instanceof Error && e.name == "TimeoutError") return "The server didn't answer. Try again in a moment.";
  if (e instanceof Error && e.message) return e.message;
  return "Couldn't reach the server. Check your connection and try again.";
};

export function mountTree(container: HTMLElement, opts: TreeOptions): TreeHandle {
  injectStyle();
  const run = opts.run ?? runTool;
  const query = opts.query ?? "";
  let base = opts.base,
    rootTitle = opts.rootTitle ?? "",
    current = opts.current ?? null;
  let entries: Entry[] | null = null,
    canEdit = false,
    loadError: string | null = null,
    banner: string | null = null;
  let tree: TreeNode = buildTree([]);
  // Which folders are open, remembered for this tab.
  const storeKey = `erga:tree:${opts.id}`;
  const open = new Set<string>(
    (() => {
      try {
        return JSON.parse(sessionStorage.getItem(storeKey) || "[]") as string[];
      } catch {
        return [];
      }
    })()
  );
  const saveOpen = () => {
    try {
      sessionStorage.setItem(storeKey, JSON.stringify([...open]));
    } catch {
      /* private mode */
    }
  };
  // What's being typed or asked in place: a new item in a folder, a rename, a folder's deletion.
  let editing:
    | { kind: "new"; dir: string; type: EntryType; value: string; error?: string; template?: { id: string; name: string } }
    | { kind: "rename"; path: string; value: string; error?: string }
    | null = null;
  let confirming: string | null = null;
  let busy: string | null = null;
  let focusPath: string | null = null;
  // Asked to focus before the first answer came: done once it has.
  let wantFocus = false;
  // A change from elsewhere came while someone was in the middle of something here: read again once they're done.
  // A change of their own on its way to the server counts (`sending`): a read from before it would put back the row
  // it took out, and `asked` marks a read that started before the change, whose answer is dropped.
  let stale = false,
    sending = 0,
    asked = 0;
  const root = el("div", { className: "et" });
  const catchUp = () => {
    if (stale && !interacting()) {
      stale = false;
      load();
    }
  };
  const treeMenu = createTreeMenu(root, () =>
    queueMicrotask(() => {
      catchUp();
      // From a template…'s menu closed: back to the new page's name (a pick, Escape); a click elsewhere leaves it,
      // which keeps what was typed, as leaving the field does.
      if (editing?.kind == "new" && !treeMenu.isOpen() && !root.contains(document.activeElement))
        document.activeElement == document.body || !document.activeElement ? render() : commitEdit();
    })
  );
  const closeMenu = (refocus = false) => treeMenu.close(refocus);
  const openMenu = (anchor: HTMLElement, items: MenuItem[]) => treeMenu.open(anchor, items);
  const fromRow = templatePicker({
    run,
    openMenu,
    naming: (e) => editing == e,
    render: () => render(),
    cancel: () => {
      focusPath = editing?.kind == "new" ? editing.dir || null : null;
      editing = null;
      render();
    },
    plain,
  });
  const interacting = () => !!(editing || confirming || treeMenu.isOpen() || drag.active() || busy || sending);
  const bannerEl = el("div", { className: "et-banner", role: "alert", hidden: true });
  const rows = el("div", { className: "et-rows", role: "tree", "aria-label": opts.label ?? "Pages" });
  const foot = el("div", { className: "et-foot", hidden: true });
  const addPage = el("button", { type: "button", className: "et-add" }, svg(ICONS.newPage), "New page");
  const addFolder = el("button", { type: "button", className: "et-add" }, svg(ICONS.newFolder), "New folder");
  foot.append(addPage, addFolder);
  root.append(bannerEl, rows, foot);
  container.append(root);
  addPage.addEventListener("click", () => startNew("", "page"));
  addFolder.addEventListener("click", () => startNew("", "folder"));

  /** Where a page opens: its address, and ?edit in the editor (an address always names a page, so one may be called "edit"). */
  const href = (path: string) => pageUrl(base, path) + query + (opts.editing ? (query ? "&edit" : "?edit") : "");
  /** Where a file that isn't a page opens: its own address under the document's, which sends it to the pages origin (server/documents/view.ts). */
  const fileHref = (path: string) => `${base}/${encodePath(path)}${query}`;
  const titleFor = (n: { path: string; title?: string }) => (n.path == ROOT && rootTitle) || opts.titleOf?.(n.path) || n.title || null;
  // A new page's template is titled "Untitled": that says nothing, so its name does instead.
  const known = (t: string | null | undefined) => (t && t.trim() && t.trim().toLowerCase() != "untitled" ? t.trim() : null);
  const label = (n: TreeNode) => (n.type == "page" ? known(titleFor(n)) || readable(n.path, rootTitle) : baseName(n.path));
  const sortKey = (n: TreeNode) =>
    `${n.type == "folder" ? 0 : n.type == "page" ? (baseName(n.path).toLowerCase() == "index.html" ? 1 : 2) : 3}`;
  const sorted = (list: TreeNode[]) =>
    [...list].sort(
      (a, b) => sortKey(a).localeCompare(sortKey(b)) || label(a).localeCompare(label(b), undefined, { numeric: true, sensitivity: "base" })
    );
  const find = (path: string) => findNode(tree, path);
  const takenIn = (dir: string) => new Set((find(dir)?.children ?? []).map((c) => baseName(c.path).toLowerCase()));
  const hasRoot = () => !!entries?.some((e) => e.path == ROOT);
  const say = (text: string | null, note = false) => {
    banner = text;
    bannerEl.hidden = !text;
    bannerEl.classList.toggle("note", note);
    bannerEl.replaceChildren();
    if (text) bannerEl.append(el("span", {}, text));
  };
  /** What a move can break: a page links its styles, scripts and images by where they are from it, and links to it name its old address. */
  function warnMoved(from: string, to: string, name: string, before: TreeNode[]) {
    const n = find(to);
    if (!n || parentOf(from) == parentOf(to)) return;
    const docs: string[] = [];
    const walk = (x: TreeNode) => {
      if (x.type == "page") docs.push(x.path);
      x.children.forEach(walk);
    };
    walk(n);
    // A folder moving to the same depth keeps its pages' links to things inside it, but not to things outside.
    const depth = (p: string) => p.split("/").length;
    if (n.type == "folder" && depth(from) == depth(to)) return;
    // Asked where each is now, else where it was (the room may not have caught up).
    const was = new Map(before.map((b) => [b.path.replace(from, to), b.path]));
    const relative = docs.map((p) => opts.hasRelativeLinks?.(p) ?? opts.hasRelativeLinks?.(was.get(p) ?? p));
    if (relative.length && relative.every((r) => r === false)) return;
    say(
      n.type == "folder"
        ? `Moved. The pages in “${name}” find their styles, images and links by where they were: check that they still look right, and fix what's missing (the agent can).`
        : `Moved. “${name}” finds its styles, images and links by where it was: check that it still looks right, and fix what's missing (the agent can).`,
      true
    );
  }

  // ------------------------------------------------------------ talking to the server

  /** An answer draws the rows again: after a press on them ends, or its click is lost (pressed.ts). */
  const steady = () => new Promise<void>((done) => afterPress(root, done));
  /** Reads the tree and draws it. `ls`: the read, if not its own. */
  async function load(ls = run("ls", { document: opts.id })) {
    const at = asked;
    try {
      const body = await ls;
      if (at != asked) {
        stale = true;
        return;
      }
      set(body.entries as Entry[], !!body.canEdit);
      loadError = null;
    } catch (e) {
      loadError = plain(e);
    }
    await steady();
    render();
    if (wantFocus && entries) {
      wantFocus = false;
      focusFirst();
    }
  }
  function focusFirst() {
    if (!entries) {
      wantFocus = true;
      return;
    }
    const t = rows.querySelector<HTMLElement>('[aria-current="page"]') ?? rows.querySelector<HTMLElement>(".et-row[data-path]");
    if (t) {
      setRoving(t);
      t.focus();
    } else if (!foot.hidden) addPage.focus();
  }

  function set(list: Entry[], edit: boolean) {
    entries = list;
    canEdit = edit;
    const all = opts.files?.with(list) ?? list;
    tree = buildTree(all);
    // The page you're on is in view, and each file on its way.
    for (const p of [current, ...all.slice(list.length).map((e) => e.path)])
      if (p) for (let d = parentOf(p); d; d = parentOf(d)) open.add(d);
    opts.onChange?.({ entries: list, canEdit: edit });
  }

  /** A change, sent: the tree it answers, or the server's own words for why not (thrown). */
  async function send(op: Record<string, string>, entries: Entry[] | null): Promise<void> {
    const { op: name, ...args } = op;
    // A new folder is new's path that ends with "/".
    if (name == "new_folder") args.path += "/";
    const body =
      name == "move"
        ? await run("mv", { document: opts.id, from: args.from, to: args.to })
        : name == "delete"
          ? await run("rm", { document: opts.id, path: args.path })
          : await run("new", { document: opts.id, path: args.path, ...(args.template ? { template: args.template } : {}) });
    await steady();
    let next: Entry[] = "entries" in body ? (body.entries as Entry[]) : (entries ?? []);
    // A moved document keeps its title while the server catches up with its text at the new path.
    if (op.op == "move" && entries) {
      const was = new Map(entries.filter((e) => e.title).map((e) => [e.path, e.title!]));
      const back = (p: string) => (under(p, op.to) ? op.from + p.slice(op.to.length) : null);
      next = next.map((e) => {
        const b = !e.title && back(e.path);
        return b && was.has(b) ? { ...e, title: was.get(b) } : e;
      });
    }
    set(next, canEdit);
  }

  /** Runs a change on a row. The tree shows its result at once; if the server refuses, the tree is as before, and the error goes in the banner. */
  async function change(path: string | null, op: Record<string, string>): Promise<boolean> {
    say(null);
    const before = entries;
    if (before) set(ahead(before, op), canEdit);
    else busy = path;
    sending++;
    asked++;
    render();
    try {
      await send(op, before);
      return true;
    } catch (e) {
      await steady();
      if (before) set(before, canEdit);
      say(plain(e));
      return false;
    } finally {
      sending--;
      busy = null;
      render();
    }
  }

  /** After the page you're on moved or went: follow it (or go to the home page). */
  function follow(from: string, to: string | null) {
    if (!current) return;
    const moved = under(current, from) ? (to == null ? null : to + current.slice(from.length)) : undefined;
    if (moved === undefined) return;
    const target = moved ?? ROOT;
    current = moved ?? null;
    const url = href(target);
    (opts.navigate ?? ((u, o) => (o.replace ? location.replace(u) : location.assign(u))))(url, { replace: true });
  }

  // ------------------------------------------------------------ the actions

  function startNew(dir: string, type: EntryType) {
    closeMenu();
    confirming = null;
    if (dir) open.add(dir), saveOpen();
    editing = { kind: "new", dir, type, value: "" };
    render();
  }
  function startRename(path: string) {
    closeMenu();
    if (path == ROOT) {
      opts.onRenameRoot?.();
      return;
    }
    const n = find(path);
    if (!n) return;
    confirming = null;
    editing = { kind: "rename", path, value: n.type == "page" ? readable(path, rootTitle) : baseName(path) };
    render();
  }
  async function commitEdit() {
    const e = editing;
    if (!e) return;
    const typed = e.value.trim();
    if (e.kind == "new") {
      if (!typed) {
        editing = null;
        render();
        return;
      }
      const name = fileName(typed, e.type);
      const problem = checkName(name, e.type, takenIn(e.dir));
      if (problem) {
        e.error = problem;
        render();
        return;
      }
      const path = joinPath(e.dir, name);
      editing = null;
      const op =
        e.type == "folder" ? { op: "new_folder", path } : { op: "new_page", path, ...(e.template ? { template: e.template.id } : {}) };
      if (await change(null, op)) focusPath = path;
      else {
        editing = { ...e, error: banner ?? undefined };
        say(null);
      }
      render();
    } else {
      const n = find(e.path);
      if (!n) {
        editing = null;
        render();
        return;
      }
      const name = fileName(typed, n.type);
      if (!typed || name == baseName(e.path) || (n.type == "page" && typed == readable(e.path, rootTitle))) {
        editing = null;
        focusPath = e.path;
        render();
        return;
      }
      const problem = checkName(name, n.type, takenIn(parentOf(e.path)), baseName(e.path));
      if (problem) {
        e.error = problem;
        render();
        return;
      }
      const to = joinPath(parentOf(e.path), name);
      editing = null;
      if (await change(e.path, { op: "move", from: e.path, to })) {
        focusPath = to;
        rekeyOpen(e.path, to);
        follow(e.path, to);
      } else {
        editing = { ...e, error: banner ?? undefined };
        say(null);
      }
      render();
    }
  }
  async function move(from: string, dir: string) {
    if (from == ROOT || dir == parentOf(from) || under(dir, from)) return;
    const to = joinPath(dir, baseName(from));
    const n = find(from);
    if (takenIn(dir).has(baseName(from).toLowerCase())) {
      say(
        `There's already ${n?.type == "folder" ? `a folder called “${baseName(from)}”` : `a page called “${n ? label(n) : baseName(from)}”`} in ${dir ? `“${baseName(dir)}”` : "the top level"}.`
      );
      return;
    }
    if (dir) open.add(dir);
    const name = n ? label(n) : baseName(from),
      before: TreeNode[] = [];
    const walk = (x: TreeNode) => {
      if (x.type == "page") before.push(x);
      x.children.forEach(walk);
    };
    if (n) walk(n);
    if (await change(from, { op: "move", from, to })) {
      focusPath = to;
      rekeyOpen(from, to);
      warnMoved(from, to, name, before);
      follow(from, to);
    }
  }
  async function remove(path: string) {
    closeMenu();
    if (path == ROOT) return;
    const n = find(path);
    if (!n) return;
    if (n.type == "folder" && confirming != path) {
      confirming = path;
      editing = null;
      render();
      return;
    }
    confirming = null;
    const next = neighbour(path);
    if (await change(path, { op: "delete", path })) {
      open.delete(path);
      saveOpen();
      focusPath = next;
      follow(path, null);
    }
  }
  const rekeyOpen = (from: string, to: string) => {
    for (const p of [...open])
      if (under(p, from)) {
        open.delete(p);
        open.add(to + p.slice(from.length));
      }
    saveOpen();
  };
  function go(path: string, newTab = false) {
    if (find(path)?.type == "file") {
      const take = newTab ? null : opts.takes?.(path);
      if (take) take();
      else window.open(fileHref(path), "_blank", "noopener");
      return;
    }
    const url = href(path);
    if (newTab) {
      window.open(url, "_blank", "noopener");
      return;
    }
    if (path == current) return;
    (opts.navigate ?? ((u) => location.assign(u)))(url, { path });
  }
  function toggle(path: string, force?: boolean) {
    const on = force ?? !open.has(path);
    if (on) open.add(path);
    else open.delete(path);
    saveOpen();
    focusPath = path;
    render();
  }

  // ------------------------------------------------------------ rendering

  /** The rows in view, in order: [node, depth]. */
  function visible(): [TreeNode, number][] {
    const out: [TreeNode, number][] = [];
    const walk = (list: TreeNode[], depth: number) => {
      for (const n of sorted(list)) {
        out.push([n, depth]);
        if (n.type == "folder" && open.has(n.path)) walk(n.children, depth + 1);
      }
    };
    // index.html first, as its own row (the headline above the tree opens it too), then the rest, all at the top level.
    const r = tree.children.find((c) => c.path == ROOT);
    if (r) out.push([r, 0]);
    walk(
      tree.children.filter((c) => c.path != ROOT),
      0
    );
    return out;
  }

  function render() {
    const had =
      document.activeElement && root.contains(document.activeElement)
        ? ((document.activeElement as HTMLElement).closest<HTMLElement>("[data-path]")?.dataset.path ?? null)
        : null;
    const want = focusPath ?? had;
    const typing = document.activeElement?.classList.contains("et-input");
    rows.replaceChildren();
    foot.hidden = !entries || !canEdit;
    if (!entries) {
      if (loadError) {
        say(null);
        bannerEl.hidden = false;
        const retry = el("button", { type: "button" }, "Try again");
        retry.addEventListener("click", () => {
          loadError = null;
          render();
          load();
        });
        bannerEl.replaceChildren(el("span", {}, loadError), retry);
      } else rows.append(el("p", { className: "et-note", style: "--depth: 0" }, "Loading…"));
      return;
    }
    if (!banner) bannerEl.hidden = true;
    const list = visible();
    const depthOfDir = (dir: string) => {
      if (!dir) return 0;
      const i = list.findIndex(([n]) => n.path == dir);
      return i < 0 ? 0 : list[i][1] + 1;
    };
    const newRow = (e: Extract<typeof editing, { kind: "new" }>) => {
      const depth = depthOfDir(e.dir);
      return [
        editRow(depth, e.type, e, e.type == "folder" ? "Folder name" : "Page name"),
        ...(e.error ? [messageRow(depth, e.error)] : []),
        ...(e.type == "page" ? [fromRow(depth, e)] : []),
      ];
    };
    // A new item goes first in its folder (or at the top level, first after index.html).
    if (editing?.kind == "new" && !editing.dir && !hasRoot()) rows.append(...newRow(editing));
    const posTotal = new Map<string, number>();
    for (const [n] of list) posTotal.set(parentOf(n.path) + "|", (posTotal.get(parentOf(n.path) + "|") ?? 0) + 1);
    const pos = new Map<string, number>();
    for (const [n, depth] of list) {
      if (editing?.kind == "rename" && editing.path == n.path) {
        rows.append(editRow(depth, n.type, editing, "Name"));
        if (editing.error) rows.append(messageRow(depth, editing.error));
      } else if (confirming == n.path) rows.append(confirmRow(n, depth));
      else {
        const key = parentOf(n.path) + "|";
        pos.set(key, (pos.get(key) ?? 0) + 1);
        rows.append(row(n, depth, pos.get(key)!, posTotal.get(key)!));
      }
      if (editing?.kind == "new" && ((n.path == ROOT && !editing.dir) || (n.type == "folder" && n.path == editing.dir)))
        rows.append(...newRow(editing));
    }
    const peers = list.filter(([n]) => n.path != ROOT).length;
    if (!peers && !editing)
      rows.append(el("p", { className: "et-note", style: "--depth: 0" }, canEdit ? "No other pages yet." : "No other pages."));
    // Focus where it was (or on what was just made), unless someone's typing.
    const input = rows.querySelector<HTMLInputElement>(".et-input");
    if (input) {
      if (!typing || document.activeElement != input) {
        input.focus();
        const v = input.value;
        input.setSelectionRange(v.length, v.length);
      }
    } else if (want && root.isConnected) {
      const target = rows.querySelector<HTMLElement>(`[data-path="${CSS.escape(want)}"]`);
      if (target && (focusPath || had)) {
        setRoving(target);
        target.focus({ preventScroll: false });
      }
    }
    focusPath = null;
    if (!rows.querySelector('[tabindex="0"]'))
      setRoving(rows.querySelector<HTMLElement>('[aria-current="page"]') ?? rows.querySelector<HTMLElement>(".et-row[data-path]"));
    queueMicrotask(catchUp);
  }

  const setRoving = (target: HTMLElement | null) => {
    for (const r of rows.querySelectorAll<HTMLElement>(".et-row[data-path]")) r.tabIndex = r == target ? 0 : -1;
  };

  const row = (n: TreeNode, depth: number, pos: number, size: number) => {
    const r = entryRow(n, {
      depth,
      pos,
      size,
      name: label(n),
      href: n.type == "page" ? href(n.path) : fileHref(n.path),
      open: open.has(n.path),
      current: n.path == current,
      busy: busy == n.path,
      canEdit,
      renames: !!opts.onRenameRoot,
    });
    opts.files?.mark(r, n.path);
    return r;
  };
  /** The name being typed, of a new entry or of the one at `path`. */
  const editRow = (depth: number, type: EntryType, e: NonNullable<typeof editing>, placeholder: string) =>
    nameRow(
      { depth, type, value: e.value, placeholder, error: e.error, path: e.kind == "rename" ? e.path : undefined },
      {
        typed(value) {
          e.value = value;
          e.error = undefined;
        },
        done: () => void commitEdit(),
        cancel() {
          focusPath = e.kind == "rename" ? e.path : e.dir || null;
          editing = null;
          render();
        },
        left(input) {
          if (editing && root.contains(input) && !treeMenu.isOpen() && !document.activeElement?.closest(".et-from")) commitEdit();
        },
      }
    );
  const confirmRow = (n: TreeNode, depth: number) =>
    deleteRow(n, depth, {
      yes: () => void remove(n.path),
      no() {
        confirming = null;
        focusPath = n.path;
        render();
      },
    });

  /** The row to focus once `path` is gone: the next one, else the one before. */
  function neighbour(path: string): string | null {
    const list = visible()
      .map(([n]) => n.path)
      .filter((p) => !under(p, path));
    const all = visible().map(([n]) => n.path);
    const i = all.indexOf(path);
    for (let j = i + 1; j < all.length; j++) if (list.includes(all[j])) return all[j];
    for (let j = i - 1; j >= 0; j--) if (list.includes(all[j])) return all[j];
    return null;
  }

  // ------------------------------------------------------------ menus

  const addItems = (dir: string): MenuItem[] => [
    { label: "New page", icon: ICONS.newPage, run: () => startNew(dir, "page") },
    { label: "New folder", icon: ICONS.newFolder, run: () => startNew(dir, "folder") },
  ];
  function moreMenu(anchor: HTMLElement, path: string) {
    const n = find(path);
    if (!n) return;
    openMenu(anchor, [
      ...(n.type == "folder" ? [...addItems(path), "-" as const] : []),
      ...(n.type != "folder" ? [{ label: "Open in a new tab", run: () => go(path, true) }, "-" as const] : []),
      { label: n.type == "folder" ? "Rename folder" : "Rename page", run: () => startRename(path) },
      { label: n.type == "folder" ? "Move folder to…" : "Move page to…", run: () => moveMenu(anchor, path) },
      "-",
      { label: n.type == "folder" ? "Delete folder" : "Delete page", danger: true, run: () => remove(path) },
    ]);
  }
  /** Move to…: the top level and every folder it can go into. */
  function moveMenu(anchor: HTMLElement, path: string) {
    const folders: [string, number][] = [];
    const walk = (list: TreeNode[], depth: number) => {
      for (const c of sorted(list))
        if (c.type == "folder" && !under(c.path, path)) {
          folders.push([c.path, depth]);
          walk(c.children, depth + 1);
        }
    };
    walk(tree.children, 1);
    const here = parentOf(path);
    const moving = find(path);
    const items: MenuItem[] = [{ head: `Move “${moving ? label(moving) : baseName(path)}” to` }];
    if (here) items.push({ label: "Top level", icon: ICONS.page, run: () => move(path, "") });
    for (const [p, depth] of folders)
      if (p != here) items.push({ label: baseName(p), icon: ICONS.folder, depth: depth - 1, run: () => move(path, p) });
    if (items.length == 1) items.push({ head: "There's nowhere else to move it: make a folder first." });
    const anchorNow = anchor.isConnected
      ? anchor
      : (rows.querySelector<HTMLElement>(`[data-path="${CSS.escape(path)}"] [data-act="more"]`) ?? anchor);
    openMenu(anchorNow, items);
  }

  // ------------------------------------------------------------ events

  rows.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    const r = target.closest<HTMLElement>(".et-row[data-path]");
    if (!r || target.closest(".et-input, .et-btn")) return;
    const path = r.dataset.path!,
      type = r.dataset.type as EntryType;
    const act = target.closest<HTMLElement>("[data-act]");
    setRoving(r);
    if (act) {
      e.preventDefault();
      e.stopPropagation();
      if (treeMenu.isAnchor(act)) {
        closeMenu();
        return;
      }
      if (act.dataset.act == "add") openMenu(act, addItems(path));
      else if (act.dataset.act == "more") moreMenu(act, path);
      else if (act.dataset.act == "rename") startRename(path);
      return;
    }
    if (type == "folder") {
      toggle(path);
      return;
    }
    if (type == "file") {
      // On its name, the link opens it in a new tab; elsewhere on the row, the same. (A file that the open page
      // takes in its own editor goes there, but with ⌘, Ctrl or Shift: the new tab.)
      const tab = e.metaKey || e.ctrlKey || e.shiftKey;
      if (target.closest("a") && (tab || !opts.takes?.(path))) return;
      e.preventDefault();
      go(path, tab);
      return;
    }
    if (type == "page") {
      const link = target.closest("a");
      // ⌘-click, Ctrl-click, middle-click on the name: the browser's own (a new tab).
      if (link && (e.metaKey || e.ctrlKey || e.shiftKey || e.button)) return;
      e.preventDefault();
      go(path);
    }
  });
  rows.addEventListener("contextmenu", (e) => {
    const r = (e.target as HTMLElement).closest<HTMLElement>(".et-row[data-path]");
    const more = r?.querySelector<HTMLElement>('[data-act="more"]');
    if (!r || !more || !canEdit) return;
    e.preventDefault();
    moreMenu(more, r.dataset.path!);
  });
  treeKeys(rows, {
    canEdit: () => canEdit,
    isOpen: (path) => open.has(path),
    setRoving,
    toggle,
    go,
    rename: startRename,
    remove,
    more: moreMenu,
  });
  rows.addEventListener("focusin", (e) => {
    const r = (e.target as HTMLElement).closest<HTMLElement>(".et-row[data-path]");
    if (r) setRoving(r);
  });

  const drag = treeDrag(root, rows, foot, { canEdit: () => canEdit, files: opts.files, started: () => closeMenu(), move, ended: catchUp });

  // The tree changed, anyone's doing: the editor says so with an "erga-tree" event on window ({ type: "tree", moved?, deleted? }:
  // main.ts, from the document's event channel). A folder that moved stays open where it went, and the page you're on, moved,
  // is still marked (the editor goes to its new address); then the tree is read again, if it's showing.
  const onTreeEvent = (e: Event) => {
    const d = (e as CustomEvent<{ moved?: { from: string; to: string }; deleted?: string }>).detail ?? {};
    if (d.moved) {
      const { from, to } = d.moved;
      rekeyOpen(from, to);
      if (current && under(current, from)) current = to + current.slice(from.length);
    }
    if (d.deleted && current && under(current, d.deleted)) current = null;
    if (root.offsetParent) refresh(true);
  };
  window.addEventListener("erga-tree", onTreeEvent);
  /** Reads it again; quietly (a change from elsewhere) waits while someone's in the middle of something here. */
  function refresh(quiet = false): Promise<void> {
    if (quiet && interacting()) {
      stale = true;
      return Promise.resolve();
    }
    stale = false;
    return load();
  }

  if (opts.initial) set(opts.initial.entries, opts.initial.canEdit);
  render();
  // Its first read, with the page's other parts that mount now (a caller's own runner reads as it says).
  load(opts.run ? undefined : lsAtMount(opts.id));

  return {
    element: root,
    refresh: (o) => refresh(!!o?.quiet),
    setCurrent(path) {
      current = path;
      render();
    },
    setRootTitle(title) {
      if (title == rootTitle) return;
      rootTitle = title;
      render();
    },
    setBase(b) {
      if (b == base) return;
      base = b;
      render();
    },
    retitle() {
      if (!editing) render();
    },
    focus: focusFirst,
    newPage: () => startNew("", "page"),
    closeMenu: () => closeMenu(),
    destroy() {
      treeMenu.destroy();
      window.removeEventListener("erga-tree", onTreeEvent);
      root.remove();
    },
  };
}

declare global {
  interface Window {
    ergaTree?: { mountTree: typeof mountTree; pageUrl: typeof pageUrl; pageAt: typeof pageAt; menu: typeof menu; icons: typeof ICONS };
  }
}
/** The tree's floating menu, for another list of the page with the same look (the documents list's Move: client/common/doc-folders.ts). */
const menu = (root: HTMLElement) => {
  injectStyle();
  return createTreeMenu(root, () => {});
};
window.ergaTree = { mountTree, pageUrl, pageAt, menu, icons: ICONS };
