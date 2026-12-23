// Shared types, parameter helpers, domain labels, and answer Schemas for Erga's tools
// (server operations and document operations). Lives at Layer 1.5 (imports only Effect Schema
// and non-browser shared/). Browser code imports types only (`import type`, +0 KB in bundles).

import * as Schema from "effect/Schema";

// ------------------------------------------------------------ tool content & spec interfaces

/** What a document operation answers: text, and for read on an image or view_page, a picture. */
export const ToolContent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
  Schema.Struct({ type: Schema.Literal("image"), data: Schema.String, mimeType: Schema.String }),
]);
export type ToolContent = typeof ToolContent.Type;

export const ToolContentList = Schema.Array(ToolContent);

/** One server operation's wire contract: its name, metadata, parameter Schema, and answer Schema. */
export interface ToolSpec<Name extends string = string, Params extends Schema.Top = Schema.Top, Result extends Schema.Top = Schema.Top> {
  readonly name: Name;
  /** For the agent panel (the name, if not given). */
  readonly label?: string;
  /** What the agent is doing while it runs ("sharing the document"): the agent's panel shows it. */
  readonly activity?: string;
  readonly description: string;
  /** Its arguments (outside agents get their JSON Schema). */
  readonly parameters: Params;
  /** Its answer shape, checked by tests and read as types by the shell's runTool. */
  readonly result: Result;
  /** Only for a caller with admin power. */
  readonly admin?: boolean;
  /** Reaches beyond one document (lists or makes documents, manages tokens): never for a document token. */
  readonly wide?: boolean;
  /** Checks its own arguments (files take more than their schema says): only the required ones are checked first. */
  readonly loose?: boolean;
  /** Where a person does it in the UI ("Users: Add user"): the audit lists it (tests/rules/agent-actions.test.ts). */
  readonly ui: string;
}

/** One document-host operation's wire contract: runs in the document host, always returns ToolContent[]. */
export interface DocumentToolSpec<Name extends string = string, Params extends Schema.Top = Schema.Top> {
  readonly name: Name;
  readonly description: string;
  /** What the participant does while it runs ("editing"): its presence shows it. */
  readonly activity: string;
  /** It changes the document: someone who may only view it (and their agent, and their token) has none of these. */
  readonly changes?: true;
  readonly parameters: Params;
  readonly result: typeof ToolContentList;
}

// ------------------------------------------------------------ parameter building blocks

export const str = (description: string) => Schema.String.annotate({ description });
export const bool = (description: string) => Schema.optionalKey(Schema.Boolean.annotate({ description }));

/** A document, by any of its names; the person's own agent may leave it out for the document open on their page. */
export const DOCUMENT = Schema.optionalKey(
  str(
    "The document: /<owner>/<slug>, its URL or id, one of your slugs, or a share link your user gave you (/s/#<token>). Your own agent may leave it out: the open one."
  )
);
/** The same, always given. */
export const ANY_DOCUMENT = str(
  "The document: /<owner>/<slug>, its URL or id, one of your slugs, or a share link your user gave you (/s/#<token>)."
);
export const LOGIN = str("A GitHub login");

/** Files as a caller gives them: by path, each text or base64. */
export const FILES = Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Struct({ base64: Schema.String })])).annotate({
  description: 'Each path\'s text, or {"base64": "..."} for bytes.',
});

/**
 * Files to write: as FILES, or a file by the sha-256 of its bytes: one Erga keeps already (an image sent to your
 * agent), or, with its size, one on the agent's own disk, whose bytes it then sends (document/api/waits.ts).
 */
export const WRITE_FILES = Schema.Record(
  Schema.String,
  Schema.Union([
    Schema.String,
    Schema.Struct({ base64: Schema.String }),
    Schema.Struct({ blob: Schema.String, size: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))) }),
  ])
).annotate({
  description:
    'Each path\'s text, {"base64": "..."} for bytes, or {"blob": "<sha-256>"} for a file Erga keeps (an image sent to your agent); with "size" (bytes), a file on your disk: the answer says where to send its bytes.',
});

/** The edits' form, as the edit tool takes them, and view_page's and eval_in_page's preview. */
export const EDITS = Schema.Array(
  Schema.Struct({
    oldText: Schema.optionalKey(Schema.String.annotate({ description: "Exact, unique text; or give selector or cssRule" })),
    selector: Schema.optionalKey(Schema.String),
    cssRule: Schema.optionalKey(Schema.String),
    newText: Schema.String,
    replaceAll: Schema.optionalKey(Schema.Boolean.annotate({ description: "Every match of oldText" })),
  })
);

// ------------------------------------------------------------ pure domain constants shared with server/

/** Who may call a document's LLM API: signed-in viewers only, or everyone (guests too). */
export const PAGE_LLM_WHO = ["signed_in", "all"] as const;
export type PageLlmWho = (typeof PAGE_LLM_WHO)[number];

/** A user's role on the server, as the Access page and the admin agent name it. */
export type UserRole = "admin" | "user";
export const USER_ROLES = ["admin", "user"] as const satisfies readonly UserRole[];
export const ROLE_LABEL: Record<UserRole, string> = {
  admin: "Admin",
  user: "User",
};

/** The longest feedback (characters). */
export const FEEDBACK_MAX = 5000;
export const FEEDBACK_STATUSES = ["unresolved", "resolved"] as const;
export type FeedbackStatus = (typeof FEEDBACK_STATUSES)[number];

// ------------------------------------------------------------ shared answer Schemas

/** A document as answers name it: its id, title, address, and URL where the origin is known. */
export const DescribedDoc = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  address: Schema.String,
  url: Schema.optionalKey(Schema.String),
});

/** A document's full name, as ls and rename_document answer it. */
export const NamedDoc = Schema.Struct({
  id: Schema.String,
  owner: Schema.String,
  title: Schema.String,
  slug: Schema.String,
  address: Schema.String,
  url: Schema.optionalKey(Schema.String),
  titleSet: Schema.Boolean,
  slugSet: Schema.Boolean,
  always: Schema.String,
});

/** A page's <head> fields, as set_head answers them. */
export const PageHeadSchema = Schema.Struct({
  title: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  icon: Schema.optionalKey(Schema.String),
  image: Schema.optionalKey(Schema.String),
});

/** One entry in a document's tree (or shared parts list). */
export const TreeEntry = Schema.Struct({
  path: Schema.String,
  type: Schema.String,
  title: Schema.optionalKey(Schema.String),
  relative: Schema.optionalKey(Schema.Boolean),
  head: Schema.optionalKey(PageHeadSchema),
  address: Schema.optionalKey(Schema.String),
  kind: Schema.optionalKey(Schema.String),
  mime: Schema.optionalKey(Schema.String),
  size: Schema.optionalKey(Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)))),
  at: Schema.optionalKey(Schema.NullOr(Schema.String)),
  about: Schema.optionalKey(Schema.String),
});

/** A document version, as versions and restore_version answer it. */
export const VersionSchema = Schema.Struct({
  id: Schema.String,
  n: Schema.Int,
  at: Schema.String,
  authors: Schema.Array(Schema.String),
  description: Schema.NullOr(Schema.String),
});

/** A document's Document LLM API state. */
export const LlmApiSchema = Schema.Struct({
  enabled: Schema.Boolean,
  on: Schema.Boolean,
  model: Schema.String,
  models: Schema.Array(Schema.String),
  who: Schema.Literals(PAGE_LLM_WHO),
  guests: Schema.Boolean,
  note: Schema.optionalKey(Schema.String),
});

export const PermissionSchema = Schema.Struct({
  login: Schema.String,
  role: Schema.String,
  granted: Schema.NullOr(Schema.String),
  grantedBy: Schema.optionalKey(Schema.String),
  grantedVia: Schema.optionalKey(Schema.String),
});

export const AccessRequestSchema = Schema.Struct({
  login: Schema.String,
  asked: Schema.NullOr(Schema.String),
});

/** Who a document is shared with (for who may share it: all fields; for other editors: editorsShare and llmApi). */
export const AccessSchema = Schema.Struct({
  editorsShare: Schema.Boolean,
  llmApi: LlmApiSchema,
  permissions: Schema.optionalKey(Schema.Array(PermissionSchema)),
  notUsers: Schema.optionalKey(Schema.Array(Schema.String)),
  avatars: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  publicSharing: Schema.optionalKey(Schema.Boolean),
  signedOutLinks: Schema.optionalKey(Schema.Boolean),
  organization: Schema.optionalKey(Schema.NullOr(Schema.Struct({ name: Schema.NullOr(Schema.String) }))),
  link: Schema.optionalKey(Schema.String),
  requests: Schema.optionalKey(Schema.Array(AccessRequestSchema)),
  /**
   * The shared folder the document is in (share_folder), and what it gives: each of these people has this role on the
   * document while it is there, or the higher one where `permissions`, the document's own shares, has them too.
   * `yours`: the caller's folder, to change.
   */
  folder: Schema.optionalKey(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      owner: Schema.String,
      yours: Schema.Boolean,
      people: Schema.Array(Schema.Struct({ login: Schema.String, role: Schema.String })),
    })
  ),
});

export const PublishChoiceSchema = Schema.Struct({
  domain: Schema.String,
  erga: Schema.Boolean,
  document: Schema.NullOr(Schema.Struct({ id: Schema.String, title: Schema.String, address: Schema.String })),
});

export const PublishingSchema = Schema.Struct({
  domains: Schema.Array(PublishChoiceSchema),
  domain: Schema.NullOr(Schema.String),
  bars: Schema.Boolean,
  state: Schema.Literals(["free", "linked", "publishing", "published", "failed"]),
  at: Schema.NullOr(Schema.String),
  version: Schema.NullOr(Schema.Int),
  serving: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  by: Schema.NullOr(Schema.String),
  canPublish: Schema.Boolean,
  locked: Schema.Boolean,
});

export const RefusedFileSchema = Schema.Struct({
  path: Schema.String,
  why: Schema.String,
  limit: Schema.optionalKey(
    Schema.Struct({
      setting: Schema.Literals(["max_file_mb", "max_project_gb"]),
      value: Schema.Finite,
      used: Schema.optionalKey(Schema.Finite),
    })
  ),
});

export const UnappliedChangeSchema = Schema.Struct({
  path: Schema.String,
  from: Schema.Int,
  to: Schema.Int,
  line: Schema.Int,
  tag: Schema.optionalKey(Schema.String),
});
