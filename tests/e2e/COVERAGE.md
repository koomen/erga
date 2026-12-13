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
than 60 seconds. tests/unit/dev/suite.test.ts holds this map to the files: a file with no row fails, and the budgets sum
<<<<<<< HEAD
to 400.5 seconds at most (398.5 until T8's steps for a frame as an object: its selection, handles, size menu, keys, drag, Delete under More with Undo, a row's menu and the dock for a finger, 2026-12-13; 396.5 until T4's step for what Typst says is wrong, on its block and in Erga's card, 1.5 to 1.6 s, 2026-12-13; 395.5 until T7's steps for undo of rows beside an agent's edits, and for selections, fill, copy and paste on a plain server, 2026-12-13; 392 until T8's steps for a board's bar, its names of one line, its cut mocks, a row with no frame and a finger's caret over the strip of keys, 2026-12-13; 391.5 until T5's steps for the keys pressed in the viewer, undo with no caret, and a stop that holds too much, 3.1 to 3.3 s, 2026-12-13; 391 until A6, the journey of a members-only server's first sign-in, 2026-12-13; 389.5 until V4's step for the breadcrumbs on a page with a hash route and CSS against everything, and two reloads in the editor, 1 to 1.3 s, 2026-12-13; 387 until V4's step for the controls' labels over busy text, light and dark, 2026-12-13; 384 until S3's step for a page's file that waits for a busy tab's port, 2.8 s: the pages' worker's first wait is 2.5 s, 2026-12-13; 383.5 until C1's step for the keys after a comment is sent, 2026-12-13; 382.5 until G1's and E6's steps for the question before a new conversation, 2026-12-13; 379.5 until C5, the journey of where the comments' cards stand and what closes a box, 2026-12-13; 381 until Watch Mode and its step, 1.2 to 1.9 s, left E1, 2026-12-13; 378 until V3's journeys of a zoom and a slow start had files of their own, 2026-12-13; 377 until T1's step for the admins' standard templates, 2026-12-13; 374 until C3, the journey of @agent typed in a page's text, 2026-12-13; 370 until the zoom's Fit, its journey of its own and its step in T4, 2026-12-13; 369 until T4's zoom step held its cost, 2026-12-13, 367.5 until T4's steps for the agent's panel over a zoomed paper, 2026-12-12, 366 until T4's steps for the zoom of a paper, 2026-12-12, 364 until Watch Mode in E1, 2026-12-12, 362.5 until T8, the Design Board's journey, 2026-12-11; 360 until 2026-12-11 19Z: G1's steps for a long thread's place and the agent service's pane
=======
to 399.5 seconds at most (398.5 until T7's steps for a table's sort, filter, freeze and find, 1 s, 2026-12-13; 396.5 until T4's step for what Typst says is wrong, on its block and in Erga's card, 1.5 to 1.6 s, 2026-12-13; 395.5 until T7's steps for undo of rows beside an agent's edits, and for selections, fill, copy and paste on a plain server, 2026-12-13; 392 until T8's steps for a board's bar, its names of one line, its cut mocks, a row with no frame and a finger's caret over the strip of keys, 2026-12-13; 391.5 until T5's steps for the keys pressed in the viewer, undo with no caret, and a stop that holds too much, 3.1 to 3.3 s, 2026-12-13; 391 until A6, the journey of a members-only server's first sign-in, 2026-12-13; 389.5 until V4's step for the breadcrumbs on a page with a hash route and CSS against everything, and two reloads in the editor, 1 to 1.3 s, 2026-12-13; 387 until V4's step for the controls' labels over busy text, light and dark, 2026-12-13; 384 until S3's step for a page's file that waits for a busy tab's port, 2.8 s: the pages' worker's first wait is 2.5 s, 2026-12-13; 383.5 until C1's step for the keys after a comment is sent, 2026-12-13; 382.5 until G1's and E6's steps for the question before a new conversation, 2026-12-13; 379.5 until C5, the journey of where the comments' cards stand and what closes a box, 2026-12-13; 381 until Watch Mode and its step, 1.2 to 1.9 s, left E1, 2026-12-13; 378 until V3's journeys of a zoom and a slow start had files of their own, 2026-12-13; 377 until T1's step for the admins' standard templates, 2026-12-13; 374 until C3, the journey of @agent typed in a page's text, 2026-12-13; 370 until the zoom's Fit, its journey of its own and its step in T4, 2026-12-13; 369 until T4's zoom step held its cost, 2026-12-13, 367.5 until T4's steps for the agent's panel over a zoomed paper, 2026-12-12, 366 until T4's steps for the zoom of a paper, 2026-12-12, 364 until Watch Mode in E1, 2026-12-12, 362.5 until T8, the Design Board's journey, 2026-12-11; 360 until 2026-12-11 19Z: G1's steps for a long thread's place and the agent service's pane
>>>>>>> 095fea9ce (Spreadsheet: frozen rows and columns, sort of whole rows, a filter in the address, find and replace)
took its median to 30.7 s; the browser tests' step then took 52 to 56 s of the 60).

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
without; the whole run took 37 s and 36 s. V2's budget is 11 since its step for a second change in a row: the viewer
loads a page again 2 s after the last time at the earliest, and the step waits for that (8.4 s at most in 13 runs).
S3's budget is 9 since the save mark: its first step types for longer than the 2 s that an edit has to reach the server
(shared/browser/unsaved.ts, GRACE_MS), 1 s more than before (7.8 s alone in 3 runs).
G1's budget is 16 since its step for the panel, open or closed on each document: it loads seven pages (1.1 s alone).
A4's budget is 8 since its Deploy step: the page asks the server again each second while a job runs or an ask waits, and
the step waits for that one time (1.4 s of 6.4 s alone).
T5's budget of 4 (the Canvas Slides template: two pages, one flight of the camera at its real speed, 2.3 to 2.7 s) came
from D1 and R1, 2 each (2026-11-29): on a busy machine D1 took 10 s of its 14, and R1 9.1 s of its 13.
A4's budget is 9 since its editor step sends a feedback through the agent, with the page's context: keys in the page,
then one turn of the agent (0.5 s). A3's budget is 9 since its step for `bun erga feedback`: the command's sign-in
loads the approval page three times (0.5 s).
T4's budget of 2.5 comes from G2, which is 18.5 since the Typst template (2026-11-29): G2 took 13.8 s in a whole
run on a busy machine, and T4 took 1.7 s alone and 2.7 s in that run (three loads of the Typst engine).
T7's budget of 2 comes from Y3 (3), E4 (4.5) and X1 (5.5) (2026-11-29): T7 took 0.9 s alone (three steps: a new
spreadsheet in the editor, a reader's load, the page on a plain server) and 1.9 s in a whole run on a busy machine, where
Y3 took 2.2 s, E4 3.2 s and X1 3.9 s. It is 3 since its steps for undo of rows (three edits of an agent between the
person's steps) and for the keys of selections, fill, copy and paste (2026-12-13): 2.2 s alone on a busy machine, where
it took 1.6 s before. It is 4 since its steps for a table (a header's arrow that sorts and filters, a frozen row, find
and replace; an agent's freeze and Erga's find key, 2026-12-13): 3.3 s alone, where it took 2.5 s before.
V2's budget is 12 since its step for the agent pane's grip in the viewer (2026-11-30): a drag of its edge with the
places of the pane, the document and the breadcrumbs' bar on every frame, a load again, and the way into the editor
(0.75 s alone). The second comes from D1 (11), which took 8.9 s of its 12 in a whole run on a busy machine.
G2's budget is 18.5 since its step for agent save checks, flicker hold, and runtime problem routing (2026-12-08): it
waits out the real 3 s hold for a persistent syntax breakage in the browser and bridge (~4 s alone).
V5 (4.5) and V6 (3.5) are two journeys that V3 held, moved for the suite's time too (2026-12-13): V3 then ended the
gate's browser step, 12.5 s of its 10 from about 45 s on. Alone on a busy machine: V3 4.8 s, V5 4.5 s and V6 3.2 s.
V3 is 5 (from 10), and the whole budget 377 (from 374): V3 was 2.5 s over its budget in the gate already.
V4's budget of 5.5 (2026-12-13) is for five steps that V1 held (the grip, the bars of a reader and of someone signed
out, a deck's and a page's crumbs, Connect an agent on the app's pages), moved for the suite's time: the gate runs a file
in one worker, the files in the order of their names, and V1, the last one, ended every gate's browser step (12 s, from
about 46 s on). Alone on a busy machine: V1 15.4 s before, 7.7 s and V4 6.0 s after; the gate's runs take about 0.8 of
that. V1 is 7 (from 12.5).
V3's budget is 10 since the zoom's journey (2026-12-12), which V1 held, moved when reader.e2e.ts reached the size limit
again with the zoom's Fit: 8.7 s in the gate's run, and V1 11 s there (12.5 from 13.5). T4's is 8 (from 7) since Fit beside the
agent's panel (6.1 s there). V3's budget was 6 since its step for a page's name on a phone (0.3 to 0.5 s: a page load, its pages, a load of the
tab): from E1 (15, 13.3 s in the gate's run of 2026-12-11).
V3's budget of 3.5 (2026-12-08) is for two journeys that V1 held, moved when reader.e2e.ts reached the size limit: the
editor's on and off in the tab's history (1.7 s alone: a page load of its own, the editor, then Back and Forward, each
a load of the frame) and the band (1.5 s alone). It comes from V1 (8: 7.3 to 7.4 s alone without them), R1 (10: 8.8 to
9.6 s in 27 of the gate's runs), T5 (3.5: 3.2 s at most there), E4 (4: 3.7 s at most) and X1 (5: 4.9 s at most).
A5's budget of 6 (2026-12-10) is for the Access page's journey, which A2 held, moved when share.e2e.ts reached the
size limit; A2 keeps 3 of its 9. Alone on a busy machine, in 6 runs: A2 3.6 to 4.4 s and A5 7.6 to 8.4 s (it starts
a server of its own), against 11.5 to 12.1 s for the one file before.
G1's budget is 29 (2026-12-11) since two steps: a file attached after a release's reload, and the agent service's
changed setting on an open page with the admin's test of the connection (one page load; 1.2 s alone). It took 28.7 s
in the gate's one run with both; 23.8 to 25.8 s in five runs with neither, 25.5 and 26.2 s with the second alone.
G1's budget is 34.5 and E6's 11.5 (2026-12-13) since their steps for the question before a new conversation: the +
at a phone's width (G1) and in the editor (E6), 0.2 to 0.3 s each, and the service menu's row (G1: one menu, one click).
S4's budget is 14.5 (2026-12-11) since its steps for the release's files (a chunk, the agent panel's script, the
offline copy): each loads the tab and waits for it to load again, 2.7 to 3.1 s. It took 12.5 to 13.1 s in the gate's
last 9 runs (median 12.9).
X1's budget is 8 (2026-12-11) since its journeys' check that a page's word that a file of Erga's didn't load
(hostile.ts says it as it loads) doesn't load the tab again: each waits by the clock past the while a tab that took
the word would have reloaded. It took 7.2 s in the gate's run with it (3.9 to 4.1 s before).
T4's budget is 4.5 (2026-12-12) since its steps for the document's zoom of a paper: the keys, the level's menu and
⌘0 with the paper's size and layout at each level, a click and a key at 150%, and a narrow window for the reader
(the zoom's step 0.9 s, the reader's 0.3 s; T4 took 3.9 s alone with them). The 1.5 s are new: the budgets' sum is
367.5.
T4's budget is 6 (2026-12-12, later) since the zoom's step also opens the agent's panel over the paper at 125%, zooms
beside it and closes it, types at the start of a block at 200% and goes side by side: faults in the viewer's part for
the panel, in the caret that brings the page across and in the column that the paper names passed every test before
(the zoom's step 2.1 s; T4 took 4.9 s alone). The 1.5 s are new: the budgets' sum is 369.
T4's budget is 7 (2026-12-13) since a zoom step's cost is held exactly (tests/e2e/helpers/cost.ts): the journey
waits for a quiet page and reads Chromium's trace, about 0.4 s (T4 took 6.4 s in the gate). The 1 s is new: the
budgets' sum is 370.
C3 is new (2026-12-13): "@agent" typed in a page's text, with a page load of its own (C1's page has threads that
its steps count, and no agent of the person's own connected). Its budget is 3.
T1's budget is 11 (2026-12-13) since its first step also goes through the admins' standard templates (Admin ›
Documents): a built-in one off and on again, a document added after the question and one refusal, then New's dialog
with that list (the step 1.8 s; T1 took 9.9 s in the gate, 8.7 s before). The 1 s is new: the budgets' sum is 378.

The rules:

1. A new check goes into a journey as a step or as a line of a step, inside the file's budget. When the budget is
   full, the new check takes the place of a weaker one.
2. A check of logic that needs no page is a unit test (tests/): the editor's rules, access rules, state machines.
3. A test that reproduces a bug is a tool of its task. Before the push it becomes a step, a unit case, or it goes.
4. All files run on one kind of server (`servers.main()`), which a worker starts one time. A file that needs other
   settings, or a restart, starts a server of its own (`servers.of`), and pays for it from its budget.
5. No fixed pause: a step waits for a state (`expect.poll`, `until`, `ed.shows`). tests/rules/test-habits.test.ts holds it.

| Id | Journey file | The risk it covers | Budget (s) |
|---|---|---|---|
| E1 | `tests/e2e/editor/typing.e2e.ts` | Typed or dictated text is lost (a release reloads the tab mid-sentence), lands in the wrong place, or the page, the source and the file on disk differ. Undo does not give the text back. After keys, the page is not the page that its file renders, in elements, boxes or pixels (one seed; many: tests/e2e/live/keys.e2e.ts, by name). What a key styles and lays out in the page differs from the counts the journey holds, or it sends the room more bytes (tests/e2e/helpers/cost.ts). | 15 |
| E2 | `tests/e2e/editor/lists.e2e.ts` | A list breaks under Enter, Tab, Shift+Tab or Backspace; the focus leaves the editor on Tab. On a phone, which has no Tab and no ⌘Z, an item cannot be nested or an edit undone. | 5 |
| E3 | `tests/e2e/editor/caret.e2e.ts` | The caret is drawn in the wrong place or skips text; a selection by keys or mouse takes the wrong range. | 16 |
| E4 | `tests/e2e/editor/clipboard.e2e.ts` | A paste brings styles or scripts in, or loses the formatting (a spreadsheet's cells come as loose lines); a copy leaves Erga broken outside. | 3.5 |
| E5 | `tests/e2e/editor/format.e2e.ts` | The format bar, the link bar, a Markdown shortcut or the slash menu changes the wrong text. | 9.5 |
| E6 | `tests/e2e/editor/steady.e2e.ts` | Keys are lost while the page renders again; a browser extension, broken HTML or an edit on disk corrupts the document; a key typed in a page that waits for an agent's turn to end goes into the file away from the caret. In the editor, Esc at the question before a new conversation fades the controls and leaves the question. | 11.5 |
| E7 | `tests/e2e/editor/drops.e2e.ts` | A dropped or pasted file shows late, moves the text, or fails with no fix; an agent's file on its way shows no box of its size; a picture's description box saves on Esc, or loses the Enter. | 6 |
| S1 | `tests/e2e/shell/open.e2e.ts` | The editor does not open, opens twice, flashes, loads again by itself, or loses its place after a reload, a page switch, the pencil or a slow start. The pencil waits for the room again; a person who views shows in the room. || 20 |
| S2 | `tests/e2e/shell/panels.e2e.ts` | A panel or a bar covers the text, or a control is out of reach on a phone or at a zoom. A pinch moves the page from under the pointer; a zoomed page has an edge out of reach; the browser's own zoom of the window has no way back. A page with no editor of its own does not get the text editor, or gets it twice when it names it itself; Erga's inline scripts in a page are more than one. | 13 |
| S3 | `tests/e2e/shell/offline.e2e.ts` | Edits made offline (a new title too) are lost or doubled, or the save mark does not say that they are not saved; a signed-out tab keeps writing, or asks the server on with no word; a kept page with a refused pass stays blank; a page's files are refused while its tab is busy. | 11 |
| S4 | `tests/e2e/shell/release.e2e.ts` | A release while a tab is open shows an alert for the editor's files of the release before instead of loading the tab again; offline, a file the browser didn't keep loads the tab again and again; a chunk of the editor's that doesn't load on the server's own release (a release rolling out) is the page's problem with "Fix with agent", and the editor stays dead until the tab loads again by hand; the agent panel's script that doesn't load leaves the panel dead, silently; live.js that doesn't load (a chunk it shares with the viewer's) leaves nothing to load the tab again. The editor's scripts before it takes typing pass the size the journey holds (16 KB above main's), or are 1 KB or more under that room and the limit stays. | 14.5 |
| Y1 | `tests/e2e/sync/two-people.e2e.ts` | Two people lose or double text; they end with different documents; undo takes the other person's text. A block that someone else adds before another one shows wrong in an open tab, or not at all. | 10 |
| Y2 | `tests/e2e/sync/restart.e2e.ts` | A deploy or a crash loses edits, doubles the document, or loses pages; in a document that nobody has open, it loses a folder or an agent's edit that the server answered for. A tab that loads again while the server is down fails, though the browser has a copy of its page; or it opens, and loads again by itself after the server is back. | 10 |
| Y3 | `tests/e2e/sync/bad-input.e2e.ts` | Bad bytes, a storm of sockets or a huge paste stops the server or reaches other files. | 3.5 |
| G1 | `tests/e2e/agent/turn.e2e.ts` | The agent's turn is not shown, cannot be undone, or acts without the person's Approve. The agent's steps do not show as they come, do not fold behind their line when the reply lands, or cannot be opened; a line has no time. A sent message shows nothing until the model's first word. A file attached comes back twice when the tab loads again. An answer's Markdown shows as written, a heading is larger than the text, or an address that is no web page is a link. A document's panel shows another page's thread, or opens or closes because of another page. The + (or the service menu's New conversation) ends a conversation with messages without asking, the question is not a dialog in the middle of the dimmed pane, the pane behind it takes a click or Tab leaves the dialog, Cancel, Esc or a click on the dimmed pane ends the conversation or closes the pane, an empty one asks, or the question says wrongly whether the old one can be opened again. A message half typed for one session (a document's thread, a connected agent's) shows in another one's box, or is not there in a second tab of its own. A reader's page loaded again shows the pane at its thread's first line, not at its end or where the person read back to; a long thread (a connected agent's too) comes back after a reload, or after its bridge comes back, near its top or at its end, not at the row read back to. A connected local agent bridge fails to enable the panel, route prompts and approvals, or sync edits. The panel's menu cannot disconnect a connected agent, or the agent comes back by itself; Connect an agent does not open from the panel, or stays open when the agent connects. An agent service that can't be reached leaves the pane with no way to try again but a reload; a person it does not know gets no Connect button, or a sign-in window whose page can send the Erga tab to another address, or that leaves the pane as it was. A run that needs a connection shows only an address to open, with no card, or the pane does not go on when the service does. The admin's test of the connection says nothing, or not what this browser got from the service. | 34.5 |
| G2 | `tests/e2e/agent/tools.e2e.ts` | An agent tool edits the wrong file, shows a wrong picture, or works on a document it may not open. A broken code save is not checked, a flicker fixed within the hold alarms the person or agent, or a persistent runtime problem does not reach the agent that caused it. | 19.5 |
| V1 | `tests/e2e/viewer/reader.e2e.ts` | A reader gets a blank or wrong page, links leave the viewer. Connect an agent copies no prompt, or its token reaches more than the document open. | 7 |
| V4 | `tests/e2e/viewer/bars.e2e.ts` | The grip folds more than one document, or hover and tap show more than the quick actions. A reader or someone signed out lacks Erga's bars, or has a button that doesn't apply to them, or one out of the owner's place. A deck's breadcrumb or a page's last crumb has the wrong name, or loses it on a link or Back. An app page has no Connect an agent, or its token reaches more than the person's documents. A control's label can't be read over the agent's messages or a document's text, in light or dark, or crosses the side of its pane. A page's CSS, or a bar that another release made and a reload kept, changes the breadcrumbs. | 9.5 |
| V2 | `tests/e2e/viewer/live.e2e.ts` | A reader sees an old page; the page's scripts run twice; a page that loads again shows its start, or loses its view. Viewing, the agent pane has no grip, or the bars come behind it; its width is not kept. | 8.5 |
| V3 | `tests/e2e/viewer/reader-history.e2e.ts` | The pencil or ⌘⇧E adds an entry to the tab's history, so one Back does not leave the page, or Forward does not come back to it. The bars hide a page's text, or the band over it has another colour; a closed connection to the pages origin does not recover. A page made from the text before an edit that the room has loads again in a new frame, and the reader's place goes. On a phone, a page opened shows its name in the breadcrumbs twice, a few letters in and then at their start. | 5 |
| V5 | `tests/e2e/viewer/zoom.e2e.ts` | The zoom's level is not in the bar at 100%, its menu has no Fit, or Fit does not fill the place again as the window or the agent's panel changes, or leaves the text less than the place's gutter at a side. A key, a pinch or two fingers zoom more than the page. Export in the top bar does not download a ZIP whose pages, styles, assets, and links open offline over file://. | 4.5 |
| V6 | `tests/e2e/viewer/slow-start.e2e.ts` | An editor slow to start covers the page that the reader reads, or says nothing by the pencil; a quick start shows the note for a moment; the pencil pressed again and again shows it early. | 3.5 |
| T1 | `tests/e2e/templates/templates.e2e.ts` | A template makes a broken document; a new Document is not empty with the caret in its title, or has another look on a plain server; a deck does not step or leaves full screen in a bad state; an image dropped on a deck lands away from the pointer, or covers the text; a presentation does not run on a plain server; New does not show the standard templates as the admins' list has them, or a document joins them without the question. | 11 |
| T2 | `tests/e2e/templates/canvas.e2e.ts` | A canvas loses a box, an arrow or a move made by hand or by an agent; a dropped image lands away from the pointer; a reader gets the tools, or cannot move the camera; the canvas does not run on a plain server; the canvas loads Erga's text editor. | 4.5 |
| T3 | `tests/e2e/templates/slides.e2e.ts` | A new deck does not open in its editor with boxes to type in; a slide cannot be added; Present does not take the window, or does not come back; the list of slides shows old words; an image dropped on a slide lands away from the pointer; the deck does not get Erga's text editor beside its own. | 4.5 |
| T4 | `tests/e2e/templates/typst.e2e.ts` | A Typst paper is not typeset or its document title fails to follow the heading before or after a manual override; a key in it does not reach its file, or an agent's edit does not show; its PDF does not download; a reader gets the pencil; the paper does not run on a plain server; the paper loads Erga's text editor. The document's zoom lays a paper out or typesets it again, scales its bar, or puts a key at a level in the wrong block; a level is not kept over a load. Zoomed, the paper is under the agent's panel or not in the middle of the part beside it, a key out of sight does not bring the paper across, or Side by side is cut to one pane. What a zoom step styles and lays out in the paper differs from the counts the journey holds (its root got the level: each element styled again), or Source comes in moving instead of at once where it ends. Fit does not fill the part beside the panel as it opens and closes. Undo or redo does not reach the file, or Backspace does not join a paragraph of two lines. The screen changes prose that looks like a page rule, shows a rule's text after a bracket in a comment, leaves a block without its part of the picture under columns or a floating figure, or sends a link to another page's place; Find's match is not in its block while someone edits, or print has no picture. What Typst says is wrong is not on its block and under the block's source, with its line and hint, or not in Erga's card with a way to each; a picture that is not in the folder stops the paper instead of a stand-in; the document does not hear an error for the agent that wrote it; a card comes up over someone's typing, or stays after the fix. | 10 |
| T5 | `tests/e2e/templates/talk.e2e.ts` | A talk on a canvas does not move its camera to a stop, or leaves it away from one; the strip, a drag or an agent's edit changes the wrong stop, or the source keeps no trace of it; undo does nothing after a drag; the talk's keys pressed in the viewer do not reach it; a stop with more text than it holds says nothing, or a split leaves it too full; Start blank leaves more than one empty stop, or undo does not bring the example back; the ground's dots leave the canvas, a move has no arrowhead, a zoom-in shows the words of the stop around it, or a palette does not colour the paper; the talk does not get Erga's text editor beside its own. | 3.5 |
<<<<<<< HEAD
| T7 | `tests/e2e/templates/spreadsheet.e2e.ts` | A spreadsheet shows a wrong result, saves a result or loses a typed cell, misses an agent's edit, lets a reader edit, does not run on a plain server, or loads Erga's text editor. | 3 |
| T8 | `tests/e2e/templates/board.e2e.ts` | A design board's mocks overlap, or keep no even gaps after a frame is added or resized; words typed in a mock are lost at a reload; the board does not get Erga's text editor beside its own tools; Enter in a frame's name makes a second name; the frame's bar covers its name; a drag selects words of two frames; a mock longer than its frame is cut without a word, Fit height moves the caret, a Delete stands under the pointer for the next frame, or leaves a caret in it, or a key in the cut part scrolls the page from under the tools; a click on a frame's ground does not select it, or leaves a caret; a handle does not resize it, shows no size, or keeps no shape with Shift; Escape does not leave a drag, or the size menu from its field; the size menu sets no size; ⌘D, ⌘C and ⌘V, an arrow or Backspace types in a mock, or does not copy, move or delete the selected frame; a drag does not move it to the mark; Undo in the note does not bring a deleted frame back; a row's menu does not move it; a row with no frame is gone or takes no frame; with a finger for a pointer the bar is no dock of 44 px targets, the caret goes under Erga's strip of keys, or a caret in a cut part moves the board away; on a phone it does not open on a frame, or a drag does not move it. | 7 |
=======
| T7 | `tests/e2e/templates/spreadsheet.e2e.ts` | A spreadsheet shows a wrong result, saves a result or loses a typed cell, misses an agent's edit, lets a reader edit, does not run on a plain server, loads Erga's text editor, or sorts a column without its rows, hides rows in the file, or finds only the cells in view. | 4 |
| T8 | `tests/e2e/templates/board.e2e.ts` | A design board's mocks overlap, or keep no even gaps after a frame is added or resized; words typed in a mock are lost at a reload; the board does not get Erga's text editor beside its own tools; Enter in a frame's name makes a second name; the frame's bar covers its name; a drag selects words of two frames; a mock longer than its frame is cut without a word, Fit height moves the caret, the bar of the next frame comes under the pointer after Delete, or a key in the cut part scrolls the page from under the tools; a row with no frame is gone or takes no frame; with a finger for a pointer the caret goes under Erga's strip of keys, or a caret in a cut part moves the board away; on a phone it does not open on a frame, or a drag does not move it. | 5 |
>>>>>>> 095fea9ce (Spreadsheet: frozen rows and columns, sort of whole rows, a filter in the address, find and replace)
| D1 | `tests/e2e/documents/list.e2e.ts` | A person cannot make, find, archive or delete a document, or find and save a scratch one; the list shows old rows. | 10.5 |
| D2 | `tests/e2e/documents/tree.e2e.ts` | A page or folder cannot be made, renamed, moved or deleted; the tree shows old rows or a breadcrumb rename leaves editor and reader tabs stale; files dragged onto the tree go nowhere. | 13.5 |
| A1 | `tests/e2e/access/sign-in.e2e.ts` | A person cannot sign in, or a person who may not, can. A new server's setup page does not open its rows, or does not take its GitHub app. | 11 |
| A2 | `tests/e2e/access/share.e2e.ts` | A person without access reads or edits; access taken away stays; a share does not arrive. An editor by name cannot share while the owner lets editors, or still has the list once the owner does not. | 6 |
| A3 | `tests/e2e/access/tokens.e2e.ts` | A token gives more than its scope; an agent cannot sign in; a key shows in a page. The feedback watch reads with no admin power, or keeps a sign-in that its person revoked. | 10 |
| A4 | `tests/e2e/access/admin.e2e.ts` | An admin page does not save a setting, or shows old values; a setting is not on the page of what it governs; the Deploy page does not ask the deployer, or does not show its job, or says two things of a deployer with no token, or does not say the deployer's state, its code and its last update of it, or says "no release yet" of a commit whose release runs at GitHub. A feedback from the agent lacks the page, the keys or the HTML at the caret. An admin page draws a line between things (a rule, a row divider, a table line), wide or on a phone. | 8.5 |
| A5 | `tests/e2e/access/access-page.e2e.ts` | Someone who is not signed in reads by a share link while the admins have that off, or after its reset. A share with everyone on the server opens for someone who is not signed in, or stays offered where anyone may sign in. | 10.5 |
| A6 | `tests/e2e/access/members.e2e.ts` | On a members-only server (SSO), a new member whose address's prefix is free is asked to choose a username, or is not named by the prefix; one whose prefix an account holds is not asked, or is not offered the next free name. | 0.5 |
| C1 | `tests/e2e/comments/comments.e2e.ts` | A comment is lost or lands on the wrong text. A sent or edited comment shows late, in parts, or moves its card; an edit's box opens empty. The first key after a comment is sent takes its text, and the comment with it. A card covers its text, or leaves the screen at a zoom or on a phone. | 8 |
| C2 | `tests/e2e/comments/hidden.e2e.ts` | A comment on an element that the page hides stays on the screen, or one on an element that it shows again does not come back; hiding changes the comments' data. | 1.8 |
| C3 | `tests/e2e/comments/agent-tag.e2e.ts` | "@agent" typed in a page's text opens no comment box, or one with other words than the tag, or with the note about the tag in the box. Its comment goes with other words, or leaves the typed tag in the text; a comment not sent changes the text. An address opens a box. With the person's own agent connected to the document, the tag's comment goes elsewhere than to that agent. A tag at a line's start: its comment is not on the words after it. A tag alone on its line: its comment has no mark at the empty line, or one that doesn't open the thread, or that is lost with an edit before it, a reload, Enter on the line or words on it; or the thread is lost with its line. | 3 |
| C4 | `tests/e2e/comments/viewer.e2e.ts` | A viewer gets the comments; a commenter does not see them, cannot comment, or changes the text. | 1.7 |
| C5 | `tests/e2e/comments/layout.e2e.ts` | A new comment's card, or the open thread's, stands under the others or off the screen; the page cannot scroll to the last card's end. A card shows without ✓ or ✎. A box closes as its last letter goes, or a press loses words that are not sent with no question. A second send button shows behind the box's. | 3 |
| R1 | `tests/e2e/versions/versions.e2e.ts` | A version is not cut; Restore gives the wrong text; a document publishes by itself. | 8 |
| H1 | `tests/e2e/publishing/publishing.e2e.ts` | A domain shows the wrong document, or a site that was unpublished; a publish breaks the site; a new server has no homepage; someone who is not an admin publishes. | 7.5 |
| P1 | `tests/e2e/page-model/page-model.e2e.ts` | A page spends the owner's model budget for a visitor who may not, or past the limit. | 5 |
| X1 | `tests/e2e/security/boundaries.e2e.ts` | A page's script reaches the editor, the cookies or a token; another site frames Erga; a hostile page takes the tab. | 8 |

