// A template's page added to a document that exists (the editor's `new` with a template: server/operations/editor.ts),
// in place of a new document. Pure: what to write, from the template's files and the document's tree.
//
// The template's page goes at the path asked for; its other files go beside it, as they were beside the template's
// page, each top-level file or folder under another name ("api-2.js", "images-2/") when its own is taken, so nothing
// of the document is written over. The page, and the text files at its side, then name each file by its new name
// (a quoted path or a CSS url(): the erga-api meta, a script's src, a stylesheet's href, data-typeset), and a link of
// the page to its own file names its new one. Absolute paths (/erga/...: the shared parts) stay as they are.
//
// Trap: a template of more than one page has no single page to add: refused, never cut down to its first page.

import type { FileData } from "../../document/life/document.ts";
import { baseName, checkNewName, cleanTreePath, extAt, isPage, joinPath, parentOf, TreeError } from "../../document/model/pages.ts";

export interface TemplateSource {
  /** The template's files, by path: one page, and what it uses. */
  files: Record<string, FileData>;
}

export type Placed =
  | {
      ok: true;
      /** The page's path, cleaned (with .html). */
      page: string;
      /** Every file to write: the page first. */
      files: Record<string, FileData>;
      /** A template's file (by its path beside the page) that took another name, and that name. */
      renamed: Record<string, string>;
    }
  | { ok: false; status: number; error: string };

/** "api.js" → "api-2.js"; "images" → "images-2". */
const numbered = (name: string, n: number) => {
  const at = extAt(name);
  return `${name.slice(0, at)}-${n}${name.slice(at)}`;
};

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `text` with each quoted path (or CSS url()) that is a key of `names` (bare or "./") naming its value instead. */
function renameRefs(text: string, names: Record<string, string>): string {
  const keys = Object.keys(names);
  if (!keys.length) return text;
  const any = keys.map(escape).join("|");
  return text
    .replace(
      new RegExp(`(["'])(\\./)?(${any})\\1`, "g"),
      (_m, q: string, dot: string | undefined, p: string) => `${q}${dot ?? ""}${names[p]}${q}`
    )
    .replace(
      new RegExp(`url\\(\\s*(\\./)?(${any})\\s*\\)`, "g"),
      (_m, dot: string | undefined, p: string) => `url(${dot ?? ""}${names[p]})`
    );
}

/**
 * Where a template's page and its files go in a document whose tree is `entries`, at `rawPath`; or why not: the path
 * is taken (or bad), or the template has more than one page.
 */
export function placeTemplatePage(t: TemplateSource, rawPath: string, entries: readonly { path: string; type: string }[]): Placed {
  const refuse = (error: string, status = 400): Placed => ({ ok: false, status, error });
  const pages = Object.keys(t.files).filter(isPage);
  if (pages.length != 1)
    return refuse(
      `That template has ${pages.length} pages: only a template of one page makes a page. create_document makes a document of it.`
    );
  let path: string;
  try {
    path = cleanTreePath(rawPath);
    if (!isPage(path)) {
      if (/\.[^./]+$/.test(path)) return refuse(`A page is an .html file, not ${path}.`);
      path += ".html";
    }
    checkNewName(path, "page");
  } catch (e) {
    // cleanTreePath and checkNewName say what is wrong (a TreeError).
    return refuse((e as TreeError).message);
  }
  // What the document holds, by lower-case path (a file system on disk may not tell the case apart).
  const files = new Set<string>(),
    folders = new Set<string>();
  for (const e of entries) (e.type == "folder" ? folders : files).add(e.path.toLowerCase());
  for (const f of files) for (let p = parentOf(f); p; p = parentOf(p)) folders.add(p);
  const taken = (p: string) => {
    const low = p.toLowerCase();
    return files.has(low) || folders.has(low) || [...files].some((f) => low.startsWith(`${f}/`));
  };
  if (taken(path)) return refuse(`${path} is taken: there's a file or folder there. Pick another path.`, 409);
  // From here the page is a file of the document, so nothing goes at its path or under it.
  files.add(path.toLowerCase());
  const index = pages[0];
  const dir = parentOf(path);
  const base = parentOf(index);
  // The page's side: each top-level file or folder there, with what is in it (a file outside it isn't the page's).
  const groups = new Map<string, string[]>();
  for (const p of Object.keys(t.files)) {
    if (p == index || (base && !p.startsWith(`${base}/`))) continue;
    const rel = base ? p.slice(base.length + 1) : p;
    const top = rel.split("/")[0];
    groups.set(top, [...(groups.get(top) ?? []), rel]);
  }
  const out: Record<string, FileData> = {};
  const renamed: Record<string, string> = {};
  for (const [top, rels] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    let name = top;
    for (let n = 2; rels.some((rel) => taken(joinPath(dir, name + rel.slice(top.length)))); n++) name = numbered(top, n);
    for (const rel of rels) {
      const to = name + rel.slice(top.length);
      if (to != rel) renamed[rel] = to;
    }
  }
  // The page's links to its own file name the page as it is now.
  const page = t.files[index];
  // A page kept as bytes or as a stored file (not text) is copied as it is.
  out[path] = typeof page == "string" ? renameRefs(page, { ...renamed, [baseName(index)]: baseName(path) }) : page;
  for (const rels of groups.values())
    for (const rel of rels) {
      const data = t.files[base ? `${base}/${rel}` : rel];
      // A text file beside the page names the others by their new names too.
      out[joinPath(dir, renamed[rel] ?? rel)] = typeof data == "string" && !rel.includes("/") ? renameRefs(data, renamed) : data;
    }
  return { ok: true, page: path, files: out, renamed };
}
