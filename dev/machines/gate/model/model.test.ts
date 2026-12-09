// The model's suite, held to what it sees in the gate's code. This file passes: it says that the table answers
// every situation, that the code differs from it only where bugs.ts says, and that every finding of the eight reports
// is a bug that the suite shows or has a verdict. bugs.test.ts is the other half: one test for each bug, a known failure.
//
//   bun test dev/machines/gate/model/model.test.ts     about 8 seconds, one process
//
// `bun run test` runs it in every run, with bugs.test.ts and agreement.test.ts (the nine inputs against the table),
// beside the suite's other steps (dev/unit.ts, MODEL).

import { expect, test } from "bun:test";
import { AGENTS, accounted, BUGS, FIXED, partsOf, REPORTED, VERDICTS } from "./bugs.ts";
import { NAMES } from "./compare.ts";
import { QUESTIONS, SETTLED } from "./settled.ts";
import { CHECKS, detected, suite, unaccounted } from "./suite.ts";
import { AFTER, GATE, REQUIREMENTS, SIGNED } from "./table.ts";

const ROWS = [...GATE, ...SIGNED, ...AFTER];

test("the table answers every situation of every deployment, and every row answers some", async () => {
  const { conform } = await suite();
  expect(conform.situations).toBe(238_464);
  expect([conform.taken, conform.rows]).toEqual([71, 71]);
  expect(conform.same + conform.offWhole + conform.offDecision).toBe(conform.situations);
}, 120_000);

test("main differs from the table only at the rows that a bug names", async () => {
  expect((await suite()).conform.problems).toEqual([]);
}, 120_000);

test("every failure of a check is a listed bug, and the suite shows every listed bug", async () => {
  expect(unaccounted(await suite())).toEqual([]);
}, 120_000);

test("the checks that hold, hold", async () => {
  const s = await suite();
  const held = CHECKS.filter((c) => s.checks[`${c.kind}:${c.id}`].ok).map((c) => `${c.kind}:${c.id}`);
  expect(held).toEqual([
    "property:removal.list",
    "property:removal",
    "property:removal.fed",
    "property:removal.cookies",
    "property:framed.elsewhere",
    "property:cookies",
    "property:erga-hears",
    "property:claims",
    "property:issuer",
    "property:sign-out",
    "property:redirects",
    "attacker:doc.cookies",
    "attacker:doc.post",
    "attacker:doc.post.gate-alone",
    "attacker:site.post",
    "attacker:site.approves",
    "attacker:agent.approves",
    "attacker:client.caller",
    "attacker:client.host",
    "attacker:client.callback",
    "attacker:client.bearer",
    "attacker:client.grants",
    "parity:sign-ins",
    "parity:query",
    "parity:private-trusted",
    "parity:pages",
    "journey:cold-app",
    "journey:doc-in-app",
    "journey:doc-link",
    "journey:cold-doc-link",
    "journey:cold-doc-frame",
    "journey:provider-no",
    "journey:provider-fails",
    "journey:no-third-party",
    "journey:two-tabs",
    "journey:next-own",
    "journey:agent-token",
    "journey:private-off-agent",
    "journey:sign-out",
    "journey:sign-out-stays",
    "journey:after-a-month",
    "journey:removed",
    "journey:removed.erga",
  ]);
}, 120_000);

test("every numbered finding of the eight reports is a bug that the suite shows, or has a verdict", async () => {
  const s = await suite();
  const left = AGENTS.flatMap((a) => REPORTED[a].filter((f) => !accounted(a).has(f)).map((f) => `${a} ${f}`));
  expect(left).toEqual([]);
  // A bug that a report found is shown by every check that it names.
  const unseen = BUGS.filter((b) => Object.keys(b.found).length).flatMap((b) =>
    b.by.filter((by) => !detected(by, s)).map((by) => `${b.id}: ${by}`)
  );
  expect(unseen).toEqual([]);
  for (const v of VERDICTS) expect(v.why.length).toBeGreaterThan(20);
}, 120_000);

test("a bug that a fix closed stays closed: the suite shows none of what showed it", async () => {
  const s = await suite();
  // (Part of a check may still fail for another bug: only the fixed bug's own part must be gone.)
  const back = FIXED.flatMap((b) => b.by.filter((by) => partsOf(by).kind != "pages" && detected(by, s)).map((by) => `${b.id}: ${by}`));
  expect(back).toEqual([]);
  expect(FIXED.filter((b) => BUGS.some((x) => x.id == b.id)).map((b) => b.id)).toEqual([]);
}, 120_000);

test("the lists name each other rightly", () => {
  const ids = new Set(ROWS.map((r) => r.id));
  expect(ids.size).toBe(ROWS.length);
  for (const r of ROWS) for (const q of r.req) expect(Object.keys(REQUIREMENTS)).toContain(q);
  for (const b of BUGS) {
    for (const { kind, id } of b.by.map(partsOf)) {
      if (kind == "conform") expect([...ids]).toContain(id);
      else if (kind != "pages") expect(CHECKS.map((c) => `${c.kind}:${c.id}`)).toContain(`${kind}:${id}`);
    }
    if (b.question) expect(QUESTIONS.map((q) => q.id)).toContain(b.question);
  }
  for (const s of SETTLED) {
    for (const row of s.rows) expect([...ids]).toContain(row);
    if (s.bug) expect(BUGS.map((b) => b.id)).toContain(s.bug);
    if (s.question) expect(QUESTIONS.map((q) => q.id)).toContain(s.question);
    for (const [, names] of s.sides) for (const n of names) expect(NAMES).toContain(n);
  }
  // A row that the model is not sure of is a question, or a settlement says why.
  for (const r of ROWS.filter((x) => x.sure == "judgment"))
    expect(SETTLED.filter((s) => s.question).flatMap((s) => s.rows)).toContain(r.id);
});
