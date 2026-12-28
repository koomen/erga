// What the bridge daemon (daemon.ts) is asked over its socket and answers, its options, what it holds (its mounts and
// agents), and what it saves in ~/.erga/state/bindings.json for the daemon after it (a restart, a self-update).

import type { watch } from "node:fs";
import type { AttachDelivery, AttachTarget } from "../attach/detect.ts";
import type { JoinCodexOptions } from "../attach/codex-join.ts";
import type { AttachedHandle, AttachIO } from "../attach/driver.ts";
import type { AgentDriver, AgentHandle } from "../drivers/stdio.ts";
import type { ErgaBridgeClient } from "./bridge-client.ts";
import type { Deliveries } from "./deliveries.ts";
import type { TemplateId } from "../../shared/page-editor.ts";
import type { YjsDiskSync } from "./yjs-sync.ts";

export interface PersistedMount {
  origin: string;
  docId: string;
}

export interface PersistedConnection {
  id: string;
  origin: string;
  agent: string;
  acp?: string;
  label: string;
  docId: string | null;
  cwd: string;
  addDirs?: string[];
  autoApprove?: boolean;
  model?: string;
  sessionId: string;
  threadId: string;
  attached?: boolean;
  attach?: AttachTarget;
}

export interface PersistedState {
  mounts: PersistedMount[];
  connections: PersistedConnection[];
}

export interface OpenDocumentRequest {
  origin?: string;
  document?: string;
  create?: boolean;
  title?: string;
  slug?: string;
  template?: string;
  fromDir?: string;
  connect?: boolean;
  agent?: string;
  acp?: string;
  label?: string;
  cwd?: string;
  model?: string;
  autoApprove?: boolean;
  attach?: AttachTarget;
  nonBlockingAuth?: boolean;
}

export interface ConnectAgentRequest {
  id?: string;
  origin?: string;
  document?: string;
  agent?: string;
  acp?: string;
  label?: string;
  cwd?: string;
  resumeId?: string;
  threadId?: string;
  model?: string;
  autoApprove?: boolean;
  attach?: AttachTarget;
  reconnect?: boolean;
  nonBlockingAuth?: boolean;
  /**
   * A saved attached agent, after a restart: its document's id and folders as they were saved. It connects at once,
   * not after its document's mount (restoreBindings brings that back beside it): the person's agent pane said
   * "Disconnected" until then, up to 2 min for a large document.
   */
  restored?: { docId: string | null; addDirs?: string[] };
}

export type NeedsAuthResult = {
  ok: false;
  needsAuth: true;
  origin: string;
  verificationUri: string;
  verificationUriComplete: string;
  userCode: string;
  message: string;
};

export type OpenDocumentResult =
  | {
      ok: true;
      origin: string;
      docId: string;
      url: string;
      dir: string;
      /** What `dir` is, and how to use it: the agent that ran the command reads it. */
      note: string;
      /** What this mount took from the folder: the files that changed while the document was not mounted. */
      merged: string[];
      /** What it could not merge: each file as it is now named, beside its own. It never syncs. */
      kept: string[];
      title: string;
      files: string[];
      copiedFrom?: string;
      /** `waitCommand`, `next`, `hook`: as connect's own (a session that collects the pane's messages itself). */
      connection?: {
        id: string;
        agent: string;
        label: string;
        sessionId: string;
        threadId: string;
        waitCommand?: string;
        next?: string;
        hook?: string;
      };
    }
  | NeedsAuthResult;

export type ConnectAgentResult =
  | {
      ok: true;
      id: string;
      origin: string;
      agent: string;
      label: string;
      sessionId: string;
      threadId: string;
      cwd: string;
      docId: string | null;
      attached?: boolean;
      delivery?: AttachDelivery;
      waitCommand?: string;
      /** What a session that got `waitCommand` does with it: the agent that ran the command reads it. */
      next?: string;
      /** What the bridge has in Claude Code's settings (attach/hook.ts): the agent tells its user. */
      hook?: string;
      url?: string;
      dir?: string;
      /** What `dir` is, and how to use it: the agent that ran the command reads it. */
      note?: string;
      /** As `open` answers them: what the mount took from the folder, and what it kept aside. */
      merged?: string[];
      kept?: string[];
    }
  | NeedsAuthResult;

/** What a check for a newer bridge did (`erga-bridge update`). */
export interface UpdateResult {
  ok: boolean;
  updated?: boolean;
  /** The newer bridge is here, and starts when no agent's turn is on. */
  pendingRestart?: boolean;
  version?: string;
  latest?: string;
  error?: string;
}

/** What an unmount did with the mount's folder. */
export type UnmountResult =
  | { ok: false }
  | {
      ok: true;
      /** Its folder: none for a mount that never came back since the bridge started (its folder stays). */
      dir?: string;
      /** Where the folder went, or the files of it that Erga holds. */
      trash?: string;
      /** The files that stay in the folder: Erga does not hold them as they are there. */
      kept: string[];
      /** Why the folder stays, or files of it. */
      why?: string;
    };

export interface DaemonOptions {
  version?: string;
  home?: string;
  defaultOrigin?: string;
  selfCmd?: { command: string; prefix: readonly string[] };
  driverFactory?: (req: ConnectAgentRequest) => AgentDriver;
  attachIO?: AttachIO;
  /** The Codex app server that an attached Codex is joined on (tests give a scripted one). */
  codexPort?: JoinCodexOptions["port"];
  attachPollMs?: number;
  attachLivenessMs?: number;
  watch?: typeof watch;
  problemHoldMs?: number;
  pollEveryMs?: number;
  log?: (line: string) => void;
  onRestart?: (nextVersion: string) => void;
  /** The waits before a failed saved mount is tried again (ms; the last one again and again): tests' are short. */
  mountRetryMs?: readonly number[];
}

/** A document the daemon keeps in sync with its folder. */
export interface MountedDoc {
  origin: string;
  docId: string;
  owner: string;
  slug: string;
  title: string;
  dir: string;
  /** Resolved effective template id (after verifying/fingerprinting index.html). */
  template: TemplateId | null;
  /** Whether index.html loads Erga's text editor. */
  textEditor: boolean;
  /** What the bridge last synced of the folder (yjs-sync.ts, YjsSyncOptions.base). */
  base: string;
  sync: YjsDiskSync;
}

/** An agent the daemon connects to Erga. */
export interface AgentConnection {
  id: string;
  origin: string;
  agent: string;
  acp?: string;
  label: string;
  docId: string | null;
  /** For unbound global bridges (`docId == null`), tracks the doc of the most recent incoming prompt. */
  activeDocId: string | null;
  cwd: string;
  addDirs: string[];
  autoApprove: boolean;
  model?: string;
  threadId: string;
  attached?: boolean;
  attach?: AttachTarget;
  driver?: AgentDriver;
  handle: AgentHandle | AttachedHandle;
  unsubEvent: () => void;
  unsubClose: () => void;
  client: ErgaBridgeClient;
  busy: boolean;
  /** The pane's message ids that went to the agent, each once (deliveries.ts). */
  delivered: Deliveries;
  /** Whether the agent has already received its initial mount + template/editor notes (true for drivers supporting systemPrompt). */
  sentInitialNotes?: boolean;
}
