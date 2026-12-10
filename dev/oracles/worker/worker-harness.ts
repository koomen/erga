// Pure Cloudflare Workers binding stand-ins for dev/oracles/worker/ (no defineOracle calls here).
// Installs DurableObject and Vite-glob platform mocks for Bun runtime execution, plus in-memory D1,
// DurableObjectStorage, and WebSocket stand-ins.

import { mock } from "bun:test";
import { memory } from "../../../tests/helpers/memory-sql.ts";

let mocksInstalled = false;
let docObjMockInstalled = false;

export interface WorkerPlatformHooks {
  isDev: (env: unknown, url: URL) => boolean;
  platform: (env: unknown, ctx?: unknown) => unknown;
  signInOfEnv: (env: unknown) => unknown;
}

const DEFAULT_HOOKS: WorkerPlatformHooks = {
  isDev: () => false,
  platform: () => null,
  signInOfEnv: () => ({ mode: "oauth", apps: {}, issuer: null }),
};

export const workerPlatformHooks: WorkerPlatformHooks = { ...DEFAULT_HOOKS };

/** Temporarily overrides mocked `worker/platform.ts` exports and restores defaults on exit. */
export async function withWorkerPlatformHooks<T>(over: Partial<WorkerPlatformHooks>, fn: () => Promise<T>): Promise<T> {
  const prev = { ...workerPlatformHooks };
  Object.assign(workerPlatformHooks, over);
  try {
    return await fn();
  } finally {
    Object.assign(workerPlatformHooks, prev);
  }
}

/** Registers Bun module stand-ins for `cloudflare:workers` and `worker/platform.ts` (idempotent). */
export function installWorkerRuntimeMocks(): void {
  if (mocksInstalled) return;
  mocksInstalled = true;
  mock.module("cloudflare:workers", () => ({
    DurableObject: class DurableObject<E = unknown> {
      ctx: unknown;
      env: E;
      constructor(ctx: unknown, env: E) {
        this.ctx = ctx;
        this.env = env;
      }
    },
  }));
  mock.module("../../../worker/platform.ts", () => ({
    isDev: (env: unknown, url: URL) => workerPlatformHooks.isDev(env, url),
    platform: (env: unknown, ctx?: unknown) => workerPlatformHooks.platform(env, ctx),
    signInOfEnv: (env: unknown) => workerPlatformHooks.signInOfEnv(env),
  }));
}

/** Stubs `worker/objects/document.ts` (which uses Vite `import.meta.glob` at top level) so `worker/index.ts` loads in Bun. */
export function installDocumentObjectMock(): void {
  installWorkerRuntimeMocks();
  if (docObjMockInstalled) return;
  docObjMockInstalled = true;
  mock.module("../../../worker/objects/document.ts", () => ({
    DocumentObject: class DocumentObject {},
  }));
}

/** Dynamic worker import path so tsconfig.json (Bun) never pulls Workers globals from worker/env.ts. */
export const workerMod = (rel: string) => `../../../worker/${rel}`;

export interface FakeWs {
  attachment: unknown;
  sent: string[];
  closed: { code: number; reason: string } | null;
  throwOnClose: boolean;
  serializeAttachment: (v: unknown) => void;
  deserializeAttachment: () => unknown;
  send: (text: string) => void;
  close: (code: number, reason: string) => void;
}

export function makeFakeWs(throwOnClose = false): FakeWs {
  const ws: FakeWs = {
    attachment: null,
    sent: [],
    closed: null,
    throwOnClose,
    serializeAttachment(v) {
      ws.attachment = v;
    },
    deserializeAttachment() {
      return ws.attachment;
    },
    send(text) {
      ws.sent.push(text);
    },
    close(code, reason) {
      if (ws.throwOnClose) throw new Error("already closed");
      ws.closed = { code, reason };
    },
  };
  return ws;
}

/** Wraps tests/helpers/memory-sql's in-memory SQLite into a Cloudflare D1Database-shaped adapter. */
export function makeFakeD1(opts?: { durationMs?: number; attempts?: number }) {
  const mem = memory();
  const duration = opts?.durationMs ?? 1;
  const total_attempts = opts?.attempts ?? 1;
  const prepare = (q: string) => {
    let bound: (string | number | null)[] = [];
    const stmt = {
      bind(...params: (string | number | null)[]) {
        bound = params;
        return stmt;
      },
      async all<T>() {
        const results = mem.db.query(q).all(...bound) as T[];
        return { results, meta: { duration, total_attempts } };
      },
      async run() {
        mem.db.query(q).run(...bound);
        return { meta: { duration, total_attempts } };
      },
      _q: q,
      _bound: () => bound,
    };
    return stmt;
  };
  const d1 = {
    prepare,
    async batch(stmts: ReturnType<typeof prepare>[]) {
      return mem.db.transaction(() =>
        stmts.map((s) => {
          mem.db.query(s._q).run(...s._bound());
          return { meta: { duration, total_attempts } };
        })
      )();
    },
  };
  return { d1, mem };
}

export function makeFakeDoStorage() {
  const map = new Map<string, unknown>();
  let alarmAt: number | null = null;
  let alarmSets = 0;
  let alarmDeletes = 0;
  return {
    map,
    alarmAt: () => alarmAt,
    alarmSets: () => alarmSets,
    alarmDeletes: () => alarmDeletes,
    storage: {
      async get(key: string) {
        return map.get(key);
      },
      async put(...args: unknown[]) {
        if (typeof args[0] == "string") {
          if (args.length !== 2) throw new Error("single-key put requires 2 arguments");
          map.set(args[0], args[1]);
        } else {
          if (args.length !== 1 || !args[0] || typeof args[0] != "object") throw new Error("batch put requires 1 object argument");
          for (const [k, v] of Object.entries(args[0] as Record<string, unknown>)) map.set(k, v);
        }
      },
      async delete(keys: string | string[]) {
        if (Array.isArray(keys)) {
          let n = 0;
          for (const k of keys) if (map.delete(k)) n++;
          return n;
        }
        return map.delete(keys);
      },
      async list(opts?: { prefix?: string }) {
        const prefix = opts?.prefix ?? "";
        const out = new Map<string, unknown>();
        for (const [k, v] of map) if (k.startsWith(prefix)) out.set(k, v);
        return out;
      },
      async setAlarm(at: number) {
        alarmAt = at;
        alarmSets++;
      },
      async deleteAlarm() {
        alarmAt = null;
        alarmDeletes++;
      },
    },
  };
}
