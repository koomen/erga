// Oracles for Document Room Workspace, Nearest-line diagnostics, HTML fault detection, and Room opening.
// Owned modules: document/room/workspace.ts, document/room/nearest.ts, document/room/faults.ts, document/room/open.ts.

import * as Effect from "effect/Effect";
import { Arbitrary, Schema } from "effect";
import * as Y from "yjs";
import { files as yFiles, assets as yAssets, folders as yFolders, roomInfo as yRoomInfo } from "../../../document/model/content.ts";
import { broke } from "../../../document/room/faults.ts";
import { filesNote, nearestLine, nearestNote } from "../../../document/room/nearest.ts";
import { openRoom } from "../../../document/room/open.ts";
import { Participants } from "../../../document/room/participants.ts";
import type { Participant, Room } from "../../../document/room/room.ts";
import { modelPath, Workspace, WorkspaceError } from "../../../document/room/workspace.ts";
import type { DocumentDeps, DocumentInfo } from "../../../document/life/document.ts";
import { MemoryBlobs, MemoryStorage } from "../../../tests/helpers/memory-store.ts";
import { defineOracle, differs, pass, type OracleTarget } from "../index.ts";
import {
  driveMerges,
  driveShared,
  type MergeHistory,
  MergeHistorySchema,
  modelMerges,
  SHARED_CASE_NAMES,
  SHARED_CASES,
  type SharedCase,
} from "./write-merges.ts";
import { ToyWorkspace, type ToyWsOutcome } from "./toy.ts";

// ============================================================================
// 1. Workspace differential (`document/room/workspace.ts`)
// ============================================================================

const WS_PATHS = ["index.html", "./index.html", "/notes.md", "sub/page.html", "pic.png", "missing.txt", "../escape.txt", "", "/"] as const;

const WsOpSchema = Schema.Union([
  Schema.Struct({ op: Schema.Literal("read"), path: Schema.Literals(WS_PATHS) }),
  Schema.Struct({
    op: Schema.Literal("edit"),
    path: Schema.Literals(WS_PATHS),
    oldText: Schema.Literals(["Hello", "  world", "dup", "MISSING", "", "Hello  world", "Hello world"]),
    newText: Schema.Literals(["Hi", "  earth", "ONE", "Hello", "<b>broken"]),
    replaceAll: Schema.Boolean,
  }),
  Schema.Struct({
    op: Schema.Literal("editTwo"),
    path: Schema.Literals(["index.html", "sub/page.html"]),
    overlap: Schema.Boolean,
  }),
  Schema.Struct({ op: Schema.Literal("editEmpty"), path: Schema.Literals(["index.html"]) }),
  Schema.Struct({
    op: Schema.Literal("change"),
    path: Schema.Literals(["index.html", "pic.png", "missing.txt"]),
    stale: Schema.Boolean,
    noop: Schema.Boolean,
  }),
  Schema.Struct({
    op: Schema.Literal("write"),
    path: Schema.Literals(WS_PATHS),
    mode: Schema.Literals(["replace", "appendTail", "prependHead", "same"]),
  }),
  Schema.Struct({
    op: Schema.Literal("external"),
    path: Schema.Literals(["index.html", "sub/page.html"]),
    kind: Schema.Literals(["append", "replaceHello"]),
  }),
  Schema.Struct({ op: Schema.Literal("canEdit"), value: Schema.Boolean }),
]);

const WsHistorySchema = Schema.Struct({
  only: Schema.Literals(["none", "index.html"]),
  ops: Schema.Array(WsOpSchema).check(Schema.isMaxLength(12)),
});
type WsHistory = typeof WsHistorySchema.Type;

function makeStubRoom(initFiles: Record<string, string>, initAssets: string[], initFolders: string[]) {
  const doc = new Y.Doc();
  doc.transact(() => {
    for (const [k, v] of Object.entries(initFiles)) {
      const t = new Y.Text();
      t.insert(0, v);
      yFiles(doc).set(k, t);
    }
    for (const a of initAssets) yAssets(doc).set(a, "hash-" + a);
    for (const f of initFolders) yFolders(doc).set(f, true);
  });
  let editable = true;
  const p: Participant = {
    act: { login: "ada" },
    author: { user: "ada", name: "Ada", color: "#12a594", kind: "person" },
    canEdit: () => editable,
  };
  const room = {
    doc,
    as: (_part: Participant, fn: () => void) => {
      if (!editable) throw new Error("read only");
      doc.transact(fn);
    },
    refusal: (part: Participant) => (part.canEdit() ? null : { why: "view", message: "read only" }),
  } as unknown as Room;
  return { doc, room, p, setEditable: (v: boolean) => (editable = v) };
}

const INIT_FILES = {
  "index.html": "<p>Hello  world</p>\n<p>dup and dup</p>\n<p>tail</p>",
  "sub/page.html": "<h1>Hello</h1>\n<p>sub body</p>",
};
const INIT_ASSETS = ["pic.png"];
const INIT_FOLDERS = ["sub", "empty"];

function runToyWorkspace(h: WsHistory) {
  const toy = new ToyWorkspace({
    files: INIT_FILES,
    assets: INIT_ASSETS,
    folders: INIT_FOLDERS,
    only: h.only === "none" ? null : h.only,
  });
  const outcomes: ToyWsOutcome[] = [];
  for (const op of h.ops) {
    if (op.op === "canEdit") {
      toy.canEdit = op.value;
      continue;
    }
    if (op.op === "external") {
      const cur = toy.files.get(op.path);
      if (cur != null) {
        if (op.kind === "append") toy.externalWrite(op.path, cur + "\n<p>ext</p>");
        else {
          const at = cur.indexOf("Hello");
          if (at >= 0) toy.externalWrite(op.path, cur.slice(0, at) + "EXT" + cur.slice(at + 5));
        }
      }
      continue;
    }
    if (op.op === "read") outcomes.push(toy.read(op.path));
    else if (op.op === "edit") outcomes.push(toy.edit(op.path, [{ oldText: op.oldText, newText: op.newText, replaceAll: op.replaceAll }]));
    else if (op.op === "editTwo") {
      const edits = op.overlap
        ? [
            { oldText: "Hello", newText: "A" },
            { oldText: "ello", newText: "B" },
          ]
        : [
            { oldText: "Hello  world", newText: "HI" },
            { oldText: "tail", newText: "END_TAIL" },
          ];
      outcomes.push(toy.edit(op.path, edits));
    } else if (op.op === "editEmpty") outcomes.push(toy.edit(op.path, []));
    else if (op.op === "change") {
      const cur = toy.files.get(op.path) ?? "";
      const was = op.stale ? cur + "!" : cur;
      const changes = op.noop ? [] : [{ from: 0, to: 0, insert: "<!--c-->" }];
      outcomes.push(toy.change(op.path, was, changes));
    } else if (op.op === "write") {
      const clean = op.path
        .split(/[\\/]/)
        .filter((s) => s && s !== "." && s !== "..")
        .join("/");
      const baseText = toy.files.get(clean) ?? "";
      const content =
        op.mode === "same"
          ? baseText
          : op.mode === "appendTail"
            ? baseText + "\n<p>w</p>"
            : op.mode === "prependHead"
              ? "<!--h-->\n" + baseText
              : "<p>fresh</p>";
      outcomes.push(toy.write(op.path, content));
    }
  }
  const snap: Record<string, string> = {};
  for (const k of [...toy.files.keys()].sort()) snap[k] = toy.files.get(k)!;
  return {
    outcomes,
    paths: toy.paths(),
    folders: toy.folderList(),
    isTextIndex: toy.isText("index.html"),
    isTextPic: toy.isText("pic.png"),
    seenIndex: toy.hasSeen("index.html"),
    files: snap,
    cursorValid: true,
    messagesValid: true,
  };
}

function driveRealWorkspace(h: WsHistory, observe: (cp: string, val: unknown) => void): void {
  const { doc, room, p, setEditable } = makeStubRoom(INIT_FILES, INIT_ASSETS, INIT_FOLDERS);
  let cursorMoves = 0;
  let lastCursorPath: string | null = null;
  let lastCursorPos: number | null = null;
  const ws = new Workspace(room, p, h.only === "none" ? null : h.only, (path, anchor) => {
    cursorMoves++;
    lastCursorPath = path;
    const abs = Y.createAbsolutePositionFromRelativePosition(anchor, doc);
    lastCursorPos = abs ? abs.index : null;
  });

  const runEff = <A>(eff: Effect.Effect<A, WorkspaceError>): { ok: true; value: A } | { ok: false; reason: string; message: string } => {
    const res = Effect.runSync(Effect.result(eff));
    return res._tag === "Success"
      ? { ok: true, value: res.success }
      : { ok: false, reason: res.failure.reason, message: res.failure.message };
  };

  const outcomes: ToyWsOutcome[] = [];
  let messagesValid = true;
  for (const op of h.ops) {
    if (op.op === "canEdit") {
      setEditable(op.value);
      continue;
    }
    if (op.op === "external") {
      const t = yFiles(doc).get(op.path);
      if (t) {
        doc.transact(() => {
          if (op.kind === "append") t.insert(t.length, "\n<p>ext</p>");
          else {
            const s = t.toString();
            const at = s.indexOf("Hello");
            if (at >= 0) {
              t.delete(at, 5);
              t.insert(at, "EXT");
            }
          }
        });
      }
      continue;
    }
    if (op.op === "read") {
      const r = runEff(ws.read(op.path));
      if (!r.ok) {
        messagesValid &&= r.message.length > 0;
        if (r.reason === "noPath") messagesValid &&= r.message === "give a file path";
        if (r.reason === "outside") messagesValid &&= r.message.includes("outside");
        if (r.reason === "binary") messagesValid &&= r.message.includes("not text");
        if (r.reason === "missing") messagesValid &&= r.message.includes("doesn't exist");
        outcomes.push({ ok: false, reason: r.reason });
      } else {
        const clean = Effect.runSync(modelPath(op.path));
        outcomes.push({ ok: true, kind: "read", path: clean, text: r.value });
      }
      continue;
    }
    if (op.op === "edit") {
      const r = runEff(ws.edit(op.path, [{ oldText: op.oldText, newText: op.newText, replaceAll: op.replaceAll }]));
      if (!r.ok) {
        messagesValid &&= r.message.length > 0;
        if (r.reason === "changed") messagesValid &&= r.message.includes("changed since");
        if (r.reason === "notFound") {
          messagesValid &&= r.message.includes("isn't in the current text");
          if (op.oldText === "MISSING") {
            const cur = yFiles(doc)
              .get(Effect.runSync(modelPath(op.path)))
              ?.toString();
            const isSame = ws.seenAt(Effect.runSync(modelPath(op.path))) != null && cur === INIT_FILES["index.html"];
            if (isSame)
              messagesValid &&= r.message.includes("same as when you last read it") && r.message.includes("Check oldText against it.");
          }
        }
        if (r.reason === "readOnly") messagesValid &&= r.message.includes("only view");
        outcomes.push({ ok: false, reason: r.reason });
      } else {
        const changed = !r.value.summary.startsWith("No change:");
        const loose = r.value.summary.includes("found with other white space") ? [0] : [];
        if (loose.length) messagesValid &&= r.value.summary.includes("(oldText: found with other white space");
        if (changed) {
          messagesValid &&= r.value.summary.startsWith(`Edited ${r.value.path} (`);
          messagesValid &&= lastCursorPath === r.value.path && lastCursorPos === r.value.at;
        }
        if (op.newText === "<b>broken" && changed && r.value.path.endsWith(".html")) {
          messagesValid &&= r.value.summary.includes("<b> is not closed");
        }
        const text = yFiles(doc).get(r.value.path)?.toString() ?? "";
        outcomes.push({ ok: true, kind: "edit", path: r.value.path, changed, loose, text });
      }
      continue;
    }
    if (op.op === "editTwo") {
      const edits = op.overlap
        ? [
            { oldText: "Hello", newText: "A" },
            { oldText: "ello", newText: "B" },
          ]
        : [
            { oldText: "Hello  world", newText: "HI" },
            { oldText: "tail", newText: "END_TAIL" },
          ];
      const r = runEff(ws.edit(op.path, edits));
      if (!r.ok) outcomes.push({ ok: false, reason: r.reason });
      else {
        const changed = !r.value.summary.startsWith("No change:");
        const text = yFiles(doc).get(r.value.path)?.toString() ?? "";
        if (changed) {
          const expectedEnd = text.indexOf("END_TAIL") + "END_TAIL".length;
          messagesValid &&= r.value.summary.includes("2 changes") && r.value.at === expectedEnd && lastCursorPos === expectedEnd;
        }
        outcomes.push({ ok: true, kind: "edit", path: r.value.path, changed, loose: [], text });
      }
      continue;
    }
    if (op.op === "editEmpty") {
      const r = runEff(ws.edit(op.path, []));
      outcomes.push(
        r.ok ? { ok: true, kind: "edit", path: r.value.path, changed: false, loose: [], text: "" } : { ok: false, reason: r.reason }
      );
      continue;
    }
    if (op.op === "change") {
      const cur = yFiles(doc).get(op.path)?.toString() ?? "";
      const was = op.stale ? cur + "!" : cur;
      const changes = op.noop ? [] : [{ from: 0, to: 0, insert: "<!--c-->" }];
      const r = runEff(ws.change(op.path, was, changes));
      if (!r.ok) outcomes.push({ ok: false, reason: r.reason });
      else {
        const changed = !r.value.summary.startsWith("No change");
        if (changed) messagesValid &&= r.value.summary.startsWith(`Edited ${r.value.path} (`) && lastCursorPos === r.value.at;
        const text = yFiles(doc).get(r.value.path)?.toString() ?? "";
        outcomes.push({ ok: true, kind: "change", path: r.value.path, changed, text });
      }
      continue;
    }
    if (op.op === "write") {
      const cleanR = runEff(modelPath(op.path));
      const baseText = cleanR.ok ? (yFiles(doc).get(cleanR.value)?.toString() ?? "") : "";
      const content =
        op.mode === "same"
          ? baseText
          : op.mode === "appendTail"
            ? baseText + "\n<p>w</p>"
            : op.mode === "prependHead"
              ? "<!--h-->\n" + baseText
              : "<p>fresh</p>";
      const r = runEff(ws.write(op.path, content));
      if (!r.ok) {
        if (r.reason === "single") messagesValid &&= r.message.includes("single file");
        outcomes.push({ ok: false, reason: r.reason });
      } else {
        const created = r.value.summary.startsWith("Created ");
        const changed = !r.value.summary.startsWith("No change");
        if (created) messagesValid &&= r.value.at === content.length && lastCursorPos === content.length;
        else if (changed) messagesValid &&= r.value.summary.startsWith(`Wrote ${r.value.path}.`) && lastCursorPos === r.value.at;
        const text = yFiles(doc).get(r.value.path)?.toString() ?? "";
        outcomes.push({ ok: true, kind: "write", path: r.value.path, created, changed, text });
      }
    }
  }

  const snap: Record<string, string> = {};
  for (const k of [...yFiles(doc).keys()].sort()) snap[k] = yFiles(doc).get(k)!.toString();
  const seenVal = ws.seenAt("index.html");
  const seenNullOk = ws.seenAt("never-seen.txt") === null;

  observe("trace", {
    outcomes,
    paths: ws.paths(),
    folders: ws.folders(),
    isTextIndex: ws.isText("index.html"),
    isTextPic: ws.isText("pic.png"),
    seenIndex: seenVal != null && typeof seenVal === "number" && seenNullOk,
    files: snap,
    cursorValid: cursorMoves === 0 || (lastCursorPath != null && lastCursorPos != null && lastCursorPos >= 0),
    messagesValid,
  });
}

function hasRebaseConflict(h: WsHistory): string | null {
  const seen = new Set<string>();
  const extDirty = new Set<string>();
  const norm = (p: string) =>
    p
      .split(/[\\/]/)
      .filter((s) => s && s !== "." && s !== "..")
      .join("/");
  for (const op of h.ops) {
    if (op.op === "external") {
      extDirty.add(op.path);
    } else if (op.op === "read") {
      const p = norm(op.path);
      seen.add(p);
      extDirty.delete(p);
    } else if (op.op === "edit" || op.op === "editTwo" || op.op === "change") {
      seen.add(norm(op.path));
    } else if (op.op === "write") {
      const p = norm(op.path);
      if (seen.has(p) && extDirty.has(p) && op.mode !== "prependHead") {
        return "overlapping-rebase-heuristic";
      }
      seen.add(p);
      extDirty.delete(p);
    }
  }
  return null;
}

defineOracle<WsHistory, WsHistory, ReturnType<typeof runToyWorkspace> | null>({
  id: "workspace.room-ops",
  owns: ["document/room/workspace.ts"],
  law: {
    id: "workspace.room-ops",
    statement:
      "Workspace read/edit/change/write enforce path containment, readOnly, binary, single-file, stale-read changed detection, rebase merging, HTML fault notes, and cursor placement identically to ToyWorkspace.",
    authority: "document/room/workspace.ts",
  },
  arbitrary: Arbitrary.schema(WsHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    fixed: [
      {
        name: "stale-read-changed-vs-notFound",
        history: {
          only: "none",
          ops: [
            { op: "read", path: "./index.html" },
            { op: "edit", path: "index.html", oldText: "MISSING", newText: "Hi", replaceAll: false },
            { op: "external", path: "index.html", kind: "replaceHello" },
            { op: "edit", path: "index.html", oldText: "Hello", newText: "Hi", replaceAll: false },
            { op: "edit", path: "index.html", oldText: "MISSING", newText: "Hi", replaceAll: false },
          ],
        },
      },
      {
        name: "loose-whitespace-multi-edit-and-html-fault",
        history: {
          only: "none",
          ops: [
            { op: "edit", path: "index.html", oldText: "Hello world", newText: "<b>broken", replaceAll: false },
            { op: "edit", path: "index.html", oldText: "dup", newText: "ONE", replaceAll: false },
            { op: "edit", path: "index.html", oldText: "dup", newText: "ONE", replaceAll: true },
            { op: "editTwo", path: "sub/page.html", overlap: true },
            { op: "editEmpty", path: "index.html" },
          ],
        },
      },
      {
        name: "two-disjoint-edits-cursor-and-noop",
        history: {
          only: "none",
          ops: [
            { op: "read", path: "index.html" },
            { op: "edit", path: "index.html", oldText: "Hello", newText: "Hello", replaceAll: false },
            { op: "editTwo", path: "index.html", overlap: false },
            { op: "write", path: "index.html", mode: "same" },
            { op: "write", path: "/notes.md", mode: "replace" },
          ],
        },
      },
      {
        name: "rebase-disjoint-write-and-single-file-restriction",
        history: {
          only: "index.html",
          ops: [
            { op: "read", path: "index.html" },
            { op: "external", path: "index.html", kind: "append" },
            { op: "write", path: "index.html", mode: "prependHead" },
            { op: "write", path: "/notes.md", mode: "replace" },
            { op: "write", path: "pic.png", mode: "replace" },
          ],
        },
      },
      {
        name: "readonly-and-change-and-paths",
        history: {
          only: "none",
          ops: [
            { op: "read", path: "../escape.txt" },
            { op: "read", path: "" },
            { op: "read", path: "pic.png" },
            { op: "read", path: "missing.txt" },
            { op: "change", path: "index.html", stale: true, noop: false },
            { op: "change", path: "index.html", stale: false, noop: true },
            { op: "change", path: "index.html", stale: false, noop: false },
            { op: "canEdit", value: false },
            { op: "edit", path: "index.html", oldText: "Hello", newText: "Hi", replaceAll: false },
            { op: "write", path: "/notes.md", mode: "replace" },
            { op: "change", path: "index.html", stale: false, noop: false },
          ],
        },
      },
    ],
  },
  targets: [
    { name: "real", kind: "real", drive: driveRealWorkspace },
    { name: "toy", kind: "toy", drive: (h, o) => o("trace", runToyWorkspace(h)) },
  ],
  differential: { against: ["real", "toy"], allow: hasRebaseConflict },
  model: (h) => (hasRebaseConflict(h) ? null : runToyWorkspace(h)),
  check: (_p, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "trace")?.value;
    if (expected === null) return pass;
    return differs("workspace.room-ops", "trace", actual, expected) ?? pass;
  },
});

// ============================================================================
// 1b. A write from what the agent remembers keeps what others did (`document/room/workspace.ts`)
// ============================================================================

defineOracle<MergeHistory, MergeHistory, ReturnType<typeof modelMerges>>({
  id: "workspace.write-merges",
  owns: ["document/room/workspace.ts", "document/api/operations.ts"],
  law: {
    id: "workspace.write-merges",
    statement:
      "An agent's edit or write changes only what its content differs in from what it last read or wrote: what others changed since stays, also over two writes with no read between, and after a document_api (which shows it no file) or a grep (which shows it one line: it has seen that line as it is now, and no other); a tag that both changed keeps the others' value, and the write says which line was not applied.",
    authority: "document/room/workspace.ts; document/api/operations.ts",
  },
  arbitrary: Arbitrary.schema(MergeHistorySchema),
  histories: {
    fixedSeeds: [0, 1, 2],
    runs: 60,
    fixed: [
      {
        // The agent's change of a line to a word that another also gave it, beside a line that another added with the
        // line's old word: the added line was read as the old one, and took the agent's word.
        name: "a-change-both-made-leaves-the-line-another-added-with-the-old-word",
        history: {
          steps: [
            { op: "writeBoth", cls: "c", word: "two" },
            { op: "otherAppend", word: "two" },
            { op: "other", line: 2, word: "x" },
            { op: "writeBoth", cls: "b", word: "x" },
          ],
        },
      },
      {
        // A search showed the agent a line that others changed, beside a line that others added after it: the two read
        // as one change, so the shown line was not taken as seen, and the agent's write of the line as it saw it was
        // told that its change there was not applied.
        name: "a-searched-line-beside-a-line-others-added-is-seen",
        history: {
          steps: [
            { op: "otherAppend", word: "two" },
            { op: "otherTag", line: 2, cls: "b" },
            { op: "grep", line: 2 },
            { op: "otherTag", line: 2, cls: "c" },
            { op: "writeTag", line: 2, cls: "b" },
          ],
        },
      },
      {
        name: "write-after-own-edit-keeps-what-others-typed",
        history: {
          steps: [
            { op: "other", line: 1, word: "red" },
            { op: "edit", line: 2, word: "blue" },
            { op: "write", line: 0, word: "one" },
          ],
        },
      },
      {
        name: "second-write-with-no-read-between-keeps-what-others-typed",
        history: {
          steps: [
            { op: "other", line: 1, word: "red" },
            { op: "write", line: 0, word: "one" },
            { op: "write", line: 2, word: "two" },
          ],
        },
      },
      {
        name: "a-search-shows-the-agent-one-line-and-a-list-of-edits-none",
        history: {
          steps: [
            { op: "other", line: 1, word: "red" },
            { op: "grep", line: 0 },
            { op: "write", line: 0, word: "one" },
            { op: "otherAppend", word: "x" },
            { op: "apis" },
            { op: "write", line: 2, word: "two" },
          ],
        },
      },
      {
        name: "others-append-while-the-agent-writes-twice",
        history: {
          steps: [
            { op: "otherAppend", word: "x" },
            { op: "write", line: 0, word: "one" },
            { op: "otherAppend", word: "red" },
            { op: "write", line: 1, word: "two" },
            { op: "write", line: 1, word: "two" },
          ],
        },
      },
      {
        name: "edit-of-a-line-others-changed-says-changed-until-read",
        history: {
          steps: [
            { op: "other", line: 0, word: "red" },
            { op: "edit", line: 0, word: "blue" },
            { op: "write", line: 1, word: "x" },
            { op: "edit", line: 0, word: "blue" },
            { op: "read" },
            { op: "edit", line: 0, word: "blue" },
          ],
        },
      },
      {
        name: "a-tag-both-changed-stays-the-others-and-is-not-written-later",
        history: {
          steps: [
            { op: "otherTag", line: 0, cls: "b" },
            { op: "writeTag", line: 0, cls: "c" },
            { op: "writeTag", line: 1, cls: "c" },
            { op: "write", line: 2, word: "two" },
          ],
        },
      },
      {
        name: "a-write-applied-in-part-says-so",
        history: {
          steps: [
            { op: "otherTag", line: 0, cls: "b" },
            { op: "other", line: 1, word: "red" },
            { op: "writeBoth", cls: "c", word: "two" },
            { op: "writeBoth", cls: "c", word: "x" },
          ],
        },
      },
      {
        name: "a-change-that-the-agent-and-others-both-made-is-made-one-time",
        history: {
          steps: [
            { op: "other", line: 1, word: "two" },
            { op: "otherTag", line: 0, cls: "b" },
            { op: "grep", line: 2 },
            { op: "write", line: 1, word: "two" },
            { op: "writeBoth", cls: "b", word: "red" },
            { op: "other", line: 2, word: "x" },
            { op: "edit", line: 2, word: "x" },
            { op: "write", line: 2, word: "x" },
          ],
        },
      },
      {
        name: "a-line-of-the-agent-after-the-others-new-line-leaves-theirs-one-time",
        history: {
          steps: [
            { op: "otherAppend", word: "two" },
            { op: "other", line: 1, word: "red" },
            { op: "otherTag", line: 2, cls: "c" },
            { op: "grep", line: 0 },
            { op: "writeSeen", word: "blue" },
            { op: "otherAppend", word: "x" },
            { op: "writeSeen", word: "one" },
            { op: "write", line: 0, word: "two" },
          ],
        },
      },
      {
        name: "a-line-that-a-search-showed-is-seen-and-the-others-are-not",
        history: {
          steps: [
            { op: "other", line: 0, word: "two" },
            { op: "other", line: 1, word: "red" },
            { op: "otherTag", line: 1, cls: "b" },
            { op: "grep", line: 1 },
            { op: "edit", line: 1, word: "blue" },
            { op: "write", line: 2, word: "x" },
            { op: "writeTag", line: 1, cls: "c" },
            { op: "edit", line: 0, word: "one" },
          ],
        },
      },
      {
        name: "an-edit-of-every-match-then-a-write-keeps-what-others-typed",
        history: {
          steps: [
            { op: "other", line: 1, word: "two" },
            { op: "otherAppend", word: "red" },
            { op: "editAll", cls: "b" },
            { op: "write", line: 0, word: "blue" },
            { op: "writeTag", line: 2, cls: "c" },
          ],
        },
      },
      {
        name: "an-edit-of-every-match-is-not-remembered-in-a-line-that-others-changed",
        history: {
          steps: [
            { op: "writeTag", line: 1, cls: "b" },
            { op: "otherTag", line: 1, cls: "a" },
            { op: "editAll", cls: "c" },
            { op: "writeTag", line: 1, cls: "b" },
            { op: "writeTag", line: 1, cls: "a" },
          ],
        },
      },
      {
        name: "a-page-edit-then-a-write-keeps-what-others-typed",
        history: {
          steps: [
            { op: "other", line: 1, word: "two" },
            { op: "callEdit", line: 0, word: "red" },
            { op: "write", line: 2, word: "blue" },
            { op: "otherTag", line: 1, cls: "c" },
            { op: "callEdit", line: 1, word: "x" },
            { op: "callEdit", line: 2, word: "x" },
            { op: "writeTag", line: 0, cls: "b" },
          ],
        },
      },
    ],
  },
  targets: [{ name: "real", kind: "real", drive: async (h, observe) => observe("merged", await driveMerges(h)) }],
  model: modelMerges,
  check: (_p, trace, expected) =>
    expected === null
      ? pass
      : (differs("workspace.write-merges", "merged", trace.find((o) => o.checkpoint === "merged")?.value, expected) ?? pass),
});

defineOracle<{ name: SharedCase }, { name: SharedCase }, { text: string; said: string; agreed?: string }>({
  id: "workspace.write-shared-change",
  owns: ["document/room/workspace.ts", "document/model/merge.ts"],
  law: {
    id: "workspace.write-shared-change",
    statement:
      "A text that others put in and that the agent's write has too (it learned of it from the person, not from an answer of the room's) is put in one time: the same text, or a text of the agent's with it inside, or with the words around it taken out. Another text in the same place, or a removal of theirs, is not shared: both sides' texts stay.",
    authority: "document/room/workspace.ts; document/model/merge.ts",
  },
  arbitrary: Arbitrary.schema(Schema.Struct({ name: Schema.Literals(SHARED_CASE_NAMES) })),
  histories: { fixedSeeds: [0], runs: 5, fixed: SHARED_CASE_NAMES.map((name) => ({ name, history: { name } })) },
  targets: [{ name: "real", kind: "real", drive: async (h, observe) => observe("written", await driveShared(h.name)) }],
  model: (h) => {
    const c: { text: string; current: string; agreed?: string } = SHARED_CASES[h.name];
    return {
      text: c.text,
      said: c.text == c.current ? "No change to index" : "Wrote index",
      ...(c.agreed != null ? { agreed: c.agreed } : {}),
    };
  },
  check: (_p, trace, expected) =>
    differs("workspace.write-shared-change", "written", trace.find((o) => o.checkpoint === "written")?.value, expected) ?? pass,
});

// ============================================================================
// 2. Nearest line diagnostics (`document/room/nearest.ts`)
// ============================================================================

const NearestSchema = Schema.Struct({
  lines: Schema.Array(
    Schema.Literals([
      "  <h1>Trip to Lisbon</h1>",
      "  <p>Hello world</p>  <p>Hello earth</p>",
      "  <p>We go in May.</p>",
      "plain",
      "",
      "a".repeat(200),
      "x".repeat(201),
      "  café naïve résumé",
    ])
  ).check(Schema.isMinLength(1), Schema.isMaxLength(6)),
  oldText: Schema.Literals([
    "<h1>Trip to Porto</h1>",
    "  <p>Hello earthlings</p>",
    "<h1>Trip to Lisbon</h1>\n  <p>Hallo world</p>",
    "<h1>Trip to Lisbon</h1>\n<p>Hello world</p>",
    "  <p>We go in May.</p>\n  <p>Extra trailing line</p>",
    "\n  <h1>Trip to Lisbon</h1>",
    "  <h1>Trip to Lisbon</h1>\n  <p>Hello world</p>",
    "   \n  \n",
    "zzz-not-here",
    "pl",
    "a".repeat(200) + "!",
    "x".repeat(201) + "!",
    "café naïve X",
  ]),
  fileCount: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 45 })),
});
type NearestCase = typeof NearestSchema.Type;

function refNearest(current: string, oldText: string): { line: number; text: string; at: number } | null {
  const old = oldText.split("\n");
  const first = old.findIndex((l) => l.trim().length > 0);
  if (first < 0) return null;
  const lines = current.split("\n");
  const want = old[first]!.trimStart();
  const head = want.slice(0, 4);
  const common = (a: string, b: string) => {
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
    return i;
  };
  const show = (s: string) => (s.length > 200 ? s.slice(0, 200) + "…" : s);
  let best = -1;
  let from = 0;
  let most = 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    let pos = l.indexOf(head);
    while (pos >= 0) {
      const n = common(l.slice(pos), want);
      if (n > most) {
        best = i;
        from = pos;
        most = n;
      }
      pos = l.indexOf(head, pos + 1);
    }
  }
  if (best < 0) return null;
  for (let j = first; j < old.length; j++) {
    const line = lines[best + j - first];
    if (line === undefined) return { line: lines.length, text: show(lines[lines.length - 1]!), at: lines[lines.length - 1]!.length + 1 };
    const mine = j === first ? want : old[j]!;
    const at = j === first ? from : 0;
    const n = common(line.slice(at), mine);
    const last = j === old.length - 1;
    if (n < mine.length || (!last && at + n < line.length)) return { line: best + j - first + 1, text: show(line), at: at + n + 1 };
  }
  return { line: best + 1, text: show(lines[best]!), at: 1 };
}

const realNearestTarget: OracleTarget<NearestCase> = {
  name: "real",
  kind: "real",
  drive(c, observe) {
    const doc = c.lines.join("\n");
    const res = nearestLine(doc, c.oldText);
    const note = nearestNote(doc, c.oldText);
    const paths = Array.from({ length: c.fileCount }, (_, i) => `f${i}.html`);
    const fn = filesNote(paths);
    observe("out", { res, note, fn });
  },
};

defineOracle<NearestCase, NearestCase, { res: ReturnType<typeof refNearest>; note: string; fn: string }>({
  id: "workspace.nearest",
  owns: ["document/room/nearest.ts"],
  law: {
    id: "workspace.nearest",
    statement:
      "nearestLine, nearestNote, and filesNote match exact 1-based line/column matching, best-occurrence selection, 200-char truncation, EOF handling, and 40-file list formatting.",
    authority: "document/room/nearest.ts",
  },
  arbitrary: Arbitrary.schema(NearestSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    fixed: [
      {
        name: "exact-200-vs-201-truncation",
        history: { lines: ["a".repeat(200), "x".repeat(201)], oldText: "a".repeat(200) + "!", fileCount: 40 },
      },
      { name: "over-200-truncation", history: { lines: ["x".repeat(201)], oldText: "x".repeat(201) + "!", fileCount: 42 } },
      {
        name: "multiple-occurrences-same-line",
        history: { lines: ["  <p>Hello world</p>  <p>Hello earth</p>"], oldText: "  <p>Hello earthlings</p>", fileCount: 1 },
      },
      {
        name: "multiline-trailing-chars-on-first",
        history: {
          lines: ["  <h1>Trip to Lisbon</h1> EXTRA", "  <p>Hello world</p>"],
          oldText: "<h1>Trip to Lisbon</h1>\n  <p>Hello world</p>",
          fileCount: 0,
        },
      },
      {
        name: "eof-past-doc",
        history: { lines: ["  <p>We go in May.</p>"], oldText: "  <p>We go in May.</p>\n  <p>Extra trailing line</p>", fileCount: 0 },
      },
      {
        name: "leading-blank-oldText-all-lines-match",
        history: { lines: ["  <h1>Trip to Lisbon</h1>"], oldText: "\n  <h1>Trip to Lisbon</h1>", fileCount: 2 },
      },
    ],
  },
  targets: [realNearestTarget],
  model: (c) => {
    const doc = c.lines.join("\n");
    const res = refNearest(doc, c.oldText);
    const note = res ? ` Nearest, line ${res.line}:\n  ${res.text}\nIt differs from oldText at character ${res.at} of that line.` : "";
    const paths = Array.from({ length: c.fileCount }, (_, i) => `f${i}.html`);
    const fn =
      c.fileCount === 0
        ? " The document has no files."
        : c.fileCount <= 40
          ? ` The files: ${paths.join(", ")}.`
          : ` The files: ${paths.slice(0, 40).join(", ")}, and ${c.fileCount - 40} more (ls lists them).`;
    return { res, note, fn };
  },
  check: (_p, trace, expected) => differs("workspace.nearest", "out", trace.find((o) => o.checkpoint === "out")?.value, expected) ?? pass,
});

// ============================================================================
// 3. HTML Faults (`document/room/faults.ts`)
// ============================================================================

const FaultsSchema = Schema.Struct({
  path: Schema.Literals(["index.html", "page.HTML", "page.htm", "notes.md", "data.json"]),
  beforeCount: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })),
  addedOpen: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 6 })),
  looseMode: Schema.Literals(["none", "exact30", "over30", "spaced", "liAfterList"]),
  includeValid: Schema.Boolean,
});
type FaultsCase = typeof FaultsSchema.Type;

const realFaultsTarget: OracleTarget<FaultsCase> = {
  name: "real",
  kind: "real",
  drive(c, observe) {
    const openRow = "<div><b>x</div>\n";
    const before = openRow.repeat(c.beforeCount);
    const valid = c.includeValid
      ? "<p>One<p>Two<p>a<br>b</p><ul><li>Head<ul><li>nest</li></ul></li></ul><div data-erga-noedit>raw<p>ok</p></div><button>ok<div>b</div></button>\n"
      : "";
    let loose = "";
    let expectedQuote = "";
    if (c.looseMode === "exact30") {
      expectedQuote = "a".repeat(30);
      loose = `<div>\n<p>a</p>\n  ${expectedQuote}\n</div>\n`;
    } else if (c.looseMode === "over30") {
      expectedQuote = "a".repeat(29) + "…";
      loose = `<div>\n<p>a</p>\n  ${"a".repeat(31)}\n</div>\n`;
    } else if (c.looseMode === "spaced") {
      expectedQuote = "two words";
      loose = `<div>\n\n  two   words\n<p>a</p>\n</div>\n`;
    } else if (c.looseMode === "liAfterList") {
      expectedQuote = "tail";
      loose = `<ul><li>Head<ul><li>x</li></ul>tail</li></ul>\n`;
    }
    // Put loose BEFORE addedOpen so sort-by-at ordering is verified!
    const after = before + valid + loose + openRow.repeat(c.addedOpen);

    const out = broke(c.path, before, after);
    const isHtml = /\.html?$/i.test(c.path);
    const hasLoose = c.looseMode !== "none";
    const expectedCount = isHtml ? c.addedOpen + (hasLoose ? 1 : 0) : 0;

    if (expectedCount === 0) {
      const codeOk =
        broke("app.js", "", "const x = 1;\n") === "" &&
        broke("app.js", "", "foo(const x = 1);\n").includes("1 problem in app.js:") &&
        broke("style.css", "", "body { color: red; }\n") === "" &&
        broke("style.css", "", "body { color: red;\n").includes("1 problem in style.css:");
      observe("out", { ok: out === "" && codeOk });
      return;
    }
    const lines = out.split("\n");
    const headerOk = lines[0] === `${expectedCount} problem${expectedCount === 1 ? "" : "s"} in its HTML:`;
    const footerOk = lines[lines.length - 1] === `Fix ${expectedCount === 1 ? "it" : "them"} now, or restore the last version.`;
    const cappedOk = expectedCount > 5 ? lines[lines.length - 2] === ` and ${expectedCount - 5} more` : !out.includes(" and ");
    const faultLines = lines.filter((l) => l.startsWith(" line "));
    const shownCountOk = faultLines.length === Math.min(5, expectedCount);
    // Verify loose appears FIRST (before later openRow faults) with exact quote & exact line number!
    const lineNums = faultLines.map((l) => Number(/^ line (\d+):/.exec(l)?.[1] ?? -1));
    const orderedOk = lineNums.every((n, i) => i === 0 || n >= lineNums[i - 1]!);
    const quoteOk = !hasLoose || faultLines[0]!.includes(`loose text "${expectedQuote}"`);
    const spacedLineOk = c.looseMode !== "spaced" || faultLines[0]!.startsWith(` line ${c.beforeCount + (c.includeValid ? 1 : 0) + 3}:`);
    observe("out", { ok: headerOk && footerOk && cappedOk && shownCountOk && orderedOk && quoteOk && spacedLineOk });
  },
};

defineOracle<FaultsCase, FaultsCase, { ok: boolean }>({
  id: "workspace.faults",
  owns: ["document/room/faults.ts"],
  law: {
    id: "workspace.faults",
    statement:
      "broke reports only newly introduced HTML faults sorted by position, handles <br>/li-head/noedit/atomic exclusions, exact 30-char truncation, whitespace collapsing, 5-fault cap, and singular/plural wording.",
    authority: "document/room/faults.ts",
  },
  arbitrary: Arbitrary.schema(FaultsSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    fixed: [
      {
        name: "exact-30-no-ellipsis",
        history: { path: "index.html", beforeCount: 1, addedOpen: 1, looseMode: "exact30", includeValid: true },
      },
      { name: "over-30-ellipsis", history: { path: "index.html", beforeCount: 0, addedOpen: 1, looseMode: "over30", includeValid: true } },
      {
        name: "spaced-loose-line-offset",
        history: { path: "index.html", beforeCount: 0, addedOpen: 2, looseMode: "spaced", includeValid: true },
      },
      {
        name: "li-after-nested-list",
        history: { path: "index.html", beforeCount: 0, addedOpen: 0, looseMode: "liAfterList", includeValid: true },
      },
      {
        name: "overflow-more-than-5",
        history: { path: "page.HTML", beforeCount: 0, addedOpen: 6, looseMode: "none", includeValid: false },
      },
      { name: "non-html-ignored", history: { path: "notes.md", beforeCount: 0, addedOpen: 3, looseMode: "over30", includeValid: false } },
    ],
  },
  targets: [realFaultsTarget],
  model: () => ({ ok: true }),
  check: (_p, trace, expected) => differs("workspace.faults", "out", trace.find((o) => o.checkpoint === "out")?.value, expected) ?? pass,
});

// ============================================================================
// 4. Open Room lifecycle (`document/room/open.ts`)
// ============================================================================

const OpenSchema = Schema.Struct({
  mode: Schema.Literals(["memory", "blobs", "disk-folder", "disk-only"]),
  editText: Schema.Literals(["<p>One</p>", "<p>Two</p>"]),
  folder: Schema.Literals(["docs", "assets"]),
  removeFolderAfter: Schema.Boolean,
  binaryBytes: Schema.Literals(["abc", "pngdata"]),
});
type OpenCase = typeof OpenSchema.Type;

const realOpenTarget: OracleTarget<OpenCase> = {
  name: "real",
  kind: "real",
  async drive(c, observe) {
    const storage = new MemoryStorage();
    const diskStorage = new MemoryStorage();
    const blobs = c.mode === "blobs" || c.mode === "disk-folder" ? new MemoryBlobs() : undefined;
    const isDisk = c.mode === "disk-folder" || c.mode === "disk-only";
    const only = c.mode === "disk-only";
    const activeStorage = isDisk ? diskStorage : storage;
    await activeStorage.put("files/index.html", new TextEncoder().encode("<p>Init</p>"));

    const touched: { author: string; paths: string[] }[] = [];
    let touchCount = 0;
    let diskStorageOnlyArg: string | null | undefined;
    const participants = new Participants(
      { all: () => [], tabOf: () => null, keep: () => {} },
      {
        isOpen: () => true,
        reopen: () => Effect.succeed(true),
        activity: () => {},
        viewed: () => Effect.succeed(null),
        greet: () => {},
        avatarOf: () => undefined,
        hello: async () => ({}),
        joined: () => {},
        left: () => {},
        cutVersion: async () => null,
        setTitle: async () => true,
      }
    );

    const info: DocumentInfo = {
      id: "doc1",
      owner: "ada",
      index: "index.html",
      created: 1000,
      ...(isDisk ? { disk: { path: "/tmp/proj", slug: "proj", ...(only ? { only: true } : {}) } } : {}),
    };
    const deps = {
      storage,
      blobs,
      disk: {
        storage: (o: string | null) => {
          diskStorageOnlyArg = o;
          return diskStorage;
        },
      },
      timing: { idleMs: 100, maxMs: 500, writeDelay: 0, fileDelay: 0 },
      log: () => {},
    } as unknown as DocumentDeps;

    const opened = await openRoom({
      deps,
      info,
      participants,
      touch: async () => {
        touchCount++;
      },
      edited: (author, paths) => {
        touched.push({ author, paths: [...paths].sort() });
      },
    });

    try {
      // Non-file roomInfo transaction MUST NOT trigger h.edited!
      const beforeRoomInfoCount = touched.length;
      opened.room.doc.transact(() => {
        yRoomInfo(opened.room.doc).set("note", "meta");
      });
      const ignoredNonFileTx = touched.length === beforeRoomInfoCount;

      // Direct Y.Doc edit with unknown origin -> SYSTEM attribution
      opened.room.doc.transact(
        () => {
          yFiles(opened.room.doc).get("index.html")!.insert(0, "<!--sys-->");
        },
        { unknownOrigin: true }
      );
      const sawSystem = touched.some((t) => t.author === "the system" && t.paths.includes("index.html"));

      // Participant edit
      const p = participants.of({ id: "ada", name: "Ada" }, undefined, true);
      opened.room.as(p, () => {
        const t = yFiles(opened.room.doc).get("index.html")!;
        t.delete(0, t.length);
        t.insert(0, c.editText);
      });

      // Binary asset via fileStore + room.fileChanged
      const bin = new Uint8Array([...c.binaryBytes].map((ch) => ch.charCodeAt(0)));
      await Effect.runPromise(opened.files.writeBytes!("pic.png", bin));
      await Effect.runPromise(opened.room.fileChanged("pic.png"));

      // Dangling asset ref in Y.Doc (no bytes in storage) must be omitted from current() & entries()
      opened.room.doc.transact(() => {
        yAssets(opened.room.doc).set("dangling.bin", "deadbeef");
      });

      // Folder ops
      await Effect.runPromise(opened.makeFolder(c.folder, { login: "ada", via: "their agent" }));
      const isFolderAfterMake = opened.isFolder(c.folder);
      const foldersAfterMake = opened.folders().includes(c.folder);

      // Extra file directly in activeStorage -> catchUp picks it up
      await activeStorage.put("files/extra.txt", new TextEncoder().encode("from-disk"));
      await opened.catchUp();

      const cur = await opened.current();
      const ent = await opened.entries();
      const indexText = new TextDecoder().decode(cur.get("index.html"));
      const extraText = new TextDecoder().decode(cur.get("extra.txt"));
      const hasPicCur = cur.has("pic.png") && new TextDecoder().decode(cur.get("pic.png")) === c.binaryBytes;
      const picEntry = ent.get("pic.png");
      // Disk mode never uses blobs even when deps.blobs is present!
      const hasPicEntry = picEntry != null && (c.mode === "blobs" ? "hash" in picEntry : picEntry instanceof Uint8Array);
      const noDangling = !cur.has("dangling.bin") && !ent.has("dangling.bin");
      const diskOnlyArgOk = isDisk ? diskStorageOnlyArg === (only ? "index.html" : null) : diskStorageOnlyArg === undefined;

      if (c.removeFolderAfter) {
        await Effect.runPromise(opened.removeFolder(c.folder, { login: "ada" }));
      }
      const isFolderFinal = opened.isFolder(c.folder);

      await Effect.runPromise(opened.settle());

      const sawAdaEdit = touched.some((t) => t.author === "ada" && t.paths.includes("index.html"));
      const sawAgentFolder = touched.some((t) => t.author === "ada, via their agent");
      const expectedExternalAuthor = isDisk ? "on disk" : "files uploaded";
      const sawExternalAuthor = touched.some((t) => t.author === expectedExternalAuthor && t.paths.includes("extra.txt"));

      const closePromise = opened.close();
      const closeReturnsPromise = closePromise instanceof Promise;
      await closePromise;

      observe("out", {
        ignoredNonFileTx,
        sawSystem,
        indexMatches: indexText === c.editText,
        extraMatches: extraText === "from-disk",
        hasPicCur,
        hasPicEntry,
        noDangling,
        diskOnlyArgOk,
        isFolderAfterMake,
        foldersAfterMake,
        folderFinalMatches: isFolderFinal === !c.removeFolderAfter,
        sawAdaEdit,
        sawAgentFolder,
        sawExternalAuthor,
        touchedStorage: touchCount > 0,
        closeReturnsPromise,
      });
    } catch (e) {
      await opened.close();
      throw e;
    }
  },
};

defineOracle<OpenCase, OpenCase, Record<string, boolean>>({
  id: "workspace.open",
  owns: ["document/room/open.ts"],
  law: {
    id: "workspace.open",
    statement:
      "openRoom selects storage/disk/blobs accurately, ignores non-file Yjs updates, attributes participant/system/external edits, omits dangling assets, and closes cleanly.",
    authority: "document/room/open.ts",
  },
  arbitrary: Arbitrary.schema(OpenSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 12,
    fixed: [
      {
        name: "memory-mode",
        history: { mode: "memory", editText: "<p>One</p>", folder: "docs", removeFolderAfter: true, binaryBytes: "abc" },
      },
      {
        name: "blobs-mode",
        history: { mode: "blobs", editText: "<p>Two</p>", folder: "assets", removeFolderAfter: false, binaryBytes: "pngdata" },
      },
      {
        name: "disk-folder",
        history: { mode: "disk-folder", editText: "<p>One</p>", folder: "docs", removeFolderAfter: true, binaryBytes: "abc" },
      },
      {
        name: "disk-only",
        history: { mode: "disk-only", editText: "<p>Two</p>", folder: "docs", removeFolderAfter: false, binaryBytes: "abc" },
      },
    ],
  },
  targets: [realOpenTarget],
  model: () => ({
    ignoredNonFileTx: true,
    sawSystem: true,
    indexMatches: true,
    extraMatches: true,
    hasPicCur: true,
    hasPicEntry: true,
    noDangling: true,
    diskOnlyArgOk: true,
    isFolderAfterMake: true,
    foldersAfterMake: true,
    folderFinalMatches: true,
    sawAdaEdit: true,
    sawAgentFolder: true,
    sawExternalAuthor: true,
    touchedStorage: true,
    closeReturnsPromise: true,
  }),
  check: (_p, trace, expected) => differs("workspace.open", "out", trace.find((o) => o.checkpoint === "out")?.value, expected) ?? pass,
});
