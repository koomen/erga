// Specs and answer Schemas for operations inside one document (server/operations/editor.ts).

import * as Schema from "effect/Schema";
import {
  AccessSchema,
  DescribedDoc,
  DOCUMENT,
  NamedDoc,
  PageHeadSchema,
  PublishingSchema,
  RefusedFileSchema,
  str,
  ToolContentList,
  TreeEntry,
  type ToolSpec,
  UnappliedChangeSchema,
  VersionSchema,
} from "./types.ts";

const PATH = (what: string) => str(what);
const TO = PATH("Its new path or folder.");
const TO_DOCUMENT = Schema.optionalKey(str("Another document."));
const VERSION = str('A version, e.g. "v3".');

export const TreeOpResult = Schema.Struct({
  document: DescribedDoc,
  entries: Schema.Array(TreeEntry),
});

export const CopyResult = Schema.Struct({
  from: Schema.Union([DescribedDoc, Schema.Struct({ title: Schema.String, address: Schema.String })]),
  to: DescribedDoc,
  written: Schema.Array(Schema.String),
  replaced: Schema.Array(Schema.String),
  refused: Schema.optionalKey(Schema.Array(RefusedFileSchema)),
  partial: Schema.optionalKey(Schema.Literal(true)),
  unapplied: Schema.optionalKey(Schema.Array(UnappliedChangeSchema)),
  removed: Schema.optionalKey(Schema.Array(Schema.String)),
  note: Schema.optionalKey(Schema.String),
});

export const VersionsListResult = Schema.Struct({
  current: VersionSchema,
  versions: Schema.Array(VersionSchema),
  total: Schema.Int,
  pending: Schema.Boolean,
  canEdit: Schema.Boolean,
});

export const EDITOR_TOOL_SPECS = {
  ls: {
    name: "ls",
    label: "Look at the document",
    activity: "looking around",
    ui: "The editor: the title and address; a document's tree (the documents list, the crumbs); the editor's settings: Viewer settings, Publishing; Share: who has access",
    description: "A document's name, access, files and pages.",
    parameters: Schema.Struct({
      document: DOCUMENT,
      path: Schema.optionalKey(PATH("Only what is in this folder")),
      glob: Schema.optionalKey(str('Only matching paths, e.g. "**/*.css".')),
    }),
    result: Schema.Struct({
      id: Schema.optionalKey(Schema.String),
      owner: Schema.optionalKey(Schema.String),
      title: Schema.String,
      slug: Schema.optionalKey(Schema.String),
      address: Schema.String,
      url: Schema.optionalKey(Schema.String),
      titleSet: Schema.optionalKey(Schema.Boolean),
      slugSet: Schema.optionalKey(Schema.Boolean),
      always: Schema.optionalKey(Schema.String),
      index: Schema.optionalKey(Schema.String),
      canEdit: Schema.Boolean,
      publishing: Schema.optionalKey(PublishingSchema),
      access: Schema.optionalKey(AccessSchema),
      entries: Schema.Array(TreeEntry),
      moved: Schema.optionalKey(Schema.Array(Schema.Struct({ from: Schema.String, to: Schema.String }))),
      note: Schema.optionalKey(Schema.String),
      agentNotes: Schema.optionalKey(Schema.String),
    }),
  },
  rename_document: {
    name: "rename_document",
    label: "Rename the document",
    activity: "renaming the document",
    ui: "The editor: the title, and the address under it (its pencil)",
    description: "Sets a document's title, slug or both.",
    parameters: Schema.Struct({
      document: DOCUMENT,
      title: Schema.optionalKey(str('"": the first heading.')),
      slug: Schema.optionalKey(str('"": from the title.')),
    }),
    result: NamedDoc,
  },
  new: {
    name: "new",
    label: "New page or folder",
    activity: "making a page",
    ui: "The page tree: New page (and its From a template…), New folder",
    description: "Makes a page (blank or from a template), or a folder (a path ending in /).",
    parameters: Schema.Struct({
      document: DOCUMENT,
      path: PATH('e.g. "about.html" or "blog/".'),
      template: Schema.optionalKey(
        str(
          "A page from a template (none, or blank: a blank page): a template's id (list_documents with templates lists them, e.g. design-board), standard or your own, of one page. Its files (its page API, api.js) go beside the page, renamed when taken."
        )
      ),
    }),
    result: Schema.Struct({
      ...TreeOpResult.fields,
      made: Schema.optionalKey(Schema.Array(Schema.String)),
      renamed: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    }),
  },
  mv: {
    name: "mv",
    label: "Move",
    activity: "moving",
    ui: "The page tree: Rename, and a drag to another folder",
    description: "Moves or renames a file or folder.",
    parameters: Schema.Struct({
      document: DOCUMENT,
      from: PATH("The file or folder."),
      to: PATH("Its new path or folder."),
      to_document: TO_DOCUMENT,
    }),
    result: Schema.Union([TreeOpResult, CopyResult]),
  },
  cp: {
    name: "cp",
    label: "Copy",
    activity: "copying",
    ui: "None yet",
    description: "Copies a file or folder.",
    parameters: Schema.Struct({
      document: DOCUMENT,
      from: PATH('The file or folder ("." for all).'),
      to: TO,
      to_document: TO_DOCUMENT,
    }),
    result: CopyResult,
  },
  rm: {
    name: "rm",
    label: "Delete",
    activity: "deleting",
    ui: "The page tree: Delete; an upload's Cancel (a file whose bytes haven't come waits no more)",
    description: "Deletes a file or folder.",
    parameters: Schema.Struct({ document: DOCUMENT, path: PATH("The file or folder") }),
    result: TreeOpResult,
  },
  set_head: {
    name: "set_head",
    label: "Set the page's details",
    activity: "setting the page's details",
    ui: "The editor's settings: Page, Details (the page's title, description, icon and link picture)",
    description: "Sets a page's title, description, icon or link picture.",
    parameters: Schema.Struct({
      document: DOCUMENT,
      path: Schema.optionalKey(PATH("The page (default: the document's own).")),
      title: Schema.optionalKey(str("The browser tab's title, and a link's; \"\" removes it.")),
      description: Schema.optionalKey(str("A sentence or two for search results and link previews.")),
      icon: Schema.optionalKey(
        str(
          "The tab's icon: a file of the document (relative to the page) or a URL. The document's own page's is its icon on Documents too (a file only)."
        )
      ),
      image: Schema.optionalKey(str("The picture a link to the page shows (og:image): a file or a URL.")),
    }),
    result: Schema.Struct({
      document: DescribedDoc,
      path: Schema.String,
      head: PageHeadSchema,
      partial: Schema.optionalKey(Schema.Literal(true)),
      unapplied: Schema.optionalKey(Schema.Array(UnappliedChangeSchema)),
    }),
  },
  versions: {
    name: "versions",
    label: "Versions",
    activity: "looking at versions",
    ui: "The editor's settings: Versions, and Show older versions",
    description: "Lists versions; with from or to, a diff.",
    parameters: Schema.Struct({
      document: DOCUMENT,
      before: Schema.optionalKey(str("Only older ones.")),
      limit: Schema.optionalKey(Schema.Finite.annotate({ description: "How many (default 10)." })),
      from: Schema.optionalKey(str('A version, or "last_turn" (the default).')),
      to: Schema.optionalKey(str('A version, or "current" (the default).')),
      path: Schema.optionalKey(str("Only this file or folder.")),
      context: Schema.optionalKey(Schema.Finite),
    }),
    result: Schema.Union([VersionsListResult, ToolContentList]),
  },
  restore_version: {
    name: "restore_version",
    label: "Restore a version",
    activity: "restoring a version",
    ui: "The editor's settings: Versions, a version's Restore",
    description: "Brings back a version, or one file of it.",
    parameters: Schema.Struct({
      document: DOCUMENT,
      version: VERSION,
      path: Schema.optionalKey(str("Only this file.")),
    }),
    result: Schema.Struct({
      current: VersionSchema,
      from: Schema.String,
      files: Schema.Array(Schema.String),
    }),
  },
} as const satisfies Record<string, ToolSpec>;
