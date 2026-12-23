// The operations: each thing a person can do on the server, defined once (operation.ts). The front end calls them
// over POST /api/tools/<name> (server/api.ts); every agent has them as tools, as its person (agents/tools.ts). The
// rest of the app imports operations through this file. documents/ and admin/ never do: documents/ imports admin/,
// and operations/ imports documents/.

import { ADMIN_OPERATIONS } from "./admin.ts";
import { COMMENT_OPERATIONS } from "./comments.ts";
import { DEPLOY_OPERATIONS } from "./deploys.ts";
import { DOCUMENT_OPERATIONS } from "./documents.ts";
import { EDITOR_OPERATIONS } from "./editor.ts";
import { FEEDBACK_OPERATIONS } from "./feedback.ts";
import { FOLDER_OPERATIONS } from "./folders.ts";
import type { Operation } from "./operation.ts";
import { PUBLISHING_OPERATIONS } from "./publishing.ts";

export {
  type Answer,
  approvalDocument,
  byContract,
  callDocument,
  type Caller,
  described,
  DOCUMENT,
  findDocument,
  isSharedDocument,
  offered,
  type Operation,
  OperationError,
  ofDocument,
  platformOf,
  runInDocument,
  turnDone,
  actOf,
  type Refusal,
  operationAnswer,
  runOperation,
  worded,
} from "./operation.ts";
export { addFile, guideFor, guideForToolCall, resolveDocumentGuide } from "./documents.ts";
export { cleanFilePath } from "./paths.ts";
export { sharedTool } from "./shared.ts";
export { commentImage } from "./comments.ts";

/** Every operation. Add one here and the front end's API, every agent, REST and MCP have it. */
export const OPERATIONS: Operation[] = [
  ...DOCUMENT_OPERATIONS,
  ...FOLDER_OPERATIONS,
  ...EDITOR_OPERATIONS,
  ...COMMENT_OPERATIONS,
  ...ADMIN_OPERATIONS,
  ...DEPLOY_OPERATIONS,
  ...PUBLISHING_OPERATIONS,
  ...FEEDBACK_OPERATIONS,
];
