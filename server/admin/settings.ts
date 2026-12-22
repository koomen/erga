// The admin pages' setting rows: each setting with the control it's set with (client/admin/settings.ts saves it
// as it changes: there is no Save button, and the save mark left of the buttons' bar says how far it is). Each setting
// is on the page of what it governs (PAGE_SETTINGS): sign-in, documents, agents and models, feedback; public sharing is
// the Access page's own switch. A page lists its settings with settingsSection, follows them with settingLiveRows, and
// shows the secrets that only the deploy sets for it with deploySection.

import * as Effect from "effect/Effect";
import type { ConfigEntry, DeploySecretEntry, Settings } from "../directory/index.ts";
import { esc } from "../../shared/html.ts";
import { type LiveRow, type Platform, type Session, whoOf } from "../platform.ts";
import { byLine } from "../../shared/attribution.ts";
import { setAt, shown } from "./parts.ts";

/**
 * Where each setting is set: the page of what it governs, and the list on it. Every setting is in one list, or has a
 * control of its own on its page (OWN): tests/unit/server/settings.test.ts holds this, so a new setting gets a place.
 */
export const PAGE_SETTINGS = {
  /** Sign-in: how long a sign-in lasts (after the row of how a new account gets its username: ./auth.ts, usernamesRow). */
  auth: ["sign_in_days"],
  /** Documents: new documents, and the files' limits. */
  documents: ["delete_docs_after_hours", "max_file_mb", "max_project_gb"],
  /** Agents and models: the sidebar agent mode, external service settings, built-in limits, and Document LLM API. */
  embeddedAgent: ["embedded_agent"],
  agentService: ["agent_service_url", "agent_service_connector", "agent_service_name", "agent_service_handle", "agent_service_logo"],
  agents: ["agent_daily_tokens"],
  llmApi: ["document_llm_api"],
  llmApiOn: ["document_llm_guests", "document_llm_daily_usd", "document_llm_max_tokens"],
  feedback: ["feedback", "feedback_context"],
} as const;
/**
 * Settings with a control of their own: the Access page's switches, the Sign-in page's radio, the Agents and models
 * page's choice and models' boxes, and the Documents page's standard templates.
 */
export const OWN = [
  "sign_in",
  "public_sharing",
  "signed_out_links",
  "organization_name",
  "usernames",
  "agent_keys",
  "agent_models_off",
  "document_llm_models",
  "templates_off",
] as const;

/** A choice's name on the page, where the value isn't one. */
const CHOICE_NAMES: Record<string, string> = { builtin: "Built-in", quartermaster: "Quartermaster" };

/**
 * The control a setting's value is set with: a boolean is a switch; a number that can also be null gets a choice in
 * front of it ("After [n] hours" or "Never", else "At most [n]" or "No limit"); other numbers get a numeric input.
 */
function valueInput(e: ConfigEntry, never: boolean): string {
  const locked = e.locked;
  const attrs = `name="value" id="set-${esc(e.key)}" aria-label="${esc(e.label ?? e.key)}"${locked ? " disabled" : ""}`;
  const unit = unitOf(e.key);
  if (typeof e.default == "boolean") {
    const on = e.value === true;
    return `<label class="switch"><input type="checkbox" role="switch" ${attrs} data-kind="switch"${on ? " checked" : ""}><span class="track" aria-hidden="true"></span><span class="state" aria-hidden="true">${on ? "On" : "Off"}</span></label>`;
  }
  if (e.choices?.length) {
    return `<select class="mode" ${attrs} data-kind="choice">${e.choices
      .map((c) => `<option value="${esc(c)}"${c == e.value ? " selected" : ""}>${esc(CHOICE_NAMES[c] ?? c)}</option>`)
      .join("")}</select>`;
  }
  if (typeof e.default == "string") {
    return `<input class="input" type="text" ${attrs} data-kind="text"${e.placeholder ? ` placeholder="${esc(e.placeholder)}"` : ""} autocomplete="off" data-1p-ignore data-lpignore="true" data-bwignore spellcheck="false" value="${esc(String(e.value ?? ""))}">`;
  }
  if (never) {
    const off = e.value === null;
    // A time (hours) is "After" or "Never"; another amount (a limit) is "At most" or "No limit". (Never by default: a day, when it is first set.)
    const [some, none] = unit == "hours" ? ["After", "Never"] : ["At most", "No limit"];
    return `<select class="mode" name="mode" aria-label="${esc(e.label ?? e.key)}: ${some.toLowerCase()}, or ${none.toLowerCase()}"${locked ? " disabled" : ""}><option value="after"${off ? "" : " selected"}>${some}</option><option value="never"${off ? " selected" : ""}>${none}</option></select>
      <span class="amount"${off ? " hidden" : ""}><input class="input" type="number" step="1" min="1" ${attrs} data-kind="number-or-never" autocomplete="off" data-1p-ignore data-lpignore="true" data-bwignore value="${esc(String(off ? (e.default ?? 24) : e.value))}"${off ? "" : " required"}>${unit ? `<span class="unit">${unit}</span>` : ""}</span>`;
  }
  return `<span class="amount"><input class="input" type="number" step="${unit == "US$" ? "0.01" : unit == "seconds" ? "0.1" : "1"}" min="0" ${attrs} data-kind="number" autocomplete="off" data-1p-ignore data-lpignore="true" data-bwignore value="${esc(String(e.value))}" required>${unit ? `<span class="unit">${unit}</span>` : ""}</span>`;
}

/** The unit of a number setting, from the end of its key: "_hours", "_days", "_mb", "_gb", "_tokens", "_seconds". */
const unitOf = (key: string) =>
  ({ hours: "hours", days: "days", mb: "MB", gb: "GB", usd: "US$", tokens: "tokens", seconds: "seconds" })[
    key.slice(key.lastIndexOf("_") + 1)
  ] ?? "";

/** How a setting is set: "switch" saves as soon as it changes; "typed" saves when typing pauses or focus leaves. */
const controlOf = (e: ConfigEntry): "switch" | "typed" => (typeof e.default == "boolean" || e.choices?.length ? "switch" : "typed");

/** "Locked", on a setting that the deploy fixes; else nothing. */
export const lockedBadge = (e: ConfigEntry) =>
  e.locked
    ? `<span class="meta"><span class="badge" title="Fixed by the deploy · default ${esc(shown(e.default))}">Locked</span></span>`
    : "";

/** Under a setting that was set: when, and by whom (its default on hover); `reset`: more in that line. */
export const setLine = (e: ConfigEntry, reset = "") =>
  e.source == "set"
    ? `<p class="set"><span title="default ${esc(shown(e.default))}">${e.updated != null ? `Set ${esc(setAt(e.updated))}${e.updatedBy ? ` by ${esc(byLine(e.updatedBy, e.updatedVia))}` : ""}` : "Set"}</span>${reset}</p>`
    : "";

export function settingRow(e: ConfigEntry, never: boolean, place: number): string {
  const control = controlOf(e);
  // Reset where the control can't simply pick the default (a switch can): in the line that says who set it.
  const reset =
    e.source == "set" && !e.locked && control != "switch"
      ? ` · <button type="button" class="reset" title="Back to ${esc(shown(e.default))}">Reset</button>`
      : "";
  return `  <li class="setting" data-key="${esc(e.key)}" data-control="${control}" data-live="setting:${esc(e.key)}" data-sort="${place}">
    <div class="about">
      <div class="head"><label class="key" for="set-${esc(e.key)}" title="${esc(e.key)}">${esc(e.label ?? e.key)}</label>${lockedBadge(e)}</div>
      ${e.description ? `<p class="desc">${esc(e.description)}</p>` : ""}
      ${setLine(e, reset)}
    </div>
    <form class="value">
      <input type="hidden" name="key" value="${esc(e.key)}">
      ${valueInput(e, never)}
    </form>
    <p class="hint" role="status"></p>
  </li>`;
}

/** A secret only the deploy sets: whether this server has it, and what it is for. */
function deploySecretRow(d: DeploySecretEntry): string {
  const state = d.set
    ? `<span class="badge ok">Set</span>`
    : `<span class="badge"${d.standIn ? ` title="The session secret stands in"` : ""}>Not set</span>`;
  return `  <li class="deploy-secret" data-env="${esc(d.env)}"><div class="about"><code class="key">${esc(d.env)}</code><p class="desc">${esc(d.description)}</p></div>${state}</li>`;
}

/**
 * "Set by the deploy", on a page: the secrets of `envs` that only the deploy sets, each with whether this server has
 * it. The page never has a value.
 */
export const deploySection = (deployed: DeploySecretEntry[], envs: readonly string[]) => `
  <section class="deploy-secrets" aria-label="Set by the deploy">
    <h3 class="sub-head">Set by the deploy</h3>
    <ol class="rows">
${deployed
  .filter((d) => envs.includes(d.env))
  .map(deploySecretRow)
  .join("\n")}
    </ol>
  </section>`;

/** Whether a setting takes null (never, or no limit) as well as its kind of value. */
function takesNever(platform: Platform, key: string): boolean {
  try {
    return (platform.directory.config.settings as Settings)[key]?.parse(null) === null;
  } catch {
    return false;
  }
}

/** The rows of the settings `keys` name, in that order, each in the control its kind needs. */
export const settingRows = (platform: Platform, session: Session, keys: readonly string[]) =>
  Effect.map(platform.directory.config.list(whoOf(session)), (all) =>
    keys.flatMap((key, i) => {
      const e = all.find((x) => x.key == key);
      return e ? [{ key: `setting:${e.key}`, html: settingRow(e, takesNever(platform, e.key), i), place: i }] : [];
    })
  );

/**
 * A list of setting rows on a page, which follows the server: `view` names the page's rows (server/news/routes.ts), and
 * client/admin/settings.ts saves each row as it changes (data-settings).
 */
const settingsList = (rows: { html: string }[], view: string, o: { more?: string; hidden?: boolean; first?: string } = {}) =>
  `<ol class="rows settings${o.more ? ` ${o.more}` : ""}" data-settings data-live-kind="setting" data-live-view="${view}" data-live-order="asc" data-live-at="${Date.now()}"${o.hidden ? " hidden" : ""}>
${[...(o.first ? [o.first] : []), ...rows.map((r) => r.html)].join("\n")}
    </ol>`;

/** A page's list of the settings `keys`, as settingsList makes it. `first`: a row of the page's own, before them. */
export async function settingsSection(
  platform: Platform,
  session: Session,
  keys: readonly string[],
  view: string,
  o: { more?: string; hidden?: boolean; first?: string } = {}
): Promise<string> {
  return settingsList(await Effect.runPromise(settingRows(platform, session, keys)), view, o);
}

/** The rows of `keys` ("setting:<key>") among the settings `of` a page, as they are now, for an open page (server/news/). */
export const settingLiveRows = Effect.fnUntraced(function* (platform: Platform, session: Session, keys: string[], of: readonly string[]) {
  const out: Record<string, LiveRow> = {};
  if (!keys.some((k) => of.includes(k.slice("setting:".length)))) return out;
  for (const r of yield* settingRows(platform, session, of)) if (keys.includes(r.key)) out[r.key] = { html: r.html, sort: r.place };
  return out;
});
