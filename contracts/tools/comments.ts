// Specs and answer Schemas for comment operations (server/operations/comments.ts).

import * as Schema from "effect/Schema";
import { DOCUMENT, str, ToolContentList, type ToolSpec } from "./types.ts";
import { COMMENT_IMAGE_MAX as IMAGE_MAX, COMMENT_IMAGES_MAX as IMAGES_MAX } from "../../shared/attach.ts";

const PAGE = str('The page, e.g. "index.html"; or a text file that a page draws, e.g. "main.typ".');
export const COMMENT_ACTIONS = ["add", "reply", "resolve", "reopen", "edit", "delete", "seen"] as const;

export const AnchorSchema = Schema.Struct({
  start: Schema.String,
  end: Schema.String,
  quote: Schema.String,
});

export const PictureSchema = Schema.Struct({
  id: Schema.String.annotate({ description: "Its bytes' sha-256: read op comment_image shows it." }),
  type: Schema.String,
  size: Schema.Number,
});

export const CommentSchema = Schema.Struct({
  id: Schema.String,
  by: Schema.String,
  via: Schema.optionalKey(Schema.String),
  text: Schema.String,
  images: Schema.optionalKey(Schema.Array(PictureSchema)),
  at: Schema.String,
  unread: Schema.optionalKey(Schema.Literal(true)),
  edited_at: Schema.optionalKey(Schema.String),
});

export const ThreadSchema = Schema.Struct({
  id: Schema.String,
  page: Schema.String,
  quote: Schema.String,
  anchor: Schema.NullOr(AnchorSchema),
  state: Schema.Literals(["open", "resolved", "hidden"]),
  created_at: Schema.String,
  created_by: Schema.String,
  resolved_at: Schema.optionalKey(Schema.String),
  resolved_by: Schema.optionalKey(Schema.String),
  replace: Schema.optionalKey(Schema.String),
  comments: Schema.Array(CommentSchema),
});

export const AgentNoteSchema = Schema.Union([Schema.Struct({ working: Schema.Literal(true) }), Schema.Struct({ reason: Schema.String })]);

export const COMMENT_TOOL_SPECS = {
  mention_people: {
    name: "mention_people",
    label: "Find editors",
    activity: "finding editors",
    ui: "Comment or reply: type @",
    description: "Lists the owner and named editors to mention as @[login] in comments.",
    parameters: Schema.Struct({ document: DOCUMENT }),
    result: Schema.Struct({ people: Schema.Array(Schema.Struct({ login: Schema.String, role: Schema.Literals(["owner", "editor"]) })) }),
  },
  comments: {
    name: "comments",
    label: "Read comments",
    activity: "reading comments",
    ui: "The editor: the comments beside the text",
    description: "A document's comment threads: open ones, or all.",
    parameters: Schema.Struct({
      document: DOCUMENT,
      page: Schema.optionalKey(str("Only this page's.")),
      all: Schema.optionalKey(Schema.Boolean.annotate({ description: "Resolved and hidden ones too." })),
    }),
    result: Schema.Struct({
      note: Schema.String,
      threads: Schema.Array(ThreadSchema),
    }),
  },
  comment: {
    name: "comment",
    label: "Comment",
    activity: "commenting",
    ui: "The editor: Comment on a selection, and a thread's reply, read, resolve, Undo, edit and delete",
    description: "Adds, answers, resolves, reopens, edits or deletes comments, or marks replies seen.",
    parameters: Schema.Struct({
      document: DOCUMENT,
      action: Schema.Literals(COMMENT_ACTIONS).annotate({ description: "edit and delete: your own comment only." }),
      page: Schema.optionalKey(PAGE),
      quote: Schema.optionalKey(
        str("add: the page's (or file's) text it's on, exactly as in its source, found there one time only; none: on the whole page.")
      ),
      about: Schema.optionalKey(
        str(
          "add, with no quote or anchor: the page's own words for what it is on, when that is no text (a selected shape). One line, 200 characters."
        )
      ),
      anchor: Schema.optionalKey(
        AnchorSchema.annotate({
          description: "add, the editor's: a selection. start, end: Y.encodeRelativePosition in base64; quote: its text.",
        })
      ),
      text: Schema.optionalKey(
        str(
          "add, reply, edit: what it says, in Markdown. A person asks their agent by tagging @agent on a new comment or adding the tag in an edit, or by replying where their agent commented."
        )
      ),
      replace: Schema.optionalKey(
        str(
          "add, with a quote or an anchor: a suggestion, the text to put in the quote's place (\"\": take the quote out). It changes nothing: someone who edits accepts it in the comment's card, or you make the edit and resolve the thread."
        )
      ),
      images: Schema.optionalKey(
        Schema.Array(Schema.Struct({ base64: Schema.String })).annotate({
          description: `add, reply: pictures that go with it, each its bytes in base64: PNG, JPEG, GIF or WebP, at most ${IMAGES_MAX}, each up to ${IMAGE_MAX / 1024 / 1024} MB. With pictures, text may be "".`,
        })
      ),
      thread: Schema.optionalKey(str("reply, resolve, reopen, seen: the thread's id.")),
      replies: Schema.optionalKey(
        Schema.Array(Schema.String).annotate({
          description: "seen: 1 to 100 IDs of replies viewed in a thread you started. Listing comments leaves them unread.",
        })
      ),
      comment: Schema.optionalKey(
        str("edit, delete: the comment's id. reply: include the requested comment id when answering an external agent request.")
      ),
    }),
    result: Schema.Struct({
      note: Schema.String,
      thread: Schema.NullOr(ThreadSchema),
      agent: Schema.optionalKey(AgentNoteSchema),
      // For the submitting browser only. Never part of the thread, a broadcast or the page frame.
      service: Schema.optionalKey(
        Schema.Struct({
          address: Schema.String,
          author: Schema.String,
          request: Schema.String,
          text: Schema.String,
          context: Schema.String,
        })
      ),
    }),
  },
  comment_image: {
    name: "comment_image",
    label: "See a comment's picture",
    activity: "looking at a comment's picture",
    ui: "A comment's card: its pictures, and one opened whole",
    description: "Shows a picture of a comment.",
    parameters: Schema.Struct({ document: DOCUMENT, id: str("The picture's id: a comment's images[].id, as comments gives it.") }),
    result: ToolContentList,
  },
} as const satisfies Record<string, ToolSpec>;
