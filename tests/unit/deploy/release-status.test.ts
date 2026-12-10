// A failed release is said (deploy/cli/flow.ts, observe.ts, merge.ts). On 2026-12-01, GitHub's release run had failed
// on main's last three commits, the three instances stayed on b18e82a for a day, and `bun erga status` said only
// "3 commits behind main; health ok". The first cases are that day's commits and runs. (GitHub ran the suite then, and
// the tests failed there. Now its run builds and publishes only: what fails is a job.)

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { failedSteps, type Instance, type ReleaseRun, runOfJobs, stateOf, statusText, type Unreleased } from "../../../deploy/cli/flow";
import { watchRelease } from "../../../dev/workflow/merge";
import { unreleasedOf } from "../../../deploy/cli/observe";

const NOW = Date.parse("2026-12-01T15:30:00Z");
const REPO = "github.com/koomen/erga";
const RUNS = "https://github.com/koomen/erga/actions/runs";
const HEAD = "39954c7e69b06222da7cb453f29ab1f4c2d0fd68";
const SECOND = "45e6d82ce122e6b0c021b7427e2944d1c2efce97";
const THIRD = "be11de41d860dbb9d60cffb46f3bd3809f4ac63c";
const GOOD = "b18e82a54a3e5ad7c31580dd8b0c0e773663aa63";
const BUILD = "the job build failed: bun deploy/pipeline/build.ts bundle.json";
const INSTALL = "the job build failed: bun install --frozen-lockfile";
const PUBLISH = "the job publish failed: publish";

const failed = (id: number, started: string, ended: string, steps: string[]): Extract<ReleaseRun, { at: "failed" }> => ({
  at: "failed",
  url: `${RUNS}/${id}`,
  started: Date.parse(started),
  ended: Date.parse(ended),
  conclusion: "failure",
  steps,
});
const HEAD_RUN = failed(46597308802, "2026-12-01T07:18:42Z", "2026-12-01T07:28:37Z", [INSTALL, BUILD]);
const GOOD_RUN: ReleaseRun = {
  at: "passed",
  url: `${RUNS}/46396521521`,
  started: Date.parse("2026-11-30T10:04:30Z"),
  ended: Date.parse("2026-11-30T10:12:44Z"),
};
/** main on that day: no release of its last three commits. */
const TODAY: Unreleased = {
  repo: REPO,
  branch: "main",
  waiting: [
    { sha: HEAD, run: HEAD_RUN },
    { sha: SECOND, run: failed(46558008610, "2026-12-01T02:02:20Z", "2026-12-01T02:10:09Z", [BUILD]) },
    { sha: THIRD, run: failed(46484049052, "2026-11-30T18:25:04Z", "2026-11-30T18:34:48Z", [PUBLISH]) },
  ],
  released: GOOD,
};
const HOSTS = ["example.com", "notes.example.com", "staging.example.com"];
const on = (host: string, sha: string, behind: number, more: Partial<Instance> = {}): Instance => ({
  host,
  repo: REPO,
  branch: "main",
  version: sha.slice(0, 12),
  healthy: true,
  behind,
  deploys: { mode: "commits", last: { sha, at: "done" }, latest: null },
  ...more,
});
const status = (instances: Instance[], unreleased: Unreleased[]) =>
  statusText(
    stateOf({
      main: HEAD,
      instances,
      branches: [],
      github: true,
      waiting: [],
      log: [{ sha: HEAD, subject: "On main" }],
      tags: [],
      unreleased,
    }),
    () => true,
    NOW
  );

test("what failed in GitHub's run, from its log: each job, with its step where gh names one", () => {
  const log = [
    "build\tRun bun install --frozen-lockfile\t2026-12-01T07:19:00Z error: lockfile had changes, but lockfile is frozen",
    "build\tRun bun install --frozen-lockfile\t2026-12-01T07:19:00Z ##[error]Process completed with exit code 1.",
    "build\tRun bun deploy/pipeline/build.ts bundle.json\t2026-12-01T07:19:04Z error: no such file",
  ].join("\n");
  expect(failedSteps(log)).toEqual([INSTALL, BUILD]);
  expect(failedSteps("publish\tpublish\t2026-12-01T07:19:00Z Error: unauthorized")).toEqual([PUBLISH]);
  // gh does not always name the step: the job alone.
  expect(failedSteps("publish\tUNKNOWN STEP\t2026-12-01T07:19:00Z Error: unauthorized")).toEqual(["the job publish failed"]);
  expect(failedSteps("")).toEqual([]);
});

test("status on 2026-12-01: it opens with the three failed releases, their failed jobs and their runs, and each instance says why it is behind", () => {
  const text = status(
    HOSTS.map((h) => on(h, GOOD, 3)),
    [TODAY]
  );
  expect(text.split("\n").slice(0, 13)).toEqual([
    "FAIL  GitHub has no release of main's last 3 commits: its run failed on each one.",
    "      example.com, notes.example.com and staging.example.com stay on b18e82a54a3e.",
    `      39954c7 release FAILED 8 h ago: ${RUNS}/46597308802`,
    `          ${INSTALL}`,
    `          ${BUILD}`,
    `      45e6d82 release FAILED 13 h ago: ${RUNS}/46558008610`,
    `          ${BUILD}`,
    `      be11de4 release FAILED 21 h ago: ${RUNS}/46484049052`,
    `          ${PUBLISH}`,
    "      b18e82a released: the newest commit with a release.",
    "",
    "main 39954c7e69b0 (as this clone knows it)",
    "",
  ]);
  for (const h of HOSTS)
    expect(text).toContain(
      `- ${h}: tracks ${REPO} main; runs b18e82a54a3e, 3 commits behind main: none of them has a release (FAIL above); health ok`
    );
});

test("status after a release that passed: what it said before, with no line about a release", () => {
  const text = status(
    HOSTS.map((h) => on(h, HEAD, 0)),
    []
  );
  expect(text.split("\n")[0]).toBe("main 39954c7e69b0 (as this clone knows it)");
  expect(text).toContain(`- example.com: tracks ${REPO} main; runs 39954c7e69b0, main's head; health ok`);
  expect(text).not.toMatch(/FAIL|NOTE|release (FAILED|runs)/);
});

test("status names each other reason that an instance is behind its branch", () => {
  const line = (i: Instance, u: Unreleased[]) =>
    status([i], u)
      .split("\n")
      .find((l) => l.startsWith(`- ${i.host}:`))!
      .replace(`- ${i.host}: tracks ${REPO} main; runs ${i.version}, `, "");
  // The head's run still runs: a note, no failure.
  const running: Unreleased = {
    ...TODAY,
    waiting: [{ sha: HEAD, run: { at: "running", url: `${RUNS}/1`, started: NOW - 4 * 60_000 } }],
  };
  const text = status([on("example.com", GOOD, 1)], [running]);
  expect(text.split("\n").slice(0, 4)).toEqual([
    "NOTE  GitHub has no release of main's last commit yet: its run still runs.",
    "      example.com stays on b18e82a54a3e.",
    `      39954c7 release runs (4 min): ${RUNS}/1`,
    "      b18e82a released: the newest commit with a release.",
  ]);
  expect(line(on("example.com", GOOD, 1), [running])).toBe("1 commit behind main: the release of 39954c7 still runs (4 min); health ok");

  // The head has its release, and the instance does not run it.
  const released: Unreleased = { ...TODAY, waiting: [], released: HEAD };
  const record = (last: NonNullable<Instance["deploys"]>["last"]) =>
    on("example.com", GOOD, 1, { deploys: { mode: "commits", last, latest: null } });
  expect(status([record(null)], [released]).split("\n")[0]).toBe("main 39954c7e69b0 (as this clone knows it)");
  expect(line(record({ sha: HEAD, at: "failed", why: "the release was unhealthy" }), [released])).toBe(
    "1 commit behind main: 39954c7 has its release, and the instance's deploy of it failed: the release was unhealthy; health ok"
  );
  expect(line(record({ sha: HEAD, at: "running" }), [released])).toBe(
    "1 commit behind main: 39954c7 has its release, and the instance's deploy of it runs; health ok"
  );
  expect(line(record({ sha: GOOD, at: "done" }), [released])).toBe(
    "1 commit behind main: 39954c7 has its release, and the instance has not deployed it; health ok"
  );

  // An instance that does not deploy every commit is behind for its own reason, whatever the releases are.
  const off = on("example.com", GOOD, 3, { deploys: { mode: "off", last: null, latest: null } });
  expect(line(off, [TODAY])).toBe("3 commits behind main: auto-deploy is off (bun erga deploy example.com); health ok");
  const tagged = (sha: string) => on("example.com", GOOD, 3, { deploys: { mode: "releases", last: null, latest: { tag: "v0.2.0", sha } } });
  expect(line(tagged(GOOD), [TODAY])).toBe(
    "3 commits behind main: it deploys tagged releases only, and runs the newest, v0.2.0; health ok"
  );
  expect(line(tagged(THIRD), [TODAY])).toBe(
    "3 commits behind main: it deploys tagged releases only, and does not run the newest, v0.2.0; health ok"
  );
  // Only the instances that deploy every commit stay for a release.
  expect(status([off], [TODAY]).split("\n")[1]).toBe(`      39954c7 release FAILED 8 h ago: ${RUNS}/46597308802`);
  // Its record gave no answer: the releases say why.
  expect(line(on("example.com", GOOD, 3, { deploys: null }), [TODAY])).toBe(
    "3 commits behind main: none of them has a release (FAIL above); health ok"
  );
  // The registry gave no answer: a note, and no reason.
  const silent: Unreleased = { repo: REPO, branch: "main", waiting: [], released: null, error: "GitHub's registry answered 503" };
  expect(status([on("example.com", GOOD, 3)], [silent]).split("\n")[0]).toBe(
    "NOTE  GitHub's registry did not say which of main's commits have a release: GitHub's registry answered 503"
  );
  expect(line(on("example.com", GOOD, 3), [silent])).toBe("3 commits behind main; health ok");
  // GitHub started no run, a run that was stopped, and no answer of gh.
  const mixed: Unreleased = {
    ...TODAY,
    waiting: [
      { sha: HEAD, run: { at: "none" } },
      { sha: SECOND, run: { ...HEAD_RUN, conclusion: "cancelled", steps: [] } as ReleaseRun },
      { sha: THIRD, run: { at: "unknown", why: "gh: not signed in" } },
    ],
    released: null,
  };
  expect(status([], [mixed]).split("\n").slice(0, 5)).toEqual([
    "FAIL  GitHub has no release of main's last 3 commits.",
    "      39954c7 no release: GitHub started no run for it.",
    `      45e6d82 release FAILED (cancelled) 8 h ago: ${RUNS}/46597308802`,
    "      be11de4 no release (gh: not signed in)",
    "      None of main's last 3 commits has a release.",
  ]);
});

test("the commits with no release: from the head down to the newest one that has its release, each with its run", async () => {
  const asked: string[] = [];
  const u = await unreleasedOf({
    repo: REPO,
    branch: "main",
    commits: [HEAD, SECOND, THIRD, GOOD, "c2ff9ec440f21d75515533239514dc46bf5a9953"],
    released: async (sha) => (asked.push(`release ${sha.slice(0, 7)}`), sha == GOOD),
    runOf: async (sha) => (asked.push(`run ${sha.slice(0, 7)}`), sha == HEAD ? HEAD_RUN : { at: "none" }),
  });
  expect(u).toEqual({
    repo: REPO,
    branch: "main",
    waiting: [
      { sha: HEAD, run: HEAD_RUN },
      { sha: SECOND, run: { at: "none" } },
      { sha: THIRD, run: { at: "none" } },
    ],
    released: GOOD,
  });
  // No commit after the newest release is asked for, and no run of a commit that has its release.
  expect(asked).toEqual([
    "release 39954c7",
    "release 45e6d82",
    "release be11de4",
    "release b18e82a",
    "run 39954c7",
    "run 45e6d82",
    "run be11de4",
  ]);
  // The head has its release: one question.
  expect(await unreleasedOf({ repo: REPO, branch: "main", commits: [GOOD], released: async () => true })).toMatchObject({
    waiting: [],
    released: GOOD,
  });
  // The registry gave no answer: that is said, and nothing is guessed.
  const none = await unreleasedOf({ repo: REPO, branch: "main", commits: [HEAD], released: () => Promise.reject(new Error("no answer")) });
  expect(none).toEqual({ repo: REPO, branch: "main", waiting: [], released: null, error: "no answer" });
});

/** A watch whose pauses take no time: what it said, and its result. `from`: its clock's start. */
async function watch(
  o: Partial<Parameters<typeof watchRelease>[0]> & Pick<Parameters<typeof watchRelease>[0], "sha" | "runOf">,
  from = NOW
) {
  const said: string[] = [];
  let now = from;
  const ok = await watchRelease({
    branch: "main",
    instances: HOSTS.map((host) => ({ host, mode: "commits" as const })),
    ask: async () => ({ version: o.sha.slice(0, 12), healthy: true }),
    waiting: async () => 1,
    log: (l) => said.push(l),
    now: () => now,
    pause: async (ms) => void (now += ms),
    ...o,
  });
  return { said, ok };
}

test("merge on 2026-12-01: the watch of GitHub's run ends with FAIL, the failed jobs, and the instances that stay", async () => {
  const looks: ReleaseRun[] = [{ at: "none" }, { at: "running", url: HEAD_RUN.url, started: HEAD_RUN.started }, HEAD_RUN];
  const r = await watch(
    {
      sha: HEAD,
      runOf: async () => looks.shift() ?? HEAD_RUN,
      ask: async () => ({ version: GOOD.slice(0, 12), healthy: true }),
      waiting: async () => 3,
    },
    HEAD_RUN.started
  );
  expect(r.ok).toBe(false);
  expect(r.said).toEqual([
    `      GitHub builds 39954c7e69b0: ${RUNS}/46597308802`,
    "FAIL  GitHub has no release of 39954c7e69b0: its run failed after 9 min 55 s.",
    `          ${INSTALL}`,
    `          ${BUILD}`,
    "FAIL  example.com, notes.example.com and staging.example.com stay on b18e82a54a3e: main's last 3 commits have no release.",
    "      The merge stays on main. Fix the build on a new branch: the next merge whose release passes deploys all of it.",
  ]);
});

test("a failed release with no answer of the registry: the commit itself has no release, and the line says one", async () => {
  for (const waiting of [async () => 0, () => Promise.reject(new Error("no answer"))]) {
    const r = await watch({
      sha: HEAD,
      runOf: async () => HEAD_RUN,
      ask: async () => ({ version: GOOD.slice(0, 12), healthy: true }),
      waiting,
    });
    expect(r.said.at(-2)).toBe(
      "FAIL  example.com, notes.example.com and staging.example.com stay on b18e82a54a3e: main's last commit has no release."
    );
  }
});

test("merge with a release that passes: PASS for the release, and PASS when each instance that deploys every commit runs it", async () => {
  // The instances take the release a moment after GitHub's run: the watch looks until they run it.
  let asks = 0;
  const r = await watch({
    sha: GOOD,
    runOf: async () => GOOD_RUN,
    instances: [
      ...HOSTS.map((host) => ({ host, mode: "commits" as const })),
      { host: "tagged.example.com", mode: "releases" },
      { host: "hand.example.com", mode: "off" },
    ],
    ask: async () => (asks++ < 6 ? { version: "c2ff9ec440f2", healthy: true } : { version: GOOD.slice(0, 12), healthy: true }),
  });
  expect(r.ok).toBe(true);
  expect(r.said).toEqual([
    `      GitHub builds b18e82a54a3e: ${RUNS}/46396521521`,
    "PASS  GitHub released b18e82a54a3e in 8 min 14 s.",
    "NOTE  tagged.example.com deploys tagged releases only: it gets the commit with the next release (bun erga release).",
    "NOTE  hand.example.com has auto-deploy off: bun erga deploy hand.example.com",
    "PASS  example.com, notes.example.com and staging.example.com run b18e82a54a3e, healthy.",
  ]);
  expect(asks).toBe(9);
  // No instance deploys every commit: the release's PASS ends it.
  expect((await watch({ sha: GOOD, runOf: async () => GOOD_RUN, instances: [] })).said.at(-1)).toBe(
    "PASS  GitHub released b18e82a54a3e in 8 min 14 s."
  );
});

test("the watch fails when an instance does not run the commit 5 minutes after its release, or when GitHub runs nothing", async () => {
  const stuck = await watch({
    sha: GOOD,
    runOf: async () => GOOD_RUN,
    ask: async (host) =>
      host == "example.com"
        ? { version: GOOD.slice(0, 12), healthy: true }
        : host == "notes.example.com"
          ? { version: "c2ff9ec440f2", healthy: true }
          : { version: GOOD.slice(0, 12), healthy: false, health: "documents: a document didn't open" },
  });
  expect(stuck.ok).toBe(false);
  expect(stuck.said.slice(2)).toEqual([
    "PASS  example.com runs b18e82a54a3e, healthy.",
    "FAIL  notes.example.com does not run b18e82a54a3e, 5 minutes after its release: it runs c2ff9ec440f2. bun erga status says why.",
    "FAIL  staging.example.com does not run b18e82a54a3e, 5 minutes after its release: it is not healthy (documents: a document didn't open). bun erga status says why.",
  ]);
  const none = await watch({ sha: HEAD, runOf: async () => ({ at: "none" }) });
  expect([none.ok, none.said]).toEqual([false, ["FAIL  GitHub started no run for 39954c7e69b0 in 10 minutes: its release is not known."]]);
  const long = await watch({ sha: HEAD, runOf: async () => ({ at: "running", url: `${RUNS}/1`, started: NOW }) });
  expect(long.said.at(-1)).toBe(`FAIL  GitHub's run of 39954c7e69b0 did not end in an hour (${RUNS}/1): its release is not known.`);
  const silent = await watch({ sha: HEAD, runOf: async () => ({ at: "unknown", why: "gh: not signed in" }) });
  expect([silent.ok, silent.said]).toEqual([
    false,
    ["FAIL  GitHub's run of 39954c7e69b0 can't be read (gh: not signed in): its release is not known."],
  ]);

  // An instance flagged needsSetup (e.g. AWS gate-hash mismatch) skips the 5-minute poll while other hosts still deploy.
  const polled: string[] = [];
  const gateBlocked = await watch({
    sha: GOOD,
    runOf: async () => GOOD_RUN,
    instances: [
      { host: "example.com", mode: "commits" },
      { host: "aws.example.com", mode: "commits", needsSetup: "installed gate 11111111 != 22222222; run bun erga setup aws.example.com" },
    ],
    ask: async (host) => (polled.push(host), { version: GOOD.slice(0, 12), healthy: true }),
  });
  expect(gateBlocked.ok).toBe(false);
  expect(polled).toEqual(["example.com"]);
  expect(gateBlocked.said.slice(2)).toEqual([
    "NOTE  aws.example.com cannot auto-deploy b18e82a54a3e: installed gate 11111111 != 22222222; run bun erga setup aws.example.com (skipping 5-minute wait).",
    "PASS  example.com runs b18e82a54a3e, healthy.",
    "FAIL  aws.example.com did not auto-deploy b18e82a54a3e: installed gate 11111111 != 22222222; run bun erga setup aws.example.com.",
  ]);
});

test("merge of stray-text on 2026-12-10: an instance that answers healthy while its deploy job still runs is not done until the job ends", async () => {
  // tf.aws answered as the commit, healthy, 10 s into its deploy job; the job ran 81 s, and the server gave no answer
  // for a minute of it. The watch says PASS for it only after its job ended, from a health read after that.
  const order: string[] = [];
  let looks = 0;
  const r = await watch({
    sha: GOOD,
    runOf: async () => GOOD_RUN,
    instances: [{ host: "aws.example.com", mode: "commits" }],
    deploying: async () => (order.push("job"), ++looks <= 3),
    ask: async () => (order.push("health"), { version: GOOD.slice(0, 12), healthy: true }),
  });
  expect(r.ok).toBe(true);
  expect(r.said.at(-1)).toBe("PASS  aws.example.com runs b18e82a54a3e, healthy.");
  expect(looks).toBe(4);
  expect(order.slice(-2)).toEqual(["job", "health"]);
  // A job that never ends in 5 minutes, or that can't be read, fails the watch and says so.
  for (const deploying of [async () => true, () => Promise.reject(new Error("no answer"))]) {
    const stuck = await watch({
      sha: GOOD,
      runOf: async () => GOOD_RUN,
      instances: [{ host: "aws.example.com", mode: "commits" }],
      deploying,
    });
    expect([stuck.ok, stuck.said.at(-1)]).toEqual([
      false,
      "FAIL  aws.example.com does not run b18e82a54a3e, 5 minutes after its release: its deploy job still runs. bun erga status says why.",
    ]);
  }
});

test("watchRelease overlaps async instances lookup with GitHub polling, triggers onReleased once, and stops polling healthy hosts", async () => {
  const order: string[] = [];
  let resolveInstances!: (xs: { host: string; mode: "commits" | "off"; needsSetup?: string }[]) => void;
  const instancesP = new Promise<{ host: string; mode: "commits" | "off"; needsSetup?: string }[]>((r) => {
    resolveInstances = r;
  });
  let ghCalls = 0;
  const kicked: string[][] = [];
  const pollCount: Record<string, number> = { "fast.example.com": 0, "slow.example.com": 0 };
  const r = await watch({
    sha: GOOD,
    instances: instancesP,
    runOf: async () => {
      ghCalls++;
      order.push(`gh:${ghCalls}`);
      if (ghCalls == 1) {
        // Instances resolve only after GitHub polling has already started.
        resolveInstances([
          { host: "fast.example.com", mode: "commits" },
          { host: "slow.example.com", mode: "commits" },
          { host: "blocked.example.com", mode: "commits", needsSetup: "needs setup" },
          { host: "hand.example.com", mode: "off" },
        ]);
        return { at: "running", url: GOOD_RUN.url, started: NOW };
      }
      return GOOD_RUN;
    },
    onReleased: async (hosts) => {
      order.push(`kick:${hosts.join(",")}`);
      kicked.push(hosts);
      // A kick error never fails watchRelease (falls back to scheduled deploy).
      throw new Error("simulated lambda kick refusal");
    },
    ask: async (host) => {
      pollCount[host] = (pollCount[host] ?? 0) + 1;
      order.push(`ask:${host}:${pollCount[host]}`);
      if (host == "fast.example.com") return { version: GOOD.slice(0, 12), healthy: true };
      return pollCount[host] >= 3 ? { version: GOOD.slice(0, 12), healthy: true } : { version: "c2ff9ec440f2", healthy: true };
    },
  });
  // Blocked host makes ok=false, while fast & slow still deployed cleanly.
  expect(r.ok).toBe(false);
  expect(kicked).toEqual([["fast.example.com", "slow.example.com"]]);
  // Fast host verified on poll 1 and was never polled again during slow host's polls 2 and 3.
  expect(pollCount).toEqual({ "fast.example.com": 1, "slow.example.com": 3 });
  expect(order.slice(0, 3)).toEqual(["gh:1", "gh:2", "kick:fast.example.com,slow.example.com"]);
});

test("run 48600885933 on 2026-12-10: its jobs ended at 17:07:29Z, GitHub said in_progress until 17:14:15Z; the merge goes by the jobs", () => {
  const run = { url: "https://github.com/example/erga/actions/runs/1", started: Date.parse("2026-12-10T17:06:46Z") };
  const job = (name: string, status: string, conclusion: string | null, at: string | null = null) => ({
    name,
    status,
    conclusion,
    completed_at: at,
  });
  const build = job("build", "completed", "success", "2026-12-10T17:07:14Z");
  expect(runOfJobs(run, [build, job("publish", "completed", "success", "2026-12-10T17:07:29Z")])).toEqual({
    at: "passed",
    ...run,
    ended: Date.parse("2026-12-10T17:07:29Z"),
  });
  // Built, not yet published; or no job yet: it runs.
  expect(runOfJobs(run, [build, job("publish", "in_progress", null)])).toBeNull();
  expect(runOfJobs(run, [build])).toBeNull();
  expect(runOfJobs(run, [])).toBeNull();
  // A build that failed, its publish skipped: failed, by the job's name.
  expect(
    runOfJobs(run, [
      job("build", "completed", "failure", "2026-12-10T17:08:00Z"),
      job("publish", "completed", "skipped", "2026-12-10T17:08:00Z"),
    ])
  ).toEqual({
    at: "failed",
    ...run,
    ended: Date.parse("2026-12-10T17:08:00Z"),
    conclusion: "failure",
    steps: ["the job build failed"],
  });
});

test("the release's last job is publish, as runOfJobs reads it", () => {
  const yml = readFileSync(join(import.meta.dir, "../../../.github/workflows/release.yml"), "utf8");
  expect(yml).toMatch(/\n {2}publish:\n {4}needs: \[build\]\n/);
  expect([...yml.matchAll(/^  ([a-z-]+):$/gm)].map((m) => m[1]).filter((j) => j != "push" && j != "run")).toEqual(["build", "publish"]);
});
