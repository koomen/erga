// The Editor oracle: keys in the browser editor, and the page they leave. Its central law is in keys-laws.ts: any keys
// leave the page that the source renders. Then: input and the page beside the file, empty
// blocks, inline boot scripts, undo and redo, the place after a reload, the text API (markdown, blocks, lists, the
// rules of keys: ../text), the shell's and the runtime's state machines, an agent's eval in the page, and the editor's
// start, socket and reader (../client). One oracle; each group of laws is a module, with its own `Survivors:` at its
// top.

import "./keys-laws.ts";
import "../page/input-laws.ts";
import "../page/empty-blocks-laws.ts";
import "../page/inline-laws.ts";
import "../page/history-laws.ts";
import "../page/reload-place-laws.ts";
import "../page/find-place-laws.ts";
import "../page/text-laws.ts";
import "../page/shell-laws.ts";
import "../page/tools-laws.ts";
import "../page/runtime-laws.ts";
import "../text/api-blocks-lists-laws.ts";
import "../text/api-rules-laws.ts";
import "../text/empty-blocks-laws.ts";
import "../text/parts-laws.ts";
import "../text/picture-laws.ts";
import "../text/scope-laws.ts";
import "../client/editor-socket-laws.ts";
import "../client/runtime-reader-laws.ts";
import "../client/runtime-room-laws.ts";
