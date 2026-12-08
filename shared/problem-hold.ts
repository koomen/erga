// Pure hold-and-clear state machine and shared types/formatters for page problems.
// Shared across Worker (DocumentObject / PersonAgent), local bridge (ErgaDaemon / YjsDiskSync), and browser shell
// (client/shell/main.ts): zero Effect, zero DOM, zero Node/Bun APIs.

/** Default flicker hold duration (ms): problems are held until 3 s after the agent's last save of that file. */
export const DEFAULT_HOLD_MS = 3_000;

/** A persisted problem returned to an agent over MCP / API or written to `.erga-problems.json`. */
export interface PendingProblem {
  docId: string;
  docAddress?: string | null;
  path: string;
  line: number;
  column?: number;
  message: string;
  source: "syntax" | "runtime";
  savedAt: number;
}

/** A problem attributed to a specific external writer (`login`, `grant`) ready for routing. */
export interface DeliveredProblem extends PendingProblem {
  login: string;
  grant: string;
  via: string;
}

/** Strips noisy "Uncaught " prefix, collapses whitespace/control chars to single spaces, and caps length. */
export function sanitizeProblemMessage(raw: string): string {
  let s = raw
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (/^Uncaught\s+(?=[A-Z]\w*Error\b)/.test(s)) s = s.slice("Uncaught ".length);
  return s.length > 300 ? s.slice(0, 299).trimEnd() + "…" : s;
}

/** Formats a save timestamp in readable short local time (e.g. "4:12 PM PST"). */
export function formatSaveTime(ms: number, timeZone?: string): string {
  try {
    return new Intl.DateTimeFormat("en-US", {
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
      ...(timeZone ? { timeZone } : {}),
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString();
  }
}

/** Formats one problem notification line delivered to an agent session or MCP result. */
export function formatProblemNotice(
  p: { path: string; line: number; message: string; savedAt: number },
  opts?: { timeZone?: string }
): string {
  const where = p.path ? (p.line > 0 ? `${p.path}:${p.line}` : p.path) : p.line > 0 ? `line ${p.line}` : "page";
  const msg = sanitizeProblemMessage(p.message);
  const when = p.savedAt > 0 ? ` (after your save at ${formatSaveTime(p.savedAt, opts?.timeZone)})` : "";
  return `[erga] ${where} ${msg}${when}`;
}

/**
 * Canonical dedup key for a problem. SyntaxError at the same `path:line` shares one key across the static parser
 * (acorn) and browser runtime (V8/WebKit/SpiderMonkey) so the same broken line never pings an agent twice.
 */
export function problemKey(path: string, line: number, message: string): string {
  const clean = sanitizeProblemMessage(message);
  if (line > 0 && /^SyntaxError\b/i.test(clean)) return `syntax:${path}:${line}`;
  return `err:${path}:${line}:${clean.slice(0, 120)}`;
}

// ------------------------------------------------------------------ hold-and-clear state machine

export interface HeldEntry<T> {
  readonly id: number;
  readonly key: string;
  /** Paths whose subsequent clean save cancels this held entry (first entry is primary path). */
  readonly paths: readonly string[];
  readonly savedAt: number;
  readonly fireAt: number;
  readonly payload: T;
}

export interface HoldState<T> {
  readonly nextId: number;
  /** Last save timestamp (ms) observed per file path. */
  readonly saves: Readonly<Record<string, number>>;
  /** Entries waiting for their hold deadline. */
  readonly held: readonly HeldEntry<T>[];
  /** Dedup keys already notified since the last save of each primary path. */
  readonly sent: Readonly<Record<string, readonly string[]>>;
}

export type HoldEvent<T> =
  /**
   * Files were saved at `at`. Cancels held entries touching any of `paths` (unless listed in `keepHeld`,
   * which re-holds them for `holdMs` from `at`), and clears `sent` dedup entries for `paths`.
   */
  | { on: "save"; paths: readonly string[]; at: number; keepHeld?: readonly string[]; holdMs?: number }
  /** A problem arrived at `now` for `paths` (primary file first, optional enclosing page second). */
  | { on: "problem"; key: string; paths: readonly string[]; savedAt?: number; now: number; holdMs: number; payload: T }
  /** Scheduled timer `id` fired at `now`. */
  | { on: "fire"; id: number; now: number }
  /** Clears held entries (and sent keys) for `paths`, or all entries if `paths` is omitted. */
  | { on: "clear"; paths?: readonly string[] };

export type HoldEffect<T> =
  | { do: "schedule"; id: number; delayMs: number }
  | { do: "cancel"; id: number }
  | { do: "notify"; entry: HeldEntry<T> };

export function emptyHold<T>(): HoldState<T> {
  return { nextId: 0, saves: {}, held: [], sent: {} };
}

function addSent(sent: Readonly<Record<string, readonly string[]>>, path: string, key: string): Record<string, readonly string[]> {
  const prev = sent[path] ?? [];
  if (prev.includes(key)) return { ...sent };
  // Cap per-path sent history to keep state bounded.
  const next = prev.length >= 64 ? [...prev.slice(-63), key] : [...prev, key];
  return { ...sent, [path]: next };
}

/** Pure transition function for problem flicker hold-and-clear. */
export function holdStep<T>(state: HoldState<T>, event: HoldEvent<T>): { state: HoldState<T>; effects: HoldEffect<T>[] } {
  switch (event.on) {
    case "save": {
      if (!event.paths.length) return { state, effects: [] };
      const touched = new Set(event.paths);
      const keep = new Set(event.keepHeld ?? []);
      const saves: Record<string, number> = { ...state.saves };
      const sent: Record<string, readonly string[]> = { ...state.sent };
      for (const p of touched) {
        saves[p] = Math.max(saves[p] ?? 0, event.at);
        delete sent[p];
      }
      const effects: HoldEffect<T>[] = [];
      const held: HeldEntry<T>[] = [];
      let nextId = state.nextId;
      const holdMs = event.holdMs ?? DEFAULT_HOLD_MS;
      for (const entry of state.held) {
        const hit = entry.paths.some((p) => touched.has(p));
        if (!hit) {
          held.push(entry);
          continue;
        }
        effects.push({ do: "cancel", id: entry.id });
        if (entry.paths.some((p) => keep.has(p))) {
          nextId += 1;
          const fireAt = event.at + holdMs;
          const updated: HeldEntry<T> = { ...entry, id: nextId, savedAt: event.at, fireAt };
          held.push(updated);
          effects.push({ do: "schedule", id: nextId, delayMs: Math.max(0, holdMs) });
        }
      }
      return { state: { nextId, saves, held, sent }, effects };
    }

    case "problem": {
      const paths = event.paths.filter(Boolean);
      const primary = paths[0] ?? "";
      if (state.sent[primary]?.includes(event.key)) return { state, effects: [] };
      if (state.held.some((h) => h.key == event.key)) return { state, effects: [] };

      let savedAt = event.savedAt ?? 0;
      if (!savedAt) {
        for (const p of paths) {
          const t = state.saves[p] ?? 0;
          if (t > savedAt) savedAt = t;
        }
      }
      const fireAt = savedAt > 0 ? savedAt + event.holdMs : event.now;
      const delayMs = Math.max(0, fireAt - event.now);
      const nextId = state.nextId + 1;
      const entry: HeldEntry<T> = { id: nextId, key: event.key, paths, savedAt, fireAt, payload: event.payload };

      if (delayMs == 0) {
        return {
          state: { ...state, nextId, sent: addSent(state.sent, primary, event.key) },
          effects: [{ do: "notify", entry }],
        };
      }
      return {
        state: { ...state, nextId, held: [...state.held, entry] },
        effects: [{ do: "schedule", id: nextId, delayMs }],
      };
    }

    case "fire": {
      const idx = state.held.findIndex((h) => h.id == event.id);
      if (idx < 0) return { state, effects: [] };
      const entry = state.held[idx];
      const held = [...state.held.slice(0, idx), ...state.held.slice(idx + 1)];
      const primary = entry.paths[0] ?? "";
      return {
        state: { ...state, held, sent: addSent(state.sent, primary, entry.key) },
        effects: [{ do: "notify", entry }],
      };
    }

    case "clear": {
      if (!event.paths) {
        const effects: HoldEffect<T>[] = state.held.map((h) => ({ do: "cancel", id: h.id }));
        return { state: { ...state, held: [], sent: {} }, effects };
      }
      const drop = new Set(event.paths);
      const effects: HoldEffect<T>[] = [];
      const held: HeldEntry<T>[] = [];
      for (const h of state.held) {
        if (h.paths.some((p) => drop.has(p))) effects.push({ do: "cancel", id: h.id });
        else held.push(h);
      }
      const sent: Record<string, readonly string[]> = { ...state.sent };
      for (const p of drop) delete sent[p];
      return { state: { ...state, held, sent }, effects };
    }
  }
}
