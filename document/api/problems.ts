// Tracks who last saved each file in a document and routes reported runtime problems to the external writer
// that caused them, holding back transient flickers (shared/problem-hold.ts) until they persist past the hold window.
// Lives in document/api/: knows no agent or server layer; notifies the host via injected callbacks.

import type * as Fiber from "effect/Fiber";
import type { Act } from "../../shared/attribution.ts";
import {
  DEFAULT_HOLD_MS,
  emptyHold,
  holdStep,
  problemKey,
  sanitizeProblemMessage,
  type DeliveredProblem,
  type HoldEffect,
  type HoldState,
} from "../../shared/problem-hold.ts";
import { checkFile, isCheckablePath } from "../../shared/syntax-check.ts";
import { later, stop } from "../life/later.ts";
import { cleanPath } from "../model/pages.ts";
import type { Storage } from "../store/storage.ts";

/** Storage key for persisted last-writer attribution (survives DO hibernation). */
const WRITERS_KEY = "file_writers";
const MAX_WRITERS = 100;
const RATE_WINDOW_MS = 30_000;
const RATE_MAX = 20;

/** Who last modified a file in the document. */
export interface FileWriter {
  login: string;
  via: string | null;
  grant: string | null;
  savedAt: number;
}

/** A sanitized runtime problem reported from an open viewer, editor tab, or headless render. */
export interface IncomingProblem {
  kind: "script" | "resource";
  path: string;
  line: number;
  column?: number;
  message: string;
  page: string;
}

export interface ProblemTrackerDeps {
  storage: Storage;
  background: (work: Promise<unknown>) => void;
  holdMs?: number;
  onDeliver?: (problem: DeliveredProblem) => void;
  onClear?: (login: string, docId: string, grant: string | null, paths: string[]) => void;
}

/** Validates and normalizes an untrusted JSON problem message from a browser shell or viewer WebSocket. */
export function decodeIncomingProblem(raw: unknown): IncomingProblem | null {
  if (!raw || typeof raw != "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const kind = r.kind == "resource" ? "resource" : r.kind == "script" ? "script" : null;
  if (!kind) return null;
  const message = typeof r.message == "string" ? sanitizeProblemMessage(r.message) : "";
  if (!message) return null;
  if (/^ResizeObserver loop/.test(message) || /^Script error\.?$/.test(message)) return null;
  const rawPath = typeof r.path == "string" ? r.path.slice(0, 500) : "";
  const rawPage = typeof r.page == "string" ? r.page.slice(0, 500) : "";
  const path = rawPath ? (cleanPath(rawPath) ?? "") : "";
  const page = rawPage ? (cleanPath(rawPage) ?? "") : "";
  const line = typeof r.line == "number" && Number.isFinite(r.line) && r.line >= 0 ? Math.floor(r.line) : 0;
  const column = typeof r.column == "number" && Number.isFinite(r.column) && r.column > 0 ? Math.floor(r.column) : undefined;
  return { kind, path, line, ...(column != null ? { column } : {}), message, page };
}

/**
 * The document's file that a rendered page's URL names: under the document's `address` (/<owner>/<slug>/app.js), or
 * `/t/<tok>/app.js`, or `/doc/app.js`. Any other address (a file of Erga's own, another site's) is no file of the
 * document: "". Nobody can save such a path, so a problem under it would never clear: it goes under its page. (A
 * person's tab drops a failed file of Erga's release, and loads again for it: shared/browser/page-problems.ts. The
 * render has one load, and its picture lacks the file: the agent hears it.) The host is not checked: the document
 * does not know its pages' origin here.
 */
function relPathFromUrl(urlStr: string, address: string | null): string {
  try {
    const p = decodeURIComponent(new URL(urlStr).pathname);
    const rel = /^\/t\/[^/]+\/(.+)$/.exec(p)?.[1] ?? /^\/(?:d\/[^/]+\/)?doc\/(.+)$/.exec(p)?.[1];
    if (rel) return cleanPath(rel) ?? "";
    return address && p.startsWith(`${address}/`) ? (cleanPath(p.slice(address.length)) ?? "") : "";
  } catch {
    return "";
  }
}

/** Parses one CDP error line from headless render (`ViewResult.errors`) into an `IncomingProblem`. */
export function parseRenderError(raw: string, pagePath: string, address: string | null): IncomingProblem | null {
  const s = sanitizeProblemMessage(raw);
  if (!s || s.startsWith("Erga's viewer:") || /^ResizeObserver loop/.test(s)) return null;
  const page = cleanPath(pagePath) ?? "";
  // Look for a URL with optional :line(:col) in parentheses or stack frame.
  const loc = /(https?:\/\/[^\s)]+?)(?::(\d+)(?::(\d+))?)?(?=[)\s]|$)/.exec(s);
  const path = loc ? relPathFromUrl(loc[1], address) : "";
  const line = loc?.[2] ? Number(loc[2]) : 0;
  const column = loc?.[3] ? Number(loc[3]) : undefined;
  const isRes = /Failed to load resource/i.test(s);
  return {
    kind: isRes ? "resource" : "script",
    path,
    line: Number.isFinite(line) ? line : 0,
    ...(column != null && Number.isFinite(column) ? { column } : {}),
    message: s,
    page,
  };
}

export class ProblemTracker {
  private writers = new Map<string, FileWriter>();
  private deliveredPaths = new Set<string>();
  private loaded = false;
  private hold: HoldState<DeliveredProblem> = emptyHold();
  private timers = new Map<number, Fiber.Fiber<void>>();
  private rates = new Map<string, { at: number; n: number }>();

  constructor(private deps: ProblemTrackerDeps) {}

  private get holdMs(): number {
    return this.deps.holdMs ?? DEFAULT_HOLD_MS;
  }

  /** Loads persisted last-writer attribution once after a cold start or DO hibernation wake. */
  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    const saved = await this.deps.storage.get<Record<string, FileWriter>>(WRITERS_KEY).catch(() => undefined);
    if (!saved || typeof saved != "object") return;
    for (const [p, w] of Object.entries(saved)) {
      if (!this.writers.has(p) && w && typeof w.login == "string" && typeof w.savedAt == "number") {
        this.writers.set(p, w);
      }
    }
  }

  private persistWriters(): void {
    const entries = [...this.writers.entries()].sort((a, b) => b[1].savedAt - a[1].savedAt).slice(0, MAX_WRITERS);
    if (entries.length < this.writers.size) {
      this.writers = new Map(entries);
    }
    const obj: Record<string, FileWriter> = Object.create(null);
    for (const [k, v] of entries) obj[k] = v;
    this.deps.background(this.deps.storage.put(WRITERS_KEY, obj).catch(() => {}));
  }

  /**
   * Records a save to `paths` by `by`: updates file attribution, runs fast syntax checks to determine which
   * saved files are clean vs still broken, cancels stale held problems, and clears delivered problems when fixed.
   */
  onEdit(
    docId: string,
    by: Act | null,
    paths: readonly string[],
    readText: (path: string) => string | null,
    now = Date.now()
  ): { external: boolean; broken: string[] } {
    if (!paths.length) return { external: false, broken: [] };
    const cleanPaths = paths.map((p) => cleanPath(p)).filter((p): p is string => !!p);
    if (!cleanPaths.length) return { external: false, broken: [] };

    const broken: string[] = [];
    const fixedBy = new Map<string, { login: string; grant: string | null; paths: string[] }>();

    for (const p of cleanPaths) {
      const prev = this.writers.get(p);
      const text = readText(p);
      const hasSyntaxErr = text != null && isCheckablePath(p) && checkFile(p, text).length > 0;
      if (hasSyntaxErr) broken.push(p);
      else if (this.deliveredPaths.delete(p) && prev?.via && prev.grant) {
        const key = `${prev.login}\n${prev.grant}`;
        const bucket = fixedBy.get(key) ?? { login: prev.login, grant: prev.grant, paths: [] };
        bucket.paths.push(p);
        fixedBy.set(key, bucket);
      }

      this.writers.set(p, {
        login: by?.login?.toLowerCase() ?? "",
        via: by?.via ?? null,
        grant: by?.grant ?? null,
        savedAt: now,
      });
    }

    // Any save cancels held runtime problems from the previous version of these files.
    this.applyEffects(holdStep(this.hold, { on: "save", paths: cleanPaths, at: now }));

    for (const bucket of fixedBy.values()) {
      this.deps.onClear?.(bucket.login, docId, bucket.grant, bucket.paths);
    }

    this.persistWriters();
    return { external: by?.via != null, broken };
  }

  /** Ages (ms) of files saved by an external writer within the flicker-hold window, for shell `hello`. */
  recentExternalSaves(now = Date.now()): Record<string, number> {
    const out: Record<string, number> = {};
    const limit = this.holdMs;
    for (const [p, w] of this.writers) {
      if (!w.via) continue;
      const age = now - w.savedAt;
      if (age >= 0 && age < limit) out[p] = age;
    }
    return out;
  }

  /** Attributes a reported runtime problem and holds it until `savedAt + holdMs` before delivering. */
  async report(docId: string, docAddress: string | null, problem: IncomingProblem, socketId?: string, now = Date.now()): Promise<void> {
    if (socketId && !this.allowRate(socketId, now)) return;
    await this.ensureLoaded();

    const path = problem.path ? (cleanPath(problem.path) ?? "") : "";
    const page = problem.page ? (cleanPath(problem.page) ?? "") : "";
    // Attribute to whoever last saved the specific file (even if human -> stops fallback to page); else the enclosing page.
    const writer = path && this.writers.has(path) ? this.writers.get(path) : page ? this.writers.get(page) : undefined;
    if (!writer || !writer.via || !writer.grant) return;

    const targetPath = path || page || "";
    const paths = [targetPath, ...(page && page != targetPath ? [page] : [])].filter(Boolean);
    const key = problemKey(targetPath, problem.line, problem.message);
    const payload: DeliveredProblem = {
      docId,
      docAddress,
      login: writer.login,
      grant: writer.grant,
      via: writer.via,
      path: targetPath,
      line: problem.line,
      ...(problem.column != null ? { column: problem.column } : {}),
      message: sanitizeProblemMessage(problem.message),
      source: "runtime",
      savedAt: writer.savedAt,
    };

    this.applyEffects(
      holdStep(this.hold, {
        on: "problem",
        key,
        paths: paths.length ? paths : [""],
        savedAt: writer.savedAt,
        now,
        holdMs: this.holdMs,
        payload,
      })
    );
  }

  /** Stops all scheduled hold timers (document closed or deleted). */
  dispose(): void {
    for (const fiber of this.timers.values()) stop(fiber);
    this.timers.clear();
    this.hold = emptyHold();
  }

  private fire(id: number): void {
    this.timers.delete(id);
    this.applyEffects(holdStep(this.hold, { on: "fire", id, now: Date.now() }));
  }

  private applyEffects(res: { state: HoldState<DeliveredProblem>; effects: HoldEffect<DeliveredProblem>[] }): void {
    this.hold = res.state;
    for (const f of res.effects) {
      if (f.do == "cancel") {
        const fiber = this.timers.get(f.id);
        if (fiber) {
          stop(fiber);
          this.timers.delete(f.id);
        }
      } else if (f.do == "schedule") {
        const fiber = later(f.delayMs, () => this.fire(f.id));
        this.timers.set(f.id, fiber);
      } else if (f.do == "notify") {
        if (f.entry.payload.path) this.deliveredPaths.add(f.entry.payload.path);
        this.deps.onDeliver?.(f.entry.payload);
      }
    }
  }

  private allowRate(socketId: string, now: number): boolean {
    if (this.rates.size > 500) {
      for (const [k, v] of this.rates) if (now - v.at > RATE_WINDOW_MS) this.rates.delete(k);
    }
    const prev = this.rates.get(socketId);
    if (!prev || now - prev.at > RATE_WINDOW_MS) {
      this.rates.set(socketId, { at: now, n: 1 });
      return true;
    }
    if (prev.n >= RATE_MAX) return false;
    prev.n++;
    return true;
  }
}
