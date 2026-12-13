// The Document LLM API as the server's admin has it (the settings document_llm_api, document_llm_models,
// document_llm_guests): what a document's author reads and may set (share_document, on an in-memory directory), and
// what the document's script gets from the route (agents/page-llm.ts, on the whole app in memory, with the scripted
// model).

import * as Effect from "effect/Effect";
import { expect, test } from "bun:test";
import * as Redacted from "effect/Redacted";
import { ADMIN_OFF, Directory, modelOff } from "../../../server/directory/index.ts";
import { allTools, runTool } from "../../../agents/tools";
import type { AgentConfig } from "../../../agents/models";
import { type Caller, OperationError } from "../../../server/operations/index.ts";
import { MODELS_OFF_AT_FIRST } from "../../../shared/models";
import { person, ROOT, runTool as overHttp, server } from "../../helpers/app";
import { memory } from "../../helpers/memory-sql";
import { fakePlatform } from "../../helpers/platform";

const root = { login: "root", admin: true };
const tool = (name: string) => allTools().find((t) => t.name == name)!;
const failure = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as OperationError;
  }
  throw new Error("it didn't fail");
};
const cfg = (o: Partial<AgentConfig>): AgentConfig => ({
  own: {},
  server: {},
  mode: "server",
  off: [],
  model: "opus",
  effort: "high",
  ...o,
});

test("a document's author: a new server has the API off and no model; then the models the admin ticked for documents, whatever the agents have; a chosen model that goes off, and the API off, are said; nobody turns on what is off", async () => {
  const dir = new Directory(memory(), { defaults: { public_sharing: true }, admins: ["root"] });
  await dir.add({ id: "aaaaaaaa", owner: "ada", title: "Plan", created: 1 });
  const fast = MODELS_OFF_AT_FIRST;
  let keys = cfg({ server: { anthropic: Redacted.make("k1"), google: Redacted.make("k2") }, off: ["opus", ...fast] });
  const ada: Caller = { dir, who: { login: "ada" }, platform: fakePlatform({ agentSettings: async () => keys }) };
  const share = async (args: Record<string, unknown>) =>
    ((await runTool(tool("share_document"), { document: "plan", ...args }, ada)) as { llmApi: Record<string, unknown> }).llmApi;
  // A new server: the API is off, and no model is chosen.
  expect([await dir.config.get("document_llm_api"), await dir.config.get("document_llm_models")]).toEqual([false, []]);
  let e = await failure(share({ llm_api: true }));
  expect([e.status, e.message]).toEqual([409, ADMIN_OFF]);
  // The admin turns it on: still no model, until the admin ticks one.
  await Effect.runPromise(dir.config.set(root, "document_llm_api", true));
  expect(await share({ llm_api_who: "signed_in" })).toMatchObject({ enabled: true, on: false, models: [] });
  e = await failure(share({ llm_api_model: "sonnet" }));
  expect([e.status, e.message]).toEqual([409, modelOff("sonnet")]);
  // The admin ticks models: an author may choose the ones whose provider has a key (OpenAI has none here). The
  // agents' list counts for nothing: Opus is off for the agents, and on here.
  const ticked = ["haiku", "sonnet", "opus", "gemini-4-neon", "gpt-6-luna"];
  await Effect.runPromise(dir.config.set(root, "document_llm_models", ticked));
  const offered = ["haiku", "sonnet", "opus", "gemini-4-neon"];
  expect(await share({ llm_api: true, llm_api_model: "opus", llm_api_who: "all" })).toEqual({
    enabled: true,
    on: true,
    model: "opus",
    models: offered,
    who: "all",
    guests: true,
  });
  // A model that the admin didn't tick, on for the agents: nobody chooses it.
  e = await failure(share({ llm_api_model: "fable" }));
  expect([e.status, e.message]).toEqual([409, modelOff("fable")]);
  // The admin unticks the document's model: the document keeps its choice, and its author reads why it doesn't work.
  // Nobody chooses it now.
  expect((await share({ llm_api_model: "sonnet" })).note).toBeUndefined();
  await Effect.runPromise(
    dir.config.set(
      root,
      "document_llm_models",
      ticked.filter((m) => m != "sonnet")
    )
  );
  let now = await share({ llm_api_who: "all" });
  expect(now.note).toBe(modelOff("sonnet"));
  expect(now.note).toBe("This server's admin has Sonnet 5.5 off for the Document LLM API. The document's author can choose another model.");
  expect([now.model, now.models]).toEqual(["sonnet", offered.filter((m) => m != "sonnet")]);
  e = await failure(share({ llm_api_model: "sonnet" }));
  expect([e.status, e.message]).toEqual([409, modelOff("sonnet")]);
  // The admin switches the chosen model off for the agents: it stays the document's, and works.
  expect((await share({ llm_api_model: "gemini-4-neon" })).note).toBeUndefined();
  keys = cfg({ server: { anthropic: Redacted.make("k1"), google: Redacted.make("k2") }, off: ["gemini-4-neon", ...fast] });
  now = await share({ llm_api_who: "all" });
  expect([now.model, now.models, now.note]).toEqual(["gemini-4-neon", offered.filter((m) => m != "sonnet"), undefined]);
  // A model whose provider has no key, ticked or not: other words.
  keys = cfg({ server: { anthropic: Redacted.make("k1") } });
  e = await failure(share({ llm_api_model: "gpt-6-luna" }));
  expect([e.status, e.message]).toEqual([409, "The server has no API key that runs GPT-6 Luna for the Document LLM API."]);
  expect((await share({ llm_api_model: "haiku" })).note).toBeUndefined();
  // A document with no model chosen yet, turned on: the default, or the first the server offers where it has no Haiku.
  await dir.add({ id: "bbbbbbbb", owner: "ada", title: "Notes", created: 2 });
  keys = cfg({ server: { google: Redacted.make("k2") } });
  expect(await share({ document: "notes", llm_api: true })).toMatchObject({ on: true, model: "gemini-4-neon" });
  // Each person brings their own keys: the server's keys run nothing, for documents too.
  keys = cfg({ server: { anthropic: Redacted.make("k1") }, mode: "own" });
  expect(await share({ llm_api_who: "all" })).toMatchObject({
    models: [],
    note: "The server has no API key that runs Haiku 5.5 for the Document LLM API.",
  });
  keys = cfg({ server: { anthropic: Redacted.make("k1") } });
  // Viewers who aren't signed in: the admin's switch alone (a published site's visitors, also while users can't share
  // publicly).
  await Effect.runPromise(dir.config.set(root, "document_llm_guests", false));
  now = await share({ llm_api_who: "all" });
  expect([now.guests, now.note]).toEqual([
    false,
    "On this server, viewers who aren't signed in can't use the Document LLM API: they sign in first.",
  ]);
  expect((await share({ llm_api_who: "signed_in" })).note).toBeUndefined();
  await Effect.runPromise(dir.config.set(root, "document_llm_guests", true));
  await Effect.runPromise(dir.config.set(root, "public_sharing", false));
  now = await share({ llm_api_who: "all" });
  expect([now.guests, now.note]).toEqual([true, undefined]);
  // The admin turns the API off: the author reads it; the document may turn its own off, and nobody turns one on.
  await Effect.runPromise(dir.config.set(root, "document_llm_api", false));
  expect(await share({ llm_api_model: "opus" })).toMatchObject({ enabled: false, on: true, note: ADMIN_OFF });
  expect(await share({ llm_api: false })).toMatchObject({ enabled: false, on: false, note: ADMIN_OFF });
  e = await failure(share({ llm_api: true }));
  expect([e.status, e.message]).toEqual([409, "This server's admin turned the Document LLM API off."]);
});

test("a document's script: it gets the model's answer, also from a model that is off for the agents; with the API off, its model off for documents, or a spend limit of 0, a clear error (off)", async () => {
  const s = server();
  // The scripted model stands in for every provider's.
  s.platform.agentSettings = async () => cfg({ model: "script" });
  const { config } = s.platform.directory,
    root = { login: "tester", admin: true };
  const ada = await person(s);
  const doc = await ada.make();
  expect((await overHttp(s, "share_document", { document: doc, llm_api: true }, { cookie: ada.cookie })).status).toBe(200);
  const ask = async () => {
    const r = await ada.get("/api/llm", {
      method: "POST",
      headers: { Origin: ROOT, "Content-Type": "application/json" },
      body: JSON.stringify({ document: doc, messages: [{ role: "user", content: "Hi" }] }),
    });
    return [r.status, (await r.json()) as { text?: string; error?: string; code?: string }] as const;
  };
  const on = async () => ((await (await ada.get(`/api/llm?document=${doc}`, { headers: { Origin: ROOT } })).json()) as { on: boolean }).on;
  let [status, body] = await ask();
  expect([status, typeof body.text, await on()]).toEqual([200, "string", true]);
  // The admin unticks the document's model: the error says so, in words for the document's author too.
  await Effect.runPromise(
    config.set(
      root,
      "document_llm_models",
      (await config.get("document_llm_models")).filter((m) => m != "haiku")
    )
  );
  expect(await ask()).toEqual([403, { code: "off", error: modelOff("haiku") }]);
  expect(await on()).toBe(false);
  // Another model: it answers again.
  expect((await overHttp(s, "share_document", { document: doc, llm_api_model: "sonnet" }, { cookie: ada.cookie })).status).toBe(200);
  [status, body] = await ask();
  expect([status, typeof body.text]).toEqual([200, "string"]);
  // The admin switches it off for the agents: documents have a list of their own, and it answers still.
  s.platform.agentSettings = async () => cfg({ model: "script", off: ["sonnet"] });
  expect((await ask())[0]).toBe(200);
  s.platform.agentSettings = async () => cfg({ model: "script" });
  // A daily spend limit of 0, and the admin's switch: off.
  await Effect.runPromise(config.set(root, "document_llm_daily_usd", 0));
  expect(await ask()).toEqual([403, { code: "off", error: ADMIN_OFF }]);
  await Effect.runPromise(config.set(root, "document_llm_daily_usd", 5));
  expect((await ask())[0]).toBe(200);
  await Effect.runPromise(config.set(root, "document_llm_api", false));
  expect(await ask()).toEqual([403, { code: "off", error: "This server's admin turned the Document LLM API off." }]);
  expect(await on()).toBe(false);
});

test("the Agents and models page: the Document LLM API's section; unauthenticated viewers' switch is the admin's also while users can't share publicly, with a note; its models are a list of its own, a line for each provider with a key; no secret of the deploy's", async () => {
  const s = server();
  const { config } = s.platform.directory,
    root = { login: "tester", admin: true };
  const page = async () => (await s.fetch("/admin/agents")).text();
  await Effect.runPromise(config.set(root, "public_sharing", false));
  const html = await page();
  expect(html).toContain(`<h3 class="sub-head" id="llm-api-head">Document LLM API</h3>`);
  expect(html).toContain(`<p class="lede">An LLM API that users can expose to their documents.</p>`);
  expect(html).toContain(`<h3 class="sub-head" id="llm-use-head">Document LLM API Usage</h3>`);
  expect(html).toMatch(/<strong>This Month<\/strong> <span class="pct">\w+ \d{4}, UTC<\/span>/);
  expect(html).not.toMatch(/SECRETS_KEY"|deploy-secret|Pages' models|pages' models/);
  // Published sites are always public: the switch holds for them, on as it starts, whatever public sharing is.
  const guests = html.slice(html.indexOf(`data-key="document_llm_guests"`), html.indexOf(`data-key="document_llm_daily_usd"`));
  expect(guests).toContain(
    `<p class="desc">Where the author lets all viewers use it: on a published site always; in a document opened by its link, only while users can share publicly.</p>`
  );
  expect(guests).toMatch(/id="set-document_llm_guests" aria-label="[^"]*" data-kind="switch" checked><span/);
  // The most tokens for an answer: a number of tokens, 4096 at first.
  const most = html.slice(html.indexOf(`data-key="document_llm_max_tokens"`), html.indexOf(`data-live="setting:document_llm_models"`));
  expect(most).toContain(`title="document_llm_max_tokens">Most tokens for an answer</label>`);
  expect(most).toMatch(/id="set-document_llm_max_tokens"[^>]* value="4096"/);
  // Its models, a list of its own (this server starts with every model ticked: LOCAL_DEFAULTS). With no key, none;
  // then a line for each provider with a key, with a box for each of its models, ticked if it is on for documents:
  // whatever the agents have.
  const llmRow = async () => (await page()).split(`data-live="setting:document_llm_models"`)[1].split("</li>")[0];
  const boxes = (html: string) => [...html.matchAll(/value="([^"]+)"( checked)?>/g)].map((m) => m[1] + (m[2] ? "" : ":off"));
  const models = async () => boxes(await llmRow());
  expect(html).toContain("No model yet: set a provider's key above.");
  await Effect.runPromise(s.platform.directory.credentials.set(root, "google", "AIzaSyExampleExampleExampleExampleExamp"));
  expect(await models()).toEqual([
    "gemini-3.8-flash",
    "gemini-4-argon",
    "gemini-4-hydrogen",
    "gemini-4-neon",
    "gemini-4-carbon",
    "gemini-flash-lite",
  ]);
  await Effect.runPromise(config.set(root, "agent_models_off", ["gemini-4-neon"]));
  await Effect.runPromise(config.set(root, "document_llm_models", ["gemini-3.8-flash", "gemini-4-neon", "gpt-6-luna"]));
  expect(await models()).toEqual([
    "gemini-3.8-flash",
    "gemini-4-argon:off",
    "gemini-4-hydrogen:off",
    "gemini-4-neon",
    "gemini-4-carbon:off",
    "gemini-flash-lite:off",
  ]);
  // (One line, Google's; the row holds the setting: a save keeps a ticked model with no box, OpenAI's with no key.)
  const row = await llmRow();
  expect(row.match(/aria-label="([^"]+) models for the Document LLM API"/g)).toHaveLength(1);
  expect(row).toContain(`data-listed="gemini-3.8-flash gemini-4-neon gpt-6-luna"`);
  // Another isolate saves a box (its own directory, on the same database): this one, which read the settings a moment
  // ago and remembers them for some seconds, shows the change at once, in an open page's rows and in the page loaded
  // again. Was a bug: both showed the boxes from before, so a box that was just unticked came back ticked.
  const elsewhere = new Directory(s.sql, { admins: ["tester"] });
  await Effect.runPromise(elsewhere.config.set(root, "agent_models_off", ["gemini-4-neon", "gemini-3.8-flash"]));
  await Effect.runPromise(elsewhere.config.set(root, "document_llm_models", ["gemini-4-argon"]));
  const live = async (view: string, key: string) =>
    ((await (await s.fetch(`/api/news/rows?view=${view}&keys=${key}`)).json()) as { rows: Record<string, { html: string }> }).rows[key]
      .html;
  const now = [
    "gemini-3.8-flash:off",
    "gemini-4-argon",
    "gemini-4-hydrogen:off",
    "gemini-4-neon:off",
    "gemini-4-carbon:off",
    "gemini-flash-lite:off",
  ];
  expect(boxes(await live("agents-llm-models", "setting:document_llm_models"))).toEqual(now);
  const google = await live("agents", "apikey:google");
  expect(boxes(google)).toEqual([
    "gemini-3.8-flash:off",
    "gemini-4-argon",
    "gemini-4-hydrogen",
    "gemini-4-neon:off",
    "gemini-4-carbon",
    "gemini-flash-lite",
  ]);
  expect(google).toContain(`<span class="label">Agent models</span>`);
  // (The row holds its provider's models that are off: a save from a row with no box keeps them off.)
  expect(google).toContain(`data-listed="gemini-3.8-flash gemini-4-neon"`);
  await Effect.runPromise(elsewhere.config.set(root, "document_llm_models", []));
  expect(await models()).toEqual(now.map((m) => m.replace(":off", "") + ":off"));
});
