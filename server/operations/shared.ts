// The shared parts as agents read them: the document /erga/shared. It is no document of the directory: its files
// are the parts every Erga gives out at /erga/<path> (server/pages/shared.ts; templates/shared/ in the repo), and
// nobody can change them. An agent, embedded or outside, uses the tools that it has for any document, and no other:
//
//   read op ls      the parts, each with its size, its address and what it is
//   read op read    a part's text
//   read op grep    a search of the parts' text
//   edit op cp      a part, or a folder of them, into a document that the caller may edit (to_document): the way to
//                   change one, or to keep one version. Text goes as text; any other file as a blob, with no bytes
//                   through the agent (a large engine is in the blob store already: only its ref is written)
//
// Every other tool refuses it (operation.ts: isSharedDocument, SHARED_READ_ONLY).

import * as Effect from "effect/Effect";
import type { FileData } from "../../document/life/document.ts";
import type { ToolContent } from "../../contracts/tools/index.ts";
import { storeBlob } from "../../document/store/blobs.ts";
import { readableSize } from "../../shared/bytes.ts";
import { globToRegExp } from "../../shared/glob.ts";
import { escapeRe } from "../../shared/html.ts";
import { SHARED_PREFIX, type SharedPart } from "../../shared/assets.ts";
import { readLines } from "../../shared/text-edits.ts";
import { SHARED_DOCUMENT, sharedParts, sharedText } from "../pages/index.ts";
import { cleanFilePath } from "./documents.ts";
import { actOf, type Caller, described, findDocument, OperationError, platformOf, SHARED_HOW, SHARED_READ_ONLY } from "./operation.ts";

const MAX_LINES = 2000,
  MAX_BYTES = 50 * 1024;
/** The most text that grep reads of one part. */
const GREP_MAX = 2_000_000;

const text = (s: string): ToolContent[] => [{ type: "text", text: s }];
const kindOf = (p: SharedPart) => (p.library ? "library" : p.at ? "file" : "text");
const originOf = (caller: Caller) => caller.origin ?? "https://erga.invalid";
const none = (path: string) => new OperationError({ message: `There's no shared part ${path}. read op ls lists them.`, status: 404 });

/** A part's text, as it is served. */
async function textOf(caller: Caller, path: string): Promise<string> {
  const r = await sharedText(Effect.runSync(platformOf(caller)), originOf(caller), path);
  if (!r) throw none(path);
  return r.text();
}

/** ls: the parts (all, or those under `path`, or those that `glob` matches). */
export function lsShared(args: Record<string, unknown>, caller: Caller) {
  const trimmed = typeof args.path == "string" ? args.path.trim() : "";
  const raw = !trimmed || trimmed == "." || trimmed == "./" || /^\/+$/.test(trimmed) ? "" : trimmed.replace(/^\.\/+|^\/+|\/+$/g, "");
  const dir = raw ? `${cleanFilePath(raw)}/` : "";
  const only = typeof args.glob == "string" && args.glob ? globToRegExp(args.glob) : null;
  const all = Object.entries(sharedParts());
  const inDir = dir ? all.filter(([path]) => path.startsWith(dir)) : all;
  if (dir && !inDir.length)
    throw new OperationError({ message: `There's no folder ${dir.slice(0, -1)} among the shared parts.`, status: 404 });
  const entries = inDir
    .filter(([path]) => !only || only.test(path))
    .map(([path, p]) => ({
      path,
      type: "file",
      kind: kindOf(p),
      mime: p.type,
      size: p.size,
      address: SHARED_PREFIX + path,
      ...(p.about ? { about: p.about } : {}),
    }));
  return {
    title: "Erga's shared parts",
    address: SHARED_DOCUMENT,
    ...(caller.origin ? { url: caller.origin + SHARED_DOCUMENT } : {}),
    canEdit: false,
    note: SHARED_HOW,
    entries,
  };
}

/** read: a part's text (a glob: each text part that it matches); a part that isn't text says what it is. */
export async function readShared(args: Record<string, unknown>, caller: Caller): Promise<ToolContent[]> {
  const parts = sharedParts();
  const asked = String(args.path ?? "")
    .trim()
    .replace(/^\/+/, "");
  if (/[*?{]/.test(asked)) {
    const re = globToRegExp(asked);
    const paths = Object.keys(parts).filter((p) => re.test(p) && kindOf(parts[p]) == "text");
    if (!paths.length) throw new OperationError({ message: `No shared part that is text matches ${asked}.`, status: 404 });
    let left = MAX_BYTES;
    const out: string[] = [];
    for (const p of paths) {
      if (left <= 0) {
        out.push(`[${p}: not shown. Read it by its path.]`);
        continue;
      }
      const body = readLines(await textOf(caller, p), 1, MAX_LINES, left);
      left -= body.length;
      out.push(`[${p}]\n${body}`);
    }
    return text(out.join("\n\n"));
  }
  const part = Object.hasOwn(parts, asked) ? parts[asked] : undefined;
  if (!part) throw none(asked);
  const address = SHARED_PREFIX + asked;
  if (part.library)
    return text(
      `${asked} is a library that Erga builds (${readableSize(part.size)} with the scripts it loads first). ${part.about} Import it: <script type="module" src="${address}"></script>. It can't be copied.`
    );
  if (part.at) return text(`${asked} is a file of ${readableSize(part.size)} that isn't text (${part.type}). Link it at ${address}.`);
  const all = await textOf(caller, asked);
  const offset = typeof args.offset == "number" ? args.offset : 1,
    limit = typeof args.limit == "number" ? args.limit : MAX_LINES;
  return text(readLines(all, offset, limit, MAX_BYTES));
}

/** grep: the lines of the parts' text that a regex matches, as a document's grep answers them. */
export async function grepShared(args: Record<string, unknown>, caller: Caller): Promise<ToolContent[]> {
  let re: RegExp;
  try {
    re = new RegExp(args.literal ? escapeRe(String(args.pattern ?? "")) : String(args.pattern ?? ""), args.ignoreCase ? "i" : "");
  } catch (e) {
    throw new OperationError({ message: `bad pattern: ${(e as Error).message}`, status: 400 });
  }
  const only = typeof args.glob == "string" && args.glob ? globToRegExp(args.glob) : null;
  const paths = Object.entries(sharedParts())
    .filter(([path, p]) => kindOf(p) == "text" && p.size <= GREP_MAX && (!only || only.test(path)))
    .map(([path]) => path);
  const texts = await Promise.all(paths.map((p) => textOf(caller, p)));
  const out: string[] = [];
  const cut = (line: string) => (line.length > 300 ? `${line.slice(0, 300)}…` : line);
  texts.forEach((body, i) =>
    body.split("\n").forEach((line, n) => {
      if (out.length < 100 && re.test(line)) out.push(`${paths[i]}:${n + 1}:${cut(line)}`);
    })
  );
  return text(out.length ? out.join("\n") + (out.length == 100 ? "\n[First 100 matches.]" : "") : "No matches.");
}

/** A part as a document's file: its text, or its bytes as a blob (the blob store may have it already: a large engine). */
async function fileOf(caller: Caller, path: string, part: SharedPart): Promise<FileData> {
  if (!part.at) return textOf(caller, path);
  const platform = Effect.runSync(platformOf(caller));
  const blobs = platform.blobs?.() ?? null;
  if (blobs && part.sha256 && (await blobs.head(part.sha256))) return { hash: part.sha256, size: part.size, at: Date.now() };
  const r = await platform.assets(new Request(new URL(part.at, originOf(caller))));
  if (!r.ok) {
    await r.body?.cancel();
    throw none(path);
  }
  const bytes = new Uint8Array(await r.arrayBuffer());
  return blobs ? Effect.runPromise(storeBlob(blobs, bytes)) : bytes;
}

/**
 * cp: `from` (a part; a folder of them; "." for all) into `to` of `to_document` (the person's own agent may leave it
 * out: the document open on their page). `to` that ends with "/", or names a folder there, takes it inside, as cp
 * between two documents does. A built library is left out: a page imports it.
 */
export async function copyShared(args: Record<string, unknown>, caller: Caller) {
  const platform = Effect.runSync(platformOf(caller));
  const other = args.to_document != null && String(args.to_document).trim() != "";
  if (!other && !caller.here)
    throw new OperationError({ message: "Name the document to copy into: to_document. The shared parts can't be changed.", status: 400 });
  const dst = await Effect.runPromise(
    findDocument(other ? { ...caller, here: undefined } : caller, other ? args.to_document : undefined, "edit")
  );
  const raw = String(args.from ?? "").trim();
  const from = raw == "." || raw == "./" ? "" : cleanFilePath(raw);
  const parts = sharedParts();
  const under = Object.keys(parts).filter((p) => !parts[p].library && (!from || p == from || p.startsWith(`${from}/`)));
  if (!under.length) throw none(raw);
  const there = await platform.docs.paths(dst);
  const rawTo = String(args.to ?? "").trim();
  const toDir = rawTo == "" || rawTo == "." || rawTo == "./" ? "" : rawTo.endsWith("/") ? cleanFilePath(rawTo) : null;
  const named = toDir == null ? cleanFilePath(rawTo) : null;
  const into = toDir ?? (named != null && there.some((p) => p.startsWith(`${named}/`)) ? named : null);
  const target = into == null ? named! : [into, from.split("/").pop() ?? ""].filter(Boolean).join("/");
  const files: Record<string, FileData> = {};
  for (const p of under)
    files[[target, p.slice(from.length).replace(/^\//, "")].filter(Boolean).join("/")] = await fileOf(caller, p, parts[p]);
  const r = await platform.docs.write(dst, files, [], actOf(caller));
  return {
    from: { title: "Erga's shared parts", address: SHARED_DOCUMENT },
    to: described(dst, caller),
    written: r.written,
    replaced: r.written.filter((p) => there.includes(p)),
    ...(r.refused.length ? { refused: r.refused } : {}),
    ...(r.unapplied?.length ? { partial: true as const, unapplied: r.unapplied } : {}),
    note: "The copies are the document's own files now: link each by its relative path. They no longer follow Erga's fixes.",
  };
}

/** One of the document tools (agents/tools.ts) on the shared parts: read or grep. Any other can't run there. */
export function sharedTool(name: string, args: Record<string, unknown>, caller: Caller): Promise<ToolContent[]> {
  if (name == "read") return readShared(args, caller);
  if (name == "grep") return grepShared(args, caller);
  throw new OperationError({ message: SHARED_READ_ONLY, status: 403 });
}
