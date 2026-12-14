// Oracles for shared/browser dropped-file placement and upload state machine:
//   - shared/browser/dropped.ts
//   - shared/browser/uploads.ts
// The uploads law has two halves: the real machine against a reference machine, step by step, and `lostOrTwice`,
// which reads off the real machine alone that no file a person adds is lost without a sign or goes twice. What the
// uploads show in words (alerts, rows, the page's files) is in ./shared-browser-uploads-shown.ts.
//
// Survivors: 596 of the 599 faults that gaps.ts plants in uploads.ts are caught.
//   - `sends.length ? { ...s, files } : s` (1): a copy of the state with the same files in it.
//   - `"id" in e ? ... : undefined` (1): an event without an id finds no file either way: every file has an id.
//   - `bytes < 10 * MB` as <= (1): exactly 10 MB is "10 MB" with one decimal or with none.

import { Arbitrary, Schema } from "effect";
import { droppedFiles, placeIn } from "../../../shared/browser/dropped.ts";
import {
  AGAIN_MS,
  alertsOf,
  batchKey,
  fileKey,
  initial,
  PAUSES,
  pageOf,
  SLOTS,
  SPEED_MS,
  step,
  TRIES,
  type Effect,
  type Event,
  type State,
  type Up,
} from "../../../shared/browser/uploads.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";
import { SHOWN, shownByUploads } from "./shared-browser-uploads-shown.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

// ============================================================================
// Oracle 1: Dropped Files & Folder Traversal (`shared/browser/dropped.ts`)
// ============================================================================

const PlaceCaseSchema = Schema.Struct({
  dir: Schema.Literals(["", "assets", "/assets/img/"]),
  rel: Schema.Literals(["", "fold/", "fold/sub/"]),
  name: Schema.Literals(["photo.png", "...hidden.txt", "a/b\\c.md", "README", "..."]),
});
type PlaceCase = typeof PlaceCaseSchema.Type;

function modelClean(name: string): string {
  return name.replace(/[/\\]/g, "-").replace(/^\.+/, "").trim() || "file";
}

function modelPlaceIn(dir: string, rel: string, name: string, taken: Set<string>): string {
  const under = rel.split("/").filter(Boolean).map(modelClean);
  const at = [...dir.split("/").filter(Boolean), ...under].join("/");
  const inDir = (n: string) => (at ? `${at}/${n}` : n);
  const base = modelClean(name);
  let chosen = base;
  if (taken.has(inDir(base).toLowerCase())) {
    const dot = base.lastIndexOf(".");
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const ext = dot > 0 ? base.slice(dot) : "";
    for (let i = 2; ; i++) {
      const cand = `${stem}-${i}${ext}`;
      if (!taken.has(inDir(cand).toLowerCase())) {
        chosen = cand;
        break;
      }
    }
  }
  const path = inDir(chosen);
  taken.add(path.toLowerCase());
  return path;
}

defineOracle({
  id: "shared.browser.dropped-files",
  owns: ["shared/browser/dropped.ts"],
  law: {
    id: "SHARED.BROWSER_DROPPED_FILES_AND_PLACEMENT",
    statement:
      "placeIn sanitizes path separators and leading dots, preserves folder/rel structure, and deduplicates case-insensitively with -2/-3 before extension while updating taken; droppedFiles returns all=null for plain drops and recursively flattens nested directories (sorted, skipping dotfiles, tolerating read errors) with rel paths.",
    authority: "shared/browser/dropped.ts",
  },
  arbitrary: Arbitrary.schema(PlaceCaseSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 25,
    fixed: [
      {
        name: "sanitized-dedup-and-folder-drop",
        enters: ["placed-unique", "placed-dedup"],
        history: { dir: "assets", rel: "fold/", name: "photo.png" },
      },
    ],
  },
  states: ["placed-unique", "placed-dedup"],
  reached: () => new Set(["placed-unique", "placed-dedup"]),
  model(c: PlaceCase) {
    const t = new Set<string>();
    const p1 = modelPlaceIn(c.dir, c.rel, c.name, t);
    const p2 = modelPlaceIn(c.dir, c.rel, c.name.toUpperCase(), t);
    const p3 = modelPlaceIn(c.dir, c.rel, c.name, t);
    return {
      placed: [p1, p2, p3],
      takenSize: t.size,
      dropped: {
        nullPlainLen: 0,
        nullAllIsNull: true,
        plainOnlyNames: ["a.txt"],
        plainOnlyAllNull: true,
        folderPlainLen: 2,
        folderResolved: [
          { name: "top.txt", rel: null },
          { name: "alpha.txt", rel: "pics/" },
          { name: "inner.png", rel: "pics/nested/" },
          { name: "zeta.txt", rel: "pics/" },
        ],
        errDirEmpty: [] as string[],
      },
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(c: PlaceCase, observe) {
        const taken = new Set<string>();
        const mkFile = (name: string, rel?: string) => {
          const f = new File(["x"], name);
          return rel ? Object.assign(f, { rel }) : f;
        };
        const p1 = placeIn(c.dir, mkFile(c.name, c.rel || undefined), taken);
        const p2 = placeIn(c.dir, mkFile(c.name.toUpperCase(), c.rel || undefined), taken);
        const p3 = placeIn(c.dir, mkFile(c.name, c.rel || undefined), taken);

        const dNull = droppedFiles(null);
        const fA = new File(["a"], "a.txt");
        const dPlain = droppedFiles({
          files: [fA],
          items: [{ kind: "file", webkitGetAsEntry: () => ({ isDirectory: false, name: "a.txt" }) }],
        } as unknown as DataTransfer);

        const makeFileEntry = (name: string, fail = false) => ({
          isDirectory: false,
          name,
          file(ok: (f: File) => void, err: () => void) {
            if (fail) err();
            else ok(new File(["data"], name));
          },
        });
        const makeDirEntry = (name: string, batches: unknown[][], failRead = false) => ({
          isDirectory: true,
          name,
          createReader() {
            let idx = 0;
            return {
              readEntries(ok: (entries: unknown[]) => void, err: () => void) {
                if (failRead) return err();
                ok(batches[idx++] ?? []);
              },
            };
          },
        });

        const topFile = new File(["top"], "top.txt");
        const dirPlaceholder = new File([], "pics");
        const nestedDir = makeDirEntry("nested", [[makeFileEntry("inner.png")], []]);
        const rootDir = makeDirEntry("pics", [
          [makeFileEntry("zeta.txt"), makeFileEntry(".DS_Store")],
          [nestedDir, makeFileEntry("alpha.txt"), makeFileEntry("broken.bin", true)],
          [],
        ]);
        const dFolder = droppedFiles({
          files: [topFile, dirPlaceholder],
          items: [
            { kind: "string", webkitGetAsEntry: () => null },
            { kind: "file", webkitGetAsEntry: () => ({ isDirectory: false, name: "top.txt" }) },
            { kind: "file", webkitGetAsEntry: () => rootDir },
          ],
        } as unknown as DataTransfer);
        const resolved = dFolder.all ? await dFolder.all : [];

        const dErrDir = droppedFiles({
          files: [new File([], "bad")],
          items: [{ kind: "file", webkitGetAsEntry: () => makeDirEntry("bad", [], true) }],
        } as unknown as DataTransfer);
        const errDirFiles = dErrDir.all ? await dErrDir.all : [];

        observe("dropped", {
          placed: [p1, p2, p3],
          takenSize: taken.size,
          dropped: {
            nullPlainLen: dNull.plain.length,
            nullAllIsNull: dNull.all === null,
            plainOnlyNames: dPlain.plain.map((f) => f.name),
            plainOnlyAllNull: dPlain.all === null,
            folderPlainLen: dFolder.plain.length,
            folderResolved: resolved.map((f) => ({ name: f.name, rel: (f as { rel?: string }).rel ?? null })),
            errDirEmpty: errDirFiles.map((f) => f.name),
          },
        });
      },
    },
  ],
  check(_c, trace, expected) {
    return differs("SHARED.BROWSER_DROPPED_FILES_AND_PLACEMENT", "dropped", obsOf(trace, "dropped"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-leaked-dotfile-from-folder",
      law: "SHARED.BROWSER_DROPPED_FILES_AND_PLACEMENT",
      history: "sanitized-dedup-and-folder-drop",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "dropped"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  dropped: {
                    ...((o.value as Record<string, unknown>).dropped as Record<string, unknown>),
                    folderResolved: [{ name: ".DS_Store", rel: "pics/" }],
                  },
                },
              }
            : o
        );
      },
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 2: Upload State Machine & Formatters (`shared/browser/uploads.ts`)
// ============================================================================

const MB = 1_000_000;
const isActiveUp = (u: Up) => u.state.t === "checking" || u.state.t === "waiting" || u.state.t === "sending" || u.state.t === "pausing";
const isOverUp = (u: Up) => u.state.t === "done" || u.state.t === "cancelled";

function modelFill(s: State): [State, Effect[]] {
  if (!s.online) return [s, []];
  let free = SLOTS - s.files.filter((u) => u.state.t === "sending").length;
  const sends: Effect[] = [];
  const files = s.files.map((u) => {
    if (u.state.t !== "waiting" || free <= 0) return u;
    free--;
    sends.push({ t: "send", id: u.id });
    return { ...u, state: { t: "sending" } as const, received: 0, samples: [] };
  });
  return [sends.length ? { ...s, files } : s, sends];
}

function modelUploadStep(s: State, e: Event): [State, Effect[]] {
  const old = "id" in e ? s.files.find((u) => u.id === e.id) : undefined;
  const put = (u: Up): State => ({ ...s, files: s.files.map((x) => (x === old ? u : x)) });
  const settle = (next: State, fx: Effect[] = []): [State, Effect[]] => {
    const [filled, sends] = modelFill(next);
    return [filled, [...fx, ...sends, { t: "show" }]];
  };
  const cancelFx = (u: Up): Effect[] => [
    ...(u.state.t === "sending" ? [{ t: "abort" as const, id: u.id }] : []),
    { t: "remove", id: u.id },
  ];
  switch (e.t) {
    case "add": {
      const added = e.files.map(
        (f): Up => ({
          ...f,
          batch: e.batch,
          state: s.maxMb != null && f.size > s.maxMb * MB ? { t: "refused", why: { t: "size", limitMb: s.maxMb } } : { t: "checking" },
          received: 0,
          samples: [],
          tries: 0,
        })
      );
      const checks = added.filter((u) => u.state.t === "checking").map((u): Effect => ({ t: "check", id: u.id }));
      const ids = new Set(added.map((u) => u.id));
      const stops = s.files.filter((u) => ids.has(u.id) && u.state.t === "sending").map((u): Effect => ({ t: "abort", id: u.id }));
      return [{ ...s, files: [...s.files.filter((u) => !ids.has(u.id)), ...added] }, [...stops, ...checks, { t: "show" }]];
    }
    case "checked":
      if (!old || old.state.t === "cancelled") return [s, [{ t: "remove", id: e.id }]];
      if (old.state.t !== "checking") return [s, []];
      return e.have
        ? settle(put({ ...old, state: { t: "done" }, received: old.size }), [{ t: "landed", id: old.id }])
        : settle(put({ ...old, state: { t: "waiting" } }));
    case "refused":
      if (!old || !isActiveUp(old)) return [s, []];
      return settle(put({ ...old, state: { t: "refused", why: e.why } }), old.state.t === "sending" ? [{ t: "abort", id: old.id }] : []);
    case "progress": {
      if (old?.state.t !== "sending") return [s, []];
      const samples = [...old.samples.filter(([at]) => at > e.now - SPEED_MS), [e.now, e.received] as [number, number]];
      return [put({ ...old, received: e.received, samples }), [{ t: "paint", id: old.id }]];
    }
    case "sent":
      if (old?.state.t !== "sending") return [s, []];
      return settle(put({ ...old, state: { t: "done" }, received: old.size }), [{ t: "landed", id: old.id }]);
    case "lost": {
      if (!old || (old.state.t !== "sending" && old.state.t !== "checking")) return [s, []];
      const files = s.files.map((u) => (u.state.t === "sending" ? { ...u, state: { t: "waiting" } as const, samples: [] } : u));
      const aborts = s.files.filter((u) => u.state.t === "sending" && u !== old).map((u): Effect => ({ t: "abort", id: u.id }));
      return [{ ...s, files, online: false }, [...aborts, ...(s.online ? [{ t: "again" as const, ms: AGAIN_MS }] : []), { t: "show" }]];
    }
    case "online": {
      if (s.online) return [s, []];
      const checks = s.files.filter((u) => u.state.t === "checking").map((u): Effect => ({ t: "check", id: u.id }));
      return settle({ ...s, online: true }, checks);
    }
    case "failed": {
      if (!old || (old.state.t !== "sending" && old.state.t !== "checking")) return [s, []];
      const tries = old.tries + 1;
      if (tries >= TRIES) return settle(put({ ...old, tries, state: { t: "failed", why: e.why } }));
      if (e.gone) return settle(put({ ...old, tries, state: { t: "checking" }, samples: [] }), [{ t: "check", id: old.id }]);
      const next = old.state.t === "checking" ? "checking" : "waiting";
      return settle(put({ ...old, tries, state: { t: "pausing", next }, samples: [] }), [
        { t: "pause", id: old.id, ms: PAUSES[tries - 1] },
      ]);
    }
    case "resume":
      if (old?.state.t !== "pausing") return [s, []];
      return old.state.next === "checking"
        ? settle(put({ ...old, state: { t: "checking" } }), [{ t: "check", id: old.id }])
        : settle(put({ ...old, state: { t: "waiting" } }));
    case "retry":
      if (old?.state.t !== "failed") return [s, []];
      return settle(put({ ...old, tries: 0, received: 0, state: { t: "checking" } }), [{ t: "check", id: old.id }]);
    case "cancel":
      if (!old || isOverUp(old)) return [s, []];
      return settle(put({ ...old, state: { t: "cancelled" } }), cancelFx(old));
    case "cancel-batch": {
      const gone = s.files.filter((u) => u.batch === e.batch && isActiveUp(u));
      if (!gone.length) return [s, []];
      return settle(
        { ...s, files: s.files.map((u) => (gone.includes(u) ? { ...u, state: { t: "cancelled" } as const } : u)) },
        gone.flatMap(cancelFx)
      );
    }
    case "fixed": {
      const fits = (u: Up) => u.state.t === "refused" && u.state.why.t === "size" && u.size <= e.maxMb * MB;
      const again = s.files.filter(fits);
      return settle(
        { ...s, maxMb: e.maxMb, files: s.files.map((u) => (fits(u) ? { ...u, state: { t: "checking" } as const } : u)) },
        again.map((u): Effect => ({ t: "check", id: u.id }))
      );
    }
  }
}

const IDS = ["a.png", "b.png", "c.png", "d.png"] as const;
const UploadActionSchema = Schema.Union([
  // (50 MB is the limit of these histories: a file of 50 MB goes in, one of 60 MB is too large, and one of 90 MB is
  // still too large when the limit is raised to 60.)
  Schema.Struct({
    t: Schema.Literal("add"),
    id: Schema.Literals(IDS),
    sizeMb: Schema.Literals([1, 50, 60, 90]),
    batch: Schema.Literals([1, 2]),
  }),
  Schema.Struct({ t: Schema.Literal("checked"), id: Schema.Literals(IDS), have: Schema.Boolean }),
  Schema.Struct({ t: Schema.Literal("refused"), id: Schema.Literals(IDS), why: Schema.Literals(["size", "space", "other"]) }),
  Schema.Struct({ t: Schema.Literal("progress"), id: Schema.Literals(["a.png", "b.png"]), received: Schema.Literals([250_000, 500_000]) }),
  Schema.Struct({ t: Schema.Literal("sent"), id: Schema.Literals(IDS) }),
  Schema.Struct({ t: Schema.Literal("lost"), id: Schema.Literals(IDS) }),
  Schema.Struct({ t: Schema.Literal("online") }),
  Schema.Struct({ t: Schema.Literal("failed"), id: Schema.Literals(["a.png", "b.png"]), gone: Schema.Boolean }),
  Schema.Struct({ t: Schema.Literal("resume"), id: Schema.Literals(["a.png", "b.png"]) }),
  Schema.Struct({ t: Schema.Literal("retry"), id: Schema.Literals(["a.png", "b.png"]) }),
  Schema.Struct({ t: Schema.Literal("cancel"), id: Schema.Literals(IDS) }),
  Schema.Struct({ t: Schema.Literal("cancel-batch"), batch: Schema.Literals([1, 2]) }),
  Schema.Struct({ t: Schema.Literal("fixed"), maxMb: Schema.Literals([60, 100]) }),
]);

const UploadHistorySchema = Schema.Struct({
  actions: Schema.Array(UploadActionSchema).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
});
type UploadHistory = typeof UploadHistorySchema.Type;
type UploadAction = UploadHistory["actions"][number];

const REFUSALS = {
  size: { t: "size", limitMb: 50 },
  space: { t: "space", limitGb: 5, used: 4_980_000_000 },
  other: { t: "other", text: "A folder is at its path." },
} as const;

function toEvents(plan: UploadHistory): Event[] {
  let now = 10_000;
  return plan.actions.map((a): Event => {
    now += 500;
    if (a.t === "add") return { t: "add", batch: a.batch, files: [{ id: a.id, name: a.id, size: a.sizeMb * MB }] };
    if (a.t === "checked") return { t: "checked", id: a.id, have: a.have };
    if (a.t === "refused") return { t: "refused", id: a.id, why: REFUSALS[a.why] };
    if (a.t === "progress") return { t: "progress", id: a.id, received: a.received, now };
    if (a.t === "sent") return { t: "sent", id: a.id };
    if (a.t === "lost") return { t: "lost", id: a.id };
    if (a.t === "online") return { t: "online" };
    if (a.t === "failed") return { t: "failed", id: a.id, why: "503", gone: a.gone };
    if (a.t === "resume") return { t: "resume", id: a.id };
    if (a.t === "retry") return { t: "retry", id: a.id };
    if (a.t === "cancel") return { t: "cancel", id: a.id };
    if (a.t === "cancel-batch") return { t: "cancel-batch", batch: a.batch };
    return { t: "fixed", maxMb: a.maxMb };
  });
}

function runUploadTrace(events: Event[], stepper: typeof step) {
  let s = initial(50);
  const out: Array<[State, Effect[]]> = [];
  for (const ev of events) {
    const res = stepper(s, ev);
    s = res[0];
    out.push(res);
  }
  return out;
}

/**
 * What a person must never get: a file that is gone without a sign, or one that goes twice. Read off the real
 * machine's states and effects alone, step by step: the reference machine above has no part in it. Each line is a
 * promise that client/shell/uploads.ts relies on when it does the effects.
 */
function lostOrTwice(events: Event[], trace: Array<[State, Effect[]]>): string[] {
  const bad: string[] = [];
  let before = initial(50);
  trace.forEach(([after, fx], i) => {
    const e = events[i];
    const say = (what: string) => bad.push(`step ${i} (${e.t}): ${what}`);
    const was = new Map(before.files.map((u) => [u.id, u.state.t]));
    // (An add of a file that is there starts it anew: the page's drop can name a path that the tree's file has on its way.)
    if (e.t == "add") for (const f of e.files) was.delete(f.id);
    const is = new Map(after.files.map((u) => [u.id, u.state.t]));
    const told = (t: Effect["t"]) => fx.flatMap((f) => (f.t == t && "id" in f ? [f.id] : [])).sort();
    const entered = (t: string) =>
      after.files
        .filter((u) => u.state.t == t && was.get(u.id) != t)
        .map((u) => u.id)
        .sort();
    const same = (a: string[], b: string[]) => a.join("\n") == b.join("\n");
    const sending = after.files.filter((u) => u.state.t == "sending").length;

    if (before.files.some((u) => !is.has(u.id)) || is.size != after.files.length) say("a file left the list, or is in it twice");
    if (!same(told("send"), entered("sending"))) say("a file sends without its send, or is sent twice");
    if (sending > SLOTS || (!after.online && sending > 0)) say("more than SLOTS files send, or one sends with the connection lost");
    // A file that starts its check is asked about; when the connection is back, so is each that still waits for an answer.
    const checks = told("check");
    const asked =
      !before.online && after.online ? after.files.filter((u) => u.state.t == "checking").map((u) => u.id) : entered("checking");
    if (asked.some((id) => !checks.includes(id)) || checks.some((id) => is.get(id) != "checking"))
      say("a check is not asked for, or is asked for no file");
    if (!same(told("pause"), entered("pausing"))) say("a pause has no end");
    if (fx.filter((f) => f.t == "again").length != (before.online && !after.online ? 1 : 0))
      say("the lost connection is not tried again once");
    if (!same(told("landed"), entered("done"))) say("a file is done without landing once");
    // A request that still runs for a file that sends no more is stopped (one that ended by itself needs no stop).
    const ended = e.t == "sent" || e.t == "lost" || e.t == "failed" ? e.id : null;
    const stopped = before.files.filter((u) => u.state.t == "sending" && is.get(u.id) != "sending" && u.id != ended).map((u) => u.id);
    if (!same(told("abort"), stopped.sort())) say("a request runs on for a file that sends no more");
    // A cancelled file's element and its waiting write go: also when the server's answer comes after the cancel.
    const late = e.t == "checked" && (!was.has(e.id) || was.get(e.id) == "cancelled") ? [e.id] : [];
    if (!same(told("remove"), [...entered("cancelled"), ...late].sort())) say("a cancelled file is not removed once");
    const moved = before.online != after.online || was.size != is.size || [...is].some(([id, t]) => was.get(id) != t);
    if (moved && fx.at(-1)?.t != "show") say("a change is not shown");

    // Its sign: a file on its way has its row and its place on the page; one that can't go in has a problem with a
    // fix; one that is done has a row until its batch is over, which then counts it.
    const { alerts, ended: over } = alertsOf(after, 0, false);
    const page = pageOf(after, 0, false);
    for (const u of after.files) {
      const rows = alerts.filter((a) => a.key == batchKey(u.batch)).flatMap((a) => a.rows ?? []);
      const row = rows.filter((r) => r.id == u.id).length;
      const problem = alerts.filter((a) => a.key == fileKey(u.id) && a.kind == "error" && a.actions?.length).length;
      const onPage = page.filter((f) => f.path == u.id);
      const t = u.state.t;
      const ok = isActiveUp(u)
        ? row == 1 && problem == 0 && onPage.length == 1 && !onPage[0].problem
        : t == "refused" || t == "failed"
          ? row == 0 && problem == 1 && onPage.length == 1 && onPage[0].problem != null
          : t == "done"
            ? (row == 1) != over.some((b) => b.key == batchKey(u.batch)) && problem == 0 && onPage.length == 0
            : row == 0 && problem == 0 && onPage.length == 0;
      if (!ok) say(`${u.id} (${t}) has no sign, or two`);
    }
    before = after;
  });
  return bad;
}

const add = (id: (typeof IDS)[number], sizeMb: 1 | 50 | 60 | 90 = 1, batch: 1 | 2 = 1): UploadAction => ({ t: "add", id, sizeMb, batch });
// The steps where a file can be lost or go twice, each as a history of its own.
const uploadHistories: readonly { name: string; enters: string[]; history: UploadHistory }[] = [
  {
    // A raise of the limit sends again only the files it now takes: one of 90 MB stays too large under 60 MB.
    name: "a-raise-sends-only-what-now-fits",
    enters: ["refused", "sending"],
    history: { actions: [add("a.png", 60), add("b.png", 90), { t: "fixed", maxMb: 60 }, { t: "checked", id: "a.png", have: false }] },
  },
  {
    // Main's random seed (2026-12-14): the same path added again while it sent. Its first send ran on, and its old
    // bytes could land over the new file's. Now it stops; another file's send, and a file added again while it is
    // checked, stop nothing. A failure told of a file that is done changes nothing.
    name: "an-add-of-a-file-that-sends-stops-its-send",
    enters: ["sending", "done"],
    history: {
      actions: [
        add("a.png"),
        { t: "checked", id: "a.png", have: false },
        add("b.png"),
        add("b.png"),
        { t: "checked", id: "b.png", have: true },
        { t: "failed", id: "b.png", gone: false },
        add("a.png"),
      ],
    },
  },
  {
    name: "slots-retry-offline-fixed-and-views",
    enters: ["sending", "pausing", "offline", "done"],
    history: {
      actions: [
        add("a.png"),
        add("b.png", 60),
        { t: "checked", id: "a.png", have: false },
        { t: "progress", id: "a.png", received: 250_000 },
        { t: "failed", id: "a.png", gone: false },
        { t: "resume", id: "a.png" },
        { t: "lost", id: "a.png" },
        { t: "online" },
        { t: "sent", id: "a.png" },
        { t: "fixed", maxMb: 100 },
      ],
    },
  },
  {
    // The check's request has no answer: the file is asked about again when the connection is back. A file that is
    // ready meanwhile does not send before that. The first request's answer may still come, after the second's: a
    // file that sends, or is done, is not started or landed a second time by it.
    name: "a-lost-check-is-asked-again",
    enters: ["offline", "sending", "done"],
    history: {
      actions: [
        add("a.png"),
        { t: "lost", id: "a.png" },
        add("c.png"),
        { t: "checked", id: "c.png", have: false },
        { t: "online" },
        { t: "checked", id: "a.png", have: false },
        { t: "checked", id: "a.png", have: false },
        { t: "sent", id: "c.png" },
        { t: "checked", id: "c.png", have: true },
        { t: "sent", id: "a.png" },
      ],
    },
  },
  {
    // One send has no answer: the two others stop and wait with it, the connection is tried again once (not once
    // more for a check that is lost after it), and all four go when it is back, three at a time.
    name: "a-lost-send-stops-the-others-and-all-go-again",
    enters: ["offline", "sending", "done"],
    history: {
      actions: [
        add("a.png"),
        add("b.png"),
        add("c.png"),
        add("d.png"),
        { t: "checked", id: "a.png", have: false },
        { t: "checked", id: "b.png", have: false },
        { t: "checked", id: "c.png", have: false },
        { t: "progress", id: "a.png", received: 250_000 },
        { t: "lost", id: "a.png" },
        { t: "lost", id: "d.png" },
        { t: "lost", id: "b.png" },
        { t: "online" },
        { t: "checked", id: "d.png", have: false },
        { t: "sent", id: "a.png" },
        { t: "sent", id: "b.png" },
        { t: "sent", id: "d.png" },
      ],
    },
  },
  {
    // The server fails a file's check: it pauses (1 s, then 3 s) and is checked again, three tries in all; then it
    // says so, and "Try again" starts it anew. A send whose write the server dropped is written again at once.
    name: "the-server-fails-a-check-three-times",
    enters: ["pausing", "failed", "sending", "done"],
    history: {
      actions: [
        add("a.png"),
        { t: "failed", id: "a.png", gone: false },
        { t: "resume", id: "a.png" },
        { t: "failed", id: "a.png", gone: false },
        { t: "resume", id: "a.png" },
        { t: "failed", id: "a.png", gone: false },
        { t: "retry", id: "a.png" },
        { t: "checked", id: "a.png", have: true },
        add("b.png"),
        { t: "checked", id: "b.png", have: false },
        { t: "failed", id: "b.png", gone: true },
        { t: "checked", id: "b.png", have: false },
        { t: "sent", id: "b.png" },
      ],
    },
  },
  {
    // The server's answers that come late or for no file: a refusal at the check and one at the send (which stops
    // it), none for a file that is done or unknown; a "checked" for a file that was cancelled meanwhile, or that is
    // not in the list, takes the write back.
    name: "refusals-and-answers-that-come-late",
    enters: ["refused", "cancelled", "sending", "done"],
    history: {
      actions: [
        { t: "checked", id: "d.png", have: false },
        add("a.png"),
        add("b.png"),
        { t: "refused", id: "a.png", why: "size" },
        { t: "checked", id: "b.png", have: false },
        { t: "refused", id: "b.png", why: "space" },
        add("c.png"),
        { t: "checked", id: "c.png", have: true },
        { t: "refused", id: "c.png", why: "other" },
        { t: "refused", id: "d.png", why: "other" },
        add("d.png"),
        { t: "cancel", id: "d.png" },
        { t: "checked", id: "d.png", have: true },
        { t: "cancel", id: "a.png" },
        { t: "cancel", id: "c.png" },
      ],
    },
  },
  {
    // A file of exactly the limit goes in. When an admin raises the limit to a refused file's size, that file is
    // checked; one that was refused for another reason stays refused.
    name: "the-limit-and-its-edge",
    enters: ["refused", "sending", "done"],
    history: {
      actions: [
        add("a.png", 50),
        add("b.png", 60),
        { t: "refused", id: "a.png", why: "space" },
        { t: "fixed", maxMb: 60 },
        { t: "checked", id: "b.png", have: false },
        { t: "sent", id: "b.png" },
      ],
    },
  },
  {
    // "Cancel all" of one drop: its file that sends stops, its file that is checked goes, the other drop's file stays.
    name: "cancel-one-batch-of-two",
    enters: ["cancelled", "sending", "done"],
    history: {
      actions: [
        add("a.png", 1, 1),
        add("b.png", 1, 2),
        add("c.png", 1, 2),
        { t: "checked", id: "a.png", have: false },
        { t: "checked", id: "b.png", have: false },
        { t: "cancel-batch", batch: 2 },
        { t: "cancel-batch", batch: 2 },
        { t: "sent", id: "a.png" },
        { t: "cancel-batch", batch: 1 },
      ],
    },
  },
  {
    // The speed is that of the last 3 s: a sample of exactly 3 s ago is dropped, a newer one is kept.
    name: "progress-keeps-the-last-three-seconds",
    enters: ["sending"],
    history: {
      actions: [
        add("a.png"),
        { t: "checked", id: "a.png", have: false },
        { t: "progress", id: "a.png", received: 250_000 },
        { t: "online" },
        { t: "online" },
        { t: "online" },
        { t: "online" },
        { t: "online" },
        { t: "progress", id: "a.png", received: 500_000 },
        { t: "progress", id: "a.png", received: 500_000 },
      ],
    },
  },
];

defineOracle({
  id: "shared.browser.uploads-machine",
  owns: ["shared/browser/uploads.ts"],
  law: {
    id: "SHARED.BROWSER_UPLOADS_STATE_AND_VIEWS",
    statement:
      "uploads step matches the reference state machine (3-slot concurrency, pause/retry backoff, offline/online recovery, cancel/cancel-batch, admin limit raise); by its own states and effects no file leaves the list or is in it twice, each send, check, pause, landing, abort and removal is told exactly when its file needs it, a lost connection is tried again once, and every file has its one sign (a row, a problem with a fix, or its batch's count); sizeText/raiseTo/problemOf/rowOf/alertsOf/agentAlert/neverCame/noPlace/pageOf/swept/elementOf format upload status, alerts, and HTML element ranges accurately.",
    authority: "shared/browser/uploads.ts",
  },
  arbitrary: Arbitrary.schema(UploadHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    fixed: uploadHistories,
  },
  states: ["sending", "pausing", "offline", "done", "refused", "failed", "cancelled"],
  reached(plan: UploadHistory) {
    const r = new Set<string>();
    for (const [st] of runUploadTrace(toEvents(plan), modelUploadStep)) {
      if (!st.online) r.add("offline");
      for (const f of st.files) {
        if (f.state.t === "sending") r.add("sending");
        if (f.state.t === "pausing") r.add("pausing");
        if (f.state.t === "done" || f.state.t === "refused" || f.state.t === "failed" || f.state.t === "cancelled") r.add(f.state.t);
      }
    }
    return r;
  },
  model(plan: UploadHistory) {
    return {
      constants: { slots: 3, tries: 3, pauses: [1000, 3000], speedMs: 3000, againMs: 3000 },
      trace: runUploadTrace(toEvents(plan), modelUploadStep),
      lostOrTwice: [],
      views: {
        slotLimitCappedAt3: true,
        fourthStartsOnSent: true,
        cancelBatchOnlyActive: true,
        cancelBatchEmptyNoop: true,
        refusedWhileSendingAborts: true,
        failedTerminalAfter3Tries: true,
        goneRechecksAtOnce: true,
        retryFromFailed: true,
        ...SHOWN,
      },
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive(plan: UploadHistory, observe) {
        const trace = runUploadTrace(toEvents(plan), step);

        // 4 files -> at most 3 sending, 4th waits and starts when 1st finishes
        let s4 = initial(null);
        [s4] = step(s4, {
          t: "add",
          batch: 1,
          files: [
            { id: "f1", name: "f1", size: 1000 },
            { id: "f2", name: "f2", size: 1000 },
            { id: "f3", name: "f3", size: 1000 },
            { id: "f4", name: "f4", size: 1000 },
          ],
        });
        for (const id of ["f1", "f2", "f3", "f4"]) [s4] = step(s4, { t: "checked", id, have: false });
        const slotLimitCappedAt3 = s4.files.filter((u) => u.state.t === "sending").length === 3 && s4.files[3].state.t === "waiting";
        let sentFx: Effect[] = [];
        [s4, sentFx] = step(s4, { t: "sent", id: "f1" });
        const fourthStartsOnSent = s4.files[3].state.t === "sending" && sentFx.some((f) => f.t === "send" && f.id === "f4");

        // cancel-batch cancels only active in batch, leaves done untouched
        let cbFx: Effect[] = [];
        [s4, cbFx] = step(s4, { t: "cancel-batch", batch: 1 });
        const cancelBatchOnlyActive =
          s4.files[0].state.t === "done" &&
          s4.files.slice(1).every((u) => u.state.t === "cancelled") &&
          cbFx.filter((f) => f.t === "abort").length === 3;
        const [s4Again, cbEmptyFx] = step(s4, { t: "cancel-batch", batch: 1 });
        const cancelBatchEmptyNoop = s4Again === s4 && cbEmptyFx.length === 0;

        // refused while sending aborts; failed 3 tries -> failed; gone -> checking; retry -> checking
        let sf = initial(50);
        [sf] = step(sf, {
          t: "add",
          batch: 1,
          files: [
            { id: "r1", name: "r1", size: 1000 },
            { id: "x1", name: "x1", size: 1000 },
          ],
        });
        [sf] = step(sf, { t: "checked", id: "r1", have: false });
        const [, refFx] = step(sf, { t: "refused", id: "r1", why: { t: "other", text: "folder exists" } });
        const refusedWhileSendingAborts = refFx.some((f) => f.t === "abort" && f.id === "r1");
        let fxG: Effect[] = [];
        [sf, fxG] = step(sf, { t: "failed", id: "x1", why: "gone", gone: true });
        const goneRechecksAtOnce = sf.files[1].state.t === "checking" && fxG.some((f) => f.t === "check" && f.id === "x1");
        [sf] = step(sf, { t: "failed", id: "x1", why: "500" }); // tries=2 -> pausing(checking)
        [sf] = step(sf, { t: "resume", id: "x1" }); // back to checking
        [sf] = step(sf, { t: "failed", id: "x1", why: "500" }); // tries=3 -> failed
        const failedTerminalAfter3Tries = sf.files[1].state.t === "failed";
        let retryFx: Effect[] = [];
        [sf, retryFx] = step(sf, { t: "retry", id: "x1" });
        const retryFromFailed = sf.files[1].state.t === "checking" && sf.files[1].tries === 0 && retryFx.some((f) => f.t === "check");

        observe("uploads", {
          constants: { slots: SLOTS, tries: TRIES, pauses: PAUSES, speedMs: SPEED_MS, againMs: AGAIN_MS },
          trace,
          lostOrTwice: lostOrTwice(toEvents(plan), trace),
          views: {
            slotLimitCappedAt3,
            fourthStartsOnSent,
            cancelBatchOnlyActive,
            cancelBatchEmptyNoop,
            refusedWhileSendingAborts,
            failedTerminalAfter3Tries,
            goneRechecksAtOnce,
            retryFromFailed,
            ...shownByUploads(),
          },
        });
      },
    },
  ],
  check(_p, trace, expected) {
    return differs("SHARED.BROWSER_UPLOADS_STATE_AND_VIEWS", "uploads", obsOf(trace, "uploads"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-exceeding-3-upload-slots",
      law: "SHARED.BROWSER_UPLOADS_STATE_AND_VIEWS",
      history: "slots-retry-offline-fixed-and-views",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "uploads"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  views: {
                    ...((o.value as Record<string, unknown>).views as Record<string, unknown>),
                    slotLimitCappedAt3: false,
                  },
                },
              }
            : o
        );
      },
    },
  ],
  determinism: true,
});
