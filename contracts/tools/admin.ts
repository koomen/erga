// Specs and answer Schemas for server admin operations (server/operations/admin.ts).

import * as Schema from "effect/Schema";
import { ACTIVE_DAYS, SPANS } from "../../shared/analytics.ts";
import { OAUTH_PROVIDERS, SIGN_IN_PROVIDERS } from "../../shared/sign-in.ts";
import { LOGIN, ROLE_LABEL, USER_ROLES, type ToolSpec } from "./types.ts";

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const PROVIDER = Schema.Literals(OAUTH_PROVIDERS).annotate({ description: OAUTH_PROVIDERS.join(" or ") });
const ACCOUNT_PROVIDER = Schema.Literals(Object.keys(SIGN_IN_PROVIDERS) as ("github" | "google" | "sso")[]).annotate({
  description: `${OAUTH_PROVIDERS.join(" or ")}; sso on a server whose sign-in mode is gate (sign_in)`,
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
  n: Count,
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
      pendingVersion: Schema.Int,
      skipTestBlocked: Schema.NullOr(Schema.String),
      check: Schema.optionalKey(Schema.String),
      lastTest: Schema.NullOr(Schema.Unknown),
    })
  ),
  canKeepValues: Schema.Boolean,
  // (null: the app works, so nothing is left to set up.)
  setupSteps: Schema.NullOr(Schema.Array(Schema.String)),
});

export const AccessRuleSchema = Schema.Struct({
  id: Schema.Int,
  who: Schema.String,
  kind: Schema.Literals(["workspace", "github_org"]),
  value: Schema.String,
  added: Schema.NullOr(Schema.String),
  addedBy: Schema.NullOr(Schema.String),
  addedVia: Schema.optionalKey(Schema.String),
});

export const UserEntrySchema = Schema.Struct({
  login: Schema.String,
  name: Schema.String,
  role: Schema.optionalKey(Schema.Literals(USER_ROLES)),
  roleLabel: Schema.optionalKey(Schema.String),
  bootstrap: Schema.Boolean,
  added: Schema.NullOr(Schema.String),
  addedBy: Schema.NullOr(Schema.String),
  addedVia: Schema.optionalKey(Schema.String),
  lastSeen: Schema.NullOr(Schema.String),
  // (handle: what the provider called them at their last sign-in; null when it gave no name.)
  accounts: Schema.optionalKey(Schema.Array(Schema.Struct({ provider: Schema.String, handle: Schema.NullOr(Schema.String) }))),
});

export const PersonEntrySchema = Schema.Struct({
  person: Schema.Int,
  waiting: Schema.Literal(true),
  provider: Schema.String,
  handle: Schema.String,
  role: Schema.Literals(USER_ROLES),
  roleLabel: Schema.String,
  added: Schema.NullOr(Schema.String),
  addedBy: Schema.NullOr(Schema.String),
  addedVia: Schema.optionalKey(Schema.String),
});

const Added = Schema.Struct({
  user: Schema.optionalKey(UserEntrySchema),
  person: Schema.optionalKey(PersonEntrySchema),
  note: Schema.optionalKey(Schema.String),
});

const SIGN_IN_RULE = Schema.Literals(["anyone", "group", "people"]);
const EveryoneSchema = Schema.Struct({
  signIn: SIGN_IN_RULE,
  publicSharing: Schema.Boolean,
  signedOutLinks: Schema.Boolean,
  organization: Schema.NullOr(Schema.Struct({ name: Schema.NullOr(Schema.String) })),
});

const AnalyticsPersonSchema = Schema.Struct({
  login: Schema.String,
  name: Schema.String,
  avatar: Schema.optionalKey(Schema.String),
  joined: Schema.String,
  lastSeen: Schema.NullOr(Schema.String),
  activeDays: Count,
  views: Count,
  edits: Count,
  tokens: Count,
});

const AnalyticsListSchema = Schema.Struct({
  people: Schema.Array(AnalyticsPersonSchema),
  more: Schema.Boolean,
});

const TokenCounts = Schema.Struct({ input: Count, output: Count });
const AnalyticsDaySchema = Schema.Struct({
  date: Schema.String,
  activePeople: Count,
  views: Count,
  edits: Count,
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
        total: Count,
        changes: Schema.Array(ChangelogEntry),
      }),
      Schema.Struct({
        settings: Schema.Array(ConfigEntrySchema),
        documentLlmApiUsage: Schema.Struct({
          thisMonth: Schema.Struct({
            since: Schema.NullOr(Schema.String),
            calls: Count,
            inputTokens: Count,
            outputTokens: Count,
            costUsd: Schema.Finite,
            documents: Schema.Array(
              Schema.Struct({
                document: Schema.String,
                title: Schema.optionalKey(Schema.String),
                calls: Count,
                inputTokens: Count,
                outputTokens: Count,
                costUsd: Schema.Finite,
              })
            ),
          }),
          today: Schema.Struct({ costUsd: Schema.Finite, limitUsd: Schema.Finite, limitUsed: Schema.String }),
          note: Schema.String,
        }),
        apiKeys: Schema.Array(ApiKeyEntry),
        keysNote: Schema.String,
        about: Schema.optionalKey(AboutSchema),
      }),
    ]),
  },
  test_connection: {
    name: "test_connection",
    ui: "Agents and models (/admin/agents): Test the connection",
    label: "Test the agent service connection",
    activity: "testing the agent service connection",
    admin: true,
    description: "Tests the configured agent service from this server without signing in. Only the browser can check your sign-in.",
    parameters: Schema.Struct({}),
    result: Schema.Struct({
      reachable: Schema.NullOr(Schema.Boolean),
      status: Schema.optionalKey(Count),
      allowsErga: Schema.optionalKey(Schema.Boolean),
      message: Schema.String,
    }),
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
    ui: "Authentication (/admin/auth): each provider's switch, Clear, Discard and Save without test sign-in",
    label: "Change how people sign in",
    activity: "changing how people sign in",
    admin: true,
    description: "Changes a sign-in provider or its pending app on /admin/auth.",
    parameters: Schema.Struct({
      provider: PROVIDER,
      action: Schema.Literals(["on", "off", "clear", "discard", "skip_test"]).annotate({
        description:
          "on, off (only while its app works, or the other one does). clear: back to the deploy's app values. discard: drop the pending values. skip_test: use pending values without a test sign-in only on explicit request and with another way in",
      }),
      pendingVersion: Schema.optionalKey(
        Schema.Int.annotate({ description: "skip_test only. Copy waitingForTestSignIn.pendingVersion from sign_in for this provider." })
      ),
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
      Schema.Struct({ provider: PROVIDER, message: Schema.String }),
      Schema.Struct({ provider: PROVIDER, cleared: Schema.Boolean, message: Schema.String }),
    ]),
  },
  people: {
    name: "people",
    ui: "Access (/admin/access): Sign-in (the one rule, with its group or its people), Admins, and Sharing",
    label: "Read the users and who can sign in",
    activity: "reading the users and who can sign in",
    admin: true,
    description: "Who can sign in (anyone, one group's members, or the listed people), the admins, and whether users can share by link.",
    parameters: Schema.Struct({}),
    result: Schema.Struct({
      users: Schema.Array(Schema.Union([UserEntrySchema, PersonEntrySchema])),
      group: Schema.NullOr(AccessRuleSchema),
      suggestions: Schema.Struct({ workspaces: Schema.Array(Schema.String), orgs: Schema.Array(Schema.String) }),
      ...EveryoneSchema.fields,
      shareLinks: Count,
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
        mergeFallbacks: Schema.Array(Schema.Struct({ date: Schema.String, document: Schema.String, n: Count })),
        note: Schema.String,
      }),
    ]),
  },
  set_user: {
    name: "set_user",
    ui: "Access (/admin/access): Add user, Add admin, and a row's Remove",
    label: "Change a user",
    activity: "changing a user",
    admin: true,
    description: "Adds a user or an admin, changes a role, removes a waiting invite, or takes a user off the list.",
    parameters: Schema.Struct({
      action: Schema.Literals(["add", "role", "remove"]).annotate({
        description:
          "add (provider, handle, role; before they ever signed in too), role (role), remove (person: deletes a waiting invite; login: takes a user off the list of people who can sign in and ends the default agent's access to their documents, which behind Cloudflare Access only its policy does; their account stays)",
      }),
      provider: Schema.optionalKey(ACCOUNT_PROVIDER),
      handle: Schema.optionalKey(
        Schema.Union([Schema.String, Schema.Array(Schema.String).check(Schema.isMinLength(1))]).annotate({
          description:
            "add: login (github) or email (google, sso). For several accounts with the same provider and role, send one array of handles. Check each result for an error.",
        })
      ),
      login: Schema.optionalKey(LOGIN),
      person: Schema.optionalKey(PERSON),
      role: Schema.optionalKey(
        Schema.Literals(USER_ROLES).annotate({
          description: `admin ('${ROLE_LABEL.admin}') or user ('${ROLE_LABEL.user}')`,
        })
      ),
    }),
    result: Schema.Union([
      Schema.Struct({
        results: Schema.Array(Schema.Struct({ handle: Schema.String, ...Added.fields, error: Schema.optionalKey(Schema.String) })),
      }),
      Added,
      UserEntrySchema,
      PersonEntrySchema,
      Schema.Struct({ removed: Schema.Struct({ person: Count }) }),
    ]),
  },
  set_access: {
    name: "set_access",
    ui: "Access (/admin/access): Sign-in (the choice, and the group), and Sharing: Users can share via link, People who aren't signed in can open share links",
    label: "Change who can sign in",
    activity: "changing who can sign in",
    admin: true,
    description: "Sets who can sign in, sets the one group, or turns sharing by link or its signed-out reading on or off.",
    parameters: Schema.Struct({
      action: Schema.Literals(["sign_in", "group", "public", "signed_out"]).annotate({
        description:
          "sign_in (rule: the one rule that lets users in), group (kind, value: the one group, in place of the group before it; no value: no group), public (on: let users share by link), signed_out (on: a share link opens, to view only, for someone who isn't signed in; only while public is on, never behind a gate, and off again at each change of public)",
      }),
      rule: Schema.optionalKey(
        SIGN_IN_RULE.annotate({
          description:
            "sign_in: anyone (any account on an enabled sign-in provider), group (only the group's members) or people (only the listed people: set_user). Admins can always sign in. Not used with single sign-on",
        })
      ),
      kind: Schema.optionalKey(
        Schema.Literals(["workspace", "github_org"]).annotate({
          description: "group: workspace (a Google Workspace domain) or github_org (a GitHub organization)",
        })
      ),
      value: Schema.optionalKey(Schema.String.annotate({ description: "group: the domain or the organization's login" })),
      on: Schema.optionalKey(
        Schema.Boolean.annotate({
          description:
            "public: true lets users share a document by its share link; false deletes every share link. signed_out: true lets someone who isn't signed in view a document by its share link",
        })
      ),
      proceed: PROCEED,
    }),
    result: Schema.Union([
      AccessRuleSchema,
      Schema.Struct({ group: Schema.Null }),
      Schema.Struct({ ...EveryoneSchema.fields, before: Schema.Union([SIGN_IN_RULE, Schema.Boolean]) }),
    ]),
  },
} as const satisfies Record<string, ToolSpec>;
