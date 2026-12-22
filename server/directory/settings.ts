// The server's settings: key/value pairs in the server_config table,
// each a JSON value, with who set it and when. Only the keys
// declared in SETTINGS exist: each has a description, a default (what it is
// until an admin sets it) and a parser that checks a value and says what's
// wrong with a bad one, for a person or an agent to act on.
//
// Reading a setting is for anyone (the server reads them to do its work);
// listing them and changing them is for admins.
//
// A key can also be fixed by the deploy (the instance's SERVER_CONFIG, in its entry's vars in .erga/config.json;
// locally, ERGA_SERVER_CONFIG): then its deployed value wins over the table,
// and nobody can change it here (admin page, API or agent): it's `locked`,
// and shows its deployed value. A key the deploy leaves out is the admins'
// to set. To add a setting, add it to SETTINGS; nothing in the database
// changes.

import { HANDLE } from "../../shared/comment-tags.ts";
import { reservedAs } from "../../shared/reserved-names.ts";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { Sql, Statement } from "./model.ts";
import type { SignInProvider } from "./identities.ts";
import { SETTINGS_VERSION } from "./users.ts";
import { NotAllowed, type Actor, type Users } from "./index.ts";
import { isModelChoice, MODELS, MODELS_OFF_AT_FIRST } from "../../shared/models.ts";
import {
  AGENT_SERVICE_KINDS,
  EMBEDDED_AGENT_MODES,
  validAgentServiceConnect,
  validAgentServiceLogo,
  validAgentServiceName,
  validAgentServiceUrl,
  type AgentServiceKind,
  type EmbeddedAgentMode,
} from "../../shared/agent-service.ts";
import { SIGN_IN_DAYS, SIGN_IN_DAYS_MAX } from "../../gate/core.ts";

/** A write another write came in on the middle of: it tries again. */
class Interleaved extends Data.TaggedError("Interleaved") {}

/** A value a setting won't take; the message says why. */
export class ConfigError extends Schema.TaggedError<ConfigError>()("ConfigError", { message: Schema.String }) {
  readonly status = 400;
}

export interface Setting<T = unknown> {
  /** Its name on the admin page: words for a person, never the key. */
  label?: string;
  /** What it is for, in one short line, for the admin (or agent) changing it. None where the label says it. */
  description?: string;
  /** For an agent only: the values it takes, and what a special one does. A person sees these in the page's control. */
  values?: string;
  /** Its value until it's set. */
  default: T;
  /** A value as given (parsed JSON), checked: throws a ConfigError saying what's wrong. */
  parse(value: unknown): T;
  /** The values the admin page offers. The parser may take others too. */
  choices?: string[];
  /** Example value shown in a text field on the admin page. */
  placeholder?: string;
  /** A true-or-false setting this one counts under: set only while that is true, and back to its default in the write of each change of it. */
  under?: string;
}

/** A list of model names (or one text of them), each one of `all`, each one time. */
function modelList(v: unknown): string[] {
  const list = typeof v == "string" ? v.split(/[\s,]+/).filter(Boolean) : v;
  if (!Array.isArray(list) || list.some((m) => typeof m != "string")) throw new ConfigError({ message: "must be a list of model names" });
  const bad = (list as string[]).find((m) => !isModelChoice(m));
  if (bad) throw new ConfigError({ message: `has "${bad}", which isn't one of the models: ${Object.keys(MODELS).join(", ")}` });
  return [...new Set(list as string[])];
}

/** A whole number from `min` to `max`. */
export const integer =
  (min: number, max: number) =>
  (v: unknown): number => {
    if (typeof v != "number" || !Number.isInteger(v) || v < min || v > max)
      throw new ConfigError({ message: `must be a whole number from ${min} to ${max}` });
    return v;
  };
export const boolean = (v: unknown): boolean => {
  if (typeof v != "boolean") throw new ConfigError({ message: "must be true or false" });
  return v;
};

const setting = <T>(s: Setting<T>) => s;

/** How a new account gets its username (the setting usernames; server/identity/usernames.ts says when each applies). */
export const USERNAME_RULES = ["github", "email", "choose"] as const;
export type UsernameRule = (typeof USERNAME_RULES)[number];

/** Who can sign in as a user (the setting sign_in): one rule, and only it lets a user in. Admins always can. */
export const SIGN_IN_RULES = ["anyone", "group", "people"] as const;
export type SignInRule = (typeof SIGN_IN_RULES)[number];

/** Every setting the server has. */
export const SETTINGS = {
  delete_docs_after_hours: setting<number | null>({
    label: "Delete unedited new documents",
    values: "Hours, or null: never.",
    default: 24,
    // null, or "never" (as an agent or a deploy might say it), is never.
    parse: (v) => {
      if (v === null || (typeof v == "string" && v.trim().toLowerCase() == "never")) return null;
      if (typeof v != "number" || !Number.isInteger(v) || v < 1 || v > 24 * 365)
        throw new ConfigError({ message: `must be a whole number from 1 to ${24 * 365} (hours), or null for never` });
      return v;
    },
  }),
  templates_off: setting<string[]>({
    label: "Built-in templates off the standard list",
    description: "The built-in templates that New's dialog doesn't offer. Document (page) always stays.",
    values: 'A list of template ids (create_document names them), e.g. ["typst"]; []: all of them are offered.',
    default: [],
    parse: (v) => {
      if (!Array.isArray(v) || v.some((id) => typeof id != "string" || !/^[a-z0-9-]+$/.test(id)))
        throw new ConfigError({ message: "must be a list of template ids" });
      if (v.includes("page"))
        throw new ConfigError({ message: "can't have page: Document always stays, so New always gives a blank page" });
      return [...new Set(v as string[])];
    },
  }),
  max_file_mb: setting<number>({
    label: "Largest file",
    description: "The largest file anyone can add to a document.",
    default: 100,
    parse: integer(1, 500),
  }),
  max_project_gb: setting<number>({
    label: "Largest project",
    description: "The most space one project's files can use.",
    default: 5,
    parse: integer(1, 1000),
  }),
  sign_in: setting<SignInRule>({
    label: "Who can sign in",
    values:
      "One rule, and only it lets a user in. anyone: any account on an enabled sign-in provider. group: only the members of the one group (set_access group). people: only the people an admin listed (set_user add). Admins can always sign in. With single sign-on the organization's sign-in decides who is in, so this setting is not used.",
    default: "people",
    parse: (v) => {
      const rule = typeof v == "string" ? v.trim().toLowerCase() : v;
      if ((SIGN_IN_RULES as readonly unknown[]).includes(rule)) return rule as SignInRule;
      throw new ConfigError({ message: `must be one of: ${SIGN_IN_RULES.join(", ")}` });
    },
    choices: [...SIGN_IN_RULES],
  }),
  public_sharing: setting<boolean>({
    label: "Users can share via link",
    description: "Allow users to share with unguessable /s/ links; turning this off deletes all existing share links",
    values:
      "false: nobody can share a document by its share link. Every share link is deleted at each change of this setting (true brings none back). A share with everyone on this server is no link: it stays. A published document is always public on its domain.",
    default: false,
    parse: boolean,
  }),
  signed_out_links: setting<boolean>({
    label: "People who aren't signed in can open share links",
    description: "View only without signing in; commenting and editing always require sign-in",
    values:
      "true: a share link opens its document, to view only, for someone who is not signed in. Set only while public_sharing is true, and false again at each change of public_sharing. Not used with single sign-on, where nobody reads a document before they sign in.",
    default: false,
    parse: boolean,
    under: "public_sharing",
  }),
  organization_name: setting<string>({
    label: "Organization name",
    description: "Shown in Share dialogs (defaults to your group name)",
    values:
      'Plain text up to 60 characters: a document shared with everyone who can sign in says "Everyone in <name>". Used where single sign-on or a group decides who signs in; "": the group\'s own name, or with single sign-on "Everyone on this server". Where the listed people sign in it is "Everyone on this server"; where anyone may, there is no such share.',
    placeholder: "example.com",
    default: "",
    parse: (v) => {
      if (v === null) return "";
      if (typeof v != "string") throw new ConfigError({ message: "must be a string" });
      const name = v.replace(/\s+/g, " ").trim();
      if (name.length > 60) throw new ConfigError({ message: "must be 60 characters or fewer" });
      return name;
    },
  }),
  document_llm_api: setting<boolean>({
    label: "Enable Document LLM API",
    description: "Users can turn on the API for specific documents.",
    values:
      "false, as a new server has it: no document's script can call a model (window.ergaLLM), whatever the document's own setting says. true: also choose its models (document_llm_models).",
    default: false,
    parse: boolean,
  }),
  document_llm_guests: setting<boolean>({
    label: "Unauthenticated viewers can access Document LLM API",
    description:
      "Where the author lets all viewers use it: on a published site always; in a document opened by its link, only while users can share publicly.",
    values:
      "false: they must sign in first, everywhere. true: a published site's visitors call it also while public_sharing is off; a document opened by its link has no signed-out viewers then.",
    default: true,
    parse: boolean,
  }),
  document_llm_daily_usd: setting<number>({
    label: "Document LLM API daily spend limit",
    description: "The most all calls of the API can cost each day.",
    values: 'US dollars a day (UTC), estimated from tokens. Over it, each call gets "limit" until midnight UTC. 0: no call runs.',
    default: 5,
    parse: (v) => {
      if (typeof v != "number" || !Number.isFinite(v) || v < 0 || v > 100_000)
        throw new ConfigError({ message: "must be a number of US dollars from 0 to 100000 (0: no call runs)" });
      return Math.round(v * 100) / 100;
    },
  }),
  document_llm_max_tokens: setting<number>({
    label: "Most tokens for an answer",
    description: "The same for every model. A document's script can ask for less, never more.",
    values: "Tokens that one call of the API may answer (a model's thinking counts in them).",
    default: 4096,
    parse: integer(1, 32_000),
  }),
  document_llm_models: setting<string[]>({
    label: "Models of the Document LLM API",
    description: `The models a document's author can choose for the Document LLM API: none at first. A model runs while the server has its provider's key. The agents' models are a list of their own (agent_models_off). A list of: ${Object.keys(MODELS).join(", ")}.`,
    default: [],
    parse: modelList,
  }),
  feedback: setting<boolean>({
    label: "Send feedback",
    description: "Everyone who is signed in can send feedback about Erga, from the account menu or through their agent.",
    values: "false: nobody sees Send feedback, and the server takes no new feedback. The admins still read what was sent.",
    default: true,
    parse: boolean,
  }),
  feedback_context: setting<boolean>({
    label: "Agents add the page's context to feedback",
    description:
      "With feedback from the editor, a user's agent sends the page's address, its HTML near their caret, their last keys and the problems the editor showed. The agent tells them.",
    values: "false: a feedback has its text, its page and its sender only. Only the admins and their agents read the context.",
    default: false,
    parse: boolean,
  }),
  usernames: setting<UsernameRule>({
    label: "Usernames are assigned based on",
    description:
      "Changing this setting does not affect existing accounts. If a new user signs in and their default username is already taken, they'll be asked to choose a username.",
    values:
      "How a new account gets its username. github: the GitHub username; only while GitHub is the only sign-in provider that is on. email: the part of the email address before the @ (pete@example.com: pete); always with single sign-on, else only while Google is the only provider that is on, and sign_in is group with a Google Workspace as the group (a user outside that Workspace chooses). choose: each new user chooses; not with single sign-on, where it is always email. A rule is set only while its condition holds. A change to the sign-in or the access that would stop the rule (set_sign_in, set_access, the setting sign_in) is refused until it is sent with proceed: the rule then becomes choose. When the deploy's sign-in stops the condition, the rule stays but has no effect, and new users choose, or with single sign-on get their email prefix (settings says which rule is in effect).",
    default: "choose",
    parse: (v) => {
      const rule = typeof v == "string" ? v.trim().toLowerCase() : v;
      if ((USERNAME_RULES as readonly unknown[]).includes(rule)) return rule as UsernameRule;
      throw new ConfigError({ message: `must be one of: ${USERNAME_RULES.join(", ")}` });
    },
    choices: [...USERNAME_RULES],
  }),
  sign_in_days: setting<number>({
    label: "A sign-in lasts",
    description:
      "How long a person stays signed in, and the longest that an agent's token lasts. A change applies to new sign-ins and new tokens. Behind Cloudflare Access and AWS's load balancer the deploy sets it, and it is locked here: the front's own session may ask a browser sooner.",
    values: `Days, from 1 to ${SIGN_IN_DAYS_MAX}. A person who is signed in keeps the end they have. Agent grants are capped at this length too (at most 30 days).`,
    default: SIGN_IN_DAYS,
    parse: integer(1, SIGN_IN_DAYS_MAX),
  }),
  agent_keys: setting<"server" | "own">({
    label: "Whose keys the agents use",
    description:
      '"server": the keys on the Agents and models page, for everyone (a user\'s own key wins). "own": each user adds their own keys in Settings, and the agents never use a server key.',
    default: "server",
    parse: (v) => {
      const s = typeof v == "string" ? v.trim().toLowerCase() : v;
      if (s === "server" || s === "own") return s;
      throw new ConfigError({ message: 'must be "server" or "own"' });
    },
    choices: ["server", "own"],
  }),
  agent_daily_tokens: setting<number | null>({
    label: "Daily token limit for each user",
    description: "The most tokens one user's agent can use each day on the server's keys, or no limit.",
    values:
      'Input and output tokens a day (UTC), or null (or "off"): no limit. Over it, their agent stops until midnight UTC, and says why. A user\'s own key has no limit.',
    default: 30_000_000,
    // null, or "off" or "no limit" (as an agent or a deploy might say it), is no limit.
    parse: (v) => {
      if (v === null || (typeof v == "string" && ["off", "no limit", "none"].includes(v.trim().toLowerCase()))) return null;
      if (typeof v != "number" || !Number.isInteger(v) || v < 1 || v > 100_000_000_000)
        throw new ConfigError({ message: "must be a whole number from 1 to 100000000000 (tokens), or null for no limit" });
      return v;
    },
  }),
  agent_models_off: setting<string[]>({
    label: "Models a server key doesn't run",
    description: `The models that a server key doesn't run; a user's own key still runs them. A list of: ${Object.keys(MODELS).join(", ")}.`,
    default: MODELS_OFF_AT_FIRST,
    parse: modelList,
  }),
  embedded_agent: setting<EmbeddedAgentMode>({
    label: "Who answers",
    description: "Erga's own agent, or an agent service that your organization runs.",
    values:
      '"builtin": Erga\'s built-in agent (default). "service": an external agent service configured by agent_service_kind and agent_service_url.',
    default: "builtin",
    parse: (v) => {
      const s = typeof v == "string" ? v.trim().toLowerCase() : v;
      if ((EMBEDDED_AGENT_MODES as readonly unknown[]).includes(s)) return s as EmbeddedAgentMode;
      throw new ConfigError({ message: `must be one of: ${EMBEDDED_AGENT_MODES.join(", ")}` });
    },
    choices: [...EMBEDDED_AGENT_MODES],
  }),
  agent_service_kind: setting<AgentServiceKind>({
    label: "Kind of service",
    description: "The product that runs the service.",
    values: `One of: ${AGENT_SERVICE_KINDS.join(", ")}.`,
    default: "quartermaster",
    parse: (v) => {
      const s = typeof v == "string" ? v.trim().toLowerCase() : v;
      if ((AGENT_SERVICE_KINDS as readonly unknown[]).includes(s)) return s as AgentServiceKind;
      throw new ConfigError({ message: `must be one of: ${AGENT_SERVICE_KINDS.join(", ")}` });
    },
    choices: [...AGENT_SERVICE_KINDS],
  }),
  agent_service_url: setting<string>({
    label: "Address",
    description: "Where the service lives. It must be on the same site as this Erga and must allow this Erga to call it.",
    values: 'An https:// origin with no path (or http://localhost / http://127.0.0.1 for local testing), or "" for none.',
    placeholder: "https://agents.example.com",
    default: "",
    parse: (v) => {
      if (v === null) return "";
      if (typeof v != "string") throw new ConfigError({ message: "must be a string" });
      const r = validAgentServiceUrl(v);
      if ("problem" in r) throw new ConfigError({ message: r.problem });
      return r.value;
    },
  }),
  agent_service_connect: setting<string>({
    label: "Connect address",
    description:
      "The service's page that signs a person in and gives the service its access to their documents here. The sidebar's Connect button opens it; with none, it opens the service's sign-in page.",
    values: 'An https:// address of a page at the service\'s own address, or "" for none.',
    placeholder: "https://agents.example.com/connect",
    default: "",
    parse: (v) => {
      if (v === null) return "";
      if (typeof v != "string") throw new ConfigError({ message: "must be a string" });
      const r = validAgentServiceConnect(v);
      if ("problem" in r) throw new ConfigError({ message: r.problem });
      return r.value;
    },
  }),
  agent_service_name: setting<string>({
    label: "Name",
    description: "What people see in the sidebar.",
    values: 'Plain text up to 60 characters, or "": "Agent service".',
    placeholder: "Quartermaster",
    default: "",
    parse: (v) => {
      if (v === null) return "";
      if (typeof v != "string") throw new ConfigError({ message: "must be a string" });
      const r = validAgentServiceName(v);
      if ("problem" in r) throw new ConfigError({ message: r.problem });
      return r.value;
    },
  }),
  agent_service_handle: setting<string>({
    label: "Comment handle",
    description: "One optional handle for this agent in comments and page text. Clear it to restore the default.",
    values: "An @ followed by a letter and up to 38 more letters, digits or dashes.",
    placeholder: "@qm",
    default: "",
    parse: (v) => {
      const handle = typeof v === "string" ? v.trim().toLowerCase() : null;
      if (handle === "") return "";
      if (!handle || !HANDLE.test(handle) || reservedAs(handle.slice(1)))
        throw new ConfigError({ message: "Choose one available handle, such as @qm." });
      return handle;
    },
  }),
  agent_service_logo: setting<string>({
    label: "Logo",
    description: "The picture on the sidebar's round button.",
    values: 'An https:// image URL, a data:image/... URL (PNG, JPEG, WebP or SVG), or "": Erga\'s mark.',
    placeholder: "https://agents.example.com/logo.svg",
    default: "",
    parse: (v) => {
      if (v === null) return "";
      if (typeof v != "string") throw new ConfigError({ message: "must be a string" });
      const r = validAgentServiceLogo(v);
      if ("problem" in r) throw new ConfigError({ message: r.problem });
      return r.value;
    },
  }),
};

/**
 * Local development's defaults (worker/d1.ts, and the tests' server): users share with anyone with the link, and
 * the Document LLM API is on, with every model. A server starts with all of these off, and no model.
 */
export const LOCAL_DEFAULTS = {
  public_sharing: true,
  document_llm_api: true,
  document_llm_models: Object.keys(MODELS),
};

export type Settings = Record<string, Setting>;
type ValueOf<S extends Setting> = S extends Setting<infer T> ? T : never;

/** A setting as an admin sees it. */
export interface ConfigEntry {
  key: string;
  description?: string;
  /** For an agent only (Setting.values). */
  values?: string;
  /** What it is now: the locked value, else the one set, else the default. */
  value: unknown;
  default: unknown;
  /** Where `value` comes from. */
  source: "default" | "set" | "locked";
  /** Fixed by the deploy: nobody can set or reset it here (show it read-only). */
  locked: boolean;
  /** Its name on the admin page, where it isn't the key (Setting.label). */
  label?: string;
  /** The values the admin page offers (Setting.choices). */
  choices?: string[];
  /** Example value shown in a text field on the admin page (Setting.placeholder). */
  placeholder?: string;
  /** The value the deploy fixes it to (only when it's locked; then it's `value` too). */
  deployed?: unknown;
  /** When it was last set, and by whom (null if it never was, or it's locked). */
  updated: number | null;
  updatedBy: string | null;
  /** How `updatedBy` set it, when not in person: "their admin agent", "a shared agent (label)". */
  updatedVia?: string | null;
}

/**
 * The values a deploy fixes, checked against `settings`: each key must be
 * one there is, and each value one it takes. Throws a ConfigError saying
 * what's wrong. `bun erga deploy` and `bun start` run it on what the deploy fixes, so a
 * bad one fails the deploy or `bun start`, not the server.
 */
export function deployedSettings(values: Record<string, unknown>, settings: Settings = SETTINGS): Record<string, unknown> {
  if (!values || typeof values != "object" || Array.isArray(values))
    throw new ConfigError({ message: "the deploy's server config must be an object of settings by key" });
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) continue;
    const s = Object.hasOwn(settings, key) ? settings[key] : undefined;
    if (!s)
      throw new ConfigError({
        message: `the deploy fixes "${key}", which isn't a setting (the settings are: ${Object.keys(settings).sort().join(", ")})`,
      });
    try {
      out[key] = s.parse(value);
    } catch (e) {
      throw new ConfigError({ message: `the deploy fixes ${key} to ${JSON.stringify(value)}, but it ${(e as Error).message}` });
    }
  }
  return out;
}

/**
 * The deploy's values as the Worker gets them: the SERVER_CONFIG binding, a
 * JSON object (the instance's entry's vars; locally, ERGA_SERVER_CONFIG). Empty or missing: nothing is locked. A bad one
 * throws, as the server starts (but the deploy checks it first).
 */
export function parseDeployed(json: string | undefined, settings: Settings = SETTINGS): Record<string, unknown> {
  if (!json?.trim()) return {};
  let values: unknown;
  try {
    values = JSON.parse(json);
  } catch {
    throw new ConfigError({ message: `the deploy's server config isn't JSON: ${json.slice(0, 200)}` });
  }
  return deployedSettings(values as Record<string, unknown>, settings);
}

/**
 * The deploy's default settings (SERVER_DEFAULTS): a JSON object of settings by key. Retired keys that an older deploy
 * still carries are ignored (as ServerConfig ignores them); every known key is validated.
 */
export function parseDefaults(json: string | undefined, settings: Settings = SETTINGS): Record<string, unknown> {
  if (!json?.trim()) return {};
  let values: unknown;
  try {
    values = JSON.parse(json);
  } catch {
    throw new ConfigError({ message: `the deploy's server defaults aren't JSON: ${json.slice(0, 200)}` });
  }
  if (!values || typeof values != "object" || Array.isArray(values))
    throw new ConfigError({ message: "the deploy's server defaults must be an object of settings by key" });
  const known = Object.fromEntries(Object.entries(values as Record<string, unknown>).filter(([k]) => Object.hasOwn(settings, k)));
  return deployedSettings(known, settings);
}

/** One setting's change, in a version of the settings: its value as it applied before and after. */
export interface SettingChange {
  key: string;
  from: unknown;
  to: unknown;
  /** Put back to its default (Reset). */
  reset?: boolean;
  /** An API key admins enter, by its Worker secret's name: what happened to it. `from` and `to` are null, never the key. */
  credential?: "set" | "replaced" | "cleared";
  /** A user (key "user"): added, their role changed, or removed (a waiting person; in older rows, a user too). `from` and `to` are null. */
  user?: { login: string; event: "added" | "role" | "removed"; role?: string };
  /** An access rule (key "access"; server/directory/access.ts): added or removed (in older rows, changed with access). `from` and `to` are null. */
  access?: { event: "added" | "changed" | "removed"; kind: string; value: string; access?: string; from?: string };
  /** An agent token (key "token"): revoked (`by` revoked it; `of`, whose it was) or scope changed (`from` -> `to`). */
  token?: { id: string; label: string; event: "revoked" | "scope"; of: string };
  /** A server's sign-in app (key "sign-in"; server/identity/sign-in.ts): set, waiting for a test sign-in, put in use by one, discarded or cleared. Never the secret. */
  signIn?: SignInChange;
  /** Before #69, how the version's `by` did it, kept on the change; now on the version (SettingsVersion.via). */
  via?: string;
}

/** A server's sign-in app changed (server/identity/apps.ts): its line in the changelog. */
export interface SignInChange {
  provider: SignInProvider;
  event: "set" | "pending" | "tested" | "skipped" | "discarded" | "cleared" | "on" | "off";
  /** The client ID it changed to (public), if any. */
  clientId?: string | null;
}

/** A version of the settings (server_config_versions): who changed them, when, and what changed. */
export interface SettingsVersion {
  /** 1, 2, 3..., in the order they were made. */
  n: number;
  at: number;
  /** The person's login (SYSTEM for the server itself: shared/attribution.ts). */
  by: string;
  /** How they did it, when not in person: "their agent", "a shared agent (label)". */
  via?: string;
  /** The acting agent's grant id, when changed via a token. */
  grantId?: string;
  changes: SettingChange[];
}

interface Row {
  key: string;
  value: string;
  updated: number;
  updated_by: string | null;
  updated_via?: string | null;
}
const REMEMBER_MS = 10_000;
/** The longest the table is kept by its version alone (confirm): a write with no version is read by then. */
const KEEP_MS = 5 * 60_000;
/** The table, and the settings' version (Users.get and Identities.find read it too: SETTINGS_VERSION). */
const TABLE_READ = `SELECT c.*, v.n AS version FROM (SELECT ${SETTINGS_VERSION} AS n) v LEFT JOIN server_config c`;

export class ServerConfig<S extends Settings = typeof SETTINGS> {
  readonly settings: S;
  private locked: Record<string, unknown>;
  private changed: (key: string, by: Actor) => Promise<void>;
  private also: (key: string) => Statement[];
  /** The table as `read` from the database, confirmed `at` (confirm), at the settings' version `n` (server_config_versions' last; null: none). */
  private rows: { at: number; read: number; byKey: Map<string, Row>; n: number | null } | null = null;
  /**
   * The table's read on its way, and the request it is made for: that request's other callers take its answer. Never
   * another request's: a Worker refuses a promise that another request made ("This promise was created by a request that
   * has since ended", a 500 on 12-15).
   */
  private reading: { request: object; read: Promise<Map<string, Row>> } | null = null;
  private request: () => object | undefined;
  /** Stored rows that another query read with its own (remember), since the table was last read: `get` answers from them. */
  private seen = new Map<string, { text: string | null; at: number }>();

  /**
   * `settings`: the keys there are (SETTINGS). `locked`: values fixed by the
   * deploy, by key; each must be a key there is, and a value it takes.
   * `changed`: told of every change to a key (set or reset), once it's written.
   * `also`: statements that run in the batch that writes a key's change (set or reset): done if and only if it is.
   */
  /**
   * `defaults`: other defaults than SETTINGS' (local development's), still the admins' to change. `request`: the request
   * a call is made for, as the Worker knows it (none: no read is shared).
   */
  constructor(
    private sql: Sql,
    private users: Users,
    opts: {
      settings?: S;
      locked?: Record<string, unknown>;
      defaults?: Record<string, unknown>;
      changed?: (key: string, by: Actor) => Promise<void>;
      also?: (key: string) => Statement[];
      request?: () => object | undefined;
    } = {}
  ) {
    this.request = opts.request ?? (() => undefined);
    const base = opts.settings ?? (SETTINGS as unknown as S);
    this.settings = {
      ...base,
      ...Object.fromEntries(
        Object.entries(opts.defaults ?? {})
          .filter(([k]) => Object.hasOwn(base, k))
          .map(([k, v]) => [k, { ...base[k], default: base[k].parse(v) }])
      ),
    } as S;
    this.locked = deployedSettings(opts.locked ?? {}, this.settings);
    this.changed = opts.changed ?? (async () => {});
    this.also = opts.also ?? (() => []);
  }

  /** The settings that count under `key` (Setting.under): they go back to their defaults with each change of it. */
  under(key: string): string[] {
    return Object.keys(this.settings).filter((k) => this.settings[k].under == key);
  }

  /** Tells `changed`; a failure there is logged, never the setter's. */
  private async tell(key: string, by: Actor): Promise<void> {
    try {
      await this.changed(key, by);
    } catch (e) {
      console.log(`couldn't pass on the change to ${key}: ${e}`);
    }
  }

  /** Whether the deploy fixes this key's value. */
  isLocked(key: string): boolean {
    return Object.hasOwn(this.locked, key);
  }

  /** A setting's value now (for the server's own use: anyone may read). */
  async get<K extends keyof S & string>(key: K, opts?: { fresh?: boolean }): Promise<ValueOf<S[K]>> {
    const seen = this.seen.get(key);
    if (!opts?.fresh && seen && Date.now() - seen.at < REMEMBER_MS) return this.ofRow(key, seen.text);
    return (await Effect.runPromise(this.entry(key, opts))).value as ValueOf<S[K]>;
  }

  /**
   * A setting's stored row's text (null: no row), as another query read it just now with its own rows (Identities.find:
   * sign_in): for a few seconds `get` answers from it with no query, so a request on a new isolate asks the database once.
   */
  remember(key: keyof S & string, text: string | null): void {
    this.seen.set(key, { text, at: Date.now() });
  }

  /**
   * The settings' version (server_config_versions' last n, null: none) as another query read it just now with its own
   * rows (Users.get, Identities.find): the table remembered at that version counts as read now; at another, it is
   * forgotten. Each change of a setting writes a version in its batch (and a change of a user, a rule or a key one of its
   * own), so a busy isolate reads the table again after a change, and no setting it answers is older than a read of the
   * database 10 s ago. A write with no version (a migration's) is read within KEEP_MS.
   */
  confirm(n: number | null): void {
    if (!this.rows) return;
    if (this.rows.n === n && Date.now() - this.rows.read < KEEP_MS) this.rows.at = Date.now();
    else if (this.rows.n !== n) this.forget();
  }

  /** A setting's value from its stored row's text (remember): the deploy's value, else the row's, else the default, as `entry` has it. */
  private ofRow<K extends keyof S & string>(key: K, text: string | null): ValueOf<S[K]> {
    const s = this.settings[key];
    if (this.isLocked(key)) return this.locked[key] as ValueOf<S[K]>;
    if (text != null)
      try {
        return s.parse(JSON.parse(text)) as ValueOf<S[K]>;
      } catch {
        /* a value an older or newer version took: the default stands */
      }
    return s.default as ValueOf<S[K]>;
  }

  /** A setting as an admin sees it. */
  entry(key: string, opts?: { fresh?: boolean }): Effect.Effect<ConfigEntry, ConfigError> {
    return Effect.gen({ self: this }, function* () {
      const s = yield* this.setting(key);
      const row = (yield* Effect.promise(() => this.table(opts?.fresh))).get(key);
      const base = {
        key,
        ...(s.description ? { description: s.description } : {}),
        ...(s.values ? { values: s.values } : {}),
        default: s.default,
        ...(s.label ? { label: s.label } : {}),
        ...(s.choices ? { choices: s.choices } : {}),
        ...(s.placeholder ? { placeholder: s.placeholder } : {}),
      };
      // The deploy's value wins; a row set before it was locked stays in the table, and counts again once it isn't.
      if (this.isLocked(key))
        return {
          ...base,
          value: this.locked[key],
          source: "locked",
          locked: true,
          deployed: this.locked[key],
          updated: null,
          updatedBy: null,
        };
      if (row) {
        try {
          return {
            ...base,
            value: s.parse(JSON.parse(row.value)),
            source: "set",
            locked: false,
            updated: Number(row.updated),
            updatedBy: row.updated_by,
            updatedVia: row.updated_via ?? null,
          };
        } catch {
          /* a value an older or newer version took: the default stands */
        }
      }
      return { ...base, value: s.default, source: "default", locked: false, updated: null, updatedBy: null };
    });
  }

  /** Every setting, as an admin sees it. Admins only. */
  list(by: Actor): Effect.Effect<ConfigEntry[], NotAllowed> {
    return Effect.gen({ self: this }, function* () {
      yield* this.users.mustAdmin(by);
      // (Each key is one of the settings, so no entry refuses.)
      return yield* Effect.forEach(Object.keys(this.settings).sort(), (k) => this.entry(k), { concurrency: "unbounded" }).pipe(
        Effect.orDie
      );
    });
  }

  /** Validate without writing, including when preparing an approval. */
  parse(key: string, value: unknown): Effect.Effect<unknown, ConfigError | NotAllowed> {
    return Effect.gen({ self: this }, function* () {
      const s = yield* this.setting(key);
      yield* this.unlocked(key);
      return yield* Effect.try({
        try: () => s.parse(value),
        catch: (e) => new ConfigError({ message: `${key} ${(e as Error).message}.` }),
      });
    });
  }

  /** Refuses a key that the deploy fixes. */
  private unlocked(key: string): Effect.Effect<void, NotAllowed> {
    return this.isLocked(key)
      ? Effect.fail(
          new NotAllowed({
            message: `${key} is fixed by the deploy (its SERVER_CONFIG), so it can't be changed here: it stays ${JSON.stringify(this.locked[key])}.`,
          })
        )
      : Effect.void;
  }

  /** Sets a setting (a JSON-able value it takes). Admins only; a locked one can't be. */
  set(by: Actor, key: string, value: unknown): Effect.Effect<ConfigEntry, NotAllowed | ConfigError> {
    return Effect.gen({ self: this }, function* () {
      yield* this.users.mustAdmin(by);
      const parsed = yield* this.parse(key, value);
      if (
        key === "agent_service_handle" &&
        typeof parsed === "string" &&
        parsed &&
        (yield* Effect.promise(() => this.users.get(parsed.slice(1), { fresh: true })))
      )
        return yield* new ConfigError({ message: "That handle belongs to a person. Choose another." });
      const s = this.settings[key];
      // (Read afresh. A write that slips in beside that one's off is deleted by its next change, on as well as off.)
      const under = s.under;
      if (under && parsed !== s.default && (yield* Effect.promise(() => this.get(under as keyof S & string, { fresh: true }))) !== true)
        return yield* new ConfigError({ message: `${key} is set only while ${under} is true.` });
      yield* this.write(key, JSON.stringify(parsed), by.login.toLowerCase(), by.via ?? null, by.grant ?? null);
      this.forget();
      yield* Effect.promise(() => this.tell(key, by));
      return yield* this.entry(key);
    });
  }

  /** A setting's row as stored now (its JSON), read afresh; null if it has none. */
  async stored(key: string): Promise<string | null> {
    const [row] = await this.sql.all<Row>("SELECT * FROM server_config WHERE key = ?1", key);
    return row ? row.value : null;
  }

  /** Puts a setting back to its default. Admins only; a locked one can't be. */
  reset(by: Actor, key: string): Effect.Effect<ConfigEntry, NotAllowed | ConfigError> {
    return Effect.gen({ self: this }, function* () {
      yield* this.users.mustAdmin(by);
      yield* this.setting(key);
      yield* this.unlocked(key);
      yield* this.write(key, null, by.login.toLowerCase(), by.via ?? null, by.grant ?? null);
      this.forget();
      yield* Effect.promise(() => this.tell(key, by));
      return yield* this.entry(key);
    });
  }

  /**
   * The settings' versions, newest first: who changed what, when, from what
   * to what. `before`: only those older than version n; `limit`: at most this
   * many (20 by default). `total`: how many there are. Admins only.
   */
  history(
    by: Actor,
    opts: { before?: number; limit?: number } = {}
  ): Effect.Effect<{ versions: SettingsVersion[]; total: number }, NotAllowed> {
    return Effect.gen({ self: this }, function* () {
      yield* this.users.mustAdmin(by);
      const rawLimit = typeof opts.limit == "number" && !Number.isNaN(opts.limit) ? opts.limit : 20;
      const limit = Math.max(1, Math.min(Math.floor(rawLimit), 1000));
      const before = typeof opts.before == "number" && Number.isFinite(opts.before) ? opts.before : Number.MAX_SAFE_INTEGER;
      const [rows, [count]] = yield* Effect.promise(() =>
        Promise.all([
          this.sql.all<{ n: number; at: number; by: string; via?: string | null; grant_id?: string | null; changes: string }>(
            "SELECT * FROM server_config_versions WHERE n < ?1 ORDER BY n DESC LIMIT ?2",
            before,
            limit
          ),
          this.sql.all<{ total: number }>("SELECT COUNT(*) AS total FROM server_config_versions"),
        ])
      );
      const versions = rows.map((r) => {
        let changes: SettingChange[] = [];
        try {
          changes = JSON.parse(r.changes);
        } catch {
          /* a row nobody can read: no changes to show */
        }
        // Before #69 a version's via was on its change.
        const via = r.via ?? changes.find((c) => c.via)?.via;
        const grantId = r.grant_id ?? null;
        return { n: Number(r.n), at: Number(r.at), by: r.by, ...(via ? { via } : {}), ...(grantId ? { grantId } : {}), changes };
      });
      return { versions, total: Number(count?.total ?? 0) };
    });
  }

  /**
   * The server's own record of something an admin did that isn't a setting
   * (a user, an access rule, a sign-in app or a token changed): a version
   * with these changes, by `by` (a login, or SYSTEM), `via` how when not in
   * person. No check here: the caller made the change
   * already, as `by`.
   */
  async record(
    by: string,
    changes: SettingChange[],
    at = Date.now(),
    via: string | null = null,
    grantId: string | null = null
  ): Promise<void> {
    if (!changes.length) return;
    await this.sql.run(
      "INSERT INTO server_config_versions (at, by, changes, via, grant_id) VALUES (?1, ?2, ?3, ?4, ?5)",
      at,
      by.toLowerCase(),
      JSON.stringify(changes),
      via,
      grantId
    );
    // The open admin pages: the changelog's new line, and the sign-in page's cards for a change to sign-in.
    await this.users.pagesChanged(changes.some((c) => c.signIn) ? ["auth:github", "auth:google"] : []);
  }

  /** A key's value as a row's JSON makes it (null: no row), as `entry` reads it: its default when there's none, or it won't parse. */
  private applied(key: string, json: string | null): unknown {
    const s = this.settings[key];
    if (json == null) return s.default;
    try {
      return s.parse(JSON.parse(json));
    } catch {
      return s.default;
    }
  }

  /** What changes when key's row goes from `before` to `after` (JSON, null for no row); null when its value stays the same. */
  private change(key: string, before: string | null, after: string | null): SettingChange | null {
    const from = this.applied(key, before),
      to = this.applied(key, after);
    return JSON.stringify(from) === JSON.stringify(to) ? null : { key, from, to };
  }

  /**
   * Sets key's row to `json` (null: deletes it, back to its default), with
   * the version that says what changed, in one batch, only while the row is
   * still the one read: of two writes at once (a switch saved twice, two
   * admins), each version says truly what it changed, and none is recorded
   * twice. If another write came in between, it reads again and tries again.
   * A change of key puts each setting under it (`under`) back to its default in the same batch, and says so in its version.
   */
  private write(
    key: string,
    json: string | null,
    by: string,
    via: string | null,
    grantId: string | null
  ): Effect.Effect<void, ConfigError> {
    const once = async () => {
      const before = await this.stored(key),
        at = Date.now();
      const change = this.change(key, before, json);
      const under = change ? this.under(key) : [];
      const reset = await Promise.all(under.map(async (k) => this.change(k, await this.stored(k), null)));
      const still = "(SELECT value FROM server_config WHERE key = ?1) IS ?2";
      await this.sql.batch([
        ...(change
          ? [
              [
                `INSERT INTO server_config_versions (at, by, changes, via, grant_id) SELECT ?3, ?4, ?5, ?6, ?7 WHERE ${still}`,
                key,
                before,
                at,
                by,
                JSON.stringify([
                  json == null ? { ...change, reset: true } : change,
                  ...reset.flatMap((c) => (c ? [{ ...c, reset: true }] : [])),
                ]),
                via,
                grantId,
              ] as Statement,
            ]
          : []),
        json == null
          ? ["DELETE FROM server_config WHERE key = ?1 AND value IS ?2", key, before]
          : [
              `INSERT INTO server_config (key, value, updated, updated_by, updated_via) SELECT ?1, ?3, ?4, ?5, ?6 WHERE ${still}
              ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated = excluded.updated, updated_by = excluded.updated_by, updated_via = excluded.updated_via`,
              key,
              before,
              json,
              at,
              by,
              via,
            ],
        ...under.map((k) => ["DELETE FROM server_config WHERE key = ?1", k] as Statement),
        ...(change ? this.also(key) : []),
      ]);
      if ((await this.stored(key)) !== json) throw new Interleaved();
    };
    // Another write came in between: read again and try again, five times in all.
    return Effect.tryPromise({
      try: once,
      catch: (e) => {
        if (e instanceof Interleaved) return e;
        throw e;
      },
    }).pipe(
      Effect.retry({ times: 4 }),
      Effect.mapError(() => new ConfigError({ message: `${key} is changing too often at once to save: try again.` }))
    );
  }

  private setting(key: string): Effect.Effect<Setting, ConfigError> {
    return Object.hasOwn(this.settings, key)
      ? Effect.succeed(this.settings[key])
      : Effect.fail(
          new ConfigError({ message: `There's no setting "${key}". The settings are: ${Object.keys(this.settings).sort().join(", ")}.` })
        );
  }

  /** Forgets the table remembered: the next read is the database's (an open page asks for a row that just changed elsewhere). */
  forget(): void {
    this.rows = null;
    this.reading = null;
    this.seen.clear();
  }

  /**
   * The table, remembered for a few seconds (it's small, and read on ordinary requests): its rows, not a promise, so
   * any request takes them. Callers of one request that come while its read is on its way share that read.
   */
  private table(fresh = false): Promise<Map<string, Row>> {
    if (!fresh && this.rows && Date.now() - this.rows.at < REMEMBER_MS) return Promise.resolve(this.rows.byKey);
    const request = this.request();
    if (!fresh && request && this.reading?.request == request) return this.reading.read;
    // (With the version it is at, in the same read: one row with no key when there is no setting.)
    const read = this.sql.all<Row & { version: number | null }>(TABLE_READ).then((rows) => {
      const byKey = new Map(rows.filter((r) => r.key != null).map(({ version: _, ...r }) => [r.key, r]));
      this.rows = { at: Date.now(), read: Date.now(), byKey, n: rows[0]?.version ?? null };
      // (The table is the later read now.)
      this.seen.clear();
      return byKey;
    });
    if (request) {
      this.reading = { request, read };
      const done = () => {
        if (this.reading?.read == read) this.reading = null;
      };
      read.then(done, done);
    }
    return read;
  }
}
