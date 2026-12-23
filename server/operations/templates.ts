// The templates that list_documents lists (templates: true): the built-in ones, the server's standard ones that are
// documents, and the caller's own.

import * as Effect from "effect/Effect";
import type { DocRow } from "../directory/index.ts";
import { templateFiles } from "../documents/index.ts";
import { TEMPLATES } from "../pages/index.ts";
import { pageCount } from "../../document/model/pages.ts";
import { type Caller, ofDocument, platformOf } from "./operation.ts";

/**
 * The templates that are documents: the server's standard ones, which everyone has, then the caller's own that they may
 * open now and that are no standard one. Each with its page's description as it is: a template is live.
 */
export const templatesOf = Effect.fnUntraced(function* <T>(caller: Caller, named: (d: DocRow) => T) {
  const { dir, who } = caller;
  const platform = yield* platformOf(caller);
  const [standard, own, off] = yield* Effect.promise(() =>
    Promise.all([dir.lists.standard(), dir.lists.templates(who.login), dir.config.get("templates_off")])
  );
  // The built-in ones first, as New's dialog has them (but those an admin took off), each with how many pages it has.
  const builtIn = yield* Effect.forEach(
    TEMPLATES.filter((t) => !off.includes(t.id)),
    (t) =>
      Effect.map(
        Effect.promise(() => templateFiles(platform, t)),
        (start) => ({
          id: t.id,
          title: t.name,
          description: t.description,
          standard: true as const,
          builtIn: true as const,
          pages: start ? pageCount(Object.keys(start.files)) : 0,
        })
      ),
    { concurrency: "unbounded" }
  );
  const ids = new Set(standard.map((d) => d.id));
  const mine = yield* Effect.promise(() =>
    Promise.all(own.map(async (d) => (!ids.has(d.id) && (await dir.may(who, "open", d)) ? [d] : [])))
  );
  const docs = yield* Effect.forEach(
    [...standard, ...mine.flat()],
    Effect.fnUntraced(function* (d) {
      // (anyone: a standard template's description is for those who may not open the document too.)
      const view = yield* ofDocument(() => platform.docs.view(d.id, who, { page: "", anyone: ids.has(d.id) }));
      const description = view?.head?.description;
      return {
        ...named(d),
        ...(description ? { description } : {}),
        ...(ids.has(d.id) ? { standard: true as const } : {}),
        ...(d.pages != null ? { pages: d.pages } : {}),
      };
    }),
    { concurrency: "unbounded" }
  );
  return [...builtIn, ...docs];
});
