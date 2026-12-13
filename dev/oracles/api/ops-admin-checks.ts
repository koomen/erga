// Deep behavioral checks for server/operations/admin.ts wired into ops-admin-comments-laws.ts: settings and
// set_setting. Those of sign_in, people, set_user and set_access are in ops-admin-people-checks.ts.

import * as Effect from "effect/Effect";
import { Directory } from "../../../server/directory/index.ts";
import { RULE_ENDS, type AuthStatus } from "../../../server/identity/index.ts";
import { ADMIN_OPERATIONS } from "../../../server/operations/admin.ts";
import { OperationError, runOperation, type Caller, type Operation } from "../../../server/operations/operation.ts";
import { ROOT, server } from "../../../tests/helpers/app.ts";
import { disposeServer } from "./fixtures.ts";

export const adminOp = (name: string): Operation => {
  const found = ADMIN_OPERATIONS.find((o) => o.name === name);
  if (!found) throw new Error(`missing admin op ${name}`);
  return found;
};

export async function safe(
  fn: () => Promise<unknown>
): Promise<{ ok: true; value: unknown } | { ok: false; status: number | null; message: string; err: unknown }> {
  try {
    return { ok: true, value: await fn() };
  } catch (err) {
    if (err instanceof OperationError) return { ok: false, status: err.status, message: err.message, err };
    return { ok: false, status: null, message: err instanceof Error ? err.message : String(err), err };
  }
}

export function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

export const askText = (op: Operation, args: Record<string, unknown>): string => String(op.asks!(args) ?? "");

export function makeAuthStatus(
  provider: "github" | "google",
  opts: {
    source?: "page" | "deploy";
    dev?: boolean;
    withPage?: boolean;
    withPageVia?: boolean;
    withPending?: boolean;
    withTest?: boolean;
  } = {}
): AuthStatus {
  return {
    origin: ROOT,
    provider,
    check: { state: "ok", summary: `${provider} ready`, reasons: ["configured"] },
    inUse: { clientId: `cid-${provider}`, source: opts.source ?? "deploy", secretSet: true },
    homepageUrl: `${ROOT}/`,
    callbackUrl: `${ROOT}/auth/${provider}/callback`,
    dev: opts.dev ?? false,
    deploy: { clientId: `dep-${provider}`, secretSet: true },
    page: opts.withPage
      ? {
          clientId: `page-${provider}`,
          updated: 1_700_000_000_000,
          updatedBy: "ada",
          updatedVia: opts.withPageVia ? "web" : null,
        }
      : null,
    pending: opts.withPending
      ? {
          clientId: `pend-${provider}`,
          updated: 1_700_000_100_000,
          updatedBy: "ada",
          ...(opts.withTest ? { test: { ok: true, at: 1_700_000_200_000, detail: "passed" } } : {}),
        }
      : null,
    skipTestBlocked: null,
    pendingCheck: opts.withPending ? { state: "ok", summary: "pending ready", reasons: [] } : null,
    canStore: true,
    setup: ["step-1"],
  } as unknown as AuthStatus;
}

export async function runAdminSettingsDeepChecks(): Promise<void> {
  // 1. settings: changes pagination (with/without before, via present/absent), documentLlmApiUsage rounding & docs, apiKeys (updatedVia & unreadable), usernames inEffect, about present vs omitted
  const s = server();
  try {
    await s.dir.users.signedIn("ada", "Ada", { create: true });
    await Effect.runPromise(s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin"));
    const doc = (await s.dir.add({ id: "llm11111", owner: "ada", title: "Usage Doc", slug: "usage-doc", created: 1000 })).doc;

    const adaWeb: Caller = { dir: s.dir, who: { login: "ada", admin: true }, name: "Ada", origin: ROOT, platform: s.platform };
    const adaMcp: Caller = { dir: s.dir, who: { login: "ada", admin: true, via: "mcp" }, name: "Ada", origin: ROOT, platform: s.platform };

    // The role cached by one session can outlive a change made on another instance.
    const other = new Directory(s.sql);
    assert(await other.users.isAdmin("ada"), "prime the other instance's admin cache");
    for (const role of ["user", "admin"] as const) {
      await Effect.runPromise(s.dir.users.setRole({ login: "tester", admin: true }, "ada", role));
      assert((await other.users.isAdmin("ada", { fresh: true })) === (role === "admin"), "a fresh role check sees " + role);
      assert((await other.users.isAdmin("ada")) === (role === "admin"), "the following tool check sees " + role);
    }

    // Record config changes with and without via
    await runOperation(adminOp("set_setting"), { key: "feedback", value: false }, adaWeb);
    await runOperation(adminOp("set_setting"), { key: "feedback", value: true }, adaMcp);

    const histAll = (await runOperation(adminOp("settings"), { changes: true, limit: 10 }, adaWeb)) as {
      total: number;
      changes: { n: number; at: string; by: string; via?: string; changes: unknown }[];
    };
    assert(histAll.total >= 2 && histAll.changes.length >= 2, "settings changes total");
    const newest = histAll.changes[0]!;
    assert(newest.via === "mcp" && "via" in newest, "newest change has via");
    assert(typeof newest.at === "string" && newest.at.endsWith("Z"), "newest change ISO at");
    const older = histAll.changes[1]!;
    assert(!("via" in older), "older change omits via");

    const histBefore = (await runOperation(adminOp("settings"), { changes: true, before: newest.n, limit: 10 }, adaWeb)) as {
      changes: { n: number }[];
    };
    assert(histBefore.changes.every((c) => c.n < newest.n) && histBefore.changes.length >= 1, "settings changes before filter");

    // Populate pageLlm usage directly via dir.pageLlm mock + credentials mock for unreadable & updatedVia + locked setting
    const baseEntries = await Effect.runPromise(s.dir.config.list(adaWeb.who));
    const lockedEntry = {
      ...baseEntries.find((e) => e.key === "feedback")!,
      locked: true,
      deployed: true,
      label: "Feedback Label",
      description: "Feedback Desc",
      values: undefined,
      updatedVia: "mcp",
    };
    const usernamesEntry = {
      ...baseEntries.find((e) => e.key === "usernames")!,
      value: "email",
      values: ["choose", "github", "email"],
      label: "",
      description: "",
      updatedVia: null,
    };
    const customDir = Object.assign(Object.create(Object.getPrototypeOf(s.dir)), s.dir, {
      config: Object.assign(Object.create(Object.getPrototypeOf(s.dir.config)), s.dir.config, {
        list: () => Effect.succeed([lockedEntry, usernamesEntry]),
        get: async (k: string) => (k === "document_llm_daily_usd" ? 0.5 : s.dir.config.get(k as never)),
      }),
      credentials: Object.assign(Object.create(Object.getPrototypeOf(s.dir.credentials)), s.dir.credentials, {
        list: () =>
          Effect.sync(() => [
            {
              name: "anthropic",
              label: "Anthropic",
              description: "Claude key",
              set: true,
              last4: "1234",
              updated: 1_700_000_000_000,
              updatedBy: "ada",
              updatedVia: "web",
              fallback: false,
              unreadable: true,
            },
            {
              name: "openai",
              label: "OpenAI",
              description: "GPT key",
              set: false,
              last4: null,
              updated: null,
              updatedBy: null,
              updatedVia: null,
              fallback: true,
              unreadable: false,
            },
          ]),
      }),
      pageLlm: {
        usedSince: async (since: number) => ({
          since,
          calls: 3,
          input: 1200,
          output: 400,
          cost: 0.1236,
          docs: [
            { docId: doc.id, calls: 2, input: 1000, output: 300, cost: 0.1006 },
            { docId: "gone9999", calls: 1, input: 200, output: 100, cost: 0.0234 },
          ],
        }),
      },
    }) as Directory;

    // Platform with GitHub only so usernames="email" triggers inEffect: "choose" + note
    const ghPlatform = {
      ...s.platform,
      directory: s.dir,
      signIn: {
        mode: "oauth" as const,
        providers: { github: { id: "g", secret: "s" }, google: null },
        origins: {},
      },
    };
    const full = (await runOperation(
      adminOp("settings"),
      {},
      { ...adaWeb, dir: customDir, platform: ghPlatform as unknown as Caller["platform"] }
    )) as {
      settings: Record<string, unknown>[];
      documentLlmApiUsage: {
        thisMonth: { costUsd: number; calls: number; inputTokens: number; outputTokens: number; documents: Record<string, unknown>[] };
        today: { costUsd: number; limitUsd: number; limitUsed: string };
        note: string;
      };
      apiKeys: Record<string, unknown>[];
      keysNote: string;
      about?: unknown;
    };

    const sFeedback = full.settings.find((x) => x.key === "feedback")!;
    assert(sFeedback.label === "Feedback Label" && sFeedback.description === "Feedback Desc", "entryOf label/description");
    assert(!("values" in sFeedback), "entryOf omits absent values");
    assert(sFeedback.locked === true && sFeedback.deployed === true && String(sFeedback.note).includes("SERVER_CONFIG"), "entryOf locked");
    assert(sFeedback.updatedVia === "mcp", "entryOf updatedVia present");
    assert(!("inEffect" in sFeedback), "inEffect only on usernames");

    const sUsernames = full.settings.find((x) => x.key === "usernames")!;
    assert(!("label" in sUsernames) && !("description" in sUsernames), "entryOf omits empty label/description");
    assert(Array.isArray(sUsernames.values) && sUsernames.values.length === 3, "entryOf values present");
    assert(!("deployed" in sUsernames) && !("updatedVia" in sUsernames), "entryOf omits unlocked deployed & null updatedVia");
    assert(sUsernames.inEffect === "choose" && String(sUsernames.note).includes("Not in effect now"), "usernames inEffect note");

    assert(
      full.documentLlmApiUsage.thisMonth.costUsd === 0.124,
      `expected rounded 0.124, got ${full.documentLlmApiUsage.thisMonth.costUsd}`
    );
    assert(full.documentLlmApiUsage.today.costUsd === 0.124 && full.documentLlmApiUsage.today.limitUsd === 0.5, "today usage");
    assert(full.documentLlmApiUsage.today.limitUsed === "25%", `expected 25%, got ${full.documentLlmApiUsage.today.limitUsed}`);
    assert(full.documentLlmApiUsage.note.includes("Document LLM API"), "usage note non-empty");
    const docKnown = full.documentLlmApiUsage.thisMonth.documents[0]!;
    const docGone = full.documentLlmApiUsage.thisMonth.documents[1]!;
    assert(docKnown.document === "/ada/usage-doc" && docKnown.title === "Usage Doc" && docKnown.costUsd === 0.101, "known doc usage");
    assert(docGone.document === "gone9999" && !("title" in docGone) && docGone.costUsd === 0.023, "deleted doc fallback id & no title");

    const kAnthropic = full.apiKeys[0]!;
    const kOpenai = full.apiKeys[1]!;
    assert(kAnthropic.updatedVia === "web" && String(kAnthropic.unreadable).includes("SECRETS_KEY"), "apiKey updatedVia & unreadable");
    assert(
      !("updatedVia" in kOpenai) && !("unreadable" in kOpenai) && kOpenai.workerSecret === true,
      "apiKey omits absent updatedVia/unreadable"
    );
    assert(full.keysNote.includes("/admin/agents"), "keysNote present");
    assert(Boolean(full.about), "about present when platform given");

    // Without platform: about omitted and usernames has no inEffect
    const noPlat = (await runOperation(adminOp("settings"), {}, { ...adaWeb, dir: customDir, platform: undefined })) as {
      settings: Record<string, unknown>[];
      about?: unknown;
    };
    assert(!("about" in noPlat), "about omitted without platform");
    const noPlatUser = noPlat.settings.find((x) => x.key === "usernames")!;
    assert(!("inEffect" in noPlatUser), "no inEffect without platform");

    // Only a redirect on the exact service origin authorizes a server-side connection check.
    const service = "https://agent.example.com";
    await Effect.runPromise(s.dir.config.set(adaWeb.who, "agent_service_url", service));
    const net = globalThis.fetch;
    const fetched: string[] = [];
    try {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        fetched.push(input instanceof Request ? input.url : String(input));
        return new Response(null, { status: 401 });
      }) as typeof fetch;
      const test = async (redirects: string[], trustedRedirects: string[]) =>
        (await runOperation(
          adminOp("test_connection"),
          {},
          {
            ...adaWeb,
            platform: { ...s.platform, oauth: { redirects, trustedRedirects, privateHost: null } },
          }
        )) as { reachable: boolean | null };
      const wrong = await test(
        [service + ".other.example.com/callback"],
        [service + ":8443/callback", "http://agent.example.com/callback"]
      );
      assert(wrong.reachable === null && fetched.length === 0, "unrelated redirects authorize no fetch");
      for (const trusted of [false, true]) {
        const urls = [service + "/callback"];
        const ok = await test(trusted ? [] : urls, trusted ? urls : []);
        assert(ok.reachable === true, "a redirect on the configured origin authorizes the check");
      }
      assert(fetched.join(",") === [service + "/me", service + "/me"].join(","), "only the service identity endpoint was tested");
    } finally {
      globalThis.fetch = net;
    }

    // settings changes: 100 of them at most, whatever is asked.
    for (let i = 0; i < 100; i++) await runOperation(adminOp("set_setting"), { key: "feedback", value: i % 2 == 1 }, adaWeb);
    const histMost = (await runOperation(adminOp("settings"), { changes: true, limit: 5000 }, adaWeb)) as {
      total: number;
      changes: unknown[];
    };
    assert(
      histMost.total > 100 && histMost.changes.length === 100,
      `settings changes lists 100 at most (${histMost.changes.length} of ${histMost.total})`
    );
  } finally {
    await disposeServer(s);
  }
}

export async function runAdminSetSettingAndUsernamesChecks(): Promise<void> {
  // 2. set_setting: asks(), missing key, usernames ruleApplies, keepsUsernames (428 / proceed / locked / already-unmet / reset default true vs false), JSON parse retry & non-string/invalid/string-parsed guards, clear_api_key
  const setOp = adminOp("set_setting");
  assert(askText(setOp, { key: "feedback", reset: true }).includes("back to its default"), "set_setting asks reset");
  assert(!askText(setOp, { key: "feedback", reset: true }).includes("usernames rule"), "set_setting asks no proceed");
  assert(askText(setOp, { key: "sign_in", reset: true, proceed: true }).includes("usernames rule"), "set_setting asks reset+proceed");
  assert(askText(setOp, { key: "feedback", value: false }) == "Set the server's setting feedback to false", "set_setting asks set");
  // Turning public sharing off deletes every share link at one click: the question says so (and only that one).
  assert(
    askText(setOp, { key: "public_sharing", value: false }) ==
      "Set the server's setting public_sharing to false: this deletes every share link",
    "set_setting says that the links go"
  );
  assert(askText(setOp, { key: "public_sharing", value: true }) == "Set the server's setting public_sharing to true", "not for on");
  assert(askText(setOp, { key: "sign_in", value: "anyone", proceed: true }).includes("usernames rule"), "set_setting asks set+proceed");

  const clearOp = adminOp("clear_api_key");
  assert(askText(clearOp, { name: "anthropic" }).includes("anthropic"), "clear_api_key asks");

  const s = server();
  try {
    await s.dir.users.signedIn("ada", "Ada", { create: true });
    await Effect.runPromise(s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin"));

    // Configure Google-only OAuth (via platform.own "auth:providers") + the one group, a Workspace, + sign_in=group so usernames="email" applies
    await s.platform.own.put("auth:providers", { github: false, google: true });
    await Effect.runPromise(s.dir.rules.set({ login: "ada", admin: true }, { kind: "workspace", value: "example.com" }));
    const googleOnlyPlatform = {
      ...s.platform,
      directory: s.dir,
    } as unknown as Caller["platform"];

    const ada: Caller = { dir: s.dir, who: { login: "ada", admin: true }, name: "Ada", origin: ROOT, platform: googleOnlyPlatform };

    // Missing key defaults to "" -> ConfigError (not crash)
    const noKey = await safe(() => runOperation(setOp, { value: true }, ada));
    assert(!noKey.ok, "missing key fails");

    // Missing value exact 400 message
    const noVal = await safe(() => runOperation(setOp, { key: "feedback" }, ada));
    assert(!noVal.ok && noVal.status === 400 && noVal.message.includes("reset: true"), "missing value exact 400");

    // ruleApplies: !platform -> 404 for valid rule
    const noPlatRule = await safe(() => runOperation(setOp, { key: "usernames", value: "email" }, { ...ada, platform: undefined }));
    assert(
      !noPlatRule.ok && noPlatRule.status === 404 && noPlatRule.message.includes("aren't reachable"),
      "usernames without platform 404"
    );

    // ruleApplies: the group is set but the listed people sign in (the rule a server starts with) -> "email" is refused
    const notGroup = await safe(() => runOperation(setOp, { key: "usernames", value: "email" }, ada));
    assert(
      !notGroup.ok && notGroup.status === 400 && notGroup.message.includes("sign-in isn't limited to one group"),
      "usernames email refused while sign_in is people"
    );
    await Effect.runPromise(s.dir.setSignIn({ login: "ada", admin: true }, "group"));

    // ruleApplies: condition unmet ("github" when only google is on) -> 400
    const unmet = await safe(() => runOperation(setOp, { key: "usernames", value: "  GitHub  " }, ada));
    assert(!unmet.ok && unmet.status === 400 && unmet.message.includes('usernames can\'t be "github" now'), "unmet usernames rule 400");

    // ruleApplies: non-string or unknown string passes through to dir.config.set (which throws ConfigError -> 400)
    const badRuleType = await safe(() => runOperation(setOp, { key: "usernames", value: 123 }, ada));
    assert(!badRuleType.ok && badRuleType.status === 400, "non-string usernames 400");
    const badRuleStr = await safe(() => runOperation(setOp, { key: "usernames", value: "bogus" }, ada));
    assert(!badRuleStr.ok && badRuleStr.status === 400, "unknown string usernames 400");

    // Set valid usernames="email" (with surrounding whitespace & case) -> succeeds!
    const setEmail = (await runOperation(setOp, { key: "usernames", value: "  Email  " }, ada)) as { key: string; value: string };
    assert(setEmail.key === "usernames" && setEmail.value === "email", "set usernames email succeeds");

    // keepsUsernames on set_setting sign_in=anyone or people: 428 without proceed, keeps usernames="email" and the rule
    for (const rule of ["anyone", "people"]) {
      const blocked428 = await safe(() => runOperation(setOp, { key: "sign_in", value: rule }, ada));
      assert(!blocked428.ok && blocked428.status === 428 && blocked428.message === RULE_ENDS.email, `sign_in ${rule} 428`);
      assert((await s.dir.config.get("usernames")) === "email", "usernames unchanged after 428");
      assert((await s.dir.signIn({ fresh: true })) === "group", "sign_in unchanged after 428");
    }
    // The rule that is set already, set again: no question.
    const same = (await runOperation(setOp, { key: "sign_in", value: "group" }, ada)) as { key: string; value: string };
    assert(same.key === "sign_in" && same.value === "group", "sign_in group again returns entry");
    assert((await s.dir.config.get("usernames")) === "email", "usernames unchanged by the same rule");

    // A value that is no rule is refused by the setting (400), and changes nothing
    const badRule = await safe(() => runOperation(setOp, { key: "sign_in", value: "everyone" }, ada));
    assert(!badRule.ok && badRule.status === 400 && badRule.message.includes("anyone, group, people"), "sign_in unknown rule 400");
    const boolRule = await safe(() => runOperation(setOp, { key: "sign_in", value: true }, ada));
    assert(!boolRule.ok && boolRule.status === 400, "sign_in boolean 400");
    assert((await s.dir.signIn({ fresh: true })) === "group", "sign_in unchanged after a refused value");

    // With proceed: true -> succeeds AND resets usernames to "choose"!
    const proceeded = (await runOperation(setOp, { key: "sign_in", value: "anyone", proceed: true }, ada)) as {
      key: string;
      value: string;
    };
    assert(proceeded.key === "sign_in" && proceeded.value === "anyone", "sign_in proceed returns entry");
    assert((await s.dir.config.get("usernames")) === "choose", "usernames flipped to choose on proceed");

    // Re-enable usernames="email" with sign_in=group, test reset sign_in when its default is another rule vs group
    await Effect.runPromise(s.dir.setSignIn(ada.who, "group"));
    await Effect.runPromise(s.dir.config.set(ada.who, "usernames", "email"));

    const resetCalls: { n: number } = { n: 0 };
    const wrapConfig = (overrides: Record<string, unknown>) =>
      new Proxy(s.dir.config, {
        get(target, prop) {
          if (typeof prop === "string" && prop in overrides) return overrides[prop];
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
    const countingDir = (def: string | null) =>
      Object.assign(Object.create(Object.getPrototypeOf(s.dir)), s.dir, {
        config: wrapConfig({
          entry: (k: string) => Effect.map(s.dir.config.entry(k), (e) => (k === "sign_in" && def ? { ...e, default: def } : e)),
          reset: (w: unknown, k: string) =>
            Effect.suspend(() => {
              resetCalls.n++;
              return s.dir.config.reset(w as never, k);
            }),
        }),
      }) as Directory;
    // The default is the group: the reset keeps the usernames rule's condition, so nothing asks and the rule stays.
    const resetSame = (await runOperation(setOp, { key: "sign_in", reset: true }, { ...ada, dir: countingDir("group") })) as {
      source: string;
    };
    assert(resetSame.source === "default" && resetCalls.n === 1, "reset sign_in to a default of group asks nothing");
    assert((await s.dir.config.get("usernames")) === "email", "reset sign_in to a default of group keeps usernames");
    // The default is people (the server's own): the reset would stop the rule.
    await Effect.runPromise(s.dir.setSignIn(ada.who, "group"));
    resetCalls.n = 0;
    const resetBlocked = await safe(() => runOperation(setOp, { key: "sign_in", reset: true }, { ...ada, dir: countingDir(null) }));
    assert(
      !resetBlocked.ok && resetBlocked.status === 428 && resetBlocked.message === RULE_ENDS.email,
      "reset sign_in to people triggers 428"
    );
    assert(resetCalls.n === 0, "reset not called when blocked");
    assert((await s.dir.signIn({ fresh: true })) === "group", "sign_in unchanged by a blocked reset");
    const resetOk = (await runOperation(setOp, { key: "sign_in", reset: true, proceed: true }, { ...ada, dir: countingDir(null) })) as {
      key: string;
      source: string;
      value: string;
    };
    assert(resetOk.key === "sign_in" && resetOk.source === "default" && resetOk.value === "people", "reset sign_in proceed runs");
    assert((resetCalls.n as number) === 1, "reset called once on proceed");
    assert((await s.dir.config.get("usernames")) === "choose", "reset sign_in proceed flips usernames to choose");

    // Locked usernames entry: keepsUsernames does NOT block or overwrite
    await Effect.runPromise(s.dir.setSignIn(ada.who, "group"));
    await Effect.runPromise(s.dir.config.set(ada.who, "usernames", "email"));
    let setUsernamesCalled = false;
    const lockedDir = Object.assign(Object.create(Object.getPrototypeOf(s.dir)), s.dir, {
      config: wrapConfig({
        entry: (k: string) => Effect.map(s.dir.config.entry(k), (e) => (k === "usernames" ? { ...e, locked: true } : e)),
        set: (w: unknown, k: string, v: unknown) =>
          Effect.suspend(() => {
            if (k === "usernames") setUsernamesCalled = true;
            return s.dir.config.set(w as never, k, v);
          }),
      }),
    }) as Directory;
    await runOperation(setOp, { key: "sign_in", value: "anyone" }, { ...ada, dir: lockedDir });
    assert(!setUsernamesCalled, "locked usernames not overwritten by keepsUsernames");

    // Already unmet usernames rule (sign_in already anyone): keepsUsernames does NOT block or overwrite
    await runOperation(setOp, { key: "sign_in", value: "people" }, ada);
    assert((await s.dir.config.get("usernames")) === "email", "already unmet usernames rule not overwritten");
    assert((await s.dir.signIn({ fresh: true })) === "people", "sign_in set with no question while the rule was unmet");

    // JSON parse retry edge cases:
    // 1. invalid JSON string -> rethrows ConfigError (400)
    const badJson = await safe(() => runOperation(setOp, { key: "delete_docs_after_hours", value: "{bad" }, ada));
    assert(!badJson.ok && badJson.status === 400, "invalid JSON string rethrows ConfigError");
    // 2. JSON string that parses to a string ("\"48\"") -> rethrows ConfigError without calling set a second time
    const strSetCalls = { n: 0 };
    const countSetDir = Object.assign(Object.create(Object.getPrototypeOf(s.dir)), s.dir, {
      config: wrapConfig({
        set: (w: unknown, k: string, v: unknown) =>
          Effect.suspend(() => {
            strSetCalls.n++;
            return s.dir.config.set(w as never, k, v);
          }),
      }),
    }) as Directory;
    const strParsed = await safe(() =>
      runOperation(setOp, { key: "delete_docs_after_hours", value: '"48"' }, { ...ada, dir: countSetDir })
    );
    assert(!strParsed.ok && strParsed.status === 400 && strSetCalls.n === 1, "JSON string parsed to string does not retry set");
    // 3. Non-string value causing ConfigError -> rethrows ConfigError directly without calling set twice
    strSetCalls.n = 0;
    const nonStr = await safe(() => runOperation(setOp, { key: "delete_docs_after_hours", value: { a: 1 } }, { ...ada, dir: countSetDir }));
    assert(!nonStr.ok && nonStr.status === 400 && strSetCalls.n === 1, "non-string ConfigError does not retry");
    // 4. Non-ConfigError with valid JSON string value -> rethrows original error directly without retrying parsed value
    const nonCfgCalls = { n: 0 };
    const nonCfgErr = await safe(() =>
      runOperation(
        setOp,
        { key: "feedback", value: "true" },
        {
          ...ada,
          dir: Object.assign(Object.create(Object.getPrototypeOf(s.dir)), s.dir, {
            config: {
              set: () =>
                Effect.suspend(() => {
                  nonCfgCalls.n++;
                  return Effect.fail(new OperationError({ message: "boom", status: 503 }));
                }),
            },
          }) as Directory,
        }
      )
    );
    assert(
      !nonCfgErr.ok && nonCfgErr.status === 503 && nonCfgErr.message === "boom" && nonCfgCalls.n === 1,
      "non-ConfigError rethrows unchanged without retry"
    );

    // clear_api_key: valid + missing name
    let clearedName = "";
    const credDir = Object.assign(Object.create(Object.getPrototypeOf(s.dir)), s.dir, {
      credentials: {
        clear: (_w: unknown, name: string) =>
          Effect.sync(() => {
            clearedName = name;
            return { name, label: "Anthropic", set: false, fallback: true };
          }),
      },
    }) as Directory;
    const cl = (await runOperation(clearOp, { name: "anthropic" }, { ...ada, dir: credDir })) as {
      cleared: string;
      label: string;
      stored: boolean;
      workerSecret: boolean;
    };
    assert(
      cl.cleared === "anthropic" && cl.label === "Anthropic" && cl.stored === false && cl.workerSecret === true,
      "clear_api_key answer"
    );
    await runOperation(clearOp, {}, { ...ada, dir: credDir });
    assert(clearedName === "", "clear_api_key missing name passes empty string");
  } finally {
    await disposeServer(s);
  }
}
