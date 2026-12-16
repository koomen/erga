// The fixture of the document operations' oracle (ops-laws.ts): a Reach on a real Y.Doc and a real
// Workspace, with everything else the operations reach (versions, files, the sandbox, the participant's turn) faked
// and recorded.

import * as Effect from "effect/Effect";
import * as Y from "yjs";
import type { Reach } from "../../../document/api/operations.ts";
import type { Version } from "../../../document/history/versions.ts";
import { DocSet, putAsset, putText, textAt, texts } from "../../../document/model/content.ts";
import type { Participant, Room } from "../../../document/room/room.ts";
import { Workspace } from "../../../document/room/workspace.ts";

/** An answer's text (the operations answer with one text, or an image). */
export const txt = (res: readonly { type: string; text?: string }[]) => {
  if (res[0]?.type !== "text") throw new Error(`expected text content, got ${res[0]?.type}`);
  return (res[0] as { text: string }).text;
};

export function makePng(width: number, height: number): Uint8Array {
  const b = new Uint8Array(33);
  b.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
  const dv = new DataView(b.buffer);
  dv.setUint32(16, width);
  dv.setUint32(20, height);
  b.set([8, 6, 0, 0, 0], 24);
  return b;
}

/** Every named check holds, or the history fails and says which did not. */
export function all(checks: Record<string, boolean>): { ok: boolean } {
  const bad = Object.keys(checks).filter((k) => !checks[k]);
  if (bad.length) throw new Error(`workspace.operations: not so: ${bad.join(", ")}`);
  return { ok: true };
}

export function makeReach(opts?: {
  canEdit?: boolean;
  apiMode?: "none" | "ok" | "missing";
  pending?: boolean;
  statsFail?: boolean;
  /** The user's right to edit is taken away while the call waits its turn (during). */
  revokeWhileWaiting?: boolean;
  /** writeBytes says part of the change was dropped. */
  unapplied?: boolean;
  /** versions.current gives every text file, not only the two pages. */
  currentAll?: boolean;
}) {
  const doc = new DocSet();
  let canEdit = opts?.canEdit ?? true;
  const duringCalls: { activity: string; changes: boolean }[] = [];
  const bytesWritten: { path: string; bytes: number[] }[] = [];
  let versionsList: Version[] | null = null;
  const apiMeta = opts?.apiMode && opts.apiMode !== "none" ? `<meta name="erga-api" content="api.js">` : "";
  const html = `<!doctype html><html><head>${apiMeta}</head><body><h1>Title</h1><p id="p1">Alpha beta</p><style>.box { color: red; }</style></body></html>`;
  doc.transact(() => {
    putText(doc, "index.html", new Y.Text(html));
    putText(doc, "sub/notes.html", new Y.Text("<p>Alpha note</p>\n<p>Line 2</p>"));
    putText(doc, "style.css", new Y.Text(".box { color: red; }\n"));
    if (opts?.apiMode === "ok") putText(doc, "api.js", new Y.Text("/* api */"));
    putAsset(doc, "img.png", "h1");
    putAsset(doc, "huge.png", "h2");
    putAsset(doc, "tall.png", "h3");
    putAsset(doc, "data.bin", "h4");
    putAsset(doc, "missing-asset.bin", "h5");
  });
  const p: Participant = {
    act: { login: "ada" },
    author: { user: "ada", name: "Ada", color: "#12a594", kind: "person" },
    canEdit: () => canEdit,
  };
  const room = {
    doc,
    as: (_part: Participant, fn: () => void) => doc.transact(fn),
    refusal: (part: Participant) => (part.canEdit() ? null : { why: "view", message: "read only" }),
    texts: { needPaths: () => Effect.void },
  } as unknown as Room;
  const ws = new Workspace(room, p);
  const editedCalls: { path: string; at: number }[] = [];
  const tinyPng = makePng(1, 1);
  const tallPng = makePng(4000, 4000);
  let lastTurnId: string | null = "v1";
  let stateShouldFail = false;
  const v1Files = new Map<string, Uint8Array>([
    ["index.html", new TextEncoder().encode("<p>Old version</p>")],
    ["sub/notes.html", new TextEncoder().encode("<p>Old note</p>")],
    ["img.png", tinyPng],
    ["bad.bin", new Uint8Array([0xff, 0xfe, 0xfd])],
  ]);

  const reach: Reach = {
    user: { id: "ada", name: "Ada" },
    ws,
    canEdit: () => canEdit,
    view: async () => ({ errors: [] }),
    live: async () => ({ value: undefined }),
    open: async (path) => ({ path, tabs: 1, message: `Opened ${path}.` }),
    readAsset: async (path) => {
      if (path === "img.png") return tinyPng;
      if (path === "huge.png") return new Uint8Array(3_750_001);
      if (path === "tall.png") return tallPng;
      if (path === "data.bin") return new Uint8Array([1, 2, 3]);
      return null;
    },
    edited: (path, at) => editedCalls.push({ path, at }),
    versions: {
      state: async () => {
        if (stateShouldFail) throw new Error("state down");
        return {
          current: {
            id: "v3",
            n: 3,
            at: new Date(Date.now() + 6000).toISOString(),
            authors: [],
            description: "Restored index.html from version 1",
            files: 2,
          },
          pending: opts?.pending ?? true,
          versions: versionsList ?? [
            {
              id: "v3",
              n: 3,
              at: new Date(Date.now() + 6000).toISOString(),
              authors: [],
              description: "Restored index.html from version 1",
              files: 2,
            },
            {
              id: "v2",
              n: 2,
              at: new Date(Date.now() + 5000).toISOString(),
              authors: ["bo", "cy"],
              description: "Restored version 1",
              files: 2,
            },
            { id: "v1", n: 1, at: new Date(1000).toISOString(), authors: ["ada"], description: "Initial", files: 2 },
          ],
          total: 3,
          hasMore: false,
        };
      },
      version: async (ref) =>
        ref === "v1"
          ? {
              id: "v1",
              n: 1,
              at: new Date(1000).toISOString(),
              authors: ["ada"],
              description: "Initial",
              files: ["index.html"],
              index: "index.html",
            }
          : null,
      files: async (ref) => (ref === "v1" ? v1Files : null),
      current: async () =>
        new Map(
          (opts?.currentAll ? texts(doc).map(([p]) => p) : ["index.html", "sub/notes.html"]).map((f) => [
            f,
            new TextEncoder().encode(textAt(doc, f)!.toString()),
          ])
        ),
    },
    lastTurn: async () => lastTurnId,
    files: {
      stats: async () => {
        if (opts?.statsFail) throw new Error("no stats");
        return new Map([["data.bin", { size: 3, at: 1000, kind: "file", type: "application/octet-stream" }]]);
      },
      writeBytes: async (path, bytes) => {
        bytesWritten.push({ path, bytes: [...bytes] });
        return {
          kind: path.endsWith(".txt") ? "text" : "file",
          replaced: path === "data.bin" && bytes.length > 0,
          ...(opts?.unapplied ? { unapplied: [{ path, from: 0, to: 1, line: 7, tag: "<p>" }] } : {}),
        };
      },
    },
    sandbox: async (_code, call) => {
      if (call.op === "describe") {
        return {
          name: "custom",
          description: "Custom API",
          edits: [
            {
              name: "set_p",
              description: "Set p1",
              input: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
            },
          ],
        };
      }
      const inp = call.input as { text: string };
      if (inp.text === "REFUSE") return { refused: "refused by api" };
      return [{ op: "replace", el: "#p1", html: `<p id="p1">${inp.text}</p>` }];
    },
    during: async (call, fn) => {
      duringCalls.push(call);
      if (opts?.revokeWhileWaiting) canEdit = false;
      return fn();
    },
  };
  return {
    doc,
    reach,
    editedCalls,
    duringCalls,
    bytesWritten,
    setVersions: (v: Version[]) => (versionsList = v),
    setLastTurn: (v: string | null) => (lastTurnId = v),
    setStateFail: (v: boolean) => (stateShouldFail = v),
  };
}

/** The tools that change the document, and a call of each (write: as text and as bytes; edit: one file and a glob). */
export const CHANGING = ["edit", "call_edit", "write"];
export const CHANGING_CALLS: [string, Record<string, unknown>][] = [
  ["edit", { path: "index.html", edits: [{ oldText: "Alpha beta", newText: "X" }] }],
  ["edit glob", { path: "**/*.html", edits: [{ oldText: "Alpha", newText: "X" }] }],
  ["write", { path: "index.html", content: "x" }],
  ["write bytes", { path: "n.bin", content_base64: btoa("abc") }],
  ["call_edit", { edit: "replace_text", input: { selector: "#p1", find: "Alpha", text: "X" } }],
  ["call_edit own", { edit: "set_p", input: { text: "X" } }],
];
/** Every text file's text, as one string. */
export const textOf = (doc: DocSet) => JSON.stringify(texts(doc).map(([k, t]) => [k, t.toString()]));
