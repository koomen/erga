// The model's table against the gate's code, over every situation of every deployment (situations.ts).
//
//   bun dev/machines/gate/model/conform.ts     the differences, by row
//
// The table says what the gate should do, so a difference is not a mistake of the table's by itself: it is a place
// where the code does something else than the table settled on. Each such row is in DIFFERENCES with the bug
// (bugs.ts) or the question (settled.ts) that it belongs to. The check fails when the code differs at a row that is
// not listed (the code changed, or the table is wrong), and when a listed row no longer differs (a bug was fixed:
// take it off the list).
//
// The same pass reads each page that the gate itself answers (R9): a page of the gate's must say who may frame it.

import { after, gate, signedIn } from "../../../../gate/core.ts";
import { rowsFor } from "../../check.ts";
import { concrete, concreteAfter, concreteSigned, givesOf, MODES, modeKey, situations } from "./situations.ts";
import { AFTER, type Change, type Does, GATE, givesOf as rowGives, SIGNED } from "./table.ts";
import { decision, type Gives, type Situation, whole } from "./vocabulary.ts";

/** The rows where main does something else, and the bug or the question that says why. */
export const DIFFERENCES: Record<string, string> = {};

export interface Difference {
  row: string;
  /** "decision": main decides otherwise. "whole": the same decision, another status or other cookies. */
  level: "decision" | "whole";
  table: string;
  main: string;
  count: number;
  deployments: string[];
}
export interface Conformance {
  situations: number;
  rows: number;
  taken: number;
  /** Situations where main gives the row's whole answer, the row's decision with another status or cookies, and another decision. */
  same: number;
  offWhole: number;
  offDecision: number;
  differences: Difference[];
  /** The rows that differ and are not listed, and the listed rows that no longer differ. */
  problems: string[];
  /** The gate's own pages (text/html), and those with no word on who may frame them, by kind. */
  pages: number;
  unframed: Record<string, number>;
}

/** The table, asked: the first row that fits answers (no row has a `when`: the vocabulary says each fact that a row needs). */
function answer(s: Situation): { row: string; gives: Gives } {
  const rows: readonly { id: string; to?: Change; do?: Does }[] = s.phase == "request" ? GATE : s.phase == "signed" ? SIGNED : AFTER;
  const [row] = rowsFor(rows, s, s, s);
  if (!row) throw new Error(`no row answers ${JSON.stringify(s)}`);
  return { row: row.id, gives: rowGives(row) };
}

export async function conformance(): Promise<Conformance> {
  const out: Conformance = {
    situations: 0,
    rows: GATE.length + SIGNED.length + AFTER.length,
    taken: 0,
    same: 0,
    offWhole: 0,
    offDecision: 0,
    differences: [],
    problems: [],
    pages: 0,
    unframed: {},
  };
  const taken = new Set<string>();
  const groups = new Map<string, Difference & { modes: Set<string> }>();
  for (const m of MODES) {
    let n = 0;
    for (const s of situations(m)) {
      const errs: string[] = [];
      let real: ReturnType<typeof givesOf>;
      if (s.phase == "request") {
        const { q, c, p } = concrete(s, n);
        const a = await gate(q, c, p);
        real = givesOf(a, c, q, errs);
        if (a.do == "respond" && /^text\/html/.test(a.headers["content-type"] ?? "")) {
          out.pages++;
          const csp = a.headers["content-security-policy"] ?? "";
          if (!/frame-ancestors/.test(csp) && !a.headers["x-frame-options"]) {
            const kind = /http-equiv="refresh"/.test(a.body)
              ? `a hand-off's page on the ${s.host} host`
              : "the page for a browser that can't end the hand-off";
            out.unframed[kind] = (out.unframed[kind] ?? 0) + 1;
          }
        }
      } else if (s.phase == "signed") {
        const { q, c, p, id } = concreteSigned(s, n);
        real = givesOf(await signedIn(q, c, p, id), c, q, errs);
      } else {
        const { q, c, p, ask, who } = concreteAfter(s, n);
        real = givesOf(await after(q, c, p, ask, who), c, q, errs);
      }
      for (const e of errs) if (out.problems.length < 20) out.problems.push(`${modeKey(m)}: ${e}`);
      n++;
      out.situations++;
      const mine = answer(s);
      taken.add(mine.row);
      const level = decision(mine.gives) != decision(real) ? "decision" : whole(mine.gives) != whole(real) ? "whole" : null;
      if (!level) {
        out.same++;
        continue;
      }
      if (level == "decision") out.offDecision++;
      else out.offWhole++;
      const key = `${mine.row} # ${whole(mine.gives)} # ${whole(real)}`;
      const g = groups.get(key) ?? {
        row: mine.row,
        level,
        table: whole(mine.gives),
        main: whole(real),
        count: 0,
        deployments: [],
        modes: new Set(),
      };
      g.count++;
      g.modes.add(modeKey(m));
      groups.set(key, g);
    }
  }
  out.taken = taken.size;
  out.differences = [...groups.values()]
    .map(({ modes, ...d }) => ({ ...d, deployments: [...modes] }))
    .sort((a, b) => a.row.localeCompare(b.row) || b.count - a.count);
  const differ = new Set(out.differences.map((d) => d.row));
  for (const row of differ) if (!DIFFERENCES[row]) out.problems.push(`main differs at ${row}, which is not listed`);
  for (const row of Object.keys(DIFFERENCES)) if (!differ.has(row)) out.problems.push(`${row} is listed, and main no longer differs there`);
  if (out.taken != out.rows) out.problems.push(`${out.rows - out.taken} rows answer no situation`);
  return out;
}

if (import.meta.main) {
  const c = await conformance();
  console.log(
    `${c.situations} situations; ${c.taken} of ${c.rows} rows answer; main gives the row's answer in ${c.same}, its decision with another status or cookies in ${c.offWhole}, another decision in ${c.offDecision}`
  );
  for (const d of c.differences)
    console.log(
      `${String(d.count).padStart(6)} ${d.level == "decision" ? "D" : "w"} ${d.row.padEnd(20)} ${(DIFFERENCES[d.row] ?? "?").padEnd(22)} table: ${d.table.padEnd(34)} main: ${d.main}`
    );
  console.log(`pages of the gate's own: ${c.pages}; with no frame rule: ${JSON.stringify(c.unframed)}`);
  console.log(c.problems.length ? `PROBLEMS:\n${c.problems.join("\n")}` : "every difference is listed");
}
