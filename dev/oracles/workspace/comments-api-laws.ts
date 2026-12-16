// Oracles for Comments tables, Edit-input JSON Schema validation, and Page API sandbox.
// Owned modules: document/api/comments.ts, document/api/edit-input.ts, document/api/page-api.ts.

import { Arbitrary, Schema } from "effect";
import * as Y from "yjs";
import { CommentTables, fileNames, placeQuote, type CommentAnswer, type CommentCall, type Thread } from "../../../document/api/comments.ts";
import { inputProblem } from "../../../document/api/edit-input.ts";
import { applyPageEdit, describePageApi, type Sandbox } from "../../../document/api/page-api.ts";
import { DocSet, putText, textAt } from "../../../document/model/content.ts";
import { objectSql } from "../../../tests/helpers/memory-sql.ts";
import { testSandbox } from "../../../tests/helpers/sandbox.ts";
import { defineOracle, differs, pass, type OracleTarget } from "../index.ts";
import { ToyComments } from "./toy.ts";

// ============================================================================
// 1. Comments differential (`document/api/comments.ts`)
// ============================================================================

const ACTORS = ["ada", "bo", "cy", "__proto__", "constructor"] as const;
const PAGES = ["index.html", "notes.html", "missing.html"] as const;
const QUOTES = ["Lisbon in May", "Lisbon", "nowhere", ""] as const;

const CommentStepSchema = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("add"),
    page: Schema.Literals(PAGES),
    by: Schema.Literals(ACTORS),
    via: Schema.Literals(["none", "their agent"]),
    text: Schema.Literals(["Hello", "Check this", "Updated"]),
    anchorMode: Schema.Literals(["none", "valid", "badBase64", "quote"]),
    quote: Schema.Literals(QUOTES),
  }),
  Schema.Struct({
    op: Schema.Literal("reply"),
    threadIdx: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 })),
    missingId: Schema.Boolean,
    by: Schema.Literals(ACTORS),
    via: Schema.Literals(["none", "their agent"]),
    text: Schema.Literals(["Reply 1", "Reply 2"]),
  }),
  Schema.Struct({
    op: Schema.Literal("resolve"),
    threadIdx: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 })),
    by: Schema.Literals(ACTORS),
    own: Schema.Boolean,
  }),
  Schema.Struct({
    op: Schema.Literal("reopen"),
    threadIdx: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 })),
    by: Schema.Literals(ACTORS),
    own: Schema.Boolean,
  }),
  Schema.Struct({
    op: Schema.Literal("edit"),
    commentIdx: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 })),
    by: Schema.Literals(ACTORS),
    text: Schema.Literals(["Edited text"]),
  }),
  Schema.Struct({
    op: Schema.Literal("delete"),
    commentIdx: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 })),
    by: Schema.Literals(ACTORS),
  }),
  Schema.Struct({
    op: Schema.Literal("hide"),
    threadIdx: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 })),
    hidden: Schema.Boolean,
  }),
  Schema.Struct({
    op: Schema.Literal("list"),
    page: Schema.Literals(["all", "index.html", "notes.html"]),
    all: Schema.Boolean,
  }),
]);

const CommentHistorySchema = Schema.Array(CommentStepSchema).check(Schema.isMaxLength(14));
type CommentHistory = typeof CommentHistorySchema.Type;

function normThread(t: Thread, tMap: Map<string, number>, cMap: Map<string, number>) {
  const tid =
    tMap.get(t.id) ??
    (() => {
      const n = tMap.size + 1;
      tMap.set(t.id, n);
      return n;
    })();
  return {
    tid,
    page: t.page,
    quote: t.quote,
    hasAnchor: t.anchor != null,
    anchorQuote: t.anchor?.quote ?? null,
    state: t.state,
    created_at: t.created_at,
    created_by: t.created_by,
    resolved_at: t.resolved_at ?? null,
    resolved_by: t.resolved_by ?? null,
    comments: t.comments.map((c) => {
      const cid =
        cMap.get(c.id) ??
        (() => {
          const n = cMap.size + 1;
          cMap.set(c.id, n);
          return n;
        })();
      return {
        cid,
        by: c.by,
        via: c.via ?? null,
        text: c.text,
        at: c.at,
        edited_at: c.edited_at ?? null,
      };
    }),
  };
}

function normAnswer(a: CommentAnswer, tMap: Map<string, number>, cMap: Map<string, number>) {
  if (!a.ok) return { ok: false, status: a.status, hasError: a.error.length > 0 };
  if ("threads" in a) return { ok: true, threads: a.threads.map((t) => normThread(t, tMap, cMap)) };
  if ("image" in a) return { ok: true, image: a.image };
  return { ok: true, thread: a.thread ? normThread(a.thread, tMap, cMap) : null };
}

const PAGE_BODY = "<p>We go to Lisbon in May. Lisbon is warm.</p>";

function runCommentsTrace(h: CommentHistory, mode: "real" | "toy") {
  const sql = mode === "real" ? objectSql() : null;
  const realTables = sql ? new CommentTables(sql) : null;
  const toy = mode === "toy" ? new ToyComments(["index.html", "notes.html"]) : null;
  const ydoc = mode === "real" ? new DocSet() : null;
  if (ydoc) {
    putText(ydoc, "index.html", new Y.Text(PAGE_BODY));
    putText(ydoc, "notes.html", new Y.Text("<p>Notes only</p>"));
  }

  const threadIds: string[] = [];
  const commentIds: string[] = [];
  const tMap = new Map<string, number>();
  const cMap = new Map<string, number>();
  const out: unknown[] = [];
  let now = 1_700_000_000_000;

  const execCall = (call: CommentCall): CommentAnswer => {
    now += 1000;
    if (mode === "real") {
      const placed = placeQuote(call, call.op === "add" ? (textAt(ydoc!, call.page) ?? null) : null);
      if ("ok" in placed) return placed;
      return realTables!.run(placed, fileNames(ydoc), now);
    }
    const pageStr =
      call.op === "add" ? (call.page === "index.html" ? PAGE_BODY : call.page === "notes.html" ? "<p>Notes only</p>" : null) : null;
    const placed = toy!.placeQuote(call, pageStr);
    if ("ok" in placed) return placed;
    return toy!.run(placed, now);
  };

  for (const s of h) {
    if (s.op === "hide") {
      const id = threadIds[s.threadIdx];
      if (id) {
        if (mode === "real") sql!.exec("UPDATE comment_threads SET hidden = ? WHERE id = ?", s.hidden ? 1 : 0, id);
        else toy!.setHidden(id, s.hidden);
      }
      continue;
    }
    let call: CommentCall;
    if (s.op === "add") {
      const anchor =
        s.anchorMode === "valid"
          ? { start: btoa("start-1"), end: btoa("end-1"), quote: "Lisbon in May" }
          : s.anchorMode === "badBase64"
            ? { start: "%%not-base64%%", end: "!!", quote: "bad" }
            : null;
      call = {
        op: "add",
        page: s.page,
        anchor,
        text: s.text,
        by: s.by,
        via: s.via === "none" ? null : s.via,
        ...(s.anchorMode === "quote" ? { quote: s.quote } : {}),
      };
    } else if (s.op === "reply") {
      const id = s.missingId ? "t-missing" : (threadIds[s.threadIdx] ?? "t-none");
      call = { op: "reply", thread: id, text: s.text, by: s.by, via: s.via === "none" ? null : s.via };
    } else if (s.op === "resolve" || s.op === "reopen") {
      const id = threadIds[s.threadIdx] ?? "t-none";
      call = { op: s.op, thread: id, by: s.by, own: s.own };
    } else if (s.op === "edit") {
      const id = commentIds[s.commentIdx] ?? "c-none";
      call = { op: "edit", comment: id, text: s.text, by: s.by };
    } else if (s.op === "delete") {
      const id = commentIds[s.commentIdx] ?? "c-none";
      call = { op: "delete", comment: id, by: s.by };
    } else {
      call = { op: "list", page: s.page === "all" ? null : s.page, all: s.all };
    }
    const ans = execCall(call);
    if (ans.ok && "thread" in ans && ans.thread) {
      if (!threadIds.includes(ans.thread.id)) threadIds.push(ans.thread.id);
      for (const c of ans.thread.comments) if (!commentIds.includes(c.id)) commentIds.push(c.id);
    }
    out.push(normAnswer(ans, tMap, cMap));
  }
  out.push(normAnswer(execCall({ op: "list", page: null, all: true }), tMap, cMap));
  return out;
}

defineOracle<CommentHistory, CommentHistory, unknown[]>({
  id: "workspace.comments",
  owns: ["document/api/comments.ts"],
  law: {
    id: "workspace.comments",
    statement:
      "CommentTables + placeQuote enforce thread/comment authorship, own-thread resolve/reopen guards, idempotent resolve, hidden state transitions, auto-deletion of empty threads, and base64 validation identically to ToyComments.",
    authority: "document/api/comments.ts",
  },
  arbitrary: Arbitrary.schema(CommentHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    fixed: [
      {
        name: "bad-base64-anchor-rejected-cleanly",
        history: [
          { op: "add", page: "index.html", by: "ada", via: "none", text: "Hello", anchorMode: "badBase64", quote: "Lisbon in May" },
        ],
      },
      {
        name: "placeQuote-unique-ambiguous-missing-and-missing-page",
        history: [
          { op: "add", page: "index.html", by: "ada", via: "their agent", text: "Hello", anchorMode: "quote", quote: "Lisbon in May" },
          { op: "add", page: "index.html", by: "ada", via: "none", text: "Hello", anchorMode: "quote", quote: "Lisbon" },
          { op: "add", page: "index.html", by: "ada", via: "none", text: "Hello", anchorMode: "quote", quote: "nowhere" },
          { op: "add", page: "missing.html", by: "ada", via: "none", text: "Hello", anchorMode: "quote", quote: "Lisbon in May" },
        ],
      },
      {
        name: "auth-guards-resolve-idempotency-hidden-and-last-delete",
        history: [
          { op: "add", page: "index.html", by: "__proto__", via: "none", text: "Hello", anchorMode: "valid", quote: "Lisbon in May" },
          { op: "add", page: "notes.html", by: "bo", via: "none", text: "Check this", anchorMode: "none", quote: "" },
          { op: "reply", threadIdx: 0, missingId: false, by: "bo", via: "their agent", text: "Reply 1" },
          { op: "reply", threadIdx: 0, missingId: true, by: "bo", via: "none", text: "Reply 2" },
          { op: "resolve", threadIdx: 0, by: "bo", own: true },
          { op: "resolve", threadIdx: 0, by: "bo", own: false },
          { op: "resolve", threadIdx: 0, by: "__proto__", own: true },
          { op: "hide", threadIdx: 0, hidden: true },
          { op: "reopen", threadIdx: 0, by: "__proto__", own: true },
          { op: "list", page: "index.html", all: false },
          { op: "list", page: "all", all: false },
          { op: "list", page: "all", all: true },
          { op: "edit", commentIdx: 0, by: "bo", text: "Edited text" },
          { op: "delete", commentIdx: 0, by: "bo" },
          { op: "edit", commentIdx: 2, by: "bo", text: "Edited text" },
          { op: "delete", commentIdx: 2, by: "bo" },
          { op: "delete", commentIdx: 0, by: "__proto__" },
        ],
      },
    ],
  },
  targets: [
    { name: "real", kind: "real", drive: (h, o) => o("trace", runCommentsTrace(h, "real")) },
    { name: "toy", kind: "toy", drive: (h, o) => o("trace", runCommentsTrace(h, "toy")) },
  ],
  differential: { against: ["real", "toy"] },
  model: (h) => runCommentsTrace(h, "toy"),
  check: (_p, trace, expected) =>
    differs("workspace.comments", "trace", trace.find((o) => o.checkpoint === "trace")?.value, expected) ?? pass,
});

// ============================================================================
// 2. Edit-input validation (`document/api/edit-input.ts`)
// ============================================================================

const EditInputCaseSchema = Schema.Struct({
  kind: Schema.Literals([
    "valid",
    "missing-required",
    "multi-errors",
    "excess-prop",
    "wrong-type",
    "nested-missing",
    "redos-pattern-ignored",
    "bad-schema",
    "root-wrong-type",
  ]),
});
type EditInputCase = typeof EditInputCaseSchema.Type;

const realEditInputTarget: OracleTarget<EditInputCase> = {
  name: "real",
  kind: "real",
  drive(c, observe) {
    const baseSchema: Record<string, unknown> = {
      type: "object",
      additionalProperties: false,
      required: ["title"],
      properties: {
        title: { type: "string", pattern: "^(a+)+$" },
        count: { type: "number" },
        meta: { type: "object", required: ["tag"], properties: { tag: { type: "string" } } },
      },
    };
    let res: string | null;
    switch (c.kind) {
      case "valid":
        res = inputProblem("set_title", baseSchema, { title: "Hello", count: 3, meta: { tag: "v1" } });
        observe("out", { ok: res === null });
        return;
      case "missing-required":
        res = inputProblem("set_title", baseSchema, {});
        observe("out", { ok: res === "set_title's input is wrong: title is required. document_api lists its input's schema." });
        return;
      case "multi-errors":
        res = inputProblem("set_title", baseSchema, { count: "bad", meta: {} });
        observe("out", {
          ok:
            res != null &&
            res.includes("title is required") &&
            res.includes("; ") &&
            res.includes("count:") &&
            res.includes("meta.tag is required"),
        });
        return;
      case "excess-prop":
        res = inputProblem("set_title", baseSchema, { title: "Hi", sneaky: 1 });
        observe("out", { ok: res != null && res.includes("sneaky:") });
        return;
      case "wrong-type":
        res = inputProblem("set_title", baseSchema, { title: 123 });
        observe("out", { ok: res != null && res.includes("title:") });
        return;
      case "nested-missing":
        res = inputProblem("set_title", baseSchema, { title: "Hi", meta: {} });
        observe("out", { ok: res != null && res.includes("meta.tag is required") });
        return;
      case "redos-pattern-ignored":
        res = inputProblem("set_title", baseSchema, { title: "a".repeat(40) + "!" });
        observe("out", { ok: res === null });
        return;
      case "bad-schema":
        res = inputProblem("set_title", { $ref: "#/definitions/DoesNotExist" }, { title: "Hi" });
        observe("out", { ok: res != null && res.includes("input schema can't be checked") });
        return;
      case "root-wrong-type":
        res = inputProblem("set_title", baseSchema, "not-an-object");
        observe("out", { ok: res != null && res.startsWith("set_title's input is wrong: Expected object") });
        return;
    }
  },
};

defineOracle<EditInputCase, EditInputCase, { ok: boolean }>({
  id: "workspace.edit-input",
  owns: ["document/api/edit-input.ts"],
  law: {
    id: "workspace.edit-input",
    statement:
      "inputProblem accepts valid inputs, reports all errors joined by '; ' with formatted paths, rejects excess properties, ignores regex patterns, and catches invalid JSON schemas.",
    authority: "document/api/edit-input.ts",
  },
  arbitrary: Arbitrary.schema(EditInputCaseSchema),
  histories: {
    fixedSeeds: [0],
    runs: 25,
    fixed: [
      { name: "valid", history: { kind: "valid" } },
      { name: "missing-required", history: { kind: "missing-required" } },
      { name: "multi-errors", history: { kind: "multi-errors" } },
      { name: "excess-prop", history: { kind: "excess-prop" } },
      { name: "wrong-type", history: { kind: "wrong-type" } },
      { name: "nested-missing", history: { kind: "nested-missing" } },
      { name: "redos-pattern-ignored", history: { kind: "redos-pattern-ignored" } },
      { name: "bad-schema", history: { kind: "bad-schema" } },
      { name: "root-wrong-type", history: { kind: "root-wrong-type" } },
    ],
  },
  targets: [realEditInputTarget],
  model: () => ({ ok: true }),
  check: (_p, trace, expected) =>
    differs("workspace.edit-input", "out", trace.find((o) => o.checkpoint === "out")?.value, expected) ?? pass,
});

// ============================================================================
// 3. Page API sandbox & validation (`document/api/page-api.ts`)
// ============================================================================

const PageApiCaseSchema = Schema.Struct({
  kind: Schema.Literals([
    "valid-with-desc",
    "valid-no-desc",
    "null-export",
    "missing-name",
    "empty-edits",
    "null-edit-entry",
    "empty-edit-name",
    "array-edit-input",
    "bad-edit-desc",
    "sandbox-throws",
    "apply-changes",
    "apply-refused",
    "real-sandbox-roundtrip",
  ]),
});
type PageApiCase = typeof PageApiCaseSchema.Type;

const realPageApiTarget: OracleTarget<PageApiCase> = {
  name: "real",
  kind: "real",
  async drive(c, observe) {
    const mock =
      (ret: unknown, expectOp?: "describe" | "apply"): Sandbox =>
      async (_code, call) => {
        if (expectOp && call.op !== expectOp) throw new Error(`unexpected op ${call.op}`);
        return ret;
      };
    const html = `<body><p id="n">Old</p></body>`;
    switch (c.kind) {
      case "valid-with-desc": {
        const res = await describePageApi(
          mock({ name: "notes", description: "Desc", edits: [{ name: "set", description: "d", input: { type: "object" } }] }, "describe"),
          ""
        );
        observe("out", { ok: res.name === "notes" && res.description === "Desc" && res.edits.length === 1 });
        return;
      }
      case "valid-no-desc": {
        const res = await describePageApi(
          mock({ name: "notes", description: 42, edits: [{ name: "set", description: "d", input: { type: "object" } }] }, "describe"),
          ""
        );
        observe("out", { ok: res.description === "" });
        return;
      }
      case "null-export": {
        const err = await describePageApi(mock(null, "describe"), "").catch((e) => String(e));
        observe("out", { ok: typeof err === "string" && err.includes("needs a name") });
        return;
      }
      case "missing-name": {
        const err = await describePageApi(mock({ name: "", edits: [{ name: "a", description: "b", input: {} }] }), "").catch((e) =>
          String(e)
        );
        observe("out", { ok: typeof err === "string" && err.includes("needs a name") });
        return;
      }
      case "empty-edits": {
        const err = await describePageApi(mock({ name: "x", edits: [] }), "").catch((e) => String(e));
        observe("out", { ok: typeof err === "string" && err.includes("needs edits") });
        return;
      }
      case "null-edit-entry": {
        const err = await describePageApi(mock({ name: "x", edits: [null] }), "").catch((e) => String(e));
        observe("out", { ok: typeof err === "string" && err.includes("each edit needs a name") });
        return;
      }
      case "empty-edit-name": {
        const err = await describePageApi(
          mock({ name: "x", edits: [{ name: "", description: "d", input: { type: "object" } }] }),
          ""
        ).catch((e) => String(e));
        observe("out", { ok: typeof err === "string" && err.includes("each edit needs a name") });
        return;
      }
      case "array-edit-input": {
        const err = await describePageApi(mock({ name: "x", edits: [{ name: "e", description: "d", input: [] }] }), "").catch((e) =>
          String(e)
        );
        observe("out", { ok: typeof err === "string" && err.includes("each edit needs a name") });
        return;
      }
      case "bad-edit-desc": {
        const err = await describePageApi(mock({ name: "x", edits: [{ name: "e", description: null, input: {} }] }), "").catch((e) =>
          String(e)
        );
        observe("out", { ok: typeof err === "string" && err.includes("each edit needs a name") });
        return;
      }
      case "sandbox-throws": {
        const err = await describePageApi(async () => {
          throw new Error("boom");
        }, "").catch((e) => String(e));
        observe("out", { ok: typeof err === "string" && err.includes("didn't answer: boom") });
        return;
      }
      case "apply-changes": {
        const r = await applyPageEdit(mock([{ op: "replace", el: "#n", html: `<p id="n">New</p>` }], "apply"), "", html, "set", {});
        observe("out", { ok: "changes" in r && r.changes.length === 1 });
        return;
      }
      case "apply-refused": {
        const r = await applyPageEdit(mock({ refused: "nope" }, "apply"), "", html, "set", {});
        observe("out", { ok: "refused" in r && r.refused === "nope" });
        return;
      }
      case "real-sandbox-roundtrip": {
        const code = `export default {
          name: "demo",
          description: "Demo API",
          edits: [{ name: "upd", description: "Update", input: { type: "object", properties: { v: { type: "string" } } } }],
          apply(h, e, i) { return [{ op: "replace", el: "#n", html: '<p id="n">' + i.v + '</p>' }]; }
        };`;
        const desc = await describePageApi(testSandbox, code);
        const applied = await applyPageEdit(testSandbox, code, html, "upd", { v: "OK" });
        observe("out", { ok: desc.name === "demo" && "changes" in applied && applied.changes.length === 1 });
        return;
      }
    }
  },
};

defineOracle<PageApiCase, PageApiCase, { ok: boolean }>({
  id: "workspace.page-api",
  owns: ["document/api/page-api.ts"],
  law: {
    id: "workspace.page-api",
    statement:
      "describePageApi rejects null/missing/empty names, empty edits, null/empty edit names, non-object/array input schemas, and sandbox errors; applyPageEdit sends op:'apply' and returns planned changes or refusals.",
    authority: "document/api/page-api.ts",
  },
  arbitrary: Arbitrary.schema(PageApiCaseSchema),
  histories: {
    fixedSeeds: [0],
    runs: 25,
    fixed: [
      { name: "valid-with-desc", history: { kind: "valid-with-desc" } },
      { name: "valid-no-desc", history: { kind: "valid-no-desc" } },
      { name: "null-export", history: { kind: "null-export" } },
      { name: "missing-name", history: { kind: "missing-name" } },
      { name: "empty-edits", history: { kind: "empty-edits" } },
      { name: "null-edit-entry", history: { kind: "null-edit-entry" } },
      { name: "empty-edit-name", history: { kind: "empty-edit-name" } },
      { name: "array-edit-input", history: { kind: "array-edit-input" } },
      { name: "bad-edit-desc", history: { kind: "bad-edit-desc" } },
      { name: "sandbox-throws", history: { kind: "sandbox-throws" } },
      { name: "apply-changes", history: { kind: "apply-changes" } },
      { name: "apply-refused", history: { kind: "apply-refused" } },
      { name: "real-sandbox-roundtrip", history: { kind: "real-sandbox-roundtrip" } },
    ],
  },
  targets: [realPageApiTarget],
  model: () => ({ ok: true }),
  check: (_p, trace, expected) => differs("workspace.page-api", "out", trace.find((o) => o.checkpoint === "out")?.value, expected) ?? pass,
});
