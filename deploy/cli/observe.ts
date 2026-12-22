// What `bun erga` reads of git (the checkout's view of GitHub). What an instance runs, and its health, come from its
// platform (running.ts). Each call says what it saw; nothing here decides (flow.ts).

import * as Effect from "effect/Effect";
import { type Config, type Entry, remoteOf, repoName } from "./config";
import {
  type Commit,
  type DeployRecord,
  failedSteps,
  type Instance,
  latestTag,
  type ReleaseRun,
  type RunJob,
  runOfJobs,
  type State,
  stateOf,
  type Unreleased,
} from "./flow";
import type { Ask } from "./running";
import { releaseState } from "../deployer/registry";
import { ROOT, sh } from "../root";
import { PROTECTED } from "../../dev/workflow/rules";

/** The GitHub repository of `origin` (owner/name), or null. */
export const repoOf = (cwd = ROOT): string | null => {
  const url = sh(["git", "remote", "get-url", "origin"], { cwd }).out;
  const m = /github\.com[:/]([^/]+\/[^/]+?)(\.git)?$/.exec(url);
  return m ? m[1] : null;
};

const FETCH = ["fetch", "--quiet", "--prune", "--tags", "--force", "origin"];

/**
 * Brings the checkout's view of GitHub up to date: branches (deleted ones too) and tags. Another fetch at the same
 * moment (another worktree's) can hold a ref's lock: it tries once more.
 */
export const fetchOrigin = (cwd = ROOT) => {
  const r = sh(["git", ...FETCH], { cwd });
  if (r.ok || !/\.lock\b/.test(r.err)) return r;
  Bun.sleepSync(1000);
  return sh(["git", ...FETCH], { cwd });
};

export const headOf = (ref: string, cwd = ROOT): string | null => {
  const r = sh(["git", "rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd });
  return r.ok ? r.out : null;
};

/** Commits of a range (`git log` arguments), newest first. */
export const commitsOf = (...range: string[]) => commitsIn(ROOT, ...range);
/** The commits of a range, newest first, in the clone `cwd`: each with every field. */
export function commitsIn(cwd: string, ...range: string[]): Required<Commit>[] {
  const r = sh(["git", "log", "--format=%H%x1f%s%x1f%ct%x1f%an%x1f%b%x1e", ...range], { cwd });
  if (!r.ok || !r.out) return [];
  return r.out
    .split("\x1e")
    .map((x) => x.trim())
    .filter(Boolean)
    .map((x) => {
      const [sha, subject, at, author, body] = x.split("\x1f");
      return { sha, subject, at: Number(at) * 1000, author, body: body?.trim() ?? "" };
    });
}

/**
 * The merge of `branch` onto `onto` (git merge-tree: nothing is written to the checkout): its tree, which is the tree of
 * the commit that `bun erga merge` then makes (the key of its tests' record, test-run.ts), or the files that conflict.
 */
export function mergeTree(onto: string, branch: string, cwd = ROOT): { tree: string | null; conflicts: string[] } {
  const r = sh(["git", "merge-tree", "--write-tree", "--name-only", "--no-messages", onto, branch], { cwd });
  const [tree, ...rest] = r.out.split("\n");
  if (r.code == 0) return { tree, conflicts: [] };
  // Exit 1: conflicts. The first line is the tree; the conflicted files follow.
  const files = rest.filter(Boolean);
  return { tree: null, conflicts: files.length ? [...new Set(files)] : [`(git merge-tree failed: ${r.err || r.code})`] };
}

/**
 * The branches that GitHub has now (git ls-remote: a read; it changes nothing in the clone), or null when it does not
 * answer. A merge deletes its branch on GitHub, and the clone remembers it until a fetch with --prune.
 */
export async function githubHeads(cwd = ROOT): Promise<Set<string> | null> {
  try {
    const p = Bun.spawn(["git", "ls-remote", "--heads", "origin"], {
      cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: 10_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    const out = await new Response(p.stdout).text();
    if ((await p.exited) != 0) return null;
    return new Set(out.split("\n").flatMap((l) => /\trefs\/heads\/(.+)$/.exec(l)?.[1] ?? []));
  } catch {
    // The clone went away (a test's), or git is not there.
    return null;
  }
}

/** A command that does not block, and stops after 30 seconds: what it printed. */
async function spawned(cmd: string[], cwd: string): Promise<{ ok: boolean; out: string; err: string }> {
  try {
    const p = Bun.spawn(cmd, {
      cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { ok: (await p.exited) == 0, out: out.trim(), err: err.trim() };
  } catch (e) {
    // The clone went away (a test's), or the command is not there.
    return { ok: false, out: "", err: (e as Error).message };
  }
}

// ------------------------------------------------------------------ a commit's release, and GitHub's run of it

/** Whether GitHub's registry has the release of a commit of `branch` on `repo`: the deployer's own question, with no login. */
export const releasedAt = (repo: string, branch: string) => (sha: string) =>
  Effect.runPromise(
    Effect.match(releaseState(globalThis.fetch.bind(globalThis), { repo, branch }, sha), {
      onSuccess: (state): { released: boolean } | { why: string } => ({ released: state == "released" }),
      onFailure: (e) => ({ why: e.message }),
    })
  ).then((r) => {
    if ("why" in r) throw new Error(r.why);
    return r.released;
  });

/**
 * GitHub's run of the release workflow for a commit of `repo` (host/owner/name), as `gh` reads it with this machine's
 * login (`bun erga try` asks the same): the newest run for the commit, and for a run that failed, the jobs that
 * failed, from the log of its failed steps.
 */
export const ghRun =
  (repo: string, cwd = ROOT) =>
  async (sha: string): Promise<ReleaseRun> => {
    const name = /^github\.com\/(.+)$/.exec(repoName(repo))?.[1];
    if (!name) return { at: "unknown", why: `${repo} is not on GitHub` };
    const r = await spawned(
      [
        "gh",
        "api",
        `repos/${name}/actions/runs?head_sha=${sha}`,
        "--jq",
        ".workflow_runs[0] // empty | {id, status, conclusion, url: .html_url, started: .run_started_at, ended: .updated_at}",
      ],
      cwd
    );
    if (!r.ok) return { at: "unknown", why: `gh: ${(r.err || r.out).split("\n")[0] || "no answer"}` };
    if (!r.out) return { at: "none" };
    type Run = { id: number; status: string; conclusion: string | null; url: string; started: string; ended: string };
    let run: Run;
    try {
      run = JSON.parse(r.out) as Run;
    } catch {
      return { at: "unknown", why: "gh gave an answer that is not a run" };
    }
    const times = { url: run.url, started: Date.parse(run.started), ended: Date.parse(run.ended) };
    // The jobs first: the run's own status ends minutes after them (runOfJobs).
    const jobs = await spawned(
      ["gh", "api", `repos/${name}/actions/runs/${run.id}/jobs`, "--jq", "[.jobs[] | {name, status, conclusion, completed_at}]"],
      cwd
    );
    let byJobs: ReleaseRun | null = null;
    try {
      byJobs = jobs.ok ? runOfJobs({ url: run.url, started: times.started }, JSON.parse(jobs.out) as RunJob[]) : null;
    } catch {
      // Not a list of jobs: the run's own status says.
    }
    if (byJobs?.at == "passed") return byJobs;
    if (run.status != "completed") return byJobs ?? { at: "running", url: run.url, started: times.started };
    if (run.conclusion == "success") return { at: "passed", ...times };
    const log = await spawned(["gh", "run", "view", String(run.id), "-R", name, "--log-failed"], cwd);
    return { at: "failed", ...times, conclusion: run.conclusion ?? "failure", steps: log.ok ? failedSteps(log.out) : [] };
  };

/**
 * The commits of a branch that GitHub has no release of: `commits` (the branch's last ones, newest first) down to the
 * first one that has its release, each with its run (`runOf`; none: no run is asked for). A commit after that one is
 * asked nothing: an instance deploys the newest release.
 */
export async function unreleasedOf(o: {
  repo: string;
  branch: string;
  commits: string[];
  released: (sha: string) => Promise<boolean>;
  runOf?: (sha: string) => Promise<ReleaseRun>;
}): Promise<Unreleased> {
  const { repo, branch } = o;
  const waiting: string[] = [];
  let released: string | null = null;
  try {
    for (const sha of o.commits) {
      if (await o.released(sha)) {
        released = sha;
        break;
      }
      waiting.push(sha);
    }
  } catch (e) {
    return { repo, branch, waiting: [], released: null, error: (e as Error).message };
  }
  const runs = await Promise.all(waiting.map((sha) => o.runOf?.(sha) ?? ({ at: "none" } as const)));
  return { repo, branch, waiting: waiting.map((sha, i) => ({ sha, run: runs[i] })), released };
}

/** How many of a branch's last commits `bun erga status` and `bun erga merge` ask the registry about, at most. */
export const ASKED = 10;

/** The clone's own ref for a branch of a repository that an instance tracks: it keeps the branch's commits in the clone, and no push sends it. */
export const trackedRef = (repo: string, branch: string) =>
  `refs/erga/${repoName(repo)
    .replace(/[^\w.-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")}/${branch}`;

/** The origin's branches that the clone remembers, less those that GitHub no longer has (`live`; null: no answer). */
function rememberedBranches(cwd: string, live: Set<string> | null) {
  return sh(
    [
      "git",
      "for-each-ref",
      "refs/remotes/origin",
      "--format=%(refname:short)%1f%(objectname)%1f%(committerdate:unix)%1f%(subject)%1f%(authorname)",
    ],
    { cwd }
  )
    .out.split("\n")
    .filter(Boolean)
    .map((l) => l.split("\x1f"))
    .map(([ref, sha, at, subject, author]) => ({ name: ref.replace(/^origin\//, ""), sha, at: Number(at) * 1000, subject, author }))
    .filter((b) => b.name != "HEAD" && b.name != "origin" && !(PROTECTED as readonly string[]).includes(b.name))
    .filter((b) => !live || live.has(b.name));
}

/** The feature branches on GitHub: each with its place against `base` (main), and every field of a branch. */
export function branchesOf(live: Set<string> | null, cwd = ROOT, base = "origin/main") {
  return rememberedBranches(cwd, live).map((b) => {
    const [behind, ahead] = sh(["git", "rev-list", "--left-right", "--count", `${base}...origin/${b.name}`], { cwd })
      .out.split(/\s+/)
      .map(Number);
    const m = ahead ? mergeTree(base, `origin/${b.name}`, cwd) : { tree: null, conflicts: [] };
    return { ...b, ahead: ahead || 0, behind: behind || 0, ...m };
  });
}

/** The release tags, each with its commit. */
export const tagsOf = (cwd = ROOT) =>
  sh(["git", "tag", "-l", "v*", "--format=%(refname:short)%1f%(if)%(*objectname)%(then)%(*objectname)%(else)%(objectname)%(end)"], {
    cwd,
  })
    .out.split("\n")
    .filter(Boolean)
    .map((l) => {
      const [name, sha] = l.split("\x1f");
      return { name, sha };
    });

/**
 * How many commits of the branch that `e` tracks are after `version`, the commit it runs, as the clone last saw the
 * branch (no fetch). Null: the clone can't say: no commit, a repository that is not the clone's origin, a branch or a
 * commit that the clone does not have, or a commit that is not on the branch.
 */
export function behindOf(e: Pick<Entry, "repo" | "branch">, version: string | null, cwd = ROOT): number | null {
  const origin = sh(["git", "remote", "get-url", "origin"], { cwd });
  if (!version || !origin.ok || repoName(origin.out) != repoName(e.repo)) return null;
  const branch = `origin/${e.branch}`;
  if (!sh(["git", "merge-base", "--is-ancestor", version, branch], { cwd }).ok) return null;
  const n = sh(["git", "rev-list", "--count", `${version}..${branch}`], { cwd });
  return n.ok ? Number(n.out) : null;
}

/** A commit of a comparison: what a list shows of it. */
export type Compared = { sha: string; subject: string; at: number; author: string };

/**
 * What `branch` and `upstream` (two commits or refs of the clone) each have that the other lacks, newest first: `ahead`
 * only on the branch, `behind` only on the upstream. `same`: how many commits are on both as the same patch with
 * another id (a cherry-pick): they are on neither list. A merge commit is on no list. Null: the clone does not have both.
 * By git's history: a branch that took its upstream as one squashed commit stays behind by each upstream commit.
 */
export function compare(cwd: string, branch: string, upstream: string): { ahead: Compared[]; behind: Compared[]; same: number } | null {
  const r = sh(
    ["git", "log", "--left-right", "--cherry-mark", "--no-merges", "--format=%m%x1f%H%x1f%s%x1f%ct%x1f%an%x1e", `${branch}...${upstream}`],
    { cwd }
  );
  if (!r.ok) return null;
  const marks = r.out
    .split("\x1e")
    .map((x) => x.trim())
    .filter(Boolean)
    .map((x) => {
      const [mark, sha, subject, at, author] = x.split("\x1f");
      return { mark, sha, subject, at: Number(at) * 1000, author };
    });
  const side = (mark: string) => marks.filter((c) => c.mark == mark).map(({ mark: _, ...c }) => c);
  // The same patch shows one time on each side.
  return { ahead: side("<"), behind: side(">"), same: Math.ceil(side("=").length / 2) };
}

/** The clone's ref of a branch of a repository: origin's when the repository is the clone's origin, else the clone's own (trackedRef). */
const refOf = (cwd: string, repo: string, branch: string) =>
  remoteOf(cwd, repo) == "origin" ? `origin/${branch}` : trackedRef(repo, branch);

/** An instance's upstream with the two numbers, as the clone last saw both branches (no fetch). */
export function upstreamOf(e: Pick<Entry, "repo" | "branch" | "upstream">, cwd = ROOT): Instance["upstream"] {
  if (!e.upstream) return undefined;
  const c = compare(cwd, refOf(cwd, e.repo, e.branch), refOf(cwd, e.upstream.repo, e.upstream.branch));
  return { ...e.upstream, ahead: c?.ahead.length ?? null, behind: c?.behind.length ?? null };
}

/** What each registered instance runs now, and its health. */
const instancesOf = (config: Config, ask: Ask): Promise<Instance[]> =>
  Promise.all(
    config.instances.map(async (e) => {
      const a = await ask(e);
      return {
        host: e.host,
        repo: e.repo,
        branch: e.branch,
        ...a,
        behind: behindOf(e, a.version),
        ...(e.upstream ? { upstream: upstreamOf(e) } : {}),
      };
    })
  );

/** What status reads more for an instance that is behind its branch: its record of its deploys, the registry, and GitHub's runs. */
export interface BehindReads {
  record: (e: Entry) => Promise<DeployRecord>;
  released: typeof releasedAt;
  runOf: typeof ghRun;
}

/**
 * Everything `bun erga status` shows. It only reads: no fetch; GitHub's branch list leaves out the ones it deleted.
 * With `more`, an instance that is behind its branch gets its deploy record, and its branch the commits that have no
 * release; an instance at its branch's head costs no call more.
 */
export async function readState(config: Config, ask: Ask, more?: BehindReads): Promise<State> {
  const live = await githubHeads();
  const tags = tagsOf();
  const last = latestTag(tags.map((t) => t.name));
  let instances = await instancesOf(config, ask);
  const behind = more ? instances.filter((i) => i.behind) : [];
  const [records, unreleased] = await Promise.all([
    Promise.all(behind.map((i) => more!.record(config.instances.find((e) => e.host == i.host)!).catch(() => null))),
    Promise.all(
      [...new Map(behind.map((i) => [`${i.repo} ${i.branch}`, i])).values()].map(({ repo, branch }) =>
        unreleasedOf({
          repo,
          branch,
          commits: commitsOf("-n", String(ASKED), `origin/${branch}`).map((c) => c.sha),
          released: more!.released(repo, branch),
          runOf: more!.runOf(repo),
        })
      )
    ),
  ]);
  instances = instances.map((i) => (behind.includes(i) ? { ...i, deploys: records[behind.indexOf(i)] } : i));
  return stateOf({
    github: live != null,
    main: headOf("origin/main"),
    instances,
    unreleased,
    branches: branchesOf(live),
    waiting: commitsOf(...(last ? [`${last}..origin/main`] : ["-n", "50", "origin/main"])),
    log: commitsOf("-n", "20", "origin/main"),
    tags,
  });
}
