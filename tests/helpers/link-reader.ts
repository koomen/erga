// A browser where nobody is signed in that opened a document by its share link (server/documents/link-reader.ts): the
// only way to read a document signed out at the server's own address.

import * as Effect from "effect/Effect";
import { documentRoutes } from "../../server/documents/index.ts";
import { respond } from "../../server/http.ts";
import type { Platform } from "../../server/platform.ts";

/**
 * The Cookie header of such a browser for `owner`'s document `id`, at `origin`: `admin` lets links open signed out,
 * the owner turns the link on, and POST /s/ gives the cookie (the platform's session must be nobody's then).
 */
export async function linkReader(platform: Platform, origin: string, id: string, owner: string, admin: string): Promise<string> {
  const dir = platform.directory;
  await Effect.runPromise(dir.config.set({ login: admin, admin: true }, "public_sharing", true));
  await Effect.runPromise(dir.config.set({ login: admin, admin: true }, "signed_out_links", true));
  await Effect.runPromise(dir.share({ login: owner }, id, "/s", "viewer"));
  const opened = await respond(
    documentRoutes,
    new Request(`${origin}/s/`, { method: "POST", headers: { Origin: origin }, body: (await dir.links.token(id))! }),
    platform
  );
  if (opened.status != 200) throw new Error(`POST /s/ answered ${opened.status}: ${await opened.text()}`);
  return opened.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}
