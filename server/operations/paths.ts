// The paths that an agent gives for a document's files, checked: one file's, a folder's (ls), and where a cp or mv puts
// each file.

import * as Effect from "effect/Effect";
import { cleanRel } from "../../document/model/pages.ts";
import { OperationError } from "./operation.ts";

/** A file's path as a caller gives it, inside the document. */
export function cleanFilePath(p: string): Effect.Effect<string, OperationError> {
  const rel = cleanRel(p);
  return rel
    ? Effect.succeed(rel)
    : Effect.fail(
        new OperationError({
          message: `"${p}" isn't a path inside the document (no "..", no hidden files or node_modules).`,
          status: 400,
        })
      );
}

/** A folder as ls names it, its slash at its end; "" for the document's own ("", "." or "/"). */
export const folderOf = Effect.fnUntraced(function* (given: unknown) {
  const path = typeof given == "string" ? given.trim() : "";
  const name = path == "." ? "" : path.replace(/^\.\/+|^\/+|\/+$/g, "");
  return name ? `${yield* cleanFilePath(name)}/` : "";
});

/** The files that a cp or mv takes, as it names them: a file, a folder, or everything ("" for "."). */
export const sourceOf = (from: string) => (from == "." || from == "./" ? Effect.succeed("") : cleanFilePath(from));

/**
 * Where a cp or mv of `from` (sourceOf's) puts each file, in a document that has the files `there`: `to`, or inside
 * `to` when it ends with "/" or names a folder there.
 */
export const destinationOf = Effect.fnUntraced(function* (from: string, to: string, there: string[]) {
  const root = to == "." || to == "./";
  const named = root ? "" : yield* cleanFilePath(to);
  const inside = root || to.endsWith("/") || there.some((p) => p.startsWith(`${named}/`));
  const target = inside ? [named, from.split("/").pop()].filter(Boolean).join("/") : named;
  return { target, of: (path: string) => [target, path.slice(from.length).replace(/^\//, "")].filter(Boolean).join("/") };
});
