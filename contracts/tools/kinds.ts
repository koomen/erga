// The grouped tools an agent sees (agents/tools.ts builds each kind from these specs): a few tools,
// each a kind of action, with `op` to pick the operation or document tool (the sole match or the first, when left out).

import * as Schema from "effect/Schema";

/** Files by path, as a kind shows them: create_document and write check each one. */
const FILES = Schema.Record(Schema.String, Schema.Unknown).annotate({
  description:
    'Each path: its text, or {"base64": "..."}. Only in edit\'s write (never in create_document), also {"blob": "<sha-256>"}: an image sent to you; or, with "size" (bytes), a file on your disk, of any size: the answer says where to send its bytes.',
});

export interface ToolKind {
  readonly name: string;
  readonly description: string;
  readonly ops: readonly string[];
  /**
   * One description for a field that several of its ops take, each in its own words; or a simpler schema to show for
   * it (the op it goes to checks it in full).
   */
  readonly fields?: Readonly<Record<string, string | Schema.Top>>;
}

/**
 * The tools an agent sees: a few, each a kind of thing a person does, with `op` to pick the operation or document
 * tool (the sole match or the first, when left out). Claude Code and other MCP apps hide a long list of tools behind a search, and an
 * agent then spends turns to load them. Each operation stays reachable: it is an `op` of one of these, and
 * POST /api/tools/<name> runs it by its own name too (the pages call them so).
 */
export const KINDS: readonly ToolKind[] = [
  {
    name: "skill",
    description: "Erga's manual: how to name documents and files, edit pages and write HTML here. Read it first.",
    ops: ["skill"],
  },
  {
    name: "documents",
    description:
      "Lists, makes, renames, shares, publishes, exports, archives, files in folders and deletes documents; makes them templates.",
    ops: [
      "list_documents",
      "create_document",
      "save_document",
      "rename_document",
      "share_document",
      "set_publishing",
      "publish_document",
      "export_document",
      "request_access",
      "archive_document",
      "unarchive_document",
      "move_document",
      "set_folder",
      "share_folder",
      "template_document",
      "delete_document",
      "whoami",
      "revoke",
      "send_feedback",
    ],
    fields: {
      title: 'Default or "": the first heading.',
      slug: 'Its address after /<owner>/; default or "": from the title.',
      limit: "How many documents, or whoami's tokens (default 20); the answer says how many more there are (moreDocuments, moreTokens).",
      files: FILES,
    },
  },
  {
    name: "read",
    description: "Reads a document: a file, its files, a search, its versions, its comments.",
    ops: ["read", "ls", "grep", "versions", "document_api", "comments", "comment_image", "mention_people"],
    fields: {
      path: 'A file, folder or page; read takes a glob too ("*.html"), to read many files at once.',
      limit: "How many lines or versions.",
    },
  },
  {
    name: "edit",
    description: "Changes a document: a file's text, files, pages, a version, a comment.",
    ops: ["edit", "write", "call_edit", "set_head", "new", "mv", "cp", "rm", "restore_version", "comment"],
    fields: {
      path: 'A file, folder or page; edit takes a glob too ("**/*.html"), to change many files at once.',
      from: 'A file or folder ("." for all, with cp).',
      to: "Its new path or folder.",
      files: FILES,
    },
  },
  {
    name: "page",
    description: "The page as it runs: pictures, JavaScript, its console, input.",
    ops: ["view_page", "eval_in_page", "page_log", "page_input", "open_page"],
    fields: {
      selector: "CSS selector: what to picture (a list: one picture each), or where to click.",
      step: Schema.Union([Schema.String, Schema.Finite, Schema.Array(Schema.Unknown)]).annotate({
        description: 'A presentation step to show first, e.g. "3.2"; view_page takes a list.',
      }),
      path: 'Another page, e.g. "notes.html".',
    },
  },
  {
    name: "settings",
    description: "The server's settings, API keys, changelog and feedback, how people sign in, its deploys (admins).",
    ops: [
      "settings",
      "test_connection",
      "set_setting",
      "clear_api_key",
      "sign_in",
      "set_sign_in",
      "feedback",
      "set_feedback",
      "deploys",
      "deploy",
    ],
  },
  {
    name: "people",
    description: "The server's users, their roles, who can sign in and the analytics (admins).",
    ops: ["people", "analytics", "set_user", "set_access"],
  },
];

/** The agents' tool that has the operation or document tool `name` (its kind's name). */
export const toolOf = (name: string): string | undefined => KINDS.find((k) => k.ops.includes(name))?.name;
