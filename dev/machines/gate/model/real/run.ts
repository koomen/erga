// The suite's model of a browser, held to a real Chromium.
//
//   bun dev/machines/gate/model/real/run.ts                  every probe and case, third-party cookies allowed, then blocked
//   bun dev/machines/gate/model/real/run.ts --only framed    the probes and cases with the text in their name
//   bun dev/machines/gate/model/real/run.ts --oidc           only the four deployments with the gate's own sign-in, in the Worker
//   bun dev/machines/gate/model/real/run.ts --mode blocked   one of the two cookie settings
//   bun dev/machines/gate/model/real/run.ts --all-slow       the case that waits 130 seconds, in every place it applies
//
// It starts one HTTPS server on this machine (serve.ts) and one headless Chromium at a time (chromium.ts), with a new
// profile, and stops both. It writes .build/gate-real/results.json and results.md, which REPORT.md is written from.
//
// Three parts:
//   probes   each rule of the model's browser (lab.ts), in the model and in Chromium
//   cases    the suite's journeys, properties and attackers' moves that rest on the browser (cases.ts), on the gate's
//            real code in each deployment (world.ts), in the model and in Chromium: the verdict, and every request
//   suite    each case's verdict in the model against the suite's own check: the copy in cases.ts is the suite's
//
// Behind Access, Access is world.ts's model of it, in front of the real gate. On CloudFront, the functions and the
// Lambda are cloudfront.ts's joining of the real builds. An agent's app's own requests (register, token, the API) are
// no browser's: they go to the deployment in this process, as in the suite.

import { type Check, DEPLOYED, worldOf } from "../checks.ts";
import { CHECKS } from "../suite.ts";
import type { Setup } from "../vocabulary.ts";
import { clockBack, type WorldOptions } from "../world.ts";
import { CASES, type Case, FarWorld, type X } from "./cases.ts";
import { type Real, realDriver } from "./chromium.ts";
import { type Driver, differ, headOf, lineOf, modelDriver, type Seen, sent, tap } from "./driver.ts";
import { type Probed, probeAll, RULES } from "./lab.ts";
import { Front, SCRATCH } from "./serve.ts";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const value = (name: string) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : undefined);
const only = value("only");
const modes = value("mode") ? [value("mode") == "blocked"] : [false, true];
const deployed = DEPLOYED.filter(([m]) => !flag("oidc") || m.idp == "oidc");

interface Ran {
  name: string;
  said: string;
  trail: Seen[];
  ms: number;
  slowed: number;
  notes: string[];
}
interface Result {
  id: string;
  deployment: string;
  blocked: boolean;
  model: string;
  /** Chromium's verdict; undefined: not run there, and why. */
  real?: string;
  skipped?: string;
  /** The first request that differs: by its cookies and its answer, and by what the browser says of its source. */
  differs: string;
  heads: string;
  requests: number;
  ms: number;
  /** What Chromium said of its own accord (an error page's reason). */
  notes: string[];
}

async function runCase(front: Front, c: Case, m: Setup, o: WorldOptions, d: Driver): Promise<Ran> {
  const trail: Seen[] = [];
  const make = async () => {
    if (!c.far) return tap(await worldOf(m, o), trail);
    clockBack();
    return tap(new FarWorld(m, o), trail);
  };
  const w = await make();
  let slowed = 0;
  const x: X = {
    d,
    w,
    world: make,
    open: (v = w) => d.open(v),
    slow(seconds) {
      slowed = seconds;
      if (d.kind == "model") w.slow = seconds;
      else front.slow = seconds;
    },
  };
  const t = performance.now();
  let said: string;
  try {
    said = await c.run(x);
  } catch (e) {
    said = `FAILED TO RUN: ${String(e).split("\n")[0]}`;
  }
  front.slow = 0;
  const notes = [...new Set(d.notes)];
  await d.closeAll();
  return { name: w.name, said, trail, ms: Math.round(performance.now() - t), slowed, notes };
}

const front = await Front.start();
const probes: Probed[] = [];
const results: Result[] = [];
const trails: Record<string, { model: string[]; real: string[] }> = {};
let version = "";
const t0 = performance.now();
try {
  for (const blocked of modes) {
    const real: Real = await realDriver(front, blocked);
    const model = modelDriver(blocked);
    version = real.version;
    const word = blocked ? "blocked" : "allowed";
    console.log(`\nChromium ${version}, third-party cookies ${word}`);
    try {
      const got = await probeAll(model, real, only);
      probes.push(...got);
      console.log(`probes: ${got.length}, ${got.filter((p) => !p.agree).length} differ`);
      for (const c of CASES) {
        if (only && !c.id.includes(only)) continue;
        if (c.blockedOnly && !blocked) continue;
        for (const [m, mount] of deployed) {
          if (c.on && !c.on(m)) continue;
          const o = { ...mount, ...c.o };
          const mod = await runCase(front, c, m, o, model);
          const skipped =
            c.modelOnly ??
            (mod.slowed && blocked && !flag("all-slow")
              ? `it waits ${mod.slowed} seconds for real: run one time, in the Worker, with third-party cookies allowed (--all-slow runs it here)`
              : undefined);
          const rl = skipped ? undefined : await runCase(front, c, m, o, real);
          const r: Result = {
            id: c.id,
            deployment: mod.name,
            blocked,
            model: mod.said,
            real: rl?.said,
            skipped,
            differs: rl ? differ(mod.trail, rl.trail) : "",
            heads: rl ? differ(mod.trail, rl.trail, headOf) : "",
            requests: rl ? sent(rl.trail).length : 0,
            ms: rl?.ms ?? 0,
            notes: rl?.notes ?? [],
          };
          results.push(r);
          trails[`${c.id} | ${mod.name} | ${word}`] = { model: sent(mod.trail).map(lineOf), real: rl ? sent(rl.trail).map(lineOf) : [] };
          const mark = !rl
            ? "model only"
            : !r.model == !r.real
              ? r.model == r.real && !r.differs
                ? "agree"
                : "agree (details differ)"
              : "DIFFER";
          console.log(`${mark.padEnd(22)} ${c.id.padEnd(30)} ${mod.name.padEnd(30)} ${rl ? `${rl.ms} ms` : ""}`);
        }
      }
    } finally {
      await real.stop();
    }
  }
} finally {
  front.stop();
}

// ---------------------------------------------------------------- the copy against the suite

/** The suite's verdict on a deployment: one of its failed cases is this deployment's. */
const suiteFails = (failures: string[], name: string) =>
  failures.some(
    (f) => f == name || f.startsWith(`${name}:`) || f.startsWith(`${name},`) || f.endsWith(`(${name.replace(/ on CloudFront.*/, "")})`)
  );
const copies: string[] = [];
let copied = 0;
if (!flag("no-suite")) {
  const byId = new Map<string, Check>(CHECKS.map((c) => [`${c.kind}:${c.id}`, c]));
  for (const c of CASES) {
    const check = byId.get(c.id);
    const mine = results.filter((r) => r.id == c.id && r.blocked == !!c.blockedOnly);
    if (!check || !mine.length) continue;
    const { failures } = await check.run();
    for (const r of mine) {
      copied++;
      if (suiteFails(failures, r.deployment) != !!r.model)
        copies.push(
          `${c.id} in ${r.deployment}: the suite ${suiteFails(failures, r.deployment) ? "fails" : "holds"}, the copy says "${r.model}"`
        );
    }
  }
}

// ---------------------------------------------------------------- what was seen

const ran = results.filter((r) => r.real !== undefined);
const verdictDiffers = ran.filter((r) => !r.model != !r.real);
const textDiffers = ran.filter((r) => !r.model == !r.real && r.model != r.real);
const stepDiffers = ran.filter((r) => r.differs);
/** The probe that shows which cookie setting the browser really has: another site's cookie, in a frame. */
const setting = (blocked: boolean) =>
  probes.find((p) => p.blocked == blocked && p.rule == "third-party" && p.probe.startsWith("N of x.example.net, set in a tab"))?.real ??
  "not run";
const summary = {
  chromium: version,
  thirdPartyCookieInAFrame: { whenAllowed: setting(false), whenBlocked: setting(true) },
  seconds: Math.round((performance.now() - t0) / 1000),
  probes: probes.length,
  probesAgree: probes.filter((p) => p.agree).length,
  probesDiffer: probes.filter((p) => !p.agree).length,
  rules: RULES.length,
  cases: results.length,
  casesInChromium: ran.length,
  requestsInChromium: ran.reduce((n, r) => n + r.requests, 0),
  verdictsAgree: ran.length - verdictDiffers.length,
  verdictsDiffer: verdictDiffers.length,
  sameVerdictOtherText: textDiffers.length,
  caseRunsWithARequestThatDiffers: stepDiffers.length,
  modelOnly: results.length - ran.length,
  copyAgainstSuite: `${copied} verdicts, ${copies.length} differ`,
  asides: [...new Set(front.asides.map((a) => `${a.method} ${new URL(a.url).pathname} (${a.dest || "no dest"})`))],
};

const md: string[] = [`# Results of ${new Date().toISOString()}`, "", "```json", JSON.stringify(summary, null, 1), "```", "", "## Rules"];
for (const rule of RULES) {
  const mine = probes.filter((p) => p.rule == rule.id);
  if (!mine.length) continue;
  md.push(
    "",
    `### ${rule.id}: ${mine.every((p) => p.agree) ? "agrees" : "DISAGREES"}`,
    rule.rule,
    `(${rule.where}; the gate: ${rule.gate})`,
    ""
  );
  for (const name of [...new Set(mine.map((p) => p.probe))]) {
    const [allowed, block] = [false, true].map((b) => mine.find((p) => p.probe == name && p.blocked == b));
    const line = (p?: Probed) =>
      !p
        ? "not run"
        : p.agree
          ? `both: ${p.model}${p.note ? ` (Chromium: ${p.note})` : ""}`
          : `MODEL ${p.model} / CHROMIUM ${p.real}${p.note ? ` (${p.note})` : ""}`;
    if (allowed && block && line(allowed) == line(block)) md.push(`- ${name}\n  - allowed and blocked: ${line(allowed)}`);
    else md.push(`- ${name}\n  - allowed: ${line(allowed)}\n  - blocked: ${line(block)}`);
  }
}
md.push("", "## Cases");
for (const c of CASES) {
  const mine = results.filter((r) => r.id == c.id);
  if (!mine.length) continue;
  md.push("", `### ${c.id}${c.bugs.length ? ` (bugs: ${c.bugs.join(", ")})` : ""}`, c.title, "");
  for (const r of mine) {
    const word = r.blocked ? "blocked" : "allowed";
    const same = r.real === undefined ? `MODEL ONLY (${r.skipped})` : !r.model == !r.real ? "same verdict" : "VERDICTS DIFFER";
    md.push(`- ${r.deployment}, ${word}: ${same}${r.real !== undefined ? `, ${r.requests} requests` : ""}`);
    if (r.real === undefined || r.model == r.real) md.push(`  - ${r.model ? r.model.replace(/\n/g, "\n    ") : "(nothing wrong)"}`);
    else
      md.push(
        `  - model: ${r.model.replace(/\n/g, "\n    ") || "(nothing wrong)"}`,
        `  - Chromium: ${r.real.replace(/\n/g, "\n    ") || "(nothing wrong)"}`
      );
    if (r.differs) md.push(`  - first request that differs: ${r.differs}`);
    for (const n of r.notes) md.push(`  - Chromium: ${n}`);
  }
}
md.push("", "## Sec-Fetch-Site and Origin: the first request of each case run where the two browsers say another source", "");
const heads = new Map<string, number>();
for (const r of ran)
  if (r.heads) heads.set(r.heads.replace(/^request \d+: /, ""), (heads.get(r.heads.replace(/^request \d+: /, "")) ?? 0) + 1);
for (const [text, n] of [...heads].sort((a, b) => b[1] - a[1]).slice(0, 40)) md.push(`- ${n} runs: ${text}`);
md.push("", "## Asides: the requests that Chromium sent of its own accord (the server answered them 404; no deployment heard them)", "");
const asides = new Map<string, number>();
for (const a of front.asides) {
  const key = `${a.method} ${new URL(a.url).pathname} (${a.dest || "no dest"}) with ${a.cookies.filter(Boolean).sort().join(", ") || "no cookie"}`;
  asides.set(key, (asides.get(key) ?? 0) + 1);
}
for (const [text, n] of [...asides].sort((a, b) => b[1] - a[1])) md.push(`- ${n}: ${text}`);
md.push(
  "",
  "## The copy against the suite",
  "",
  ...(copies.length ? copies.map((c) => `- ${c}`) : [`- every one of ${copied} verdicts is the suite's`])
);

await Bun.write(`${SCRATCH}/results.json`, JSON.stringify({ summary, probes, results, trails, copies, asides: front.asides }, null, 1));
await Bun.write(`${SCRATCH}/results.md`, `${md.join("\n")}\n`);
console.log(`\n${JSON.stringify(summary, null, 1)}`);
for (const r of verdictDiffers)
  console.log(
    `VERDICTS DIFFER ${r.id} in ${r.deployment}, ${r.blocked ? "blocked" : "allowed"}:\n  model: ${r.model || "(nothing wrong)"}\n  Chromium: ${r.real || "(nothing wrong)"}`
  );
for (const c of copies) console.log(`COPY DIFFERS ${c}`);
console.log(`\n.build/gate-real/results.md has the whole of it`);
process.exit(0);
