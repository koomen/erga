// Each person's own API keys (server/directory/api-keys.ts, PersonKeys), on an in-memory SQLite database with the same
// migrations D1 gets: a person's key stays theirs. It is stored encrypted and bound to them, never answered back (only
// its last four characters), never in the changelog, never another person's, and set only from their own page; their
// agent alone runs on it (agents/models.ts).

import * as Effect from "effect/Effect";
import { afterAll, expect, test } from "bun:test";
import * as Redacted from "effect/Redacted";
import { Directory, keyCheck } from "../../../server/directory/index.ts";
import { agentSettingsFrom, keyFor, usable, type AgentConfig, type KeySource } from "../../../agents/models.ts";
import { agentApi } from "../../../agents/person/routes.ts";
import { OPERATIONS, runOperation } from "../../../server/operations/index.ts";
import type { Session } from "../../../server/platform.ts";
import { fakePlatform } from "../../helpers/platform.ts";
import { respond } from "../../../server/http.ts";
import { quietConsole } from "../../helpers/quiet.ts";
import { memory } from "../../helpers/memory-sql";

quietConsole();

const OPENAI = "sk-proj-" + "q".repeat(60) + "Ow42";
const OPENROUTER = "sk-or-v1-" + "r".repeat(60) + "Rt77";

/** In the providers' place (no test asks a real one): it knows every key but "nope". */
const provider = (async (_: RequestInfo | URL, init?: RequestInit) =>
  JSON.stringify(init?.headers).includes("nope")
    ? Response.json({ error: { message: "invalid x-api-key" } }, { status: 401 })
    : Response.json({ data: [] })) as typeof fetch;

function fresh(secret: string | null = "the secrets key") {
  const sql = memory();
  const db = sql.db;
  return { db, sql, dir: new Directory(sql, { admins: ["ada"], credentialSecret: secret, keyCheck: keyCheck(null, provider) }) };
}

const ada = { login: "ada", admin: true },
  bob = { login: "bob" };
const op = (name: string) => OPERATIONS.find((o) => o.name == name)!;

test("a person's key is stored encrypted, bound to them: never answered, never another's, never in the changelog", async () => {
  const { db, dir } = fresh();
  const set = await Effect.runPromise(dir.personKeys.set(bob, "openai", `  ${OPENAI}\n`));
  expect(set).toMatchObject({ name: "openai", set: true, last4: "Ow42", unreadable: false });
  // Bob's list: the last four characters only. Ada's: nothing of Bob's.
  expect(JSON.stringify(await dir.personKeys.list(bob))).not.toContain("qqqqqqqq");
  expect((await dir.personKeys.list(ada)).every((k) => !k.set)).toBe(true);
  expect(await dir.personKeys.opened("bob")).toEqual({ openai: OPENAI });
  expect(await dir.personKeys.opened("ada")).toEqual({});
  // The table and the changelog never hold the key.
  const everything = JSON.stringify([db.query("SELECT * FROM person_keys").all(), db.query("SELECT * FROM server_config_versions").all()]);
  expect(everything).not.toContain(OPENAI.slice(0, 20));
  expect(everything).not.toContain(btoa(OPENAI).slice(0, 20));
  expect((await Effect.runPromise(dir.config.history(ada))).versions).toEqual([]);
  // Bob's row, copied under Ada's name, doesn't open for her: each key is bound to its person.
  db.query(
    "INSERT INTO person_keys (login, name, iv, data, last4, updated) SELECT 'ada', name, iv, data, last4, updated FROM person_keys WHERE login = 'bob'"
  ).run();
  expect(await dir.personKeys.opened("ada")).toEqual({});
  expect((await dir.personKeys.list(ada)).find((k) => k.name == "openai")).toMatchObject({ set: true, unreadable: true });
  // Another server's secret opens none.
  expect(await fresh().dir.personKeys.opened("bob")).toEqual({});
  // Removed: gone.
  expect(await Effect.runPromise(dir.personKeys.clear(bob, "openai"))).toMatchObject({ set: false, last4: null });
  expect(await dir.personKeys.opened("bob")).toEqual({});
});

// (A key that its provider refuses: tests/unit/server/api-keys.test.ts.)
test("no key, or a provider there isn't, is refused, saying why; a server with no SECRETS_KEY can't store one", async () => {
  const { dir } = fresh();
  await expect(Effect.runPromise(dir.personKeys.set(bob, "openai", " "))).rejects.toThrow(/Paste the OpenAI API key/);
  await expect(Effect.runPromise(dir.personKeys.set(bob, "mistral", OPENAI))).rejects.toThrow(/no key "mistral"/);
  await expect(Effect.runPromise(fresh(null).dir.personKeys.set(bob, "openai", OPENAI))).rejects.toThrow(/no SECRETS_KEY/);
});

test("the agent's settings: only that person's own keys, and the admin's choices", async () => {
  const { dir } = fresh();
  await Effect.runPromise(dir.personKeys.set(bob, "openrouter", OPENROUTER));
  const env = { ANTHROPIC_API_KEY: "sk-ant-api03-" + "s".repeat(80) };
  const bobs = (await agentSettingsFrom(env, dir, "bob")) as AgentConfig;
  const adas = (await agentSettingsFrom(env, dir, "ada")) as AgentConfig;
  expect(usable(bobs).map((u) => `${u.choice}:${u.key}`)).toEqual([
    "haiku:server",
    "sonnet:server",
    "opus:server",
    "opus-fast:server",
    "fable:server",
    "kimi-k3:own",
    "deepseek-v4-pro:own",
    "grok:own",
  ]);
  expect(Redacted.value(keyFor(bobs, "kimi-k3")!)).toBe(OPENROUTER);
  expect(usable(adas).map((u) => u.choice)).toEqual(["haiku", "sonnet", "opus", "opus-fast", "fable"]);
  expect(keyFor(adas, "kimi-k3")).toBeNull();
  // Own keys only: the server's key runs nothing; a person with none has their agent off, and is told what to do.
  await Effect.runPromise(dir.config.set(ada, "agent_keys", "own"));
  expect(usable((await agentSettingsFrom(env, dir, "bob")) as AgentConfig).map((u) => u.choice)).toEqual([
    "kimi-k3",
    "deepseek-v4-pro",
    "grok",
  ]);
  expect(await agentSettingsFrom(env, dir, "ada")).toMatchObject({ missing: expect.stringContaining("bring their own API key") });
});

test("the agent's settings: the database reads start together, so their stalls don't add up", async () => {
  const started: string[] = [];
  let go = () => {};
  const gate = new Promise<void>((r) => (go = r));
  const read = <T>(name: string, value: T) => (started.push(name), gate.then(() => value));
  const source: KeySource = {
    credentials: { opened: (p) => read(p, { key: null, unreadable: false }) },
    personKeys: { opened: () => read("own", {}) },
    config: { get: (k) => read(k, k == "agent_keys" ? "server" : []) },
  };
  const settings = agentSettingsFrom({ ANTHROPIC_API_KEY: "sk-ant-api03-" + "s".repeat(80) }, source, "bob");
  await new Promise((r) => setTimeout(r, 0));
  expect(started.sort()).toEqual(["agent_keys", "agent_models_off", "anthropic", "google", "openai", "openrouter", "own"]);
  go();
  expect(usable((await settings) as AgentConfig).map((u) => u.choice)).toEqual([
    "haiku",
    "sonnet",
    "opus",
    "opus-fast",
    "fable",
    "fable-fast",
  ]);
});

test("the operations: the person's own list and remove; an agent never sees a key", async () => {
  const { dir } = fresh();
  await Effect.runPromise(dir.personKeys.set(bob, "openai", OPENAI));
  const platform = { grants: { list: async () => ({ grants: [], total: 0 }) } };
  const caller = { dir, who: { login: "bob", via: "agent" }, name: "Bob", origin: "http://x", platform } as never;
  const listed = JSON.stringify(((await runOperation(op("whoami"), {}, caller)) as { apiKeys: unknown }).apiKeys);
  expect(listed).toContain('"last4":"Ow42"');
  expect(listed).not.toContain("qqqqqqqq");
  expect(await runOperation(op("revoke"), { api_key: "openai" }, caller)).toMatchObject({ removed: "openai" });
  expect(await dir.personKeys.opened("bob")).toEqual({});
});

// The page's route: POST /api/agent/keys, the person in their browser, from this site's pages only.
const { dir } = fresh();
let session: Partial<Session> | null = { login: "bob", name: "Bob" };
// The person's agent object isn't reached: the key goes to the directory.
const platform = fakePlatform({ sessionOf: async () => session, directory: dir, personAgent: () => ({}) });
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r) => respond(agentApi, r, platform) });
const origin = `http://localhost:${server.port}`;
afterAll(() => server.stop(true));

test("POST /api/agent/keys: from the person's own page only; the answer never holds the key", async () => {
  const post = (b: object, headers: Record<string, string> = { Origin: origin }) =>
    fetch(`${origin}/api/agent/keys`, {
      method: "POST",
      body: JSON.stringify(b),
      headers: { "Content-Type": "application/json", ...headers },
    });
  expect((await post({ name: "openai", value: OPENAI }, { Origin: "https://evil.example" })).status).toBe(403);
  const r = await post({ name: "openai", value: OPENAI });
  const text = await r.text();
  expect(r.status).toBe(200);
  expect(text).not.toContain(OPENAI.slice(0, 20));
  expect(JSON.parse(text).key).toMatchObject({ name: "openai", set: true, last4: "Ow42" });
  // A key that OpenAI refuses: its reason, for the row.
  const refused = await post({ name: "openai", value: "nope" });
  expect([refused.status, await refused.text()]).toEqual([
    400,
    JSON.stringify({ ok: false, error: "OpenAI refuses this key, so it isn't saved. OpenAI says: invalid x-api-key" }),
  ]);
  // An agent can't set one: the route knows an agent by its session (the gate keeps its token, and names the agent).
  session = { login: "bob", name: "Bob", agent: {} } as unknown as Partial<Session>;
  expect((await post({ name: "openai", value: OPENAI })).status).toBe(403);
  session = { login: "bob", name: "Bob" };
  expect(await dir.personKeys.opened("bob")).toEqual({ openai: OPENAI });
  expect(await dir.personKeys.opened("ada")).toEqual({});
});
