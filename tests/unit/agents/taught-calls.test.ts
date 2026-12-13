// The calls that a person's agent is taught by example (agents/person/prompt.ts, TAUGHT): the prompt shows each one
// as it is written there, and here each one runs, as that agent sends it, through the agent's own tools. An example
// that the tools refuse, or that the prompt words another way, fails here. So does a call's arguments written in the
// prompt by hand: JSON there is a taught call, or a page's own data.

import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { shown, systemPrompt, TAUGHT } from "../../../agents/person/prompt";
import { allTools, jsonSchemaOf, runTool, toolsFor } from "../../../agents/tools";
import { Directory } from "../../../server/directory/index.ts";
import { memory } from "../../helpers/memory-sql";

/** An admin on a server where people sign in with GitHub: who the examples are for. */
const admin = () => {
  const dir = new Directory(memory(), {
    admins: ["root"],
    providers: ["github"],
    lookup: (_provider, login) => Effect.succeed({ subject: String(login.length), handle: login }),
  });
  return { dir, who: { login: "root", admin: true } };
};

/** What each example's answer must say: that the call did what the prompt says it does. */
const ANSWERS: { [K in keyof typeof TAUGHT]: unknown } = {
  addUsers: {
    results: [
      { handle: "ada", person: { waiting: true, provider: "github", handle: "ada", role: "user" } },
      { handle: "bo", person: { waiting: true, provider: "github", handle: "bo", role: "user" } },
    ],
  },
};

test("each taught call runs as the agent sends it, and does what the prompt says", async () => {
  for (const [name, call] of Object.entries(TAUGHT)) {
    const caller = admin();
    const tool = (await toolsFor(caller, true)).find((t) => t.name == call.tool);
    expect(tool, `${name}: the agent has no tool ${call.tool}`).toBeDefined();
    const answer = await runTool(tool!, { ...call.args }, caller);
    expect(answer, name).toMatchObject(ANSWERS[name as keyof typeof TAUGHT] as object);
  }
});

/**
 * The calls written by hand in a text: each JSON object there whose first name is an argument of one of the tools. A
 * call's arguments in the prompt's own words are an example that no test runs. Other JSON is no call: a page's own
 * data (the document rules' data-copy block).
 */
function byHand(text: string): string[] {
  const names = new Set(allTools().flatMap((t) => Object.keys((jsonSchemaOf(t) as { properties?: object }).properties ?? {})));
  return [...text.matchAll(/\{\s*"([A-Za-z_]+)"\s*:/g)].filter((m) => names.has(m[1])).map((m) => m[0]);
}

test("the prompt shows each taught call as it is written, and no call written by hand", () => {
  const prompt = systemPrompt("root", true, true);
  let rest = prompt;
  for (const call of Object.values(TAUGHT)) {
    expect(prompt.split(shown(call))).toHaveLength(2);
    rest = rest.replace(shown(call), "");
  }
  expect(byHand(rest)).toEqual([]);
  // (The guard tells the two apart: a tool's arguments, whichever comes first, and a page's data.)
  expect(byHand('<script data-copy>{"join":"Join the hike"}</script> settings {"pendingVersion": 3, "op": "set_sign_in"}')).toEqual([
    '{"pendingVersion":',
  ]);
});
