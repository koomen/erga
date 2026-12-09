// The nine inputs against the model's table: for each row, how many inputs give its decision; and for each theme
// of disagreement, who is on which side.
//
//   bun dev/machines/gate/model/agreement.ts            prints both
//   bun dev/machines/gate/model/agreement.ts --json     and writes .build/agreement.json
//
// An input "agrees" with a row when it gives the row's decision (vocabulary.ts, `decision`) in 9 of 10 of the row's
// situations that it answers, "differs" when it does in fewer than 1 of 10, else "partly". It is "silent" when its
// words reach none of the row's situations.

import { Worker } from "node:worker_threads";
import { INPUTS, NAMES } from "./compare.ts";
import { ask, MODES, situations } from "./situations.ts";
import { GATE, NAMED } from "./table.ts";
import { answer } from "./view.ts";
import { decision, type Setup, type Situation } from "./vocabulary.ts";

/** A theme: a region of situations where the inputs split for one reason. The first that fits a situation has it. */
export const THEMES: readonly { id: string; title: string; fits: (s: Situation, row: string) => boolean }[] = [
  {
    id: "own-paths",
    title: "The gate's own paths, on a host or with a method that they are not for",
    fits: (s) =>
      s.phase == "request" &&
      (NAMED.OWN as readonly string[]).includes(s.route) &&
      (s.route == "edge" || s.method != "GET" || s.host != "shell"),
  },
  {
    id: "callback-error",
    title: "The provider says no",
    fits: (s, row) => row.startsWith("callback.") && s.phase == "request" && s.query == "error",
  },
  {
    id: "framed",
    title: "A frame with no proof",
    fits: (s) => s.phase == "request" && s.framed && !s.person && s.access != "good",
  },
  {
    id: "elsewhere",
    title: "A person's request from another origin",
    fits: (s, row) => row.endsWith(".elsewhere") || (s.phase == "after" && s.from != "self" && s.from != "none"),
  },
  { id: "approval-agent", title: "An agent's token on the approval pages", fits: (_s, row) => row == "approval.agent" },
  {
    id: "open-access",
    title: "An open deployment behind Access",
    fits: (s) => s.open && s.idp == "access",
  },
  {
    id: "access-agents",
    title: "Agents behind Access: Erga's tokens and OAuth server",
    fits: (s) =>
      s.idp == "access" &&
      ((s.phase == "request" &&
        s.host == "shell" &&
        (s.bearer != "none" || ["metadata", "register", "token", "device-page", "public", "authorize"].includes(s.route))) ||
        s.phase == "after"),
  },
  { id: "other-host", title: "A host name that is not Erga's", fits: (s) => s.phase == "request" && s.host == "other" },
  { id: "custom", title: "A custom domain", fits: (s) => s.phase == "request" && s.host == "custom" },
  { id: "health", title: "The health check", fits: (s) => s.phase == "request" && s.route == "health" },
  {
    id: "methods",
    title: "Methods that an address does not take",
    fits: (s) => s.phase == "request" && s.method != "GET" && s.method != "POST",
  },
  { id: "sign-out", title: "Signing out", fits: (_s, row) => row == "after.out" || row == "after.out.access" },
  { id: "sign-in", title: "The sign-in's own steps", fits: (_s, row) => /^(sign-in|callback|signed)\./.test(row) },
  {
    id: "oauth",
    title: "The agents' OAuth addresses",
    fits: (_s, row) => /^(metadata|token|register|authorize|after)\./.test(row) || row == "metadata",
  },
  { id: "rest", title: "Everything else", fits: () => true },
];

type Side = "agrees" | "partly" | "differs" | "silent";
interface Tally {
  answered: number;
  agree: number;
}
export interface Agreement {
  situations: number;
  /** By row: the situations it answers, how often main gives its decision, and each input's tally and side. */
  rows: Record<string, { count: number; main: number; inputs: Record<string, Tally>; sides: Record<string, Side>; agree: number }>;
  /** By theme: the situations where the inputs split, and how each input and main stand to the model's table there. */
  themes: Record<
    string,
    {
      title: string;
      count: number;
      main: number;
      inputs: Record<string, Tally>;
      /** The rows that answer there, with the count, and what the inputs that differ say instead. */
      rows: Record<string, number>;
      instead: Record<string, Record<string, number>>;
    }
  >;
}

const sideOf = (t: Tally): Side =>
  !t.answered ? "silent" : t.agree >= 0.9 * t.answered ? "agrees" : t.agree < 0.1 * t.answered ? "differs" : "partly";
const blank = () => Object.fromEntries(NAMES.map((n) => [n, { answered: 0, agree: 0 }])) as Record<string, Tally>;

/** One deployment's part: its counts, with no side yet. With `withMain = false`, skips calling the real gate (conformance checks it). */
export async function part(m: Setup, withMain = true): Promise<Agreement> {
  const out: Agreement = { situations: 0, rows: {}, themes: {} };
  {
    let n = 0;
    for (const s of situations(m)) {
      const real = withMain ? await ask(s, n++) : null;
      out.situations++;
      const mine = answer(s);
      const d = decision(mine.gives);
      const row = (out.rows[mine.row] ??= { count: 0, main: 0, inputs: blank(), sides: {}, agree: 0 });
      row.count++;
      if (real && decision(real) == d) row.main++;
      const said: [string, string][] = [];
      for (const name of NAMES) {
        const a = INPUTS[name](s);
        if ("none" in a) continue;
        const theirs = decision(a.gives);
        said.push([name, theirs]);
        row.inputs[name].answered++;
        if (theirs == d) row.inputs[name].agree++;
      }
      if (!withMain || new Set(said.map(([, x]) => x)).size < 2) continue;
      const theme = THEMES.find((t) => t.fits(s, mine.row));
      if (!theme) continue;
      const t = (out.themes[theme.id] ??= { title: theme.title, count: 0, main: 0, inputs: blank(), rows: {}, instead: {} });
      t.count++;
      if (real && decision(real) == d) t.main++;
      t.rows[mine.row] = (t.rows[mine.row] ?? 0) + 1;
      for (const [name, theirs] of said) {
        t.inputs[name].answered++;
        if (theirs == d) t.inputs[name].agree++;
        else {
          const key = `${mine.row}: ${d} / ${theirs}`;
          (t.instead[key] ??= {})[name] ??= 0;
          t.instead[key][name]++;
        }
      }
    }
  }
  return out;
}

/** Adds the counts of `b` to those of `a`: both are trees of numbers (and a theme's title). */
function add(a: Record<string, unknown>, b: Record<string, unknown>) {
  for (const [k, v] of Object.entries(b))
    if (typeof v == "number") a[k] = ((a[k] as number | undefined) ?? 0) + v;
    else if (v && typeof v == "object") add((a[k] ??= {}) as Record<string, unknown>, v as Record<string, unknown>);
    else a[k] = v;
}

/**
 * Every deployment's agreement. With `main: true` (default, for page.ts and CLI), each deployment runs in a worker
 * thread and also measures `main` against the table. With `main: false` (for agreement.test.ts), skips the redundant
 * gate calls (model.test.ts's conformance checks them) and runs in-process without spawning 8 threads beside the suite.
 */
export async function agreement(o: { main?: boolean } = {}): Promise<Agreement> {
  const parts: Agreement[] =
    o.main === false
      ? await (async () => {
          const res: Agreement[] = [];
          for (const m of MODES) res.push(await part(m, false));
          return res;
        })()
      : await Promise.all(
          MODES.map(
            (_, i) =>
              new Promise<Agreement>((done, fail) => {
                const w = new Worker(new URL("./agreement-part.ts", import.meta.url), { workerData: i });
                w.once("message", done);
                w.once("error", fail);
              })
          )
        );
  const out: Agreement = { situations: 0, rows: {}, themes: {} };
  for (const p of parts) add(out as unknown as Record<string, unknown>, p as unknown as Record<string, unknown>);
  for (const r of Object.values(out.rows)) {
    for (const name of NAMES) r.sides[name] = sideOf(r.inputs[name]);
    r.agree = NAMES.filter((n) => r.sides[n] == "agrees").length;
  }
  return out;
}

/** A row's agreement in a few words: "7 of 9", and who differs. */
export function agreementOf(r: Agreement["rows"][string]): string {
  const by = (side: Side) => NAMES.filter((n) => r.sides[n] == side);
  const part = (label: string, names: string[]) => (names.length ? `; ${label}: ${names.join(", ")}` : "");
  return `${r.agree} of 9${part("partly", by("partly"))}${part("differ", by("differs"))}${part("silent", by("silent"))}`;
}

if (import.meta.main) {
  const a = await agreement();
  if (process.argv.includes("--json")) await Bun.write(".build/agreement.json", JSON.stringify(a, null, 1));
  console.log(`${a.situations} situations\n\n== rows`);
  for (const row of GATE.map((r) => r.id).concat(Object.keys(a.rows).filter((id) => !GATE.some((r) => r.id == id)))) {
    const r = a.rows[row];
    if (r)
      console.log(
        `${row.padEnd(22)} ${String(r.count).padStart(7)}  main ${String(Math.round((100 * r.main) / r.count)).padStart(3)}%  ${agreementOf(r)}`
      );
  }
  console.log("\n== themes");
  for (const [id, t] of Object.entries(a.themes).sort((x, y) => y[1].count - x[1].count)) {
    console.log(`\n${id}: ${t.title}: ${t.count} situations; main gives the table's decision in ${t.main}`);
    console.log(
      "   " +
        NAMES.map((n) => `${n} ${t.inputs[n].answered ? `${Math.round((100 * t.inputs[n].agree) / t.inputs[n].answered)}%` : "-"}`).join(
          "  "
        )
    );
    const top = Object.entries(t.instead)
      .map(([k, v]) => [k, v, Object.values(v).reduce((x, y) => x + y, 0)] as const)
      .sort((x, y) => y[2] - x[2])
      .slice(0, Number(process.env.TOP ?? 8));
    for (const [k, v] of top)
      console.log(
        `     ${k}   ${Object.entries(v)
          .map(([n, c]) => `${n} ${c}`)
          .join(", ")}`
      );
  }
}
