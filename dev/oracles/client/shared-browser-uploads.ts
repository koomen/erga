// Oracles for shared/browser dropped-file placement and upload state machine:
//   - shared/browser/dropped.ts
//   - shared/browser/uploads.ts

import { Arbitrary, Schema } from "effect";
import { droppedFiles, placeIn } from "../../../shared/browser/dropped.ts";
import {
  AGAIN_MS,
  agentAlert,
  agentKey,
  alertsOf,
  batchKey,
  elementOf,
  fileKey,
  initial,
  neverCame,
  noPlace,
  PAUSES,
  pageOf,
  placeKey,
  problemOf,
  raiseTo,
  rowOf,
  SLOTS,
  SPEED_MS,
  sizeText,
  step,
  swept,
  TRIES,
  type Effect,
  type Event,
  type State,
  type Up,
} from "../../../shared/browser/uploads.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";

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
      return [{ ...s, files: [...s.files.filter((u) => !ids.has(u.id)), ...added] }, [...checks, { t: "show" }]];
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

const UploadActionSchema = Schema.Union([
  Schema.Struct({ t: Schema.Literal("add"), id: Schema.Literals(["a.png", "b.png", "c.png", "d.png"]), sizeMb: Schema.Literals([1, 60]) }),
  Schema.Struct({ t: Schema.Literal("checked"), id: Schema.Literals(["a.png", "b.png", "c.png", "d.png"]), have: Schema.Boolean }),
  Schema.Struct({ t: Schema.Literal("progress"), id: Schema.Literals(["a.png", "b.png"]), received: Schema.Literals([250_000, 500_000]) }),
  Schema.Struct({ t: Schema.Literal("sent"), id: Schema.Literals(["a.png", "b.png", "c.png", "d.png"]) }),
  Schema.Struct({ t: Schema.Literal("lost"), id: Schema.Literals(["a.png", "b.png"]) }),
  Schema.Struct({ t: Schema.Literal("online") }),
  Schema.Struct({ t: Schema.Literal("failed"), id: Schema.Literals(["a.png", "b.png"]), gone: Schema.Boolean }),
  Schema.Struct({ t: Schema.Literal("resume"), id: Schema.Literals(["a.png", "b.png"]) }),
  Schema.Struct({ t: Schema.Literal("retry"), id: Schema.Literals(["a.png", "b.png"]) }),
  Schema.Struct({ t: Schema.Literal("cancel"), id: Schema.Literals(["a.png", "b.png"]) }),
  Schema.Struct({ t: Schema.Literal("fixed"), maxMb: Schema.Literals([100]) }),
]);

const UploadHistorySchema = Schema.Struct({
  actions: Schema.Array(UploadActionSchema).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
});
type UploadHistory = typeof UploadHistorySchema.Type;

function toEvents(plan: UploadHistory): Event[] {
  let now = 10_000;
  return plan.actions.map((a): Event => {
    now += 500;
    if (a.t === "add") return { t: "add", batch: 1, files: [{ id: a.id, name: a.id, size: a.sizeMb * MB }] };
    if (a.t === "checked") return { t: "checked", id: a.id, have: a.have };
    if (a.t === "progress") return { t: "progress", id: a.id, received: a.received, now };
    if (a.t === "sent") return { t: "sent", id: a.id };
    if (a.t === "lost") return { t: "lost", id: a.id };
    if (a.t === "online") return { t: "online" };
    if (a.t === "failed") return { t: "failed", id: a.id, why: "503", gone: a.gone };
    if (a.t === "resume") return { t: "resume", id: a.id };
    if (a.t === "retry") return { t: "retry", id: a.id };
    if (a.t === "cancel") return { t: "cancel", id: a.id };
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

defineOracle({
  id: "shared.browser.uploads-machine",
  owns: ["shared/browser/uploads.ts"],
  law: {
    id: "SHARED.BROWSER_UPLOADS_STATE_AND_VIEWS",
    statement:
      "uploads step matches the reference state machine (3-slot concurrency, pause/retry backoff, offline/online recovery, cancel/cancel-batch, admin limit raise); sizeText/raiseTo/problemOf/rowOf/alertsOf/agentAlert/neverCame/noPlace/pageOf/swept/elementOf format upload status, alerts, and HTML element ranges accurately.",
    authority: "shared/browser/uploads.ts",
  },
  arbitrary: Arbitrary.schema(UploadHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    fixed: [
      {
        name: "slots-retry-offline-fixed-and-views",
        enters: ["sending", "pausing", "offline", "done"],
        history: {
          actions: [
            { t: "add", id: "a.png", sizeMb: 1 },
            { t: "add", id: "b.png", sizeMb: 60 },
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
    ],
  },
  states: ["sending", "pausing", "offline", "done"],
  reached(plan: UploadHistory) {
    const r = new Set<string>();
    for (const [st] of runUploadTrace(toEvents(plan), modelUploadStep)) {
      if (!st.online) r.add("offline");
      for (const f of st.files) {
        if (f.state.t === "sending") r.add("sending");
        if (f.state.t === "pausing") r.add("pausing");
        if (f.state.t === "done") r.add("done");
      }
    }
    return r;
  },
  model(plan: UploadHistory) {
    return {
      constants: { slots: 3, tries: 3, pauses: [1000, 3000], speedMs: 3000, againMs: 3000 },
      trace: runUploadTrace(toEvents(plan), modelUploadStep),
      views: {
        sizes: { tiny: "1 KB", kb: "86 KB", mbDec: "1.5 MB", mbWhole: "2 MB", mbBig: "64 MB", gb: "4.98 GB", gbWhole: "2 GB" },
        raises: { r1: 50, r75: 100, r500: 500, r501: null },
        keys: { batch: "upload:7", file: "upload-file:a.png", agent: "upload-agent:a.png", place: "upload-place:a.png" },
        slotLimitCappedAt3: true,
        fourthStartsOnSent: true,
        cancelBatchOnlyActive: true,
        cancelBatchEmptyNoop: true,
        refusedWhileSendingAborts: true,
        failedTerminalAfter3Tries: true,
        goneRechecksAtOnce: true,
        retryFromFailed: true,
        problems: {
          none: null,
          failedActions: ["retry", "remove"],
          sizeAdminActions: ["raise", "remove"],
          sizeAdminLabel: "Raise the limit to 100 MB",
          sizeNonAdminActions: ["remove"],
          sizeTooBigAdminActions: ["remove"],
          spaceTitle: "“big.zip” does not fit",
          otherLead: "Not added.",
        },
        alertsActive: {
          alertCount: 2,
          batchTitle: "Uploading 2 files",
          batchHasCancelAll: true,
          batchEtaSec: "4 s left",
          row0State: "running",
          row1State: "waiting",
        },
        alertsOfflineSingle: {
          title: "Uploading solo.png",
          line: "1 file · waiting for the connection",
          minLeftEta: "3 min left",
        },
        alertsEnded: [{ key: "upload:1", title: "1 file uploaded" }, { key: "upload:2" }],
        agentAlerts: {
          genericMine: "your agent",
          genericOther: "Bob’s agent",
          namedMine: "Alice, your agent",
          namedOther: "Bob, Bob’s agent",
          waitingState: "waiting",
          runningState: "running",
          zeroSizeP: 0,
        },
        neverCameTitle: "“clip.mp4” never came",
        noPlaceWithWhyPoint: true,
        noPlacePlain: true,
        pageOfCount: 2,
        sweptSameRefWhenActive: true,
        sweptDropsDoneBatch: true,
        elements: {
          centeredP: { from: 9, to: 73 },
          inlineImg: { from: 3, to: 30 },
          anchorEscaped: { from: 4, to: 40 },
          missing: null,
        },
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

        // problemOf checks
        const mkUp = (id: string, name: string, size: number, state: Up["state"]): Up => ({
          id,
          batch: 1,
          name,
          size,
          state,
          received: 0,
          samples: [],
          tries: 0,
        });
        const pFailed = problemOf(mkUp("f", "doc.pdf", 100, { t: "failed", why: "500" }), true)!;
        const pSizeAdmin = problemOf(mkUp("s", "vid.mp4", 75 * MB, { t: "refused", why: { t: "size", limitMb: 50 } }), true)!;
        const pSizeUser = problemOf(mkUp("s", "vid.mp4", 75 * MB, { t: "refused", why: { t: "size", limitMb: 50 } }), false)!;
        const pSizeHuge = problemOf(mkUp("h", "huge.bin", 600 * MB, { t: "refused", why: { t: "size", limitMb: 500 } }), true)!;
        const pSpace = problemOf(
          mkUp("sp", "big.zip", 100 * MB, { t: "refused", why: { t: "space", limitGb: 5, used: 4.98 * 1e9 } }),
          true
        )!;
        const pOther = problemOf(mkUp("o", "dir", 10, { t: "refused", why: { t: "other", text: "exists" } }), true)!;

        // alertsOf / rowOf / pageOf / swept
        const sAct: State = {
          online: true,
          maxMb: 50,
          files: [
            {
              id: "p1.png",
              batch: 1,
              name: "p1.png",
              size: 1_000_000,
              state: { t: "sending" },
              received: 600_000,
              samples: [
                [1000, 500_000],
                [2000, 600_000],
              ], // 100 KB/s, 400 KB left -> 4 s left
              tries: 0,
            },
            mkUp("p2.png", "p2.png", 0, { t: "waiting" }),
            mkUp("bad.bin", "bad.bin", 70 * MB, { t: "refused", why: { t: "size", limitMb: 50 } }),
          ],
        };
        const aAct = alertsOf(sAct, 2000, true);
        const r0 = rowOf(sAct, sAct.files[0], 2000);
        const r1 = rowOf(sAct, sAct.files[1], 2000);

        const sOffSingle: State = {
          online: false,
          maxMb: 50,
          files: [mkUp("solo.png", "solo.png", 1000, { t: "waiting" })],
        };
        const aOff = alertsOf(sOffSingle, 2000, false);

        // ETA >= 90s -> minutes
        const sSlow: State = {
          online: true,
          maxMb: 50,
          files: [
            {
              id: "slow.bin",
              batch: 1,
              name: "slow.bin",
              size: 200_000,
              state: { t: "sending" },
              received: 20_000,
              samples: [
                [1000, 19_000],
                [2000, 20_000],
              ], // 1000 B/s, 180s -> 3 min left
              tries: 0,
            },
          ],
        };
        const minLeftEta = rowOf(sSlow, sSlow.files[0], 2000).detail?.split(" · ")[1] ?? "";

        const sEnded: State = {
          online: true,
          maxMb: 50,
          files: [
            { ...mkUp("done1", "done1", 10, { t: "done" }), batch: 1 },
            { ...mkUp("canc2", "canc2", 10, { t: "cancelled" }), batch: 2 },
          ],
        };
        const aEnded = alertsOf(sEnded, 2000, false).ended;

        const agGenMine = agentAlert("dir/a.png", { login: "alice", name: "Alice", via: "api", size: 1000, until: 1 }, 0, true);
        const agGenOther = agentAlert("a.png", { login: "bob", name: "Bob", via: "api", size: 1000, got: 500, until: 1 }, 100, false);
        const agNamedMine = agentAlert("a.png", { login: "alice", name: "Alice", size: 1000, got: 500, until: 1 }, 100, true);
        const agNamedOther = agentAlert("a.png", { login: "bob", name: "Bob", size: 0, got: 0, until: 1 }, 0, false);

        const nc = neverCame("videos/clip.mp4");
        const npFull = noPlace("img/a.png", "read-only block", "about.html", { x: 10, y: 20 });
        const npPlain = noPlace("a.png", "", "index.html");

        const pg = pageOf(
          {
            online: true,
            maxMb: 50,
            files: [sAct.files[0], sAct.files[2], mkUp("done", "done", 10, { t: "done" })],
          },
          2000,
          true
        );

        const sweptSameRefWhenActive = swept(sAct) === sAct;
        const sweptDropsDoneBatch = swept(sEnded).files.length === 0;

        const centeredHtml = `<p>hi</p>\n  <p style="text-align: center"><img alt="x" src="a+b.png"></p><p>z</p>`;
        const inlineHtml = `<p><img src="a+b.png" alt="y"></p>`;
        const linkHtml = `see <a href="a&amp;b&quot;c.pdf">a&b</a> ok`;

        observe("uploads", {
          constants: { slots: SLOTS, tries: TRIES, pauses: PAUSES, speedMs: SPEED_MS, againMs: AGAIN_MS },
          trace,
          views: {
            sizes: {
              tiny: sizeText(10),
              kb: sizeText(86_000),
              mbDec: sizeText(1_500_000),
              mbWhole: sizeText(2_000_000),
              mbBig: sizeText(64_000_000),
              gb: sizeText(4_980_000_000),
              gbWhole: sizeText(2_000_000_000),
            },
            raises: { r1: raiseTo(1), r75: raiseTo(75 * MB), r500: raiseTo(500 * MB), r501: raiseTo(501 * MB) },
            keys: { batch: batchKey(7), file: fileKey("a.png"), agent: agentKey("a.png"), place: placeKey("a.png") },
            slotLimitCappedAt3,
            fourthStartsOnSent,
            cancelBatchOnlyActive,
            cancelBatchEmptyNoop,
            refusedWhileSendingAborts,
            failedTerminalAfter3Tries,
            goneRechecksAtOnce,
            retryFromFailed,
            problems: {
              none: problemOf(mkUp("w", "w", 10, { t: "waiting" }), true),
              failedActions: pFailed.actions.map((a) => a.id),
              sizeAdminActions: pSizeAdmin.actions.map((a) => a.id),
              sizeAdminLabel: pSizeAdmin.actions[0].label,
              sizeNonAdminActions: pSizeUser.actions.map((a) => a.id),
              sizeTooBigAdminActions: pSizeHuge.actions.map((a) => a.id),
              spaceTitle: pSpace.title,
              otherLead: pOther.lead,
            },
            alertsActive: {
              alertCount: aAct.alerts.length,
              batchTitle: aAct.alerts[0].title,
              batchHasCancelAll: (aAct.alerts[0].actions ?? []).some((a) => a.id === "cancel-all"),
              batchEtaSec: r0.detail?.split(" · ")[1] ?? "",
              row0State: r0.state,
              row1State: r1.state,
            },
            alertsOfflineSingle: {
              title: aOff.alerts[0].title,
              line: aOff.alerts[0].line ?? "",
              minLeftEta,
            },
            alertsEnded: aEnded,
            agentAlerts: {
              genericMine: agGenMine.by?.name ?? "",
              genericOther: agGenOther.by?.name ?? "",
              namedMine: agNamedMine.by?.name ?? "",
              namedOther: agNamedOther.by?.name ?? "",
              waitingState: agGenMine.rows?.[0]?.state ?? "",
              runningState: agGenOther.rows?.[0]?.state ?? "",
              zeroSizeP: agNamedOther.p ?? -1,
            },
            neverCameTitle: nc.title,
            noPlaceWithWhyPoint: (npFull.detail?.includes("read-only block") ?? false) && (npFull.fix?.includes("(10, 20)") ?? false),
            noPlacePlain:
              !(npPlain.detail?.includes("The page gave this reason") ?? true) && !(npPlain.fix?.includes("at the point") ?? true),
            pageOfCount: pg.length,
            sweptSameRefWhenActive,
            sweptDropsDoneBatch,
            elements: {
              centeredP: elementOf(centeredHtml, "a+b.png"),
              inlineImg: elementOf(inlineHtml, "a+b.png"),
              anchorEscaped: elementOf(linkHtml, 'a&b"c.pdf'),
              missing: elementOf("<p>nothing</p>", "missing.png"),
            },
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
