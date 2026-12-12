// Specs and answer Schemas for feedback operations (server/operations/feedback.ts).

import * as Schema from "effect/Schema";
import { FEEDBACK_MAX, FEEDBACK_STATUSES, str, type ToolSpec } from "./types.ts";

const STATUS = Schema.Literals(FEEDBACK_STATUSES);

const FeedbackContextSchema = Schema.Struct({
  page: Schema.String,
  file: Schema.String,
  line: Schema.Int,
  column: Schema.Int,
  html: Schema.String,
  htmlFrom: Schema.Int,
  keys: Schema.String,
  view: Schema.String,
  problems: Schema.Array(Schema.String),
});

export const FeedbackItemSchema = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  from: Schema.NullOr(
    Schema.Struct({
      login: Schema.String,
      name: Schema.String,
      via: Schema.optionalKey(Schema.String),
    })
  ),
  page: Schema.NullOr(Schema.String),
  at: Schema.NullOr(Schema.String),
  status: STATUS,
  context: Schema.optionalKey(FeedbackContextSchema),
});

export const FEEDBACK_TOOL_SPECS = {
  send_feedback: {
    name: "send_feedback",
    ui: "The account menu (every page): Send feedback",
    label: "Send feedback",
    activity: "sending feedback",
    wide: true,
    description: "Sends feedback about Erga to this server's admins, who see that it is from you.",
    parameters: Schema.Struct({
      text: str(`The feedback, in the user's words (at most ${FEEDBACK_MAX} characters).`),
      page: Schema.optionalKey(str("The page it is about (a path or URL); your own agent may leave it out: the open one.")),
    }),
    result: Schema.Struct({
      sent: Schema.Literal(true),
      id: Schema.String,
      message: Schema.String,
    }),
  },
  feedback: {
    name: "feedback",
    ui: "Feedback (/admin/feedback)",
    label: "Read the feedback",
    activity: "reading the feedback",
    admin: true,
    description: "The feedback people sent, newest first, each with who sent it and its context: the unresolved ones, or the resolved.",
    parameters: Schema.Struct({
      status: Schema.optionalKey(STATUS.annotate({ description: "Which ones: unresolved (the default) or resolved." })),
    }),
    result: Schema.Struct({
      feedback: Schema.Array(FeedbackItemSchema),
    }),
  },
  set_feedback: {
    name: "set_feedback",
    ui: "Feedback (/admin/feedback): Resolve, Reopen",
    label: "Resolve feedback",
    activity: "changing a feedback's status",
    admin: true,
    description: "Marks one feedback as resolved, or as unresolved again.",
    parameters: Schema.Struct({
      id: str("The feedback's id (feedback lists them), e.g. fb-a1b2c3d4."),
      status: STATUS.annotate({ description: "Its new status." }),
    }),
    result: FeedbackItemSchema,
  },
} as const satisfies Record<string, ToolSpec>;
