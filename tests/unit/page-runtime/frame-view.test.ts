// The frame keeps an EditorState with our own lean history (page-runtime/room/history.ts) and never loads
// @codemirror/commands, @codemirror/view, or @lezer/common. This verifies the frame and page-tools bundles build
// cleanly with zero plugins and zero view/parser/commands dependencies, and that history edits, remote edits, JSON
// serialization roundtrips, and undo/redo all work as expected.

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { EditorState, Transaction } from "@codemirror/state";
import { history, historyField, isolateHistory, redo, undo } from "../../../page-runtime/room/history.ts";
import { initView } from "../../../page-runtime/reader/page-view.ts";

const ROOT = resolve(import.meta.dir, "../../..");

test("the page's bundles (the editor, the page tools) build with zero plugins and zero @codemirror/commands, @codemirror/view, or @lezer/common", async () => {
  const outdir = mkdtempSync(join(tmpdir(), "erga-frame-"));
  try {
    const built = await Bun.build({
      entrypoints: [join(ROOT, "page-runtime/room/frame.ts"), join(ROOT, "page-runtime/tools/tools.ts")],
      outdir,
      splitting: true,
      target: "browser",
      format: "esm",
      metafile: true,
    } as Bun.BuildConfig);
    expect(built.success).toBe(true);
    const meta = (
      built as unknown as {
        metafile: { inputs: Record<string, unknown>; outputs: Record<string, { inputs: Record<string, unknown>; entryPoint?: string }> };
      }
    ).metafile;
    const all = Object.keys(meta.inputs);
    expect(all.filter((p) => p.includes("@codemirror/commands") || p.includes("@codemirror/view") || p.includes("@lezer/common"))).toEqual(
      []
    );
    expect(all.some((p) => p.endsWith("page-runtime/room/history.ts"))).toBe(true);
  } finally {
    rmSync(outdir, { recursive: true, force: true });
  }
});

test("the frame's history: edits, remote edits, JSON roundtrip, undo and redo", () => {
  const extensions = [history()];
  let state = EditorState.create({ doc: "<p>one</p>", extensions });
  const run = (cmd: (t: { state: typeof state; dispatch: (tr: ReturnType<typeof state.update>) => void }) => boolean) => {
    let next = state;
    const ok = cmd({
      state,
      dispatch: (tr) => {
        next = tr.state;
      },
    });
    state = next;
    return ok;
  };
  state = state.update({ changes: { from: 6, insert: " two" }, annotations: isolateHistory.of("full") }).state;
  state = state.update({ changes: { from: 10, insert: " three" }, annotations: isolateHistory.of("full") }).state;
  // Another's edit stays out of the history.
  state = state.update({ changes: { from: 0, insert: "<!-- x -->" }, annotations: Transaction.addToHistory.of(false) }).state;
  expect(state.doc.toString()).toBe("<!-- x --><p>one two three</p>");
  // As the frame hands it to sessionStorage across reloads and restores it (frame.ts stateJSON / stateFrom).
  state = EditorState.fromJSON(state.toJSON({ history: historyField }), { extensions }, { history: historyField });
  expect(run(undo)).toBe(true);
  expect(state.doc.toString()).toBe("<!-- x --><p>one two</p>");
  expect(run(undo)).toBe(true);
  expect(state.doc.toString()).toBe("<!-- x --><p>one</p>");
  expect(run(undo)).toBe(false);
  expect(run(redo)).toBe(true);
  expect(run(redo)).toBe(true);
  expect(state.doc.toString()).toBe("<!-- x --><p>one two three</p>");
});

test("initView disables browser scrollRestoration on every load, restores the kept view on erga-keep loads, and clears storage otherwise", () => {
  const store = new Map<string, string>([["erga:view:index.html", JSON.stringify({ x: 0, y: 600, els: [], state: { step: 2 } })]]);
  const replaced: unknown[][] = [];
  const win = {
    location: { href: "https://doc.example.com/a/b/index.html?erga-keep=1" },
    sessionStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      removeItem: (k: string) => {
        store.delete(k);
      },
    },
    history: {
      scrollRestoration: "auto" as ScrollRestoration,
      replaceState: (...args: unknown[]) => {
        replaced.push(args);
      },
    },
  } as unknown as Window;

  const kept = initView(win, "erga:view:index.html", true);
  expect(kept).toEqual({ x: 0, y: 600, els: [], state: { step: 2 } });
  expect(win.history.scrollRestoration).toBe("manual");
  expect(replaced).toEqual([[{ step: 2 }, "", "https://doc.example.com/a/b/index.html?erga-keep=1"]]);

  // Prefers History.prototype.replaceState when present, and tolerates storage errors cleanly.
  const protoReplaced: unknown[][] = [];
  const winWithProto = {
    ...win,
    History: {
      prototype: {
        replaceState: (...args: unknown[]) => {
          protoReplaced.push(args);
        },
      },
    },
  } as unknown as Window;
  expect(initView(winWithProto, "erga:view:index.html", true)).toEqual({ x: 0, y: 600, els: [], state: { step: 2 } });
  expect(protoReplaced).toEqual([[{ step: 2 }, "", "https://doc.example.com/a/b/index.html?erga-keep=1"]]);

  const throwingStorage = {
    ...win,
    sessionStorage: {
      getItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    },
  } as unknown as Window;
  expect(initView(throwingStorage, "erga:view:index.html", true)).toBeNull();
  expect(initView(throwingStorage, "erga:view:index.html", false)).toBeNull();

  win.history.scrollRestoration = "auto";
  const fresh = initView(win, "erga:view:index.html", false);
  expect(fresh).toBeNull();
  // (Not only erga-keep: the loader's reload would put a place a script set before the load event back to 0.)
  expect(win.history.scrollRestoration as string).toBe("manual");
  expect(store.has("erga:view:index.html")).toBe(false);
});
