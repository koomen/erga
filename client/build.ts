#!/usr/bin/env bun
// Builds the client: everything the Worker serves as static assets, into
// .build/ at the repo's root (gitignored). Usage: bun client/build.ts (or bun run build);
// --sizes also prints what the editor loads before it takes input, raw, gzip and brotli.
//
//   _erga/             every file of the editor's, named by its content's hash, so the browser keeps it for a
//                      year and never asks again (_headers): the scripts (ES modules, split in chunks that
//                      load when they're needed), the stylesheet, the editor's page and the typeface
//     main-<h>.js        page.js: the page editor's shell (main.ts), which the viewer adds when you edit
//     viewer-<h>.js      viewer.js: the viewer's post-frame behaviour (client/viewer/viewer.ts), on every document's page
//     clipboard-<h>.js   clipboard.js: a reader's copy out of a document's page (page-runtime/reader/clipboard.ts), on each document's own origin
//     tools-<h>.js       tools.js: Erga's page tools (page-runtime/tools/tools.ts: the live page's tools: page_log,
//                        page_input), on each document's own origin too, built with frame.js
//     frame-<h>.js       frame.js: room sync (page-runtime/room/frame.ts, at /erga/room.js), which runs in each document's
//                        page on its own origin while it is edited: the room, the page's source, its own edits
//     text-<h>.js        text.js: the text editor (templates/shared/text/ui/text.ts), which room sync imports only where the page
//                        takes typing (a page with an editor of its own never loads it), built with frame.js
//     steps-<h>.js       steps.js: erga/steps (templates/shared/steps/ui/library.ts), a presentation's bar and list of steps, which the
//                        page imports itself; it works outside the viewer too
//     settings-<h>.js    document settings (settings.ts), imported when the gear is reached for
//     pages-tree-<h>.js  a document's pages (pages-tree.ts), imported when someone opens the tree
//     agent-<h>.js                each person's agent panel, on every page (client/agent/person-agent.ts)
//     admin-<h>.js       the admin pages' one script (client/admin/admin.ts)
//     live-<h>.js        open pages across a redeploy (live.ts), on every page of the site's own
//     chunk-<h>.js       code two of them share, or that one of them imports only when it needs it (the source
//                        view's CodeMirror and languages, the agent's screenshots)
//     style-<h>.css, editor-<h>.html, inter-<h>.css, fonts/inter-...-<h>.woff2
//     admin-<h>.css      the admin pages' one stylesheet (client/styles/admin.css, with client/styles/deploy-view.css)
//     shared/<sha-256>/<name>   a shared part that isn't text (a typeface, an engine), by its content's sha-256
//   erga/              the shared parts that are text (templates/shared/), as written, and index.json, the list of
//                      them all: the Worker answers /erga/<path> with them (server/pages/shared.ts, build-shared.ts)
//   templates.json     each template's starting files (templates/<folder>/ but template.json and AGENTS.md), by
//                      folder then path: the server reads it when it makes a document (server/pages/templates.ts,
//                      templatesOf), so they are no part of the Worker's code. Not served.
//   manifest.json      each file's address by its name, the chunks each script needs first, their integrity
//                      hashes and the typeface's @font-face rules (shared/assets.ts): the Worker reads it and
//                      names the files in the pages it makes (server/pages/assets.ts). Not served.
//   _headers           the hashed files' headers, on Cloudflare's static assets (the Worker sets them again: serveAsset; the deploy sends it as the
//                      Worker's assets config: deploy/hosts/cloudflare/pipeline.ts)
//   logo.png           Erga's logo (shared/logo/logo.png), public at /logo.png: a square 512 px PNG for
//                      places that want one (an OAuth client's logo, the Home Screen's icon)
//   manifest.webmanifest  the web app's manifest (shared/logo/web-app.ts), public at /manifest.webmanifest
//
// And .build/inline-code.ts, the scripts and styles the server puts in its pages inline (each file of client/inline/;
// the scripts type-checked as the client is), as text, which server/pages/inline.ts imports. It's no static asset
// (deploy/release.ts leaves it out). Usage: bun client/build.ts --inline makes only it and templates.json: the typecheck and the unit
// tests run that first (package.json, bunfig.toml).
//
// The build writes into a folder of its own, then moves each file into .build/
// and writes the manifest last, so a server never names a file that isn't there,
// even with two builds at once. The files of the last build stay beside the new
// ones (an open page may still import one of its chunks); older ones go.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import { ASSET_PREFIX, beforeTyping, LIBRARIES, namedBy, SHARED_PREFIX, type AssetManifest } from "../shared/assets";
import { indexJson, LIBRARY_PATHS, sharedParts } from "./build-shared";
import { MANIFEST_PATH, WEB_APP_MANIFEST } from "../shared/logo/web-app";

const ROOT = resolve(import.meta.dir, "..");
const OUT = join(ROOT, ".build");
const DIR = ASSET_PREFIX.slice(1, -1);

/** The scripts, by name, and their sources. */
export const ENTRIES: Record<string, string> = {
  "page.js": "client/shell/main.ts",
  "viewer.js": "client/viewer/viewer.ts",
  "frame.js": "page-runtime/room/frame.ts",
  "text.js": "templates/shared/text/ui/text.ts",
  "steps.js": "templates/shared/steps/ui/library.ts",
  "tools.js": "page-runtime/tools/tools.ts",
  "clipboard.js": "page-runtime/reader/clipboard.ts",
  "settings.js": "client/pages/settings.ts",
  "pages-tree.js": "client/pages/pages-tree.ts",
  "agent.js": "client/agent/person-agent.ts",
  "admin.js": "client/admin/admin.ts",
  "live.js": "client/live/live.ts",
};

/** The headers of the hashed files: kept for a year, and loadable from a document's own origin (the frame's scripts and fonts). */
export const HEADERS = `${ASSET_PREFIX}*
  Cache-Control: public, max-age=31536000, immutable
  Access-Control-Allow-Origin: *
  Cross-Origin-Resource-Policy: cross-origin
  X-Content-Type-Options: nosniff
`;

const sha = (bytes: Uint8Array, alg = "sha256") => new Bun.CryptoHasher(alg as "sha256").update(bytes);
const hashOf = (bytes: Uint8Array) => sha(bytes).digest("hex").slice(0, 10);
const integrityOf = (bytes: Uint8Array) => `sha384-${new Bun.CryptoHasher("sha384").update(bytes).digest("base64")}`;

/** One inline script (its default export, a function), built alone and minified: its code, the function's name there, and whether that function is all of it. */
export async function compileInline(rel: string, define?: Record<string, string>) {
  const result = await Bun.build({
    entrypoints: [join(ROOT, rel)],
    target: "browser",
    format: "esm",
    minify: true,
    splitting: false,
    define,
  });
  if (!result.success) throw new Error(`${rel} didn't build: ${result.logs.join("\n")}`);
  const js = (await result.outputs[0].text()).trim();
  const m = /export\s*\{\s*([\w$]+)\s+as\s+default\s*\};?$/.exec(js);
  if (!m) throw new Error(`${rel} has no default export (a function)`);
  const code = js.slice(0, m.index).trim();
  let alone = false;
  try {
    alone = code.startsWith(`function ${m[1]}(`) && typeof new Function(`return (${code})`)() == "function";
  } catch {}
  return { code, name: m[1], alone };
}

/** The text of an expression whose value is the function: the function itself, or a closure that answers it. */
export const inlineFunction = ({ code, name, alone }: Awaited<ReturnType<typeof compileInline>>) =>
  alone ? `(${code})` : `(()=>{${code};return ${name}})()`;

/**
 * The inline code's file: each inline script of client/inline/, page-runtime/inline/, and page-runtime/reader/reader.ts
 * (each a default-exported function) built alone and minified, as the text of an expression whose value is the function,
 * which the server calls in the page (server/pages/inline.ts); and each stylesheet of client/inline/, without its
 * comments, as the text for a <style>.
 */
export async function inlineCode(): Promise<string> {
  const dir = join(ROOT, "client/inline");
  const names = ["client/inline", "page-runtime/inline"].flatMap((d) => readdirSync(join(ROOT, d)).map((f) => `${d}/${f}`));
  const sources = [...names.filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts")), "page-runtime/reader/reader.ts"]
    .map((rel) => ({ name: basename(rel, ".ts"), rel }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const scripts: string[] = [];
  for (const { name, rel } of sources)
    scripts.push(`  ${JSON.stringify(name)}: ${JSON.stringify(inlineFunction(await compileInline(rel)))},`);
  const styles: string[] = [];
  for (const f of readdirSync(dir).sort()) {
    if (!f.endsWith(".css")) continue;
    const css = readFileSync(join(dir, f), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\n\s*/g, "\n")
      .trim();
    if (/<\/style/i.test(css)) throw new Error(`client/inline/${f} holds </style>`);
    styles.push(`  ${JSON.stringify(f.replace(/\.css$/, ""))}: ${JSON.stringify(css)},`);
  }
  return `// Made by client/build.ts from client/inline/ and templates/: don't edit it, edit those.
// For server/pages/inline.ts: each script is the text of a function, each style the text of a stylesheet.
// The template picker and the page guide shared by the agent prompt and the MCP manual.

export const SCRIPTS = {
${scripts.join("\n")}
} as const;

export const STYLES = {
${styles.join("\n")}
} as const;

export const TEMPLATES = ${JSON.stringify(templates(), null, 2)};
export const TEXT_EDITOR_GUIDE = ${JSON.stringify(readFileSync(join(ROOT, "templates/AGENTS.md"), "utf8").trim())};
export const TEMPLATE_GUIDES: Readonly<Record<string, string>> = ${JSON.stringify(templateGuides(), null, 2)};
`;
}

/** Each template's guide (`templates/<folder>/AGENTS.md`), keyed by its template id. */
export function templateGuides(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const t of templates()) {
    const file = join(ROOT, "templates", t.files, "AGENTS.md");
    if (existsSync(file)) out[t.id] = readFileSync(file, "utf8").trim();
  }
  return out;
}

/** Each template's starting files, by its folder then path: its folder's text files but template.json, AGENTS.md and dotfiles. */
export function templateFiles(): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  for (const { files } of templates()) {
    const dir = join(ROOT, "templates", files);
    out[files] = {};
    for (const rel of (readdirSync(dir, { recursive: true }) as string[]).sort()) {
      if (rel == "template.json" || rel == "AGENTS.md" || /(^|\/)\./.test(rel) || statSync(join(dir, rel)).isDirectory()) continue;
      const text = readFileSync(join(dir, rel), "utf8");
      if (text.includes("\uFFFD")) throw new Error(`templates/${files}/${rel} isn't text: a template's files are text only`);
      out[files][rel] = text;
    }
  }
  return out;
}

/**
 * The templates: each folder of templates/ with a template.json ({id, name, description, icon, order}), in their order.
 * `files`: the folder's name. `icon`: the drawing the documents list shows before a document made from it: the inside
 * of an <svg viewBox="0 0 24 24">, in outlines (server/pages/documents.ts gives it its stroke). Not templates/shared: the parts that every Erga gives out at /erga/.
 */
export function templates(): { id: string; name: string; description: string; icon: string; files: string }[] {
  const dir = join(ROOT, "templates");
  const found = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name != "shared" && existsSync(join(dir, e.name, "template.json")))
    .map((e) => {
      const t = JSON.parse(readFileSync(join(dir, e.name, "template.json"), "utf8")) as Record<string, unknown>;
      if (typeof t.id != "string" || !/^[a-z0-9-]+$/.test(t.id) || typeof t.name != "string" || typeof t.description != "string")
        throw new Error(`templates/${e.name}/template.json needs an id (lowercase letters, digits, dashes), a name and a description`);
      if (!existsSync(join(dir, e.name, "index.html"))) throw new Error(`templates/${e.name} has no index.html`);
      if (typeof t.icon != "string" || !/^(<(path|rect|circle) [^<>]*\/>)+$/.test(t.icon))
        throw new Error(`templates/${e.name}/template.json needs an icon: the <path>, <rect> and <circle> elements of a 24 by 24 drawing`);
      return {
        id: t.id,
        name: t.name,
        description: t.description,
        icon: t.icon,
        files: e.name,
        order: typeof t.order == "number" ? t.order : Infinity,
      };
    })
    .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
  const twice = found.find((t, i) => found.findIndex((o) => o.id == t.id) != i);
  if (twice) throw new Error(`two templates have the id ${twice.id}`);
  return found.map(({ order: _, ...t }) => t);
}

/**
 * Writes the inline code's file and templates.json, each if it changed: the server reads both, so the quick build
 * (--inline, which `bun erga push` and the unit tests run) keeps them as the checkout is, also after a rebase.
 */
export async function writeInline(out = OUT): Promise<void> {
  const write = (name: string, text: string) => {
    const at = join(out, name);
    const was = (() => {
      try {
        return readFileSync(at, "utf8");
      } catch {
        return "";
      }
    })();
    if (text == was) return;
    // Into place at once: a server or a test that starts meanwhile never reads half of it.
    mkdirSync(out, { recursive: true });
    const next = join(out, `.${name}.${process.pid}`);
    writeFileSync(next, text);
    renameSync(next, at);
  };
  write("inline-code.ts", await inlineCode());
  write("templates.json", JSON.stringify(templateFiles()));
}

async function build(): Promise<void> {
  await writeInline();
  const tmp = join(OUT, `.next-${process.pid}`);
  rmSync(tmp, { recursive: true, force: true });
  const at = join(tmp, DIR);
  mkdirSync(join(at, "fonts"), { recursive: true });
  /** Each file written, by its address (/_erga/...). */
  const made = new Map<string, Uint8Array>();
  const put = (name: string, bytes: Uint8Array) => {
    mkdirSync(dirname(join(at, name)), { recursive: true });
    writeFileSync(join(at, name), bytes);
    made.set(ASSET_PREFIX + name, bytes);
    return ASSET_PREFIX + name;
  };

  // The scripts, in two builds. The frame's alone: it runs on each document's own origin, and the browser keeps what a
  // document's frame loads apart from what the shell loads (Chrome's cache is keyed by the frame's site too), so a chunk
  // shared with the shell would be fetched twice anyway; and alone, it has only what the frame uses of each module (with
  // the shell, it would have what either uses). Then the rest, together: what two of them
  // share is one chunk. In both, what a script imports later (import()) is a chunk of its own.
  const files: Record<string, string> = {};
  const imports = new Map<string, { path: string; kind: string }[]>();
  const scripts = async (names: string[]) => {
    const result = await Bun.build({
      entrypoints: names.map((n) => join(ROOT, ENTRIES[n])),
      outdir: at,
      splitting: true,
      format: "esm",
      target: "browser",
      minify: true,
      sourcemap: "none",
      naming: { entry: "[name]-[hash].[ext]", chunk: "chunk-[hash].[ext]" },
      metafile: true,
    } as Bun.BuildConfig);
    if (!result.success) {
      for (const l of result.logs) console.error(l);
      process.exit(1);
    }
    const meta = (
      result as unknown as { metafile: { outputs: Record<string, { imports: { path: string; kind: string }[]; entryPoint?: string }> } }
    ).metafile;
    for (const [out, o] of Object.entries(meta.outputs)) {
      const url = ASSET_PREFIX + out.replace(/^\.\//, "");
      made.set(url, new Uint8Array(readFileSync(join(at, out))));
      imports.set(
        url,
        o.imports.filter((i) => i.path.startsWith("./")).map((i) => ({ path: ASSET_PREFIX + i.path.slice(2), kind: i.kind }))
      );
      const name =
        o.entryPoint && names.find((n) => resolve(ROOT, ENTRIES[n]) == resolve(ROOT, o.entryPoint!) || o.entryPoint!.endsWith(ENTRIES[n]));
      if (name) files[name] = url;
    }
  };
  const PAGE_SCRIPTS = ["frame.js", "text.js", "steps.js", "tools.js", "clipboard.js"];
  await scripts(PAGE_SCRIPTS);
  await scripts(Object.keys(ENTRIES).filter((n) => !PAGE_SCRIPTS.includes(n)));
  for (const name of Object.keys(ENTRIES)) if (!files[name]) throw new Error(`the build made no ${name}`);
  /** The scripts `url` imports, and theirs: only the static ones, or the later ones too. */
  const closure = (url: string, later: boolean) => {
    const seen = new Set<string>([url]),
      queue = [url];
    while (queue.length)
      for (const i of imports.get(queue.shift()!) ?? [])
        if ((later || i.kind == "import-statement") && !seen.has(i.path)) {
          seen.add(i.path);
          queue.push(i.path);
        }
    return [...seen];
  };
  const deps = Object.fromEntries(Object.entries(files).map(([name, url]) => [name, closure(url, false).slice(1)]));

  // The typeface: each file by its hash, and its @font-face rules naming them so.
  const fontDir = join(ROOT, "client/fonts");
  const fontUrl = new Map<string, string>();
  for (const f of readdirSync(fontDir)
    .filter((n) => n.endsWith(".woff2"))
    .sort()) {
    const bytes = new Uint8Array(readFileSync(join(fontDir, f)));
    fontUrl.set(f, put(`fonts/${f.replace(/\.woff2$/, "")}-${hashOf(bytes)}.woff2`, bytes));
  }
  const fontCss = readFileSync(join(fontDir, "inter.css"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/url\(([^)]+)\)/g, (_, f: string) => {
      const u = fontUrl.get(f.replace(/["']/g, ""));
      if (!u) throw new Error(`inter.css names ${f}, which isn't in client/fonts`);
      return `url(${u})`;
    })
    .replace(/\s*\n\s*/g, "")
    .replace(/\s*([{};:,])\s*/g, "$1")
    .replace(/;}/g, "}");
  const latin = fontUrl.get("inter-latin-normal.woff2");
  if (!latin) throw new Error("client/fonts has no inter-latin-normal.woff2");
  const enc = (s: string) => new TextEncoder().encode(s);
  files["inter.css"] = put(`inter-${hashOf(enc(fontCss))}.css`, enc(fontCss));

  const style = enc(["client/style.css", "client/styles/agent.css"].map((f) => readFileSync(join(ROOT, f), "utf8")).join("\n"));
  files["style.css"] = put(`style-${hashOf(style)}.css`, style);
  // The admin pages' one stylesheet (client/styles/admin.css): the same file on every admin page. With it, the look of
  // the Deploy page's view (client/styles/deploy-view.css): each of its rules is under .ops-view, so it changes no other page.
  const admin = enc(
    ["client/styles/admin.css", "client/styles/deploy-view.css"].map((f) => readFileSync(join(ROOT, f), "utf8")).join("\n")
  );
  files["admin.css"] = put(`admin-${hashOf(admin)}.css`, admin);

  // The editor's page, naming the files of this build: the typeface's rules and its own styles in it (no stylesheet to
  // wait for), its stylesheet, and its script as a module.
  let editor = readFileSync(join(ROOT, "client/editor.html"), "utf8");
  const swap = (from: string, to: string) => {
    if (!editor.includes(from)) throw new Error(`client/editor.html has no ${from}`);
    editor = editor.replace(from, () => to);
  };
  swap(`<link rel="stylesheet" href="/fonts/inter.css">`, `<style id="erga-fonts">${fontCss}</style>`);
  swap(
    `<link rel="stylesheet" href="/bars.css">`,
    `<style id="erga-bars">${readFileSync(join(ROOT, "client/inline/bars.css"), "utf8")}</style>`
  );
  swap(`<link rel="stylesheet" href="/editor.css">`, `<style>${readFileSync(join(ROOT, "client/styles/editor.css"), "utf8")}</style>`);
  swap(`<link rel="stylesheet" href="/glass.css">`, `<style>${readFileSync(join(ROOT, "client/styles/glass.css"), "utf8")}</style>`);
  swap(`<link rel="stylesheet" href="/style.css">`, `<link rel="stylesheet" href="${files["style.css"]}">`);
  swap(`<script src="/page.js"></script>`, `<script type="module" src="${files["page.js"]}"></script>`);
  // (Not fetched by any page: the server puts the shell into the document's page, below. Its address names this build of
  // the shell, which live.ts compares with the server's.)
  files["editor.html"] = put(`editor-${hashOf(enc(editor))}.html`, enc(editor));

  // The local bridge: one JavaScript file, served at /bridge/bridge.js and named by /bridge/latest.json (server/pages/bridge.ts).
  // Hash the actual bundled output so changes to any imported file (bridge/, contracts/, document/model/, shared/) bump the version.
  const BRIDGE_VERSION_STAMP = "__ERGA_BRIDGE_VERSION__";
  const bridgeBuilt = await Bun.build({
    entrypoints: [join(ROOT, "bridge/core/cli.ts")],
    target: "bun",
    format: "esm",
    minify: true,
    splitting: false,
    sourcemap: "none",
    define: { "process.env.ERGA_BRIDGE_VERSION": JSON.stringify(BRIDGE_VERSION_STAMP) },
  });
  if (!bridgeBuilt.success) {
    for (const l of bridgeBuilt.logs) console.error(l);
    process.exit(1);
  }
  const bridgeRawText = await bridgeBuilt.outputs[0].text();
  if (!bridgeRawText.includes(BRIDGE_VERSION_STAMP)) throw new Error("bridge bundle missing version stamp placeholder");
  const bridgeSrcHash = sha(enc(bridgeRawText)).digest("hex").slice(0, 10);
  const bridgeBytes = enc(bridgeRawText.replaceAll(BRIDGE_VERSION_STAMP, bridgeSrcHash));
  const bridgeSha256 = sha(bridgeBytes).digest("hex");
  const bridgeFile = put(`bridge-${bridgeSrcHash}.js`, bridgeBytes);

  // The shared parts (templates/shared/, at /erga/<path>: build-shared.ts): the text as written, under erga/; any
  // other file by its content's sha-256, among the hashed files; the libraries a page imports; and the list of them all.
  const shared = sharedParts(join(ROOT, "templates/shared"));
  for (const [name, bytes] of shared.builds) put(name, bytes);
  for (const [path, about] of Object.entries(LIBRARY_PATHS))
    shared.parts[path] = {
      size: [files[LIBRARIES[path]], ...deps[LIBRARIES[path]]].reduce((n, u) => n + made.get(u)!.length, 0),
      type: "text/javascript; charset=utf-8",
      about,
      library: LIBRARIES[path],
    };
  const index = enc(indexJson(shared.parts));
  shared.parts["index.json"] = {
    size: index.length,
    type: "application/json; charset=utf-8",
    about: "The list of Erga's shared parts.",
    sha256: sha(index).digest("hex"),
  };
  shared.text.set("index.json", index);
  const sharedDir = SHARED_PREFIX.slice(1, -1);
  for (const [path, bytes] of shared.text) {
    mkdirSync(dirname(join(tmp, sharedDir, path)), { recursive: true });
    writeFileSync(join(tmp, sharedDir, path), bytes);
  }

  const manifest: AssetManifest = {
    files: Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b))),
    deps,
    frame: [...new Set(PAGE_SCRIPTS.flatMap((n) => closure(files[n], true)))],
    integrity: Object.fromEntries(
      [...made]
        .filter(([u]) => u.endsWith(".js"))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([u, b]) => [u, integrityOf(b)])
    ),
    fonts: { css: fontCss, preload: latin },
    shell: editorShell(editor),
    shared: Object.fromEntries(Object.entries(shared.parts).sort(([a], [b]) => a.localeCompare(b))),
    bridge: { file: bridgeFile, version: bridgeSrcHash, sha256: bridgeSha256, size: bridgeBytes.length },
  };

  // Into place: the files, then the manifest that names them, then what neither this build nor the last one names.
  mkdirSync(join(OUT, DIR, "fonts"), { recursive: true });
  mkdirSync(join(OUT, DIR, "shared"), { recursive: true });
  for (const url of made.keys()) {
    mkdirSync(dirname(join(OUT, url)), { recursive: true });
    renameSync(join(tmp, url), join(OUT, url));
  }
  // The shared text, as one folder: the new one in the old one's place.
  rmSync(join(OUT, sharedDir), { recursive: true, force: true });
  renameSync(join(tmp, sharedDir), join(OUT, sharedDir));
  const place = (name: string, bytes: string | Uint8Array) => {
    const t = join(OUT, `.${name}.${process.pid}`);
    writeFileSync(t, bytes);
    renameSync(t, join(OUT, name));
  };
  place("logo.png", readFileSync(join(ROOT, "shared/logo/logo.png")));
  place(MANIFEST_PATH.slice(1), WEB_APP_MANIFEST);
  place("_headers", HEADERS);
  const last = (() => {
    try {
      return JSON.parse(readFileSync(join(OUT, "manifest.json"), "utf8")) as AssetManifest;
    } catch {
      return null;
    }
  })();
  place("manifest.json", JSON.stringify(manifest, null, 1) + "\n");
  rmSync(tmp, { recursive: true, force: true });
  const keep = new Set([...made.keys(), ...(last ? namedBy(last) : [])]);
  for (const f of readdirSync(join(OUT, DIR), { recursive: true }) as string[]) {
    const url = ASSET_PREFIX + f.split("\\").join("/");
    if (!keep.has(url) && statSync(join(OUT, url)).isFile()) rmSync(join(OUT, url), { force: true });
  }
  // (And the folder of a shared file's build that is gone.)
  for (const d of readdirSync(join(OUT, DIR, "shared"), { withFileTypes: true }))
    if (d.isDirectory() && !readdirSync(join(OUT, DIR, "shared", d.name)).length)
      rmSync(join(OUT, DIR, "shared", d.name), { recursive: true });

  const size = (url: string) => made.get(url)!.length;
  const first = beforeTyping(manifest);
  console.log(
    `built ${made.size} files: page.js ${size(files["page.js"])} bytes (+${deps["page.js"].length} chunks), frame.js ${size(files["frame.js"])} bytes (+${deps["frame.js"].length} chunks), text.js ${size(files["text.js"])} bytes; the editor's scripts before it takes typing: ${first.reduce((n, u) => n + size(u), 0)} bytes`
  );
  if (process.argv.includes("--sizes")) sizes(manifest, made);
}

/**
 * The editor's shell as the server puts it into a document's page (server/pages/viewer.ts): the editor's own styles
 * (editor.css and glass.css — style.css and bars.css are already on the viewer's page), and its controls (the page's
 * body without the frame, which the viewer has, and without the scripts). No file to fetch and no stylesheet to wait for.
 */
export function editorShell(editor: string): { style: string; body: string } {
  const head = editor.slice(0, editor.indexOf("</head>")),
    body = /<body[^>]*>([\s\S]*)<\/body>/.exec(editor)?.[1];
  if (body == null) throw new Error("client/editor.html has no <body>");
  const own = [...head.matchAll(/<style(?![^>]*id="erga-(?:fonts|bars)")[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]);
  const css = own
    .join("\n")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\n\s+/g, "\n");
  if (/<\/style/i.test(css)) throw new Error("the editor's styles hold </style>");
  const controls = body
    .replace(/<iframe id="frame"[^>]*><\/iframe>/, "")
    .replace(/<script\b[\s\S]*?<\/script>/g, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .trim();
  if (/<\/template/i.test(controls)) throw new Error("the editor's controls hold </template>");
  return { style: css, body: controls };
}

/**
 * What the editor loads before it takes input (the shell's and the page's scripts, its page and stylesheet), raw, gzip
 * and brotli. The page's scripts: room sync (frame.js) on every page, and the text editor (text.js) where the page
 * takes typing.
 */
function sizes(m: AssetManifest, made: Map<string, Uint8Array>) {
  const row = (label: string, urls: string[]) => {
    let raw = 0,
      gz = 0,
      br = 0;
    for (const u of urls) {
      const b = made.get(u)!;
      raw += b.length;
      gz += gzipSync(b, { level: 9 }).length;
      br += brotliCompressSync(b, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length;
    }
    console.log(`${label.padEnd(34)}${String(raw).padStart(9)}${String(gz).padStart(9)}${String(br).padStart(9)}  (${urls.length} files)`);
  };
  const shell = [m.files["page.js"], ...m.deps["page.js"]],
    room = [m.files["frame.js"], ...m.deps["frame.js"]];
  const text = [m.files["text.js"], ...m.deps["text.js"]].filter((u) => !room.includes(u)),
    frame = [...room, ...text];
  console.log(`${"".padEnd(34)}${"raw".padStart(9)}${"gzip".padStart(9)}${"brotli".padStart(9)}`);
  row("page.js and its chunks", shell);
  row("frame.js and its chunks (room)", room);
  row("text.js and its chunks, more", text);
  row("room and text", frame);
  row("editor.html", [m.files["editor.html"]]);
  row("style.css", [m.files["style.css"]]);
  row("all of it, once", [...new Set([...shell, ...frame, m.files["editor.html"], m.files["style.css"]])]);
  row(
    "later: every other chunk",
    [...made.keys()].filter((u) => u.endsWith(".js") && !shell.includes(u) && !frame.includes(u))
  );
}

if (import.meta.main) await (process.argv.includes("--inline") ? writeInline() : build());
