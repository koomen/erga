// Specs and answer Schemas for server admin operations (server/operations/admin.ts).

import * as Schema from "effect/Schema";
import { ACTIVE_DAYS, SPANS } from "../../shared/analytics.ts";
import { OAUTH_PROVIDERS, SIGN_IN_PROVIDERS } from "../../shared/sign-in.ts";
import { ACCESS_LABEL, ANYONE_LABEL, ANYONE_LEVELS, LOGIN, ROLE_LABEL, type ToolSpec } from "./types.ts";

const PROVIDER = Schema.Literals(OAUTH_PROVIDERS).annotate({ description: OAUTH_PROVIDERS.join(" or ") });
const ACCOUNT_PROVIDER = Schema.Literals(Object.keys(SIGN_IN_PROVIDERS) as ("github" | "google" | "sso")[]).annotate({
  description: `${OAUTH_PROVIDERS.join(" or ")}; sso on a server whose sign-in mode is gate (sign_in)`,
});
const ACCESS = Schema.Literals(["read", "write"]).annotate({
  description: `add, change: read ('${ACCESS_LABEL.read}') or write ('${ACCESS_LABEL.write}'). No access: remove the rule`,
});
const PROCEED = Schema.optionalKey(
  Schema.Boolean.annotate({
    description:
      "true: also when the change stops the usernames rule that is set (the refusal says so): the rule then becomes choose. Only after the user agreed",
  })
);
const PERSON = Schema.Int.annotate({ description: "For a user who hasn't signed in yet: their waiting id, as people lists it" });

export const ConfigEntrySchema = Schema.Struct({
  key: Schema.String,
  label: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  values: Schema.optionalKey(Schema.String),
  value: Schema.Unknown,
  default: Schema.Unknown,
  source: Schema.String,
  locked: Schema.Boolean,
  deployed: Schema.optionalKey(Schema.Unknown),
  note: Schema.optionalKey(Schema.String),
  inEffect: Schema.optionalKey(Schema.String),
  updated: Schema.NullOr(Schema.String),
  updatedBy: Schema.NullOr(Schema.String),
  updatedVia: Schema.optionalKey(Schema.String),
});

const ChangelogEntry = Schema.Struct({
  n: Schema.Number,
  at: Schema.NullOr(Schema.String),
  by: Schema.String,
  via: Schema.optionalKey(Schema.String),
  changes: Schema.Unknown,
});

const ApiKeyEntry = Schema.Struct({
  name: Schema.String,
  label: Schema.String,
  description: Schema.String,
  stored: Schema.Boolean,
  last4: Schema.NullOr(Schema.String),
  updated: Schema.NullOr(Schema.String),
  updatedBy: Schema.NullOr(Schema.String),
  updatedVia: Schema.optionalKey(Schema.String),
  workerSecret: Schema.Boolean,
  unreadable: Schema.optionalKey(Schema.String),
});

const AboutSchema = Schema.Struct({
  repository: Schema.String,
  branch: Schema.String,
  commit: Schema.Union([
    Schema.String,
    Schema.Struct({
      hash: Schema.String,
      title: Schema.optionalKey(Schema.String),
      date: Schema.optionalKey(Schema.String),
    }),
  ]),
  release: Schema.String,
});

const SignInAppSchema = Schema.Struct({
  origin: Schema.String,
  provider: Schema.String,
  state: Schema.String,
  summary: Schema.String,
  reasons: Schema.Array(Schema.String),
  clientId: Schema.NullOr(Schema.String),
  clientIdFrom: Schema.String,
  secretSet: Schema.Boolean,
  homepageUrl: Schema.String,
  callbackUrl: Schema.String,
  localDevelopment: Schema.optionalKey(Schema.Boolean),
  deploy: Schema.Struct({ clientId: Schema.NullOr(Schema.String), secretSet: Schema.Boolean }),
  setOnPage: Schema.NullOr(
    Schema.Struct({
      clientId: Schema.String,
      updated: Schema.NullOr(Schema.String),
      updatedBy: Schema.NullOr(Schema.String),
      updatedVia: Schema.optionalKey(Schema.String),
    })
  ),
  waitingForTestSignIn: Schema.NullOr(
    Schema.Struct({
      clientId: Schema.String,
      updated: Schema.NullOr(Schema.String),
      updatedBy: Schema.NullOr(Schema.String),
      check: Schema.optionalKey(Schema.String),
      lastTest: Schema.NullOr(Schema.Unknown),
    })
  ),
  canKeepValues: Schema.Boolean,
  setupSteps: Schema.Array(Schema.String),
});

export const AccessRuleSchema = Schema.Struct({
  id: Schema.Number,
  who: Schema.String,
  kind: Schema.Literals(["workspace", "github_org"]),
  value: Schema.String,
  access: Schema.Literals(["read", "write"]),
  accessLabel: Schema.String,
  added: Schema.NullOr(Schema.String),
  addedBy: Schema.NullOr(Schema.String),
  addedVia: Schema.optionalKey(Schema.String),
});

export const UserEntrySchema = Schema.Struct({
  login: Schema.String,
  name: Schema.String,
  role: Schema.optionalKey(Schema.Literals(["admin", "write", "read"])),
  roleLabel: Schema.optionalKey(Schema.String),
  bootstrap: Schema.Boolean,
  added: Schema.NullOr(Schema.String),
  addedBy: Schema.NullOr(Schema.String),
  addedVia: Schema.optionalKey(Schema.String),
  lastSeen: Schema.NullOr(Schema.String),
  accounts: Schema.optionalKey(Schema.Array(Schema.Struct({ provider: Schema.String, handle: Schema.String }))),
});

export const PersonEntrySchema = Schema.Struct({
  person: Schema.Number,
  waiting: Schema.Literal(true),
  provider: Schema.String,
  handle: Schema.String,
  role: Schema.Literals(["admin", "write", "read"]),
  roleLabel: Schema.String,
  added: Schema.NullOr(Schema.String),
  addedBy: Schema.NullOr(Schema.String),
  addedVia: Schema.optionalKey(Schema.String),
});

const EveryoneSchema = Schema.Struct({
  anyone: Schema.Literals(ANYONE_LEVELS),
  anyoneLabel: Schema.String,
  publicSharing: Schema.Boolean,
});

const AnalyticsPersonSchema = Schema.Struct({
  login: Schema.String,
  name: Schema.String,
  avatar: Schema.optionalKey(Schema.String),
  joined: Schema.String,
  lastSeen: Schema.NullOr(Schema.String),
  activeDays: Schema.Number,
  views: Schema.Number,
  edits: Schema.Number,
  tokens: Schema.Number,
});

const AnalyticsListSchema = Schema.Struct({
  people: Schema.Array(AnalyticsPersonSchema),
  more: Schema.Boolean,
});

const TokenCounts = Schema.Struct({ input: Schema.Number, output: Schema.Number });
const AnalyticsDaySchema = Schema.Struct({
  date: Schema.String,
  activePeople: Schema.Number,
  views: Schema.Number,
  edits: Schema.Number,
  tokens: Schema.Struct({ serverKeys: TokenCounts, ownKeys: TokenCounts }),
});

export const ADMIN_TOOL_SPECS = {
  settings: {
    name: "settings",
    ui: "The settings on Sign-in (/admin/auth), Access (/admin/access), Documents (/admin/documents), Agents and models (/admin/agents) and Feedback (/admin/feedback), Changelog (/admin/changes) and About (/admin/about)",
    label: "Read the server's settings",
    activity: "reading the server's settings",
    admin: true,
    description:
      "The server's settings, API keys, version (about) and the Document LLM API's use this month, or the settings' changelog (changes).",
    parameters: Schema.Struct({
      changes: Schema.optionalKey(
        Schema.Boolean.annotate({
          description: "true: the changelog, newest first, instead of the settings and API keys (never a key)",
        })
      ),
      limit: Schema.optionalKey(Schema.Int.annotate({ description: "The changelog: how many (default 20, at most 100)" })),
      before: Schema.optionalKey(Schema.Int.annotate({ description: "The changelog: only changes numbered lower than this" })),
    }),
    result: Schema.Union([
      Schema.Struct({
        total: Schema.Number,
        changes: Schema.Array(ChangelogEntry),
      }),
      Schema.Struct({
        settings: Schema.Array(ConfigEntrySchema),
        documentLlmApiUsage: Schema.Struct({
          thisMonth: Schema.Struct({
            since: Schema.NullOr(Schema.String),
            calls: Schema.Number,
            inputTokens: Schema.Number,
            outputTokens: Schema.Number,
            costUsd: Schema.Number,
            documents: Schema.Array(
              Schema.Struct({
                document: Schema.String,
                title: Schema.optionalKey(Schema.String),
                calls: Schema.Number,
                inputTokens: Schema.Number,
                outputTokens: Schema.Number,
                costUsd: Schema.Number,
              })
            ),
          }),
          today: Schema.Struct({ costUsd: Schema.Number, limitUsd: Schema.Number, limitUsed: Schema.String }),
          note: Schema.String,
        }),
        apiKeys: Schema.Array(ApiKeyEntry),
        keysNote: Schema.String,
        about: Schema.optionalKey(AboutSchema),
      }),
    ]),
  },
  set_setting: {
    name: "set_setting",
    ui: "Sign-in (/admin/auth), Access (/admin/access), Documents (/admin/documents), Agents and models (/admin/agents) and Feedback (/admin/feedback): change a setting, or Reset to the default",
    label: "Change a server setting",
    activity: "changing a server setting",
    admin: true,
    description: "Sets one of the server's settings, or puts it back to its default (reset).",
    parameters: Schema.Struct({
      key: Schema.String.annotate({ description: "The setting's key, e.g. delete_docs_after_hours (settings lists them)" }),
      value: Schema.optionalKey(
        Schema.Unknown.annotate({
          description:
            "Its new value, as JSON: a number, string, boolean or null, as the setting takes (its values say; null is never or no limit, e.g. agent_daily_tokens: null). A locked setting can't change",
        })
      ),
      reset: Schema.optionalKey(Schema.Boolean.annotate({ description: "true: back to its default (no value)" })),
      proceed: PROCEED,
    }),
    result: ConfigEntrySchema,
  },
  clear_api_key: {
    name: "clear_api_key",
    ui: "Agents (/admin/agents): Clear an API key",
    label: "Clear an API key",
    activity: "clearing an API key",
    admin: true,
    description: "Clears one of the server's API keys; its Worker secret, if any, stands in.",
    parameters: Schema.Struct({ name: Schema.String.annotate({ description: "The key's name, e.g. anthropic (settings lists them)" }) }),
    result: Schema.Struct({
      cleared: Schema.String,
      label: Schema.String,
      stored: Schema.Boolean,
      workerSecret: Schema.Boolean,
    }),
  },
  sign_in: {
    name: "sign_in",
    ui: "Authentication (/admin/auth): how people sign in",
    label: "Read how people sign in",
    activity: "reading how people sign in",
    admin: true,
    description: "How people sign in: the mode (oauth or gate); the providers on, each OAuth app and a live check of each.",
    parameters: Schema.Struct({}),
    result: Schema.Union([
      Schema.Struct({ mode: Schema.Literal("gate"), note: Schema.String }),
      Schema.Struct({
        mode: Schema.Literal("oauth"),
        providersOn: Schema.Record(Schema.String, Schema.Boolean),
        github: SignInAppSchema,
        google: SignInAppSchema,
        note: Schema.String,
      }),
    ]),
  },
  set_sign_in: {
    name: "set_sign_in",
    ui: "Authentication (/admin/auth): each provider's switch, Clear, and Discard",
    label: "Change how people sign in",
    activity: "changing how people sign in",
    admin: true,
    description: "Turns a sign-in provider on or off, or clears its app values set on /admin/auth.",
    parameters: Schema.Struct({
      provider: PROVIDER,
      action: Schema.Literals(["on", "off", "clear", "discard"]).annotate({
        description:
          "on, off (only while its app works, or the other one does). clear: back to the deploy's app values. discard: the new values that wait for a test sign-in",
      }),
      force: Schema.optionalKey(
        Schema.Boolean.annotate({
          description:
            "clear: even when the page's values work and the deploy's don't (nobody could sign in). Only after you told the user",
        })
      ),
      proceed: PROCEED,
    }),
    result: Schema.Union([
      Schema.Struct({ providersOn: Schema.Record(Schema.String, Schema.Boolean) }),
      Schema.Struct({ provider: PROVIDER, discarded: Schema.Boolean }),
      Schema.Struct({ provider: PROVIDER, cleared: Schema.Boolean, message: Schema.String }),
    ]),
  },
  people: {
    name: "people",
    ui: "Access (/admin/access): the group rules, the users, and everyone else (Anyone, public sharing)",
    label: "Read the users and access rules",
    activity: "reading the users and access rules",
    admin: true,
    description: "The users with a role, the group rules, Anyone's level, and whether public sharing is on.",
    parameters: Schema.Struct({}),
    result: Schema.Struct({
      users: Schema.Array(Schema.Union([UserEntrySchema, PersonEntrySchema])),
      rules: Schema.Array(AccessRuleSchema),
      suggestions: Schema.Struct({ workspaces: Schema.Array(Schema.String), orgs: Schema.Array(Schema.String) }),
      ...EveryoneSchema.fields,
      note: Schema.String,
    }),
  },
  analytics: {
    name: "analytics",
    ui: "Analytics (/admin): the charts of each day (7, 30 or 90 days), and Load more under each list",
    label: "Read the analytics",
    activity: "reading the analytics",
    admin: true,
    description: "Each day's active people, document views and edits, and models' tokens; the most active and newest users.",
    parameters: Schema.Struct({
      days: Schema.optionalKey(Schema.Literals(SPANS).annotate({ description: "How many days up to today (UTC): 7, 30 (default) or 90" })),
      list: Schema.optionalKey(
        Schema.Literals(["active", "newest"]).annotate({
          description: `Only this list's next people: active (the most edits and views in the last ${ACTIVE_DAYS} days) or newest (the accounts made last)`,
        })
      ),
      offset: Schema.optionalKey(Schema.Int.annotate({ description: "With list: how many to skip (default 0)" })),
      limit: Schema.optionalKey(Schema.Int.annotate({ description: "With list: how many (default 10, at most 50)" })),
    }),
    result: Schema.Union([
      AnalyticsListSchema,
      Schema.Struct({
        days: Schema.Array(AnalyticsDaySchema),
        active: AnalyticsListSchema,
        newest: AnalyticsListSchema,
        note: Schema.String,
      }),
    ]),
  },
  set_user: {
    name: "set_user",
    ui: "Access (/admin/access), Users: Add user, a user's role, Remove, and offboard (POST /api/admin/offboard)",
    label: "Change a user",
    activity: "changing a user",
    admin: true,
    description: "Adds a user, changes a user's role, removes a user's role, or offboards a user.",
    parameters: Schema.Struct({
      action: Schema.Literals(["add", "role", "remove", "offboard"]).annotate({
        description:
          "add (provider, handle, role; before they ever signed in too), role (role), remove (takes their own role away: their groups and Anyone decide their access; their account and documents stay. A person who waits: gone), offboard (login or email: removes their own role and immediately ends all browser sessions, agent grants, refresh tokens and live sockets)",
      }),
      provider: Schema.optionalKey(ACCOUNT_PROVIDER),
      handle: Schema.optionalKey(Schema.String.annotate({ description: "add: the account's login (github), or its email (google, sso)" })),
      login: Schema.optionalKey(LOGIN),
      email: Schema.optionalKey(Schema.String.annotate({ description: "offboard: the account's email address (alternative to login)" })),
      person: Schema.optionalKey(PERSON),
      role: Schema.optionalKey(
        Schema.Literals(["admin", "write", "read"]).annotate({
          description: `admin ('${ROLE_LABEL.admin}'), write ('${ROLE_LABEL.write}') or read ('${ROLE_LABEL.read}'). No role: remove`,
        })
      ),
    }),
    result: Schema.Union([
      Schema.Struct({
        user: Schema.optionalKey(UserEntrySchema),
        person: Schema.optionalKey(PersonEntrySchema),
        note: Schema.optionalKey(Schema.String),
      }),
      UserEntrySchema,
      PersonEntrySchema,
      Schema.Struct({ removed: Schema.Struct({ person: Schema.Number }) }),
      Schema.Struct({ removed: Schema.String, note: Schema.String }),
      Schema.Struct({
        offboarded: Schema.NullOr(Schema.String),
        sessionsEnded: Schema.Boolean,
        grantsRevoked: Schema.Number,
        waitingRemoved: Schema.Number,
      }),
    ]),
  },
  set_access: {
    name: "set_access",
    ui: "Access (/admin/access): Add group, a group's access, Remove a rule; Everyone else: Anyone, and Users can share publicly",
    label: "Change the access rules",
    activity: "changing the access rules",
    admin: true,
    description: "Adds, changes or removes a group rule, sets Anyone's level, or turns public sharing on or off.",
    parameters: Schema.Struct({
      action: Schema.Literals(["add", "change", "remove", "anyone", "public"]).annotate({
        description:
          "add (kind, value, access; a rule for the same group changes it), change (id, access), remove (id: the group gives no access), anyone (level), public (on)",
      }),
      kind: Schema.optionalKey(
        Schema.Literals(["workspace", "github_org"]).annotate({
          description: "add: workspace (a Google Workspace domain) or github_org (a GitHub organization). A single user: set_user",
        })
      ),
      value: Schema.optionalKey(Schema.String.annotate({ description: "add: the domain or the organization's login" })),
      access: Schema.optionalKey(ACCESS),
      id: Schema.optionalKey(Schema.Int.annotate({ description: "change, remove: the rule's id (people)" })),
      level: Schema.optionalKey(
        Schema.Literals(ANYONE_LEVELS).annotate({
          description: `anyone: what everyone may do whom no group rule and no user's role covers; each level has all of the one before it. ${ANYONE_LEVELS.map((l) => `${l} ('${ANYONE_LABEL[l]}')`).join(", ")}. public: signed out, they view documents shared with anyone with the link. read, write: every account signs in. none turns public sharing off too`,
        })
      ),
      on: Schema.optionalKey(
        Schema.Boolean.annotate({
          description:
            "public: true lets users share a document with anyone with the link (signed out, they view it); it needs Anyone at public or higher. false: nobody can share so, and such shares made before stop working until it is on again",
        })
      ),
      proceed: PROCEED,
    }),
    result: Schema.Union([
      AccessRuleSchema,
      Schema.Struct({ rule: AccessRuleSchema, from: Schema.NullOr(Schema.String) }),
      Schema.Struct({ removed: Schema.Union([AccessRuleSchema, Schema.Number]) }),
      Schema.Struct({ ...EveryoneSchema.fields, before: Schema.Union([Schema.Literals(ANYONE_LEVELS), Schema.Boolean]) }),
    ]),
  },
} as const satisfies Record<string, ToolSpec>;
