// What `bun erga` decides: when a merge or a release must stop, the message of a squashed merge, the next
// release's version and notes, a rollback's version, and `bun erga status`'s text. Pure: no network, no git, no files
// (deploy/cli/observe.ts reads git and the instances; deploy/cli/main.ts acts).

/** The branches that `bun erga` moves: main (merge) and verify (try). */
export const PROTECTED = ["main", "verify"] as const;

// A commit, a branch and an instance's answer, for `bun erga status`. git gives every field (observe.ts).

export interface Commit {
  sha: string;
  subject: string;
  /** The message's lines after the subject. */
  body?: string;
  at?: number;
  author?: string;
}

/** What an instance runs now, and its health, as its platform says (running.ts, instanceReader). */
export interface Answer {
  version: string | null;
  /** Its own health report, of the release that it runs. Null: none that says so now. */
  healthy: boolean | null;
  /** Why it gave no commit. */
  error?: string;
  /** Why it is not healthy, or why its health is not known. */
  health?: string;
}

/** A registered instance (.erga/config.json), with its answer. */
export interface Instance extends Answer {
  host: string;
  /** The repository and the branch it tracks. */
  repo: string;
  branch: string;
  /**
   * How many commits of its branch it does not run yet, as the clone knows the branch (observe.ts, behindOf). Null:
   * the clone can't say (no answer, another repository, a commit that the branch or the clone does not have).
   */
  behind: number | null;
  /**
   * Its upstream, and how many commits its branch has that the upstream lacks (ahead) and lacks of it (behind), as the
   * clone knows both (observe.ts, upstreamOf). Null: the clone does not have both branches.
   */
  upstream?: { repo: string; branch: string; ahead: number | null; behind: number | null };
  /** Its own record of its deploys, read when it is behind its branch. Null: the record gave no answer. */
  deploys?: DeployRecord | null;
}

/**
 * What an instance's own database says of its deploys (running.ts, recordReader): its auto-deploy mode, its last job
 * (`sha`: the commit it deployed), and the newest release tag that its deployer saw.
 */
export interface DeployRecord {
  mode: "off" | "releases" | "commits";
  last: { sha: string | null; at: "running" | "done" | "failed"; why?: string } | null;
  latest: { tag: string; sha: string } | null;
}

/** GitHub's run of the release workflow for a commit (observe.ts, ghRun). `started`, `ended`: in ms. `steps`: what failed. */
export type ReleaseRun =
  /** GitHub started no run for the commit. */
  | { at: "none" }
  | { at: "running"; url: string; started: number }
  | { at: "passed"; url: string; started: number; ended: number }
  | { at: "failed"; url: string; started: number; ended: number; conclusion: string; steps: string[] }
  /** gh gave no answer: `why`. */
  | { at: "unknown"; why: string };

/**
 * The commits of a branch that GitHub has no release of, newest first (`waiting`, each with its run), down to the newest
 * one that has its release (`released`; null: none of the commits that were asked for). No instance deploys a commit
 * with no release. `error`: the registry gave no answer.
 */
export interface Unreleased {
  repo: string;
  branch: string;
  waiting: { sha: string; run: ReleaseRun }[];
  released: string | null;
  error?: string;
}

export interface Branch {
  name: string;
  sha: string;
  ahead: number;
  behind: number;
  conflicts: string[];
  /** The tree that its merge onto main makes (observe.ts, mergeTree): the key of its tests' record. Null: it has no merge (a conflict, or nothing ahead). */
  tree?: string | null;
  /** Its tests (gate.ts), in words: the state, then each failed test of a failed run, for its agent to repair. */
  tests?: string[];
  at: number;
  subject: string;
  author?: string;
}

/** A branch that `bun erga merge` takes, and the message of its commit on main (default: its first commit's subject). */
export interface Merge {
  branch: string;
  message?: string;
}

/** `bun erga merge`'s arguments: each branch, with the `-m` text that follows it, or that comes before the first branch. */
export function mergeArgs(args: string[]): Merge[] {
  const out: Merge[] = [];
  let first: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] == "-m") {
      const message = args[++i];
      if (out.length) out[out.length - 1].message = message;
      else first = message;
    } else if (!args[i].startsWith("-")) out.push(first && !out.length ? { branch: args[i], message: first } : { branch: args[i] });
  }
  return out;
}

/** Why the arguments of `bun erga merge` don't go together, or null: a branch has one text, so a second -m for it would be lost. */
export function mergeProblem(args: string[]): string | null {
  let branches = 0,
    texts = 0;
  for (let i = 0; i < args.length; i++) {
    if (args[i] == "-m") {
      i++;
      // A text before the first branch is that branch's.
      if (++texts > 1) return `-m is there 2 times for ${branches ? "one branch" : "the first branch"}: a branch has one text.`;
    } else if (!args[i].startsWith("-")) {
      texts = branches || !texts ? 0 : texts;
      branches++;
    }
  }
  return null;
}

/** Why `bun erga merge <branch>` must not go on, or null. */
export function mergeRefusal(o: { branch: string; exists: boolean; ahead: number; conflicts: string[] }): string | null {
  if (!o.branch) return "Name the branch: bun erga merge <branch>.";
  if ((PROTECTED as readonly string[]).includes(o.branch))
    return `${o.branch} is not a feature branch: bun erga merge puts a feature branch on main.`;
  if (!o.exists) return `There is no branch ${o.branch} on GitHub. Push it first, from its checkout: bun erga push`;
  if (o.ahead == 0) return `${o.branch} has no commits that main does not have. Nothing to merge.`;
  if (o.conflicts.length)
    return `${o.branch} conflicts with main in ${o.conflicts.join(", ")}. Rebase it on origin/main, fix the conflicts, push it, and merge again.`;
  return null;
}

/** The message of the one commit a merge puts on main: `-m`, else the first commit's subject; the co-authors once, at the end. */
export function squashMessage(commits: Commit[], given?: string): string {
  const trailers = new Set<string>();
  for (const c of commits) for (const l of (c.body ?? "").split("\n")) if (/^Co-Authored-By:/i.test(l.trim())) trailers.add(l.trim());
  // Newest first: the oldest commit usually names the project.
  const text = given?.trim() || (commits.at(-1)?.subject ?? "");
  return trailers.size ? `${text}\n\n${[...trailers].join("\n")}` : text;
}

const SEMVER = /^v(\d+)\.(\d+)\.(\d+)$/;

/** The newest release tag (vX.Y.Z) of `tags`, or null. */
export function latestTag(tags: string[]): string | null {
  const parsed = tags
    .filter((t) => SEMVER.test(t))
    .map((t) => [t, ...SEMVER.exec(t)!.slice(1).map(Number)] as [string, number, number, number]);
  parsed.sort((a, b) => b[1] - a[1] || b[2] - a[2] || b[3] - a[3]);
  return parsed[0]?.[0] ?? null;
}

/** The next release's version: `asked` (vX.Y.Z, or major, minor, patch: the default), after `last`. */
export function nextVersion(last: string | null, asked = "patch"): { version: string } | { problem: string } {
  const [maj, min, pat] = last ? SEMVER.exec(last)!.slice(1).map(Number) : [0, 0, 0];
  if (asked == "major") return { version: `v${maj + 1}.0.0` };
  if (asked == "minor") return { version: `v${maj}.${min + 1}.0` };
  if (asked == "patch") return { version: last ? `v${maj}.${min}.${pat + 1}` : "v0.1.0" };
  const m = SEMVER.exec(asked);
  if (!m) return { problem: `${asked} is not a version: use vX.Y.Z, or major, minor or patch.` };
  const [a, b, c] = m.slice(1).map(Number);
  if (last && (a < maj || (a == maj && (b < min || (b == min && c <= pat)))))
    return { problem: `${asked} is not after the last release, ${last}.` };
  return { version: asked };
}

/** Why `bun erga release` must not go on, or null. */
export function releaseRefusal(o: { mainTagged: string | null; commits: number }): string | null {
  if (o.mainTagged) return `main's head is the release ${o.mainTagged} already.`;
  if (o.commits == 0) return "main has no commits since the last release.";
  return null;
}

/**
 * Why `bun erga release` must not tag `sha`, from what the instances that deploy every commit of main answer, or
 * null. None: nothing to ask.
 */
export function runRefusal(sha: string, answers: Pick<Instance, "host" | "version" | "healthy" | "error">[]): string | null {
  const off = answers.filter((a) => !a.healthy || !a.version || !sha.startsWith(a.version));
  if (!off.length) return null;
  const said = (a: (typeof off)[number]) =>
    !a.version ? (a.error ?? "no answer") : !sha.startsWith(a.version) ? `runs ${a.version}` : "not healthy";
  const one = off.length == 1;
  return `${off.map((a) => `${a.host} (${said(a)})`).join(", ")} ${one ? "deploys" : "deploy"} every commit of main, and ${one ? "does" : "do"} not run ${sha.slice(0, 12)}, healthy. Wait for the deploy (bun erga status), and look at the instance.`;
}

/** A release's notes: main's commits since the last release, newest first. */
export function releaseNotes(last: string | null, commits: Commit[]): string {
  const lines = commits.map((c) => `- ${c.subject} (${c.sha.slice(0, 7)})`);
  return `${last ? `Changes since ${last}:` : "Changes:"}\n\n${lines.join("\n")}\n`;
}

/**
 * Where a server's deploy is: its run waits for a runner, runs (`job`: the job that runs now), or ended. `note`: what
 * GitHub still says when the server already runs the run's commit (GitHub's status can lag; the server's answer wins).
 */
/** `bun erga status`'s picture: the clone as it is (no fetch), and each registered instance's answer. */
export interface State {
  /** main's head, as the clone knows it. */
  main: string | null;
  /** In the file's order. */
  instances: Instance[];
  branches: Branch[];
  /** GitHub answered with its branches (git ls-remote); false: `branches` is as the clone last saw them. */
  github: boolean;
  /** Commits on main that the latest release does not have (bun erga release tags them). */
  waiting: Commit[];
  /** main's recent commits, and the release tag of each that has one. */
  log: (Commit & { tag?: string })[];
  latestRelease: string | null;
  /** For each branch that an instance is behind: its commits with no release (observe.ts, unreleasedOf). */
  unreleased: Unreleased[];
}

/** The state from what was read: the branches newest first, and main's log with its tags. */
export function stateOf(o: {
  main: string | null;
  instances: Instance[];
  branches: Branch[];
  github: boolean;
  waiting: Commit[];
  log: Commit[];
  tags: { name: string; sha: string }[];
  unreleased?: Unreleased[];
}): State {
  const tagOf = new Map(o.tags.map((t) => [t.sha, t.name]));
  return {
    main: o.main,
    instances: o.instances,
    branches: [...o.branches].sort((a, b) => b.at - a.at),
    github: o.github,
    waiting: o.waiting,
    log: o.log.map((c) => (tagOf.has(c.sha) ? { ...c, tag: tagOf.get(c.sha)! } : c)),
    latestRelease: latestTag(o.tags.map((t) => t.name)),
    unreleased: o.unreleased ?? [],
  };
}

// ------------------------------------------------------------------ a release that failed

const sha7 = (sha: string) => sha.slice(0, 7);
/** "a", "a and b", "a, b and c". */
export const listOf = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);
/** A length of time in one unit: "40 s", "4 min", "8 h", "3 d". */
const span = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60
    ? `${s} s`
    : s < 3600
      ? `${Math.round(s / 60)} min`
      : s < 48 * 3600
        ? `${Math.round(s / 3600)} h`
        : `${Math.round(s / 86400)} d`;
};
/** How long a run took: "9 min 55 s". */
export const tookOf = (run: { started: number; ended: number }) => {
  const s = Math.max(0, Math.round((run.ended - run.started) / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
};
/** A job of GitHub's run, as its jobs list gives it. */
export interface RunJob {
  name: string;
  status: string;
  conclusion: string | null;
  completed_at: string | null;
}

/** The release workflow's last job (.github/workflows/release.yml): the release is out once it passed. */
export const LAST_JOB = "publish";

/**
 * GitHub's run as its jobs say, or null while they run. The run's own status lags its jobs by minutes (run
 * 48600885933 on 2026-12-10: publish passed at 17:07:29Z, the run said in_progress until 17:14:15Z), and a merge waited
 * for it behind servers that already ran the release. Passed: the last job passed. Failed: every job ended, one not
 * as success or skipped. Its end: the last job's.
 */
export function runOfJobs(run: { url: string; started: number }, jobs: RunJob[]): ReleaseRun | null {
  const ended = Math.max(run.started, ...jobs.map((j) => Date.parse(j.completed_at ?? "") || 0));
  if (jobs.some((j) => j.name == LAST_JOB && j.status == "completed" && j.conclusion == "success")) return { at: "passed", ...run, ended };
  if (!jobs.length || jobs.some((j) => j.status != "completed")) return null;
  const bad = jobs.filter((j) => j.conclusion != "success" && j.conclusion != "skipped");
  if (!bad.length) return null;
  const how = (c: string | null) => (c == "failure" ? "failed" : `ended with ${c}`);
  return {
    at: "failed",
    ...run,
    ended,
    conclusion: bad[0].conclusion ?? "failure",
    steps: bad.map((j) => `the job ${j.name} ${how(j.conclusion)}`),
  };
}

/**
 * What failed in GitHub's run, from the log of its failed steps (`gh run view --log-failed`: each line is the job, the
 * step and the output): each job, with its step where gh names one. The run builds and publishes (release.yml): it
 * runs no test.
 */
export function failedSteps(log: string): string[] {
  const steps = log.split("\n").flatMap((l) => {
    const m = /^([^\t]+)\t([^\t]*)\t/.exec(l);
    return m ? [`the job ${m[1]} failed${m[2] && m[2] != "UNKNOWN STEP" ? `: ${m[2].replace(/^Run /, "")}` : ""}`] : [];
  });
  return [...new Set(steps)];
}

/** "main's last commit", "main's last 3 commits". */
const lastOf = (branch: string, n: number) => `${branch}'s last ${n == 1 ? "commit" : `${n} commits`}`;

/** The hosts, by what each one runs: "a, b and c stay on 0123456789ab". */
export const stayText = (hosts: { host: string; version: string | null }[]) =>
  [...new Set(hosts.map((h) => h.version))]
    .map((v) => {
      const names = hosts.filter((h) => h.version == v).map((h) => h.host);
      return `${listOf(names)} ${names.length == 1 ? "stays" : "stay"} on ${v ?? "what they run"}`;
    })
    .join("; ");

/** The instances that deploy every commit of the branch, and are behind it: a commit with no release keeps them where they are. */
const waitFor = (u: Unreleased, instances: Instance[]) =>
  instances.filter((i) => i.repo == u.repo && i.branch == u.branch && !!i.behind && i.deploys?.mode == "commits");

/**
 * What `bun erga status` says first of a branch whose last commits have no release: FAIL, the instances that stay
 * where they are, each commit with its run (the job that failed, the run's address), and the newest commit with a
 * release. A head whose run still runs is a note. Nothing: the head has its release.
 */
export function releaseBlock(u: Unreleased, instances: Instance[], now: number): string[] {
  if (u.error) return [`NOTE  GitHub's registry did not say which of ${u.branch}'s commits have a release: ${u.error}`, ""];
  const n = u.waiting.length;
  if (!n) return [];
  const last = lastOf(u.branch, n);
  const all = u.waiting.every((w) => w.run.at == "failed" && w.run.conclusion == "failure");
  const out =
    u.waiting[0].run.at == "running"
      ? [`NOTE  GitHub has no release of ${last} yet: its run still runs.`]
      : [`FAIL  GitHub has no release of ${last}${all ? `: its run failed${n == 1 ? "" : " on each one"}.` : "."}`];
  const stay = waitFor(u, instances);
  if (stay.length) out.push(`      ${stayText(stay)}.`);
  for (const { sha, run } of u.waiting) {
    if (run.at == "failed") {
      const how = run.conclusion == "failure" ? "" : ` (${run.conclusion})`;
      out.push(
        `      ${sha7(sha)} release FAILED${how} ${span(now - run.ended)} ago: ${run.url}`,
        ...run.steps.map((t) => `          ${t}`)
      );
    } else if (run.at == "running") out.push(`      ${sha7(sha)} release runs (${span(now - run.started)}): ${run.url}`);
    else if (run.at == "passed") out.push(`      ${sha7(sha)} no release, and its run passed: ${run.url}`);
    else out.push(`      ${sha7(sha)} no release${run.at == "none" ? ": GitHub started no run for it." : ` (${run.why})`}`);
  }
  out.push(
    u.released ? `      ${sha7(u.released)} released: the newest commit with a release.` : `      None of ${last} has a release.`,
    ""
  );
  return out;
}

/**
 * Why an instance is behind its branch, as ": <the reason>" after the count; "": nothing says why. Its auto-deploy
 * mode first: an instance that deploys no commit by itself is behind for that. Then the releases: its branch's newer
 * commits have none (the block above says why), or one has, and the instance's last job says what became of it.
 */
function behindWhy(i: Instance, u: Unreleased | undefined, now: number): string {
  const d = i.deploys;
  if (d?.mode == "off") return `: auto-deploy is off (bun erga deploy ${i.host})`;
  if (d?.mode == "releases") {
    const runs = d.latest && i.version && d.latest.sha.startsWith(i.version);
    return `: it deploys tagged releases only${d.latest ? `, and ${runs ? "runs" : "does not run"} the newest, ${d.latest.tag}` : ""}`;
  }
  if (!u || u.error || !i.version) return "";
  const head = u.waiting[0];
  if (!u.released || u.released.startsWith(i.version)) {
    if (!head) return "";
    if (head.run.at == "running") return `: the release of ${sha7(head.sha)} still runs (${span(now - head.run.started)})`;
    return `: ${i.behind == 1 ? "it has no release" : "none of them has a release"} (FAIL above)`;
  }
  const mine = d?.last?.sha && d.last.sha.length >= 12 && u.released.startsWith(d.last.sha) ? d.last : null;
  const what =
    mine?.at == "failed"
      ? `the instance's deploy of it failed: ${mine.why ?? "its job says why"}`
      : mine?.at == "running"
        ? "the instance's deploy of it runs"
        : "the instance has not deployed it";
  return `: ${sha7(u.released)} has its release, and ${what}`;
}

/** Where an instance's commit is on the branch it tracks, as the clone knows the branch. */
function placeOf(i: Instance, has: (sha: string) => boolean): string {
  if (i.behind == 0) return `${i.branch}'s head`;
  if (i.behind != null) return `${i.behind} ${i.behind == 1 ? "commit" : "commits"} behind ${i.branch}`;
  return has(i.version!) ? `not on ${i.branch} as this clone knows it` : "a commit this clone does not have (git fetch)";
}

/** An instance's upstream in the status: its name, and the two numbers; "" when it names none. */
const upstreamText = (i: Instance) => {
  const u = i.upstream;
  if (!u) return "";
  const name = u.repo == i.repo ? u.branch : `${u.repo} ${u.branch}`;
  return `upstream ${name}: ${u.ahead == null || u.behind == null ? "not compared (this clone does not have both branches)" : `${u.ahead} ahead, ${u.behind} behind`}; `;
};

/** `bun erga status` as text. `has`: whether the clone has a commit. A branch whose last commits have no release comes first. */
export function statusText(s: State, has: (sha: string) => boolean = () => true, now = Date.now()): string {
  const out: string[] = s.unreleased.flatMap((u) => releaseBlock(u, s.instances, now));
  out.push(`main ${s.main?.slice(0, 12) ?? "?"} (as this clone knows it)`, "");
  out.push("Instances (.erga/config.json):");
  if (!s.instances.length) out.push("- none: bun erga register <host>");
  const why = (i: Instance) =>
    i.behind
      ? behindWhy(
          i,
          s.unreleased.find((u) => u.repo == i.repo && u.branch == i.branch),
          now
        )
      : "";
  for (const i of s.instances)
    out.push(
      `- ${i.host}: tracks ${i.repo} ${i.branch}; ${upstreamText(i)}${i.version ? `runs ${i.version}, ${placeOf(i, has)}${why(i)}` : (i.error ?? "no answer")}; health ${i.healthy == null ? "unknown" : i.healthy ? "ok" : "FAIL"}${i.health && !i.healthy ? ` (${i.health})` : ""}`
    );
  out.push("", "Feature branches:");
  if (!s.github) out.push("(GitHub did not answer git ls-remote: the list is as this clone last saw it, deleted branches too.)");
  if (!s.branches.length) out.push("- none");
  for (const b of s.branches) {
    const test = b.tests?.length ? ` ${b.tests[0]}.` : "";
    out.push(
      `- ${b.name}: ${b.ahead} ahead, ${b.behind} behind main; ${b.ahead == 0 ? "nothing to merge" : b.conflicts.length ? `conflicts in ${b.conflicts.join(", ")}` : "merges cleanly"}.${test} ${b.subject}`
    );
    out.push(...(b.tests ?? []).slice(1).map((l) => `    ${l}`));
  }
  out.push("", `On main, not in a release (${s.waiting.length}):`);
  if (!s.waiting.length) out.push("- none");
  for (const c of s.waiting) out.push(`- ${c.sha.slice(0, 7)} ${c.subject}`);
  out.push("", `main (latest release ${s.latestRelease ?? "none"}):`);
  for (const c of s.log.slice(0, 10)) out.push(`- ${c.sha.slice(0, 7)} ${c.tag ? `[${c.tag}] ` : ""}${c.subject}`);
  return out.join("\n");
}

/** Why a push to `ref` must stop (the pre-push hook), or null. `cli`: `bun erga` makes it. */
export function pushRefusal(ref: string, cli: boolean): string | null {
  if (cli) return null;
  // verify's lock (try.ts): a push there by hand takes it from the try that holds it.
  if (ref.startsWith("refs/erga/")) return "Don't push to refs/erga/ directly: bun erga try keeps verify's lock there.";
  const name = ref.replace(/^refs\/heads\//, "");
  if (!(PROTECTED as readonly string[]).includes(name)) return null;
  if (name == "verify")
    return "Don't push to verify directly. bun erga try <branch> puts a branch's merge with main there. bun erga skill tells the rest.";
  return "Don't push to main directly. Push your branch (bun erga push), then: bun erga merge <branch>. bun erga skill tells the rest.";
}

/** Why `bun erga push` must stop before its first step, or null. `branch`: the checkout's branch, null when it has none. */
export function branchRefusal(branch: string | null): string | null {
  if (!branch) return "This checkout is on no branch. Start one: bun erga start <branch>.";
  if ((PROTECTED as readonly string[]).includes(branch))
    return `${branch} is not a feature branch: only bun erga moves it (merge, try). Start one: bun erga start <branch>.`;
  return null;
}

/** The failed step's part of a test run's output (tests/e2e/run.ts: "== <step>" to the end), its last `max` lines. */
export function failureOf(out: string, max = 80): string[] {
  const lines = out.trimEnd().split("\n");
  const failed = /^== (.+): FAILED/m.exec(out)?.[1];
  return lines.slice(failed ? lines.lastIndexOf(`== ${failed}`) : 0).slice(-max);
}
