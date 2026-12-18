// Pure caller-session detection, refusal rules, truthful pane naming, and
// local transcript discovery for attaching a running terminal agent to Erga
// (`erga-bridge connect`).
//
// Decision logic (`decideConnectCaller`, `formatAttachLabel`, `attachConnectionId`,
// `sanitizeAttachForDisk`) does zero IO so it unit-tests cleanly. Thin helpers at
// the bottom probe `hc get --json` and locate live JSONL transcripts on disk.

import { createHash } from "node:crypto";
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { withoutHcTerminalIdentity } from "../core/daemon-io.ts";

export type AttachedAgentKind = "claude-code" | "antigravity" | "codex";
export type AttachDelivery = "hc" | "antigravity" | "codex" | "waiter";

export const ATTACHED_AGENT_LABELS: Readonly<Record<AttachedAgentKind, string>> = {
  "claude-code": "Claude Code",
  antigravity: "Antigravity",
  codex: "Codex",
};

const AGENT_ALIASES: Readonly<Record<string, string>> = {
  agy: "antigravity",
  antigravity: "antigravity",
  claude: "claude-code",
  "claude-code": "claude-code",
  "claude-agent": "claude-code",
  codex: "codex",
};

/** Metadata returned by `hc get --json <terminal>`. */
export interface HcTerminalInfo {
  readonly address: string;
  readonly name?: string | null;
  readonly state?: string | null;
  readonly exitCode?: number | null;
  readonly pid?: number | null;
  readonly statusState?: string | null;
  readonly turn?: number;
}

/** Everything the daemon needs to attach to an already-running terminal session. */
export interface AttachTarget {
  readonly agent: AttachedAgentKind;
  readonly delivery: AttachDelivery;
  readonly sessionId: string;
  readonly cwd: string;
  readonly label: string;
  readonly transcriptPath?: string | null;
  readonly hcTerminalId?: string;
  readonly hcSocket?: string;
  readonly hcName?: string;
  readonly lsAddress?: string;
  readonly csrfToken?: string;
  readonly agyBin?: string;
  readonly pid?: number;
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

function parsePid(v: string | undefined): number | undefined {
  if (!v) return undefined;
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

function normalizeAgentFlag(raw: string): string {
  const lower = raw.trim().toLowerCase();
  return AGENT_ALIASES[lower] ?? lower;
}

/**
 * Formats the truthful pane label for an attached session:
 * - Explicit `--label` always wins.
 * - Otherwise `<Agent> (<hc terminal name or folder basename>)`.
 */
export function formatAttachLabel(
  agent: AttachedAgentKind,
  opts: { label?: string; hcName?: string | null; hcTerminalId?: string; cwd: string }
): string {
  const explicit = opts.label?.trim();
  if (explicit) return explicit;
  const base = ATTACHED_AGENT_LABELS[agent];
  const hcName = opts.hcName?.trim();
  const folder = basename(opts.cwd.replace(/[\\/]+$/, ""));
  const qualifier = hcName || folder || opts.hcTerminalId?.trim() || "";
  return qualifier ? `${base} (${qualifier})` : base;
}

/** Stable connection id for one running agent session so re-attaching reuses the same pane slot. */
export function attachConnectionId(target: Pick<AttachTarget, "agent" | "sessionId" | "hcTerminalId" | "cwd">): string {
  const seed = `${target.agent}:${target.sessionId || target.hcTerminalId || target.cwd}`;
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
 * Whether a persisted attached target can safely re-attach after a daemon restart/update.
 * Never allows falling back to spawning an ACP duplicate: Antigravity (unpersisted CSRF token)
 * and waiter-mode sessions stay detached cleanly on daemon restart.
 */
export function canRestoreAttachedTarget(target: AttachTarget | undefined): target is AttachTarget {
  if (!target) return false;
  if (target.delivery == "hc") return Boolean(target.hcTerminalId);
  if (target.delivery == "codex") return Boolean(target.sessionId);
  return false;
}

/**
 * Pure decision function for `erga-bridge connect`:
 * - `--new`, `--acp`, or `--resume` explicitly requests standalone ACP spawning/resuming.
 * - Plain human shell (no agent env vars) spawns standalone ACP as before.
 * - Running inside Claude Code, Antigravity, or Codex attaches THIS session by default;
 *   never silently spawns a duplicate (refuses with a clear error when attaching is not possible
 *   or when `--agent` names a different agent without `--new`).
 */
export function decideConnectCaller(opts: {
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
  flags: ConnectFlags;
  hcInfo?: HcTerminalInfo | null;
}): CallerDecision {
  const { env, flags, hcInfo } = opts;
  const cwd = flags.cwd ? resolve(flags.cwd) : opts.cwd;

  if (flags.new || flags.acp || flags.resume) return { kind: "spawn" };

  const hcTerminalId = env.HC_TERMINAL_ID?.trim() || undefined;
  const hcSocket = env.HC_TERMINAL_SOCKET?.trim() || undefined;
  const hcName = hcInfo?.name?.trim() || undefined;
  const hcPid = hcInfo?.pid ?? undefined;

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

  const label = formatAttachLabel(detected, { label: flags.label, hcName, hcTerminalId, cwd });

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
        ...(hcTerminalId ? { hcTerminalId } : {}),
        ...(hcSocket ? { hcSocket } : {}),
        ...(hcName ? { hcName } : {}),
        ...(hcPid ? { pid: hcPid } : {}),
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
        ...(hcTerminalId ? { hcTerminalId } : {}),
        ...(hcSocket ? { hcSocket } : {}),
        ...(hcName ? { hcName } : {}),
        ...(hcPid ? { pid: hcPid } : {}),
      },
    };
  }

  // Claude Code: primary delivery via `hc send` when running inside herdr-core;
  // outside `hc`, falls back to the waking background waiter (`erga-bridge wait`).
  const sessionId = env.CLAUDE_CODE_SESSION_ID?.trim() || "";
  const claudePid = parsePid(env.CLAUDE_PID) ?? hcPid;
  const delivery: AttachDelivery = hcTerminalId ? "hc" : "waiter";
  if (!sessionId && !hcTerminalId && !claudePid) {
    return {
      kind: "refuse",
      agent: detected,
      error:
        "Running inside Claude Code, but CLAUDE_CODE_SESSION_ID and HC_TERMINAL_ID are missing, so this session cannot attach itself. Refusing to spawn a duplicate agent — pass `--new` to start a separate agent or use `erga-bridge open` for files-only sync.",
    };
  }
  return {
    kind: "attach",
    target: {
      agent: "claude-code",
      delivery,
      sessionId: sessionId || `hc-${hcTerminalId || claudePid}`,
      cwd,
      label,
      ...(env.CLAUDE_CONFIG_DIR?.trim() ? { claudeHome: env.CLAUDE_CONFIG_DIR.trim() } : {}),
      ...(hcTerminalId ? { hcTerminalId } : {}),
      ...(hcSocket ? { hcSocket } : {}),
      ...(hcName ? { hcName } : {}),
      ...(claudePid ? { pid: claudePid } : {}),
    },
  };
}

// ---------------------------------------------------------------- thin IO: hc probe & transcript paths

/** Queries `hc get --json <terminalId>` for terminal name, liveness, pid, and OSC 7501 status; null on failure. */
export async function probeHcTerminal(
  terminalId: string,
  opts: { hcSocket?: string; hcBin?: string } = {}
): Promise<HcTerminalInfo | null> {
  const bin = opts.hcBin || "hc";
  try {
    const proc = Bun.spawn([bin, "get", "--json", terminalId], {
      env: withoutHcTerminalIdentity(process.env, opts.hcSocket ? { HC_TERMINAL_SOCKET: opts.hcSocket } : undefined),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    if (code != 0 || !out.trim()) return null;
    const raw = JSON.parse(out) as {
      address?: string;
      name?: string | null;
      state?: string | null;
      exit_code?: number | null;
      pid?: number | null;
      status?: { state?: string | null } | null;
      turn?: number;
    };
    return {
      address: raw.address || terminalId,
      name: raw.name ?? null,
      state: raw.state ?? null,
      exitCode: raw.exit_code ?? null,
      pid: typeof raw.pid == "number" ? raw.pid : null,
      statusState: raw.status?.state ?? null,
      turn: raw.turn,
    };
  } catch {
    return null;
  }
}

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

  const hasRealSessionId = Boolean(sessionId && !sessionId.startsWith("hc-"));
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

/** Codex's home when the attached session names none (no CODEX_HOME). */
export const defaultCodexHome = (): string => join(homedir(), ".codex");

/** Locates a Codex thread's rollout JSONL under ~/.codex/sessions/YYYY/MM/DD/ (newest days first). */
export function findCodexTranscript(threadId: string, codexHome = defaultCodexHome()): string | null {
  if (!threadId) return null;
  const sessionsRoot = join(codexHome, "sessions");
  if (!existsSync(sessionsRoot)) return null;
  const suffix = `${threadId}.jsonl`;
  const walk = (dir: string, depth: number): string | null => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => b.name.localeCompare(a.name));
    } catch {
      return null;
    }
    for (const ent of entries) {
      const p = join(dir, ent.name);
      if (ent.isFile() && ent.name.endsWith(suffix)) return p;
      if (ent.isDirectory() && depth < 4) {
        const hit = walk(p, depth + 1);
        if (hit) return hit;
      }
    }
    return null;
  };
  return walk(sessionsRoot, 0);
}

/** Resolves the transcript JSONL path for any AttachTarget (null if not created yet). */
export function resolveTranscriptPath(target: AttachTarget): string | null {
  if (target.transcriptPath) return target.transcriptPath;
  if (target.agent == "claude-code") return findClaudeTranscript(target.sessionId, target.cwd, target.claudeHome);
  if (target.agent == "antigravity") return findAntigravityTranscript(target.sessionId, target.appDataDir);
  return findCodexTranscript(target.sessionId, target.codexHome);
}
