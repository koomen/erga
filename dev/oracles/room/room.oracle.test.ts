// The Room oracle: a document's room and what it keeps: the room and its writes, the wire, participants, history and
// versions, a document's life, the host, uploads and the HTTP routes; the workspace an agent edits through and its
// operations (../workspace); and the worker's objects that hold a room (../worker). One oracle; each group of laws is
// a module, with its own `Survivors:` at its top.

import "./core-laws.ts";
import "./wire-laws.ts";
import "./start-laws.ts";
import "./stored-laws.ts";
import "./version-reads-laws.ts";
import "./participants-laws.ts";
import "./history-versions-laws.ts";
import "./history-life-laws.ts";
import "./api-laws.ts";
import "./host-uploads-laws.ts";
import "./http-routes-laws.ts";
import "../workspace/model-laws.ts";
import "../workspace/file-tree-laws.ts";
import "../workspace/room-laws.ts";
import "../workspace/ops-laws.ts";
import "../workspace/page-ops-laws.ts";
import "../workspace/comments-api-laws.ts";
import "../workspace/life-laws.ts";
import "../worker/core-laws.ts";
import "../worker/objects-laws.ts";
import "../worker/door-resets-laws.ts";
import "../worker/room-tab-laws.ts";
import "../worker/person-agent-laws.ts";
import "../worker/render-laws.ts";
