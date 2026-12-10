// A page that watches its edits (watchUnsaved, shared/browser/unsaved.ts), as its person, its server and its clock
// see it: the marks it shows, what the tab remembers, and its questions to the server. The model is a page with one
// mark that says what a person may believe: `saved` only when the server said that it has every edit made here.
// Imported by dev/oracles/client/client-offline-browser.oracle.test.ts, for the law `shared.browser.unsaved`.

import { Schema } from "effect";
import { GRACE_MS, watchUnsaved } from "../../../shared/browser/unsaved.ts";

// `edit`: an edit made here. `yes`, `no`, `fail`: the server's answer to the question that is on its way (it has the
// edits; it has not; the question failed). `grace`, `ask-again`: the end of that wait. `stop`: the editor closes.
// `reload`: the page loads again in the same tab.
export const WatchActSchema = Schema.Literals(["edit", "yes", "no", "fail", "grace", "ask-again", "stop", "reload"]);
/** `remembered`: the tab has a note of unsaved edits when the page first loads. */
export interface WatchPlan {
  readonly remembered: boolean;
  readonly watch: readonly (typeof WatchActSchema.Type)[];
}
/** After each act: the marks the page showed, whether the tab remembers unsaved edits, whether a question is on its way. */
export interface WatchStep {
  act: string;
  marks: string[];
  stored: boolean;
  asking: boolean;
}

export function toyWatch(plan: WatchPlan): WatchStep[] {
  let stored = plan.remembered;
  let marks: string[] = [];
  const load = () => {
    // The tab remembers unsaved edits: the error is back at once, and the page asks.
    if (stored) marks.push("saving", "error");
    return { mark: stored ? "error" : "saved", asking: stored, newer: false, grace: stored, again: false, stopped: false };
  };
  let page = load();
  const seen = (act: string): WatchStep => ({ act, marks: marks.splice(0), stored, asking: page.asking });
  const steps = [seen("load")];
  for (const act of plan.watch) {
    if (act == "reload") page = load();
    else if (act == "stop") {
      if (page.mark != "saved") marks.push("saved");
      page = { ...page, stopped: true, grace: false };
    } else if (act == "edit" && !page.stopped) {
      if (page.asking) page.newer = true;
      if (page.mark == "saved") {
        marks.push("saving");
        page = { ...page, mark: "saving", asking: true, newer: false, grace: true };
      }
    } else if (act == "grace" && page.grace) {
      page.grace = false;
      if (page.mark == "saving") {
        marks.push("error");
        page.mark = "error";
        stored = true;
      }
    } else if (act == "ask-again" && page.again) {
      page = { ...page, again: false, asking: !page.stopped, newer: false };
    } else if ((act == "no" || act == "fail") && page.asking) {
      page = { ...page, asking: false, again: true };
    } else if (act == "yes" && page.asking) {
      // The answer is about the edits made before the question: with a newer one, the page asks again and waits anew.
      if (page.stopped) page.asking = false;
      else if (page.newer) page = { ...page, newer: false, grace: true };
      else {
        marks.push("saved");
        page = { ...page, mark: "saved", asking: false };
        stored = false;
      }
    }
    steps.push(seen(act));
  }
  return steps;
}

export async function realWatch(plan: WatchPlan): Promise<WatchStep[]> {
  const KEY = "erga:unsaved:doc1";
  const store = new Map<string, string>(plan.remembered ? [[KEY, "1"]] : []);
  const marks: string[] = [];
  let timers = new Map<number, { fn: () => void; ms: number }>();
  let question: { answer: (has: boolean) => void; fail: () => void } | null = null;
  let tid = 0;
  const load = () => {
    // The page before is gone, with its waits and its question.
    const mine = new Map<number, { fn: () => void; ms: number }>();
    timers = mine;
    question = null;
    const win = {
      sessionStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k),
      },
      setTimeout: (fn: () => void, ms: number) => (mine.set(++tid, { fn, ms }), tid),
      clearTimeout: (id: number) => void mine.delete(id),
    } as unknown as Window;
    return watchUnsaved(win, {
      key: "doc1",
      mark: (at) => marks.push(at),
      flushed: () => new Promise<boolean>((answer, fail) => (question = { answer, fail: () => fail(new Error("offline")) })),
    });
  };
  const end = (grace: boolean) => {
    const found = [...timers].find(([, t]) => (t.ms == GRACE_MS) == grace);
    if (found && timers.delete(found[0])) found[1].fn();
  };
  let page = load();
  const seen = async (act: string): Promise<WatchStep> => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
    return { act, marks: marks.splice(0), stored: store.has(KEY), asking: question != null };
  };
  const steps = [await seen("load")];
  for (const act of plan.watch) {
    const asked = question as { answer: (has: boolean) => void; fail: () => void } | null;
    if (act == "reload") page = load();
    else if (act == "stop") page.stop();
    else if (act == "edit") page.edit();
    else if (act == "grace" || act == "ask-again") end(act == "grace");
    else if (asked) {
      question = null;
      if (act == "fail") asked.fail();
      else asked.answer(act == "yes");
    }
    steps.push(await seen(act));
  }
  return steps;
}
