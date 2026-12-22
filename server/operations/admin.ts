// The server's own settings and people, on the admin pages (/admin: each setting is on the page of what it governs): the settings, the API keys and the changelog
// (read; a key is cleared here, and set only on the page), how people sign in (read, switch, clear: an app's values are
// set only on the page), the users, and who can sign in. Each needs admin power (`admin`), and the directory checks
// who's asking itself (Users.mustAdmin). Reads stay apart from changes: an app may allow the reads with no prompt.

import * as Effect from "effect/Effect";
import {
  CHOOSE_AGENT,
  type AccessRule,
  type ConfigEntry,
  ConfigError,
  type CredentialError,
  type Directory,
  KIND_LABEL,
  type NotAllowed,
  type NotFound,
  organizationOf,
  type Person,
  ROLE_LABEL,
  roleValue,
  type RuleKind,
  ruleValue,
  SIGN_IN_RULES,
  type SignInRule,
  type User,
  USERNAME_RULES,
  type UsernameRule,
} from "../directory/index.ts";
import {
  type AuthError,
  type AuthOps,
  type AuthStatus,
  pendingForSkip,
  skipWarning,
  type Provider,
  providerOf,
  PROVIDERS,
  RULE_ENDS,
  ruleNow,
  usernameFacts,
  type UsernameFacts,
  whyNot,
} from "../identity/index.ts";
import { SSO } from "../../shared/sign-in.ts";
import { ADMIN_TOOL_SPECS, type ToolResult } from "../../contracts/tools/index.ts";
import { aboutOf, aboutRead, analytics, analyticsList, isSpan, pageLlmUsage } from "../admin/index.ts";
import { type Args, byContract, type Caller, iso, OperationError, pageLimit, said } from "./operation.ts";

const OAUTH = Object.keys(PROVIDERS) as Provider[];
/** What an agent's question says of it. */
/** What turning link sharing off does besides, in the question an agent's person is asked: one click does it all. */
const LINKS_GO = ": this deletes every share link";
/** The same for a reset: the default is off, unless the deploy gave another. */
const LINKS_MAY_GO = `: if that turns it off, ${LINKS_GO.slice(2)}`;
/** What another choice of the default agent does besides (connected-agent.ts), in the same question. */
const AGENT_CHANGES =
  ": this ends the default agent's access for everyone who connected it, and an outside agent chosen here may read and edit the documents of each person who connects it";
/** A stricter sign-in rule: where anyone signed in before, a share with "*" was kept and counted for nothing (Directory.org). */
const KEPT_COUNT = ": a share with everyone that a document kept while anyone could sign in counts again";
const proceeds = (args: Record<string, unknown>) =>
  args.proceed === true ? ", and let new users choose their usernames if that stops the usernames rule" : "";

/** US dollars to a tenth of a cent. */
const round = (usd: number) => Math.round(usd * 1000) / 1000;

/** An argument an action needs: its value, or a 400 that says which. */
const need = <T>(args: Args, key: string, action: unknown): Effect.Effect<T, OperationError> =>
  args[key] == null || args[key] === ""
    ? Effect.fail(new OperationError({ message: `${action} needs ${key}.`, status: 400 }))
    : Effect.succeed(args[key] as T);

/**
 * `f` of a value; a text that the setting refuses, and that is the JSON of something else, is tried as that ("48" for
 * 48: a model may send a number as a string). Else the first refusal stays.
 */
const orParsed = <A, E>(value: unknown, f: (value: unknown) => Effect.Effect<A, E>): Effect.Effect<A, E> =>
  Effect.catch(f(value), (e) => {
    if (!(e instanceof ConfigError) || typeof value != "string") return Effect.fail(e);
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      return Effect.fail(e);
    }
    return typeof parsed == "string" ? Effect.fail(e) : f(parsed);
  });

export const ADMIN_OPERATIONS = byContract([
  // ------------------------------------------------------------ the server's settings and API keys (admins)
  {
    ...ADMIN_TOOL_SPECS.settings,
    run: Effect.fnUntraced(function* (args: Args, { dir, who, platform }: Caller): Effect.fn.Return<ToolResult<"settings">, NotAllowed> {
      if (args.changes === true) {
        const { versions, total } = yield* dir.config.history(who, {
          limit: pageLimit(args.limit, 20, 100),
          ...(args.before != null ? { before: Number(args.before) } : {}),
        });
        return {
          total,
          changes: versions.map((v) => ({ n: v.n, at: iso(v.at), by: v.by, ...(v.via ? { via: v.via } : {}), changes: v.changes })),
        };
      }
      const [settings, keys, use] = yield* Effect.all(
        [dir.config.list(who), dir.credentials.list(who), Effect.promise(() => pageLlmUsage(dir))],
        { concurrency: "unbounded" }
      );
      // usernames: the rule that applies now (its condition may hold no more: server/identity/usernames.ts).
      const facts = platform ? yield* Effect.promise(() => usernameFacts(platform)) : null;
      const inEffect = (e: ConfigEntry) => {
        const why = facts && e.key == "usernames" ? whyNot(e.value as UsernameRule, facts) : null;
        const now = why && ruleNow(e.value as UsernameRule, facts!);
        return now
          ? {
              inEffect: now,
              note: `Not in effect now (${why}): new users ${now == "email" ? "get their email prefix" : "choose their usernames"}.`,
            }
          : {};
      };
      return {
        settings: settings.map((e) => ({ ...entryOf(e), ...inEffect(e) })),
        documentLlmApiUsage: {
          thisMonth: {
            since: iso(use.since),
            calls: use.calls,
            inputTokens: use.input,
            outputTokens: use.output,
            costUsd: round(use.cost),
            documents: use.docs.map((d) => ({
              document: d.address ?? d.id,
              ...(d.title ? { title: d.title } : {}),
              calls: d.calls,
              inputTokens: d.input,
              outputTokens: d.output,
              costUsd: round(d.cost),
            })),
          },
          today: { costUsd: round(use.today), limitUsd: use.limit, limitUsed: `${Math.round(use.used * 100)}%` },
          note: "The Document LLM API's calls; a month and a day are UTC, and the cost is an estimate from the tokens.",
        },
        apiKeys: keys.map((c) => ({
          name: c.name,
          label: c.label,
          description: c.description,
          stored: c.set,
          last4: c.last4,
          updated: iso(c.updated),
          updatedBy: c.updatedBy,
          ...(c.updatedVia ? { updatedVia: c.updatedVia } : {}),
          workerSecret: c.fallback,
          ...(c.unreadable
            ? {
                unreadable:
                  "stored, but this server can't open it (encrypted with another server's SECRETS_KEY): an admin must paste it again on /admin/agents",
              }
            : {}),
        })),
        keysNote: "An admin sets or replaces a key only on /admin/agents, never in a conversation.",
        // The version this server runs, as /admin/about shows it.
        ...(platform ? { about: aboutRead(yield* aboutOf(platform, who)) } : {}),
      };
    }),
  },
  {
    ...ADMIN_TOOL_SPECS.test_connection,
    run: Effect.fnUntraced(function* (
      _args: Args,
      { dir, origin, platform }: Caller
    ): Effect.fn.Return<ToolResult<"test_connection">, ConfigError> {
      const entry = yield* dir.config.entry("agent_service_url", { fresh: true });
      const url = String(entry.value);
      if (!url) return { reachable: null, message: "No agent service address is set on /admin/agents." };
      // Settings are writable by agents. The server only contacts origins specified by the deploy.
      const listed = (platform?.oauth?.redirects ?? []).some((uri) => URL.canParse(uri) && new URL(uri).origin === url);
      if (!entry.locked && url !== entry.default && !listed)
        return {
          reachable: null,
          message: "This address was not configured by the deploy. Use Test the connection on /admin/agents to test it from your browser.",
        };
      const response = yield* Effect.promise(() =>
        fetch(url + "/me", {
          headers: origin ? { Origin: origin } : {},
          redirect: "manual",
          signal: AbortSignal.timeout(5000),
        }).catch(() => null)
      );
      if (!response) return { reachable: false, message: "No answer from the agent service." };
      yield* Effect.promise(async () => response.body?.cancel());
      const { status, headers } = response;
      const allowsErga =
        !!origin && headers.get("access-control-allow-origin") === origin && headers.get("access-control-allow-credentials") === "true";
      const result =
        status === 401
          ? "The service requires sign-in."
          : status === 200
            ? "The service answered."
            : "Unexpected HTTP status from the service.";
      return {
        reachable: true,
        status,
        allowsErga,
        message: result + " This test sends no credentials. Check your sign-in on /admin/agents.",
      };
    }),
  },
  {
    ...ADMIN_TOOL_SPECS.set_setting,
    beforeAsk: Effect.fnUntraced(function* (
      args: Args,
      { dir, who }: Caller
    ): Effect.fn.Return<Args, OperationError | ConfigError | NotAllowed> {
      const key = String(args.key);
      if (args.reset !== true && args.value === undefined)
        return yield* new OperationError({ message: "Give a value or reset: true.", status: 400 });
      const given = args.reset === true ? (yield* dir.config.entry(key)).default : args.value;
      const value = yield* orParsed(given, (v) => dir.config.parse(key, v));
      if (key === "agent_daily_tokens" && typeof value === "number") {
        const used = yield* Effect.promise(() => dir.activity.serverTokens(who.login));
        if (used >= value) return { ...args, value, used };
      }
      return { ...args, value };
    }),
    asks: (args) =>
      (args.reset === true
        ? `Put the server's setting ${said(args.key)} back to its default${args.key == "public_sharing" ? LINKS_MAY_GO : ""}${proceeds(args)}`
        : `Set the server's setting ${said(args.key)} to ${said(args.value)}${args.key == "public_sharing" && args.value === false ? LINKS_GO : ""}${proceeds(args)}`) +
      (CHOOSE_AGENT.includes(String(args.key)) ? AGENT_CHANGES : "") +
      (typeof args.used === "number"
        ? `. You've already used ${args.used.toLocaleString("en-US")} tokens on server keys today. Your agent will stop on those keys until midnight UTC.`
        : ""),
    run: Effect.fnUntraced(function* (
      args: Args,
      caller: Caller
    ): Effect.fn.Return<ToolResult<"set_setting">, OperationError | NotAllowed | ConfigError> {
      const { dir, who, platform } = caller;
      const key = String(args.key ?? "");
      const set = Effect.fnUntraced(function* (value: unknown) {
        if (key == "usernames") yield* ruleApplies(platform, value);
        if (key == "signed_out_links") yield* gateReads(caller, value);
        // (As the setting reads it, so no spelling of a rule goes around its guards.)
        const rule = key == "sign_in" && typeof value == "string" ? value.trim().toLowerCase() : null;
        if (!isSignInRule(rule)) return yield* dir.config.set(who, key, value);
        yield* setSignIn(caller, args.proceed, rule);
        return yield* dir.config.entry(key);
      });
      if (args.reset === true) {
        if (key == "sign_in") {
          yield* dir.ownsSignIn();
          const def = (yield* dir.config.entry(key)).default as SignInRule;
          return entryOf(yield* keepsUsernames(caller, args.proceed, (f, rules) => groupNow(def, rules, f), dir.config.reset(who, key)));
        }
        return entryOf(yield* dir.config.reset(who, key));
      }
      if (args.value === undefined)
        return yield* new OperationError({
          message: "Give the value to set it to, or reset: true to put back its default.",
          status: 400,
        });
      return entryOf(yield* orParsed(args.value, set));
    }),
  },
  {
    ...ADMIN_TOOL_SPECS.clear_api_key,
    asks: (args) => `Clear the server's API key ${said(args.name)}`,
    run: Effect.fnUntraced(function* (
      args: Args,
      { dir, who }: Caller
    ): Effect.fn.Return<ToolResult<"clear_api_key">, NotAllowed | CredentialError> {
      const c = yield* dir.credentials.clear(who, String(args.name ?? ""));
      return { cleared: c.name, label: c.label, stored: c.set, workerSecret: c.fallback };
    }),
  },

  // ------------------------------------------------------------ sign-in (admins)
  {
    ...ADMIN_TOOL_SPECS.sign_in,
    run: Effect.fnUntraced(function* (_args: Args, caller: Caller): Effect.fn.Return<ToolResult<"sign_in">, OperationError | NotAllowed> {
      const status = yield* (yield* authOf(caller)).status(caller.who);
      if (status.mode == "gate")
        return {
          mode: "gate",
          note: "A gate in front of the server signs each user in, with the organization's sign-in. The deploy sets it: nothing here changes it.",
        };
      return {
        mode: "oauth",
        providersOn: status.providers,
        github: signInOf(status.apps.github),
        google: signInOf(status.apps.google),
        note: "An app's values are pasted only on /admin/auth, never in a conversation.",
      };
    }),
  },
  {
    ...ADMIN_TOOL_SPECS.set_sign_in,
    beforeAsk: Effect.fnUntraced(function* (args: Args, caller: Caller): Effect.fn.Return<Args, OperationError | NotAllowed | AuthError> {
      if (args.action !== "skip_test") return args;
      const { provider, version } = yield* skipArgs(args);
      const status = yield* (yield* authOf(caller)).status(caller.who);
      if (status.mode !== "oauth") return yield* new OperationError({ message: "This server uses single sign-on.", status: 400 });
      const pending = yield* pendingForSkip(status.apps[provider], version);
      return { ...args, clientId: pending.clientId };
    }),
    asks: (args) => {
      const id = providerOf(args.provider) ?? OAUTH[0];
      const provider = PROVIDERS[id].label;
      if (args.action == "clear")
        return `Clear the ${provider} sign-in app's values${args.force === true ? ", even if nobody can sign in then" : ""}`;
      if (args.action === "skip_test")
        return `Save the ${provider} app (client ID ${said(args.clientId)}) without test sign-in? ${skipWarning(id)}`;
      if (args.action == "discard") return `Discard the ${provider} sign-in app's new values`;
      return `Turn sign-in with ${provider} ${said(args.action)}${proceeds(args)}`;
    },
    run: Effect.fnUntraced(function* (
      args: Args,
      caller: Caller
    ): Effect.fn.Return<ToolResult<"set_sign_in">, OperationError | NotAllowed | ConfigError | AuthError> {
      const provider = providerOf(args.provider);
      if (!provider) return yield* new OperationError({ message: `provider: ${OAUTH.map((id) => `"${id}"`).join(" or ")}.`, status: 400 });
      const auth = yield* authOf(caller);
      if (args.action == "on" || args.action == "off") {
        const on = args.action == "on";
        return yield* keepsUsernames(
          caller,
          args.proceed,
          // (With a gate in front there is no provider to switch: setProvider refuses.)
          (f) => (f.ways.includes(SSO) ? f : { ...f, ways: OAUTH.filter((p) => (p == provider ? on : f.ways.includes(p))) }),
          Effect.map(auth.setProvider(caller.who, provider, on), (providersOn) => ({ providersOn }))
        );
      }
      if (args.action === "skip_test")
        return { provider, ...(yield* auth.skipTest(caller.who, provider, (yield* skipArgs(args)).version)) };
      if (args.action == "discard") return { provider, ...(yield* auth.discard(caller.who, provider)) };
      if (args.action == "clear") return { provider, ...(yield* auth.clear(caller.who, args.force === true, provider)) };
      return yield* new OperationError({ message: "action: on, off, clear, discard or skip_test.", status: 400 });
    }),
  },

  // ------------------------------------------------------------ the server's people (admins)
  {
    ...ADMIN_TOOL_SPECS.people,
    run: Effect.fnUntraced(function* (_args: Args, { dir, who }: Caller): Effect.fn.Return<ToolResult<"people">, NotAllowed> {
      const [users, people, ids, rules, suggestions, everyone, shareLinks] = yield* Effect.all(
        [
          dir.users.list(who),
          dir.people.list(who),
          Effect.promise(() => dir.identities.byLogin()),
          dir.rules.list(who),
          dir.rules.suggestions(who),
          everyoneOf(dir),
          Effect.promise(() => dir.links.count()),
        ],
        { concurrency: "unbounded" }
      );
      return {
        users: [
          // (An account with no explicit access came in through a group, open sign-in or SSO: the page has no row for it either.)
          ...users.flatMap((u) =>
            u.role == "admin" || u.access
              ? [{ ...userOf(u), accounts: (ids.get(u.login) ?? []).map((i) => ({ provider: i.provider, handle: i.handle })) }]
              : []
          ),
          ...people.map(personOf),
        ],
        group: rules[0] ? ruleOf(rules[0]) : null,
        suggestions,
        ...everyone,
        // (How many documents have a share link: what link sharing turned off would delete.)
        shareLinks,
        note: "On the server every person is an admin or a user; each document's own shares decide what they can do on it. signIn is the one rule that lets users in: anyone, group (only the members of group) or people (only the users listed here). Admins can always sign in. users: the admins and the people an admin listed; an account that came in through the group, while anyone signs in, or by single sign-on isn't listed. waiting: added, not signed in yet (use its id as person). bootstrap: the dev server's own admin (DEV_LOGIN), fixed. Tell the user the role labels (Admin, User).",
      };
    }),
  },
  {
    ...ADMIN_TOOL_SPECS.analytics,
    run: Effect.fnUntraced(function* (args: Args, { dir, who }: Caller): Effect.fn.Return<ToolResult<"analytics">, NotAllowed> {
      if (args.list === "active" || args.list === "newest")
        return yield* analyticsList(dir, who, args.list, Math.max(0, Number(args.offset) || 0), pageLimit(args.limit, 10, 50));
      return {
        ...(yield* analytics(dir, who, isSpan(args.days) ? args.days : 30)),
        note: "Days are UTC. Active: opened a document, edited one (a version: a burst of edits), or used a model (their agent, the Document LLM API). Tokens: input and output of every model, by the server's keys or the user's own. Each list's more: true means list with an offset gives the next. mergeFallbacks: each day's documents (by id) where a page's tab put what it typed off the network in by a plain merge because the merge failed; n: how many tabs.",
      };
    }),
  },
  {
    ...ADMIN_TOOL_SPECS.set_user,
    beforeAsk: Effect.fnUntraced(function* (args: Args, { dir }: Caller): Effect.fn.Return<Args, OperationError> {
      const { action, person } = args;
      if (action !== "remove") yield* need(args, "role", action);
      if (action === "add") {
        yield* need(args, "provider", action);
        yield* need(args, "handle", action);
        return args;
      }
      if (args.handle != null || (person != null && args.login != null))
        return yield* new OperationError({ message: "Name just one login or waiting person.", status: 400 });
      if (person == null) {
        yield* need(args, "login", action);
        return args;
      }
      const invite = yield* Effect.promise(() => dir.people.get(Number(person)));
      if (!invite) return yield* new OperationError({ message: "That invitation no longer waits. Read people again.", status: 404 });
      return { ...args, handle: invite.handle };
    }),
    asks: (args) => {
      if (args.action == "add" && Array.isArray(args.handle))
        return `Add ${args.handle.length} users with the role ${said(args.role)}: ${args.handle.join(", ")}`;
      const whom = said(args.handle ?? args.login ?? `person ${args.person}`);
      if (args.action == "add") return `Add the user ${whom} with the role ${said(args.role ?? "none")}`;
      if (args.action == "remove")
        return args.person != null ? `Remove the waiting invite ${whom}` : `Take the user ${whom} off the list of people who can sign in`;
      return `Change the role of the user ${whom} to ${said(args.role)}`;
    },
    run: Effect.fnUntraced(function* (
      args: Args,
      { dir, who }: Caller
    ): Effect.fn.Return<ToolResult<"set_user">, OperationError | NotAllowed | NotFound> {
      const action = args.action;
      if (action == "add") {
        const provider = yield* need(args, "provider", action);
        const handles = yield* need<string | string[]>(args, "handle", action);
        const role = yield* roleValue(yield* need(args, "role", action));
        const add = (handle: string) =>
          Effect.map(dir.people.addUser(who, { provider, handle }, role), (r) => ({
            ...(r.user ? { user: userOf(r.user) } : {}),
            ...(r.person ? { person: personOf(r.person) } : {}),
            ...(r.note ? { note: r.note } : {}),
          }));
        if (!Array.isArray(handles)) return yield* add(handles);
        const results = [];
        for (const handle of handles)
          results.push({
            handle,
            ...(yield* Effect.catchTag(add(handle), "NotAllowed", (e) => Effect.succeed({ error: e.message }))),
          });
        return { results };
      }
      if (action == "role") {
        const role = yield* need(args, "role", action);
        if (args.person != null) return personOf(yield* dir.people.setRole(who, Number(args.person), yield* roleValue(role)));
        return userOf(yield* dir.users.setRole(who, String(yield* need(args, "login", action)), yield* roleValue(role)));
      }
      if (action == "remove") {
        if (args.login != null) return userOf(yield* dir.users.unlist(who, String(args.login)));
        const person = Number(yield* need(args, "person", action));
        yield* dir.people.remove(who, person);
        return { removed: { person } };
      }
      return yield* new OperationError({ message: "action: add, role or remove.", status: 400 });
    }),
  },
  {
    ...ADMIN_TOOL_SPECS.set_access,
    beforeAsk: Effect.fnUntraced(function* (args: Args): Effect.fn.Return<Args, OperationError | NotAllowed> {
      const action = args.action;
      if (action === "public" || action === "signed_out") yield* need(args, "on", action);
      if (action === "sign_in") yield* need(args, "rule", action);
      if (action === "group" && args.value) yield* ruleValue(yield* need<RuleKind>(args, "kind", action), args.value);
      return args;
    }),
    asks: (args) => {
      if (args.action == "public") return `Turn link sharing ${args.on ? "on" : "off"} for the whole server${args.on ? "" : LINKS_GO}`;
      if (args.action == "signed_out")
        return args.on
          ? "Let people who aren't signed in view each document that has a share link, with the link"
          : "Stop people who aren't signed in from opening share links";
      if (args.action == "sign_in")
        return `Let ${SIGN_IN_ASKS[args.rule as SignInRule] ?? said(args.rule)} sign in to the server${args.rule == "group" || args.rule == "people" ? KEPT_COUNT : ""}${proceeds(args)}`;
      if (!args.value) return `Take away the group whose members can sign in${proceeds(args)}`;
      return `Make ${said(args.kind)} ${said(args.value)} the group whose members can sign in${proceeds(args)}`;
    },
    run: Effect.fnUntraced(function* (
      args: Args,
      caller: Caller
    ): Effect.fn.Return<ToolResult<"set_access">, OperationError | NotAllowed | ConfigError> {
      const { dir, who } = caller;
      const action = args.action;
      if (action == "group") {
        yield* dir.ownsSignIn();
        // No value: no group.
        if (args.value == null || String(args.value).trim() == "")
          return yield* keepsUsernames(
            caller,
            args.proceed,
            (f) => ({ ...f, group: null }),
            Effect.as(dir.rules.clear(who), { group: null })
          );
        const kind = yield* need<RuleKind>(args, "kind", action);
        const value = yield* ruleValue(kind, yield* need(args, "value", action));
        const rule = yield* Effect.promise(() => dir.signIn());
        return yield* keepsUsernames(
          caller,
          args.proceed,
          (f) => groupNow(rule, [{ kind, value }], f),
          Effect.map(dir.rules.set(who, { kind, value }), ruleOf)
        );
      }
      if (action == "sign_in") {
        const rule = yield* need(args, "rule", action);
        if (!isSignInRule(rule)) return yield* new OperationError({ message: `rule: ${SIGN_IN_RULES.join(", ")}.`, status: 400 });
        const before = yield* Effect.promise(() => dir.signIn());
        yield* setSignIn(caller, args.proceed, rule);
        return { ...(yield* everyoneOf(dir)), before };
      }
      if (action == "public") {
        if (typeof args.on != "boolean") return yield* new OperationError({ message: "public needs on: true or false.", status: 400 });
        const before = yield* Effect.promise(() => dir.sharing());
        yield* dir.setPublicSharing(who, args.on);
        return { ...(yield* everyoneOf(dir)), before };
      }
      if (action == "signed_out") {
        if (typeof args.on != "boolean") return yield* new OperationError({ message: "signed_out needs on: true or false.", status: 400 });
        yield* gateReads(caller, args.on);
        const before = yield* Effect.promise(() => dir.signedOutLinks());
        yield* dir.config.set(who, "signed_out_links", args.on);
        return { ...(yield* everyoneOf(dir)), before };
      }
      return yield* new OperationError({ message: "action: sign_in, group, public or signed_out.", status: 400 });
    }),
  },
]);

/**
 * The server's own rules, as people and set_access answer: who can sign in, whether users may share by link now,
 * whether a share link opens for someone who isn't signed in, and the organization a share with everyone is with.
 */
const everyoneOf = (dir: Directory) =>
  Effect.promise(async () => {
    const [signIn, publicSharing, signedOutLinks, organization] = await Promise.all([
      dir.signIn(),
      dir.sharing(),
      dir.signedOutLinks(),
      organizationOf(dir),
    ]);
    return { signIn, publicSharing, signedOutLinks, organization };
  });

/** With single sign-on nobody reaches a document before they sign in: reading by a link signed out can't be turned on there. */
const gateReads = (caller: Caller, on: unknown): Effect.Effect<void, OperationError> =>
  on === true && caller.dir.sso
    ? Effect.fail(
        new OperationError({
          message: "With single sign-on, nobody opens a document before they sign in. Nothing changed.",
          status: 409,
        })
      )
    : Effect.void;

const isSignInRule = (v: unknown): v is SignInRule => (SIGN_IN_RULES as readonly unknown[]).includes(v);
/** Whom each rule lets in, in an agent's question. */
const SIGN_IN_ASKS: Record<SignInRule, string> = {
  anyone: "anyone",
  group: "only the members of the group",
  people: "only the listed people",
};

/** The usernames rule's facts with the sign-in rule `rule`: the group counts only while it decides. */
const groupNow = (rule: SignInRule, rules: Pick<AccessRule, "kind" | "value">[], f: UsernameFacts): UsernameFacts => ({
  ...f,
  group: (rule == "group" && rules[0]) || null,
});

/** Sets who can sign in; a change that stops the usernames rule that is set asks first (keepsUsernames). */
const setSignIn = (caller: Caller, proceed: unknown, rule: SignInRule) =>
  keepsUsernames(caller, proceed, (f, rules) => groupNow(rule, rules, f), caller.dir.setSignIn(caller.who, rule));

function entryOf(e: ConfigEntry) {
  const locked = e.locked;
  return {
    key: e.key,
    ...(e.label ? { label: e.label } : {}),
    ...(e.description ? { description: e.description } : {}),
    ...(e.values ? { values: e.values } : {}),
    value: e.value,
    default: e.default,
    source: e.source,
    locked,
    ...(locked ? { deployed: e.deployed, note: "Locked by the deploy (its SERVER_CONFIG): it can't be changed here." } : {}),
    updated: iso(e.updated),
    updatedBy: e.updatedBy,
    ...(e.updatedVia ? { updatedVia: e.updatedVia } : {}),
  };
}

function ruleOf(r: AccessRule) {
  return {
    id: r.id,
    who: `${KIND_LABEL[r.kind]}: ${r.value}`,
    kind: r.kind,
    value: r.value,
    added: r.created ? iso(r.created) : null,
    addedBy: r.addedBy,
    ...(r.addedVia ? { addedVia: r.addedVia } : {}),
  };
}

function userOf(u: User) {
  return {
    login: u.login,
    name: u.name,
    role: u.role,
    roleLabel: ROLE_LABEL[u.role],
    bootstrap: u.bootstrap,
    added: u.created ? iso(u.created) : null,
    addedBy: u.addedBy,
    ...(u.addedVia ? { addedVia: u.addedVia } : {}),
    lastSeen: iso(u.lastSeen),
  };
}

function personOf(p: Person) {
  return {
    person: p.id,
    waiting: true as const,
    provider: p.provider,
    handle: p.handle,
    role: p.role,
    roleLabel: ROLE_LABEL[p.role],
    added: iso(p.created),
    addedBy: p.addedBy,
    ...(p.addedVia ? { addedVia: p.addedVia } : {}),
  };
}

/** Sign-in's settings, where this agent has them. */
/**
 * usernames: a rule is set only while its condition holds (server/identity/usernames.ts); else a 400 that says what
 * fails now. (A value that is no rule: the setting refuses it.)
 */
const ruleApplies = Effect.fnUntraced(function* (platform: Caller["platform"], value: unknown): Effect.fn.Return<void, OperationError> {
  const rule = typeof value == "string" ? USERNAME_RULES.find((r) => r == value.trim().toLowerCase()) : undefined;
  if (!rule) return;
  if (!platform) return yield* new OperationError({ message: "This server's sign-in settings aren't reachable from here.", status: 404 });
  const why = whyNot(rule, yield* Effect.promise(() => usernameFacts(platform)));
  if (why) return yield* new OperationError({ message: `usernames can't be "${rule}" now: ${why}. Nothing changed.`, status: 400 });
});

/**
 * A change to the sign-in or the access (`change`) that would stop the usernames rule that is set: the rule applies
 * now, and not with the facts `after` the change. It is refused (428) with what will happen (RULE_ENDS), until the
 * caller proceeds: then the change is made, and the rule becomes choose. A rule that the deploy locks stays.
 */
const keepsUsernames = Effect.fnUntraced(function* <T, E>(
  caller: Caller,
  proceed: unknown,
  after: (now: UsernameFacts, rules: AccessRule[]) => UsernameFacts,
  change: Effect.Effect<T, E>
): Effect.fn.Return<T, E | OperationError | NotAllowed | ConfigError> {
  const { dir, who, platform } = caller;
  if (!platform) return yield* change;
  const [entry, now, rules] = yield* Effect.all(
    [dir.config.entry("usernames"), Effect.promise(() => usernameFacts(platform)), Effect.promise(() => dir.rules.all())],
    { concurrency: "unbounded" }
  );
  const rule = entry.value as UsernameRule;
  const ends = rule != "choose" && !entry.locked && !whyNot(rule, now) && whyNot(rule, after(now, rules)) ? RULE_ENDS[rule] : null;
  if (ends && proceed !== true) return yield* new OperationError({ message: ends, status: 428 });
  const done = yield* change;
  if (ends) yield* dir.config.set(who, "usernames", "choose");
  return done;
});

function skipArgs(args: Args): Effect.Effect<{ provider: Provider; version: number }, OperationError> {
  const provider = providerOf(args.provider);
  return !provider || typeof args.pendingVersion !== "number" || !Number.isSafeInteger(args.pendingVersion)
    ? Effect.fail(
        new OperationError({
          message: "Read sign_in and supply the provider and pendingVersion from waitingForTestSignIn.",
          status: 400,
        })
      )
    : Effect.succeed({ provider, version: args.pendingVersion });
}

const authOf = (caller: Caller): Effect.Effect<AuthOps, OperationError> =>
  caller.auth
    ? Effect.succeed(caller.auth)
    : Effect.fail(new OperationError({ message: "This server's sign-in settings aren't reachable from here.", status: 404 }));

/** A server's sign-in, as an agent reads it: never a secret. */
function signInOf(s: AuthStatus) {
  return {
    origin: s.origin,
    provider: s.provider,
    state: s.check.state,
    summary: s.check.summary,
    reasons: s.check.reasons,
    clientId: s.inUse.clientId,
    clientIdFrom: s.inUse.source == "page" ? "/admin/auth" : "the deploy",
    secretSet: s.inUse.secretSet,
    homepageUrl: s.homepageUrl,
    callbackUrl: s.callbackUrl,
    localDevelopment: s.dev || undefined,
    deploy: { clientId: s.deploy.clientId, secretSet: s.deploy.secretSet },
    setOnPage: s.page
      ? {
          clientId: s.page.clientId,
          updated: iso(s.page.updated),
          updatedBy: s.page.updatedBy,
          ...(s.page.updatedVia ? { updatedVia: s.page.updatedVia } : {}),
        }
      : null,
    waitingForTestSignIn: s.pending
      ? {
          clientId: s.pending.clientId,
          updated: iso(s.pending.updated),
          pendingVersion: s.pending.updated,
          skipTestBlocked: s.skipTestBlocked,
          updatedBy: s.pending.updatedBy,
          check: s.pendingCheck?.summary,
          lastTest: s.pending.test ?? null,
        }
      : null,
    canKeepValues: s.canStore,
    setupSteps: s.setup,
  };
}
