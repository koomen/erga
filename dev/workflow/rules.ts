// What `bun erga push`, `merge` and `try`, and the pre-push hook, decide of a branch: when each must stop, and the
// message of a squashed merge. Pure: no network, no git, no files.

import type { Commit } from "../../deploy/cli/flow";

/** The branches that `bun erga` moves: main (merge) and verify (try). */
export const PROTECTED = ["main", "verify"] as const;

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
