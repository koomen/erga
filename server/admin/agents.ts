// /admin/agents, the Agents and models page (client/admin/agents.ts): everything that governs the models this
// server runs. The users' agents: whose keys they use (the agent_keys setting); when the server provides them, one row
// for each provider: its key (set, replace, remove: the page shows only its last 4 characters) and, once the server
// has one, the provider's models it runs for the agents (the agent_models_off setting holds the ones not ticked); and
// the daily token limit for each user. Then the Document LLM API, which runs on the same keys with models of its own:
// its switch and, while it is on, whether viewers who aren't signed in may call it, its daily spend limit, the most
// tokens for an answer, and the models a document's author may choose (a line of boxes for each provider with a key;
// the document_llm_models setting holds the ones ticked); and its use this month (./page-llm.ts). The setting rows
// are ./settings.ts's, saved by client/admin/settings.ts. Last, Voice Mode: the pause before a voice turn is sent.

import * as Effect from "effect/Effect";
import type { CredentialEntry } from "../directory/index.ts";
import { link } from "../pages/index.ts";
import { esc } from "../../shared/html.ts";
import { type LiveRow, type LiveRows, type Platform, type Session, whoOf } from "../platform.ts";
import { byLine } from "../../shared/attribution.ts";
import { adminPage } from "./layout.ts";
import { setAt } from "./parts.ts";
import { pageLlmSection, pageLlmUsage } from "./page-llm.ts";
import { PAGE_SETTINGS, settingLiveRows, settingsSection } from "./settings.ts";
import { MODELS, type ModelChoice } from "../../shared/models.ts";

/** Whether the server has the provider's key (stored, or the deploy's). */
const keyed = (c: CredentialEntry) => (c.set && !c.unreadable) || (!c.set && !!c.fallback);

/** The providers' models, by provider. */
const modelsOf = (name: string) => (Object.keys(MODELS) as ModelChoice[]).filter((m) => MODELS[m].provider == name);

/**
 * A provider's row: its name and the key's state. A key that is set shows as its last 4 characters ("•••• abcd": the
 * page never has the key), with Replace, which opens the box to paste another, and Remove. With no key, the box to
 * paste one shows at once. A pasted key saves by itself (client/admin/agents.ts). Once the server has a key
 * (stored, or the deploy's), its models, each ticked if the agents have it. data-listed: the provider's models in the
 * setting (the ones off), for a row with no box (no key): a save keeps them off (client/admin/agents.ts).
 */
export function credentialRow(c: CredentialEntry, session: Session, place: number, off: readonly string[]): string {
  const id = `key-${c.name}`;
  const has = keyed(c);
  const state = c.unreadable
    ? `<span class="bad">Saved, but this server can't open it. Paste it again.</span>`
    : c.set
      ? `${c.updated != null ? `Set ${esc(setAt(c.updated))}${c.updatedBy ? ` by ${esc(byLine(c.updatedBy, c.updatedVia))}` : ""}` : "Set"}`
      : c.fallback
        ? `<span class="on">Using the deploy's</span> <code>${esc(c.env)}</code>`
        : "No key";
  const mine = modelsOf(c.name);
  const models = has
    ? `<div class="models" role="group" aria-label="${esc(c.service)} models for the agents"><span class="label">Agent models</span>${mine
        .map((m) => `<label><input type="checkbox" value="${esc(m)}"${off.includes(m) ? "" : " checked"}> ${esc(MODELS[m].label)}</label>`)
        .join("")}</div>`
    : "";
  // A key that the server can open: its last 4 characters, and the box closed until Replace.
  const shown = c.set && !c.unreadable;
  const now = shown
    ? `<span class="secret-now"><code class="masked" aria-label="The key ends in ${esc(c.last4 ?? "")}">•••• ${esc(c.last4 ?? "")}</code><button type="button" class="pill replace" aria-controls="${id}">Replace</button><button type="button" class="pill clear">Remove</button></span>`
    : c.set
      ? `<button type="button" class="pill clear">Remove</button>`
      : "";
  return `  <li class="provider" data-live="apikey:${esc(c.name)}" data-sort="${place}" data-name="${esc(c.name)}" data-label="${esc(c.label)}" data-env="${esc(c.env)}"${c.fallback ? ` data-fallback="1"` : ""} data-listed="${esc(mine.filter((m) => off.includes(m)).join(" "))}">
    <div class="about"><label class="key" for="${id}">${esc(c.service)}</label><p class="state">${state}</p></div>
    <form class="value" method="post" action="${esc(link("/admin/credentials", session))}">
      ${now}
      <input class="input secret" type="password" name="value" id="${id}" aria-label="${esc(c.label)}" placeholder="${c.set ? "Paste the new key" : "Paste the key"}" autocomplete="off" data-1p-ignore data-lpignore="true" data-bwignore autocapitalize="off" spellcheck="false"${c.canStore ? "" : ` disabled title="This server has no SECRETS_KEY, so it can't store a key."`}${shown ? " hidden" : ""}>
    </form>
    ${models}
    <p class="hint" role="status"></p>
  </li>`;
}

/** The Document LLM API's models' row, as live pages know it: its setting. */
const LLM_MODELS = "setting:document_llm_models";

/**
 * The Document LLM API's models, a list of its own: for each provider with a key, a line with a box for each of its
 * models, ticked if a document's author may choose it (none at first). The agents' boxes above change nothing here.
 * data-listed: the setting, for a ticked model with no box (its provider has no key now): a save keeps it
 * (client/admin/agents.ts).
 */
function llmModelsRow(credentials: CredentialEntry[], on: readonly string[]): string {
  const lines = credentials.filter(keyed).map(
    (c) =>
      `<div class="models" role="group" aria-label="${esc(c.service)} models for the Document LLM API"><span class="label">${esc(c.service)}</span>${modelsOf(
        c.name
      )
        .map((m) => `<label><input type="checkbox" value="${esc(m)}"${on.includes(m) ? " checked" : ""}> ${esc(MODELS[m].label)}</label>`)
        .join("")}</div>`
  );
  return `  <li class="setting llm-models" data-live="${LLM_MODELS}" data-sort="0" data-listed="${esc(on.join(" "))}">
    <div class="about"><span class="key" title="document_llm_models">Models</span><p class="desc">The models that a document's author can choose.</p></div>
    ${lines.join("\n    ") || `<p class="state">No model yet: set a provider's key above.</p>`}
    <p class="hint" role="status"></p>
  </li>`;
}

/** /admin/agents. The page never has a key. */
export async function agentsPage(platform: Platform, session: Session) {
  const who = whoOf(session);
  const { config } = platform.directory;
  const credentials = await Effect.runPromise(platform.directory.credentials.list(who));
  const [embeddedMode, embeddedAgent, agentService, limit, llmApi, llmApiOn, use, mode, off, llmOn, voice] = await Promise.all([
    config.get("embedded_agent"),
    settingsSection(platform, session, PAGE_SETTINGS.embeddedAgent, "agents-embedded"),
    config
      .get("embedded_agent")
      .then((m) =>
        settingsSection(platform, session, PAGE_SETTINGS.agentService, "agents-service", { more: "service-only", hidden: m != "service" })
      ),
    config
      .get("agent_keys")
      .then((keys) => settingsSection(platform, session, PAGE_SETTINGS.agents, "agents", { more: "server-only", hidden: keys == "own" })),
    settingsSection(platform, session, PAGE_SETTINGS.llmApi, "agents-llm"),
    settingsSection(platform, session, PAGE_SETTINGS.llmApiOn, "agents-llm-on"),
    pageLlmUsage(platform.directory),
    config.get("agent_keys"),
    config.get("agent_models_off"),
    config.get("document_llm_models"),
    settingsSection(platform, session, PAGE_SETTINGS.voice, "agents-voice"),
  ]);
  const own = mode == "own";
  return adminPage({
    session,
    title: "Agents and models",
    here: "agents",
    body: `
  <section class="embedded-agent" aria-labelledby="embedded-agent-head" data-mode="${esc(embeddedMode)}">
    <h3 class="sub-head" id="embedded-agent-head">Sidebar agent</h3>
    <p class="lede">The agent in the sidebar: Erga's own, or your organization's agent service.</p>
    ${embeddedAgent}
    ${agentService}
    <p class="service-test" data-trusted="${platform.oauth?.trustedRedirects.length ? 1 : 0}"${embeddedMode == "service" ? "" : " hidden"}><button type="button" class="pill" id="service-test">Test the connection</button> <span class="hint" role="status"></span></p>
  </section>
  <section aria-labelledby="page-head" class="credentials">
    <ol class="rows settings">
      <li class="setting">
        <div class="about"><label class="key" for="agent-keys" title="agent_keys">Whose keys the agents use</label><p class="desc">A user's own key always wins for its provider.</p></div>
        <div class="value"><select id="agent-keys" class="keys-mode">
          <option value="server"${own ? "" : " selected"}>Server will provide keys</option>
          <option value="own"${own ? " selected" : ""}>Users provide their own keys</option>
        </select></div>
        <p class="hint" id="keys-mode-hint" role="status"></p>
      </li>
    </ol>
    <p class="empty own-note"${own ? "" : " hidden"}>Each user adds their own keys in their Settings.</p>
    <ol class="rows providers" data-live-kind="apikey" data-live-view="agents" data-live-order="asc" data-live-at="${Date.now()}"${own ? " hidden" : ""}>
${credentials.map((c, place) => credentialRow(c, session, place, off)).join("\n")}
    </ol>
    ${limit}
  </section>
  <section class="llm-api" aria-labelledby="llm-api-head">
    <h3 class="sub-head" id="llm-api-head">Document LLM API</h3>
    <p class="lede">An LLM API that users can expose to their documents.</p>
    ${llmApi}
    <div class="llm-api-on">
    <p class="empty llm-own-note"${own ? "" : " hidden"}>The API runs on the server's keys: no call runs while users provide their own keys.</p>
    ${llmApiOn}
    <ol class="rows llm-models-list" data-live-kind="setting" data-live-view="agents-llm-models" data-live-order="asc" data-live-at="${Date.now()}">
${llmModelsRow(credentials, llmOn)}
    </ol>
    </div>
  </section>
  <section class="voice-mode" aria-labelledby="voice-mode-head">
    <h3 class="sub-head" id="voice-mode-head">Voice Mode</h3>
    <p class="lede">With a Google Gemini key, Voice Mode transcribes with Gemini Transcribe Live 1 and sends a turn by itself after a pause, when Gemini Decision 2 (else Gemini Flash-Lite) agrees the person is done. Without one, it uses the browser's speech recognition, and “send prompt” sends.</p>
    ${voice}
  </section>${pageLlmSection(use, session)}`,
  });
}

/** The rows of /admin/agents that `keys` name ("apikey:<name>", "setting:<key>"), as they are now, for an open page (server/news/). */
export const agentsRows: LiveRows = Effect.fnUntraced(function* (platform: Platform, session: Session, keys: string[]) {
  const out: Record<string, LiveRow> = Object.fromEntries(keys.map((k) => [k, null]));
  Object.assign(out, yield* settingLiveRows(platform, session, keys, PAGE_SETTINGS.agents));
  const off = yield* Effect.promise(() => platform.directory.config.get("agent_models_off"));
  (yield* platform.directory.credentials.list(whoOf(session))).forEach((c, place) => {
    if (`apikey:${c.name}` in out) out[`apikey:${c.name}`] = { html: credentialRow(c, session, place, off), sort: place };
  });
  return out;
});

/** The rows of one of the page's other lists of settings (the Document LLM API's), each in a view of its own: every list shows setting rows. */
const llmRows =
  (of: readonly string[]): LiveRows =>
  (platform, session, keys) =>
    Effect.map(settingLiveRows(platform, session, keys, of), (rows) => ({ ...Object.fromEntries(keys.map((k) => [k, null])), ...rows }));
export const agentsEmbeddedRows: LiveRows = llmRows(PAGE_SETTINGS.embeddedAgent);
export const agentsServiceRows: LiveRows = llmRows(PAGE_SETTINGS.agentService);
export const agentsLlmRows: LiveRows = llmRows(PAGE_SETTINGS.llmApi);
export const agentsLlmOnRows: LiveRows = llmRows(PAGE_SETTINGS.llmApiOn);
export const agentsVoiceRows: LiveRows = llmRows(PAGE_SETTINGS.voice);
/**
 * The models' row, in a list and a view of its own, as the server's keys and the setting are now: the page's own
 * script saves it and keeps it live (client/admin/agents.ts), since a key's change changes it too.
 */
export const agentsLlmModelsRows: LiveRows = Effect.fnUntraced(function* (platform: Platform, session: Session, keys: string[]) {
  const out: Record<string, LiveRow> = Object.fromEntries(keys.map((k) => [k, null]));
  if (!keys.includes(LLM_MODELS)) return out;
  const [credentials, on] = yield* Effect.all(
    [platform.directory.credentials.list(whoOf(session)), Effect.promise(() => platform.directory.config.get("document_llm_models"))],
    { concurrency: "unbounded" }
  );
  return { ...out, [LLM_MODELS]: { html: llmModelsRow(credentials, on), sort: 0 } };
});
