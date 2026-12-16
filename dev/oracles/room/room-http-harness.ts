// Shared harness helpers for room-http-routes oracle checks (`document/api/{http,host,uploads}.ts`).

import * as Effect from "effect/Effect";
import { DOC_HEADERS } from "../../../contracts/http/document.ts";
import type { DocumentDeps, DocumentDirectory } from "../../../document/life/document.ts";
import type { Sockets, Tab, TabSocket } from "../../../document/room/participants.ts";
import type { MemoryBlobs, MemoryStorage } from "../../../tests/helpers/memory-store.ts";

export const enc = (s: string) => new TextEncoder().encode(s);

export const adaHdrs = {
  [DOC_HEADERS.who]: JSON.stringify({ login: "ada" }),
  [DOC_HEADERS.person]: JSON.stringify({ id: "ada", name: "Ada" }),
};

export const boHdrs = {
  [DOC_HEADERS.who]: JSON.stringify({ login: "bo" }),
  [DOC_HEADERS.person]: JSON.stringify({ id: "bo", name: "Bo" }),
};

export const agentHdrs = (turn?: string, grant?: string) => ({
  ...adaHdrs,
  [DOC_HEADERS.via]: JSON.stringify("their agent"),
  ...(turn ? { [DOC_HEADERS.turn]: turn } : {}),
  ...(grant ? { [DOC_HEADERS.grant]: grant } : {}),
});

/** Runs host.handle or a web handler with a short fail-fast deadline so hung HttpRouter/live mutants die fast. */
export async function handleFast(run: Promise<Response> | Effect.Effect<Response, unknown>, ms = 400): Promise<Response> {
  const p = Effect.isEffect(run) ? Effect.runPromise(run) : run;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(new Error("route hung")), ms);
        (timer as { unref?: () => void }).unref?.();
      }),
    ]);
  } finally {
    if (timer != null) clearTimeout(timer);
  }
}

export function makeSockets() {
  const socks = new Map<TabSocket, Tab>();
  const sockets: Sockets<TabSocket> = {
    all: () => [...socks.keys()],
    tabOf: (s) => socks.get(s) ?? null,
    keep: (s, t) => void socks.set(s, t),
  };
  return { socks, sockets };
}

export function parseJsonMsgs(raw: unknown[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const m of raw) {
    if (typeof m === "string" && m.startsWith("{")) {
      try {
        out.push(JSON.parse(m) as Record<string, unknown>);
      } catch {
        /* ignore */
      }
    }
  }
  return out;
}

export function assertEq<T>(actual: T, expected: T, label: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
}

export function assertTrue(cond: boolean, label: string): void {
  if (!cond) throw new Error(`assertion failed: ${label}`);
}

export interface DepsHooks {
  maxFileMb?: number | null;
  maxProjectGb?: number;
  perms?: { login: string; role: "owner" | "editor" | "viewer" }[];
  owner?: string;
  render?: DocumentDeps["render"];
  diskStorage?: MemoryStorage;
  noBlobs?: boolean;
  holdMs?: number;
  viewTellMs?: number;
  avatarOf?: DocumentDeps["avatarOf"];
  onProblem?: DocumentDeps["onProblem"];
  /** The documents whose rooms counted a plain merge (directory.activity.mergeFellBack). */
  fellBack?: string[];
  viewChanged?: DocumentDeps["viewChanged"];
  onRenameFail?: () => string | null;
  onPermsFail?: () => boolean;
  logs?: string[];
  pagesHistory?: number[];
  bgPromises?: Promise<unknown>[];
  renameCount?: { n: number };
  getCount?: { n: number };
}

export function makeRichDeps(storage: MemoryStorage, blobs: MemoryBlobs | undefined, opts: DepsHooks = {}): DocumentDeps {
  let row = {
    id: "doc1",
    owner: opts.owner ?? "ada",
    title: "Doc",
    slug: "doc",
    titleSet: false,
    slugSet: false,
    created: 1,
    modified: null as number | null,
    expires: null as number | null,
  };
  const perms = opts.perms ?? [{ login: "ada", role: "owner" }];
  const directory: DocumentDirectory = {
    get: async () => {
      if (opts.getCount) opts.getCount.n++;
      return row;
    },
    rename: async (_id, patch, pageTitle) => {
      if (opts.renameCount) opts.renameCount.n++;
      const err = opts.onRenameFail?.();
      if (err) throw new Error(err);
      row = {
        ...row,
        ...(patch.title !== undefined ? { title: patch.title || pageTitle || "Doc", titleSet: Boolean(patch.title) } : {}),
        ...(patch.slug !== undefined ? { slug: patch.slug || "doc", slugSet: Boolean(patch.slug) } : {}),
      };
      return { doc: row };
    },
    add: async () => ({ doc: row }),
    edited: async () => ({ doc: row, renamed: false }),
    setPages: async (_id, n) => {
      opts.pagesHistory?.push(n);
    },
    setExpires: async () => {},
    keep: async () => {},
    remove: async () => {},
    decide: async (who, doc, list) =>
      who ? (list.find((p) => p.login === who.login)?.role ?? (who.login === doc.owner ? "owner" : null)) : null,
    permissions: async () => {
      if (opts.onPermsFail?.()) throw new Error("perms down");
      return perms;
    },
    activity: { add: async () => {}, mergeFellBack: async (doc) => void opts.fellBack?.push(doc) },
    config: {
      get: async (k) =>
        k === "max_file_mb"
          ? opts.maxFileMb === undefined
            ? 100
            : opts.maxFileMb
          : k === "max_project_gb"
            ? (opts.maxProjectGb ?? 5)
            : null,
    },
  };
  return {
    storage,
    reanchor: () => {},
    ...(opts.noBlobs ? {} : blobs ? { blobs } : {}),
    directory,
    tabs: { count: () => 0, closeAll: () => {} },
    sandbox: async () => {
      throw new Error("no sandbox");
    },
    ...(opts.render ? { render: opts.render } : {}),
    ...(opts.diskStorage ? { disk: { storage: () => opts.diskStorage! } } : {}),
    ...(opts.avatarOf ? { avatarOf: opts.avatarOf } : {}),
    ...(opts.onProblem ? { onProblem: opts.onProblem } : {}),
    ...(opts.viewChanged ? { viewChanged: opts.viewChanged } : {}),
    descriptionKey: async () => "",
    sites: { forget: async () => {} },
    timing: {
      idleMs: 60_000,
      maxMs: 300_000,
      writeDelay: 60_000,
      fileDelay: 60_000,
      ...(opts.holdMs != null ? { holdMs: opts.holdMs } : {}),
      ...(opts.viewTellMs != null ? { viewTellMs: opts.viewTellMs } : {}),
    },
    background: (p) => {
      opts.bgPromises?.push(p);
    },
    log: (m) => {
      opts.logs?.push(m);
    },
  };
}
