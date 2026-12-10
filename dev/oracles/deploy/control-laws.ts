// Stateful SQLite Erga Oracle for Deploy Control Table:
//   - deploy/deployer/control.ts

import { Database } from "bun:sqlite";
import { Arbitrary, Effect, Schema } from "effect";
import { COMMITS, readControl, setUpAuto, startOf, takeAsk, writeAuto, writeLook } from "../../../deploy/deployer/control.ts";
import { DeployError } from "../../../deploy/deployer/http.ts";
import { NoTable, type Sql } from "../../../deploy/deployer/instance.ts";
import type { AutoMode } from "../../../deploy/deployer/tags.ts";
import { defineOracle, differs, pass } from "../index.ts";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);

const ControlOpSchema = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("writeLook"),
    head: Schema.NullOr(Schema.Literals([SHA_A, SHA_B, "bad-sha"])),
    commitCount: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 11 })),
    withTag: Schema.Boolean,
    withLatest: Schema.Boolean,
    error: Schema.NullOr(Schema.Literals(["rate limited"])),
  }),
  Schema.Struct({
    op: Schema.Literal("writeAuto"),
    mode: Schema.Literals(["off", "releases", "commits"]),
  }),
  Schema.Struct({
    op: Schema.Literal("setUpAuto"),
    chosen: Schema.Union([Schema.Undefined, Schema.Literals(["off", "releases", "commits"])]),
  }),
  Schema.Struct({
    op: Schema.Literal("putAsk"),
    kind: Schema.Literals(["deploy", "rollback"]),
    sha: Schema.Literals([SHA_A, SHA_B]),
    by: Schema.Literals(["ada", "bo"]),
    at: Schema.Literals([1000, 2000]),
  }),
  Schema.Struct({
    op: Schema.Literal("takeAsk"),
    kind: Schema.Literals(["deploy", "rollback"]),
    sha: Schema.Literals([SHA_A, SHA_B]),
    by: Schema.Literals(["ada", "bo"]),
    at: Schema.Literals([1000, 2000]),
  }),
  Schema.Struct({
    op: Schema.Literal("tamper"),
    kind: Schema.Literals(["bad-ask", "missing-by", "multiline-by", "bad-head", "no-table"]),
  }),
]);

const ControlHistorySchema = Schema.Struct({
  ops: Schema.Array(ControlOpSchema).check(Schema.isMinLength(1), Schema.isMaxLength(10)),
});
type ControlHistory = typeof ControlHistorySchema.Type;

function makeControlDb(): { db: Database; sql: Sql } {
  const db = new Database(":memory:");
  db.run(`CREATE TABLE deploy_control (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    auto INTEGER NOT NULL DEFAULT 0,
    ask TEXT,
    ask_by TEXT,
    ask_at INTEGER,
    looked INTEGER,
    head TEXT,
    error TEXT,
    commits TEXT NOT NULL DEFAULT '[]',
    auto_mode TEXT NOT NULL DEFAULT 'commits',
    latest_release TEXT
  )`);
  const sql: Sql = (query, params) =>
    Effect.try({
      try: () => {
        const stmt = db.query(query);
        const rows = stmt.all(...(params as (string | number | null)[])) as Record<string, unknown>[];
        return rows.map((r) => String(Object.values(r)[0] ?? ""));
      },
      catch: (e) => {
        const msg = e instanceof Error ? e.message : String(e);
        return /no such table/i.test(msg) ? new NoTable() : new DeployError({ message: msg });
      },
    });
  return { db, sql };
}

interface ControlModelState {
  exists: boolean;
  dropped: boolean;
  auto: 0 | 1;
  autoModeCol: "commits" | "releases";
  ask: { kind: "deploy"; sha: string; by: string; at: number } | { kind: "rollback"; by: string; at: number } | null;
  head: string | null;
  commitsCount: number;
  hasLatest: boolean;
  tamperedHead: boolean;
  tamperedAsk: boolean;
}

function snapshotControl(st: ControlModelState) {
  if (!st.exists || st.tamperedHead || st.tamperedAsk || st.dropped) return null;
  const autoMode: AutoMode = st.auto === 0 ? "off" : st.autoModeCol;
  return {
    auto: autoMode !== "off",
    autoMode,
    head: st.head,
    commitsCount: st.commitsCount,
    hasLatest: st.hasLatest,
    ask: st.ask,
  };
}

function modelControl(h: ControlHistory) {
  const st: ControlModelState = {
    exists: false,
    dropped: false,
    auto: 0,
    autoModeCol: "commits",
    ask: null,
    head: null,
    commitsCount: 0,
    hasLatest: false,
    tamperedHead: false,
    tamperedAsk: false,
  };
  const results: Array<Record<string, unknown>> = [];
  for (const op of h.ops) {
    if (op.op === "writeLook") {
      const invalid = op.head === "bad-sha" || op.commitCount > COMMITS;
      if (invalid) {
        results.push({ op: "writeLook", ok: false });
        continue;
      }
      if (st.dropped) {
        results.push({ op: "writeLook", noTable: true });
        continue;
      }
      st.exists = true;
      st.head = op.head;
      st.tamperedHead = false;
      st.commitsCount = op.commitCount;
      st.hasLatest = op.withLatest;
      results.push({ op: "writeLook", ok: true, snap: snapshotControl(st) });
      continue;
    }
    if (op.op === "tamper") {
      if (op.kind === "no-table" || st.dropped) {
        st.dropped = true;
        results.push({ op: "tamper", readErr: "no-table" });
      } else {
        st.exists = true;
        if (op.kind === "bad-head") st.tamperedHead = true;
        else st.tamperedAsk = true;
        const missingWho = op.kind === "missing-by" && !st.tamperedHead;
        results.push({ op: "tamper", readErr: missingWho ? "missing-who" : "deploy-error" });
      }
      continue;
    }
    if (st.dropped) {
      results.push({ op: op.op, noTable: true });
      continue;
    }
    if (op.op === "writeAuto") {
      st.exists = true;
      if (op.mode === "off") st.auto = 0;
      else {
        st.auto = 1;
        st.autoModeCol = op.mode;
      }
      results.push({ op: "writeAuto", ok: true, snap: snapshotControl(st) });
    } else if (op.op === "setUpAuto") {
      if (!op.chosen && (st.tamperedHead || st.tamperedAsk)) {
        results.push({ op: "setUpAuto", err: true });
      } else if (!op.chosen && st.exists) {
        const cur: AutoMode = st.auto === 0 ? "off" : st.autoModeCol;
        results.push({ op: "setUpAuto", mode: cur, snap: snapshotControl(st) });
      } else {
        const next: AutoMode = op.chosen ?? "releases";
        st.exists = true;
        if (next === "off") st.auto = 0;
        else {
          st.auto = 1;
          st.autoModeCol = next;
        }
        results.push({ op: "setUpAuto", mode: next, snap: snapshotControl(st) });
      }
    } else if (op.op === "putAsk") {
      st.exists = true;
      if (st.tamperedHead) {
        st.head = null;
        st.tamperedHead = false;
      }
      st.tamperedAsk = false;
      st.ask = op.kind === "deploy" ? { kind: "deploy", sha: op.sha, by: op.by, at: op.at } : { kind: "rollback", by: op.by, at: op.at };
      results.push({ op: "putAsk", ok: true, snap: snapshotControl(st) });
    } else if (op.op === "takeAsk") {
      const want =
        op.kind === "deploy"
          ? ({ kind: "deploy", sha: op.sha, by: op.by, at: op.at } as const)
          : ({ kind: "rollback", by: op.by, at: op.at } as const);
      const matched = !st.tamperedAsk && st.ask !== null && JSON.stringify(st.ask) === JSON.stringify(want);
      if (matched) st.ask = null;
      const expectedCmd = want.kind === "deploy" ? `deploy ${want.sha.slice(0, 12)}` : "rollback";
      results.push({ op: "takeAsk", taken: matched, cmd: expectedCmd, snap: snapshotControl(st) });
    }
  }
  return results;
}

defineOracle({
  id: "deploy-control-table",
  owns: ["deploy/deployer/control.ts"],
  law: {
    id: "deploy-control-sql-contract",
    statement:
      "deploy_control operations preserve orthogonal columns, enforce CAS ask removal, refuse invalid looks and tampered rows strictly, and map startOf accurately.",
    authority: "deploy/deployer/control.ts",
  },
  arbitrary: Arbitrary.schema(ControlHistorySchema),
  histories: {
    fixedSeeds: [505, 606],
    runs: 30,
    fixed: [
      {
        name: "look-auto-ask-orthogonality",
        enters: ["look-ok", "auto-set", "ask-taken", "ask-missed"],
        history: {
          ops: [
            { op: "setUpAuto", chosen: undefined },
            { op: "putAsk", kind: "deploy", sha: SHA_A, by: "ada", at: 1000 },
            { op: "writeLook", head: SHA_B, commitCount: 2, withTag: true, withLatest: true, error: null },
            { op: "takeAsk", kind: "deploy", sha: SHA_B, by: "ada", at: 1000 },
            { op: "takeAsk", kind: "deploy", sha: SHA_A, by: "ada", at: 1000 },
            { op: "takeAsk", kind: "deploy", sha: SHA_A, by: "ada", at: 1000 },
          ],
        },
      },
      {
        name: "rollback-ask-and-auto-modes",
        enters: ["auto-set", "ask-taken"],
        history: {
          ops: [
            { op: "writeAuto", mode: "off" },
            { op: "putAsk", kind: "rollback", sha: SHA_A, by: "bo", at: 2000 },
            { op: "takeAsk", kind: "rollback", sha: SHA_A, by: "bo", at: 2000 },
            { op: "writeAuto", mode: "commits" },
            { op: "setUpAuto", chosen: "releases" },
          ],
        },
      },
      {
        name: "refuse-bad-look-and-tampered-rows",
        enters: ["look-refused", "tampered-refused", "no-table"],
        history: {
          ops: [
            { op: "writeLook", head: "bad-sha", commitCount: 0, withTag: false, withLatest: false, error: null },
            { op: "writeLook", head: SHA_A, commitCount: 11, withTag: false, withLatest: false, error: null },
            { op: "tamper", kind: "missing-by" },
            { op: "tamper", kind: "multiline-by" },
            { op: "tamper", kind: "no-table" },
          ],
        },
      },
    ],
  },
  states: ["look-ok", "look-refused", "auto-set", "ask-taken", "ask-missed", "tampered-refused", "no-table"],
  model: modelControl,
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const { db, sql } = makeControlDb();
        const readSnap = async () => {
          const cur = await Effect.runPromise(Effect.result(readControl(sql)));
          if (cur._tag !== "Success" || !cur.success) return null;
          const c = cur.success;
          return {
            auto: c.auto,
            autoMode: c.autoMode,
            head: c.head,
            commitsCount: c.commits.length,
            hasLatest: c.latestRelease !== null,
            ask: c.ask,
          };
        };
        try {
          const results: Array<Record<string, unknown>> = [];
          for (const op of h.ops) {
            if (op.op === "tamper") {
              if (op.kind === "no-table") {
                db.run("DROP TABLE IF EXISTS deploy_control");
              } else {
                const exists = db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='deploy_control'").get();
                if (exists) {
                  db.run("INSERT OR IGNORE INTO deploy_control (id) VALUES (1)");
                  if (op.kind === "bad-ask")
                    db.run("UPDATE deploy_control SET ask = 'deploy short', ask_by = 'ada', ask_at = 1 WHERE id = 1");
                  else if (op.kind === "missing-by")
                    db.run("UPDATE deploy_control SET ask = 'rollback', ask_by = NULL, ask_at = 1 WHERE id = 1");
                  else if (op.kind === "multiline-by")
                    db.run("UPDATE deploy_control SET ask = 'rollback', ask_by = 'ada\nevil', ask_at = 1 WHERE id = 1");
                  else if (op.kind === "bad-head") db.run("UPDATE deploy_control SET head = 'not-a-sha' WHERE id = 1");
                }
              }
              const r = await Effect.runPromise(Effect.result(readControl(sql)));
              if (r._tag === "Failure" && r.failure instanceof NoTable) {
                observe("reach", "no-table");
                results.push({ op: "tamper", readErr: "no-table" });
              } else if (r._tag === "Failure") {
                observe("reach", "tampered-refused");
                const isMissingWho = r.failure.message.includes("who asked, and when");
                results.push({ op: "tamper", readErr: isMissingWho ? "missing-who" : "deploy-error" });
              } else {
                results.push({ op: "tamper", readErr: "none" });
              }
              continue;
            }
            if (op.op === "writeLook") {
              const commits = Array.from({ length: op.commitCount }, (_, i) => ({
                sha: i % 2 === 0 ? SHA_A : SHA_B,
                title: `commit ${i}`,
                at: 1000 + i,
                release: "released" as const,
                ...(op.withTag ? { tag: `v1.0.${i}` } : {}),
              }));
              const r = await Effect.runPromise(
                Effect.result(
                  writeLook(sql, {
                    head: op.head,
                    error: op.error,
                    commits,
                    latestRelease: op.withLatest ? { tag: "v1.2.3", sha: SHA_C, release: "released" } : undefined,
                  })
                )
              );
              if (r._tag === "Failure" && r.failure instanceof NoTable) {
                results.push({ op: "writeLook", noTable: true });
              } else {
                observe("reach", r._tag === "Success" ? "look-ok" : "look-refused");
                results.push(r._tag === "Success" ? { op: "writeLook", ok: true, snap: await readSnap() } : { op: "writeLook", ok: false });
              }
            } else if (op.op === "writeAuto") {
              const r = await Effect.runPromise(Effect.result(writeAuto(sql, op.mode)));
              if (r._tag === "Failure" && r.failure instanceof NoTable) results.push({ op: "writeAuto", noTable: true });
              else {
                observe("reach", "auto-set");
                results.push({ op: "writeAuto", ok: r._tag === "Success", snap: await readSnap() });
              }
            } else if (op.op === "setUpAuto") {
              const r = await Effect.runPromise(Effect.result(setUpAuto(sql, op.chosen)));
              if (r._tag === "Failure" && r.failure instanceof NoTable) results.push({ op: "setUpAuto", noTable: true });
              else if (r._tag === "Failure") results.push({ op: "setUpAuto", err: true });
              else {
                observe("reach", "auto-set");
                results.push({ op: "setUpAuto", mode: r.success, snap: await readSnap() });
              }
            } else if (op.op === "putAsk") {
              const exists = db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='deploy_control'").get();
              if (!exists) {
                results.push({ op: "putAsk", noTable: true });
              } else {
                const txt = op.kind === "deploy" ? `deploy ${op.sha}` : "rollback";
                db.run(
                  "INSERT INTO deploy_control (id, ask, ask_by, ask_at, head) VALUES (1, ?, ?, ?, NULL) ON CONFLICT(id) DO UPDATE SET ask = excluded.ask, ask_by = excluded.ask_by, ask_at = excluded.ask_at, head = CASE WHEN head = 'not-a-sha' THEN NULL ELSE head END",
                  [txt, op.by, op.at]
                );
                results.push({ op: "putAsk", ok: true, snap: await readSnap() });
              }
            } else if (op.op === "takeAsk") {
              const ask =
                op.kind === "deploy"
                  ? ({ kind: "deploy", sha: op.sha, by: op.by, at: op.at } as const)
                  : ({ kind: "rollback", by: op.by, at: op.at } as const);
              const s = startOf(ask);
              if (s.kind !== ask.kind || s.source !== `app, by ${ask.by}`) throw new Error("startOf mismatch");
              const r = await Effect.runPromise(Effect.result(takeAsk(sql, ask)));
              if (r._tag === "Failure" && r.failure instanceof NoTable) results.push({ op: "takeAsk", noTable: true });
              else if (r._tag === "Failure") results.push({ op: "takeAsk", err: true });
              else {
                observe("reach", r.success ? "ask-taken" : "ask-missed");
                results.push({ op: "takeAsk", taken: r.success, cmd: s.command, snap: await readSnap() });
              }
            }
          }
          observe("results", results);
        } finally {
          db.close();
        }
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "results")?.value;
    return differs("deploy-control-sql-contract", "results", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "double-take-ask-caught",
      law: "deploy-control-sql-contract",
      history: "look-auto-ask-orthogonality",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "results"
            ? {
                ...o,
                value: (o.value as Record<string, unknown>[]).map((r, idx) => (idx === 5 ? { ...r, taken: true } : r)),
              }
            : o
        ),
    },
  ],
});
