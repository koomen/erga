// `bun erga live` (deploy/live/service-agent.ts): the service pane's check, its settings and their restore.

import { expect, test } from "bun:test";
import { checkServiceAgent, reloadUntil, restoreSettingArgs, serviceSettingsFrom } from "../../../../deploy/live/service-agent.ts";

test("service-agent live check reads unwrapped tool() settings, skips only when locked/missing, and restores changed settings on failure", async () => {
  const rows = [
    { key: "embedded_agent", value: "builtin", default: "builtin", source: "default", locked: false },
    { key: "agent_service_kind", value: "quartermaster", default: "quartermaster", source: "default", locked: false },
    { key: "agent_service_url", value: "https://prior.example.com", default: "", source: "set", locked: false },
    { key: "agent_service_name", value: "Prior Agent", default: "", source: "set", locked: false },
    { key: "agent_service_logo", value: "", default: "", source: "default", locked: false },
  ];
  const saved = serviceSettingsFrom({ settings: rows });
  expect(saved.has("embedded_agent")).toBe(true);
  expect(restoreSettingArgs("embedded_agent", saved.get("embedded_agent"))).toEqual({ key: "embedded_agent", reset: true });
  expect(restoreSettingArgs("agent_service_url", saved.get("agent_service_url"))).toEqual({
    key: "agent_service_url",
    value: "https://prior.example.com",
  });

  // Unwrapped tool() returning { settings } must NOT skip; on a failure after setting keys, all touched keys are restored in reverse order.
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const res = await checkServiceAgent({
    origin: "https://staging.example.com",
    context: {
      newPage: async () => {
        throw new Error("simulated browser error");
      },
    } as never,
    adminPage: {} as never,
    tool: (async (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      if (name == "settings") return { settings: rows };
      return { key: args.key, value: args.value };
    }) as never,
    until: async () => null,
  });
  expect(res).toEqual({ ok: false, note: "simulated browser error" });
  const setCalls = calls.filter((c) => c.name == "set_setting").map((c) => c.args);
  // First 5 calls configure the fake service; last 5 restore in reverse order (embedded_agent first).
  expect(setCalls.slice(0, 5).map((a) => a.key)).toEqual([
    "agent_service_kind",
    "agent_service_url",
    "agent_service_name",
    "agent_service_logo",
    "embedded_agent",
  ]);
  expect(setCalls.slice(5)).toEqual([
    { key: "embedded_agent", reset: true },
    { key: "agent_service_logo", reset: true },
    { key: "agent_service_name", value: "Prior Agent" },
    { key: "agent_service_url", value: "https://prior.example.com" },
    { key: "agent_service_kind", reset: true },
  ]);
});

test("the service pane's check reloads past the 10 s another isolate keeps the old settings, not once at 6 s", async () => {
  // A page reads GET /api/agent when it loads: each reload is one answer, stale until the window has passed.
  const answers = [false, false, true];
  let reloads = 0;
  const until = async <T>(ready: () => T | Promise<T>) => (await ready()) || null;
  expect(
    await reloadUntil(
      async () => answers[reloads],
      async () => void reloads++,
      until
    )
  ).toBe(2);
  // Never branded: three reloads, then null.
  let tries = 0;
  expect(
    await reloadUntil(
      async () => false,
      async () => void tries++,
      until
    )
  ).toBeNull();
  expect(tries).toBe(3);
});
