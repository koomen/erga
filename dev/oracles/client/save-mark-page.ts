// The save mark on a page (mountSaveMark, shared/browser/save-mark.ts), as a person meets it: what the mark and its
// card show after each thing that a source, the person or the clock does. The page here is a stand-in with only what
// the mark touches. The model is the toy's step (toy.ts) and what its state says the page shows.
// Imported by dev/oracles/client/client-offline-browser.oracle.test.ts, for the law `shared.browser.save-mark`.

import { Schema } from "effect";
import { mountSaveMark, type Event } from "../../../shared/browser/save-mark.ts";
import { TOY_SAVE_INITIAL, toyFailures, toySaveStep } from "./toy.ts";

/** Why a save failed. The first and the last have the same title, the first and none: no reason given. */
export const PAGE_WHYS = [
  undefined,
  { title: "Not saved", detail: "Retrying." },
  { title: "Failed", detail: "Click try again." },
  { title: "Not saved", detail: "The server said no." },
] as const;

// `set`: a source says how its save is (`why`: which of PAGE_WHYS it gives, `retry`: it can save again). `click`: on
// the mark. `hover`, `touch`: a mouse's pointer comes over it, a finger's. `leave`: the pointer leaves; `left`: the
// page's frame says that it is elsewhere. `press-elsewhere`, `press-card`: a press outside the mark, and in its card.
// `escape`, `enter-key`: a key in the mark. `wait`: the oldest wait ends. `again`: a click on a "Try again" of the
// card. `clear`: the page that saved is gone. `close`: the shell closes the card and hears whether it was open.
export const SaveActSchema = Schema.Union([
  Schema.Struct({
    t: Schema.Literal("set"),
    key: Schema.Literals(["page", "shell", "setting"]),
    at: Schema.Literals(["saved", "saving", "error"]),
    why: Schema.Literals([0, 1, 2, 3]),
    retry: Schema.Boolean,
  }),
  Schema.Struct({ t: Schema.Literal("again"), i: Schema.Literals([0, 1]) }),
  Schema.Struct({
    t: Schema.Literals([
      "click",
      "hover",
      "touch",
      "leave",
      "left",
      "press-elsewhere",
      "press-card",
      "escape",
      "enter-key",
      "wait",
      "clear",
      "close",
    ]),
  }),
]);
export type SaveAct = typeof SaveActSchema.Type;

/** The page after an act: the mark, its card's lines, and what the act did outside the mark (`did`). */
export interface SavePageStep {
  at: string | undefined;
  label: string | undefined;
  expanded: string | undefined;
  classes: string[];
  card: string[];
  did: string[];
}

const LABEL = { saved: "Saved", saving: "Saving…", error: "Not saved" };

export function toySaveMarkPage(acts: readonly SaveAct[]): SavePageStep[] {
  let s = TOY_SAVE_INITIAL;
  let did: string[] = [];
  const waits: number[] = [];
  const retries = new Set<string>();
  const send = (e: Event) => {
    const [next, effects] = toySaveStep(s, e);
    s = next;
    for (const f of effects) {
      if (f.t == "wait") {
        waits.push(f.n);
        did.push(`wait ${f.ms}`);
      } else if (f.t == "retry" && retries.has(f.key)) did.push(`retry ${f.key}`);
    }
    for (const key of retries) if (!s.sources.some((x) => x.key == key)) retries.delete(key);
  };
  const seen = (): SavePageStep => {
    // The check that fades, and no mark, say "Saved" too.
    const at = s.shown == "fading" || s.shown == "gone" ? "saved" : s.shown;
    const step = {
      at,
      label: LABEL[at],
      expanded: String(s.open),
      classes: Object.entries({ fading: s.shown == "fading", gone: s.shown == "gone", open: s.open, over: s.over }).flatMap(([c, on]) =>
        on ? [c] : []
      ),
      card: toyFailures(s).flatMap((w) => [
        `p.save-title ${w.title}`,
        `p ${w.detail}`,
        ...(w.retry ? ["button[button].save-retry Try again"] : []),
      ]),
      did,
    };
    did = [];
    return step;
  };
  const steps = [seen()];
  for (const act of acts) {
    if (act.t == "set") {
      // A reason counts with an error only, and "Try again" is there for a source that can save again.
      const why = act.at == "error" ? PAGE_WHYS[act.why] : undefined;
      if (act.at == "error" && act.retry) retries.add(act.key);
      send({ t: "set", key: act.key, at: act.at, ...(why ? { why: { ...why, ...(act.retry ? { retry: true } : {}) } } : {}) });
    } else if (act.t == "again") {
      const w = toyFailures(s).filter((x) => x.retry)[act.i];
      if (w) send({ t: "retry", key: w.key });
    } else if (act.t == "click") send({ t: "press" });
    else if (act.t == "hover") send({ t: "over", on: true });
    else if (act.t == "leave" || act.t == "left") send({ t: "over", on: false });
    else if (act.t == "press-elsewhere") send({ t: "close" });
    else if (act.t == "clear") send({ t: "clear" });
    else if (act.t == "wait") {
      const n = waits.shift();
      if (n != null) send({ t: "waited", n });
    } else if (act.t == "escape" && s.open) {
      // The key is the card's: nothing behind it hears it.
      did.push("key stopped");
      send({ t: "close" });
    } else if (act.t == "close") {
      did.push(`was open: ${s.open}`);
      send({ t: "close" });
    }
    steps.push(seen());
  }
  return steps;
}

type Hear = (e: object) => void;
/** An element with only what the mark uses. */
class El {
  className = "";
  textContent = "";
  type = "";
  children: El[] = [];
  attrs: Record<string, string> = {};
  dataset: Record<string, string> = {};
  on = new Set<string>();
  classList = { toggle: (name: string, on: boolean) => void (on ? this.on.add(name) : this.on.delete(name)) };
  hears: Record<string, Hear[]> = {};
  constructor(
    readonly tag: string,
    readonly parts: Record<string, El> = {}
  ) {}
  querySelector = (q: string) => this.parts[q] ?? null;
  addEventListener = (type: string, hear: Hear) => void (this.hears[type] ??= []).push(hear);
  setAttribute = (name: string, value: string) => void (this.attrs[name] = value);
  replaceChildren = (...children: El[]) => void (this.children = children);
  createElement = (tag: string) => new El(tag);
  fire = (type: string, e: object = {}) => (this.hears[type] ?? []).forEach((hear) => hear(e));
}

export function realSaveMarkPage(acts: readonly SaveAct[]): SavePageStep[] {
  const mark = new El("button"),
    card = new El("div"),
    root = new El("div", { ".save-mark": mark, ".save-card": card }),
    page = new El("#document");
  let did: string[] = [];
  const waits: (() => void)[] = [];
  const g = globalThis as unknown as { document: unknown; setTimeout: unknown };
  const before = { document: g.document, setTimeout: g.setTimeout };
  g.document = page;
  g.setTimeout = (end: () => void, ms: number) => {
    waits.push(end);
    did.push(`wait ${ms}`);
  };
  try {
    const api = mountSaveMark(root as unknown as HTMLElement);
    const seen = (): SavePageStep => {
      const step = {
        at: root.dataset.at,
        label: mark.attrs["aria-label"],
        expanded: mark.attrs["aria-expanded"],
        classes: [...root.on].sort(),
        card: card.children.map((c) => `${c.tag}${c.type && `[${c.type}]`}${c.className && `.${c.className}`} ${c.textContent}`),
        did,
      };
      did = [];
      return step;
    };
    const steps = [seen()];
    for (const act of acts) {
      if (act.t == "set") {
        const again = act.retry ? () => void did.push(`retry ${act.key}`) : undefined;
        api.set(act.key, act.at, PAGE_WHYS[act.why], again);
      } else if (act.t == "again") card.children.filter((c) => c.tag == "button")[act.i]?.fire("click");
      else if (act.t == "click") mark.fire("click");
      else if (act.t == "hover" || act.t == "touch") root.fire("pointerenter", { pointerType: act.t == "hover" ? "mouse" : "touch" });
      else if (act.t == "leave") root.fire("pointerleave");
      else if (act.t == "left") api.left();
      else if (act.t == "press-elsewhere") page.fire("pointerdown", { composedPath: () => [page] });
      else if (act.t == "press-card") page.fire("pointerdown", { composedPath: () => [card, root, page] });
      else if (act.t == "escape" || act.t == "enter-key")
        root.fire("keydown", { key: act.t == "escape" ? "Escape" : "Enter", stopPropagation: () => void did.push("key stopped") });
      else if (act.t == "wait") waits.shift()?.();
      else if (act.t == "clear") api.clear();
      else did.push(`was open: ${api.close()}`);
      steps.push(seen());
    }
    return steps;
  } finally {
    Object.assign(g, before);
  }
}
