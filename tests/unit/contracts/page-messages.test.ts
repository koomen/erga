// Plain-TS decoders for untrusted postMessage frames from a document iframe (contracts/page/messages.ts) and the
// single-file Schema bridge protocol (contracts/bridge/protocol.ts).

import { expect, test } from "bun:test";
import { parseFromBridge, parseToBridge } from "../../../contracts/bridge/protocol.ts";
import { decodeFromPage, validNavPath } from "../../../contracts/page/messages.ts";

test("decodeFromPage: rejects non-objects, missing/unknown types, and malformed payloads", () => {
  for (const bad of [null, undefined, 42, "erga-hello", [], {}, { type: 123 }, { type: "erga-unknown" }]) {
    expect(decodeFromPage(bad)).toBeNull();
  }
});

test("decodeFromPage: validates and bounds navigation, head, hash, link, band, and zoom messages", () => {
  expect(validNavPath("")).toBe("");
  expect(validNavPath("sub/page.html")).toBe("sub/page.html");
  expect(validNavPath("../secret.html")).toBeNull();
  expect(validNavPath(".hidden/a.html")).toBeNull();
  expect(validNavPath("script.js")).toBeNull();

  expect(decodeFromPage({ type: "erga-nav", path: "notes/a.html" })).toEqual({ type: "erga-nav", path: "notes/a.html" });
  expect(decodeFromPage({ type: "erga-nav", path: "../escape.html" })).toBeNull();

  expect(decodeFromPage({ type: "erga-head", title: "x".repeat(500), icon: "javascript:alert(1)" })).toEqual({
    type: "erga-head",
    title: "x".repeat(300),
    icon: "",
    name: "",
  });
  expect(decodeFromPage({ type: "erga-head", title: "Doc", icon: "data:image/png;base64,AA==", name: " A\n  heading " })).toEqual({
    type: "erga-head",
    title: "Doc",
    icon: "data:image/png;base64,AA==",
    name: "A heading",
  });

  expect(decodeFromPage({ type: "erga-hash", hash: "#slide-2", push: true })).toEqual({
    type: "erga-hash",
    hash: "#slide-2",
    push: true,
  });
  expect(decodeFromPage({ type: "erga-hash", hash: "no-hash-prefix" })).toBeNull();

  expect(decodeFromPage({ type: "erga-go", url: "https://example.com/a", tab: "new" })).toEqual({
    type: "erga-go",
    url: "https://example.com/a",
    tab: "new",
  });
  expect(decodeFromPage({ type: "erga-go", url: "javascript:alert(1)" })).toBeNull();

  expect(decodeFromPage({ type: "erga-band", color: "rgb(20, 30, 40)" })).toEqual({
    type: "erga-band",
    color: "rgb(20, 30, 40)",
  });
  expect(decodeFromPage({ type: "erga-band", color: "url(https://evil.example/x.png)" })).toBeNull();
  expect(decodeFromPage({ type: "erga-band", color: "a".repeat(201) })).toBeNull();

  expect(decodeFromPage({ type: "erga-pan", dx: 12, dy: -5 })).toEqual({ type: "erga-pan", dx: 12, dy: -5 });
  expect(decodeFromPage({ type: "erga-pan", dx: 6000, dy: 0 })).toBeNull();
  expect(decodeFromPage({ type: "erga-pan", dx: Number.NaN, dy: 0 })).toBeNull();

  expect(decodeFromPage({ type: "erga-zoom", zoom: { step: 1 }, x: 10, y: 20 })).toEqual({
    type: "erga-zoom",
    zoom: { step: 1 },
    x: 10,
    y: 20,
  });
  expect(decodeFromPage({ type: "erga-zoom", zoom: { by: 100 } })).toBeNull();
  expect(decodeFromPage({ type: "erga-zoom-key", dir: "reset" })).toEqual({ type: "erga-zoom-key", dir: "reset" });
  expect(decodeFromPage({ type: "erga-zoom-key", dir: 2 })).toBeNull();

  expect(decodeFromPage({ type: "erga-full", on: true })).toEqual({ type: "erga-full", on: true });
  expect(decodeFromPage({ type: "erga-full", on: "yes" })).toBeNull();
});

test("decodeFromPage: validates editor messages (problem, save, key, pointer, activity, context, upload, llm, lived)", () => {
  expect(
    decodeFromPage({
      type: "erga-problem",
      base: "/d/",
      problem: { kind: "script", message: "Boom", file: "app.js", line: 12, stack: "trace" },
    })
  ).toEqual({
    type: "erga-problem",
    base: "/d/",
    problem: { kind: "script", message: "Boom", file: "app.js", line: 12, stack: "trace" },
  });
  expect(decodeFromPage({ type: "erga-problem", base: "/", problem: { kind: "resource", tag: "", url: "x" } })).toBeNull();
  // What a page's own script says of a file that it typesets (dev/oracles/page/contracts-laws.ts has its shape): its
  // words are cut to size, a line that is no number is none, and a file that is no text is no problem.
  const source = { kind: "source" as const, message: "m".repeat(900), file: "https://pages.example/d/main.typ", line: "3" };
  const cut = decodeFromPage({ type: "erga-problem", base: "/d/", problem: source });
  expect(cut?.type == "erga-problem" && cut.problem.kind == "source" && [cut.problem.message.length, cut.problem.line]).toEqual([500, 0]);
  expect(decodeFromPage({ type: "erga-problem", base: "/d/", problem: { ...source, file: 5 } })).toBeNull();
  // The page's folder is a path, with no control character the address parser would drop ("/<tab>/evil.example/" is
  // "//evil.example/").
  for (const base of ["/\t/evil.example/", "/\n/evil.example/", "/d\x00/", "/d/\x7f", "0/", "//evil.example/"])
    expect(decodeFromPage({ type: "erga-problem", base, problem: { kind: "resource", tag: "script", url: "/_erga/x.js" } })).toBeNull();
  expect(
    decodeFromPage({ type: "erga-problem", base: "/d/ é/", problem: { kind: "resource", tag: "script", url: "/_erga/x.js" } })?.type
  ).toBe("erga-problem");

  expect(decodeFromPage({ type: "erga-save", at: "saving" })).toEqual({ type: "erga-save", at: "saving" });
  expect(decodeFromPage({ type: "erga-save", at: "deleted" })).toBeNull();

  expect(decodeFromPage({ type: "erga-key", keys: { key: "k", metaKey: 1, ctrlKey: 0, shiftKey: false, altKey: undefined } })).toEqual({
    type: "erga-key",
    keys: { key: "k", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false },
  });
  expect(decodeFromPage({ type: "erga-key", keys: { key: "k".repeat(31) } })).toBeNull();

  expect(decodeFromPage({ type: "erga-pointer", x: 50, y: 80, tap: false })).toEqual({
    type: "erga-pointer",
    x: 50,
    y: 80,
    tap: false,
    toolbar: false,
  });
  expect(decodeFromPage({ type: "erga-pointer", x: Number.POSITIVE_INFINITY, y: 0 })).toBeNull();

  expect(
    decodeFromPage({
      type: "erga-context",
      path: "index.html",
      context: {
        line: 0,
        endLine: 4.9,
        selected: "hi",
        lineText: "hello",
        near: { html: "<p>hello</p>", htmlFrom: 0, line: 2, column: 3 },
      },
    })
  ).toEqual({
    type: "erga-context",
    path: "index.html",
    context: {
      line: 1,
      endLine: 4,
      selected: "hi",
      lineText: "hello",
      near: { html: "<p>hello</p>", htmlFrom: 1, line: 2, column: 3 },
    },
  });

  const file = new File(["ok"], "pic.png", { type: "image/png" });
  expect(
    decodeFromPage({
      type: "erga-upload",
      files: [
        { file, path: "pic.png" },
        { file: "not-a-file", path: "bad" },
      ],
      point: { x: 1.6, y: 2.2 },
    })
  ).toEqual({
    type: "erga-upload",
    files: [{ file, path: "pic.png" }],
    point: { x: 2, y: 2 },
  });

  expect(decodeFromPage({ type: "erga-llm", id: 7, op: "ask", prompt: "hi" })).toMatchObject({
    type: "erga-llm",
    id: 7,
    op: "ask",
  });
  expect(decodeFromPage({ type: "erga-llm", id: 7, op: "admin" })).toBeNull();
  expect(decodeFromPage({ type: "erga-lived", id: 3, result: { ok: true } })).toEqual({
    type: "erga-lived",
    id: 3,
    result: { ok: true },
  });
  expect(decodeFromPage({ type: "erga-files-done", id: 1, result: "bogus" })).toEqual({
    type: "erga-files-done",
    id: 1,
    result: "reload",
  });
  expect(decodeFromPage({ type: "erga-patch-done", id: 2, result: "patched" })).toEqual({
    type: "erga-patch-done",
    id: 2,
    result: "patched",
  });
});

test("contracts/bridge/protocol: single-file Schema parses valid frames and rejects invalid ones", () => {
  expect(parseFromBridge(JSON.stringify({ type: "hello", id: "b1", agent: "claude", label: "Claude" }))).toEqual({
    type: "hello",
    id: "b1",
    agent: "claude",
    label: "Claude",
  });
  expect(parseFromBridge(JSON.stringify({ type: "hello", id: 123 }))).toBeNull();
  expect(parseFromBridge("not json")).toBeNull();

  expect(parseToBridge(JSON.stringify({ type: "update", version: "0123456789", sha256: "abc" }))).toEqual({
    type: "update",
    version: "0123456789",
    sha256: "abc",
  });
  expect(parseToBridge(JSON.stringify({ type: "unknown" }))).toBeNull();
});

test("decodeFromPage: the frame's ask for the page it was served has a number id and a bounded absolute path", () => {
  const ask = { type: "erga-served" as const, id: 3, path: "/d/doc1/notes/index.html" };
  expect(decodeFromPage(ask)).toEqual(ask);
  expect(decodeFromPage({ ...ask, path: "/" + "a".repeat(2047) })).toEqual({ ...ask, path: "/" + "a".repeat(2047) });
  expect(decodeFromPage({ ...ask, path: "/" + "a".repeat(2048) })).toBeNull();
  expect(decodeFromPage({ ...ask, path: "notes/index.html" })).toBeNull();
  expect(decodeFromPage({ ...ask, path: 7 })).toBeNull();
  for (const id of ["3", null, undefined, {}, NaN]) expect(decodeFromPage({ ...ask, id })).toBeNull();
});

test("decodeFromPage: a comment picture's bytes are asked for by a sha-256 only", () => {
  const h = "a".repeat(64);
  expect(decodeFromPage({ type: "erga-comment-op", id: 1, op: "image", image: h })).toEqual({
    type: "erga-comment-op",
    id: 1,
    op: "image",
    image: h,
  });
  for (const image of ["../x", "A".repeat(64), "a".repeat(65), 7])
    expect(decodeFromPage({ type: "erga-comment-op", id: 1, op: "image", image })).toBeNull();
});
