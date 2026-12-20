// Each person's agent panel (agents/person/routes.ts) answers this site's own pages, with the person's cookie, and no
// other origin, not even to listen.

import { afterAll, expect, test } from "bun:test";
import { agentApi } from "../../../agents/person/routes.ts";
import { respond } from "../../../server/http.ts";
import { fakePlatform } from "../../helpers/platform.ts";

const agent = { agentState: async () => ({ enabled: true }), conversation: async () => ({ items: [] }) };
const platform = fakePlatform({ sessionOf: async () => ({ login: "bob", name: "Bob" }), personAgent: () => agent });
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r) => respond(agentApi, r, platform) });
const site = `http://localhost:${server.port}`;
afterAll(() => server.stop(true));

test("this site's own pages use the panel, with no CORS: a request from the same origin, or with none", async () => {
  for (const headers of [{ Origin: site }, {}] as Record<string, string>[]) {
    const r = await fetch(`${site}/api/agent`, { headers });
    expect([r.status, r.headers.get("access-control-allow-origin")]).toEqual([200, null]);
    expect(await r.json()).toEqual({ enabled: true });
  }
});

test("no other origin: not to read, write or listen", async () => {
  for (const [path, method] of [
    ["/api/agent", "GET"],
    ["/api/agent", "OPTIONS"],
    ["/api/agent/conversation", "DELETE"],
    ["/api/agent/events", "GET"],
  ])
    expect((await fetch(`${site}${path}`, { method, headers: { Origin: "https://ops.example" } })).status, path).toBe(403);
});

test("a pane check and its POST both stop before the agent after an account switch or revoked document access", async () => {
  for (const method of ["GET", "POST"]) {
    for (const [login, doc] of [
      ["other", ""],
      ["bob", "?doc=lost"],
    ]) {
      const result = await respond(
        agentApi,
        new Request(site + "/api/agent" + doc, {
          method,
          headers: { Origin: site, "X-Erga-Person": login, "X-Erga-Check": "pane" },
        }),
        fakePlatform({
          sessionOf: async () => ({ login: "bob", name: "Bob" }),
          directory: { openAs: async () => null },
          personAgent: () => {
            throw new Error("a denied request reached the agent");
          },
        })
      );
      expect(result.status).toBe(403);
    }
  }
});

test("a retry must carry the account check", async () => {
  const r = await fetch(site + "/api/agent", {
    method: "POST",
    headers: { Origin: site, "Content-Type": "application/json" },
    body: JSON.stringify({ text: "Again", id: "m", retry: { thread: "embedded", choice: null, first: null } }),
  });
  expect(r.status).toBe(409);
});
