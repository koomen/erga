// The server's own settings and people, on the admin pages (/admin: each setting is on the page of what it governs): the settings, the API keys and the changelog
// (read; a key is cleared here, and set only on the page), how people sign in (read, switch, clear: an app's values are
// set only on the page), the users, and the access rules. Each needs admin power (`admin`), and the directory checks
// who's asking itself (Users.mustAdmin). Reads stay apart from changes: an app may allow the reads with no prompt.

import {
  ACCESS_LABEL,
  type AccessRule,
  ANYONE_LABEL,
  anyoneValue,
  type ConfigEntry,
  ConfigError,
  type Directory,
  KIND_LABEL,
  type Person,
  ROLE_LABEL,
  roleValue,
  type RuleKind,
  ruleValue,
  type User,
  USERNAME_RULES,
  type UsernameRule,
} from "../directory/index.ts";
import {
  type AuthOps,
  type AuthStatus,
  offboardUser,
  type Provider,
  providerOf,
  PROVIDERS,
  RULE_ENDS,
  usernameFacts,
  type UsernameFacts,
  whyNot,
} from "../identity/index.ts";
import { SSO } from "../../shared/sign-in.ts";
import { ADMIN_TOOL_SPECS } from "../../contracts/tools/index.ts";
import { aboutOf, aboutRead, analytics, analyticsList, isSpan, pageLlmUsage } from "../admin/index.ts";
import { type Caller, iso, type Operation, OperationError, pageLimit, said } from "./operation.ts";

const OAUTH = Object.keys(PROVIDERS) as Provider[];
/** What an agent's question says of it. */
const proceeds = (args: Record<string, unknown>) =>
  args.proceed === true ? ", and let new users choose their usernames if that stops the usernames rule" : "";

/** US dollars to a tenth of a cent. */
const round = (usd: number) => Math.round(usd * 1000) / 1000;

/** An argument an action needs: its value, or a 400 that says which. */
function need<T>(args: Record<string, unknown>, key: string, action: unknown): T {
  if (args[key] == null || args[key] === "") throw new OperationError({ message: `${action} needs ${key}.`, status: 400 });
  return args[key] as T;
}

export const ADMIN_OPERATIONS: Operation[] = [
  // ------------------------------------------------------------ the server's settings and API keys (admins)
  {
    ...ADMIN_TOOL_SPECS.settings,
    run: async (args, { dir, who, platform }) => {
      if (args.changes === true) {
        const { versions, total } = await dir.config.history(who, {
          limit: pageLimit(args.limit, 20, 100),
          ...(args.before != null ? { before: Number(args.before) } : {}),
        });
        return {
          total,
          changes: versions.map((v) => ({ n: v.n, at: iso(v.at), by: v.by, ...(v.via ? { via: v.via } : {}), changes: v.changes })),
        };
      }
      const [settings, keys, use] = await Promise.all([dir.config.list(who), dir.credentials.list(who), pageLlmUsage(dir)]);
      // usernames: the rule that applies now (its condition may hold no more: server/identity/usernames.ts).
      const facts = platform ? await usernameFacts(platform) : null;
      const inEffect = (e: ConfigEntry) => {
        const why = facts && e.key == "usernames" ? whyNot(e.value as UsernameRule, facts) : null;
        return why ? { inEffect: "choose", note: `Not in effect now (${why}): new users choose their usernames.` } : {};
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
        ...(platform ? { about: aboutRead(await aboutOf(platform, who)) } : {}),
      };
    },
  },
  {
    ...ADMIN_TOOL_SPECS.set_setting,
    asks: (args) =>
      args.reset === true
        ? `Put the server's setting ${said(args.key)} back to its default${proceeds(args)}`
        : `Set the server's setting ${said(args.key)} to ${said(args.value)}${proceeds(args)}`,
    run: async (args, caller) => {
      const { dir, who, platform } = caller;
      const key = String(args.key ?? "");
      // Anyone's level and public sharing hold each other (set_access): the directory sets them, a reset too.
      const set = async (value: unknown) => {
        if (key == "usernames") await ruleApplies(platform, value);
        if (key == "anyone_access")
          await keepsUsernames(
            caller,
            args.proceed,
            (f) => ({ ...f, anyone: anyoneValue(value) }),
            () => dir.setAnyone(who, value)
          );
        else if (key == "public_sharing" && typeof value == "boolean") await dir.setPublicSharing(who, value);
        else return dir.config.set(who, key, value);
        return dir.config.entry(key);
      };
      if (args.reset === true) {
        if (key == "anyone_access") {
          const def = (await dir.config.entry(key)).default;
          return entryOf(
            await keepsUsernames(
              caller,
              args.proceed,
              (f) => ({ ...f, anyone: anyoneValue(def) }),
              async () => {
                const entry = await dir.config.reset(who, key);
                if (entry.value == "none" && (await dir.config.get("public_sharing")) && !(await dir.config.entry("public_sharing")).locked)
                  await dir.setPublicSharing(who, false);
                return entry;
              }
            )
          );
        }
        if (key == "public_sharing") {
          const def = (await dir.config.entry(key)).default;
          if (def === true && (await dir.anyone()) == "none") await dir.setPublicSharing(who, true);
        }
        return entryOf(await dir.config.reset(who, key));
      }
      if (args.value === undefined)
        throw new OperationError({ message: "Give the value to set it to, or reset: true to put back its default.", status: 400 });
      try {
        return entryOf(await set(args.value));
      } catch (e) {
        // "48" for 48: a model may send a number as a string.
        if (!(e instanceof ConfigError) || typeof args.value != "string") throw e;
        let parsed: unknown;
        try {
          parsed = JSON.parse(args.value);
        } catch {
          throw e;
        }
        if (typeof parsed == "string") throw e;
        return entryOf(await set(parsed));
      }
    },
  },
  {
    ...ADMIN_TOOL_SPECS.clear_api_key,
    asks: (args) => `Clear the server's API key ${said(args.name)}`,
    run: async (args, { dir, who }) => {
      const c = await dir.credentials.clear(who, String(args.name ?? ""));
      return { cleared: c.name, label: c.label, stored: c.set, workerSecret: c.fallback };
    },
  },

  // ------------------------------------------------------------ sign-in (admins)
  {
    ...ADMIN_TOOL_SPECS.sign_in,
    run: async (_args, caller) => {
      const status = await authOf(caller).status(caller.who);
      if (status.mode == "gate")
        return {
          mode: "gate",
          note: "A gate in front of the server signs each user in, with the organization's sign-in. The deploy sets it: nothing here changes it.",
        };
      return {
        mode: "oauth",
        providersOn: status.providers,
        ...Object.fromEntries(OAUTH.map((id) => [id, signInOf(status.apps[id])])),
        note: "An app's values are pasted only on /admin/auth, never in a conversation.",
      };
    },
  },
  {
    ...ADMIN_TOOL_SPECS.set_sign_in,
    asks: (args) => {
      const provider = PROVIDERS[providerOf(args.provider) ?? OAUTH[0]].label;
      if (args.action == "clear")
        return `Clear the ${provider} sign-in app's values${args.force === true ? ", even if nobody can sign in then" : ""}`;
      if (args.action == "discard") return `Discard the ${provider} sign-in app's new values`;
      return `Turn sign-in with ${provider} ${said(args.action)}${proceeds(args)}`;
    },
    run: async (args, caller) => {
      const provider = providerOf(args.provider);
      if (!provider) throw new OperationError({ message: `provider: ${OAUTH.map((id) => `"${id}"`).join(" or ")}.`, status: 400 });
      const auth = authOf(caller);
      if (args.action == "on" || args.action == "off") {
        const on = args.action == "on";
        return keepsUsernames(
          caller,
          args.proceed,
          // (With a gate in front there is no provider to switch: setProvider refuses.)
          (f) => (f.ways.includes(SSO) ? f : { ...f, ways: OAUTH.filter((p) => (p == provider ? on : f.ways.includes(p))) }),
          async () => ({ providersOn: await auth.setProvider(caller.who, provider, on) })
        );
      }
      if (args.action == "discard") return { provider, ...(await auth.discard(caller.who, provider)) };
      if (args.action == "clear") return { provider, ...(await auth.clear(caller.who, args.force === true, provider)) };
      throw new OperationError({ message: "action: on, off, clear or discard.", status: 400 });
    },
  },

  // ------------------------------------------------------------ the server's people (admins)
  {
    ...ADMIN_TOOL_SPECS.people,
    run: async (_args, { dir, who }) => {
      const [users, people, ids, rules, suggestions, everyone] = await Promise.all([
        dir.users.list(who),
        dir.people.list(who),
        dir.identities.byLogin(),
        dir.rules.list(who),
        dir.rules.suggestions(who),
        everyoneOf(dir),
      ]);
      return {
        users: [
          // (An account with no role of its own came in through a group or Anyone: the page has no row for it either.)
          ...users.flatMap((u) =>
            u.role == "admin" || u.access
              ? [{ ...userOf(u), accounts: (ids.get(u.login) ?? []).map((i) => ({ provider: i.provider, handle: i.handle })) }]
              : []
          ),
          ...people.map(personOf),
        ],
        rules: rules.map(ruleOf),
        suggestions,
        ...everyone,
        note: "Access is the highest of a user's role, every group rule that matches them and Anyone's level; none: they can't sign in. users: only accounts with a role of their own; an account that came in through a group or Anyone isn't listed. waiting: added, not signed in yet (use its id as person). bootstrap: the dev server's own admin (DEV_LOGIN), fixed. Tell the user the labels (roleLabel, accessLabel, anyoneLabel).",
      };
    },
  },
  {
    ...ADMIN_TOOL_SPECS.analytics,
    run: async (args, { dir, who }) => {
      if (args.list === "active" || args.list === "newest")
        return analyticsList(dir, who, args.list, Math.max(0, Number(args.offset) || 0), pageLimit(args.limit, 10, 50));
      return {
        ...(await analytics(dir, who, isSpan(args.days) ? args.days : 30)),
        note: "Days are UTC. Active: opened a document, edited one (a version: a burst of edits), or used a model (their agent, the Document LLM API). Tokens: input and output of every model, by the server's keys or the user's own. Each list's more: true means list with an offset gives the next.",
      };
    },
  },
  {
    ...ADMIN_TOOL_SPECS.set_user,
    asks: (args) => {
      const whom = said(args.handle ?? args.login ?? args.email ?? `person ${args.person}`);
      if (args.action == "add") return `Add the user ${whom} with the role ${said(args.role ?? "none")}`;
      if (args.action == "remove") return `Remove the user ${whom}: their groups decide their access`;
      if (args.action == "offboard") return `Offboard ${whom}: end their sessions, grants, refresh tokens and live sockets`;
      return `Change the role of the user ${whom} to ${said(args.role)}`;
    },
    run: async (args, { dir, who, platform }) => {
      const action = args.action;
      if (action == "add") {
        const r = await dir.addUser(
          who,
          { provider: need(args, "provider", action), handle: need(args, "handle", action) },
          roleValue(need(args, "role", action))
        );
        return {
          ...(r.user ? { user: userOf(r.user) } : {}),
          ...(r.person ? { person: personOf(r.person) } : {}),
          ...(r.note ? { note: r.note } : {}),
        };
      }
      if (action == "role") {
        const role = need(args, "role", action);
        if (args.person != null) return personOf(await dir.people.setRole(who, Number(args.person), roleValue(role)));
        return userOf(await dir.users.setUserRole(who, String(need(args, "login", action)), roleValue(role)));
      }
      if (action == "remove") {
        if (args.person != null) {
          await dir.people.remove(who, Number(args.person));
          return { removed: { person: Number(args.person) } };
        }
        const login = String(need(args, "login", action))
          .trim()
          .toLowerCase();
        await dir.users.remove(who, login);
        return { removed: login, note: "They have no role of their own now: their groups and Anyone's level decide their access." };
      }
      if (action == "offboard") {
        const login = typeof args.login == "string" ? args.login.trim() : undefined;
        const email = typeof args.email == "string" ? args.email.trim() : undefined;
        if (!login && !email) throw new OperationError({ message: "offboard needs login or email.", status: 400 });
        const out = await offboardUser({ directory: dir, grants: platform?.grants }, who, { login, email });
        return {
          offboarded: out.login,
          sessionsEnded: out.sessionsEnded,
          grantsRevoked: out.grantsRevoked,
          waitingRemoved: out.waitingRemoved,
        };
      }
      throw new OperationError({ message: "action: add, role, remove or offboard.", status: 400 });
    },
  },
  {
    ...ADMIN_TOOL_SPECS.set_access,
    asks: (args) => {
      if (args.action == "public") return `Turn public sharing ${args.on ? "on" : "off"} for the whole server`;
      if (args.action == "anyone")
        return `Set what anyone may do on the server to ${said(args.level)}${args.level == "none" ? " (public sharing goes off too)" : ""}${proceeds(args)}`;
      if (args.action == "add") return `Add the access rule ${said(args.kind)} ${said(args.value)}: ${said(args.access)}${proceeds(args)}`;
      if (args.action == "remove") return `Remove the access rule ${said(args.id)}${proceeds(args)}`;
      return `Change the access rule ${said(args.id)} to ${said(args.access)}`;
    },
    run: async (args, caller) => {
      const { dir, who } = caller;
      const action = args.action;
      if (action == "add") {
        const rule = {
          kind: need<RuleKind>(args, "kind", action),
          value: need(args, "value", action),
          access: need(args, "access", action),
        };
        return keepsUsernames(
          caller,
          args.proceed,
          (f) => {
            const value = ruleValue(rule.kind, rule.value);
            return f.rules.some((r) => r.kind == rule.kind && r.value == value)
              ? f
              : { ...f, rules: [...f.rules, { kind: rule.kind, value }] };
          },
          async () => ruleOf(await dir.rules.add(who, rule))
        );
      }
      if (action == "change") {
        const id = Number(need(args, "id", action));
        const before = (await dir.rules.list(who)).find((r) => r.id == id);
        const after = await dir.rules.change(who, id, need(args, "access", action));
        return { rule: ruleOf(after), from: before ? `${before.access} (${ACCESS_LABEL[before.access]})` : null };
      }
      if (action == "remove") {
        const id = Number(need(args, "id", action));
        const before = (await dir.rules.list(who)).find((r) => r.id == id);
        return keepsUsernames(
          caller,
          args.proceed,
          (f) => ({ ...f, rules: f.rules.filter((r) => !(r.kind == before?.kind && r.value == before.value)) }),
          async () => {
            await dir.rules.remove(who, id);
            return { removed: before ? ruleOf(before) : id };
          }
        );
      }
      if (action == "anyone") {
        const before = await dir.anyone(),
          level = need(args, "level", action);
        return keepsUsernames(
          caller,
          args.proceed,
          (f) => ({ ...f, anyone: anyoneValue(level) }),
          async () => {
            await dir.setAnyone(who, level);
            return { ...(await everyoneOf(dir)), before };
          }
        );
      }
      if (action == "public") {
        if (typeof args.on != "boolean") throw new OperationError({ message: "public needs on: true or false.", status: 400 });
        const before = await dir.sharing();
        await dir.setPublicSharing(who, args.on);
        return { ...(await everyoneOf(dir)), before };
      }
      throw new OperationError({ message: "action: add, change, remove, anyone or public.", status: 400 });
    },
  },
];

/** Everyone else, as people and set_access answer: Anyone's level, and whether users may share with anyone with the link now. */
async function everyoneOf(dir: Directory) {
  const [anyone, publicSharing] = await Promise.all([dir.anyone(), dir.sharing()]);
  return { anyone, anyoneLabel: ANYONE_LABEL[anyone], publicSharing };
}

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
    access: r.access,
    accessLabel: ACCESS_LABEL[r.access],
    added: r.created ? iso(r.created) : null,
    addedBy: r.addedBy,
    ...(r.addedVia ? { addedVia: r.addedVia } : {}),
  };
}

function userOf(u: User) {
  const role = u.role == "admin" ? "admin" : u.access;
  return {
    login: u.login,
    name: u.name,
    // (None: an account with no role of its own.)
    ...(role ? { role, roleLabel: ROLE_LABEL[role] } : {}),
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
    waiting: true,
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
async function ruleApplies(platform: Caller["platform"], value: unknown): Promise<void> {
  const rule = typeof value == "string" ? USERNAME_RULES.find((r) => r == value.trim().toLowerCase()) : undefined;
  if (!rule) return;
  if (!platform) throw new OperationError({ message: "This server's sign-in settings aren't reachable from here.", status: 404 });
  const why = whyNot(rule, await usernameFacts(platform));
  if (why) throw new OperationError({ message: `usernames can't be "${rule}" now: ${why}. Nothing changed.`, status: 400 });
}

/**
 * A change to the sign-in or the access (`change`) that would stop the usernames rule that is set: the rule applies
 * now, and not with the facts `after` the change. It is refused (428) with what will happen (RULE_ENDS), until the
 * caller proceeds: then the change is made, and the rule becomes choose. A rule that the deploy locks stays.
 */
async function keepsUsernames<T>(
  caller: Caller,
  proceed: unknown,
  after: (now: UsernameFacts) => UsernameFacts,
  change: () => Promise<T>
): Promise<T> {
  const { dir, who, platform } = caller;
  if (!platform) return change();
  const [entry, now] = await Promise.all([dir.config.entry("usernames"), usernameFacts(platform)]);
  const rule = entry.value as UsernameRule;
  const ends = rule != "choose" && !entry.locked && !whyNot(rule, now) && whyNot(rule, after(now)) ? RULE_ENDS[rule] : null;
  if (ends && proceed !== true) throw new OperationError({ message: ends, status: 428 });
  const done = await change();
  if (ends) await dir.config.set(who, "usernames", "choose");
  return done;
}

function authOf(caller: Caller): AuthOps {
  if (!caller.auth) throw new OperationError({ message: "This server's sign-in settings aren't reachable from here.", status: 404 });
  return caller.auth;
}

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
          updatedBy: s.pending.updatedBy,
          check: s.pendingCheck?.summary,
          lastTest: s.pending.test ?? null,
        }
      : null,
    canKeepValues: s.canStore,
    setupSteps: s.setup,
  };
}
