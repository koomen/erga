// The admin page's controls for settings, against a stand-in directory: boolean switches, number inputs,
// deploy-secret rows, and verifying every setting has one place.

import * as Effect from "effect/Effect";
import { afterAll, expect, test } from "bun:test";
import { adminRoutes } from "../../../server/admin/index.ts";
import { deploySection, OWN, PAGE_SETTINGS, settingsSection } from "../../../server/admin/settings.ts";
import { parseDefaults, SETTINGS, type ConfigEntry } from "../../../server/directory/index.ts";
import type { Platform, Session } from "../../../server/platform.ts";
import { respond } from "../../../server/http.ts";

const entries: ConfigEntry[] = [
  {
    key: "max_file_mb",
    description: "Largest file.",
    value: 200,
    default: 100,
    source: "set",
    locked: false,
    updated: Date.UTC(2026, 9, 5, 14, 3),
    updatedBy: "bob",
  },
  {
    key: "feedback",
    description: "Send feedback.",
    value: true,
    default: true,
    source: "default",
    locked: false,
    updated: null,
    updatedBy: null,
  },
  // An agent setting: on the Agents and models page, never here.
  { key: "agent_daily_tokens", value: 30_000_000, default: 30_000_000, source: "default", locked: false, updated: null, updatedBy: null },
];
const platform = {
  sessionOf: async () => ({ login: "bob", name: "bob" }),
  directory: {
    users: { isAdmin: async () => true, actsAsAdmin: async () => true, list: async () => [] },
    config: {
      settings: {},
      list: () => Effect.succeed(entries),
      get: async () => true,
    },
    credentials: {
      list: () => Effect.sync(() => []),
      deployed: () =>
        Effect.sync(() => [
          { env: "SESSION_SECRET", service: "Erga", description: "Signs sessions.", why: "", set: true, standIn: false },
          { env: "GITHUB_CLIENT_SECRET", service: "GitHub", description: "Signs people in.", why: "", set: false, standIn: false },
        ]),
    },
    get: async () => null,
    pageLlm: { usedSince: async () => ({ calls: 0, input: 0, output: 0, cost: 0, since: 0, docs: [] }) },
  },
  // No custom domain, and nothing linked to the Erga domain: the Sites row has one line, "Free".
  deploy: { domains: [], app: null },
  site: () => ({ status: async () => ({ state: "free", doc: null, bars: false, live: null, error: null, by: null, linked: null }) }),
} as unknown as Platform;
// The admin pages, on the stand-in.
const server = Bun.serve({
  // (Its own address: with all addresses, a test server of the browser tests can take the same port on 127.0.0.1.)
  hostname: "127.0.0.1",
  port: 0,
  fetch: async (r) => {
    const path = new URL(r.url).pathname;
    return path == "/admin" || path.startsWith("/admin/") ? respond(adminRoutes, r, platform) : new Response("", { status: 404 });
  },
});
afterAll(() => server.stop(true));

test("setting rows render switches and numeric inputs with attribution and no Save button", async () => {
  // (A page's list of settings, as each admin page makes it: server/admin/settings.ts.)
  const html = await settingsSection(platform, { login: "bob", name: "bob" } as Session, ["max_file_mb", "feedback"], "a-view");
  expect(html).toContain(`data-key="max_file_mb" data-control="typed"`);
  expect(html).toContain(`Set 2026-10-05 14:03 UTC by bob`);
  expect(html).toMatch(/data-key="feedback" data-control="switch"/);
  // Only the settings that the page names: the agents' are on the Agents and models page.
  expect(html).not.toContain(`data-key="agent_daily_tokens"`);
  // No Save button: a setting saves as it changes (client/common/autosave.ts).
  expect(html).not.toMatch(/<button[^>]*>Save</);
});

test("each setting has one place: a page's list, or a control of its own; each page shows the deploy's secrets for what it governs", async () => {
  const placed: string[] = [...Object.values(PAGE_SETTINGS).flat(), ...OWN];
  expect([...placed].sort()).toEqual(Object.keys(SETTINGS).sort());
  expect(new Set(placed).size).toBe(placed.length);
  const signIn = deploySection(await Effect.runPromise(platform.directory.credentials.deployed({ login: "bob" })), [
    "GITHUB_CLIENT_SECRET",
  ]);
  expect(signIn).toContain(`<li class="deploy-secret" data-env="GITHUB_CLIENT_SECRET">`);
  expect(signIn).not.toContain(`data-env="SESSION_SECRET"`);
  // The pages that are gone: their settings are on the page of what they govern.
  for (const gone of ["/admin/settings", "/admin/users"]) expect((await fetch(`http://localhost:${server.port}${gone}`)).status).toBe(404);
});

test("parseDefaults: the retired anyone_access and anyone_sign_in are ignored, as any retired key; sign_in is one of the three rules", () => {
  // A retired key sets nothing, and never who can sign in: a server whose deploy still carries one starts with the listed people.
  for (const level of ["read", "write", "none", "public", "unknown"]) expect(parseDefaults(`{"anyone_access":"${level}"}`)).toEqual({});
  for (const on of [true, false]) expect(parseDefaults(`{"anyone_sign_in":${on}}`)).toEqual({});
  expect(parseDefaults('{"anyone_access":"write","anyone_sign_in":true,"public_sharing":true}')).toEqual({ public_sharing: true });
  expect(parseDefaults('{"anyone_access":"write","anyone_sign_in":true,"sign_in":"group"}')).toEqual({ sign_in: "group" });
  for (const rule of ["anyone", "group", "people"]) expect(parseDefaults(JSON.stringify({ sign_in: rule }))).toEqual({ sign_in: rule });
  expect(parseDefaults('{"sign_in":" Anyone "}')).toEqual({ sign_in: "anyone" });
  for (const bad of [true, false, "everyone", "", 1])
    expect(() => parseDefaults(JSON.stringify({ sign_in: bad }))).toThrow("anyone, group, people");
});
