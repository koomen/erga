// The operations inside one document, as a person does them in the editor: what it is (ls: its name and address,
// kind, publishing, access, files and pages), its name (the title card), its pages and folders (the page tree), its kind
// (the settings' Document/Project switch), a page's head (the settings' Page) and its versions (the settings' Versions). Each takes `document`; the
// person's own agent may leave it out for the one open on their page (Caller.here). They reach the document's host
// through its Durable Object's calls (platform.docs), as the person, after the directory says they may.
//
// The text itself is edited over the room's socket (and by the document tools read, edit, grep...:
// document/api/operations.ts), not here. Two calls run there, as the person's agent, since only the host knows what
// they need: write's one file (its differences, one undo step: documents.ts) and versions' diff (from "last_turn").

import * as Effect from "effect/Effect";
import { roleMay, type DocRow } from "../directory/index.ts";
import type { DocName } from "../../contracts/http/document.ts";
import { EDITORS_READ_VERSIONS } from "../../document/model/content.ts";
import { describeUnapplied } from "../../document/model/merge.ts";
import { addressOf, nameOf } from "../../document/model/names.ts";
import { forgetAddress, forgetDecisions } from "../documents/index.ts";
import { pageAddress, type TreeOp } from "../../document/model/pages.ts";
import { globToRegExp } from "../../shared/glob.ts";
import { accessOf, cleanFilePath, viewersOf } from "./documents.ts";
import { publishingOf } from "./publishing.ts";
import { HEAD_FIELDS, headOf, withHead, type PageHead } from "../../shared/page-head.ts";
import { EDITOR_TOOL_SPECS } from "../../contracts/tools/index.ts";
import {
  actOf,
  byContract,
  legacy,
  type Caller,
  described,
  findDocument,
  findWithRole,
  iso,
  isSharedDocument,
  OperationError,
  platformOf,
  runInDocument,
} from "./operation.ts";
import { copyShared, lsShared } from "./shared.ts";

/** The person as the document's host knows them (their carets, edits and renames). */
const personOf = (caller: Caller) => ({ id: caller.who.login.toLowerCase(), name: caller.name ?? caller.who.login });

/** A document's name, as ls and rename_document answer it. */
function named(n: DocName, caller: Caller) {
  return {
    id: n.id,
    owner: n.owner,
    title: n.title,
    slug: n.slug,
    address: n.address,
    ...(caller.origin ? { url: caller.origin + n.address } : {}),
    titleSet: n.titleSet,
    slugSet: n.slugSet,
    always: `/d/${n.id}`,
  };
}

/** A tree operation, as an editor: the tree after it, or what's wrong. */
const treeOp = async (caller: Caller, ref: unknown, op: TreeOp) =>
  treeIn(caller, await Effect.runPromise(findDocument(caller, ref, "edit")), op);

/** The same in a document that the caller may edit, found already. */
async function treeIn(caller: Caller, doc: DocRow, op: TreeOp) {
  const r = await Effect.runSync(platformOf(caller)).docs.treeOp(doc, op, actOf(caller));
  if (!r.ok) throw new OperationError({ message: r.error, status: r.status });
  return { document: described(doc, caller), entries: r.entries };
}

/** Whether a cp or mv names another document to go to. */
const toOther = (args: Record<string, unknown>) => args.to_document != null && String(args.to_document).trim() != "";

/** The two documents of a cp or mv, as the caller may use them: `document`, and `to_document` (else the same one). */
async function endsOf(caller: Caller, args: Record<string, unknown>, move: boolean) {
  const src = await Effect.runPromise(findDocument(caller, args.document, move || !toOther(args) ? "edit" : "open"));
  return {
    src,
    dst: toOther(args) ? await Effect.runPromise(findDocument({ ...caller, here: undefined }, args.to_document, "edit")) : src,
  };
}

/**
 * cp, and mv into another document: `from` (a file; a folder with everything in it; "." for the whole document) to
 * `to` in `to_document` (else the same one), as an upload writes files: text as an edit, a blob by its ref, so no
 * bytes go through the agent. A file at the destination is replaced (the old one stays in the versions). `to` that
 * ends with "/", or names a folder there, takes it inside. A move then deletes what it copied.
 */
async function copyFiles(caller: Caller, args: Record<string, unknown>, move: boolean, { src, dst }: { src: DocRow; dst: DocRow }) {
  const platform = Effect.runSync(platformOf(caller));
  const raw = String(args.from ?? "").trim();
  const from = raw == "." || raw == "./" ? "" : cleanFilePath(raw);
  const snap = await platform.docs.snapshot(src);
  if (!snap) throw new OperationError({ message: "There's no such document.", status: 404 });
  const under = Object.keys(snap.files).filter((p) => !from || p == from || p.startsWith(`${from}/`));
  if (!under.length)
    throw new OperationError({ message: `There's no file or folder ${raw} in ${described(src, caller).address}.`, status: 404 });
  if (move && dst.id != src.id && under.includes(snap.index))
    throw new OperationError({
      message: `${snap.index} is ${described(src, caller).address}'s own page, which can't leave it: cp it instead (then delete_document, if the whole document should go).`,
      status: 400,
    });
  const there = dst.id == src.id ? Object.keys(snap.files) : await platform.docs.paths(dst);
  const rawTo = String(args.to ?? "").trim();
  const toDir = rawTo == "." || rawTo == "./" ? "" : rawTo.endsWith("/") ? cleanFilePath(rawTo) : null;
  const named = toDir == null ? cleanFilePath(rawTo) : null;
  const into = toDir ?? (named != null && there.some((p) => p.startsWith(`${named}/`)) ? named : null);
  const name = from.split("/").pop() ?? "";
  const target = into == null ? named! : [into, name].filter(Boolean).join("/");
  if (dst.id == src.id && (target == from || (from && target.startsWith(`${from}/`)) || !from))
    throw new OperationError({ message: `${raw} can't be copied onto itself, or into itself.`, status: 400 });
  const files = Object.fromEntries(
    under.map((p) => [[target, p.slice(from.length).replace(/^\//, "")].filter(Boolean).join("/"), snap.files[p]])
  );
  const by = actOf(caller);
  const r = await platform.docs.write(dst, files, [], by);
  const removed = move && !r.refused.length && !r.unapplied?.length ? (await platform.docs.write(src, {}, under, by)).removed : [];
  // A folder that moved goes whole, empty folders in it too.
  if (move && removed.length && !Object.hasOwn(snap.files, from)) await platform.docs.treeOp(src, { op: "delete", path: from }, by);
  return {
    from: described(src, caller),
    to: described(dst, caller),
    written: r.written,
    replaced: r.written.filter((p) => there.includes(p)),
    ...(r.refused.length ? { refused: r.refused } : {}),
    ...(r.unapplied?.length ? { partial: true as const, unapplied: r.unapplied, note: describeUnapplied(r.unapplied) } : {}),
    ...(move ? { removed } : {}),
  };
}

export const EDITOR_OPERATIONS = byContract([
  {
    ...EDITOR_TOOL_SPECS.ls,
    run: legacy(async (args, caller) => {
      if (isSharedDocument(args.document)) return Effect.runPromise(lsShared(args, caller));
      // What the caller may do comes with the document's row. The rest is asked at the same time, never one after another:
      // a page asks this as it opens (tests/unit/agents/editor-operations.test.ts counts the trips to the database).
      const { doc, role, shares: owner } = await Effect.runPromise(findWithRole(caller, args.document, "open"));
      const docs = Effect.runSync(platformOf(caller)).docs;
      const edits = roleMay(role, "edit");
      const [tree, list, publishing, access] = await Promise.all([
        docs.tree(doc),
        docs.files(doc),
        edits ? Effect.runPromise(publishingOf(caller, doc)) : null,
        owner ? accessOf(caller, doc) : edits ? viewersOf(caller, doc) : null,
      ]);
      const canEdit = !tree?.single && edits;
      if (!tree || !list) throw new OperationError({ message: "There's no such document.", status: 404 });
      const trimmed = typeof args.path == "string" ? args.path.trim() : "";
      const raw = !trimmed || trimmed == "." || trimmed == "./" || /^\/+$/.test(trimmed) ? "" : trimmed.replace(/^\.\/+|^\/+|\/+$/g, "");
      const dir = raw ? `${cleanFilePath(raw)}/` : "";
      if (dir && !tree.entries.some((e) => e.path.startsWith(dir) || (e.type == "folder" && e.path == dir.slice(0, -1))))
        throw new OperationError({ message: `There's no folder ${dir.slice(0, -1)}.`, status: 404 });
      const only = typeof args.glob == "string" && args.glob ? globToRegExp(args.glob) : null;
      const stats = new Map(list.files.map((f) => [f.path, f]));
      const home = nameOf(doc).address;
      const entries = tree.entries
        .filter((e) => (!dir || e.path.startsWith(dir)) && (!only || only.test(e.path)))
        .map((e) => {
          const f = stats.get(e.path);
          const rest = e.type == "page" ? pageAddress(e.path) : null;
          return {
            ...e,
            ...(rest != null ? { address: home + (rest ? `/${rest}` : "") } : {}),
            ...(f ? { kind: f.kind, mime: f.type, size: f.size, at: iso(f.at) } : {}),
          };
        });
      return {
        ...named(nameOf(doc), caller),
        index: list.index,
        canEdit,
        ...(canEdit && publishing ? { publishing } : {}),
        ...(access && (owner || canEdit) ? { access } : {}),
        entries,
        moved: tree.moved,
      };
    }),
  },
  {
    ...EDITOR_TOOL_SPECS.rename_document,
    run: legacy(async (args, caller) => {
      if (args.title === undefined && args.slug === undefined)
        throw new OperationError({ message: "Give a title, a slug, or both.", status: 400 });
      const doc = await Effect.runPromise(findDocument(caller, args.document, "rename"));
      const patch = {
        ...(typeof args.title == "string" ? { title: args.title } : {}),
        ...(typeof args.slug == "string" ? { slug: args.slug } : {}),
      };
      // Through the document's host, so its open tabs follow.
      const platform = Effect.runSync(platformOf(caller));
      const oldAddress = addressOf(doc);
      const r = await platform.docs.rename(doc, personOf(caller), patch);
      if (!r.ok) throw new OperationError({ message: r.error, status: 409 });
      await forgetDecisions(doc.id, platform, { origin: caller.origin, address: oldAddress, who: caller.who });
      if (r.name.address != oldAddress) await forgetAddress(r.name.address, platform, { origin: caller.origin, who: caller.who });
      return named(r.name, caller);
    }),
  },
  {
    ...EDITOR_TOOL_SPECS.new,
    run: legacy((args, caller) => {
      const path = String(args.path ?? "").trim();
      return treeOp(
        caller,
        args.document,
        path.endsWith("/") ? { op: "new_folder", path: path.replace(/\/+$/, "") } : { op: "new_page", path }
      );
    }),
  },
  {
    ...EDITOR_TOOL_SPECS.mv,
    run: legacy(async (args, caller) => {
      const ends = await endsOf(caller, args, true);
      // (No other document, or its own named as the other one: a move inside it.)
      return ends.dst.id != ends.src.id
        ? copyFiles(caller, args, true, ends)
        : treeIn(caller, ends.src, { op: "move", from: String(args.from ?? ""), to: String(args.to ?? "") });
    }),
  },
  {
    ...EDITOR_TOOL_SPECS.cp,
    run: legacy(async (args, caller) =>
      isSharedDocument(args.document)
        ? Effect.runPromise(copyShared(args, caller))
        : copyFiles(caller, args, false, await endsOf(caller, args, false))
    ),
  },
  {
    ...EDITOR_TOOL_SPECS.rm,
    run: legacy((args, caller) => treeOp(caller, args.document, { op: "delete", path: String(args.path ?? "") })),
  },
  {
    ...EDITOR_TOOL_SPECS.set_head,
    run: legacy(async (args, caller) => {
      const doc = await Effect.runPromise(findDocument(caller, args.document, "edit"));
      const changes: PageHead = {};
      for (const f of HEAD_FIELDS) if (typeof args[f] == "string") changes[f] = args[f];
      if (!Object.keys(changes).length)
        throw new OperationError({ message: "Give at least one of title, description, icon and image.", status: 400 });
      const platform = Effect.runSync(platformOf(caller));
      const snap = await platform.docs.snapshot(doc);
      if (!snap) throw new OperationError({ message: "There's no such document.", status: 404 });
      const path = typeof args.path == "string" && args.path.trim() ? cleanFilePath(args.path) : snap.index;
      const text = snap.files[path];
      if (!/\.html?$/i.test(path) || typeof text != "string")
        throw new OperationError({
          message: `${path} isn't a page of ${described(doc, caller).address}: only a page has these.`,
          status: 404,
        });
      // The page's <head> as it should be: only its differences reach the room, as an edit (open editors show it).
      const now = withHead(text, changes);
      if (now != text) {
        const r = await platform.docs.write(doc, { [path]: now }, [], actOf(caller), undefined, { [path]: text });
        if (r.refused.length) throw new OperationError({ message: r.refused[0].why, status: 409 });
        if (r.unapplied?.length)
          return { document: described(doc, caller), path, head: headOf(now), partial: true as const, unapplied: r.unapplied };
      }
      return { document: described(doc, caller), path, head: headOf(now) };
    }),
  },
  {
    ...EDITOR_TOOL_SPECS.versions,
    run: legacy(async (args, caller) => {
      const { doc, role } = await Effect.runPromise(findWithRole(caller, args.document, "open"));
      // A version may hold text that its authors removed before they shared the document: for those who may edit only.
      if (!roleMay(role, "edit")) throw new OperationError({ message: EDITORS_READ_VERSIONS, status: 403 });
      // A diff in the document's host: only it knows where this agent's last turn ended.
      if (args.from != null || args.to != null) {
        const { from, to, path, context } = args;
        return Effect.runPromise(runInDocument(caller, doc, "diff_versions", { from, to, path, context }));
      }
      const state = await Effect.runSync(platformOf(caller)).docs.versions(doc, {
        before: typeof args.before == "string" ? args.before : null,
        limit: typeof args.limit == "number" ? args.limit : undefined,
      });
      if (!state) throw new OperationError({ message: "There's no such document.", status: 404 });
      return { ...state, canEdit: true };
    }),
  },
  {
    ...EDITOR_TOOL_SPECS.restore_version,
    run: legacy(async (args, caller) => {
      const doc = await Effect.runPromise(findDocument(caller, args.document, "edit"));
      const path = typeof args.path == "string" && args.path ? args.path : null;
      // A person's restore is theirs; an agent's is its person's, via it ("ada, via their agent").
      const r = await Effect.runSync(platformOf(caller)).docs.restore(doc, String(args.version ?? ""), actOf(caller), path);
      if (!r.ok) throw new OperationError({ message: r.error, status: r.status });
      return { current: r.current, from: r.from, files: r.files };
    }),
  },
]);
