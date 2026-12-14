// problems.js: what is wrong with a typeset page's source (typeset.js), as the engine says it: which problems show,
// in what words, and who else hears of them.
//
// A problem is { bad, message, hint, file, line }: an error (`bad`) or a warning, in a file of the paper's folder
// ("main.typ"), at a line of it (0: none). A new kind of problem shows after a pause in the typing, never in the
// middle of a word. One that is gone goes at once.
//
// Who hears of them:
//   the block   each block with a problem has a mark, and says its own under its source while it is open
//   the news    the page's one line over its bar says the first, and how many more
//   Erga        for someone who may edit, the errors are in Erga's own card of problems instead (the message
//               erga-alert: shared/browser/alerts.ts), with the warnings. The card has the button that asks the agent
//               to fix them, and the agent reads what it says. While the person is in the block that every error is
//               in, no card comes; and none while a phone's keys are up, where the news says them. An alert that
//               went to the agent is off the card: it is raised again when the source changes and it is still wrong.
//               Erga's viewer also hears each error by itself (the message erga-problem, kind "source"), and tells
//               the document: the agent that saved the file last then reads it with its files.
//   the console every problem, with its file's address and line: Erga's view of a page for agents reads it there

import { blockAt, lineStart } from "./text.js";

const PAUSE_MS = 520;
/** The start of the card's name for each of the paper's problems. */
const KEY = "problem";

export const sentence = (s) => (s ? s[0].toUpperCase() + s.slice(1) : "");

/** A problem in words: "Line 3: Unknown variable: foo. Its hint." `name`: the paper's own file. `where`: with its place. */
export function words(p, name, where = true) {
  const at = !where ? "" : p.file != name ? `${p.file}${p.line ? `, line ${p.line}` : ""}: ` : p.line ? `Line ${p.line}: ` : "";
  return `${at}${p.bad ? "" : "Warning: "}${sentence(p.message)}.${p.hint ? ` ${sentence(p.hint)}.` : ""}`;
}

/**
 * The problems of the paper at the address `url`, for the editor of its file `name` (the paper's own, or another of
 * its folder); `path` is that file in its document, and `dir` the paper's folder there.
 * `editing()`: whether someone edits. `show(p)`: the caret goes to a problem's line. `changed()`: what shows changed
 * by itself (the pause ended).
 */
export function problemsFor({ name, path, dir, url, editing, show, changed }) {
  const shell = window.__ergaReader?.config.shell;
  /** Erga's viewer hears the paper: in Erga, for someone who may edit. Its card of problems takes theirs while they edit. */
  const hears = () => !!window.ergaEditor && !!shell && parent != window;
  const card = () => hears() && editing();
  const tell = (m) => parent.postMessage({ type: "erga-alert", ...m }, shell);
  /** The engine's last answer, what the file's PDF adds to it, and what shows of both. */
  let got = [],
    extra = [],
    shown = [],
    failed = false,
    run = 0,
    timer = 0,
    checkTimer = 0,
    logged = new Set(),
    /** The card's alerts by their keys, each { alert, p }; the keys by what a problem says; the errors of a card that the person closed. */
    raised = new Map(),
    ids = new Map(),
    made = 0,
    closed = new Set(),
    /** The source that the engine answered last (`heard`'s text), and the alerts that went to the agent while it was so. */
    src,
    asked = new Set();
  const key = (p) => `${p.file}|${p.message}`;
  const mine = (p) => p.file == name && p.line > 0;

  /** The problems that show are `list`. The console and Erga's viewer hear of each that did not show before. */
  function put(list) {
    shown = list;
    const was = logged;
    logged = new Set();
    for (const p of list) {
      const file = new URL(p.file, url).href,
        message = `${p.message}${p.hint ? ` (hint: ${p.hint})` : ""}`,
        line = `${file}${p.line ? `:${p.line}` : ""}: ${message}`;
      logged.add(line);
      if (was.has(line)) continue;
      console[p.bad ? "error" : "warn"](line);
      // (The page's folder, as Erga's viewer knows it.)
      const base = location.pathname.slice(0, location.pathname.lastIndexOf("/") + 1);
      if (p.bad && hears())
        parent.postMessage({ type: "erga-problem", problem: { kind: "source", message, file, line: p.line }, base }, shell);
    }
  }
  /** What shows, of what the engine says now. */
  function sort() {
    const seen = new Set(got.map((p) => `${key(p)}|${p.line}`)),
      both = [...got, ...extra.filter((p) => !seen.has(`${key(p)}|${p.line}`))],
      all = [...both.filter((p) => p.bad), ...both.filter((p) => !p.bad)];
    clearTimeout(timer);
    const fresh = (bad) => all.some((p) => p.bad == bad) && !shown.some((p) => p.bad == bad);
    if (!editing() || !(fresh(true) || fresh(false))) return put(all);
    put(all.filter((p) => shown.some((q) => q.bad == p.bad)));
    timer = setTimeout(() => {
      put(all);
      changed();
    }, PAUSE_MS);
  }

  /**
   * Erga's card: while an error shows, one alert for each problem that shows (a warning too). A problem that stays
   * as it is keeps its alert; one that changes (its line, too) ends and is raised anew, since the same alert raised
   * again would count as a second failure. The card has the newest first, so they are raised from the last. `off`:
   * no card now. Answers whether the card has the problems: it is up, or the person closed it.
   */
  function carded(skip, old, off) {
    const bad = shown.filter((p) => p.bad),
      shut = bad.length > 0 && bad.every((p) => closed.has(key(p)));
    if (!bad.length) closed = new Set();
    const list = off || !bad.length || shut || (!raised.size && bad.every((p) => skip.includes(p))) ? [] : shown.slice(0, 20);
    const want = new Map(),
      count = new Map(),
      known = new Map();
    list.forEach((p, i) => {
      const n = count.get(key(p)) || 0,
        which = `${key(p)}|${n}`,
        id = ids.get(which) || KEY + made++;
      count.set(key(p), n + 1);
      known.set(which, id);
      const where = `${p.file == name ? path : dir + p.file}${p.line ? `, line ${p.line}` : ""}`;
      const alert = JSON.stringify({
        key: id,
        kind: "error",
        source: "editor",
        title: sentence(`${p.bad ? "" : "warning: "}${p.message}`),
        detail: `${where}.${p.hint ? ` ${sentence(p.hint)}.` : ""}${i ? "" : old}`,
        ...(mine(p) && editing() ? { actions: [{ id: "show", label: "Show" }] } : {}),
        fix: `The engine reports ${p.bad ? "an error" : "a warning"} in this paper's source, ${where}: ${p.message}${p.hint ? ` (hint: ${p.hint})` : ""}. Fix it there.`,
      });
      want.set(id, { alert, p });
    });
    ids = known;
    for (const [id, a] of raised)
      if (want.get(id)?.alert != a.alert) {
        tell({ op: "end", key: id });
        raised.delete(id);
      }
    for (const [id, a] of [...want].reverse())
      if (!raised.has(id)) {
        tell({ op: "raise", alert: JSON.parse(a.alert) });
        raised.set(id, a);
        // (On the card again, as any other: no more the agent's alone.)
        asked.delete(id);
      }
    return raised.size > 0 || (!off && shut);
  }
  // The card's buttons: an alert's Show, its "Fix with agent" (Erga's viewer took the alert off, and asked the agent),
  // and the card's × (the errors that it had raise no card again).
  window.addEventListener("message", (e) => {
    const m = e.data,
      p = raised.get(m?.key)?.p;
    if (e.source != parent || e.origin != shell || m?.type != "erga-alert-act" || !p) return;
    if (m.action == "dismiss") {
      closed = new Set(shown.filter((q) => q.bad).map(key));
      raised.clear();
    } else if (m.action == "fix") asked.add(m.key);
    else if (m.action == "show" && editing()) show(p);
  });

  return {
    /**
     * The engine's answer for the newest source: { problems }, with `svg` when it has a picture and `paged` when the
     * file has page rules of its own. `check`: asks for the problems of the file's PDF, which follows those rules
     * (typeset/pages.js); it is asked after the pause, for a source that has a picture: of someone who edits (the bar
     * counts the PDF's pages), or with such rules (for someone who only reads the PDF can add nothing else). `text`:
     * that source.
     */
    heard(res, check, text) {
      // (The source changed: what the agent was asked to fix is said again, if it is still there.)
      if (text != src) for (const id of asked) raised.delete(id);
      src = text;
      got = res.problems;
      failed = !res.svg;
      const n = ++run;
      const ask = check && res.svg && (editing() || res.paged);
      clearTimeout(checkTimer);
      if (!ask) extra = [];
      sort();
      // (After the pause that `sort` waits for: what the PDF adds comes last, also when its answer is there at once.)
      if (ask)
        checkTimer = setTimeout(async () => {
          const list = await check();
          if (n != run) return;
          extra = list;
          sort();
          changed();
        }, PAUSE_MS);
    },
    /** The problems that show, by the block that each is in: `list`'s index, for the blocks of `src`. */
    by(src, list) {
      const map = new Map();
      for (const p of shown) {
        const i = mine(p) ? blockAt(list, lineStart(src, p.line)) : -1;
        if (i >= 0) map.set(i, [...(map.get(i) || []), p]);
      }
      return map;
    },
    /**
     * What the page's news says of the problems: { text, bad, acts }, or null. `skip`: the open block's own, which
     * that block says. `kept`: the page shows an older picture. Someone who only reads hears of an error alone. In
     * Erga the errors go to its card instead, but while a phone's keys are up (`keys`): the card would be over them.
     */
    say(skip, kept, keys) {
      const old = failed && kept ? " The page shows the last version that worked." : "";
      // (Out of the editor Erga's viewer takes no alert, and has none of an earlier time.)
      if (!card()) raised.clear();
      else if (carded(skip, old, keys)) return null;
      const rest = shown.filter((p) => !skip.includes(p) && (p.bad || editing()));
      if (!rest.length) return null;
      const p = rest[0];
      return {
        text: `${words(p, name)}${rest.length > 1 ? ` And ${rest.length - 1} more.` : ""}${old}`,
        bad: p.bad,
        acts: mine(p) && editing() ? [["Show", () => show(p)]] : [],
      };
    },
  };
}
