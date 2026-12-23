// What a new document can start from: the templates Documents' New offers, and /new?template=<id>
// makes. A template is a folder of the repo, templates/<name>/: its starting files (index.html and the text files
// beside it, which the Worker reads as text), and template.json, which says what the picker shows ({id, name,
// description, icon, order}). The build lists them (client/build.ts, templates): a new template is a new folder, and no
// code names it. The starting files are no part of the Worker's code: the build writes them all to the static files'
// templates.json (not served), which the server reads when it makes a document (templatesOf): they grow without
// slowing the Worker's start (tests/unit/deploy/deploy.test.ts). templates/shared is no template: its files are the parts every Erga gives out at /erga/ (shared.ts).

import { esc } from "../../shared/html.ts";
import { inlineStyle } from "./inline.ts";
import { staticJson } from "./assets.ts";
import { TEMPLATES as BUILT, TEMPLATE_GUIDES, TEXT_EDITOR_GUIDE } from "../../.build/inline-code.ts";
import type { GuideBundle } from "../../shared/instructions.ts";
import type { Platform } from "../platform.ts";

/** Built instruction bundle: the text-editor rules (templates/AGENTS.md) and each template's guide (templates/<folder>/AGENTS.md). */
export const GUIDE_BUNDLE: GuideBundle = {
  textEditorGuide: TEXT_EDITOR_GUIDE,
  templateGuides: TEMPLATE_GUIDES,
};

/** A template: what the picker shows, and the files a new document starts with. */
export interface Template {
  /** Its name in /new?template=<id>: lowercase letters, digits and dashes. Never changes once it's out (links name it). */
  id: string;
  /** What the picker calls it. */
  name: string;
  /** A line under its name. */
  description: string;
  /** Its drawing on the documents list, before a document made from it: the inside of an <svg viewBox="0 0 24 24">. */
  icon: string;
  /** The starting document: its folder's name under templates/, copied whole (text files only), whose page is its index.html. */
  files: string;
}

/** The templates, in the picker's order. The first is what /new makes when no template is named. */
export const TEMPLATES: Template[] = BUILT;

/** Where the build puts the templates' starting files, by folder then path, in the static files. */
export const TEMPLATE_FILES = "/templates.json";

type Files = Record<string, Record<string, string>>;
let kept: Files | null = null;

/**
 * The templates' starting files, by folder then path ("doc" → { "index.html": "..." }), from the static files; null
 * when they lack them (the client isn't built). Kept for the isolate where a deploy named the release (its files
 * never change under it); in local development, where the build runs again under the server, read each time.
 */
export async function templatesOf(platform: Pick<Platform, "assets" | "deploy">): Promise<Files | null> {
  if (kept) return kept;
  const files = await staticJson<Files>(platform, TEMPLATE_FILES);
  if (files && platform.deploy?.version) kept = files;
  return files;
}

export const templateById = (id: string | null | undefined): Template | undefined => TEMPLATES.find((t) => t.id == id);

export const PLUS = `<svg viewBox="0 0 24 24" aria-hidden="true"><g transform="translate(12 12) scale(1.1538) translate(-12 -12)" stroke-width="1.3867"><path d="M12 5.5v13M5.5 12h13"/></g></svg>`;

/**
 * Documents' New: the + with a word beside it (`label`), in the look of the controls it sits with (`cls`: the page's
 * pill). It is the one way to a new document: the bars have no + (Pete never used it).
 */
export const newDocButton = (cls: string, label = "") =>
  `<button type="button" class="${cls} erga-new-btn" aria-label="New document"${label ? "" : ` data-tip="New document"`} aria-haspopup="dialog" aria-controls="erga-new-dialog">${PLUS}${esc(label)}</button>`;

/**
 * New's dialog, on Documents: the standard templates, two in a row. The built-in ones first, each a link to
 * /new?template=<id> (`href` adds what the page's links keep, ?user=), but those an admin took off the list (`off`:
 * the setting templates_off). The page puts the templates that are documents in it as it opens (client/inline/new-doc.ts),
 * each a link to /new?from=<its id>: the server's standard ones after the built-in ones, and the person's own (`me`)
 * after a line; with none of their own, that part goes. Until the page's first answer, a row of tiles that shimmer
 * holds their place. /new asks someone signed out to sign in first, and
 * comes back to make it.
 */
export function newDocDialog(href: (path: string) => string, off: readonly string[] = [], me = ""): string {
  const item = (t: Template) =>
    `<a href="${esc(href(`/new?template=${encodeURIComponent(t.id)}`))}" data-template="${esc(t.id)}"><b>${esc(t.name)}</b><span>${esc(t.description)}</span></a>`;
  const on = TEMPLATES.filter((t) => !off.includes(t.id));
  return `<dialog id="erga-new-dialog" aria-labelledby="erga-new-title" data-me="${esc(me)}"><h2 id="erga-new-title">New document</h2><div class="erga-new-grid">${on.map(item).join("")}</div><div class="erga-new-own" hidden><hr><div class="erga-new-grid"></div><p class="hint error" role="alert"></p></div></dialog>`;
}

/** New’s button (client/inline/new-doc.css). The shared menu card is in bars.css. */
export const NEW_DOC_STYLE = `<style>${inlineStyle("new-doc")}</style>`;
