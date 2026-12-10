// Deep behavioral checks for server/operations/admin.ts wired into api-ops-admin-comments.oracle.test.ts.

import { Directory, KIND_LABEL, ROLE_LABEL } from "../../../server/directory/index.ts";
import { RULE_ENDS, type AuthOps, type AuthStatus } from "../../../server/identity/index.ts";
import { ADMIN_OPERATIONS } from "../../../server/operations/admin.ts";
import { OperationError, runOperation, type Caller, type Operation } from "../../../server/operations/operation.ts";
import { SSO } from "../../../shared/sign-in.ts";
import { ROOT, server } from "../../../tests/helpers/app.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
import { disposeServer } from "./fixtures.ts";

const adminOp = (name: string): Operation => {
  const found = ADMIN_OPERATIONS.find((o) => o.name === name);
  if (!found) throw new Error(`missing admin op ${name}`);
  return found;
};

async function safe(
  fn: () => Promise<unknown>
): Promise<{ ok: true; value: unknown } | { ok: false; status: number | null; message: string; err: unknown }> {
  try {
    return { ok: true, value: await fn() };
  } catch (err) {
    if (err instanceof OperationError) return { ok: false, status: err.status, message: err.message, err };
    return { ok: false, status: null, message: err instanceof Error ? err.message : String(err), err };
  }
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const askText = (op: Operation, args: Record<string, unknown>): string => String(op.asks!(args) ?? "");

function makeAuthStatus(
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
    await s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin");
    const doc = (await s.dir.add({ id: "llm11111", owner: "ada", title: "Usage Doc", slug: "usage-doc", created: 1000 })).doc;

    const adaWeb: Caller = { dir: s.dir, who: { login: "ada", admin: true }, name: "Ada", origin: ROOT, platform: s.platform };
    const adaMcp: Caller = { dir: s.dir, who: { login: "ada", admin: true, via: "mcp" }, name: "Ada", origin: ROOT, platform: s.platform };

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
    const baseEntries = await s.dir.config.list(adaWeb.who);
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
        list: async () => [lockedEntry, usernamesEntry],
        get: async (k: string) => (k === "document_llm_daily_usd" ? 0.5 : s.dir.config.get(k as never)),
      }),
      credentials: Object.assign(Object.create(Object.getPrototypeOf(s.dir.credentials)), s.dir.credentials, {
        list: async () => [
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
        ],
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
  } finally {
    await disposeServer(s);
  }
}

export async function runAdminSetSettingAndUsernamesChecks(): Promise<void> {
  // 2. set_setting: asks(), missing key, usernames ruleApplies, keepsUsernames (428 / proceed / locked / already-unmet / reset default true vs false), JSON parse retry & non-string/invalid/string-parsed guards, clear_api_key
  const setOp = adminOp("set_setting");
  assert(askText(setOp, { key: "feedback", reset: true }).includes("back to its default"), "set_setting asks reset");
  assert(!askText(setOp, { key: "feedback", reset: true }).includes("usernames rule"), "set_setting asks no proceed");
  assert(
    askText(setOp, { key: "anyone_sign_in", reset: true, proceed: true }).includes("usernames rule"),
    "set_setting asks reset+proceed"
  );
  assert(askText(setOp, { key: "feedback", value: false }).includes("Set the server's setting"), "set_setting asks set");
  assert(askText(setOp, { key: "anyone_sign_in", value: true, proceed: true }).includes("usernames rule"), "set_setting asks set+proceed");

  const clearOp = adminOp("clear_api_key");
  assert(askText(clearOp, { name: "anthropic" }).includes("anthropic"), "clear_api_key asks");

  const s = server();
  try {
    await s.dir.users.signedIn("ada", "Ada", { create: true });
    await s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin");

    // Configure Google-only OAuth (via platform.own "auth:providers") + 1 workspace rule + anyone_sign_in=false so usernames="email" applies
    await s.platform.own.put("auth:providers", { github: false, google: true });
    await s.dir.rules.add({ login: "ada", admin: true }, { kind: "workspace", value: "example.com" });
    await s.dir.setAnyoneSignIn({ login: "ada", admin: true }, false);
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

    // keepsUsernames on set_setting anyone_sign_in=true: 428 without proceed, keeps usernames="email"
    const blocked428 = await safe(() => runOperation(setOp, { key: "anyone_sign_in", value: true }, ada));
    assert(!blocked428.ok && blocked428.status === 428 && blocked428.message === RULE_ENDS.email, "anyone_sign_in true 428");
    assert((await s.dir.config.get("usernames")) === "email", "usernames unchanged after 428");

    // Setting anyone_sign_in=true via string "true" coerces via JSON.parse and ALSO triggers 428!
    const blockedStr428 = await safe(() => runOperation(setOp, { key: "anyone_sign_in", value: "true" }, ada));
    assert(!blockedStr428.ok && blockedStr428.status === 428, "string true coerces to boolean and triggers 428");

    // With proceed: true -> succeeds AND resets usernames to "choose"!
    const proceeded = (await runOperation(setOp, { key: "anyone_sign_in", value: true, proceed: true }, ada)) as {
      key: string;
      value: boolean;
    };
    assert(proceeded.key === "anyone_sign_in" && proceeded.value === true, "anyone_sign_in proceed returns entry");
    assert((await s.dir.config.get("usernames")) === "choose", "usernames flipped to choose on proceed");

    // Re-enable usernames="email" with anyone_sign_in=false, test reset anyone_sign_in when default===true vs default===false
    await s.dir.setAnyoneSignIn(ada.who, false);
    await s.dir.config.set(ada.who, "usernames", "email");

    const resetCalls: { n: number } = { n: 0 };
    const wrapConfig = (overrides: Record<string, unknown>) =>
      new Proxy(s.dir.config, {
        get(target, prop) {
          if (typeof prop === "string" && prop in overrides) return overrides[prop];
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
    const defaultTrueDir = Object.assign(Object.create(Object.getPrototypeOf(s.dir)), s.dir, {
      config: wrapConfig({
        entry: async (k: string) => {
          const e = await s.dir.config.entry(k as never);
          return k === "anyone_sign_in" ? { ...e, default: true } : e;
        },
        reset: async (w: unknown, k: string) => {
          resetCalls.n++;
          return s.dir.config.reset(w as never, k as never);
        },
      }),
    }) as Directory;
    const resetBlocked = await safe(() => runOperation(setOp, { key: "anyone_sign_in", reset: true }, { ...ada, dir: defaultTrueDir }));
    assert(!resetBlocked.ok && resetBlocked.status === 428, "reset anyone_sign_in default=true triggers 428");
    assert(resetCalls.n === 0, "reset not called when blocked");
    const resetOk = (await runOperation(setOp, { key: "anyone_sign_in", reset: true, proceed: true }, { ...ada, dir: defaultTrueDir })) as {
      key: string;
      source: string;
    };
    assert(resetOk.key === "anyone_sign_in" && resetOk.source === "default", "reset anyone_sign_in proceed runs");
    assert((resetCalls.n as number) === 1, "reset called once on proceed");
    assert((await s.dir.config.get("usernames")) === "choose", "reset anyone_sign_in proceed flips usernames to choose");

    // Locked usernames entry: keepsUsernames does NOT block or overwrite
    await s.dir.setAnyoneSignIn(ada.who, false);
    await s.dir.config.set(ada.who, "usernames", "email");
    let setUsernamesCalled = false;
    const lockedDir = Object.assign(Object.create(Object.getPrototypeOf(s.dir)), s.dir, {
      config: wrapConfig({
        entry: async (k: string) => {
          const e = await s.dir.config.entry(k as never);
          return k === "usernames" ? { ...e, locked: true } : e;
        },
        set: async (w: unknown, k: string, v: unknown) => {
          if (k === "usernames") setUsernamesCalled = true;
          return s.dir.config.set(w as never, k as never, v);
        },
      }),
    }) as Directory;
    await runOperation(setOp, { key: "anyone_sign_in", value: true }, { ...ada, dir: lockedDir });
    assert(!setUsernamesCalled, "locked usernames not overwritten by keepsUsernames");

    // Already unmet usernames rule (anyone_sign_in already true): keepsUsernames does NOT block or overwrite
    await runOperation(setOp, { key: "anyone_sign_in", value: true }, ada);
    assert((await s.dir.config.get("usernames")) === "email", "already unmet usernames rule not overwritten");

    // JSON parse retry edge cases:
    // 1. invalid JSON string -> rethrows ConfigError (400)
    const badJson = await safe(() => runOperation(setOp, { key: "delete_docs_after_hours", value: "{bad" }, ada));
    assert(!badJson.ok && badJson.status === 400, "invalid JSON string rethrows ConfigError");
    // 2. JSON string that parses to a string ("\"48\"") -> rethrows ConfigError without calling set a second time
    const strSetCalls = { n: 0 };
    const countSetDir = Object.assign(Object.create(Object.getPrototypeOf(s.dir)), s.dir, {
      config: wrapConfig({
        set: async (w: unknown, k: string, v: unknown) => {
          strSetCalls.n++;
          return s.dir.config.set(w as never, k as never, v);
        },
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
              set: async () => {
                nonCfgCalls.n++;
                throw new OperationError({ message: "boom", status: 503 });
              },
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
        clear: async (_w: unknown, name: string) => {
          clearedName = name;
          return { name, label: "Anthropic", set: false, fallback: true };
        },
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

export async function runAdminSignInPeopleAccessChecks(): Promise<void> {
  // 3. sign_in, set_sign_in, people, analytics, set_user, set_access
  const signInOp = adminOp("sign_in");
  const setSignInOp = adminOp("set_sign_in");
  const peopleOp = adminOp("people");
  const analyticsOp = adminOp("analytics");
  const setUserOp = adminOp("set_user");
  const setAccessOp = adminOp("set_access");

  // asks() checks for set_sign_in, set_user, set_access
  assert(
    askText(setSignInOp, { provider: "github", action: "clear", force: true }).includes("even if nobody"),
    "set_sign_in asks clear force"
  );
  assert(!askText(setSignInOp, { provider: "github", action: "clear" }).includes("even if nobody"), "set_sign_in asks clear no force");
  assert(askText(setSignInOp, { provider: "google", action: "discard" }).includes("Discard the Google"), "set_sign_in asks discard");
  assert(
    askText(setSignInOp, { provider: "google", action: "on", proceed: true }).includes("Google on") &&
      askText(setSignInOp, { provider: "google", action: "on", proceed: true }).includes("usernames rule"),
    "set_sign_in asks on+proceed"
  );
  assert(askText(setSignInOp, { provider: "unknown", action: "off" }).includes("GitHub"), "set_sign_in asks fallback provider");

  assert(
    askText(setUserOp, { action: "add", handle: "carol" }) === "Add the user carol with the role none",
    "set_user asks add default role"
  );
  assert(
    askText(setUserOp, { action: "add", handle: "carol", role: "admin" }) === "Add the user carol with the role admin",
    "set_user asks add role"
  );
  assert(askText(setUserOp, { action: "remove", person: 7 }) === "Remove the waiting invite person 7", "set_user asks remove person");
  assert(
    askText(setUserOp, { action: "role", login: "bob", role: "admin" }) === "Change the role of the user bob to admin",
    "set_user asks role login"
  );

  assert(askText(setAccessOp, { action: "public", on: true }).includes("sharing on"), "set_access asks public on");
  assert(askText(setAccessOp, { action: "public", on: false }).includes("sharing off"), "set_access asks public off");
  assert(
    askText(setAccessOp, { action: "anyone", on: true, proceed: true }).includes("open sign-in on") &&
      askText(setAccessOp, { action: "anyone", on: true, proceed: true }).includes("usernames rule"),
    "set_access asks anyone+proceed"
  );
  assert(askText(setAccessOp, { action: "anyone", on: false }).includes("off"), "set_access asks anyone off");
  assert(askText(setAccessOp, { action: "add", kind: "workspace", value: "example.com" }).includes("Add"), "set_access asks add");
  assert(
    askText(setAccessOp, { action: "remove", id: 3, proceed: true }).includes("Remove") &&
      askText(setAccessOp, { action: "remove", id: 3, proceed: true }).includes("usernames rule"),
    "set_access asks remove"
  );

  const s = server();
  try {
    await s.dir.users.signedIn("ada", "Ada", { create: true });
    await s.dir.users.signedIn("bob", "Bob", { create: true });
    await s.dir.users.signedIn("cara", "Cara", { create: true });
    await s.sql.run("UPDATE users SET access = NULL WHERE login IN ('bob', 'cara')");
    s.dir.users.forget("bob");
    s.dir.users.forget("cara");
    await s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin");

    // auth missing -> 404
    const baseCaller: Caller = { dir: s.dir, who: { login: "ada", admin: true }, name: "Ada", origin: ROOT, platform: s.platform };
    const noAuth = await safe(() => runOperation(signInOp, {}, baseCaller));
    assert(!noAuth.ok && noAuth.status === 404 && noAuth.message.includes("aren't reachable"), "sign_in without auth 404");

    // sign_in gate mode
    const gateAuth = {
      status: async () => ({ mode: "gate" as const }),
    } as unknown as AuthOps;
    const gateRes = (await runOperation(signInOp, {}, { ...baseCaller, auth: gateAuth })) as { mode: string; note: string };
    assert(gateRes.mode === "gate" && gateRes.note.includes("gate"), "sign_in gate mode");

    // sign_in oauth mode (exercise page/deploy, dev true/false, pending with/without test, updatedVia present/absent)
    const calls = { provider: [] as unknown[], clear: [] as unknown[], discard: [] as unknown[] };
    const oauthAuth = {
      status: async () => ({
        mode: "oauth" as const,
        providers: ["github"],
        apps: {
          github: makeAuthStatus("github", {
            source: "page",
            dev: true,
            withPage: true,
            withPageVia: true,
            withPending: true,
            withTest: true,
          }),
          google: makeAuthStatus("google", {
            source: "deploy",
            dev: false,
            withPage: true,
            withPageVia: false,
            withPending: true,
            withTest: false,
          }),
        },
      }),
      setProvider: async (_w: unknown, p: string, on: boolean) => {
        calls.provider = [p, on];
        return on ? ["github", p] : [];
      },
      discard: async (_w: unknown, p: string) => {
        calls.discard = [p];
        return { discarded: true };
      },
      clear: async (_w: unknown, force: boolean, p: string) => {
        calls.clear = [force, p];
        return { cleared: true, force };
      },
    } as unknown as AuthOps;
    const oauthRes = (await runOperation(signInOp, {}, { ...baseCaller, auth: oauthAuth })) as {
      mode: string;
      providersOn: string[];
      github: Record<string, unknown>;
      google: Record<string, unknown>;
      note: string;
    };
    assert(
      oauthRes.mode === "oauth" && oauthRes.providersOn[0] === "github" && oauthRes.note.includes("/admin/auth"),
      "sign_in oauth header"
    );
    assert(oauthRes.github.clientIdFrom === "/admin/auth" && oauthRes.github.localDevelopment === true, "signInOf page + dev");
    const ghPage = oauthRes.github.setOnPage as Record<string, unknown>;
    const ghPend = oauthRes.github.waitingForTestSignIn as Record<string, unknown>;
    assert(ghPage.updatedVia === "web" && ghPend.check === "pending ready" && ghPend.lastTest != null, "signInOf github page/pending");
    assert(oauthRes.google.clientIdFrom === "the deploy" && oauthRes.google.localDevelopment === undefined, "signInOf deploy + !dev");
    const goPage = oauthRes.google.setOnPage as Record<string, unknown>;
    const goPend = oauthRes.google.waitingForTestSignIn as Record<string, unknown>;
    assert(!("updatedVia" in goPage) && goPend.lastTest === null, "signInOf google omits updatedVia & null lastTest");

    // Also test null page & null pending
    const emptyOauthAuth = {
      ...oauthAuth,
      status: async () => ({
        mode: "oauth" as const,
        providers: [],
        apps: {
          github: makeAuthStatus("github", { withPage: false, withPending: false }),
          google: makeAuthStatus("google", { withPage: false, withPending: false }),
        },
      }),
    } as unknown as AuthOps;
    const emptyRes = (await runOperation(signInOp, {}, { ...baseCaller, auth: emptyOauthAuth })) as {
      github: { setOnPage: unknown; waitingForTestSignIn: unknown };
    };
    assert(emptyRes.github.setOnPage === null && emptyRes.github.waitingForTestSignIn === null, "signInOf null page/pending");

    // set_sign_in validation & keepsUsernames with github usernames rule
    await s.platform.own.put("auth:providers", { github: true, google: false });
    const ghOnlyPlatform = {
      ...s.platform,
      directory: s.dir,
    } as unknown as Caller["platform"];
    const adaAuth: Caller = { ...baseCaller, platform: ghOnlyPlatform, auth: oauthAuth };

    const badProv = await safe(() => runOperation(setSignInOp, { provider: "nope", action: "on" }, adaAuth));
    assert(!badProv.ok && badProv.status === 400 && badProv.message.includes('"github" or "google"'), "set_sign_in invalid provider 400");
    const badAct = await safe(() => runOperation(setSignInOp, { provider: "github", action: "bogus" }, adaAuth));
    assert(
      !badAct.ok && badAct.status === 400 && badAct.message === "action: on, off, clear or discard.",
      "set_sign_in invalid action 400"
    );

    await s.dir.config.set(adaAuth.who, "usernames", "github");
    // Turning google on while usernames="github" -> 428!
    const googleOnBlocked = await safe(() => runOperation(setSignInOp, { provider: "google", action: "on" }, adaAuth));
    assert(
      !googleOnBlocked.ok && googleOnBlocked.status === 428 && googleOnBlocked.message === RULE_ENDS.github,
      "set_sign_in google on 428"
    );
    // Turning github off while usernames="github" -> 428!
    const githubOffBlocked = await safe(() => runOperation(setSignInOp, { provider: "github", action: "off" }, adaAuth));
    assert(!githubOffBlocked.ok && githubOffBlocked.status === 428, "set_sign_in github off 428");
    // Turning google off while only github is on & usernames="github" keeps github on -> NO 428!
    const googleOffOk = (await runOperation(setSignInOp, { provider: "google", action: "off" }, adaAuth)) as {
      providersOn: string[];
    };
    assert(
      Array.isArray(googleOffOk.providersOn) && (await s.dir.config.get("usernames")) === "github",
      "turning already-off google off keeps github rule"
    );
    // Turning google on with proceed: true -> succeeds, sets provider, resets usernames to choose
    const googleOnOk = (await runOperation(setSignInOp, { provider: "google", action: "on", proceed: true }, adaAuth)) as {
      providersOn: string[];
    };
    assert(googleOnOk.providersOn.includes("google") && calls.provider[0] === "google" && calls.provider[1] === true, "set_sign_in on ok");
    assert((await s.dir.config.get("usernames")) === "choose", "set_sign_in proceed resets usernames");

    // SSO mode: keepsUsernames leaves ways unchanged (doesn't throw 428 when usernames="email")
    const ssoPlatform = {
      ...s.platform,
      directory: s.dir,
      signIn: { mode: "gate" as const, provider: SSO, kind: "access" as const },
    } as unknown as Caller["platform"];
    await s.dir.config.set(adaAuth.who, "usernames", "email");
    const ssoOff = (await runOperation(setSignInOp, { provider: "github", action: "off" }, { ...adaAuth, platform: ssoPlatform })) as {
      providersOn: string[];
    };
    assert(Array.isArray(ssoOff.providersOn) && (calls.provider[1] as unknown) === false, "set_sign_in sso keeps email rule");
    assert((await s.dir.config.get("usernames")) === "email", "sso set_sign_in does not flip usernames");

    // discard & clear (force true vs false)
    const disc = (await runOperation(setSignInOp, { provider: "github", action: "discard" }, adaAuth)) as {
      provider: string;
      discarded: boolean;
    };
    assert(disc.provider === "github" && disc.discarded === true && calls.discard[0] === "github", "set_sign_in discard");
    const clrFalse = (await runOperation(setSignInOp, { provider: "google", action: "clear" }, adaAuth)) as {
      provider: string;
      force: boolean;
    };
    assert(clrFalse.provider === "google" && clrFalse.force === false && calls.clear[0] === false, "set_sign_in clear default force false");
    const clrTrue = (await runOperation(setSignInOp, { provider: "google", action: "clear", force: true }, adaAuth)) as {
      provider: string;
      force: boolean;
    };
    assert(clrTrue.provider === "google" && clrTrue.force === true && (calls.clear[0] as unknown) === true, "set_sign_in clear force true");

    // set_user: add (waiting person + existing user), role (person + login), remove (person), validation
    const badUserAct = await safe(() => runOperation(setUserOp, { action: "nope" }, baseCaller));
    assert(
      !badUserAct.ok && badUserAct.status === 400 && badUserAct.message === "action: add, role or remove.",
      "set_user bad action exact"
    );
    const missHandle = await safe(() => runOperation(setUserOp, { action: "add", provider: "github", role: "user" }, baseCaller));
    assert(!missHandle.ok && missHandle.status === 400 && missHandle.message === "add needs handle.", "set_user add missing handle");
    const emptyHandle = await safe(() =>
      runOperation(setUserOp, { action: "add", provider: "github", handle: "", role: "user" }, baseCaller)
    );
    assert(!emptyHandle.ok && emptyHandle.status === 400, "set_user add empty handle");

    // Add waiting invite (via mcp so addedVia is populated!)
    const adaVia: Caller = { ...baseCaller, who: { login: "ada", admin: true, via: "mcp" } };
    const addedPerson = (await runOperation(
      setUserOp,
      { action: "add", provider: "github", handle: "newhandle", role: "user" },
      adaVia
    )) as {
      person: { person: number; waiting: boolean; role: string; roleLabel: string; addedVia?: string };
      user?: unknown;
      note?: string;
    };
    assert(
      addedPerson.person.waiting === true && addedPerson.person.role === "user" && addedPerson.person.roleLabel === ROLE_LABEL.user,
      "set_user add person"
    );
    assert(addedPerson.person.addedVia === "mcp" && !("user" in addedPerson), "set_user add person addedVia & omits user");

    // Change role on waiting person
    const personRole = (await runOperation(
      setUserOp,
      { action: "role", person: addedPerson.person.person, role: "admin" },
      baseCaller
    )) as { person: number; role: string; waiting: boolean };
    assert(
      personRole.person === addedPerson.person.person && personRole.role === "admin" && personRole.waiting === true,
      "set_user role person"
    );

    // Add an existing user (bob has verified google email) -> returns { user } without { person }
    await s.dir.identities.link("bob", {
      provider: "google",
      subject: "bob-go-sub",
      handle: "bob@example.com",
      name: "Bob",
      emails: [{ email: "bob@example.com", verified: true }],
    });
    const addedUser = (await runOperation(
      setUserOp,
      { action: "add", provider: "google", handle: "bob@example.com", role: "user" },
      adaVia
    )) as {
      user: { login: string; role: string; addedVia?: string };
      person?: unknown;
      note?: string;
    };
    assert(addedUser.user.login === "bob" && !("person" in addedUser), "set_user add existing user");
    // Exercise set_user add with and without r.note
    const noteDir = (note?: string) =>
      Object.assign(Object.create(Object.getPrototypeOf(s.dir)), s.dir, {
        addUser: async () => ({
          user: {
            login: "bob",
            name: "Bob",
            role: "user",
            access: "user",
            bootstrap: false,
            created: 1000,
            addedBy: "ada",
            addedVia: "mcp",
            lastSeen: 2000,
          },
          ...(note ? { note } : {}),
        }),
      }) as Directory;
    const withNote = (await runOperation(
      setUserOp,
      { action: "add", provider: "google", handle: "bob@example.com", role: "user" },
      { ...adaVia, dir: noteDir("already a user") }
    )) as { user: { added: string | null; addedVia?: string }; note?: string };
    assert(
      withNote.note === "already a user" && withNote.user.added !== null && withNote.user.addedVia === "mcp",
      "set_user add includes note & userOf created/addedVia"
    );
    const noNote = (await runOperation(
      setUserOp,
      { action: "add", provider: "google", handle: "bob@example.com", role: "user" },
      { ...adaVia, dir: noteDir() }
    )) as { note?: string };
    assert(!("note" in noNote), "set_user add omits absent note");

    // people: includes admin (ada), explicit-access user (bob), waiting invite (newhandle), EXCLUDES non-explicit non-admin (cara)!
    const addedRule = (await runOperation(setAccessOp, { action: "add", kind: "workspace", value: "example.com" }, adaVia)) as {
      id: number;
      who: string;
      added: string | null;
      addedVia?: string;
    };
    assert(
      addedRule.who === `${KIND_LABEL.workspace}: example.com` && addedRule.added !== null && addedRule.addedVia === "mcp",
      "ruleOf fields"
    );

    const ppl = (await runOperation(peopleOp, {}, baseCaller)) as {
      users: {
        login?: string;
        person?: number;
        accounts?: { provider: string; handle: string }[];
        added?: string | null;
        addedVia?: string;
      }[];
      rules: { id: number; added: string | null; addedVia?: string }[];
      anyoneSignIn: boolean;
      publicSharing: boolean;
    };
    const pplAda = ppl.users.find((u) => u.login === "ada");
    const pplBob = ppl.users.find((u) => u.login === "bob");
    const pplCara = ppl.users.find((u) => u.login === "cara");
    const pplWait = ppl.users.find((u) => u.person === addedPerson.person.person);
    assert(Boolean(pplAda) && Boolean(pplBob) && !pplCara && Boolean(pplWait), "people filters admin || access + waiting");
    assert(Array.isArray(pplAda!.accounts) && pplAda!.accounts.length === 0, "ada has empty accounts fallback");
    assert(
      pplBob!.accounts?.some((a) => a.provider === "google" && a.handle === "bob@example.com"),
      "bob includes linked identity"
    );

    // Also verify people formatting when user/rule has created: null and no addedVia
    const nullMetaDir = Object.assign(Object.create(Object.getPrototypeOf(s.dir)), s.dir, {
      users: {
        actsAsAdmin: async () => true,
        list: async () => [
          {
            login: "ada",
            name: "Ada",
            role: "admin",
            access: false,
            bootstrap: true,
            created: null,
            addedBy: null,
            addedVia: null,
            lastSeen: null,
          },
        ],
      },
      people: {
        list: async () => [{ id: 42, provider: "github", handle: "w", role: "user", created: 1000, addedBy: "ada", addedVia: null }],
      },
      identities: { byLogin: async () => new Map() },
      rules: {
        list: async () => [{ id: 1, kind: "workspace", value: "example.com", created: null, addedBy: "ada", addedVia: null }],
        suggestions: async () => [],
      },
    }) as Directory;
    const pplNull = (await runOperation(peopleOp, {}, { ...baseCaller, dir: nullMetaDir })) as {
      users: Record<string, unknown>[];
      rules: Record<string, unknown>[];
    };
    assert(pplNull.users[0]!.added === null && !("addedVia" in pplNull.users[0]!), "userOf null created & no addedVia");
    assert(!("addedVia" in pplNull.users[1]!), "personOf no addedVia");
    assert(pplNull.rules[0]!.added === null && !("addedVia" in pplNull.rules[0]!), "ruleOf null created & no addedVia");

    // Remove waiting person
    const rmPerson = (await runOperation(setUserOp, { action: "remove", person: addedPerson.person.person }, baseCaller)) as {
      removed: { person: number };
    };
    assert(rmPerson.removed.person === addedPerson.person.person, "set_user remove person");

    // analytics: list="active" with negative offset clamped to 0, valid days=7 vs invalid days=999 -> 30, note non-empty
    const aActive = (await runOperation(analyticsOp, { list: "active", offset: -5, limit: 5 }, baseCaller)) as { people: unknown[] };
    assert(Array.isArray(aActive.people), "analytics active list");
    const a7 = (await runOperation(analyticsOp, { days: 7 }, baseCaller)) as { days: unknown[]; note: string };
    const aDefault = (await runOperation(analyticsOp, { days: 999 }, baseCaller)) as { days: unknown[]; note: string };
    assert(a7.days.length === 7 && aDefault.days.length === 30 && a7.note.includes("UTC"), "analytics span 7 vs default 30 & note");

    // set_access: keepsUsernames on add (duplicate vs 2nd rule), remove (existing vs unknown id), anyone, public, validation
    await s.platform.own.put("auth:providers", { github: false, google: true });
    const googlePlatform = {
      ...s.platform,
      directory: s.dir,
    } as unknown as Caller["platform"];
    const adaGo: Caller = { ...baseCaller, platform: googlePlatform };
    await s.dir.setAnyoneSignIn(adaGo.who, false);
    await s.dir.config.set(adaGo.who, "usernames", "email");

    // Adding a duplicate of the existing workspace rule should NOT trigger 428 (same 1 rule!)
    const dupRule = await safe(() => runOperation(setAccessOp, { action: "add", kind: "workspace", value: "EXAMPLE.COM" }, adaGo));
    assert(dupRule.ok || dupRule.status !== 428, "duplicate workspace rule must not trigger 428");

    // Adding a second workspace rule (same kind, different value) MUST trigger 428!
    const secondWsBlocked = await safe(() =>
      runOperation(setAccessOp, { action: "add", kind: "workspace", value: "other.example.com" }, adaGo)
    );
    assert(!secondWsBlocked.ok && secondWsBlocked.status === 428, "second workspace rule 428");
    // Adding a second rule triggers 428 unless proceed: true
    const secondBlocked = await safe(() => runOperation(setAccessOp, { action: "add", kind: "github_org", value: "other-org" }, adaGo));
    assert(!secondBlocked.ok && secondBlocked.status === 428 && secondBlocked.message === RULE_ENDS.email, "second rule 428");
    const secondOk = (await runOperation(setAccessOp, { action: "add", kind: "github_org", value: "other-org", proceed: true }, adaGo)) as {
      id: number;
      kind: string;
    };
    assert(secondOk.kind === "github_org" && (await s.dir.config.get("usernames")) === "choose", "second rule proceed");

    // Remove second rule, restore email rule, then removing the 1 workspace rule triggers 428!
    const rmSecond = (await runOperation(setAccessOp, { action: "remove", id: secondOk.id }, adaGo)) as {
      removed: { id: number; kind: string };
    };
    assert(typeof rmSecond.removed === "object" && rmSecond.removed.id === secondOk.id, "remove returns ruleOf(before)");
    await s.dir.config.set(adaGo.who, "usernames", "email");
    const rmLastBlocked = await safe(() => runOperation(setAccessOp, { action: "remove", id: addedRule.id }, adaGo));
    assert(!rmLastBlocked.ok && rmLastBlocked.status === 428, "remove last workspace rule 428");

    // Removing unknown id (when remove succeeds without prior list row) returns numeric id
    const noBeforeDir = Object.assign(Object.create(Object.getPrototypeOf(s.dir)), s.dir, {
      rules: Object.assign(Object.create(Object.getPrototypeOf(s.dir.rules)), s.dir.rules, {
        list: async () => [],
        remove: async () => {},
      }),
    }) as Directory;
    const rmUnknown = (await runOperation(setAccessOp, { action: "remove", id: 999999 }, { ...adaGo, dir: noBeforeDir })) as {
      removed: unknown;
    };
    assert(rmUnknown.removed === 999999, "remove unknown rule returns numeric id");

    // set_access anyone=true triggers 428 without proceed, succeeds with proceed: true and returns before
    const any428 = await safe(() => runOperation(setAccessOp, { action: "anyone", on: true }, adaGo));
    assert(!any428.ok && any428.status === 428, "set_access anyone true 428");
    const anyOk = (await runOperation(setAccessOp, { action: "anyone", on: true, proceed: true }, adaGo)) as {
      anyoneSignIn: boolean;
      before: boolean;
    };
    assert(anyOk.anyoneSignIn === true && anyOk.before === false, "set_access anyone returns before");

    // set_access error messages exact
    const badAnyMsg = await safe(() => runOperation(setAccessOp, { action: "anyone", on: 1 }, adaGo));
    assert(!badAnyMsg.ok && badAnyMsg.message === "anyone needs on: true or false.", "set_access anyone exact error");
    const badPubMsg = await safe(() => runOperation(setAccessOp, { action: "public", on: 1 }, adaGo));
    assert(!badPubMsg.ok && badPubMsg.message === "public needs on: true or false.", "set_access public exact error");
    const badAccAct = await safe(() => runOperation(setAccessOp, { action: "nope" }, adaGo));
    assert(!badAccAct.ok && badAccAct.message === "action: add, remove, anyone or public.", "set_access bad action exact error");
  } finally {
    await disposeServer(s);
  }
}

export async function runAdminMemoryCheck(): Promise<void> {
  // Verify set_access public before/after in both directions on an isolated Directory
  const dir = new Directory(memory(), { admins: ["ada"] });
  await dir.users.signedIn("ada", "Ada", { create: true });
  const caller: Caller = { dir, who: { login: "ada", admin: true }, name: "Ada", origin: ROOT };
  const initial = await dir.sharing();
  const r1 = (await runOperation(adminOp("set_access"), { action: "public", on: !initial }, caller)) as {
    publicSharing: boolean;
    before: boolean;
  };
  assert(r1.before === initial && r1.publicSharing === !initial, "set_access public toggle 1");
  const r2 = (await runOperation(adminOp("set_access"), { action: "public", on: initial }, caller)) as {
    publicSharing: boolean;
    before: boolean;
  };
  assert(r2.before === !initial && r2.publicSharing === initial, "set_access public toggle 2");
}
