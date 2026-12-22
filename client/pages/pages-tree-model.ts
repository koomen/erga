// A document's entries (its pages, folders and files, as ls lists them) as a tree, for the pages tree
// (client/pages/pages-tree.ts): what is in what, which names a new or renamed one may have, and the entries as a change
// leaves them. No page here.

import { pageUrl, parentOf, readable, slugify } from "../../document/model/pages";

export type EntryType = "page" | "folder" | "file";
export interface Entry {
  path: string;
  type: EntryType;
  title?: string;
}

/** The home page's file. */
export const ROOT = "index.html";
/** The ending a typed page name may carry (.html, or .htm): a page's file is always .html (document/model/pages.ts). */
const PAGE_EXT = /\.html?$/i;
/** How long a page's file name may be, before .html: longer than a document's slug (SLUG_MAX). */
const PAGE_NAME_MAX = 80;

/** The page at an address (the inverse of pageUrl, against the pages there are), or null. */
export function pageAt(entries: Entry[], base: string, pathname: string): string | null {
  const want = decodeURIComponent(pathname.replace(/\/+$/, ""));
  for (const e of entries) if (e.type == "page" && decodeURIComponent(pageUrl(base, e.path)) == want) return e.path;
  return null;
}

/** What's wrong with a name for something new (or renamed) in `dir`, or null. `taken` is what's there already. */
export function checkName(name: string, type: EntryType, taken: Set<string>, was?: string): string | null {
  if (!name || name == ".html")
    return type == "folder" ? "Give the folder a name." : "Give the page a name, with a letter or a digit in it.";
  if (/[\/\\]/.test(name)) return "A name can't have / or \\ in it.";
  if (name.startsWith(".")) return "A name can't start with a dot.";
  if (/[\x00-\x1f\x7f]/.test(name)) return "That name has characters it can't have.";
  if (name.length > 120) return "That name is too long.";
  if (name.toLowerCase() != was?.toLowerCase() && taken.has(name.toLowerCase()))
    return type == "folder" ? `There's already a folder called “${name}” here.` : `There's already a page called “${readable(name)}” here.`;
  return null;
}

/** A name as typed, as a file: a page's is its address's name, then .html; a folder's is as typed. */
export const fileName = (typed: string, type: EntryType) => {
  const name = typed.trim().replace(PAGE_EXT, "");
  const slug = slugify(name, PAGE_NAME_MAX);
  return type == "page" ? (slug ? `${slug}.html` : "") : typed.trim();
};

export interface TreeNode {
  path: string;
  type: EntryType;
  title?: string;
  children: TreeNode[];
}

/** The entries as a tree: folders listed or not, every parent gets one. */
export function buildTree(entries: Entry[]): TreeNode {
  const root: TreeNode = { path: "", type: "folder", children: [] };
  const byPath = new Map<string, TreeNode>([["", root]]);
  const ensure = (path: string, type: EntryType, title?: string): TreeNode => {
    let node = byPath.get(path);
    if (node) {
      if (type != "folder" || node.type == "folder") {
        node.type = type;
        if (title) node.title = title;
      }
      return node;
    }
    node = { path, type, title, children: [] };
    byPath.set(path, node);
    ensure(parentOf(path), "folder").children.push(node);
    return node;
  };
  for (const e of entries) {
    const path = e.path.replace(/^\/+|\/+$/g, "");
    if (path) ensure(path, e.type, e.title);
  }
  return root;
}

/** The entry at `path`, in `at` or under it. */
export function findNode(at: TreeNode, path: string): TreeNode | null {
  if (at.path == path) return at;
  for (const c of at.children) {
    const f = findNode(c, path);
    if (f) return f;
  }
  return null;
}

/** Whether `path` is `dir`, or in it. */
export const under = (path: string, dir: string) => path == dir || path.startsWith(dir + "/");

/** The entries as a change leaves them, to show before the server answers. */
export function ahead(list: Entry[], op: Record<string, string>): Entry[] {
  if (op.op == "delete") return list.filter((e) => !under(e.path, op.path));
  if (op.op == "move") return list.map((e) => (under(e.path, op.from) ? { ...e, path: op.to + e.path.slice(op.from.length) } : e));
  return [...list, { path: op.path, type: op.op == "new_folder" ? "folder" : "page" }];
}
