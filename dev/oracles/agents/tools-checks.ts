// Deep security, schema, access-control & dispatch checks for agents/tools.ts,
// imported by dev/oracles/agents/tools-laws.ts.

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  agentTools,
  allTools,
  documentTools,
  documentToolsHere,
  jsonSchemaOf,
  runTool,
  type Tool,
  toolsFor,
} from "../../../agents/tools.ts";
import { OPERATIONS as DOCUMENT_OPERATIONS } from "../../../document/api/operations.ts";
import { HOME_OWNER, HOME_SLUG } from "../../../document/model/names.ts";
import { Directory } from "../../../server/directory/index.ts";
import { type Caller, OperationError } from "../../../server/operations/index.ts";
import type { Platform } from "../../../server/platform.ts";
import { VIA } from "../../../shared/attribution.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";

function check(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg);
}

async function expectError(fn: () => Promise<unknown>, msg: string): Promise<unknown> {
  try {
    await fn();
  } catch (e) {
    return e;
  }
  throw new Error(`expected error: ${msg}`);
}

export async function checkAgentsToolsBoundaries(): Promise<void> {
  // 1. documentTools() & documentToolsHere(): exact filtering (no "write" / "diff_versions"), required vs optional `document`, PREVIEW vs edit schema, loose: true
  const docT = documentTools();
  const docTHere = documentToolsHere();
  const wantDocNames = DOCUMENT_OPERATIONS.filter((o) => o.name !== "write" && o.name !== "diff_versions").map((o) => o.name);
  check(
    docT.length === wantDocNames.length &&
      docT.every((t, i) => t && t.name === wantDocNames[i] && t.loose === true) &&
      !docT.some((t) => t.name === "write" || t.name === "diff_versions") &&
      docTHere.length === wantDocNames.length &&
      docTHere.every((t, i) => t && t.name === wantDocNames[i] && t.loose === true),
    "documentTools/documentToolsHere exclude write & diff_versions, match DOCUMENT_OPERATIONS, and set loose: true"
  );

  const readDoc = docT.find((t) => t.name === "read")!;
  const editDoc = docT.find((t) => t.name === "edit")!;
  const viewPageDoc = docT.find((t) => t.name === "view_page")!;
  const readDocHere = docTHere.find((t) => t.name === "read")!;

  const readSchema = jsonSchemaOf(readDoc);
  const readHereSchema = jsonSchemaOf(readDocHere);
  const editSchema = jsonSchemaOf(editDoc);
  const viewPageSchema = jsonSchemaOf(viewPageDoc);
  check(jsonSchemaOf(readDoc) === readSchema, "jsonSchemaOf caches and returns identical object reference");
  check(
    (readSchema.required ?? []).includes("document") && !(readHereSchema.required ?? []).includes("document"),
    "documentTools requires document while documentToolsHere makes document optional"
  );
  const editEditsProp = (editSchema.properties as Record<string, { description?: string }>).edits;
  const viewEditsProp = (viewPageSchema.properties as Record<string, { description?: string }>).edits;
  check(
    editEditsProp !== undefined &&
      editEditsProp.description !== "A preview of edit's edits, on a copy." &&
      viewEditsProp?.description === "A preview of edit's edits, on a copy." &&
      !("edits" in (readSchema.properties ?? {})),
    "docTool replaces edits with PREVIEW only on non-edit ops that declare edits"
  );

  // 2. Access-control boundary on docTool (`spec.changes ? "edit" : "open"`), loose docTool skip, and withPagePath exact `parts.length <= cut` boundary
  const sql = memory();
  const dir = new Directory(sql, { admins: ["root"] });
  const root = { login: "root", admin: true };
  await Effect.runPromise(dir.users.add(root, "ada"));
  await Effect.runPromise(dir.users.add(root, "bo"));
  const { doc } = await dir.add({ id: "aaaaaaaa", owner: "ada", slug: "notes", title: "Notes", created: 1 });
  await Effect.runPromise(dir.share({ login: "ada" }, doc.id, "bo", "viewer"));
  await dir.add({ id: "hhhhhhhh", owner: HOME_OWNER, slug: HOME_SLUG, title: "Home", created: 1 });

  const hostCalls: { docId: string; path: string; body: Record<string, unknown> }[] = [];
  const platform = {
    directory: dir,
    docs: {
      fetch: async (d: { id: string }, req: Request) => {
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        hostCalls.push({ docId: d.id, path: new URL(req.url).pathname, body });
        return Response.json({ ok: true, content: [{ type: "text", text: "ok" }] });
      },
    },
    deploy: { deployer: { url: "https://deployer.example.com" } },
  } as unknown as Platform;

  const boViewer: Caller = { dir, who: { login: "bo", via: VIA.agent }, name: "bo", platform };
  const adaOwner: Caller = { dir, who: { login: "ada", via: VIA.agent }, name: "ada", platform };
  const rootAdmin: Caller = { dir, who: { login: "root", admin: true, via: VIA.agent }, name: "root", platform };

  // A card must validate the operation it authorizes, even when op is absent.
  const panel = agentTools(await toolsFor(rootAdmin, true), rootAdmin);
  const review = async (name: string, args: Record<string, unknown>) => panel.find((t) => t.name === name)!.asks!(args);
  // Both set_user and set_access take action. Its literal value resolves the ambiguity.
  check(
    (await review("people", { action: "group" })) === "Take away the group whose members can sign in",
    "infer the unique schema, not only the field names"
  );
  const stale = agentTools(await toolsFor(rootAdmin, true), () => boViewer).find((t) => t.name === "people")!;
  const refused = await expectError(async () => stale.asks!({ op: "set_access", action: "public", on: true }), "stale admin tools");
  check(refused instanceof Error && refused.message === "Only an admin can do that.", "no question for a caller without admin power");
  const remove = { action: "remove", person: 17 };
  const unavailable = await expectError(() => review("people", remove), "missing waiting invite");
  check(unavailable instanceof OperationError && unavailable.status === 404, "infer remove and refuse an unknown invite");
  const people = await review("people", { action: "add", provider: "google", role: "user", handle: ["ada@example.com", "bo@example.com"] });
  check(
    people === "Add 2 users with the role user: ada@example.com, bo@example.com",
    "the inferred batch still asks for the exact count and role"
  );
  const bad = await expectError(() => review("settings", { op: "deploy" }), "deploy missing action");
  check(bad instanceof OperationError && bad.message.includes("action"), "no card for a deploy without an action");
  const blocked = await expectError(() => review("settings", { op: "deploy", action: "rollback" }), "blocked deploy");
  check(blocked instanceof Error && /deployer/i.test(blocked.message), "blocked deploy remains visible and gives its reason");
  check((await review("settings", { op: "test_connection" })) === null, "testing the service only reads");
  await dir.activity.add("root", { "out:server": 125, "in:own": 200 });
  const limit = (value: number) => review("settings", { key: "agent_daily_tokens", value });
  check(
    (await limit(125))?.includes("125 tokens") && !(await limit(126))?.includes("midnight"),
    "limit at server use stops the agent, own use excluded"
  );
  const docs = agentTools(await toolsFor(adaOwner, true), adaOwner).find((t) => t.name === "documents")!;
  check(
    (await docs.asks!({ op: "delete_document", document: doc.id })) === "Delete Notes (/ada/notes) for good",
    "delete names the accessible document"
  );
  // Viewer CAN call non-mutating docTool (read) and receives `open` permission check;
  // passing non-string path=12345 with checks=true MUST NOT fail schema validation because docTool has loose:true!
  hostCalls.length = 0;
  await runTool(readDoc, { document: `/${doc.owner}/${doc.slug}`, path: 12345 }, boViewer, true);
  check(
    hostCalls.length === 1 && hostCalls[0]!.docId === doc.id && hostCalls[0]!.body.path === 12345,
    "viewer can run non-mutating read docTool and loose:true skips strict schema decode"
  );

  // Viewer MUST BE REFUSED (403) on mutating docTool (edit, spec.changes=true) BEFORE docs.fetch is called!
  hostCalls.length = 0;
  const viewerEditErr = await expectError(
    () => runTool(editDoc, { document: `/${doc.owner}/${doc.slug}`, path: "index.html", edits: [] }, boViewer, true),
    "viewer cannot run mutating edit docTool"
  );
  check(
    viewerEditErr instanceof OperationError && viewerEditErr.status === 403 && hostCalls.length === 0,
    "mutating docTool enforces 'edit' access (rejects viewer with 403 and 0 host calls)"
  );

  // Owner CAN run mutating edit docTool
  await runTool(editDoc, { document: `/${doc.owner}/${doc.slug}`, path: "index.html", edits: [] }, adaOwner, true);
  check(hostCalls.length === 1 && hostCalls[0]!.docId === doc.id, "owner can run mutating edit docTool");

  // withPagePath exact boundary: `/<owner>/<slug>` (parts.length === 2 === cut) and `/_home` (parts.length === 1 === cut) MUST NOT set path=""!
  hostCalls.length = 0;
  await runTool(viewPageDoc, { document: `/${doc.owner}/${doc.slug}` }, boViewer, true);
  check(
    hostCalls.length === 1 && hostCalls[0]!.body.path === undefined,
    "withPagePath keeps path undefined when parts.length === cut (2 segments)"
  );
  hostCalls.length = 0;
  await runTool(viewPageDoc, { document: "/_home" }, rootAdmin, true);
  check(
    hostCalls.length === 1 && hostCalls[0]!.docId === "hhhhhhhh" && hostCalls[0]!.body.path === undefined,
    "withPagePath keeps path undefined on /_home (parts.length === cut === 1)"
  );

  // 3. kindsOf() caching, open vs closed schemas, enum merging, union merging, field descriptions, Ops: suffix, loose: true on Kind
  const closed1 = await toolsFor(rootAdmin, false);
  const closed2 = await toolsFor(rootAdmin, false);
  const open1 = await toolsFor(rootAdmin, true);
  check(
    closed1.length === closed2.length && closed1.every((t, i) => t === closed2[i]),
    "kindsOf caches identical Kind references across repeated toolsFor calls"
  );

  const skillKind = closed1.find((t) => t.name === "skill")!;
  const docsKind = closed1.find((t) => t.name === "documents")!;
  const readClosed = closed1.find((t) => t.name === "read")!;
  const readOpen = open1.find((t) => t.name === "read")!;
  const pageClosed = closed1.find((t) => t.name === "page")!;
  const settingsKind = closed1.find((t) => t.name === "settings")!;
  const peopleKind = closed1.find((t) => t.name === "people")!;
  check(readClosed !== readOpen, "open=true and open=false produce distinct Kind instances");

  // Single-op kind omits "Ops:" suffix; multi-op kind appends exact "Ops: ..." suffix; Kind has loose:true
  check(
    !skillKind.description.includes("Ops:") &&
      readClosed.description ===
        "Reads a document: a file, its files, a search, its versions, its comments. Ops: read, ls, grep, versions, document_api, comments, comment_image, mention_people." &&
      readClosed.loose === true,
    "single-op kind omits Ops:, multi-op kind appends exact Ops list, and Kind sets loose:true"
  );

  // Calling Kind with loose op (`read`, non-string path) reaches host cleanly without strict decode rejection
  hostCalls.length = 0;
  await runTool(readClosed, { op: "read", document: `/${doc.owner}/${doc.slug}`, path: 99 }, boViewer, true);
  check(hostCalls.length === 1 && hostCalls[0]!.body.path === 99, "Kind dispatch respects loose op and passes args to host");

  // Inspect merged JSON Schemas of kinds: required document (closed vs open), op line descriptions, custom schema fields, enum merge, union merge, multi-op descriptions
  type PropInfo = { type?: string; enum?: unknown[]; anyOf?: unknown[]; description?: string };
  const propsOf = (t: Tool) => (jsonSchemaOf(t).properties ?? {}) as Record<string, PropInfo>;

  const readClosedSchema = jsonSchemaOf(readClosed);
  const readOpenSchema = jsonSchemaOf(readOpen);
  const readClosedProps = propsOf(readClosed);
  const readOpenProps = propsOf(readOpen);
  check(
    JSON.stringify(readClosedSchema.required) === JSON.stringify(["document"]) &&
      readOpenSchema.required === undefined &&
      readClosedProps.document?.description === "Its address, URL or id" &&
      readOpenProps.document?.description === "Its address, URL or id (default: the open one)" &&
      readClosedProps.path?.description === 'A file, folder or page; read takes a glob too ("*.html"), to read many files at once.',
    "read kind requires document only when open=false, annotates default when open=true, and applies string field override"
  );

  // op line descriptions omit `document` and separate remaining args with ", "
  const readOpDesc = readClosedProps.op?.description ?? "";
  check(
    readOpDesc.includes("read(path, offset, limit, selector, css_rule, version):") &&
      readOpDesc.includes("ls(path, glob):") &&
      !readOpDesc.includes("(document"),
    "kind op descriptions omit document and format parameters with ', '"
  );

  // documents kind: custom Schema.Top override (files), multi-op description (scratch), single description (role), no description (query)
  const docsProps = propsOf(docsKind);
  check(
    (docsProps.files?.description ?? "").includes("Only in edit's write") &&
      (docsProps.scratch?.description ?? "").includes("list_documents:") &&
      (docsProps.scratch?.description ?? "").includes("\ncreate_document:") &&
      docsProps.role?.description === "none stops sharing." &&
      docsProps.query?.description === undefined &&
      jsonSchemaOf(docsKind).required === undefined,
    "documents kind preserves custom schema override, combines multi-op descriptions, keeps single description, and omits absent description"
  );

  // settings.action (in allTools) and people.action (in toolsFor) merge multiple string enum shapes into a single flat string enum
  const all = allTools();
  const allSettingsKind = all.find((t) => t.name === "settings")!;
  const settingsProps = propsOf(allSettingsKind);
  const actionEnum = settingsProps.action?.enum ?? [];
  check(
    settingsProps.action?.type === "string" &&
      settingsProps.action?.anyOf === undefined &&
      actionEnum.includes("on") &&
      actionEnum.includes("deploy") &&
      actionEnum.includes("rollback") &&
      actionEnum.includes("skip_test") &&
      actionEnum.length === 8 &&
      (settingsProps.status?.description ?? "").includes("feedback:") &&
      (settingsProps.status?.description ?? "").includes("\nset_feedback:"),
    "settings.action merges multiple string enums into one Schema.Literals enum and settings.status combines descriptions"
  );

  // page.selector merges heterogeneous shapes into Schema.Union (anyOf.length === 2); page.step uses custom Schema.Top (anyOf.length === 3)
  const pageProps = propsOf(pageClosed);
  check(
    Array.isArray(pageProps.selector?.anyOf) &&
      pageProps.selector!.anyOf!.length === 2 &&
      Array.isArray(pageProps.step?.anyOf) &&
      pageProps.step!.anyOf!.length === 3 &&
      (pageProps.step?.description ?? "").includes("presentation step"),
    "page kind merges heterogeneous shapes into Union and preserves custom Schema.Top field override"
  );

  // people.days preserves single numeric enum shape; people.action merges set_user + set_access enums & descriptions
  const peopleProps = propsOf(peopleKind);
  const peopleActionEnum = peopleProps.action?.enum ?? [];
  check(
    peopleProps.days?.type === "number" &&
      JSON.stringify(peopleProps.days?.enum) === JSON.stringify([7, 30, 90]) &&
      peopleProps.action?.type === "string" &&
      [...peopleActionEnum].sort().join(",") === "add,group,public,remove,role,sign_in,signed_out" &&
      (peopleProps.action?.description ?? "").includes("set_user:") &&
      (peopleProps.action?.description ?? "").includes("\nset_access:"),
    "people.days preserves single numeric enum shape and people.action merges string enums"
  );

  // allTools() starts with all 7 kinds and includes settingsKind
  check(
    all.length > closed1.length && settingsKind.name === "settings" && all.slice(0, 7).every((t) => Boolean(t?.name)),
    "allTools includes kinds plus raw tools"
  );

  // 4. checked() error messages, usage() with Kind vs direct tool, and `{ errors: "all" }` reporting every invalid field
  // 4a. Missing-only arg via Kind: includes "needs", omits "takes no", shows `Usage: documents(op="send_feedback", ...)` and skill hint
  const missErr = await expectError(() => runTool(docsKind, { op: "send_feedback" }, rootAdmin, true), "missing text on send_feedback");
  check(
    missErr instanceof OperationError &&
      missErr.status === 400 &&
      missErr.message ===
        'send_feedback needs "text". Usage: documents(op="send_feedback", text, [page]). The skill tool explains documents, paths and ops.',
    "missing-only Kind error formats needs, omits takes no, uses kind name in Usage, and joins with spaces"
  );

  // Closed read kind MUST use documentTools() (required `document`), NOT documentToolsHere() (optional `document`)!
  const readMissDocErr = await expectError(
    () => runTool(readClosed, { op: "read", path: "index.html" }, rootAdmin, true),
    "closed read kind requires document"
  );
  check(
    readMissDocErr instanceof OperationError && readMissDocErr.status === 400 && readMissDocErr.message.includes('read needs "document".'),
    "closed read kind uses documentTools() where document is required"
  );

  // 4b. Unknown-only arg via Kind: includes "takes no", omits "needs", uses kind name in Usage
  const unkErr = await expectError(() => runTool(docsKind, { op: "whoami", bogus: 1 }, rootAdmin, true), "unknown arg on whoami");
  check(
    unkErr instanceof OperationError &&
      unkErr.status === 400 &&
      unkErr.message.includes('whoami takes no "bogus".') &&
      !unkErr.message.includes("needs") &&
      unkErr.message.includes('Usage: documents(op="whoami",'),
    "unknown-only Kind error formats takes no, omits needs, and uses kind name in Usage"
  );

  // 4c. Non-loose tool with 2 invalid fields reports BOTH fields because decodeUnknownSync passes `{ errors: "all" }`
  const multiFieldTool: Tool = {
    name: "strict_multi",
    description: "strict multi-field check",
    parameters: Schema.Struct({ firstField: Schema.Number, secondField: Schema.Boolean }),
    run: () => Effect.succeed("ok"),
  };
  const multiErr = await expectError(
    () => runTool(multiFieldTool, { firstField: "not-num", secondField: "not-bool" }, null, true),
    "multi-field decode failure"
  );
  check(
    multiErr instanceof OperationError &&
      multiErr.status === 400 &&
      multiErr.message.includes("firstField") &&
      multiErr.message.includes("secondField"),
    "strict schema validation passes { errors: 'all' } and reports every failing field"
  );

  // 5. NOBODY & null-caller admin exact error messages
  const adminOnlyTool: Tool = {
    name: "admin_ping",
    description: "admin only",
    admin: true,
    parameters: Schema.Struct({}),
    run: () => Effect.succeed("ok"),
  };
  const adminNullErr = await expectError(() => runTool(adminOnlyTool, {}, null), "null caller on admin tool");
  check(
    adminNullErr instanceof OperationError && adminNullErr.status === 403 && adminNullErr.message === "Only an admin can do that.",
    "null caller on admin tool fails with exact 403 'Only an admin can do that.'"
  );

  const needsCallerTool: Tool = {
    name: "needs_caller",
    description: "reads caller.dir",
    parameters: Schema.Struct({}),
    run: (_args, c) => Effect.succeed(String(c.dir)),
  };
  const nobodyErr = await expectError(() => runTool(needsCallerTool, {}, null), "null caller reading NOBODY");
  check(
    nobodyErr instanceof OperationError && nobodyErr.status === 500 && nobodyErr.message === "This tool needs to know who's asking.",
    "NOBODY proxy fails with exact 500 'This tool needs to know who's asking.'"
  );

  // 6. agentTools(): label fallback, non-Kind asks (present vs absent === null), Error vs non-Error execute rejection wrapping
  const labeledTool: Tool = {
    name: "with_label",
    label: "Custom Label",
    description: "has label and asks",
    parameters: Schema.Struct({ x: Schema.String }),
    asks: (a) => `Really run ${String(a.x)}?`,
    run: () =>
      Effect.promise(async () => {
        throw new Error("boom-error-msg");
      }),
  };
  const plainTool: Tool = {
    name: "plain_tool",
    description: "no label, no asks, throws raw string",
    parameters: Schema.Struct({}),
    run: () =>
      Effect.promise(async () => {
        throw "raw-string-boom";
      }),
  };
  const [wrappedLabeled, wrappedPlain] = agentTools([labeledTool, plainTool], null);
  check(
    wrappedLabeled!.label === "Custom Label" &&
      wrappedPlain!.label === "plain_tool" &&
      (await wrappedLabeled!.asks?.({ x: "42" })) === "Really run 42?" &&
      (await wrappedPlain!.asks?.({})) === null,
    "agentTools preserves explicit label, falls back to name, and forwards non-Kind asks (or strict null)"
  );

  const execErr1 = await expectError(() => wrappedLabeled!.execute("c1", { x: "1" }), "Error throw wrapped");
  const execErr2 = await expectError(() => wrappedPlain!.execute("c2", {}), "string throw wrapped");
  check(
    execErr1 instanceof Error &&
      execErr1.message === "boom-error-msg" &&
      execErr2 instanceof Error &&
      execErr2.message === "raw-string-boom",
    "agentTools.execute unwraps Error.message without 'Error:' prefix and stringifies non-Error throws"
  );
}
