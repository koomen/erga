// Erga Oracles for System 4 Page Runtime (`page-runtime/room/`):
//   - page-runtime/room/comments-state.ts (comments-laws.ts)
//   - page-runtime/room/history.ts (dual real <-> toy differential)
//   - page-runtime/room/file-handle.ts
//   - page-runtime/room/frame-state.ts & page-runtime/room/keeper-state.ts

import { Arbitrary, Schema } from "effect";
import * as Y from "yjs";
import { authors, DocSet, putText, textAt } from "../../../document/model/content.ts";
import { fileHandle, filePathOf } from "../../../page-runtime/room/file-handle.ts";
import {
  step as frameStep,
  type Editing as FrameEditing,
  type FrameEvent,
  type State as FrameState,
} from "../../../page-runtime/room/frame-state.ts";
import { keepStep, type Keeping } from "../../../page-runtime/room/keeper-state.ts";
import type { Author } from "../../../shared/author.ts";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";
import "./comments-laws.ts";
import "./room-helpers.ts";
import "./room-uploads-edits.ts";
import "./room-drop.ts";
import "./room-marks.ts";
import "./room-frame.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

// ===========================================================================
// ORACLE 4: Page file handles & safe path resolution (`page-runtime/room/file-handle.ts`)
// ===========================================================================

const FilePathProbeSchema = Schema.Struct({
  page: Schema.Literals(["index.html", "notes/a.html", "a/b/c.html"]),
  raw: Schema.Literals([
    "main.typ",
    "./data/a%20b.csv?x=1#y",
    "../main.tex",
    "/main.tex",
    "%2e%2e/secret.txt",
    "/%2e%2e/etc/passwd",
    "%2E%2E/out.txt",
    "sub/%2e%2e/%2e%2e/secret.txt",
    "..%5csecret.txt",
    "https://example.com/a.typ",
    "//example.com/a.typ",
    "",
    "/",
  ]),
  from: Schema.Literals([-5, 0, 2, 100]),
  to: Schema.Literals([0, 3, 5, 200]),
  insert: Schema.Literals(["", "X", "Paper"]),
});

type FilePathProbe = typeof FilePathProbeSchema.Type;

defineOracle({
  id: "page.file-handle",
  owns: ["page-runtime/room/file-handle.ts"],
  law: {
    id: "file-handle-safe-paths-and-edits",
    statement:
      "filePathOf rejects schemes, empty paths, and literal or percent-encoded/backslash '..' escapes above document root; fileHandle clamps replace bounds, stamps delete-only edits, suppresses self-echo, and delivers remote deltas or undefined on whole-file reset; with make, a missing file has an empty handle that no empty edit makes and the first insert does, and two docs that make one path at once have one file with one text once they sync.",
    authority: "page-runtime/room/file-handle.ts",
  },
  arbitrary: Arbitrary.schema(FilePathProbeSchema),
  states: ["path-accepted", "path-traversal-rejected", "replace-clamped"],
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      {
        name: "percent-encoded-traversal-blocked",
        enters: ["path-traversal-rejected", "replace-clamped"],
        build: (): FilePathProbe => ({ page: "index.html", raw: "%2e%2e/secret.txt", from: 100, to: 5, insert: "X" }),
      },
      {
        name: "relative-query-decoded",
        enters: ["path-accepted", "replace-clamped"],
        build: (): FilePathProbe => ({ page: "notes/a.html", raw: "../main.tex", from: 2, to: 5, insert: "" }),
      },
    ],
  },
  model: (h) => {
    const resolveModel = (page: string, raw: string): string | null => {
      if (!raw || /^[a-z][a-z0-9+.-]*:|^\/\//i.test(raw)) return null;
      const out = raw.startsWith("/") ? [] : page.split("/").slice(0, -1);
      for (const seg of raw.split(/[?#]/)[0]!.split("/")) {
        let dec = seg;
        try {
          dec = decodeURIComponent(seg);
        } catch {}
        for (const p of dec.split(/[\\/]/)) {
          if (!p || p === ".") continue;
          if (p === "..") {
            if (!out.length) return null;
            out.pop();
          } else out.push(p);
        }
      }
      return out.join("/") || null;
    };
    const init = "= Title";
    const a = Math.max(0, Math.min(h.from, init.length));
    const b = Math.max(a, Math.min(h.to, init.length));
    const after = init.slice(0, a) + h.insert + init.slice(b);
    return {
      resolved: resolveModel(h.page, h.raw),
      after,
      stamped: b > a && !h.insert,
      missingHandle: true,
      made: ["", null, h.insert || null],
      madeOnce: h.insert ? [1, true] : [0, true],
      selfEcho: 0,
      remoteDelta: [{ from: 0, to: 0, insert: "!" }],
      resetChangesUndefined: true,
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        const resolved = filePathOf(h.page, h.raw);
        if (resolved === null) observe("reach", "path-traversal-rejected");
        else observe("reach", "path-accepted");
        const doc = new DocSet();
        const me = { user: "ada", name: "Ada" } as Author;
        // (No carets here: the room says none.)
        const NO_ROOM = { setCursor() {}, peers: () => [], awareness: { on() {}, off() {} } };
        putText(doc, "main.typ", new Y.Text("= Title"));
        const missingHandle = fileHandle(doc, () => me, "missing.typ", NO_ROOM) === null;
        const handle = fileHandle(doc, () => me, "main.typ", NO_ROOM)!;
        let selfEcho = 0;
        const deltas: unknown[] = [];
        const stop = handle.subscribe((_txt, ch) => {
          deltas.push(ch);
        });
        handle.replace(h.from, h.to, h.insert);
        selfEcho = deltas.length;
        observe("reach", "replace-clamped");
        const after = handle.text;
        const stamped = authors(doc.tree).get(String(doc.clientID))?.user === "ada";
        doc.transact(() => textAt(doc, "main.typ")!.insert(0, "!"), "remote");
        putText(doc, "main.typ", new Y.Text("reset"));
        stop();
        // With make: a file not there yet; and the same file made in two docs at once, which then sync.
        const made = fileHandle(doc, () => me, "new.txt", NO_ROOM, true)!;
        const madeText = made.text;
        made.replace(h.from, h.to, "");
        const unmade = textAt(doc, "new.txt")?.toString() ?? null;
        made.replace(h.from, h.to, h.insert);
        const two = [new DocSet(), new DocSet()];
        two.forEach((d, i) => fileHandle(d, () => me, "n.txt", NO_ROOM, true)!.replace(0, 0, h.insert && h.insert + i));
        Y.applyUpdate(two[0]!.tree, Y.encodeStateAsUpdate(two[1]!.tree));
        Y.applyUpdate(two[1]!.tree, Y.encodeStateAsUpdate(two[0]!.tree));
        const at = (d: DocSet) => [...d.tree.getMap<string>("paths").values()].filter((p) => p == "n.txt").length;
        observe("out", {
          resolved,
          after,
          stamped,
          missingHandle,
          made: [madeText, unmade, textAt(doc, "new.txt")?.toString() ?? null],
          madeOnce: [
            at(two[0]!),
            at(two[1]!) == at(two[0]!) && textAt(two[0]!, "n.txt")?.toString() === textAt(two[1]!, "n.txt")?.toString(),
          ],
          selfEcho,
          remoteDelta: deltas[0],
          resetChangesUndefined: deltas[1] === undefined,
        });
      },
    },
  ],
  check: (_h, trace, exp) => {
    const out = obsOf(trace, "out") as typeof exp;
    if (out.resolved !== null && out.resolved.split(/[\\/]/).includes("..")) {
      return violation("file-handle-safe-paths-and-edits", "resolved", "filePathOf returned '..' segment", {
        actual: out.resolved,
        expected: null,
      });
    }
    return differs("file-handle-safe-paths-and-edits", "out", out, exp, "file-handle diverged") ?? pass;
  },
  calibrations: [
    {
      name: "dotdot-escape-caught",
      law: "file-handle-safe-paths-and-edits",
      difference: "'..' segment",
      history: "percent-encoded-traversal-blocked",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out" ? { checkpoint: o.checkpoint, value: { ...(o.value as object), resolved: "../secret.txt" } } : o
        ),
    },
  ],
  determinism: true,
});

// ===========================================================================
// ORACLE 5: Frame & Keeper state machines (`frame-state.ts`, `keeper-state.ts`)
// ===========================================================================

const FrameAndKeeperSchema = Schema.Struct({
  frameOps: Schema.Array(
    Schema.Union([
      Schema.Struct({ type: Schema.Literal("told"), mode: Schema.Literals(["edit", "standby"]), key: Schema.Literals(["k1", "k2"]) }),
      Schema.Struct({ type: Schema.Literal("view") }),
      Schema.Struct({ type: Schema.Literal("loaded"), runOffset: Schema.Literals([-1, 0, 1]) }),
      Schema.Struct({ type: Schema.Literal("joined"), runOffset: Schema.Literals([-1, 0, 1]) }),
      Schema.Struct({ type: Schema.Literal("failed"), runOffset: Schema.Literals([-1, 0]) }),
      Schema.Struct({ type: Schema.Literal("reload") }),
      Schema.Struct({ type: Schema.Literal("reload-stopped") }),
      Schema.Struct({ type: Schema.Literal("flushed"), runOffset: Schema.Literals([-1, 0]) }),
    ])
  ).check(Schema.isMinLength(1), Schema.isMaxLength(12)),
  keeperOps: Schema.Array(Schema.Struct({ found: Schema.Literals(["none", "e1", "e2"]), base: Schema.Boolean })).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(8)
  ),
});

type FrameAndKeeperHistory = typeof FrameAndKeeperSchema.Type;

const mkMode = (mode: "edit" | "standby", key: string): FrameEditing =>
  ({ mode, key, room: "/r", page: "index.html", me: { user: "ada", name: "Ada" } }) as unknown as FrameEditing;

defineOracle({
  id: "page.frame-and-keeper-state",
  owns: ["page-runtime/room/frame-state.ts", "page-runtime/room/keeper-state.ts"],
  law: {
    id: "frame-run-isolation-and-keeper-epoch",
    statement:
      "frame-state ignores stale-run waits, cancels reload on reload-stopped/standby/view, and increments run on each fresh start; keeper-state clears foreign epochs on first write and permanently refuses once epoch changes.",
    authority: "page-runtime/room/frame-state.ts, page-runtime/room/keeper-state.ts",
  },
  arbitrary: Arbitrary.schema(FrameAndKeeperSchema),
  states: ["frame-editing", "frame-reloading", "frame-stale-ignored", "keeper-keeping", "keeper-refused"],
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      {
        name: "stale-run-ignored-and-keeper-epoch-refusal",
        enters: ["frame-editing", "frame-reloading", "frame-stale-ignored", "keeper-keeping", "keeper-refused"],
        build: (): FrameAndKeeperHistory => ({
          frameOps: [
            { type: "told", mode: "edit", key: "k1" },
            { type: "loaded", runOffset: -1 },
            { type: "loaded", runOffset: 0 },
            { type: "joined", runOffset: 0 },
            { type: "reload" },
            { type: "reload-stopped" },
            { type: "reload" },
            { type: "flushed", runOffset: 0 },
            { type: "view" },
          ],
          keeperOps: [
            { found: "e2", base: false },
            { found: "e1", base: true },
            { found: "e2", base: false },
            { found: "e1", base: false },
          ],
        }),
      },
    ],
  },
  model: (h) => {
    let fs: FrameState = { phase: "idle", run: 0 };
    const fTrace = h.frameOps.map((op) => {
      const ev: FrameEvent =
        op.type === "told"
          ? { type: "told", mode: mkMode(op.mode, op.key) }
          : "runOffset" in op
            ? { type: op.type, run: fs.run + op.runOffset }
            : op;
      let effects: string[] = [];
      if (ev.type === "view") {
        fs = { phase: "stopped", run: fs.run };
        effects = ["stop"];
      } else if (ev.type === "told") {
        if (!("mode" in fs)) {
          fs = { phase: "starting", run: fs.run + 1, mode: ev.mode };
          effects = ["start"];
        } else if (fs.phase === "standby" && ev.mode.mode === "edit") {
          fs = { ...fs, phase: "editing", mode: ev.mode };
          effects = ["edit"];
        } else if ((fs.phase === "editing" || fs.phase === "reloading") && ev.mode.mode !== "edit") {
          fs = { ...fs, phase: "standby", mode: ev.mode };
          effects = ["rest"];
        } else {
          fs = { ...fs, mode: ev.mode };
        }
      } else if (ev.type === "reload") {
        if (fs.phase === "editing") {
          fs = { ...fs, phase: "reloading" };
          effects = ["flush"];
        }
      } else if (ev.type === "reload-stopped") {
        if (fs.phase === "reloading") {
          fs = { ...fs, phase: "editing" };
          effects = ["keep"];
        }
      } else if (ev.run === fs.run) {
        if (ev.type === "loaded" && fs.phase === "starting") {
          fs = { ...fs, phase: "joining" };
          effects = ["join"];
        } else if (ev.type === "joined" && fs.phase === "joining") {
          fs = { ...fs, phase: fs.mode.mode === "edit" ? "editing" : "standby" };
          effects = fs.phase === "editing" ? ["edit"] : [];
        } else if (ev.type === "failed" && fs.phase === "joining") {
          effects = ["retry"];
        } else if (ev.type === "flushed" && fs.phase === "reloading") {
          effects = ["reload"];
        }
      }
      return { phase: fs.phase, run: fs.run, effects };
    });
    let ks: Keeping = "fresh";
    const kTrace = h.keeperOps.map((op) => {
      const found = op.found === "none" ? null : op.found;
      if (ks === "refused") return { state: ks, effects: [] as string[] };
      if (ks === "fresh") {
        ks = "keeping";
        return { state: ks, effects: found === "e1" ? ["record", "add"] : ["clear", "record", "add"] };
      }
      if (found !== "e1") {
        ks = "refused";
        return { state: ks, effects: [] as string[] };
      }
      return { state: ks, effects: op.base ? ["record", "add"] : ["add"] };
    });
    return { fTrace, kTrace };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        let fs: FrameState = { phase: "idle", run: 0 };
        const fTrace = h.frameOps.map((op) => {
          const ev: FrameEvent =
            op.type === "told"
              ? { type: "told", mode: mkMode(op.mode, op.key) }
              : "runOffset" in op
                ? { type: op.type, run: fs.run + op.runOffset }
                : op;
          if ("run" in ev && ev.run !== fs.run) observe("reach", "frame-stale-ignored");
          const r = frameStep(fs, ev);
          fs = r.state;
          if (fs.phase === "editing") observe("reach", "frame-editing");
          if (fs.phase === "reloading") observe("reach", "frame-reloading");
          return { phase: fs.phase, run: fs.run, effects: r.effects };
        });
        let ks: Keeping = "fresh";
        const kTrace = h.keeperOps.map((op) => {
          const r = keepStep(ks, "e1", op.found === "none" ? null : op.found, op.base);
          ks = r.state;
          if (ks === "keeping") observe("reach", "keeper-keeping");
          if (ks === "refused") observe("reach", "keeper-refused");
          return r;
        });
        observe("out", { fTrace, kTrace });
      },
    },
  ],
  check: (_h, trace, exp) =>
    differs("frame-run-isolation-and-keeper-epoch", "out", obsOf(trace, "out"), exp, "frame/keeper diverged") ?? pass,
  calibrations: [
    {
      name: "keeper-write-after-refused-caught",
      law: "frame-run-isolation-and-keeper-epoch",
      difference: "diverged",
      history: "stale-run-ignored-and-keeper-epoch-refusal",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as { fTrace: unknown; kTrace: { effects: string[] }[] }),
                  kTrace: (o.value as { kTrace: { effects: string[] }[] }).kTrace.map((k, i) => (i === 3 ? { ...k, effects: ["add"] } : k)),
                },
              }
            : o
        ),
    },
  ],
  determinism: true,
});
