// What a new document can start from: the templates Documents' New offers
// (the viewer's, a published site's, the editor's and the documents page's New), and /new?template=<id>
// makes. A template is a folder of the repo, templates/<name>/: its starting files (index.html and the text files
// beside it, which the Worker reads as text), and template.json, which says what the picker shows ({id, name,
// description, order}). The build lists them (client/build.ts, templates): a new template is a new folder, and no
// code names it. templates/shared is no template: its files are the parts every Erga gives out at /erga/ (shared.ts).

import { asset } from "./assets.ts";
import { esc } from "../../shared/html.ts";
import { inlineStyle } from "./inline.ts";
import { TEMPLATES as BUILT, TEMPLATE_GUIDES, TEXT_EDITOR_GUIDE } from "../../.build/inline-code.ts";
import type { GuideBundle } from "../../shared/instructions.ts";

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
  /** The starting document: its folder's name under templates/, copied whole (text files only), whose page is its index.html. */
  files: string;
}

/** The templates, in the picker's order. The first is what /new makes when no template is named. */
export const TEMPLATES: Template[] = BUILT;

export const templateById = (id: string | null | undefined): Template | undefined => TEMPLATES.find((t) => t.id == id);

export const PLUS = `<svg viewBox="0 0 24 24" aria-hidden="true"><g transform="translate(12 12) scale(1.1538) translate(-12 -12)" stroke-width="1.3867"><path d="M12 5.5v13M5.5 12h13"/></g></svg>`;

/**
 * Documents' New: the + with a word beside it (`label`), in the look of the controls it sits with (`cls`: the page's
 * pill). It is the one way to a new document: the bars have no + (Pete never used it).
 */
export const newDocButton = (cls: string, label = "") =>
  `<button type="button" class="${cls} erga-new-btn" aria-label="New document"${label ? "" : ` data-tip="New document"`} aria-haspopup="menu" aria-expanded="false" aria-controls="erga-new-menu">${PLUS}${esc(label)}</button>`;

/**
 * The picker, on Documents, under its New:
 * each template a link to /new?template=<id> (`href` adds what the page's
 * links keep, ?user=). /new asks someone signed out to sign in first, and
 * comes back to make it.
 */
export function newDocMenu(href: (path: string) => string): string {
  const item = (t: Template) =>
    `<a role="menuitem" href="${esc(href(`/new?template=${encodeURIComponent(t.id)}`))}" data-template="${esc(t.id)}"><b>${esc(t.name)}</b><span>${esc(t.description)}</span></a>`;
  return `<div class="erga-new-menu" id="erga-new-menu" role="menu" aria-label="New document" data-fonts="${esc(asset("inter.css"))}" hidden><p class="erga-new-title">New document</p>${TEMPLATES.map(item).join("")}</div>`;
}

/** The menu's look (client/inline/new-doc.css). */
export const NEW_DOC_STYLE = `<style>${inlineStyle("new-doc")}</style>`;
