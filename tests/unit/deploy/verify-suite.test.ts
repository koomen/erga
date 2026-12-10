// The verify suite (`bun erga verify`, deploy/verify/): what it may touch (safe.ts), this machine's settings (config.ts),
// each prerequisite's check from fake facts (prereqs.ts, decide), and each setting's state and a run's result (suite.ts).
// Nothing deploys, and no account is asked.

import { expect, test } from "bun:test";
import { dedicatedEnv, localOf } from "../../../deploy/verify/config";
import { decide, type Facts, framesKeepCookies, type Id, type Zone } from "../../../deploy/verify/prereqs";
import type { Row } from "../../../deploy/verify/run";
import { cloudflareStrangers, type Held, hostProblem, mine, zoneProblem } from "../../../deploy/verify/safe";
import {
  headline,
  matrix,
  neededBy,
  type RunRecord,
  readiness,
  resultOf,
  type State,
  tally,
  unitOfName,
  units,
} from "../../../deploy/verify/suite";

test("a run deletes only resources with the suite's name", () => {
  for (const name of ["erga-verify", "erga-verify-3", "erga-verify-gate-2", "erga-verify-3-files", "erga-verify-celld-5"])
    expect(mine(name)).toBe(name);
  for (const name of ["erga", "erga-staging-verify", "my-erga-verify-3", "erga-verify_3", "erga-verify-3/../x", ""])
    expect(() => mine(name)).toThrow("not a resource of the verify suite");
});

test("a test zone is under no refused name, and holds no instance", () => {
  const o = { refuse: ["example.org"], instances: ["example.com", "staging.example.com", "app.verify.example.net"] };
  expect(zoneProblem("erga-verify.example", o)).toBeNull();
  expect(zoneProblem("aws.erga-verify.example", o)).toBeNull();
  expect(zoneProblem("verify.example.org", o)).toContain("refuse");
  expect(zoneProblem("example.org", o)).toContain("refuse");
  // Not a name that only ends like a refused one.
  expect(zoneProblem("notexample.org", o)).toBeNull();
  // A zone with an instance's host at it or under it is no test zone.
  expect(zoneProblem("example.com", o)).toContain("registered instance");
  expect(zoneProblem("verify.example.net", o)).toContain("app.verify.example.net");
  expect(zoneProblem("Verify.Example", o)).toContain("not a zone's name");
  expect(zoneProblem("verify.example/x", o)).toContain("not a zone's name");
  expect(zoneProblem("localhost", o)).toContain("not a zone's name");
  expect(hostProblem("s3.verify-shell.example", ["verify-shell.example", "verify-pages.example"])).toBeNull();
  expect(hostProblem("example.com", ["verify-shell.example"])).toContain("under no test zone");
  expect(hostProblem("xverify-shell.example", ["verify-shell.example"])).toContain("under no test zone");
});

const CF = { account: "a".repeat(32), shell: "verify-shell.example", content: "verify-pages.example", team: "verify" };
const FILE = JSON.stringify({ cloudflare: CF, refuse: ["example.org"] });

test("the settings name the suite's own account and zones: from the file only", () => {
  expect(localOf(FILE, [])).toMatchObject({ cloudflare: CF, refuse: ["example.org"], problem: null });
  expect(localOf(null, []).problem).toBe("The suite's Cloudflare account and its two test zones are not set.");
  expect(localOf("{", []).problem).toContain("not JSON");
  // The settings of the suite before it had accounts of its own name nothing that it may use.
  expect(localOf(JSON.stringify({ shell: "verify.example.com", content: "verify.example.net" }), []).problem).toContain("not set");
  const with_ = (cloudflare: object) => localOf(JSON.stringify({ cloudflare, refuse: ["example.org"] }), []).problem;
  expect(with_({ ...CF, account: "my account" })).toContain("not a Cloudflare account's ID");
  expect(with_({ ...CF, content: "pages.verify-shell.example" })).toContain("on one site");
  expect(with_({ ...CF, shell: "verify.example.org" })).toContain("refuse");
  expect(localOf(FILE, ["s1.verify-shell.example"]).problem).toContain("registered instance");
  // The account's ID goes to each step's commands. The token does not: each call takes it itself.
  expect(dedicatedEnv(localOf(FILE, []))).toEqual({ CLOUDFLARE_ACCOUNT_ID: CF.account });
  // An account is the suite's alone unless the file says that it is shared; the token is the file's unless it says "cf".
  expect(localOf(FILE, []).cloudflare).toMatchObject({ shared: false, login: "file" });
  expect(localOf(JSON.stringify({ cloudflare: { ...CF, shared: true, login: "cf" } }), [])).toMatchObject({
    cloudflare: { shared: true, login: "cf" },
    problem: null,
  });
  expect(with_({ ...CF, shared: "yes" })).toContain('"shared" is true or false');
  expect(with_({ ...CF, login: "wrangler" })).toContain('"login" is "cf"');
});

/** Accounts that hold only what the suite makes: nothing, or what a run left. */
const held = (): Held => ({
  cloudflare: {
    accounts: [CF.account],
    zones: {
      [CF.shell]: { account: CF.account, records: [], routes: [], domains: [] },
      [CF.content]: { account: CF.account, records: [], routes: [], domains: [] },
    },
    otherZones: [],
    workers: [],
    databases: [],
    buckets: [],
    team: "verify",
    apps: [],
    providers: [],
  },
});

test("a run starts only where the accounts, the zones and the team hold nothing but the suite's own", () => {
  const l = localOf(FILE, []);
  const cf = (change: (h: Held["cloudflare"]) => void) => {
    const h = held().cloudflare;
    change(h);
    return cloudflareStrangers(l, h).join(" ");
  };
  expect(cf(() => {})).toBe("");
  // What a run makes, and what a run that stopped left, is the suite's own.
  expect(
    cf((h) => {
      h.zones[CF.shell]!.records = [
        { type: "AAAA", name: `s2.${CF.shell}` },
        { type: "AAAA", name: `d1.p.s3.${CF.shell}` },
      ];
      h.zones[CF.content]!.records = [{ type: "AAAA", name: `accept.c2.${CF.content}` }];
      h.zones[CF.content]!.routes = [`d1.c4.${CF.content}/*`];
      h.workers = ["erga-verify-gate-2", "erga-verify-2", "erga-verify-idp-5"];
      h.databases = ["erga-verify-2"];
      h.buckets = ["erga-verify-2-files"];
      h.apps = ["erga-verify-4", "erga-verify-4-open"];
      h.providers = ["erga-verify-4"];
    })
  ).toBe("");
  // Anything else is not the suite's: a record, a route, a Worker, an application, another account, another team.
  expect(cf((h) => (h.zones[CF.shell]!.records = [{ type: "A", name: CF.shell }]))).toContain(
    `The zone ${CF.shell} has DNS records that the suite did not make: A ${CF.shell}`
  );
  expect(cf((h) => (h.zones[CF.shell]!.records = [{ type: "MX", name: `mail.${CF.shell}` }]))).toContain("did not make: MX");
  expect(cf((h) => (h.zones[CF.shell]!.records = [{ type: "A", name: `s8.${CF.shell}` }]))).toContain("did not make");
  expect(cf((h) => (h.zones[CF.content]!.routes = [`*.${CF.content}/*`]))).toContain("Workers routes that the suite did not make");
  expect(cf((h) => (h.workers = ["erga-verify-gate-2", "erga", "blog"]))).toContain("Workers that the suite did not make: erga, blog");
  expect(cf((h) => (h.apps = ["Intranet"]))).toContain("Access applications that the suite did not make: Intranet");
  expect(cf((h) => (h.providers = ["Okta"]))).toContain("Access identity providers that the suite did not make: Okta");
  expect(cf((h) => (h.databases = ["erga"]))).toContain("D1 databases that the suite did not make: erga");
  expect(cf((h) => (h.buckets = ["erga-files"]))).toContain("R2 buckets that the suite did not make: erga-files");
  expect(cf((h) => (h.otherZones = ["example.com"]))).toContain("zones besides the two test zones: example.com");
  expect(cf((h) => (h.accounts = [CF.account, "b".repeat(32)]))).toContain("The API token reaches 2 accounts");
  expect(cf((h) => (h.accounts = ["b".repeat(32)]))).toContain("the suite's token reaches only");
  expect(cf((h) => (h.team = "work"))).toContain("Zero Trust team is work, not verify");
  expect(cf((h) => (h.zones[CF.content] = null))).toContain(`sees no zone ${CF.content}`);
  expect(cf((h) => (h.zones[CF.content]!.account = "b".repeat(32)))).toContain("another account");
  // What was not read is not known to be the suite's own: no run.
  expect(cf((h) => (h.workers = null))).toContain("were not read");
  expect(cf((h) => (h.accounts = null))).toContain("were not read");
  expect(cf((h) => (h.apps = null))).toContain("were not read");
  for (const k of ["otherZones", "databases", "buckets", "providers"] as const) expect(cf((h) => (h[k] = null))).toContain("were not read");
});

test("a shared account: only the two test zones are the suite's, and they hold nothing else", () => {
  const l = localOf(JSON.stringify({ cloudflare: { ...CF, team: "", shared: true }, refuse: ["example.org"] }), []);
  const cf = (change: (h: Held["cloudflare"]) => void) => {
    // (The rest of a shared account is not read: null.)
    const h: Held["cloudflare"] = {
      ...held().cloudflare,
      otherZones: null,
      workers: null,
      databases: null,
      buckets: null,
      team: null,
      apps: null,
      providers: null,
    };
    change(h);
    return cloudflareStrangers(l, h).join(" ");
  };
  expect(cf(() => {})).toBe("");
  // The account's other work does not stop a run: it is not the suite's, and the suite does not touch it.
  expect(
    cf((h) => Object.assign(h, { otherZones: ["example.com"], workers: ["erga", "blog"], databases: ["erga"], buckets: ["erga-files"] }))
  ).toBe("");
  // What a run made in the two zones is the suite's: a host's record and its Custom Domain, on one of the suite's Workers.
  expect(
    cf((h) => {
      h.zones[CF.shell]!.records = [{ type: "AAAA", name: `s2.${CF.shell}` }];
      h.zones[CF.shell]!.domains = [{ hostname: `s2.${CF.shell}`, service: "erga-verify-gate-2" }];
      h.zones[CF.content]!.routes = [`*.c1.${CF.content}/*`];
    })
  ).toBe("");
  // Anything else in a test zone stops each run: a record, a route, a Custom Domain, another Worker at a run's host.
  expect(cf((h) => (h.zones[CF.shell]!.records = [{ type: "A", name: CF.shell }]))).toContain("DNS records that the suite did not make");
  expect(cf((h) => (h.zones[CF.content]!.routes = [`*.${CF.content}/*`]))).toContain("Workers routes that the suite did not make");
  expect(cf((h) => (h.zones[CF.shell]!.domains = [{ hostname: `www.${CF.shell}`, service: "erga-verify-gate-2" }]))).toContain(
    `Custom Domains that the suite did not make: www.${CF.shell} (erga-verify-gate-2)`
  );
  expect(cf((h) => (h.zones[CF.shell]!.domains = [{ hostname: `s2.${CF.shell}`, service: "erga" }]))).toContain(
    `Custom Domains that the suite did not make: s2.${CF.shell} (erga)`
  );
  // The token reaches that account only, and the zones are that account's.
  expect(cf((h) => (h.accounts = [CF.account, "b".repeat(32)]))).toContain("The API token reaches 2 accounts");
  expect(cf((h) => (h.zones[CF.content] = null))).toContain(`sees no zone ${CF.content}`);
  // A shared account's team, when the settings name it: the account's team is that one. Its other applications stay.
  const withTeam = localOf(JSON.stringify({ cloudflare: { ...CF, shared: true } }), []);
  expect(cloudflareStrangers(withTeam, { ...held().cloudflare, apps: ["Intranet"], providers: ["Okta"], workers: ["erga"] })).toEqual([]);
  expect(cloudflareStrangers(withTeam, { ...held().cloudflare, team: "work" }).join(" ")).toContain("Zero Trust team is work, not verify");
  expect(cloudflareStrangers(withTeam, { ...held().cloudflare, team: null }).join(" ")).toContain("team was not read");
});

const zone = (more: Partial<Zone> = {}): Zone => ({ id: "z", account: CF.account, active: true, ssl: true, analytics: false, ...more });
const WRANGLER = "You are logged in with an API Token";
/** A machine with all of it set up. */
const facts = (more: Partial<Facts> = {}): Facts => ({
  local: localOf(FILE, []),
  token: "",
  wrangler: WRANGLER,
  zones: { [CF.shell]: zone(), [CF.content]: zone() },
  subdomain: "team",
  access: true,
  held: held(),
  browsers: { chromium: true, firefox: true, webkit: true },
  safari: { version: "26.2", automation: "", preview: true },
  system: "26.2",
  ...more,
});
const open = (f: Facts) =>
  decide(f)
    .filter((p) => !p.done)
    .map((p) => p.id);

test("each prerequisite's check says done or not done, and what to do", () => {
  expect(open(facts())).toEqual([]);
  expect(decide(facts()).every((p) => p.done == !p.todo)).toBe(true);
  const one = (f: Partial<Facts>, id: Id) => {
    const p = decide(facts(f)).find((x) => x.id == id)!;
    expect(p.done).toBe(false);
    return `${p.detail} ${p.todo}`;
  };
  const cf = (change: (h: Held["cloudflare"]) => void): Partial<Facts> => {
    const h = held();
    change(h.cloudflare);
    return { held: h };
  };
  // The settings: accounts that the suite alone uses.
  expect(one({ local: localOf(null, []) }, "config")).toContain(".erga/verify.json");
  expect(one({ local: localOf(null, []) }, "config")).toContain("that the suite alone uses");
  // The token: a file of this user's only, with the permissions that a run needs.
  expect(one({ token: "No .erga/verify-cloudflare.token." }, "token")).toContain("for that account only");
  expect(one({ token: "No .erga/verify-cloudflare.token." }, "token")).toContain("chmod 600");
  expect(one({ wrangler: "" }, "wrangler")).toContain("Workers Scripts Edit");
  // The account is the suite's own, or no run: what is in it that the suite did not make, by name.
  expect(
    one(
      cf((h) => (h.workers = ["erga"])),
      "cloudflare"
    )
  ).toContain("Workers that the suite did not make: erga");
  expect(
    one(
      cf((h) => (h.zones[CF.shell]!.records = [{ type: "A", name: `www.${CF.shell}` }])),
      "cloudflare"
    )
  ).toContain(`A www.${CF.shell}`);
  expect(
    one(
      cf((h) => (h.accounts = [CF.account, "b".repeat(32)])),
      "cloudflare"
    )
  ).toContain("that the suite alone uses");
  expect(one({ token: "no token" }, "cloudflare")).toContain("Not read");
  expect(one({ zones: { [CF.shell]: zone(), [CF.content]: null } }, "zones")).toContain(`sees no zone ${CF.content}`);
  expect(one({ zones: { [CF.shell]: zone({ ssl: false }), [CF.content]: zone() } }, "zones")).toContain(
    `Universal SSL is off on ${CF.shell}`
  );
  expect(one({ subdomain: null }, "workers-dev")).toContain("workers.dev");
  expect(one({ zones: { [CF.shell]: zone({ analytics: true }), [CF.content]: zone() } }, "analytics")).toContain(
    `Automatic setup is on for ${CF.shell}`
  );
  // Not read is not done: the check never passes on no answer.
  expect(one({ zones: { [CF.shell]: zone({ analytics: null }), [CF.content]: zone() } }, "analytics")).toContain("Not read");
  // Access: the team of the dedicated account, and a token that edits it.
  expect(one({ access: false }, "access")).toContain("Access: Apps and Policies Edit");
  expect(one({ access: null }, "access")).toContain("Not asked");
  expect(
    one(
      cf((h) => (h.team = "")),
      "access"
    )
  ).toContain("not set up");
  expect(one({ local: localOf(JSON.stringify({ cloudflare: { ...CF, team: "" } }), []) }, "access")).toContain("No team is named");
  expect(one({ browsers: { chromium: true, firefox: false, webkit: false } }, "browsers")).toContain(
    "bunx playwright-core install firefox webkit"
  );
  // Safari keeps a frame's cookie from 26.2 on, on a system from 26.2 on: both count.
  expect(one({ safari: { version: "18.6", automation: "", preview: false }, system: "15.6" }, "safari-version")).toContain(
    "macOS 26.2 or later"
  );
  expect(one({ system: "15.7" }, "safari-version")).toContain("Safari 26.2 alone, on an older macOS, is not enough");
  expect(open(facts({ safari: { version: "27.0", automation: "", preview: true }, system: "27.1" }))).not.toContain("safari-version");
  expect([framesKeepCookies("26.2", "26.2"), framesKeepCookies("26.4", "15.7"), framesKeepCookies("18.6", "26.2")]).toEqual([
    true,
    false,
    false,
  ]);
  expect(
    one({ safari: { version: "26.2", automation: "You must enable 'Allow remote automation'", preview: true } }, "safari-automation")
  ).toContain("sudo safaridriver --enable");
});

test("a shared account: the prerequisites say what the suite touches there, and what stays blocked", () => {
  const local = localOf(JSON.stringify({ cloudflare: { ...CF, team: "", shared: true, login: "cf" }, refuse: ["example.org"] }), []);
  // (The rest of a shared account is not read.)
  const h = held();
  Object.assign(h.cloudflare, { otherZones: null, workers: null, databases: null, buckets: null, team: null, apps: null, providers: null });
  const f = facts({ local, held: h, access: null });
  const row = (id: Id, of = f) => decide(of).find((p) => p.id == id)!;
  // Each setting on Cloudflare but the one with Access is ready: the account's other work blocks none.
  expect(open(f)).toEqual(["access"]);
  expect(row("config").detail).toContain("shared: it holds other work, which the suite never touches");
  expect(row("cloudflare").title).toBe("The two test zones hold only what the suite makes (a shared account)");
  expect(row("cloudflare").detail).toContain("only what is named erga-verify-..., under those two zones");
  // The token is the cf CLI's login: the row says that it reaches more than a run needs, and how to sign in.
  expect(row("token").detail).toContain("the suite's rule is asked before each call");
  expect(row("token", facts({ local, held: h, token: "The cf CLI is not signed in on this machine." })).todo).toBe("bunx cf auth login");
  // Access: a shared account's team holds other work. The setting stays blocked, and the row says what it needs.
  expect(row("access").detail).toContain("The account is shared: its Zero Trust team holds other work");
  expect(row("access").todo).toContain("Setting 4 needs a dedicated account, with a Zero Trust team of its own");
  const all = units();
  const state = (id: string) => readiness(all.find((u) => u.id == id)!, decide(f)).at;
  expect(["1", "2", "3", "4", "deploys"].map(state)).toEqual(["ready", "ready", "ready", "blocked", "ready"]);
  // Something else in a test zone blocks each setting on Cloudflare, in a shared account too.
  h.cloudflare.zones[CF.shell]!.records = [{ type: "A", name: `www.${CF.shell}` }];
  expect(row("cloudflare", facts({ local, held: h, access: null })).todo).toContain("out of the two test zones");
});

test("each setting lists the prerequisites it needs, and says what blocks it", () => {
  const all = units();
  expect(all.map((u) => u.id)).toEqual(["1", "2", "3", "4", "deploys"]);
  const by = (f: Partial<Facts>, id: string, browsers: string[] = []) => {
    const r = readiness(all.find((u) => u.id == id)!, decide(facts(f)), browsers);
    return r.at == "ready" ? `ready${r.weak.map((p) => ` weak:${p.id}`).join("")}` : `${r.at}: ${r.by.map((p) => p.id).join(",")}`;
  };
  expect(by({}, "3")).toBe("ready");
  // Web Analytics blocks no run: a check fails with it.
  expect(by({ zones: { [CF.shell]: zone({ analytics: true }), [CF.content]: zone() } }, "2")).toBe("ready weak:analytics");
  expect(by({ wrangler: "" }, "2")).toBe("blocked: wrangler");
  // Setting 1 (cf-oauth) deploys Erga directly through the API, so it needs no wrangler or workers.dev.
  expect(by({ wrangler: "", subdomain: null }, "1")).toBe("ready");
  // A Cloudflare account that holds another's work blocks each setting.
  const shared: Partial<Facts> = { held: { ...held(), cloudflare: { ...held().cloudflare, workers: ["erga"] } } };
  for (const id of ["1", "2", "3", "4", "deploys"]) expect(by(shared, id)).toBe("blocked: cloudflare");
  // Setting 4 needs a token that edits Access.
  expect(by({ access: false }, "4")).toBe("blocked: access");
  // No token: no setting that deploys to Cloudflare.
  expect(by({ token: "no token", wrangler: "" }, "2")).toBe("blocked: token,wrangler,cloudflare");
  // Safari is asked for: its automation counts. Its version does not: an older Safari runs, and must show the gate's
  // page for an unsupported browser.
  expect(by({ safari: { version: "18.6", automation: "off", preview: false } }, "3", ["safari"])).toBe("blocked: safari-automation");
  expect(by({ safari: { version: "18.6", automation: "", preview: false } }, "2", ["safari"])).toBe("ready");
  expect(by({ safari: { version: "18.6", automation: "off", preview: false } }, "3", ["chromium"])).toBe("ready");
  expect(neededBy("access")).toEqual(["4"]);
  expect(neededBy("analytics")).toEqual(["1", "2", "3", "4"]);
  expect(neededBy("cloudflare")).toEqual(["1", "2", "3", "4", "deploys"]);
  expect(neededBy("safari-automation")).toEqual(["safari"]);
  expect(neededBy("safari-version")).toEqual([]);
});

const rows: Row[] = [
  { check: "Health", browser: "", ok: true, note: "200" },
  { check: "Sign in once", browser: "chromium", ok: true, note: "" },
  { check: "Sign in once", browser: "webkit", ok: false, note: "the nonce did not come back" },
  { check: "Sign-out", browser: "chromium", ok: null, note: "" },
];
const record = (more: Partial<RunRecord> = {}): RunRecord => ({
  id: "2026-11-05T11-00-00-000Z-3",
  unit: "3",
  command: "bun erga verify 3",
  from: "terminal",
  pid: 7,
  pidStart: "then",
  commit: "c".repeat(40),
  browsers: ["chromium", "webkit"],
  started: "2026-11-05T11:00:00.000Z",
  ended: "2026-11-05T11:10:00.000Z",
  steps: [
    { step: "deploy", started: "2026-11-05T11:00:00.000Z", seconds: 300, code: 0 },
    { step: "check", started: "2026-11-05T11:05:00.000Z", seconds: 200, code: 0 },
    { step: "remove", started: "2026-11-05T11:09:00.000Z", seconds: 65, code: 0 },
  ],
  rows: rows.filter((r) => r.ok !== false),
  left: [],
  ...more,
});

test("a run passes only when each step ended well, no row failed and nothing is left", () => {
  const alive = () => true;
  expect(resultOf(record(), alive)).toBe("passed");
  expect(resultOf(record({ rows }), alive)).toBe("failed");
  expect(resultOf(record({ left: ["Worker erga-verify-3"] }), alive)).toBe("failed");
  // Its deploy failed: no check ran.
  expect(resultOf(record({ steps: [record().steps[0], record().steps[2]] }), alive)).toBe("failed");
  expect(resultOf(record({ steps: record().steps.map((s) => (s.step == "remove" ? { ...s, code: 1 } : s)) }), alive)).toBe("failed");
  expect(resultOf(record({ ended: undefined }), alive)).toBe("running");
  expect(resultOf(record({ ended: undefined }), () => false)).toBe("stopped");
  expect(tally(rows)).toEqual([
    { browser: "requests", pass: 1, fail: 0, skipped: 0 },
    { browser: "chromium", pass: 1, fail: 0, skipped: 1 },
    { browser: "webkit", pass: 0, fail: 1, skipped: 0 },
  ]);
  const m = matrix(rows);
  expect(m.columns).toEqual(["requests", "chromium", "webkit"]);
  expect(m.checks.map((c) => `${c.check}: ${Object.keys(c.cells).join(" ")}`)).toEqual([
    "Health: requests",
    "Sign in once: chromium webkit",
    "Sign-out: chromium",
  ]);
});

test("a resource's name says which setting removes it", () => {
  expect(
    ["erga-verify-3", "erga-verify-gate-2", "erga-verify-idp-2", "erga-verify-3-files", "erga-verify-4-open", "erga-verify-deploys"].map(
      unitOfName
    )
  ).toEqual(["3", "2", "2", "3", "4", "deploys"]);
  // Another tool's Worker with the prefix: no setting removes it.
  expect(["erga-verify-safari-1", "erga-verify-9", "erga-verify"].map(unitOfName)).toEqual([null, null, null]);
});

const state = (f: Partial<Facts> = {}, more: Partial<State> = {}): State => ({
  at: "2026-11-05T11:30:00.000Z",
  prereqs: decide(facts(f)),
  left: [],
  unread: [],
  ...more,
});

test("headline summarizes setup, readiness, pass counts, and leftover resources", () => {
  expect(headline(null, {}, {})).toBe("The prerequisites are not checked yet.");
  expect(headline(state(), { "3": "passed" }, {})).toBe("Setup: 10 of 10 done. Settings: 5 of 5 ready, 1 passed.");
  const s = state(
    { wrangler: "", safari: { version: "18.6", automation: "off", preview: false } },
    { left: [{ kind: "Worker", name: "erga-verify-3", unit: "3" }] }
  );
  expect(headline(s, {}, {})).toBe("Setup: 8 of 10 done. Settings: 2 of 5 ready, 0 passed. 1 left in the accounts.");
});
