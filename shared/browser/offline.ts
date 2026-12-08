// Erga's service worker (client/inline/offline-sw.ts), for a page of the editor's: it registers it, and asks it to keep
// what the page loaded before the worker was its own (the first time, the page came before the worker), so a reload
// with no connection opens it as it was.
//
// Trap: an unregistered service worker still answers the pages it controls until they go, and another tab's editor
// still writes after a sign-out. A new writer goes through `keepWrite`. A read of the copy uses `caches.match`, never
// `caches.open`: that makes the copy again.

import {
  KEPT_AT,
  keptAddress,
  KEPT_DB,
  LOADER_CACHE,
  OFFLINE_CACHE,
  ORIGINS_KEY,
  PAGE_HEADER,
  PF_HEADER,
  SIGNED_OUT,
  WORKER_PATH,
} from "../offline";
import { headIn, pageAgain } from "../page-html";
import { encodePath } from "../../document/model/pages";
import { type Offline, type OfflineEffect, type OfflineEvent, offlineStep } from "./offline-state";

/** This page's sign-in (keepOffline): the writers of this page wait for it. */
let signedIn: Promise<void> = Promise.resolve();

/** Marks this origin signed in without registering the legacy offline worker (for parent-fetch pages origins). */
export async function signInOffline(): Promise<void> {
  await (signedIn = offlineEvent("sign-in"));
}

/**
 * Registers the worker, and keeps the files this page loaded and the page itself at `page` (the shell's address;
 * not the editor's page, which puts its own in: page-runtime/room/offline-page.ts). On a pages origin (`page == null`),
 * loaded resources are cached directly from the frame window (which carries the Partitioned pass cookie that Chrome
 * omits inside cross-site service worker fetches). Whether this origin has the worker. The page that calls it is
 * signed in: first it takes away the "signed out" mark of an earlier sign-out.
 */
export async function keepOffline(page: string | null): Promise<boolean> {
  await (signedIn = offlineEvent("sign-in"));
  const sw = navigator.serviceWorker;
  if (!sw) return false;
  const got = await sw.register(WORKER_PATH, { scope: "/" }).catch(() => sw.getRegistration("/"));
  if (!got) return false;
  if (page == null) {
    const keep = () => void keepWindowFiles();
    void sw.ready.then(keep);
    if (document.readyState != "complete") addEventListener("load", keep, { once: true });
  } else {
    const keep = () =>
      void sw.ready.then((r) => {
        const pf = (window as { ergaFrames?: { pfFetched?: { url: string; page: boolean }[] } }).ergaFrames?.pfFetched;
        r.active?.postMessage({ type: "erga-keep", urls: loaded(), page, ...(pf?.length ? { pf } : {}) });
      });
    keep();
    if (document.readyState != "complete") addEventListener("load", keep, { once: true });
  }
  return true;
}

/**
 * Updates the app-origin OFFLINE_CACHE snapshot of a parent-fetch HTML page from edited text, reusing the authentic
 * server-generated Erga head and headers (CSP: sandbox, X-Erga-Frame-CSP) already cached for `/d/<docId>/files/<path>`.
 */
export async function keepParentFetchPage(docId: string, path: string, text: string, query = ""): Promise<boolean> {
  if (typeof caches == "undefined") return false;
  const url = `${location.origin}/d/${encodeURIComponent(docId)}/files/${encodePath(path)}${query}`;
  const at = keptAddress(url);
  let base = await caches.match(at, { cacheName: OFFLINE_CACHE }).catch(() => undefined);
  if (!base && navigator.onLine) {
    const r = await fetch(url, {
      credentials: "same-origin",
      cache: "no-store",
      headers: { [PF_HEADER]: "1", [PAGE_HEADER]: "1" },
    }).catch(() => null);
    if (r?.ok) base = r;
  }
  if (!base) return false;
  const head = headIn(await base.text());
  if (head == null) return false;
  const page = pageAgain(head, text);
  if (page == null) return false;
  const headers = new Headers(base.headers);
  headers.delete("content-length");
  headers.set(KEPT_AT, String(Date.now()));
  const write = async () => (await caches.open(OFFLINE_CACHE)).put(at, new Response(page, { status: 200, headers }));
  return keepWrite(write, () => caches.delete(OFFLINE_CACHE)).catch(() => false);
}

/** Caches this frame's loaded subresources directly from the window into OFFLINE_CACHE (respecting sign-out via keepWrite). */
async function keepWindowFiles(): Promise<void> {
  if (typeof caches == "undefined") return;
  await Promise.all(
    loaded().map(async (url) => {
      try {
        const u = new URL(url);
        const same = u.origin == location.origin;
        if (same && /^\/(api|auth|mcp|oauth|tokens|__erga|_edge)(\/|$)|^\/erga-(sw\.js|clear|warm)$/.test(u.pathname)) return;
        if (await caches.match(url, { cacheName: OFFLINE_CACHE })) return;
        const res = await fetch(url, {
          credentials: "same-origin",
          mode: same ? "same-origin" : "cors",
          cache: "force-cache",
          ...(same ? { headers: { "x-erga-keep": "1" } } : {}),
        });
        if (res.status != 200 || res.redirected || res.type == "opaque") return;
        const headers = new Headers(res.headers);
        headers.set(KEPT_AT, String(Date.now()));
        const body = await res.blob();
        await keepWrite(
          async () => (await caches.open(OFFLINE_CACHE)).put(url, new Response(body, { status: 200, statusText: res.statusText, headers })),
          () => caches.delete(OFFLINE_CACHE)
        );
      } catch {}
    })
  );
}

/** Notes a pages origin that keeps copies (the shell's document's), for sign-out to clear (client/inline/sign-out.ts). */
export function rememberOrigin(origin: string): void {
  try {
    const all = new Set<string>(JSON.parse(localStorage.getItem(ORIGINS_KEY) ?? "[]"));
    if (all.has(origin)) return;
    all.add(origin);
    localStorage.setItem(ORIGINS_KEY, JSON.stringify([...all]));
  } catch {
    /* no storage */
  }
}

/** Sign-out: marks this origin signed out, then deletes what it keeps for offline: the replicas, the copy, the worker. */
export function clearOffline(): Promise<void> {
  return offlineEvent("sign-out");
}

/**
 * This origin's state: signed out while the mark (an empty IndexedDB database) is there. The worker reads it too. (Not
 * in Cache Storage: a read there waits behind the copy's large writes, and the editor's start waits for the read.)
 */
async function offlineState(): Promise<Offline> {
  const names = await (async () => indexedDB.databases())().catch(() => []);
  return names.some((d) => d.name == SIGNED_OUT) ? "signed-out" : "keeping";
}

async function offlineEvent(event: "sign-in" | "sign-out"): Promise<void> {
  for (const effect of offlineStep(await offlineState(), event).effects) await EFFECTS[effect]?.();
}

/** Deletes the shell's offline metadata (cached hello and pending title renames) from localStorage. */
function clearLocal(): void {
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k && (k.startsWith("erga:hello:") || k.startsWith("erga:title:"))) localStorage.removeItem(k);
    }
  } catch {
    /* no storage */
  }
}

/** What sign-in and sign-out do (a writer does `write` and `undo`: keepWrite). */
const EFFECTS: Partial<Record<OfflineEffect, () => Promise<unknown>>> = {
  mark: () =>
    idb(
      () => indexedDB.open(SIGNED_OUT),
      (r) => r.result.close()
    ),
  unmark: () => idb(() => indexedDB.deleteDatabase(SIGNED_OUT)),
  clear: () => {
    clearLocal();
    return Promise.all([
      deleteKept(),
      typeof caches == "undefined" ? null : caches.delete(OFFLINE_CACHE).catch(() => false),
      typeof caches == "undefined" ? null : caches.delete(LOADER_CACHE).catch(() => false),
      navigator.serviceWorker
        ?.getRegistrations()
        .then((rs) =>
          Promise.all(rs.filter((r) => (r.active ?? r.waiting ?? r.installing)?.scriptURL.endsWith(WORKER_PATH)).map((r) => r.unregister()))
        )
        .catch(() => null),
    ]);
  },
};

/**
 * A writer's write into what this origin keeps (the replicas, the copy): only while signed in. If sign-out came while
 * it wrote, `undo` deletes what it wrote. Whether it wrote.
 */
export async function keepWrite(write: () => Promise<unknown>, undo: () => Promise<unknown>): Promise<boolean> {
  await signedIn;
  const step = async (event: OfflineEvent) => offlineStep(await offlineState(), event).effects;
  if (!(await step("write")).includes("write")) return false;
  await write();
  if ((await step("wrote")).includes("undo")) await undo();
  return true;
}

/** Deletes the replicas this origin keeps (page-runtime/room/kept.ts). */
export function deleteKept(): Promise<void> {
  return idb(() => indexedDB.deleteDatabase(KEPT_DB));
}

/** Once an IndexedDB request is done, failed or blocked (`then`: on success). */
function idb<R extends IDBRequest>(ask: () => R, then?: (r: R) => void): Promise<void> {
  return new Promise<void>((resolve) => {
    let r: R;
    try {
      r = ask();
    } catch {
      return resolve();
    }
    r.onsuccess = () => {
      then?.(r);
      resolve();
    };
    r.onerror = () => resolve();
    if (r instanceof IDBOpenDBRequest) r.onblocked = () => resolve();
  });
}

/** The files this page loaded (not what its script fetched, its frames, nor its media). */
function loaded(): string[] {
  return (performance.getEntriesByType("resource") as PerformanceResourceTiming[])
    .filter((e) => !/^(xmlhttprequest|fetch|beacon|video|audio|iframe|frame|other)$/.test(e.initiatorType))
    .map((e) => e.name)
    .filter((u) => u.startsWith("http"));
}
