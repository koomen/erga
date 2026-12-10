// Helpers for the client pages' oracles (./pages-versions.ts).

import type { Publishing } from "../../../client/pages/settings-publishing.ts";
import type { Settings, SettingsHost } from "../../../client/pages/settings.ts";
import type { Version } from "../../../client/pages/versions.ts";
import { BASE_NOW } from "./admin-dom-harness.ts";

let pagesLock: Promise<void> = Promise.resolve();
export async function withPagesLock<T>(fn: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const prev = pagesLock;
  pagesLock = new Promise<void>((r) => {
    release = r;
  });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

let cachedMount: ((host: SettingsHost) => Settings) | null = null;
export async function getSettingsMount(): Promise<(host: SettingsHost) => Settings> {
  if (cachedMount) return cachedMount;
  const modPath = "../../../client/pages/settings.ts";
  await import(`${modPath}?pages-settings=1`);
  cachedMount = window.ergaSettings!.mount;
  return cachedMount;
}

export const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

export function makePub(overrides: Partial<Publishing> = {}): Publishing {
  return {
    canPublish: true,
    domain: null,
    serving: false,
    bars: false,
    state: "free",
    at: null,
    version: null,
    error: null,
    by: null,
    locked: false,
    domains: [
      { domain: "erga.example.com", erga: true, document: null },
      { domain: "blog.example.com", erga: false, document: { id: "doc-other", title: "Other <Blog>", address: "/ada/blog" } },
      { domain: "docs.example.com", erga: false, document: null },
    ],
    ...overrides,
  };
}

export function makeVersion(n: number, overrides: Partial<Version> = {}): Version {
  return {
    id: `v${n}`,
    n,
    at: new Date(BASE_NOW - (20 - n) * 60_000).toISOString(),
    authors: ["Ada"],
    description: `Change ${n}`,
    ...overrides,
  };
}
