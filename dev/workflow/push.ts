// `bun erga push`: the one command before a push. It formats the lines the branch changed, builds the inline code's
// file again, runs the quick check (dev/check.ts: the format, the lint, the types, the unit tests that the change
// reaches and the rules' tests, each to its end), and pushes the branch to GitHub only when it passes. The commit it pushes is the
// commit it checked: a change that no commit has stops it before the check. A push deploys nothing.
//
// It runs no browser test and not the suite. The suite (bun run test) runs one time for a change: the gate's run
// (gate.ts, test-run.ts: `bun erga test <branch>`), on the tree that `bun erga merge` puts on main. Until 2026-12-01
// each push ran it too, outside the gate's lock: the same code ran 4 or 5 times, each run one more chance of a flake.

import { branchRefusal } from "../../deploy/cli/flow";
import { sh } from "../../deploy/root";

/** Runs one step's command in the checkout: whether it passed, and all it printed. */
export type Run = (cmd: string[]) => { ok: boolean; out: string };

const FORMAT = ["node_modules/.bin/biome", "format", "--write", "."];
const BUILD = ["bun", "client/build.ts", "--inline"];
const CHECK = ["bun", "dev/check.ts", "--no-limit"];

/** Pushes the branch of the checkout at `root`. The result: the commit pushed. An error says what stopped it, and what to do next. */
export function pushBranch(o: { root: string; log: (line: string) => void; run?: Run }): string {
  const at = (cmd: string[], env?: Record<string, string | undefined>) => sh(cmd, { cwd: o.root, ...(env ? { env } : {}) });
  // Both of its outputs as one, in the order they came: the check's steps print to the two.
  const run: Run =
    o.run ??
    ((cmd) =>
      at(
        ["sh", "-c", 'exec "$@" 2>&1', "sh", ...cmd],
        cmd === CHECK ? { ...process.env, ERGA_BUILT: "1", ERGA_FORMATTED: "1" } : undefined
      ));
  const stop = (what: string, next?: string): never => {
    throw new Error(next ? `${what} ${next}` : what);
  };
  const head = at(["git", "symbolic-ref", "--quiet", "--short", "HEAD"]);
  const branch = head.ok ? head.out : null;
  const no = branchRefusal(branch);
  if (no) stop(no);

  for (const [name, cmd] of [
    ["format", FORMAT],
    ["build", BUILD],
  ] as const) {
    const r = run(cmd);
    if (r.out) for (const l of r.out.split("\n")) o.log(`      ${l}`);
    if (!r.ok) stop(`${cmd.join(" ")} failed.`, "Fix what it names, then: bun erga push");
    o.log(`PASS  ${name}: ${cmd.join(" ")}`);
  }

  // The check runs on the files; the push sends the commit. They must be the same.
  const loose = at(["git", "status", "--porcelain"]).out;
  if (loose) {
    for (const l of loose.split("\n")) o.log(`      ${l}`);
    stop("These files have changes that no commit has, so the check would not check the commit.", "Commit them, then: bun erga push");
  }
  const sha = at(["git", "rev-parse", "HEAD"]).out;
  // A link to the installed packages in a commit (git add -A takes it) fails `bun install` in every deploy.
  const links = at(["git", "ls-tree", "-r", "HEAD"])
    .out.split("\n")
    .filter((l) => l.startsWith("120000 "))
    .map((l) => l.split("\t")[1])
    .filter((f) => /(^|\/)node_modules$/.test(f));
  if (links.length)
    stop(
      `The commit has a link to the installed packages (${links.join(", ")}): every deploy would fail at bun install.`,
      "Take it out (git rm --cached <path>), commit, then: bun erga push"
    );

  const c = run(CHECK);
  if (c.out) for (const l of c.out.split("\n")) o.log(`      ${l}`);
  if (!c.ok) stop("The quick check failed. Nothing is pushed.", "Fix what it names, commit, then: bun erga push");
  o.log(`PASS  check: ${CHECK.join(" ")}`);

  // With the lease, an amended or rebased branch replaces its own earlier push, and nothing that this checkout has not seen.
  const p = at(["git", "push", "--quiet", "--force-with-lease", "origin", `${sha}:refs/heads/${branch}`]);
  if (!p.ok) stop(`git push failed: ${p.err || p.out}`);
  o.log(`PASS  Pushed ${branch} at ${sha.slice(0, 12)} to GitHub. A push deploys nothing.`);
  o.log(`NEXT  The suite runs one time, on the branch's merge onto main: bun erga test ${branch}`);
  return sha;
}
