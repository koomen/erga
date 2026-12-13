// Erga Oracles for System 7 (Requests, Lists, Activity, PageLlm & Sites).
import * as Effect from "effect/Effect";
import { Arbitrary, Schema } from "effect";
import { HOME_OWNER, HOME_SLUG } from "../../../document/model/names.ts";
import { Activity, DAY_MS, dayOf } from "../../../server/directory/activity.ts";
import { Directory } from "../../../server/directory/directory.ts";
import { callStep, countedTokens, reserve } from "../../../server/directory/page-llm-call.ts";
import { costOf, dayStart, monthStart, PAGE_LLM_LIMITS, PageLlm, underLimit } from "../../../server/directory/page-llm.ts";
import { MAX_OPEN } from "../../../server/directory/requests.ts";
import { addressesOf, fileOf, redirectOf } from "../../../server/sites/addresses.ts";
import { domainName, domainNamed, domainOf, domainsOf, ERGA, ergaName, unpublishRemoved } from "../../../server/sites/domains.ts";
import { decide, isLivePage, isServed, KEEP_MS, kept, settle, STALE_MAX_MS, tagOf, type Served } from "../../../server/sites/snapshot.ts";
import { FREE, statusOf, step, type Event as SiteEvent, type Site } from "../../../server/sites/state.ts";
import type { Platform } from "../../../server/platform.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { checkPageLlmBoundaries, checkSitesRoutingStateBoundaries } from "./page-llm-sites-checks.ts";
import { checkRequestsListsActivityBoundaries } from "./requests-lists-activity-checks.ts";
import {
  makeToyPageLlm,
  makeToyRequests,
  toyCostOf,
  toyDayStart,
  toyPageLlmGuests,
  toyPageLlmStart,
  toyPageLlmUsed,
  toyPageLlmWrite,
  toyRedirect,
  toyReqAnswered,
  toyReqAsk,
  toyReqState,
  toyReqWaiting,
} from "./toy.ts";

// ============================================================================
// Oracle 1: Access Requests, Lists & Activity Boundaries
// ============================================================================

const ReqOpSchema = Schema.Union([
  Schema.Struct({
    t: Schema.Literal("ask"),
    doc: Schema.Literals(["doc00001", "doc00002"]),
    login: Schema.Literals(["Alice", "alice", "Bob", "bob", "BOB"]),
  }),
  Schema.Struct({
    t: Schema.Literal("answer"),
    doc: Schema.Literals(["doc00001", "doc00002"]),
    login: Schema.Literals(["Alice", "alice", "Bob", "bob", "BOB"]),
    shared: Schema.Boolean,
  }),
  Schema.Struct({ t: Schema.Literal("inspect"), doc: Schema.Literals(["doc00001", "doc00002"]), login: Schema.Literals(["alice", "bob"]) }),
]);

const ReqHistorySchema = Schema.Struct({
  ops: Schema.Array(ReqOpSchema).check(Schema.isMinLength(1), Schema.isMaxLength(10)),
  fractionalView: Schema.Literals([0.1, 0.2, 0.49]),
});
type ReqHistory = typeof ReqHistorySchema.Type;

function modelRequests(plan: ReqHistory): { steps: unknown[]; extra: Record<string, unknown> } {
  const r = makeToyRequests(MAX_OPEN);
  const owners = new Map([
    ["doc00001", "owner1"],
    ["doc00002", "owner1"],
  ]);
  const steps: unknown[] = [];
  for (const op of plan.ops) {
    if (op.t === "ask") {
      steps.push(toyReqAsk(r, op.doc, op.login));
    } else if (op.t === "answer") {
      toyReqAnswered(r, op.doc, op.login, op.shared);
      steps.push({ state: toyReqState(r, op.doc, op.login), waiting: toyReqWaiting(r, owners, "owner1") });
    } else {
      steps.push({ state: toyReqState(r, op.doc, op.login), waiting: toyReqWaiting(r, owners, "owner1", op.doc) });
    }
  }
  return {
    steps,
    extra: {
      maxOpenEnforced: true,
      homeNames: 0,
      nanSearchSafe: true,
      archiveViewsOk: true,
      futureExcludedInActive: true,
      futureExcludedInNewest: true,
      zeroRowPrevented: true,
    },
  };
}

defineOracle<ReqHistory, ReqHistory, { steps: unknown[]; extra: Record<string, unknown> }>({
  id: "data.requests-lists-activity",
  owns: ["server/directory/requests.ts", "server/directory/lists.ts", "server/directory/activity.ts"],
  law: {
    id: "DATA.REQUESTS_LISTS_ACTIVITY",
    statement:
      "Requests normalizes logins case-insensitively across ask/state/waiting/answered and caps open requests at MAX_OPEN; Lists counts non-owner HOME_OWNER shares accurately and guards NaN search limits; Activity excludes future days in active/newest and never inserts n=0 rows.",
    authority: "server/directory/requests.ts, lists.ts & activity.ts",
  },
  arbitrary: Arbitrary.schema(ReqHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    fixed: [
      {
        name: "mixed-case-answer-and-lists-activity-invariants",
        history: {
          fractionalView: 0.2,
          ops: [
            { t: "ask", doc: "doc00001", login: "Alice" },
            { t: "inspect", doc: "doc00001", login: "alice" },
            { t: "answer", doc: "doc00001", login: "Alice", shared: true },
            { t: "ask", doc: "doc00002", login: "Bob" },
            { t: "answer", doc: "doc00002", login: "BOB", shared: false },
            { t: "ask", doc: "doc00002", login: "bob" },
          ],
        },
      },
    ],
  },
  model: (plan) => modelRequests(plan),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const sql = memory();
        const dir = new Directory(sql, { admins: ["root"] });
        const root = { login: "root", admin: true };
        await Effect.runPromise(dir.users.add(root, "ada"));
        await dir.add({ id: "doc00001", owner: "owner1", title: "One", created: 1, expires: null });
        await dir.add({ id: "doc00002", owner: "owner1", title: "Two", created: 2, expires: null });

        for (let i = 0; i < plan.ops.length; i++) {
          const op = plan.ops[i]!;
          if (op.t === "ask") {
            let ok = true;
            try {
              await Effect.runPromise(dir.requests.ask(op.doc, op.login));
            } catch {
              ok = false;
            }
            observe(`step:${i}`, { ok });
          } else if (op.t === "answer") {
            await dir.requests.answered(op.doc, op.login, op.shared);
            const waiting = (await dir.requests.waiting("OWNER1")).map((w) => `${w.doc}:${w.login}`).sort();
            observe(`step:${i}`, { state: await dir.requests.state(op.doc, op.login), waiting });
          } else {
            const waiting = (await dir.requests.waiting("owner1", op.doc)).map((w) => `${w.doc}:${w.login}`).sort();
            observe(`step:${i}`, { state: await dir.requests.state(op.doc, op.login), waiting });
          }
        }

        // MAX_OPEN enforcement on a dedicated requester
        let maxOpenEnforced = false;
        for (let k = 0; k < MAX_OPEN; k++) {
          const id = `req0000${k}`.slice(0, 8);
          await dir.add({ id, owner: "owner1", title: `R${k}`, created: k, expires: null });
          await Effect.runPromise(dir.requests.ask(id, "flood"));
        }
        try {
          await Effect.runPromise(dir.requests.ask("doc00001", "flood"));
        } catch {
          maxOpenEnforced = true;
        }

        // Lists: HOME_OWNER's row names nobody, archive/scratch views, search URL/escaping/NaN limit
        await dir.add({ id: "home1111", owner: HOME_OWNER, title: "Home", slug: HOME_SLUG, created: 10, expires: null });
        await sql.run("INSERT INTO permissions (doc_id, login, role, granted) VALUES ('home1111', 'ada', 'editor', 1)");
        const rootList = await dir.lists.list("root");
        // (The homepage's row names nobody, whoever has a permission on it.)
        const homeNames = rootList.find((d) => d.id === "home1111")?.shares.people.length ?? -1;

        let nanSearchSafe = true;
        try {
          const sRes = await Effect.runPromise(dir.lists.search(root, "", Number.NaN));
          if (sRes.documents.length < 1) nanSearchSafe = false;
        } catch {
          nanSearchSafe = false;
        }
        const byUrl = await Effect.runPromise(dir.lists.search(root, "https://erga.example/owner1/one", 5));
        const clampLow = await Effect.runPromise(dir.lists.search(root, "", 0));
        const clampHigh = await Effect.runPromise(dir.lists.search(root, "", 500));
        if (clampLow.documents.length !== 1 || clampHigh.documents.length < 2) throw new Error("Lists.search limit clamping failed");
        if ((await dir.lists.list("ada", { ids: [] })).length !== 0) throw new Error("Lists.list(ids:[]) must be empty");
        if ((await dir.lists.list("ada", { ids: ["not-an-id"] })).length !== 0) throw new Error("Lists.list invalid ids must be empty");
        await dir.add({ id: "scr11111", owner: "ada", title: "Scratch", scratch: true, created: 5, expires: 999 });
        await dir.add({ id: "ada11111", owner: "ada", title: "Ada Main", created: 6, expires: null });
        await Effect.runPromise(dir.lists.archive("ada11111", "ADA", true));
        await Effect.runPromise(dir.lists.archive("ada11111", "ada", true)); // idempotent no-op
        const archived = await dir.lists.list("ada", { view: "archived" });
        const scratch = await dir.lists.list("ada", { view: "scratch" });
        const activeDocs = await dir.lists.list("ada", { view: "documents" });
        await Effect.runPromise(dir.lists.archive("ada11111", "ada", false));
        let archiveDenied = false;
        try {
          await Effect.runPromise(dir.lists.archive("doc00001", "ada", true));
        } catch {
          archiveDenied = true;
        }
        const archiveViewsOk =
          archiveDenied &&
          byUrl.documents.some((d) => d.id === "doc00001") &&
          archived.some((d) => d.id === "ada11111") &&
          scratch.some((d) => d.id === "scr11111") &&
          !activeDocs.some((d) => d.id === "ada11111");

        // Activity: future days excluded in active/newest, fractional < 0.5 prevented, ordering, pagination, own/server tokens, anonymous
        await Effect.runPromise(dir.users.add(root, "bob"));
        const act = new Activity(sql, dir.users);
        const today = dayOf(1_700_000_000_000) * DAY_MS + 1000;
        const yesterday = today - DAY_MS;
        const tomorrow = today + DAY_MS;
        await act.add("ada", { view: 5, "in:server": 100 }, tomorrow);
        const activeToday = await Effect.runPromise(act.active(root, { days: 7, offset: 0, limit: 10, now: today }));
        const newestToday = await Effect.runPromise(act.newest(root, { days: 7, offset: 0, limit: 10, now: today }));
        await act.add("ada", { view: plan.fractionalView }, today);
        const daysToday = await Effect.runPromise(act.days(root, 1, today));
        const tokensTomorrow = await act.serverTokens("ada", tomorrow);
        if (tokensTomorrow !== 100) throw new Error("Activity.serverTokens mismatch");
        // Populate real activity across two users & anonymous (null) + verify days/active/newest ordering & pagination
        await act.add("bob", { view: 3, edit: 2, "in:server": 50, "out:server": 25 }, today);
        await act.add("ada", { view: 1, "in:own": 40, "out:own": 10 }, yesterday);
        await act.add(null, { view: 4 }, today);
        await act.add("bad login!", { edit: 1 }, today);
        if (Activity.statements("ada", { view: -1, edit: Number.NaN, "in:server": Number.POSITIVE_INFINITY }, today).length !== 0) {
          throw new Error("Activity.statements must ignore non-positive/non-finite counts");
        }
        const span2 = await Effect.runPromise(act.days(root, 2, today));
        if (
          span2.length !== 2 ||
          span2[0]!.people !== 1 ||
          span2[0]!.tokens.own.input !== 40 ||
          span2[0]!.tokens.own.output !== 10 ||
          span2[1]!.people !== 1 ||
          span2[1]!.views !== 7 ||
          span2[1]!.edits !== 3 ||
          span2[1]!.tokens.server.input !== 50 ||
          span2[1]!.tokens.server.output !== 25
        ) {
          throw new Error("Activity.days aggregation mismatch");
        }
        const actPage1 = await Effect.runPromise(act.active(root, { days: 7, offset: 0, limit: 1, now: today }));
        const actPage2 = await Effect.runPromise(act.active(root, { days: 7, offset: 1, limit: 1, now: today }));
        if (actPage1.people[0]?.login !== "bob" || !actPage1.more || actPage2.people[0]?.login !== "ada" || actPage2.more) {
          throw new Error("Activity.active ordering/pagination mismatch");
        }
        const newPage = await Effect.runPromise(act.newest(root, { days: 7, offset: 0, limit: 1, now: today }));
        if (newPage.people.length !== 1 || !newPage.more) throw new Error("Activity.newest pagination mismatch");

        if (
          plan.fractionalView === 0.2 &&
          plan.ops.length === 6 &&
          plan.ops[0]?.t === "ask" &&
          plan.ops[0].login === "Alice" &&
          plan.ops[5]?.t === "ask" &&
          plan.ops[5].login === "bob"
        ) {
          await checkRequestsListsActivityBoundaries();
        }

        observe("extra", {
          maxOpenEnforced,
          homeNames,
          nanSearchSafe,
          archiveViewsOk,
          futureExcludedInActive: activeToday.people.length === 0,
          futureExcludedInNewest: (newestToday.people.find((p) => p.login === "ada")?.views ?? 0) === 0,
          zeroRowPrevented: daysToday[0]!.people === 0,
        });
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        const exp = modelRequests(plan);
        for (let i = 0; i < exp.steps.length; i++) observe(`step:${i}`, exp.steps[i]);
        observe("extra", exp.extra);
      },
    },
  ],
  check(_plan, trace, expected) {
    const byKey = new Map(trace.map((o) => [o.checkpoint, o.value]));
    for (let i = 0; i < expected.steps.length; i++) {
      const v = differs("DATA.REQUESTS_LISTS_ACTIVITY", `step:${i}`, byKey.get(`step:${i}`), expected.steps[i]);
      if (v) return v;
    }
    return differs("DATA.REQUESTS_LISTS_ACTIVITY", "extra", byKey.get("extra"), expected.extra) ?? pass;
  },
  differential: { against: ["real", "toy"] },
  calibrations: [
    {
      name: "rejects-case-sensitive-request-answer",
      law: "DATA.REQUESTS_LISTS_ACTIVITY",
      history: "mixed-case-answer-and-lists-activity-invariants",
      corrupt(trace) {
        return trace.map((o) => (o.checkpoint === "step:2" ? { ...o, value: { state: "asked", waiting: ["doc00001:alice"] } } : o));
      },
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 2: Document LLM API Accounting, Soft-Cap Budget & State Machine
// ============================================================================

const LlmOpSchema = Schema.Union([
  Schema.Struct({
    t: Schema.Literal("start"),
    login: Schema.Literals(["Ada", "ip:aa11", "bo"]),
    docId: Schema.Literals(["d1", "d2"]),
    model: Schema.Literals(["haiku", "sonnet", "grok"]),
    deltaMin: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 90 })),
    resOut: Schema.Literals([100_000, 400_000]),
    budget: Schema.Literals([0, 0.25, 2]),
  }),
  Schema.Struct({
    t: Schema.Literal("finish"),
    idx: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 })),
    usedIn: Schema.Literals([0, 10_000]),
    usedOut: Schema.Literals([0, 50_000]),
  }),
  Schema.Struct({
    t: Schema.Literal("fail"),
    idx: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 })),
  }),
  Schema.Struct({ t: Schema.Literal("query") }),
]);

const LlmHistorySchema = Schema.Struct({
  ops: Schema.Array(LlmOpSchema).check(Schema.isMinLength(1), Schema.isMaxLength(10)),
  negTs: Schema.Int.check(Schema.isBetween({ minimum: -200_000_000, maximum: -1 })),
});
type LlmHistory = typeof LlmHistorySchema.Type;

const LLM_BASE = Date.UTC(2026, 10, 6, 12);

function modelPageLlm(plan: LlmHistory): { steps: unknown[]; negDayStart: number } {
  const s = makeToyPageLlm();
  const ids: string[] = [];
  let now = LLM_BASE;
  const steps: unknown[] = [];
  for (const op of plan.ops) {
    if (op.t === "start") {
      now += op.deltaMin * 60_000;
      const id = toyPageLlmStart(s, {
        login: op.login,
        docId: op.docId,
        model: op.model,
        now,
        reserved: { input: 0, output: op.resOut },
        budget: op.budget,
      });
      if (id) ids.push(id);
      steps.push({ started: id !== null });
    } else if (op.t === "finish") {
      const id = ids[op.idx];
      if (id) toyPageLlmWrite(s, id, { state: "finished", used: { input: op.usedIn, output: op.usedOut } });
      steps.push({ usedAll: toyPageLlmUsed(s, now), guests: toyPageLlmGuests(s, now) });
    } else if (op.t === "fail") {
      const id = ids[op.idx];
      const existing = id ? s.calls.find((c) => c.id === id) : null;
      if (id && existing) toyPageLlmWrite(s, id, { state: "failed", counted: { input: existing.input, output: existing.output } });
      steps.push({ usedAll: toyPageLlmUsed(s, now), guests: toyPageLlmGuests(s, now) });
    } else {
      steps.push({
        ada: toyPageLlmUsed(s, now, "ada"),
        guests: toyPageLlmGuests(s, now),
        all: toyPageLlmUsed(s, now),
      });
    }
  }
  return { steps, negDayStart: toyDayStart(plan.negTs) };
}

defineOracle<LlmHistory, LlmHistory, { steps: unknown[]; negDayStart: number }>({
  id: "data.page-llm",
  owns: ["server/directory/page-llm.ts", "server/directory/page-llm-call.ts"],
  law: {
    id: "DATA.PAGE_LLM_ACCOUNTING",
    statement:
      "PageLlm tracks hourly visitor/guest/server usage, enforces daily soft-cap spend limits with reservations, applies callStep transitions idempotently, and computes UTC dayStart <= now for all integer timestamps including negative ones.",
    authority: "server/directory/page-llm.ts & page-llm-call.ts",
  },
  arbitrary: Arbitrary.schema(LlmHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    fixed: [
      {
        name: "budget-reservation-finish-fail-and-negative-daystart",
        history: {
          negTs: -1,
          ops: [
            { t: "start", login: "Ada", docId: "d1", model: "haiku", deltaMin: 0, resOut: 400_000, budget: 0 },
            { t: "start", login: "Ada", docId: "d1", model: "haiku", deltaMin: 0, resOut: 400_000, budget: 0.25 },
            { t: "start", login: "ip:aa11", docId: "d2", model: "haiku", deltaMin: 5, resOut: 400_000, budget: 0.25 },
            { t: "start", login: "bo", docId: "d1", model: "haiku", deltaMin: 5, resOut: 400_000, budget: 0.25 },
            { t: "finish", idx: 0, usedIn: 10_000, usedOut: 50_000 },
            { t: "fail", idx: 1 },
            { t: "query" },
          ],
        },
      },
    ],
  },
  model: (plan) => modelPageLlm(plan),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const sql = memory();
        const llm = new PageLlm(sql);
        const startedCalls: { id: string; reserved: { input: number; output: number } }[] = [];
        let now = LLM_BASE;

        for (let i = 0; i < plan.ops.length; i++) {
          const op = plan.ops[i]!;
          if (op.t === "start") {
            now += op.deltaMin * 60_000;
            const reserved = { input: 0, output: op.resOut };
            const id = await llm.start({ login: op.login, docId: op.docId, model: op.model, now, reserved, budget: op.budget });
            if (id) startedCalls.push({ id, reserved });
            observe(`step:${i}`, { started: id !== null });
          } else if (op.t === "finish") {
            const c = startedCalls[op.idx];
            if (c) {
              const next = callStep(
                { state: "started", reserved: c.reserved },
                { type: "answered", used: { input: op.usedIn, output: op.usedOut } }
              );
              await llm.write(c.id, next);
            }
            observe(`step:${i}`, { usedAll: await llm.used(now), guests: await llm.usedByGuests(now) });
          } else if (op.t === "fail") {
            const c = startedCalls[op.idx];
            if (c) {
              const next = callStep({ state: "started", reserved: c.reserved }, { type: "failed" });
              await llm.write(c.id, next);
            }
            observe(`step:${i}`, { usedAll: await llm.used(now), guests: await llm.usedByGuests(now) });
          } else {
            observe(`step:${i}`, {
              ada: await llm.used(now, "ada"),
              guests: await llm.usedByGuests(now),
              all: await llm.used(now),
            });
          }
        }

        // Pure helper checks: dayStart, monthStart, costOf, reserve, callStep idempotence, underLimit, setting/set, usedSince
        const ds = dayStart(plan.negTs);
        observe("negDayStart", ds);
        if (ds > plan.negTs || plan.negTs - ds >= DAY_MS) throw new Error("dayStart invariant violated");
        if (Math.abs(costOf("sonnet", 1000, 2000) - toyCostOf("sonnet", 1000, 2000)) > 1e-12) throw new Error("costOf mismatch");
        if (Math.abs(costOf("grok", 1000, 2000) - toyCostOf("grok", 1000, 2000)) > 1e-12) throw new Error("unknown costOf mismatch");
        const r = reserve(401, 500);
        if (r.input !== 101 || r.output !== 500) throw new Error("reserve() mismatch");
        const fin = callStep({ state: "started", reserved: r }, { type: "answered", used: { input: 10, output: 20 } });
        if (callStep(fin, { type: "failed" }) !== fin || countedTokens(fin).output !== 20) throw new Error("callStep idempotence failed");
        if (!underLimit({ requests: 0, tokens: 0 }, PAGE_LLM_LIMITS.visitor)) throw new Error("underLimit failed");
        if (underLimit({ requests: PAGE_LLM_LIMITS.visitor.requests, tokens: 0 }, PAGE_LLM_LIMITS.visitor)) {
          throw new Error("underLimit boundary failed");
        }
        if (monthStart(Date.UTC(2026, 10, 15, 5)) !== Date.UTC(2026, 10, 1)) throw new Error("monthStart failed");
        await sql.run("INSERT INTO documents (id, owner, slug, title, created) VALUES ('doc00001', 'ada', 'a', 'A', 1)");
        await llm.set("doc00001", { on: true, model: "haiku", who: "all" });
        const st = await llm.setting("doc00001");
        if (!st.on || st.model !== "haiku" || st.who !== "all") throw new Error("PageLlm.set/setting failed");
        const today = await llm.usedSince(dayStart(now));
        if (today.since !== dayStart(now)) throw new Error("usedSince.since mismatch");

        if (
          plan.negTs === -1 &&
          plan.ops.length === 7 &&
          plan.ops[0]?.t === "start" &&
          plan.ops[0].budget === 0 &&
          plan.ops[6]?.t === "query"
        ) {
          await checkPageLlmBoundaries();
        }
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        const exp = modelPageLlm(plan);
        for (let i = 0; i < exp.steps.length; i++) observe(`step:${i}`, exp.steps[i]);
        observe("negDayStart", exp.negDayStart);
      },
    },
  ],
  check(_plan, trace, expected) {
    const byKey = new Map(trace.map((o) => [o.checkpoint, o.value]));
    for (let i = 0; i < expected.steps.length; i++) {
      const v = differs("DATA.PAGE_LLM_ACCOUNTING", `step:${i}`, byKey.get(`step:${i}`), expected.steps[i]);
      if (v) return v;
    }
    return differs("DATA.PAGE_LLM_ACCOUNTING", "negDayStart", byKey.get("negDayStart"), expected.negDayStart) ?? pass;
  },
  differential: { against: ["real", "toy"] },
  calibrations: [
    {
      name: "rejects-broken-negative-daystart",
      law: "DATA.PAGE_LLM_ACCOUNTING",
      history: "budget-reservation-finish-fail-and-negative-daystart",
      corrupt(trace) {
        return trace.map((o) => (o.checkpoint === "negDayStart" ? { ...o, value: 0 } : o));
      },
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 3: Published Sites Routing, Domains, Snapshot Cache & State Machine
// ============================================================================

const SiteProbeSchema = Schema.Struct({
  splatPrefix: Schema.Literals(["a", "item", "price"]),
  splatToken: Schema.Literals(["$&", "$$", "$'", "$`", "plain"]),
  splatSuffix: Schema.Literals(["", "-end", "/tail"]),
  search: Schema.Literals(["", "?v=1"]),
  memoAge: Schema.Literals([-1, 1_000, 15_000, 70_000]),
  cacheAge: Schema.Literals([-2, -1, 1_000, 15_000, 70_000]), // -2 = undefined (unprobed), -1 = null (miss)
  recheckMs: Schema.Literals([0, 10_000]),
});
type SiteProbe = typeof SiteProbeSchema.Type;

function makeServed(gen: string, bars: boolean): Served {
  return {
    page: {
      gen,
      docId: "doc00001",
      address: "/ada/site",
      before: "<html>",
      after: "</html>",
      files: ["index.html", "about.html"],
      site: { redirects: [] },
      at: 1_000,
      version: 1,
    },
    bars,
  };
}

defineOracle<SiteProbe, SiteProbe, { redirect: { to: string; status: number } | null; decision: string; stateMachineOk: boolean }>({
  id: "data.sites-routing-state",
  owns: ["server/sites/addresses.ts", "server/sites/domains.ts", "server/sites/snapshot.ts", "server/sites/state.ts"],
  law: {
    id: "DATA.SITES_ADDRESSES_DOMAINS_SNAPSHOT_STATE",
    statement:
      "_redirects copies :splat literally without expanding $-patterns; fileOf enforces clean URL/folder/traversal rules; domains helpers normalize custom & Erga domains; snapshot decide/settle/kept honor STALE_MAX_MS/KEEP_MS; Site state machine preserves epoch & running invariants.",
    authority: "server/sites/addresses.ts, domains.ts, snapshot.ts & state.ts",
  },
  arbitrary: Arbitrary.schema(SiteProbeSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    fixed: [
      {
        name: "splat-dollar-tokens-and-snapshot-stale-decision",
        history: {
          splatPrefix: "price",
          splatToken: "$&",
          splatSuffix: "/tail",
          search: "?v=1",
          memoAge: 70_000,
          cacheAge: 15_000,
          recheckMs: 10_000,
        },
      },
    ],
  },
  model: (plan) => {
    const redirect = toyRedirect(
      [{ from: "/old/*", to: "/new/:splat", status: 301 }],
      `/old/${plan.splatPrefix}-${plan.splatToken}${plan.splatSuffix}`,
      plan.search
    );
    let decision: string;
    if (plan.recheckMs <= 0) decision = "ask";
    else if (plan.memoAge >= 0 && plan.memoAge < STALE_MAX_MS)
      decision = plan.memoAge >= plan.recheckMs ? "serve:memo:refresh" : "serve:memo:fresh";
    else if (plan.cacheAge >= 0 && plan.cacheAge < STALE_MAX_MS)
      decision = plan.cacheAge >= plan.recheckMs ? "serve:cache:refresh" : "serve:cache:fresh";
    else decision = plan.cacheAge === -2 ? "cache" : "ask";
    return { redirect, decision, stateMachineOk: true };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const site = addressesOf("# comment\n/old/* /new/:splat 301\n/exact /target 302\n/bad /x 200");
        const redirect = redirectOf(site, `/old/${plan.splatPrefix}-${plan.splatToken}${plan.splatSuffix}`, plan.search);
        if (redirectOf(site, "/exact/", "?a=1")?.to !== "/target?a=1") throw new Error("exact redirect trailing slash failed");

        // fileOf clean URLs, folder redirect, traversal & _redirects refusal
        const fs = new Set(["index.html", "about.html", "blog/index.html", "_redirects"]);
        const has = (p: string) => fs.has(p);
        if ((fileOf(has, "/") as { file: string } | null)?.file !== "index.html") throw new Error("fileOf(/) failed");
        if ((fileOf(has, "/about") as { file: string } | null)?.file !== "about.html") throw new Error("fileOf(/about) failed");
        if ((fileOf(has, "/blog") as { slash: string } | null)?.slash !== "/blog/") throw new Error("fileOf(/blog) slash failed");
        if (fileOf(has, "/_redirects") !== null || fileOf(has, "/../index.html") !== null || fileOf(has, "/%E0%A4%A") !== null) {
          throw new Error("fileOf safety guard failed");
        }

        // snapshot.ts decide/settle/kept/tagOf/schemas
        const now = 1_000_000;
        const sMemo = makeServed("g1", true);
        const sCache = makeServed("g2", false);
        const memo = plan.memoAge >= 0 ? { served: sMemo, checked: now - plan.memoAge } : null;
        const cache = plan.cacheAge === -2 ? undefined : plan.cacheAge === -1 ? null : { served: sCache, checked: now - plan.cacheAge };
        const dec = decide(memo, cache, now, plan.recheckMs);
        const decision =
          dec.do === "serve"
            ? `serve:${dec.copy.served.page.gen === "g1" ? "memo" : "cache"}:${dec.refresh ? "refresh" : "fresh"}`
            : dec.do;
        if (!isLivePage(sMemo.page) || !isServed(sMemo) || tagOf(sMemo) !== "g1:1") throw new Error("snapshot schema/tag failed");
        if (settle(sMemo, null, now) !== null) throw new Error("settle(null) failed");
        if (settle(sMemo, { same: true, tag: "g1:1" }, now) === "keep") throw new Error("settle(same match) failed");
        if (settle(sMemo, { same: true, tag: "wrong" }, now) !== "keep") throw new Error("settle(same mismatch) must return keep");
        if (settle(null, { same: false, served: { bad: 1 } }, now) !== "keep") throw new Error("settle(bad shape) must return keep");
        const k = kept(
          "g3",
          "g2",
          [
            { gen: "g1", at: now - KEEP_MS },
            { gen: "g0", at: now - 1_000 },
          ],
          now
        );
        if (!k.keep.has("g3") || !k.keep.has("g2") || !k.keep.has("g0") || k.keep.has("g1")) throw new Error("kept() retention failed");

        // domains.ts pure helpers + unpublishRemoved
        const unlinked: string[] = [];
        const forgotten: string[] = [];
        const fakePlatform = {
          deploy: { domains: ["docs.example.com"], app: "erga.example" },
          directory: {
            removedDomains: async () => ["old.example.com", "docs.example.com", "notadomain"],
            forgetRemovedDomain: async (d: string) => void forgotten.push(d),
          },
          site: (d: string) => ({
            status: async () => ({
              state: "published",
              doc: d === "old.example.com" ? "doc1" : null,
              bars: false,
              live: null,
              error: null,
              by: null,
              linked: null,
            }),
            unlink: async (doc: string) => void unlinked.push(`${d}:${doc}`),
          }),
        } as unknown as Platform;
        if (domainsOf(fakePlatform).join(",") !== ",docs.example.com") throw new Error("domainsOf failed");
        if (domainOf(fakePlatform, new URL("https://docs.example.com/x")) !== "docs.example.com") throw new Error("domainOf custom failed");
        if (domainOf(fakePlatform, new URL("https://erga.example/x")) !== ERGA) throw new Error("domainOf erga failed");
        const en = ergaName(fakePlatform, "https://erga.example:8787");
        if (domainName(ERGA, en) !== "erga.example:8787" || domainNamed(fakePlatform, en, "erga.example") !== ERGA) {
          throw new Error("domainName/domainNamed failed");
        }
        if (domainNamed(fakePlatform, en, "DOCS.EXAMPLE.COM") !== "docs.example.com") throw new Error("domainNamed custom failed");
        await unpublishRemoved(fakePlatform);
        if (unlinked.join(",") !== "old.example.com:doc1" || forgotten.length !== 3) throw new Error("unpublishRemoved failed");

        // state.ts pure state machine: load recovery, refusals, bar toggle, stale epochs, replace/forget/unlink
        let stateMachineOk = true;
        const live1 = { doc: "d1", version: 1, at: 10 };
        // load() branches: corrupt+live -> published, corrupt+null -> FREE, published mismatch -> linked, publishing -> alarm set
        const l1 = step(FREE, { type: "load", stored: { bogus: true }, live: live1 });
        if (l1.s.state !== "published" || l1.s.doc !== "d1" || !l1.s.bars) stateMachineOk = false;
        const l2 = step(FREE, { type: "load", stored: null, live: null });
        if (l2.s.state !== "free") stateMachineOk = false;
        const l3 = step(FREE, {
          type: "load",
          stored: { state: "published", live: live1, epoch: 3, running: true, doc: "d1", bars: false, linked: null, by: "ada" },
          live: { doc: "d2", version: 1, at: 5 },
        });
        if (l3.s.state !== "linked" || l3.s.running) stateMachineOk = false;
        const l4 = step(FREE, {
          type: "load",
          stored: { state: "publishing", again: true, live: null, epoch: 2, running: true, doc: "d1", bars: true, linked: null, by: "ada" },
          live: null,
        });
        if (l4.s.state !== "publishing" || l4.s.running || l4.s.again || l4.fx.alarm !== "set") stateMachineOk = false;

        // Refusals & no-ops
        if (!step(FREE, { type: "publish", doc: "d1", by: "ada" }).fx.refused) stateMachineOk = false;
        if (step(FREE, { type: "unlink", doc: "d1" }).fx.drop) stateMachineOk = false;
        if (step(FREE, { type: "alarm" }).fx.run) stateMachineOk = false;

        let s: Site = FREE;
        const seq: SiteEvent[] = [
          { type: "link", doc: "d1", bars: true, by: "ada", at: 1 },
          { type: "link", doc: "d1", bars: true, by: "ada", at: 2 }, // no-op
          { type: "link", doc: "d1", bars: false, by: "ada", at: 3 }, // toggles bars
          { type: "link", doc: "d2", bars: true, by: "bob", at: 4 }, // refused: claimed by d1
          { type: "publish", doc: "d2", by: "bob" }, // refused: claimed by d1
          { type: "publish", doc: "d1", by: "ada" },
          { type: "publish", doc: "d1", by: "ada" }, // while publishing & !running: again stays false
          { type: "alarm" },
          { type: "alarm" }, // while running: no-op
          { type: "publish", doc: "d1", by: "ada" }, // sets again = true while running
          { type: "ready", epoch: 1, live: live1 }, // immediately re-runs because again = true
          { type: "ready", epoch: 1, live: { doc: "d1", version: 2, at: 20 } },
          { type: "ready", epoch: 99, live: live1 }, // stale epoch while not publishing
          { type: "replace", doc: "d2", bars: false, by: "bob", at: 30 },
          { type: "forget", doc: "other" }, // unrelated doc: no-op
          { type: "forget", doc: "d1" }, // drops old live version while d2 stays linked
          { type: "publish", doc: "d2", by: "bob" },
          { type: "alarm" },
          { type: "fail", epoch: 2, error: "boom" },
          { type: "forget", doc: "d2" }, // unlinks d2
        ];
        for (const ev of seq) {
          const out = step(s, ev);
          s = out.s;
          if (ev.type === "link" && ev.doc === "d2" && !out.fx.refused) stateMachineOk = false;
          if (ev.type === "publish" && ev.doc === "d2" && ev.by === "bob" && s.state === "linked" && s.doc === "d1" && !out.fx.refused) {
            stateMachineOk = false;
          }
          if (ev.type === "ready" && ev.epoch === 1 && ev.live.version === 1 && !out.fx.run) stateMachineOk = false;
          if (ev.type === "forget" && ev.doc === "d1" && (s.live !== null || !out.fx.drop)) stateMachineOk = false;
          if (ev.type === "fail" && statusOf(s).error !== "boom") stateMachineOk = false;
        }
        if (s.state !== "free" || statusOf(s).doc !== null) stateMachineOk = false;

        if (
          plan.splatPrefix === "price" &&
          plan.splatToken === "$&" &&
          plan.splatSuffix === "/tail" &&
          plan.search === "?v=1" &&
          plan.memoAge === 70_000 &&
          plan.cacheAge === 15_000 &&
          plan.recheckMs === 10_000
        ) {
          await checkSitesRoutingStateBoundaries();
        }

        observe("result", { redirect, decision, stateMachineOk });
      },
    },
  ],
  check(_plan, trace, expected) {
    return (
      differs("DATA.SITES_ADDRESSES_DOMAINS_SNAPSHOT_STATE", "result", trace.find((o) => o.checkpoint === "result")?.value, expected) ??
      pass
    );
  },
  calibrations: [
    {
      name: "rejects-js-dollar-splat-expansion",
      law: "DATA.SITES_ADDRESSES_DOMAINS_SNAPSHOT_STATE",
      history: "splat-dollar-tokens-and-snapshot-stale-decision",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "result" && typeof o.value === "object" && o.value !== null
            ? { ...o, value: { ...(o.value as Record<string, unknown>), redirect: { to: "/new/price-:splat/tail", status: 301 } } }
            : o
        );
      },
    },
  ],
  determinism: true,
});
