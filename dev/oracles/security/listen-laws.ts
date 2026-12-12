// A document must never submit its own words as a person's request or receive the person's keystrokes.
import { listenPage, type Scenario } from "../agents/listen-page.ts";
import { defineOracle, differs, pass } from "../index.ts";

defineOracle<Scenario>({
  id: "security.listen",
  owns: ["page-runtime/reader/listen.ts", "client/agent/listen.ts"],
  law: {
    id: "SECURITY-LISTEN-01",
    authority: "page-runtime/reader/listen.ts",
    statement: "Only browser input in editable text reaches the pane. A page, foreign origin or forged message cannot replace its port.",
  },
  histories: {
    enumerated: (["synthetic", "page", "origin", "forged", "locked", "reading", "closed", "typing"] as const).map((history) => ({
      name: history,
      history,
    })),
  },
  model: (s) =>
    s == "synthetic" || s == "locked" || s == "reading" ? [] : s == "closed" ? ["record"] : ["record", "check When? Friday", "send Friday"],
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(s, observe) {
        observe("input", await listenPage(s));
      },
    },
  ],
  check: (_, trace, expected) => differs("SECURITY-LISTEN-01", "input", trace[0]?.value, expected, "untrusted input or port") ?? pass,
  calibrations: [
    {
      name: "synthetic-recorded",
      law: "SECURITY-LISTEN-01",
      history: "synthetic",
      difference: "untrusted input or port",
      corrupt: () => [{ checkpoint: "input", value: ["record"] }],
    },
  ],
});
