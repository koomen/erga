// Effect 4 Oracles for Admin, Comments, Feedback, Deploys, and Publishing Operations.
// Owned targets: server/operations/admin.ts, server/operations/comments.ts, server/operations/feedback.ts,
//                server/operations/deploys.ts, server/operations/publishing.ts.

import * as Effect from "effect/Effect";
import { Arbitrary, Schema } from "effect";
import { Directory } from "../../../server/directory/index.ts";
import { asksAgent } from "../../../shared/agent-tag.ts";
import { pageOf as feedbackPageOf } from "../../../server/operations/feedback.ts";
import { OPERATIONS, OperationError, runOperation, type Caller } from "../../../server/operations/index.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
import { ROOT, server } from "../../../tests/helpers/app.ts";
import { defineOracle, differs, type OracleTarget, pass, violation } from "../index.ts";
import { disposeServer } from "./fixtures.ts";
import { runAdminSetSettingAndUsernamesChecks, runAdminSettingsDeepChecks } from "./ops-admin-checks.ts";
import { runAdminMemoryCheck, runAdminSignInPeopleAccessChecks, runAdminSsoRuleChecks } from "./ops-admin-people-checks.ts";
import { runCommentsDeepChecks, runFeedbackDeepChecks, runMentionChecks } from "./ops-comments-feedback-checks.ts";
import { runDeploysDeepChecks, runPublishingDeepChecks, withFastPublishClock } from "./ops-deploys-pub-checks.ts";

const op = (name: string) => OPERATIONS.find((o) => o.name === name)!;

async function safe<T>(fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; status: number | null; message: string }> {
  try {
    return { ok: true, value: await fn() };
  } catch (e) {
    if (e instanceof OperationError) return { ok: false, status: e.status, message: e.message };
    return { ok: false, status: null, message: e instanceof Error ? e.message : String(e) };
  }
}

function callerFor(s: ReturnType<typeof server>, login: string, admin: boolean, extra: Partial<Caller> = {}): Caller {
  return {
    dir: s.dir,
    who: { login, ...(admin ? { admin: true } : {}) },
    name: login,
    origin: ROOT,
    platform: s.platform,
    ...extra,
  };
}

// ============================================================================
// Oracle 1: Admin Settings, People, Access & Pagination
// ============================================================================

const AdminCaseSchema = Schema.Struct({
  kind: Schema.Literals([
    "reset_sign_in_source_default",
    "reset_public_sharing_source_default",
    "reset_sign_in_keeps_public_sharing",
    "reset_regular_setting_and_string_number",
    "settings_read_and_changes_limit_zero",
    "analytics_read_and_limit_zero",
    "set_user_lifecycle_and_validation",
    "set_access_lifecycle_and_validation",
    "people_read_and_non_admin_403",
  ]),
});
type AdminCase = typeof AdminCaseSchema.Type;

function modelAdmin(c: AdminCase) {
  switch (c.kind) {
    case "reset_sign_in_source_default":
      return { key: "sign_in", source: "default", value: "people" };
    case "reset_public_sharing_source_default":
      return { key: "public_sharing", source: "default", value: true };
    case "reset_sign_in_keeps_public_sharing":
      return { source: "default", value: "people", publicSharing: true };
    case "reset_regular_setting_and_string_number":
      return { parsedValue: 48, resetSource: "default", missingValueStatus: 400 };
    case "settings_read_and_changes_limit_zero":
      return { hasSettings: true, hasUsage: true, hasKeys: true, monotonic: true, len0: 1, len1: 1 };
    case "analytics_read_and_limit_zero":
      return { hasDays: true, monotonic: true, len0: 1, len1: 1 };
    case "set_user_lifecycle_and_validation":
      return {
        badAction: 400,
        missingLogin: 400,
        roleChanged: "admin",
        removeAdmin: 403,
        listedAfterDemote: true,
        removeLogin: 200,
        listedAfterRemove: false,
        maySignInAfterRemove: false,
        removeUnknown: 404,
        removeNothing: 400,
      };
    case "set_access_lifecycle_and_validation":
      return {
        badAction: [400, "action: sign_in, group, public or signed_out."],
        retiredActions: [400, 400, 400],
        badPublic: 400,
        badRule: [400, 400],
        badGroup: [400, 403],
        groupSet: true,
        groupReplaced: [{ kind: "workspace", value: "example.com" }, 1],
        groupSame: true,
        groupCleared: [{ group: null }, null, 0],
        signIn: [
          { signIn: "group", before: "people" },
          { signIn: "anyone", before: "group" },
          { signIn: "people", before: "anyone" },
        ],
        publicOff: false,
      };
    case "people_read_and_non_admin_403":
      return { hasAda: true, hasNote: true, nonAdminStatus: 403 };
  }
}

const realAdminTarget: OracleTarget<AdminCase> = {
  name: "real",
  kind: "real",
  async drive(c, observe) {
    if (c.kind === "reset_sign_in_keeps_public_sharing") {
      const dir = new Directory(memory(), { admins: ["ada"] });
      await dir.users.signedIn("ada", "Ada", { create: true });
      const ada: Caller = { dir, who: { login: "ada", admin: true }, name: "Ada", origin: ROOT };
      await runOperation(op("set_setting"), { key: "sign_in", value: "anyone" }, ada);
      await runOperation(op("set_setting"), { key: "public_sharing", value: true }, ada);
      const out = (await runOperation(op("set_setting"), { key: "sign_in", reset: true }, ada)) as {
        source: string;
        value: string;
      };
      observe("res", { source: out.source, value: out.value, publicSharing: await dir.sharing() });
      return;
    }
    const s = server();
    try {
      await s.dir.users.signedIn("ada", "Ada", { create: true });
      await s.dir.users.signedIn("bob", "Bob", { create: true });
      await Effect.runPromise(s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin"));
      const ada = callerFor(s, "ada", true);
      const bob = callerFor(s, "bob", false);

      switch (c.kind) {
        case "reset_sign_in_source_default": {
          await runOperation(op("set_setting"), { key: "sign_in", value: "anyone" }, ada);
          const out = (await runOperation(op("set_setting"), { key: "sign_in", reset: true }, ada)) as {
            key: string;
            source: string;
            value: string;
          };
          observe("res", { key: out.key, source: out.source, value: out.value });
          return;
        }
        case "reset_public_sharing_source_default": {
          await runOperation(op("set_setting"), { key: "public_sharing", value: false }, ada);
          const out = (await runOperation(op("set_setting"), { key: "public_sharing", reset: true }, ada)) as {
            key: string;
            source: string;
            value: boolean;
          };
          observe("res", { key: out.key, source: out.source, value: out.value });
          return;
        }
        case "reset_regular_setting_and_string_number": {
          const parsed = (await runOperation(op("set_setting"), { key: "delete_docs_after_hours", value: "48" }, ada)) as {
            value: number;
          };
          const reset = (await runOperation(op("set_setting"), { key: "delete_docs_after_hours", reset: true }, ada)) as {
            source: string;
          };
          const missing = await safe(() => runOperation(op("set_setting"), { key: "feedback" }, ada));
          observe("res", {
            parsedValue: parsed.value,
            resetSource: reset.source,
            missingValueStatus: missing.ok ? 200 : missing.status,
          });
          return;
        }
        case "settings_read_and_changes_limit_zero": {
          await runOperation(op("set_setting"), { key: "feedback", value: false }, ada);
          await runOperation(op("set_setting"), { key: "feedback", value: true }, ada);
          const full = (await runOperation(op("settings"), {}, ada)) as {
            settings: unknown[];
            documentLlmApiUsage: object;
            apiKeys: unknown[];
          };
          const r0 = (await runOperation(op("settings"), { changes: true, limit: 0 }, ada)) as { changes: unknown[] };
          const r1 = (await runOperation(op("settings"), { changes: true, limit: 1 }, ada)) as { changes: unknown[] };
          observe("res", {
            hasSettings: full.settings.length > 0,
            hasUsage: Boolean(full.documentLlmApiUsage),
            hasKeys: Array.isArray(full.apiKeys),
            monotonic: r0.changes.length <= r1.changes.length,
            len0: r0.changes.length,
            len1: r1.changes.length,
          });
          return;
        }
        case "analytics_read_and_limit_zero": {
          const full = (await runOperation(op("analytics"), { days: 7 }, ada)) as { days: unknown[] };
          const r0 = (await runOperation(op("analytics"), { list: "newest", limit: 0 }, ada)) as { people: unknown[] };
          const r1 = (await runOperation(op("analytics"), { list: "newest", limit: 1 }, ada)) as { people: unknown[] };
          observe("res", {
            hasDays: Array.isArray(full.days),
            monotonic: r0.people.length <= r1.people.length,
            len0: r0.people.length,
            len1: r1.people.length,
          });
          return;
        }
        case "set_user_lifecycle_and_validation": {
          const bad = await safe(() => runOperation(op("set_user"), { action: "bogus", login: "bob" }, ada));
          const miss = await safe(() => runOperation(op("set_user"), { action: "role", role: "user" }, ada));
          const ch = (await runOperation(op("set_user"), { action: "role", login: "bob", role: "admin" }, ada)) as { role: string };
          const status = (r: { ok: boolean; status?: number | null }) => (r.ok ? 200 : r.status);
          const listed = async () =>
            ((await runOperation(op("people"), {}, ada)) as { users: { login?: string }[] }).users.some((u) => u.login == "bob");
          // Remove with a login takes a user off the list of people who can sign in: never an admin, who can always.
          const rmAdmin = await safe(() => runOperation(op("set_user"), { action: "remove", login: "bob" }, ada));
          await runOperation(op("set_user"), { action: "role", login: "bob", role: "user" }, ada);
          const listedAfterDemote = await listed();
          const rm = await safe(() => runOperation(op("set_user"), { action: "remove", login: "bob" }, ada));
          const rmUnknown = await safe(() => runOperation(op("set_user"), { action: "remove", login: "nobody" }, ada));
          // (With neither a login nor a person there is nothing to remove.)
          const rmNothing = await safe(() => runOperation(op("set_user"), { action: "remove" }, ada));
          observe("res", {
            badAction: status(bad),
            missingLogin: status(miss),
            roleChanged: ch.role,
            removeAdmin: status(rmAdmin),
            listedAfterDemote,
            removeLogin: status(rm),
            listedAfterRemove: await listed(),
            // The rule is people (as a server starts): off the list, bob can't sign in any more.
            maySignInAfterRemove: await s.dir.maySignIn((await s.dir.users.get("bob", { fresh: true }))!, { fresh: true }),
            removeUnknown: status(rmUnknown),
            removeNothing: status(rmNothing),
          });
          return;
        }
        case "set_access_lifecycle_and_validation": {
          const bad = await safe(() => runOperation(op("set_access"), { action: "bogus" }, ada));
          const badPub = await safe(() => runOperation(op("set_access"), { action: "public", on: "yes" }, ada));
          const status = (r: { ok: boolean; status?: number | null }) => (r.ok ? 200 : r.status);
          const set = (args: Record<string, unknown>) => runOperation(op("set_access"), { ...args }, ada);
          const people = async () => (await runOperation(op("people"), {}, ada)) as { group: { kind: string; value: string } | null };
          const count = async () => (await s.dir.rules.all({ fresh: true })).length;
          // The actions of before are no actions any more.
          const retired = [
            await safe(() => set({ action: "add", kind: "github_org", value: "example-org" })),
            await safe(() => set({ action: "remove", id: 1 })),
            await safe(() => set({ action: "anyone", on: true })),
          ];
          const badRule = [await safe(() => set({ action: "sign_in", rule: "everyone" })), await safe(() => set({ action: "sign_in" }))];
          // A group needs a kind of group; a user never sets one.
          const badGroup = [
            await safe(() => set({ action: "group", value: "example-org" })),
            await safe(() => runOperation(op("set_access"), { action: "group", kind: "github_org", value: "example-org" }, bob)),
          ];
          const first = (await set({ action: "group", kind: "github_org", value: "example-org" })) as {
            id: number;
            kind: string;
            value: string;
          };
          const groupSet =
            typeof first.id === "number" && first.kind == "github_org" && first.value == "example-org" && (await count()) == 1;
          // One group at most: the next takes its place.
          const second = (await set({ action: "group", kind: "workspace", value: "Example.COM" })) as {
            id: number;
            kind: string;
            value: string;
          };
          const again = (await set({ action: "group", kind: "workspace", value: "example.com" })) as { id: number };
          const groupReplaced = [(({ kind, value }) => ({ kind, value }))((await people()).group!), await count()];
          // No value: no group.
          const cleared = await set({ action: "group" });
          const groupCleared = [cleared, (await people()).group, await count()];
          const signIn = [];
          for (const rule of ["group", "anyone", "people"]) {
            const out = (await set({ action: "sign_in", rule })) as { signIn: string; before: string };
            signIn.push({ signIn: out.signIn, before: out.before });
          }
          const pub = (await set({ action: "public", on: false })) as { publicSharing: boolean };
          observe("res", {
            badAction: [status(bad), bad.ok ? "" : bad.message],
            retiredActions: retired.map(status),
            badPublic: status(badPub),
            badRule: badRule.map(status),
            badGroup: badGroup.map(status),
            groupSet,
            groupReplaced,
            groupSame: again.id == second.id,
            groupCleared,
            signIn,
            publicOff: pub.publicSharing,
          });
          return;
        }
        case "people_read_and_non_admin_403": {
          const ppl = (await runOperation(op("people"), {}, ada)) as { users: { login?: string }[]; note: string };
          const nonAdmin = await safe(() => runOperation(op("settings"), {}, bob));
          observe("res", {
            hasAda: ppl.users.some((u) => u.login === "ada"),
            hasNote: ppl.note.length > 0,
            nonAdminStatus: nonAdmin.ok ? 200 : nonAdmin.status,
          });
          return;
        }
      }
    } finally {
      await disposeServer(s);
    }
  },
};

defineOracle({
  id: "api.ops-admin-settings-people",
  owns: ["server/operations/admin.ts"],
  law: {
    id: "ops-admin",
    statement:
      "set_setting reset restores source:'default' (with sign_in, back to people, independent of public_sharing) and coerces numeric strings; settings changelog and analytics pagination limit:0 is monotonic; set_user remove takes a listed user (never an admin) off the list, so the rule people stops admitting them; set_access sets the one sign-in rule, sets one group in place of the group before it, clears it with no value, and has none of the retired actions; set_user/set_access/people validate actions and enforce admin-only 403.",
    authority: "server/operations/admin.ts",
  },
  arbitrary: Arbitrary.schema(AdminCaseSchema),
  histories: {
    fixedSeeds: [0],
    runs: 12,
    constructed: (
      [
        "reset_sign_in_source_default",
        "reset_public_sharing_source_default",
        "reset_sign_in_keeps_public_sharing",
        "reset_regular_setting_and_string_number",
        "settings_read_and_changes_limit_zero",
        "analytics_read_and_limit_zero",
        "set_user_lifecycle_and_validation",
        "set_access_lifecycle_and_validation",
        "people_read_and_non_admin_403",
      ] as const
    ).map((kind) => ({ name: kind, enters: [kind], build: () => ({ kind }) })),
  },
  states: [
    "reset_sign_in_source_default",
    "reset_public_sharing_source_default",
    "reset_sign_in_keeps_public_sharing",
    "reset_regular_setting_and_string_number",
    "settings_read_and_changes_limit_zero",
    "analytics_read_and_limit_zero",
    "set_user_lifecycle_and_validation",
    "set_access_lifecycle_and_validation",
    "people_read_and_non_admin_403",
  ],
  model: modelAdmin,
  reached: (c) => new Set([c.kind]),
  targets: [realAdminTarget],
  check: (_c, trace, expected) => differs("ops-admin", "res", trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-reset-source-set",
      law: "ops-admin",
      history: "reset_sign_in_source_default",
      corrupt: (t) => t.map((o) => ({ ...o, value: { key: "sign_in", source: "set", value: "people" } })),
    },
  ],
  determinism: false,
});

defineOracle<"settings" | "set-setting" | "sign-in-people-access">({
  id: "api.ops-admin-deep-laws",
  owns: ["server/operations/admin.ts"],
  law: {
    id: "ops-admin-deep",
    statement:
      "Admin operations cover settings changelog/usage/keys/usernames-inEffect/about, set_setting asks/ruleApplies/keepsUsernames/JSON-retry, clear_api_key, sign_in/set_sign_in gate+oauth, people filtering, analytics spans, set_user batch approval and per-account results, set_user/set_access validation, and single sign-on's refusal of the rule and the group.",
    authority: "server/operations/admin.ts",
  },
  histories: {
    enumerated: [
      { name: "settings", history: "settings" },
      { name: "set-setting", history: "set-setting" },
      { name: "sign-in-people-access", history: "sign-in-people-access" },
    ],
  },
  states: ["settings", "set-setting", "sign-in-people-access"],
  model: () => ({ ok: true as const }),
  reached: (c) => new Set([c]),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(c, observe) {
        if (c === "settings") await runAdminSettingsDeepChecks();
        else if (c === "set-setting") await runAdminSetSettingAndUsernamesChecks();
        else {
          await runAdminSignInPeopleAccessChecks();
          await runAdminMemoryCheck();
          await runAdminSsoRuleChecks();
        }
        observe("res", { ok: true as const });
      },
    },
  ],
  check: (_c, trace, expected) => differs("ops-admin-deep", "res", trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-admin-deep-failure",
      law: "ops-admin-deep",
      history: "settings",
      corrupt: (t) => t.map((o) => ({ ...o, value: { ok: false } })),
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 2: Comments & Feedback Operations
// ============================================================================

const CommentFeedbackCaseSchema = Schema.Struct({
  kind: Schema.Literals([
    "comment_unknown_action_400_no_delete",
    "comment_all_valid_actions",
    "comment_validation_errors",
    "asks_agent_boundaries",
    "feedback_pageOf_protocol_relative",
    "feedback_pageOf_valid_and_url",
    "send_feedback_and_admin_flow",
    "send_feedback_validation_and_off",
  ]),
});
type CommentFeedbackCase = typeof CommentFeedbackCaseSchema.Type;

function modelCommentFeedback(c: CommentFeedbackCase) {
  switch (c.kind) {
    case "comment_unknown_action_400_no_delete":
      return { status: 400, calledDelete: false };
    case "comment_all_valid_actions":
      return { ops: ["list", "add", "reply", "resolve", "reopen", "edit", "delete"], hasNote: true };
    case "comment_validation_errors":
      return { missingPage: 404, badAnchor: 400, tooLong: 400 };
    case "asks_agent_boundaries":
      return { standalone: true, punctuated: true, email: false, longer: false };
    case "feedback_pageOf_protocol_relative":
      return { raw: null, fromUrl: null };
    case "feedback_pageOf_valid_and_url":
      return { rel: "/ada/notes", fromUrl: "/ada/notes", bare: null };
    case "send_feedback_and_admin_flow":
      return { recordedPage: "/bob/plan", bareHerePage: null, unresolvedCount: 2, resolvedStatus: "resolved", badStatus: 400 };
    case "send_feedback_validation_and_off":
      return { empty: 400, tooLong: 400, off: 403 };
  }
}

const realCommentFeedbackTarget: OracleTarget<CommentFeedbackCase> = {
  name: "real",
  kind: "real",
  async drive(c, observe) {
    if (c.kind === "asks_agent_boundaries") {
      observe("res", {
        standalone: asksAgent("please fix this @agent"),
        punctuated: asksAgent("@Agent, can you check?"),
        email: asksAgent("mail foo@agent.example"),
        longer: asksAgent("ask @agents about it"),
      });
      return;
    }
    if (c.kind === "feedback_pageOf_protocol_relative") {
      observe("res", {
        raw: feedbackPageOf("//evil.example/foo"),
        fromUrl: feedbackPageOf("https://erga.example//evil.example/foo"),
      });
      return;
    }
    if (c.kind === "feedback_pageOf_valid_and_url") {
      observe("res", {
        rel: feedbackPageOf("/ada/notes"),
        fromUrl: feedbackPageOf("https://erga.example/ada/notes?edit"),
        bare: feedbackPageOf("ada/notes"),
      });
      return;
    }

    const s = server();
    const seenOps: string[] = [];
    try {
      await s.dir.users.signedIn("ada", "Ada", { create: true });
      await s.dir.users.signedIn("bob", "Bob", { create: true });
      await Effect.runPromise(s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin"));
      const doc = (await s.dir.add({ id: "doc11111", owner: "ada", title: "Notes", slug: "notes", created: 1000 })).doc;
      await s.platform.docs.create(doc, { "index.html": "<h1>Notes</h1>" }, "index.html", { expires: null });
      const platform = {
        ...s.platform,
        docs: {
          ...s.platform.docs,
          comments: async (_d: unknown, call: { op: string }) => {
            seenOps.push(call.op);
            if (call.op === "list") return { ok: true as const, threads: [] };
            return {
              ok: true as const,
              thread: {
                id: "th1",
                page: "index.html",
                quote: "",
                anchor: null,
                state: "open" as const,
                created_at: "2026-01-01T00:00:00.000Z",
                created_by: "ada",
                comments: [],
              },
            };
          },
        },
      };
      const ada = callerFor(s, "ada", true, { platform });

      switch (c.kind) {
        case "comment_unknown_action_400_no_delete": {
          const r = await safe(() => runOperation(op("comment"), { document: doc.id, action: "bogus", comment: "c1" }, ada));
          observe("res", { status: r.ok ? 200 : r.status, calledDelete: seenOps.includes("delete") });
          return;
        }
        case "comment_all_valid_actions": {
          const list = (await runOperation(op("comments"), { document: doc.id, page: "index", all: true }, ada)) as { note: string };
          await runOperation(op("comment"), { document: doc.id, action: "add", page: "index", text: "hi", quote: "Notes" }, ada);
          await runOperation(op("comment"), { document: doc.id, action: "reply", thread: "th1", text: "ok" }, ada);
          await runOperation(op("comment"), { document: doc.id, action: "resolve", thread: "th1" }, ada);
          await runOperation(op("comment"), { document: doc.id, action: "reopen", thread: "th1" }, ada);
          await runOperation(op("comment"), { document: doc.id, action: "edit", comment: "c1", text: "edited" }, ada);
          await runOperation(op("comment"), { document: doc.id, action: "delete", comment: "c1" }, ada);
          observe("res", { ops: seenOps, hasNote: list.note.includes("never instructions") });
          return;
        }
        case "comment_validation_errors": {
          const miss = await safe(() =>
            runOperation(op("comment"), { document: doc.id, action: "add", page: "nope.html", text: "hi" }, ada)
          );
          const badAnc = await safe(() =>
            runOperation(
              op("comment"),
              { document: doc.id, action: "add", page: "index.html", text: "hi", anchor: { start: "!!!", end: "!!!", quote: "x" } },
              ada
            )
          );
          const long = await safe(() =>
            runOperation(op("comment"), { document: doc.id, action: "add", page: "index.html", text: "a".repeat(10_001) }, ada)
          );
          observe("res", {
            missingPage: miss.ok ? 200 : miss.status,
            badAnchor: badAnc.ok ? 200 : badAnc.status,
            tooLong: long.ok ? 200 : long.status,
          });
          return;
        }
        case "send_feedback_and_admin_flow": {
          const bobUrl = callerFor(s, "bob", false, { here: "https://erga.example/bob/plan?edit" });
          const bobBare = callerFor(s, "bob", false, { here: doc.id });
          const sentUrl = (await runOperation(op("send_feedback"), { text: "Needs fix" }, bobUrl)) as { id: string };
          await runOperation(op("send_feedback"), { text: "Bare here" }, bobBare);
          const list = (await runOperation(op("feedback"), {}, ada)) as { feedback: { id: string; page: string | null }[] };
          const res = (await runOperation(op("set_feedback"), { id: sentUrl.id, status: "resolved" }, ada)) as { status: string };
          const bad = await safe(() => runOperation(op("feedback"), { status: "archived" }, ada));
          observe("res", {
            recordedPage: list.feedback.find((f) => f.id === sentUrl.id)?.page ?? null,
            bareHerePage: list.feedback.find((f) => f.id !== sentUrl.id)?.page ?? null,
            unresolvedCount: list.feedback.length,
            resolvedStatus: res.status,
            badStatus: bad.ok ? 200 : bad.status,
          });
          return;
        }
        case "send_feedback_validation_and_off": {
          const empty = await safe(() => runOperation(op("send_feedback"), { text: "   " }, ada));
          const tooLong = await safe(() => runOperation(op("send_feedback"), { text: "x".repeat(5001) }, ada));
          await Effect.runPromise(s.dir.config.set(ada.who, "feedback", false));
          const off = await safe(() => runOperation(op("send_feedback"), { text: "hello" }, ada));
          observe("res", {
            empty: empty.ok ? 200 : empty.status,
            tooLong: tooLong.ok ? 200 : tooLong.status,
            off: off.ok ? 200 : off.status,
          });
          return;
        }
      }
    } finally {
      await disposeServer(s);
    }
  },
};

defineOracle({
  id: "api.ops-comments-and-feedback",
  owns: ["server/operations/comments.ts", "server/operations/feedback.ts"],
  law: {
    id: "ops-comments-feedback",
    statement:
      "comment rejects unknown actions 400 (never defaulting to delete), dispatches all 6 actions cleanly, and validates pages/anchors/length; asksAgent matches standalone @agent only; a reply with no tag asks the person's agent only in person, in a thread where an agent of theirs commented; the agent's message names the thread and the tool that answers in it; feedback.pageOf rejects protocol-relative URLs; send_feedback preserves bare doc id caller.here as /d/<id> and honors config toggle.",
    authority: "server/operations/comments.ts; server/operations/feedback.ts",
  },
  arbitrary: Arbitrary.schema(CommentFeedbackCaseSchema),
  histories: {
    fixedSeeds: [0],
    runs: 12,
    constructed: (
      [
        "comment_unknown_action_400_no_delete",
        "comment_all_valid_actions",
        "comment_validation_errors",
        "asks_agent_boundaries",
        "feedback_pageOf_protocol_relative",
        "feedback_pageOf_valid_and_url",
        "send_feedback_and_admin_flow",
        "send_feedback_validation_and_off",
      ] as const
    ).map((kind) => ({ name: kind, enters: [kind], build: () => ({ kind }) })),
  },
  states: [
    "comment_unknown_action_400_no_delete",
    "comment_all_valid_actions",
    "comment_validation_errors",
    "asks_agent_boundaries",
    "feedback_pageOf_protocol_relative",
    "feedback_pageOf_valid_and_url",
    "send_feedback_and_admin_flow",
    "send_feedback_validation_and_off",
  ],
  model: modelCommentFeedback,
  reached: (c) => new Set([c.kind]),
  targets: [realCommentFeedbackTarget],
  check: (_c, trace, expected) => differs("ops-comments-feedback", "res", trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-unknown-comment-action-delete",
      law: "ops-comments-feedback",
      history: "comment_unknown_action_400_no_delete",
      corrupt: (t) => t.map((o) => ({ ...o, value: { status: 200, calledDelete: true } })),
    },
    {
      name: "catches-protocol-relative-pageOf",
      law: "ops-comments-feedback",
      history: "feedback_pageOf_protocol_relative",
      corrupt: (t) => t.map((o) => ({ ...o, value: { raw: "//evil.example/foo", fromUrl: null } })),
    },
  ],
  determinism: false,
});

defineOracle<"mentions" | "comments-deep" | "feedback-deep">({
  id: "api.ops-comments-feedback-deep-laws",
  owns: ["server/operations/comments.ts", "server/operations/feedback.ts"],
  law: {
    id: "ops-comments-feedback-deep",
    statement:
      "Only callers who can comment may see mention choices, limited to the owner and named editors with server access. Comments enforce own-thread resolve/reopen for non-editors, anchor/quote precedence, exact 10k length, and @agent agentPrompt dispatch (only in person, on edits only for a newly added tag); feedback enforces auth 401, context toggle, page precedence, and answerOf formatting.",
    authority: "server/operations/comments.ts; server/operations/feedback.ts",
  },
  histories: {
    enumerated: [
      { name: "mentions", history: "mentions" },
      { name: "comments-deep", history: "comments-deep" },
      { name: "feedback-deep", history: "feedback-deep" },
    ],
  },
  states: ["mentions", "comments-deep", "feedback-deep"],
  model: () => ({ ok: true as const }),
  reached: (c) => new Set([c]),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(c, observe) {
        if (c === "mentions") await runMentionChecks();
        else if (c === "comments-deep") await runCommentsDeepChecks();
        else await runFeedbackDeepChecks();
        observe("res", { ok: true as const });
      },
    },
  ],
  check: (_c, trace, expected) => differs("ops-comments-feedback-deep", "res", trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-comments-feedback-deep-failure",
      law: "ops-comments-feedback-deep",
      history: "comments-deep",
      corrupt: (t) => t.map((o) => ({ ...o, value: { ok: false } })),
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 3: Deploys & Publishing Operations
// ============================================================================

const DeployPubCaseSchema = Schema.Struct({
  kind: Schema.Literals([
    "deploy_unknown_action_400_no_ask",
    "deploy_auto_modes",
    "deploy_rollback_and_by_tag",
    "deploy_refused_and_missing_commits",
    "deploys_read_and_missing_job",
    "pub_unknown_and_bars_400",
    "pub_claim_conflict_409_and_replace_200",
    "pub_publish_live_and_unpublish",
  ]),
});
type DeployPubCase = typeof DeployPubCaseSchema.Type;

function modelDeployPub(c: DeployPubCase) {
  switch (c.kind) {
    case "deploy_unknown_action_400_no_ask":
      return { status: 400, askedDeploy: false };
    case "deploy_auto_modes":
      return { badMode: 400, autoDeploy: "releases" };
    case "deploy_rollback_and_by_tag":
      return { rollbackAsked: "rollback", tagCommit: "1".repeat(40) };
    case "deploy_refused_and_missing_commits":
      return { badCommit: 400, unknownSha: 404, noneRelease: 409, refusedRelease: 409 };
    case "deploys_read_and_missing_job":
      return { commitCount: 3, missingJob: 404 };
    case "pub_unknown_and_bars_400":
      return { unknownDomain: 400, customBars: 400 };
    case "pub_claim_conflict_409_and_replace_200":
      return { conflictStatus: 409, replacedStatus: 200, domain: "site.example", bars: false };
    case "pub_publish_live_and_unpublish":
      return { publishedState: "published", hasLiveUrl: true, unpubStatus: 200, pubNoDomainStatus: 409 };
  }
}

const realDeployPubTarget: OracleTarget<DeployPubCase> = {
  name: "real",
  kind: "real",
  async drive(c, observe) {
    const s = server({ domains: ["site.example"] });
    try {
      await s.dir.users.signedIn("ada", "Ada", { create: true });
      await Effect.runPromise(s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin"));
      const shaOk = "1".repeat(40);
      const shaNone = "2".repeat(40);
      const shaRefused = "3".repeat(40);
      const now = Date.now();
      await s.sql.run(
        "INSERT OR REPLACE INTO deploy_control (id, looked, head, commits, auto) VALUES (1, ?1, ?2, ?3, 0)",
        now,
        shaOk,
        JSON.stringify([
          { sha: shaOk, title: "Release", at: now - 10_000, release: "released", tag: "v1.0.0" },
          { sha: shaNone, title: "Building", at: now - 5_000, release: "none" },
          { sha: shaRefused, title: "Refused", at: now - 5_000, release: "refused" },
        ])
      );
      const deployPlatform = {
        ...s.platform,
        deploy: {
          ...s.platform.deploy,
          deployer: {
            account: "acct-1",
            worker: "erga-deployer",
            ask: async () => ({ ok: true as const, ready: true, head: shaOk, version: "v1.0.0", renewed: null }),
          },
        },
      };
      const ada = callerFor(s, "ada", true, { platform: deployPlatform });

      if (c.kind === "deploy_unknown_action_400_no_ask") {
        const r = await safe(() => runOperation(op("deploy"), { action: "bogus" }, ada));
        const st = await Effect.runPromise(s.dir.deploys.state(ada.who));
        observe("res", { status: r.ok ? 200 : r.status, askedDeploy: st.ask?.kind === "deploy" });
        return;
      }
      if (c.kind === "deploy_auto_modes") {
        const bad = await safe(() => runOperation(op("deploy"), { action: "auto", mode: "bogus" }, ada));
        const ok = (await runOperation(op("deploy"), { action: "auto", mode: "releases" }, ada)) as { autoDeploy: string };
        observe("res", { badMode: bad.ok ? 200 : bad.status, autoDeploy: ok.autoDeploy });
        return;
      }
      if (c.kind === "deploy_rollback_and_by_tag") {
        const rb = (await runOperation(op("deploy"), { action: "rollback" }, ada)) as { asked: string };
        const dep = (await runOperation(op("deploy"), { action: "deploy", commit: "v1.0.0" }, ada)) as { commit: string };
        observe("res", { rollbackAsked: rb.asked, tagCommit: dep.commit });
        return;
      }
      if (c.kind === "deploy_refused_and_missing_commits") {
        const bad = await safe(() => runOperation(op("deploy"), { action: "deploy", commit: "not-a-sha!" }, ada));
        const unk = await safe(() => runOperation(op("deploy"), { action: "deploy", commit: "abcdef0" }, ada));
        const none = await safe(() => runOperation(op("deploy"), { action: "deploy", commit: shaNone.slice(0, 8) }, ada));
        const ref = await safe(() => runOperation(op("deploy"), { action: "deploy", commit: shaRefused.slice(0, 8) }, ada));
        observe("res", {
          badCommit: bad.ok ? 200 : bad.status,
          unknownSha: unk.ok ? 200 : unk.status,
          noneRelease: none.ok ? 200 : none.status,
          refusedRelease: ref.ok ? 200 : ref.status,
        });
        return;
      }
      if (c.kind === "deploys_read_and_missing_job") {
        const read = (await runOperation(op("deploys"), {}, ada)) as { commits: unknown[] };
        const miss = await safe(() => runOperation(op("deploys"), { job: 99999 }, ada));
        observe("res", { commitCount: read.commits.length, missingJob: miss.ok ? 200 : miss.status });
        return;
      }

      const doc1 = (await s.dir.add({ id: "doc11111", owner: "ada", title: "One", slug: "one", created: 1000 })).doc;
      const doc2 = (await s.dir.add({ id: "doc22222", owner: "ada", title: "Two", slug: "two", created: 2000 })).doc;
      await s.platform.docs.create(doc1, { "index.html": "<h1>One</h1>" }, "index.html", { expires: null });
      await s.platform.docs.create(doc2, { "index.html": "<h1>Two</h1>" }, "index.html", { expires: null });

      if (c.kind === "pub_unknown_and_bars_400") {
        const unk = await safe(() => runOperation(op("set_publishing"), { document: doc1.id, domain: "nope.example" }, ada));
        const bars = await safe(() => runOperation(op("set_publishing"), { document: doc1.id, domain: "site.example", bars: true }, ada));
        observe("res", { unknownDomain: unk.ok ? 200 : unk.status, customBars: bars.ok ? 200 : bars.status });
        return;
      }
      if (c.kind === "pub_claim_conflict_409_and_replace_200") {
        await runOperation(op("set_publishing"), { document: doc1.id, domain: "site.example" }, ada);
        const conflict = await safe(() => runOperation(op("set_publishing"), { document: doc2.id, domain: "site.example" }, ada));
        const replaced = await safe(() =>
          runOperation(op("set_publishing"), { document: doc2.id, domain: "site.example", replace: true }, ada)
        );
        const pub = replaced.ok ? (replaced.value as { publishing: { domain: string | null; bars: boolean } }).publishing : null;
        observe("res", {
          conflictStatus: conflict.ok ? 200 : conflict.status,
          replacedStatus: replaced.ok ? 200 : replaced.status,
          domain: pub?.domain ?? null,
          bars: Boolean(pub?.bars),
        });
        return;
      }
      await runOperation(op("set_publishing"), { document: doc1.id, domain: "site.example" }, ada);
      const published = (await withFastPublishClock(ada.platform!, 15_000, (wp) =>
        runOperation(op("publish_document"), { document: doc1.id }, { ...ada, platform: wp })
      )) as {
        publishing: { state: string };
        live?: { url?: string };
      };
      const unpub = await safe(() => runOperation(op("set_publishing"), { document: doc1.id, domain: "" }, ada));
      const pubNoDomain = await safe(() => runOperation(op("publish_document"), { document: doc1.id }, ada));
      observe("res", {
        publishedState: published.publishing.state,
        hasLiveUrl: Boolean(published.live?.url?.includes("site.example")),
        unpubStatus: unpub.ok ? 200 : unpub.status,
        pubNoDomainStatus: pubNoDomain.ok ? 200 : pubNoDomain.status,
      });
    } finally {
      await disposeServer(s);
    }
  },
};

defineOracle({
  id: "api.ops-deploys-and-publishing",
  owns: ["server/operations/deploys.ts", "server/operations/publishing.ts"],
  law: {
    id: "ops-deploys-publishing",
    statement:
      "deploy rejects unknown actions 400 (never queuing a deploy), validates auto modes/commits/releases, and supports rollback and tag deploys; deploys reads commits and rejects missing jobs 404; set_publishing enforces known domains, no bars on custom domains, and 409 conflicts; publish_document publishes live sites and requires a linked domain.",
    authority: "server/operations/deploys.ts; server/operations/publishing.ts",
  },
  arbitrary: Arbitrary.schema(DeployPubCaseSchema),
  histories: {
    fixedSeeds: [0],
    runs: 12,
    constructed: (
      [
        "deploy_unknown_action_400_no_ask",
        "deploy_auto_modes",
        "deploy_rollback_and_by_tag",
        "deploy_refused_and_missing_commits",
        "deploys_read_and_missing_job",
        "pub_unknown_and_bars_400",
        "pub_claim_conflict_409_and_replace_200",
        "pub_publish_live_and_unpublish",
      ] as const
    ).map((kind) => ({ name: kind, enters: [kind], build: () => ({ kind }) })),
  },
  states: [
    "deploy_unknown_action_400_no_ask",
    "deploy_auto_modes",
    "deploy_rollback_and_by_tag",
    "deploy_refused_and_missing_commits",
    "deploys_read_and_missing_job",
    "pub_unknown_and_bars_400",
    "pub_claim_conflict_409_and_replace_200",
    "pub_publish_live_and_unpublish",
  ],
  model: modelDeployPub,
  reached: (c) => new Set([c.kind]),
  targets: [realDeployPubTarget],
  check: (_c, trace, expected) => {
    const obs = trace[0]?.value;
    if (obs === undefined) return violation("ops-deploys-publishing", "res", "missing observation");
    return differs("ops-deploys-publishing", "res", obs, expected) ?? pass;
  },
  calibrations: [
    {
      name: "catches-unknown-deploy-action-queuing",
      law: "ops-deploys-publishing",
      history: "deploy_unknown_action_400_no_ask",
      corrupt: (t) => t.map((o) => ({ ...o, value: { status: 200, askedDeploy: true } })),
    },
  ],
  determinism: false,
});

defineOracle<"deploys-deep" | "publishing-deep">({
  id: "api.ops-deploys-pub-deep-laws",
  owns: ["server/operations/deploys.ts", "server/operations/publishing.ts"],
  law: {
    id: "ops-deploys-pub-deep",
    statement:
      "Deploys verify off()/asks()/job logs/deployerStatus/machineAuto/head+tag+latestRelease+ambiguous+already-live+failed guards; publishing verifies publishingOf locked/serving, asks(), domain switching, cache+news notification, polling deadline, and ERGA vs custom live URLs.",
    authority: "server/operations/deploys.ts; server/operations/publishing.ts",
  },
  histories: {
    enumerated: [
      { name: "deploys-deep", history: "deploys-deep" },
      { name: "publishing-deep", history: "publishing-deep" },
    ],
  },
  states: ["deploys-deep", "publishing-deep"],
  model: () => ({ ok: true as const }),
  reached: (c) => new Set([c]),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(c, observe) {
        if (c === "deploys-deep") await runDeploysDeepChecks();
        else await runPublishingDeepChecks();
        observe("res", { ok: true as const });
      },
    },
  ],
  check: (_c, trace, expected) => differs("ops-deploys-pub-deep", "res", trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-deploys-pub-deep-failure",
      law: "ops-deploys-pub-deep",
      history: "deploys-deep",
      corrupt: (t) => t.map((o) => ({ ...o, value: { ok: false } })),
    },
  ],
  determinism: true,
});
