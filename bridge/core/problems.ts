// Bridge-side save syntax check, `.erga-problems.json` writer, and flicker-hold coordinator for one mounted document.
// Pure state transitions live in shared/problem-hold.ts; parsing lives in shared/syntax-check.ts.

import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  DEFAULT_HOLD_MS,
  emptyHold,
  formatProblemNotice,
  holdStep,
  problemKey,
  sanitizeProblemMessage,
  type HoldEffect,
  type HoldState,
} from "../../shared/problem-hold.ts";
import { checkFile, isCheckablePath } from "../../shared/syntax-check.ts";

/** Non-synced problems file written in a mounted document folder (`ignored()` skips all dotfiles). */
export const PROBLEMS_FILE = ".erga-problems.json";

const MAX_PER_FILE = 10;
const MAX_PUSH_PER_SAVE = 3;

export interface BridgeProblemEntry {
  source: "syntax" | "runtime";
  path: string;
  line: number;
  column?: number;
  message: string;
  savedAt: string;
  /** Epoch ms of the save this problem followed (internal for notice formatting, omitted from JSON file). */
  savedAtMs: number;
}

export interface BridgeProblemsFile {
  document: string;
  updatedAt: string;
  problems: Array<Omit<BridgeProblemEntry, "savedAtMs">>;
}

export interface RuntimeProblemInput {
  path: string;
  line: number;
  column?: number;
  message: string;
  source?: "syntax" | "runtime";
  savedAt: number;
}

export interface DocProblemTrackerOptions {
  docId: string;
  dir: string;
  holdMs?: number;
  /** Called once a problem persists past the hold (syntax) or arrives after server hold (runtime), deduped. */
  onNotify?: (notice: string, entry: BridgeProblemEntry) => void;
  /** Optional log callback. */
  log?: (msg: string) => void;
}

async function writeAtomic(file: string, content: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  await writeFile(tmp, content, "utf8");
  await rename(tmp, file);
}

/**
 * What the sync did not do as asked, in words for the person: a lost mount (the sync stopped), a refused delete, or a
 * file that the page and the folder each made under one name (both kept, the folder's under another name).
 */
export interface SyncProblem {
  kind: "mount_lost" | "delete_refused" | "kept_both";
  text: string;
}

/** Tracks save-time syntax errors and server-pushed runtime problems for one mounted document folder. */
export class DocProblemTracker {
  private syntaxByPath = new Map<string, BridgeProblemEntry[]>();
  private runtimeByPath = new Map<string, BridgeProblemEntry[]>();
  private hold: HoldState<BridgeProblemEntry> = emptyHold();
  private timers = new Map<number, ReturnType<typeof setTimeout>>();
  private writtenOnce = false;
  private disposed = false;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(private readonly opts: DocProblemTrackerOptions) {}

  private get holdMs(): number {
    if (this.opts.holdMs != null) return this.opts.holdMs;
    const env = Number(process.env.ERGA_PROBLEM_HOLD_MS);
    return Number.isFinite(env) && env > 0 ? env : DEFAULT_HOLD_MS;
  }

  /** Checks a saved (or deleted, when `content == null`) file right away, updates `.erga-problems.json`, and manages the hold timer. */
  async onSaved(path: string, content: string | null, now = Date.now()): Promise<BridgeProblemEntry[]> {
    if (this.disposed) return [];
    const hadAny = this.syntaxByPath.has(path) || this.runtimeByPath.has(path);
    this.runtimeByPath.delete(path);
    this.applyEffects(holdStep(this.hold, { on: "save", paths: [path], at: now }));

    if (content == null || !isCheckablePath(path)) {
      this.syntaxByPath.delete(path);
      if (hadAny || this.writtenOnce) await this.flushFile();
      return [];
    }

    const found = checkFile(path, content).slice(0, MAX_PER_FILE);
    const savedIso = new Date(now).toISOString();
    const entries: BridgeProblemEntry[] = found.map((p) => ({
      source: "syntax",
      path,
      line: p.line,
      ...(p.column != null ? { column: p.column } : {}),
      message: sanitizeProblemMessage(p.message),
      savedAt: savedIso,
      savedAtMs: now,
    }));

    if (entries.length) this.syntaxByPath.set(path, entries);
    else this.syntaxByPath.delete(path);

    // Always write `.erga-problems.json` when a code file is saved so agents reading the save check see errors or `[]`.
    await this.flushFile();

    for (const entry of entries.slice(0, MAX_PUSH_PER_SAVE)) {
      const key = problemKey(entry.path, entry.line, entry.message);
      this.applyEffects(
        holdStep(this.hold, {
          on: "problem",
          key,
          paths: [entry.path],
          savedAt: now,
          now,
          holdMs: this.holdMs,
          payload: entry,
        })
      );
    }
    return entries;
  }

  /**
   * Records a runtime problem pushed from Erga (already held past the server's flicker window), updates
   * `.erga-problems.json`, and notifies the agent session unless the same problem was already sent after this save.
   */
  async onRuntimeProblem(input: RuntimeProblemInput): Promise<boolean> {
    if (this.disposed) return false;
    const path = input.path || "";
    const message = sanitizeProblemMessage(input.message);
    if (!message) return false;
    const savedAtMs = input.savedAt > 0 ? input.savedAt : Date.now();
    const entry: BridgeProblemEntry = {
      source: input.source ?? "runtime",
      path,
      line: input.line || 0,
      ...(input.column != null ? { column: input.column } : {}),
      message,
      savedAt: new Date(savedAtMs).toISOString(),
      savedAtMs,
    };
    const key = problemKey(entry.path, entry.line, entry.message);

    // Merge into runtime list for `.erga-problems.json` (deduped by key).
    const prev = this.runtimeByPath.get(path) ?? [];
    if (!prev.some((e) => problemKey(e.path, e.line, e.message) == key)) {
      this.runtimeByPath.set(path, [...prev, entry].slice(-MAX_PER_FILE));
      await this.flushFile();
    }

    // Cancel any matching syntax hold timer (server runtime already passed the hold) and notify once via dedup.
    const beforeSent = this.hold.sent[path]?.includes(key) ?? false;
    const matchingHeld = this.hold.held.find((h) => h.key == key);
    if (matchingHeld) {
      const t = this.timers.get(matchingHeld.id);
      if (t != null) {
        clearTimeout(t);
        this.timers.delete(matchingHeld.id);
      }
      this.applyEffects(holdStep(this.hold, { on: "fire", id: matchingHeld.id, now: Date.now() }));
      return true;
    }
    if (beforeSent) return false;
    this.applyEffects(
      holdStep(this.hold, {
        on: "problem",
        key,
        paths: [path],
        savedAt: 0,
        now: Date.now(),
        holdMs: 0,
        payload: entry,
      })
    );
    return true;
  }

  /** Clears server-reported runtime problems for `paths` (e.g. after a fixing save). */
  async onClear(paths: readonly string[]): Promise<void> {
    if (this.disposed || !paths.length) return;
    let changed = false;
    for (const p of paths) {
      if (this.runtimeByPath.delete(p)) changed = true;
    }
    if (changed) await this.flushFile();
  }

  /** A JSON control frame that the document pushed over `/api/room`: a runtime problem, or problems that are no more. */
  onFrame(raw: string): void {
    let msg: Record<string, unknown> | null = null;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!msg || typeof msg != "object") return;
    if (msg.type == "problem" && typeof msg.message == "string") {
      void this.onRuntimeProblem({
        path: typeof msg.path == "string" ? msg.path : "",
        line: typeof msg.line == "number" ? msg.line : 0,
        ...(typeof msg.column == "number" ? { column: msg.column } : {}),
        message: msg.message,
        source: msg.source == "syntax" ? "syntax" : "runtime",
        savedAt: typeof msg.savedAt == "number" ? msg.savedAt : Date.now(),
      });
    } else if (msg.type == "problems-clear" && Array.isArray(msg.paths)) {
      void this.onClear(msg.paths.filter((p): p is string => typeof p == "string"));
    }
  }

  /** Snapshot of all active syntax + runtime problems (deduped by canonical key). */
  current(): BridgeProblemEntry[] {
    const out: BridgeProblemEntry[] = [];
    const seen = new Set<string>();
    for (const list of this.syntaxByPath.values()) {
      for (const e of list) {
        const k = problemKey(e.path, e.line, e.message);
        if (seen.has(k)) continue;
        seen.add(k);
        out.push(e);
      }
    }
    for (const list of this.runtimeByPath.values()) {
      for (const e of list) {
        const k = problemKey(e.path, e.line, e.message);
        if (seen.has(k)) continue;
        seen.add(k);
        out.push(e);
      }
    }
    return out;
  }

  dispose(): void {
    this.disposed = true;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    this.hold = emptyHold();
  }

  private flushFile(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.writtenOnce = true;
    const write = async () => {
      if (this.disposed) return;
      const problems = this.current().map(({ savedAtMs: _ms, ...rest }) => rest);
      const body: BridgeProblemsFile = {
        document: this.opts.docId,
        updatedAt: new Date().toISOString(),
        problems,
      };
      try {
        await writeAtomic(join(this.opts.dir, PROBLEMS_FILE), JSON.stringify(body, null, 2) + "\n");
      } catch (e) {
        this.opts.log?.(`could not write ${PROBLEMS_FILE}: ${e instanceof Error ? e.message : e}`);
      }
    };
    this.writeQueue = this.writeQueue.then(write, write);
    return this.writeQueue;
  }

  private applyEffects(res: { state: HoldState<BridgeProblemEntry>; effects: HoldEffect<BridgeProblemEntry>[] }): void {
    this.hold = res.state;
    for (const f of res.effects) {
      if (f.do == "cancel") {
        const t = this.timers.get(f.id);
        if (t != null) {
          clearTimeout(t);
          this.timers.delete(f.id);
        }
      } else if (f.do == "schedule") {
        const t = setTimeout(() => {
          this.timers.delete(f.id);
          if (this.disposed) return;
          this.applyEffects(holdStep(this.hold, { on: "fire", id: f.id, now: Date.now() }));
        }, f.delayMs);
        this.timers.set(f.id, t);
      } else if (f.do == "notify") {
        const e = f.entry.payload;
        const notice = formatProblemNotice({ path: e.path, line: e.line, message: e.message, savedAt: e.savedAtMs });
        this.opts.onNotify?.(notice, e);
      }
    }
  }
}
