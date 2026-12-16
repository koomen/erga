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
import type { DocumentBehind } from "../platform.ts";
import { EDITORS_READ_VERSIONS } from "../../document/model/content.ts";
import { describeUnapplied } from "../../document/model/merge.ts";
import { addressOf, nameOf } from "../../document/model/names.ts";
import { forgetAddress, forgetDecisions, placeTemplatePage, startingFiles } from "../documents/index.ts";
import { templateById } from "../pages/index.ts";
import { pageAddress, type TreeOp } from "../../document/model/pages.ts";
import { editorsOnly, forReaders, readersFiles } from "../../document/model/editors-only.ts";
import { globToRegExp } from "../../shared/glob.ts";
import { accessOf, cleanFilePath, viewersOf } from "./documents.ts";
import { publishingOf } from "./publishing.ts";
import { HEAD_FIELDS, headOf, withHead, type PageHead } from "../../shared/page-head.ts";
import { EDITOR_TOOL_SPECS, type ToolResult } from "../../contracts/tools/index.ts";
import {
  actOf,
  type Args,
  byContract,
  type Caller,
  described,
  findDocument,
  findWithRole,
  iso,
  isSharedDocument,
  ofDocument,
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
const treeOp = (caller: Caller, ref: unknown, op: TreeOp) =>
  Effect.flatMap(findDocument(caller, ref, "edit"), (doc) => treeIn(caller, doc, op));

/** The same in a document that the caller may edit, found already. */
const treeIn = Effect.fnUntraced(function* (caller: Caller, doc: DocRow, op: TreeOp) {
  const platform = yield* platformOf(caller);
  const r = yield* ofDocument(() => platform.docs.treeOp(doc, op, actOf(caller)));
  if (!r.ok) return yield* new OperationError({ message: r.error, status: r.status });
  return { document: described(doc, caller), entries: r.entries };
});

/** Whether a cp or mv names another document to go to. */
const toOther = (args: Record<string, unknown>) => args.to_document != null && String(args.to_document).trim() != "";

/** The two documents of a cp or mv, as the caller may use them: `document`, and `to_document` (else the same one). */
const endsOf = Effect.fnUntraced(function* (caller: Caller, args: Args, move: boolean) {
  const { doc: src, role } = yield* findWithRole(caller, args.document, move || !toOther(args) ? "edit" : "open");
  const dst = toOther(args) ? yield* findDocument({ ...caller, here: undefined }, args.to_document, "edit") : src;
  return { src, dst, edits: roleMay(role, "edit") };
});

/**
 * cp, and mv into another document: `from` (a file; a folder with everything in it; "." for the whole document) to
 * `to` in `to_document` (else the same one), as an upload writes files: text as an edit, a blob by its ref, so no
 * bytes go through the agent. A file at the destination is replaced (the old one stays in the versions). `to` that
 * ends with "/", or names a folder there, takes it inside. A move then deletes what it copied.
 */
const copyFiles = Effect.fnUntraced(function* (
  caller: Caller,
  args: Args,
  move: boolean,
  { src, dst, edits }: { src: DocRow; dst: DocRow; edits: boolean }
) {
  const platform = yield* platformOf(caller);
  const raw = String(args.from ?? "").trim();
  const from = raw == "." || raw == "./" ? "" : yield* cleanFilePath(raw);
  const all = yield* ofDocument(() => platform.docs.snapshot(src));
  if (!all) return yield* new OperationError({ message: "There's no such document.", status: 404 });
  // (A copy by someone who may only read the source has no file for editors only: document/model/editors-only.ts.)
  const snap = edits ? all : { ...all, files: readersFiles(all.files) };
  const under = Object.keys(snap.files).filter((p) => !from || p == from || p.startsWith(`${from}/`));
  if (!under.length)
    return yield* new OperationError({ message: `There's no file or folder ${raw} in ${described(src, caller).address}.`, status: 404 });
  if (move && dst.id != src.id && under.includes(snap.index))
    return yield* new OperationError({
      message: `${snap.index} is ${described(src, caller).address}'s own page, which can't leave it: cp it instead (then delete_document, if the whole document should go).`,
      status: 400,
    });
  const there = dst.id == src.id ? Object.keys(snap.files) : yield* ofDocument(() => platform.docs.paths(dst));
  const rawTo = String(args.to ?? "").trim();
  const toDir = rawTo == "." || rawTo == "./" ? "" : rawTo.endsWith("/") ? yield* cleanFilePath(rawTo) : null;
  const named = toDir == null ? yield* cleanFilePath(rawTo) : null;
  const into = toDir ?? (named != null && there.some((p) => p.startsWith(`${named}/`)) ? named : null);
  const name = from.split("/").pop() ?? "";
  const target = into == null ? named! : [into, name].filter(Boolean).join("/");
  if (dst.id == src.id && (target == from || (from && target.startsWith(`${from}/`)) || !from))
    return yield* new OperationError({ message: `${raw} can't be copied onto itself, or into itself.`, status: 400 });
  const files = Object.fromEntries(
    under.map((p) => [[target, p.slice(from.length).replace(/^\//, "")].filter(Boolean).join("/"), snap.files[p]])
  );
  const by = actOf(caller);
  const r = yield* ofDocument(() => platform.docs.write(dst, files, [], by));
  const removed =
    move && !r.refused.length && !r.unapplied?.length ? (yield* ofDocument(() => platform.docs.write(src, {}, under, by))).removed : [];
  // A folder that moved goes whole, empty folders in it too.
  if (move && removed.length && !Object.hasOwn(snap.files, from))
    yield* ofDocument(() => platform.docs.treeOp(src, { op: "delete", path: from }, by));
  return {
    from: described(src, caller),
    to: described(dst, caller),
    written: r.written,
    replaced: r.written.filter((p) => there.includes(p)),
    ...(r.refused.length ? { refused: r.refused } : {}),
    ...(r.unapplied?.length ? { partial: true as const, unapplied: r.unapplied, note: describeUnapplied(r.unapplied) } : {}),
    ...(move ? { removed } : {}),
  };
});

/**
 * new with a template: the template's one page at `path` in a document the caller may edit, its files beside it
 * (server/documents/template-page.ts). The template is a built-in one by its id, a standard template, or a document
 * the caller may open: a copy gives them nothing they could not read already. A token of one document takes built-in
 * ones, and its own document.
 */
const pageFromTemplate = Effect.fnUntraced(function* (caller: Caller, ref: unknown, path: string, named: string) {
  const doc = yield* findDocument(caller, ref, "edit");
  const platform = yield* platformOf(caller);
  const builtIn = templateById(named);
  let from: string | null = null;
  if (!builtIn) {
    const standard = caller.who.onlyDoc == null && (yield* Effect.promise(() => caller.dir.lists.isStandard(named)));
    if (standard) from = named;
    else {
      const found = yield* Effect.mapError(
        findDocument({ ...caller, here: undefined }, named, "open"),
        (e) =>
          new OperationError({
            message: `There's no template "${named}" you can use: list_documents with templates lists them.`,
            status: e.status == 403 ? 403 : 404,
          })
      );
      from = found.id;
    }
  }
  const [start, tree] = yield* Effect.all(
    [ofDocument(() => startingFiles(platform, from, caller.who, builtIn)), ofDocument(() => platform.docs.tree(doc))],
    { concurrency: "unbounded" }
  );
  if (!start) return yield* new OperationError({ message: `There's nothing in the template "${named}" to copy.`, status: 404 });
  if (!tree) return yield* new OperationError({ message: "There's no such document.", status: 404 });
  if (tree.single)
    return yield* new OperationError({ message: "This document is a single file from disk: it can't hold other pages.", status: 403 });
  const placed = placeTemplatePage(start, path, tree.entries);
  if (!placed.ok) return yield* new OperationError({ message: placed.error, status: placed.status });
  const r = yield* ofDocument(() => platform.docs.write(doc, placed.files, [], actOf(caller)));
  if (r.refused.length) return yield* new OperationError({ message: `${r.refused[0].path}: ${r.refused[0].why}`, status: 409 });
  const after = yield* ofDocument(() => platform.docs.tree(doc));
  return {
    document: described(doc, caller),
    entries: after?.entries ?? tree.entries,
    made: Object.keys(placed.files),
    ...(Object.keys(placed.renamed).length ? { renamed: placed.renamed } : {}),
  };
});

export const EDITOR_OPERATIONS = byContract([
  {
    ...EDITOR_TOOL_SPECS.ls,
    run: Effect.fnUntraced(function* (args: Args, caller: Caller): Effect.fn.Return<ToolResult<"ls">, OperationError | DocumentBehind> {
      if (isSharedDocument(args.document)) return yield* lsShared(args, caller);
      // What the caller may do comes with the document's row. The rest is asked at the same time, never one after another:
      // a page asks this as it opens (tests/unit/agents/editor-operations.test.ts counts the trips to the database).
      const { doc, role, shares: owner } = yield* findWithRole(caller, args.document, "open");
      const platform = yield* platformOf(caller);
      const edits = roleMay(role, "edit");
      const [tree, list, publishing, access] = yield* Effect.all(
        [
          ofDocument(() => platform.docs.tree(doc)),
          ofDocument(() => platform.docs.files(doc)),
          edits ? publishingOf(caller, doc) : Effect.succeed(null),
          Effect.promise(async () => (owner ? accessOf(caller, doc) : edits ? viewersOf(caller, doc) : null)),
        ],
        { concurrency: "unbounded" }
      );
      const canEdit = !tree?.single && edits;
      if (!tree || !list) return yield* new OperationError({ message: "There's no such document.", status: 404 });
      // (Who may only read lists no file for editors only: document/model/editors-only.ts.)
      const shown = edits ? tree.entries : forReaders(tree.entries, (e) => e.path);
      const trimmed = typeof args.path == "string" ? args.path.trim() : "";
      const raw = !trimmed || trimmed == "." || trimmed == "./" || /^\/+$/.test(trimmed) ? "" : trimmed.replace(/^\.\/+|^\/+|\/+$/g, "");
      const dir = raw ? `${yield* cleanFilePath(raw)}/` : "";
      if (dir && !shown.some((e) => e.path.startsWith(dir) || (e.type == "folder" && e.path == dir.slice(0, -1))))
        return yield* new OperationError({ message: `There's no folder ${dir.slice(0, -1)}.`, status: 404 });
      const only = typeof args.glob == "string" && args.glob ? globToRegExp(args.glob) : null;
      const stats = new Map(list.files.map((f) => [f.path, f]));
      const home = nameOf(doc).address;
      const entries = shown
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
        moved: edits ? tree.moved : tree.moved.filter((m) => !editorsOnly(m.from) && !editorsOnly(m.to)),
      };
    }),
  },
  {
    ...EDITOR_TOOL_SPECS.rename_document,
    run: Effect.fnUntraced(function* (
      args: Args,
      caller: Caller
    ): Effect.fn.Return<ToolResult<"rename_document">, OperationError | DocumentBehind> {
      if (args.title === undefined && args.slug === undefined)
        return yield* new OperationError({ message: "Give a title, a slug, or both.", status: 400 });
      const doc = yield* findDocument(caller, args.document, "rename");
      const patch = {
        ...(typeof args.title == "string" ? { title: args.title } : {}),
        ...(typeof args.slug == "string" ? { slug: args.slug } : {}),
      };
      // Through the document's host, so its open tabs follow.
      const platform = yield* platformOf(caller);
      const oldAddress = addressOf(doc);
      const r = yield* ofDocument(() => platform.docs.rename(doc, personOf(caller), patch));
      if (!r.ok) return yield* new OperationError({ message: r.error, status: 409 });
      yield* Effect.promise(() => forgetDecisions(doc.id, platform, { origin: caller.origin, address: oldAddress, who: caller.who }));
      if (r.name.address != oldAddress)
        yield* Effect.promise(() => forgetAddress(r.name.address, platform, { origin: caller.origin, who: caller.who }));
      return named(r.name, caller);
    }),
  },
  {
    ...EDITOR_TOOL_SPECS.new,
    run: (args: Args, caller: Caller): Effect.Effect<ToolResult<"new">, OperationError | DocumentBehind> => {
      const path = String(args.path ?? "").trim();
      const template = typeof args.template == "string" ? args.template.trim() : "";
      if (template && template != "blank") return pageFromTemplate(caller, args.document, path, template);
      return treeOp(
        caller,
        args.document,
        path.endsWith("/") ? { op: "new_folder", path: path.replace(/\/+$/, "") } : { op: "new_page", path }
      );
    },
  },
  {
    ...EDITOR_TOOL_SPECS.mv,
    run: Effect.fnUntraced(function* (args: Args, caller: Caller): Effect.fn.Return<ToolResult<"mv">, OperationError | DocumentBehind> {
      const ends = yield* endsOf(caller, args, true);
      // (No other document, or its own named as the other one: a move inside it.)
      return ends.dst.id != ends.src.id
        ? yield* copyFiles(caller, args, true, ends)
        : yield* treeIn(caller, ends.src, { op: "move", from: String(args.from ?? ""), to: String(args.to ?? "") });
    }),
  },
  {
    ...EDITOR_TOOL_SPECS.cp,
    run: (args: Args, caller: Caller): Effect.Effect<ToolResult<"cp">, OperationError | DocumentBehind> =>
      isSharedDocument(args.document)
        ? copyShared(args, caller)
        : Effect.flatMap(endsOf(caller, args, false), (ends) => copyFiles(caller, args, false, ends)),
  },
  {
    ...EDITOR_TOOL_SPECS.rm,
    run: (args: Args, caller: Caller): Effect.Effect<ToolResult<"rm">, OperationError | DocumentBehind> =>
      treeOp(caller, args.document, { op: "delete", path: String(args.path ?? "") }),
  },
  {
    ...EDITOR_TOOL_SPECS.set_head,
    run: Effect.fnUntraced(function* (
      args: Args,
      caller: Caller
    ): Effect.fn.Return<ToolResult<"set_head">, OperationError | DocumentBehind> {
      const doc = yield* findDocument(caller, args.document, "edit");
      const changes: PageHead = {};
      for (const f of HEAD_FIELDS) if (typeof args[f] == "string") changes[f] = args[f];
      if (!Object.keys(changes).length)
        return yield* new OperationError({ message: "Give at least one of title, description, icon and image.", status: 400 });
      const platform = yield* platformOf(caller);
      const snap = yield* ofDocument(() => platform.docs.snapshot(doc));
      if (!snap) return yield* new OperationError({ message: "There's no such document.", status: 404 });
      const path = typeof args.path == "string" && args.path.trim() ? yield* cleanFilePath(args.path) : snap.index;
      const text = snap.files[path];
      if (!/\.html?$/i.test(path) || typeof text != "string")
        return yield* new OperationError({
          message: `${path} isn't a page of ${described(doc, caller).address}: only a page has these.`,
          status: 404,
        });
      // The page's <head> as it should be: only its differences reach the room, as an edit (open editors show it).
      const now = withHead(text, changes);
      if (now != text) {
        const r = yield* ofDocument(() => platform.docs.write(doc, { [path]: now }, [], actOf(caller), undefined, { [path]: text }));
        if (r.refused.length) return yield* new OperationError({ message: r.refused[0].why, status: 409 });
        if (r.unapplied?.length)
          return { document: described(doc, caller), path, head: headOf(now), partial: true as const, unapplied: r.unapplied };
      }
      return { document: described(doc, caller), path, head: headOf(now) };
    }),
  },
  {
    ...EDITOR_TOOL_SPECS.versions,
    run: Effect.fnUntraced(function* (
      args: Args,
      caller: Caller
    ): Effect.fn.Return<ToolResult<"versions">, OperationError | DocumentBehind> {
      const { doc, role } = yield* findWithRole(caller, args.document, "open");
      // A version may hold text that its authors removed before they shared the document: for those who may edit only.
      if (!roleMay(role, "edit")) return yield* new OperationError({ message: EDITORS_READ_VERSIONS, status: 403 });
      // A diff in the document's host: only it knows where this agent's last turn ended.
      if (args.from != null || args.to != null) {
        const { from, to, path, context } = args;
        return yield* runInDocument(caller, doc, "diff_versions", { from, to, path, context });
      }
      const platform = yield* platformOf(caller);
      const state = yield* ofDocument(() =>
        platform.docs.versions(doc, {
          before: typeof args.before == "string" ? args.before : null,
          limit: typeof args.limit == "number" ? args.limit : undefined,
        })
      );
      if (!state) return yield* new OperationError({ message: "There's no such document.", status: 404 });
      return { ...state, canEdit: true };
    }),
  },
  {
    ...EDITOR_TOOL_SPECS.restore_version,
    run: Effect.fnUntraced(function* (
      args: Args,
      caller: Caller
    ): Effect.fn.Return<ToolResult<"restore_version">, OperationError | DocumentBehind> {
      const doc = yield* findDocument(caller, args.document, "edit");
      const path = typeof args.path == "string" && args.path ? args.path : null;
      const platform = yield* platformOf(caller);
      // A person's restore is theirs; an agent's is its person's, via it ("ada, via their agent").
      const r = yield* ofDocument(() => platform.docs.restore(doc, String(args.version ?? ""), actOf(caller), path));
      if (!r.ok) return yield* new OperationError({ message: r.error, status: r.status });
      return { current: r.current, from: r.from, files: r.files };
    }),
  },
]);
