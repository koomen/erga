// Dual-target behavioral oracles for System 6 (The Agents): tool permission gating, dispatch & envelopes.
import { Arbitrary, Effect, Schema } from "effect";
import { argumentsSchema } from "../../../agents/agent-tool.ts";
import {
  agentTools,
  allTools,
  documentTools,
  documentToolsHere,
  jsonSchemaOf,
  opsOf,
  runTool,
  type Tool,
  toolResult,
  toolsFor,
} from "../../../agents/tools.ts";
import { KINDS, toolOf } from "../../../contracts/tools/index.ts";
import { HOME_OWNER, HOME_SLUG } from "../../../document/model/names.ts";
import { OPERATIONS as DOCUMENT_OPERATIONS } from "../../../document/api/operations.ts";
import { Directory } from "../../../server/directory/index.ts";
import { type Caller, OPERATIONS, OperationError } from "../../../server/operations/index.ts";
import type { Platform } from "../../../server/platform.ts";
import { VIA } from "../../../shared/attribution.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
import { defineOracle, differs, type Observation, pass, type Verdict } from "../index.ts";
import { checkAgentsToolsBoundaries } from "./tools-checks.ts";
import { type ToyActor, type ToyOpSpec, toyDispatch, toyToolResult, toyToolsFor } from "./toy.ts";

// ================================================================ 3. Tool Permission Gating & Schemas (agents/tools.ts)

const KINDS_DEF = KINDS.map((k) => ({ name: k.name, ops: k.ops }));

/** What waits for the person's Approve (agents/person/prompt.ts says so): deleting, sharing with anyone, letting someone in. */
const ASKED = new Set(["delete_document", "share_anyone", "share_add_user"]);

/** Static catalog of server + document operations used by the pure toy model (never touches agents/tools.ts caches). */
const TOY_CATALOG: readonly ToyOpSpec[] = [
  ...OPERATIONS.map((op): ToyOpSpec => {
    const js = argumentsSchema(op.parameters) as { required?: string[]; properties?: Record<string, unknown> };
    return {
      name: op.name,
      kind: toolOf(op.name) ?? op.name,
      admin: op.admin,
      wide: op.wide,
      off: op.name === "deploy",
      loose: op.loose,
      required: js.required ?? [],
      known: Object.keys(js.properties ?? {}),
      asks: op.asks,
    };
  }),
  ...DOCUMENT_OPERATIONS.filter((op) => op.name !== "write" && op.name !== "diff_versions").map((op): ToyOpSpec => {
    const js = argumentsSchema(op.parameters) as { required?: string[]; properties?: Record<string, unknown> };
    return {
      name: op.name,
      kind: toolOf(op.name) ?? op.name,
      loose: true,
      required: ["document", ...(js.required ?? [])],
      known: ["document", ...Object.keys(js.properties ?? {})],
    };
  }),
];

const ActorKindSchema = Schema.Literals(["admin-full", "admin-no-power", "member", "doc-token-admin", "doc-token-member"]);
const GatingPlanSchema = Schema.Struct({
  actorKind: ActorKindSchema,
  open: Schema.Boolean,
  inspectAll: Schema.Boolean,
});

type GatingPlan = typeof GatingPlanSchema.Type;

function actorForPlan(kind: typeof ActorKindSchema.Type): ToyActor {
  switch (kind) {
    case "admin-full":
      return { login: "root", isAdmin: true, hasAdminPower: true, onlyDoc: null };
    case "admin-no-power":
      return { login: "root", isAdmin: true, hasAdminPower: false, onlyDoc: null };
    case "member":
      return { login: "bo", isAdmin: false, hasAdminPower: false, onlyDoc: null };
    case "doc-token-admin":
      return { login: "root", isAdmin: true, hasAdminPower: false, onlyDoc: "aaaaaaaa" };
    case "doc-token-member":
      return { login: "bo", isAdmin: false, hasAdminPower: false, onlyDoc: "aaaaaaaa" };
  }
}

function makeCaller(dir: Directory, actor: ToyActor, opts: { here?: string; platform?: Platform } = {}): Caller {
  return {
    dir,
    who: {
      login: actor.login,
      ...(actor.hasAdminPower ? { admin: true } : {}),
      ...(actor.onlyDoc ? { onlyDoc: actor.onlyDoc } : {}),
      via: VIA.agent,
    },
    name: actor.login,
    ...(opts.here ? { here: opts.here } : {}),
    ...(opts.platform ? { platform: opts.platform } : {}),
  };
}

interface GatingObs {
  readonly offered: readonly {
    readonly name: string;
    readonly ops: readonly string[];
    readonly admin: boolean;
    readonly wide: boolean;
    readonly documentRequired: boolean;
    readonly opEnumMatches: boolean;
    readonly descriptionListsOps: boolean;
  }[];
  readonly docToolsExcludeWriteAndDiff: boolean;
  readonly allToolsHasKindsAndDirects: boolean;
}

defineOracle<GatingPlan, GatingPlan, GatingObs>({
  id: "agents.tools.permission-gating",
  owns: ["agents/tools.ts"],
  law: {
    id: "AGENTS-TOOLS-GATE-01",
    statement:
      "toolsFor exposes only operations offered to the caller (admin ops only when acting as admin, no wide ops for document tokens, blocked admin ops stay visible), excludes write/diff_versions from document tools, requires document iff !open, and advertises exact op enums in JSON Schema.",
    authority: "agents/tools.ts and AGENTS.md Rule 1",
  },
  arbitrary: Arbitrary.schema(GatingPlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      {
        name: "admin-full-open",
        enters: ["admin-offered", "open-true"],
        build: () => ({ actorKind: "admin-full", open: true, inspectAll: true }),
      },
      {
        name: "admin-full-closed",
        enters: ["admin-offered", "open-false"],
        build: () => ({ actorKind: "admin-full", open: false, inspectAll: false }),
      },
      {
        name: "admin-without-power",
        enters: ["non-admin-filtered"],
        build: () => ({ actorKind: "admin-no-power", open: false, inspectAll: false }),
      },
      { name: "regular-member", enters: ["non-admin-filtered"], build: () => ({ actorKind: "member", open: true, inspectAll: false }) },
      {
        name: "doc-token-scoped",
        enters: ["doc-token-scoped"],
        build: () => ({ actorKind: "doc-token-admin", open: false, inspectAll: true }),
      },
    ],
  },
  states: ["admin-offered", "non-admin-filtered", "doc-token-scoped", "open-true", "open-false"],
  model: (plan): GatingObs => {
    const actor = actorForPlan(plan.actorKind);
    const offered = toyToolsFor(actor, plan.open, KINDS_DEF, TOY_CATALOG).map((k) => ({
      ...k,
      opEnumMatches: true,
      descriptionListsOps: true,
    }));
    return { offered, docToolsExcludeWriteAndDiff: true, allToolsHasKindsAndDirects: true };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (plan, observe) => {
        const dir = new Directory(memory(), { admins: ["root"] });
        await Effect.runPromise(dir.users.add({ login: "root", admin: true }, "bo"));
        const actor = actorForPlan(plan.actorKind);
        const caller = makeCaller(dir, actor, { here: plan.open ? "aaaaaaaa" : undefined });
        const tools = await toolsFor(caller, plan.open);

        const offered = tools.map((t) => {
          const ops = [...opsOf(t)];
          const js = jsonSchemaOf(t);
          const opProp = js.properties?.op as { enum?: string[]; anyOf?: { enum?: string[] }[] } | undefined;
          const enumVals = opProp?.enum ?? opProp?.anyOf?.flatMap((m) => m.enum ?? []) ?? [];
          const opEnumMatches = enumVals.length === ops.length && enumVals.every((v, i) => v === ops[i]);
          const descriptionListsOps = ops.length > 1 ? t.description.includes(`Ops: ${ops.join(", ")}.`) : !t.description.includes("Ops:");
          return {
            name: t.name,
            ops,
            admin: Boolean(t.admin),
            wide: Boolean(t.wide),
            documentRequired: (js.required ?? []).includes("document"),
            opEnumMatches,
            descriptionListsOps,
          };
        });

        const dt = plan.open ? documentToolsHere() : documentTools();
        const docToolsExcludeWriteAndDiff = !dt.some((d) => d.name === "write" || d.name === "diff_versions");

        let allToolsHasKindsAndDirects = true;
        if (plan.inspectAll) {
          const all = allTools();
          const directRead = all.find((t) => t.name === "read" && opsOf(t).length === 1);
          const kindRead = all.find((t) => t.name === "read" && opsOf(t).length > 1);
          allToolsHasKindsAndDirects = Boolean(directRead && kindRead && opsOf(directRead).length === 1);
        }

        if (plan.actorKind === "admin-full" && plan.open && plan.inspectAll) {
          await checkAgentsToolsBoundaries();
        }
        observe("gating", { offered, docToolsExcludeWriteAndDiff, allToolsHasKindsAndDirects });
        observe("reach", plan.open ? "open-true" : "open-false");
        if (actor.onlyDoc != null) observe("reach", "doc-token-scoped");
        else if (actor.isAdmin && actor.hasAdminPower) observe("reach", "admin-offered");
        else observe("reach", "non-admin-filtered");
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive: (plan, observe) => {
        const actor = actorForPlan(plan.actorKind);
        const offered = toyToolsFor(actor, plan.open, KINDS_DEF, TOY_CATALOG).map((k) => ({
          ...k,
          opEnumMatches: true,
          descriptionListsOps: true,
        }));
        observe("gating", { offered, docToolsExcludeWriteAndDiff: true, allToolsHasKindsAndDirects: true });
        observe("reach", plan.open ? "open-true" : "open-false");
        if (actor.onlyDoc != null) observe("reach", "doc-token-scoped");
        else if (actor.isAdmin && actor.hasAdminPower) observe("reach", "admin-offered");
        else observe("reach", "non-admin-filtered");
      },
    },
  ],
  check: (_plan, trace, expected): Verdict => {
    const actual = trace.find((o) => o.checkpoint === "gating")?.value as GatingObs;
    return differs("AGENTS-TOOLS-GATE-01", "gating", actual, expected, "offered tool kinds/schemas differ from policy") ?? pass;
  },
  differential: {
    against: ["real", "toy"],
    project: (trace) => trace.find((o) => o.checkpoint === "gating")?.value ?? null,
  },
  calibrations: [
    {
      name: "leaked-admin-kind-to-non-admin",
      law: "AGENTS-TOOLS-GATE-01",
      difference: "offered tool kinds/schemas differ",
      history: "regular-member",
      corrupt: (trace) => {
        const idx = trace.findIndex((o) => o.checkpoint === "gating");
        if (idx >= 0) {
          const g = trace[idx]!.value as GatingObs;
          trace[idx] = {
            checkpoint: "gating",
            value: {
              ...g,
              offered: [
                ...g.offered,
                {
                  name: "settings",
                  ops: ["settings"],
                  admin: true,
                  wide: true,
                  documentRequired: false,
                  opEnumMatches: true,
                  descriptionListsOps: true,
                },
              ],
            },
          };
        }
        return trace;
      },
    },
    {
      name: "document-required-when-open-true",
      law: "AGENTS-TOOLS-GATE-01",
      difference: "offered tool kinds/schemas differ",
      history: "admin-full-open",
      corrupt: (trace) => {
        const idx = trace.findIndex((o) => o.checkpoint === "gating");
        if (idx >= 0) {
          const g = trace[idx]!.value as GatingObs;
          trace[idx] = {
            checkpoint: "gating",
            value: {
              ...g,
              offered: g.offered.map((k) => (k.name === "read" ? { ...k, documentRequired: true } : k)),
            },
          };
        }
        return trace;
      },
    },
  ],
  determinism: true,
});

// ================================================================ 4. Tool Dispatch, Path Splitting, Asks & Result Envelope (agents/tools.ts)

const DispatchScenarioSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("kind-unknown-op"),
    badOp: Schema.Literals(["nope", "", "delete_all"]),
  }),
  Schema.Struct({
    kind: Schema.Literal("kind-default-op"),
    target: Schema.Literals(["skill", "settings"]),
  }),
  Schema.Struct({
    kind: Schema.Literal("auth-before-validation"),
    actor: Schema.Literals(["member", "admin-no-power", "doc-token", "null-caller"]),
    addBadArgs: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("arg-errors"),
    omitRequired: Schema.Boolean,
    addUnknown: Schema.Boolean,
    viaKind: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("schema-validation"),
    badLimit: Schema.Literals(["not-a-number", "abc"]),
    checks: Schema.Boolean,
    looseTool: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("page-path-split"),
    refStyle: Schema.Literals(["owner-slug-file", "url-encoded-file", "home-file", "owner-slug-only", "malformed-percent"]),
    explicitPath: Schema.NullOr(Schema.Literals(["explicit.html"])),
  }),
  Schema.Struct({
    kind: Schema.Literal("shared-doc"),
    op: Schema.Literals(["read-missing", "edit-refused"]),
  }),
  Schema.Struct({
    kind: Schema.Literal("null-caller-non-admin"),
    needsCaller: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("agent-tools-asks-and-guard"),
    // share_add_user: an admin's agent lets someone sign in to the server, then shares (share_document's add_user).
    op: Schema.Literals(["delete_document", "share_anyone", "share_person", "share_add_user", "bad_op"]),
    guardFails: Schema.Boolean,
    callerAsFn: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("tool-result"),
    payload: Schema.Literals(["string", "object", "content-array", "empty-array", "non-content-array", "null-in-array"]),
  }),
]);

type DispatchScenario = typeof DispatchScenarioSchema.Type;

function makePayload(kind: "string" | "object" | "content-array" | "empty-array" | "non-content-array" | "null-in-array"): unknown {
  switch (kind) {
    case "string":
      return "hello world";
    case "object":
      return { ok: true, n: 2 };
    case "content-array":
      return [{ type: "text", text: "item" }];
    case "empty-array":
      return [];
    case "non-content-array":
      return [1, "two"];
    case "null-in-array":
      return [null, { type: "text", text: "x" }];
  }
}

function refForStyle(style: "owner-slug-file" | "url-encoded-file" | "home-file" | "owner-slug-only" | "malformed-percent"): string {
  switch (style) {
    case "owner-slug-file":
      return "/ada/plan/notes/index.html";
    case "url-encoded-file":
      return "https://erga.test/ada/plan/sub/my%20file.html";
    case "home-file":
      return "/_home/index.html";
    case "owner-slug-only":
      return "/ada/plan";
    case "malformed-percent":
      return "/ada/plan/100%.html";
  }
}

async function runRealDispatch(scenario: DispatchScenario, observe: (checkpoint: string, value: unknown) => void): Promise<void> {
  const dir = new Directory(memory(), { admins: ["root"] });
  await Effect.runPromise(dir.users.add({ login: "root", admin: true }, "ada"));
  await Effect.runPromise(dir.users.add({ login: "root", admin: true }, "bo"));
  await dir.add({ id: "aaaaaaaa", owner: "ada", slug: "plan", title: "Plan", created: 1 });
  await dir.add({ id: "hhhhhhhh", owner: HOME_OWNER, slug: HOME_SLUG, title: "Home", created: 1 });

  const captured: { docId: string; path: string; body: Record<string, unknown> }[] = [];
  const platform = {
    directory: dir,
    deploy: { deployer: false },
    docs: {
      list: async (owner: string) => (await dir.lists.list(owner)).map((d) => ({ ...d, modified: d.modified ?? d.created })),
      fetch: async (doc: { id: string }, req: Request) => {
        const body = (await req.json()) as Record<string, unknown>;
        captured.push({ docId: doc.id, path: new URL(req.url).pathname, body });
        return Response.json({ ok: true, content: [{ type: "text", text: "ok" }] });
      },
    },
  } as unknown as Platform;

  const rootNoPlatform = makeCaller(dir, { login: "root", isAdmin: true, hasAdminPower: true, onlyDoc: null });
  const rootCaller = makeCaller(dir, { login: "root", isAdmin: true, hasAdminPower: true, onlyDoc: null }, { platform });
  const adaCaller = makeCaller(dir, { login: "ada", isAdmin: false, hasAdminPower: false, onlyDoc: null }, { platform });
  const boCaller = makeCaller(dir, { login: "bo", isAdmin: false, hasAdminPower: false, onlyDoc: null }, { platform });
  const docTokenCaller = makeCaller(dir, { login: "root", isAdmin: true, hasAdminPower: false, onlyDoc: "aaaaaaaa" }, { platform });

  const kindTool = (name: string) => allTools().find((t) => t.name === name && opsOf(t).length >= 1)!;
  const directTool = (name: string) => allTools().find((t) => t.name === name && opsOf(t).length === 1 && !("pick" in t))!;

  switch (scenario.kind) {
    case "kind-unknown-op": {
      const readKind = kindTool("read");
      let status = 200;
      let hasOpsHint = false;
      try {
        await runTool(readKind, { op: scenario.badOp }, adaCaller);
      } catch (e) {
        if (e instanceof OperationError) {
          status = e.status;
          hasOpsHint = e.message.includes("has no op") && e.message.includes("read, ls");
        }
      }
      observe("outcome", { ok: false, status, hasOpsHint });
      observe("reach", "kind-unknown-op");
      return;
    }

    case "kind-default-op": {
      const tool = kindTool(scenario.target);
      const out = await runTool(tool, {}, rootNoPlatform);
      const ok =
        scenario.target === "skill"
          ? typeof out === "string" && out.includes("document")
          : typeof out === "object" && out !== null && "settings" in out;
      observe("outcome", { ok, target: scenario.target });
      observe("reach", "kind-default-op");
      return;
    }

    case "auth-before-validation": {
      const args = scenario.addBadArgs ? { op: "set_setting", bogus: 123 } : { op: "set_setting", key: "public_sharing", value: true };
      const settingsKind = kindTool("settings");
      let status = 200;
      try {
        if (scenario.actor === "null-caller") {
          await runTool(settingsKind, args, null);
        } else if (scenario.actor === "doc-token") {
          await runTool(
            kindTool("documents"),
            scenario.addBadArgs ? { op: "list_documents", bogus: 1 } : { op: "list_documents" },
            docTokenCaller
          );
        } else {
          const c =
            scenario.actor === "admin-no-power"
              ? makeCaller(dir, { login: "root", isAdmin: true, hasAdminPower: false, onlyDoc: null })
              : boCaller;
          await runTool(settingsKind, args, c);
        }
      } catch (e) {
        if (e instanceof OperationError) status = e.status;
      }
      observe("outcome", { ok: false, status });
      observe("reach", "auth-before-validation");
      return;
    }

    case "arg-errors": {
      const args: Record<string, unknown> = {
        ...(scenario.viaKind ? { op: "read" } : {}),
        ...(scenario.omitRequired ? {} : { document: "/ada/plan", path: "index.html" }),
        ...(scenario.addUnknown ? { extra_arg: "x" } : {}),
      };
      const tool = scenario.viaKind ? kindTool("read") : directTool("read");
      let status = 200;
      let mentionsMissing = false;
      let mentionsUnknown = false;
      let hasUsage = false;
      let hasOutput = false;
      try {
        const out = await runTool(tool, args, adaCaller, true);
        hasOutput = Array.isArray(out) && out.length > 0;
      } catch (e) {
        if (e instanceof OperationError) {
          status = e.status;
          mentionsMissing = e.message.includes('needs "document", "path"');
          mentionsUnknown = e.message.includes('takes no "extra_arg"');
          const prefix = scenario.viaKind ? 'read(op="read", document, path, [offset]' : "read(document, path, [offset]";
          hasUsage = e.message.includes(`Usage: ${prefix}`) && !e.message.includes("[document]");
        }
      }
      observe("outcome", {
        ok: status === 200,
        status,
        mentionsMissing,
        mentionsUnknown,
        hasUsage,
        hasOutput,
      });
      observe("reach", scenario.omitRequired || scenario.addUnknown ? "missing-and-unknown-args" : "valid-direct-checked");
      return;
    }

    case "schema-validation": {
      if (scenario.looseTool) {
        const readKind = kindTool("read");
        let status = 200;
        let isValidation = false;
        try {
          await runTool(readKind, { op: "read", document: "/ada/plan", path: "index.html", offset: scenario.badLimit }, adaCaller);
        } catch (e) {
          if (e instanceof OperationError) {
            status = e.status;
            isValidation = e.message.includes("Validation failed");
          }
        }
        observe("outcome", { ok: status === 200, status, isValidation });
        observe("reach", "loose-skips-schema");
        return;
      }
      const direct = directTool("list_documents");
      let status = 200;
      let isValidation = false;
      try {
        if (scenario.checks) await runTool(direct, { limit: scenario.badLimit }, adaCaller, true);
        else await runTool(direct, { limit: scenario.badLimit }, adaCaller);
      } catch (e) {
        if (e instanceof OperationError) {
          status = e.status;
          isValidation = e.message.includes("Validation failed");
        }
      }
      observe("outcome", { ok: status === 200, status, isValidation });
      observe("reach", scenario.checks ? "schema-validation-error" : "direct-unchecked");
      return;
    }

    case "page-path-split": {
      const readKind = kindTool("read");
      const ref = refForStyle(scenario.refStyle);
      const args: Record<string, unknown> = {
        op: "read",
        document: ref,
        ...(scenario.explicitPath != null ? { path: scenario.explicitPath } : {}),
      };
      let status = 200;
      try {
        await runTool(readKind, args, adaCaller);
      } catch (e) {
        if (e instanceof OperationError) status = e.status;
      }
      const sent = captured[0] ?? null;
      observe("outcome", {
        ok: status === 200,
        status,
        docId: sent?.docId ?? null,
        sentPath: (sent?.body.path as string | undefined) ?? null,
      });
      observe(
        "reach",
        scenario.refStyle === "home-file"
          ? "home-path-split"
          : scenario.refStyle === "malformed-percent" && scenario.explicitPath == null
            ? "malformed-percent-400"
            : "page-path-split"
      );
      return;
    }

    case "shared-doc": {
      let status = 200;
      try {
        if (scenario.op === "read-missing") {
          await runTool(kindTool("read"), { op: "read", document: "/erga/shared", path: "__no_such_shared_part__.js" }, adaCaller);
        } else {
          await runTool(kindTool("edit"), { op: "edit", document: "/erga/shared", path: "x.js", edits: [] }, adaCaller);
        }
      } catch (e) {
        if (e instanceof OperationError) status = e.status;
      }
      observe("outcome", { ok: false, status });
      observe("reach", "shared-doc-read");
      return;
    }

    case "null-caller-non-admin": {
      if (scenario.needsCaller) await checkAgentsToolsBoundaries();
      const noCallerTool: Tool = {
        name: "ping",
        description: "Ping",
        parameters: Schema.Struct({}),
        run: () => Effect.succeed("pong"),
      };
      const tool = scenario.needsCaller ? directTool("whoami") : noCallerTool;
      let status = 200;
      try {
        await runTool(tool, {}, null, false);
      } catch (e) {
        if (e instanceof OperationError) status = e.status;
      }
      observe("outcome", { ok: status === 200, status });
      observe("reach", "null-caller-nobody");
      return;
    }

    case "agent-tools-asks-and-guard": {
      const docsKind = (await toolsFor(rootCaller, true)).find((t) => t.name === "documents")!;
      let guardRan = false;
      const wrapped = agentTools([docsKind], scenario.callerAsFn ? () => adaCaller : adaCaller, async () => {
        guardRan = true;
        if (scenario.guardFails) throw new Error("guard refused");
      })[0]!;
      const params: Record<string, unknown> =
        scenario.op === "delete_document"
          ? { op: "delete_document", document: "/ada/plan" }
          : scenario.op === "share_anyone"
            ? { op: "share_document", document: "/ada/plan", login: "*", role: "viewer" }
            : scenario.op === "share_person"
              ? { op: "share_document", document: "/ada/plan", login: "bo", role: "editor" }
              : scenario.op === "share_add_user"
                ? { op: "share_document", document: "/ada/plan", login: "kit@example.net", role: "viewer", add_user: true }
                : { op: "no_such_op" };

      const asksText =
        (await Promise.resolve()
          .then(() => wrapped.asks?.(params))
          .catch(() => null)) ?? null;
      let execResult: "ok" | "guard-error" | "op-error" = "ok";
      let hasContent = false;
      try {
        const res = await wrapped.execute("call-1", scenario.op === "bad_op" ? params : { op: "list_documents" });
        hasContent = Array.isArray(res?.content) && res.content.length > 0;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        execResult = msg.includes("guard refused") ? "guard-error" : "op-error";
      }
      observe("outcome", {
        asksNonNull: asksText !== null,
        // An add_user's question names whom it lets in, and the server.
        namesWhom: scenario.op !== "share_add_user" || /kit@example\.net sign in to this server/.test(asksText ?? ""),
        guardRan,
        execResult,
        hasContent,
      });
      observe("reach", scenario.guardFails ? "guard-rejected" : asksText !== null ? "asks-gated" : "asks-none");
      return;
    }

    case "tool-result": {
      const out = toolResult(makePayload(scenario.payload));
      observe("outcome", out);
      observe("reach", "tool-result-normalized");
      return;
    }
  }
}

function runToyDispatch(scenario: DispatchScenario, observe: (checkpoint: string, value: unknown) => void): void {
  const rootActor: ToyActor = { login: "root", isAdmin: true, hasAdminPower: true, onlyDoc: null };
  const adaActor: ToyActor = { login: "ada", isAdmin: false, hasAdminPower: false, onlyDoc: null };
  const boActor: ToyActor = { login: "bo", isAdmin: false, hasAdminPower: false, onlyDoc: null };
  const docTokenActor: ToyActor = { login: "root", isAdmin: true, hasAdminPower: false, onlyDoc: "aaaaaaaa" };
  const nullActor: ToyActor = { login: "", isAdmin: false, hasAdminPower: false, onlyDoc: null, nullCaller: true };

  const kindMembers = (kind: string) => {
    const def = KINDS_DEF.find((k) => k.name === kind)!;
    return def.ops.flatMap((n) => TOY_CATALOG.filter((o) => o.name === n));
  };
  const opByName = (name: string) => TOY_CATALOG.find((o) => o.name === name)!;

  switch (scenario.kind) {
    case "kind-unknown-op": {
      const r = toyDispatch({ isKind: true, members: kindMembers("read") }, { op: scenario.badOp }, adaActor);
      observe("outcome", { ok: r.ok, status: r.ok ? 200 : r.status, hasOpsHint: !r.ok && r.code === "unknown-op" });
      observe("reach", "kind-unknown-op");
      return;
    }

    case "kind-default-op": {
      const r = toyDispatch({ isKind: true, members: kindMembers(scenario.target) }, {}, rootActor);
      observe("outcome", { ok: r.ok, target: scenario.target });
      observe("reach", "kind-default-op");
      return;
    }

    case "auth-before-validation": {
      const actor =
        scenario.actor === "null-caller"
          ? nullActor
          : scenario.actor === "doc-token"
            ? docTokenActor
            : scenario.actor === "admin-no-power"
              ? { login: "root", isAdmin: true, hasAdminPower: false, onlyDoc: null }
              : boActor;
      const target = scenario.actor === "doc-token" ? kindMembers("documents") : kindMembers("settings");
      const args =
        scenario.actor === "doc-token"
          ? scenario.addBadArgs
            ? { op: "list_documents", bogus: 1 }
            : { op: "list_documents" }
          : scenario.addBadArgs
            ? { op: "set_setting", bogus: 123 }
            : { op: "set_setting", key: "public_sharing", value: true };
      const r = toyDispatch({ isKind: true, members: target }, args, actor);
      observe("outcome", { ok: r.ok, status: r.ok ? 200 : r.status });
      observe("reach", "auth-before-validation");
      return;
    }

    case "arg-errors": {
      const args: Record<string, unknown> = {
        ...(scenario.viaKind ? { op: "read" } : {}),
        ...(scenario.omitRequired ? {} : { document: "/ada/plan", path: "index.html" }),
        ...(scenario.addUnknown ? { extra_arg: "x" } : {}),
      };
      const r = toyDispatch(
        scenario.viaKind ? { isKind: true, members: kindMembers("read") } : { isKind: false, op: opByName("read") },
        args,
        adaActor,
        { checks: true }
      );
      observe("outcome", {
        ok: r.ok,
        status: r.ok ? 200 : r.status,
        mentionsMissing: !r.ok && Boolean(r.missing?.includes("document") && r.missing?.includes("path")),
        mentionsUnknown: !r.ok && Boolean(r.unknown?.includes("extra_arg")),
        hasUsage: !r.ok && r.code === "bad-args",
        hasOutput: r.ok,
      });
      observe("reach", scenario.omitRequired || scenario.addUnknown ? "missing-and-unknown-args" : "valid-direct-checked");
      return;
    }

    case "schema-validation": {
      if (scenario.looseTool) {
        const r = toyDispatch(
          { isKind: true, members: kindMembers("read") },
          { op: "read", document: "/ada/plan", path: "index.html", offset: scenario.badLimit },
          adaActor,
          { schemaInvalid: true }
        );
        observe("outcome", { ok: r.ok, status: r.ok ? 200 : r.status, isValidation: !r.ok && r.code === "schema-error" });
        observe("reach", "loose-skips-schema");
        return;
      }
      const r = toyDispatch({ isKind: false, op: opByName("list_documents") }, { limit: scenario.badLimit }, adaActor, {
        checks: scenario.checks,
        schemaInvalid: true,
      });
      observe("outcome", { ok: r.ok, status: r.ok ? 200 : r.status, isValidation: !r.ok && r.code === "schema-error" });
      observe("reach", scenario.checks ? "schema-validation-error" : "direct-unchecked");
      return;
    }

    case "page-path-split": {
      const ref = refForStyle(scenario.refStyle);
      const args: Record<string, unknown> = {
        op: "read",
        document: ref,
        ...(scenario.explicitPath != null ? { path: scenario.explicitPath } : {}),
      };
      const r = toyDispatch({ isKind: true, members: kindMembers("read") }, args, adaActor);
      const docId = r.ok ? (String(r.args.document).startsWith("/_home") ? "hhhhhhhh" : "aaaaaaaa") : null;
      observe("outcome", {
        ok: r.ok,
        status: r.ok ? 200 : r.status,
        docId,
        sentPath: r.ok ? ((r.args.path as string | undefined) ?? null) : null,
      });
      observe(
        "reach",
        scenario.refStyle === "home-file"
          ? "home-path-split"
          : scenario.refStyle === "malformed-percent" && scenario.explicitPath == null
            ? "malformed-percent-400"
            : "page-path-split"
      );
      return;
    }

    case "shared-doc": {
      const status = scenario.op === "read-missing" ? 404 : 403;
      observe("outcome", { ok: false, status });
      observe("reach", "shared-doc-read");
      return;
    }

    case "null-caller-non-admin": {
      const status = scenario.needsCaller ? 500 : 200;
      observe("outcome", { ok: status === 200, status });
      observe("reach", "null-caller-nobody");
      return;
    }

    case "agent-tools-asks-and-guard": {
      // The spec, not the ops' own asks: what waits for the person's Approve. (The run loop runs nothing it asks
      // about until they approve, and nothing on deny: agents-run-models.)
      const asksText = ASKED.has(scenario.op) ? "asked" : null;
      const execResult = scenario.guardFails ? "guard-error" : scenario.op === "bad_op" ? "op-error" : "ok";
      observe("outcome", {
        asksNonNull: asksText !== null,
        namesWhom: true,
        guardRan: true,
        execResult,
        hasContent: execResult === "ok",
      });
      observe("reach", scenario.guardFails ? "guard-rejected" : asksText !== null ? "asks-gated" : "asks-none");
      return;
    }

    case "tool-result": {
      observe("outcome", toyToolResult(makePayload(scenario.payload)));
      observe("reach", "tool-result-normalized");
      return;
    }
  }
}

defineOracle<DispatchScenario, DispatchScenario, unknown>({
  id: "agents.tools.dispatch-and-envelope",
  owns: ["agents/tools.ts"],
  law: {
    id: "AGENTS-TOOLS-DISPATCH-01",
    statement:
      "runTool and agentTools enforce authorization (403) before argument validation (400), resolve kind ops with unique schema or first-op default, split document file paths (including /_home, URLs, and 400 on malformed % escapes), route /erga/shared read-only, enforce checks & NOBODY, delegate asks & guard, and normalize toolResult.",
    authority: "agents/tools.ts and tests/unit/agents/agent-tools.test.ts",
  },
  arbitrary: Arbitrary.schema(DispatchScenarioSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      { name: "unknown-op-rejected", enters: ["kind-unknown-op"], build: () => ({ kind: "kind-unknown-op", badOp: "nope" }) },
      { name: "default-op-settings", enters: ["kind-default-op"], build: () => ({ kind: "kind-default-op", target: "settings" }) },
      {
        name: "auth-beats-bad-args",
        enters: ["auth-before-validation"],
        build: () => ({ kind: "auth-before-validation", actor: "member", addBadArgs: true }),
      },
      {
        name: "null-caller-admin-403",
        enters: ["auth-before-validation"],
        build: () => ({ kind: "auth-before-validation", actor: "null-caller", addBadArgs: true }),
      },
      {
        name: "missing-and-unknown-kind",
        enters: ["missing-and-unknown-args"],
        build: () => ({ kind: "arg-errors", omitRequired: true, addUnknown: true, viaKind: true }),
      },
      {
        name: "valid-direct-checked",
        enters: ["valid-direct-checked"],
        build: () => ({ kind: "arg-errors", omitRequired: false, addUnknown: false, viaKind: false }),
      },
      {
        name: "schema-checked-400",
        enters: ["schema-validation-error"],
        build: () => ({ kind: "schema-validation", badLimit: "not-a-number", checks: true, looseTool: false }),
      },
      {
        name: "direct-unchecked-skips-schema",
        enters: ["direct-unchecked"],
        build: () => ({ kind: "schema-validation", badLimit: "abc", checks: false, looseTool: false }),
      },
      {
        name: "loose-tool-skips-schema",
        enters: ["loose-skips-schema"],
        build: () => ({ kind: "schema-validation", badLimit: "abc", checks: true, looseTool: true }),
      },
      {
        name: "page-path-split-url",
        enters: ["page-path-split"],
        build: () => ({ kind: "page-path-split", refStyle: "url-encoded-file", explicitPath: null }),
      },
      {
        name: "home-path-split",
        enters: ["home-path-split"],
        build: () => ({ kind: "page-path-split", refStyle: "home-file", explicitPath: null }),
      },
      {
        name: "malformed-percent-400",
        enters: ["malformed-percent-400"],
        build: () => ({ kind: "page-path-split", refStyle: "malformed-percent", explicitPath: null }),
      },
      { name: "shared-doc-edit-403", enters: ["shared-doc-read"], build: () => ({ kind: "shared-doc", op: "edit-refused" }) },
      {
        name: "null-caller-nobody-500",
        enters: ["null-caller-nobody"],
        build: () => ({ kind: "null-caller-non-admin", needsCaller: true }),
      },
      {
        name: "asks-gated-delete",
        enters: ["asks-gated"],
        build: () => ({ kind: "agent-tools-asks-and-guard", op: "delete_document", guardFails: false, callerAsFn: true }),
      },
      {
        name: "asks-none-bad-op-guard-fail",
        enters: ["guard-rejected"],
        build: () => ({ kind: "agent-tools-asks-and-guard", op: "bad_op", guardFails: true, callerAsFn: false }),
      },
      {
        name: "asks-gated-add-user",
        enters: ["asks-gated"],
        build: () => ({ kind: "agent-tools-asks-and-guard", op: "share_add_user", guardFails: false, callerAsFn: false }),
      },
      {
        name: "asks-none-person-share",
        enters: ["asks-none"],
        build: () => ({ kind: "agent-tools-asks-and-guard", op: "share_person", guardFails: false, callerAsFn: false }),
      },
      {
        name: "tool-result-non-content",
        enters: ["tool-result-normalized"],
        build: () => ({ kind: "tool-result", payload: "null-in-array" }),
      },
    ],
  },
  states: [
    "kind-unknown-op",
    "kind-default-op",
    "auth-before-validation",
    "missing-and-unknown-args",
    "valid-direct-checked",
    "schema-validation-error",
    "direct-unchecked",
    "loose-skips-schema",
    "page-path-split",
    "home-path-split",
    "malformed-percent-400",
    "shared-doc-read",
    "null-caller-nobody",
    "asks-gated",
    "asks-none",
    "guard-rejected",
    "tool-result-normalized",
  ],
  model: (scenario) => {
    const tmp: Observation[] = [];
    runToyDispatch(scenario, (checkpoint, value) => tmp.push({ checkpoint, value }));
    return tmp.find((o) => o.checkpoint === "outcome")?.value;
  },
  targets: [
    { name: "real", kind: "real", drive: (s, obs) => runRealDispatch(s, obs) },
    { name: "toy", kind: "toy", drive: (s, obs) => runToyDispatch(s, obs) },
  ],
  check: (_scenario, trace, expected): Verdict => {
    const actual = trace.find((o) => o.checkpoint === "outcome")?.value;
    return differs("AGENTS-TOOLS-DISPATCH-01", "outcome", actual, expected, "dispatch outcome differs from tool contract") ?? pass;
  },
  differential: {
    against: ["real", "toy"],
    project: (trace) => trace.find((o) => o.checkpoint === "outcome")?.value ?? null,
  },
  calibrations: [
    {
      name: "validation-400-leaks-before-auth-403",
      law: "AGENTS-TOOLS-DISPATCH-01",
      difference: "dispatch outcome differs",
      history: "auth-beats-bad-args",
      corrupt: (trace) => {
        const idx = trace.findIndex((o) => o.checkpoint === "outcome");
        if (idx >= 0) trace[idx] = { checkpoint: "outcome", value: { ok: false, status: 400 } };
        return trace;
      },
    },
    {
      name: "failed-page-path-split",
      law: "AGENTS-TOOLS-DISPATCH-01",
      difference: "dispatch outcome differs",
      history: "page-path-split-url",
      corrupt: (trace) => {
        const idx = trace.findIndex((o) => o.checkpoint === "outcome");
        if (idx >= 0) trace[idx] = { checkpoint: "outcome", value: { ok: false, status: 400, docId: null, sentPath: null } };
        return trace;
      },
    },
  ],
  determinism: true,
});
