// Where the release of a commit is while an instance has none of it, as the commit's row of the Deploy page says it
// (server/admin/deploy-view.ts): pure, GitHub's answer in and the row's words, its link and its cell out.
//
// The instance knows only that GitHub has no release of the commit: its deployer asks GitHub's API nothing
// (deploy/deployer/github.ts), since GitHub allows an address 60 calls an hour with no credential, and a cloud's
// machines share theirs. So the server says it by the commit's age (releaseSays): no release yet, and failed an hour
// after the commit. A person's browser has an address of its own. For a public repository at github.com, the page's
// script (client/admin/deploy.ts) asks GitHub there for the commit's jobs, and the row then says what is true:
// the release runs (for how long), it failed (which job), it passed, or the commit has no run. Each row links to its
// run. With no answer (a private repository, GitHub's limit, no network) the row keeps the server's words and its
// link to the commit's checks at GitHub. A repository at another host has the words alone.

import { esc } from "./html";

/**
 * The jobs of the release's workflow (.github/workflows/release.yml), in its order: only publish makes the release. It
 * runs no test: the suite ran before the merge (dev/workflow/gate.ts).
 */
export const RELEASE_JOBS = ["build", "publish"];

/** How long GitHub's run of a commit has, at most: the workflow's own limits end it in 25 minutes. */
const RUN_MS = 60 * 60_000;
const MINUTE = 60_000;

/** How many rows the page asks GitHub about: the newest ones with no release. */
export const ASKED = 5;

/**
 * GitHub's run of a commit failed, as far as its age says: no release, an hour after the commit. On 2026-12-01 three
 * commits said "no release yet" for a day, and nothing said that their runs had failed.
 */
export const releaseFailed = (c: { release?: string; at: number }, now: number) => c.release == "none" && now - c.at > RUN_MS;

/** What a commit whose release failed says, on the page and in the operations. */
export const RELEASE_FAILED =
  "GitHub has no release of this commit, an hour after it: its build failed. Auto-deploy waits for a commit with a release.";

/** The public setup guide and the default source for a new instance. */
export const ERGA_GITHUB_REPO = "koomen/erga";

/** "example/erga" of "github.com/example/erga"; null: the repository is at another host. */
export const githubRepo = (repo: string) => /^github\.com\/([\w.-]+\/[\w.-]+)$/.exec(repo)?.[1] ?? null;

/** The page of a commit's runs at GitHub. */
export const checksUrl = (repo: string, sha: string) => `https://github.com/${repo}/commit/${sha}/checks`;

/** GitHub's list of a commit's jobs: public for a public repository, and open to a page of any origin. */
export const checksApi = (repo: string, sha: string) => `https://api.github.com/repos/${repo}/commits/${sha}/check-runs?per_page=100`;

/** GitHub's run of a commit's release. `url`: the run's page, or the failed job's. `since`: the start of its jobs that run now. */
export type CommitRun =
  | { at: "none" }
  | { at: "running"; since: number; url: string }
  | { at: "failed"; job: string; url: string }
  | { at: "passed"; url: string };

const text = (v: unknown) => (typeof v == "string" ? v : "");

/**
 * What GitHub's answer says (the body of checksApi: the newest job of each name); null: it is no such answer. A job
 * that failed says so at once, since publish needs build. Before publish ends well the release still runs: GitHub
 * lists publish only when build has ended.
 */
export function runOf(body: unknown): CommitRun | null {
  const list = (body as { check_runs?: unknown } | null)?.check_runs;
  if (!Array.isArray(list) || list.some((j) => typeof j?.name != "string")) return null;
  const jobs = RELEASE_JOBS.flatMap((name) => {
    const j = list.find((j) => j.name == name);
    return j
      ? [{ name, done: j.status == "completed", how: text(j.conclusion), since: Date.parse(text(j.started_at)), url: text(j.html_url) }]
      : [];
  });
  if (!jobs.length) return { at: "none" };
  const failed = jobs.find((j) => j.done && !["success", "skipped", "neutral"].includes(j.how));
  if (failed) return { at: "failed", job: failed.name, url: failed.url };
  const url = jobs[0]!.url.replace(/\/job\/\d+$/, "");
  // (A publish that was skipped is of a run before, while a job of a new run of the commit still runs.)
  const publish = jobs.every((j) => j.done) ? jobs.find((j) => j.name == "publish") : null;
  if (publish) return publish.how == "success" ? { at: "passed", url } : { at: "failed", job: publish.name, url: publish.url };
  const live = jobs.some((j) => !j.done) ? jobs.filter((j) => !j.done) : jobs;
  return { at: "running", since: Math.min(...live.map((j) => j.since).filter(Number.isFinite)), url };
}

/** What a row's cell says: its words, its tip, and its link where it has one of its own. */
export interface Says {
  text: string;
  tip: string;
  /** Red: no release comes. */
  bad?: boolean;
  /** With a spinner: it runs now. */
  spin?: boolean;
  href?: string;
}

/** "", " 3m", " 1h": how long a run runs, from its second minute. */
const ran = (ms: number) => (ms < MINUTE ? "" : ms < 60 * MINUTE ? ` ${Math.floor(ms / MINUTE)}m` : ` ${Math.floor(ms / (60 * MINUTE))}h`);

/** A row's words by GitHub's answer. */
export const runSays = (run: CommitRun, now: number): Says =>
  run.at == "running"
    ? {
        text: `release running${ran(now - run.since)}`,
        tip: "GitHub builds this commit: its release is not there yet.",
        spin: true,
        href: run.url,
      }
    : run.at == "failed"
      ? {
          text: `release failed: ${run.job}`,
          tip: `GitHub's job ${run.job} failed for this commit, so it has no release. Auto-deploy waits for a commit with a release.`,
          bad: true,
          href: run.url,
        }
      : run.at == "passed"
        ? { text: "released", tip: "GitHub released this commit. The deployer sees it at its next look.", href: run.url }
        : { text: "no release", tip: "GitHub ran no release for this commit. Auto-deploy waits for a commit with a release." };

/** A row's words with no answer of GitHub's, for a commit that has no release: by its age. */
export const releaseSays = (c: { at: number }, now: number): Says =>
  releaseFailed({ release: "none", at: c.at }, now)
    ? { text: "release failed", tip: RELEASE_FAILED, bad: true }
    : { text: "no release yet", tip: "GitHub has no release of this commit yet: its build runs." };

/**
 * The cell of a commit that no deploy takes. `ask`: its repository at GitHub ("example/erga"), its name and its time.
 * With it the words are a link, to `href` or else to the commit's checks, and carry what the page's script asks
 * GitHub with.
 */
export function releaseCell(says: Says, ask?: { repo: string; sha: string; at: number }): string {
  const cls = `dep wait${says.bad ? " bad" : ""}`;
  const words = `${says.spin ? '<i class="spin" aria-hidden="true"></i>' : ""}${esc(says.text)}`;
  const inner = ask
    ? `<a class="${cls}" href="${esc(says.href ?? checksUrl(ask.repo, ask.sha))}" target="_blank" rel="noopener" data-release="${esc(ask.repo)}" data-sha="${esc(ask.sha)}" data-at="${ask.at}">${words}</a>`
    : `<span class="${cls}">${words}</span>`;
  return `<span class="deps" title="${esc(says.tip)}">${inner}</span>`;
}

/**
 * How long the page waits before it asks GitHub about a commit again. `age`: the commit's. A minute while its
 * release can change soon: it runs, or the commit is young and its run did not fail. Else 10 minutes, as with no
 * answer (null): GitHub's limit is 60 calls an hour.
 */
export const askAgain = (run: CommitRun | null, age: number) =>
  run && (run.at == "running" || (run.at != "failed" && age < RUN_MS)) ? MINUTE : 10 * MINUTE;
