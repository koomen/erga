// Feedback: a person sends it from any page (the account menu's Send feedback) or asks their agent to (send_feedback),
// while the setting feedback is on: only someone signed in, and it is theirs, with their name. The server keeps it, and
// only the admins and their agents read it (feedback, and /admin/feedback), also when the setting is off: each one is
// unresolved until an admin says that it is resolved (set_feedback, the page's Resolve). While the setting
// feedback_context is on, a feedback that the person's own agent sends from the editor keeps what the editor said of
// the open page with their message (Caller.page: its address, its HTML near the caret, the last keys): the admins and
// their agents read it with the feedback, and repair the problem with no question. The answer tells the sender.

import * as Effect from "effect/Effect";
import {
  ANYONE,
  contextOf,
  FEEDBACK_MAX,
  FEEDBACK_STATUSES,
  type FeedbackRow,
  type FeedbackStatus,
  type NotAllowed,
  type NotFound,
} from "../directory/index.ts";
import { FEEDBACK_TOOL_SPECS, type ToolResult } from "../../contracts/tools/index.ts";
import { byContract, type Caller, iso, OperationError, said } from "./operation.ts";

/** The path of the page it was sent from: a path on this site, short; a URL gives its path. */
export function pageOf(page: unknown): string | null {
  if (typeof page != "string" || !page.trim()) return null;
  let path = page.trim();
  try {
    path = new URL(path).pathname;
  } catch {
    /* a path already */
  }
  return path.startsWith("/") && !path.startsWith("//") ? path.slice(0, 300) : null;
}

/** What the sender hears when their feedback went with its context. */
export const WITH_CONTEXT =
  "With it went the open page's address, its HTML near your caret, the keys you pressed last and the problems the editor showed.";

/** The status an admin gave (`or`: when they gave none), or the reason it is not one. */
function statusOf(status: unknown, or?: FeedbackStatus): Effect.Effect<FeedbackStatus, OperationError> {
  const found = status == null ? or : FEEDBACK_STATUSES.find((s) => s == status);
  return found
    ? Effect.succeed(found)
    : Effect.fail(new OperationError({ message: `status: ${FEEDBACK_STATUSES.join(" or ")}.`, status: 400 }));
}

/** A feedback as an admin's agent reads it, with who sent it (`from` null: sent before the admins saw names). */
const answerOf = (f: FeedbackRow) => ({
  id: f.id,
  text: f.text,
  from: f.login ? { login: f.login, name: f.name ?? f.login, ...(f.via ? { via: f.via } : {}) } : null,
  page: f.page,
  at: iso(f.at),
  status: f.status,
  ...(f.context ? { context: f.context } : {}),
});

type Args = Record<string, unknown>;

export const FEEDBACK_OPERATIONS = byContract([
  {
    ...FEEDBACK_TOOL_SPECS.send_feedback,
    off: async (caller) => ((await caller.dir.config.get("feedback")) ? null : "Feedback is off on this server."),
    run: Effect.fnUntraced(function* (args: Args, caller: Caller): Effect.fn.Return<ToolResult<"send_feedback">, OperationError> {
      // (Every caller is someone signed in, or their agent: the API takes no other. This holds it here too.)
      if (!caller.who.login || caller.who.login == ANYONE)
        return yield* new OperationError({ message: "Sign in to send feedback.", status: 401 });
      const text = String(args.text ?? "").trim();
      if (!text) return yield* new OperationError({ message: "Write the feedback first.", status: 400 });
      if (text.length > FEEDBACK_MAX)
        return yield* new OperationError({
          message: `Feedback is at most ${FEEDBACK_MAX} characters: this is ${text.length}.`,
          status: 400,
        });
      const context = (yield* Effect.promise(() => caller.dir.config.get("feedback_context"))) ? contextOf(caller.page) : null;
      const id = yield* Effect.promise(() =>
        caller.dir.feedback.add(caller.who, { text, page: pageOf(args.page ?? context?.page ?? caller.here), context })
      );
      return {
        sent: true,
        id,
        message: `Thanks, sent. This server's admins read it, and see that it is from you.${context ? ` ${WITH_CONTEXT}` : ""}`,
      };
    }),
  },
  {
    ...FEEDBACK_TOOL_SPECS.feedback,
    run: Effect.fnUntraced(function* (args: Args, caller: Caller): Effect.fn.Return<ToolResult<"feedback">, OperationError | NotAllowed> {
      const status = yield* statusOf(args.status, "unresolved");
      return { feedback: (yield* caller.dir.feedback.list(caller.who, status)).map(answerOf) };
    }),
  },
  {
    ...FEEDBACK_TOOL_SPECS.set_feedback,
    asks: (args) => `Mark the feedback ${said(args.id)} as ${said(args.status)}`,
    run: Effect.fnUntraced(function* (
      args: Args,
      caller: Caller
    ): Effect.fn.Return<ToolResult<"set_feedback">, OperationError | NotAllowed | NotFound> {
      const status = yield* statusOf(args.status);
      return answerOf(yield* caller.dir.feedback.setStatus(caller.who, String(args.id ?? ""), status));
    }),
  },
]);
