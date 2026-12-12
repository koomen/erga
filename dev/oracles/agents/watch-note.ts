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
  "early-ambiguous",
  "ambiguous-opening",
  "other-save",
  "following-save",
  "inline",
  "correct-in-place",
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
  "short-with-space",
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
    if (h == "correct-in-place") return ["Friday"];
    if (h == "inline") return ["Please prepare for "];
    if (h == "short-answer") return ["Please do that"];
    if (h == "short-with-space") return ["Please do that "];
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
            if (fx.type == "send" || fx.type == "optional") {
              if (h == "line-moved" && fx.change.key != "paragraph 7") turns.push("stale location");
              if (h == "other-save" && !fx.change.before.startsWith("Previous item updated\n")) turns.push("stale context");
              if (h == "following-save" && fx.change.after != "\nUpdated item") turns.push("stale following item");
              if (h == "correct-in-place" && (fx.change.removed != "Thursday" || fx.change.after != " after review.\nUpdated"))
                turns.push("wrong diff");
              turns.push(fx.change.added);
            }
          return next.effects[0]?.change;
        }
        dispatch({ type: "on" });
        let left = "";
        function pause(added: string, verdict: "done" | "ignore" | "more" | "ambiguous") {
          const moved = !!left && h == "line-moved";
          const previous = left && h == "other-save" ? "Previous item updated" : "In flight";
          const change: Change = {
            key: "paragraph " + (moved ? 7 : 6),
            page: "index.html",
            kind: "edit",
            before: previous + "\nWatch Mode is live. " + left.replace(/ $/, "\u00a0"),
            removed: "",
            added,
            after: h == "inline" ? "the review.\nNext" : h == "following-save" && left ? "\nUpdated item" : "\nNext",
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
        } else if (h == "correct-in-place") {
          // Replace Thursday with Fridy, then add the missing a before the y. Only the next paragraph changed elsewhere.
          const edit: Change = {
            key: "one",
            page: "index.html",
            kind: "edit",
            before: "When?\nOn ",
            removed: "Thursday",
            added: "Fridy",
            after: " after review.\nNext",
          };
          dispatch({ type: "change", change: edit });
          const change = dispatch({
            type: "change",
            change: { ...edit, before: edit.before + "Frid", removed: "", added: "a", after: "y after review.\nUpdated" },
          })!;
          dispatch({ type: "pause", change });
          dispatch({ type: "answer", change, verdict: "done" });
        } else if (h == "complete") pause(note, "done");
        else if (h == "inline") pause("Please prepare for ", "done");
        else if (h == "short-answer") pause("Please do that", "done");
        else if (h == "short-with-space") pause("Please do that ", "done");
        else if (h == "expired" || h == "ignored-prose") {
          const change = pause(h == "expired" ? "A private note" : "A private note.", "ignore");
          if (h == "expired") dispatch({ type: "expire", change });
          pause(" Please check this.", "done");
        } else if (h == "prose") {
          pause("The meeting ended on Friday.", "ignore");
          pause(" People went home.", "ignore");
        } else {
          const first = pause(opening, h == "ignored-opening" ? "ignore" : h == "ambiguous-opening" ? "ambiguous" : "more");
          pause(middle, h == "early-done" ? "done" : h == "early-ambiguous" ? "ambiguous" : "more");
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

// A save can make a pending request disappear. Only intact words on this page can survive.
// The caret can be inside the added text after a correction. Both halves must still match.
const saves = ["gone", "before-start", "past-end", "broken-right", "other-page", "intact"] as const;
defineOracle<(typeof saves)[number]>({
  id: "agents.watch-relocation",
  owns: ["client/agent/watch-state.ts"],
  law: {
    id: "AGENTS-WATCH-03",
    authority: "client/agent/watch-state.ts",
    statement: "A save withdraws an edit if its place or either half of its text is lost. Another page leaves it alone.",
  },
  histories: { fixed: saves.map((history) => ({ name: history, history })) },
  model: (h) =>
    h == "other-page"
      ? ["check paragraph 2 Friday", "send paragraph 2 Friday"]
      : h == "intact"
        ? ["check paragraph 3 Friday", "send paragraph 3 Friday"]
        : [],
  targets: [
    {
      name: "real",
      kind: "real",
      drive(h, observe) {
        const edit: Change = {
          kind: "edit",
          page: "plan.html",
          key: "paragraph 2",
          before: "When?\nOn ",
          added: "Friday",
          removed: "Thursday",
          after: ".\nNext",
        };
        // Keep the surrounding text plausible even at invalid offsets. JS slices clamp an overrun and count a negative index from the end.
        const split = h == "before-start" ? -1 : h == "past-end" ? 7 : 3;
        const before = h == "before-start" ? "Frida" : h == "past-end" ? "Friday" : "Fri";
        const after = h == "before-start" ? "y" : h == "past-end" ? "" : h == "broken-right" ? "end" : "day";
        const to = h == "gone" || h == "other-page" ? null : { line: 2, before: "When?\nNow " + before, after: after + ".\nNext" };
        let state = step(initial, { type: "on" }).state;
        state = step(state, { type: "change", change: edit }).state;
        state = step(state, {
          type: "moved",
          page: h == "other-page" ? "other.html" : edit.page,
          moves: [{ from: 1, offset: 3 + split, to }],
        }).state;
        const pause = step(state, { type: "pause", change: edit });
        const answer = step(pause.state, { type: "answer", change: pause.effects[0]?.change ?? edit, verdict: "done" });
        observe(
          "delivery",
          [...pause.effects, ...answer.effects].map(({ type, change }) => type + " " + change.key + " " + change.added)
        );
      },
    },
  ],
  check: (_, trace, expected) =>
    differs("AGENTS-WATCH-03", "delivery", trace[0]?.value, expected, "incorrect delivery after a save") ?? pass,
  calibrations: [
    {
      name: "send-erased",
      law: "AGENTS-WATCH-03",
      history: "gone",
      difference: "incorrect delivery after a save",
      corrupt: () => [{ checkpoint: "delivery", value: ["send paragraph 2 Friday"] }],
    },
  ],
});
