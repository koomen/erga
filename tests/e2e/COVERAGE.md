# The suite: what it covers

One suite: `bun run test`. It has 60 seconds on the Mac Studio (16 cores): the format check, the lint, the typecheck,
the unit tests and the browser tests run at the same time, and one run at a time has the machine (dev/turn.ts).
The unit tests have the gate model's check among them (dev/machines/gate/model/: the model's table against the gate's
code over every situation, one known failure for each listed bug, and the nine inputs against the table): three files
in every run, about 8 s each by themselves (dev/unit.ts, MODEL). The inputs' agreement is 30 s of one core, so it uses
a thread for each of the 8 deployments. Measured beside the rest, on a busy machine (each of the three took 42 s
there): the unit tests take 43 to 45 s with them and 34 to 35 s without, and the run 50 to 52 s against 50 s (the
browser tests are its longest step).

A browser test is a **journey**: one user path on one page, with its checks as steps (`journey`,
tests/e2e/helpers/fixtures.ts). A page load costs 300 to 500 ms; a step with keys only costs 10 to 60 ms. So a check is a
step of a journey before it is a test with a page of its own. Each journey file has a budget: its test time in
seconds: the median of the gate's runs, plus 10%, to the half second above (2026-12-11 11Z, 17Z and 19Z, the last 20 gates: 326 s
of test time in all, 316 s at 11Z; X1's is below). The stillness law's two pictures take 630 ms for each history
(tests/e2e/viewer/frames.ts): 1.3 s of canvas's time, 1.9 s each of panels' and open's. `bun run test`
names each file that is over its budget, `bun erga test` says so in a WARN line, and the run fails when it takes more
than 60 seconds.

Each journey file says its id, its budget and the risk it covers in its opening comment (`// E1, budget 15 s
(tests/e2e/budget.ts). The risk it covers: …`), and a change of its budget says why there too (the reasons before
2026-12-14 are in this file's history: `git log -p tests/e2e/COVERAGE.md`): a branch that changes a journey changes
no file that every branch changes (this file's table of them all was edited by nearly every branch, and each such
edit made the next merge's gate run again). tests/unit/dev/suite.test.ts holds every file to a budget, and their sum
to the suite's whole budget (TOTAL_S, tests/e2e/budget.ts; 412.5 s on 2026-12-14).

Measured (2026-11-10, 10 runs with no failure): 436 browser tests in 28 files, 186 s of test time, 35 to 36 s for the
whole run with the 1,100 unit tests beside them. Before: 861 browser tests in 282 files, 5 to 11 minutes.

Measured again (2026-11-21): 464 browser tests in 28 files, 1,693 unit tests in 233 files. The gate's run (`bun erga
test`: a new folder, the install, the suite) took 51 to 60 s in 45 runs, and its suite 47 to 54 s: the unit tests were
the longest step (46 to 51 s), then the browser tests (41 to 46 s). Four causes, each one gone now: 3 runs of the gate
took 40 to 41 s (the suite 39 to 40 s: the browser tests 36 to 37 s, the unit tests 22 s). Over their budget then:
page-model by 0.1 to 0.3 s in each run, and S1 by 1.6 s in one (its step for a network drop waits 3 s when the page
asked for its build less than 3 s before: client/live/release-state.ts, MIN_GAP_MS).

1. The gate's folder was in the Mac's own temp folder, which held 352,000 entries: each bun process in a folder under
   it reads that list first (deploy/root.ts, scratchRoot). The unit tests took 33 s there and 15 s in a folder
   elsewhere, and 4 to 10 journeys were over their budget in each run. Now the folder is in /private/tmp, and so is the
   temp folder of each run (TMPDIR, tests/e2e/run.ts), which goes at the run's end: a run leaves nothing.
2. The 18 unit files that read the release were one process, 30 s alone. Now the release is built one time, and each
   file is a process of its own (dev/unit.ts): the longest takes 11 s.
3. Each unit file built the inline code again, 0.17 s for each of the 233. Now only the run does (ERGA_BUILT).
4. The gate's install ran the packages' scripts, 3 s (workerd's check of its binary). Now it runs none.

The suite runs on this machine only, one time for a change: the gate's run, on the tree that the merge puts on main
(`bun erga test <branch>`, dev/workflow/test-run.ts). No push runs it, and GitHub runs no test (its workflow builds and
publishes the release). Until 2026-12-01 GitHub ran the suite again for each commit of main, on Linux with 4 cores, one
journey at a time, in about 290 s: 8 of its last 40 runs failed (2026-11-28 to 2026-12-01), each one in the suite's
step and none in the build or the publish, and a failed run left main's commit with no release. A machine with fewer than 16 cores still has no time limit (tests/e2e/run.ts) and the largest time factor for
every wait (tests/e2e/helpers/cores.ts, timeFactor), and a journey holds on Linux too: it presses the system's own keys
(Control where a Mac has ⌘ or Option), and it waits for the state its next step needs.

The browser has a process for each site, as a person's browser has (tests/e2e/helpers/engine.ts). Measured beside the same
suite without it (2026-11-13, 4 runs of each in turn, on a busy machine): 216 s of test time with it and 208 s
without; the whole run took 37 s and 36 s.

The rules:

1. A new check goes into a journey as a step or as a line of a step, inside the file's budget. When the budget is
   full, the new check takes the place of a weaker one.
2. A check of logic that needs no page is a unit test (tests/): the editor's rules, access rules, state machines.
3. A test that reproduces a bug is a tool of its task. Before the push it becomes a step, a unit case, or it goes.
4. All files run on one kind of server (`servers.main()`), which a worker starts one time. A file that needs other
   settings, or a restart, starts a server of its own (`servers.of`), and pays for it from its budget.
5. No fixed pause: a step waits for a state (`expect.poll`, `until`, `ed.shows`). tests/rules/test-habits.test.ts holds it.
