// The dev server's lines on the agent panel's requests (worker/agent-trace.ts): none, and the same objects, without
// DEV_LOGIN (every deployed Worker); with it, a line for each answer and each call's end, with no argument in it.

import { afterEach, expect, spyOn, test } from "bun:test";
import { traced, tracedRoute } from "../../../worker/agent-trace";

const said = spyOn(console, "log").mockImplementation(() => {});
afterEach(() => said.mockClear());
const lines = () => said.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("erga-agent "));

test("without DEV_LOGIN: the object itself, and the request's answer, with no line", async () => {
  const agent = {
    clearConversation: async (_login: string) => ({ items: [] }),
  };
  expect(traced({}, "PersonAgent", agent)).toBe(agent);
  const answer = new Response("ok");
  expect(await tracedRoute({}, new Request("http://x/api/agent/conversation", { method: "DELETE" }), async () => answer)).toBe(answer);
  expect(lines()).toEqual([]);
});

test("with DEV_LOGIN: the route's answer and each call's return, under the request's id, and no argument", async () => {
  const agent = {
    clearConversation: async (login: string) => ({ items: [], login }),
    agentPrompt: async (_text: string) => Promise.reject(new Error("gone")),
    id: "x",
  };
  const t = traced({ DEV_LOGIN: "tester" }, "PersonAgent", agent);
  const res = await tracedRoute(
    { DEV_LOGIN: "tester" },
    new Request("http://x/api/agent/conversation?doc=d1", { method: "DELETE" }),
    async () => {
      expect(await t.clearConversation("ada")).toEqual({
        items: [],
        login: "ada",
      });
      await expect(t.agentPrompt("secret words")).rejects.toThrow("gone");
      return new Response("{}", { status: 200 });
    }
  );
  expect(res.status).toBe(200);
  expect(t.id).toBe("x");
  const got = lines().map((l) => l.replace(/^erga-agent \d+ /, "").replace(/\d+ ms/, "N ms"));
  const id = got[0].split(" ")[0];
  expect(got).toEqual([
    `${id} DELETE /api/agent/conversation?doc=d1: asked`,
    `${id} PersonAgent.clearConversation: returned in N ms`,
    `${id} PersonAgent.agentPrompt: failed in N ms`,
    `${id} DELETE /api/agent/conversation?doc=d1: answered 200 in N ms`,
  ]);
  expect(lines().join("\n")).not.toMatch(/ada|secret/);
  // A call outside an agent route's request: no line in the Worker; inside the object, a line without the id.
  await t.clearConversation("ada");
  expect(lines()).toHaveLength(4);
  await traced({ DEV_LOGIN: "tester" }, "PersonAgents", agent, ["clearConversation"]).clearConversation("ada");
  expect(lines().at(-1)).toMatch(/^erga-agent \d+ - PersonAgents.clearConversation: returned in \d+ ms$/);
  // Methods not named: no line.
  await traced({ DEV_LOGIN: "tester" }, "PersonAgents", agent, ["agentPrompt"]).clearConversation("ada");
  // Other paths: no line.
  await tracedRoute({ DEV_LOGIN: "tester" }, new Request("http://x/api/docs"), async () => new Response(""));
  expect(lines()).toHaveLength(5);
});
