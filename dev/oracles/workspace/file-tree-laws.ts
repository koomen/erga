// Oracle for the tree of files in the shared document (document/model/content.ts): which file a path names, and what
// a file keeps.
//
// Law (`a-path-names-one-file`): the tree is what the three maps say, and nothing else. A file is an id with a text
// or a hash, and a path; a path names the file with the smallest id of those that say it; a file that is gone has no
// path, and a path whose file is gone names nothing. putText, putAsset, dropFile and movePath keep the three maps
// together, and what they changed shows at once, inside the change too. The repair (nameFiles) leaves every file one
// path of its own: the file that had a path first keeps it, and the one that came later (a tab's update) goes beside
// it. A file that comes back (idFor) takes no id while a file is at its path.
//
// The toy holds three plain maps and works each answer out from them. Its histories write the maps as the model's
// functions do and as a tab from before files had ids does (one map at a time), in one change and in several.
//
// The reason for the oracle (AGENTS.md, 6): a failure here shows another file's text or comments at a path, or
// leaves a file that nothing lists.

import { Arbitrary, Effect, Schema } from "effect";
import * as Y from "yjs";
import {
  assetAt,
  assets,
  assetsById,
  dropFile,
  fileIds,
  filePaths,
  hasFile,
  idAt,
  idFor,
  movePath,
  nameFiles,
  pathOf,
  pathsById,
  putAsset,
  putText,
  textAt,
  texts,
  textsById,
} from "../../../document/model/content.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";

const LAW = "a-path-names-one-file";
const DIFFERENCE = "a path names another file, or a file keeps what it should not";
/** A dot in a folder's name, a file that begins with one, and the name that a second "notes.md" gets. */
const PATHS = ["notes.md", "a.b/notes", "docs/.env", "img.png", "notes (2).md"] as const;
/** (One id is a path: a file from before files had ids.) */
const IDS = ["a", "b", "c", "notes.md", "d"] as const;
/** What a journal last said of the paths (idFor): a free id, one that a file may have, and none. */
const SAID: Record<string, string> = { "notes.md": "a", "a.b/notes": "c", "img.png": "zz" };

/** The model's own functions (in one change with the step before, if `joined`), then one map at a time, then a tab's update. */
const KEPT = ["text", "asset", "drop", "move", "name"] as const;
const RAW = ["rawText", "rawHash", "rawPath", "cutText", "cutHash", "cutPath"] as const;
const OPS = [...KEPT, ...RAW, "tab"] as const;
const N = Schema.Literals([0, 1, 2, 3, 4]);
const StepSchema = Schema.Struct({ op: Schema.Literals(OPS), path: N, to: N, id: N, joined: Schema.Boolean });
const TreeHistorySchema = Schema.Struct({ steps: Schema.Array(StepSchema).check(Schema.isMinLength(1), Schema.isMaxLength(14)) });
type TreeHistory = typeof TreeHistorySchema.Type;
type Op = (typeof OPS)[number];

interface Step {
  op: Op;
  path: string;
  to: string;
  id: string;
  /** For a put: the id to give, when no file is at the path (the toy knows). */
  fresh: boolean;
  /** In one change with the step before. */
  joined: boolean;
  /** What the tree is after it. */
  after: Seen;
}
interface Plan {
  steps: Step[];
}
/** All that the model's functions say of a doc, and the three maps as they are. */
interface Seen {
  paths: string[];
  ids: Record<string, string>;
  at: (string | boolean | null)[][];
  of: (string | null)[];
  texts: string[][];
  assets: string[][];
  comesBack: (string | null)[];
  maps: string[][][];
  did: string | boolean | null;
}

// ------------------------------------------------------------ the toy

class Toy {
  texts = new Map<string, string>();
  hashes = new Map<string, string>();
  paths = new Map<string, string>();
  live = (id: string) => this.texts.has(id) || this.hashes.has(id);
  idAt(path: string): string | undefined {
    return [...this.paths]
      .filter(([id, p]) => p == path && this.live(id))
      .map(([id]) => id)
      .sort()[0];
  }
  /** Each file one path: those that had theirs first, in the ids' order, then the late ones. */
  name(late: Set<string>) {
    const ids = [...new Set([...this.texts.keys(), ...this.hashes.keys()])].sort();
    const waits = (id: string) => !this.paths.has(id) || late.has(id);
    const taken = new Set<string>();
    for (const id of [...ids.filter((id) => !waits(id)), ...ids.filter(waits)]) {
      const said = this.paths.get(id) ?? id;
      let path = said;
      for (let n = 2; taken.has(path); n++) path = numbered(said, n);
      taken.add(path);
      this.paths.set(id, path);
    }
    for (const id of [...this.paths.keys()]) if (!this.live(id)) this.paths.delete(id);
  }
  step(s: Omit<Step, "after" | "fresh">, i: number): { did: Seen["did"]; fresh: boolean } {
    const there = this.idAt(s.path);
    const id = there ?? s.id;
    switch (s.op) {
      case "text":
        this.texts.set(id, `T${i}`), this.hashes.delete(id), this.paths.set(id, s.path);
        return { did: id, fresh: there == null };
      case "asset":
        this.hashes.set(id, `h${i}`), this.texts.delete(id), this.paths.set(id, s.path);
        return { did: id, fresh: there == null };
      case "drop":
        if (there != null) this.texts.delete(there), this.hashes.delete(there), this.paths.delete(there);
        return { did: there != null, fresh: false };
      case "move":
        if (there != null) this.paths.set(there, s.to);
        return { did: there != null, fresh: false };
      case "name":
        this.name(new Set());
        break;
      case "rawText":
        this.texts.set(s.id, `R${i}`);
        break;
      case "rawHash":
        this.hashes.set(s.id, `r${i}`);
        break;
      case "rawPath":
        this.paths.set(s.id, s.path);
        break;
      case "cutText":
        this.texts.delete(s.id);
        break;
      case "cutHash":
        this.hashes.delete(s.id);
        break;
      case "cutPath":
        this.paths.delete(s.id);
        break;
      case "tab":
        this.texts.set(s.id, `tab${i}`), this.paths.set(s.id, s.path);
        this.name(new Set([s.id]));
    }
    return { did: null, fresh: false };
  }
  seen(did: Seen["did"]): Seen {
    const files = [...new Set(this.paths.values())]
      .map((p) => [p, this.idAt(p)] as const)
      .filter((f): f is [string, string] => f[1] != null);
    const text = (id: string | undefined) => (id == null ? undefined : this.texts.get(id));
    const hash = (id: string | undefined) => (id == null || this.texts.has(id) ? undefined : this.hashes.get(id));
    const sorted = [...files].sort(([a], [b]) => (a < b ? -1 : 1));
    return {
      paths: sorted.map(([p]) => p),
      ids: Object.fromEntries(sorted),
      at: PATHS.map((p) => {
        const id = this.idAt(p);
        return [id ?? null, id != null, text(id) ?? null, hash(id) ?? null];
      }),
      of: IDS.map((id) => (this.live(id) ? (this.paths.get(id) ?? null) : null)),
      texts: sorted.filter(([, id]) => text(id) != null).map(([p, id]) => [p, text(id)!]),
      assets: sorted.filter(([, id]) => hash(id) != null).map(([p, id]) => [p, hash(id)!]),
      comesBack: PATHS.map((p) => (this.idAt(p) != null ? null : ([SAID[p], p].find((id) => id != null && !this.live(id)) ?? null))),
      maps: [this.texts, this.hashes, this.paths].map((m) => [...m].sort(([a], [b]) => (a < b ? -1 : 1))),
      did,
    };
  }
}

/** "notes (2).md": the number goes before the last dot of the file's own name, if one is past its first letter. */
function numbered(path: string, n: number): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? path.slice(0, path.length - name.length + dot) : path;
  return `${stem} (${n})${path.slice(stem.length)}`;
}

function planOf(h: TreeHistory): Plan {
  const toy = new Toy();
  const steps: Step[] = [];
  for (const [i, s] of h.steps.entries()) {
    const step = { op: s.op, path: PATHS[s.path], to: PATHS[s.to], id: IDS[s.id] };
    const kept = (op: Op) => (KEPT as readonly string[]).includes(op);
    const joined = s.joined && i > 0 && kept(s.op) && kept(h.steps[i - 1]!.op);
    const { did, fresh } = toy.step({ ...step, joined }, i);
    steps.push({ ...step, joined, fresh, after: toy.seen(did) });
  }
  return { steps };
}

// ------------------------------------------------------------ the real one

/** What the model's functions say of the doc. */
function seen(doc: Y.Doc, did: Seen["did"]): Seen {
  const entries = <V>(m: Y.Map<V>, of: (v: V) => string) =>
    [...m].map(([id, v]) => [id, of(v)]).sort(([a], [b]) => (a! < b! ? -1 : 1)) as string[][];
  return {
    paths: filePaths(doc),
    ids: fileIds(doc),
    at: PATHS.map((p) => [idAt(doc, p) ?? null, hasFile(doc, p), textAt(doc, p)?.toString() ?? null, assetAt(doc, p) ?? null]),
    of: IDS.map((id) => pathOf(doc, id) ?? null),
    texts: texts(doc).map(([p, t]) => [p, t.toString()]),
    assets: assets(doc).map(([p, h]) => [p, h]),
    comesBack: PATHS.map((p) => idFor(doc, p, SAID) ?? null),
    maps: [entries(textsById(doc), String), entries(assetsById(doc), String), entries(pathsById(doc), String)],
    did,
  };
}

/** Drives the history through a Y.Doc. `forgetful`: a dropped file keeps its path's entry (the calibration's broken path). */
const drive =
  (forgetful = false) =>
  (plan: Plan, observe: (checkpoint: string, value: unknown) => void) =>
    Effect.sync(() => {
      const doc = new Y.Doc(),
        tab = new Y.Doc();
      for (const d of [doc, tab]) textsById(d), assetsById(d), pathsById(d);
      const one = (s: Step, i: number): Seen["did"] => {
        switch (s.op) {
          case "text":
            return s.fresh ? putText(doc, s.path, new Y.Text(`T${i}`), s.id) : putText(doc, s.path, new Y.Text(`T${i}`));
          case "asset":
            return s.fresh ? putAsset(doc, s.path, `h${i}`, s.id) : putAsset(doc, s.path, `h${i}`);
          case "drop": {
            const id = idAt(doc, s.path);
            const did = dropFile(doc, s.path);
            if (forgetful && id != null) pathsById(doc).set(id, s.path);
            return did;
          }
          case "move":
            return movePath(doc, s.path, s.to);
          case "name":
            nameFiles(doc, null)?.();
            return null;
          case "rawText":
            textsById(doc).set(s.id, new Y.Text(`R${i}`));
            return null;
          case "rawHash":
            assetsById(doc).set(s.id, `r${i}`);
            return null;
          case "rawPath":
            pathsById(doc).set(s.id, s.path);
            return null;
          case "cutText":
            textsById(doc).delete(s.id);
            return null;
          case "cutHash":
            assetsById(doc).delete(s.id);
            return null;
          case "cutPath":
            pathsById(doc).delete(s.id);
            return null;
          case "tab": {
            // A tab that has all the room has makes a file, and the room puts the tree right as the update comes in.
            Y.applyUpdate(tab, Y.encodeStateAsUpdate(doc, Y.encodeStateVector(tab)));
            const had = Y.encodeStateVector(tab);
            tab.transact(() => {
              textsById(tab).set(s.id, new Y.Text(`tab${i}`));
              pathsById(tab).set(s.id, s.path);
            });
            let fix: (() => void) | null = null;
            doc.once("afterTransaction", (tr: Y.Transaction) => void (fix = nameFiles(doc, tr)));
            Y.applyUpdate(doc, Y.encodeStateAsUpdate(tab, had));
            if (fix) doc.transact(fix);
            return null;
          }
        }
      };
      for (let i = 0; i < plan.steps.length; ) {
        // The steps of one change, each looked at inside it.
        let end = i + 1;
        while (plan.steps[end]?.joined) end++;
        const from = i;
        const change = () => {
          for (let k = from; k < end; k++) {
            observe("reach", plan.steps[k]!.op);
            observe(`step:${k}`, seen(doc, one(plan.steps[k]!, k)));
          }
        };
        if (end - from > 1) doc.transact(change);
        else change();
        // (And after it: the same tree.)
        observe(`after:${end - 1}`, seen(doc, plan.steps[end - 1]!.after.did));
        i = end;
      }
    });

const step = (op: Op, path = 0, id = 0, to = 0, joined = false) => ({ op, path, to, id, joined }) as TreeHistory["steps"][number];

defineOracle<TreeHistory, Plan, Seen[]>({
  id: "workspace.file-tree",
  owns: ["document/model/content.ts"],
  law: {
    id: LAW,
    statement:
      "A path names one file: the live one with the smallest id of those that say it. A file that is gone has no path, and a path whose file is gone names nothing. The model's writes keep the three maps together and show at once; the repair gives every file one path of its own, the earlier file keeping the one that two say.",
    authority: "document/model/content.ts",
    limits: [
      "The maps only: the room's storage and its tabs are in room.lifecycle-tree-and-journal and composition.file-ids.",
      "A tab's update makes one file; a tab that moved several is not here.",
      "pathsTouched is held by page.room-collab (the tab) and the oracles of dev/oracles/room (the tree's news).",
    ],
  },
  arbitrary: Arbitrary.schema(TreeHistorySchema),
  resolve: planOf,
  states: [...OPS],
  histories: {
    fixedSeeds: [3, 11, 29],
    runs: 150,
    constructed: [
      {
        // Two files at one path, a file with no text, a text that is a hash too: then the repair.
        name: "two-say-one-path",
        enters: ["rawText", "rawHash", "rawPath", "cutText", "cutHash", "cutPath", "name"],
        build: (): TreeHistory => ({
          steps: [
            step("rawText", 0, 1),
            step("rawPath", 0, 1),
            step("rawText", 0, 0),
            step("rawPath", 0, 0),
            step("rawPath", 3, 2),
            step("rawHash", 0, 0),
            step("cutText", 0, 0),
            step("cutHash", 0, 0),
            step("rawText", 1, 0),
            step("rawPath", 1, 0),
            step("rawText", 1, 2),
            step("rawPath", 1, 2),
            step("name"),
            step("cutPath", 0, 1),
            step("name"),
          ],
        }),
      },
      {
        // A file made, moved, made whole, made a text again and dropped, in one change: each shows at once.
        name: "moved-inside-one-change",
        enters: ["text", "asset", "move", "drop"],
        build: (): TreeHistory => ({
          steps: [
            step("text", 0, 0),
            step("move", 0, 0, 3, true),
            step("asset", 3, 0, 0, true),
            step("text", 3, 0, 0, true),
            step("text", 0, 1, 0, true),
            step("drop", 3, 0, 0, true),
            step("text", 2, 2),
            step("asset", 2, 2),
            step("drop", 2),
          ],
        }),
      },
      {
        // The room has notes.md; a tab makes another with a smaller id; and a file comes back where one is.
        name: "a-tab-makes-a-file-where-one-is",
        enters: ["tab"],
        build: (): TreeHistory => ({
          steps: [
            step("text", 0, 2),
            step("tab", 0, 0),
            step("text", 1, 3),
            step("tab", 1, 1),
            step("drop", 0),
            step("tab", 2, 3),
            step("tab", 2, 0),
          ],
        }),
      },
    ],
  },
  model: (plan) => plan.steps.map((s) => s.after),
  targets: [{ name: "real", kind: "real", drive: drive() }],
  check: (plan, trace, expected) => {
    for (const o of trace as readonly Observation[]) {
      const [when, at] = o.checkpoint.split(":");
      if (when != "step" && when != "after") continue;
      const s = plan.steps[Number(at)]!;
      const v = differs(LAW, `${o.checkpoint} (${s.op} ${s.id} ${s.path})`, o.value, expected[Number(at)], DIFFERENCE);
      if (v) return v;
    }
    return pass;
  },
  calibrations: [
    { name: "a-dropped-file-keeps-its-path", law: LAW, difference: DIFFERENCE, history: "moved-inside-one-change", driver: drive(true) },
  ],
  determinism: true,
});
