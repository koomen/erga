// A document's versions as the settings popover shows them: the contract's
// shapes, the bounded list window (latest RECENT, explicit older pages, and an
// apart published version), and a version's time of day (how long ago is shared/time.ts's timeAgo).

export interface Version {
  readonly id: string;
  readonly n: number;
  readonly at: string;
  readonly authors: readonly string[];
  readonly description: string | null;
}
/** versions's answer. `pending`: edits since the current version, not cut into one yet. */
export interface Versions {
  readonly current: Version;
  readonly versions: readonly Version[];
  readonly total: number;
  readonly canEdit: boolean;
  readonly pending?: boolean;
}

/** How many versions the popover shows at first, and loads at a time after. */
export const RECENT = 10;
/** How many latest versions show above the gap when the published version is older than the latest RECENT. */
const APART_HEAD = 5;

/** Pure state of the popover's versions list. */
export interface VersionsList {
  /** The latest `versions` response from the server, or null before load / after revocation. */
  readonly data: Versions | null;
  /** Published version currently shown apart (older than the latest RECENT), or null. */
  readonly apart: number | null;
  /** How many times the person pressed "Show older versions" in the current view (each adds RECENT). */
  readonly olderPages: number;
  /** Older versions explicitly loaded by "Show older versions" (contiguous tail, or below `around`). */
  readonly older: ReadonlyMap<number, Version>;
  /** The ~5 versions around `apart`, loaded once per apart version. */
  readonly around: ReadonlyMap<number, Version>;
}

export const EMPTY_VERSIONS: VersionsList = {
  data: null,
  apart: null,
  olderPages: 0,
  older: new Map(),
  around: new Map(),
};

/** Latest versions from one server answer, deduplicated by number, newest first. */
function latestOf(data: Versions): Version[] {
  const byN = new Map<number, Version>();
  for (const v of data.versions) byN.set(v.n, v);
  byN.set(data.current.n, data.current);
  return [...byN.values()].sort((a, b) => b.n - a.n);
}

/** The published version when it's older than the latest RECENT (so it shows apart after a gap). */
export function apartVersion(data: Versions | null, published: number | null): number | null {
  if (!data || published == null) return null;
  const oldestRecent = latestOf(data).slice(0, RECENT).at(-1)!.n;
  return published < oldestRecent ? published : null;
}

/** Contiguous older versions immediately below `latest`, up to `want` total versions. */
function contiguousOlder(latest: readonly Version[], pool: ReadonlyMap<number, Version>, want: number): Map<number, Version> {
  const kept = new Map<number, Version>();
  const tailBudget = want - latest.length;
  let nextN = latest.at(-1)!.n - 1;
  while (kept.size < tailBudget && nextN >= 1) {
    const v = pool.get(nextN);
    if (!v) break;
    kept.set(nextN, v);
    nextN--;
  }
  return kept;
}

/** Updates the apart target when the document's published version changes. */
export function syncPublished(state: VersionsList, published: number | null): VersionsList {
  const nextApart = apartVersion(state.data, published);
  if (nextApart == state.apart) return state;
  return { data: state.data, apart: nextApart, olderPages: 0, older: new Map(), around: new Map() };
}

/** Applies a fresh `versions` response without letting refreshes grow the shown list. */
export function applyRefresh(state: VersionsList, d: Versions, published: number | null): VersionsList {
  const reset = state.data != null && d.total < state.data.total;
  const nextApart = apartVersion(d, published);
  if (reset || nextApart != state.apart) {
    return { data: d, apart: nextApart, olderPages: 0, older: new Map(), around: new Map() };
  }
  if (nextApart != null) {
    const fresh = new Map(latestOf(d).map((v) => [v.n, v]));
    const around = new Map(state.around);
    for (const n of around.keys()) {
      const f = fresh.get(n);
      if (f) around.set(n, f);
    }
    return { ...state, data: d, around };
  }
  if (state.olderPages == 0) {
    return { data: d, apart: null, olderPages: 0, older: new Map(), around: new Map() };
  }
  const want = RECENT * (1 + state.olderPages);
  const latest = latestOf(d);
  const pool = new Map(state.older);
  for (const v of latestOf(state.data!)) pool.set(v.n, v);
  for (const v of latest) pool.set(v.n, v);
  const kept = contiguousOlder(latest, pool, want);
  const shownCount = Math.min(want, latest.length) + kept.size;
  const olderPages = Math.max(0, Math.ceil((shownCount - RECENT) / RECENT));
  return { data: d, apart: null, olderPages, older: kept, around: new Map() };
}

/** Applies one "Show older versions" fetch (bridging any concurrent refresh via `bridge`). */
export function applyOlder(state: VersionsList, fetched: readonly Version[], bridge: readonly Version[] = []): VersionsList {
  if (!state.data || !fetched.length) return state;
  const olderPages = state.olderPages + 1;
  if (state.apart != null) {
    const older = new Map(state.older);
    for (const v of fetched) older.set(v.n, v);
    return { ...state, olderPages, older };
  }
  const want = RECENT * (1 + olderPages);
  const latest = latestOf(state.data);
  const pool = new Map(state.older);
  for (const v of bridge) pool.set(v.n, v);
  for (const v of fetched) pool.set(v.n, v);
  for (const v of latest) pool.set(v.n, v);
  const kept = contiguousOlder(latest, pool, want);
  return { ...state, olderPages, older: kept };
}

/** Applies the five versions fetched around an apart published version. */
export function applyAround(state: VersionsList, forApart: number, fetched: readonly Version[]): VersionsList {
  if (!state.data || state.apart != forApart) return state;
  const around = new Map<number, Version>();
  for (const v of fetched) around.set(v.n, v);
  return { ...state, around };
}

/** The versions the popover shows, newest first. */
export function visibleVersions(state: VersionsList): Version[] {
  if (!state.data) return [];
  const latest = latestOf(state.data);
  if (state.apart != null) {
    const bottom = new Map(state.older);
    for (const v of state.around.values()) bottom.set(v.n, v);
    return [...latest.slice(0, APART_HEAD), ...[...bottom.values()].sort((a, b) => b.n - a.n)];
  }
  const want = RECENT * (1 + state.olderPages);
  const head = latest.slice(0, want);
  const tail = [...state.older.values()].sort((a, b) => b.n - a.n);
  return [...head, ...tail];
}

/** Extra `limit` for `versions` refreshes when the person has expanded older pages in normal view. */
export function refreshLimit(state: VersionsList): number | undefined {
  return state.apart == null && state.olderPages > 0 ? Math.min(100, RECENT * (1 + state.olderPages)) : undefined;
}

/** A time of day, with the date if it isn't today: "3:42 PM", "Oct 2, 3:42 PM". */
export function clock(iso: string, now = Date.now()): string {
  const d = new Date(iso);
  const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return d.toDateString() == new Date(now).toDateString()
    ? time
    : `${d.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${time}`;
}
