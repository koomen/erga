// Specs and answer Schemas for operations on documents as wholes (server/operations/documents.ts).

import * as Schema from "effect/Schema";
import { SKILL_TOPICS } from "../../shared/instructions.ts";
import { MODELS, type ModelChoice } from "../../shared/models.ts";
import {
  AccessSchema,
  ANY_DOCUMENT,
  bool,
  DescribedDoc,
  DOCUMENT,
  FILES,
  PAGE_LLM_WHO,
  RefusedFileSchema,
  str,
  ToolContentList,
  type ToolSpec,
  UnappliedChangeSchema,
  WRITE_FILES,
} from "./types.ts";

const TokenSummary = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  scope: Schema.String,
  document: Schema.optionalKey(Schema.String),
  expires: Schema.NullOr(Schema.String),
});

const ListedToken = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  scope: Schema.String,
  document: Schema.optionalKey(Schema.String),
  expires: Schema.NullOr(Schema.String),
  created: Schema.NullOr(Schema.String),
  lastUsed: Schema.NullOr(Schema.String),
  yours: Schema.optionalKey(Schema.Literal(true)),
});

const PersonKeyEntry = Schema.Struct({
  name: Schema.String,
  label: Schema.String,
  set: Schema.Boolean,
  last4: Schema.NullOr(Schema.String),
  updated: Schema.NullOr(Schema.String),
  unreadable: Schema.optionalKey(Schema.String),
});

const SitePageEntry = Schema.Struct({
  group: Schema.String,
  label: Schema.String,
  path: Schema.String,
});

const ListedDocument = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  /** (A built-in template has no address and no owner.) */
  address: Schema.optionalKey(Schema.String),
  url: Schema.optionalKey(Schema.String),
  owner: Schema.optionalKey(Schema.String),
  role: Schema.optionalKey(Schema.String),
  modified: Schema.optionalKey(Schema.NullOr(Schema.String)),
  expires: Schema.optionalKey(Schema.NullOr(Schema.String)),
  onDisk: Schema.optionalKey(Schema.String),
  here: Schema.optionalKey(Schema.Literal(true)),
  /** With templates: its page's description, if it has one; and whether it is one of the server's standard templates. */
  description: Schema.optionalKey(Schema.String),
  standard: Schema.optionalKey(Schema.Literal(true)),
  /** With templates: one of the server's built-in templates (its id is create_document's template); how many pages it has. */
  builtIn: Schema.optionalKey(Schema.Literal(true)),
  pages: Schema.optionalKey(Schema.Int),
  /** The folder it is in on the caller's list: its name. */
  folder: Schema.optionalKey(Schema.String),
});

/** A folder of the caller's Documents list: their own, or one shared with them. */
const ListedFolder = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  owner: Schema.String,
  /** What the caller may do with it: owner, or the role it is shared with them by ("none": it is not on their list). */
  role: Schema.String,
  /** Who it is shared with: each has their role on every document in it. None: only its owner sees it. */
  people: Schema.Array(Schema.Struct({ login: Schema.String, role: Schema.String })),
});
const FOLDER = str("A folder of your Documents list, or one shared with you: its name or its id (list_documents: folders).");

export const DOCUMENT_TOOL_SPECS = {
  skill: {
    name: "skill",
    label: "Erga's manual",
    description: "Erga's manual, or an optional extension guide (topic: page-api, steps, llm-api).",
    parameters: Schema.Struct({
      topic: Schema.optionalKey(
        Schema.Literals(SKILL_TOPICS).annotate({
          description:
            "Optional extension guide: page-api (custom erga-api/ergaEditor hooks), steps (custom presentations), or llm-api (window.ergaLLM).",
        })
      ),
    }),
    result: Schema.String,
    ui: "None: a person learns Erga from its pages; this is the agents' manual",
  },
  whoami: {
    name: "whoami",
    label: "Who you are",
    ui: "The account menu: who is signed in; Settings (/settings): your agent tokens and your API keys; the quick search (⌘K): its pages",
    description: "Who you act for: your tokens, API keys and Erga's pages.",
    parameters: Schema.Struct({
      limit: Schema.optionalKey(Schema.Int),
      offset: Schema.optionalKey(Schema.Int.annotate({ description: "whoami: tokens to skip, to list the next ones." })),
    }),
    result: Schema.Struct({
      login: Schema.String,
      name: Schema.optionalKey(Schema.String),
      server: Schema.optionalKey(Schema.String),
      via: Schema.optionalKey(Schema.String),
      adminPower: Schema.Boolean,
      pastedTokens: Schema.optionalKey(Schema.Boolean),
      token: Schema.optionalKey(TokenSummary),
      tokens: Schema.optionalKey(Schema.Array(ListedToken)),
      moreTokens: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
      apiKeys: Schema.optionalKey(Schema.Array(PersonKeyEntry)),
      pages: Schema.optionalKey(Schema.Array(SitePageEntry)),
    }),
  },
  list_documents: {
    name: "list_documents",
    label: "List documents",
    activity: "listing the documents",
    wide: true,
    ui: "Documents (/documents): the list; Archived (/documents/archived) and Scratch (/documents/scratch); New's dialog (your own templates)",
    description: "Your documents and those shared with you, newest first.",
    parameters: Schema.Struct({
      query: Schema.optionalKey(Schema.String),
      all: bool("Everyone's (admins)."),
      archived: bool("Only those you archived (archive_document); else none of them."),
      scratch: bool("Only the scratch ones that still exist (expires: when each goes); else none of them."),
      templates: bool(
        "Only templates: the built-in ones (builtIn: true; create_document's template), the server's standard ones that are documents (standard: true), then your own (template_document; create_document's from). edit's new makes a page of one with pages: 1."
      ),
      folder: Schema.optionalKey(str("Only the documents in this folder of your list: its name or its id.")),
      limit: Schema.optionalKey(Schema.Int),
    }),
    result: Schema.Struct({
      documents: Schema.Array(ListedDocument),
      moreDocuments: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      /** The caller's folders, by name (not with all, templates, archived or scratch). */
      folders: Schema.optionalKey(Schema.Array(ListedFolder)),
    }),
  },
  move_document: {
    name: "move_document",
    label: "Move a document to a folder",
    activity: "moving a document",
    wide: true,
    ui: "Documents (/documents): a row dragged onto a folder or out of one; a row's Move to a folder",
    description: "Puts a document in a folder of your Documents list, or takes it out.",
    parameters: Schema.Struct({
      document: DOCUMENT,
      folder: Schema.optionalKey(
        str(
          'The folder: its id, or the name of one of your own; a name that no folder of yours has makes one. "": out of its folder. A shared folder gives the document to its people while it is there, so only someone who may share the document puts it in one; its address never changes.'
        )
      ),
      take_out: bool(
        "In place of folder: takes the document out of the shared folder it is in, also one that is not on your list (ls: access.folder). Whoever may share the document may, and the folder's owner."
      ),
    }),
    result: Schema.Struct({
      moved: DescribedDoc,
      /** Where it is now, and where it was (null: in no folder). With take_out: the shared folder it left, and the caller's own that it stays in. */
      folder: Schema.NullOr(ListedFolder),
      from: Schema.NullOr(ListedFolder),
    }),
  },
  set_folder: {
    name: "set_folder",
    label: "Make or change a folder",
    activity: "changing a folder",
    wide: true,
    ui: "Documents (/documents): + Folder; a folder's Rename, Delete folder and Leave folder",
    description: "Makes, renames or deletes a folder of your Documents list, or leaves one shared with you.",
    parameters: Schema.Struct({
      folder: Schema.optionalKey(FOLDER),
      name: Schema.optionalKey(
        str("Without folder: a new folder's name. With it: its new name. One folder of yours has a name, whatever its capitals.")
      ),
      delete: bool("Deletes the folder (its owner): its documents stay, in no folder, and nobody has them through it any more."),
      leave: bool("Leaves a folder that someone shares with you: you lose what it gave you, and your own documents come out of it."),
    }),
    result: Schema.Struct({
      folder: Schema.optionalKey(ListedFolder),
      deleted: Schema.optionalKey(Schema.String),
      left: Schema.optionalKey(Schema.String),
    }),
  },
  share_folder: {
    name: "share_folder",
    label: "Share a folder",
    activity: "sharing a folder",
    wide: true,
    ui: "Documents (/documents): a folder's Share: give someone a role, change it, or stop sharing",
    description: "Shares a folder of yours with someone by name, with every document in it.",
    parameters: Schema.Struct({
      folder: FOLDER,
      login: str("A username or an email address. An email of nobody here yet who may sign in waits for their first sign-in."),
      role: Schema.Literals(["editor", "commenter", "viewer", "none"]).annotate({
        description:
          "Their role on every document in the folder, for as long as it is there (the higher of it and a share on the document itself); an editor also puts documents in and takes them out. none stops sharing: what the folder gave goes, a document's own shares stay.",
      }),
      take_out: bool("First takes out of the folder the documents that are not yours to share: with one in it, the share is refused."),
      add_user: bool("Admins: first let someone who can't sign in here yet do so, as share_document's."),
    }),
    result: Schema.Struct({ folder: ListedFolder }),
  },
  create_document: {
    name: "create_document",
    label: "Make a document",
    activity: "making a document",
    wide: true,
    loose: true,
    ui: "Documents (/documents): New, from a template or a copy, and + Scratch (/scratch); the viewer's Clone; an upload of a folder of files",
    description: "Makes a document from files, a template or a copy.",
    parameters: Schema.Struct({
      files: Schema.optionalKey(FILES),
      index: Schema.optionalKey(str("The page, if not index.html.")),
      title: Schema.optionalKey(str("Default: the first heading.")),
      slug: Schema.optionalKey(str("Default: from the title.")),
      template: Schema.optionalKey(str("Without files: blank, or a template id.")),
      from: Schema.optionalKey(str("Without files: a document to copy (a standard template: its id).")),
      scratch: bool("Not on the list; deleted delete_docs_after_hours after it's made (a setting), unless saved (save_document)."),
    }),
    result: Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      address: Schema.String,
      url: Schema.optionalKey(Schema.String),
      page: Schema.String,
      files: Schema.Array(Schema.String),
      from: Schema.optionalKey(Schema.String),
      expires: Schema.optionalKey(Schema.String),
      agentNotes: Schema.optionalKey(Schema.String),
    }),
  },
  save_document: {
    name: "save_document",
    label: "Save a scratch document",
    activity: "saving a scratch document",
    ui: "A scratch document's page, and Scratch (/documents/scratch): Save",
    description: "Saves a scratch document: on the list, never deleted.",
    parameters: Schema.Struct({ document: DOCUMENT, title: Schema.optionalKey(str("Default: the first heading.")) }),
    result: Schema.Struct({ saved: DescribedDoc }),
  },
  delete_document: {
    name: "delete_document",
    label: "Delete a document",
    activity: "deleting a document",
    ui: "Documents (/documents): Delete",
    description: "Deletes a document for good (owner only).",
    parameters: Schema.Struct({ document: ANY_DOCUMENT }),
    result: Schema.Struct({ deleted: DescribedDoc }),
  },
  archive_document: {
    name: "archive_document",
    label: "Archive a document",
    activity: "archiving a document",
    ui: "Documents (/documents): Archive",
    description: "Moves a document off your list into your archive (/documents/archived), for you only.",
    parameters: Schema.Struct({ document: DOCUMENT }),
    result: Schema.Struct({ archived: DescribedDoc }),
  },
  unarchive_document: {
    name: "unarchive_document",
    label: "Unarchive a document",
    activity: "unarchiving a document",
    ui: "Archived documents (/documents/archived): Unarchive",
    description: "Moves a document from your archive (/documents/archived) back onto your list.",
    parameters: Schema.Struct({ document: DOCUMENT }),
    result: Schema.Struct({ unarchived: DescribedDoc }),
  },
  template_document: {
    name: "template_document",
    label: "Make a document a template",
    activity: "setting a template",
    ui: "Document settings (the editor): Advanced, Make this a template and Add it to the standard templates; Documents (/admin/documents): Standard templates",
    description: "Makes a document one of your own templates, or a standard template of the server (admins), or stops; says how it is.",
    parameters: Schema.Struct({
      document: DOCUMENT,
      make_template: bool("true: one of your templates; false: no more. Left out: nothing changes."),
      standard: bool(
        "true: a standard template, which everyone on the server can copy, now and after later edits (an admin who may share the document). false: no more (an admin, or its owner)."
      ),
    }),
    result: Schema.Struct({
      is_template: Schema.Boolean,
      standard: Schema.Boolean,
      /** Whether the caller may change `standard` now. */
      may_standard: Schema.Boolean,
      document: DescribedDoc,
    }),
  },
  export_document: {
    name: "export_document",
    label: "Export a document",
    activity: "exporting a document",
    ui: "The viewer and editor top bar: Export (Download as ZIP, Print / Save as PDF)",
    description: "Returns a download link for a document as an offline ZIP archive or a single page as a PDF.",
    parameters: Schema.Struct({
      document: DOCUMENT,
      format: Schema.Literals(["zip", "pdf"]).annotate({
        description: '"zip" for the whole document as a self-contained offline archive, or "pdf" for one page.',
      }),
      page: Schema.optionalKey(str('For format "pdf": the page to render (default: the document\'s main page).')),
    }),
    result: Schema.Struct({
      format: Schema.Literals(["zip", "pdf"]),
      url: Schema.String,
      filename: Schema.String,
      page: Schema.optionalKey(Schema.String),
    }),
  },
  request_access: {
    name: "request_access",
    label: "Ask for access",
    activity: "asking for access",
    wide: true,
    ui: 'A document that isn\'t shared with you (its "no access" page): Ask its owner for access',
    description: "Asks a document's owner for access to it: one request for each document.",
    parameters: Schema.Struct({ document: DOCUMENT }),
    result: Schema.Struct({ asked: Schema.String, note: Schema.String }),
  },
  share_document: {
    name: "share_document",
    label: "Share the document",
    activity: "sharing the document",
    ui: "Share (the documents list and the editor): give someone a role, change it, or stop sharing; Document settings (the editor): Viewer settings",
    description: "Shares a document or answers a request for access; sets its Document LLM API (editors).",
    parameters: Schema.Struct({
      document: DOCUMENT,
      login: Schema.optionalKey(
        str(
          'A username or an email address; "*" for everyone who can sign in to this server (they open it at its address, signed in; refused where anyone may sign in: ls: access.organization is null there); or "/s" for the share link, whose role everyone who opens it signed in has (the link shows in the Share dialog of who may share it; a document token shares neither with "*" nor by "/s", only takes them away; only while the server lets users share by link: ls: access.publicSharing). An email of nobody here yet who may sign in waits under the address until their first sign-in.'
        )
      ),
      add_user: bool(
        "Admins: first let someone who can't sign in here yet do so, as the Access page's Add user does (an address waits for its first sign-in). Not with a document token."
      ),
      role: Schema.optionalKey(Schema.Literals(["editor", "commenter", "viewer", "none"]).annotate({ description: "none stops sharing." })),
      from_role: Schema.optionalKey(
        Schema.Literals(["editor", "commenter", "viewer", "none"]).annotate({
          description:
            'With "*" or "/s": the role the caller\'s list shows for it now (none: no share). Refused (409) where it has another role now, so a list that is behind changes nothing.',
        })
      ),
      reset_link: bool(
        'With "/s": a new share link in its place, with the role the link has (a role sent with it is ignored; with no link it is refused). The old one stops working, and nobody who opened it keeps its role. Not with a document token.'
      ),
      editors_share: bool(
        "Owner: whether the editors the document is shared with by name may share it too (on at the start; ls: access.editorsShare). Off, only the owner shares it. A document token only turns it off."
      ),
      llm_api: bool("The Document LLM API: its script may call a model as each viewer (window.ergaLLM)."),
      llm_api_model: Schema.optionalKey(
        Schema.Literals(Object.keys(MODELS) as ModelChoice[]).annotate({
          description: "Only one the server offers now (ls: access.llmApi.models).",
        })
      ),
      llm_api_who: Schema.optionalKey(
        Schema.Literals(PAGE_LLM_WHO).annotate({
          description:
            "Who may call it: signed_in viewers, or all (signed out too, with a smaller limit, where the server lets them: ls's access.llmApi.guests). A document token sets only signed_in, and never leaves the API on for all.",
        })
      ),
    }),
    result: Schema.Struct({
      document: DescribedDoc,
      ...AccessSchema.fields,
    }),
  },
  write: {
    name: "write",
    label: "Write",
    activity: "writing",
    loose: true,
    ui: "An HTTP client's upload (POST /api/upload); the page tree's upload (PUT /api/files/<path>); a file dropped, pasted or picked in the editor (its bytes follow: PUT /api/blobs/<sha-256>)",
    description: "Writes one file (path), or many (files).",
    parameters: Schema.Struct({
      document: DOCUMENT,
      path: Schema.optionalKey(str("The file.")),
      content: Schema.optionalKey(str("Its text (prefer edit for a change).")),
      content_base64: Schema.optionalKey(Schema.String),
      files: Schema.optionalKey(WRITE_FILES),
      replace: bool("With files: delete the other files."),
    }),
    result: Schema.Union([
      ToolContentList,
      Schema.Struct({
        ...DescribedDoc.fields,
        written: Schema.Array(Schema.String),
        removed: Schema.Array(Schema.String),
        refused: Schema.Array(RefusedFileSchema),
        waiting: Schema.optionalKey(Schema.Array(Schema.String)),
        upload: Schema.optionalKey(Schema.String),
        partial: Schema.optionalKey(Schema.Literal(true)),
        unapplied: Schema.optionalKey(Schema.Array(UnappliedChangeSchema)),
        note: Schema.optionalKey(Schema.String),
        agentNotes: Schema.optionalKey(Schema.String),
      }),
    ]),
  },
  revoke: {
    name: "revoke",
    label: "Revoke a token or a key",
    activity: "revoking",
    wide: true,
    ui: "Settings (/settings): Revoke a token; Settings, Agent: Remove a key",
    description: "Turns off a token, or removes an API key.",
    parameters: Schema.Struct({
      token: Schema.optionalKey(Schema.String),
      api_key: Schema.optionalKey(str("anthropic, openai, google or openrouter.")),
    }),
    result: Schema.Union([Schema.Struct({ removed: Schema.String, label: Schema.String }), Schema.Struct({ revoked: Schema.String })]),
  },
} as const satisfies Record<string, ToolSpec>;
