// The rows of a document's pages tree (client/pages/pages-tree.ts), as elements: an entry's, a name being typed, what is
// wrong with it, and the question before a folder goes.

import { baseName } from "../../document/model/pages";
import { el, svg } from "./pages-tree-menu";
import { ROOT, type EntryType, type TreeNode } from "./pages-tree-model";
import { ICONS } from "./pages-tree-style";

interface RowLook {
  depth: number;
  /** Its place among the entries of its folder, and how many those are. */
  pos: number;
  size: number;
  name: string;
  /** Where its name leads (a folder's leads nowhere). */
  href: string;
  /** A folder: it is open. */
  open: boolean;
  /** The page you're on. */
  current: boolean;
  busy: boolean;
  canEdit: boolean;
  /** The document can be renamed here, from the home page's row. */
  renames: boolean;
}

const actButton = (act: string, icon: string, label: string) => {
  const b = el(
    "button",
    { type: "button", className: "et-act", tabIndex: -1, dataset: { act }, "aria-label": label, title: label },
    svg(icon)
  );
  if (act != "rename") b.setAttribute("aria-haspopup", "menu");
  return b;
};

export function entryRow(n: TreeNode, look: RowLook): HTMLElement {
  const { depth, name } = look;
  const isRoot = n.path == ROOT;
  const folder = n.type == "folder";
  // Each page says which file it is, quietly, on the right: its title alone doesn't say.
  const hint = n.type == "page" ? baseName(n.path) : "";
  const r = el("div", {
    className: `et-row ${n.type}${isRoot ? " root" : ""}${look.busy ? " busy" : ""}`,
    role: "treeitem",
    tabIndex: -1,
    dataset: { path: n.path, type: n.type },
    "aria-level": depth + 1,
    "aria-setsize": look.size,
    "aria-posinset": look.pos,
    "aria-label": name + (hint ? ` (${hint})` : ""),
    ...(depth ? { style: `--depth: ${depth}` } : {}),
  });
  if (folder) r.setAttribute("aria-expanded", String(look.open));
  if (n.type == "page" && look.current) r.setAttribute("aria-current", "page");
  const twist = el("span", { className: `et-twist${folder ? "" : " none"}`, "aria-hidden": "true" }, svg(ICONS.chevron));
  const icon = el(
    "span",
    { className: "et-icon", "aria-hidden": "true" },
    svg(folder ? (look.open ? ICONS.folderOpen : ICONS.folder) : n.type == "page" ? ICONS.page : ICONS.file)
  );
  const text =
    n.type == "page"
      ? el("a", { className: "et-name", href: look.href, tabIndex: -1, draggable: false }, name)
      : n.type == "file"
        ? el("a", { className: "et-name", href: look.href, target: "_blank", rel: "noopener", tabIndex: -1, draggable: false }, name)
        : el("span", { className: "et-name" }, name);
  r.append(twist, icon, text);
  if (hint) r.append(el("span", { className: "et-ext", "aria-hidden": "true" }, hint));
  if (look.canEdit) {
    const acts = el("span", { className: "et-acts" });
    if (isRoot) {
      if (look.renames) acts.append(actButton("rename", ICONS.pencil, "Rename this document, or change its address"));
    } else {
      if (folder) acts.append(actButton("add", ICONS.plus, `New in ${name}`));
      acts.append(actButton("more", ICONS.more, `More for ${name}`));
    }
    // Empty (index.html, where the document can't be renamed from here), it keeps its room: the file names line up.
    r.append(acts);
    if (!isRoot) r.draggable = true;
  }
  return r;
}

interface NameLook {
  depth: number;
  type: EntryType;
  value: string;
  placeholder: string;
  error?: string;
  /** The entry that is renamed; without it, a new one. */
  path?: string;
}

export function nameRow(
  { depth, type, value, placeholder, error, path }: NameLook,
  on: {
    /** Another name is typed: what was wrong with the last one is not said of it. */
    typed(value: string): void;
    /** Enter. */
    done(): void;
    /** Escape. */
    cancel(): void;
    /** The focus left the field. */
    left(input: HTMLInputElement): void;
  }
): HTMLElement {
  const r = el("div", { className: "et-row editing", ...(depth ? { style: `--depth: ${depth}` } : {}) });
  const input = el("input", {
    className: "et-input",
    value,
    placeholder,
    spellcheck: false,
    autocomplete: "off",
    "aria-label": path ? (type == "folder" ? `Rename the folder ${baseName(path)}` : `Rename the page ${value}`) : placeholder,
  });
  input.setAttribute("autocapitalize", "off");
  if (error) input.setAttribute("aria-invalid", "true");
  r.append(
    el("span", { className: "et-twist none", "aria-hidden": "true" }),
    el(
      "span",
      { className: "et-icon", "aria-hidden": "true" },
      svg(type == "folder" ? ICONS.folder : type == "page" ? ICONS.page : ICONS.file)
    ),
    input
  );
  input.addEventListener("input", () => {
    on.typed(input.value);
    // (Only what was wrong: a new page's From a template… comes after it, and it stays.)
    if (r.nextElementSibling?.classList.contains("error")) r.nextElementSibling.remove();
    input.removeAttribute("aria-invalid");
  });
  input.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key == "Enter") {
      e.preventDefault();
      on.done();
    } else if (e.key == "Escape") {
      e.preventDefault();
      on.cancel();
    }
  });
  // Leaving the field keeps what was typed (as a file manager does); an empty one is dropped.
  input.addEventListener("blur", () => {
    setTimeout(() => {
      if (document.activeElement != input) on.left(input);
    }, 0);
  });
  return r;
}

/** What is wrong with the name above it. */
export const messageRow = (depth: number, text: string) =>
  el("p", { className: "et-msg error", role: "alert", style: `--depth: ${depth}` }, text);

/** The question before a folder goes. */
export function deleteRow(n: TreeNode, depth: number, on: { yes(): void; no(): void }): HTMLElement {
  const r = el("div", {
    className: "et-row confirm",
    role: "group",
    "aria-label": `Delete ${baseName(n.path)}?`,
    ...(depth ? { style: `--depth: ${depth}` } : {}),
  });
  // Only what shows counts: the shared styles and images go with it, unmentioned.
  const docs = (x: TreeNode): number => x.children.reduce((s, c) => s + (c.type == "page" ? 1 : 0) + docs(c), 0);
  const k = docs(n);
  const yes = el("button", { type: "button", className: "et-btn danger" }, "Delete");
  const no = el("button", { type: "button", className: "et-btn" }, "Cancel");
  r.append(
    el("span", { className: "et-icon", "aria-hidden": "true" }, svg(ICONS.folder)),
    el(
      "span",
      { className: "et-confirm" },
      `Delete the folder “${baseName(n.path)}”${k ? ` and the ${k == 1 ? "page" : `${k} pages`} in it` : ""}?`
    ),
    no,
    yes
  );
  yes.addEventListener("click", on.yes);
  no.addEventListener("click", on.no);
  r.addEventListener("keydown", (e) => {
    if (e.key == "Escape") {
      e.stopPropagation();
      on.no();
    }
  });
  queueMicrotask(() => yes.focus());
  return r;
}
