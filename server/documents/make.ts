// New documents: what /new and /scratch do, and makeDoc, which every way to make a document ends in (the operation
// create_document and the default homepage's seed too).

import * as Effect from "effect/Effect";
import type { FileData } from "../../document/life/document.ts";
import { pageCount, documentTitle } from "../../document/model/pages.ts";
import { readersFiles } from "../../document/model/editors-only.ts";
import { type DocRow, ID, newDocId, type Who } from "../directory/index.ts";
import { addressOf, UNTITLED } from "../../document/model/names.ts";
import { type Platform, whoOf } from "../platform.ts";
import { confirmAction, fromThisSite, link, page, signInFirst, type Template, templateById, TEMPLATES, withEdit } from "../pages/index.ts";
import { call, ctx, redirect } from "../http.ts";
import { forgetAddress } from "./view.ts";
import { ownIcon } from "../../shared/page-head.ts";

/** A template's starting files (server/pages/templates.ts: a folder under templates/) and its page; null if this server hasn't them. */
export async function templateFiles(
  platform: Platform,
  template: Template
): Promise<{ files: Record<string, string | Uint8Array>; index: string } | null> {
  const files = await platform.templates(template.files);
  if (!files) return null;
  const index = files["index.html"] != null ? "index.html" : null;
  return index ? { files: { ...files }, index } : null;
}

/**
 * What a new document starts from: a copy of another document by id (one `who` may open, or a standard template), or a template's files
 * (server/pages/templates.ts; the first, a blank page, by default). Null if there's nothing there to copy.
 */
export async function startingFiles(
  platform: Platform,
  from: string | null,
  who?: Who,
  template?: Template
): Promise<{ files: Record<string, FileData>; index: string; starterTemplate: string | null } | null> {
  if (!from) {
    const chosen = template ?? TEMPLATES[0];
    const start = await templateFiles(platform, chosen);
    return start ? { ...start, starterTemplate: chosen.id } : null;
  }
  const doc = ID.test(from) && who ? await platform.directory.get(from) : null;
  // A standard template is anyone's to copy (server/directory/lists.ts); any other document, theirs to open.
  if (!doc || !who || !((await platform.directory.lists.isStandard(doc.id)) || (await platform.directory.may(who, "open", doc))))
    return null;
  const snap = await platform.docs.snapshot(doc);
  if (!snap) return null;
  // (A copy by someone who may not edit the document has no file for editors only: document/model/editors-only.ts.)
  const files = (await platform.directory.may(who, "edit", doc)) ? snap.files : readersFiles(snap.files);
  return { ...snap, files, starterTemplate: doc.starterTemplate };
}

/** A new document for the signed-in person, at /<login>/<id>: blank, from a template (?template=<id>, server/pages/templates.ts), or a copy of a document (?from=<id>). */
export const newDoc = Effect.gen(function* () {
  const { request, url, platform } = yield* ctx;
  const session = yield* call(() => platform.sessionOf(request));
  const params = url.searchParams;
  if (!session) return signInFirst(`/new${params.size ? `?${params}` : ""}`);
  if (session.onlyDoc != null) return page("One document only", "This token is for one document: it can't make others.", 403);
  const named = params.get("template");
  const template = named ? templateById(named) : undefined;
  if (named && !template)
    return page("No such template", 'There\'s no template by that name. <a href="/new">Make a blank document</a>.', 404);
  // Another site may not make documents for you (nor an unconfirmed sign-in on the way back from GitHub).
  if (!fromThisSite(request, url)) {
    return confirmAction(
      "New document",
      params.get("from") ? "Make your copy of this page" : template ? `Make a new document: ${template.name}` : "Make a new document",
      `/new${url.search}`
    );
  }
  const wanted = params.get("id");
  const from = params.get("from");
  const start = yield* call(() => startingFiles(platform, from, whoOf(session), template));
  if (!start) return page("Nothing to copy", 'There\'s no document here you can copy. <a href="/new">Make a blank document</a>.', 404);
  const files = start.files,
    index = start.index;
  // Local development may name the document (the test suite wants "test" in its address),
  // and say how soon it goes if nobody edits it (?unedited=<ms>, for tests/e2e/documents/list.e2e.ts).
  const dev = platform.dev(url);
  const unedited = (dev && Number(params.get("unedited"))) || undefined;
  const id = wanted && dev && ID.test(wanted) ? wanted : undefined;
  const made = yield* call(() =>
    makeDoc(platform, session.login.toLowerCase(), files, {
      id,
      unedited,
      index,
      starterTemplate: start.starterTemplate,
      origin: url.origin,
      who: whoOf(session),
    })
  );
  if (made) return redirect(withEdit(link(addressOf(made), session)));
  return page("Couldn't make a document", 'Something went wrong picking an address. <a href="/new">Try again</a>.', 500);
});

/**
 * /scratch: a new blank scratch document for the signed-in person, opened in the editor at its random address. It isn't
 * on their list, and it goes delete_docs_after_hours after it's made (never, if that's never) unless they save it (save_document).
 */
export const scratchDoc = Effect.gen(function* () {
  const { request, url, platform } = yield* ctx;
  const session = yield* call(() => platform.sessionOf(request));
  if (!session) return signInFirst("/scratch");
  if (session.onlyDoc != null) return page("One document only", "This token is for one document: it can't make others.", 403);
  if (!fromThisSite(request, url)) return confirmAction("Scratch document", "Make a scratch document", `/scratch${url.search}`);
  const start = yield* call(() => startingFiles(platform, null));
  if (!start) return page("Couldn't make a document", "This server has no blank page to start from.", 500);
  // Local development may say how soon it goes (?unedited=<ms>), to test it.
  const unedited = (platform.dev(url) && Number(url.searchParams.get("unedited"))) || undefined;
  const made = yield* call(() =>
    makeDoc(platform, session.login.toLowerCase(), start.files, {
      index: start.index,
      starterTemplate: start.starterTemplate,
      scratch: true,
      unedited,
      origin: url.origin,
      who: whoOf(session),
    })
  );
  if (made) return redirect(withEdit(link(addressOf(made), session)));
  return page("Couldn't make a document", 'Something went wrong picking an address. <a href="/scratch">Try again</a>.', 500);
});

const HOUR = 60 * 60 * 1000;

/**
 * Makes a document from a template's files: its row in the directory (titled
 * by the template's heading, its slug following that), then its host. Its id
 * is a new random one: when that is taken, another, five times at most. Null
 * if none was free, or if the one id asked for (`opts.id`) is taken.
 */
export async function makeDoc(
  platform: Platform,
  owner: string,
  files: Record<string, FileData>,
  opts: MakeOptions
): Promise<DocRow | null> {
  const created = Date.now();
  // An uploaded one has been edited already (its files are someone's work): it never expires.
  // Nor does any when the server's delete_docs_after_hours is never (null).
  // A scratch one goes then too, edited or not, uploaded or not.
  const kept = opts.uploaded && !opts.scratch;
  const hours = kept || opts.unedited ? null : await platform.directory.config.get("delete_docs_after_hours");
  const expires = kept ? null : opts.unedited ? created + opts.unedited : hours == null ? null : created + hours * HOUR;
  const index = opts.index ?? "index.html";
  const read = (path: string) => {
    const file = files[path];
    return typeof file == "string" ? file : file instanceof Uint8Array ? new TextDecoder().decode(file) : null;
  };
  for (let tries = 0; tries < (opts.id ? 1 : 5); tries++) {
    const id = opts.id ?? newDocId();
    const { doc, added } = await platform.directory.add({
      id,
      owner,
      pages: pageCount(Object.keys(files)),
      ...(opts.title?.trim() ? { title: opts.title, titleSet: true } : { title: documentTitle(read(index) ?? "", read) ?? UNTITLED }),
      // A scratch one's address is its random id until it's saved (save_document); the default homepage's, until it takes /_home.
      ...(opts.scratch || opts.atId ? { slug: id, slugSet: true } : opts.slug?.trim() ? { slug: opts.slug, slugSet: true } : {}),
      ...(opts.scratch ? { scratch: true } : {}),
      ...(opts.starterTemplate !== undefined ? { starterTemplate: opts.starterTemplate } : {}),
      // (A copy starts with the icon of what it was copied from: its page's head says it.)
      icon: ownIcon(read(index) ?? "", index),
      created,
      expires,
      ...(opts.uploaded ? { modified: created } : {}),
    });
    if (!added) continue;
    if (
      await platform.docs.create(doc, files, index, {
        expires,
        ...(opts.uploaded ? { modified: created } : {}),
        ...(opts.scratch ? { scratch: true } : {}),
      })
    ) {
      await forgetAddress(addressOf(doc), platform, { origin: opts.origin, who: opts.who });
      return doc;
    }
    // A host by that name was there already (one whose row went): leave it, and try another id.
    await platform.directory.remove(id);
  }
  return null;
}

export interface MakeOptions {
  /** The one id it may have (local development's tests name it); a new random one if not given. */
  id?: string;
  /** How soon it goes if nobody edits it, in ms (local development's tests). */
  unedited?: number;
  /** Its page (index.html if not given). */
  index?: string;
  /** The built-in starter template id this document was made from (or null for custom uploads). */
  starterTemplate?: string | null;
  /** A title (set: it won't follow the page's heading) and slug (set: it won't follow the title). */
  title?: string;
  slug?: string;
  /** Its slug is its id (the default homepage, until it takes its address). */
  atId?: boolean;
  /** Made from someone's files (the server's API): counts as edited, so it never expires. */
  uploaded?: boolean;
  /** A scratch document: off the list, its address its id, and gone delete_docs_after_hours after it's made, edited or not. */
  scratch?: boolean;
  /** Caller origin and identity, so stale edge-cached view decisions at the new document's address are evicted. */
  origin?: string;
  who?: Who;
}
