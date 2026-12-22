// Server-side tests for external embedded agent-service settings, GET /api/agent, SERVER_CONFIG locking,
// /admin/agents rendering, and /api/news/rows live setting rows.

import * as Effect from "effect/Effect";
import { expect, test } from "bun:test";
import { esc } from "../../../shared/html.ts";
import { server } from "../../helpers/app.ts";
import type { Platform } from "../../../server/platform.ts";

const ADMIN = { login: "tester", admin: true };

test("GET /api/agent defaults to builtin, refuses missing URL in service mode, and exposes configured service + logo", async () => {
  const s = server();
  s.platform.personAgent = () =>
    ({
      agentState: async () => ({ enabled: false as const, reason: "no API key" }),
    }) as unknown as ReturnType<Platform["personAgent"]>;

  // Default builtin mode: delegates to PersonAgent with no service or logo.
  const def = (await (await s.fetch("http://127.0.0.1/api/agent")).json()) as Record<string, unknown>;
  expect(def).toEqual({ enabled: false, reason: "no API key" });

  // Switching to service without a URL reports a clear disabled reason (no built-in API key prompt).
  await Effect.runPromise(s.dir.config.set(ADMIN, "embedded_agent", "service"));
  const missing = (await (await s.fetch("http://127.0.0.1/api/agent")).json()) as Record<string, unknown>;
  expect(missing).toEqual({
    enabled: false,
    reason: "the embedded agent is set to an external service, but no service address is configured",
  });

  // Configuring URL alone uses default kind "quartermaster" and default display name "Agent service".
  await Effect.runPromise(s.dir.config.set(ADMIN, "agent_service_url", "https://agents.example.com/"));
  const minimal = (await (await s.fetch("http://127.0.0.1/api/agent")).json()) as Record<string, unknown>;
  expect(minimal).toEqual({
    enabled: true,
    service: { kind: "quartermaster", url: "https://agents.example.com", name: "Agent service", emails: [], connect: "" },
  });

  const builtin = s.platform.personAgent;
  const local = { id: "local:one", label: "Agent pane", agent: "codex", group: "local" };
  const remote = async () => (await (await s.fetch("http://127.0.0.1/api/agent")).json()) as Record<string, unknown>;
  s.platform.personAgent = () =>
    ({
      agentState: async () => ({
        enabled: true,
        choice: local.id,
        model: local.label,
        thread: "local:one:session",
        models: [local, { id: "model", label: "Model", group: "embedded" }],
      }),
    }) as unknown as ReturnType<Platform["personAgent"]>;
  expect(await remote()).toMatchObject({ choice: local.id, models: [local], service: minimal.service });
  s.platform.personAgent = () =>
    ({ agentState: async () => ({ enabled: false, reason: "no key", models: [local] }) }) as unknown as ReturnType<Platform["personAgent"]>;
  expect(await remote()).toEqual({ ...minimal, models: [local] });
  await Effect.runPromise(s.dir.config.set(ADMIN, "agent_service_url", ""));
  expect(await remote()).toEqual({ ...missing, models: [local] });
  await Effect.runPromise(s.dir.config.set(ADMIN, "agent_service_url", "https://agents.example.com"));
  s.platform.personAgent = builtin;

  // The person's verified addresses go with it: the pane compares them with the account the service knows.
  await s.dir.identities.refreshEmails("tester", {
    provider: "sso",
    subject: "t-1",
    handle: "tester@example.com",
    name: "Tester",
    emails: [
      { email: "Tester@Example.com", verified: true },
      { email: "unverified@example.com", verified: false },
    ],
  });

  // Custom display name and custom logo flow through to GET /api/agent.
  await Effect.runPromise(s.dir.config.set(ADMIN, "agent_service_name", "Team Quartermaster"));
  await Effect.runPromise(s.dir.config.set(ADMIN, "agent_service_logo", "data:image/svg+xml,<svg/>"));
  const full = (await (await s.fetch("http://127.0.0.1/api/agent")).json()) as Record<string, unknown>;
  expect(full).toEqual({
    enabled: true,
    service: {
      kind: "quartermaster",
      url: "https://agents.example.com",
      name: "Team Quartermaster",
      emails: ["tester@example.com"],
      connect: "",
    },
    logo: "data:image/svg+xml,<svg/>",
  });

  // The connect address (the service's page that signs a person in and gives the service its access here) goes to
  // the pane only when it is a page of the service; an address that is no https page is refused.
  const connectOf = async () =>
    ((await (await s.fetch("http://127.0.0.1/api/agent")).json()) as { service: { connect: string } }).service.connect;
  await Effect.runPromise(s.dir.config.set(ADMIN, "agent_service_connect", "https://agents.example.com/keychain/erga"));
  expect(await connectOf()).toBe("https://agents.example.com/keychain/erga");
  await Effect.runPromise(s.dir.config.set(ADMIN, "agent_service_connect", "https://elsewhere.example.com/keychain/erga"));
  expect(await connectOf()).toBe("");
  expect(Effect.runPromise(s.dir.config.set(ADMIN, "agent_service_connect", "javascript:alert(1)"))).rejects.toThrow();
  await Effect.runPromise(s.dir.config.set(ADMIN, "agent_service_connect", ""));

  // /admin/agents and live row endpoints render the sidebar agent settings cleanly.
  const pageHtml = await (await s.fetch("http://127.0.0.1/admin/agents")).text();
  expect(pageHtml).toContain("Sidebar agent");
  // Plain words, and a test of the connection for the admin to press.
  expect(pageHtml).toContain("The agent in the sidebar: Erga's own, or your organization's agent service.");
  for (const words of [
    "Who answers",
    "Kind of service",
    "Where the service lives. It must be on the same site as this Erga and must allow this Erga to call it.",
    "What people see in the sidebar.",
    "The picture on the sidebar's round button.",
  ])
    expect(pageHtml).toContain(esc(words));
  expect(pageHtml).toMatch(
    /<p class="service-test" data-trusted="0"><button type="button" class="pill" id="service-test">Test the connection<\/button>/
  );
  expect(pageHtml).toContain('id="set-embedded_agent"');
  expect(pageHtml).toContain("https://agents.example.com");
  expect(pageHtml).toContain("Team Quartermaster");

  const live = (await (
    await s.fetch("http://127.0.0.1/api/news/rows?view=agents-service&keys=setting:agent_service_url,setting:agent_service_name")
  ).json()) as { rows: Record<string, { html: string } | null> };
  expect(live.rows["setting:agent_service_url"]?.html).toContain("https://agents.example.com");
  expect(live.rows["setting:agent_service_name"]?.html).toContain("Team Quartermaster");
});

test("deploy-locked embedded agent settings (SERVER_CONFIG) win over DB changes and show Locked on /admin/agents", async () => {
  const s = server({
    locked: {
      embedded_agent: "service",
      agent_service_kind: "quartermaster",
      agent_service_url: "https://locked-agents.example.com",
      agent_service_name: "Locked Agent",
      agent_service_logo: "https://locked-agents.example.com/logo.svg",
    },
  });

  s.platform.personAgent = () =>
    ({ agentState: async () => ({ enabled: false, reason: "No key" }) }) as unknown as ReturnType<Platform["personAgent"]>;
  const state = (await (await s.fetch("http://127.0.0.1/api/agent")).json()) as Record<string, unknown>;
  expect(state).toEqual({
    enabled: true,
    service: { kind: "quartermaster", url: "https://locked-agents.example.com", name: "Locked Agent", emails: [], connect: "" },
    logo: "https://locked-agents.example.com/logo.svg",
  });

  await expect(Effect.runPromise(s.dir.config.set(ADMIN, "embedded_agent", "builtin"))).rejects.toThrow(/SERVER_CONFIG/);
  const pageHtml = await (await s.fetch("http://127.0.0.1/admin/agents")).text();
  expect(pageHtml).toContain("Locked Agent");
  expect(pageHtml).toContain("Locked</span>");
});
