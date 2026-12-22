// The model's whole suite against the gate's code: the table over every situation, then every property, attacker's
// move, parity check and journey.
//
//   bun dev/machines/gate/model/suite.ts     what it sees, and the bug list against it
//
// One process, one check at a time: it takes about a minute and one core.

import { ATTACKERS } from "./attackers.ts";
import { BUGS, partsOf } from "./bugs.ts";
import type { Check, Outcome } from "./checks.ts";
import { type Conformance, conformance, DIFFERENCES } from "./conform.ts";
import { JOURNEYS } from "./journeys.ts";
import { PARITY } from "./parity.ts";
import { PROPERTIES } from "./properties.ts";

export const CHECKS: readonly Check[] = [...PROPERTIES, ...ATTACKERS, ...PARITY, ...JOURNEYS];

export interface Seen {
  conform: Conformance;
  checks: Record<string, Outcome & { ms: number }>;
}

let seen: Promise<Seen> | undefined;
/** The suite's run, once for a process. */
export const suite = (): Promise<Seen> => (seen ??= run());

async function run(): Promise<Seen> {
  const out: Seen = { conform: await conformance(), checks: {} };
  for (const c of CHECKS) {
    const t = performance.now(); // The world moves Date.now.
    out.checks[`${c.kind}:${c.id}`] = { ...(await c.run()), ms: Math.round(performance.now() - t) };
  }
  return out;
}

/** Does the suite show what a bug's `by` entry names? */
export function detected(by: string, s: Seen): boolean {
  const { kind, id, text } = partsOf(by);
  if (kind == "conform") return s.conform.differences.some((d) => d.row == id);
  if (kind == "pages") return Object.keys(s.conform.unframed).length > 0;
  const c = s.checks[`${kind}:${id}`];
  return !!c && !c.ok && (!text || c.failures.some((f) => f.includes(text)));
}

/** What the suite saw for a `by` entry: nothing, when the gate is right there. */
export function evidence(by: string, s: Seen): string[] {
  const { kind, id, text } = partsOf(by);
  if (kind == "conform")
    return s.conform.differences
      .filter((d) => d.row == id)
      .map((d) => `${id}: the table says "${d.table}", the gate does "${d.main}" in ${d.count} situations (${d.deployments.join(", ")})`);
  if (kind == "pages")
    return Object.entries(s.conform.unframed).map(([page, n]) => `${page}: ${n} answers say nothing of who may frame them`);
  const c = s.checks[`${kind}:${id}`];
  if (c.ok) return [];
  const lines = c.saw.split("\n").filter((line) => !text || line.includes(text));
  return (lines.length ? lines : c.failures.filter((f) => f.includes(text))).map((line) => `${kind}:${id}: ${line}`);
}

/** What the suite sees that no bug names, and what a bug names that the suite does not see. Both must be empty. */
export function unaccounted(s: Seen): string[] {
  const out = [...s.conform.problems];
  const named = BUGS.flatMap((b) => b.by.map(partsOf));
  for (const b of BUGS) {
    for (const by of b.by) if (!detected(by, s)) out.push(`${b.id}: the suite does not show ${by}`);
    for (const { kind, id } of b.by.map(partsOf))
      if (kind == "conform" && DIFFERENCES[id] != b.id)
        out.push(`${b.id} names the row ${id}, which conform.ts gives to ${DIFFERENCES[id]}`);
  }
  for (const [row, bug] of Object.entries(DIFFERENCES))
    if (!BUGS.find((b) => b.id == bug)?.by.includes(`conform:${row}`)) out.push(`the row ${row} differs, and ${bug} does not name it`);
  for (const [key, c] of Object.entries(s.checks)) {
    if (c.ok) continue;
    const [kind, id] = [key.slice(0, key.indexOf(":")), key.slice(key.indexOf(":") + 1)];
    const mine = named.filter((n) => n.kind == kind && n.id == id);
    if (!mine.length) out.push(`${key} fails, and no bug names it`);
    else if (!mine.some((n) => !n.text))
      for (const f of c.failures) if (!mine.some((n) => f.includes(n.text))) out.push(`${key} fails at "${f}", and no bug names it`);
  }
  return out;
}

if (import.meta.main) {
  const s = await suite();
  const c = s.conform;
  console.log(
    `table: ${c.situations} situations; ${c.taken} of ${c.rows} rows answer; main gives the row's answer in ${c.same}, its decision with another status or cookies in ${c.offWhole}, another decision in ${c.offDecision}`
  );
  for (const check of CHECKS) {
    const r = s.checks[`${check.kind}:${check.id}`];
    console.log(`${r.ok ? "held  " : "BROKEN"} ${check.kind}:${check.id}  ${r.failed} of ${r.tried}  ${r.ms} ms`);
  }
  console.log(`\n${BUGS.length} bugs and questions`);
  for (const b of BUGS) console.log(`${b.by.every((by) => detected(by, s)) ? "seen  " : "UNSEEN"} ${b.severity.padEnd(8)} ${b.id}`);
  const left = unaccounted(s);
  console.log(left.length ? `\nNOT ACCOUNTED FOR:\n${left.join("\n")}` : "\nevery failure is a listed bug, and every listed bug is seen");
}
