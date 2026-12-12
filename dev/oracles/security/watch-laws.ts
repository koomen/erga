// A document must never submit its own words as a person's request or receive the person's keystrokes.
import { events, watchPage, type Scenario } from "../agents/watch-page.ts";
import { defineOracle, differs, pass } from "../index.ts";

defineOracle<Scenario>({
  id: "security.watch",
  owns: ["page-runtime/reader/watch.ts", "client/agent/watch.ts"],
  law: {
    id: "SECURITY-WATCH-01",
    authority: "page-runtime/reader/watch.ts",
    statement: "Only browser input in editable text reaches the pane. Only the current frame may reconnect. Its port stays private.",
  },
  histories: {
    enumerated: [
      ...events.flatMap((event) =>
        (["editor", "child", "synthetic", "synthetic-child"] as const).map((source) => ({
          name: source + "-" + event,
          history: { event, source },
        }))
      ),
      ...(
        ["page", "origin", "locked", "reading", "closed", "typing", "old-port", "old-comment", "foreign-hello", "wrong-origin"] as const
      ).map((history) => ({ name: history, history })),
    ],
  },
  model: (s) => {
    const answer = ["record", "check When? Friday", "send Friday"];
    if (typeof s == "object") {
      const trusted = s.source == "editor";
      if (s.event == "keydown") return trusted ? ["record", "undo"] : answer;
      if (s.event == "message") return answer;
      return trusted && s.event != "input" ? answer : [];
    }
    if (s == "old-port") return ["reconnect", ...answer];
    if (s == "old-comment") return ["reconnect"];
    if (s == "closed") return ["record"];
    return s == "locked" || s == "reading" ? [] : answer;
  },
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(s, observe) {
        observe("input", await watchPage(s));
      },
    },
  ],
  check: (_, trace, expected) => differs("SECURITY-WATCH-01", "input", trace[0]?.value, expected, "untrusted input or port") ?? pass,
  calibrations: [
    {
      name: "synthetic-recorded",
      law: "SECURITY-WATCH-01",
      history: "synthetic-beforeinput",
      difference: "untrusted input or port",
      corrupt: () => [{ checkpoint: "input", value: ["record"] }],
    },
  ],
});
