// Area Oracle for Client Build Pipeline:
//   - client/build-shared.ts
//   - client/build.ts

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Arbitrary, Schema } from "effect";
import { ENTRIES, editorShell, HEADERS, inlineCode, templates } from "../../../client/build.ts";
import { aboutOf, indexJson, LIBRARY_PATHS, sharedParts } from "../../../client/build-shared.ts";
import { ASSET_PREFIX, LIBRARIES, SHARED_BUILDS, SHARED_PREFIX } from "../../../shared/assets.ts";
import { defineOracle, differs, pass } from "../index.ts";

const ROOT = resolve(import.meta.dir, "../../..");

const BuildCaseSchema = Schema.Struct({
  commentStyle: Schema.Literals(["block", "block-unclosed", "html", "html-unclosed", "line", "none"]),
  withBom: Schema.Boolean,
  longAbout: Schema.Boolean,
  rejectCase: Schema.Literals(["index.json", "library", "bad-path"]),
  shellErr: Schema.Literals(["none", "no-body", "style-close", "template-close"]),
  runInline: Schema.Boolean,
});
type BuildHistory = typeof BuildCaseSchema.Type;

function throwsMatching(fn: () => unknown, pattern: RegExp): boolean {
  try {
    fn();
    return false;
  } catch (e) {
    return pattern.test(e instanceof Error ? e.message : String(e));
  }
}

defineOracle({
  id: "client.build.assets-and-shared",
  owns: ["client/build-shared.ts", "client/build.ts"],
  law: {
    id: "client-build-assets-and-shared-safety",
    statement:
      "aboutOf strips UTF-8 BOM, extracts the first non-empty line of leading block, HTML, or // comments, returns '' without a leading comment, and truncates lines over 200 chars to 199 chars plus ellipsis; sharedParts skips dotfiles and .ts sources, rejects index.json, library addresses (LIBRARIES), and invalid path chars, separates text files (with sha256 and about) from binary builds (under shared/<sha256>/<name> with SHARED_BUILDS URL and application/octet-stream fallback); indexJson emits sorted entries with SHARED_PREFIX addresses, conditional about/built fields, and trailing newline; client/build.ts defines valid ENTRIES and immutable CORS/nosniff HEADERS, editorShell strips fonts/bars styles, CSS comments, frame iframe, scripts, and HTML comments while rejecting missing <body>, </style>, and </template>; templates() returns sorted unique valid repo templates excluding shared; inlineCode() bundles client/inline, page-runtime/inline, reader, styles, and templates.",
    authority: "client/build-shared.ts, client/build.ts",
  },
  arbitrary: Arbitrary.schema(BuildCaseSchema),
  histories: {
    fixedSeeds: [5501, 5502],
    runs: 6,
    fixed: [
      {
        name: "build-block-index-ok-inline",
        enters: ["bld:about", "bld:shared-parts", "bld:shell", "bld:templates-inline"],
        history: {
          commentStyle: "block",
          withBom: true,
          longAbout: true,
          rejectCase: "index.json",
          shellErr: "none",
          runInline: true,
        },
      },
      {
        name: "build-html-library-no-body",
        enters: ["bld:about", "bld:shared-parts", "bld:shell"],
        history: {
          commentStyle: "html",
          withBom: false,
          longAbout: false,
          rejectCase: "library",
          shellErr: "no-body",
          runInline: false,
        },
      },
      {
        name: "build-line-badpath-style-close",
        enters: ["bld:about", "bld:shared-parts", "bld:shell"],
        history: {
          commentStyle: "line",
          withBom: false,
          longAbout: false,
          rejectCase: "bad-path",
          shellErr: "style-close",
          runInline: false,
        },
      },
      {
        name: "build-none-template-close",
        enters: ["bld:about", "bld:shared-parts", "bld:shell"],
        history: {
          commentStyle: "none",
          withBom: true,
          longAbout: false,
          rejectCase: "index.json",
          shellErr: "template-close",
          runInline: false,
        },
      },
      {
        name: "build-unclosed-comments",
        enters: ["bld:about", "bld:shared-parts", "bld:shell"],
        history: {
          commentStyle: "block-unclosed",
          withBom: false,
          longAbout: false,
          rejectCase: "library",
          shellErr: "none",
          runInline: false,
        },
      },
      {
        name: "build-html-unclosed",
        enters: ["bld:about", "bld:shared-parts", "bld:shell"],
        history: {
          commentStyle: "html-unclosed",
          withBom: false,
          longAbout: false,
          rejectCase: "bad-path",
          shellErr: "none",
          runInline: false,
        },
      },
    ],
  },
  states: ["bld:about", "bld:shared-parts", "bld:shell", "bld:templates-inline"],
  model: () => ({ failed: [] as string[] }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: BuildHistory, observe) => {
        const bad: string[] = [];
        const check = (name: string, cond: boolean) => {
          if (!cond) bad.push(name);
          return cond;
        };

        // 1. aboutOf & LIBRARY_PATHS
        const msg = h.longAbout ? "A".repeat(215) : "Shared styles for pages";
        const expectedAbout = h.commentStyle == "none" ? "" : h.longAbout ? `${"A".repeat(199)}…` : msg;
        const bom = h.withBom ? "\uFEFF" : "";
        const sample =
          h.commentStyle == "block"
            ? `${bom}  /*\n   * \n   * ${msg}\n   * second line\n   */\nbody {}`
            : h.commentStyle == "block-unclosed"
              ? `${bom}/* ${msg}`
              : h.commentStyle == "html"
                ? `${bom}<!--\n  ${msg}\n-->\n<div></div>`
                : h.commentStyle == "html-unclosed"
                  ? `${bom}<!-- ${msg}`
                  : h.commentStyle == "line"
                    ? `${bom}//\n// ${msg}\n// ignored\nconst x = 1;`
                    : `${bom}body { color: red; }`;
        const exact200 = "B".repeat(200);
        const aboutOk =
          aboutOf(sample) == expectedAbout &&
          aboutOf(`// ${exact200}`) == exact200 &&
          aboutOf("/*   \n  *  \n  */") == "" &&
          aboutOf("<!--   -->\n<div>not about</div>") == "" &&
          typeof LIBRARY_PATHS["text.js"] == "string" &&
          LIBRARY_PATHS["text.js"]!.includes("erga/text") &&
          typeof LIBRARY_PATHS["steps.js"] == "string" &&
          LIBRARY_PATHS["steps.js"]!.includes("erga/steps");
        if (check("aboutOk", aboutOk)) observe("reach", "bld:about");

        // 2. sharedParts & indexJson in isolated temp directory (never touches .build/)
        const dir = mkdtempSync(join(tmpdir(), "erga-shared-oracle-"));
        try {
          mkdirSync(join(dir, "sub"), { recursive: true });
          mkdirSync(join(dir, "text"), { recursive: true });
          writeFileSync(join(dir, ".hidden"), "skip me");
          writeFileSync(join(dir, "text/ui.ts"), "export const x = 1;");
          const cssText = "/* Base stylesheet */\nbody { margin: 0; }\n";
          const jsText = "// Helper script\nexport const n = 1;\n";
          const binBytes = new Uint8Array([0, 1, 2, 3, 255]);
          writeFileSync(join(dir, "erga.css"), cssText);
          writeFileSync(join(dir, "sub/helper.js"), jsText);
          writeFileSync(join(dir, "sub/data.bin"), binBytes);

          const res = sharedParts(dir);
          const cssHash = new Bun.CryptoHasher("sha256").update(cssText).digest("hex");
          const binHash = new Bun.CryptoHasher("sha256").update(binBytes).digest("hex");
          const expectedBuildName = `shared/${binHash}/data.bin`;

          const sharedOk =
            !("text/ui.ts" in res.parts) &&
            !(".hidden" in res.parts) &&
            Object.keys(res.parts).join(",") == "erga.css,sub/data.bin,sub/helper.js" &&
            res.parts["erga.css"]?.about == "Base stylesheet" &&
            res.parts["erga.css"]?.type == "text/css; charset=utf-8" &&
            res.parts["erga.css"]?.sha256 == cssHash &&
            res.parts["erga.css"]?.size == Buffer.byteLength(cssText) &&
            res.parts["erga.css"]?.at === undefined &&
            res.text.has("erga.css") &&
            res.text.has("sub/helper.js") &&
            !res.text.has("sub/data.bin") &&
            res.parts["sub/data.bin"]?.about == "" &&
            res.parts["sub/data.bin"]?.type == "application/octet-stream" &&
            res.parts["sub/data.bin"]?.sha256 == binHash &&
            res.parts["sub/data.bin"]?.at == `${SHARED_BUILDS}${binHash}/data.bin` &&
            res.builds.has(expectedBuildName);

          // indexJson formatting, sorting, conditional about & built fields!
          const withLib = {
            ...res.parts,
            "a-lib.js": {
              size: 123,
              type: "text/javascript; charset=utf-8",
              about: "A built lib",
              library: "text.js",
            },
          };
          const idxStr = indexJson(withLib);
          const idxParsed = JSON.parse(idxStr) as {
            about: string;
            parts: Array<{ path: string; address: string; size: number; type: string; about?: string; built?: boolean }>;
          };
          const indexOk =
            idxStr.endsWith("\n") &&
            idxParsed.about.includes("Erga's shared parts") &&
            idxParsed.parts.map((p) => p.path).join(",") == "a-lib.js,erga.css,sub/data.bin,sub/helper.js" &&
            idxParsed.parts[0]!.address == `${SHARED_PREFIX}a-lib.js` &&
            idxParsed.parts[0]!.built === true &&
            idxParsed.parts[0]!.about == "A built lib" &&
            idxParsed.parts[1]!.built === undefined &&
            idxParsed.parts[2]!.about === undefined;

          // Rejection cases in separate scratch dir
          const badDir = mkdtempSync(join(tmpdir(), "erga-shared-bad-"));
          let rejectOk = false;
          try {
            if (h.rejectCase == "index.json") {
              writeFileSync(join(badDir, "index.json"), "{}");
              rejectOk = throwsMatching(() => sharedParts(badDir), /the build makes that address itself/);
            } else if (h.rejectCase == "library") {
              const libName = Object.keys(LIBRARIES)[0]!;
              writeFileSync(join(badDir, libName), "x");
              rejectOk = throwsMatching(() => sharedParts(badDir), /the build makes that address itself/);
            } else {
              writeFileSync(join(badDir, "bad name!.css"), "x");
              rejectOk = throwsMatching(() => sharedParts(badDir), /only letters, digits/);
            }
          } finally {
            rmSync(badDir, { recursive: true, force: true });
          }

          if (check("sharedOk", sharedOk) && check("indexOk", indexOk) && check("rejectOk", rejectOk)) {
            observe("reach", "bld:shared-parts");
          }
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }

        // 3. client/build.ts: ENTRIES, HEADERS, editorShell!
        const expectedEntries = [
          "page.js",
          "viewer.js",
          "frame.js",
          "text.js",
          "steps.js",
          "tools.js",
          "clipboard.js",
          "settings.js",
          "pages-tree.js",
          "agent.js",
          "admin.js",
          "live.js",
        ];
        const entriesHeadersOk =
          expectedEntries.every((k) => typeof ENTRIES[k] == "string" && existsSync(join(ROOT, ENTRIES[k]!))) &&
          HEADERS.startsWith(`${ASSET_PREFIX}*`) &&
          HEADERS.includes("Cache-Control: public, max-age=31536000, immutable") &&
          HEADERS.includes("Access-Control-Allow-Origin: *") &&
          HEADERS.includes("Cross-Origin-Resource-Policy: cross-origin") &&
          HEADERS.includes("X-Content-Type-Options: nosniff");

        let shellOk = false;
        if (h.shellErr == "no-body") {
          shellOk = throwsMatching(() => editorShell("<html><head></head></html>"), /no <body>/);
        } else if (h.shellErr == "style-close") {
          shellOk = throwsMatching(
            () => editorShell('<html><head><style>.a { content: "</STYLE"; }</style></head><body><div>ok</div></body></html>'),
            /hold <\/style>/
          );
        } else if (h.shellErr == "template-close") {
          shellOk = throwsMatching(() => editorShell("<html><head></head><body><div></TEMPLATE></div></body></html>"), /hold <\/template>/);
        } else {
          const html = `<!doctype html><html><head>
<style id="erga-fonts">@font-face{}</style>
<style id="erga-bars">.bar{}</style>
<style>/* drop comment */
  .ed { color: red; }
</style>
<style>.glass { opacity: 1; }</style>
</head><body class="x">
<!-- strip comment -->
<div id="toolbar">Tools</div>
<iframe id="frame" src="about:blank"></iframe>
<script type="module" src="/_erga/main.js"></script>
</body></html>`;
          const sh = editorShell(html);
          shellOk =
            !sh.style.includes("@font-face") &&
            !sh.style.includes(".bar") &&
            !sh.style.includes("drop comment") &&
            sh.style.includes(".ed { color: red; }") &&
            sh.style.includes(".glass { opacity: 1; }") &&
            sh.body == '<div id="toolbar">Tools</div>';
        }
        if (check("entriesHeadersOk", entriesHeadersOk) && check("shellOk", shellOk)) {
          observe("reach", "bld:shell");
        }

        // 4. templates() and inlineCode() (never writes .build/!)
        const tmpls = templates();
        const ids = tmpls.map((t) => t.id);
        const templatesOk =
          tmpls.length >= 1 &&
          new Set(ids).size == ids.length &&
          tmpls.every(
            (t) =>
              t.files != "shared" &&
              /^[a-z0-9-]+$/.test(t.id) &&
              t.name.length > 0 &&
              t.description.length > 0 &&
              existsSync(join(ROOT, "templates", t.files, "index.html"))
          );

        if (h.runInline) {
          const code = await inlineCode();
          const stylesSection = code.slice(code.indexOf("export const STYLES = {"), code.indexOf("export const TEMPLATES = "));
          const scriptsSection = code.slice(code.indexOf("export const SCRIPTS = {"), code.indexOf("export const STYLES = {"));
          const readerMatch = /"reader":\s*("(?:[^"\\]|\\.)*")/.exec(scriptsSection);
          const readerSrc = readerMatch ? (JSON.parse(readerMatch[1]!) as string) : "";
          const readerFnOk = readerSrc.startsWith("(()=") && typeof new Function(`return (${readerSrc})`)() == "function";
          const inlineOk =
            code.includes("export const SCRIPTS = {") &&
            code.includes("export const STYLES = {") &&
            code.includes("export const TEMPLATES = ") &&
            readerFnOk &&
            scriptsSection.includes('"agent-toggle":') &&
            scriptsSection.includes("(function ") &&
            !/<\/style/i.test(stylesSection) &&
            !stylesSection.includes("/*");
          if (check("templatesOk", templatesOk) && check("inlineOk", inlineOk)) {
            observe("reach", "bld:templates-inline");
          }
        } else {
          check("templatesOk", templatesOk);
        }

        observe("build", { failed: bad });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "build")?.value;
    return differs("client-build-assets-and-shared-safety", "build", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "shared-library-collision-allowed-caught",
      law: "client-build-assets-and-shared-safety",
      history: "build-html-library-no-body",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "build" ? { ...o, value: { failed: ["rejectOk"] } } : o)),
    },
  ],
});
