// The calls that a person's agent is taught by example (agents/person/prompt.ts, TAUGHT): the prompt shows each one
// as it is written there, and here each one runs, as that agent sends it, through the agent's own tools. An example
// that the tools refuse, or that the prompt words another way, fails here.

import { expect, test } from "bun:test";
import { shown, systemPrompt, TAUGHT } from "../../../agents/person/prompt";
import { runTool, toolsFor } from "../../../agents/tools";
import { Directory } from "../../../server/directory/index.ts";
import { memory } from "../../helpers/memory-sql";

/** An admin on a server where people sign in with GitHub: who the examples are for. */
const admin = () => {
  const dir = new Directory(memory(), {
    admins: ["root"],
    providers: ["github"],
    lookup: async (_provider, login) => ({ subject: String(login.length), handle: login }),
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
    expect(JSON.stringify(answer), name).not.toContain('"error"');
  }
});

test("the prompt shows each taught call as it is written, and no call written by hand", () => {
  const prompt = systemPrompt("root", true, true);
  let rest = prompt;
  for (const call of Object.values(TAUGHT)) {
    expect(prompt.split(shown(call))).toHaveLength(2);
    rest = rest.replace(shown(call), "");
  }
  // (On one line, as an agent's call is: the tool, then its arguments.)
  expect(shown({ tool: "people", args: { op: "people", ids: [1] } })).toBe('people {"op":"people","ids":[1]}');
  // (A call's arguments as JSON, in the prompt's own words: an example that no test runs.)
  expect(rest.match(/\{\s*"[a-z_]+":/g)).toBeNull();
});
