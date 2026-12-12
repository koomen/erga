// A pause in an inline request used to lose the opening and send the last two phrases as separate commands.
import { defineOracle, differs, pass } from "../index.ts";
import { initial, step, type Change, type WatchEvent, type WatchState } from "../../../client/agent/watch-state.ts";

const opening = "we should indicate on the little e icon when the agent is minimized that ";
const middle = "watch mode is enabled, the same way we do for ";
const ending = "voice mode";
const note = opening + middle + ending;
const cases = [
  "ignored-opening",
  "early-done",
  "other-save",
  "line-moved",
  "old-check-after-move",
  "ambiguous-move",
  "independent-comment",
  "expiry-during-check",
  "complete",
  "prose",
  "expired",
  "stale-expiry",
  "short-answer",
  "ignored-prose",
] as const;
const law = "watch-keeps-the-whole-note";
defineOracle<(typeof cases)[number]>({
  id: "agents.watch-note",
  owns: ["client/agent/watch-state.ts"],
  law: {
    id: law,
    authority: "client/agent/watch-state.ts",
    statement:
      "One inline request survives pauses and edits outside its block. A trailing phrase cannot start a turn. Ordinary prose stays out.",
  },
  histories: { fixed: cases.map((history) => ({ name: history, history })) },
  model: (h) => {
    if (h == "prose") return [];
    if (h == "ambiguous-move" || h == "independent-comment") return [ending];
    if (h == "old-check-after-move" || h == "expiry-during-check") return ["Please enable voice mode"];
    if (h == "expired" || h == "ignored-prose") return [" Please check this."];
    if (h == "short-answer") return ["Please do that"];
    return [note];
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive(h, observe) {
        let state: WatchState = initial;
        const turns: string[] = [];
        function dispatch(e: WatchEvent) {
          const next = step(state, e);
          state = next.state;
          for (const fx of next.effects)
            if (fx.type == "send") {
              if (h == "line-moved" && fx.change.key != "paragraph 7") turns.push("stale location");
              if (h == "other-save" && !fx.change.before.startsWith("Previous item updated\n")) turns.push("stale context");
              turns.push(fx.change.added);
            }
          return next.effects[0]?.change;
        }
        dispatch({ type: "on" });
        let left = "";
        function pause(added: string, verdict: "done" | "ignore" | "more") {
          const moved = !!left && h == "line-moved";
          const previous = left && h == "other-save" ? "Previous item updated" : "In flight";
          const change: Change = {
            key: "paragraph " + (moved ? 7 : 6),
            page: "index.html",
            kind: "edit",
            before: previous + "\nWatch Mode is live. " + left.replace(/ $/, "\u00a0"),
            removed: "",
            added,
            after: "",
          };
          left += added;
          const waiting = dispatch({ type: "change", change })!;
          const checked = dispatch({ type: "pause", change: waiting })!;
          dispatch({ type: "answer", change: checked, verdict });
          dispatch({ type: "answer", change: checked, verdict: "done" });
          return checked;
        }
        if (h == "old-check-after-move" || h == "ambiguous-move" || h == "independent-comment" || h == "expiry-during-check") {
          const start = (key: string, added: string, before = "", kind: Change["kind"] = "edit") => {
            const change = dispatch({ type: "change", change: { page: "index.html", key, kind, before, added, after: "", removed: "" } })!;
            return kind == "edit" ? dispatch({ type: "pause", change })! : change;
          };
          // At the step boundary even a reused key or a premature expiry must leave independent messages alone.
          const prefix = "Please enable ";
          const first = start("one", h == "expiry-during-check" ? prefix + ending : prefix);
          if (h == "expiry-during-check") {
            dispatch({ type: "expire", change: first });
            dispatch({ type: "answer", change: first, verdict: "done" });
          } else {
            if (h == "ambiguous-move") start("two", prefix);
            const next = h == "independent-comment" ? start("one", ending, prefix, "comment") : start("three", ending, prefix);
            if (h == "old-check-after-move") dispatch({ type: "answer", change: first, verdict: "done" });
            dispatch({ type: "answer", change: next, verdict: "done" });
          }
        } else if (h == "complete") pause(note, "done");
        else if (h == "short-answer") pause("Please do that", "done");
        else if (h == "expired" || h == "ignored-prose") {
          const change = pause(h == "expired" ? "A private note" : "A private note.", "ignore");
          if (h == "expired") dispatch({ type: "expire", change });
          pause(" Please check this.", "done");
        } else if (h == "prose") {
          pause("The meeting ended on Friday.", "ignore");
          pause(" People went home.", "ignore");
        } else {
          const first = pause(opening, h == "ignored-opening" ? "ignore" : "more");
          pause(middle, h == "early-done" ? "done" : "more");
          if (h == "stale-expiry") dispatch({ type: "expire", change: first });
          pause(ending, "done");
        }
        observe("turns", turns);
      },
    },
  ],
  check: (_, trace, expected) => differs(law, "turns", trace[0]?.value, expected, "lost or split note") ?? pass,
  calibrations: [
    {
      name: "split",
      law,
      history: "early-done",
      difference: "lost or split note",
      corrupt: () => [{ checkpoint: "turns", value: [middle, ending] }],
    },
  ],
});
