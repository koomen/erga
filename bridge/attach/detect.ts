// Pure caller-session detection, refusal rules, truthful pane naming, and
// local transcript discovery for attaching a running terminal agent to Erga
// (`erga-bridge connect`).
//
// Decision logic (`decideConnectCaller`, `formatAttachLabel`, `attachConnectionId`,
// `sanitizeAttachForDisk`) does zero IO so it unit-tests cleanly. Thin helpers at
// the bottom locate live JSONL transcripts on disk.
//
// A connection is its agent and that agent's own conversation: never a terminal. No terminal app (Herdr or any
// other) is read or asked here: the environment of a command can name a terminal that is not the agent's.

import { ATTACHED_AGENT_LABELS } from "../../shared/attribution.ts";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

export type AttachedAgentKind = keyof typeof ATTACHED_AGENT_LABELS;
/**
 * How a pane message reaches the session. `codex`: the bridge joins Codex's own app server, which carries everything
 * (attach/codex-join.ts). The other two are limited: `antigravity` sends through its local server, and `waiter` is
 * Claude Code's: its hook takes the message during a turn (attach/hook.ts), and a background `erga-bridge wait` that it
 * runs takes it between turns.
 */
export type AttachDelivery = "antigravity" | "codex" | "waiter";

const AGENT_ALIASES: Readonly<Record<string, string>> = {
  agy: "antigravity",
  antigravity: "antigravity",
  claude: "claude-code",
  "claude-code": "claude-code",
  "claude-agent": "claude-code",
  codex: "codex",
};

/** Everything the daemon needs to attach to an already-running terminal session. */
export interface AttachTarget {
  readonly agent: AttachedAgentKind;
  readonly delivery: AttachDelivery;
  readonly sessionId: string;
  readonly cwd: string;
  readonly label: string;
  readonly transcriptPath?: string | null;
  readonly lsAddress?: string;
  readonly csrfToken?: string;
  readonly agyBin?: string;
  readonly pid?: number;
  readonly pidStartedAt?: string;
  readonly claudeHome?: string;
  readonly codexHome?: string;
  readonly appDataDir?: string;
}

export type CallerDecision =
  | { readonly kind: "spawn" }
  | { readonly kind: "attach"; readonly target: AttachTarget }
  | { readonly kind: "refuse"; readonly agent: string; readonly error: string };

export interface ConnectFlags {
  readonly new?: boolean;
  readonly agent?: string;
  readonly acp?: string;
  readonly resume?: string;
  readonly label?: string;
  readonly cwd?: string;
}

function truthy(v: string | undefined): boolean {
  const t = v?.trim();
  return Boolean(t && t != "0" && t.toLowerCase() != "false");
}

/** A process id from the environment, or undefined. */
function parsePid(v: string | undefined): number | undefined {
  if (!v) return undefined;
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

function normalizeAgentFlag(raw: string): string {
  const lower = raw.trim().toLowerCase();
  return AGENT_ALIASES[lower] ?? lower;
}

/** The truthful pane label for an attached session: an explicit `--label`, or `<Agent> (<folder>)`. */
export function formatAttachLabel(agent: AttachedAgentKind, opts: { label?: string; cwd: string }): string {
  const explicit = opts.label?.trim();
  if (explicit) return explicit;
  const base = ATTACHED_AGENT_LABELS[agent];
  const folder = basename(opts.cwd.replace(/[\\/]+$/, ""));
  return folder ? `${base} (${folder})` : base;
}

/** Stable connection id for one running agent session so re-attaching reuses the same pane slot. */
export function attachConnectionId(target: Pick<AttachTarget, "agent" | "sessionId" | "cwd">): string {
  const seed = `${target.agent}:${target.sessionId || target.cwd}`;
  const hash = createHash("sha256").update(seed).digest("hex").slice(0, 10);
  return `attach-${target.agent}-${hash}`;
}

/**
 * Strips secrets (`csrfToken`) before persisting connection metadata to bindings.json.
 * Never writes Antigravity CSRF tokens to disk.
 */
export function sanitizeAttachForDisk(target: AttachTarget): AttachTarget {
  if (!target.csrfToken) return target;
  const { csrfToken: _omit, ...rest } = target;
  return rest;
}

/**
 * Whether a saved attached target may come back after a daemon restart or update, if it is still alive
 * (attach/driver.ts, attachedAlive; Codex: its server still holds the conversation). Never by starting an agent in
 * its place. Antigravity stays detached: its token is never saved.
 */
export function canRestoreAttachedTarget(target: AttachTarget | undefined): target is AttachTarget {
  if (!target) return false;
  if (target.delivery == "codex") return Boolean(target.sessionId);
  if (target.delivery == "waiter") return Boolean(target.pid && target.pidStartedAt);
  return false;
}

/**
 * Pure decision function for `erga-bridge connect`:
 * - `--new`, `--acp`, or `--resume` explicitly requests standalone ACP spawning/resuming.
 * - Plain human shell (no agent env vars) spawns standalone ACP as before.
 * - Running inside Claude Code, Antigravity, or Codex attaches THIS session by default;
 *   never silently spawns a duplicate (refuses with a clear error when attaching is not possible
 *   or when `--agent` names a different agent without `--new`).
 * `startedAt`: when a process started. Claude Code's own (CLAUDE_PID) says when it is gone, and a later process
 * with the same id is another one.
 */
export function decideConnectCaller(opts: {
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
  flags: ConnectFlags;
  startedAt?: (pid: number) => string | null;
}): CallerDecision {
  const { env, flags } = opts;
  const cwd = flags.cwd ? resolve(flags.cwd) : opts.cwd;

  if (flags.new || flags.acp || flags.resume) return { kind: "spawn" };

  const isAgy = truthy(env.ANTIGRAVITY_AGENT) || Boolean(env.ANTIGRAVITY_CONVERSATION_ID?.trim());
  const isClaude = truthy(env.CLAUDECODE) || Boolean(env.CLAUDE_CODE_SESSION_ID?.trim()) || Boolean(env.CLAUDE_CODE_ENTRYPOINT?.trim());
  const isCodex =
    Boolean(env.CODEX_THREAD_ID?.trim()) || Boolean(env.CODEX_SESSION_ID?.trim()) || truthy(env.CODEX_SANDBOX) || truthy(env.CODEX_CI);

  const active: AttachedAgentKind[] = [
    ...(isAgy ? (["antigravity"] as const) : []),
    ...(isClaude ? (["claude-code"] as const) : []),
    ...(isCodex ? (["codex"] as const) : []),
  ];
  if (!active.length) return { kind: "spawn" };

  const wanted = flags.agent ? normalizeAgentFlag(flags.agent) : null;
  const detected: AttachedAgentKind = wanted && active.includes(wanted as AttachedAgentKind) ? (wanted as AttachedAgentKind) : active[0];
  const display = ATTACHED_AGENT_LABELS[detected];
  if (wanted && wanted != detected) {
    return {
      kind: "refuse",
      agent: detected,
      error: `Running inside ${display}, so \`erga-bridge connect\` attaches this session instead of starting a duplicate. Omit --agent to attach this session, pass --new to start a separate ${flags.agent} agent, or use \`erga-bridge open\` for files-only sync.`,
    };
  }

  const label = formatAttachLabel(detected, { label: flags.label, cwd });

  if (detected == "antigravity") {
    const conversationId = env.ANTIGRAVITY_CONVERSATION_ID?.trim();
    const lsAddress = env.ANTIGRAVITY_LS_ADDRESS?.trim();
    const csrfToken = env.ANTIGRAVITY_CSRF_TOKEN?.trim();
    if (!conversationId || !lsAddress || !csrfToken) {
      return {
        kind: "refuse",
        agent: detected,
        error:
          "Running inside Antigravity, but ANTIGRAVITY_CONVERSATION_ID / ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN are missing, so this session cannot attach itself. Refusing to spawn a duplicate agent — pass `--new` to start a separate agent or use `erga-bridge open` for files-only sync.",
      };
    }
    return {
      kind: "attach",
      target: {
        agent: "antigravity",
        delivery: "antigravity",
        sessionId: conversationId,
        cwd,
        label,
        lsAddress,
        csrfToken,
        ...(env.ANTIGRAVITY_AGENTAPI_EXE?.trim() ? { agyBin: env.ANTIGRAVITY_AGENTAPI_EXE.trim() } : {}),
        ...(env.ANTIGRAVITY_APP_DATA_DIR?.trim() ? { appDataDir: env.ANTIGRAVITY_APP_DATA_DIR.trim() } : {}),
      },
    };
  }

  if (detected == "codex") {
    const threadId = env.CODEX_THREAD_ID?.trim() || env.CODEX_SESSION_ID?.trim();
    if (!threadId) {
      return {
        kind: "refuse",
        agent: detected,
        error:
          "Running inside Codex, but CODEX_THREAD_ID is missing, so this session cannot attach itself. Refusing to spawn a duplicate agent — pass `--new` to start a separate agent or use `erga-bridge open` for files-only sync.",
      };
    }
    return {
      kind: "attach",
      target: {
        agent: "codex",
        delivery: "codex",
        sessionId: threadId,
        cwd,
        label,
        ...(env.CODEX_HOME?.trim() ? { codexHome: env.CODEX_HOME.trim() } : {}),
      },
    };
  }

  // Claude Code offers no way for a second program to join its session: it collects the pane's messages itself,
  // with a background `erga-bridge wait`.
  const sessionId = env.CLAUDE_CODE_SESSION_ID?.trim() || "";
  const claudePid = parsePid(env.CLAUDE_PID);
  const claudeStartedAt = claudePid ? opts.startedAt?.(claudePid) : null;
  if (!sessionId && !claudePid) {
    return {
      kind: "refuse",
      agent: detected,
      error:
        "Running inside Claude Code, but CLAUDE_CODE_SESSION_ID and CLAUDE_PID are missing, so this session cannot attach itself. Refusing to spawn a duplicate agent — pass `--new` to start a separate agent or use `erga-bridge open` for files-only sync.",
    };
  }
  return {
    kind: "attach",
    target: {
      agent: "claude-code",
      delivery: "waiter",
      sessionId: sessionId || `pid-${claudePid}`,
      cwd,
      label,
      ...(env.CLAUDE_CONFIG_DIR?.trim() ? { claudeHome: env.CLAUDE_CONFIG_DIR.trim() } : {}),
      ...(claudePid ? { pid: claudePid } : {}),
      ...(claudeStartedAt ? { pidStartedAt: claudeStartedAt } : {}),
    },
  };
}

// ---------------------------------------------------------------- thin IO: transcript paths

/** Encodes a working directory into Claude Code's ~/.claude/projects/<dir>/ folder name. */
export function encodeClaudeProjectDir(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9-]/g, "-");
}

/** Locates a Claude Code session's live JSONL transcript on disk (or null if not yet created). */
export function findClaudeTranscript(sessionId: string, cwd: string, claudeHome = join(homedir(), ".claude")): string | null {
  const projectsDir = join(claudeHome, "projects");
  const candidates = new Set<string>();
  const addCwd = (dir: string) => {
    candidates.add(join(projectsDir, encodeClaudeProjectDir(dir)));
    try {
      candidates.add(join(projectsDir, encodeClaudeProjectDir(realpathSync(dir))));
    } catch {
      /* ignore */
    }
  };
  if (cwd) addCwd(cwd);

  const hasRealSessionId = Boolean(sessionId && !sessionId.startsWith("pid-"));
  if (hasRealSessionId) {
    for (const dir of candidates) {
      const p = join(dir, `${sessionId}.jsonl`);
      if (existsSync(p)) return p;
    }
    if (existsSync(projectsDir)) {
      try {
        for (const ent of readdirSync(projectsDir, { withFileTypes: true })) {
          if (!ent.isDirectory()) continue;
          const p = join(projectsDir, ent.name, `${sessionId}.jsonl`);
          if (existsSync(p)) return p;
        }
      } catch {
        /* ignore */
      }
    }
    // Return expected primary path so TranscriptTailer can watch for creation on first turn.
    const first = [...candidates][0];
    return first ? join(first, `${sessionId}.jsonl`) : null;
  }

  // Fallback when CLAUDE_CODE_SESSION_ID wasn't exported: newest active jsonl in this project folder.
  let best: { path: string; mtime: number } | null = null;
  for (const dir of candidates) {
    if (!existsSync(dir)) continue;
    try {
      for (const name of readdirSync(dir)) {
        if (!name.endsWith(".jsonl")) continue;
        const p = join(dir, name);
        const mtime = statSync(p).mtimeMs;
        if (!best || mtime > best.mtime) best = { path: p, mtime };
      }
    } catch {
      /* ignore */
    }
  }
  return best?.path ?? null;
}

/** Locates an Antigravity conversation's live JSONL transcript (`transcript_full.jsonl` preferred). */
export function findAntigravityTranscript(
  conversationId: string,
  appDataDir = join(homedir(), ".gemini", "antigravity-cli")
): string | null {
  if (!conversationId) return null;
  const logsDir = join(appDataDir, "brain", conversationId, ".system_generated", "logs");
  const full = join(logsDir, "transcript_full.jsonl");
  if (existsSync(full)) return full;
  const compact = join(logsDir, "transcript.jsonl");
  return existsSync(compact) ? compact : full;
}

/** The transcript JSONL of a Claude Code or Antigravity target (null if not created yet). Codex has none to read. */
export function resolveTranscriptPath(target: AttachTarget): string | null {
  if (target.transcriptPath) return target.transcriptPath;
  if (target.agent == "claude-code") return findClaudeTranscript(target.sessionId, target.cwd, target.claudeHome);
  if (target.agent == "antigravity") return findAntigravityTranscript(target.sessionId, target.appDataDir);
  return null;
}
