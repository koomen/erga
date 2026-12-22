// The verified specification of the architecture demo at /koomen/erga-architecture-master: how an agent connects to a
// document and edits it, as the code on main does it. `bun run verify-demo dev/demos/erga-architecture-master.spec.ts
// --html <the document's index.html>` checks each node, route, gate outcome, bridge frame, state machine and trace.
//
// The demo plays three scenes; this file has six. The first three are the demo's own, step for step. The fourth
// (`relay`) holds the four messages of the demo's scenes "connect" and "edit" that go on to Ada's browser, and the
// fifth (`inside`) the seven that the demo shows inside the app (an agent's tool call, from the API to the document) and
// inside the Document (between its room and its journal, files and versions): the trace
// harness (dev/demos/trace-scenarios.ts) records nothing on the browser's side of the two Durable Objects, nor inside the
// app or the Document, and a hop in a traced scene must be an event of its trace. They are checked by the layers that need no
// trace (the bridge's frame schema, the panel's thread machine, the lifecycle).
//
// The sixth (`answers`) holds each request's answer, a step of its own in the demo, back along the request's wire: a
// trace records a request and its answer as one event (its status is the answer's), so a traced scene can't hold the
// answer as a hop of its own. With them, the bridge's ACP initialize, which the trace leaves out.
//
// The node IDs are the trace's actor names (sagent, sbridge, sclone, sshell, sframe, edge), which the gate's oracle
// reads too (dev/demos/verify-demo-core.ts: a browser's cookies for sshell and sframe, the agent's token for sbridge).

import { defineDemo } from "./demo-spec.ts";
import { ARCH_MASTER_SCENES } from "./erga-architecture-master-scenes.ts";

export default defineDemo({
  id: "erga-architecture-master",
  title: "How an agent connects to a document and edits it",
  status: "verified",
  matrix: {
    axes: {
      // How people sign in (the gate's `open`), and where the documents' origins are: neither is a control of the demo.
      mode: ["oauth", "sso"],
      site: ["same", "other"],
      // The demo's control: who edits.
      who: ["bridge", "remote", "erga", "human"],
    },
  },
  nodes: {
    sagent: {
      title: "Coding agent",
      zone: "local",
      bindsTo: { files: ["bridge/drivers/acp.ts", "bridge/drivers/presets.ts", "bridge/drivers/stdio.ts"] },
      lifecycle: { states: ["running"], initial: "running" },
    },
    sclone: {
      title: "Document folder",
      zone: "local",
      bindsTo: {
        files: ["bridge/core/yjs-sync.ts", "document/model/merge.ts"],
        exports: [
          { file: "bridge/core/yjs-sync.ts", symbol: "YjsDiskSync" },
          { file: "bridge/core/doc-paths.ts", symbol: "managedDocDir" },
        ],
      },
      lifecycle: { states: ["absent", "mounted"], initial: "absent", canEmit: ["mounted"], canReceive: ["mounted"] },
    },
    sbridge: {
      title: "Erga Bridge",
      zone: "local",
      bindsTo: {
        files: [
          "bridge/core/cli.ts",
          "bridge/core/daemon.ts",
          "bridge/core/daemon-agents.ts",
          "bridge/core/daemon-folders.ts",
          "bridge/core/daemon-updates.ts",
          "bridge/core/daemon-socket.ts",
          "bridge/core/auth.ts",
          "bridge/core/bridge-client.ts",
          "bridge/core/mcp-server.ts",
          "bridge/core/updater.ts",
          "bridge/attach/detect.ts",
        ],
        exports: [
          { file: "bridge/core/daemon.ts", symbol: "ErgaDaemon" },
          { file: "bridge/core/auth.ts", symbol: "startOAuthLoopback" },
          { file: "bridge/core/auth.ts", symbol: "login" },
          { file: "bridge/attach/detect.ts", symbol: "decideConnectCaller" },
        ],
        machines: ["updateStep"],
      },
      lifecycle: { states: ["absent", "installed"], initial: "absent", canEmit: ["installed"], canReceive: ["installed"] },
    },
    sshell: {
      title: "Erga's page",
      zone: "browser",
      bindsTo: {
        files: [
          "client/shell/main.ts",
          "client/shell/editor-state.ts",
          "client/shell/page-frame.ts",
          "client/agent/person-agent.ts",
          "client/common/connect-dialog.ts",
          "client/common/agent-panel.ts",
        ],
        machines: ["threadEventStep"],
      },
    },
    ptext: {
      title: "The document's page · its text editor",
      zone: "page",
      bindsTo: {
        files: [
          "templates/shared/text/ui/editor.ts",
          "templates/shared/text/ui/edit.ts",
          "templates/shared/text/ui/input.ts",
          "contracts/page/source.ts",
          "shared/manuscript.ts",
        ],
        exports: [{ file: "templates/shared/text/ui/editor.ts", symbol: "createTextEditor" }],
      },
    },
    sframe: {
      title: "The document's page · its room sync",
      zone: "page",
      bindsTo: {
        files: ["page-runtime/room/frame.ts", "page-runtime/room/collab.ts", "contracts/page/mode.ts"],
        exports: [{ file: "page-runtime/room/collab.ts", symbol: "Collab" }],
      },
    },
    edge: {
      title: "Gate",
      zone: "server",
      bindsTo: {
        files: ["gate/core.ts", "gate/mounts/web.ts", "server/identity/mount.ts"],
        exports: [
          { file: "gate/core.ts", symbol: "gate" },
          { file: "gate/core.ts", symbol: "callerOf" },
        ],
      },
      openPaths: ["/oauth/token", "/oauth/register", "/.well-known/oauth-*", "/auth/signed-out", "/api/health"],
      constants: {
        shellCookieDays: { $ref: "gate.SIGN_IN_DAYS" },
        grantDays: { $ref: "gate.GRANT_DAYS" },
      },
    },
    worker: {
      title: "Erga's app · its routes",
      zone: "app",
      bindsTo: {
        files: [
          "worker/index.ts",
          "server/app.ts",
          "server/api.ts",
          "server/documents/routes.ts",
          "server/identity/admit.ts",
          "server/identity/authorize.ts",
          "server/identity/device.ts",
          "server/pages/bridge.ts",
          "agents/person/routes.ts",
        ],
      },
    },
    api: {
      title: "API",
      zone: "app",
      bindsTo: { files: ["server/api.ts"], exports: [{ file: "server/api.ts", symbol: "ROUTES" }] },
    },
    tools: {
      title: "Tools",
      zone: "app",
      bindsTo: {
        files: ["agents/tools.ts"],
        exports: [
          { file: "contracts/tools/kinds.ts", symbol: "KINDS" },
          { file: "agents/tools.ts", symbol: "documentTools" },
        ],
      },
    },
    ops: {
      title: "Operations",
      zone: "app",
      bindsTo: {
        files: ["server/operations/index.ts", "server/operations/operation.ts", "document/api/operations.ts"],
        exports: [
          { file: "server/operations/index.ts", symbol: "OPERATIONS" },
          { file: "server/operations/operation.ts", symbol: "runInDocument" },
        ],
      },
    },
    provider: {
      title: "Sign-in provider",
      zone: "out",
      bindsTo: { files: ["server/identity/providers.ts", "server/identity/sign-in.ts", "gate/oidc.ts"] },
    },
    eagent: {
      title: "PersonAgent · Erga's agent",
      zone: "pa",
      bindsTo: {
        files: ["agents/turn.ts", "agents/run.ts", "agents/model-turn.ts", "agents/checkpoint.ts", "agents/person/sessions.ts"],
        exports: [{ file: "agents/turn.ts", symbol: "next" }],
      },
    },
    model: {
      title: "Model API",
      zone: "out",
      bindsTo: { files: ["agents/models.ts", "shared/models.ts"] },
    },
    d1: {
      title: "D1",
      zone: "server",
      bindsTo: {
        files: ["server/identity/grants.ts"],
        bindings: ["DB"],
        tables: ["users", "identities", "agent_grants", "oauth_handoffs", "documents", "slug_history"],
      },
    },
    person: {
      title: "PersonAgent",
      zone: "server",
      bindsTo: {
        files: ["worker/objects/person-agent.ts", "agents/person/sessions.ts", "agents/person/bridge.ts"],
        bindings: ["AGENTS", "PersonAgent"],
        machines: ["bridgeStep"],
      },
    },
    doc: {
      title: "Document · its host",
      zone: "docin",
      bindsTo: {
        files: [
          "worker/objects/document.ts",
          "document/api/host.ts",
          "document/room/room.ts",
          "document/room/participants.ts",
          "document/history/history.ts",
        ],
        bindings: ["DOCUMENTS", "DocumentObject"],
        machines: ["idleStep"],
        exports: [
          { file: "document/life/phase.ts", symbol: "next" },
          { file: "document/api/permissions.ts", symbol: "Permissions" },
        ],
      },
    },
    room: {
      title: "Room",
      zone: "docin",
      lifecycle: { states: ["closed", "open"], initial: "closed", canEmit: ["open"], canReceive: ["open"] },
      bindsTo: {
        files: ["document/room/room.ts", "document/room/participants.ts", "document/model/content.ts", "document/room/open.ts"],
        exports: [{ file: "document/room/room.ts", symbol: "Room" }],
      },
    },
    journal: {
      title: "Journal",
      zone: "docin",
      bindsTo: {
        files: ["document/store/storage.ts"],
        exports: [
          { file: "document/store/storage.ts", symbol: "Journal" },
          { file: "document/store/storage.ts", symbol: "COMPACT" },
        ],
      },
    },
    files: {
      title: "Files",
      zone: "docin",
      bindsTo: {
        files: ["document/room/writes.ts", "document/store/blobs.ts", "worker/blobs.ts"],
        exports: [{ file: "document/room/writes.ts", symbol: "nextWrites" }],
        bindings: ["FILES"],
      },
    },
    versions: {
      title: "Versions",
      zone: "docin",
      bindsTo: {
        files: ["document/history/history.ts", "document/history/cuts.ts", "document/history/versions.ts"],
        exports: [
          { file: "document/history/cuts.ts", symbol: "nextCut" },
          { file: "document/history/versions.ts", symbol: "DESCRIBE_MODEL" },
        ],
      },
    },
  },
  wires: {
    acp: { from: "sagent", to: "sbridge", proto: "acp", protos: ["acp", "mcp"], label: "ACP · MCP, over stdio" },
    disk: { from: "sagent", to: "sclone", proto: "fs", label: "files" },
    sync: { from: "sclone", to: "sbridge", proto: "fs", label: "sync" },
    curl: { from: "sagent", to: "edge", proto: "http", label: "HTTPS" },
    link: { from: "sbridge", to: "edge", proto: "ws", protos: ["http", "ws"], label: "HTTPS · bridge socket" },
    room: { from: "sbridge", to: "edge", proto: "yjs", protos: ["http", "ws", "yjs"], label: "room socket" },
    shell: { from: "sshell", to: "edge", proto: "http", protos: ["http", "ws"], label: "HTTPS · sockets" },
    frame: { from: "sframe", to: "edge", proto: "yjs", protos: ["http", "ws", "yjs"], label: "room socket" },
    gw: { from: "edge", to: "worker", proto: "http", label: "who calls" },
    sql: { from: "worker", to: "d1", proto: "sql", label: "SQL" },
    wp: { from: "worker", to: "person", proto: "rpc", label: "RPC · sockets" },
    wd: { from: "worker", to: "doc", proto: "rpc", label: "RPC · sockets" },
    call: { from: "person", to: "doc", proto: "http", label: "turn-done" },
    in: { from: "doc", to: "room", proto: "yjs", label: "each change" },
    idp: { from: "sshell", to: "provider", proto: "http", label: "a redirect" },
    ex: { from: "edge", to: "provider", proto: "http", label: "HTTPS · the code's exchange" },
    loop: { from: "sshell", to: "sagent", proto: "http", label: "loopback" },
    pa: { from: "person", to: "eagent", proto: "rpc", label: "no bridge" },
    llm: { from: "eagent", to: "model", proto: "http", label: "HTTPS" },
    eop: { from: "eagent", to: "doc", proto: "http", label: "POST /api/operations/<name>" },
    msg: { from: "sshell", to: "sframe", proto: "browser", label: "edit" },
    keys: { from: "ptext", to: "sframe", proto: "browser", label: "each change" },
    ra: { from: "worker", to: "api", proto: "rpc", label: "/mcp" },
    at: { from: "api", to: "tools", proto: "rpc", label: "a tool" },
    to: { from: "tools", to: "ops", proto: "rpc", label: "op" },
    run: { from: "ops", to: "doc", proto: "http", protos: ["http", "rpc"], label: "POST /api/operations/<name>" },
    jr: { from: "room", to: "journal", proto: "sql", label: "each update" },
    fw: { from: "room", to: "files", proto: "sql", protos: ["sql", "r2"], label: "each file" },
    cut: { from: "room", to: "versions", proto: "sql", label: "a cut" },
  },
  scenes: ARCH_MASTER_SCENES,
});
