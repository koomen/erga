// `bun erga review`: the prompt for a second reader before the push. A fresh agent that saw none of the work gets the
// branch's whole diff from where it left origin/main, its commits' messages, the laws that the changed files must keep
// (bun erga laws), and three questions; it answers and changes nothing. The prompt goes to stdout, and nothing else
// does, so any agent's command line can read it:
//
//   bun erga review | claude -p
//   bun erga review | codex exec
//
// It names no model and runs no agent itself. A change that no commit has is not in the diff: the push checks the
// commit, and so does the reader (a note on stderr says which files were left out).

import { sh } from "../../deploy/root";
import { lawsOf, lawsText, scanOracles } from "../oracles/map";

/** The three questions, each answered with places and the smallest fix. */
const QUESTIONS = [
  "Is each new behaviour tested once: none untested, none tested twice?",
  "Is any part unneeded: a line, a file, an option, an abstraction or a test that the change works without?",
  "Is anything wrong, or already written elsewhere in the repository (search for it before you answer)?",
];

/** The reviewer's prompt for a branch: its commits' messages (oldest first) and its diff. */
function reviewPrompt(o: { branch: string; base: string; commits: string[]; laws: string; diff: string }): string {
  return [
    `You review a change to this repository that you have not seen being made: the branch ${o.branch}, from ${o.base.slice(0, 12)} on origin/main. Read AGENTS.md first: its rules are the bar. Read any file you need; change none.`,
    "",
    'Answer three questions. For each finding give file:line, what is wrong, and the smallest fix. Say "none" where there is none; do not pad.',
    ...QUESTIONS.map((q, i) => `${i + 1}. ${q}`),
    "",
    `The commits (${o.commits.length}):`,
    ...o.commits.map((c) => `- ${c}`),
    "",
    ...(o.laws ? ["The laws that the changed files must keep (bun erga laws):", o.laws, ""] : []),
    "The whole diff:",
    "```diff",
    o.diff,
    "```",
    "",
  ].join("\n");
}

/** The prompt for the checkout at `root`, and the files (names) with changes that no commit has. An error says what stopped it. */
export function reviewOf(root: string): { prompt: string; uncommitted: string[] } {
  const git = (...args: string[]) => {
    const r = sh(["git", ...args], { cwd: root });
    if (!r.ok) throw new Error(`git ${args.join(" ")} failed: ${r.err}`);
    return r.out;
  };
  const branch = git("rev-parse", "--abbrev-ref", "HEAD");
  const base = git("merge-base", "HEAD", "origin/main");
  const commits = git("log", "--reverse", "--format=%h %s", `${base}..HEAD`).split("\n").filter(Boolean);
  if (!commits.length) throw new Error(`${branch} has no commit that origin/main has not: there is nothing to review.`);
  const diff = git("diff", "--no-color", "--no-ext-diff", base, "HEAD");
  const changed = git("diff", "--name-only", base, "HEAD").split("\n").filter(Boolean);
  const laws = lawsText(lawsOf(changed, scanOracles(root).oracles).filter((f) => f.laws.length));
  const uncommitted = [git("diff", "--name-only", "HEAD"), git("ls-files", "--others", "--exclude-standard")]
    .join("\n")
    .split("\n")
    .filter(Boolean);
  return { prompt: reviewPrompt({ branch, base, commits, laws, diff }), uncommitted };
}
