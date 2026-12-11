// Where the bridge keeps a document's folder and its record of the last sync, under its home.

import { join } from "node:path";

const safeSeg = (raw: string, fallback: string): string => {
  const clean = raw.replace(/[^a-zA-Z0-9._-]+/g, "_");
  return !clean || clean == "." || clean == ".." ? fallback : clean;
};

/** A document's own folder under `root`: <host>/<owner>/<slug>, in names that are safe on disk. */
function docPath(root: string, origin: string, owner: string, slug: string): string {
  const host = safeSeg(new URL(origin).host, "host");
  const safeOwner = safeSeg(owner, "doc");
  const safeSlug = safeSeg(slug, "untitled");
  return join(root, host, safeOwner, safeSlug);
}

/** Computes the managed local directory path for an Erga document. */
export const managedDocDir = (home: string, origin: string, owner: string, slug: string) =>
  docPath(join(home, "docs"), origin, owner, slug);

/** Where the bridge keeps what it last synced of a document's folder (YjsSyncOptions.base): in its state, never in the folder. */
export const managedBaseDir = (home: string, origin: string, owner: string, slug: string) =>
  docPath(join(home, "state", "synced"), origin, owner, slug);
