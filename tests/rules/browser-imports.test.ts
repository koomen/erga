// The browser's bundles (client/build.ts's entries, and the chunks they import later) import a few modules
// outside client/, page-runtime/ and libs/: shared/, contracts/page/, contracts/room/, and the document's content,
// pages, merge and API types. Those must stay free of server and Cloudflare code: this test follows every value
// import from the entries and fails on one that reaches server/, worker/, agents/, agents/document/, deploy/ or
// dev/, or a file of document/ the browser isn't meant to have. Type-only imports are erased by the bundler, so they
// may come from anywhere. A second test fails on a value import of effect from any file the browser has: the server's
// code uses Effect, the browser never does (its bundles stay small).

import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { expect, test } from "bun:test";
import { ENTRIES as BUILT } from "../../client/build.ts";

const ROOT = resolve(import.meta.dir, "../..");
const ENTRIES = Object.values(BUILT);
/** Outside client/, page-runtime/, templates/shared/, shared/ and browser contracts, the files the browser may have: document/model and agent-log. */
const ALLOWED = new Set(["document/model/content.ts", "document/model/pages.ts", "document/model/merge.ts", "contracts/http/agent-log.ts"]);

/**
 * The specifiers of a file's value imports (`import type` and `export type` left out), and of its import()s (not with
 * `later` false: only what it loads before it runs); with `bare`, the packages' too.
 */
function valueImports(source: string, bare = false, later = true): string[] {
  const out: string[] = [];
  const re =
    /^\s*(import|export)\s+(type\s+)?([^;]*?)\s+from\s+["']([^"']+)["']|^\s*import\s+["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/gm;
  for (const m of source.matchAll(re)) {
    const spec = m[4] ?? m[5] ?? (later ? m[6] : undefined);
    if (!spec || (!bare && !spec.startsWith("."))) continue;
    if (m[2]) continue;
    out.push(spec);
  }
  return out;
}

function resolveImport(from: string, spec: string): string | null {
  const base = resolve(dirname(from), spec);
  for (const c of [base, base.replace(/\.js$/, ".ts"), `${base}.ts`, `${base}/index.ts`]) if (existsSync(c) && !c.endsWith("/")) return c;
  return null;
}

/** Every file the browser's bundles reach from their entries, and who imported it first. */
function reached(): Map<string, string> {
  const seen = new Map<string, string>();
  const queue: [string, string][] = ENTRIES.map((e) => [resolve(ROOT, e), "an entry"]);
  while (queue.length) {
    const [file, by] = queue.shift()!;
    if (seen.has(file)) continue;
    seen.set(file, by);
    for (const spec of valueImports(readFileSync(file, "utf8"))) {
      const target = resolveImport(file, spec);
      if (!target) throw new Error(`${relative(ROOT, file)}: can't resolve "${spec}"`);
      if (!target.endsWith(".ts")) continue;
      queue.push([target, relative(ROOT, file)]);
    }
  }
  return seen;
}

test("the browser's bundles import nothing of the server, Cloudflare, the agents, the deploy or the dev server", () => {
  const outside = [...reached()]
    .map(([f, by]) => [relative(ROOT, f), by] as const)
    .filter(
      ([f]) =>
        !f.startsWith("client/") &&
        !f.startsWith("page-runtime/") &&
        !f.startsWith("shared/") &&
        !f.startsWith("templates/shared/") &&
        !f.startsWith("contracts/page/") &&
        !f.startsWith("contracts/room/")
    );
  const wrong = outside.filter(([f]) => !ALLOWED.has(f));
  expect(wrong.map(([f, by]) => `${f} (imported by ${by})`)).toEqual([]);
  // What the browser has of document/: the list above, so a new one is a decision.
  expect(outside.map(([f]) => f).sort()).toEqual([...ALLOWED].sort());
});

/**
 * Prototype branch (`effect-client-prototype`) narrow relaxation: only the 6 converted shell connection-layer files
 * may value-import Effect. Every other browser file (`page-runtime/`, `templates/shared/`, `shared/browser/`, inline
 * scripts, and all other `client/` + `contracts/page/` + `contracts/room/` files) remains forbidden.
 */
const PROTOTYPE_EFFECT_BROWSER = new Set([
  "contracts/page/messages.ts",
  "client/live/socket.ts",
  "client/shell/shell-room.ts",
  "client/shell/page-frame.ts",
  "client/shell/page-tools.ts",
  "client/agent/stream.ts",
]);

test("the browser's bundles never import effect (import type only, except prototype connection files)", () => {
  // client/, page-runtime/, libraries and browser-contract files too: the inline scripts (build.ts --inline) aren't entries.
  const files = new Set([
    ...reached().keys(),
    resolve(ROOT, "contracts/http/agent-log.ts"),
    ...new Bun.Glob("{client,page-runtime,templates/shared,shared/browser,contracts/page,contracts/room}/**/*.ts").scanSync({
      cwd: ROOT,
      absolute: true,
    }),
  ]);
  const wrong = [...files].flatMap((f) =>
    PROTOTYPE_EFFECT_BROWSER.has(relative(ROOT, f))
      ? []
      : valueImports(readFileSync(f, "utf8"), true)
          .filter((s) => s == "effect" || s.startsWith("effect/") || s.startsWith("@effect/"))
          .map((s) => `${relative(ROOT, f)}: ${s}`)
  );
  expect(wrong).toEqual([]);
  // Verify the detector distinguishes `import type` (allowed) from value imports (caught).
  expect(valueImports('import type * as Schema from "effect/Schema";', true)).toEqual([]);
  expect(valueImports('import * as Schema from "effect/Schema";', true)).toEqual(["effect/Schema"]);
});

test("room sync loads the text editor only later (import()): what it loads first has none of the text editor's files", () => {
  // Room sync is on every page that is edited; the text editor only where people type in the page's text. The build
  // puts a file that both load first into the chunks of both (client/build.ts), so one import here would send the text
  // editor to every page with an editor of its own (templates/shared/text/ui/editor.ts, Trap).
  const room = resolve(ROOT, BUILT["frame.js"]);
  const first = new Set<string>(),
    queue = [room];
  while (queue.length) {
    const file = queue.shift()!;
    if (first.has(file)) continue;
    first.add(file);
    for (const spec of valueImports(readFileSync(file, "utf8"), false, false)) {
      const target = resolveImport(file, spec);
      if (target?.endsWith(".ts")) queue.push(target);
    }
  }
  const ui = ["text", "editor", "input", "edit", "format", "markdown", "clipboard", "controls", "slash", "caret"];
  const api = ["rules", "lists", "blocks", "block-type", "format", "markdown"];
  const text = [
    ...ui.map((n) => `templates/shared/text/ui/${n}.ts`),
    ...api.map((n) => `templates/shared/text/api/${n}.ts`),
    "shared/browser/clipboard-read.ts",
    "contracts/page/clipboard.ts",
  ];
  expect(text.filter((f) => !existsSync(resolve(ROOT, f)))).toEqual([]);
  expect(text.filter((f) => first.has(resolve(ROOT, f)))).toEqual([]);
  expect(BUILT["text.js"]).toBe("templates/shared/text/ui/text.ts");
  expect(valueImports(readFileSync(room, "utf8"))).toContain("../../templates/shared/text/ui/text");
});
