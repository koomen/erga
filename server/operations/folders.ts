// Folders on a person's Documents list (server/directory/folders.ts has the rules): putting a document in one and
// taking it out, making, renaming, deleting and leaving one, and sharing one with people by name. The page's rows call
// these (client/common/doc-folders.ts), and a person's agent has them in its documents tool. None is for a document
// token: a folder is of the whole list.

import * as Effect from "effect/Effect";
import type { DocRow, Folder, Grant, NotAllowed, NotFound, Permission, Settled } from "../directory/index.ts";
import { forgetDecisions } from "../documents/index.ts";
import { addressOf } from "../../document/model/names.ts";
import { DOCUMENT_TOOL_SPECS, type ToolResult } from "../../contracts/tools/index.ts";
import { type Args, byContract, type Caller, described, findDocument, OperationError, said } from "./operation.ts";

/** One of the caller's folders, by its name or its id. */
export const folderOf = (caller: Caller, ref: unknown): Effect.Effect<Folder, OperationError> =>
  Effect.flatMap(
    Effect.promise(() => caller.dir.folders.find(caller.who.login, ref)),
    (f) => (f ? Effect.succeed(f) : Effect.fail(new OperationError({ message: `You have no folder ${said(ref)}.`, status: 404 })))
  );

/** A folder's change wrote these documents' permissions: what was decided about each is forgotten, as after a share. */
const forget = (caller: Caller, settled: Settled[]) =>
  Effect.forEach(
    settled,
    (s) =>
      Effect.promise(async () => {
        const doc = await caller.dir.get(s.id);
        if (doc)
          await forgetDecisions(s.id, caller.platform, {
            origin: caller.origin,
            address: addressOf(doc),
            who: caller.who,
            logins: s.logins,
          });
      }),
    { concurrency: 8, discard: true }
  );

/**
 * A document's shares as its Share dialog has them (accessOf): `permissions`, the document's own, and `folder`, what
 * the shared folder it is in gives beside them (none: it is in no shared folder).
 */
export async function sharesOf(caller: Caller, doc: DocRow) {
  const [all, part] = await Promise.all([caller.dir.permissions(doc.id), caller.dir.folders.part(doc)]);
  if (!part) return { permissions: all };
  const own = (p: Permission) => (Object.hasOwn(part.own, p.login) ? part.own[p.login] : p.role);
  return {
    permissions: all.flatMap((p) => (own(p) ? [{ ...p, role: own(p)! }] : [])),
    folder: {
      id: part.id,
      name: part.name,
      owner: part.owner,
      yours: part.owner == caller.who.login.toLowerCase(),
      people: part.people,
    },
  };
}

export const FOLDER_OPERATIONS = byContract([
  {
    ...DOCUMENT_TOOL_SPECS.move_document,
    run: Effect.fnUntraced(function* (
      args: Args,
      caller: Caller
    ): Effect.fn.Return<ToolResult<"move_document">, OperationError | NotAllowed> {
      const { dir, who } = caller;
      const doc = yield* findDocument(caller, args.document, "open");
      const out = args.take_out === true;
      // (Left out, it is no move out of the folder: that may end what a shared folder gives.)
      if (!out && typeof args.folder != "string")
        return yield* new OperationError({ message: 'Give the folder ("": out of its folder), or take_out.', status: 400 });
      const named = !out && !!String(args.folder).trim();
      // A name is a folder of their own, never someone else's; one that no folder of theirs has is a new one, made
      // once the move may be (so a refusal leaves none behind).
      const found = named ? yield* Effect.promise(() => dir.folders.find(who.login, args.folder, true)) : null;
      const { from, to, settled } = yield* dir.folders.move(who, doc, found ?? (named ? String(args.folder) : null), out);
      yield* forget(caller, settled);
      return { moved: described(doc, caller), folder: to, from };
    }),
  },
  {
    ...DOCUMENT_TOOL_SPECS.set_folder,
    run: Effect.fnUntraced(function* (args: Args, caller: Caller): Effect.fn.Return<ToolResult<"set_folder">, OperationError | NotAllowed> {
      const { dir, who } = caller;
      const ends = args.delete === true || args.leave === true;
      if (args.folder == null)
        return ends
          ? yield* new OperationError({ message: "Name the folder to delete or leave.", status: 400 })
          : { folder: yield* dir.folders.make(who, args.name) };
      const f = yield* folderOf(caller, args.folder);
      if (ends) {
        yield* forget(caller, yield* args.delete === true ? dir.folders.remove(who, f) : dir.folders.leave(who, f));
        return args.delete === true ? { deleted: f.name } : { left: f.name };
      }
      if (args.name == null) return yield* new OperationError({ message: "Give the folder's new name, delete or leave.", status: 400 });
      return { folder: yield* dir.folders.rename(who, f, args.name) };
    }),
  },
  {
    ...DOCUMENT_TOOL_SPECS.share_folder,
    // (Letting someone sign in, as share_document's add_user: an agent asks its person first.)
    asks: (args) =>
      args.add_user === true ? `Let ${said(args.login)} sign in to this server, and share the folder ${said(args.folder)} with them` : null,
    run: Effect.fnUntraced(function* (
      args: Args,
      caller: Caller
    ): Effect.fn.Return<ToolResult<"share_folder">, OperationError | NotAllowed | NotFound> {
      const f = yield* folderOf(caller, args.folder);
      const role = args.role == "none" ? null : (args.role as Grant);
      const { folder, settled } = yield* caller.dir.folders.share(caller.who, f, args.login, role, {
        takeOut: args.take_out === true,
        add: args.add_user === true,
      });
      yield* forget(caller, settled);
      return { folder };
    }),
  },
]);
