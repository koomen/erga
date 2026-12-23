// A message for a Claude Code session outside herdr-core, in the middle of its turn. Claude Code runs the bridge's hook
// (`erga-bridge hook`) after each step (PostToolBatch), and as it ends a turn (Stop): the hook takes what waits for that
// session (driver.ts, `take`), and Claude Code gives it to the model before its next request. A long answer finishes first.
//
// The bridge adds the hook to the person's Claude Code settings when such a session connects; a session that runs hears of
// it at once. It runs in every Claude Code session on this computer, so its command looks for a file first, which is
// there only while a message waits: without one it starts nothing. A setting that the bridge can't read stays as it is,
// and the messages wait for the turn's end (agents/person/waiting.ts).

import { existsSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { stateDir } from "../core/auth.ts";
import { daemonRpc } from "../core/daemon-io.ts";

/** The longest text that the hook gives: of one over 10,000 characters, the model gets only the start and a file's path. */
export const HOOK_MAX = 9_000;
const EVENTS = ["PostToolBatch", "Stop"];

const flag = (home: string) => join(stateDir(home), "message-waits");
export const quote = (arg: string) => `'${arg.replaceAll("'", `'\\''`)}'`;
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v == "object" && !Array.isArray(v);

/** Says whether a message waits for a session that the hook serves. */
export function flagMessages(home: string, waits: boolean): void {
  try {
    if (waits) writeFileSync(flag(home), "", { mode: 0o600 });
    else rmSync(flag(home), { force: true });
  } catch {
    // (The bridge's folder is gone: the messages wait for the turn's end.)
  }
}

/** The hook, as Claude Code runs it: `launcher` is the installed bridge's (~/.erga/bridge/erga-bridge). */
export const hookCommand = (home: string, launcher: string) =>
  `[ ! -e ${quote(flag(home))} ] || ERGA_HOME=${quote(home)} ${quote(launcher)} hook`;

/**
 * Adds the hook to `settings.json` in Claude Code's folder, if it isn't there, and changes nothing else. False: it doesn't
 * run, as the person turned hooks off, or the file isn't one that this can change.
 */
export function addHook(command: string, claudeHome = join(homedir(), ".claude")): boolean {
  try {
    const path = join(claudeHome, "settings.json");
    // (A link, as from a folder of dotfiles, stays one.)
    const file = existsSync(path) ? realpathSync(path) : path;
    const old = existsSync(file) ? readFileSync(file, "utf8") : "";
    const settings: unknown = old.trim() ? JSON.parse(old) : {};
    if (!isObject(settings) || settings.disableAllHooks) return false;
    const hooks = settings.hooks ?? {};
    if (!isObject(hooks)) return false;
    const next = { ...hooks };
    for (const ev of EVENTS) {
      const groups = hooks[ev] ?? [];
      if (!Array.isArray(groups)) return false;
      if (!JSON.stringify(groups).includes(JSON.stringify(command)))
        next[ev] = [...groups, { hooks: [{ type: "command", command, timeout: 10 }] }];
    }
    if (EVENTS.every((ev) => next[ev] == hooks[ev])) return true;
    const indent = /^[ \t]+/m.exec(old)?.[0] ?? "  ";
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ ...settings, hooks: next }, null, indent)}\n`, { mode: old ? statSync(file).mode : 0o600 });
    renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

/** `erga-bridge hook`: what waits for the session, as a hook's answer; "" for nothing. `input`: what Claude Code tells a hook. */
export async function answerHook(input: string): Promise<string> {
  const { session_id, hook_event_name, agent_id } = JSON.parse(input) as Record<string, string | undefined>;
  // (A subagent's step: the message is for the agent that the person talks to.)
  if (!session_id || agent_id) return "";
  const text = (await daemonRpc<{ text?: string }>("/hook", { sessionId: session_id }, 5_000))?.text;
  if (!text) return "";
  return JSON.stringify({
    // (The terminal shows this line, and not the context.)
    systemMessage: text,
    hookSpecificOutput: {
      hookEventName: hook_event_name,
      additionalContext: `The user sent this from Erga's pane while you work. Take it into account from here on.\n\n${text}`,
    },
  });
}
