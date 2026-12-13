// `bun erga review` (dev/workflow/review.ts): the prompt for a second reader before the push, in a clone of a bare
// origin. It holds the three questions, the branch's commits and its whole diff from where it left origin/main (not
// what main got since), and the laws that the changed files must keep (bun erga laws); a change that no commit has is
// left out and named; a branch with nothing new has nothing to review; a git command that fails stops it with git's
// words.

import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { reviewOf } from "../../../dev/workflow/review";
import { commit, gitWorld, sh } from "../../helpers/git-world.ts";

test("the prompt has the three questions, the branch's commits and its diff from where it left origin/main", () => {
  const { clone, base } = gitWorld("erga-review-");
  sh(clone, "git", "switch", "--quiet", "-c", "task");
  commit(clone, "b.ts", "export const b = 1;\n");
  commit(clone, "a.txt", "changed\n");
  // (main moves on after the branch left it: not the branch's change.)
  sh(clone, "git", "switch", "--quiet", "main");
  commit(clone, "m.ts", "main's own\n");
  sh(clone, "git", "push", "--quiet", "origin", "main");
  sh(clone, "git", "switch", "--quiet", "task");
  sh(clone, "git", "fetch", "--quiet", "origin");
  const { prompt, uncommitted } = reviewOf(clone);
  expect(prompt).toContain("1. Is each new behaviour tested once: none untested, none tested twice?");
  expect(prompt).toContain("2. Is any part unneeded: a line, a file, an option, an abstraction or a test that the change works without?");
  expect(prompt).toContain("3. Is anything wrong, or already written elsewhere in the repository (search for it before you answer)?");
  expect(prompt).toContain(`the branch task, from ${base.slice(0, 12)} on origin/main`);
  expect(prompt).toMatch(/The commits \(2\):\n- \w+ export const b = 1;\n- \w+ changed\n/);
  expect(prompt).toContain("+export const b = 1;");
  expect(prompt).toContain("+changed");
  expect(prompt).not.toContain("main's own");
  expect(prompt).not.toContain("must keep");
  expect(uncommitted).toEqual([]);
});

test("the prompt has the laws that the changed files must keep, and there names no other file", () => {
  const { clone } = gitWorld("erga-review-");
  mkdirSync(join(clone, "dev/oracles/s"), { recursive: true });
  commit(
    clone,
    "dev/oracles/s/s.oracle.test.ts",
    'defineOracle({ id: "s.b", owns: ["b.ts", "kept.ts"], law: { id: "b-is-one", statement: "b is one.", authority: "b.ts" } });\n'
  );
  commit(clone, "kept.ts", "export const kept = 1;\n");
  sh(clone, "git", "push", "--quiet", "origin", "main");
  sh(clone, "git", "switch", "--quiet", "-c", "task");
  commit(clone, "b.ts", "export const b = 1;\n");
  commit(clone, "a.txt", "changed\n");
  const { prompt } = reviewOf(clone);
  expect(prompt).toContain(
    "The laws that the changed files must keep (bun erga laws):\nb.ts must keep 1 law:\n- b-is-one (dev/oracles/s/s.oracle.test.ts): b is one.\n\nThe whole diff:"
  );
});

test("a change that no commit has is not in the prompt, and is named: a changed file's and a new one's", () => {
  const { clone } = gitWorld("erga-review-");
  sh(clone, "git", "switch", "--quiet", "-c", "task");
  commit(clone, "b.ts", "one\n");
  writeFileSync(join(clone, "a.txt"), "loose change\n");
  writeFileSync(join(clone, "c.ts"), "loose file\n");
  const { prompt, uncommitted } = reviewOf(clone);
  expect(prompt).not.toContain("loose");
  expect(uncommitted).toEqual(["a.txt", "c.ts"]);
});

test("a branch with no commit beyond origin/main has nothing to review", () => {
  const { clone } = gitWorld("erga-review-");
  expect(() => reviewOf(clone)).toThrow("there is nothing to review");
});

test("a git command that fails stops the review and says which, not an empty prompt", () => {
  const { clone } = gitWorld("erga-review-");
  sh(clone, "git", "switch", "--quiet", "-c", "task");
  commit(clone, "b.ts", "one\n");
  // (No origin/main: the merge base can't be found.)
  sh(clone, "git", "update-ref", "-d", "refs/remotes/origin/main");
  expect(() => reviewOf(clone)).toThrow(/^git merge-base HEAD origin\/main failed: /);
});
