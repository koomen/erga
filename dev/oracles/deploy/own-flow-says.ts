// Oracle for what `bun erga setup` says (deploy/own/flow.ts, with the answers of deploy/own/plan.ts): the options it
// still needs, the step that is open, why it stops, and the plan that the user reads before their yes. Each situation
// is a command line, as the user types it (deploy/own/cli.ts, readOptions), and what the command saw; it names the
// words that the command says there. The situations are in ./own-flow-says-new.ts (an instance with no admin yet) and
// ./own-flow-says-admin.ts (an instance with an admin).
// Imported by dev/oracles/deploy/deploy-own-flow.oracle.test.ts, whose top lists the survivors of both files.

import { readOptions } from "../../../deploy/own/cli.ts";
import {
  accountsText,
  autoText,
  checksOf,
  deploysText,
  missing,
  moveText,
  nothingSeen,
  planText,
  type Seen,
  step,
} from "../../../deploy/own/flow.ts";
import { type Answers, namesOf } from "../../../deploy/own/plan.ts";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";
import { ADMIN_SITUATIONS } from "./own-flow-says-admin.ts";
import { AGAIN, HOST, NEW_SITUATIONS, type Said, type Situation } from "./own-flow-says-new.ts";

const LAW = "setup-says-what-it-does";

function drive(sit: Situation, observe: (checkpoint: string, value: unknown) => void): void {
  const read = readOptions(HOST, sit.args);
  const seen: Seen = { ...nothingSeen, ...sit.seen };
  let r = step(sit.remote ? { ...read.answers, remote: true } : read.answers, seen);
  for (let i = 0; r.look && i < 4; i++) r = step(r.answers, seen);
  const a = r.answers;
  const worker = namesOf(HOST).worker;
  observe("reach", `says:${r.state.at}`);
  observe("settled", !r.look);
  observe("said", {
    problems: read.problems,
    missing: missing(read.answers),
    answers: a,
    state: r.state,
    checks: checksOf(a, seen),
    plan: planText(a, seen),
    move: moveText(a, seen, { worker, again: AGAIN }),
    accounts: accountsText(a, seen, AGAIN),
    deploys: deploysText(a, worker, "its Deploy page (/admin/deploy)", true),
    auto: [autoText("off", a.branch), autoText("releases", a.branch), autoText("commits", a.branch)],
  } satisfies Said);
}

const withSaid = (trace: Observation[], change: (said: Said) => Said): Observation[] =>
  trace.map((o) => (o.checkpoint == "said" ? { ...o, value: change(o.value as Said) } : o));

const SITUATIONS: Situation[] = [...NEW_SITUATIONS, ...ADMIN_SITUATIONS];
const STATES = ["login", "terminal", "adopt", "app", "build", "update", "keep", "move", "pages", "deployer", "page", "done", "stop"];

defineOracle<Situation, Situation, Situation["says"]>({
  id: "deploy-own-flow-says",
  owns: ["deploy/own/flow.ts", "deploy/own/plan.ts"],
  law: {
    id: LAW,
    statement:
      "For a command line and what the command saw, setup reads each option into its answer or says why it is none, names each option that is still needed, fills only what the code can find, is at the one step that is open, and says the stop's reason and the plan in the words that the user acts on.",
    authority: "deploy/own/flow.ts, deploy/own/plan.ts, deploy/own/cli.ts",
  },
  histories: {
    fixed: SITUATIONS.map((history) => ({
      name: history.name,
      history,
      enters: history.says.state ? [`says:${history.says.state.at}`] : [],
    })),
  },
  states: STATES.map((at) => `says:${at}`),
  model: (sit) => sit.says,
  targets: [{ name: "real", kind: "real", drive }],
  check: (_sit, trace, expected) => {
    const said = trace.find((o) => o.checkpoint == "said")?.value as Said;
    if (trace.find((o) => o.checkpoint == "settled")?.value !== true)
      return violation(LAW, "settled", "the looks do not end: the code still finds an answer to fill after 5 of them");
    for (const [part, want] of Object.entries(expected)) {
      const got =
        part == "answers"
          ? Object.fromEntries(Object.keys(want as object).map((k) => [k, said.answers[k as keyof Answers]]))
          : said[part as keyof Said];
      const bad = differs(LAW, part, got, want, `setup's ${part} are not the situation's`);
      if (bad) return bad;
    }
    return pass;
  },
  calibrations: [
    {
      name: "a-stop-that-goes-on-is-caught",
      law: LAW,
      history: "two accounts hold the domain: the command stops and names them",
      corrupt: (trace) => withSaid(trace, (said) => ({ ...said, state: { at: "build" } })),
    },
    {
      name: "a-plan-that-names-the-browser-to-a-remote-user-is-caught",
      law: LAW,
      history: "--remote: the plan sends the user to their terminal",
      corrupt: (trace) =>
        withSaid(trace, (said) => ({ ...said, plan: said.plan.map((l) => l.replace("on your terminal", "in your browser")) })),
    },
  ],
});
