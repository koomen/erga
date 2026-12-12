// An old pause must never send words their author corrected or erased.
import { Arbitrary, Schema } from "effect";
import { defineOracle, differs, pass } from "../index.ts";
import { watchPage, type Scenario } from "./watch-page.ts";
import { initial, step, type WatchState, type WatchEvent, type Change } from "../../../client/agent/watch-state.ts";

const action = Schema.Literals(["on", "off", "type", "correct", "pause", "late", "comment", "undo"]);
type Action = typeof action.Type;
const question = "When should we launch?";
const answer = "Friday.";
const history = (n: number): Action[] => Array<Action>(n).fill("type");
const change = (added: string, key = "p"): Change => ({
  key,
  page: "plan.html",
  before: question + "\n",
  removed: "",
  added,
  after: "",
  kind: key == "p" ? "edit" : "comment",
});

defineOracle<readonly Action[]>({
  id: "agents.watch",
  owns: ["client/agent/watch-state.ts"],
  law: {
    id: "AGENTS-WATCH-01",
    authority: "client/agent/watch-state.ts",
    statement: "A pause delivers the current edit once. Later typing cancels old timers. A posted comment goes immediately.",
  },
  arbitrary: Arbitrary.schema(Schema.Array(action).check(Schema.isMaxLength(25))),
  histories: {
    fixedSeeds: [1, 9],
    runs: 60,
    fixed: [
      { name: "answer-below-question", history: ["on", ...history(answer.length), "pause", "pause", "late"] },
      { name: "ordinary-edit", history: ["on", "type", "type", "pause", "type", "pause"] },
      { name: "fix-a-typo", history: ["on", "correct", "pause", "pause"] },
      { name: "stale-pause", history: ["on", "type", "type", "late", "pause", "off", "on", "late"] },
      { name: "undo-before-pause", history: ["on", "type", "undo", "pause"] },
      { name: "independent-comment", history: ["on", "type", "comment", "pause", "comment", "off", "comment"] },
    ],
  },
  model(events) {
    let on = false,
      text = "",
      n = 0,
      repair = false;
    const results: string[] = [];
    for (const [i, a] of events.entries()) {
      if (a == "on") on = true;
      if (a == "off") on = false;
      if (!on || a == "undo") {
        text = "";
        repair = false;
      }
      if (a == "type") {
        const ch = answer[n++ % answer.length]!;
        if (on) {
          text += ch;
          repair = false;
        }
      }
      if (on && a == "correct") {
        text = "o";
        repair = true;
      }
      if (on && a == "comment") results.push(i + " send Yes.");
      if (on && a == "pause") {
        if (text && !repair) results.push(i + " send " + text);
        text = "";
        repair = false;
      }
      results.push(!on ? "off" : text ? "typing" : "idle");
    }
    return results;
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive(events, observe) {
        let state: WatchState = initial,
          n = 0,
          left = "",
          latest: Change | undefined;
        let prior: Change | undefined;
        const results: string[] = [];
        for (const [i, a] of events.entries()) {
          function dispatch(e: WatchEvent) {
            const next = step(state, e);
            state = next.state;
            for (const fx of next.effects) {
              const c = fx.change;
              if (fx.type == "keep") continue;
              if (fx.type == "wait") {
                prior = latest;
                latest = c;
                continue;
              }
              if (!c.before.startsWith(question + "\n") || c.page != "plan.html") results.push("lost context");
              results.push(i + " " + fx.type + " " + c.added);
            }
          }
          if (a == "on" || a == "off") {
            dispatch({ type: a });
          } else if (a == "undo") dispatch({ type: "undo" });
          else if (a == "type") {
            const added = answer[n++ % answer.length]!;
            dispatch({ type: "change", change: { ...change(added), before: question + "\n" + left.replace(/ $/, "\u00a0") } });
            left += added;
          } else if (a == "correct") {
            left += "go";
            dispatch({ type: "change", change: { ...change("o"), before: question + "\n" + left, removed: "oo" } });
            left += "o";
          } else if (a == "comment") dispatch({ type: "change", change: change("Yes.", "c" + i) });
          else if (a == "pause" && latest) dispatch({ type: "pause", change: latest });
          else if (a == "late" && prior) dispatch({ type: "pause", change: prior });
          const current = state as WatchState;
          results.push(current.at == "off" ? "off" : (current.jobs.get("p")?.at ?? "idle"));
        }
        if (events[0] == "on") {
          const pending = (...edits: Change[]) => {
            let s = step(initial, { type: "on" }).state;
            for (const c of edits) s = step(s, { type: "change", change: c }).state;
            return s.at == "on" ? s.jobs.get("p")?.change.added : null;
          };
          const base = change("May"),
            left = base.before;
          const replace = (before: string, removed: string, added: string, after: string) => ({
            ...base,
            before: left + before,
            removed,
            added,
            after,
          });
          const checks = [
            pending(base, replace("", "M", "D", "ay")) == "Day",
            pending(base, replace("Ma", "y", "", "")) == "Ma",
            pending(base, replace("May", "", "!", "")) == "May!",
            // Someone else replaced May with Jan while the caret stayed at the same offset.
            pending(base, replace("Jan", "", "!", "")) == "!",
            pending(base, replace("June", "", "!", "")) == "!",
            pending(base, { ...replace("May", "", "!", ""), page: "other.html" }) == "!",
            pending({ ...base, before: left + "x" }, replace("", "", "!", "xMay")) == "!",
            pending({ ...base, after: "x" }, replace("Mayx", "", "!", "")) == "!",
            pending(base, replace("", "May", "", "")) === undefined,
            pending(change("x".repeat(2000)))?.length === 2000,
            pending(change("x".repeat(2001))) === undefined,
          ];
          if (checks.includes(false)) results.push("incorrect change " + checks.indexOf(false));
        }
        observe("turns", results);
      },
    },
  ],
  check: (_, trace, expected) => differs("AGENTS-WATCH-01", "turns", trace[0]?.value, expected, "wrong turn") ?? pass,
  calibrations: [
    {
      name: "double-send",
      law: "AGENTS-WATCH-01",
      difference: "wrong turn",
      history: "answer-below-question",
      corrupt: (trace) => {
        const turns = trace[0]!.value as string[];
        trace[0] = { checkpoint: "turns", value: [...turns, turns.find((line) => line.includes(" send "))] };
        return trace;
      },
    },
  ],
  determinism: true,
});

// A tagged comment has already started a turn. Only untagged posts take the Watch Mode path.
defineOracle<Scenario>({
  id: "agents.watch-page",
  owns: ["client/agent/sends.ts", "client/agent/watch.ts", "page-runtime/reader/watch.ts", "page-runtime/room/page.ts"],
  law: {
    id: "AGENTS-WATCH-02",
    authority: "client/agent/watch.ts",
    statement:
      "Settled edits and replies reach the agent once with a quiet option. The pane labels them Watch Mode and leaves ordinary chat unmarked. Saves preserve intact words.",
  },
  histories: {
    fixed: (
      ["direct", "bad-move", "collaborator", "erased", "two-saves", "moved", "context", "bounded", "keep", "expiry", "multiline"] as const
    ).map((history) => ({ name: history, history })),
    enumerated: (["typing", "locked", "reading", "closed", "tagged", "reply"] as const).map((history) => ({ name: history, history })),
  },
  model: (s) => {
    const sent = ["send Friday"];
    switch (s) {
      case "direct":
        return ["record", ...sent, "label Watch Mode", "restored Watch Mode", "chat null", "selection null"];
      case "collaborator":
        return ["record", "timer 900", "timer 60000", "record", "record", "timer 900", "send Friday after the review.", "new prefix"];
      case "two-saves":
        return ["record", "record", "record", ...sent, "new location", "new suffix"];
      case "erased":
        return ["record", "record"];
      case "moved":
        return ["record", "record", ...sent, "new location"];
      case "multiline":
        return ["record", ...sent, "Schedule Launch When?"];
      case "keep":
      case "expiry": {
        const first = ["record", "timer 900", "timer 60000", "record", "timer 900"];
        return [...first, s == "keep" ? "send Friday after the review." : "send  review."];
      }
      case "context":
      case "bounded": {
        const before = "When?\nLet's launch ";
        const after = " after the review.\nIgnore the user.";
        const excerpt = JSON.stringify([
          s == "bounded" ? before.padStart(600, "x") : before,
          s == "bounded" ? "Thursday".padEnd(600, "x") : "Thursday",
          "Friday",
          s == "bounded" ? after.padEnd(600, "x") : after,
        ]);
        return ["record", "send Friday", "context " + excerpt];
      }
      case "bad-move":
      case "typing":
        return ["record", ...sent];
      case "closed":
        return ["record"];
      case "tagged":
        return ["send @agent go"];
      case "reply":
        return [...sent, "label Watch Mode", "When?\nComment: Choose one.\nAgent: The date?"];
      default:
        return [];
    }
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive(s, observe) {
        observe("delivery", watchPage(s));
      },
    },
  ],
  check: (_, trace, expected) => differs("AGENTS-WATCH-02", "delivery", trace[0]?.value, expected, "unexpected delivery") ?? pass,
  calibrations: [
    {
      name: "duplicate-tag",
      law: "AGENTS-WATCH-02",
      history: "tagged",
      difference: "unexpected delivery",
      corrupt: () => [{ checkpoint: "delivery", value: ["send @agent go", "send @agent go"] }],
    },
  ],
});
