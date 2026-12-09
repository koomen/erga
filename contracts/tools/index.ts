// Every Erga tool's wire contract in one place: its parameters Schema, answer Schema, and agent kind.
// Server implementations stay in server/operations/ and document/api/; browser code (`client/common/tools.ts`)
// imports only the types below (`import type`, +0 KB in browser bundles).

import { ADMIN_TOOL_SPECS } from "./admin.ts";
import { COMMENT_TOOL_SPECS } from "./comments.ts";
import { DEPLOY_TOOL_SPECS } from "./deploys.ts";
import { DOCUMENT_HOST_TOOL_SPECS } from "./document-ops.ts";
import { DOCUMENT_TOOL_SPECS } from "./documents.ts";
import { EDITOR_TOOL_SPECS } from "./editor.ts";
import { FEEDBACK_TOOL_SPECS } from "./feedback.ts";
import { PUBLISHING_TOOL_SPECS } from "./publishing.ts";

export { ADMIN_TOOL_SPECS } from "./admin.ts";
export { COMMENT_ACTIONS, COMMENT_TOOL_SPECS } from "./comments.ts";
export { DEPLOY_TOOL_SPECS } from "./deploys.ts";
export { DOCUMENT_HOST_TOOL_SPECS } from "./document-ops.ts";
export { DOCUMENT_TOOL_SPECS } from "./documents.ts";
export { CopyResult, EDITOR_TOOL_SPECS, TreeOpResult, VersionsListResult } from "./editor.ts";
export { FEEDBACK_TOOL_SPECS, FeedbackItemSchema } from "./feedback.ts";
export { KINDS, toolOf, type ToolKind } from "./kinds.ts";
export { PUBLISHING_TOOL_SPECS } from "./publishing.ts";
export {
  ANY_DOCUMENT,
  DOCUMENT,
  EDITS,
  FEEDBACK_MAX,
  FEEDBACK_STATUSES,
  FILES,
  LOGIN,
  PAGE_LLM_WHO,
  ROLE_LABEL,
  ToolContent,
  ToolContentList,
  USER_ROLES,
  WRITE_FILES,
  bool,
  str,
  type DocumentToolSpec,
  type FeedbackStatus,
  type PageLlmWho,
  type ToolSpec,
  type UserRole,
} from "./types.ts";

/** Every server operation's spec, keyed by its tool name (POST /api/tools/<name>). */
export const SERVER_TOOL_SPECS = {
  ...DOCUMENT_TOOL_SPECS,
  ...EDITOR_TOOL_SPECS,
  ...COMMENT_TOOL_SPECS,
  ...ADMIN_TOOL_SPECS,
  ...DEPLOY_TOOL_SPECS,
  ...PUBLISHING_TOOL_SPECS,
  ...FEEDBACK_TOOL_SPECS,
} as const;

export type ServerToolSpecs = typeof SERVER_TOOL_SPECS;
export type ToolName = keyof ServerToolSpecs;
export type ToolArgs<K extends ToolName> = ServerToolSpecs[K]["parameters"]["Type"];
export type ToolResult<K extends ToolName> = ServerToolSpecs[K]["result"]["Type"];

export type DocumentHostToolSpecs = typeof DOCUMENT_HOST_TOOL_SPECS;
export type DocumentToolName = keyof DocumentHostToolSpecs;
export type DocumentToolArgs<K extends DocumentToolName> = DocumentHostToolSpecs[K]["parameters"]["Type"];
