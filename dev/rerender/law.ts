// The law of re-renders: which of a person's or the world's events may make the document they view or edit render
// again (a new document in the tab or in its frame, a large part of the page replaced, a blank frame painted, the page
// no longer where they were), and which may only change it in place. Everything else may cause none.
// Pure: the browser driver (./run.ts) records what the tab showed (./recorder.ts); `judge` says what broke the law.
// On demand, not in the suite (a history takes 20 to 90 s): `bun dev/rerender/run.ts`, by hand, for a change to what
// reloads or patches the page (client/shell, client/live, client/viewer, page-runtime's reader and room, zoom). Nothing
// runs it by itself.
// Why a law that guards no loss (the second): Pete's report of 2026-12-10, a document that renders again and nobody can
// say why; the release reload that took dictated words (the first law) was found by it.
//
// Survivors: 112 of the 134 faults planted in this file (comparisons, && and ||, !, numbers, + and -, each on its own)
// are caught by tests/unit/dev/rerender-law.test.ts (83.6%, 2026-12-11). The browser check's mutants (./run.ts,
// --mutant all) are caught 11 of 11. `unlike` (the third law), by hand (gaps.ts was paused by a gate): 11 of 11.
//   - the statement's words (3): a number or a dash in its text.
//   - a bound at the very millisecond (15): `<` as `<=` and the like, at NEAR_LOAD_MS, NAV_MS, awayMs, QUIET_MS,
//     RELOAD_MS, a turn of the tab, the note and the reload ending at the same moment: the recorder's times and the
//     steps' never meet at one millisecond.
//   - the place's tolerance of 4 px, as 0 or `>=` (2): the place a step keeps is the same element, a whole number of px.
//   - the tab's loads with a page's (`||` in `shells`) (1): a page's own load comes after its tab's, and the person's
//     input after both.
//   - the count of a step's own tab reload, `- 1` for `+ 1` (1): it is read only as zero or not.
//   - by hand (oracle-layout, 2026-12-11): `release.kind == "urgent" && ` dropped from the quiet moment's check (1): a
//     release the page can talk to is held to the away time first, which is longer.

/** What happens to the open document: one step of a history. */
export type Step =
  | { readonly k: "type"; readonly text: string } // the person types in the page (editing)
  | { readonly k: "dictate"; readonly text: string } // the person dictates: text comes with no keys (the Mac's dictation, a phone's voice keyboard)
  | { readonly k: "compose"; readonly text: string } // the person composes with an input method (IME): each word, then its commit
  | { readonly k: "select"; readonly n: number } // the person selects with Shift+ArrowLeft, n times: keys that change no text
  | { readonly k: "enter" } // the person presses Enter (a new block)
  | { readonly k: "agentText" } // an agent changes a line of text of the shown page (a tool call)
  | { readonly k: "agentStyle" } // an agent changes the page's stylesheet
  | { readonly k: "agentScript" } // an agent changes the page's script
  | { readonly k: "restart404"; readonly text?: string } // the server restarts, and answers its API 404 for a moment as it starts (the person types `text` meanwhile)
  | { readonly k: "otherText" } // another tab of a person types in the same page
  | { readonly k: "diskText" } // the file changes on disk (a local agent, an editor)
  | { readonly k: "release" } // a new release of Erga's code, which the open page's code can still talk to
  | { readonly k: "releaseWire" } // a new release that the open page's code can no longer talk to (another WIRE)
  | { readonly k: "releaseStyle" } // a release that changes only Erga's stylesheet
  | { readonly k: "hide" } // the person leaves the tab (another tab, another app): it is hidden
  | { readonly k: "show" } // and comes back to it
  | { readonly k: "zoom"; readonly dir: "in" | "out" | "reset" }
  | { readonly k: "panel" } // the agent's panel opens or closes
  | { readonly k: "reload" } // the person reloads the tab
  | { readonly k: "restart" } // the server restarts with the same code (a deploy cuts the document's room off)
  | { readonly k: "offline" }
  | { readonly k: "online" }
  | { readonly k: "read" } // the person reads: scrolls the page, a turn of the wheel every few seconds
  | { readonly k: "away" } // the person leaves the shown tab be, past the away time
  | { readonly k: "idle" }; // nothing: time passes

/** What the recorder saw, with the time it saw it (ms). */
export type Seen =
  | {
      readonly e: "load";
      readonly t: number;
      readonly where: "shell" | "page" | "aux";
      readonly nav: string;
      readonly path: string;
      readonly keep: boolean;
      /** The page's script, as it ran in this document (the test page's `window.__widget`). */
      readonly script?: number;
    }
  | { readonly e: "nodes"; readonly t: number; readonly where: "page"; readonly removed: number; readonly path: string }
  | { readonly e: "said"; readonly t: number; readonly reason: string }
  /** The tab's own document was asked for: the moment a reload starts, before the new document is there. */
  | { readonly e: "nav"; readonly t: number }
  /** A line the shell showed at the foot of the page ("Erga was updated"). */
  | { readonly e: "note"; readonly t: number; readonly text: string };

/** One step as it ran: its window [from, to), what was seen in it, the blank frames painted, where the page was before and after. */
export interface Ran {
  readonly step: Step;
  readonly from: number;
  readonly to: number;
  readonly seen: readonly Seen[];
  /** Painted frames in which the document's area was one flat colour (no document), of `frames` painted in the step. */
  readonly blank: number;
  readonly frames: number;
  readonly before: Place | null;
  readonly after: Place | null;
  /** The times of the person's input of any kind (keys, dictated text, compositions), up to this step's end. */
  readonly keys: readonly number[];
}
/** The page's scroll, the start of the text at the top of the window, and of every paragraph in the window. */
export type Place = { readonly y: number; readonly top: string; readonly shown?: readonly string[] };

/** A re-render kind, as Pete would see it. */
export type Kind =
  | "tab reload"
  | "page reload"
  | "page replaced in place"
  | "blank flash"
  | "lost place"
  | "lost text"
  | "no reload"
  | "no word why"
  | "not as fresh";

/** What each step may cause, at most one time each. A release's reload is judged apart (`judge`). */
const MAY: Record<Step["k"], readonly Kind[]> = {
  type: [],
  dictate: [],
  compose: [],
  select: [],
  enter: [],
  agentText: [],
  agentStyle: [],
  agentScript: ["page reload"],
  restart404: [],
  otherText: [],
  diskText: [],
  release: [],
  releaseWire: [],
  releaseStyle: [],
  hide: [],
  show: [],
  zoom: [],
  panel: [],
  reload: ["tab reload"],
  restart: [],
  offline: [],
  online: [],
  read: [],
  away: [],
  idle: [],
};

/**
 * Steps whose own nature scrolls the page: their place holds while the text that was at the top is still in the
 * window (a zoom scales the page about the caret or the middle; typing and Enter push the text down).
 */
const MOVES: ReadonlySet<Step["k"]> = new Set(["zoom", "panel", "enter", "type", "dictate", "compose", "select"]);

/** The person is away after AWAY_MS with no input; a page that waits for a release looks again every LOOK_MS. */
import { AWAY_MS, LOOK_MS } from "../../client/live/release-state.ts";
import { READ_MS } from "../../page-runtime/reader/reading.ts";
export { AWAY_MS, LOOK_MS, READ_MS };
/** No reload for a release within this long of the person's last input (client/live/live.ts, QUIET_MS; less a frame). */
export const QUIET_MS = 2400;
/** A reload's request comes this long at most before its document. */
const NAV_MS = 3000;
/** A large removal this close to a page's load is that load's. */
const NEAR_LOAD_MS = 1500;

/** The first law: a release's reload never takes the person's edit, nor the tab they are using. */
export const RELEASE_WAITS = {
  id: "rerender.release-waits-for-the-person",
  statement:
    "A new release of Erga that the open page's code can still talk to never reloads a tab the person is using: it " +
    "reloads it once the tab is hidden (or after 10 minutes with no input, which the client oracle holds); a server " +
    "gone for a moment meanwhile (a deploy's restart: no answer, a 5xx) changes nothing. One that the page's code can " +
    "no longer talk to (another WIRE, an API that refuses the page's call, a file of the page's that is gone) reloads it, but never while the person's edit is in flight: not within 2.5 s " +
    "of their last input of any kind (a key; text with no key, as dictation, a phone's voice keyboard or a paste from " +
    "the menu give it; an input method's composition). Either way it does reload, and every word the person typed, " +
    "dictated or composed reaches the file.",
  authority: "client/live/live.ts",
} as const;

/** The second: every re-render has a cause on the list. */
export const ONLY_FOR_A_REASON = {
  id: "rerender.only-for-a-reason",
  statement:
    "The document you view or edit renders again only for a reason you can name. Your own reload reloads the tab, and " +
    "puts you back where you were. A change to the page's script (by you, an agent or another person) reloads the " +
    "page one time, behind the one you see, where you were, with no blank frame. A new release of Erga reloads the tab " +
    'one time, where you were, and the page says "Erga was updated". Everything else - typing, dictating, Enter, an ' +
    "agent's or another person's change to text or style, a change on disk, the server restarting, a release of " +
    "Erga's stylesheet alone, zoom, the agent's panel, leaving the tab and coming back, going offline and back, time " +
    "passing - changes the page in place: no tab or page reload, no large part of the page replaced, no blank frame, " +
    "and the page stays where you were.",
  authority: "dev/rerender/law.ts",
} as const;

/** The third: a change shown in place is shown right. */
export const AS_FRESH = {
  id: "rerender.as-if-loaded-fresh",
  statement:
    "After any history, the open document shows what its version shows loaded fresh in a new tab: the same text, the " +
    "same elements with the same ids and classes, the same style and the same state of its script. What changed in " +
    "place is never shown otherwise than a reload would show it.",
  authority: "dev/rerender/law.ts",
} as const;

export const LAWS = [RELEASE_WAITS, ONLY_FOR_A_REASON, AS_FRESH] as const;

/** What the document shows (./run.ts reads it): its text, its elements (`tag#id.class`), its text's colour, its script's state. */
export interface Look {
  readonly text: string;
  readonly shape: readonly string[];
  readonly color: string;
  readonly script: number | null;
}

/** How the page as shown differs from the same version loaded fresh; null: it doesn't. */
export function unlike(shown: Look, fresh: Look): string | null {
  if (shown.text != fresh.text) {
    let i = 0;
    while (shown.text[i] == fresh.text[i]) i++;
    const at = (t: string) => JSON.stringify(t.slice(Math.max(0, i - 20), i + 40));
    return `the text at ${i}: ${at(shown.text)}, loaded fresh ${at(fresh.text)}`;
  }
  const n = Math.max(shown.shape.length, fresh.shape.length);
  for (let i = 0; i < n; i++)
    if (shown.shape[i] != fresh.shape[i]) return `element ${i}: ${shown.shape[i] ?? "none"}, loaded fresh ${fresh.shape[i] ?? "none"}`;
  if (shown.color != fresh.color) return `the text's colour: ${shown.color}, loaded fresh ${fresh.color}`;
  if (shown.script != fresh.script) return `the page's script: ${shown.script}, loaded fresh ${fresh.script}`;
  return null;
}

export interface Broken {
  readonly law: (typeof LAWS)[number]["id"];
  readonly at: number;
  readonly step: Step;
  readonly kind: Kind;
  readonly detail: string;
  /** What Erga's code said as it reloaded (erga-reload reasons), if anything. */
  readonly said: readonly string[];
}

type Found = { kind: Kind; detail: string; t: number; path?: string; script?: number };

/**
 * The kinds of re-render one step's record shows. `all`: everything seen in the history, so that a page's load at the
 * end of one step and its removals at the start of the next are one.
 */
export function kinds(r: Ran, all: readonly Seen[] = r.seen): Found[] {
  const out: Found[] = [];
  const shell = r.seen.filter((s) => s.e == "load" && s.where == "shell");
  for (const s of r.seen) {
    if (s.e == "load" && s.where == "shell") out.push({ kind: "tab reload", detail: `${s.nav} ${s.path}`, t: s.t });
    // (The page's loads as the tab boots are part of the tab's reload.)
    // (One reload of the page is a few documents: the frame's blank start, the page, the loader's own reload of it.)
    else if (
      s.e == "load" &&
      s.where == "page" &&
      !shell.length &&
      s.path != "blank" &&
      !out.some((o) => o.kind == "page reload" && o.path == s.path)
    )
      out.push({
        kind: "page reload",
        detail: `${s.nav} ${s.keep ? "swap " : ""}${s.path}`,
        t: s.t,
        path: s.path,
        ...(s.script == null ? {} : { script: s.script }),
      });
    else if (s.e == "nodes" && !shell.length && !all.some((l) => l.e == "load" && l.where == "page" && Math.abs(l.t - s.t) < NEAR_LOAD_MS))
      out.push({ kind: "page replaced in place", detail: `${s.removed} elements removed at once`, t: s.t });
  }
  if (r.blank) out.push({ kind: "blank flash", detail: `${r.blank} painted frame(s) with no document`, t: r.from });
  const b = r.before,
    a = r.after;
  if (b?.top && !a) out.push({ kind: "lost place", detail: `${JSON.stringify(b)} -> no document`, t: r.to });
  // (Reading scrolls the page where the person takes it: the place is theirs. A reload in it still shows as one.)
  else if (
    b?.top &&
    a &&
    r.step.k != "read" &&
    (MOVES.has(r.step.k) ? !(a.shown ?? [a.top]).includes(b.top) : b.top != a.top || Math.abs(b.y - a.y) > 4)
  )
    out.push({ kind: "lost place", detail: `${JSON.stringify(b)} -> ${JSON.stringify(a)}`, t: r.to });
  return out;
}

/** The time a release needs: the page hears of it at its next look (1 s in the driver), then waits; then the reload. */
const HEAR_MS = 1500;
const RELOAD_MS = 2500;

/**
 * Judges a whole history: every re-render must have an allowed cause, and a release's reload its moment. `awayMs`: how
 * long with no input makes the person away (10 minutes), `lookMs` how often a waiting page looks (30 s), `readMs` how
 * often the page tells the shell that the person reads (5 s: their last scroll may be told up to that long before it
 * ends); the driver's timescale shortens all three.
 */
export function judge(history: readonly Ran[], o: { awayMs?: number; lookMs?: number; readMs?: number } = {}): Broken[] {
  const awayMs = o.awayMs ?? AWAY_MS;
  const lookMs = o.lookMs ?? LOOK_MS;
  const readMs = o.readMs ?? READ_MS;
  const broken: Broken[] = [];
  const all = history.flatMap((r) => r.seen);
  const end = history.length ? history[history.length - 1]!.to : 0;
  // (The tab is hidden from a `hide` step's start until a `show` step's start.)
  const turns = history.flatMap((r) => (r.step.k == "hide" || r.step.k == "show" ? [{ t: r.from, hidden: r.step.k == "hide" }] : []));
  const hiddenAt = (t: number) => turns.filter((x) => x.t <= t).pop()?.hidden ?? false;
  const shells = all.filter((s) => s.e == "load" && s.where == "shell").map((s) => s.t);
  /** A release the tab hasn't reloaded for yet: one its code can talk to ("quiet"), or not ("urgent"). */
  let pending: null | { kind: "quiet" | "urgent"; at: number; t: number } = null;
  /** The tab's reloads for a release so far: a tab that reloaded a moment ago waits longer (client/live/live.ts, loopDelay). */
  const reloads: number[] = [];
  /** The page's script as the page last loaded with it. */
  let script: number | undefined;
  history.forEach((r, at) => {
    const k0 = r.step.k;
    if (k0 == "release" && !pending) pending = { kind: "quiet", at, t: r.from };
    if (k0 == "releaseWire") pending = { kind: "urgent", at, t: r.from };
    const said = r.seen.flatMap((s) => (s.e == "said" ? [s.reason] : []));
    const fail = (law: Broken["law"], kind: Kind, detail: string) => broken.push({ law, at, step: r.step, kind, detail, said });
    const used = new Map<Kind, number>();
    for (const k of kinds(r, all)) {
      if (k.kind == "tab reload") {
        // The person's own reload, one time; and no release is left for it.
        const mine = MAY[k0].includes("tab reload") && !used.get("tab reload");
        used.set("tab reload", (used.get("tab reload") ?? 0) + 1);
        const release = pending as typeof pending;
        pending = null;
        if (mine) continue;
        if (!release) {
          fail(ONLY_FOR_A_REASON.id, k.kind, k.detail);
          continue;
        }
        // (The moment the reload began: the tab's request for its document, else the new document.)
        const began = Math.max(...all.filter((s) => s.e == "nav" && s.t <= k.t && k.t - s.t < NAV_MS).map((s) => s.t), -Infinity);
        const t = Number.isFinite(began) ? began : k.t;
        reloads.push(t);
        const hidden = hiddenAt(t);
        // (The person's last input, or the tab's last load before it, as the tab counts: a viewer may have no input.)
        const last = Math.max(history[0]!.from, ...shells.filter((x) => x < t), ...r.keys.filter((x) => x <= t));
        if (release.kind == "quiet" && !hidden && t - last < awayMs - readMs)
          fail(RELEASE_WAITS.id, k.kind, "a release the page's code can talk to reloaded a tab the person is using");
        // (The quiet moment counts from input alone: a page's load is none, and a tab with no input has one at once.)
        const input = Math.max(...r.keys.filter((x) => x <= t), -Infinity);
        if (release.kind == "urgent" && !hidden && t - input < QUIET_MS)
          fail(RELEASE_WAITS.id, k.kind, `a release's reload ${t - input} ms after the person's input`);
        // (The new page says it as its document is read, or once the person is back: before the tab's next load. A tab
        // hidden to the history's end has no person back to say it to.)
        const until = Math.min(...shells.filter((x) => x > k.t), Infinity);
        const back = !hidden || turns.some((x) => x.t > t && !x.hidden);
        if (back && !all.some((s) => s.e == "note" && s.t >= t && s.t < until && /Erga was updated/.test(s.text)))
          fail(ONLY_FOR_A_REASON.id, "no word why", 'a release\'s reload, and the page did not say "Erga was updated"');
        continue;
      }
      if (k.kind == "page reload") {
        // A script's change reloads the page one time, with the new script; any other page reload has no cause.
        const fresh = k.script == null || k.script != script;
        if (k.script != null) script = k.script;
        if (MAY[k0].includes(k.kind) && fresh && !used.get(k.kind)) {
          used.set(k.kind, 1);
          continue;
        }
        fail(ONLY_FOR_A_REASON.id, k.kind, used.get(k.kind) ? `a second page reload in one step: ${k.detail}` : k.detail);
        continue;
      }
      // (A tab's reload paints its boot: no blank frame of its own to judge. The place it puts back is judged.)
      const reloaded = !!used.get("tab reload");
      if (k.kind == "blank flash" && reloaded) continue;
      fail(ONLY_FOR_A_REASON.id, k.kind, (reloaded ? "after a tab reload: " : "") + k.detail);
    }
  });
  // A release left waiting must have reloaded the tab when the history gave it the time: one the page can't talk to, once
  // the person was quiet; one it can, once the tab was hidden or the person away.
  const p = pending as null | { kind: "quiet" | "urgent"; at: number; t: number };
  if (p && history.length) {
    // (Counted from the person's last input of the whole history, or the page's load if later, as the tab counts it: a
    // due time that is never early.)
    const lastKey = Math.max(history[0]!.from, ...shells, ...history[history.length - 1]!.keys);
    const recent = reloads.filter((x) => p.t - x < 15 * 60_000);
    const delay = recent.length ? Math.min(600_000, 10_000 * 2 ** recent.length) - (p.t - recent[recent.length - 1]!) : 0;
    const heard = p.t + HEAR_MS + Math.max(0, delay);
    // (A moment the tab is hidden, and stays hidden long enough for a reload.)
    const hiddenFor = (t: number) => hiddenAt(t) && !turns.some((x) => x.t > t && x.t < t + RELOAD_MS && !x.hidden);
    const here = p.kind == "urgent" ? lastKey + QUIET_MS : lastKey + awayMs + lookMs;
    const due = Math.min(
      ...[heard, ...turns.filter((x) => x.hidden && x.t > heard).map((x) => x.t)].filter(hiddenFor),
      Math.max(heard, here)
    );
    if (due + RELOAD_MS <= end)
      broken.push({
        law: RELEASE_WAITS.id,
        at: history.length - 1,
        step: history[history.length - 1]!.step,
        kind: "no reload",
        detail:
          p.kind == "urgent"
            ? "a release the page's code can't talk to never reloaded the tab"
            : "the tab was hidden, or the person away, and it never reloaded for the release",
        said: [],
      });
  }
  return broken;
}
