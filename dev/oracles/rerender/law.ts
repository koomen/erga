// The law of re-renders: which of a person's or the world's events may make the document they view or edit render
// again (a new document in the tab or in its frame, a large part of the page replaced, a blank frame painted, the page
// no longer where they were), and which may only change it in place. Everything else may cause none.
// Pure: the browser driver (./run.ts) records what the tab showed (./recorder.ts); `judge` says what broke the law.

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
  | { readonly k: "otherText" } // another tab of a person types in the same page
  | { readonly k: "diskText" } // the file changes on disk (a local agent, an editor)
  | { readonly k: "release" } // a new release of Erga's code is served
  | { readonly k: "releaseStyle" } // a release that changes only Erga's stylesheet
  | { readonly k: "zoom"; readonly dir: "in" | "out" | "reset" }
  | { readonly k: "panel" } // the agent's panel opens or closes
  | { readonly k: "reload" } // the person reloads the tab
  | { readonly k: "restart" } // the server restarts with the same code (a deploy cuts the document's room off)
  | { readonly k: "offline" }
  | { readonly k: "online" }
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
    }
  | { readonly e: "nodes"; readonly t: number; readonly where: "page"; readonly removed: number; readonly path: string }
  | { readonly e: "said"; readonly t: number; readonly reason: string };

/** One step as it ran: its window [from, to), what was seen in it, the blank frames painted, where the page was before and after. */
export interface Ran {
  readonly step: Step;
  readonly from: number;
  readonly to: number;
  readonly seen: readonly Seen[];
  /** Painted frames in which the document's area was one flat colour (no document). */
  readonly blank: number;
  readonly before: Place | null;
  readonly after: Place | null;
  /** The times of the person's input of any kind (keys, dictated text, compositions), up to this step's end. */
  readonly keys: readonly number[];
}
export type Place = { readonly y: number; readonly top: string };

/** A re-render kind, as Pete would see it. */
export type Kind = "tab reload" | "page reload" | "page replaced in place" | "blank flash" | "lost place" | "lost text";

/** What each step may cause. `release`: the tab may reload later, at a quiet moment, one time. */
const MAY: Record<Step["k"], readonly Kind[]> = {
  type: [],
  dictate: [],
  compose: [],
  select: [],
  enter: [],
  agentText: [],
  agentStyle: [],
  agentScript: ["page reload"],
  otherText: [],
  diskText: [],
  release: [],
  releaseStyle: [],
  zoom: [],
  panel: [],
  reload: ["tab reload", "page reload", "blank flash"],
  restart: [],
  offline: [],
  online: [],
  idle: [],
};

/** Steps whose own nature moves the page (so "lost place" is not judged for them). */
const MOVES: ReadonlySet<Step["k"]> = new Set(["zoom", "panel", "enter", "type", "dictate", "compose", "select"]);

/** No reload for a release within this long of the person's last input (client/live/live.ts, QUIET_MS; less a frame). */
export const QUIET_MS = 2400;

/** The first law: a release's reload never takes the person's edit in flight, whatever their input. */
export const RELEASE_WAITS = {
  id: "rerender.release-waits-for-the-person",
  statement:
    "A new release of Erga never reloads the tab while the person's edit is in flight: not within 2.5 s of their last " +
    "input of any kind (a key; text with no key, as dictation, a phone's voice keyboard or a paste from the menu give " +
    "it; an input method's composition), and every word they typed, dictated or composed reaches the file.",
  authority: "client/live/live.ts",
} as const;

/** The second: every re-render has a cause on the list. */
export const ONLY_FOR_A_REASON = {
  id: "rerender.only-for-a-reason",
  statement:
    "The document you view or edit renders again only for a reason you can name. Your own reload reloads the tab, and " +
    "puts you back where you were. A change to the page's script (by you, an agent or another person) reloads the " +
    "page, behind the one you see, where you were, with no blank frame. A new release of Erga reloads the tab one " +
    "time. Everything else - typing, dictating, Enter, an agent's or another person's change to text or style, a " +
    "change on disk, the server restarting, a release of Erga's stylesheet alone, zoom, the agent's panel, going " +
    "offline and back, time passing - changes the page in place: no tab or page reload, no large part of the page " +
    "replaced, no blank frame, and the page stays where you were.",
  authority: "dev/oracles/rerender/law.ts",
} as const;

export const LAWS = [RELEASE_WAITS, ONLY_FOR_A_REASON] as const;

export interface Broken {
  readonly law: (typeof LAWS)[number]["id"];
  readonly at: number;
  readonly step: Step;
  readonly kind: Kind;
  readonly detail: string;
  /** What Erga's code said as it reloaded (erga-reload reasons), if anything. */
  readonly said: readonly string[];
}

/** The kinds of re-render one step's record shows. */
export function kinds(r: Ran): { kind: Kind; detail: string; t: number; path?: string }[] {
  const out: { kind: Kind; detail: string; t: number; path?: string }[] = [];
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
      out.push({ kind: "page reload", detail: `${s.nav} ${s.keep ? "swap " : ""}${s.path}`, t: s.t, path: s.path });
    else if (s.e == "nodes" && !shell.length && !r.seen.some((l) => l.e == "load" && l.where == "page" && Math.abs(l.t - s.t) < 1500))
      out.push({ kind: "page replaced in place", detail: `${s.removed} elements removed at once`, t: s.t });
  }
  if (r.blank) out.push({ kind: "blank flash", detail: `${r.blank} painted frame(s) with no document`, t: r.from });
  if (!MOVES.has(r.step.k) && r.before && r.after && r.before.top && (Math.abs(r.before.y - r.after.y) > 4 || r.before.top != r.after.top))
    out.push({ kind: "lost place", detail: `${JSON.stringify(r.before)} -> ${JSON.stringify(r.after)}`, t: r.to });
  return out;
}

/** Judges a whole history: every re-render must have an allowed cause. */
export function judge(history: readonly Ran[]): Broken[] {
  const broken: Broken[] = [];
  /** A release the tab hasn't reloaded for yet. */
  let pending = false;
  history.forEach((r, at) => {
    if (r.step.k == "release") pending = true;
    const said = r.seen.flatMap((s) => (s.e == "said" ? [s.reason] : []));
    let tabReloads = 0;
    for (const k of kinds(r)) {
      if (k.kind == "tab reload") tabReloads++;
      if (MAY[r.step.k].includes(k.kind)) continue;
      if (k.kind == "tab reload" && pending && tabReloads == 1) {
        pending = false;
        const last = Math.max(0, ...r.keys.filter((t) => t <= k.t));
        if (k.t - last < QUIET_MS)
          broken.push({
            law: RELEASE_WAITS.id,
            at,
            step: r.step,
            kind: k.kind,
            detail: `a release's reload ${k.t - last} ms after the person's input`,
            said,
          });
        continue;
      }
      // (A release's reload comes with the tab's boot: a blank frame and the place it puts back are its own.)
      if (tabReloads && (k.kind == "blank flash" || k.kind == "lost place") && !pending) {
        if (k.kind == "lost place")
          broken.push({ law: ONLY_FOR_A_REASON.id, at, step: r.step, kind: k.kind, detail: `after a tab reload: ${k.detail}`, said });
        continue;
      }
      broken.push({ law: ONLY_FOR_A_REASON.id, at, step: r.step, kind: k.kind, detail: k.detail, said });
    }
  });
  return broken;
}
