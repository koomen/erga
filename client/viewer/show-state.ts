// What a reader's page does with each version the document's socket says (client/viewer/live.ts, its owner): the one
// state, and what moves it. A version that changes only other pages shows at once, with nothing to do; one that
// changes this page's text or files is shown 2 s after the last reload at the soonest, in place if the frame can
// (patch, check), and by a reload of the frame if it can't, or if what changed is not known. Never in a hidden tab, nor
// while the editor or the comments are open in this page: it shows as the tab shows again, or with the next version.
//
//   shown --view--> behind (hidden, editing) | waiting (2 s after the last reload) | shown (skipped, asked, reloaded)
//   behind, waiting --show--> the same choice
//   any --nav--> shown (the frame loaded the page fresh)
//
// An answer to an ask reloads the frame only if no reload since has shown a later ask's version, and the frame has
// not moved to another page: a late answer to an older ask never takes the frame back to the older version. One that
// comes while the editor is open leaves the version not shown (behind), to load as the editor closes.

import { diffDigests, scopeViewPaths } from "../../shared/browser/live-scope";

/** The frame's reloads are this far apart at the least. */
export const RELOAD_GAP_MS = 2000;

/** What the owner reads of the page at an event. `pages`: the page has the address of the document's files. */
export interface ShowEnv {
  readonly now: number;
  readonly hidden: boolean;
  readonly editing: boolean;
  readonly page: string;
  readonly pages: boolean;
}

interface Fields {
  /** The version the frame shows; `wanted`: the last the socket said. */
  readonly shown: string;
  readonly wanted: string;
  /** The files that changed since `shown`; null: not known (a greet without digests, or more than 100 files). */
  readonly changed: readonly string[] | null;
  /** Who wrote the change not yet shown ("": not said). */
  readonly by: string;
  /** The frame's page loads (erga-nav): an ask of an earlier page is answered for nothing. */
  readonly nav: number;
  /** When the frame last reloaded (ms). */
  readonly last: number;
  /** The digests of the document's files at `wanted`, to diff with the next greet's. */
  readonly digests: Readonly<Record<string, string>> | null;
  /** Asks made, and the last ask that a reload since has covered. */
  readonly asked: number;
  readonly fresh: number;
}

/** shown: the frame shows the version wanted; behind: not yet, the tab is hidden or the editor open; waiting: for the
 * last reload to be RELOAD_GAP_MS old. */
export type ShowState = { readonly at: "shown" | "behind" | "waiting" } & Fields;

export type ShowEvent =
  /** The socket's word (its fields as they came: the step checks them). */
  | {
      readonly type: "view";
      readonly ver: string;
      readonly by?: unknown;
      readonly paths?: unknown;
      readonly digests?: unknown;
      readonly env: ShowEnv;
    }
  /** The tab shows again, or the wait ended. */
  | { readonly type: "show"; readonly env: ShowEnv }
  /** The frame loaded another page itself. */
  | { readonly type: "nav" }
  /** The frame's answer to ask `n` (its silence is "reload"). */
  | {
      readonly type: "answer";
      readonly n: number;
      readonly nav: number;
      readonly by: string;
      readonly reload: boolean;
      readonly env: ShowEnv;
    };

export type ShowEffect =
  /** A new version: the frames' cached version is old. */
  | { readonly do: "forget" }
  | { readonly do: "wait"; readonly ms: number }
  | { readonly do: "reload"; readonly ver: string; readonly by: string }
  | { readonly do: "check"; readonly paths: readonly string[]; readonly n: number; readonly nav: number; readonly by: string }
  | {
      readonly do: "patch";
      readonly page: string;
      readonly assets: readonly string[];
      readonly n: number;
      readonly nav: number;
      readonly by: string;
    };

export const showStart = (ver: string): ShowState => ({
  at: "shown",
  shown: ver,
  wanted: ver,
  changed: [],
  by: "",
  nav: 0,
  last: 0,
  digests: null,
  asked: 0,
  fresh: 0,
});

type Next = { state: ShowState; effects: ShowEffect[] };

export function showStep(s: ShowState, e: ShowEvent): Next {
  if (e.type == "nav") return { state: { ...s, at: "shown", nav: s.nav + 1, changed: [], by: "", shown: s.wanted }, effects: [] };
  if (e.type == "show") return show(s, e.env, []);
  if (e.type == "answer") {
    if (!e.reload || e.nav != s.nav || e.n <= s.fresh) return { state: s, effects: [] };
    // (Not while the editor is open: what changed is then not known, and the frame reloads as the editor closes.)
    if (e.env.editing) return { state: { ...s, at: "behind", changed: null, fresh: s.asked }, effects: [] };
    return { state: { ...s, last: e.env.now, fresh: s.asked }, effects: [{ do: "reload", ver: s.shown, by: e.by }] };
  }
  const full = !Array.isArray(e.paths) && e.digests && typeof e.digests == "object" ? (e.digests as Record<string, string>) : null;
  let { changed, by, digests } = s;
  const effects: ShowEffect[] = [];
  if (e.ver != s.wanted) {
    effects.push({ do: "forget" });
    const paths = Array.isArray(e.paths) ? (e.paths as string[]) : diffDigests(digests, full);
    changed = changed && paths ? [...new Set([...changed, ...paths])] : null;
    if (typeof e.by == "string" && e.by) by = e.by;
  }
  if (full) digests = { ...full };
  else if (Array.isArray(e.paths) && e.digests && typeof e.digests == "object" && digests) {
    const next = { ...digests };
    for (const [p, d] of Object.entries(e.digests as Record<string, string | null>)) {
      if (d == null) delete next[p];
      else next[p] = d;
    }
    digests = next;
  } else if (!Array.isArray(e.paths)) digests = null;
  return show({ ...s, wanted: e.ver, changed, by, digests }, e.env, effects);
}

/** Shows the version wanted, if it changes this page: now, or once the last reload is RELOAD_GAP_MS old. */
function show(f: Fields, env: ShowEnv, effects: ShowEffect[]): Next {
  if (f.wanted == f.shown && f.changed?.length === 0) return { state: { ...f, at: "shown" }, effects };
  if (env.hidden || env.editing) return { state: { ...f, at: "behind" }, effects };
  const scoped = scopeViewPaths(env.page, f.changed ? [...f.changed] : null);
  const done = { ...f, shown: f.wanted, changed: [], by: "" };
  if (scoped.action == "skip") return { state: { ...done, at: "shown" }, effects };
  const wait = f.last + RELOAD_GAP_MS - env.now;
  if (wait > 0) return { state: { ...f, at: "waiting" }, effects: [...effects, { do: "wait", ms: wait }] };
  if (scoped.action == "reload" || !env.pages)
    return {
      state: { ...done, at: "shown", last: env.now, fresh: f.asked },
      effects: [...effects, { do: "reload", ver: f.wanted, by: f.by }],
    };
  const n = f.asked + 1;
  const ask: ShowEffect =
    scoped.action == "check"
      ? { do: "check", paths: scoped.paths, n, nav: f.nav, by: f.by }
      : { do: "patch", page: env.page, assets: scoped.assets, n, nav: f.nav, by: f.by };
  return { state: { ...done, at: "shown", asked: n }, effects: [...effects, ask] };
}
