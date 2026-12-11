// Oracle for client/viewer/show-state.ts (`client.viewer.show`): what a reader's page does with each version of the
// document. Its failure leaves the reader with other text than the writer's (a late answer that took the frame back
// to an older version did: fixed here), or renders the page again for no reason (the second law of re-renders,
// dev/rerender/law.ts, its viewer's half with no browser). Its owner, client/viewer/live.ts, has its own oracle
// (./viewer-live-edit.ts).
//
// The model is the document: the content of each of its files at each version. The frame (index.html, its
// stylesheet and its script; other.html is another page) patches its text, restyles, and reloads as live.ts asks it;
// the driver answers its asks late, out of order, or not at all.
//
// Survivors: 120 of the 140 faults that gaps.ts plants in show-state.ts are caught by the Client oracle (this file and
// ./viewer-live-edit.ts, 2026-12-11; one more by hand since, the editor's check in show()).
//   - the state's name as "" (6, and the merger's V8 of 2026-12-11): `at` says what the state is to a person and to this
//     file's reach; no code decides by it.
//   - (the merger's V6) show()'s first line without `f.wanted == f.shown &&`: it differs only for a new version said
//     with no changed path (`changed` empty), which then stays not shown, and a later reload names the version before.
//     No history here has one: each change changes a file. A version is a digest of the files (document/api/view.ts),
//     so a new one has a file changed: one that its paths did not name is a question for the server's side, not this.
//   - `s.nav + 1` as `- 1` (1): an answer is read only as one of this page or not, and a count down is as new.
//   - `if (f.wanted == f.shown)` never (1): what is shown has no change to scope, and show() skips it all the same.
//   - `!env.pages` dropped (1): the document's page always has its erga-pages meta (server/documents/view.ts).
//   - `"patch"` as "" (1): the owner does a patch for any ask that is no check (client/viewer/live.ts).
//   - the checks of the socket's `digests` (8, and 1 that only some random histories catch): `&& e.digests` and `typeof == "object"` each guard the other (typeof
//     null is "object", a falsy value is no digests), and the server sends an object of digests with each change's
//     paths (document/api/view.ts). A page that keeps part of the digests diffs more files as changed, never fewer.
//   - `&& e.by` dropped (1): an author of "" clears the name the pill would show; the pill is client.viewer.live's.
//   - (the merger's S9, 2026-12-11) an answer's reload to `s.wanted`, not `s.shown`: they differ at an answer only while
//     the tab is hidden. (While the editor is open an answer reloads nothing; and in the 2 s after a reload no ask is
//     made, and every answer to one before it is covered.) The hidden frame then loads the newer version, and the
//     version shows again as the tab shows: one patch more of the same text, nothing a person sees.
//   - (the merger's S10) the frame's own load (nav) leaves `shown` as it was: it clears `changed` all the same, so the
//     next show() skips to the version wanted with no effect, and no answer or ask reads `shown` before it. (This
//     said once that nothing reads the digests after a nav either: wrong. A nav while the editor is open loads a
//     version the tab never heard of, and the word as it closes is diffed against the digests from before: the tab
//     reloads a frame that may have the script already. It can't know, so the reload has a reason ("blind"): the gate's
//     seed 2588166520459533 of 2026-12-11, nav-while-editing-loads-a-version-unheard.)

import { Arbitrary, Schema } from "effect";
import { RELOAD_GAP_MS, showStart, showStep, type ShowEffect, type ShowEvent, type ShowState } from "../../../client/viewer/show-state.ts";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";

const FILES = ["index.html", "style.css", "app.js", "other.html"] as const;
type File = (typeof FILES)[number];
/** The files the reader's frame shows. */
const SHOWN: readonly File[] = ["index.html", "style.css", "app.js"];

const StepSchema = Schema.Union([
  // A writer changes files: the socket says which (paths), or each file's digest (digests), or neither.
  Schema.Struct({
    k: Schema.Literal("change"),
    files: Schema.Array(Schema.Literals(FILES)).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
    says: Schema.Literals(["paths", "digests", "nothing"]),
  }),
  Schema.Struct({ k: Schema.Literals(["hide", "show", "edit", "stopEdit", "nav"]) }),
  Schema.Struct({ k: Schema.Literal("tick"), ms: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3000 })) }),
  // The frame answers one of the asks in flight (the i-th), or stays silent until the owner gives up on it.
  Schema.Struct({ k: Schema.Literal("answer"), i: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })), silent: Schema.Boolean }),
]);
const HistorySchema = Schema.Struct({ steps: Schema.Array(StepSchema).check(Schema.isMaxLength(24)) });
type History = typeof HistorySchema.Type;
type Step = History["steps"][number];

/** A file's content at version v: the last version, up to v, that changed it (0: as it was). */
const contentAt = (h: History, f: File, v: number): number => {
  let c = 0;
  let n = 0;
  for (const s of h.steps) if (s.k == "change" && ++n <= v && s.files.includes(f)) c = n;
  return c;
};
const versions = (h: History) => h.steps.filter((s) => s.k == "change").length;
const verNo = (ver: string) => Number(ver.slice(1));

interface Reload {
  readonly t: number;
  readonly ver: string;
  /** The writer the page names as it reloads, and the writers named of the versions after the one the frame loaded. */
  readonly by: string;
  readonly named: readonly string[];
  readonly editing: boolean;
  /** Why the frame may reload: its script is older than the version's, a change came that nobody can scope, or the
   * frame didn't answer. */
  readonly why: readonly string[];
}

defineOracle({
  id: "client.viewer.show",
  owns: ["client/viewer/show-state.ts"],
  law: {
    id: "viewer-shows-each-version-in-place",
    statement:
      "A reader's frame ends up with the writer's latest text, style and script once the tab shows, the editor is closed and the frame has answered, whatever the order of its answers; it reloads only when its script changed, a change came that can't be scoped, or the frame didn't answer, and names no writer but one of the changes since its last load; never while the editor is open; and its reloads are RELOAD_GAP_MS apart at the least.",
    authority: "client/viewer/show-state.ts",
  },
  arbitrary: Arbitrary.schema(HistorySchema),
  histories: {
    fixedSeeds: [5101, 5102],
    runs: 60,
    fixed: [
      {
        // A script's change is asked about; then a text change is patched. The frame says "reload" of the first last:
        // the frame loads the latest version, never the first's.
        name: "late-answer-loads-the-latest",
        enters: ["patched", "script-reload", "late-answer-ignored"],
        history: {
          steps: [
            { k: "change", files: ["app.js"], says: "paths" },
            { k: "change", files: ["index.html"], says: "paths" },
            { k: "answer", i: 1, silent: false },
            { k: "answer", i: 0, silent: false },
            { k: "tick", ms: 2500 },
            { k: "change", files: ["app.js", "style.css"], says: "paths" },
            { k: "change", files: ["app.js"], says: "paths" },
            { k: "answer", i: 1, silent: false },
            { k: "answer", i: 0, silent: false },
          ],
        },
      },
      {
        name: "style-sibling-and-waits",
        enters: ["restyled", "skipped", "waited", "behind", "unknown-reload"],
        history: {
          steps: [
            { k: "change", files: ["other.html"], says: "paths" },
            { k: "change", files: ["style.css"], says: "paths" },
            { k: "answer", i: 0, silent: false },
            { k: "change", files: ["index.html"], says: "nothing" },
            { k: "change", files: ["style.css"], says: "digests" },
            { k: "hide" },
            { k: "tick", ms: 2500 },
            { k: "show" },
          ],
        },
      },
      {
        // A version comes while the tab is hidden; the editor opens, then the tab shows: the page is left as it is.
        name: "hidden-then-edited",
        enters: ["behind", "patched"],
        history: {
          steps: [
            { k: "hide" },
            { k: "change", files: ["index.html"], says: "paths" },
            { k: "edit" },
            { k: "show" },
            { k: "tick", ms: 2500 },
            { k: "stopEdit" },
          ],
        },
      },
      {
        // (The gate of 2026-12-11, seed 2588166520459533: while the editor is open the socket is closed; the frame loads
        // fresh, so at a version the tab never heard of, and the word as the editor closes names the script as changed
        // since the last version the tab heard. The tab can't know the frame has it: it reloads.)
        name: "nav-while-editing-loads-a-version-unheard",
        enters: ["blind-reload"],
        history: {
          steps: [
            { k: "change", files: ["index.html"], says: "digests" },
            { k: "edit" },
            { k: "change", files: ["app.js"], says: "paths" },
            { k: "nav" },
          ],
        },
      },
      {
        // The script changes again right after the frame's fresh load: the frame must get it.
        name: "nav-while-editing-then-the-script-again",
        enters: ["script-reload"],
        history: {
          steps: [
            { k: "change", files: ["index.html"], says: "digests" },
            { k: "edit" },
            { k: "change", files: ["app.js"], says: "paths" },
            { k: "nav" },
            { k: "change", files: ["app.js"], says: "paths" },
          ],
        },
      },
      {
        // (Seed -3714594662018971: an answer reloads the version shown while the tab is hidden; the later writer is
        // still the one the next reload names.)
        name: "an-older-load-keeps-the-later-writer",
        enters: ["script-reload"],
        history: {
          steps: [
            { k: "change", files: ["app.js"], says: "paths" },
            { k: "hide" },
            { k: "change", files: ["app.js"], says: "digests" },
            { k: "answer", i: 0, silent: false },
          ],
        },
      },
      {
        // A script's change is asked about; the editor opens; the frame says "reload". The frame loads the version as
        // the editor closes (a random seed of the gate's, 2026-12-11: the answer was dropped, and the frame kept the
        // old script).
        name: "reload-answered-while-editing",
        enters: ["script-reload"],
        history: {
          steps: [{ k: "change", files: ["app.js"], says: "paths" }, { k: "edit" }, { k: "answer", i: 0, silent: false }],
        },
      },
      {
        // With the editor open, an answer to an ask that a reload has covered, or to one of a page the frame has left,
        // does nothing: the editor closes with no reload (the merger's V7, 2026-12-11).
        name: "a-covered-answer-while-editing-does-nothing",
        enters: ["script-reload"],
        history: {
          steps: [
            { k: "change", files: ["app.js"], says: "paths" },
            { k: "change", files: ["app.js"], says: "paths" },
            { k: "answer", i: 0, silent: false },
            { k: "edit" },
            { k: "answer", i: 0, silent: false },
          ],
        },
      },
      {
        name: "an-answer-of-a-page-left-while-editing-does-nothing",
        enters: ["nav-ignored"],
        history: {
          steps: [{ k: "change", files: ["app.js"], says: "paths" }, { k: "nav" }, { k: "edit" }, { k: "answer", i: 0, silent: false }],
        },
      },
      {
        // An answer with the editor open covers the asks before it: one of them answered once the editor closed, the tab
        // hidden, reloads nothing more (the merger's V4).
        name: "an-answer-while-editing-covers-the-earlier-asks",
        enters: ["script-reload", "behind"],
        history: {
          steps: [
            { k: "change", files: ["app.js"], says: "paths" },
            { k: "change", files: ["app.js"], says: "paths" },
            { k: "edit" },
            { k: "answer", i: 1, silent: false },
            { k: "hide" },
            { k: "stopEdit" },
            { k: "answer", i: 0, silent: false },
            { k: "show" },
          ],
        },
      },
      {
        name: "edit-nav-and-silence",
        enters: ["silent-reload", "nav-ignored"],
        history: {
          steps: [
            { k: "change", files: ["index.html"], says: "paths" },
            { k: "nav" },
            { k: "answer", i: 0, silent: true },
            { k: "edit" },
            { k: "change", files: ["app.js"], says: "paths" },
            { k: "stopEdit" },
            { k: "change", files: ["index.html"], says: "paths" },
            { k: "answer", i: 0, silent: true },
          ],
        },
      },
    ],
  },
  states: [
    "patched",
    "restyled",
    "skipped",
    "waited",
    "behind",
    "script-reload",
    "unknown-reload",
    "silent-reload",
    "blind-reload",
    "late-answer-ignored",
    "nav-ignored",
  ],
  reached: (_h, trace) => new Set((trace.find((o) => o.checkpoint == "show")?.value as { reached: string[] } | undefined)?.reached),
  // The latest content of each file the frame shows.
  model: (h) => ({ frame: Object.fromEntries(SHOWN.map((f) => [f, contentAt(h, f, versions(h))])) }),
  targets: [{ name: "real", kind: "real", drive }],
  check: (_h, trace, expected) => {
    const seen = trace.find((o) => o.checkpoint == "show")?.value as Seen;
    const lawId = "viewer-shows-each-version-in-place";
    if (seen.editAsks.length)
      return violation(lawId, "show", "the page was patched with the editor open", { actual: seen.editAsks, expected: [] });
    for (const [i, r] of seen.reloads.entries()) {
      if (!r.why.length)
        return violation(lawId, "show", `the frame reloaded to ${r.ver} at ${r.t} for no reason`, { actual: r, expected: "a reason" });
      if (r.by && !r.named.includes(r.by))
        return violation(lawId, "show", `the reload names ${JSON.stringify(r.by)}, who wrote nothing since`, {
          actual: r,
          expected: r.named,
        });
      if (r.editing)
        return violation(lawId, "show", `the frame reloaded to ${r.ver} with the editor open`, { actual: r, expected: "no reload" });
      const before = seen.reloads[i - 1];
      if (before && r.t - before.t < RELOAD_GAP_MS)
        return violation(lawId, "show", `two reloads ${r.t - before.t} ms apart`, { actual: [before, r], expected: RELOAD_GAP_MS });
    }
    return differs(lawId, "show", { frame: seen.frame }, expected) ?? pass;
  },
  calibrations: [
    {
      name: "stale-frame-caught",
      law: "viewer-shows-each-version-in-place",
      history: "late-answer-loads-the-latest",
      corrupt: (trace) => mapShow(trace, (v) => ({ ...v, frame: { ...v.frame, "index.html": 0 } })),
    },
    {
      name: "reload-for-no-reason-caught",
      law: "viewer-shows-each-version-in-place",
      history: "style-sibling-and-waits",
      corrupt: (trace) =>
        mapShow(trace, (v) => ({ ...v, reloads: [...v.reloads, { t: 1e9, ver: "v1", by: "", named: [], editing: false, why: [] }] })),
    },
  ],
});

type Seen = { frame: Record<string, number>; reloads: Reload[]; editAsks: string[]; reached: string[] };
const mapShow = (trace: Observation[], f: (v: Seen) => Seen) =>
  trace.map((o) => (o.checkpoint == "show" ? { ...o, value: f(o.value as Seen) } : o));

interface Ask {
  readonly n: number;
  readonly nav: number;
  readonly by: string;
  /** What the frame says: it can't show the version without loading it. */
  readonly reload: boolean;
}

function drive(h: History, observe: (checkpoint: string, value: unknown) => void) {
  let now = 10_000;
  let hidden = false;
  let editing = false;
  let latest = 0;
  let state: ShowState = showStart("v0");
  let timer: number | null = null;
  const asks: Ask[] = [];
  const reloads: Reload[] = [];
  const editAsks: string[] = [];
  const reached = new Set<string>();
  // The content of each file the frame has, and since its last load: nobody could scope a change, the frame was silent.
  let frame: Record<File, number> = { "index.html": 0, "style.css": 0, "app.js": 0, "other.html": 0 };
  let unknown = false;
  let silent = false;
  // (The frame loaded fresh at a version the tab never heard of: while the editor is open the socket is closed.)
  let blind = false;
  const env = () => ({ now, hidden, editing, page: "index.html", pages: true });
  const digestsAt = (v: number) => Object.fromEntries(FILES.map((f) => [f, String(contentAt(h, f, v))]));
  const load = (v: number) => {
    frame = Object.fromEntries(FILES.map((f) => [f, contentAt(h, f, v)])) as Record<File, number>;
    silent = blind = false;
    // (A load of an older version than the last one heard, an answer's reload while hidden, leaves the later writers,
    // and a later change nobody could tell.)
    named = new Set([...wrote].filter(([ver]) => ver > v).map(([, who]) => who));
    unknown = [...untold].some((ver) => ver > v);
  };

  function step(e: ShowEvent) {
    const before = state;
    const next = showStep(state, e);
    state = next.state;
    if (next.state.at == "waiting") reached.add("waited");
    if (next.state.at == "behind") reached.add("behind");
    if (e.type == "view" && before.wanted != e.ver && state.shown == e.ver && !next.effects.some((f) => f.do != "forget"))
      reached.add("skipped");
    if (e.type == "answer" && e.reload && !next.effects.length) reached.add(e.nav != before.nav ? "nav-ignored" : "late-answer-ignored");
    for (const f of next.effects) effect(f);
  }
  function effect(f: ShowEffect) {
    if (f.do == "forget") return;
    timer = null;
    if (f.do == "wait") {
      timer = now + f.ms;
      return;
    }
    const v = verNo(state.shown);
    if (f.do == "reload") {
      const why = [
        frame["app.js"] != contentAt(h, "app.js", verNo(f.ver)) && "script",
        unknown && "unknown",
        silent && "silent",
        blind && "blind",
      ];
      reloads.push({ t: now, ver: f.ver, by: f.by, named: [...named], editing, why: why.filter((w): w is string => !!w) });
      if (frame["app.js"] != contentAt(h, "app.js", verNo(f.ver))) reached.add("script-reload");
      if (unknown) reached.add("unknown-reload");
      if (silent) reached.add("silent-reload");
      if (blind) reached.add("blind-reload");
      return load(verNo(f.ver));
    }
    // The frame does what it can at once: a page's text is patched, a stylesheet restyled; a script it can't run anew.
    const files = f.do == "check" ? f.paths : [f.page, ...f.assets];
    for (const p of files) {
      if (p == "index.html") (frame[p] = contentAt(h, p, v)), reached.add("patched");
      if (p == "style.css") (frame[p] = contentAt(h, p, v)), reached.add("restyled");
    }
    if (editing) editAsks.push(f.do);
    asks.push({ n: f.n, nav: f.nav, by: f.by, reload: files.includes("app.js") });
  }
  // The last version the socket said, and whether the page holds the digests of its files (it has heard them all, and
  // nothing since that didn't say them); the writer the socket named of each version, and those of the versions after
  // the one the frame loaded.
  let told = 0;
  let held = false;
  let named = new Set<string>();
  const wrote = new Map<number, string>();
  const untold = new Set<number>();
  const view = (says: string) => {
    const ver = "v" + latest;
    // A change whose files nobody can tell: the socket said neither, or digests with none to diff them with.
    if (latest != told && (says == "nothing" || (says == "digests" && !held))) (unknown = true), untold.add(latest);
    if (latest != told && says != "nothing") {
      named.add(says == "paths" ? "Ada" : "Bo");
      wrote.set(latest, says == "paths" ? "Ada" : "Bo");
    }
    told = latest;
    if (says != "paths") held = says == "digests";
    const paths = FILES.filter((f) => contentAt(h, f, latest) == latest && latest > 0);
    if (says == "paths")
      step({ type: "view", ver, by: "Ada", paths, digests: Object.fromEntries(paths.map((p) => [p, String(latest)])), env: env() });
    else if (says == "digests") step({ type: "view", ver, by: "Bo", digests: digestsAt(latest), env: env() });
    else step({ type: "view", ver, env: env() });
  };
  const answer = (i: number, quiet: boolean) => {
    const [a] = asks.splice(i % asks.length, 1);
    if (!a) return;
    if (quiet) silent = true;
    step({ type: "answer", n: a.n, nav: a.nav, by: a.by, reload: quiet || a.reload, env: env() });
  };
  const tick = (ms: number) => {
    now += ms;
    if (timer != null && timer <= now) {
      timer = null;
      step({ type: "show", env: env() });
    }
  };

  const run = (s: Step) => {
    if (s.k == "change") {
      latest++;
      // (While the editor is open the watch socket is closed: the version comes with its greet as it closes.)
      if (!editing) view(s.says);
    } else if (s.k == "hide") hidden = true;
    else if (s.k == "show") {
      hidden = false;
      step({ type: "show", env: env() });
    } else if (s.k == "edit") editing = true;
    else if (s.k == "stopEdit") {
      if (!editing) return;
      editing = false;
      view("digests");
    } else if (s.k == "nav") {
      load(latest);
      blind = latest != told;
      step({ type: "nav" });
    } else if (s.k == "tick") tick(s.ms);
    else if (s.k == "answer") answer(s.i, s.silent);
  };
  for (const s of h.steps) run(s);
  // The reader comes back to the tab with the editor closed, and the frame answers all.
  run({ k: "show" });
  run({ k: "stopEdit" });
  for (let i = 0; i < 20 && (asks.length || timer != null); i++) {
    while (asks.length) answer(0, false);
    tick(RELOAD_GAP_MS);
  }
  observe("show", { frame: Object.fromEntries(SHOWN.map((f) => [f, frame[f]])), reloads, editAsks, reached: [...reached] });
}
