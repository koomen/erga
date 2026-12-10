// The verify suite's fast way (`bun erga verify <setting> --keep`, `bun erga verify update <setting>`): what an update
// deploys again (deploy/verify/update.ts), the record of the kept settings (deploy/verify/cli.ts), and what each command does
// from its words (deploy/verify/suite.ts, commandOf). Nothing deploys, and no account is asked.

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Release } from "../../../deploy/deployer/release-format";
import { readKept, writeKept } from "../../../deploy/verify/cli";
import { issuerPart } from "../../../deploy/verify/cloudflare";
import type { Id, Prereq } from "../../../deploy/verify/prereqs";
import { cookiesFor, routes, ssoSetting } from "../../../deploy/verify/run";
import {
  commandOf,
  headline,
  hostsOf,
  type Kept,
  type Left,
  leftOf,
  type Mode,
  type RunRecord,
  resultOf,
  stepAfter,
  units,
} from "../../../deploy/verify/suite";
import { bundleHash, hashOf, type Part, redeploy, releaseHash } from "../../../deploy/verify/update";

test("a deploy deploys again only the parts whose hash changed, and records each at once", async () => {
  const code: Record<string, string> = { idp: "a", erga: "b", gate: "c" };
  const ran: string[] = [];
  const saved: Record<string, string>[] = [];
  const parts = (fails = ""): Part[] =>
    Object.keys(code).map((name) => ({
      name,
      hash: () => hashOf(code[name]),
      deploy: () => {
        if (name == fails) throw new Error(`${name} did not deploy`);
        ran.push(name);
      },
    }));
  const go = (had: Record<string, string>, fails = "") =>
    redeploy(
      parts(fails),
      had,
      (now) => saved.push(now),
      () => {}
    );
  // A first deploy has no hash on record: each part goes, in order, and its hash is recorded after it.
  expect(await go({})).toEqual(["idp", "erga", "gate"]);
  expect(saved.map((s) => Object.keys(s))).toEqual([["idp"], ["idp", "erga"], ["idp", "erga", "gate"]]);
  const first = saved.at(-1)!;
  expect(first).toEqual({ idp: hashOf("a"), erga: hashOf("b"), gate: hashOf("c") });
  // The same code again: nothing is deployed, and nothing is recorded.
  ran.length = saved.length = 0;
  expect(await go(first)).toEqual([]);
  expect([ran, saved]).toEqual([[], []]);
  // Only Erga's code changed: only Erga goes.
  code.erga = "b2";
  expect(await go(first)).toEqual(["erga"]);
  expect(ran).toEqual(["erga"]);
  expect(saved.at(-1)).toEqual({ ...first, erga: hashOf("b2") });
  // A part that fails stops the deploy: its hash is not recorded (the next update deploys it again), and the parts
  // after it do not run. What went before it stays recorded.
  code.idp = "a2";
  code.gate = "c2";
  ran.length = saved.length = 0;
  await expect(go(first, "erga")).rejects.toThrow("erga did not deploy");
  expect(ran).toEqual(["idp"]);
  expect(saved).toEqual([{ ...first, idp: hashOf("a2") }]);
  // A part's hash is asked just before its turn: it sees what the parts before it did (the issuer's address).
  let address = "";
  const order: Part[] = [
    { name: "idp", hash: () => "1", deploy: () => (address = "https://idp.example") },
    { name: "gate", hash: () => hashOf(address), deploy: () => {} },
  ];
  const kept: Record<string, string>[] = [];
  await redeploy(
    order,
    {},
    (now) => kept.push(now),
    () => {}
  );
  expect(kept.at(-1)!.gate).toBe(hashOf("https://idp.example"));
});

test("a part's hash is of its build's output: the same code gives the same hash", async () => {
  const idp = await bundleHash("deploy/verify/idp.ts");
  expect(idp).toMatch(/^[0-9a-f]{64}$/);
  expect(await bundleHash("deploy/verify/idp.ts")).toBe(idp);
  expect(await bundleHash("deploy/verify/update.ts")).not.toBe(idp);
  // The issuer's part: its code, where it sends a person back to, and the run's client secret and password.
  const run = { idp: { url: "", secret: "s", password: "p" } };
  const s = { n: 2 } as Parameters<typeof issuerPart>[0];
  const hash = await issuerPart(s, run, "https://s2.example/_edge/callback").hash();
  expect(await issuerPart(s, run, "https://s2.example/_edge/callback").hash()).toBe(hash);
  expect(await issuerPart(s, run, "https://team.example/callback").hash()).not.toBe(hash);
  expect(await issuerPart(s, { idp: { ...run.idp, password: "q" } }, "https://s2.example/_edge/callback").hash()).not.toBe(hash);

  // ssoSetting for each mode: OAuth has none, OIDC names the issuer, Access names team + aud.
  expect(ssoSetting({ who: "oauth", idp: { url: "", secret: "", password: "" } })).toBeNull();
  expect(JSON.parse(ssoSetting({ who: "sso", idp: { url: "https://idp.example", secret: "s", password: "p" } })!)).toMatchObject({
    oidc: { issuer: "https://idp.example", authorize: "https://idp.example/authorize", token: "https://idp.example/token" },
  });
  expect(
    JSON.parse(
      ssoSetting({
        who: "access",
        access: { team: "t", aud: "a".repeat(64) },
        idp: { url: "https://idp.example", secret: "s", password: "p" },
      })!
    )
  ).toEqual({ access: { team: "t", aud: "a".repeat(64) } });

  // Cookie jar matching (=host and .domain) and route discovery.
  const jar = new Map([
    ["=s4.verify.example", new Map([["__Host-vouch", "m1"]])],
    [".verify.example", new Map([["CF_Authorization", "jwt1"]])],
    ["=other.example", new Map([["x", "y"]])],
  ]);
  expect(cookiesFor(jar, "s4.verify.example")).toBe("__Host-vouch=m1; CF_Authorization=jwt1");
  expect(cookiesFor(jar, "other.example")).toBe("x=y");
  const allRoutes = routes();
  expect(allRoutes.length).toBeGreaterThan(80);
  expect(allRoutes.some((r) => r.method == "POST" && r.path == "/mcp")).toBe(true);
  expect(allRoutes.some((r) => r.method == "GET" && r.path == "/api/health")).toBe(true);

  const bytes = (text: string) => new TextEncoder().encode(text);
  const release = (more: Partial<Release> = {}): Release => ({
    version: "one",
    built: "2026-11-05T11:00:00.000Z",
    worker: {} as Release["worker"],
    mainModule: "index.js",
    modules: { "index.js": bytes("export default {}"), "b.js": bytes("b") },
    assets: { "/page.js": bytes("page") },
    migrations: { "0001.sql": "CREATE TABLE a (b)" },
    ...more,
  });
  const h = releaseHash(release());
  // Not the release's name or its time, and not the order of its files.
  expect(releaseHash(release({ version: "two", built: "2026-11-06T11:00:00.000Z" }))).toBe(h);
  expect(releaseHash(release({ modules: { "b.js": bytes("b"), "index.js": bytes("export default {}") } }))).toBe(h);
  // Each file's bytes count: the Worker's, a static file's, a migration's.
  expect(releaseHash(release({ modules: { "index.js": bytes("export default {a: 1}"), "b.js": bytes("b") } }))).not.toBe(h);
  expect(releaseHash(release({ assets: { "/page.js": bytes("page 2") } }))).not.toBe(h);
  expect(releaseHash(release({ migrations: { "0001.sql": "CREATE TABLE a (b)", "0002.sql": "CREATE TABLE c (d)" } }))).not.toBe(h);
});

test("a run removes always; with --keep only a deploy that failed is removed; an update removes nothing", () => {
  const walk = (mode: Mode, codes: Record<string, number>, stopAfter = "") => {
    const done: { step: RunRecord["steps"][number]["step"]; code: number }[] = [];
    for (let s = stepAfter(mode, [], false); s; s = stepAfter(mode, done, !!stopAfter && done.some((d) => d.step == stopAfter)))
      done.push({ step: s, code: codes[s] ?? 0 });
    return done.map((d) => d.step).join(" ");
  };
  expect(walk("run", {})).toBe("deploy check remove");
  expect(walk("run", { deploy: 1 })).toBe("deploy remove");
  expect(walk("run", { check: 1 })).toBe("deploy check remove");
  expect(walk("run", {}, "deploy")).toBe("deploy remove");
  expect(walk("keep", {})).toBe("deploy check");
  // Its checks failed: the deploy stays, for an update with the repaired code.
  expect(walk("keep", { check: 1 })).toBe("deploy check");
  expect(walk("keep", { deploy: 1 })).toBe("deploy remove");
  expect(walk("keep", {}, "deploy")).toBe("deploy");
  expect(walk("update", {})).toBe("update check");
  expect(walk("update", { update: 1 })).toBe("update");
  expect(walk("update", { check: 1 })).toBe("update check");
  expect(walk("update", {}, "update")).toBe("update");
});

const record = (steps: [RunRecord["steps"][number]["step"], number][], more: Partial<RunRecord> = {}): RunRecord => ({
  id: "2026-11-05T11-00-00-000Z-5",
  unit: "5",
  command: "bun erga verify update 5",
  from: "terminal",
  pid: 7,
  pidStart: "then",
  commit: "c".repeat(40),
  browsers: ["chromium"],
  started: "2026-11-05T11:00:00.000Z",
  ended: "2026-11-05T11:04:00.000Z",
  steps: steps.map(([step, code]) => ({ step, started: "2026-11-05T11:00:00.000Z", seconds: 100, code })),
  rows: [{ check: "Health", browser: "", ok: true, note: "200" }],
  left: [],
  ...more,
});

test("a run that keeps its deploy passes with its two steps: deploy or update, and check", () => {
  const alive = () => true;
  expect(
    resultOf(
      record([
        ["deploy", 0],
        ["check", 0],
      ]),
      alive
    )
  ).toBe("passed");
  expect(
    resultOf(
      record([
        ["update", 0],
        ["check", 0],
      ]),
      alive
    )
  ).toBe("passed");
  expect(
    resultOf(
      record([
        ["update", 0],
        ["check", 1],
      ]),
      alive
    )
  ).toBe("failed");
  expect(resultOf(record([["update", 1]]), alive)).toBe("failed");
  expect(
    resultOf(
      record(
        [
          ["update", 0],
          ["check", 0],
        ],
        { rows: [{ check: "Health", browser: "", ok: false, note: "500" }] }
      ),
      alive
    )
  ).toBe("failed");
  // With --keep, a deploy that failed was removed: no check ran.
  expect(
    resultOf(
      record([
        ["deploy", 1],
        ["remove", 0],
      ]),
      alive
    )
  ).toBe("failed");
  // A run with its remove still needs its three steps.
  expect(
    resultOf(
      record([
        ["deploy", 0],
        ["check", 0],
        ["remove", 0],
      ]),
      alive
    )
  ).toBe("passed");
});

const KEPT: Kept = { since: "2026-11-05T10:00:00.000Z", hosts: ["s3.verify-shell.example", "*.p.s3.verify-shell.example"] };
const keptWorkers: Left[] = [
  { kind: "Worker", name: "erga-verify-3", unit: "3" },
  { kind: "Worker", name: "erga-verify-idp-3", unit: "3" },
];
const worker: Left = { kind: "Worker", name: "erga-verify-gate-2", unit: "2" };

test("what a kept setting has in the accounts is kept, not left", () => {
  const left = [...keptWorkers, worker, { kind: "Worker", name: "erga-verify-safari-1", unit: null }];
  expect(leftOf(left, {})).toEqual(left);
  expect(leftOf(left, { "3": KEPT }).map((l) => l.name)).toEqual(["erga-verify-gate-2", "erga-verify-safari-1"]);
  expect(leftOf(left, { "3": KEPT, "2": KEPT }).map((l) => l.name)).toEqual(["erga-verify-safari-1"]);
  // A kept setting's hosts, from this machine's zones.
  const cf = { shell: "verify-shell.example", content: "verify-pages.example" };
  expect(hostsOf("2", cf)).toEqual(["s2.verify-shell.example", "*.c2.verify-pages.example"]);
  expect(hostsOf("3", cf)).toEqual(KEPT.hosts);
  expect(hostsOf("deploys", cf)).toEqual(["s7.verify-shell.example", "*.c7.verify-pages.example"]);
});

test("the record of the kept settings: a file in the suite's folder", () => {
  const dir = mkdtempSync(join(tmpdir(), "erga-verify-kept-"));
  try {
    expect(readKept(dir)).toEqual({});
    writeKept(dir, "3", KEPT);
    writeKept(dir, "2", { since: "2026-11-05T11:00:00.000Z", hosts: ["s2.verify-shell.example"] });
    expect(readKept(dir)).toEqual({ "3": KEPT, "2": { since: "2026-11-05T11:00:00.000Z", hosts: ["s2.verify-shell.example"] } });
    // `remove` ends it, and leaves the others.
    writeKept(dir, "3", null);
    expect(Object.keys(readKept(dir))).toEqual(["2"]);
    writeKept(dir, "3", null);
    expect(Object.keys(readKept(dir))).toEqual(["2"]);
    // A file that is not readable keeps nothing: what is in the accounts then shows as left, with its Remove button.
    writeFileSync(join(dir, "verify/kept.json"), "{");
    expect(readKept(dir)).toEqual({});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const IDS = [...new Set(units().flatMap((u) => [...u.needs, ...u.wants]))];
const prereqs = (open: Id[] = []): Prereq[] =>
  IDS.map((id) => ({ id, title: `the ${id}`, done: !open.includes(id), detail: "", todo: `set up the ${id}` }));

test("each command of bun erga verify, from its words: run, --keep, update, remove", () => {
  const at = (words: string, o: { keep?: boolean; kept?: Record<string, Kept>; left?: Left[]; open?: Id[] } = {}) => {
    const c = commandOf(words.split(" ").filter(Boolean), !!o.keep, {
      prereqs: prereqs(o.open),
      left: o.left ?? [],
      kept: o.kept ?? {},
      browsers: ["chromium"],
    });
    if (c.at == "fail") return `fail: ${c.why}${c.next ? ` | ${c.next}` : ""}`;
    if (c.at == "check") return "check";
    return `${c.at} ${c.targets.map((u) => u.id).join(" ")}${"notes" in c && c.notes.length ? ` (${c.notes.length} out)` : ""}`;
  };
  const kept = { "3": KEPT };
  expect(at("")).toBe("check");
  expect(at("check")).toBe("check");
  // A run, by a setting's number or its name; all: each setting.
  expect(at("2 cf-sso-same")).toBe("run 2 3");
  expect(at("all")).toBe("run 1 2 3 4 deploys");
  expect(at("7")).toBe("fail: No setting 7: 1, 2, 3, 4, deploys, or all.");
  expect(at("2", { open: ["wrangler"] })).toContain(
    "fail: Setting 2 (Cloudflare, SSO, content on another site) can't run. It is blocked by: the wrangler"
  );
  expect(at("all", { open: ["wrangler"] })).toBe("run 1 deploys (3 out)");
  expect(at("all", { open: ["config"] })).toBe("fail: No setting is ready. | bun erga verify");
  // What an earlier run left of the setting stops its next run.
  expect(at("2 3", { left: [worker] })).toBe(
    "fail: An earlier run of 2 left erga-verify-gate-2 in the accounts, or a run is on now from another folder. | bun erga verify remove 2"
  );
  // --keep: the same run, with no remove.
  expect(at("2 3", { keep: true })).toBe("keep 2 3");
  expect(at("update 3", { keep: true })).toContain("fail: --keep goes with a run");
  // A kept setting takes no new run: update or remove. What it has in the accounts does not count as left.
  expect(at("3", { kept, left: keptWorkers })).toBe(
    `fail: Setting 3 (Cloudflare, SSO, content on the same site) is kept since ${KEPT.since}: update deploys its code again and checks it, remove ends it. | bun erga verify update 3`
  );
  expect(at("3", { kept, left: keptWorkers, keep: true })).toContain("is kept since");
  expect(at("2", { kept, left: keptWorkers })).toBe("run 2");
  expect(at("all", { kept, left: keptWorkers })).toBe("run 1 2 4 deploys (1 out)");
  // update: only a kept setting; all: each kept one.
  expect(at("update 3", { kept, left: keptWorkers })).toBe("update 3");
  expect(at("update cf-sso-same", { kept, left: keptWorkers })).toBe("update 3");
  expect(at("update all", { kept: { ...kept, "2": KEPT }, left: keptWorkers })).toBe("update 2 3");
  expect(at("update 2", { kept })).toBe(
    "fail: Setting 2 (Cloudflare, SSO, content on another site) is not kept. | bun erga verify 2 --keep"
  );
  expect(at("update all")).toBe("fail: No setting is kept. | bun erga verify <setting> --keep");
  expect(at("update")).toBe("fail: Name the setting: bun erga verify update <setting>|all.");
  expect(at("update 3", { kept, open: ["wrangler"] })).toContain("can't run. It is blocked by: the wrangler");
  // remove: a kept setting, or what a run left; it needs no prerequisite.
  expect(at("remove 3", { kept, open: ["wrangler"] })).toBe("remove 3");
  expect(at("remove all")).toBe("remove 1 2 3 4 deploys");
  expect(at("remove")).toBe("fail: Name the setting: bun erga verify remove <setting>|all.");
  expect(
    headline({ at: "2026-11-05T11:30:00.000Z", prereqs: prereqs(), left: [...keptWorkers, worker], unread: [] }, {}, { "3": KEPT })
  ).toContain("Kept: 3. 1 left in the accounts.");
});
