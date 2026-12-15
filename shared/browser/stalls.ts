// What froze the page: each frame this window drew over STALL_MS late, as one console warning ("Erga stall: …"), so
// page_log console names the culprit of a freeze the person saw (the shell's own lines come with the page's, as
// "editor": client/shell/page-requests.ts). Always on, in the shell and in the editor's page frame; the last ones also
// stay in `window.__ergaStalls`, for eval_in_page.
//
// A line has the frame's length and its blocking part, the scripts the browser blames (Long Animation Frames: the
// function, its file and offset, and what called it), what happened just before (`noteMessage`, `noteBytes`,
// `noteFiles`: a socket's message over 1 KB with its type, what the room sent, the files it changed; the tab hidden or
// shown), the heap, and the window right after it (its elements, how long one layout of it takes, and what its owner
// adds: the shell, the agent's log). Pure text building (`stallLine`, `messageNote`) stays apart from the observer, so it
// tests without a browser.

/** A frame longer than this is a stall. */
export const STALL_MS = 300;
/** How far back a note counts for a frame (ms before its start). */
const NOTE_WINDOW_MS = 2000;
const KEEP = 30;

/** One script the browser blames for a long frame (PerformanceScriptTiming's fields). */
export interface StallScript {
  duration: number;
  invoker?: string;
  invokerType?: string;
  sourceURL?: string;
  sourceFunctionName?: string;
  sourceCharPosition?: number;
  forcedStyleAndLayoutDuration?: number;
}

export interface Stall {
  where: string;
  /** When it was (ms since the epoch). */
  at: number;
  duration: number;
  blocking: number;
  render?: number;
  scripts: StallScript[];
  notes: string[];
  heapMB?: number;
  /** The window's elements, and what its owner adds (watchStalls's `state`), right after the stall. */
  after?: string;
}

const s = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);
const file = (url = "") => url.replace(/[?#].*$/, "").replace(/^.*\//, "") || "?";

/** The console line for a stall. */
export function stallLine(st: Stall): string {
  const parts = [
    `Erga stall: ${s(st.duration)} frame in the ${st.where} (${s(st.blocking)} blocking${st.render ? `, ${s(st.render)} style and layout` : ""})`,
  ];
  const scripts = [...st.scripts].sort((a, b) => b.duration - a.duration).slice(0, 4);
  if (scripts.length)
    parts.push(
      `scripts: ${scripts
        .map(
          (x) =>
            `${s(x.duration)} ${x.sourceFunctionName || "(anonymous)"} in ${file(x.sourceURL)}${x.sourceCharPosition != null && x.sourceCharPosition >= 0 ? `@${x.sourceCharPosition}` : ""} ← ${x.invoker || x.invokerType || "?"}${x.forcedStyleAndLayoutDuration ? ` (layout ${s(x.forcedStyleAndLayoutDuration)})` : ""}`
        )
        .join("; ")}`
    );
  if (st.notes.length) parts.push(`before it: ${st.notes.join("; ")}`);
  if (st.heapMB != null) parts.push(`heap ${st.heapMB} MB`);
  if (st.after) parts.push(`after it: ${st.after}`);
  return parts.join(" · ");
}

const notes: { t: number; text: string }[] = [];
// (Not in a window with no clock: the tests' fake ones.)
let on = false;
function note(text: string): void {
  if (!on) return;
  notes.push({ t: performance.now(), text });
  if (notes.length > 40) notes.shift();
}
/** A message on the socket `name` (live.ts's sockets: "agent", "news", "view"), as a note: its type and size. */
export const messageNote = (name: string, data: string) =>
  `the ${name} socket sent ${/"type":"(\w+)"/.exec(data.slice(0, 200))?.[1] ?? "a message"} of ${Math.round(data.length / 1000)} KB`;
/** A socket's message: one over 1 KB is a note (the small ones, an agent's streamed words, would push the rest out). */
export const noteMessage = (name: string, data: unknown) => typeof data == "string" && data.length > 1000 && note(messageNote(name, data));
/** A message of the room's, of `bytes`: a big one is a note. */
export const noteBytes = (bytes: number) => bytes > 1000 && note(`the room sent ${Math.round(bytes / 1000)} KB`);
/** Files that the room's changes touched here. */
export const noteFiles = (paths: Set<string>) =>
  paths.size && note(`it changed ${[...paths].slice(0, 3).join(", ")}${paths.size > 3 ? ` and ${paths.size - 3} more` : ""}`);

const heap = () => {
  const m = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
  return m ? Math.round(m.usedJSHeapSize / 1e6) : undefined;
};

type FrameEntry = PerformanceEntry & { blockingDuration: number; styleAndLayoutStart?: number; scripts?: StallScript[] };

/**
 * How long one style and layout of the whole window takes now (the body 1 px narrower, and back): a stall's forced
 * layout over this is how many layouts it did. At most once a minute, and never again once it took long: it runs in the
 * observer's frame, and a slow one would make a stall of its own, and so on.
 */
let probedAt = -Infinity,
  probeSlow = false;
function layoutMs(): number | null {
  if (probeSlow || performance.now() - probedAt < 60_000) return null;
  probedAt = performance.now();
  const b = document.body,
    was = b.style.width,
    t = performance.now();
  b.style.width = `${b.clientWidth - 1}px`;
  void b.offsetHeight;
  b.style.width = was;
  void b.offsetHeight;
  const took = (performance.now() - t) / 2;
  probeSlow = took > STALL_MS / 4;
  return took;
}

const layoutText = () => {
  const took = layoutMs();
  return took == null ? "" : `a layout ${s(took)}`;
};

/** Starts the recorder in this window, as `where` ("shell", "editor"); `state`: what else to say of it after a stall. */
export function watchStalls(where: string, state?: () => string): void {
  if (!globalThis.PerformanceObserver?.supportedEntryTypes?.includes("long-animation-frame")) return;
  on = true;
  const kept: Stall[] = [];
  (window as Window & { __ergaStalls?: Stall[] }).__ergaStalls = kept;
  let hiddenAt = 0;
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) hiddenAt = performance.now();
    note(`${document.hidden ? "hidden" : `shown after ${s(performance.now() - hiddenAt)} hidden`}, heap ${heap() ?? "?"} MB`);
  });
  new PerformanceObserver((list) => {
    for (const e of list.getEntries() as FrameEntry[]) {
      if (e.duration < STALL_MS) continue;
      const st: Stall = {
        where,
        at: Math.round(performance.timeOrigin + e.startTime),
        duration: e.duration,
        blocking: e.blockingDuration,
        ...(e.styleAndLayoutStart ? { render: e.startTime + e.duration - e.styleAndLayoutStart } : {}),
        scripts: (e.scripts ?? []).map((x) => ({
          duration: x.duration,
          invoker: x.invoker,
          invokerType: x.invokerType,
          sourceURL: x.sourceURL,
          sourceFunctionName: x.sourceFunctionName,
          sourceCharPosition: x.sourceCharPosition,
          forcedStyleAndLayoutDuration: x.forcedStyleAndLayoutDuration,
        })),
        notes: notes.filter((n) => n.t >= e.startTime - NOTE_WINDOW_MS && n.t <= e.startTime + e.duration).map((n) => n.text),
        heapMB: heap(),
        after: [`${document.getElementsByTagName("*").length} elements`, layoutText(), state?.()].filter(Boolean).join(", "),
      };
      kept.push(st);
      if (kept.length > KEEP) kept.shift();
      console.warn(stallLine(st));
    }
  }).observe({ type: "long-animation-frame", buffered: true });
}
